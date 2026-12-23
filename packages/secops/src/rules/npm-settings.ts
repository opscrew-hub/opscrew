/**
 * The package registry credentials written in the settings files of npm, Yarn and Bun, in each way
 * those programs read one. A credential read from a variable (`${NPM_TOKEN}`, Bun's `$NPM_TOKEN`)
 * is none, nor is one in a comment.
 */
import { parse as parseToml } from "smol-toml";
import { isAlias, isScalar, parseDocument, type Scalar, visit } from "yaml";
import { basename, isPlaceholderValue, lineLocator } from "../scan/text";

/** npm's, Yarn's and Bun's settings files, which may hold a package registry's token. */
const NPM_SETTINGS = new Set([".npmrc", ".yarnrc", ".yarnrc.yml", "bunfig.toml", ".bunfig.toml"]);

/** A registry's credential in a settings file. */
export interface NpmToken {
  /** The line it is on. */
  line: number;
  secret: string;
  /**
   * `value`: the value of a setting of its own, which can be emptied. `address`: the password in a
   * registry's address (`https://name:password@registry.example`), which can't without another
   * address.
   */
  form: "value" | "address";
}

/** `//registry.example/:_authToken=…`, `_auth=…` or `_password=…` in `.npmrc`, the key in quotes or not. */
const NPM_LINE =
  /^(?!\s*[#;])(?:[^=]*[^\w=])?_(?:authToken|auth|password)(?:\[\])?["']?\s*=\s*["']?([^\s"'#]+)/;
/** The same settings in Yarn 1's `.yarnrc`: a space between the key and its value. */
const YARN_LINE =
  /^(?!\s*#)\s*(?:\S*[^\w\s])?_(?:authToken|auth|password)["']?(?:\s*[:=]\s*|\s+)["']?([^\s"'#]+)/;
/** Yarn's two settings with a credential, in `.yarnrc.yml`. */
const YARN_KEYS = new Set(["npmAuthToken", "npmAuthIdent"]);
/** The same on a line, for a file that isn't valid YAML. */
const YARN_YAML_LINE = /^(?!\s*#).*?npmAuth(?:Token|Ident)["']?\s*:\s*["']?([^\s"'#]+)/;
/** The password in an address. */
const ADDRESS = /:\/\/[^\s:@/"'`]*:([^\s@/"'`]+)@/g;
/**
 * Bun's: `token = "…"` or `password = "…"`, on a line of its own or in a registry's `{ … }`.
 */
const BUN_LINE = /(?:^|[\s,{."'])(?:token|password)["']?\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
/** The part of a line of TOML before its comment. */
const TOML_CODE = /^(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^"'#])*/;
/** A value Bun reads from the environment: `$NPM_TOKEN`. */
const BUN_VARIABLE = /^\$\{?\w+\}?$/;
/** `${NAME:-…}` or `${NAME-…}`: a variable with the value to use when it is not set. */
const NPM_FALLBACK = /^\$\{\w+:?-(.*)\}$/;
/** Below this length a fallback is a word such as `none`, not a token. */
const NPM_FALLBACK_MIN_LENGTH = 8;

const isBunSettings = (file: string) => basename(file).endsWith("bunfig.toml");

/** Whether `file` is npm's, Yarn's or Bun's settings file, by its name. */
export function isNpmSettingsFile(file: string): boolean {
  return NPM_SETTINGS.has(basename(file));
}

/** How `file`, a settings file ({@link isNpmSettingsFile}), names the variable NPM_TOKEN. */
export function npmTokenVariable(file: string): string {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: npm's own syntax, not a template.
  return isBunSettings(file) ? "$NPM_TOKEN" : "${NPM_TOKEN}";
}

/** What `value` holds of a credential, or undefined for a variable, a placeholder and nothing. */
function writtenSecret(value: string, bun: boolean): string | undefined {
  if (value === "" || (bun && BUN_VARIABLE.test(value))) return undefined;
  const fallback = NPM_FALLBACK.exec(value)?.[1];
  const secret = fallback ?? value;
  const minLength = fallback === undefined ? 1 : NPM_FALLBACK_MIN_LENGTH;
  // A login's name says nothing of whether its password is real.
  const password = secret.slice(secret.indexOf(":") + 1);
  if (secret.includes("${") || isPlaceholderValue(password, minLength)) return undefined;
  return secret;
}

/** The registry credentials written in `text`, the settings file `file`'s, by line. */
export function npmTokens(file: string, text: string): NpmToken[] {
  const bun = isBunSettings(file);
  const lineAt = lineLocator(text);
  const found = new Map<string, NpmToken>();
  /** Notes the credential in `value`, which is written in `text` at `from` or after it. */
  const add = (value: string, form: NpmToken["form"], from: number) => {
    const secret = writtenSecret(value.trim(), bun);
    if (secret === undefined) return;
    const at = text.indexOf(secret, from);
    const line = lineAt(at === -1 ? from : at);
    const key = `${line} ${secret}`;
    if (!found.has(key)) found.set(key, { line, secret, form });
  };
  const addresses = (value: string, from: number) => {
    for (const match of value.matchAll(ADDRESS)) add(match[1] ?? "", "address", from);
  };
  /** Runs `read` on each line; npm ends one at a lone carriage return too. */
  const eachLine = (read: (line: string, offset: number) => void) => {
    for (const match of text.matchAll(/[^\r\n]+/g)) read(match[0], match.index);
  };

  if (basename(file) === ".yarnrc.yml") {
    const doc = yarnDocument(text);
    visit(doc, {
      Pair(_, { key, value }) {
        if (!isScalar(key) || !YARN_KEYS.has(String(key.value))) return;
        const node = isAlias(value) ? value.resolve(doc) : value;
        if (isScalar(node)) add(String(node.value ?? ""), "value", key.range?.[0] ?? 0);
      },
      Scalar(_, node: Scalar) {
        if (typeof node.value === "string") addresses(node.value, node.range?.[0] ?? 0);
      },
    });
    if (doc.errors.length > 0) {
      eachLine((line, offset) => {
        add(YARN_YAML_LINE.exec(line)?.[1] ?? "", "value", offset);
        if (!/^\s*#/.test(line)) addresses(line, offset);
      });
    }
  } else if (bun) {
    eachLine((line, offset) => {
      const code = TOML_CODE.exec(line)?.[0] ?? "";
      for (const [, double, single] of code.matchAll(BUN_LINE)) {
        add(double ?? single ?? "", "value", offset);
      }
      addresses(code, offset);
    });
    // What the lines don't show: a value in """…""", or with an escape in it.
    const seen = new Set([...found.values()].map(({ secret }) => secret));
    const unseen = (value: string) => !seen.has(value.trim());
    const walk = (value: unknown, key?: string) => {
      if (typeof value === "string") {
        if ((key === "token" || key === "password") && unseen(value)) add(value, "value", 0);
        for (const [, password = ""] of value.matchAll(ADDRESS)) {
          if (unseen(password)) add(password, "address", 0);
        }
      } else if (typeof value === "object" && value !== null) {
        for (const [name, inner] of Object.entries(value)) {
          walk(inner, Array.isArray(value) ? undefined : name);
        }
      }
    };
    try {
      walk(parseToml(text));
    } catch {
      // Not valid TOML: Bun doesn't read it either, and the lines above were looked at.
    }
  } else {
    const pattern = basename(file) === ".yarnrc" ? YARN_LINE : NPM_LINE;
    eachLine((line, offset) => {
      add(pattern.exec(line)?.[1] ?? "", "value", offset);
      if (!/^\s*[#;]/.test(line)) addresses(line, offset);
    });
  }
  return [...found.values()].sort((a, b) => a.line - b.line);
}

/** `.yarnrc.yml`'s text as Yarn reads it: every value a string, and a key given twice allowed. */
export function yarnDocument(text: string): ReturnType<typeof parseDocument> {
  return parseDocument(text, { schema: "failsafe", uniqueKeys: false, logLevel: "silent" });
}

/** True when `text`, an npm, Yarn or Bun settings file's, has a registry's token written in it. */
export function holdsNpmToken(file: string, text: string): boolean {
  return npmTokens(file, text).length > 0;
}
