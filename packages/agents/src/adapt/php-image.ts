/**
 * Feature 083's PHP images in adapt (T8309): the Dockerfile OpsCrew writes for the plan's PHP
 * runtime (`php-fpm`, `frankenphp-octane`, `swoole`, `roadrunner`) with its build context's
 * `.dockerignore`, and the changes adapt proposes, and never makes, to the app's own PHP settings
 * files (`config/octane.php` for Swoole, a WordPress site's `wp-config.php` or Bedrock's
 * `config/application.php`).
 */
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import type { CommandRunner } from "@opscrew/contracts";
import { exists, OpsCrewError } from "@opscrew/core";
import { detectPhpNeeds, type PhpRuntimeSignals, SAFE_TRUSTED_PROXY_CIDRS } from "@opscrew/detect";
import {
  dockerignore,
  drainSecondsOf,
  type PhpAppStages,
  type PhpMinor,
  type PhpWordPressSite,
  phpBuildStages,
  phpFpmSymfonyStages,
  phpRequestTimeoutSeconds,
  type RenderedFile,
  type ResolveImageDigest,
  renderFrankenPhpOctaneImage,
  renderPhpFpmImage,
  renderPhpRoadRunnerImage,
  renderPhpSwooleImage,
  stopGraceSecondsOf,
  withSupercronic,
} from "@opscrew/iac-templates";
import { type DeployPlan, type ProjectFacts, targetArch } from "@opscrew/plan-schema";
import { untrackedFiles } from "@opscrew/secops";
import { z } from "zod";
import { phpRuntimeSignals } from "../analyze/php";
import { appDirOf, under } from "../design/code-changes";
import { managedStopGraceSeconds } from "../design/managed-php";
import { imageNpmTokens } from "../design/npm-tokens";
import { phpFrameworkOf, readPhpSiteTexts, readsWpCron, WP_CRON_LINE } from "../design/php-runtime";

/**
 * The networks nginx takes `X-Forwarded-For` from: Caddy and kamal-proxy reach the app over the
 * server's Docker networks, whose subnets Docker picks from the private ranges, the ones Laravel's
 * trusted proxies get (`SAFE_TRUSTED_PROXY_CIDRS` without loopback).
 */
const PROXY_NETWORKS = SAFE_TRUSTED_PROXY_CIDRS.filter(
  (cidr) => !cidr.startsWith("127.") && cidr !== "::1/128",
);

/** Composer's names that `install-php-extensions` knows by another (builder.ts has the same). */
const INSTALLER_NAMES: Readonly<Record<string, string>> = { "zend-opcache": "opcache" };

/** {@link renderPhpImage}'s result. */
export interface PhpImageFiles {
  /** The Dockerfile in the app's folder and the build context's `.dockerignore`. */
  files: RenderedFile[];
  /** The shared PHP runtime check's `medium` findings, to show. */
  warnings: string[];
}

/** The plan's build when OpsCrew's Dockerfile builds a PHP runtime's image; else undefined. */
function phpRuntimeBuild(plan: DeployPlan) {
  const build = plan.app.build;
  if (build?.builder !== "generated-dockerfile" || build.runtime.language !== "php") {
    return undefined;
  }
  const runtime = build.phpRuntime;
  const phpVersion = build.phpVersion as PhpMinor | undefined;
  if (runtime === undefined || runtime === "frankenphp" || phpVersion === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "OpsCrew's Dockerfile for a PHP app needs its PHP runtime and version (app.build.phpRuntime and app.build.phpVersion in opscrew/plan.yaml).",
      { hint: "Run `opscrew design` again, which sets them." },
    );
  }
  return { ...build, runtime, phpVersion };
}

/** True when OpsCrew's Dockerfile builds the plan's PHP runtime's image. */
export function rendersPhpImage(plan: DeployPlan): boolean {
  const build = plan.app.build;
  return build?.builder === "generated-dockerfile" && build.runtime.language === "php";
}

/**
 * A WordPress site as the PHP-FPM renderer takes it: detection's, with the text of its
 * `wp-config.php`, `.htaccess` and, for Bedrock, `config/application.php`, by repository path.
 */
async function wordpressSite(
  root: string,
  site: NonNullable<PhpRuntimeSignals["wordpress"]>,
): Promise<PhpWordPressSite> {
  const paths = [
    site.wpConfig,
    site.htaccess,
    site.layout === "bedrock" && site.wpConfig !== undefined
      ? posix.join(posix.dirname(posix.dirname(site.wpConfig)), "config/application.php")
      : undefined,
  ].filter((path): path is string => path !== undefined);
  const files: Record<string, string> = {};
  for (const path of paths) {
    const text = await readFile(join(root, path), "utf8").catch(() => undefined);
    if (text !== undefined) files[path] = text;
  }
  return { ...site, files };
}

/** The part of composer.lock the RoadRunner image reads: the packages a production install gets. */
const LockedPackagesSchema = z.object({
  packages: z.array(z.object({ name: z.string(), version: z.string() })),
});

/** RoadRunner's PHP packages, by Composer name. */
const ROADRUNNER_PACKAGE = /^(?:spiral\/roadrunner-|roadrunner\/)/;

/**
 * What the app has for RoadRunner, as its renderer takes it: the text of its own `.rr.yaml`, the
 * versions of RoadRunner's PHP packages composer.lock locks (none without one OpsCrew can read),
 * and whether its folder has an `rr` binary. One git doesn't track doesn't count: Octane's
 * installer downloads it and lists it in `.gitignore`, so no image built from the repository has it.
 */
async function roadRunnerApp(
  root: string,
  dir: string,
  signals: PhpRuntimeSignals,
  runner: CommandRunner | undefined,
) {
  const read = (path: string) => readFile(join(root, path), "utf8").catch(() => undefined);
  const { binary, config } = signals.roadrunner;
  const text = config === undefined ? undefined : await read(config);
  const rr = under(dir, "rr");
  const untracked = binary && runner !== undefined ? await untrackedFiles(runner, root, [rr]) : [];
  return {
    ...(text === undefined ? {} : { config: text }),
    binary: binary && !untracked.includes(rr),
    packages: roadRunnerPackages(await read(under(dir, "composer.lock"))),
  };
}

/** The packages of {@link ROADRUNNER_PACKAGE} in a composer.lock's text, by name. */
function roadRunnerPackages(lock: string | undefined): Record<string, string> {
  if (lock === undefined) return {};
  let json: unknown;
  try {
    json = JSON.parse(lock);
  } catch {
    return {};
  }
  const parsed = LockedPackagesSchema.safeParse(json);
  if (!parsed.success) return {};
  return Object.fromEntries(
    parsed.data.packages
      .filter(({ name }) => ROADRUNNER_PACKAGE.test(name))
      .map(({ name, version }) => [name, version]),
  );
}

/**
 * How long Swoole and RoadRunner let the requests in flight run on when they stop: the plan's
 * drain (`drainSecondsOf`), and on a managed cloud, which has no drain of OpsCrew's and gives its
 * own time to stop, the request timeout design bounded to it.
 */
const drainOf = (plan: DeployPlan): number =>
  managedStopGraceSeconds(plan) === undefined
    ? drainSecondsOf(plan)
    : (phpRequestTimeoutSeconds(plan) ?? drainSecondsOf(plan));

/**
 * The Dockerfile OpsCrew writes for the plan's PHP runtime, in the app's folder, and the build
 * context's `.dockerignore` (its PHP block: the build installs `vendor/` itself). PHP-FPM gets
 * the app's build stages (Symfony's own, else the shared Composer stage, or the app as it is
 * without a composer.json), detection's WordPress site with its files, the private networks as
 * the proxies nginx trusts, and the plan's stop grace: on a managed cloud its compute's
 * (`managedStopGraceSeconds`: ECS Fargate's 120 seconds, Container Apps' 30, Cloud Run's 10), so
 * PHP-FPM's supervisor finishes its ordered shutdown before the platform kills the container;
 * else `stopGraceSecondsOf`. Octane on FrankenPHP gets its own; Swoole and RoadRunner their drain
 * ({@link drainOf}), and RoadRunner what the app has for it ({@link roadRunnerApp}, which asks git
 * through `runner`). The image is built for the target's
 * architecture (`targetArch`: on ECS Fargate arm64 unless the plan sets x86_64, as the AWS deploy
 * builds it), and has supercronic for the plan's cron jobs, which the cron service starts through the
 * image's own entrypoint. Undefined for any other build.
 * @throws OpsCrewError `INVALID_INPUT` with the renderer's plain message when the image can't be
 * rendered safely (an extension without a pin, a WordPress layout it can't serve, the shared
 * check's `high` findings).
 */
export async function renderPhpImage(
  root: string,
  facts: ProjectFacts,
  plan: DeployPlan,
  resolveImageDigest?: ResolveImageDigest,
  runner?: CommandRunner,
): Promise<PhpImageFiles | undefined> {
  const build = phpRuntimeBuild(plan);
  if (build === undefined) return undefined;
  const dir = appDirOf(facts);
  const framework = phpFrameworkOf(facts);
  const signals = await phpRuntimeSignals(root, facts.appDir);
  const needs = await detectPhpNeeds(root, facts.appDir);
  const extensions = [...new Set(needs.extensions.map((name) => INSTALLER_NAMES[name] ?? name))];
  const arch = targetArch(plan.target);
  const digest = resolveImageDigest === undefined ? {} : { resolveImageDigest };
  const found = await imageNpmTokens(root, facts, plan.app.build);
  const tokens = found === undefined ? {} : { npmTokenFiles: found.files };
  try {
    if (build.runtime === "frankenphp-octane") {
      const image = renderFrankenPhpOctaneImage({
        build,
        arch,
        facts,
        extensions,
        ...digest,
        ...tokens,
      });
      return {
        files: [
          {
            path: under(dir, "Dockerfile"),
            content: withSupercronic(plan, image.dockerfile),
            kind: "docker",
          },
          { path: ".dockerignore", content: image.dockerignore, kind: "docker" },
        ],
        warnings: image.warnings.map(findingText),
      };
    }
    const ignore = dockerignore(facts, true, undefined, undefined, undefined, found?.files);
    if (build.runtime !== "php-fpm") {
      const shared = {
        build,
        arch,
        facts,
        extensions,
        drainSeconds: drainOf(plan),
        ...digest,
        ...tokens,
      };
      const image =
        build.runtime === "swoole"
          ? renderPhpSwooleImage(shared)
          : renderPhpRoadRunnerImage({
              ...shared,
              // The plan's checks let only these two choose it (PHP_RUNTIME_MATRIX).
              framework: framework === "laravel" ? "laravel" : "php",
              roadrunner: await roadRunnerApp(root, dir, signals, runner),
            });
      return {
        files: [
          {
            path: under(dir, "Dockerfile"),
            content: withSupercronic(plan, image.dockerfile),
            kind: "docker",
          },
          { path: ".dockerignore", content: ignore, kind: "docker" },
        ],
        warnings: image.warnings.map(findingText),
      };
    }
    const composer = await exists(join(root, under(dir, "composer.json")));
    const appStages: PhpAppStages =
      framework === "symfony"
        ? phpFpmSymfonyStages({
            facts,
            build,
            ...digest,
            ...tokens,
            ...(signals.assetMapper === undefined ? {} : { assetMapper: signals.assetMapper }),
          })
        : (base) => {
            const { stages, stage } = phpBuildStages({
              runtime: "php-fpm",
              framework,
              base,
              libc: "musl",
              facts,
              build,
              composer,
              ...digest,
              ...tokens,
            });
            return { lines: stages, stage };
          };
    const site =
      framework === "wordpress" && signals.wordpress !== undefined
        ? await wordpressSite(root, signals.wordpress)
        : undefined;
    const image = renderPhpFpmImage({
      framework,
      build,
      arch,
      webRoot: facts.webRoot ?? "public",
      extensions,
      trustedProxies: { caddy: PROXY_NETWORKS, kamalProxy: PROXY_NETWORKS },
      stopGraceSeconds: managedStopGraceSeconds(plan) ?? stopGraceSecondsOf(plan),
      appStages,
      ...(site === undefined ? {} : { wordpress: site }),
    });
    return {
      files: [
        {
          path: under(dir, "Dockerfile"),
          content: withSupercronic(plan, image.dockerfile),
          kind: "docker",
        },
        { path: ".dockerignore", content: ignore, kind: "docker" },
      ],
      warnings: image.warnings.map(findingText),
    };
  } catch (error) {
    if (error instanceof OpsCrewError) throw error;
    throw new OpsCrewError(
      "INVALID_INPUT",
      error instanceof Error ? error.message : String(error),
      { hint: "Change what it names, then run `opscrew design` and `opscrew adapt` again." },
    );
  }
}

/** A check finding in a sentence. */
function findingText(finding: {
  title: string;
  description: string;
  remediation: string;
  file?: string;
}): string {
  return `${finding.title}${finding.file === undefined ? "" : ` (${finding.file})`}: ${finding.description} ${finding.remediation}`;
}

/** Octane's line for its state file, as Octane v2.18.0 and later publish it. */
const OCTANE_STATE_FILE_LINE =
  "'state_file' => env('OCTANE_STATE_FILE', storage_path('logs/octane-server-state.json')),";

/**
 * The changes adapt proposes to the app's own PHP settings files and never makes, each with its
 * patch: for Swoole, `config/octane.php`'s `state_file` line when it was published before Octane
 * v2.18.0 (OpsCrew's image refuses to start without it), and its own `swoole.options`
 * `max_wait_time` or `reload_async`, which win over the drain OpsCrew sets; for WordPress on
 * PHP-FPM, the line that keeps WP-Cron off page loads when the site's settings don't read
 * `DISABLE_WP_CRON`. Empty for any other build.
 */
export async function phpSettingsProposals(
  root: string,
  facts: ProjectFacts,
  plan: DeployPlan,
): Promise<string[]> {
  if (!rendersPhpImage(plan)) return [];
  const runtime = plan.app.build?.phpRuntime;
  const framework = phpFrameworkOf(facts);
  const signals = await phpRuntimeSignals(root, facts.appDir);
  const texts = await readPhpSiteTexts(root, signals);
  const proposals: string[] = [];
  const octane = texts.octaneConfig;
  const octanePath = signals.octane?.config;
  if (runtime === "swoole" && framework === "laravel" && octane !== undefined && octanePath) {
    if (!/['"]state_file['"]\s*=>/.test(octane)) {
      proposals.push(
        `Proposed, not made: ${octanePath} was published before Octane v2.18.0 and has no state_file, so OpsCrew's image doesn't start. Add this line to the array it returns (or publish it again with php artisan vendor:publish --tag=octane-config --force):`,
        `  + ${OCTANE_STATE_FILE_LINE}`,
      );
    }
    const own = ["max_wait_time", "reload_async"].filter((option) =>
      new RegExp(`['"]${option}['"]\\s*=>`).test(octane),
    );
    if (own.length > 0) {
      const drain = drainOf(plan);
      proposals.push(
        `Proposed, not made: ${octanePath} sets Swoole's ${own.join(" and ")}, which ${own.length === 1 ? "wins" : "win"} over the ${drain}-second drain OpsCrew sets, so a deploy may cut requests in flight short. Remove ${own.length === 1 ? "it" : "them"} from swoole.options, or set:`,
        `  'max_wait_time' => ${drain},`,
        "  'reload_async' => false,",
      );
    }
  }
  const config = texts.wordpressConfig;
  if (
    runtime === "php-fpm" &&
    framework === "wordpress" &&
    config !== undefined &&
    !readsWpCron(config.text)
  ) {
    proposals.push(
      `Proposed, not made: ${config.path} doesn't read DISABLE_WP_CRON from the environment, so WP-Cron also runs on page loads, besides OpsCrew's wp-cron job. Add this line before it loads wp-settings.php:`,
      `  + ${WP_CRON_LINE}`,
    );
  }
  return proposals;
}
