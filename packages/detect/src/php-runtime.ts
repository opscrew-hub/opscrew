import { stat } from "node:fs/promises";
import { join } from "node:path";
import { exists, isRecord, orText, readTextIfExists } from "@opscrew/core";
import { normalizeAppDir } from "./app-dir";
import { parseJson, parseYamlSafe } from "./manifests";
import { joinRel } from "./paths";
import { detectPhpNeeds } from "./php-needs";
import { stripComments } from "./trusted-proxy";

/** The PHP minors OpsCrew builds an app's image with (feature 083), oldest first. */
export const PHP_MINORS: readonly string[] = ["8.2", "8.3", "8.4", "8.5"];

/** An Octane server (`OCTANE_SERVER`). */
export type OctaneServer = "frankenphp" | "swoole" | "roadrunner";

/**
 * The PHP minor an app's image is built with, or why OpsCrew won't pick one. `from` says what
 * decided it: the PHP `composer.lock` was resolved for (`platform-override`, composer.json's
 * `config.platform.php`), the highest minor composer.json's `require.php` and composer.lock's
 * `platform.php` both allow (`constraint`), or the newest minor when neither names one (`latest`).
 */
export type PhpVersionChoice =
  | { minor: string; from: "platform-override" | "constraint" | "latest" }
  | {
      /** Why no minor fits, in plain English that says what to do next. */
      refused: string;
    };

/**
 * What decides which PHP runtime serves a PHP app (feature 083): Laravel's version, Octane and
 * its server, the Swoole extensions, RoadRunner, a WordPress layout and the PHP minor. Paths are
 * repo-relative.
 */
export interface PhpRuntimeSignals {
  /** Laravel's major version: composer.lock's `laravel/framework`, else composer.json's constraint. */
  laravelMajor?: number;
  /** Laravel Octane, when composer.json or composer.lock has `laravel/octane`. */
  octane?: {
    /** `.env.example`'s `OCTANE_SERVER`, else config/octane.php's default for it. */
    server?: OctaneServer;
    /** The app's `config/octane.php`. */
    config?: string;
  };
  /** `swoole` and `openswoole`, as composer.json or a locked package requires them (`ext-*`), sorted. */
  swooleExtensions: ("openswoole" | "swoole")[];
  roadrunner: {
    /** The locked `spiral/roadrunner-*` packages, sorted. */
    packages: string[];
    /** The app's `.rr.yaml`. */
    config?: string;
    /** True when an `rr` binary sits in the app's folder. */
    binary: boolean;
  };
  /**
   * Symfony's AssetMapper, when composer.lock installs `symfony/asset-mapper` in production (or,
   * with no composer.lock, composer.json requires it): the build compiles its assets
   * (`asset-map:compile`).
   */
  assetMapper?: {
    /** True when the app has `importmap.php`: the build installs its packages (`importmap:install`). */
    importmap: boolean;
    /**
     * `symfonycasts/tailwind-bundle` (which needs AssetMapper), installed in production: the build
     * runs `tailwind:build --minify`. From its `config/packages/symfonycasts_tailwind.yaml`:
     * `binary_version`'s major (`v3.4.17` is 3; absent when it sets none or no version) and whether
     * it names the app's own Tailwind executable (`binary`).
     */
    tailwind?: { major?: number; binary: boolean };
  };
  /**
   * A WordPress site: classic (`wp-settings.php` or `wp-config*.php` at its root), Bedrock, or
   * `composer`: WordPress installed by Composer into a folder under `public/`, which it serves
   * with its `public/wp-config.php` (WordPlate and the like).
   */
  wordpress?: {
    layout: "classic" | "bedrock" | "composer";
    /** Its `wp-config.php` (`web/wp-config.php` in Bedrock, `public/wp-config.php` for `composer`). */
    wpConfig?: string;
    /** The `.htaccess` of the folder it serves, which nginx and FrankenPHP ignore. */
    htaccess?: string;
    /**
     * For `composer`: WordPress's own folder, composer.json's `extra.wordpress-install-dir` (such
     * as `public/wp`), relative to the folder of the app's composer.json (the image's `/app`), not
     * to the repository's.
     */
    core?: string;
    /**
     * For `composer`: its uploads folder, relative like `core`: `uploads` in the content folder
     * `extra.installer-paths` puts its plugins and themes in (`public/wp-content`, WordPlate's
     * `public`), else in WordPress's own `wp-content`.
     */
    uploads?: string;
  };
  phpVersion: PhpVersionChoice;
}

const OCTANE_SERVERS: ReadonlySet<string> = new Set(["frankenphp", "swoole", "roadrunner"]);

/** A version as numbers, compared part by part; a missing part reads as zero. */
type Parts = readonly number[];

function compare(a: Parts, b: Parts): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** `parts` with part `index` raised by one and the parts after it dropped. */
const bump = (parts: Parts, index: number): number[] => [
  ...parts.slice(0, index),
  (parts[index] ?? 0) + 1,
];

/** Just above `parts` (a fourth part), for an inclusive upper or an exclusive lower bound. */
const above = (parts: Parts): number[] => [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, 1];

/**
 * The versions a constraint allows: from `low` up to (not including) `high`, none is no bound,
 * except those in the ranges `!=` takes out (`!=8.5.*`).
 */
interface Range {
  low: Parts;
  high?: Parts;
  not?: readonly Range[];
}

const COMPARATOR =
  /^(>=|<=|>|<|!=|==|=|\^|~)?v?(\d+|[*x])(?:\.(\d+|[*x]))?(?:\.(\d+|[*x]))?(?:\.\d+)?(?:-(?:dev|alpha|beta|rc)\d*)?$/i;

/**
 * One Composer comparator (`^8.2`, `<8.4`, `8.3.*`, `!=8.5.*`, `<8.4.0-dev`) as a range, else
 * undefined. A stability suffix (`-RC1`) is dropped; `!=` takes out a wildcard's releases and is
 * no bound for one release.
 */
function comparatorRange(token: string): Range | undefined {
  const match = COMPARATOR.exec(token);
  if (match === null) return undefined;
  const op = match[1] ?? "";
  const given = match.slice(2, 5).filter((part) => part !== undefined);
  const parts: number[] = [];
  for (const part of given) {
    if (!/^\d+$/.test(part)) break;
    parts.push(Number(part));
  }
  const wildcard = parts.length < given.length;
  const n = parts.length;
  if (op === "!=") {
    return wildcard && n > 0
      ? { low: [], not: [{ low: parts, high: bump(parts, n - 1) }] }
      : { low: [] };
  }
  if (n === 0) return { low: [] };
  switch (op) {
    case "^": {
      const first = parts.findIndex((part) => part !== 0);
      return { low: parts, high: bump(parts, first === -1 ? n - 1 : first) };
    }
    // Composer's tilde: `~8.2` is 8.2 up to 9, `~8.2.1` is 8.2.1 up to 8.3.
    case "~":
      return { low: parts, high: bump(parts, Math.max(n - 2, 0)) };
    case ">=":
      return { low: parts };
    case ">":
      return { low: above(parts) };
    case "<":
      return { low: [], high: parts };
    case "<=":
      return { low: [], high: above(parts) };
    default:
      return wildcard
        ? { low: parts, high: bump(parts, n - 1) }
        : { low: parts, high: above(parts) };
  }
}

/** The upper end of a hyphen range: `8.3` is `<8.4`, `8.3.2` is `<=8.3.2`. */
function hyphenUpper(high: string): string {
  const parts = high.split(".");
  if (parts.length >= 3) return `<=${high}`;
  return `<${bump(parts.map(Number), parts.length - 1).join(".")}`;
}

/**
 * The ranges a Composer constraint allows, one per alternative (`||` or `|`), each the
 * intersection of its comparators (`,` or a space); undefined when it can't be read (`dev-main`).
 */
function constraintRanges(constraint: string): Range[] | undefined {
  const ranges: Range[] = [];
  for (const alternative of constraint.replace(/@\w+/g, "").split(/\s*\|\|?\s*/)) {
    const text = alternative
      .trim()
      // A hyphen range: `8.1 - 8.3` is `>=8.1 <8.4`, `8.1 - 8.3.2` is `>=8.1 <=8.3.2`.
      .replace(
        /^(\S+)\s+-\s+(\S+)$/,
        (_all, low: string, high: string) => `>=${low} ${hyphenUpper(high)}`,
      )
      .replace(/(>=|<=|>|<|!=|==|=|\^|~)\s+/g, "$1");
    let range: Range = { low: [] };
    for (const token of text === "" ? [] : text.split(/\s*,\s*|\s+/)) {
      const next = comparatorRange(token);
      if (next === undefined) return undefined;
      const high =
        next.high === undefined || (range.high !== undefined && compare(range.high, next.high) <= 0)
          ? range.high
          : next.high;
      const not = [...(range.not ?? []), ...(next.not ?? [])];
      range = {
        low: compare(next.low, range.low) > 0 ? next.low : range.low,
        ...(high === undefined ? {} : { high }),
        ...(not.length === 0 ? {} : { not }),
      };
    }
    ranges.push(range);
  }
  return ranges;
}

/** True when `ranges` allow some release of `minor` (`8.3`). */
function allowsMinor(ranges: readonly Range[], minor: string): boolean {
  const low = minor.split(".").map(Number);
  const high = bump(low, 1);
  return ranges.some((range) => {
    const from = compare(range.low, low) > 0 ? range.low : low;
    const to = range.high !== undefined && compare(range.high, high) < 0 ? range.high : high;
    const takenOut = (range.not ?? []).some(
      (out) => compare(out.low, from) <= 0 && out.high !== undefined && compare(to, out.high) <= 0,
    );
    return compare(from, to) < 0 && !takenOut;
  });
}

/**
 * The PHP minor to build with ({@link PhpVersionChoice}), from composer.lock's
 * `platform-overrides.php` (`platformOverride`), else the highest of `minors` that composer.json's
 * `require.php` (`require`) and composer.lock's `platform.php` (`lockPlatform`) both allow.
 * `minors` are the ones OpsCrew has pinned images for, oldest first.
 */
export function phpMinorFor(
  composer: { require?: string; lockPlatform?: string; platformOverride?: string },
  minors: readonly string[] = PHP_MINORS,
): PhpVersionChoice {
  const offered = `the PHP versions OpsCrew builds (${orText([...minors])})`;
  if (composer.platformOverride !== undefined) {
    const minor = /^v?(\d+\.\d+)(?:\.|$)/.exec(composer.platformOverride)?.[1];
    if (minor !== undefined && minors.includes(minor)) return { minor, from: "platform-override" };
    return {
      refused: `composer.lock was resolved for PHP ${composer.platformOverride} (composer.json's config.platform.php), which is none of ${offered}: set config.platform.php to one of them and run composer update.`,
    };
  }
  const constraints = [composer.require, composer.lockPlatform].filter(
    (constraint): constraint is string => constraint !== undefined,
  );
  if (constraints.length === 0) {
    const newest = minors.at(-1);
    if (newest === undefined) return { refused: "OpsCrew has no PHP version to build with." };
    return { minor: newest, from: "latest" };
  }
  const parsed = constraints.map((constraint) => ({
    constraint,
    ranges: constraintRanges(constraint),
  }));
  const unread = parsed.find(({ ranges }) => ranges === undefined);
  if (unread !== undefined) {
    return {
      refused: `OpsCrew can't read the PHP constraint "${unread.constraint}" in the app's Composer files: write it as a version range such as ^8.2.`,
    };
  }
  const minor = [...minors]
    .reverse()
    .find((candidate) => parsed.every(({ ranges }) => allowsMinor(ranges ?? [], candidate)));
  if (minor !== undefined) return { minor, from: "constraint" };
  return {
    refused: `The app's PHP constraint "${constraints.join('" and "')}" allows none of ${offered}: raise it in composer.json (for example to ^8.2) and run composer update.`,
  };
}

/** A string at `key` of a JSON object, trimmed, or undefined. */
function stringAt(value: unknown, ...keys: string[]): string | undefined {
  let at = value;
  for (const key of keys) at = isRecord(at) ? at[key] : undefined;
  return typeof at === "string" && at.trim() !== "" ? at.trim() : undefined;
}

/** The packages a lock file installs in production, by lower-case name, with their versions. */
function lockedVersions(lock: unknown): Map<string, string | undefined> {
  const packages = isRecord(lock) && Array.isArray(lock.packages) ? lock.packages : [];
  const versions = new Map<string, string | undefined>();
  for (const locked of packages) {
    const name = stringAt(locked, "name");
    if (name !== undefined) versions.set(name.toLowerCase(), stringAt(locked, "version"));
  }
  return versions;
}

/** The Tailwind bundle's `binary_version` major and `binary` from its parsed config file. */
function tailwindConfig(config: unknown): { major?: number; binary: boolean } {
  const settings = isRecord(config) ? config.symfonycasts_tailwind : undefined;
  const version = isRecord(settings) ? settings.binary_version : undefined;
  const major = typeof version === "string" ? /^v?(\d+)\./.exec(version.trim())?.[1] : undefined;
  return {
    ...(major === undefined ? {} : { major: Number(major) }),
    binary: isRecord(settings) && typeof settings.binary === "string" && settings.binary !== "",
  };
}

/** The server `.env.example` sets for Octane, else the default config/octane.php gives it. */
function octaneServer(envExample: string | undefined, config: string | undefined) {
  const fromEnv = /^[ \t]*OCTANE_SERVER[ \t]*=[ \t]*["']?([\w-]+)["']?(?:[ \t]+#.*)?[ \t]*$/m.exec(
    envExample ?? "",
  )?.[1];
  if (fromEnv !== undefined && OCTANE_SERVERS.has(fromEnv)) return fromEnv as OctaneServer;
  const active = config === undefined ? "" : stripComments(config, "php");
  const fromConfig =
    /['"]server['"]\s*=>\s*env\(\s*['"]OCTANE_SERVER['"]\s*,\s*['"]([\w-]+)['"]\s*\)/.exec(
      active,
    )?.[1] ?? /['"]server['"]\s*=>\s*['"]([\w-]+)['"]/.exec(active)?.[1];
  return fromConfig !== undefined && OCTANE_SERVERS.has(fromConfig)
    ? (fromConfig as OctaneServer)
    : undefined;
}

/**
 * The PHP runtime signals ({@link PhpRuntimeSignals}) of the app in `appDir` (repo-relative,
 * default the repository root): read from the folder of its `composer.json` (the app's folder,
 * else the repository root) or, without one, from the app's folder. `minors` are the PHP minors
 * to pick from (default {@link PHP_MINORS}).
 */
export async function detectPhpRuntime(
  root: string,
  appDir = ".",
  minors: readonly string[] = PHP_MINORS,
): Promise<PhpRuntimeSignals> {
  const dir = normalizeAppDir(appDir);
  let folder = dir;
  let manifest: string | undefined;
  for (const candidate of dir === "." ? ["."] : [dir, "."]) {
    manifest = await readTextIfExists(join(root, candidate, "composer.json"));
    if (manifest !== undefined) {
      folder = candidate;
      break;
    }
  }
  const at = (name: string) => joinRel(folder, name);
  const read = (name: string) => readTextIfExists(join(root, folder, name));
  const has = (name: string) => exists(join(root, folder, name));

  const composer = parseJson(manifest);
  const require = new Map(
    Object.entries(isRecord(composer) && isRecord(composer.require) ? composer.require : {}).map(
      ([name, value]) => [name.toLowerCase(), value],
    ),
  );
  const lock = parseJson(await read("composer.lock"));
  const locked = lockedVersions(lock);

  const signals: PhpRuntimeSignals = {
    swooleExtensions: [],
    roadrunner: { packages: [], binary: await isFile(join(root, folder, "rr")) },
    phpVersion: phpMinorFor(
      {
        require: stringAt(composer, "require", "php"),
        lockPlatform: stringAt(lock, "platform", "php"),
        platformOverride: stringAt(lock, "platform-overrides", "php"),
      },
      minors,
    ),
  };

  const laravel = locked.get("laravel/framework") ?? require.get("laravel/framework");
  const major = typeof laravel === "string" ? /(\d+)/.exec(laravel)?.[1] : undefined;
  if (major !== undefined) signals.laravelMajor = Number(major);

  if (require.has("laravel/octane") || locked.has("laravel/octane")) {
    const config = (await has("config/octane.php")) ? "config/octane.php" : undefined;
    const server = octaneServer(
      await read(".env.example"),
      config === undefined ? undefined : await read(config),
    );
    signals.octane = {
      ...(server === undefined ? {} : { server }),
      ...(config === undefined ? {} : { config: at(config) }),
    };
  }

  if (manifest !== undefined) {
    const needs = await detectPhpNeeds(root, folder);
    signals.swooleExtensions = needs.extensions.filter(
      (extension): extension is "openswoole" | "swoole" =>
        extension === "swoole" || extension === "openswoole",
    );
  }

  signals.roadrunner.packages = [...locked.keys()]
    .filter((name) => name.startsWith("spiral/roadrunner-"))
    .sort();
  if (await has(".rr.yaml")) signals.roadrunner.config = at(".rr.yaml");
  // Installed in production: composer.lock's packages, else composer.json's require.
  const installed = (name: string) => (lock === undefined ? require.has(name) : locked.has(name));
  if (installed("symfony/asset-mapper")) {
    signals.assetMapper = { importmap: await has("importmap.php") };
    if (installed("symfonycasts/tailwind-bundle")) {
      signals.assetMapper.tailwind = tailwindConfig(
        parseYamlSafe(await read("config/packages/symfonycasts_tailwind.yaml")),
      );
    }
  }

  const wordpress = await wordpressLayout(has, composer);
  if (wordpress !== undefined) {
    const webRoot = WORDPRESS_WEB_ROOTS[wordpress.layout];
    const wpConfig = (await has(`${webRoot}wp-config.php`))
      ? at(`${webRoot}wp-config.php`)
      : undefined;
    const htaccess = (await has(`${webRoot}.htaccess`)) ? at(`${webRoot}.htaccess`) : undefined;
    signals.wordpress = {
      layout: wordpress.layout,
      ...(wpConfig === undefined ? {} : { wpConfig }),
      ...(htaccess === undefined ? {} : { htaccess }),
      ...wordpress.folders,
    };
  }
  return signals;
}

/** True when `path` is a file (not a folder). */
async function isFile(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isFile() === true;
}

type WordPressLayout = NonNullable<PhpRuntimeSignals["wordpress"]>["layout"];

/** The folder each WordPress layout serves, relative to the app's, with its trailing slash. */
const WORDPRESS_WEB_ROOTS: Readonly<Record<WordPressLayout, string>> = {
  classic: "",
  bedrock: "web/",
  composer: "public/",
};

/**
 * Bedrock (`config/application.php` and `web/wp-config.php`), WordPress installed by Composer
 * under `public/` (`public/wp-config.php` and composer.json's install folder there, with its
 * folders), classic WordPress (`wp-settings.php`, `wp-config.php` or `wp-config-sample.php` at the
 * root), or neither.
 */
async function wordpressLayout(
  has: (name: string) => Promise<boolean>,
  composer: unknown,
): Promise<{ layout: WordPressLayout; folders?: { core: string; uploads: string } } | undefined> {
  if ((await has("config/application.php")) && (await has("web/wp-config.php"))) {
    return { layout: "bedrock" };
  }
  if (await has("public/wp-config.php")) {
    const folders = composerWordPressFolders(composer);
    if (folders !== undefined) return { layout: "composer", folders };
  }
  for (const name of ["wp-settings.php", "wp-config.php", "wp-config-sample.php"]) {
    if (await has(name)) return { layout: "classic" };
  }
  return undefined;
}

/**
 * `path` (relative to the app's folder) as a folder in `public/`, or `public/` itself when
 * `orPublic`: without a leading `./` or a trailing slash, each segment letters, digits, `.`, `-`
 * and `_`, starting with neither `.` nor `-` (never `..`); else undefined.
 */
function publicFolder(path: string, orPublic = false): string | undefined {
  const folder = path
    .trim()
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
  const pattern = orPublic ? PUBLIC_OR_IN_IT : IN_PUBLIC;
  return pattern.test(folder) ? folder : undefined;
}

const IN_PUBLIC = /^public(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)+$/;
const PUBLIC_OR_IN_IT = /^public(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;

/**
 * WordPress's folder and its uploads folder, when composer.json's `extra.wordpress-install-dir`
 * (a folder, or a folder per core package) puts WordPress in `public/` ({@link
 * PhpRuntimeSignals}); else undefined: without the setting, Composer installs it in `wordpress/`.
 */
function composerWordPressFolders(
  composer: unknown,
): { core: string; uploads: string } | undefined {
  const extra = isRecord(composer) && isRecord(composer.extra) ? composer.extra : {};
  const setting = extra["wordpress-install-dir"];
  const dirs = isRecord(setting) ? Object.values(setting) : [setting];
  const core = dirs
    .map((dir) => (typeof dir === "string" ? publicFolder(dir) : undefined))
    .find((dir) => dir !== undefined);
  if (core === undefined) return undefined;
  const content = installerContentFolder(extra["installer-paths"]) ?? `${core}/wp-content`;
  return { core, uploads: `${content}/uploads` };
}

/** Each kind of WordPress package composer/installers installs, by the folder of its kind. */
const WORDPRESS_PACKAGE_FOLDERS = [
  ["type:wordpress-plugin", "plugins"],
  ["type:wordpress-theme", "themes"],
  ["type:wordpress-muplugin", "mu-plugins"],
] as const;

/**
 * The content folder `installer-paths` puts WordPress's plugins, themes or must-use plugins in
 * (the folder holding `plugins/{$name}`, `themes/{$name}` or `mu-plugins/{$name}`), when it is
 * `public/` or a folder in it.
 */
function installerContentFolder(paths: unknown): string | undefined {
  if (!isRecord(paths)) return undefined;
  for (const [kind, folder] of WORDPRESS_PACKAGE_FOLDERS) {
    for (const [template, selectors] of Object.entries(paths)) {
      if (!Array.isArray(selectors) || !selectors.includes(kind)) continue;
      const content = new RegExp(`^(.+)/${folder}/\\{\\$name\\}/?$`).exec(template.trim())?.[1];
      const found = content === undefined ? undefined : publicFolder(content, true);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}
