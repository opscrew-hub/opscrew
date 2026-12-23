/**
 * Feature 085's static check of a Ruby runtime's configuration (T8506): the Dockerfile that builds
 * the image, the commands the container starts with (its `CMD`, `ENTRYPOINT` and scripts, the
 * entrypoint OpsCrew's image holds included), its environment and, for Rails, the production
 * settings. It looks for a Rails key kept in the image, a development or test environment,
 * compilers left in the image, an HTTPS redirect that catches the health check, and forwarded
 * addresses trusted from anywhere.
 *
 * A `high` finding fails closed; a `medium` one is a warning to show the user. OpsCrew's own image
 * passes with neither: its renderer runs this check on every image it writes
 * (`packages/iac-templates/src/ruby/dockerfile.ts`). What only the built image shows is
 * `scanRubyImage`'s.
 */
import type { Finding, FindingCategory } from "@opscrew/contracts";
import type { RubyFramework } from "@opscrew/plan-schema";
import { envPairs, shellWords } from "../rules/config";
import { createFinding, sortFindings } from "../scan/finding";
import {
  assignedIn,
  type Command,
  commandsOf,
  commandWords,
  finalChain,
  heredocs,
  isDockerfile,
  isScript,
  type StartFile,
  scriptLines,
  simpleCommands,
  startModel,
  type Where,
  whereOf,
} from "../scan/start-commands";
import { basename, splitLines } from "../scan/text";

/** A file the checks read: its path relative to the app's folder, and its text. */
export interface RubyRuntimeFile extends StartFile {
  /**
   * `dockerfile`: read as a Dockerfile whatever its name, for the Dockerfile a plan builds
   * (`docker/prod`). Findings name the file's own path.
   */
  kind?: "dockerfile";
}

/** What {@link checkRubyRuntimeConfig} checks. */
export interface RubyRuntimeConfigInput {
  /** The app's framework; the production settings are read only for `rails`. */
  framework: RubyFramework;
  /**
   * The rendered files and the app's own files to check, told apart by name: Dockerfiles, and a
   * file of `kind` `dockerfile`; `*.sh` scripts (all run when the container starts); and
   * `config/application.rb` and `config/environments/production.rb`. A check whose files are left
   * out does not run.
   */
  files: readonly RubyRuntimeFile[];
  /** The container's environment besides the Dockerfile's `ENV` (non-secret values only). */
  env?: Readonly<Record<string, string>>;
}

const SOURCE = "opscrew-ruby-runtime";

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
    ruleId: `ruby-runtime/${hit.rule}`,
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
// Rails' keys and environment

/** The variables that hold a Rails app's keys. */
const KEYS = ["RAILS_MASTER_KEY", "SECRET_KEY_BASE"];

const keyHit = (what: string, name: string, where: Where): Hit => ({
  rule: "baked-key",
  severity: "high",
  category: "secret",
  title: `${name} is kept in the image`,
  description: `${what}, so anyone who can pull the image can read it. ${name === "SECRET_KEY_BASE" ? "With it they can forge the app's sessions and signed values" : "With it they can decrypt the app's credentials"}.`,
  remediation: `Take it out of the Dockerfile and give the running app RAILS_MASTER_KEY or SECRET_KEY_BASE as a secret variable (npx opscrew values set). To compile the assets, set SECRET_KEY_BASE_DUMMY=1 on that RUN line only. Replace the key if the image was ever pushed.`,
  ...where,
  match: name,
});

/** The finding for `name` set to `value` in the environment the app runs with. */
function variableHits(name: string, value: string, where: Where, place: string): Hit[] {
  if (KEYS.includes(name) && value !== "") {
    return [keyHit(`${place} sets ${name}`, name, where)];
  }
  if ((name === "RAILS_ENV" || name === "RACK_ENV") && isDevelopment(value)) {
    return [environmentHit(`${place} sets ${name} to ${value}`, `${name}=production`, where)];
  }
  return [];
}

const isDevelopment = (value: string | undefined): value is string =>
  value === "development" || value === "test";

const environmentHit = (what: string, remedy: string, where: Where): Hit => ({
  rule: "rails-env",
  severity: "high",
  title: "The app runs in a development environment",
  description: `${what}. Development pages show the app's source and settings to anyone who causes an error, and the app reloads its code and runs without its production settings.`,
  remediation: `Set ${remedy}.`,
  ...where,
  match: "development environment",
});

/** The commands with an option for the environment, `-e` (`-E` for rackup). */
const ENVIRONMENT_OPTION: Readonly<Record<string, RegExp>> = {
  rails: /^(?:-e|--environment)(?:=?(.+))?$/,
  puma: /^(?:-e|--environment)(?:=?(.+))?$/,
  rackup: /^(?:-E|--env)(?:=?(.+))?$/,
};

/** The findings of one simple command: the environment its option names. */
function commandHits(words: readonly string[], where: Where, place: string): Hit[] {
  const at = words.findIndex((word) => Object.hasOwn(ENVIRONMENT_OPTION, basename(word)));
  if (at === -1) return [];
  const name = basename(words[at] as string);
  // `rails runner -e` and the like name no server, but run the app in that environment too.
  for (let index = at + 1; index < words.length; index += 1) {
    const option = ENVIRONMENT_OPTION[name]?.exec(words[index] as string);
    if (!option) continue;
    const value = option[1] ?? words[index + 1];
    if (isDevelopment(value)) {
      return [
        environmentHit(`${place} starts ${name} in the ${value} environment`, "production", where),
      ];
    }
  }
  return [];
}

// ---------------------------------------------------------------------------------------------
// The Dockerfile

/** A Rails key file: `config/master.key`, `config/credentials/production.key`. */
const KEY_FILE = /(?:^|\/)(?:master\.key|credentials\/[^/]+\.key)$/;
/** Key files as the last two parts of their path, which a `COPY` glob naming keys may match. */
const KEY_SAMPLES = ["config/master.key", "credentials/production.key"];

/**
 * True for a `COPY` word that is a Rails key file or a glob for one (`config/*.key`). A broader glob
 * (`config/*`), like `COPY . .`, takes what `.dockerignore` leaves it and passes.
 */
function namesKeyFile(word: string): boolean {
  if (KEY_FILE.test(word)) return true;
  const end = word.split("/").slice(-2).join("/");
  if (!/[*?[]/.test(word) || !/master|key/.test(end)) return false;
  const pattern = end.replace(/\*+|\?|\[[^\]]*\]|[.+^${}()|\\[\]]/g, (part) => {
    if (part.startsWith("*")) return "[^/]*";
    if (part === "?") return "[^/]";
    return part.length > 1 ? part : `\\${part}`;
  });
  try {
    return KEY_SAMPLES.some((sample) => new RegExp(`^${pattern}$`).test(sample));
  } catch {
    // A character class only Docker reads.
    return false;
  }
}

/** An instruction's words without its leading `--` options, in exec form or as a shell splits them. */
const argumentWords = (args: string) => commandWords(args.trim().replace(/^(?:--\S+\s+)+/, ""));

/** The simple commands of a line of shell, a separator inside a word (`gcc&&bundle`) read too. */
const shellCommands = (text: string): string[][] =>
  commandsOf({ file: "", line: 0 }, argumentWords(text)).flatMap(({ words }) =>
    simpleCommands(words.flatMap((word) => word.replace(/;+|&&|\|\|/g, "$& ").split(" "))),
  );

/** Package managers, with the word of theirs that installs and those that take packages away. */
const PACKAGE_MANAGERS: Readonly<Record<string, { install: string; remove: RegExp }>> = {
  apt: { install: "install", remove: /^(?:purge|remove|autoremove)$/ },
  "apt-get": { install: "install", remove: /^(?:purge|remove|autoremove)$/ },
  apk: { install: "add", remove: /^del$/ },
  dnf: { install: "install", remove: /^(?:remove|autoremove)$/ },
  yum: { install: "install", remove: /^(?:remove|autoremove)$/ },
  microdnf: { install: "install", remove: /^remove$/ },
};

/**
 * The compilers a `RUN` step's shell lines install, by the install commands' own words; none when
 * the step takes packages away again.
 */
function compilersIn(texts: readonly string[]): string[] {
  const found: string[] = [];
  for (const command of texts.flatMap(shellCommands)) {
    const words = command.map((word) => word.replace(/^\(+|\)+$/g, ""));
    const at = words.findIndex((word) => Object.hasOwn(PACKAGE_MANAGERS, basename(word)));
    if (at === -1) continue;
    const manager = PACKAGE_MANAGERS[basename(words[at] as string)];
    const rest = words.slice(at + 1);
    if (rest.some((word) => manager?.remove.test(word))) return [];
    const install = rest.indexOf(manager?.install ?? "");
    if (install === -1) continue;
    found.push(
      ...rest.slice(install + 1).filter((word) => COMPILERS.has(word.replace(/=.*$/, ""))),
    );
  }
  return found;
}

/**
 * The shell lines of each `RUN <<EOF` body in `content` (a whole Dockerfile), by the line of its
 * `RUN`. The shared `heredocs` leaves these bodies out.
 */
function runBodies(content: string): Map<number, string[]> {
  const bodies = new Map<number, string[]>();
  const lines = splitLines(content);
  for (let index = 0; index < lines.length; index += 1) {
    const start = /^\s*(RUN|COPY|ADD)\b.*(?<!<)<<-?(["']?)([A-Za-z_]\w*)\2/i.exec(
      lines[index] as string,
    );
    if (!start) continue;
    let end = index + 1;
    while (end < lines.length && lines[end]?.trim() !== start[3]) end += 1;
    if (start[1]?.toUpperCase() === "RUN") {
      const body = scriptLines(lines.slice(index + 1, end).join("\n"));
      bodies.set(
        index + 1,
        body.map(({ text }) => text),
      );
    }
    index = end;
  }
  return bodies;
}

const COMPILERS = new Set([
  "build-essential",
  "build-base",
  "gcc",
  "g++",
  "gcc-c++",
  "clang",
  "make",
]);

/**
 * What a Dockerfile puts in the image, by `path`: `content` is the file without its heredocs'
 * bodies, and `bodies` those of its `RUN` steps ({@link runBodies}).
 */
function dockerfileHits(
  content: string,
  path: string,
  bodies: ReadonlyMap<number, string[]>,
): Hit[] {
  const { dockerfiles } = startModel([{ path: "Dockerfile", content }]);
  const stages = dockerfiles[0]?.stages ?? [];
  const shipped = new Set(finalChain(stages));
  const hits: Hit[] = [];
  for (const stage of stages) {
    for (const { keyword, args, line } of stage.instructions) {
      const where = { file: path, line };
      if (keyword === "ENV" && shipped.has(stage)) {
        // Each ENV, not only the value left at the end: the image's history keeps a cleared one.
        for (const [name, value] of envPairs(keyword, args)) {
          if (KEYS.includes(name)) hits.push(...variableHits(name, value ?? "", where, path));
        }
      }
      if (keyword === "ARG" || (keyword === "ENV" && !shipped.has(stage))) {
        // SECRET_KEY_BASE in a build stage is the asset build's placeholder more often than a key,
        // and `opscrew scan` reports it.
        for (const [name] of envPairs(keyword, args)) {
          if (name !== "RAILS_MASTER_KEY") continue;
          hits.push(
            keyHit(
              `${path} gives the build ${name} as ${keyword} ${name}, which is recorded with the image's build`,
              name,
              where,
            ),
          );
        }
      }
      const run = keyword === "RUN" ? [args, ...(bodies.get(line) ?? [])] : [];
      if (run.some((text) => /\bRAILS_MASTER_KEY=["']?[^\s"'$]/.test(text))) {
        hits.push(
          keyHit(`${path} writes RAILS_MASTER_KEY in a RUN step`, "RAILS_MASTER_KEY", where),
        );
      }
      if (keyword === "COPY" || keyword === "ADD") {
        const key = argumentWords(args).find(namesKeyFile);
        if (key !== undefined) {
          hits.push(
            keyHit(`${path} copies the key file ${key} into the image`, "RAILS_MASTER_KEY", where),
          );
        }
      }
      if (shipped.has(stage)) {
        const found = compilersIn(run);
        if (found.length > 0) {
          hits.push({
            rule: "compilers",
            severity: "medium",
            title: "Compilers are left in the image",
            description: `${path} installs ${found.join(", ")} in the stage the app runs from. Compilers are needed only to build the gems; in the image that runs, they let an attacker who gets in build their own tools.`,
            remediation:
              "Install the gems in a separate build stage and copy /usr/local/bundle and the app from it into a slim final stage.",
            ...where,
            match: "compilers",
          });
        }
      }
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------------------------
// Rails' production settings

/** The lines of Ruby code in `content`, comments left out. */
const rubyLines = (content: string) =>
  splitLines(content).map((line) => line.replace(/(?:^|\s)#(?!\{).*$/, ""));

interface SettingsFile {
  path: string;
  lines: string[];
}

/**
 * Where `config.<name>` is set to true, or undefined when it isn't: the last file of `settings`
 * that sets it to true or false decides, as Rails loads them.
 */
function enabledAt(settings: readonly SettingsFile[], name: string): Where | undefined {
  const set = (value: string) => new RegExp(`\\bconfig\\.${name}\\s*=\\s*${value}\\b`);
  const file = settings.findLast(({ lines }) =>
    lines.some((line) => set("(?:true|false)").test(line)),
  );
  const index = file?.lines.findIndex((line) => set("true").test(line)) ?? -1;
  return file === undefined || index === -1 ? undefined : { file: file.path, line: index + 1 };
}

/** The statement that starts on line `from`: to where its brackets close and nothing continues it. */
function statementAt(lines: readonly string[], from: number): string {
  let text = "";
  for (let index = from; index < lines.length; index += 1) {
    text += `${lines[index]}\n`;
    const open = text.match(/[[({]/g)?.length ?? 0;
    const closed = text.match(/[\])}]/g)?.length ?? 0;
    const goesOn = /(?:[=+,|&.\\]|<<)\s*$/.test(text) || /^\s*\./.test(lines[index + 1] ?? "");
    if (open <= closed && !goesOn) break;
  }
  return text;
}

/** Every IPv4 or IPv6 address as a range, whatever quotes it is in. */
const ANY_ADDRESS = /(?<![\w.:])(?:0\.0\.0\.0|::)\/0(?!\d)/;

/** The settings of a Rails app behind OpsCrew's proxies: `config/application.rb`, then production's. */
function railsHits(files: readonly RubyRuntimeFile[]): Hit[] {
  const settings = ["config/application.rb", "config/environments/production.rb"].flatMap((path) =>
    files
      .filter((file) => file.path === path)
      .map((file): SettingsFile => ({ path, lines: rubyLines(file.content) })),
  );
  const hits: Hit[] = [];
  const text = settings.flatMap((file) => file.lines).join("\n");
  const excluded = /\bconfig\.ssl_options\s*=[\s\S]*?\bexclude\b/.test(text);
  const forced = enabledAt(settings, "force_ssl");
  if (forced !== undefined && enabledAt(settings, "assume_ssl") === undefined && !excluded) {
    hits.push({
      rule: "ssl-redirect",
      severity: "medium",
      title: "Rails redirects the health check to HTTPS",
      description: `${forced.file} sets config.force_ssl without config.assume_ssl. OpsCrew's proxy ends HTTPS in front of the app and checks the app's health over plain HTTP, so Rails answers the check with a redirect instead of 200 and the deploy fails.`,
      remediation:
        'Set config.assume_ssl = true beside it (Rails 7.1 and later). On an older Rails, leave the health path out of the redirect: config.ssl_options = { redirect: { exclude: ->(request) { request.path == "/up" } } }.',
      ...forced,
      match: "force_ssl without assume_ssl",
    });
  }
  for (const { path, lines } of settings) {
    for (const [index, line] of lines.entries()) {
      if (!/\btrusted_proxies\b/.test(line)) continue;
      if (!ANY_ADDRESS.test(statementAt(lines, index))) continue;
      hits.push({
        rule: "trusted-proxies",
        severity: "medium",
        title: "Rails trusts forwarded addresses from anywhere",
        description: `${path} trusts every address as a proxy, so any client can set X-Forwarded-For and pose as another address.`,
        remediation:
          "Remove config.action_dispatch.trusted_proxies: Rails already trusts the loopback and private ranges OpsCrew's proxies use. Or name only your own proxy's addresses beside those.",
        file: path,
        line: index + 1,
        match: "trusted_proxies any address",
      });
    }
  }
  return hits;
}

/**
 * The findings of a Ruby runtime's configuration (module comment):
 *
 * - `ruby-runtime/baked-key` (high): `RAILS_MASTER_KEY` or `SECRET_KEY_BASE` in the image's or the
 *   container's plain environment, `RAILS_MASTER_KEY` as a build argument or written in a `RUN`
 *   step, or a Rails key file (`config/master.key`) copied by its name or a glob for it;
 * - `ruby-runtime/rails-env` (high): `RAILS_ENV` or `RACK_ENV` set to `development` or `test`, or a
 *   start command's option that does;
 * - `ruby-runtime/compilers` (medium): compilers installed in the stage the app runs from;
 * - `ruby-runtime/ssl-redirect` (medium): `config.force_ssl` without `config.assume_ssl`, or a
 *   redirect that leaves the health path out;
 * - `ruby-runtime/trusted-proxies` (medium): `trusted_proxies` holding every address.
 *
 * A finding names files, settings and variables; it holds no other text from a file, so never a
 * secret's value.
 */
export function checkRubyRuntimeConfig(input: RubyRuntimeConfigInput): Finding[] {
  const hits: Hit[] = [];
  const commands: Command[] = [];
  const scripts = (path: string, content: string) => {
    for (const { text, line } of scriptLines(content)) {
      commands.push(...commandsOf({ file: path, line }, shellWords(text)));
    }
  };
  for (const file of input.files) {
    if (isDockerfile(file.path) || file.kind === "dockerfile") {
      const { dockerfile, scripts: bodies } = heredocs(file);
      for (const body of bodies) scripts(file.path, body);
      hits.push(...dockerfileHits(dockerfile.content, file.path, runBodies(file.content)));
      const model = startModel([{ path: "Dockerfile", content: dockerfile.content }]);
      commands.push(...model.commands.map((command) => ({ ...command, file: file.path })));
      for (const [name, set] of model.env) {
        // `dockerfileHits` reads every ENV for the keys.
        if (KEYS.includes(name)) continue;
        hits.push(
          ...variableHits(name, set.value, { ...whereOf(set), file: file.path }, file.path),
        );
      }
    } else if (isScript(file.path)) {
      scripts(file.path, file.content);
    }
  }
  for (const { words, file, line } of commands) {
    for (const command of simpleCommands(words)) {
      hits.push(...commandHits(command, { file, line }, file));
      for (const [name, value] of assignedIn(command)) {
        // A script passes a key on (`export SECRET_KEY_BASE="$(cat …)"`); only a written one stays.
        if (KEYS.includes(name) && value.includes("$")) continue;
        hits.push(...variableHits(name, value, { file, line }, file));
      }
    }
  }
  for (const [name, value] of Object.entries(input.env ?? {})) {
    hits.push(...variableHits(name, value, {}, "The container's environment"));
  }
  if (input.framework === "rails") hits.push(...railsHits(input.files));
  return sortFindings(hits.map(toFinding));
}
