/**
 * Feature 083's PHP images in adapt (T8309): the Dockerfile OpsCrew writes for the plan's PHP
 * runtime (`php-fpm`, `frankenphp-octane`) with its build context's `.dockerignore`, and the
 * changes adapt proposes, and never makes, to the app's own PHP settings files (`config/octane.php`
 * for Swoole, a WordPress site's `wp-config.php` or Bedrock's `config/application.php`).
 */
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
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
  type RenderedFile,
  type ResolveImageDigest,
  renderFrankenPhpOctaneImage,
  renderPhpFpmImage,
  stopGraceSecondsOf,
} from "@opscrew/iac-templates";
import { type DeployPlan, type ProjectFacts, targetArch } from "@opscrew/plan-schema";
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

/**
 * The Dockerfile OpsCrew writes for the plan's PHP runtime, in the app's folder, and the build
 * context's `.dockerignore` (its PHP block: the build installs `vendor/` itself). PHP-FPM gets
 * the app's build stages (Symfony's own, else the shared Composer stage, or the app as it is
 * without a composer.json), detection's WordPress site with its files, the private networks as
 * the proxies nginx trusts, and the plan's stop grace: on a managed cloud its compute's
 * (`managedStopGraceSeconds`: ECS Fargate's 120 seconds, Container Apps' 30, Cloud Run's 10), so
 * PHP-FPM's supervisor finishes its ordered shutdown before the platform kills the container;
 * else `stopGraceSecondsOf`. Octane on FrankenPHP its own. The image is built for the target's
 * architecture (`targetArch`: on ECS Fargate arm64 unless the plan sets x86_64, as the AWS deploy
 * builds it). Undefined for any other build.
 * @throws OpsCrewError `INVALID_INPUT` with the renderer's plain message when the image can't be
 * rendered safely (a runtime this release doesn't build, an extension without a pin, a WordPress
 * layout it can't serve, the shared check's `high` findings).
 */
export async function renderPhpImage(
  root: string,
  facts: ProjectFacts,
  plan: DeployPlan,
  resolveImageDigest?: ResolveImageDigest,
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
          { path: under(dir, "Dockerfile"), content: image.dockerfile, kind: "docker" },
          { path: ".dockerignore", content: image.dockerignore, kind: "docker" },
        ],
        warnings: image.warnings.map(findingText),
      };
    }
    if (build.runtime !== "php-fpm") {
      throw new Error(
        `OpsCrew doesn't build the "${build.runtime}" runtime's image in this release: set app.build.phpRuntime to "php-fpm" or "frankenphp-octane".`,
      );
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
    const ignore = dockerignore(facts, true, undefined, undefined, undefined, found?.files);
    return {
      files: [
        { path: under(dir, "Dockerfile"), content: image.dockerfile, kind: "docker" },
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
  const runtime = plan.app.build?.phpRuntime as string | undefined;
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
      const drain = drainSecondsOf(plan);
      proposals.push(
        `Proposed, not made: ${octanePath} sets Swoole's ${own.join(" and ")}, which win over the ${drain}-second drain OpsCrew sets, so a deploy may cut requests in flight short. Remove ${own.length === 1 ? "it" : "them"} from swoole.options, or set:`,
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
