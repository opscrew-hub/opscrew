/**
 * The redactor every message passes (ADR 0036, 3; FR-4011): the core's `Redactor`, loaded with
 * the agent's token and the values of every env file mounted in `/run/opscrew/env/` (`app.env`
 * and each service's), read again when a file changes.
 */
import { Redactor } from "@opscrew/core/redact";
import { type AgentFiles, ENV_DIR } from "./io";

/**
 * The app's own address: the host lists, `APP_URL` and Symfony's `DEFAULT_URI`, which hold no
 * secret and which the deploy's masking file for Grafana Alloy leaves alone too. Masking them
 * would hide the app's domain in every line.
 */
const ADDRESS_VARIABLE = /^(?:.+_)?(?:ALLOWED_HOSTS|CSRF_TRUSTED_ORIGINS)$|^APP_URL$|^DEFAULT_URI$/;

/**
 * Every value of the env files, not only those with a secret's name (`registerEnvSecrets`): the
 * agent has no plan to tell a secret from a setting, and a framework's key, such as Rails'
 * `SECRET_KEY_BASE` or Laravel's `APP_KEY`, has no secret's name. Values under 8 characters are
 * left out, as the redactor does. Values once read stay masked after the file changes, since
 * older lines can still hold them.
 */
export class EnvRedaction {
  private readonly redactor = new Redactor();
  /** Every value masked, as the redactor matches it: as it is and URL-encoded. */
  private readonly values = new Set<string>();
  /** Each file read, with the modification time and size it had. */
  private readonly versions = new Map<string, string>();

  constructor(
    private readonly files: AgentFiles,
    token: string,
  ) {
    this.add(token, "OPSCREW_AGENT_TOKEN");
  }

  /**
   * `text` with a kamal-proxy request line's query masked, then every registered value and the
   * core's patterns.
   */
  readonly redact = (text: string): string => this.redactor.redact(withoutProxyQuery(text));

  /**
   * A capped line's `text` (its rest left out) without the end where the cap could have cut a
   * value: up to the last point no value spans, counting one the text's end cuts short, so the
   * redactor leaves no part of one unmasked. A value inside a longer one goes with it.
   */
  readonly withoutSplitValue = (text: string): string => {
    let end = text.length;
    for (let moved = true; moved; ) {
      moved = false;
      for (const value of this.values) {
        for (let start = Math.max(0, end - value.length + 1); start < end; start += 1) {
          if (text.startsWith(value.slice(0, text.length - start), start)) {
            end = start;
            moved = true;
            break;
          }
        }
      }
    }
    return text.slice(0, end);
  };

  /**
   * Reads each env file that is new or changed since the last call. Throws, after reading the
   * others, when the folder or a file can't be read.
   */
  async refresh(): Promise<void> {
    let names: string[];
    try {
      names = (await this.files.readdir(ENV_DIR)).filter((name) => name.endsWith(".env"));
    } catch {
      throw new Error(
        `OpsCrew's agent can't read its env files in ${ENV_DIR}; check the agent's volumes in compose.yaml, then deploy again.`,
      );
    }
    let unread: string | undefined;
    for (const name of names.sort()) {
      const path = `${ENV_DIR}/${name}`;
      try {
        const { mtimeMs, size } = await this.files.stat(path);
        const version = `${mtimeMs}:${size}`;
        if (this.versions.get(path) === version) continue;
        this.register(await this.files.readFile(path));
        this.versions.set(path, version);
      } catch {
        unread ??= name;
      }
    }
    if (unread !== undefined) {
      throw new Error(
        `OpsCrew's agent can't read ${unread} among its env files; check that the deploy wrote it and that the deploy user can read it.`,
      );
    }
  }

  private register(text: string): void {
    for (const [name, value] of envEntries(text)) {
      if (ADDRESS_VARIABLE.test(name)) continue;
      // A value printed over several lines reaches the dashboard one line at a time.
      for (const part of new Set([value, ...value.split("\n")])) {
        this.add(part, name);
      }
    }
  }

  private add(value: string, name: string): void {
    this.redactor.addLiteral(value, name);
    // Docker keeps U+FFFD for each byte of a character it split between two parts of a line. A value
    // with over 256 such characters is left as it is: each adds one more text as long as the value.
    const chars = [...value.matchAll(/[\u{80}-\u{10ffff}]/gu)];
    for (const { 0: char, index } of chars.length > 256 ? [] : chars) {
      const split = "\uFFFD".repeat(Buffer.byteLength(char));
      const rest = value.slice(index + char.length);
      this.redactor.addLiteral(`${value.slice(0, index)}${split}${rest}`, name);
    }
    // The redactor leaves shorter values alone.
    if (value.length < 8) return;
    this.values.add(value);
    this.values.add(encodeURIComponent(value));
  }
}

/** A kamal-proxy request line's query: up to its closing quote, or the end of a line cut short. */
const PROXY_QUERY = /("query":")(?:[^"\\]|\\.)+\\?/g;

/**
 * `line` with its query masked when it is a kamal-proxy request line (its entrypoint masks it
 * already; this also covers a proxy an older deploy started). An app's own `query` field, such as
 * GraphQL's, stays.
 */
function withoutProxyQuery(line: string): string {
  if (!line.includes('"msg":"Request"') || !line.includes('"request_id":')) return line;
  return line.replace(PROXY_QUERY, "$1<opscrew:query>");
}

/** Each `NAME=value` line of an env file, its value as Compose reads it. */
function envEntries(text: string): [string, string][] {
  const entries: [string, string][] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      entries.push([match[1], unquote(match[2])]);
    }
  }
  return entries;
}

/**
 * A value without its quotes: single quotes keep it as it is; double quotes undo `\\`, `\"`, `\n`
 * and `$$`, as OpsCrew writes them (`dotenvLine`).
 */
function unquote(value: string): string {
  if (value.length < 2) return value;
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  if (value.startsWith('"') && value.endsWith('"')) {
    return value
      .slice(1, -1)
      .replace(/\\(["\\n])|\$\$/g, (_, escaped?: string) =>
        escaped === undefined ? "$" : escaped === "n" ? "\n" : escaped,
      );
  }
  return value;
}
