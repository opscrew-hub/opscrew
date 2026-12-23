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
import { join, relative } from "node:path";
import {
  applyHostPlan,
  CRASH_LOOP_CREDENTIAL_DISCLOSURE,
  CRASH_LOOP_DEFAULT_TIMER_INTERVAL_SEC,
  type CrashLoopFacts,
  crashLoopRecipeText,
  type DesiredCrashLoop,
  type HostFacts,
  type HostPlan,
  type HostStep,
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
import { OpsCrewError, readTextIfExists, sha256Hex } from "@opscrew/core";
import { IMAGES, KEPT_START_SCRIPT, RELEASE_RECORD, shellQuote } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  appCopies,
  type DeployPlan,
  isCloudTarget,
  onOneServer,
  workflowPathFor,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { approveAndApplyHostPlan, type HostAdapterApi, type HostPlanOutcome } from "../shared";
import { deployShell } from "../status/certificates";
import {
  clearApprovedControllerHash,
  readApprovedControllerHashes,
  recordApprovedControllerHash,
} from "../status/controllers";
import { follows } from "./plan-steps";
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

/** Why the plan alone rules the controller out: the app's web or worker copies on other servers. */
function crashLoopCopyIssues(
  plan: Pick<DeployPlan, "app"> & Partial<Pick<DeployPlan, "processes" | "scaling">>,
): string[] {
  const issues: string[] = [];
  const copies = appCopies(plan);
  const extraWebCopies = copies
    .filter((copy) => copy.services.includes(APP_SERVER))
    .map((copy) => copy.server);
  if (extraWebCopies.length > 0) {
    issues.push(
      `Single-server crash-loop rollback cannot be installed while the app runs extra web copies (${extraWebCopies.join(", ")}): rolling back only the app server would leave those copies on the failing release.`,
    );
  }
  const workerCopies = copies
    .filter((copy) => copy.services.some((service) => service !== APP_SERVER))
    .map((copy) => copy.server);
  if (workerCopies.length > 0) {
    const created = copies.some((copy) => copy.created && !copy.services.includes(APP_SERVER));
    issues.push(
      `Crash-loop rollback cannot be installed while workers run on other servers (${workerCopies.join(", ")}): it rolls back only server app, so those workers would stay on the failing release. Remove scaling.crashLoopRollback, or remove those servers from the workers' servers${created ? " and from scaling.workerAutoscale" : ""} in the plan.`,
    );
  }
  return issues;
}

/** Stops when `issues` says why the controller can't be installed. */
function refuseCrashLoop(issues: readonly string[]): void {
  if (issues.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Cannot install the crash-loop rollback controller: ${issues.join(" ")} Nothing was changed.`,
    {
      hint: "Fix what is named above, then run `opscrew provision` again. If you remove scaling.crashLoopRollback, run it before you commit the plan, so OpsCrew also removes a controller an earlier version installed.",
    },
  );
}

/**
 * The part of {@link requireValidCrashLoopInstall} the plan alone answers, for the start of a run:
 * on a server OpsCrew creates, the rest is checked only once its infrastructure was applied.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the app has web or worker copies on other servers.
 */
export function requireCrashLoopOnOneServer(plan: DeployPlan): void {
  if (plan.scaling?.crashLoopRollback === undefined || !onOneServer(plan.target.provider)) return;
  refuseCrashLoop(crashLoopCopyIssues(plan));
}

/**
 * Enforces {@link controllerInstallIssues} and the PR-3 single-server gate before any crash-loop
 * host plan is shown or applied.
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
  > &
    Partial<Pick<DeployPlan, "processes">>,
  facts: ControllerInstallFacts,
): void {
  refuseCrashLoop([...controllerInstallIssues(plan, facts), ...crashLoopCopyIssues(plan)]);
}

/**
 * True when the committed plan file (`HEAD:<planRelPath>`, falling back to the on-disk file only
 * when not inside a git checkout with `HEAD`) declares `crashLoopRollback:`. Mirrors
 * {@link committedHasGameAgent} so removing `scaling.crashLoopRollback` from `opscrew/plan.yaml`
 * still removes the controller from a cloud server.
 */
export async function committedHasCrashLoop(
  root: string,
  planPath: string,
  runner?: Pick<PhaseDeps["runner"], "run">,
): Promise<boolean> {
  const relPath = relative(root, planPath).replaceAll("\\", "/");
  if (runner !== undefined && relPath.length > 0 && !relPath.startsWith("..")) {
    try {
      const res = await runner.run("git", ["show", `HEAD:${relPath}`], { cwd: root });
      if (res.exitCode === 0 && res.stdout.trim().length > 0) {
        return /\bcrashLoopRollback\s*:/.test(res.stdout);
      }
    } catch {
      // Fall back to on-disk plan file when not inside a git checkout with HEAD.
    }
  }
  const onDisk = await readTextIfExists(planPath);
  return onDisk !== undefined && /\bcrashLoopRollback\s*:/.test(onDisk);
}

/**
 * True when the controller may be on the server though the plan no longer asks for it: this
 * computer recorded its approved recipe, which a commit of the removal doesn't change, or the
 * committed plan still has it ({@link committedHasCrashLoop}).
 */
export async function hadCrashLoopController(
  deps: Pick<PhaseDeps, "paths" | "runner">,
): Promise<boolean> {
  return (
    (await readApprovedControllerHashes(deps.paths))["crash-loop"] !== undefined ||
    (await committedHasCrashLoop(deps.paths.root, deps.paths.files.plan, deps.runner))
  );
}

/**
 * Verifies that the environment's deploy workflow writes `.release` records and keeps
 * `.controllers/start.sh` before installing the crash-loop controller (ADR 0042 Consequences).
 * Checks `HEAD:<workflowPath>` first when present in git (so an unmerged workflow PR cannot be
 * bypassed), falling back to the working-tree workflow for a brand-new environment.
 */
export async function requireDeployWorkflowSupportsCrashLoop(
  root: string,
  plan: Pick<DeployPlan, "app" | "environment" | "cicd">,
  runner?: Pick<PhaseDeps["runner"], "run">,
): Promise<void> {
  const wfPath =
    plan.cicd.workflowPath ||
    workflowPathFor(plan.app.key, plan.environment?.name, plan.cicd.provider);
  let workflowText: string | undefined;
  let fromCommitted = false;
  if (runner !== undefined) {
    try {
      const res = await runner.run("git", ["show", `HEAD:${wfPath}`], { cwd: root });
      if (res.exitCode === 0 && res.stdout.trim().length > 0) {
        workflowText = res.stdout;
        fromCommitted = true;
      }
    } catch {
      // Fall back to on-disk workflow when not inside a git checkout with HEAD.
    }
  }
  if (workflowText === undefined) {
    workflowText = await readTextIfExists(join(root, wfPath));
  }
  const hasRecords =
    workflowText?.includes(RELEASE_RECORD) === true && workflowText.includes(KEPT_START_SCRIPT);
  if (hasRecords) return;
  const where = fromCommitted
    ? `The committed deploy workflow (${wfPath})`
    : `The deploy workflow (${wfPath})`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Cannot install the crash-loop rollback controller: ${where} does not write ${RELEASE_RECORD} records and ${KEPT_START_SCRIPT} yet. Nothing was changed.`,
    {
      hint: "Run `opscrew provision` and merge its pull request so the deploy workflow writes `.release` and `.controllers/start.sh`, then install the crash-loop controller.",
    },
  );
}

/**
 * Builds the single-quoted POSIX `sh -c '...'` command for reading server isolation and alert-path
 * facts as the deploy user. Exported so real-shell tests can execute the exact probe command.
 */
export function buildCloudIsolationProbeCommand(
  app: string,
  options: { appsDir?: string; runnersDir?: string; authorizedKeysPath?: string } = {},
): string {
  const appsDir = options.appsDir ?? "/srv/apps";
  const runnersDir = options.runnersDir ?? "/srv/runners";
  const akLine =
    options.authorizedKeysPath !== undefined
      ? `ak=${shellQuote(options.authorizedKeysPath)}`
      : `ak="$(getent passwd deploy 2>/dev/null | cut -d: -f6)/.ssh/authorized_keys"`;
  const body = [
    `APP=${shellQuote(app)}`,
    `APPS_DIR=${shellQuote(appsDir)}`,
    `RUNNERS_DIR=${shellQuote(runnersDir)}`,
    `other_apps=''`,
    `if [ -d "$APPS_DIR" ] && [ ! -L "$APPS_DIR" ]; then for d in "$APPS_DIR"/*; do [ -d "$d" ] || continue; a=\${d##*/}; [ "$a" = "$APP" ] && continue; other_apps="$other_apps $a"; done; fi`,
    `echo "other_apps:$other_apps"`,
    `previews=no`,
    `if [ -d "$APPS_DIR" ] && [ ! -L "$APPS_DIR" ]; then for p in "$APPS_DIR"/*/bin/opscrew-preview; do [ -f "$p" ] && previews=yes; done; fi`,
    akLine,
    `if [ -f "$ak" ] && grep -q 'opscrew-preview' "$ak" 2>/dev/null; then previews=yes; fi`,
    `echo "previews:$previews"`,
    `other_runner=no`,
    `if [ -d "$RUNNERS_DIR" ] && [ ! -L "$RUNNERS_DIR" ]; then for d in "$RUNNERS_DIR"/*; do [ -d "$d" ] || continue; a=\${d##*/}; [ "$a" = "$APP" ] && continue; other_runner=yes; done; fi`,
    `echo "other_runner:$other_runner"`,
    `alert=no`,
    `if [ -f "$ak" ] && grep -q 'opscrew-check' "$ak" 2>/dev/null; then alert=yes; fi`,
    `if systemctl list-units --type=timer --state=active --no-legend 'opscrew-uptime-report@*.timer' 2>/dev/null | grep -q 'opscrew-uptime-report@'; then alert=yes; fi`,
    `echo "alert:$alert"`,
  ].join("\n");
  return `sh -c ${shellQuote(body)}`;
}

/** Parses stdout from {@link buildCloudIsolationProbeCommand}. */
export function parseCloudIsolationProbe(
  stdout: string,
): Omit<CloudCrashLoopContext, "crashLoopFacts"> {
  const lines = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) lines.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }
  const otherApps = (lines.get("other_apps") ?? "")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    otherApps,
    sharedWithPreviews: lines.get("previews") === "yes",
    otherAppRunner: lines.get("other_runner") === "yes",
    copyKeyMisplaced: false,
    hasAlertPath: lines.get("alert") === "yes",
  };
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
  const res = await remote.run(buildCloudIsolationProbeCommand(app), { timeoutMs: 30_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew could not inspect the server's isolation and alert-path state (exit ${res.exitCode}). Nothing was changed.`,
      { hint: "Verify SSH access as the deploy user and run provision again." },
    );
  }
  return {
    crashLoopFacts,
    ...parseCloudIsolationProbe(res.stdout),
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
 * After a host plan with `steps`, keeps this computer's record of the approved recipe, which
 * `status` compares with the server's and a later removal goes by: recorded with the setting on,
 * once the controller's step was applied (`outcome`) or found it in place; cleared with the
 * setting off, once the step removed it or there was none. Nothing with `planOnly`.
 */
export async function keepCrashLoopRecord(
  deps: Pick<PhaseDeps, "paths">,
  input: {
    plan: DeployPlan;
    steps: readonly Pick<HostStep, "id" | "state">[];
    outcome?: Pick<HostPlanOutcome, "steps">;
    planOnly?: boolean | undefined;
  },
): Promise<void> {
  if (input.planOnly === true) return;
  const step = input.steps.find((item) => item.id === "crash-loop");
  const done = step?.state === "in-place" || input.outcome?.steps.includes("crash-loop") === true;
  const desired = desiredCrashLoopOf(input.plan);
  if (desired === undefined) {
    if (step === undefined || done) await clearApprovedControllerHash(deps.paths, "crash-loop");
  } else if (done) {
    const recipeSha256 = sha256Hex(crashLoopRecipeText(input.plan.app.name, desired));
    await recordApprovedControllerHash(deps.paths, "crash-loop", recipeSha256);
  }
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
    /** With `planOnly`: why its plan can't be shown yet is kept here for the run's result. */
    later?: string[];
    /** Optional pre-checked flag indicating the previous plan had crash-loop enabled (for removal). */
    hadCrashLoop?: boolean;
    host?: CloudCrashLoopHost;
  },
): Promise<HostPlanOutcome | undefined> {
  const { plan } = input;
  if (!isCloudTarget(plan.target)) return undefined;
  const enabled = plan.scaling?.crashLoopRollback !== undefined;
  const hadCrashLoop =
    enabled ||
    input.host?.inspectContext !== undefined ||
    (input.hadCrashLoop ?? (await hadCrashLoopController(deps)));
  if (!enabled && !hadCrashLoop) return undefined;
  if (enabled) {
    await requireDeployWorkflowSupportsCrashLoop(deps.paths.root, plan, deps.runner);
  }

  const remote = await deployShell(deps, plan, input.services);
  if (remote === undefined) {
    if (input.planOnly === true) {
      follows(
        deps,
        input.later,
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
  if (hostPlan === undefined) {
    // Nothing to remove: forget the recorded recipe, so later runs don't look for it again.
    await keepCrashLoopRecord(deps, { plan, steps: [], planOnly: input.planOnly });
    return undefined;
  }

  const baseApply = input.host?.apply ?? input.services.own?.host?.apply ?? applyHostPlan;
  const intro = enabled ? crashLoopApprovalDetails(plan) : [];
  const phrase = crashLoopConfirmPhrase(plan);
  const title = enabled
    ? `Install crash-loop auto-rollback controller for "${plan.app.name}"`
    : `Remove crash-loop auto-rollback controller for "${plan.app.name}"`;

  const outcome = await approveAndApplyHostPlan(deps, {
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
  await keepCrashLoopRecord(deps, {
    plan,
    steps: hostPlan.steps,
    outcome,
    planOnly: input.planOnly,
  });
  return outcome;
}
