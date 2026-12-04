/**
 * Provisioning and isolation checks for the one-time crash-loop auto-rollback controller
 * (Feature 058 Wave B, ADR 0042 Follow-up PR 3).
 *
 * Enforces {@link controllerInstallIssues} before any host plan is shown or applied (refusing
 * shared servers, previews, non-server targets, `opscrew-previous-tag`, and missing alert paths),
 * attaches ADR 0042 D4's disclosure text and every policy bound to the approval details, and
 * requires `ApprovalGate` `kind: "host-apply"` with `planHash` and `confirmPhrase: "<app>-<env>"`
 * (NO `allowDestroy` per ADR 0042 D10).
 */
import {
  applyHostPlan,
  CRASH_LOOP_CREDENTIAL_DISCLOSURE,
  CRASH_LOOP_DEFAULT_TIMER_INTERVAL_SEC,
  type CrashLoopFacts,
  type DesiredCrashLoop,
  type HostFacts,
  type HostPlan,
  inspectCrashLoop,
  otherActiveApps,
  planCrashLoop,
} from "@opscrew/connector-ssh-host";
import type { PhaseName, RemoteExec } from "@opscrew/contracts";
import {
  type ControllerInstallFacts,
  type CrashLoopRollbackPolicy,
  controllerInstallIssues,
} from "@opscrew/controllers";
import { OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, isCloudTarget } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { approveAndApplyHostPlan, type HostAdapterApi, type HostPlanOutcome } from "../shared";
import { deployShell } from "../status/certificates";
import type { ProvisionServices } from "./types";

/** Inspected context needed on a cloud server before installing or removing the crash-loop controller. */
export interface CloudCrashLoopContext {
  crashLoopFacts: CrashLoopFacts;
  otherApps: readonly string[];
  sharedWithPreviews: boolean;
  otherAppRunner: boolean;
  copyKeyMisplaced: boolean;
  hasAlertPath: boolean;
}

/** Optional host adapter overrides for testing {@link applyCloudCrashLoop}. */
export interface CloudCrashLoopHost {
  inspectContext?: (remote: RemoteExec, app: string) => Promise<CloudCrashLoopContext>;
  apply?: HostAdapterApi["apply"];
}

/** Typed confirmation phrase `<app>-<env>` required by ADR 0042 D10 (no `allowDestroy`). */
export function crashLoopConfirmPhrase(plan: Pick<DeployPlan, "app" | "environment">): string {
  const env = plan.environment?.name ?? "prod";
  return `${plan.app.name}-${env}`;
}

/**
 * Approval disclosure lines required by Constitution I & ADR 0042 D4/D10: names every policy bound
 * and states where the credential lives, what it reaches, and who can exceed the recipe's limits.
 */
export function crashLoopApprovalDetails(
  plan: Pick<DeployPlan, "app" | "environment" | "scaling">,
  options: { timerIntervalSec?: number } = {},
): string[] {
  const policy = plan.scaling?.crashLoopRollback;
  if (policy === undefined) return [];
  const interval = options.timerIntervalSec ?? CRASH_LOOP_DEFAULT_TIMER_INTERVAL_SEC;
  return [
    CRASH_LOOP_CREDENTIAL_DISCLOSURE,
    `Crash-loop rollback bounds for ${policy.app} (${policy.environment}) on server "${APP_SERVER}": restartThreshold=${policy.restartThreshold}, observationWindowSeconds=${policy.observationWindowSeconds}s, previousReleaseSource="${policy.previousReleaseSource}", timerInterval=${interval}s, one-time rollback per release (servers, data volumes, and database kept; deploys paused and controller disarmed until \`opscrew rollback --env ${policy.environment} --resume\`).`,
  ];
}

/** Converts a plan's `scaling.crashLoopRollback` into {@link DesiredCrashLoop} for `planHost`/`planCrashLoop`. */
export function desiredCrashLoopOf(
  plan: Pick<DeployPlan, "scaling">,
  options: { timerIntervalSec?: number; nodeImage?: string } = {},
): DesiredCrashLoop | undefined {
  const policy = plan.scaling?.crashLoopRollback;
  if (policy === undefined) return undefined;
  return {
    environment: policy.environment,
    server: APP_SERVER,
    restartThreshold: policy.restartThreshold,
    observationWindowSeconds: policy.observationWindowSeconds,
    previousReleaseSource: policy.previousReleaseSource,
    timerIntervalSec: options.timerIntervalSec ?? CRASH_LOOP_DEFAULT_TIMER_INTERVAL_SEC,
    nodeImage: options.nodeImage ?? IMAGES.nodeAlpine.ref,
  };
}

/** Extracts ADR 0042 D4/D7 {@link ControllerInstallFacts} from inspected own-server {@link HostFacts}. */
export function crashLoopInstallFactsFromHost(
  hostFacts: HostFacts,
  policy: CrashLoopRollbackPolicy,
): ControllerInstallFacts {
  const otherApps = otherActiveApps(hostFacts.apps, policy.app).map((record) => record.app);
  const sharedWithPreviews =
    hostFacts.previews.length > 0 || (hostFacts.deployUser?.previewKeys?.length ?? 0) > 0;
  const otherAppRunner = hostFacts.runners.some((runner) => runner.app !== policy.app);
  const hasCheckKey = (hostFacts.deployUser?.checkKeys?.length ?? 0) > 0;
  const hasUptimeReport =
    hostFacts.uptimeReport?.instances.some(
      (instance) => instance.app === policy.app && instance.timer.enabled && instance.timer.active,
    ) === true;
  return {
    crashLoop: policy,
    otherApps,
    sharedWithPreviews,
    otherAppRunner,
    copyKeyMisplaced: false,
    hasAlertPath: hasCheckKey || hasUptimeReport,
  };
}

/**
 * Enforces {@link controllerInstallIssues} before any crash-loop host plan is shown or applied.
 * @throws OpsCrewError `PHASE_PRECONDITION` listing every plain-English refusal when any check fails.
 */
export function requireValidCrashLoopInstall(
  plan: Pick<
    DeployPlan,
    | "app"
    | "target"
    | "services"
    | "servers"
    | "storage"
    | "move"
    | "environment"
    | "observability"
    | "scaling"
  >,
  facts: ControllerInstallFacts,
): void {
  const issues = controllerInstallIssues(plan, facts);
  if (issues.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Cannot install the crash-loop rollback controller: ${issues.join(" ")} Nothing was changed.`,
    { hint: "Fix the isolation or alert-path precondition(s) above, then run provision again." },
  );
}

/**
 * Read-only inspection on a cloud server (`deploy` login, `docker` privilege via pinned Caddy image)
 * to gather both {@link CrashLoopFacts} and the D4/D7 isolation and alert-path facts.
 */
async function defaultInspectCloudCrashLoopContext(
  remote: RemoteExec,
  app: string,
  rootImage: string,
): Promise<CloudCrashLoopContext> {
  const crashLoopFacts = await inspectCrashLoop(remote, "docker", rootImage);
  // Read-only probe as deploy (all inspected paths are readable by deploy without root).
  const probe = [
    `APP='${app}'`,
    `other_apps=''`,
    `if [ -d /srv/apps ] && [ ! -L /srv/apps ]; then for d in /srv/apps/*; do [ -d "$d" ] || continue; a=\${d##*/}; [ "$a" = "$APP" ] && continue; other_apps="$other_apps $a"; done; fi`,
    `echo "other_apps:$other_apps"`,
    `previews=no`,
    `if [ -d /srv/apps ] && [ ! -L /srv/apps ]; then for p in /srv/apps/*/bin/opscrew-preview; do [ -f "$p" ] && previews=yes; done; fi`,
    `ak=$(getent passwd deploy 2>/dev/null | cut -d: -f6)/.ssh/authorized_keys`,
    `if [ -f "$ak" ] && grep -q 'opscrew-preview' "$ak" 2>/dev/null; then previews=yes; fi`,
    `echo "previews:$previews"`,
    `other_runner=no`,
    `if [ -d /srv/runners ] && [ ! -L /srv/runners ]; then for d in /srv/runners/*; do [ -d "$d" ] || continue; a=\${d##*/}; [ "$a" = "$APP" ] && continue; other_runner=yes; done; fi`,
    `echo "other_runner:$other_runner"`,
    `alert=no`,
    `if [ -f "$ak" ] && grep -q 'opscrew-check' "$ak" 2>/dev/null; then alert=yes; fi`,
    `if systemctl list-units --type=timer --state=active --no-legend 'opscrew-uptime-report@*.timer' 2>/dev/null | grep -q 'opscrew-uptime-report@'; then alert=yes; fi`,
    `echo "alert:$alert"`,
  ].join("\n");
  const res = await remote.run(`sh -c ${JSON.stringify(probe)}`, { timeoutMs: 30_000 });
  const lines = new Map<string, string>();
  for (const line of res.stdout.split("\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) lines.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }
  const otherApps = (lines.get("other_apps") ?? "")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    crashLoopFacts,
    otherApps,
    sharedWithPreviews: lines.get("previews") === "yes",
    otherAppRunner: lines.get("other_runner") === "yes",
    copyKeyMisplaced: false,
    hasAlertPath: lines.get("alert") === "yes",
  };
}

/**
 * Builds the standalone hash-bindable {@link HostPlan} for a cloud server's crash-loop controller,
 * or `undefined` when neither enabled nor currently installed on the server.
 */
export function cloudCrashLoopPlan(
  plan: DeployPlan,
  context: CloudCrashLoopContext,
): HostPlan | undefined {
  const desired = desiredCrashLoopOf(plan);
  if (desired !== undefined && plan.scaling?.crashLoopRollback !== undefined) {
    requireValidCrashLoopInstall(plan, {
      crashLoop: plan.scaling.crashLoopRollback,
      otherApps: context.otherApps,
      sharedWithPreviews: context.sharedWithPreviews,
      otherAppRunner: context.otherAppRunner,
      copyKeyMisplaced: context.copyKeyMisplaced,
      hasAlertPath: context.hasAlertPath,
    });
    return planCrashLoop({
      app: plan.app.name,
      desired,
      facts: context.crashLoopFacts,
    });
  }
  const installed = context.crashLoopFacts.instances.some(
    (item) =>
      item.app === plan.app.name &&
      (item.dropIn !== null || item.recipe !== null || item.timer.enabled || item.timer.active),
  );
  if (installed) {
    return planCrashLoop({
      app: plan.app.name,
      remove: true,
      facts: context.crashLoopFacts,
    });
  }
  return undefined;
}

/**
 * On a cloud VPS OpsCrew created, installs, updates, or removes the crash-loop rollback controller
 * via a SHA-256 hash-approved host plan with `confirmPhrase: "<app>-<env>"` and NO `allowDestroy`
 * (ADR 0042 D4, D7, D10).
 */
export async function applyCloudCrashLoop(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    services: Pick<ProvisionServices, "remote" | "own">;
    phase: PhaseName;
    command: string;
    planOnly?: boolean;
    /** Optional pre-checked flag indicating the previous plan had crash-loop enabled (for removal). */
    hadCrashLoop?: boolean;
    host?: CloudCrashLoopHost;
  },
): Promise<HostPlanOutcome | undefined> {
  const { plan } = input;
  if (!isCloudTarget(plan.target)) return undefined;
  const enabled = plan.scaling?.crashLoopRollback !== undefined;
  if (!enabled && input.hadCrashLoop !== true) return undefined;

  const remote = await deployShell(deps, plan, input.services);
  if (remote === undefined) {
    if (input.planOnly === true) {
      deps.reporter.info(
        "The server does not exist yet, so the crash-loop rollback controller host plan will be shown and approved once the server is created.",
      );
      return undefined;
    }
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew could not connect to the server over SSH to configure the crash-loop rollback controller. Nothing was changed on the server.",
      { hint: `Run \`${input.command}\` again once the server is reachable over SSH.` },
    );
  }

  const rootImage = IMAGES.caddy.ref;
  const inspectCtx =
    input.host?.inspectContext ??
    ((r: RemoteExec, app: string) => defaultInspectCloudCrashLoopContext(r, app, rootImage));
  const context = await inspectCtx(remote, plan.app.name);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect server isolation, alert path, and crash-loop controller state (read-only)",
    target: "server",
    decision: "allow",
  });

  const hostPlan = cloudCrashLoopPlan(plan, context);
  if (hostPlan === undefined) return undefined;

  const baseApply = input.host?.apply ?? input.services.own?.host?.apply ?? applyHostPlan;
  const intro = enabled ? crashLoopApprovalDetails(plan) : [];
  const phrase = crashLoopConfirmPhrase(plan);
  const title = enabled
    ? `Install crash-loop auto-rollback controller for "${plan.app.name}"`
    : `Remove crash-loop auto-rollback controller for "${plan.app.name}"`;

  return approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote,
    apply: (r, p, opts) => baseApply(r, p, { ...opts, rootImage }),
    verifyLogin: async () => true,
    title,
    server: "the server",
    planOf: "the crash-loop rollback controller",
    upToDate: enabled
      ? `The crash-loop rollback controller for "${plan.app.name}" is already up to date.`
      : `No crash-loop rollback controller is installed for "${plan.app.name}".`,
    ...(intro.length > 0 ? { intro } : {}),
    command: input.command,
    phase: input.phase,
    // ADR 0042 D10: typed confirmation phrase `<app>-<env>`, NO `allowDestroy`.
    confirmPhrase: phrase,
    ...(input.planOnly === true ? { planOnly: true } : {}),
    secrets: async () => ({}),
    applying: enabled
      ? `Installing crash-loop rollback controller for "${plan.app.name}"`
      : `Removing crash-loop rollback controller for "${plan.app.name}"`,
  });
}
