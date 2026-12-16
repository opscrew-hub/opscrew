/**
 * Feature 083's one shared static check of a PHP runtime's configuration (T8304e): the files a
 * runtime renderer writes for an app's image (Dockerfile, entrypoint scripts, `.rr.yaml`,
 * Caddyfile, PHP-FPM pools, `wp-config.php`) and the app's own files those runtimes read. Every
 * renderer (T8305–T8308) runs it on its output; a `high` finding fails closed, a `medium` one is a
 * warning to show the user.
 */

import { posix } from "node:path";
import type { Finding, FindingCategory } from "@opscrew/contracts";
import {
  inspectLaravelTrustedProxy,
  SAFE_TRUSTED_PROXY_CIDRS,
  stripComments,
  type TrustedProxyState,
} from "@opscrew/detect";
import type { PhpFramework, PhpRuntime } from "@opscrew/plan-schema";
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, visit } from "yaml";
import { envPairs, type Instruction, parseDockerfile, shellWords } from "../rules/config";
import { createFinding, sortFindings } from "../scan/finding";
import { basename, isTestFile, lineLocator, splitLines } from "../scan/text";

/** A file the checks read: its path relative to the app's folder, and its text. */
export interface PhpRuntimeFile {
  path: string;
  content: string;
}

/** What {@link checkPhpRuntimeConfig} checks. */
export interface PhpRuntimeConfigInput {
  runtime: PhpRuntime;
  /** The app's PHP framework, `php` for none. */
  framework: PhpFramework;
  /**
   * The rendered files and the app's own files to check, told apart by name: Dockerfiles (their
   * final stage's `CMD`, `ENTRYPOINT` and `HEALTHCHECK` run when the container starts), `*.sh`
   * scripts (all run when it starts: the entrypoint and supervisor), `.rr.yaml`, `Caddyfile`, PHP-FPM
   * pools (`www.conf`, `php-fpm.conf`, `zz-docker.conf`, `php-fpm.d/*.conf`), `wp-config.php`,
   * Bedrock's `config/application.php`, `.htaccess`, an `rr` binary at the app's root, Laravel's
   * `bootstrap/app.php` and `app/Http/Middleware/TrustProxies.php`, and the app's `*.php` sources
   * for the `env()` check. A check whose files are left out does not run. A Caddyfile whose global
   * options use a `{$NAME}` without a default (FrankenPHP's `{$FRANKENPHP_CONFIG}`, Octane's
   * `{$CADDY_SERVER_ADMIN_HOST}` or `{$CADDY_SERVER_WORKER_COUNT}`) is refused unless `env` (or a
   * Dockerfile `ENV`) gives `NAME` a value.
   */
  files: readonly PhpRuntimeFile[];
  /**
   * The container's environment besides the Dockerfile's `ENV` (non-secret values only). It also
   * fills the Caddyfile's `{$NAME}` placeholders: pass every `NAME` its global options use, an
   * empty string included, or the Caddyfile is refused.
   */
  env?: Readonly<Record<string, string>>;
  /** True when the app is served over HTTPS (a domain with TLS). */
  https?: boolean;
  /** `app.build.phpConfigCache`: false turns Laravel's config cache off; absent means on. */
  configCache?: boolean;
}

const SOURCE = "opscrew-php-runtime";
/** The port the app serves on inside its container. */
const APP_PORT = "8080";
/** RoadRunner's RPC port, pinned (Octane's own default derives it from the app's port). */
const RR_RPC_PORT = "6001";
/** Caddy's admin API port, pinned (Octane needs the API to reload and stop FrankenPHP). */
const CADDY_ADMIN_PORT = "2019";
const OCTANE_RUNTIMES: ReadonlySet<PhpRuntime> = new Set([
  "frankenphp-octane",
  "swoole",
  "roadrunner",
]);

interface Hit {
  rule: string;
  severity: "high" | "medium";
  category?: FindingCategory;
  title: string;
  description: string;
  remediation: string;
  file?: string;
  line?: number;
  /** The text that matched, hashed into the finding's id only. */
  match: string;
}

function toFinding(hit: Hit): Finding {
  return createFinding({
    ruleId: `php-runtime/${hit.rule}`,
    title: hit.title,
    severity: hit.severity,
    category: hit.category ?? "config",
    file: hit.file,
    line: hit.line,
    description: hit.description,
    remediation: hit.remediation,
    source: SOURCE,
    rawMatch: hit.match,
  });
}

/** Where a value or command came from. */
interface Where {
  file?: string;
  line?: number;
}

interface EnvValue extends Where {
  value: string;
}

/** Where an environment variable was set: a Dockerfile's `ENV` line, else nowhere in a file. */
const whereOf = ({ file, line }: EnvValue): Where => ({
  ...(file !== undefined ? { file } : {}),
  ...(line !== undefined ? { line } : {}),
});

/** A command the container runs when it starts. */
interface Command extends Where {
  file: string;
  line: number;
  text: string;
  words: string[];
}

// ---------------------------------------------------------------------------------------------
// Addresses

const UNKNOWN = "\u0000";

/**
 * `text` with its environment placeholders filled from `env`: RoadRunner's `${NAME}` and
 * `${NAME:-default}`, Caddy's `{$NAME}`, `{$NAME:default}` and `{env.NAME}`. A placeholder with
 * neither a value nor a default becomes {@link UNKNOWN}.
 */
function substitute(text: string, env: ReadonlyMap<string, EnvValue>): string {
  return text.replace(
    /\$\{(\w+)(?::-([^}]*))?\}|\{\$(\w+)(?::([^}]*))?\}|\{env\.(\w+)\}/g,
    (_, rrName, rrDefault, caddyName, caddyDefault, envName) => {
      const name = rrName ?? caddyName ?? envName;
      return env.get(name)?.value ?? rrDefault ?? caddyDefault ?? UNKNOWN;
    },
  );
}

/** A listen address: a socket, or a host (`""` for every interface) and port, each undefined when unknown. */
type Listen = { socket: true } | { socket: false; host?: string; port?: string };

function parseListen(value: string): Listen {
  const text = value.trim();
  if (/^(?:unix:|unix\/|\/)/i.test(text) || text === "pipes") return { socket: true };
  const address = text.replace(/^[a-z][a-z0-9+.-]*(?::\/\/|\/)/i, "");
  // Credentials before the host (`user:password@host:port`) are never part of where it listens.
  const rest = address.slice(address.lastIndexOf("@") + 1);
  const v6 = /^\[([^\]]*)\](?::(.*))?$/.exec(rest);
  const colon = rest.lastIndexOf(":");
  const host = v6 ? v6[1] : colon === -1 ? rest : rest.slice(0, colon);
  const port = v6 ? v6[2] : colon === -1 ? undefined : rest.slice(colon + 1);
  return {
    socket: false,
    ...(host !== undefined && !host.includes(UNKNOWN) ? { host } : {}),
    ...(port !== undefined && /^\d+$/.test(port) ? { port } : {}),
  };
}

const isLoopback = (host: string) => /^(?:localhost|127(?:\.\d{1,3}){3}|::1)$/i.test(host);

const truthy = (value: string | undefined) =>
  value !== undefined && /^(?:true|\(true\)|1|on|yes)$/i.test(value.trim());

/** The values Laravel's `(bool) env(…)` reads as false; any other value is on. */
const OFF_VALUES = new Set(["false", "(false)", "0", "", "null", "(null)", "empty", "(empty)"]);
const isOn = (value: string | undefined) =>
  value !== undefined && !OFF_VALUES.has(value.trim().toLowerCase());

// ---------------------------------------------------------------------------------------------
// Files

const isRoadRunnerConfig = (path: string) => /^\.?rr(?:\.[\w-]+)?\.ya?ml$/i.test(basename(path));
const isCaddyfile = (path: string) => /^caddyfile(?:\..+)?$|\.caddyfile$/i.test(basename(path));
const isFpmConfig = (path: string) =>
  /(?:^|\/)php-fpm\.d\/[^/]+\.conf$|(?:^|\/)(?:php-fpm|www|zz-docker)\.conf$/.test(path);
const isDockerfile = (path: string) =>
  /^(?:dockerfile|containerfile)(?:\..+)?$|\.dockerfile$/i.test(basename(path));
const isScript = (path: string) => /\.sh$/i.test(path);

interface Stage {
  alias?: string;
  image: string;
  instructions: Instruction[];
}

function stagesOf(text: string): Stage[] {
  const stages: Stage[] = [];
  for (const instruction of parseDockerfile(text)) {
    if (instruction.keyword === "FROM") {
      const words = shellWords(instruction.args).filter((word) => !word.startsWith("--"));
      const alias = words[1]?.toLowerCase() === "as" ? words[2]?.toLowerCase() : undefined;
      stages.push({
        image: (words[0] ?? "").toLowerCase(),
        instructions: [],
        ...(alias ? { alias } : {}),
      });
    } else {
      stages.at(-1)?.instructions.push(instruction);
    }
  }
  return stages;
}

/** The final stage and the stages it builds on (by alias), the first ancestor first. */
function finalChain(stages: Stage[]): Stage[] {
  const chain: Stage[] = [];
  for (let stage = stages.at(-1); stage !== undefined; ) {
    chain.unshift(stage);
    const image = stage.image;
    stage = stages.slice(0, stages.indexOf(stage)).findLast((s) => s.alias === image);
  }
  return chain;
}

/** Shell lines with `\` continuations joined, comment lines left out, each with its first line. */
function scriptLines(text: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = [];
  let current: { text: string; line: number } | undefined;
  for (const [index, raw] of splitLines(text).entries()) {
    if (current === undefined && /^\s*#/.test(raw)) continue;
    const continues = /\\\s*$/.test(raw);
    const part = continues ? raw.replace(/\\\s*$/, "") : raw;
    current = current
      ? { ...current, text: `${current.text} ${part.trim()}` }
      : { text: part.trim(), line: index + 1 };
    if (!continues) {
      if (current.text !== "") out.push(current);
      current = undefined;
    }
  }
  if (current && current.text !== "") out.push(current);
  return out;
}

/** An instruction's command words: exec form (`["a", "b"]`) as written, else split as a shell does. */
function commandWords(args: string): string[] {
  const text = args.trim();
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // Not exec form after all: Docker runs it with a shell.
    }
  }
  return shellWords(text);
}

const SHELLS = new Set(["sh", "bash", "ash", "dash", "zsh"]);

/** Shell options that take the next word as their argument (`-o pipefail`, `--rcfile <file>`). */
const SHELL_OPTION_WITH_ARGUMENT = /^(?:[-+][oO]|--rcfile|--init-file)$/;

/**
 * Where the `-c` script of the shell at `shell` in `words` is, or undefined when it runs none. A
 * short-option group's `o` and `O` each take the next word (`-co pipefail '…'`), and a `--` or a
 * lone `-` after the `-c` group ends the options.
 */
function shellScript(words: readonly string[], shell: number): number | undefined {
  for (let i = shell + 1; i < words.length; i++) {
    const word = words[i] as string;
    if (SHELL_OPTION_WITH_ARGUMENT.test(word)) {
      i++;
      continue;
    }
    if (word === "--" || word === "-" || !/^(?:[-+][a-zA-Z]+|--[a-z-]+)$/.test(word))
      return undefined;
    if (word.startsWith("--")) continue;
    const args = word.match(/[oO]/g)?.length ?? 0;
    if (!word.startsWith("-") || !word.includes("c")) {
      i += args;
      continue;
    }
    let at = i + 1 + args;
    if (words[at] === "--" || words[at] === "-") at++;
    return at < words.length ? at : undefined;
  }
  return undefined;
}

/**
 * `words` as commands: a shell's `-c` script (`sh -c '…'`, `bash -o pipefail -ec -- "…"`) and
 * `eval`'s joined arguments are commands of their own, checked the same way, down to any shell or
 * `eval` they run in turn; the outer command keeps the rest.
 */
function commandsOf(where: { file: string; line: number }, words: string[]): Command[] {
  const whole = { ...where, words, text: words.join(" ") };
  const at = words.findIndex((word) => word === "eval" || SHELLS.has(basename(word)));
  if (at === -1) return [whole];
  if (words[at] === "eval") {
    const rest = words.slice(0, at + 1);
    return [
      { ...where, words: rest, text: rest.join(" ") },
      ...commandsOf(where, shellWords(words.slice(at + 1).join(" "))),
    ];
  }
  const script = shellScript(words, at);
  if (script === undefined) return [whole];
  const rest = [...words.slice(0, script), ...words.slice(script + 1)];
  return [
    { ...where, words: rest, text: rest.join(" ") },
    ...commandsOf(where, shellWords(words[script] as string)),
  ];
}

interface Model {
  env: Map<string, EnvValue>;
  commands: Command[];
  dockerfiles: { path: string; stages: Stage[] }[];
}

function modelOf(input: PhpRuntimeConfigInput): Model {
  const env = new Map<string, EnvValue>();
  const commands: Command[] = [];
  const dockerfiles: Model["dockerfiles"] = [];
  const add = (file: string, line: number, words: string[]) =>
    commands.push(...commandsOf({ file, line }, words));
  for (const { path, content } of input.files) {
    if (isDockerfile(path)) {
      const stages = stagesOf(content);
      dockerfiles.push({ path, stages });
      for (const { instructions } of finalChain(stages)) {
        for (const { keyword, args, line } of instructions) {
          if (keyword === "ENV") {
            for (const [name, value] of envPairs(keyword, args)) {
              env.set(name, { value: value ?? "", file: path, line });
            }
          } else if (keyword === "CMD" || keyword === "ENTRYPOINT") {
            add(path, line, commandWords(args));
          } else if (keyword === "HEALTHCHECK") {
            const command = /(?:^|\s)CMD\s+(.*)$/i.exec(args)?.[1];
            if (command !== undefined) add(path, line, commandWords(command));
          }
        }
      }
    } else if (isScript(path)) {
      for (const { text, line } of scriptLines(content)) add(path, line, shellWords(text));
    }
  }
  for (const [name, value] of Object.entries(input.env ?? {})) env.set(name, { value });
  return { env, commands, dockerfiles };
}

/** The value of `--name value` or `--name=value` among `words`. */
function flagValue(words: readonly string[], name: string): string | undefined {
  for (const [index, word] of words.entries()) {
    if (word === name) return words[index + 1];
    if (word.startsWith(`${name}=`)) return word.slice(name.length + 1);
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// RoadRunner

const RR_TITLE = "RoadRunner listens where it shouldn't";

/**
 * RoadRunner's own listeners, by lower-case key (`*` is any one name), from RoadRunner's reference
 * `.rr.yaml`. Every other address in its config is a service RoadRunner connects to (`amqp.addr`,
 * `temporal.address`, `centrifuge.grpc_api_address`), which these checks leave alone.
 */
const LISTENERS = [
  "rpc.listen",
  "http.address",
  "http.ssl.address",
  "http.fcgi.address",
  "http.http3.address",
  "grpc.listen",
  "metrics.address",
  "status.address",
  "server.relay",
  "fileserver.address",
  "tcp.servers.*.addr",
  "centrifuge.proxy_address",
  "temporal.metrics.prometheus.address",
].map((key) => key.split("."));

function isListener(key: string): boolean {
  const parts = key.split(".");
  return LISTENERS.some(
    (listener) =>
      listener.length === parts.length &&
      listener.every((part, i) => part === "*" || part === parts[i]),
  );
}

/** A listener hit: `rr-rpc` for RoadRunner's RPC, `rr-listener` for the others. */
function listenerHit(key: string, problem: string, remediation: string, where: Where): Hit {
  const rpc = key === "rpc.listen";
  return {
    rule: rpc ? "rr-rpc" : "rr-listener",
    severity: "high",
    category: "exposure",
    title: rpc ? "RoadRunner's RPC isn't on loopback port 6001" : RR_TITLE,
    description: `${key} ${problem}. ${
      rpc
        ? `RoadRunner's RPC can reset and stop its workers, so it must be tcp://127.0.0.1:${RR_RPC_PORT}: reachable from outside the container it is a way in, and on another port it can collide with the app.`
        : `Only the app's HTTP port ${APP_PORT} may be reached from outside the container; RoadRunner's other listeners (RPC, metrics, status, gRPC, its workers' relay) must stay on loopback.`
    }`,
    remediation,
    ...where,
    match: key,
  };
}

/**
 * The problems with one RoadRunner listener at lower-case `key`; `raw` undefined when its value is
 * not a plain value. Findings name the key and port only, never the value.
 */
function listenerHits(
  key: string,
  raw: string | undefined,
  env: ReadonlyMap<string, EnvValue>,
  where: Where,
): Hit[] {
  const literal =
    key === "rpc.listen"
      ? `Set rpc.listen to tcp://127.0.0.1:${RR_RPC_PORT} in .rr.yaml.`
      : `Write ${key} as one literal address, such as 127.0.0.1:<port>, in .rr.yaml.`;
  if (raw === undefined) {
    return [
      listenerHit(
        key,
        "is not a plain address, so OpsCrew can't check where it listens",
        literal,
        where,
      ),
    ];
  }
  if (key === "server.relay" && !/^tcp/i.test(raw.trim())) return [];
  const listen = parseListen(substitute(raw, env));
  if (listen.socket) return [];
  const { host, port } = listen;
  if (key === "rpc.listen") {
    if (host !== undefined && isLoopback(host) && port === RR_RPC_PORT) return [];
    return [listenerHit(key, "is not loopback port 6001", literal, where)];
  }
  if (host === undefined || port === undefined) {
    return [
      listenerHit(
        key,
        "uses a variable without a value or default, so OpsCrew can't tell where it listens",
        literal,
        where,
      ),
    ];
  }
  if (Number(port) < 1024) {
    return [
      {
        rule: "rr-privileged-port",
        severity: "high",
        title: "RoadRunner listens on a privileged port",
        description: `${key} uses port ${port}, below 1024. OpsCrew runs the app as user 10001 with every capability dropped, which can't open such a port, so RoadRunner would fail to start.`,
        remediation: `Use a port above 1024 for ${key}: ${APP_PORT} for HTTP, a loopback port for anything else.`,
        ...where,
        match: key,
      },
    ];
  }
  if (port === APP_PORT) {
    if (key === "http.address") return [];
    return [
      listenerHit(
        key,
        `uses port ${APP_PORT}, the app's HTTP port, where only http.address may listen`,
        `Give ${key} another port on 127.0.0.1 in .rr.yaml.`,
        where,
      ),
    ];
  }
  if (isLoopback(host)) return [];
  return [
    listenerHit(
      key,
      `listens on port ${port} on ${host === "" ? "every interface" : "an address other than loopback"}`,
      `Bind ${key} to 127.0.0.1 in .rr.yaml (for example 127.0.0.1:${port}).`,
      where,
    ),
  ];
}

function versionHit(value: string | undefined, where: Where): Hit[] {
  if (value === "3") return [];
  return [
    {
      rule: "rr-version",
      severity: "high",
      title: 'RoadRunner config isn\'t version "3"',
      description: `The RoadRunner config ${value === undefined ? "has no version" : 'is not version "3"'}. OpsCrew's pinned RoadRunner reads only version "3" configs, and checks their listeners in that layout.`,
      remediation:
        'Set version: "3" at the top of .rr.yaml and move its settings to the version 3 layout (RoadRunner\'s upgrade guide lists the changes).',
      ...where,
      match: "version",
    },
  ];
}

interface Leaf {
  /** Dotted, lower-case: RoadRunner reads its keys without regard to case. */
  key: string;
  /** Undefined for a listener whose value is not a plain value. */
  value?: string;
  offset: number;
}

/**
 * A YAML key as RoadRunner compares it: lower case by Unicode's simple mapping, as Go's
 * `strings.ToLower` does, so the dotted capital I (U+0130) is a plain `i`, where JavaScript's
 * `toLowerCase` makes it `i` plus a combining dot.
 */
function rrKey(key: string): string {
  return key.replace(/\u0130/g, "i").toLowerCase();
}

/** The plain values of a YAML mapping, by key, and every value of a listener (a list's one by one). */
function leaves(node: unknown, prefix: string[] = []): Leaf[] {
  if (!isMap(node)) return [];
  const out: Leaf[] = [];
  for (const pair of node.items) {
    if (!isScalar(pair.key)) continue;
    const path = [...prefix, rrKey(String(pair.key.value))];
    const key = path.join(".");
    const value = pair.value;
    const offset = pair.key.range?.[0] ?? 0;
    if (isListener(key)) {
      for (const item of isSeq(value) ? value.items : [value]) {
        if (isScalar(item) && item.value === null) continue;
        out.push(
          isScalar(item) && typeof item.value !== "object"
            ? { key, value: String(item.value), offset: item.range?.[0] ?? offset }
            : { key, offset },
        );
      }
    } else if (isMap(value)) {
      out.push(...leaves(value, path));
    } else if (isScalar(value) && value.value !== null) {
      out.push({ key, value: String(value.value), offset: value.range?.[0] ?? offset });
    }
  }
  return out;
}

/** Why an RR config can't be checked as written: where, what, and how to fix it. */
interface Indirection {
  problem: string;
  remediation: string;
  offset?: number;
}

/**
 * The first anchor, alias or merge key (`<<`, a `!!merge` tag, YAML 1.1's merge symbol) in a YAML
 * document, or key that isn't a plain string, which Go's YAML reader may merge or read
 * differently. It names keys only, never values.
 */
function indirection(doc: ReturnType<typeof parseDocument>): Indirection | undefined {
  let found: Indirection | undefined;
  const plain = `Write the file as a plain YAML mapping, without anchors (&), aliases (*) or merge keys (<<), then run OpsCrew again.`;
  visit(doc, {
    Node(_, node) {
      if (found === undefined && (isAlias(node) || node.anchor !== undefined)) {
        found = {
          problem: "uses a YAML anchor or alias, which can hide a value",
          remediation: plain,
          offset: node.range?.[0],
        };
      }
    },
    Pair(_, pair, path) {
      if (found !== undefined) return;
      const key = pair.key;
      const parent = path
        .filter(isPair)
        .map((p) => (isScalar(p.key) ? rrKey(String(p.key.value)) : "?"))
        .join(".");
      const under = parent === "" ? "at the top" : `under ${parent}`;
      const offset = isScalar(key) || isMap(key) || isSeq(key) ? key.range?.[0] : undefined;
      if (
        isScalar(key) &&
        (key.value === "<<" || key.tag?.endsWith(":merge") || typeof key.value === "symbol")
      ) {
        found = {
          problem: `uses a YAML merge key (<<) ${under}, which can hide a value`,
          remediation: plain,
          offset,
        };
      } else if (!isScalar(key)) {
        found = {
          problem: `has a key ${under} that is a list or mapping, not a name`,
          remediation: "Give the key a plain name, quoted as a string, then run OpsCrew again.",
          offset,
        };
      } else if (typeof key.value !== "string") {
        const name = String(key.value);
        const full = parent === "" ? name : `${parent}.${name}`;
        found = {
          problem: `has the key ${full}, which YAML reads as a ${key.value === null ? "null" : typeof key.value}, not a name, so RoadRunner may read it differently`,
          remediation: `Quote the key as a string ("${name}"), for example a numeric pipeline name under jobs.pipelines, then run OpsCrew again.`,
          offset,
        };
      }
    },
  });
  return found;
}

function roadRunnerConfigHits(file: PhpRuntimeFile, env: ReadonlyMap<string, EnvValue>): Hit[] {
  const doc = parseDocument(file.content);
  const lineOf = lineLocator(file.content);
  const unreadable = (problem: string, line?: number, remediation?: string): Hit[] => [
    {
      rule: "rr-config",
      severity: "high",
      title: "RoadRunner config can't be checked",
      description: `${file.path} ${problem}, so OpsCrew can't check where RoadRunner listens.`,
      remediation:
        remediation ??
        `Write ${file.path} as a plain YAML mapping, without anchors (&), aliases (*) or merge keys (<<), then run OpsCrew again.`,
      file: file.path,
      ...(line !== undefined ? { line } : {}),
      match: file.content,
    },
  ];
  if (doc.errors.length > 0) {
    return unreadable("is not valid YAML", doc.errors[0]?.linePos?.[0]?.line);
  }
  if (doc.contents !== null && !isMap(doc.contents)) return unreadable("is not a YAML mapping");
  const indirect = indirection(doc);
  if (indirect !== undefined) {
    return unreadable(
      indirect.problem,
      indirect.offset === undefined ? undefined : lineOf(indirect.offset),
      indirect.remediation,
    );
  }
  // RoadRunner reads the included files after this one and lets their settings win.
  const include = isMap(doc.contents)
    ? doc.contents.items.find(
        (pair) => isScalar(pair.key) && rrKey(String(pair.key.value)) === "include",
      )
    : undefined;
  if (include !== undefined) {
    const offset = isScalar(include.key) ? include.key.range?.[0] : undefined;
    return unreadable(
      "includes other files (include), whose settings RoadRunner applies over its own",
      offset === undefined ? undefined : lineOf(offset),
      `Fold the included settings into ${file.path} and remove include, then run OpsCrew again.`,
    );
  }
  const hits: Hit[] = [];
  const all = leaves(doc.contents);
  const version = all.find((leaf) => leaf.key === "version");
  hits.push(
    ...versionHit(version?.value, {
      file: file.path,
      ...(version ? { line: lineOf(version.offset) } : {}),
    }),
  );
  for (const leaf of all) {
    const where = { file: file.path, line: lineOf(leaf.offset) };
    if (leaf.key === "server.user" || leaf.key === "server.group") {
      hits.push({
        rule: "rr-server-user",
        severity: "high",
        title: "RoadRunner switches its workers' user",
        description: `${leaf.key} in ${file.path} makes RoadRunner switch its workers to another user, which needs root. OpsCrew runs the whole container as user 10001 with every capability dropped, so the workers would fail to start.`,
        remediation: `Remove ${leaf.key} from ${file.path}; the workers already run as user 10001.`,
        ...where,
        match: leaf.key,
      });
    }
    if (isListener(leaf.key)) hits.push(...listenerHits(leaf.key, leaf.value, env, where));
  }
  return hits;
}

/** Octane's own `-o` overrides of RoadRunner's config, allowed on a command line. */
const ALLOWED_OVERRIDE = /^(?:http\.static(?:\..+)?|http\.middleware|logs(?:\..+)?)$/;

function roadRunnerCommandHits(
  command: Command,
  env: ReadonlyMap<string, EnvValue>,
  runtime: PhpRuntime,
): Hit[] {
  const hits: Hit[] = [];
  const { words } = command;
  const where = { file: command.file, line: command.line };
  for (const word of words) {
    if (word === "./rr" || word === "/app/rr") hits.push(repoBinaryHit(where, word));
  }
  const rr = words.findIndex((word, i) => basename(word) === "rr" && words.includes("serve", i));
  if (rr !== -1) {
    for (let i = rr + 1; i < words.length; i++) {
      const word = words[i] as string;
      const inline = /^(?:-o|--override)=(.*)$/.exec(word)?.[1] ?? /^-o(.+)$/.exec(word)?.[1];
      const override = inline ?? (word === "-o" || word === "--override" ? words[++i] : undefined);
      if (override === undefined) continue;
      const eq = override.indexOf("=");
      const key = (eq === -1 ? override : override.slice(0, eq)).toLowerCase();
      const value = eq === -1 ? "" : override.slice(eq + 1);
      if (ALLOWED_OVERRIDE.test(key)) continue;
      if (key === "version") hits.push(...versionHit(value, where));
      else if (isListener(key)) hits.push(...listenerHits(key, value, env, where));
      else {
        hits.push({
          rule: "rr-override",
          severity: "high",
          title: "RoadRunner setting overridden on the command line",
          description: `The command overrides ${key} with -o, past the checks OpsCrew runs on .rr.yaml. Only Octane's own overrides (http.static.*, http.middleware, logs.*) are allowed there.`,
          remediation: `Set ${key} in .rr.yaml instead of with -o on the command line.`,
          ...where,
          match: override,
        });
      }
    }
  }
  const octane = octaneCommand(command, env, runtime);
  if (octane?.server === "roadrunner") {
    const host = flagValue(octane.flags, "--rpc-host");
    const port = flagValue(octane.flags, "--rpc-port");
    if (host === undefined || !isLoopback(host) || port !== RR_RPC_PORT) {
      hits.push({
        rule: "rr-rpc",
        severity: "high",
        category: "exposure",
        title: "Octane's RoadRunner RPC isn't on loopback port 6001",
        description: `octane:start runs RoadRunner's RPC without --rpc-host=127.0.0.1 --rpc-port=${RR_RPC_PORT}. Without them Octane binds it to --host (every interface in a container) on the app's port minus 1999, where it could reset and stop the app's workers.`,
        remediation: `Pass --rpc-host=127.0.0.1 --rpc-port=${RR_RPC_PORT} to octane:start.`,
        ...where,
        match: command.text,
      });
    }
  }
  return hits;
}

function repoBinaryHit(where: Where, match: string): Hit {
  return {
    rule: "rr-repo-binary",
    severity: "high",
    title: "The repository's own rr binary would run",
    description:
      "An rr binary in the app's folder is not the RoadRunner OpsCrew pins and verifies, and Octane runs ./rr in preference to the one on the PATH.",
    remediation:
      "Delete the rr binary from the repository (and add rr to .gitignore); OpsCrew's image installs its pinned RoadRunner on the PATH.",
    ...where,
    match,
  };
}

// ---------------------------------------------------------------------------------------------
// Octane

const OCTANE_COMMAND = /^octane:(start|roadrunner|frankenphp|swoole)$/;

/** An `octane:*` command's server and the flags after it. */
function octaneCommand(
  command: Command,
  env: ReadonlyMap<string, EnvValue>,
  runtime: PhpRuntime,
): { server: string; flags: string[] } | undefined {
  const index = command.words.findIndex((word) => OCTANE_COMMAND.test(word));
  if (index === -1) return undefined;
  const flags = command.words.slice(index + 1);
  const named = OCTANE_COMMAND.exec(command.words[index] as string)?.[1];
  const server =
    named !== "start"
      ? named
      : (flagValue(flags, "--server") ??
        env.get("OCTANE_SERVER")?.value ??
        (runtime === "frankenphp-octane" ? "frankenphp" : runtime));
  return { server: server ?? runtime, flags };
}

// ---------------------------------------------------------------------------------------------
// Caddy

const ADMIN_TITLE = "Caddy's admin API isn't on loopback port 2019";

/**
 * Why the Caddy admin address `raw` (which `label` names) is wrong, or undefined when it is
 * loopback port 2019. It names the port only, never the value.
 */
function adminProblem(
  label: string,
  raw: string,
  env: ReadonlyMap<string, EnvValue>,
): string | undefined {
  const listen = parseListen(substitute(raw, env));
  if (listen.socket) return undefined;
  const { host, port } = listen;
  if (host === undefined || port === undefined) {
    return `${label} uses a variable without a value or default, so OpsCrew can't tell where it listens`;
  }
  if (!isLoopback(host)) {
    return `${label} listens on ${host === "" ? "every interface" : "an address other than loopback"}`;
  }
  if (port === APP_PORT) return `${label} takes the app's port ${APP_PORT}`;
  if (port !== CADDY_ADMIN_PORT) return `${label} is port ${port}, not ${CADDY_ADMIN_PORT}`;
  return undefined;
}

function adminHit(problem: string, where: Where, match: string): Hit {
  return {
    rule: "caddy-admin",
    severity: "high",
    category: "exposure",
    title: ADMIN_TITLE,
    description: `${problem}. Caddy's admin API changes the whole server's configuration, so it must stay on loopback, and on port ${CADDY_ADMIN_PORT}, apart from the app's port ${APP_PORT}.`,
    remediation: `Use localhost:${CADDY_ADMIN_PORT} for Caddy's admin API (CADDY_SERVER_ADMIN_PORT=${CADDY_ADMIN_PORT}, and a loopback CADDY_SERVER_ADMIN_HOST or CADDY_ADMIN when set).`,
    ...where,
    match,
  };
}

function caddyfileHits(file: PhpRuntimeFile, env: ReadonlyMap<string, EnvValue>): Hit[] {
  const hits: Hit[] = [];
  let depth = 0;
  let first = true;
  let global = false;
  let serves = false;
  for (const [index, raw] of splitLines(file.content).entries()) {
    const where = { file: file.path, line: index + 1 };
    // Caddy fills {$NAME} before it reads the file, so a value may hold whole directives.
    for (const part of splitLines(substitute(raw, env))) {
      const text = part.replace(/(?:^|\s)#.*$/, "").trim();
      if (text === "") continue;
      if (first) {
        first = false;
        if (text === "{") {
          global = true;
          depth = 1;
          continue;
        }
      }
      if (global && text.includes(UNKNOWN)) {
        hits.push(
          adminHit(
            "The Caddyfile's global options use a variable without a value or default, which could set the admin API anywhere",
            where,
            raw,
          ),
        );
        continue;
      }
      const words = text.split(/\s+/);
      const address = words[1]?.replace(/^["'`]|["'`]$/g, "");
      if (global && depth === 1 && words[0] === "admin" && address !== undefined) {
        if (address === "off") {
          hits.push({
            rule: "caddy-admin",
            severity: "high",
            title: "Caddy's admin API is off",
            description: `${file.path} turns Caddy's admin API off. Laravel Octane reloads and stops FrankenPHP through that API, so the app couldn't stop cleanly when a deploy replaces it.`,
            remediation: `Replace "admin off" with "admin localhost:${CADDY_ADMIN_PORT}" in ${file.path}.`,
            ...where,
            match: text,
          });
        } else if (address !== "{") {
          const problem = adminProblem("The Caddyfile's admin option", address, env);
          if (problem !== undefined) hits.push(adminHit(problem, where, text));
        }
      }
      if (words[0] === "file_server" || words[0] === "php_server") serves = true;
      depth += (text.match(/\{/g)?.length ?? 0) - (text.match(/\}/g)?.length ?? 0);
      if (global && depth <= 0) global = false;
    }
  }
  if (!serves) {
    hits.push({
      rule: "caddy-file-server",
      severity: "medium",
      title: "Caddyfile serves no static files",
      description: `${file.path} has neither file_server nor php_server, so FrankenPHP won't serve the files in public/ (CSS, JavaScript, images) and every one of them reaches PHP instead.`,
      remediation: `Add file_server (or php_server, which includes it) to the site block in ${file.path}.`,
      file: file.path,
      match: "file_server",
    });
  }
  return hits;
}

function caddyEnvHits(model: Model, input: PhpRuntimeConfigInput): Hit[] {
  const hits: Hit[] = [];
  const { env } = model;
  const port = env.get("CADDY_SERVER_ADMIN_PORT");
  if (port === undefined && input.runtime === "frankenphp-octane") {
    hits.push(
      adminHit(
        "CADDY_SERVER_ADMIN_PORT is not set, so Octane picks the admin port from the app's port",
        {},
        "CADDY_SERVER_ADMIN_PORT",
      ),
    );
  } else if (port !== undefined && port.value !== CADDY_ADMIN_PORT) {
    hits.push(
      adminHit(
        `CADDY_SERVER_ADMIN_PORT is not ${CADDY_ADMIN_PORT}`,
        whereOf(port),
        "CADDY_SERVER_ADMIN_PORT",
      ),
    );
  }
  const host = env.get("CADDY_SERVER_ADMIN_HOST");
  if (host !== undefined && !isLoopback(host.value)) {
    hits.push(
      adminHit(
        `CADDY_SERVER_ADMIN_HOST is ${host.value.trim() === "" ? "empty (every interface)" : "not a loopback address"}`,
        whereOf(host),
        "CADDY_SERVER_ADMIN_HOST",
      ),
    );
  }
  const admin = env.get("CADDY_ADMIN");
  const adminIssue =
    admin === undefined ? undefined : adminProblem("CADDY_ADMIN", admin.value, env);
  if (admin !== undefined && adminIssue !== undefined) {
    hits.push(adminHit(adminIssue, whereOf(admin), "CADDY_ADMIN"));
  }
  for (const command of model.commands) {
    const octane = octaneCommand(command, env, input.runtime);
    if (octane?.server !== "frankenphp") continue;
    const where = { file: command.file, line: command.line };
    const flagPort = flagValue(octane.flags, "--admin-port");
    if (flagPort !== undefined && flagPort !== CADDY_ADMIN_PORT) {
      hits.push(
        adminHit(
          `octane:start passes --admin-port other than ${CADDY_ADMIN_PORT}`,
          where,
          command.text,
        ),
      );
    }
    const flagHost = flagValue(octane.flags, "--admin-host");
    if (flagHost !== undefined && !isLoopback(flagHost)) {
      hits.push(
        adminHit("octane:start passes an --admin-host that is not loopback", where, command.text),
      );
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------
// Runtime downloads

const DOWNLOADS: readonly { label: string; pattern: RegExp }[] = [
  {
    label: "a download with curl or wget",
    pattern:
      /\b(?:curl|wget)\b.*\bhttps?:\/\/(?!(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?:[:/]|$))/i,
  },
  {
    label: "composer install, update or require",
    pattern:
      /\bcomposer(?:\.phar)?\s+(?:global\s+)?(?:install|i|update|u|upgrade|require|r|create-project)\b/,
  },
  { label: "a PECL install", pattern: /\bpecl\s+(?:install|download)\b/ },
  {
    label: "a PHP extension install",
    pattern: /\b(?:install-php-extensions|docker-php-ext-install)\b/,
  },
  {
    label: "a system package install",
    pattern: /\b(?:apt-get|apt)\s+(?:-\S+\s+)*install\b|\bapk\s+(?:-\S+\s+)*add\b/,
  },
  { label: "a Node package install", pattern: /\b(?:npm|pnpm|yarn)\s+(?:install|ci|i|add)\b/ },
  { label: "octane:install", pattern: /\boctane:install\b/ },
  { label: "RoadRunner's get-binary download", pattern: /\bget-binary\b/ },
];

function downloadHits(command: Command): Hit[] {
  const found = DOWNLOADS.find(({ pattern }) => pattern.test(command.text));
  if (found === undefined) return [];
  return [
    {
      rule: "runtime-download",
      severity: "high",
      title: "The container downloads or installs software when it starts",
      description: `What runs when the container starts includes ${found.label}. OpsCrew's PHP images run with a read-only file system and must start without the network, with only the pinned, checked software built into the image.`,
      remediation:
        "Move the install into the Dockerfile's build stages with a pinned version, so the image already holds it when the container starts.",
      file: command.file,
      line: command.line,
      match: command.text,
    },
  ];
}

// ---------------------------------------------------------------------------------------------
// PHP-FPM

const definesTrue = (content: string, name: string) =>
  new RegExp(`\\bdefine\\s*\\(\\s*['"]${name}['"]\\s*,\\s*true\\s*\\)`, "i").test(
    stripComments(content, "php"),
  );

function fpmHits(file: PhpRuntimeFile, debug: string | undefined): Hit[] {
  const hits: Hit[] = [];
  for (const [index, raw] of splitLines(file.content).entries()) {
    const entry = /^\s*([\w.[\]]+)\s*=\s*(.*?)\s*$/.exec(raw);
    if (entry === null || /^\s*[;#]/.test(raw)) continue;
    const key = (entry[1] as string).toLowerCase();
    const value = (entry[2] as string).replace(/^["']|["']$/g, "");
    const where = { file: file.path, line: index + 1 };
    if (key === "user" || key === "group") {
      hits.push({
        rule: "fpm-user",
        severity: "high",
        title: `PHP-FPM pool sets ${key}`,
        description: `${file.path} sets ${key}. OpsCrew runs PHP-FPM as user 10001 with every capability dropped, where it can't switch users; the pool must run as the container's own user.`,
        remediation: `Remove the ${key} line from ${file.path}.`,
        ...where,
        match: raw,
      });
    } else if (key === "pm.status_path" && value !== "") {
      hits.push({
        rule: "fpm-status-path",
        severity: "high",
        category: "exposure",
        title: "PHP-FPM status page is on",
        description: `${file.path} turns on PHP-FPM's status page (pm.status_path), which shows every request in flight, with its address and query, to whoever reaches it.`,
        remediation: `Remove pm.status_path from ${file.path}; health checks use the loopback-only ping.path /__fpm_ping.`,
        ...where,
        match: raw,
      });
    } else if (key === "clear_env" && /^(?:no|false|off|0)$/i.test(value)) {
      hits.push({
        rule: "fpm-clear-env",
        severity: debug === undefined ? "medium" : "high",
        title: "PHP-FPM passes the whole environment to PHP",
        description:
          debug === undefined
            ? `${file.path} sets clear_env = no, so every environment variable, secrets included, reaches PHP's $_SERVER and $_ENV, where an error page or phpinfo() could show it.`
            : `${file.path} sets clear_env = no while ${debug} is on, so the app's error pages can show every environment variable, secrets included, to visitors.`,
        remediation:
          debug === undefined
            ? `Keep it only if the app reads its settings from the environment, and keep debug output off (APP_DEBUG=false, WP_DEBUG_DISPLAY=false).`
            : `Turn ${debug} off in production, or set clear_env = yes and pass the variables PHP needs with env[NAME] lines.`,
        ...where,
        match: raw,
      });
    }
  }
  return hits;
}

const DEBUG_SETTINGS = ["APP_DEBUG", "WP_DEBUG_DISPLAY"];

/**
 * The debug setting that shows errors to visitors, when one is on: in the container's environment
 * or a pool's `env[NAME]` line (on unless Laravel reads it as false), or any of WordPress's settings
 * files (`wp-config.php`, Bedrock's `config/application.php`).
 */
function debugSetting(model: Model, files: readonly PhpRuntimeFile[]): string | undefined {
  for (const name of DEBUG_SETTINGS) {
    if (isOn(model.env.get(name)?.value)) return name;
  }
  for (const file of files.filter((f) => isFpmConfig(f.path))) {
    for (const line of splitLines(file.content)) {
      const entry = /^\s*env\[\s*(\w+)\s*\]\s*=\s*(.*?)\s*$/i.exec(line);
      const name = entry?.[1];
      if (name === undefined || !DEBUG_SETTINGS.includes(name)) continue;
      if (isOn((entry?.[2] ?? "").replace(/^["']|["']$/g, ""))) return name;
    }
  }
  const showsErrors = files.some(
    (f) =>
      (basename(f.path) === "wp-config.php" || f.path.endsWith("config/application.php")) &&
      definesTrue(f.content, "WP_DEBUG_DISPLAY"),
  );
  return showsErrors ? "WP_DEBUG_DISPLAY" : undefined;
}

// ---------------------------------------------------------------------------------------------
// Secrets and HTTPS

function composerAuthHits(model: Model): Hit[] {
  const hits: Hit[] = [];
  for (const { path, stages } of model.dockerfiles) {
    for (const { instructions } of stages) {
      for (const { keyword, args, line } of instructions) {
        if (keyword !== "ARG" && keyword !== "ENV") continue;
        if (!envPairs(keyword, args).some(([name]) => name === "COMPOSER_AUTH")) continue;
        hits.push({
          rule: "composer-auth-build",
          severity: "high",
          category: "secret",
          title: `COMPOSER_AUTH in a Dockerfile ${keyword}`,
          description: `${path} declares COMPOSER_AUTH with ${keyword}. Its value, the private Composer registries' credentials, is then kept in the image's history or environment, where anyone who pulls the image can read it.`,
          remediation:
            "Pass it as a BuildKit secret instead: RUN --mount=type=secret,id=COMPOSER_AUTH,env=COMPOSER_AUTH composer install …, and remove the ARG or ENV line.",
          file: path,
          line,
          match: `${keyword} COMPOSER_AUTH`,
        });
      }
    }
  }
  return hits;
}

function octaneHttpsHits(model: Model, input: PhpRuntimeConfigInput): Hit[] {
  if (!input.https || input.framework !== "laravel" || !OCTANE_RUNTIMES.has(input.runtime)) {
    return [];
  }
  const set = model.env.get("OCTANE_HTTPS");
  if (truthy(set?.value)) return [];
  return [
    {
      rule: "octane-https",
      severity: "high",
      title: "Octane doesn't know the app is served over HTTPS",
      description: `The app is served over HTTPS, but OCTANE_HTTPS is ${set === undefined ? "not set" : "not true"}. Octane then builds http:// links and redirects, which browsers block as mixed content or follow into a redirect loop.`,
      remediation: "Set OCTANE_HTTPS=true in the container's environment.",
      ...(set ? whereOf(set) : {}),
      match: "OCTANE_HTTPS",
    },
  ];
}

// ---------------------------------------------------------------------------------------------
// The app's own files

function trustProxiesHits(files: readonly PhpRuntimeFile[]): Hit[] {
  const boot = files.find((f) => f.path.endsWith("bootstrap/app.php"));
  const legacy = files.find((f) => f.path.endsWith("app/Http/Middleware/TrustProxies.php"));
  if (boot === undefined && legacy === undefined) return [];
  let result: { state: TrustedProxyState; detail: string; file: string } | undefined;
  for (const file of [boot, legacy]) {
    if (result !== undefined || file === undefined) continue;
    const found = inspectLaravelTrustedProxy(file.path, file.content);
    if (found !== undefined) result = { ...found, file: file.path };
  }
  result ??= {
    state: "missing",
    detail: "the app has no TrustProxies middleware",
    file: (legacy ?? boot)?.path ?? "bootstrap/app.php",
  };
  if (result.state === "safe") return [];
  const cidrs = SAFE_TRUSTED_PROXY_CIDRS.map((cidr) => `'${cidr}'`).join(", ");
  return [
    {
      rule: "trust-proxies",
      severity: "medium",
      title:
        result.state === "missing"
          ? "Laravel doesn't trust the proxy in front of it"
          : "Laravel trusts any proxy",
      description:
        result.state === "missing"
          ? `${result.detail}. Requests reach the app through OpsCrew's proxies, so without trusting them Laravel sees every visitor with the proxy's address and builds http:// links on an HTTPS site.`
          : `${result.detail}, so any client can set X-Forwarded-For and X-Forwarded-Proto and pose as another address or scheme.`,
      remediation: `Trust only the private ranges OpsCrew's proxies use: on Laravel 11 or later, $middleware->trustProxies(at: [${cidrs}]) inside ->withMiddleware() in bootstrap/app.php; on Laravel 10 or earlier, protected $proxies = [${cidrs}]; in app/Http/Middleware/TrustProxies.php.`,
      file: result.file,
      match: result.detail,
    },
  ];
}

const NOT_APP_CODE = /^(?:config|vendor|node_modules|storage|bootstrap\/cache)\//;
const ENV_CALL = /(?<![\w$>:])env\s*\(/g;

function envOutsideConfigHits(files: readonly PhpRuntimeFile[]): Hit[] {
  const hits: Hit[] = [];
  for (const file of files) {
    if (!file.path.endsWith(".php") || NOT_APP_CODE.test(file.path) || isTestFile(file.path)) {
      continue;
    }
    const code = stripComments(file.content, "php");
    const calls = [...code.matchAll(ENV_CALL)];
    const first = calls[0];
    if (first === undefined) continue;
    hits.push({
      rule: "laravel-env-outside-config",
      severity: "medium",
      title: "env() called outside config/",
      description: `${file.path} calls env() ${calls.length === 1 ? "once" : `${calls.length} times`}. OpsCrew caches Laravel's configuration when the container starts (config:cache), and once it is cached env() returns null everywhere but in config/ files.`,
      remediation:
        "Read the value in a config/ file (for example 'key' => env('KEY') in config/services.php) and use config('services.key') in the code.",
      file: file.path,
      line: lineLocator(code)(first.index),
      match: file.path,
    });
  }
  return hits;
}

function wordpressHits(files: readonly PhpRuntimeFile[]): Hit[] {
  const hits: Hit[] = [];
  const wpConfig = files.find((f) => basename(f.path) === "wp-config.php");
  const settings = files.filter(
    (f) => basename(f.path) === "wp-config.php" || f.path.endsWith("config/application.php"),
  );
  if (
    wpConfig !== undefined &&
    !settings.some((f) => definesTrue(f.content, "DISALLOW_FILE_MODS"))
  ) {
    hits.push({
      rule: "wp-file-mods",
      severity: "medium",
      title: "WordPress may change its own files",
      description: `${wpConfig.path} doesn't set DISALLOW_FILE_MODS to true, so WordPress offers plugin, theme and core updates and its file editor. OpsCrew's image is read-only, so they fail, and any change would be lost on the next deploy anyway.`,
      remediation: `Add define('DISALLOW_FILE_MODS', true); to ${wpConfig.path}, and update plugins and themes in the repository.`,
      file: wpConfig.path,
      match: wpConfig.path,
    });
  }
  for (const file of files) {
    if (basename(file.path) !== ".htaccess") continue;
    hits.push({
      rule: "wp-htaccess",
      severity: "medium",
      title: ".htaccess rules are ignored",
      description: `${file.path} holds Apache rules, which nginx and FrankenPHP never read: its redirects, rewrites and access rules don't apply.`,
      remediation: `Move the rules ${file.path} needs into the app's web server configuration, or remove the file once nothing relies on it.`,
      file: file.path,
      match: file.path,
    });
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------

/**
 * The problems with a PHP runtime's configuration, sorted by severity, then file and line. A
 * finding with severity `high` fails closed: the renderer refuses its output. A `medium` one is a
 * warning to show the user, about the app's own files OpsCrew doesn't change. Values of secrets
 * are never put into a finding.
 */
export function checkPhpRuntimeConfig(input: PhpRuntimeConfigInput): Finding[] {
  const model = modelOf(input);
  const hits: Hit[] = [];
  const { files, runtime, framework } = input;
  for (const file of files) {
    if (isRoadRunnerConfig(file.path)) hits.push(...roadRunnerConfigHits(file, model.env));
    if (isCaddyfile(file.path)) hits.push(...caddyfileHits(file, model.env));
    if (isFpmConfig(file.path)) hits.push(...fpmHits(file, debugSetting(model, files)));
    if (posix.normalize(file.path) === "rr" && runtime === "roadrunner") {
      hits.push(repoBinaryHit({ file: file.path }, file.path));
    }
  }
  for (const command of model.commands) {
    hits.push(...downloadHits(command), ...roadRunnerCommandHits(command, model.env, runtime));
  }
  hits.push(
    ...caddyEnvHits(model, input),
    ...composerAuthHits(model),
    ...octaneHttpsHits(model, input),
  );
  if (framework === "laravel") {
    hits.push(...trustProxiesHits(files));
    if (input.configCache !== false) hits.push(...envOutsideConfigHits(files));
  }
  if (framework === "wordpress") hits.push(...wordpressHits(files));
  return sortFindings(hits.map(toFinding));
}
