/**
 * Feature 084's static check of a Python runtime's configuration (T8406): the commands a container
 * starts with (a Dockerfile's final stage, start scripts, the entrypoint script OpsCrew's image
 * holds), its environment, `gunicorn.conf.py` and, for Django, the settings. It looks for a server
 * that reloads on file changes, debug mode, forwarded headers trusted from any address, and a
 * Django `SECRET_KEY` the app would start without.
 *
 * A `high` finding fails closed; a `medium` one is a warning to show the user. OpsCrew's own images
 * pass: Gunicorn and Uvicorn trust forwarded headers only from private and loopback ranges, and
 * Granian, Hypercorn and Daphne trust none; their renderer runs this check on every image it writes
 * (`packages/iac-templates/src/python/dockerfile.ts`).
 *
 * `DEBUG = True` written in Django's settings and `debug=True` in Flask's code are `opscrew scan`'s
 * (`config/django-debug`, `config/flask-debug`); this check reads the environment and the start
 * commands, which that scan does not.
 */

import type { Finding, FindingCategory } from "@opscrew/contracts";
import { stripComments } from "@opscrew/detect";
import type { PythonFramework } from "@opscrew/plan-schema";
import { isDjangoSettings, shellWords } from "../rules/config";
import { createFinding, sortFindings } from "../scan/finding";
import {
  type Command,
  commandsOf,
  flagValue,
  isDockerfile,
  type StartFile,
  scriptLines,
  startModel,
  type Where,
  whereOf,
} from "../scan/start-commands";
import { basename, lineLocator, splitLines } from "../scan/text";

/** A file the checks read: its path relative to the app's folder, and its text. */
export type PythonRuntimeFile = StartFile;

/** What {@link checkPythonRuntimeConfig} checks. */
export interface PythonRuntimeConfigInput {
  /** The app's framework; Django's settings are read only for `django`. */
  framework: PythonFramework;
  /**
   * The rendered files and the app's own files to check, told apart by name: Dockerfiles (their
   * final stage's `ENV`, `CMD`, `ENTRYPOINT` and `HEALTHCHECK`, and a script a `COPY <<EOF` writes,
   * as OpsCrew's entrypoint is), `*.sh` scripts (all run when the container starts),
   * `gunicorn.conf.py`, which Gunicorn reads from the folder it starts in, and Django's settings
   * (`settings.py` or a `settings/` package, without its development and test modules). A check
   * whose files are left out does not run.
   */
  files: readonly PythonRuntimeFile[];
  /** The container's environment besides the Dockerfile's `ENV` (non-secret values only). */
  env?: Readonly<Record<string, string>>;
}

const SOURCE = "opscrew-python-runtime";

/** The ranges OpsCrew's images trust forwarded headers from: loopback and private networks. */
const TRUSTED_RANGES = "127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7";

interface Hit extends Where {
  rule: string;
  severity: "high" | "medium";
  category?: FindingCategory;
  title: string;
  description: string;
  remediation: string;
  /** What matched, hashed into the finding's id only; never a value from a file. */
  match: string;
}

function toFinding(hit: Hit): Finding {
  return createFinding({
    ruleId: `python-runtime/${hit.rule}`,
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

// ---------------------------------------------------------------------------------------------
// Start commands

const SERVER_NAME = {
  gunicorn: "Gunicorn",
  uvicorn: "Uvicorn",
  granian: "Granian",
  hypercorn: "Hypercorn",
  daphne: "Daphne",
  flask: "Flask's development server",
} as const;
type Server = keyof typeof SERVER_NAME;

const isServer = (word: string): word is Server => Object.hasOwn(SERVER_NAME, word);

/** The server a command runs (`gunicorn …`, `python -m uvicorn …`, `exec env … daphne …`) and its flags. */
function serverOf(words: readonly string[]): { server: Server; flags: string[] } | undefined {
  for (const [index, word] of words.entries()) {
    const name = basename(word);
    if (isServer(name)) return { server: name, flags: words.slice(index + 1) };
  }
  return undefined;
}

/** True when a `--forwarded-allow-ips` list trusts every address. */
const trustsAny = (value: string) =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .some((entry) => entry === "*" || entry === "0.0.0.0/0" || entry === "::/0");

function reloadHit(what: string, remove: string, where: Where, match: string): Hit {
  return {
    rule: "reload",
    severity: "high",
    title: "The server restarts when the app's files change",
    description: `${what}. Reloading is a development setting: the server watches the app's files and restarts on a change, which costs CPU and drops the requests in flight, and Uvicorn runs one process with it whatever --workers says.`,
    remediation: `Remove ${remove}.`,
    ...where,
    match,
  };
}

function forwardedHit(what: string, where: Where, match: string): Hit {
  return {
    rule: "forwarded-allow-ips",
    severity: "medium",
    title: "The server trusts forwarded headers from any address",
    description: `${what} trusts every address, so any client that reaches the server can set X-Forwarded-For and X-Forwarded-Proto and pose as another address or as HTTPS.`,
    remediation: `Trust only the loopback and private ranges OpsCrew's proxies use: --forwarded-allow-ips=${TRUSTED_RANGES}, or the address of your own proxy.`,
    ...where,
    match,
  };
}

/** The problems with one start command; `from` names an environment variable that holds it. */
function commandHits(words: readonly string[], where: Where, from?: string): Hit[] {
  const run = serverOf(words);
  if (run === undefined) return [];
  const { server, flags } = run;
  const name = SERVER_NAME[server];
  const place = from ?? where.file ?? "The start command";
  const hits: Hit[] = [];
  if (server !== "daphne" && flags.includes("--reload")) {
    hits.push(
      reloadHit(
        `${place} runs ${name} with --reload`,
        `--reload from ${from ?? "the start command"}`,
        where,
        `${server} --reload`,
      ),
    );
  }
  if (server === "flask" && words.includes("--debug")) {
    hits.push({
      rule: "debug",
      severity: "high",
      title: "Flask runs in debug mode",
      description: `${place} runs Flask with --debug. Its debugger lets anyone who can reach an error page run Python code on the server, and its error pages show the app's source.`,
      remediation:
        "Remove --debug, and serve the app with a production server such as Gunicorn (pythonRuntime in the plan).",
      ...where,
      match: "flask --debug",
    });
  }
  if (server === "gunicorn" || server === "uvicorn") {
    const allowed = flagValue(flags, "--forwarded-allow-ips");
    if (allowed !== undefined && trustsAny(allowed)) {
      hits.push(
        forwardedHit(
          `${place} runs ${name} with a --forwarded-allow-ips that`,
          where,
          `${server} --forwarded-allow-ips`,
        ),
      );
    }
  }
  if (server === "daphne" && flags.includes("--proxy-headers")) {
    hits.push({
      rule: "daphne-proxy-headers",
      severity: "medium",
      title: "Daphne trusts forwarded headers from any address",
      description: `${place} runs Daphne with --proxy-headers. Daphne then takes X-Forwarded-For and X-Forwarded-Proto from any address, and has no setting for which proxies to trust, so any client that reaches it can pose as another address or as HTTPS.`,
      remediation:
        'Remove --proxy-headers. For Django to know the request came over HTTPS, set SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https") in its settings: OpsCrew\'s proxies set that header themselves.',
      ...where,
      match: "daphne --proxy-headers",
    });
  }
  return hits;
}

/**
 * A Dockerfile's scripts: the body of each `COPY <<EOF` that starts with `#!`, as OpsCrew's
 * entrypoint is written, on the lines it has in the Dockerfile. `dockerfile` is the file without
 * any heredoc's body, which is not Dockerfile instructions.
 */
function heredocs(file: PythonRuntimeFile): { dockerfile: PythonRuntimeFile; scripts: string[] } {
  const kept: string[] = [];
  const scripts: string[] = [];
  let open: { end: string; script: string[] | undefined } | undefined;
  for (const [index, line] of splitLines(file.content).entries()) {
    if (open === undefined) {
      kept.push(line);
      const start = /^\s*(RUN|COPY|ADD)\b.*(?<!<)<<-?(["']?)([A-Za-z_]\w*)\2/i.exec(line);
      if (start) {
        const copies = (start[1] as string).toUpperCase() === "COPY";
        open = {
          end: start[3] as string,
          script: copies ? new Array(index + 1).fill("") : undefined,
        };
      }
      continue;
    }
    kept.push("");
    if (line.trim() === open.end) {
      const body = open.script?.find((text) => text !== "");
      if (open.script !== undefined && body?.startsWith("#!")) scripts.push(open.script.join("\n"));
      open = undefined;
    } else {
      open.script?.push(line);
    }
  }
  return { dockerfile: { path: file.path, content: kept.join("\n") }, scripts };
}

// ---------------------------------------------------------------------------------------------
// The environment

/** Click's true values, which Uvicorn and Granian read their flags' variables with. */
const truthy = (value: string) => /^(?:1|true|t|yes|y|on)$/i.test(value.trim());

/** The values an app reads a debug variable as off; any other literal value may turn it on. */
const OFF_VALUES = new Set(["", "0", "false", "f", "no", "n", "off", "none", "null"]);
const isOn = (value: string) => !value.includes("$") && !OFF_VALUES.has(value.trim().toLowerCase());

const DEBUG_VARIABLES = ["DEBUG", "DJANGO_DEBUG", "FLASK_DEBUG"];
const RELOAD_VARIABLES = { UVICORN_RELOAD: "Uvicorn", GRANIAN_RELOAD: "Granian" } as const;

function envHits(env: ReadonlyMap<string, Where & { value: string }>): Hit[] {
  const hits: Hit[] = [];
  const set = (name: string) => {
    const found = env.get(name);
    return found === undefined ? undefined : { value: found.value, where: whereOf(found) };
  };
  for (const name of DEBUG_VARIABLES) {
    const found = set(name);
    if (found === undefined || !isOn(found.value)) continue;
    hits.push({
      rule: "debug",
      severity: "high",
      title: `${name} is on in production`,
      description: `The container's environment turns ${name} on. In debug mode Django's error pages show source code, settings and request data to anyone who triggers an error, and Flask's debugger lets them run Python code on the server.`,
      remediation: `Remove ${name} from the production environment, or set it to false.`,
      ...found.where,
      match: name,
    });
  }
  for (const [name, server] of Object.entries(RELOAD_VARIABLES)) {
    const found = set(name);
    if (found === undefined || !truthy(found.value)) continue;
    hits.push(
      reloadHit(
        `The container's environment sets ${name}, which runs ${server} with --reload`,
        `${name} from the production environment`,
        found.where,
        name,
      ),
    );
  }
  const allowed = set("FORWARDED_ALLOW_IPS");
  if (allowed !== undefined && trustsAny(allowed.value)) {
    hits.push(
      forwardedHit(
        "The container's environment sets FORWARDED_ALLOW_IPS, which Gunicorn and Uvicorn read, to a value that",
        allowed.where,
        "FORWARDED_ALLOW_IPS",
      ),
    );
  }
  const gunicornArgs = set("GUNICORN_CMD_ARGS");
  if (gunicornArgs !== undefined) {
    hits.push(
      ...commandHits(
        ["gunicorn", ...shellWords(gunicornArgs.value)],
        gunicornArgs.where,
        "GUNICORN_CMD_ARGS",
      ),
    );
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------
// Python files

interface Assignment {
  /** The assigned expression, comments removed, as written (it may span lines). */
  value: string;
  line: number;
}

/**
 * The module-level assignments to `name` in Python `text` (`NAME = …`, `NAME: type = …`), each
 * up to the end of its line or of the brackets it opens. Indented ones, inside an `if` or a
 * function, are left out.
 */
function assignments(text: string, name: string): Assignment[] {
  const code = stripComments(text, "hash");
  const lineAt = lineLocator(code);
  const found: Assignment[] = [];
  for (const match of code.matchAll(new RegExp(`^${name}[ \\t]*(?::[^=\\n]+)?=(?!=)`, "gm"))) {
    const start = match.index + match[0].length;
    let depth = 0;
    let quote: string | undefined;
    let end = start;
    for (; end < code.length; end++) {
      const char = code[end] as string;
      if (quote !== undefined) {
        if (char === "\\") end++;
        else if (char === quote || char === "\n") quote = undefined;
      } else if (char === '"' || char === "'") quote = char;
      else if ("([{".includes(char)) depth++;
      else if (")]}".includes(char)) depth--;
      else if (char === "\n" && depth <= 0) break;
    }
    found.push({ value: code.slice(start, end).trim(), line: lineAt(match.index) });
  }
  return found;
}

/** A Python string literal on one line; `+` for one with something in it. */
const literal = (some: "+" | "*") =>
  `[rRbBuUfF]{0,2}(?:"(?:\\\\.|[^"\\\\\\n])${some}"|'(?:\\\\.|[^'\\\\\\n])${some}')`;

const ONLY_A_LITERAL = new RegExp(`^${literal("+")}$`);
/**
 * A value to use when the variable is missing: `default="…"`, `… or "…"`, or the second argument of
 * a call that reads the environment (`os.environ.get`, `os.getenv`, django-environ's `env` and
 * `env.str`, python-decouple's `config`). An empty one is no key: Django refuses to start with it.
 */
const FALLBACK = new RegExp(
  `(?:\\bdefault\\s*=\\s*|\\bor\\s+|\\b(?:get|getenv|env|str|config)\\(\\s*${literal("*")}\\s*,\\s*)${literal("+")}`,
);

function secretKeyHits(file: PythonRuntimeFile): Hit[] {
  const hits: Hit[] = [];
  for (const { value, line } of assignments(file.content, "SECRET_KEY")) {
    const written = ONLY_A_LITERAL.test(value);
    if (!written && !FALLBACK.test(value)) continue;
    hits.push({
      rule: "django-secret-key",
      severity: "high",
      category: "secret",
      title: written
        ? "Django's SECRET_KEY is written in the settings"
        : "Django's SECRET_KEY has a fallback value",
      description: written
        ? `${file.path} sets SECRET_KEY to a value written in the file. Everyone who can read the repository can then sign sessions and password-reset links for the production site.`
        : `${file.path} gives SECRET_KEY a fallback value. When the variable is missing in production the app then starts with a key everyone who can read the repository knows, instead of stopping.`,
      remediation:
        'Read it from the environment with no fallback, so the app stops when it is missing: SECRET_KEY = os.environ["DJANGO_SECRET_KEY"]. If the old value was ever used in production, set a new key there.',
      file: file.path,
      line,
      match: `SECRET_KEY ${written ? "written" : "fallback"}`,
    });
  }
  return hits;
}

/** The request header a Django `HTTP_…` name stands for (`HTTP_X_FORWARDED_PROTO`: `X-Forwarded-Proto`). */
const headerName = (meta: string) =>
  meta
    .slice("HTTP_".length)
    .split("_")
    .map((part) => part.charAt(0) + part.slice(1).toLowerCase())
    .join("-");

function proxySslHeaderHits(file: PythonRuntimeFile): Hit[] {
  const hits: Hit[] = [];
  for (const { value, line } of assignments(file.content, "SECURE_PROXY_SSL_HEADER")) {
    const meta = /^[([]\s*["']([^"'\n]*)["']/.exec(value)?.[1]?.toUpperCase();
    if (meta === undefined || meta === "HTTP_X_FORWARDED_PROTO") continue;
    const header = /^HTTP_[A-Z0-9_]+$/.test(meta) ? headerName(meta) : "a header of its own";
    hits.push({
      rule: "secure-proxy-ssl-header",
      severity: "medium",
      title: "Django takes the request's scheme from a header any client can send",
      description: `${file.path} sets SECURE_PROXY_SSL_HEADER to ${header}. OpsCrew's proxies set X-Forwarded-Proto themselves and pass every other header on as the client sent it, so any client can send this one and have Django treat its request as HTTPS.`,
      remediation:
        'Use the header OpsCrew\'s proxies set: SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https").',
      file: file.path,
      line,
      match: "SECURE_PROXY_SSL_HEADER",
    });
  }
  return hits;
}

function gunicornConfHits(file: PythonRuntimeFile): Hit[] {
  const hits: Hit[] = [];
  for (const { value, line } of assignments(file.content, "reload")) {
    if (!/^True\b/.test(value)) continue;
    hits.push(
      reloadHit(
        `${file.path}, which Gunicorn reads when it starts, sets reload = True`,
        `reload = True from ${file.path}`,
        { file: file.path, line },
        "reload = True",
      ),
    );
  }
  for (const { value, line } of assignments(file.content, "forwarded_allow_ips")) {
    const allowed = /^["']([^"'\n]*)["']$/.exec(value)?.[1];
    if (allowed === undefined || !trustsAny(allowed)) continue;
    hits.push(
      forwardedHit(
        `${file.path}, which Gunicorn reads when it starts, sets forwarded_allow_ips to a value that`,
        { file: file.path, line },
        "forwarded_allow_ips",
      ),
    );
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------

/**
 * The problems with a Python runtime's configuration, sorted by severity, then file and line:
 * - `python-runtime/reload` (high): a server started with `--reload`, by its command,
 *   `GUNICORN_CMD_ARGS`, `UVICORN_RELOAD`, `GRANIAN_RELOAD` or `gunicorn.conf.py`;
 * - `python-runtime/debug` (high): `DEBUG`, `DJANGO_DEBUG` or `FLASK_DEBUG` on in the container's
 *   environment, or `flask --debug`;
 * - `python-runtime/django-secret-key` (high): Django's `SECRET_KEY` written in the settings or
 *   given a fallback value, so the app starts without the real one;
 * - `python-runtime/forwarded-allow-ips` (medium): Gunicorn or Uvicorn trusting forwarded headers
 *   from any address (`*`, `0.0.0.0/0`, `::/0`);
 * - `python-runtime/daphne-proxy-headers` (medium): Daphne's `--proxy-headers`, which trusts any
 *   address;
 * - `python-runtime/secure-proxy-ssl-header` (medium): Django's `SECURE_PROXY_SSL_HEADER` naming a
 *   header other than `X-Forwarded-Proto`, the one OpsCrew's proxies set.
 *
 * A finding names files, settings and variables, never a value read from them.
 */
export function checkPythonRuntimeConfig(input: PythonRuntimeConfigInput): Finding[] {
  const scripts: Command[] = [];
  const files = input.files.map((file) => {
    if (!isDockerfile(file.path)) return file;
    const { dockerfile, scripts: bodies } = heredocs(file);
    for (const body of bodies) {
      for (const { text, line } of scriptLines(body)) {
        scripts.push(...commandsOf({ file: file.path, line }, shellWords(text)));
      }
    }
    return dockerfile;
  });
  const model = startModel(files, input.env);
  const hits: Hit[] = [];
  for (const { words, file, line } of [...model.commands, ...scripts]) {
    hits.push(...commandHits(words, { file, line }));
  }
  hits.push(...envHits(model.env));
  for (const file of input.files) {
    if (basename(file.path) === "gunicorn.conf.py") hits.push(...gunicornConfHits(file));
    if (input.framework === "django" && isDjangoSettings(file.path, file.content)) {
      hits.push(...secretKeyHits(file), ...proxySslHeaderHits(file));
    }
  }
  return sortFindings(hits.map(toFinding));
}
