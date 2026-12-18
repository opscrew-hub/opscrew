import { join } from "node:path";
import { readTextIfExists } from "@opscrew/core";
import { normalizeAppDir } from "./app-dir";
import { readUnits } from "./manifests";
import { joinRel } from "./paths";
import { firstLine } from "./runtime-versions";

/** A production Ruby server an app can install (feature 085); `thruster` runs in front of Puma. */
export type RubyServer = "falcon" | "puma" | "thruster";

/**
 * A Rails asset pipeline, or what feeds one: importmap, Vite Ruby, jsbundling-rails and
 * cssbundling-rails (which build with Node and a package manager), and tailwindcss-rails and
 * dartsass-rails (which run standalone binaries their own gems bring).
 */
export type RubyAssetPipeline =
  | "cssbundling"
  | "dartsass"
  | "importmap"
  | "jsbundling"
  | "propshaft"
  | "sprockets"
  | "tailwindcss"
  | "vite";

/** The Ruby version an app declares, and where. */
export interface RubyVersionSignal {
  /**
   * As written, without `.ruby-version`'s `ruby-` prefix or Gemfile.lock's patch level (`p108`).
   * Another engine than CRuby follows in brackets, as Gemfile.lock writes it: `3.4.2 (jruby
   * 10.0.2.0)`, from the lockfile or the Gemfile's `engine:` and `engine_version:`.
   */
  version: string;
  /** `3.3` when `version` is an exact CRuby version (`3.3` or `3.3.6`); absent for a constraint or another Ruby. */
  minor?: string;
  from: ".ruby-version" | "Gemfile.lock" | "Gemfile";
  /** The file it is in, repo-relative. */
  file: string;
}

/**
 * What decides which server runs a Ruby app and how its image is built (feature 085): the servers,
 * Rails' major version, Bootsnap and the asset pipelines its production gems install, the Ruby
 * version it declares, and Active Storage. Paths are repo-relative.
 */
export interface RubyRuntimeSignals {
  /** The servers the app installs in production, sorted. */
  servers: RubyServer[];
  /** Rails' major version: Gemfile.lock's `railties` or `rails`, else the Gemfile's constraint. */
  railsMajor?: number;
  /** True when the app installs Bootsnap in production. */
  bootsnap: boolean;
  /** `.ruby-version`, else Gemfile.lock's `RUBY VERSION`, else the Gemfile's `ruby` line. */
  ruby?: RubyVersionSignal;
  /** The asset pipelines the app installs in production, sorted. */
  assetPipelines: RubyAssetPipeline[];
  /** True for a Rails app with `config/storage.yml`, Active Storage's services. */
  activeStorage: boolean;
}

const SERVERS: readonly RubyServer[] = ["falcon", "puma", "thruster"];

/** The gems that install each asset pipeline, the Rails integrations included. */
const PIPELINE_GEMS: Record<string, RubyAssetPipeline> = {
  "cssbundling-rails": "cssbundling",
  "dartsass-rails": "dartsass",
  "importmap-rails": "importmap",
  "jsbundling-rails": "jsbundling",
  "tailwindcss-rails": "tailwindcss",
  propshaft: "propshaft",
  sprockets: "sprockets",
  "sprockets-rails": "sprockets",
  vite_rails: "vite",
  vite_ruby: "vite",
};

/** An exact CRuby version, `3.3` or `3.3.6`, and its minor. */
const EXACT_VERSION = /^(\d+\.\d+)(?:\.\d+)?$/;

/**
 * The Ruby runtime signals ({@link RubyRuntimeSignals}) of the app in `appDir` (repo-relative,
 * default the repository root): its gems from the Gemfile and Gemfile.lock in the app's folder,
 * else the repository root's, and its `.ruby-version` from that folder, else the root.
 */
export async function detectRubyRuntime(root: string, appDir = "."): Promise<RubyRuntimeSignals> {
  const dir = normalizeAppDir(appDir);
  const read = (file: string) => readTextIfExists(join(root, ...file.split("/")));
  const signals: RubyRuntimeSignals = {
    servers: [],
    bootsnap: false,
    assetPipelines: [],
    activeStorage: false,
  };

  const folders = dir === "." ? ["."] : [dir, "."];
  let folder: string | undefined;
  for (const candidate of folders) {
    if ((await read(joinRel(candidate, "Gemfile"))) !== undefined) {
      folder = candidate;
      break;
    }
  }
  if (folder === undefined) return signals;

  const gemfile = joinRel(folder, "Gemfile");
  const [unit] = await readUnits([gemfile], read);
  const direct = (unit?.dependencies ?? []).filter((dep) => dep.ecosystem === "gem" && !dep.dev);
  const lockfile = joinRel(folder, "Gemfile.lock");
  const lock = parseLockfile((await read(lockfile)) ?? "");
  const installed = closure(
    direct.map((dep) => dep.name),
    lock.specs,
  );

  signals.servers = SERVERS.filter((server) => installed.has(server));
  signals.bootsnap = installed.has("bootsnap");
  signals.assetPipelines = [
    ...new Set(
      Object.entries(PIPELINE_GEMS)
        .filter(([gem]) => installed.has(gem))
        .map(([, pipeline]) => pipeline),
    ),
  ].sort();

  if (installed.has("rails") || installed.has("railties")) {
    const locked = lock.specs.get("railties") ?? lock.specs.get("rails");
    const constraint = direct.find((dep) => dep.name === "rails" || dep.name === "railties");
    const major =
      /^(\d+)\./.exec(locked?.version ?? "")?.[1] ??
      /^(?:~>|>=|=)?\s*(\d+)/.exec(constraint?.version ?? "")?.[1];
    if (major !== undefined) signals.railsMajor = Number(major);
    signals.activeStorage = (await read(joinRel(folder, "config/storage.yml"))) !== undefined;
  }

  const ruby = await rubyVersion(folders.slice(folders.indexOf(folder)), folder, lock.ruby, read);
  if (ruby !== undefined) signals.ruby = ruby;
  return signals;
}

/**
 * `.ruby-version` in the first of `folders` that has one, else Gemfile.lock's Ruby, else the
 * Gemfile's `ruby "…"` line in the Gemfile's `folder`.
 */
async function rubyVersion(
  folders: readonly string[],
  folder: string,
  lockRuby: string | undefined,
  read: (file: string) => Promise<string | undefined>,
): Promise<RubyVersionSignal | undefined> {
  for (const candidate of folders) {
    const file = joinRel(candidate, ".ruby-version");
    const written = firstLine(await read(file));
    if (written !== undefined) return signal(written.replace(/^ruby-/, ""), ".ruby-version", file);
  }
  if (lockRuby !== undefined) {
    // `3.3.6p108`, or `3.4.2p0 (jruby 10.0.2.0)` for another engine, whose suffix stays.
    const version = lockRuby.replace(/^(\S+?)p\d+(?=\s|$)/, "$1");
    return signal(version, "Gemfile.lock", joinRel(folder, "Gemfile.lock"));
  }
  const gemfile = joinRel(folder, "Gemfile");
  const line = GEMFILE_RUBY.exec((await read(gemfile)) ?? "");
  if (line?.[1] === undefined) return undefined;
  const options = line[2] ?? "";
  const engine = ENGINE.exec(options)?.[1];
  const engineVersion = ENGINE_VERSION.exec(options)?.[1];
  const version =
    engine === undefined || engine === "ruby"
      ? line[1].trim()
      : `${line[1].trim()} (${engine}${engineVersion === undefined ? "" : ` ${engineVersion}`})`;
  return signal(version, "Gemfile", gemfile);
}

/** The Gemfile's `ruby "3.3.6"` or `ruby("3.3.6")` line: its version and the options after it. */
const GEMFILE_RUBY = /^[ \t]*ruby[ \t(]+["']([^"']+)["']([^\r\n]*)/m;
/** A `ruby` line's `engine: "jruby"` (or `:engine => "jruby"`) option. */
const ENGINE = /(?:\bengine:|:engine[ \t]*=>)[ \t]*["']([\w.-]+)["']/;
/** A `ruby` line's `engine_version: "10.0.2.0"` option. */
const ENGINE_VERSION = /(?:\bengine_version:|:engine_version[ \t]*=>)[ \t]*["']([^"']+)["']/;

function signal(version: string, from: RubyVersionSignal["from"], file: string): RubyVersionSignal {
  const minor = EXACT_VERSION.exec(version)?.[1];
  return { version, ...(minor === undefined ? {} : { minor }), from, file };
}

/** A locked gem: its version (a platform suffix included) and the gems it depends on. */
interface LockedGem {
  version: string;
  dependencies: string[];
}

/**
 * Gemfile.lock's gems, from the `specs:` of its `GEM`, `GIT` and `PATH` sections (a gem locked
 * for several platforms merged into one), and the Ruby of its `RUBY VERSION` section.
 */
function parseLockfile(text: string): { specs: Map<string, LockedGem>; ruby?: string } {
  const specs = new Map<string, LockedGem>();
  let ruby: string | undefined;
  let section = "";
  let inSpecs = false;
  let current: LockedGem | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith(" ")) {
      section = line.trim();
      inSpecs = false;
      current = undefined;
      continue;
    }
    if (section === "RUBY VERSION") {
      ruby ??= /^\s+ruby\s+(\S.*)$/.exec(line)?.[1]?.trimEnd();
      continue;
    }
    if (line === "  specs:") {
      inSpecs = true;
      continue;
    }
    if (!inSpecs) continue;
    const gem = /^ {4}([^\s(]+) \(([^)]+)\)/.exec(line);
    if (gem?.[1] !== undefined && gem[2] !== undefined) {
      current = specs.get(gem[1]) ?? { version: gem[2], dependencies: [] };
      specs.set(gem[1], current);
      continue;
    }
    const dependency = /^ {6}([^\s(]+)/.exec(line)?.[1];
    if (dependency !== undefined) current?.dependencies.push(dependency);
  }
  return ruby === undefined ? { specs } : { specs, ruby };
}

/** `gems` and every gem they depend on in `specs`, transitively. */
function closure(gems: readonly string[], specs: ReadonlyMap<string, LockedGem>): Set<string> {
  const found = new Set<string>();
  const queue = [...gems];
  for (let gem = queue.pop(); gem !== undefined; gem = queue.pop()) {
    if (found.has(gem)) continue;
    found.add(gem);
    queue.push(...(specs.get(gem)?.dependencies ?? []));
  }
  return found;
}
