/**
 * Feature 084's static check of a Python runtime's configuration (T8406): the commands a container
 * starts with (a Dockerfile's final stage, start scripts, the entrypoint script OpsCrew's image
 * holds, the command Railpack starts: `railpack.json`'s or the Procfile's), its environment,
 * `gunicorn.conf.py` and, for Django, the settings. It looks for a
 * development server, a server that reloads on file changes, debug mode, forwarded headers trusted
 * from any address, and a Django `SECRET_KEY` the app would start without.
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
export interface PythonRuntimeFile extends StartFile {
  /**
   * `dockerfile`: read as a Dockerfile whatever its name, for the Dockerfile a plan builds
   * (`docker/prod`, `Dockerfile-prod`). Findings name the file's own path.
   */
  kind?: "dockerfile";
}

/** What {@link checkPythonRuntimeConfig} checks. */
export interface PythonRuntimeConfigInput {
  /** The app's framework; Django's settings are read only for `django`. */
  framework: PythonFramework;
  /**
   * The rendered files and the app's own files to check, told apart by name: Dockerfiles, and a
   * file of `kind` `dockerfile` (their final stage's `ENV`, `CMD`, `ENTRYPOINT` and `HEALTHCHECK`,
   * and a script a `COPY <<EOF` writes, as OpsCrew's entrypoint is), `*.sh` scripts (all run when
   * the container starts), `railpack.json` (its `deploy.startCommand`) and a `Procfile` (the
   * command a builder that reads it starts the web process with: its `web:` line, else as
   * Railpack chooses; not read when `railpack.json` sets the start command), `gunicorn.conf.py`, which Gunicorn reads from the folder it starts in, and Django's settings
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
  /** A fixed label for what matched, hashed into the finding's id only; never text from a file. */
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
  fastapi: "FastAPI's command",
  flask: "Flask's command",
  "manage.py": "Django's manage.py",
  "django-admin": "django-admin",
} as const;
type Server = keyof typeof SERVER_NAME;

const isServer = (word: string): word is Server => Object.hasOwn(SERVER_NAME, word);

/**
 * The server a command runs (`gunicorn …`, `python -m uvicorn …`, `exec env … daphne …`) and the
 * words after it. A flag is never the server, whatever its value (`--chdir=/app/flask`).
 */
function serverOf(words: readonly string[]): { server: Server; flags: string[] } | undefined {
  for (const [index, word] of words.entries()) {
    if (word.startsWith("-")) continue;
    const name = basename(word);
    if (isServer(name)) return { server: name, flags: words.slice(index + 1) };
  }
  return undefined;
}

/**
 * A shell line's simple commands: its words split at `;`, `&&`, `||`, `|` and `&`, also where one
 * ends a word (`--reload;`), without the comment a word starting with `#` begins. The words come
 * with their quotes removed, so a quoted word starting with `#` (`echo "# boot"`) also ends the
 * line here: a rare miss, accepted over changing the shared word splitter.
 */
function simpleCommands(words: readonly string[]): string[][] {
  const commands: string[][] = [];
  let current: string[] = [];
  for (const raw of words) {
    if (raw.startsWith("#")) break;
    const end = /(?:;;?|&&|\|\||\||&)$/.exec(raw);
    const word = end ? raw.slice(0, end.index) : raw;
    if (word !== "") current.push(word);
    if (end) {
      commands.push(current);
      current = [];
    }
  }
  commands.push(current);
  return commands.filter((command) => command.length > 0);
}

const ASSIGNMENT = /^([A-Za-z_]\w*)=(.*)$/s;

/**
 * The variables a simple command sets for what it runs: leading `NAME=value` words, and those
 * of `export` and of `env` (after `exec`, too).
 */
function assignedIn(words: readonly string[]): [name: string, value: string][] {
  const found: [string, string][] = [];
  let at = words[0] === "exec" ? 1 : 0;
  const first = words[at];
  const prefixed = first === "export" || (first !== undefined && basename(first) === "env");
  if (prefixed) at++;
  for (; at < words.length; at++) {
    const word = words[at] as string;
    const assignment = ASSIGNMENT.exec(word);
    if (assignment) found.push([assignment[1] as string, assignment[2] as string]);
    // `env`'s options (`-u NAME`, `--chdir=…`) and `export`'s bare names come between them.
    else if (!prefixed || !(word.startsWith("-") || words[at - 1] === "-u" || first === "export")) {
      break;
    }
  }
  return found;
}

/** True when a `--forwarded-allow-ips` list trusts every address. */
const trustsAny = (value: string) =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .some((entry) => entry === "*" || entry === "0.0.0.0/0" || entry === "::/0");

/** `uvicorn` marks Uvicorn's own reload, which also stops it running more than one process. */
function reloadHit(
  what: string,
  remove: string,
  where: Where,
  match: string,
  uvicorn: boolean,
): Hit {
  return {
    rule: "reload",
    severity: "high",
    title: "The server restarts when the app's files change",
    description: `${what}. Reloading is a development setting: the server watches the app's files and restarts on a change, which costs CPU and drops the requests in flight${uvicorn ? ", and Uvicorn runs one process with it whatever --workers says" : ""}.`,
    remediation: `Remove ${remove}.`,
    ...where,
    match,
  };
}

/** `remedy` is the trusted ranges written the way the source sets them. */
function forwardedHit(what: string, remedy: string, where: Where, match: string): Hit {
  return {
    rule: "forwarded-allow-ips",
    severity: "medium",
    title: "The server trusts forwarded headers from any address",
    description: `${what} trusts every address, so any client that reaches the server can set X-Forwarded-For and X-Forwarded-Proto and pose as another address or as HTTPS.`,
    remediation: `Trust only the loopback and private ranges OpsCrew's proxies use, ${remedy}, or the address of your own proxy.`,
    ...where,
    match,
  };
}

/** Flask's group options that take a value: `-A`/`--app` and `-e`/`--env-file`. */
const FLASK_VALUE_OPTIONS = new Set(["-A", "--app", "-e", "--env-file"]);

/** The command after `flask`, past its group options and their values (`--app run db upgrade`). */
function flaskSubcommand(flags: readonly string[]): string | undefined {
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index] as string;
    if (FLASK_VALUE_OPTIONS.has(flag)) index += 1;
    else if (!flag.startsWith("-")) return flag;
  }
  return undefined;
}

/** The development server a command starts, when it starts one. */
function devServer(server: Server, flags: readonly string[]): string | undefined {
  const subcommand = flags.find((flag) => !flag.startsWith("-"));
  if (server === "manage.py" || server === "django-admin") {
    return subcommand === "runserver" ? "Django's development server (runserver)" : undefined;
  }
  if (server === "flask") {
    return flaskSubcommand(flags) === "run" ? "Flask's development server (flask run)" : undefined;
  }
  if (server === "fastapi") {
    return subcommand === "dev" ? "FastAPI's development server (fastapi dev)" : undefined;
  }
  return undefined;
}

/**
 * The problems with one simple command; `from` names what holds it when that is not a file of
 * commands: an environment variable, a Procfile's command or `railpack.json`'s.
 */
function commandHits(words: readonly string[], where: Where, from?: string): Hit[] {
  const run = serverOf(words);
  if (run === undefined) return [];
  const { server, flags } = run;
  const name = SERVER_NAME[server];
  const place = from ?? where.file ?? "The start command";
  const hits: Hit[] = [];
  const development = devServer(server, flags);
  if (development !== undefined) {
    hits.push({
      rule: "dev-server",
      severity: "high",
      title: "The app is served by a development server",
      description: `${place} starts ${development}. It is made for a developer's own computer: it is not built for load or checked for security, and its makers say not to use it in production.`,
      remediation:
        "Serve the app with the runtime the plan sets (app.build.pythonRuntime, such as gunicorn or uvicorn) instead of this command.",
      ...where,
      match: `${server} development server`,
    });
  } else if (
    (server === "gunicorn" ||
      server === "uvicorn" ||
      server === "granian" ||
      server === "hypercorn" ||
      server === "fastapi") &&
    flags.includes("--reload")
  ) {
    hits.push(
      reloadHit(
        `${place} runs ${name} with --reload`,
        `--reload from ${from ?? "the start command"}`,
        where,
        `${server} --reload`,
        server === "uvicorn" || server === "fastapi",
      ),
    );
  }
  if (server === "flask" && flags.includes("--debug")) {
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
          `--forwarded-allow-ips=${TRUSTED_RANGES}`,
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

/** A command the web process starts with, and what holds it, for the findings' text. */
interface PlacedCommand extends Command {
  place: string;
}

/** A Procfile's process types with a command, each on its line (`web: gunicorn app:app`). */
function procfileTypes(content: string): { type: string; command: string; line: number }[] {
  return splitLines(content).flatMap((text, index) => {
    const entry = /^([A-Za-z0-9_-]+):(.*)$/.exec(text);
    if (!entry) return [];
    // Railpack reads the Procfile as YAML, where a command may be in quotes.
    const value = (entry[2] as string).trim();
    const quoted = /^(["'])(.*)\1$/.exec(value);
    const command = quoted ? (quoted[2] as string) : value;
    return command === "" ? [] : [{ type: entry[1] as string, command, line: index + 1 }];
  });
}

/**
 * The commands a Procfile starts the web process with: the `web:` line of the file named
 * `Procfile`. Without one, Railpack (v0.42.0, `core/providers/procfile`) starts the `worker:`
 * command, and without that one of the others, whichever its map gives first, so all of those are
 * read. Each command is on its line, and named as the Procfile's.
 */
function procfileCommands(file: PythonRuntimeFile): PlacedCommand[] {
  if (basename(file.path) !== "Procfile") return [];
  const types = procfileTypes(file.content);
  const started = (["web", "worker"] as const)
    .map((name) => types.filter(({ type }) => type === name))
    .find((found) => found.length > 0);
  return (started ?? types).flatMap(({ type, command, line }) =>
    commandsOf({ file: file.path, line }, shellWords(command)).map((found) => ({
      ...found,
      place: `${file.path}'s ${type} command`,
    })),
  );
}

/**
 * JSON as Railpack reads it (v0.42.0 runs each JSON file through hujson, `internal/utils`
 * `StandardizeJSON`: `//` and `/* *\/` comments and a comma before a closing bracket are allowed),
 * as plain JSON of the same lines: comments and those commas become blanks, strings stay as they
 * are.
 */
function standardJson(text: string): string {
  let plain = "";
  let at = 0;
  while (at < text.length) {
    const two = text.slice(at, at + 2);
    let end = at + 1;
    if (text[at] === '"') {
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      end += 1;
      plain += text.slice(at, end);
    } else if (two === "//") {
      const newline = text.indexOf("\n", at);
      end = newline < 0 ? text.length : newline;
      plain += " ".repeat(end - at);
    } else if (two === "/*" && text.includes("*/", at + 2)) {
      end = text.indexOf("*/", at + 2) + 2;
      plain += text.slice(at, end).replace(/[^\n]/g, " ");
    } else {
      plain += text[at];
    }
    at = end;
  }
  // No comment is left, so a quote now only opens or closes a string.
  return plain.replace(/"(?:[^"\\]|\\.)*"?|[^"]+/g, (part) =>
    part.startsWith('"') ? part : part.replace(/,(?=\s*[}\]])/g, " "),
  );
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The keys of `object` that Go's `encoding/json` reads as the field `name`, with their values, in
 * the file's order: a key matches in any letter case (Unicode's simple case folding, which the
 * `iu` flags apply too), and of several keys for one field, each is read over the one before.
 */
function fieldsOf(object: Record<string, unknown>, name: string): [string, unknown][] {
  const field = new RegExp(`^${name}$`, "iu");
  return Object.entries(object).filter(([key]) => field.test(key));
}

/**
 * What the file named `railpack.json` says Railpack starts: the start command
 * (`deploy.startCommand`), on the line that sets it, which Railpack runs instead of the Procfile's
 * and its own (v0.42.0, `core/generate/context.go`). Railpack reads the file with Go's
 * `encoding/json` (`core/app/app.go`), so both keys count in any letter case
 * ({@link fieldsOf}). A file OpsCrew can't read (not JSON as {@link standardJson} takes it, or
 * with a `deploy` or a start command of another kind) gives a high finding instead: the command
 * it may set can't be checked.
 */
function railpackStart(file: PythonRuntimeFile): { commands: PlacedCommand[]; hits: Hit[] } {
  if (basename(file.path) !== "railpack.json") return { commands: [], hits: [] };
  const unreadable = (why: string) => ({
    commands: [],
    hits: [
      {
        rule: "railpack-config",
        severity: "high" as const,
        title: "railpack.json can't be read",
        description: `OpsCrew can't read ${file.path}: ${why}. Railpack takes the app's start command from this file (deploy.startCommand), so OpsCrew can't check that command.`,
        remediation: `Fix ${file.path} so that it is valid JSON, or remove it.`,
        file: file.path,
        line: 1,
        match: "railpack.json unreadable",
      },
    ],
  });
  const standard = standardJson(file.content);
  let config: unknown;
  try {
    config = JSON.parse(standard);
  } catch {
    return unreadable("it is not valid JSON (comments and trailing commas are allowed)");
  }
  if (config === null) return { commands: [], hits: [] };
  if (!isObject(config)) return unreadable("it is not a JSON object");
  let command = "";
  let key = "startCommand";
  for (const [, deploy] of fieldsOf(config, "deploy")) {
    // A null leaves what an earlier key set.
    if (deploy === null) continue;
    if (!isObject(deploy)) return unreadable("its deploy is not an object");
    for (const [name, value] of fieldsOf(deploy, "startCommand")) {
      if (value === null) continue;
      if (typeof value !== "string") return unreadable("its deploy.startCommand is not text");
      command = value;
      key = name;
    }
  }
  if (command.trim() === "") return { commands: [], hits: [] };
  // The line of the key that set it (letters only, as matched), in the text without its comments,
  // which keeps the lines.
  const written = new RegExp(`"${key}"\\s*:`);
  const at = splitLines(standard).findLastIndex((text) => written.test(text));
  const commands = commandsOf({ file: file.path, line: at + 1 || 1 }, shellWords(command)).map(
    (found) => ({ ...found, place: `${file.path}'s deploy.startCommand` }),
  );
  return { commands, hits: [] };
}

// ---------------------------------------------------------------------------------------------
// The environment

/** Click's true values, which Uvicorn and Granian read their flags' variables with. */
const truthy = (value: string) => /^(?:1|true|t|yes|y|on)$/i.test(value.trim());

/** The values an app reads a debug variable as off; any other literal value may turn it on. */
const OFF_VALUES = new Set(["", "0", "false", "f", "no", "n", "off", "none", "null"]);
/** Flask's own list (`get_debug_flag`): any other value, `off` included, turns debug mode on. */
const FLASK_OFF_VALUES = new Set(["", "0", "false", "no"]);

const DJANGO_DEBUG_PAGES =
  "In debug mode Django's error pages show source code, settings and request data to anyone who triggers an error.";
const FLASK_DEBUGGER =
  "In debug mode Flask's debugger lets anyone who can reach an error page run Python code on the server, and its error pages show the app's source.";
const ANY_DEBUG_PAGES =
  "In debug mode a framework's error pages show source code, settings and request data to anyone who triggers an error.";

/** What debug mode gives away, for the framework `name` belongs to, else the app's. */
function debugRisk(name: string, framework: PythonFramework): string {
  if (name === "DJANGO_DEBUG") return DJANGO_DEBUG_PAGES;
  if (name === "FLASK_DEBUG") return FLASK_DEBUGGER;
  if (framework === "django") return DJANGO_DEBUG_PAGES;
  return framework === "flask" ? FLASK_DEBUGGER : ANY_DEBUG_PAGES;
}

const DEBUG_VARIABLES = new Set(["DEBUG", "DJANGO_DEBUG", "FLASK_DEBUG"]);
const RELOAD_VARIABLES: Readonly<Record<string, string>> = {
  UVICORN_RELOAD: "Uvicorn",
  GRANIAN_RELOAD: "Granian",
};
/** Gunicorn and Uvicorn read the first; Uvicorn reads every option from `UVICORN_<NAME>`, too. */
const FORWARDED_VARIABLES: Readonly<Record<string, string>> = {
  FORWARDED_ALLOW_IPS: "Gunicorn and Uvicorn read",
  UVICORN_FORWARDED_ALLOW_IPS: "Uvicorn reads",
};

/**
 * The problems with one variable of the app's environment. `by` is what sets it: the container's
 * environment, or the start command of a file.
 */
function variableHits(
  name: string,
  value: string,
  where: Where,
  by: string,
  framework: PythonFramework,
): Hit[] {
  if (DEBUG_VARIABLES.has(name)) {
    const off =
      name === "FLASK_DEBUG"
        ? FLASK_OFF_VALUES.has(value.toLowerCase())
        : OFF_VALUES.has(value.trim().toLowerCase());
    if (off || value.includes("$")) return [];
    return [
      {
        rule: "debug",
        severity: "high",
        title: `${name} is on in production`,
        description: `${by} turns ${name} on. ${debugRisk(name, framework)}`,
        remediation: `Remove ${name} from the production environment, or set it to false.`,
        ...where,
        match: name,
      },
    ];
  }
  const reloads = RELOAD_VARIABLES[name];
  if (reloads !== undefined) {
    if (!truthy(value)) return [];
    return [
      reloadHit(
        `${by} sets ${name}, which runs ${reloads} with --reload`,
        `${name} from the production environment`,
        where,
        name,
        reloads === "Uvicorn",
      ),
    ];
  }
  const readBy = FORWARDED_VARIABLES[name];
  if (readBy !== undefined) {
    if (!trustsAny(value)) return [];
    return [
      forwardedHit(
        `${by} sets ${name}, which ${readBy}, to a value that`,
        `${name}=${TRUSTED_RANGES}`,
        where,
        name,
      ),
    ];
  }
  if (name === "GUNICORN_CMD_ARGS") {
    return simpleCommands(shellWords(value)).flatMap((words) =>
      commandHits(["gunicorn", ...words], where, name),
    );
  }
  return [];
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
 * up to the end of its line, of the brackets it opens or of its `\` continuations. Indented ones, inside an `if` or a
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
      } else if (char === "\\") end++;
      else if (char === '"' || char === "'") quote = char;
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

/** Any string literal, triple-quoted ones included: its prefix, and the literal with its quotes. */
const ANY_LITERAL =
  /([rRbBuUfF]{0,2})("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')/g;

/**
 * True when `value` is only string literals, joined by `+`, parentheses, line continuations or
 * nothing, with something in one of them: a key written in the file. An f-string that reads a value
 * (`f"{os.environ['KEY']}"`) is not a literal.
 */
function isWritten(value: string): boolean {
  let some = false;
  const rest = value.replace(ANY_LITERAL, (whole, prefix: string, quoted: string) => {
    if (/f/i.test(prefix) && quoted.includes("{")) return whole;
    const quotes = /^(?:"""|''')/.test(quoted) ? 3 : 1;
    if (quoted.length > 2 * quotes) some = true;
    return "";
  });
  return some && /^[\s+()\\]*$/.test(rest);
}

/**
 * A value to use when the variable is missing: `default="…"`, `… or "…"`, or the second argument of
 * a call that reads the environment (`os.environ.get`, `os.getenv`, django-environ's `env` and
 * `env.str`, python-decouple's `config`). An empty one is no key: Django refuses to start with it.
 */
const FALLBACK = new RegExp(
  `(?:\\bdefault\\s*=\\s*|\\bor\\s+|(?:\\benviron\\.get|\\bgetenv|\\benv(?:\\.str)?|(?<![.\\w])config)\\(\\s*${literal("*")}\\s*,\\s*)${literal("+")}`,
);

/** A new random key made where the settings are read: Django's generator or Python's `secrets`. */
const RANDOM_KEY = /\b(?:get_random_secret_key|token_urlsafe|token_hex)\s*\(/;

const READ_FROM_ENVIRONMENT =
  'read the key from the environment with no fallback, so the app stops when it is missing: SECRET_KEY = os.environ["DJANGO_SECRET_KEY"]';

function secretKeyHits(file: PythonRuntimeFile): Hit[] {
  const hits: Hit[] = [];
  for (const { value, line } of assignments(file.content, "SECRET_KEY")) {
    const written = isWritten(value);
    if (written || FALLBACK.test(value)) {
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
        remediation: `Remove the value and ${READ_FROM_ENVIRONMENT}. If the old value was ever used in production, set a new key there.`,
        file: file.path,
        line,
        match: `SECRET_KEY ${written ? "written" : "fallback"}`,
      });
    } else if (RANDOM_KEY.test(value)) {
      hits.push({
        rule: "django-random-secret-key",
        severity: "medium",
        title: "Django's SECRET_KEY falls back to a random key",
        description: `${file.path} makes a new random SECRET_KEY when it runs. The app then starts without the real key, and every worker and every restart gets a key of its own, so sessions and signed links (password resets among them) made by one stop working in the next.`,
        remediation: `Remove the random fallback and ${READ_FROM_ENVIRONMENT}.`,
        file: file.path,
        line,
        match: "SECRET_KEY random",
      });
    }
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
        false,
      ),
    );
  }
  for (const { value, line } of assignments(file.content, "forwarded_allow_ips")) {
    const allowed = /^["']([^"'\n]*)["']$/.exec(value)?.[1];
    if (allowed === undefined || !trustsAny(allowed)) continue;
    hits.push(
      forwardedHit(
        `${file.path}, which Gunicorn reads when it starts, sets forwarded_allow_ips to a value that`,
        `forwarded_allow_ips = "${TRUSTED_RANGES}"`,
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
 * - `python-runtime/dev-server` (high): a start command that runs a development server
 *   (`manage.py runserver`, `flask run`, `fastapi dev`);
 * - `python-runtime/debug` (high): `DEBUG`, `DJANGO_DEBUG` or `FLASK_DEBUG` on in the app's
 *   environment, or `flask --debug`;
 * - `python-runtime/railpack-config` (high): a `railpack.json` that can't be read, so the start
 *   command it may set can't be checked;
 * - `python-runtime/django-secret-key` (high): Django's `SECRET_KEY` written in the settings or
 *   given a fallback value, so the app starts without the real one;
 * - `python-runtime/django-random-secret-key` (medium): a `SECRET_KEY` made at random when the
 *   settings are read, so each worker has its own;
 * - `python-runtime/forwarded-allow-ips` (medium): Gunicorn or Uvicorn trusting forwarded headers
 *   from any address (`*`, `0.0.0.0/0`, `::/0`);
 * - `python-runtime/daphne-proxy-headers` (medium): Daphne's `--proxy-headers`, which trusts any
 *   address;
 * - `python-runtime/secure-proxy-ssl-header` (medium): Django's `SECURE_PROXY_SSL_HEADER` naming a
 *   header other than `X-Forwarded-Proto`, the one OpsCrew's proxies set.
 *
 * The variables are read from the container's environment and from the start commands that set
 * them (`DEBUG=1 gunicorn …`, `export`, `env`). A finding from a Procfile or `railpack.json` names
 * the file and the line of the command. A finding names files, settings and variables, and the
 * header `SECURE_PROXY_SSL_HEADER` names when it is a plain `HTTP_…` name; it holds no other text
 * from a file, so never a secret's value.
 */
export function checkPythonRuntimeConfig(input: PythonRuntimeConfigInput): Finding[] {
  const scripts: Command[] = [];
  // The start model tells files apart by name, so a Dockerfile by another name goes in under one
  // it knows, and its commands and variables get their own path back before any finding is made.
  const renamed = new Map<string, string>();
  const own = (path: string) => renamed.get(path) ?? path;
  const files: StartFile[] = input.files.map((file) => {
    if (!isDockerfile(file.path) && file.kind !== "dockerfile") return file;
    const { dockerfile, scripts: bodies } = heredocs(file);
    for (const body of bodies) {
      for (const { text, line } of scriptLines(body)) {
        scripts.push(...commandsOf({ file: file.path, line }, shellWords(text)));
      }
    }
    if (isDockerfile(file.path)) return dockerfile;
    const known = `${file.path}.dockerfile`;
    renamed.set(known, file.path);
    return { path: known, content: dockerfile.content };
  });
  const model = startModel(files, input.env);
  // What Railpack starts: railpack.json's command, else the Procfile's.
  const railpacks = input.files.map(railpackStart);
  const hits: Hit[] = railpacks.flatMap((read) => read.hits);
  const railpack = railpacks.flatMap((read) => read.commands);
  const placed = railpack.length > 0 ? railpack : input.files.flatMap(procfileCommands);
  const commands: (Command & { place?: string })[] = [
    ...model.commands.map((command) => ({ ...command, file: own(command.file) })),
    ...scripts,
    ...placed,
  ];
  for (const { words, file, line, place } of commands) {
    for (const command of simpleCommands(words)) {
      hits.push(...commandHits(command, { file, line }, place));
      for (const [name, value] of assignedIn(command)) {
        hits.push(...variableHits(name, value, { file, line }, place ?? file, input.framework));
      }
    }
  }
  for (const [name, set] of model.env) {
    hits.push(
      ...variableHits(
        name,
        set.value,
        whereOf(set.file === undefined ? set : { ...set, file: own(set.file) }),
        "The container's environment",
        input.framework,
      ),
    );
  }
  for (const file of input.files) {
    if (basename(file.path) === "gunicorn.conf.py") hits.push(...gunicornConfHits(file));
    if (input.framework === "django" && isDjangoSettings(file.path, file.content)) {
      hits.push(...secretKeyHits(file), ...proxySslHeaderHits(file));
    }
  }
  // One finding per rule, file, line and match: a line may hit one rule twice (`if …; then …`).
  const seen = new Set<string>();
  const unique = hits.filter((hit) => {
    const key = JSON.stringify([hit.rule, hit.file, hit.line, hit.match]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return sortFindings(unique.map(toFinding));
}
