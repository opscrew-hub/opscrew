/**
 * `app.healthCheck` (feature 068, ADR / research Q1–Q2): health checks for an app without a web
 * process (`process` or `command`), the plan rules that keep it mutually exclusive with `app.port`
 * and `app.healthPath` and restricted to supported server targets and settings, and the
 * `webProcessOf` / `requireWebProcess` helpers every reader of `app.port` and `app.healthPath`
 * goes through.
 */
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { CommandLineSchema, isManagedCloudProvider, onOneServer } from "./enums";
import { targetName } from "./placement";

/** Docker health-check timings for `app.healthCheck.kind: "command"` (#300, FR-6806). */
export const COMMAND_HEALTHCHECK_INTERVAL_SECONDS = 30;
export const COMMAND_HEALTHCHECK_TIMEOUT_SECONDS = 10;
export const COMMAND_HEALTHCHECK_RETRIES = 3;
export const COMMAND_HEALTHCHECK_START_PERIOD_DEFAULT = 60;
export const COMMAND_HEALTHCHECK_START_PERIOD_MAX = 900;
export const COMMAND_HEALTHCHECK_START_INTERVAL_SECONDS = 2;

/**
 * Health check for an app without a web process (`app.healthCheck`):
 * - `process`: checks that the app container keeps running without restarting;
 * - `command`: runs a one-line command inside the app container (exit 0 is healthy).
 */
export const HealthCheckSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({
      kind: z
        .literal("process")
        .describe("Checks that the app container keeps running without restarting."),
    }),
    z.strictObject({
      kind: z
        .literal("command")
        .describe("Runs a command inside the app container to decide whether it is healthy."),
      command: CommandLineSchema.describe(
        "One-line command run inside the app container (exit 0 is healthy); never put a secret in it.",
      ),
      startPeriodSeconds: z
        .int()
        .min(0)
        .max(COMMAND_HEALTHCHECK_START_PERIOD_MAX)
        .optional()
        .describe(
          "Seconds Docker allows the container to start before failed checks count toward retries (0–900; default 60 when omitted).",
        ),
    }),
  ])
  .describe(
    "Health check for an app without a web process (process or command); mutually exclusive with app.port and app.healthPath.",
  );
export type HealthCheck = z.output<typeof HealthCheckSchema>;

/** Command health check variant of {@link HealthCheck}. */
export type CommandHealthCheck = Extract<HealthCheck, { kind: "command" }>;

/** Effective Docker `start_period` in seconds for a command health check (default 60). */
export function commandHealthStartPeriodSeconds(check: CommandHealthCheck): number {
  return check.startPeriodSeconds ?? COMMAND_HEALTHCHECK_START_PERIOD_DEFAULT;
}

/**
 * Minimum seconds a deploy waits for Docker to report a command-checked app `healthy`:
 * its `start_period` plus `interval × retries` (`30 × 3 = 90` s).
 */
export function commandHealthWaitSeconds(check: CommandHealthCheck): number {
  return (
    commandHealthStartPeriodSeconds(check) +
    COMMAND_HEALTHCHECK_INTERVAL_SECONDS * COMMAND_HEALTHCHECK_RETRIES
  );
}

/** The web process's container port and HTTP health route. */
export interface WebProcess {
  readonly port: number;
  readonly healthPath: string;
}

/**
 * Returns the app's port and HTTP health route when the plan has a web process, or `undefined`
 * for an app without a web process (`app.healthCheck`, FR-6804).
 */
export function webProcessOf(plan: {
  readonly app: {
    readonly port?: number | undefined;
    readonly healthPath?: string | undefined;
  };
}): WebProcess | undefined {
  if (plan.app.port === undefined) return undefined;
  return { port: plan.app.port, healthPath: plan.app.healthPath ?? "/health" };
}

/**
 * Returns the app's port and HTTP health route, or throws `INTERNAL` when a plan without a web
 * process reaches a code path that requires one (`what` names the feature in a few words,
 * FR-6804).
 */
export function requireWebProcess(
  plan: {
    readonly app: {
      readonly port?: number | undefined;
      readonly healthPath?: string | undefined;
    };
  },
  what: string,
): WebProcess {
  const web = webProcessOf(plan);
  if (web === undefined) {
    throw new OpsCrewError("INTERNAL", `A plan without a web process reached ${what}.`);
  }
  return web;
}

/** How a refusal names a target that cannot run an app without a web process. */
function refusedTargetName(provider: string): string {
  if (isManagedCloudProvider(provider)) return "a managed cloud target";
  return targetName(provider);
}

/** What {@link checkHealthCheck} reads of a plan. */
export interface HealthCheckPlanFields {
  readonly app: {
    readonly port?: number | undefined;
    readonly healthPath?: string | undefined;
    readonly healthCheck?: HealthCheck | undefined;
    readonly servers?: readonly string[] | undefined;
  };
  readonly target: {
    readonly provider: string;
    readonly access?: string | undefined;
    readonly home?: unknown;
  };
  readonly dns: {
    readonly provider: string;
    readonly domain?: string | undefined;
    readonly edge?: unknown;
    readonly www?: boolean | undefined;
  };
  readonly deploy: {
    readonly strategy: string;
  };
  readonly scaling?: unknown;
  readonly environment?: { readonly previews?: unknown } | undefined;
  readonly security?:
    | {
        readonly basicAuth?: unknown;
        readonly cloudflareAccess?: unknown;
      }
    | undefined;
  readonly processes?:
    | {
        readonly cron?: readonly { readonly route?: string | undefined }[] | undefined;
      }
    | undefined;
}

/**
 * Plan cross-field rules for `app.port`, `app.healthPath` and `app.healthCheck` (FR-6802 and
 * FR-6803). Called from `DeployPlanObjectSchema`.
 */
export function checkHealthCheck(plan: HealthCheckPlanFields, ctx: z.RefinementCtx): void {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });

  const { port, healthPath, healthCheck, servers } = plan.app;

  // FR-6802: exactly one of app.port and app.healthCheck; app.healthPath only with app.port.
  if (port === undefined && healthCheck === undefined) {
    issue(
      ["app", "port"],
      "is required: the port the app's web process listens on. An app without a web process (such as a chat bot) sets app.healthCheck instead.",
    );
    if (healthPath !== undefined) {
      issue(
        ["app", "healthPath"],
        "requires app.port: an HTTP health route only applies to an app with a web process; set app.port, or remove app.healthPath and set app.healthCheck instead",
      );
    }
    return;
  }

  if (port !== undefined && healthCheck !== undefined) {
    issue(
      ["app", "healthCheck"],
      "is for an app without a web process; remove it, or remove app.port and app.healthPath",
    );
    return;
  }

  if (healthCheck === undefined) return;

  if (healthPath !== undefined) {
    issue(
      ["app", "healthPath"],
      "is for an app with a web process; remove app.healthPath when app.healthCheck is set",
    );
  }

  // FR-6803: target restrictions (cloud server or own server with access: public and no home).
  if (!onOneServer(plan.target.provider)) {
    issue(
      ["target", "provider"],
      `is refused with ${refusedTargetName(plan.target.provider)}: an app without a web process runs only on a server OpsCrew creates or your own server; choose such a target, or remove app.healthCheck and set app.port`,
    );
  } else if (plan.target.provider === "own") {
    if (plan.target.access !== "public") {
      issue(
        ["target", "access"],
        'must be "public" for an app without a web process: a tunnel exists to serve a domain; set target.access to "public", or remove app.healthCheck',
      );
    }
    if (plan.target.home !== undefined) {
      issue(
        ["target", "home"],
        "is refused for an app without a web process: home hosting publishes a web address; remove target.home, or remove app.healthCheck",
      );
    }
  }

  // FR-6803: DNS restrictions (dns.provider: none, no domain, no edge, www false).
  if (plan.dns.provider !== "none") {
    issue(
      ["dns", "provider"],
      'must be "none" for an app without a web process: there is no web site to point a domain at; set dns.provider to "none", or remove app.healthCheck',
    );
  }
  if (plan.dns.domain !== undefined) {
    issue(
      ["dns", "domain"],
      "is refused for an app without a web process; remove dns.domain, or remove app.healthCheck",
    );
  }
  if (plan.dns.edge !== undefined) {
    issue(
      ["dns", "edge"],
      "is refused for an app without a web process; remove dns.edge, or remove app.healthCheck",
    );
  }
  if (plan.dns.www === true) {
    issue(
      ["dns", "www"],
      "must be false for an app without a web process; set dns.www to false, or remove app.healthCheck",
    );
  }

  // FR-6803: deploy strategy, web copies, scaling, previews.
  if (plan.deploy.strategy !== "recreate") {
    issue(
      ["deploy", "strategy"],
      'must be "recreate" for an app without a web process: two copies would both run its work; set deploy.strategy to "recreate", or remove app.healthCheck',
    );
  }
  if (servers !== undefined && servers.length > 0) {
    issue(
      ["app", "servers"],
      "is refused for an app without a web process: web copies run behind the front server's proxy; remove app.servers, or remove app.healthCheck",
    );
  }
  if (plan.scaling !== undefined) {
    issue(
      ["scaling"],
      "is refused for an app without a web process; remove scaling, or remove app.healthCheck",
    );
  }
  if (plan.environment?.previews !== undefined) {
    issue(
      ["environment", "previews"],
      "is refused for an app without a web process: previews need a URL per pull request; remove environment.previews, or remove app.healthCheck",
    );
  }
  if (plan.security?.basicAuth !== undefined) {
    issue(
      ["security", "basicAuth"],
      "is refused for an app without a web process: there is no reverse proxy or web site to protect; remove security.basicAuth, or remove app.healthCheck",
    );
  }
  if (plan.security?.cloudflareAccess !== undefined) {
    issue(
      ["security", "cloudflareAccess"],
      "is refused for an app without a web process: there is no web site to protect; remove security.cloudflareAccess, or remove app.healthCheck",
    );
  }
  const cron = plan.processes?.cron ?? [];
  for (let i = 0; i < cron.length; i += 1) {
    if (cron[i]?.route !== undefined) {
      issue(
        ["processes", "cron", i, "route"],
        "is refused for an app without a web process: a route job calls the app over HTTP; give the job a command instead, or remove app.healthCheck",
      );
    }
  }
}
