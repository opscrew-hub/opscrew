/**
 * Feature 083's `roadrunner` runtime (T8308): the image that serves a PHP app with RoadRunner, as
 * Laravel Octane's server or on its own (a standalone app with its own `.rr.yaml` and worker), as
 * uid 10001 under tini.
 *
 * tini (without `-g`: once the entrypoint has exec'd, its one child is rr) runs the shared
 * entrypoint ({@link phpEntrypointSh}), which sizes the workers (`OPSCREW_PHP_WORKERS`), prepares Laravel's
 * caches (a standalone app gets no `artisan` step) and `exec`s `rr serve -c /app/.rr.yaml`, never
 * `octane:start`, which cut the request in flight on SIGTERM (research.md, "T8303b drain-gate
 * spike"). RoadRunner reads `/app/.rr.yaml`, which OpsCrew renders ({@link PHP_ROADRUNNER_FILES}):
 * for Octane, what `octane:start`'s `-o` flags would set, layered over the app's own `.rr.yaml`
 * when it has one; for a standalone app, its own `.rr.yaml` with OpsCrew's listeners (the app on
 * 8080, the RPC on loopback 6001), the sized worker count (read from the environment, which
 * RoadRunner expands in its config) and the drain. RoadRunner's static `rr` is the pinned one,
 * copied onto the PATH.
 *
 * On SIGTERM RoadRunner stops taking requests and lets each worker finish its request for up to
 * `http.pool.destroy_timeout` (the drain seconds), within `endure.grace_period`, which leaves
 * {@link ROADRUNNER_GRACE_BUFFER_SECONDS} for the rest of the shutdown; the container's stop grace
 * (`stopGraceSecondsOf`) covers both.
 *
 * The rendered files go through `@opscrew/secops`' shared PHP runtime check: a `high` finding
 * refuses the image, a `medium` one comes back as a warning, as do RoadRunner PHP packages locked
 * at a major the pinned `rr` doesn't speak ({@link ROADRUNNER_PHP_PACKAGES}).
 */
import type { Finding } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import type { AppBuild, PhpFramework } from "@opscrew/plan-schema";
import { checkPhpRuntimeConfig, type PhpRuntimeFile } from "@opscrew/secops";
import { Document, isMap, isScalar, isSeq, type Pair, parseDocument, YAMLMap } from "yaml";
import {
  IMAGES,
  PHP_RUNTIME_IMAGES,
  type PhpMinor,
  type PinArch,
  TOOLS,
  toolDownloadUrl,
} from "../pins";
import { type PhpBuildStagesOptions, phpBuildStages } from "./build-stage";
import { heredoc } from "./dockerfile";
import { phpEntrypointEnv, phpEntrypointSh } from "./entrypoint";
import { phpExtensionLines } from "./extensions";
import { PHP_REQUEST_TIMEOUT_DEFAULT_SECONDS } from "./server";
import {
  type PhpLimits,
  type PhpSizingFields,
  phpMemoryLimitDockerfileEnv,
  phpSizerEnv,
  phpSizingIni,
} from "./sizer";

/** The stage of the PHP image with the app's extensions: the build stage and the final one start from it. */
export const PHP_ROADRUNNER_BASE_STAGE = "opscrew-php";

/** The stage that holds OpsCrew's files for the final stage. */
const FILES_STAGE = "opscrew-files";

/** Where OpsCrew's files go in the image. */
export const PHP_ROADRUNNER_FILES = {
  ini: "/usr/local/etc/php/conf.d/zz-opscrew.ini",
  entrypoint: "/usr/local/bin/opscrew-entrypoint.sh",
  /** RoadRunner's config, which replaces the app's own `.rr.yaml` in the image. */
  config: "/app/.rr.yaml",
} as const;

/**
 * The seconds RoadRunner's `endure.grace_period` adds to the drain (`http.pool.destroy_timeout`),
 * for the plugins to stop once the workers have; below the stop grace's `PHP_STOP_BUFFER_SECONDS`,
 * so RoadRunner exits before Docker's SIGKILL.
 */
export const ROADRUNNER_GRACE_BUFFER_SECONDS = 5;

/**
 * RoadRunner's PHP packages, by their Composer name, and the majors that speak the protocol of the
 * pinned `rr` (2025.1, which needs `spiral/roadrunner-worker` 3 or its successor
 * `roadrunner/worker` 3; `spiral/roadrunner-http` 3 needs that worker, and 4 needs
 * `roadrunner/worker` 3). The majors before them are for RoadRunner 2.x (Packagist, 2026-12-16).
 */
export const ROADRUNNER_PHP_PACKAGES: Readonly<Record<string, readonly number[]>> = {
  "spiral/roadrunner-worker": [3],
  "roadrunner/worker": [3],
  "spiral/roadrunner-http": [3, 4],
};

/** The port the app serves on inside its container. */
const PORT = 8080;
/** RoadRunner's RPC, pinned (T8304e's check requires it). */
const RPC_LISTEN = "tcp://127.0.0.1:6001";
/** `octane:start`'s default `--max-requests`. */
const OCTANE_MAX_REQUESTS = 500;
/** Octane's RoadRunner worker, which Composer links here. */
const OCTANE_WORKER = "/app/vendor/bin/roadrunner-worker";
/** The worker count the entrypoint's sizer exports, which RoadRunner expands in its config. */
// biome-ignore lint/suspicious/noTemplateCurlyInString: RoadRunner reads the variable.
const SIZED_WORKERS = "${OPSCREW_PHP_WORKERS}";
const OCTANE_HTTP_PACKAGE = "spiral/roadrunner-http";

/** The frameworks RoadRunner serves: Laravel through Octane, or none (a standalone app). */
export type PhpRoadRunnerFramework = Extract<PhpFramework, "laravel" | "php">;

/** The `app.build` fields the renderer reads; `phpVersion` is the PHP minor design chose. */
export interface PhpRoadRunnerBuild
  extends PhpSizingFields,
    Pick<AppBuild, "phpAuthoritativeAutoload" | "phpSkipPostAutoloadScripts"> {
  phpVersion: PhpMinor;
  phpMaxRequests?: number;
  phpRequestTimeoutSeconds?: number;
  phpConfigCache?: boolean;
}

/** What the app's repository holds for RoadRunner (detection's `roadrunner`, with the files read). */
export interface PhpRoadRunnerApp {
  /** The text of the app's own `.rr.yaml`, when it has one; a standalone app needs it. */
  config?: string;
  /** True when an `rr` binary sits in the app's folder, which is refused. */
  binary: boolean;
  /** The app's locked `spiral/roadrunner-*` and `roadrunner/*` packages, by name, with composer.lock's versions. */
  packages: Readonly<Record<string, string>>;
}

/** What {@link renderPhpRoadRunnerImage} renders. */
export interface PhpRoadRunnerOptions {
  framework: PhpRoadRunnerFramework;
  build: PhpRoadRunnerBuild;
  /** The architecture the image is built for (tini's download). */
  arch: PinArch;
  /**
   * The PHP extensions the app needs, as `install-php-extensions` names them; `sockets` (for
   * RoadRunner's worker) and, for Octane, `pcntl` are added. See {@link phpExtensionLines}.
   */
  extensions: readonly string[];
  /**
   * How long a request in flight may run on after SIGTERM, in whole seconds: the plan's
   * `drainSecondsOf`, at least the request timeout. The container's stop grace must be
   * `stopGraceSecondsOf`.
   */
  drainSeconds: number;
  roadrunner: PhpRoadRunnerApp;
  /** Detection's facts, for the shared build stage. */
  facts: PhpBuildStagesOptions["facts"];
  /** Finds the digest of a Node.js image OpsCrew has no pin for (the build stage's front end). */
  resolveImageDigest?: PhpBuildStagesOptions["resolveImageDigest"];
  /** The settings files with a package registry's token, as `PhpBuildStagesOptions` has them. */
  npmTokenFiles?: PhpBuildStagesOptions["npmTokenFiles"];
  /** The plan's CPU and memory limits, which the sizer reads when the cgroup sets none. */
  planLimits?: PhpLimits;
  /**
   * The container's other environment, non-secret values only, which the check reads with the
   * rendered files.
   */
  env?: Readonly<Record<string, string>>;
}

/** The image {@link renderPhpRoadRunnerImage} renders. */
export interface PhpRoadRunnerImage {
  dockerfile: string;
  /** OpsCrew's files the Dockerfile writes into the image, by their path there. */
  files: Readonly<Record<string, string>>;
  /** The environment the container needs: the worker sizer's and the entrypoint's. */
  env: Readonly<Record<string, string>>;
  /** The check's `medium` findings and the package warnings, to show the user. */
  warnings: readonly Finding[];
}

/**
 * The `roadrunner` image for `options` (module comment). Throws with a plain message when an input
 * can't be rendered safely, or when the shared PHP runtime check finds a `high` problem in the
 * rendered files.
 */
export function renderPhpRoadRunnerImage(options: PhpRoadRunnerOptions): PhpRoadRunnerImage {
  const { framework, build } = options;
  const octane = framework === "laravel";
  const timeout = build.phpRequestTimeoutSeconds ?? PHP_REQUEST_TIMEOUT_DEFAULT_SECONDS;
  const drain = options.drainSeconds;
  if (!Number.isInteger(drain)) {
    throw new Error(`The drain must be a whole number of seconds, not ${drain}.`);
  }
  if (drain < timeout) {
    throw new Error(
      `The drain of ${drain} seconds is shorter than the ${timeout} seconds a request may run (phpRequestTimeoutSeconds), so a stop would cut a request in flight.`,
    );
  }
  const files: Record<string, string> = {
    [PHP_ROADRUNNER_FILES.ini]: `; OpsCrew's PHP settings for RoadRunner (feature 083).\n${phpSizingIni("roadrunner")}`,
    [PHP_ROADRUNNER_FILES.entrypoint]: phpEntrypointSh({
      runtime: "roadrunner",
      framework,
      ...(build.phpConfigCache === undefined ? {} : { configCache: build.phpConfigCache }),
      webCommand: ["rr", "serve", "-c", PHP_ROADRUNNER_FILES.config],
    }),
    [PHP_ROADRUNNER_FILES.config]: roadRunnerConfig(options, timeout),
  };
  const app = phpBuildStages({
    runtime: "roadrunner",
    framework,
    base: PHP_ROADRUNNER_BASE_STAGE,
    libc: "glibc",
    facts: options.facts,
    build,
    ...(options.resolveImageDigest === undefined
      ? {}
      : { resolveImageDigest: options.resolveImageDigest }),
    ...(options.npmTokenFiles === undefined ? {} : { npmTokenFiles: options.npmTokenFiles }),
  });
  const minor = build.phpVersion;
  const extensions = [...options.extensions, "sockets", ...(octane ? ["pcntl"] : [])];
  const dockerfile = [
    `# syntax=${IMAGES.dockerfileSyntax.ref}`,
    `# Generated by OpsCrew for a ${octane ? "Laravel Octane" : "standalone RoadRunner"} app: PHP ${minor} served by`,
    '# RoadRunner (phpRuntime "roadrunner") as uid 10001 under tini, started with rr serve.',
    "",
    "# PHP's CLI on Debian with the app's PHP extensions, each pinned; the app's build starts from it.",
    `FROM ${PHP_RUNTIME_IMAGES[minor].cliDebian.ref} AS ${PHP_ROADRUNNER_BASE_STAGE}`,
    ...phpExtensionLines(minor, extensions),
    "",
    ...app.stages,
    "",
    "# OpsCrew's configuration and scripts, copied into the final stage.",
    `FROM scratch AS ${FILES_STAGE}`,
    ...Object.entries(files).flatMap(([path, content]) => heredoc(path, content)),
    "",
    `FROM ${PHP_ROADRUNNER_BASE_STAGE}`,
    "# PHP's production settings: a worker's errors go to its log, never into its replies.",
    'RUN cp "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini"',
    "# tini, PID 1, pinned by SHA-256, and RoadRunner's pinned static rr on the PATH.",
    `ADD --checksum=sha256:${TOOLS.tini.sha256[options.arch]} --chmod=755 ${toolDownloadUrl("tini", options.arch)} /usr/local/bin/tini`,
    `COPY --from=${IMAGES.roadrunner.ref} /usr/bin/rr /usr/local/bin/rr`,
    phpMemoryLimitDockerfileEnv(build),
    ...app.app,
    ...(octane
      ? [
          `RUN [ -f ${OCTANE_WORKER} ] || { echo "The app doesn't install laravel/octane, whose RoadRunner worker phpRuntime roadrunner runs: add it (composer require laravel/octane), or choose another phpRuntime." >&2; exit 1; }`,
        ]
      : []),
    "# After the app, so OpsCrew's .rr.yaml replaces the app's own; root's, as the rest of /app.",
    `COPY --from=${FILES_STAGE} / /`,
    `EXPOSE ${PORT}`,
    "STOPSIGNAL SIGTERM",
    `ENTRYPOINT ["/usr/local/bin/tini", "--", "${PHP_ROADRUNNER_FILES.entrypoint}"]`,
    "",
  ].join("\n");
  const env = {
    ...phpSizerEnv("roadrunner", build, options.planLimits),
    ...phpEntrypointEnv("roadrunner", framework),
  };
  const checked: PhpRuntimeFile[] = [
    { path: "Dockerfile", content: dockerfile },
    ...Object.entries(files).map(([path, content]) => ({ path: path.slice(1), content })),
    ...(options.roadrunner.binary ? [{ path: "rr", content: "" }] : []),
  ];
  const findings = checkPhpRuntimeConfig({
    runtime: "roadrunner",
    framework,
    ...(build.phpConfigCache === undefined ? {} : { configCache: build.phpConfigCache }),
    files: checked,
    env: { ...env, ...options.env },
  });
  const high = findings.filter((finding) => finding.severity === "high");
  if (high.length > 0) {
    throw new Error(
      [
        "OpsCrew refused the RoadRunner image it rendered for this app: OpsCrew's PHP runtime check found",
        ...high.map(
          (f) =>
            `- ${f.title}${f.file === undefined ? "" : ` (${f.file}${f.line === undefined ? "" : `:${f.line}`})`}: ${f.description} ${f.remediation}`,
        ),
      ].join("\n"),
    );
  }
  return {
    dockerfile,
    files,
    env,
    warnings: [...findings, ...packageWarnings(octane, options.roadrunner.packages)],
  };
}

/**
 * The `.rr.yaml` RoadRunner reads: the app's own (with its comments), or for an Octane app with
 * none (or an empty one, as `octane:start` leaves) a new `version: "3"` one, with OpsCrew's
 * settings set over it. Every app gets the RPC on loopback 6001, HTTP on 8080, the sized workers,
 * `phpMaxRequests` (Octane's 500 by default), the request timeout as the hard limit
 * (`exec_ttl`) and the drain; an Octane app also gets what `octane:start` passes: Octane's worker
 * and its environment, `public/` served by the `static` middleware and JSON logs on stdout.
 * Whenever the static middleware has a folder (`http.static`), its `forbid` list also holds `.php`
 * and `.htaccess`, so neither is ever served as it is. OpsCrew writes onto the app's own keys
 * whatever their case, as RoadRunner reads them, and refuses an app file with a top-level
 * `include` or two keys that differ only in case ({@link checkOwnConfig}). The app's version is
 * left as it is, for the check.
 */
function roadRunnerConfig(options: PhpRoadRunnerOptions, timeout: number): string {
  const { framework, build } = options;
  const octane = framework === "laravel";
  const own = options.roadrunner.config;
  const parsed = own === undefined ? undefined : parseDocument(own);
  if (parsed !== undefined && parsed.errors.length > 0) {
    const line = parsed.errors[0]?.linePos?.[0]?.line;
    throw new Error(
      `The app's .rr.yaml is not valid YAML${line === undefined ? "" : ` (line ${line})`}: fix it, then run OpsCrew again.`,
    );
  }
  const empty = parsed === undefined || parsed.contents === null;
  if (empty && !octane) {
    throw new Error(
      "A RoadRunner app without Laravel Octane needs its own .rr.yaml (version 3), which names its worker (server.command): add it to the app's folder.",
    );
  }
  if (!empty && !isMap(parsed.contents)) {
    throw new Error(
      "The app's .rr.yaml is not a YAML mapping: write it as RoadRunner's settings by name.",
    );
  }
  const doc = empty ? new Document({ version: "3" }) : parsed;
  if (!empty) checkOwnConfig(doc.contents as YAMLMap);
  doc.commentBefore = empty
    ? " Generated by OpsCrew (feature 083): the settings Laravel Octane would give RoadRunner."
    : [" OpsCrew (feature 083) set its listeners, workers and drain here.", doc.commentBefore]
        .filter((line) => line !== undefined && line !== null)
        .join("\n");
  const root = doc.contents as YAMLMap;
  const set = (path: string, value: unknown) => setIn(doc, root, path.split("."), value);
  const maxRequests = build.phpMaxRequests ?? (octane ? OCTANE_MAX_REQUESTS : undefined);
  set("rpc.listen", RPC_LISTEN);
  if (octane) {
    set("server.command", `php ${OCTANE_WORKER}`);
    set("server.env.APP_BASE_PATH", "/app");
    set("server.env.LARAVEL_OCTANE", "1");
  }
  set("http.address", `0.0.0.0:${PORT}`);
  if (octane) {
    set("http.middleware", ["static"]);
    set("http.static.dir", "/app/public");
  }
  // Whenever RoadRunner's static middleware has a folder, never a PHP file's source from it.
  const serving = mapAt(root, ["http", "static"]);
  if (serving !== undefined) {
    const forbid = pairOf(serving, "forbid")?.value;
    if (
      forbid !== undefined &&
      forbid !== null &&
      !(isScalar(forbid) && forbid.value === null) &&
      !isSeq(forbid)
    ) {
      throw new Error(
        "The app's .rr.yaml sets http.static.forbid to a value, where RoadRunner expects a list of file endings: fix http.static.forbid in .rr.yaml, then run OpsCrew again.",
      );
    }
    const own = isSeq(forbid)
      ? forbid.items.map((item) => String(isScalar(item) ? item.value : item))
      : [];
    set("http.static.forbid", [...new Set([...own, ".php", ".htaccess"])]);
  }
  set("http.pool.num_workers", SIZED_WORKERS);
  if (maxRequests !== undefined) set("http.pool.max_jobs", maxRequests);
  set("http.pool.destroy_timeout", `${options.drainSeconds}s`);
  set("http.pool.supervisor.exec_ttl", `${timeout}s`);
  if (octane) {
    set("logs.mode", "production");
    set("logs.level", "warn");
    set("logs.output", "stdout");
    set("logs.encoding", "json");
  }
  set("endure.grace_period", `${options.drainSeconds + ROADRUNNER_GRACE_BUFFER_SECONDS}s`);
  return doc.toString();
}

/**
 * Refuses an app's `.rr.yaml` that RoadRunner would read otherwise than OpsCrew writes it: a
 * top-level `include`, whose files RoadRunner reads after this one and lets win, and two keys in
 * one mapping that differ only in case, which RoadRunner (reading keys without regard to case)
 * takes for one setting.
 */
function checkOwnConfig(root: YAMLMap): void {
  if (pairOf(root, "include") !== undefined) {
    throw new Error(
      "The app's .rr.yaml includes other files (include), whose settings RoadRunner applies over the ones OpsCrew sets there (its listeners, workers and drain): fold the included settings into .rr.yaml, then run OpsCrew again.",
    );
  }
  const visit = (node: unknown, path: string[]): void => {
    if (isSeq(node)) {
      for (const item of node.items) visit(item, path);
      return;
    }
    if (!isMap(node)) return;
    const seen = new Map<string, string>();
    for (const pair of node.items) {
      if (!isScalar(pair.key)) continue;
      const key = String(pair.key.value);
      const first = seen.get(rrKey(key));
      if (first !== undefined) {
        const name = (k: string) => [...path, k].join(".");
        throw new Error(
          `The app's .rr.yaml has both ${name(first)} and ${name(key)}, which RoadRunner reads as one setting, since it ignores the case of keys: keep one of them, then run OpsCrew again.`,
        );
      }
      seen.set(rrKey(key), key);
      visit(pair.value, [...path, key]);
    }
  };
  visit(root, []);
}

/**
 * A YAML key as RoadRunner compares it: lower case by Unicode's simple mapping, as Go's
 * `strings.ToLower` does, so the dotted capital I (U+0130) is a plain `i`, where JavaScript's
 * `toLowerCase` makes it `i` plus a combining dot.
 */
function rrKey(key: string): string {
  return key.replace(/\u0130/g, "i").toLowerCase();
}

/** The pair of `map` whose key is `key` (lower case) without regard to case, as RoadRunner reads keys. */
function pairOf(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find(
    (pair): pair is Pair => isScalar(pair.key) && rrKey(String(pair.key.value)) === key,
  );
}

/** The error for a key of the app's `.rr.yaml` (`path`, lower case) that holds a value, not a mapping. */
function notAMapping(path: readonly string[]): Error {
  const key = path.join(".");
  return new Error(
    `The app's .rr.yaml sets ${key} to a value, where RoadRunner expects a mapping of settings: fix ${key} in .rr.yaml, then run OpsCrew again.`,
  );
}

/** The mapping at `path` (lower-case keys, matched without regard to case), if there is one. */
function mapAt(root: YAMLMap, path: readonly string[]): YAMLMap | undefined {
  let map = root;
  for (const [i, key] of path.entries()) {
    const pair = pairOf(map, key);
    if (pair === undefined) return undefined;
    if (!isMap(pair.value)) throw notAMapping(path.slice(0, i + 1));
    map = pair.value;
  }
  return map;
}

/**
 * Sets `value` at `path` (lower-case keys) in `root`, writing onto the app's own key whatever its
 * case and adding the keys it lacks.
 */
function setIn(doc: Document, root: YAMLMap, path: readonly string[], value: unknown): void {
  const parent = path.slice(0, -1);
  let map = root;
  for (const [i, key] of parent.entries()) {
    const pair = pairOf(map, key);
    if (pair === undefined) {
      const child = new YAMLMap();
      map.add(doc.createPair(key, child));
      map = child;
    } else if (isMap(pair.value)) {
      map = pair.value;
    } else {
      throw notAMapping(path.slice(0, i + 1));
    }
  }
  const last = path.at(-1) as string;
  const node = doc.createNode(value);
  const pair = pairOf(map, last);
  if (pair === undefined) map.add(doc.createPair(last, node));
  else pair.value = node;
}

/**
 * Warnings for RoadRunner's PHP packages: one locked at a major {@link ROADRUNNER_PHP_PACKAGES}
 * doesn't list, and for Octane a missing `spiral/roadrunner-http`, which its worker needs.
 */
function packageWarnings(octane: boolean, packages: Readonly<Record<string, string>>): Finding[] {
  const warnings: Finding[] = [];
  for (const [name, version] of Object.entries(packages).sort(([a], [b]) => a.localeCompare(b))) {
    const majors = Object.hasOwn(ROADRUNNER_PHP_PACKAGES, name)
      ? ROADRUNNER_PHP_PACKAGES[name]
      : undefined;
    const major = /^v?(\d+)\./.exec(version)?.[1];
    if (majors === undefined || major === undefined || majors.includes(Number(major))) continue;
    const bare = version.replace(/^v/, "");
    warnings.push(
      packageWarning(
        `${name}@${bare}`,
        `${name} ${bare} is for RoadRunner 2.x`,
        `composer.lock locks ${name} ${bare}, which speaks RoadRunner 2.x's protocol; OpsCrew's pinned RoadRunner (2025.1) needs major ${majors.join(" or ")}, so the app's workers may fail to start.`,
        `Run composer require ${name}:^${majors.at(-1)} and commit composer.lock.`,
      ),
    );
  }
  if (octane && !Object.hasOwn(packages, OCTANE_HTTP_PACKAGE)) {
    warnings.push(
      packageWarning(
        OCTANE_HTTP_PACKAGE,
        `Octane's RoadRunner worker needs ${OCTANE_HTTP_PACKAGE}`,
        `composer.lock has no ${OCTANE_HTTP_PACKAGE}, which Laravel Octane's RoadRunner worker uses to read requests, so the app's workers would fail to start.`,
        `Run composer require ${OCTANE_HTTP_PACKAGE}:^4 and commit composer.lock.`,
      ),
    );
  }
  return warnings;
}

/** A `medium` finding about composer.lock, with the id `@opscrew/secops` would give it. */
function packageWarning(
  match: string,
  title: string,
  description: string,
  remediation: string,
): Finding {
  const ruleId = "php-runtime/rr-php-package";
  const file = "composer.lock";
  return {
    id: sha256Hex(`${ruleId}|${file}||${sha256Hex(match)}`).slice(0, 16),
    ruleId,
    title,
    severity: "medium",
    category: "dependency",
    file,
    description,
    remediation,
    source: "opscrew-php-runtime",
  };
}
