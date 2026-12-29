/**
 * Provisioning and isolation checks for the one-time crash-loop auto-rollback controller
 * (Feature 058 Wave B, ADR 0042 Follow-up PR 3; multi-server extension in Feature 115, ADR 0042
 * Amendment of 2026-12-27 point 4).
 *
 * Enforces {@link controllerInstallIssues} before any host plan is shown or applied (refusing
 * shared servers, previews, non-server targets, `opscrew-previous-tag`, and missing alert paths)
 * across `app` and every kept copy server, attaches ADR 0042 D4's disclosure text, every policy
 * bound, the servers it may switch, and what it never does (FR-11507) to the approval details, and
 * requires `ApprovalGate` `kind: "host-apply"` with `planHash` and `confirmPhrase: "<app>-<env>"`
 * (NO `allowDestroy` per ADR 0042 D10).
 */
import { relative } from "node:path";
import {
  AUTOSCALE_COPY_PROXY_PORT,
  applyHostPlan,
  CRASH_LOOP_CREDENTIAL_DISCLOSURE,
  CRASH_LOOP_DEFAULT_TIMER_INTERVAL_SEC,
  type CrashLoopFacts,
  crashLoopCredentialDisclosure,
  crashLoopRecipeText,
  type DesiredCrashLoop,
  type HostFacts,
  type HostPlan,
  type HostStep,
  inspectCrashLoop,
  otherActiveApps,
  planCopyControl,
  planCrashLoop,
  settleHostPlan,
} from "@opscrew/connector-ssh-host";
import type { PhaseName, RemoteExec } from "@opscrew/contracts";
import {
  type ControllerInstallFacts,
  type CrashLoopRollbackPolicy,
  controllerInstallIssues,
} from "@opscrew/controllers";
import { OpsCrewError, readTextIfExists, sha256Hex } from "@opscrew/core";
import {
  IMAGES,
  KEPT_START_SCRIPT,
  LB_HEALTH_CHECK_RETRIES,
  loadBalancerHealthIntervalSeconds,
  RELEASE_RECORD,
  shellQuote,
  usesProviderBalancerGate,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  appCopyServers,
  createdCopies,
  type DeployPlan,
  isCloudTarget,
  onOneServer,
  requireWebProcess,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { approveAndApplyHostPlan, type HostAdapterApi, type HostPlanOutcome } from "../shared";
import { loginShell } from "../shared/servers";
import { deployShell } from "../status/certificates";
import {
  clearApprovedControllerHash,
  readApprovedControllerHashes,
  recordApprovedControllerHash,
} from "../status/controllers";
import {
  buildCopyKeyMisplacedProbeCommand,
  controlledCopies,
  ensureCopyControlKeyOnApp,
  knownHostLineForAddress,
  planCopiesOf,
  readCopyControlKeyOnApp,
  removeLeftCopyKeys,
} from "./autoscale";
import { readDeployWorkflow } from "./deploy-workflow";
import { follows } from "./plan-steps";
import type { ServerReach } from "./secrets";
import type { LaterPlan, ProvisionServices } from "./types";

/** Inspected context needed on a server before installing or removing the crash-loop controller. */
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

/** Optional host adapter overrides for testing {@link applyMultiServerCrashLoop}. */
export interface MultiServerCrashLoopHost {
  inspectApp?: (remote: RemoteExec, app: string) => Promise<CloudCrashLoopContext>;
  inspectCopy?: (
    remote: RemoteExec,
    app: string,
    server: string,
  ) => Promise<Omit<CloudCrashLoopContext, "crashLoopFacts">>;
  ensureCopyKey?: (
    remote: RemoteExec,
    app: string,
  ) => Promise<{ publicKey: string; sha256: string }>;
  apply?: HostAdapterApi["apply"];
  copyRemote?: (server: string) => Promise<RemoteExec>;
  appRemote?: () => Promise<RemoteExec | undefined>;
}

/** Typed confirmation phrase `<app>-<env>` required by ADR 0042 D10 (no `allowDestroy`). */
export function crashLoopConfirmPhrase(plan: Pick<DeployPlan, "app" | "environment">): string {
  const env = plan.environment?.name ?? "prod";
  return `${plan.app.name}-${env}`;
}

/** Kept web and worker copy servers in switch order (web copies first, then worker servers). */
export function crashLoopKeptCopies(
  plan: Pick<DeployPlan, "app"> & Partial<Pick<DeployPlan, "processes" | "scaling">>,
): Array<{ name: string; role: "web" | "worker" }> {
  const webSet = new Set(plan.app.servers ?? []);
  return appCopyServers(plan).map((name) => ({
    name,
    role: webSet.has(name) ? "web" : "worker",
  }));
}

/**
 * Approval disclosure lines required by Constitution I, ADR 0042 D4/D10, and Feature 115:
 * names every policy bound, the servers it may switch, what it never does (FR-11507), and where
 * the credential lives, what it reaches, and who can exceed the recipe's limits.
 */
export function crashLoopApprovalDetails(
  plan: Pick<DeployPlan, "app" | "environment" | "scaling"> &
    Partial<Pick<DeployPlan, "processes">>,
  options: { timerIntervalSec?: number } = {},
): string[] {
  const policy = plan.scaling?.crashLoopRollback;
  if (policy === undefined) return [];
  const interval = options.timerIntervalSec ?? CRASH_LOOP_DEFAULT_TIMER_INTERVAL_SEC;
  const keptCopies = crashLoopKeptCopies(plan);
  if (keptCopies.length === 0) {
    return [
      CRASH_LOOP_CREDENTIAL_DISCLOSURE,
      `Crash-loop rollback bounds for ${policy.app} (${policy.environment}) on server "${APP_SERVER}": restartThreshold=${policy.restartThreshold}, observationWindowSeconds=${policy.observationWindowSeconds}s, previousReleaseSource="${policy.previousReleaseSource}", timerInterval=${interval}s, one-time rollback per release (servers, data volumes, and database kept; deploys paused and controller disarmed until \`opscrew rollback --env ${policy.environment} --resume\`).`,
    ];
  }
  const webCopies = keptCopies.filter((c) => c.role === "web").map((c) => c.name);
  const workerCopies = keptCopies.filter((c) => c.role === "worker").map((c) => c.name);
  const allServers = [APP_SERVER, ...keptCopies.map((c) => c.name)];
  const lbKind = usesProviderBalancerGate(plan)
    ? "provider health gate"
    : "edge active-copies list";
  const created = createdCopies(plan);
  return [
    crashLoopCredentialDisclosure(keptCopies.map((c) => c.name)),
    `Crash-loop rollback bounds for ${policy.app} (${policy.environment}): servers it may switch in order=[${allServers.join(", ")}]${webCopies.length > 0 ? ` (web copies: ${webCopies.join(", ")})` : ""}${workerCopies.length > 0 ? ` (worker servers: ${workerCopies.join(", ")})` : ""}, load balancer=${lbKind}, restartThreshold=${policy.restartThreshold} per web copy (worker restarts do not trigger it), observationWindowSeconds=${policy.observationWindowSeconds}s, previousReleaseSource="${policy.previousReleaseSource}", timerInterval=${interval}s, one-time rollback per release across the whole app (deploys paused and controller disarmed until \`opscrew rollback --env ${policy.environment} --resume\`).`,
    `What it checks before switching anything and what it never does: every kept web and worker server must answer, run the same release, hold the same previous release with its image, have matching migration records, unchanged settings since the previous release, and no other deploy or hold running. It never runs a migration or release command, never changes or restores a database or volume, never creates, resizes, or deletes a server, never chooses any release other than the recorded previous one, never takes the last healthy copy out of the load, and never retries automatically after a failure or crash (it stops halfway, keeps any failed server out of the load and deploys paused, and names which server runs which release).${created.length > 0 ? ` Created servers (${created.map((c) => c.server).join(", ")}) follow server "${APP_SERVER}"'s release as today.` : ""}`,
  ];
}

/** Converts a plan's `scaling.crashLoopRollback` into {@link DesiredCrashLoop} for `planHost`/`planCrashLoop`. */
export function desiredCrashLoopOf(
  plan: Pick<DeployPlan, "app" | "scaling" | "deploy"> &
    Partial<Pick<DeployPlan, "processes" | "network" | "dns">>,
  options: {
    timerIntervalSec?: number;
    nodeImage?: string;
    copyKeySha256?: string;
    hostKeys?: Readonly<Record<string, readonly string[]>>;
    sshPorts?: Readonly<Record<string, number>>;
  } = {},
): DesiredCrashLoop | undefined {
  const policy = plan.scaling?.crashLoopRollback;
  if (policy === undefined) return undefined;
  const keptCopies = crashLoopKeptCopies(plan);
  const base: DesiredCrashLoop = {
    environment: policy.environment,
    server: APP_SERVER,
    restartThreshold: policy.restartThreshold,
    observationWindowSeconds: policy.observationWindowSeconds,
    previousReleaseSource: policy.previousReleaseSource,
    timerIntervalSec: options.timerIntervalSec ?? CRASH_LOOP_DEFAULT_TIMER_INTERVAL_SEC,
    ...(plan.deploy.healthTimeoutSeconds === undefined
      ? {}
      : { healthTimeoutSeconds: plan.deploy.healthTimeoutSeconds }),
    nodeImage: options.nodeImage ?? IMAGES.nodeAlpine.ref,
  };
  if (keptCopies.length === 0) return base;
  if (options.copyKeySha256 === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Cannot configure multi-server crash-loop rollback without the copy-control key SHA-256 on app. Nothing was changed.",
    );
  }
  const members = plan.network?.members ?? [];
  const copies = keptCopies.map(({ name, role }) => {
    const member = members.find((m) => m.name === name);
    if (member === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Cannot configure crash-loop rollback: copy server "${name}" has no private WireGuard address in opscrew/plan.yaml. Nothing was changed.`,
        {
          hint: "Run `opscrew provision` so the private WireGuard network assigns addresses to every copy server, then configure crash-loop rollback.",
        },
      );
    }
    const sshPort = options.sshPorts?.[name] ?? 22;
    const hostKey = knownHostLineForAddress(member.address, sshPort, options.hostKeys?.[name]);
    return {
      name,
      address: member.address,
      sshPort,
      role,
      ...(hostKey !== undefined ? { hostKey } : {}),
    };
  });
  const providerGate = usesProviderBalancerGate(plan);
  const healthCheckPath = providerGate
    ? requireWebProcess(plan as DeployPlan, "crash-loop rollback").healthPath
    : (plan.app.healthPath ?? "/");
  const healthCheckIntervalSeconds = providerGate
    ? Math.max(5, Math.min(300, loadBalancerHealthIntervalSeconds(plan as DeployPlan)))
    : Math.max(5, Math.min(300, plan.scaling?.loadBalancer?.healthCheckIntervalSeconds ?? 10));
  return {
    ...base,
    copies,
    loadBalancerKind: providerGate ? "provider" : "edge",
    copyKeySha256: options.copyKeySha256,
    drainSeconds: 15,
    healthCheckIntervalSeconds,
    ...(providerGate ? { healthCheckRetries: LB_HEALTH_CHECK_RETRIES } : {}),
    healthCheckPath,
    ...(plan.dns?.domain !== undefined && plan.dns.domain !== ""
      ? { primaryHost: plan.dns.domain }
      : {}),
    copyProxyPort: AUTOSCALE_COPY_PROXY_PORT,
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

/** Stops when `issues` says why the controller can't be installed. */
function refuseCrashLoop(issues: readonly string[]): void {
  if (issues.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Cannot install the crash-loop rollback controller: ${issues.join(" ")} Nothing was changed.`,
    {
      hint: "Fix what is named above, then run `opscrew provision` again. If you remove scaling.crashLoopRollback instead, that run also removes a controller an earlier version installed.",
    },
  );
}

/**
 * Enforces {@link controllerInstallIssues} before any crash-loop host plan is shown or applied
 * (multi-server apps with kept or created copies are allowed since Feature 115).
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
  refuseCrashLoop(controllerInstallIssues(plan, facts));
}

/**
 * True when the committed plan file (`HEAD:<planRelPath>`, falling back to the on-disk file only
 * when not inside a git checkout with `HEAD`) declares `crashLoopRollback:`. Mirrors
 * {@link committedHasGameAgent} so removing `scaling.crashLoopRollback` from `opscrew/plan.yaml`
 * still removes the controller from a server.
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
 * True when the controller may be on the server though the plan no longer asks for it, by what is
 * here (`leftOnServer` asks the server): this computer recorded its approved recipe, which a commit
 * of the removal doesn't change, or the committed plan still has it ({@link committedHasCrashLoop}).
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
 * `.controllers/start.sh` (and on multi-server apps, saves `.controllers/start.sh` and
 * `settingsHash` on every kept copy) before installing the crash-loop controller (ADR 0042
 * Consequences, Feature 115 D3/D4).
 */
export async function requireDeployWorkflowSupportsCrashLoop(
  root: string,
  plan: DeployPlan,
  runner?: Pick<PhaseDeps["runner"], "run">,
): Promise<void> {
  const { path, committed, holds } = await readDeployWorkflow(root, plan, runner);
  const multi = appCopyServers(plan).length > 0;
  const ok =
    holds(RELEASE_RECORD) &&
    holds(KEPT_START_SCRIPT) &&
    (!multi || (holds("opscrew-copy-start.sh") && holds("settingsHash")));
  if (ok) return;
  const where = committed
    ? `The committed deploy workflow (${path})`
    : `The deploy workflow (${path})`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    multi
      ? `Cannot install the crash-loop rollback controller: ${where} does not save ${KEPT_START_SCRIPT} and settingsHash on copy servers yet. Nothing was changed.`
      : `Cannot install the crash-loop rollback controller: ${where} does not write ${RELEASE_RECORD} records and ${KEPT_START_SCRIPT} yet. Nothing was changed.`,
    {
      hint: multi
        ? "Run `opscrew provision` and merge its pull request so the deploy workflow saves `.release` (with settingsHash) and `.controllers/start.sh` on every copy server, then install the crash-loop controller."
        : "Run `opscrew provision` and merge its pull request so the deploy workflow writes `.release` and `.controllers/start.sh`, then install the crash-loop controller.",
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
 * Read-only inspection on a server (`deploy` login, `docker` or `root` privilege)
 * to gather both {@link CrashLoopFacts} and the D4/D7 isolation and alert-path facts.
 */
async function defaultInspectCloudCrashLoopContext(
  remote: RemoteExec,
  app: string,
  rootImage: string,
  privilege: "root" | "docker" = "docker",
  includeCrashLoop = true,
): Promise<CloudCrashLoopContext> {
  const crashLoopFacts = includeCrashLoop
    ? await inspectCrashLoop(remote, privilege, rootImage)
    : {
        version: null,
        script: null,
        bundle: null,
        service: null,
        timer: null,
        instances: [],
      };
  const res = await remote.run(buildCloudIsolationProbeCommand(app), { timeoutMs: 30_000 });
  if (res.exitCode !== 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew could not inspect the server's isolation and alert-path state (exit ${res.exitCode}). Nothing was changed.`,
      { hint: "Verify SSH access as the deploy user and run provision again." },
    );
  }
  const keyRes = await remote.run(buildCopyKeyMisplacedProbeCommand(), { timeoutMs: 15_000 });
  const misplaced = keyRes.exitCode === 0 && keyRes.stdout.includes("copy_key_misplaced:yes");
  return {
    crashLoopFacts,
    ...parseCloudIsolationProbe(res.stdout),
    copyKeyMisplaced: misplaced,
  };
}

/**
 * Builds the standalone hash-bindable {@link HostPlan} for a server's crash-loop controller,
 * or `undefined` when neither enabled nor currently installed on the server.
 */
export function cloudCrashLoopPlan(
  plan: DeployPlan,
  context: CloudCrashLoopContext,
  options: Parameters<typeof desiredCrashLoopOf>[1] = {},
): HostPlan | undefined {
  const desired = desiredCrashLoopOf(plan, options);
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
    desired?: DesiredCrashLoop | undefined;
  },
): Promise<void> {
  if (input.planOnly === true) return;
  const step = input.steps.find((item) => item.id === "crash-loop");
  const done = step?.state === "in-place" || input.outcome?.steps.includes("crash-loop") === true;
  const desired =
    input.desired ??
    (appCopyServers(input.plan).length === 0 ? desiredCrashLoopOf(input.plan) : undefined);
  if (input.plan.scaling?.crashLoopRollback === undefined) {
    if (step === undefined || done) await clearApprovedControllerHash(deps.paths, "crash-loop");
  } else if (done && desired !== undefined) {
    const recipeSha256 = sha256Hex(crashLoopRecipeText(input.plan.app.name, desired));
    await recordApprovedControllerHash(deps.paths, "crash-loop", recipeSha256);
  }
}

/**
 * On a single-server cloud VPS OpsCrew created, installs, updates, or removes the crash-loop
 * rollback controller via a SHA-256 hash-approved host plan with `confirmPhrase: "<app>-<env>"`
 * and NO `allowDestroy` (ADR 0042 D4, D7, D10). Multi-server apps use {@link applyMultiServerCrashLoop}.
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
    later?: LaterPlan[];
    /** Optional pre-checked flag indicating the previous plan had crash-loop enabled (for removal). */
    hadCrashLoop?: boolean;
    host?: CloudCrashLoopHost;
  },
): Promise<HostPlanOutcome | undefined> {
  const { plan } = input;
  if (!isCloudTarget(plan.target)) return undefined;
  if (appCopyServers(plan).length > 0) return undefined;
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
      follows(deps, input.later, {
        plan: "the crash-loop controller's host plan",
        why: "The server does not exist yet, so the crash-loop rollback controller host plan will be shown and approved once the server is created.",
      });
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

/**
 * Installs, updates, or removes the multi-server crash-loop rollback controller (Feature 115) on
 * `app` and `opscrew-copy-control` v8 (`rollback: true`) on every kept web and worker copy server
 * after extra servers have joined the private WireGuard network. Works uniformly for both cloud
 * VPS and own-server multi-server plans.
 */
export async function applyMultiServerCrashLoop(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    services: Pick<ProvisionServices, "remote" | "own">;
    phase: PhaseName;
    command: string;
    planOnly?: boolean;
    later?: LaterPlan[];
    hadCrashLoop?: boolean;
    serverReach?: readonly ServerReach[];
    host?: MultiServerCrashLoopHost;
  },
): Promise<HostPlanOutcome[]> {
  const { plan } = input;
  if (!onOneServer(plan.target.provider)) return [];
  const keptCopies = crashLoopKeptCopies(plan);
  const enabled = plan.scaling?.crashLoopRollback !== undefined;
  const hadCrashLoop =
    enabled ||
    input.host?.inspectApp !== undefined ||
    (input.hadCrashLoop ?? (await hadCrashLoopController(deps)));
  if (!enabled && !hadCrashLoop) return [];

  const rootImage = IMAGES.caddy.ref;
  const baseApply = input.host?.apply ?? input.services.own?.host?.apply ?? applyHostPlan;
  const apply: HostAdapterApi["apply"] = (r, p, opts) => baseApply(r, p, { ...opts, rootImage });
  const copyShell = async (server: string) =>
    input.host?.copyRemote !== undefined
      ? await input.host.copyRemote(server)
      : (await loginShell(deps, plan, server, input.services)).remote;

  // When the last kept copy is removed while extra servers remain in `plan.servers`, single-server
  // `applyCloudCrashLoop` handles `app`, and we still remove any leftover copy-control keys there.
  if (keptCopies.length === 0) {
    if ((plan.servers?.length ?? 0) === 0) return [];
    return removeLeftCopyKeys(deps, input, copyShell, apply);
  }
  if (enabled) {
    await requireDeployWorkflowSupportsCrashLoop(deps.paths.root, plan, deps.runner);
  }

  const appRemote =
    input.host?.appRemote !== undefined
      ? await input.host.appRemote()
      : await deployShell(deps, plan, input.services);
  if (appRemote === undefined) {
    if (input.planOnly === true) {
      follows(deps, input.later, {
        plan: "the crash-loop controller's host plans",
        why: "The server does not exist yet, so the crash-loop rollback controller host plans will be shown and approved once the servers are created.",
      });
      return [];
    }
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew could not connect to the app server over SSH to configure the crash-loop rollback controller. Nothing was changed.",
      { hint: `Run \`${input.command}\` again once the server is reachable over SSH.` },
    );
  }

  const appPrivilege: "root" | "docker" = plan.target.provider === "own" ? "root" : "docker";
  const inspectApp =
    input.host?.inspectApp ??
    ((r: RemoteExec, app: string) =>
      defaultInspectCloudCrashLoopContext(r, app, rootImage, appPrivilege, true));
  const appCtx = await inspectApp(appRemote, plan.app.name);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect server isolation, alert path, and crash-loop controller state (read-only)",
    target: APP_SERVER,
    decision: "allow",
  });

  const phrase = crashLoopConfirmPhrase(plan);
  const outcomes: HostPlanOutcome[] = [];

  if (!enabled) {
    const removePlan = cloudCrashLoopPlan(plan, appCtx);
    if (removePlan === undefined) {
      await keepCrashLoopRecord(deps, { plan, steps: [], planOnly: input.planOnly });
      outcomes.push(...(await removeLeftCopyKeys(deps, input, copyShell, apply)));
      return outcomes;
    }
    const outcome = await approveAndApplyHostPlan(deps, {
      plan: removePlan,
      remote: appRemote,
      apply,
      verifyLogin: async () => true,
      title: `Remove crash-loop auto-rollback controller for "${plan.app.name}"`,
      server: "the app server",
      planOf: "the crash-loop rollback controller",
      upToDate: `No crash-loop rollback controller is installed for "${plan.app.name}".`,
      command: input.command,
      phase: input.phase,
      confirmPhrase: phrase,
      ...(input.planOnly === true ? { planOnly: true } : {}),
      secrets: async () => ({}),
      applying: `Removing crash-loop rollback controller for "${plan.app.name}"`,
    });
    await keepCrashLoopRecord(deps, {
      plan,
      steps: removePlan.steps,
      outcome,
      planOnly: input.planOnly,
    });
    outcomes.push(outcome);
    if (outcome.applied || input.planOnly === true) {
      outcomes.push(...(await removeLeftCopyKeys(deps, input, copyShell, apply)));
    }
    return outcomes;
  }

  // Inspect every kept copy server for ADR 0042 D4 isolation.
  const copyRemotes = new Map<string, RemoteExec>();
  const allOtherApps = new Set<string>(appCtx.otherApps);
  let sharedWithPreviews = appCtx.sharedWithPreviews;
  let otherAppRunner = appCtx.otherAppRunner;
  let copyKeyMisplaced = appCtx.copyKeyMisplaced;

  for (const { name: copyServer } of keptCopies) {
    const copyRemote = await copyShell(copyServer);
    copyRemotes.set(copyServer, copyRemote);
    const extra = plan.servers?.find((s) => s.name === copyServer);
    const copyPrivilege: "root" | "docker" = extra?.target.provider === "own" ? "root" : "docker";
    const inspectCopy =
      input.host?.inspectCopy ??
      ((r: RemoteExec, app: string) =>
        defaultInspectCloudCrashLoopContext(r, app, rootImage, copyPrivilege, false));
    const copyCtx = await inspectCopy(copyRemote, plan.app.name, copyServer);
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `inspect copy server "${copyServer}" isolation state (read-only)`,
      target: copyServer,
      decision: "allow",
    });
    for (const other of copyCtx.otherApps) allOtherApps.add(other);
    if (copyCtx.sharedWithPreviews) sharedWithPreviews = true;
    if (copyCtx.otherAppRunner) otherAppRunner = true;
    if (copyCtx.copyKeyMisplaced) copyKeyMisplaced = true;
  }

  const combinedCtx: CloudCrashLoopContext = {
    crashLoopFacts: appCtx.crashLoopFacts,
    otherApps: [...allOtherApps],
    sharedWithPreviews,
    otherAppRunner,
    copyKeyMisplaced,
    hasAlertPath: appCtx.hasAlertPath,
  };

  requireValidCrashLoopInstall(plan, {
    crashLoop: plan.scaling?.crashLoopRollback,
    otherApps: combinedCtx.otherApps,
    sharedWithPreviews: combinedCtx.sharedWithPreviews,
    otherAppRunner: combinedCtx.otherAppRunner,
    copyKeyMisplaced: combinedCtx.copyKeyMisplaced,
    hasAlertPath: combinedCtx.hasAlertPath,
  });

  // Ensure copy-control SSH keypair on `app` (shared with autoscaler, ADR 0042 D2/D4).
  const ensureKey: (
    remote: RemoteExec,
    app: string,
  ) => Promise<{ publicKey: string; sha256: string } | undefined> =
    input.host?.ensureCopyKey ??
    (input.planOnly === true ? readCopyControlKeyOnApp : ensureCopyControlKeyOnApp);
  const copyKey = await ensureKey(appRemote, plan.app.name);
  if (copyKey === undefined) {
    follows(deps, input.later, {
      plan: "the crash-loop controller's host plans",
      why: `The crash-loop rollback controller's host plans follow once its copy-control SSH key is on the app's server: \`${input.command}\` makes the key there, then shows each plan and asks for its approval separately.`,
    });
    return outcomes;
  }

  // Install `opscrew-copy-control` v8 (`rollback: true`) on every kept copy server.
  // Aligns `workers`, `gate`, and `selfStart` with autoscaling so neither controller fights the other.
  const autoscaleCopies = new Map(controlledCopies(plan).map((c) => [c.name, c.workers]));
  const planned = Object.entries(planCopiesOf(plan).workers);
  const providerGate = usesProviderBalancerGate(plan);
  const webAutoscale =
    plan.scaling?.autoscale !== undefined && plan.scaling.autoscale.poolMode !== "on-demand";

  for (const { name: copyServer, role } of keptCopies) {
    const copyRemote = copyRemotes.get(copyServer);
    if (copyRemote === undefined) continue;
    const serverWorkers = planned.filter(([, on]) => on.includes(copyServer)).map(([name]) => name);
    const workers =
      autoscaleCopies.get(copyServer) ??
      (role === "worker" && serverWorkers.length > 0 ? serverWorkers : undefined);
    const memberAddress =
      providerGate && role === "web" && workers === undefined
        ? plan.network?.members.find((m) => m.name === copyServer)?.address
        : undefined;
    const copyPlan: HostPlan = await settleHostPlan(
      copyRemote,
      planCopyControl({
        app: plan.app.name,
        enabled: true,
        publicKey: copyKey.publicKey,
        rollback: true,
        ...(workers !== undefined ? { workers } : {}),
        ...(providerGate && role === "web" ? { gate: true } : {}),
        ...(webAutoscale && memberAddress !== undefined
          ? {
              selfStart: {
                proxyAddress: memberAddress,
                healthCheckPath: requireWebProcess(plan, "crash-loop rollback").healthPath,
                ...(plan.dns.domain !== undefined && plan.dns.domain !== ""
                  ? { primaryHost: plan.dns.domain }
                  : {}),
                ...(plan.deploy.healthTimeoutSeconds !== undefined
                  ? { healthTimeoutSeconds: plan.deploy.healthTimeoutSeconds }
                  : {}),
              },
            }
          : {}),
        planWorkers: serverWorkers,
      }),
      { rootImage },
    );
    const copyOutcome = await approveAndApplyHostPlan(deps, {
      plan: copyPlan,
      remote: copyRemote,
      apply,
      verifyLogin: async () => true,
      title: `Install copy-control command (with rollback) on server "${copyServer}" for "${plan.app.name}"`,
      server: `server "${copyServer}"`,
      planOf: `copy-control on "${copyServer}"`,
      upToDate: `Copy-control on server "${copyServer}" for "${plan.app.name}" is already up to date.`,
      command: input.command,
      phase: input.phase,
      ...(input.planOnly === true ? { planOnly: true } : {}),
      secrets: async () => ({}),
      applying: `Installing copy-control (with rollback) on server "${copyServer}"`,
    });
    outcomes.push(copyOutcome);
  }

  const hostKeys: Record<string, readonly string[]> = {};
  const sshPorts: Record<string, number> = {};
  for (const reach of input.serverReach ?? []) {
    const lines = reach.knownHosts
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    hostKeys[reach.name] = lines;
    for (const line of lines) {
      const hostField = line.split(/\s+/, 1)[0] ?? "";
      const match = /^\[[^\]]+\]:(\d+)$/.exec(hostField);
      if (match !== null) {
        const port = Number(match[1]);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) {
          sshPorts[reach.name] = port;
          break;
        }
      }
    }
  }
  const desired = desiredCrashLoopOf(plan, { copyKeySha256: copyKey.sha256, hostKeys, sshPorts });
  const rawHostPlan = cloudCrashLoopPlan(plan, combinedCtx, {
    copyKeySha256: copyKey.sha256,
    hostKeys,
    sshPorts,
  });
  if (rawHostPlan === undefined || desired === undefined) return outcomes;
  const hostPlan = await settleHostPlan(appRemote, rawHostPlan, { rootImage });

  const intro = crashLoopApprovalDetails(plan);
  const outcome = await approveAndApplyHostPlan(deps, {
    plan: hostPlan,
    remote: appRemote,
    apply,
    verifyLogin: async () => true,
    title: `Install multi-server crash-loop auto-rollback controller for "${plan.app.name}"`,
    server: "the app server",
    planOf: "the crash-loop rollback controller",
    upToDate: `The crash-loop rollback controller for "${plan.app.name}" is already up to date.`,
    ...(intro.length > 0 ? { intro } : {}),
    command: input.command,
    phase: input.phase,
    // ADR 0042 D10 & Amendment point 5: typed `<app>-<env>`, NO `allowDestroy`.
    confirmPhrase: phrase,
    ...(input.planOnly === true ? { planOnly: true } : {}),
    secrets: async () => ({}),
    applying: `Installing multi-server crash-loop rollback controller for "${plan.app.name}"`,
  });
  await keepCrashLoopRecord(deps, {
    plan,
    steps: hostPlan.steps,
    outcome,
    planOnly: input.planOnly,
    desired,
  });
  outcomes.push(outcome);
  const inPlace = outcome.applied || hostPlan.steps.every((step) => step.state === "in-place");
  if (inPlace || input.planOnly === true) {
    outcomes.push(...(await removeLeftCopyKeys(deps, input, copyShell, apply)));
  }
  return outcomes;
}
