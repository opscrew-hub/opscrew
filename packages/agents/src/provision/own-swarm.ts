import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
  applySwarmAddonPlan,
  applySwarmAutoscalePlan,
  applySwarmPlan,
  applySwarmSnapshotSchedule,
  inspectOwnSwarmSnapshotSchedule,
  inspectSwarmAddonState,
  inspectSwarmAutoscaleHost,
  inspectSwarmHost,
  lastSwarmRotation,
  planSwarmAddonDeploy,
  planSwarmAddonRemove,
  planSwarmAutoscaleInstall,
  planSwarmAutoscaleRemove,
  planSwarmDeploy,
  planSwarmSnapshotSchedule,
  readSwarmAddonStackFile,
  requireSwarmTurn,
  SWARM_ADDON_NAMES,
  type SwarmAddonLiveMeta,
  type SwarmAddonName,
  type SwarmAddonPlan,
  type SwarmHostPlan,
  type SwarmStageName,
  swarmAddonPlanHash,
  swarmAddonStackName,
  swarmImageAccess,
  swarmNetworks,
  swarmPlanHash,
  swarmServiceEnv,
  swarmServiceReplicas,
  swarmServiceUses,
  swarmServiceVersions,
  swarmSnapshotScheduleHash,
  swarmStackName,
  swarmStackState,
  swarmStageFilePath,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { SWARM_GATE_SHA256 } from "@opscrew/controllers";
import {
  errorText,
  exists,
  maskStartSecrets,
  OpsCrewError,
  readTextIfExists,
  sha256Hex,
  toPosixRelative,
  writeFileAtomic,
} from "@opscrew/core";
import {
  enabledSwarmAddons,
  IMAGES,
  PORTAINER_STACK_VARIABLES,
  portainerSecretVariables,
  type RenderContext,
  renderInfra,
  renderOwnSwarmSnapshotUnits,
  renderStorage,
  renderSwarmAddonStack,
  renderSwarmScalerRecipe,
  secretVariables,
  swarmAppVariable,
  swarmAutoscaleDisclosure,
  swarmAutoscaleReplicaVars,
  swarmOneShots,
} from "@opscrew/iac-templates";
import {
  companionsOf,
  controllerInstallIssues,
  type DeployPlan,
  type Requirements,
  snapshotScheduleOf,
} from "@opscrew/plan-schema";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { resolveSwarmAddonValues, type SwarmAddonValues } from "../addons/swarm-env";
import {
  isItsSwarmAddon,
  type SwarmAddonDeploy,
  swarmAddonRemovalNotes,
  swarmAddonSharing,
  swarmAddonStep,
  swarmSecretsLeftText,
} from "../addons/swarm-share";
import { type DeployedSwarmAddon, warnOfDownSwarmAddons } from "../addons/swarm-wait";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { addSplitLiterals } from "../logs/lines";
import {
  keptSwarmImageText,
  ownSwarmStack,
  ownSwarmStackEnv,
  recordOwnSwarmPin,
  requireNoOldSwarmCompanion,
  requireOwnSwarmDeploys,
  requireOwnSwarmStack,
  resolveOwnSwarmNode,
  runningServiceImages,
  runningStackValues,
  swarmCloudflareAccessWarnings,
  swarmEncryptionRefusal,
  swarmEncryptionWarnings,
  usedCompanions,
} from "../own/swarm";
import { applySwarmRoot, initSwarmRoot } from "../own/swarm-cloudflare";
import {
  lastSwarmRun,
  runSwarmStages,
  type SwarmWatch,
  stageWords,
  swarmHealthyMinutes,
  waitSwarmHealthy,
} from "../own/swarm-stages";
import { isPreviewsStack, requireNoPreviewsOnSwarm } from "../previews/gate-neighbours";
import { readPendingRotation, unfinishedRotation } from "../rotate/values-pending";
import {
  assembleAppEnv,
  existingStateEngine,
  type GeneratedValues,
  hasState,
  randomPassword,
  readValidJson,
  type StorageLogin,
  writePlanIfChanged,
} from "../shared";
import type { AppEnvironment } from "../shared/app-env";
import {
  changeGenerated,
  GeneratedValuesSchema,
  generatedValuesFile,
  registerAppSecrets,
  requireBasicAuthSecret,
  withLeftPasswords,
} from "../shared/app-secrets";
import { approvalEntry } from "../shared/approvals";
import { checkDockerFor32Bit, readDockerVersion } from "../shared/docker-32bit";
import { approveAndWriteRenderedFiles, movedImageLines } from "../shared/files";
import { connectOwnServer } from "../shared/own-server";
import { heldPreviousValues } from "../shared/portainer-stacks";
import { readValuesFile, requireDecrypted } from "../shared/values-file";
import { readAppValues } from "../values/record";
import { setupCloudflare } from "./credentials";
import { type GeneratedValue, keptGeneratedValues, requireSameValues } from "./known-values";
import type { OwnSwarmRepository } from "./own-swarm-repository";
import { clearDestroyedAt } from "./plan-apply";
import { planStep, type Unplanned } from "./plan-steps";
import type { PublishResult } from "./publish";
import { stackGeneratedVariables } from "./secrets";
import { applySharedCloudflare, planSharedCloudflare } from "./shared-cloudflare";
import { deploymentRecord, provisionEngine } from "./steps";
import {
  applyStorage,
  providerBucket,
  requireR2Cloudflare,
  requireStorageKey,
  storageLogin,
} from "./storage";
import {
  approveStepFlags,
  type StepApproval,
  type SwarmStepPlan,
  stepNotApprovedText,
  swarmStepFields,
} from "./swarm-steps";
import type { LaterPlan, PlanToCome, ProvisionOptions, ProvisionResult } from "./types";

/**
 * Clamps live Swarm service replica counts to each autoscaled service's `[minCopies, maxCopies]`
 * bounds (defaulting to `minCopies` on first deploy) and returns the env map streamed on stdin so
 * `docker stack deploy` preserves autoscaled counts on Own Swarm (Feature 113, T11322, FR-11328).
 */
export function resolveOwnSwarmAutoscaleReplicas(
  plan: DeployPlan,
  liveReplicas: Readonly<Record<string, number>>,
): { readonly env: Record<string, string>; readonly summary: string[] } {
  const vars = swarmAutoscaleReplicaVars(plan);
  const env: Record<string, string> = {};
  const summary: string[] = [];
  for (const entry of vars) {
    const live = liveReplicas[entry.service];
    const chosen =
      live === undefined
        ? entry.minCopies
        : Math.max(entry.minCopies, Math.min(entry.maxCopies, live));
    env[entry.envVar] = String(chosen);
    summary.push(
      live === undefined
        ? `${entry.service}=${chosen} (minCopies)`
        : chosen === live
          ? `${entry.service}=${chosen} (preserved live)`
          : `${entry.service}=${chosen} (clamped from live ${live} to [${entry.minCopies}, ${entry.maxCopies}])`,
    );
  }
  return { env, summary };
}

/** The services of a stack file OpsCrew rendered. */
const StackServicesSchema = z.object({ services: z.record(z.string(), z.unknown()) });

function swarmPlanFile(deps: Pick<PhaseDeps, "paths">, hash: string): string {
  return join(deps.paths.stateDir, "plans", `swarm-${hash}.json`);
}

function ownSwarmNeedsCloudflareAccess(plan: DeployPlan): boolean {
  return plan.dns.provider === "cloudflare" && plan.security.cloudflareAccess !== undefined;
}

/** A change of an add-on's stack, as a run names it. */
function addonStep({ action, stackName }: SwarmAddonPlan, hash: string): SwarmStepPlan {
  return action === "remove"
    ? {
        hash,
        label: `removal of the add-on stack ${stackName}`,
        typed: { phrase: stackName, deletes: true },
      }
    : { hash, label: `add-on stack ${stackName}` };
}

/**
 * Applies (or plans in `--plan-only`) the optional Cloudflare Access IaC root for an Own Swarm app
 * when `dns.provider === "cloudflare"` and `security.cloudflareAccess` is enabled (FR-11313).
 */
async function applyOwnSwarmCloudflareAccess(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions,
  rerun: string,
): Promise<{
  planHash?: string;
  cloudflarePlanHash?: string;
  /** With `--plan-only`: the plan of `cloudflarePlanHash` deletes something, as `deletes` below. */
  cloudflarePlanDeletes?: true;
  /** With `--plan-only`: the plan deletes something, so approving it needs the app's name typed. */
  deletes?: true;
  /** With `--plan-only`: the plans that wait for the Cloudflare plan. */
  later?: LaterPlan[];
  applied: boolean;
}> {
  const services = options.services ?? {};
  const cloudflare = await setupCloudflare(deps, plan, services);
  if (cloudflare === undefined) return { applied: false };
  const plannedShared = await planSharedCloudflare(deps, {
    services,
    plan,
    cloudflare,
    command: rerun,
  });
  const sharedResult =
    plannedShared === undefined
      ? undefined
      : await applySharedCloudflare(deps, plannedShared, {
          app: plan.app.name,
          command: rerun,
          phase: "provision",
          planOnly: options.planOnly === true,
        });
  const shared = sharedResult?.fields ?? {};
  if (sharedResult?.infrastructureWaits) {
    return {
      ...shared,
      later: sharedResult.later,
      applied: false,
    };
  }
  const oneTimePinIdentityProviderId = sharedResult?.oneTimePinId;
  const infraFiles = renderInfra(plan, {
    opscrewVersion: deps.version,
    github: { owner: "", repo: "" },
    deploySshPublicKey: "",
    cloudflare: {
      zoneId: cloudflare.zoneId,
      accountId: cloudflare.accountId,
      ...(oneTimePinIdentityProviderId === undefined ? {} : { oneTimePinIdentityProviderId }),
    },
  });
  const infraDir = join(deps.paths.root, plan.infra.dir);
  let planDir = infraDir;
  let previewDir: string | undefined;
  if (options.planOnly !== true) {
    await approveAndWriteRenderedFiles(deps, deps.paths.root, infraFiles);
  } else if (!(await exists(infraDir))) {
    previewDir = join(deps.paths.stateDir, "plans", "own-swarm-cf-access-preview");
    await rm(previewDir, { recursive: true, force: true });
    // R6: preserve exact repo-relative layout (`<root>/<plan.infra.dir>/main.tf` and sibling
    // `<root>/opscrew/infra/modules/.../main.tf`) so `source = "../modules/..."` resolves cleanly
    // in `--plan-only` without overwriting root `main.tf`.
    for (const file of infraFiles) {
      const dest = join(previewDir, file.path);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, file.content);
    }
    planDir = join(previewDir, plan.infra.dir);
  }
  try {
    const { engine, env } = await provisionEngine(deps, plan, options);
    await initSwarmRoot(deps, { engine, env }, planDir);
    const planFile = join(deps.paths.stateDir, "plans", `own-swarm-cf-access.tfplan`);
    const summary = await engine.plan(planDir, planFile, { env });
    if (summary.changes.length === 0) {
      return {
        ...shared,
        applied: true,
      };
    }
    if (options.planOnly === true) {
      return {
        planHash: summary.planHash,
        ...shared,
        ...(summary.hasDestroy ? { deletes: true as const } : {}),
        applied: false,
      };
    }
    const decision = await deps.approvals.request({
      kind: "iac-apply",
      planHash: summary.planHash,
      title: `Apply Cloudflare Access for "${plan.app.name}" on your own Docker Swarm`,
      details: summary.changes.map((c) => `${c.action}: ${c.address}`).join("\n"),
      ...(summary.hasDestroy ? { allowDestroy: true, confirmPhrase: plan.app.name } : {}),
    });
    if (!decision.approved) {
      const flags = approveStepFlags({
        hash: summary.planHash,
        ...(summary.hasDestroy ? { typed: { phrase: plan.app.name, deletes: true } } : {}),
      });
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        "Cloudflare Access plan was not approved. Nothing on your Docker Swarm was changed.",
        { hint: `Run \`${rerun} ${flags}\` when ready.` },
      );
    }
    const approval = { approvedPlanHash: summary.planHash, allowDestroy: summary.hasDestroy };
    // One that failed stops here: the app must not go up without its login.
    await applySwarmRoot(
      deps,
      { engine, env },
      { dir: planDir, planFile, approval, command: rerun },
    );
    await deps.audit.append({
      kind: "iac",
      actor: "opscrew",
      action: `apply Cloudflare Access for Own Swarm "${plan.app.name}" (${summary.planHash.slice(0, 12)})`,
      target: "cloudflare",
      decision: "allow",
    });
    return {
      planHash: summary.planHash,
      ...shared,
      applied: true,
    };
  } finally {
    if (previewDir !== undefined) await rm(previewDir, { recursive: true, force: true });
  }
}

/**
 * Removes the Cloudflare Access an earlier plan of the app had (`security.cloudflareAccess`), once
 * approved. With `--plan-only` it only plans that, and the answer is the plan's hash.
 */
async function removeStaleAccess(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions,
  rerun: string,
): Promise<string | undefined> {
  if (ownSwarmNeedsCloudflareAccess(plan) || !(await hasState(deps.paths))) return undefined;
  const infraDir = join(deps.paths.root, plan.infra.dir);
  if (!(await exists(infraDir))) return undefined;
  const { engine, env } = await existingStateEngine(deps, plan, {
    command: rerun,
    ...(options.services === undefined ? {} : { services: options.services }),
  });
  await initSwarmRoot(deps, { engine, env }, infraDir);
  const planFile = join(deps.paths.stateDir, "plans", "own-swarm-cf-access-remove.tfplan");
  const summary = await engine.plan(infraDir, planFile, { destroy: true, env });
  if (summary.changes.length === 0) return undefined;
  if (options.planOnly === true) return summary.planHash;
  const removal = await deps.approvals.request({
    kind: "iac-apply",
    planHash: summary.planHash,
    title: `Remove Cloudflare Access for "${plan.app.name}" (removed from plan)`,
    details: summary.changes.map((c) => `${c.action}: ${c.address}`).join("\n"),
    allowDestroy: true,
    confirmPhrase: plan.app.name,
  });
  if (!removal.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `Removing stale Cloudflare Access for "${plan.app.name}" was not approved. Nothing on your Docker Swarm was changed.`,
    );
  }
  const approval = { approvedPlanHash: summary.planHash, allowDestroy: true };
  await applySwarmRoot(
    deps,
    { engine, env },
    { dir: infraDir, planFile, approval, command: rerun },
  );
  await deps.audit.append({
    kind: "iac",
    actor: "opscrew",
    action: `remove stale Cloudflare Access for Own Swarm "${plan.app.name}" (${summary.planHash.slice(0, 12)})`,
    target: "cloudflare",
    decision: "allow",
  });
  return summary.planHash;
}

/**
 * The SHA-256 of the generated values this computer keeps for the app, as their file has them now:
 * without the monitoring add-on's, which this run itself makes with that add-on's plan.
 */
async function generatedDigest(deps: Pick<PhaseDeps, "paths">): Promise<string> {
  const text = (await readTextIfExists(generatedValuesFile(deps))) ?? "{}";
  try {
    const { monitoring: _, ...values } = JSON.parse(text) as Record<string, unknown>;
    return sha256Hex(JSON.stringify(values));
  } catch {
    return sha256Hex(text);
  }
}

async function assembleOwnSwarmValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  /** The generated values the app runs with that this computer keeps none of. */
  running: GeneratedValues,
  /** Derived S3 login for an OpsCrew-created bucket (`storage.objectStorage`, FR-11316). */
  storage?: StorageLogin,
): Promise<{
  app: Record<string, string>;
  appNames: string[];
  opscrew: Record<string, string | undefined>;
  /** The app's whole environment, with what is kept on this computer for the next deploy. */
  environment: AppEnvironment;
}> {
  if (plan.target.provider === "own" && plan.target.access === "tunnel") {
    const token = deps.env.CLOUDFLARE_TUNNEL_TOKEN?.trim();
    if (!token) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "Deploying an own Docker Swarm stack in tunnel mode requires CLOUDFLARE_TUNNEL_TOKEN, because OpsCrew deploys the Swarm stack directly over SSH without provisioning a separate Cloudflare Terraform root.",
        {
          hint: "Export CLOUDFLARE_TUNNEL_TOKEN for your Cloudflare Tunnel and run `opscrew provision` again, or switch to public access in `opscrew interview`.",
        },
      );
    }
  }

  const stopped = "Nothing was changed.";
  const envFile = deps.env.OPSCREW_APP_ENV_FILE?.trim();
  const dotenvText = envFile
    ? ((await readValuesFile(deps, envFile, { from: "script", stopped })) ?? "")
    : "";
  const generatedFile = generatedValuesFile(deps);
  const previous = await readValidJson(generatedFile, GeneratedValuesSchema);
  // The app's record has a generated value that a values file gave where the app ran before; the
  // user's own come from the values file alone here, and one that lacks some still stops.
  const recorded = await readAppValues(deps);
  const generatedOnes = new Set(
    plan.app.env.filter(({ source }) => source === "generated").map(({ name }) => name),
  );
  const kept = Object.fromEntries(
    Object.entries({ ...recorded?.app, ...recorded?.build }).filter(([name]) =>
      generatedOnes.has(name),
    ),
  );
  const environment = await assembleAppEnv({
    plan,
    dotenvText,
    password: () => randomPassword(32),
    kept,
    ...(storage === undefined ? {} : { storage }),
    previous: {
      ...running,
      ...(previous?.dbPassword !== undefined ? { dbPassword: previous.dbPassword } : {}),
      env: { ...running.env, ...previous?.env },
      services: Object.fromEntries(
        [
          ...new Set([
            ...Object.keys(running.services ?? {}),
            ...Object.keys(previous?.services ?? {}),
          ]),
        ].map((name) => [name, { ...running.services?.[name], ...previous?.services?.[name] }]),
      ),
    },
  });
  requireDecrypted({ ...environment.values.app, ...environment.values.build }, stopped);
  await registerAppSecrets(deps, plan, environment);

  const opscrew = stackGeneratedVariables(plan, environment.values);
  if (plan.target.provider === "own" && plan.target.access === "tunnel") {
    const token = deps.env.CLOUDFLARE_TUNNEL_TOKEN?.trim();
    if (token) deps.redactor.addLiteral(token, "CLOUDFLARE_TUNNEL_TOKEN");
    opscrew[PORTAINER_STACK_VARIABLES.tunnelToken] = token;
  }
  const basicAuthEntry = await requireBasicAuthSecret(deps, plan);
  if (basicAuthEntry !== undefined) {
    opscrew[PORTAINER_STACK_VARIABLES.basicAuth] = basicAuthEntry;
  }
  const originTlsBundle = deps.env[PORTAINER_STACK_VARIABLES.originTls]?.trim();
  if (originTlsBundle) {
    deps.redactor.addLiteral(originTlsBundle, PORTAINER_STACK_VARIABLES.originTls);
    opscrew[PORTAINER_STACK_VARIABLES.originTls] = originTlsBundle;
  }
  return {
    app: environment.values.app,
    appNames: plan.app.env.map((e) => e.name),
    opscrew,
    environment,
  };
}

/**
 * The generated values the running stack has and `generated_values.json` here doesn't: an earlier
 * OpsCrew kept none, and this may be another computer (#580). They win over the record of the app's
 * values, which is from where the app ran before. Stops, or asks in a terminal, when the stack
 * has another value than this computer, or when nothing says what it has.
 */
export async function valuesOfRunningStack(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    /** The values of the stack's variables that its services run with. */
    running: ReadonlyMap<string, string>;
    /** The environment of each service the stack runs, by its name in the plan. */
    services: ReadonlyMap<string, ReadonlyMap<string, string>>;
    again: string;
    planOnly: boolean;
  },
): Promise<GeneratedValues> {
  const { running, services } = input;
  const variables = portainerSecretVariables(plan);
  const nameOf = ({ variable, service, secret }: GeneratedValue) =>
    (variable === undefined ? undefined : swarmAppVariable(variable)) ??
    variables.find((one) => one.service === service && one.secret === secret)?.variable ??
    "";
  const keptOf = await keptGeneratedValues(deps, plan, { recorded: false });
  const adopted: GeneratedValues = {};
  for (const { name, source } of plan.app.env) {
    const value = running.get(swarmAppVariable(name));
    if (source !== "generated" || value === undefined) continue;
    if (keptOf({ variable: name }) === undefined) adopted.env = { ...adopted.env, [name]: value };
  }
  for (const { service, secret, variable } of variables) {
    const value = running.get(variable);
    if (value === undefined || keptOf({ service, secret }) !== undefined) continue;
    if (variable === PORTAINER_STACK_VARIABLES.dbPassword) adopted.dbPassword = value;
    else {
      adopted.services = {
        ...adopted.services,
        [service]: { ...adopted.services?.[service], [secret]: value },
      };
    }
  }
  await requireSameValues(deps, plan, {
    again: input.again,
    planOnly: input.planOnly,
    where: "on your Docker Swarm",
    fileInTerminal: true,
    copied: false,
    seen: (one) => {
      const [value, kept] = [running.get(nameOf(one)), keptOf(one)];
      // Taken over from the stack, or compared with it.
      if (value !== undefined) return kept === undefined || value === kept ? "same" : "other";
      // Nothing says what runs.
      if (services.size === 0) return "there";
      const service = plan.services.find(({ name }) => name === one.service);
      const text = (service === undefined ? [] : secretVariables(plan, service))
        .filter(({ secret }) => secret === one.secret)
        .map(({ variable }) => services.get(one.service ?? "")?.get(variable))
        .find((has) => has);
      // New in the plan: its service, or the login it turns on.
      if (text === undefined) return "none";
      // In a form OpsCrew doesn't write.
      if (kept === undefined) return "there";
      return text.includes(kept) ? "same" : "other";
    },
  });
  return adopted;
}

/** What the approval says of the stages before the app's new version. */
function stageLines(app: DeployPlan, plan: SwarmHostPlan): string[] {
  if (plan.stages === undefined) return [];
  return [
    "",
    "Before the new version starts, in this order:",
    ...stageWords(app),
    plan.replacingExisting
      ? "If one of them fails, the version that runs now goes on, and the new one isn't started."
      : "If one of them fails, the app isn't started.",
    ...plan.stages.map(
      ({ name, sha256 }) =>
        `Stack file of that step: ${swarmStageFilePath(plan.app, name)} (sha256 ${sha256.slice(0, 12)})`,
    ),
  ];
}

function formatSwarmPlanDetails(
  app: DeployPlan,
  plan: SwarmHostPlan,
  image: string,
  build: OwnSwarmRepository["build"],
  /** What this deploy does to the services whose image it moves ({@link movedImageLines}). */
  moved: readonly string[],
  multiManagerNote?: string,
): string {
  const lines = [
    `Swarm stack: ${plan.stackName} (${plan.replacingExisting ? "update existing" : "create"})`,
    `App image: ${image}`,
    ...(build === undefined
      ? []
      : [
          `Its build, as the image's record says: built from commit ${build.commit} on ${build.branch} by ${build.runUrl}`,
        ]),
    `Cluster ID: ${plan.clusterId}`,
    ...(plan.nodeId !== undefined ? [`Data node ID: ${plan.nodeId}`] : []),
    `Stack file: ${plan.stackFilePath}`,
    ...(plan.configFiles.length > 0
      ? [`Config files: ${plan.configFiles.map((c) => c.path).join(", ")}`]
      : []),
    ...(plan.envKeys.length > 0
      ? [`Environment keys (streamed on stdin only): ${plan.envKeys.join(", ")}`]
      : []),
    ...stageLines(app, plan),
    ...(moved.length > 0 ? ["", ...moved] : []),
    ...(multiManagerNote !== undefined ? ["", multiManagerNote] : []),
    ...(plan.replacingExisting
      ? [
          "",
          "The stack already runs. Applying this plan deploys it again, also when nothing changed since the last deploy.",
        ]
      : []),
  ];
  return lines.join("\n");
}

/**
 * The images `plan`'s services run on the Swarm now. None when they can't be read: the stack then has
 * OpsCrew's, and a warning says so.
 */
async function runningImages(
  deps: Pick<PhaseDeps, "reporter">,
  plan: DeployPlan,
  remote: RemoteExec,
  stackName: string,
): Promise<Record<string, string>> {
  try {
    return runningServiceImages(plan, stackName, await swarmServiceVersions(remote, stackName));
  } catch {
    deps.reporter.warn(
      "OpsCrew could not read which images the app's services run on your Docker Swarm, so it could not compare them: this deploy gives each of them the image of this release of OpsCrew.",
    );
    return {};
  }
}

/** How the user gives the manager's Docker a login that reads the app's image. */
const LOG_IN =
  "Log Docker in on the manager, as the user OpsCrew connects with: `docker login ghcr.io`, with the name of a GitHub user who can read the package and, as the password, that user's classic token with only read:packages. Docker keeps that login there and hands it to the nodes that pull the image; OpsCrew never sees or stores it. Or make the package public in its settings on GitHub.";

/**
 * Stops, before anything is approved, when the manager can't read the app's image in the registry:
 * the nodes pull it with the login its Docker has there (`--with-registry-auth`), and OpsCrew never
 * gives it one. Warns when the manager couldn't ask.
 */
async function requireImageAccess(
  deps: Pick<PhaseDeps, "reporter">,
  remote: RemoteExec,
  image: string,
  rerun: string,
): Promise<void> {
  const access = await swarmImageAccess(remote, image);
  if (access === "ok") return;
  const name = image.slice(0, image.indexOf("@"));
  if (access === "unknown") {
    deps.reporter.warn(
      `OpsCrew could not check whether your Swarm manager can pull ${name}: the manager did not reach ghcr.io, or its Docker is too old to ask. If the image is private, the manager needs a login: \`docker login ghcr.io\` there, as the user OpsCrew connects with.`,
    );
    return;
  }
  throw access === "missing"
    ? new OpsCrewError(
        "PHASE_PRECONDITION",
        `GitHub Container Registry tells your Swarm manager that it has no ${image}, the image the deploy workflow built last. Either the login Docker has on the manager has no access to it, or the image was deleted. Nothing was changed.`,
        {
          hint: `${LOG_IN} Then run \`${rerun}\` again. If the login already reads the package, the image is gone: run the deploy workflow again in GitHub Actions, and when it has finished, \`${rerun}\`.`,
        },
      )
    : new OpsCrewError(
        "PHASE_PRECONDITION",
        `Your Swarm manager can't pull ${name}: GitHub Container Registry refuses it, since the image is private and Docker on the manager has no login that reads it. Nothing was changed.`,
        {
          hint: `${LOG_IN} Then run \`${rerun}\` again.`,
        },
      );
}

/** How the user has the networks of the stack `stack` made again ({@link swarmEncryptionRefusal}). */
function encryptionSteps(stack: string, rerun: string, planOnly = false): string {
  const label = `label=com.docker.stack.namespace=${stack}`;
  return `${
    planOnly
      ? `To change it, first run \`${rerun}\` without --plan-only: it stops here too, and keeps the passwords the stack runs with on this computer. Then remove`
      : "To change it, remove"
  } the stack on the Swarm manager with \`docker stack rm ${stack}\`. Its volumes, and so the app's data, stay; the app is down until the next deploy has finished. Wait until \`docker network ls --filter ${label}\` lists nothing, then run \`${rerun}\` again.`;
}

/** What is left while no image is built yet: the plan of the run after the workflow built one. */
const NO_IMAGE_YET: PlanToCome = {
  plan: "the plan that deploys the app's image to your Swarm",
  why: "GitHub Container Registry has no image of the app for this environment yet, and your Swarm can run only a built one: the deploy workflow builds it once its pull request is merged. `opscrew provision` then shows the plan with that image and asks for its approval.",
};

/** What a `--plan-only` run without an image says of the plans that go with the stack's. */
const BESIDE_STACK_LATER: PlanToCome = {
  plan: "the plans for what goes with the app's stack",
  why: "With that plan OpsCrew also shows the ones for what goes with the app's stack, each with a hash of its own: Cloudflare Access, scheduled snapshots, add-on stacks and the autoscaler, set up or removed as opscrew/plan.yaml says.",
  when: "if one of them changes",
};

/** The change the autoscaler on the user's own Swarm needs, if any, with its approval's text. */
function ownSwarmAutoscaleStep(
  plan: DeployPlan,
  host: Awaited<ReturnType<typeof inspectSwarmAutoscaleHost>>,
  dataNodeId: string,
) {
  const unit = `opscrew-swarm-autoscale@${plan.app.name}`;
  const environment = plan.environment?.name ?? "prod";
  const policy = plan.scaling?.swarmAutoscale;
  if (policy === undefined) {
    if (!host.hasTimer && !host.hasDropIn && host.installedRecipeSha256 === undefined) {
      return undefined;
    }
    return {
      ...planSwarmAutoscaleRemove(host, { app: plan.app.name, environment }),
      files: undefined,
      unit,
      removes: true,
      allowDestroy: false,
      title: `Remove Own Swarm autoscaler (${unit}) from node ${dataNodeId}`,
      details: `scaling.swarmAutoscale was removed from plan.yaml; stop and remove systemd timer, drop-in, recipe, and forced-command key for ${plan.app.name}.`,
    };
  }
  const allowScaleInRemoval =
    policy.web?.allowScaleInRemoval === true ||
    (policy.workers ?? []).some((w) => w.allowScaleInRemoval);
  const recipe = renderSwarmScalerRecipe(plan, {
    billing: "kept",
    monthlyTotal: plan.cost.monthly.amount,
    currency: policy.monthlyBudgetCap.currency,
  });
  // L2-R2: skip re-approval when timer, drop-in, helper, recipe SHA-256, and gate SHA-256 already match.
  if (
    host.hasTimer &&
    host.hasDropIn &&
    host.hasHelper &&
    host.installedRecipeSha256 === recipe.recipeSha256 &&
    host.installedGateSha256 === SWARM_GATE_SHA256
  ) {
    return undefined;
  }
  return {
    ...planSwarmAutoscaleInstall(host, {
      app: plan.app.name,
      environment,
      recipeJson: recipe.recipeJson,
      allowScaleInRemoval,
      nodeImage: IMAGES.nodeAlpine.ref,
    }),
    unit,
    removes: false,
    allowDestroy: allowScaleInRemoval,
    title: `Install Own Swarm autoscaler (${unit}) on node ${dataNodeId}`,
    details: [
      `Services: ${recipe.allowlistedServices.join(", ")}`,
      `Recipe SHA-256: ${recipe.recipeSha256}`,
      `Scale-in removal: ${allowScaleInRemoval ? "enabled (requires allowDestroy)" : "disabled"}`,
      swarmAutoscaleDisclosure(plan.app.name, "own"),
    ].join("\n"),
  };
}

/**
 * How a new version reaches the user's own Swarm once `published`: never by the push alone. Without
 * an image, everything left to do: before the `first` one, or when the registry no longer has the
 * tag of the newest (`untagged`) while a stack runs.
 */
export function ownSwarmNextVersion(
  published: Pick<PublishResult, "prUrl" | "published" | "branch" | "base">,
  rerun: string,
  state: "first" | "untagged" | "deployed",
): string {
  const { prUrl, branch, base } = published;
  const merge = prUrl ?? (published.published && branch !== base ? branch : undefined);
  const goLive = `on ${base} (\`git checkout ${base} && git pull\`) run \`${rerun}\``;
  if (state !== "deployed") {
    const now =
      state === "first"
        ? "Nothing runs on your Swarm yet: it needs the app's first image."
        : "Your Swarm goes on running the version it has: GitHub Container Registry has no newest image of the app to deploy.";
    return `${now} ${
      merge === undefined ? "Start the deploy workflow in GitHub Actions" : `Merge ${merge}`
    }, wait until the workflow has built the image, then ${goLive}${merge === undefined ? "" : " again"}: it shows the plan with that image and deploys it once you approve it.`;
  }
  return `A push deploys nothing by itself: GitHub has no login to your Swarm. When the deploy workflow has built a new version, ${goLive} to put it live.`;
}

/** The pull request's fields of the result. */
const publishedFields = (published: PublishResult) => ({
  branch: published.branch,
  base: published.base,
  ...(published.prUrl === undefined ? {} : { prUrl: published.prUrl }),
  published: published.published,
  pushed: published.pushed,
});

/**
 * Provisions an app onto the user's own Docker Swarm manager over SSH (ADR 0045, T7507):
 * - The app's image is the newest one its workflow built (`repository`), named by its digest in the
 *   stack file and so in the approved plan; CI has no login to the Swarm, so a new version goes live
 *   only here. Without an image, the run changes nothing on the Swarm: it writes the workflow, opens
 *   its pull request and says what comes next.
 * - The manager must be able to read the image with its own registry login
 *   ({@link requireImageAccess}), checked before the approval.
 * - Read-only `inspectSwarmHost` (audited), enforcing active manager + `.opscrew/own-swarm.json`
 *   cluster/node pin (L1: data never moves silently).
 * - Multi-manager Swarms (`managers > 1`) are supported with stateful services pinned by
 *   `node.id == <dataNodeId>` and an explicit advisory.
 * - Validates required environment values (including `CLOUDFLARE_TUNNEL_TOKEN` for tunnel mode)
 *   BEFORE asking for approval, without persisting secrets on `--plan-only`.
 * - `--plan-only` never mutates (even if `--approve` is also passed).
 * - Records `.opscrew/own-swarm.json` once approved and before `applySwarmPlan`, so a partial
 *   apply failure never loses the L1 cluster/node binding.
 * - DNS records and external Cloudflare Tunnels are managed by the user on an own Swarm target.
 */
export async function provisionOwnSwarm(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions,
  repository: OwnSwarmRepository,
  requirements?: Pick<Requirements, "contactEmail">,
): Promise<ProvisionResult> {
  requireOwnSwarmStack(plan);
  requireOwnSwarmDeploys(plan);
  const { image } = repository;
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const rerun = `opscrew provision${flags}`;
  // An unfinished rotation gave the stack other values than this computer keeps, or will.
  const requireNoRotation = async () => {
    const rotation = await readPendingRotation(deps);
    if (rotation === undefined) return;
    throw unfinishedRotation(
      rotation,
      deps.paths.environment,
      flags,
      "and provision would give the app values the rotation is replacing. Nothing was changed.",
    );
  };
  await requireNoRotation();

  deps.reporter.step("Connecting to your Docker Swarm manager over SSH");
  const session = await connectOwnServer(deps, {
    hostKey: options.hostKey,
    services: options.services?.own,
  });

  deps.reporter.step("Inspecting Docker Swarm state (read-only)");
  const facts = await inspectSwarmHost(session.remote);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect Docker Swarm manager (read-only)",
    target: "own server",
    decision: "allow",
  });

  await checkDockerFor32Bit(deps, plan, await readDockerVersion(session.remote), {
    where: "Your Docker Swarm manager",
    command: rerun,
  });

  await requireNoPreviewsOnSwarm(
    deps.paths,
    plan,
    facts.stacks.map(({ name }) => name),
    rerun,
  );
  const resolved = await resolveOwnSwarmNode(deps.paths, plan, facts, rerun);
  if (resolved.multiManagerNote !== undefined) {
    deps.reporter.info(resolved.multiManagerNote);
  }
  for (const warning of [
    ...swarmEncryptionWarnings(plan),
    ...swarmCloudflareAccessWarnings(plan),
  ]) {
    deps.reporter.warn(warning);
  }

  const hasOriginTlsEnv = Boolean(deps.env[PORTAINER_STACK_VARIABLES.originTls]?.trim());
  const edgeKind = "edge" in plan.target ? plan.target.edge : "caddy";
  const runtimeCtx = {
    ...(requirements?.contactEmail ? { acmeEmail: requirements.contactEmail } : {}),
    ...(hasOriginTlsEnv && edgeKind !== "caddy" && plan.dns.domain !== undefined
      ? { originTls: { hostnames: [plan.dns.domain] } }
      : {}),
  };
  // Read from a stack of OpsCrew's own only; the plan below refuses another's of the same name.
  const stackName = swarmStackName(plan.app.name);
  const runs = resolved.pinned && facts.stacks.some(({ name }) => name === stackName);
  // Before any value is read, here or there: what a rotation changes after it stops this deploy.
  const rotated = await lastSwarmRotation(session.remote, stackName);
  const generatedBefore = await generatedDigest(deps);
  const services = runs
    ? await swarmServiceEnv(session.remote, stackName)
    : new Map<string, ReadonlyMap<string, string>>();
  const run = String(lastSwarmRun(services) + 1);
  const uses =
    runs && companionsOf(plan).length > 0 ? await swarmServiceUses(session.remote, stackName) : [];
  // Without an image this run changes nothing on the Swarm.
  if (image !== undefined) requireNoOldSwarmCompanion(plan, stackName, uses, rerun);
  const { rendered, configFiles, ports, images, withImages } = ownSwarmStack(
    plan,
    runtimeCtx,
    resolved.dataNodeId,
    image,
    run,
    usedCompanions(plan, stackName, uses),
    runs && image !== undefined
      ? await runningImages(deps, plan, session.remote, stackName)
      : undefined,
  );
  for (const kept of images.kept) deps.reporter.info(keptSwarmImageText(kept, stackName));
  const { stages } = rendered;
  const swarmPlan = planSwarmDeploy(facts, {
    app: plan.app.name,
    stackContent: rendered.stack.content,
    ...(stages === undefined
      ? {}
      : {
          stages: [
            { name: "before" as const, content: stages.before },
            ...(stages.release === undefined
              ? []
              : [{ name: "release" as const, content: stages.release }]),
          ],
        }),
    configFiles,
    ports,
    ownedByOpsCrew: resolved.pinned,
    // Without an image this run starts nothing, so a Compose copy that still runs is no obstacle.
    singleWeb: plan.app.single === true && image !== undefined,
  });

  if (swarmPlan.findings.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew cannot deploy to your Docker Swarm yet: ${swarmPlan.findings.map((f) => f.message).join(" ")}`,
      { hint: swarmPlan.findings.map((f) => f.hint).join(" ") },
    );
  }

  // OpsCrew-created object storage bucket (`storage.objectStorage`, FR-11316): plan/apply the
  // `storage` root first and pass the derived S3 login into `assembleOwnSwarmValues` so S3
  // credentials stream to the Swarm manager on stdin.
  const bucket = providerBucket(plan);
  let storage: StorageLogin | undefined;
  let storagePlanHash: string | undefined;
  if (bucket !== undefined) {
    const provisionServices = options.services ?? {};
    const account =
      bucket.provider === "r2" ? await setupCloudflare(deps, plan, provisionServices) : undefined;
    requireR2Cloudflare(plan, account);
    const storageKey =
      bucket.provider !== "r2"
        ? await requireStorageKey(deps, plan, provisionServices, {
            command: rerun,
            ...(options.rotateStorageKey === true ? { rotate: true } : {}),
          })
        : undefined;
    const storageCtx: RenderContext = {
      opscrewVersion: deps.version,
      github: { owner: "", repo: "" },
      deploySshPublicKey: "",
      ...(account !== undefined
        ? { cloudflare: { zoneId: account.zoneId, accountId: account.accountId } }
        : {}),
    };
    const storageFiles = renderStorage(plan, storageCtx);
    if (options.planOnly !== true) {
      await approveAndWriteRenderedFiles(deps, deps.paths.root, storageFiles);
    }
    const { engine, env: engineEnv } = await provisionEngine(deps, plan, options);
    const appliedStorage = await applyStorage(deps, {
      engine,
      env: engineEnv,
      plan,
      files: storageFiles,
      key: storageKey,
      ...(options.planOnly ? { planOnly: true } : {}),
      command: rerun,
      phase: "provision",
      ...(provisionServices.sleep !== undefined ? { sleep: provisionServices.sleep } : {}),
    });
    if (appliedStorage.plan !== undefined && appliedStorage.plan.changes.length > 0) {
      storagePlanHash = appliedStorage.planHash;
    }
    const bucketPending =
      !appliedStorage.applied && storagePlanHash !== undefined && options.planOnly === true;
    const finalKey = bucketPending
      ? storageKey
      : (storageKey ??
        (await requireStorageKey(deps, plan, provisionServices, {
          command: rerun,
          already: `The bucket ${bucket.bucket} exists; nothing on your Docker Swarm was changed.`,
          ...(account?.accountId === undefined ? {} : { account: account.accountId }),
          ...(options.rotateStorageKey === true ? { rotate: true } : {}),
        })));
    if (finalKey !== undefined) {
      storage = storageLogin(plan, finalKey, account);
    }
  }

  // Required env keys (including CLOUDFLARE_TUNNEL_TOKEN) are validated BEFORE saving/approval, and
  // a stack that runs keeps its values.
  let running: GeneratedValues = {};
  if (swarmPlan.replacingExisting) {
    running = await valuesOfRunningStack(deps, plan, {
      running: runningStackValues(rendered, stackName, services),
      services: new Map(
        [...services].map(([name, env]) => [name.slice(stackName.length + 1), env]),
      ),
      again: rerun,
      planOnly: options.planOnly === true,
    });
  }
  const values = await assembleOwnSwarmValues(deps, plan, running, storage);
  // T11322 (FR-11328, B2, L3): preserve live autoscaled replica counts across `docker stack deploy`
  // by reading live counts under `.swarm.lock` (clamped to `[minCopies, maxCopies]`) and passing
  // `${OPSCREW_*_REPLICAS}` into `ownSwarmStackEnv` via `values.opscrew`.
  const preservedReplicas =
    plan.scaling?.swarmAutoscale === undefined
      ? { env: {}, summary: [] }
      : resolveOwnSwarmAutoscaleReplicas(
          plan,
          swarmPlan.replacingExisting
            ? await swarmServiceReplicas(session.remote, stackName, { lockApp: plan.app.name })
            : {},
        );
  if (preservedReplicas.summary.length > 0) {
    deps.reporter.info(`Preserving Swarm replica counts: ${preservedReplicas.summary.join(", ")}.`);
  }
  const valuesWithReplicas =
    Object.keys(preservedReplicas.env).length === 0
      ? values
      : { ...values, opscrew: { ...values.opscrew, ...preservedReplicas.env } };
  // With the previous values a rotation kept (`APP_PREVIOUS_KEYS`), which the stack only names.
  const env = ownSwarmStackEnv(rendered, valuesWithReplicas, heldPreviousValues(plan, values.app));
  // B5: validate ADR 0042 / Constitution I install rules before mutating anything on the Swarm.
  if (plan.scaling?.swarmAutoscale !== undefined) {
    const sharedWithPreviews =
      plan.environment?.previews !== undefined ||
      facts.stacks.some(({ name }) => isPreviewsStack(name));
    const otherAppRunner =
      facts.stacks.some(
        (s) => s.name.startsWith("opscrew-runner-") && s.name !== `opscrew-runner-${plan.app.name}`,
      ) || facts.services.some((s) => s.name.includes("runner") && s.stack !== stackName);
    const hasAlertPath =
      plan.observability?.check?.enabled === true ||
      plan.observability?.monitoring?.enabled === true ||
      plan.observability?.grafanaCloud?.enabled === true ||
      plan.observability?.beszel?.enabled === true;
    const issues = controllerInstallIssues(plan, {
      swarmAutoscale: plan.scaling.swarmAutoscale,
      otherApps: facts.stacks
        .filter((s) => s.name.startsWith("opscrew-") && s.name !== stackName)
        .map((s) => s.name.slice("opscrew-".length)),
      sharedWithPreviews,
      otherAppRunner,
      copyKeyMisplaced: false,
      hasAlertPath,
      fullPoolMonthlyCost: {
        amount: plan.cost.monthly.amount,
        currency: plan.scaling.swarmAutoscale.monthlyBudgetCap.currency,
      },
    });
    if (issues.length > 0) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Cannot install the Swarm autoscaler: ${issues.join(" ")} Nothing was changed.`,
        {
          hint: "Fix the isolation or alert-path precondition(s) above, then run `opscrew provision` again.",
        },
      );
    }
  }
  // Kept before anything leaves this computer: the next deploy sends the same values, also after an
  // apply that is cut (#580).
  const keepGenerated = () =>
    changeGenerated(deps, (kept) => ({
      ...kept,
      ...withLeftPasswords(values.environment.generated, kept),
    }));

  const outputs = {
    clusterId: resolved.clusterId,
    dataNodeId: resolved.dataNodeId,
    stackName: swarmPlan.stackName,
  };
  if (image === undefined) {
    if (options.planOnly === true) {
      // Only what this run may set up or remove: a first deploy without any of it has none to come.
      const beside =
        swarmPlan.replacingExisting ||
        ownSwarmNeedsCloudflareAccess(plan) ||
        snapshotScheduleOf(plan) !== undefined ||
        enabledSwarmAddons(plan).length > 0 ||
        plan.scaling?.swarmAutoscale !== undefined;
      return {
        ...(storagePlanHash === undefined ? {} : { storagePlanHash }),
        applied: false,
        later: [NO_IMAGE_YET, ...(beside ? [BESIDE_STACK_LATER] : [])],
        outputs,
      };
    }
    await repository.write();
    await keepGenerated();
    const published = await repository.publish(values.environment, plan);
    if (repository.private) {
      deps.reporter.info(
        "Your repository is private, so its image is too: before that run, log Docker in to ghcr.io on the Swarm manager, as the user OpsCrew connects with (`docker login ghcr.io`, with a classic token with only read:packages), so your nodes can pull it. OpsCrew never sees or stores that login.",
      );
    }
    deps.reporter.info(
      ownSwarmNextVersion(published, rerun, swarmPlan.replacingExisting ? "untagged" : "first"),
    );
    return { applied: false, stackApplied: false, outputs, ...publishedFields(published) };
  }
  const encryption = swarmEncryptionRefusal(
    plan,
    resolved.pinned ? await swarmNetworks(session.remote, stackName) : [],
    encryptionSteps(stackName, rerun, options.planOnly),
  );
  if (encryption !== undefined) {
    // The stack the user removes next may be the only place that has its passwords.
    if (options.planOnly !== true) await keepGenerated();
    throw encryption;
  }
  await requireImageAccess(deps, session.remote, image, rerun);

  const hash = swarmPlanHash(swarmPlan);
  const savedFile = swarmPlanFile(deps, hash);
  await writeFileAtomic(savedFile, `${JSON.stringify(swarmPlan, null, 2)}\n`);

  const details = formatSwarmPlanDetails(
    plan,
    swarmPlan,
    image,
    repository.build,
    movedImageLines(images.moved, "with this deploy"),
    resolved.multiManagerNote,
  );

  // Optional Cloudflare Access IaC root when dns.provider === "cloudflare" and security.cloudflareAccess is set (FR-11313).
  // Planned on `--plan-only` too so every approval in this file is shown with its hash before apply.
  const cfAccess = ownSwarmNeedsCloudflareAccess(plan)
    ? await applyOwnSwarmCloudflareAccess(deps, plan, options, rerun)
    : undefined;

  // Own Swarm scheduled snapshot & ADR 0034 restore drill systemd units (B1, R3, FR-11311).
  // Probe existing systemd units on the manager so turning off snapshots.schedule (or drills)
  // plans and removes stale timers/units/scripts instead of leaving them running behind.
  const existingSchedule = await inspectOwnSwarmSnapshotSchedule(session.remote, plan.app.name);
  const drillMetaAll = {
    serviceName: `opscrew-swarm-drill-${plan.app.name}.service`,
    timerName: `opscrew-swarm-drill-${plan.app.name}.timer`,
    scriptPath: `/srv/apps/${plan.app.name}/swarm-drill.sh`,
  };
  const units =
    snapshotScheduleOf(plan) !== undefined
      ? renderOwnSwarmSnapshotUnits(plan, {
          clusterId: resolved.clusterId,
          dataNodeId: resolved.dataNodeId,
        })
      : undefined;
  // A restore drill starts the image the stack runs.
  const scheduleUnits =
    units?.drill === undefined
      ? units
      : { ...units, drill: { ...units.drill, script: withImages(units.drill.script) } };
  const schedulePlan =
    scheduleUnits !== undefined
      ? planSwarmSnapshotSchedule({
          action: "install",
          app: plan.app.name,
          clusterId: resolved.clusterId,
          dataNodeId: resolved.dataNodeId,
          serviceName: scheduleUnits.serviceName,
          timerName: scheduleUnits.timerName,
          scriptPath: scheduleUnits.scriptPath,
          files: {
            script: scheduleUnits.script,
            serviceUnit: scheduleUnits.serviceUnit,
            timerUnit: scheduleUnits.timerUnit,
            ...(scheduleUnits.drill === undefined
              ? {}
              : {
                  drill: {
                    script: scheduleUnits.drill.script,
                    serviceUnit: scheduleUnits.drill.serviceUnit,
                    timerUnit: scheduleUnits.drill.timerUnit,
                  },
                }),
          },
          ...(scheduleUnits.drill === undefined
            ? existingSchedule.hasDrill
              ? { removeDrillMeta: drillMetaAll }
              : {}
            : {
                drillMeta: {
                  serviceName: scheduleUnits.drill.serviceName,
                  timerName: scheduleUnits.drill.timerName,
                  scriptPath: scheduleUnits.drill.scriptPath,
                },
              }),
        })
      : existingSchedule.hasSnapshot || existingSchedule.hasDrill
        ? planSwarmSnapshotSchedule({
            action: "remove",
            app: plan.app.name,
            clusterId: resolved.clusterId,
            dataNodeId: resolved.dataNodeId,
            serviceName: `opscrew-swarm-snapshot-${plan.app.name}.service`,
            timerName: `opscrew-swarm-snapshot-${plan.app.name}.timer`,
            scriptPath: `/srv/apps/${plan.app.name}/swarm-snapshot.sh`,
            drillMeta: drillMetaAll,
          })
        : undefined;
  const scheduleHash =
    schedulePlan === undefined ? undefined : swarmSnapshotScheduleHash(schedulePlan);
  const scheduleStep: SwarmStepPlan | undefined =
    scheduleHash === undefined || schedulePlan === undefined
      ? undefined
      : {
          hash: scheduleHash,
          label: `${schedulePlan.action === "remove" ? "removal of the scheduled snapshots from" : "scheduled snapshots on"} your Docker Swarm`,
          ...(schedulePlan.action === "remove"
            ? { typed: { phrase: plan.app.name, deletes: true } }
            : {}),
        };

  // T11313 (FR-11318): dedicated Swarm add-on stacks (`opscrew-<addon>`), which the Swarm's apps
  // share. The project that turned one on owns its settings: another run leaves them, and a stack
  // whose app or owner this project isn't.
  const enabledAddons = enabledSwarmAddons(plan);
  const existingAddonStacks = SWARM_ADDON_NAMES.filter((addon) =>
    facts.stacks.some((s) => s.name === swarmAddonStackName(addon)),
  );
  const addonState =
    enabledAddons.length > 0 || existingAddonStacks.length > 0
      ? await inspectSwarmAddonState(session.remote)
      : {
          users: {} as Record<string, string[]>,
          managedStacks: {} as Record<string, SwarmAddonLiveMeta>,
          secrets: {} as Record<string, string[]>,
          usedSecrets: {} as Record<string, string[]>,
        };
  const addonUsers = addonState.users;
  const addonPlans: Array<{
    addon: SwarmAddonName;
    plan: SwarmAddonPlan;
    hash: string;
    deploy?: SwarmAddonDeploy;
    values?: SwarmAddonValues;
  }> = [];
  for (const addon of enabledAddons) {
    const renderedAddon = renderSwarmAddonStack(plan, addon, {
      dataNodeId: resolved.dataNodeId,
      configs: "file",
    });
    const addonStack = swarmAddonStackName(addon);
    const live = addonState.managedStacks[addonStack];
    const { keep, deploy } = swarmAddonStep(
      renderedAddon,
      live?.addon === addon
        ? {
            ...live,
            compose: await readSwarmAddonStackFile(session.remote, addon),
            secrets: addonState.usedSecrets[addonStack] ?? [],
          }
        : undefined,
      { own: stackName, users: addonUsers[addon] ?? [] },
    );
    const desired = {
      addon,
      dataNodeId: resolved.dataNodeId,
      stackContent: deploy?.compose ?? renderedAddon.compose,
      configFiles: deploy?.configFiles ?? renderedAddon.configFiles,
      envKeys: renderedAddon.envKeys,
      specSha256: deploy?.specSha256 ?? renderedAddon.specSha256,
      managedStacks: addonState.managedStacks,
      liveSecretNames: addonState.secrets[addon] ?? [],
      ...(keep === undefined ? {} : { keep }),
      ...(deploy === undefined
        ? {}
        : {
            keptSecretNames: Object.values(deploy.keptSecrets),
            keptValues: deploy.keptValues,
            usedBy: deploy.usedBy,
            notes: deploy.notes,
          }),
    };
    let addonPlan = planSwarmAddonDeploy(facts, desired);
    let values: SwarmAddonValues | undefined;
    // L4: a stack this run deploys gets its values now, before anything is changed, so a missing one
    // stops here; its plan names its Swarm secrets. A stack that stays as it is needs none.
    if (
      addonPlan.action === "deploy" &&
      deploy !== undefined &&
      (options.planOnly !== true ||
        renderedAddon.secrets.some(({ variable }) => !(variable in deploy.keptSecrets)))
    ) {
      values = await resolveSwarmAddonValues(deps, plan, renderedAddon, [
        ...Object.keys(deploy.keptSecrets),
        ...deploy.keptValues.map(({ key }) => key),
      ]);
      addonPlan = planSwarmAddonDeploy(facts, {
        ...desired,
        secretNames: Object.keys(values.secrets),
      });
    }
    addonPlans.push({
      addon,
      plan: addonPlan,
      hash: swarmAddonPlanHash(addonPlan),
      ...(deploy === undefined ? {} : { deploy }),
      ...(values === undefined ? {} : { values }),
    });
  }
  for (const addon of existingAddonStacks) {
    if (enabledAddons.includes(addon)) continue;
    const users = addonUsers[addon] ?? [];
    // L2: never touch a stack named `opscrew-<addon>` that lacks OpsCrew's managed add-on marker.
    const live = addonState.managedStacks[swarmAddonStackName(addon)];
    if (live?.addon !== addon) continue;
    // Offered again by the owner's next run when it isn't approved now.
    if (!isItsSwarmAddon(live, { own: stackName, users })) continue;
    const addonPlan = planSwarmAddonRemove(facts, {
      addon,
      ownerStack: stackName,
      users,
      managedStacks: addonState.managedStacks,
      liveSecretNames: addonState.secrets[addon] ?? [],
      notes: swarmAddonRemovalNotes(live, stackName),
    });
    addonPlans.push({
      addon,
      plan: addonPlan,
      hash: swarmAddonPlanHash(addonPlan),
    });
  }

  // Constitution Principle I: --plan-only NEVER mutates, even if approveHashes is also passed.
  if (options.planOnly === true) {
    // Every other plan the run that applies asks for, those it can't make now in `unplanned`.
    const unplanned: Unplanned = { later: [...(cfAccess?.later ?? [])], notChecked: [] };
    const staleAccess = await planStep(deps, unplanned, "The removal of Cloudflare Access", () =>
      removeStaleAccess(deps, plan, options, rerun),
    );
    const accessHash = cfAccess?.planHash ?? staleAccess;
    const access: SwarmStepPlan | undefined =
      accessHash === undefined
        ? undefined
        : {
            hash: accessHash,
            label:
              staleAccess === undefined
                ? "Cloudflare Access for the app"
                : "removal of the app's Cloudflare Access",
            ...(staleAccess !== undefined || cfAccess?.deletes === true
              ? { typed: { phrase: plan.app.name, deletes: true } }
              : {}),
          };
    const autoscale = ownSwarmAutoscaleStep(
      plan,
      await inspectSwarmAutoscaleHost(session.remote, plan.app.name),
      resolved.dataNodeId,
    );
    const autoscaleStep: SwarmStepPlan | undefined =
      autoscale === undefined
        ? undefined
        : {
            hash: autoscale.planHash,
            label: `${autoscale.removes ? "removal of the autoscaler from" : "autoscaler on"} your Docker Swarm`,
            typed: { phrase: autoscale.plan.confirmPhrase, deletes: autoscale.removes },
          };
    const addonSteps = addonPlans.flatMap(({ plan: ap, hash: ah }) =>
      ap.action === "reuse" || ap.action === "keep" ? [] : [addonStep(ap, ah)],
    );
    // The run that applies asks for these before any plan beside the stack, and stops at the first
    // that isn't approved.
    const first: StepApproval[] = [
      ...(storagePlanHash === undefined ? [] : [{ hash: storagePlanHash }]),
      ...(cfAccess?.cloudflarePlanHash === undefined
        ? []
        : [
            {
              hash: cfAccess.cloudflarePlanHash,
              ...(cfAccess.cloudflarePlanDeletes === true
                ? { typed: { phrase: plan.app.name, deletes: true } }
                : {}),
            },
          ]),
      ...(access === undefined ? [] : [access]),
      { hash },
    ];
    const approves = (step: SwarmStepPlan) => `\`${rerun} ${approveStepFlags(...first, step)}\``;
    deps.reporter.info(
      [
        details,
        ...(access === undefined
          ? []
          : [
              `Planned ${access.label} at Cloudflare, before the stack. Approve it with \`${rerun} ${approveStepFlags(access)}\`.`,
            ]),
        `Saved Swarm host plan (${toPosixRelative(deps.paths.root, savedFile)}). Approve it with \`${rerun} --approve ${hash}\`.`,
        ...(schedulePlan === undefined || scheduleStep === undefined
          ? []
          : [
              schedulePlan.action === "remove"
                ? `Planned removal of stale Swarm snapshot & drill systemd timers (${schedulePlan.timerName}, ${drillMetaAll.timerName}). Approve it with the stack: ${approves(scheduleStep)}.`
                : `Planned Swarm snapshot schedule systemd units (${schedulePlan.timerName}). Approve it with the stack: ${approves(scheduleStep)}.`,
            ]),
        // The app's own stack is asked for first, so its hash goes with each of theirs.
        ...addonPlans.map(({ plan: ap, hash: ah }) =>
          ap.action === "reuse"
            ? `Planned Swarm add-on stack "${ap.stackName}": ${ap.reason ?? "reuse existing stack."}`
            : ap.action === "keep"
              ? `Planned Swarm add-on stack "${ap.stackName}": keep (still used by ${ap.usedBy.join(", ")}).`
              : ap.action === "remove"
                ? [
                    `Planned removal of unused Swarm add-on stack "${ap.stackName}". Approve it with the stack: ${approves(addonStep(ap, ah))}.`,
                    ...swarmAddonSharing(ap),
                  ].join("\n")
                : [
                    `Planned Swarm add-on stack "${ap.stackName}". Approve it with the stack: ${approves(addonStep(ap, ah))}.`,
                    ...swarmAddonSharing(ap),
                  ].join("\n"),
        ),
        ...(autoscale === undefined || autoscaleStep === undefined
          ? []
          : [
              `Planned: ${autoscale.title}.\n${autoscale.details}\nApprove it with the stack: ${approves(autoscaleStep)}.`,
            ]),
      ].join("\n"),
    );
    return {
      swarmPlanHash: hash,
      ...(cfAccess?.planHash === undefined ? {} : { planHash: cfAccess.planHash }),
      ...(cfAccess?.cloudflarePlanHash === undefined
        ? {}
        : { cloudflarePlanHash: cfAccess.cloudflarePlanHash }),
      ...(cfAccess?.cloudflarePlanDeletes === true ? { cloudflarePlanDeletes: true } : {}),
      ...(storagePlanHash === undefined ? {} : { storagePlanHash }),
      ...swarmStepFields(access, [
        ...(scheduleStep === undefined ? [] : [scheduleStep]),
        ...addonSteps,
        ...(autoscaleStep === undefined ? [] : [autoscaleStep]),
      ]),
      ...(unplanned.later.length === 0 ? {} : { later: unplanned.later }),
      ...(unplanned.notChecked.length === 0 ? {} : { notChecked: unplanned.notChecked }),
      applied: false,
      stackApplied: false,
      outputs,
    };
  }

  // B5: fail closed if Cloudflare Access was required by the plan but was NOT applied (e.g.
  // missing Cloudflare credentials or shared rules waiting on approval), so the app never goes
  // live unprotected.
  if (ownSwarmNeedsCloudflareAccess(plan) && cfAccess?.applied !== true) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cloudflare Access for "${plan.app.name}" was not applied, so OpsCrew stopped before writing the workflow or deploying the app without protection. Nothing on your Docker Swarm was changed.`,
      {
        hint:
          cfAccess?.cloudflarePlanHash !== undefined
            ? `Approve the Cloudflare plan (${cfAccess.cloudflarePlanHash}) and run \`${rerun}\` again.`
            : `Ensure Cloudflare credentials are configured and run \`${rerun}\` again.`,
      },
    );
  }

  // L3: if the plan dropped security.cloudflareAccess while a previous Access IaC state exists,
  // tear down the stale Access resources cleanly.
  await removeStaleAccess(deps, plan, options, rerun);

  // The workflow first, as with every target: a refusal changes nothing on the Swarm.
  await repository.write();

  // Asked for whatever `--approve` names: the approval handler grants a hash the user gave in a
  // terminal, and an MCP client's user answers a dialog.
  const decision = await deps.approvals.request({
    kind: "host-apply",
    planHash: hash,
    title: `Deploy Docker Swarm stack "${swarmPlan.stackName}" on your own Swarm manager`,
    details,
  });
  if (!decision.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      "Swarm host plan was not approved. Nothing on your Docker Swarm was changed.",
      { hint: `Review the plan and run \`${rerun} --approve ${hash}\` when ready.` },
    );
  }

  // The approval may have waited long: nothing is kept or sent once a rotation began or ended here,
  // or another deploy or another computer's rotation did (#619, 113).
  await requireNoRotation();
  if ((await generatedDigest(deps)) !== generatedBefore) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The passwords and keys that OpsCrew keeps on this computer for the app changed since this deploy was planned, and it would give the app the ones from before. Nothing on your Docker Swarm was changed.",
      { hint: `Run \`${rerun}\` again: it plans the deploy with the values as they are now.` },
    );
  }
  const turn = { run: Number(run), again: rerun, rotated };
  await requireSwarmTurn(session.remote, stackName, { ...turn, started: false });

  await keepGenerated();
  // From here on something of it may run again, also when the deploy is cut.
  await clearDestroyedAt(deps);

  // Record the L1 cluster+node pin immediately after approval and before apply, so even a partial
  // failure preserves ownership and prevents silent data-node drift on retry.
  const pin = { clusterId: resolved.clusterId, dataNodeId: resolved.dataNodeId, image };
  await recordOwnSwarmPin(deps.paths, {
    ...pin,
    ...(stages === undefined ? {} : { unfinished: true as const }),
  });

  // Whether this deploy's run is on the Swarm, so that only this deploy may go on.
  let started = false;
  const send = async (stage: SwarmStageName | undefined, stackContent: string) => {
    await applySwarmPlan(session.remote, swarmPlan, {
      approvedHash: hash,
      turn: { ...turn, started },
      ...(stage === undefined ? {} : { stage }),
      stackContent,
      configFiles,
      env,
    });
    started = true;
    await deps.audit.append({
      kind: "remote-exec",
      actor: "opscrew",
      action: `deploy ${stage === undefined ? "" : `the stage "${stage}" of `}Swarm stack "${swarmPlan.stackName}" (${hash.slice(0, 12)})`,
      target: "own server",
      decision: "allow",
    });
  };
  addSplitLiterals(deps.redactor);
  const watch: SwarmWatch = {
    remote: session.remote,
    stack: stackName,
    state: () => swarmStackState(session.remote, stackName),
    clock: deps.clock,
    sleep: options.services?.sleep ?? ((ms) => setTimeout(ms)),
    // A release stage's output is masked as a game's whatever the app, as a failed deploy's is.
    redact: (text) => deps.redactor.redact(maskStartSecrets(text)),
  };
  /** Publishes after a failure, which stays the error that the user sees. */
  const publishAfterFailure = async (app: DeployPlan) => {
    try {
      return await repository.publish(values.environment, app);
    } catch (error) {
      deps.reporter.warn(
        deps.redactor.redact(
          `OpsCrew could not bring the repository up to date either: ${errorText(error)} The next \`${rerun}\` does it.`,
        ),
      );
      return undefined;
    }
  };
  if (stages !== undefined) {
    try {
      await runSwarmStages(watch, plan, {
        stages,
        run,
        replacing: services.has(`${stackName}_app`),
        rerun,
        send: (stage) => send(stage, stage === "release" ? (stages.release ?? "") : stages.before),
        reporter: deps.reporter,
      });
    } catch (error) {
      // What the next image needs of this run still goes out, or its failure would come back.
      await publishAfterFailure(plan);
      throw error;
    }
  }

  deps.reporter.step(`Deploying Swarm stack "${swarmPlan.stackName}"`);
  await send(undefined, rendered.stack.content);
  if (stages !== undefined) await recordOwnSwarmPin(deps.paths, pin);

  // Recorded before anything else can stop the run: every command goes by it.
  const deployed = deploymentRecord(deps, {
    plan,
    url: plan.dns.domain === undefined ? undefined : `https://${plan.dns.domain}`,
    iac: { planHash: hash, applied: true },
    approvals: [approvalEntry(decision)],
  })(true);
  await writePlanIfChanged(deps, deployed);

  const oneShots = swarmOneShots(plan);
  const trouble = await waitSwarmHealthy(
    watch,
    Object.keys(StackServicesSchema.parse(parseYaml(rendered.stack.content)).services).filter(
      (name) => !oneShots.includes(name),
    ),
    swarmHealthyMinutes(plan),
    true,
  );

  if (
    plan.dns.domain !== undefined &&
    plan.target.provider === "own" &&
    plan.target.access === "public"
  ) {
    deps.reporter.info(
      `Point DNS for ${plan.dns.domain} to your Swarm manager's public address; OpsCrew deploys the Swarm stack over SSH without modifying external DNS records.`,
    );
  }
  if (trouble === undefined) {
    deps.reporter.success(
      `Deployed Swarm stack "${swarmPlan.stackName}" on cluster ${resolved.clusterId} (data pinned to node ${resolved.dataNodeId}).`,
    );
  }
  if (trouble !== undefined) {
    await publishAfterFailure(deployed);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The Swarm stack "${swarmPlan.stackName}" was deployed, but it doesn't run as it should. ${trouble}`,
      {
        hint: `\`opscrew logs --service <name>\` shows a service's lines, and \`docker stack ps ${swarmPlan.stackName} --no-trunc\` on the manager what Swarm did. Fix it, push, and run \`${rerun}\` once the workflow has built the image.`,
      },
    );
  }
  // B1 & R3: install or remove hash-approved Own Swarm snapshot & ADR 0034 restore drill systemd
  // timers once the stack is deployed and healthy.
  if (schedulePlan !== undefined && scheduleHash !== undefined && scheduleStep !== undefined) {
    const isRemoval = schedulePlan.action === "remove";
    const scheduleDecision = await deps.approvals.request({
      kind: "host-apply",
      planHash: scheduleHash,
      title: isRemoval
        ? `Remove stale Swarm snapshot & drill systemd timers (${schedulePlan.timerName}) on node ${resolved.dataNodeId}`
        : `Install Swarm snapshot schedule systemd timer (${schedulePlan.timerName}) on node ${resolved.dataNodeId}`,
      details: isRemoval
        ? [
            `Remove snapshot timer/unit/script: ${schedulePlan.timerName} (${schedulePlan.scriptPath})`,
            ...(schedulePlan.drill === undefined
              ? []
              : [
                  `Remove restore drill timer/unit/script: ${schedulePlan.drill.timerName} (${schedulePlan.drill.scriptPath})`,
                ]),
          ].join("\n")
        : [
            `Snapshot timer: ${schedulePlan.timerName} (${schedulePlan.scriptPath})`,
            ...(scheduleUnits?.drill === undefined
              ? []
              : [
                  `Restore drill timer: ${scheduleUnits.drill.timerName} (${scheduleUnits.drill.scriptPath})`,
                ]),
            ...(schedulePlan.removeDrill === undefined
              ? []
              : [
                  `Remove stale restore drill timer: ${schedulePlan.removeDrill.timerName} (${schedulePlan.removeDrill.scriptPath})`,
                ]),
          ].join("\n"),
      ...(isRemoval ? { allowDestroy: true, confirmPhrase: plan.app.name } : {}),
    });
    if (scheduleDecision.approved) {
      if (isRemoval) {
        await applySwarmSnapshotSchedule(session.remote, schedulePlan, {
          approvedHash: scheduleHash,
          allowDestroy: true,
          confirmStackName: stackName,
        });
      } else if (scheduleUnits !== undefined) {
        await applySwarmSnapshotSchedule(session.remote, schedulePlan, {
          approvedHash: scheduleHash,
          files: {
            script: scheduleUnits.script,
            serviceUnit: scheduleUnits.serviceUnit,
            timerUnit: scheduleUnits.timerUnit,
            ...(scheduleUnits.drill === undefined
              ? {}
              : {
                  drill: {
                    script: scheduleUnits.drill.script,
                    serviceUnit: scheduleUnits.drill.serviceUnit,
                    timerUnit: scheduleUnits.drill.timerUnit,
                  },
                }),
          },
        });
      }
      await deps.audit.append({
        kind: "remote-exec",
        actor: "opscrew",
        action: `${isRemoval ? "remove" : "install"} Swarm snapshot schedule ${schedulePlan.timerName} (${scheduleHash.slice(0, 12)})`,
        target: "own server",
        decision: "allow",
      });
    } else {
      deps.reporter.warn(
        stepNotApprovedText(
          `Swarm snapshot schedule ${isRemoval ? "removal" : "installation"} (${schedulePlan.timerName})`,
          rerun,
        ),
      );
    }
  }
  // T11313 (FR-11318): deploy, reuse, keep, or remove dedicated Swarm add-on stacks (`opscrew-<addon>`).
  const deployedAddons: DeployedSwarmAddon[] = [];
  for (const { plan: addonPlan, hash: addonHash, deploy, values } of addonPlans) {
    if (addonPlan.action === "reuse") {
      deps.reporter.info(
        addonPlan.reason ??
          `Reusing existing Swarm add-on stack "${addonPlan.stackName}" on this Swarm.`,
      );
      continue;
    }
    if (addonPlan.action === "keep") {
      deps.reporter.info(
        `Keeping Swarm add-on stack "${addonPlan.stackName}" because ${addonPlan.usedBy.join(", ")} still uses it.`,
      );
      continue;
    }
    const isRemoval = addonPlan.action === "remove";
    const addonDecision = await deps.approvals.request({
      kind: "host-apply",
      planHash: addonHash,
      title: isRemoval
        ? `Remove unused Swarm add-on stack "${addonPlan.stackName}"`
        : `Deploy dedicated Swarm add-on stack "${addonPlan.stackName}"`,
      details: isRemoval
        ? [
            `Remove add-on stack ${addonPlan.stackName} (no other app on this Swarm uses it).`,
            ...(addonPlan.secretNames === undefined
              ? []
              : [`Its Swarm secrets, removed: ${addonPlan.secretNames.join(", ")}`]),
            ...swarmAddonSharing(addonPlan),
          ].join("\n")
        : [
            `Add-on stack: ${addonPlan.stackName}`,
            `Stack file: ${addonPlan.stackFilePath}`,
            ...(addonPlan.configFiles.length > 0
              ? [`Config files: ${addonPlan.configFiles.map((c) => c.path).join(", ")}`]
              : []),
            ...(addonPlan.secretNames === undefined
              ? []
              : [`Swarm secrets made for it: ${addonPlan.secretNames.join(", ")}`]),
            ...(addonPlan.oldSecretNames === undefined
              ? []
              : [`Its earlier Swarm secrets, removed: ${addonPlan.oldSecretNames.join(", ")}`]),
            ...swarmAddonSharing(addonPlan),
          ].join("\n"),
      ...(isRemoval ? { allowDestroy: true, confirmPhrase: addonPlan.stackName } : {}),
    });
    if (addonDecision.approved) {
      let left: string[] = [];
      if (isRemoval) {
        ({ leftSecrets: left } = await applySwarmAddonPlan(session.remote, addonPlan, {
          approvedHash: addonHash,
          allowDestroy: true,
          confirmStackName: addonPlan.stackName,
        }));
      } else if (deploy !== undefined && values !== undefined) {
        ({ leftSecrets: left } = await applySwarmAddonPlan(session.remote, addonPlan, {
          approvedHash: addonHash,
          stackContent: deploy.compose,
          configFiles: deploy.configFiles,
          env: { ...values.env, ...deploy.keptSecrets },
          secrets: values.secrets,
        }));
        deployedAddons.push({ stack: addonPlan.stackName, compose: deploy.compose });
      }
      if (left.length > 0) {
        deps.reporter.warn(swarmSecretsLeftText(addonPlan.stackName, left));
      }
      await deps.audit.append({
        kind: "remote-exec",
        actor: "opscrew",
        action: `${isRemoval ? "remove" : "deploy"} Swarm add-on stack "${addonPlan.stackName}" (${addonHash.slice(0, 12)})`,
        target: "own server",
        decision: "allow",
      });
    } else {
      deps.reporter.warn(
        stepNotApprovedText(
          `Swarm add-on stack ${isRemoval ? "removal" : "deployment"} ("${addonPlan.stackName}")`,
          rerun,
        ),
      );
    }
  }
  await warnOfDownSwarmAddons(deps, deployedAddons, {
    state: (stack) => swarmStackState(session.remote, stack),
    sleep: watch.sleep,
    where: (stack) =>
      `\`docker stack ps --no-trunc ${stack}\` on the Swarm's manager says more, and \`docker service logs ${stack}_<service>\` shows what a service printed.`,
  });
  // T11322 / B4 / B5 (FR-11324, FR-11325): inspect manager autoscaler state, install/update when
  // `scaling.swarmAutoscale` is configured, or remove any existing units/recipe when removed from
  // `plan.yaml`.
  const autoscale = ownSwarmAutoscaleStep(
    plan,
    await inspectSwarmAutoscaleHost(session.remote, plan.app.name),
    resolved.dataNodeId,
  );
  if (autoscale !== undefined) {
    const { planHash, unit, removes } = autoscale;
    const { confirmPhrase } = autoscale.plan;
    const allowDestroy = autoscale.allowDestroy ? { allowDestroy: true } : {};
    const autoscaleDecision = await deps.approvals.request({
      kind: "host-apply",
      planHash,
      title: autoscale.title,
      details: autoscale.details,
      confirmPhrase,
      ...allowDestroy,
    });
    if (autoscaleDecision.approved) {
      await applySwarmAutoscalePlan(session.remote, autoscale.plan, {
        approvedHash: planHash,
        confirmPhrase,
        ...allowDestroy,
        ...(autoscale.files === undefined ? {} : { files: autoscale.files }),
      });
      await deps.audit.append({
        kind: "remote-exec",
        actor: "opscrew",
        action: `${removes ? "remove" : "install"} Own Swarm autoscaler ${unit} (${planHash.slice(0, 12)})`,
        target: "own server",
        decision: "allow",
      });
    } else {
      deps.reporter.warn(
        stepNotApprovedText(
          `Own Swarm autoscaler ${removes ? "removal" : "installation"} (${unit})`,
          rerun,
        ),
      );
    }
  }
  const published = await repository.publish(values.environment, deployed);
  // L2: create the annotated deploy tag (and optional GitHub Release) AFTER repository.publish
  // and waitSwarmHealthy succeed, and warn instead of failing the healthy deploy if tagging fails.
  if (plan.cicd.deployTags.enabled && repository.tagDeploy !== undefined) {
    try {
      const tagged = await repository.tagDeploy({
        image,
        release: plan.cicd.deployTags.release,
        now: deps.clock.now(),
      });
      if (tagged !== undefined) {
        deps.reporter.info(
          `Tagged the deployed commit as \`${tagged.tag}\`${tagged.releaseUrl === undefined ? "" : ` (${tagged.releaseUrl})`}.`,
        );
      } else {
        deps.reporter.warn(
          "Skipped creating a deploy tag because no build commit SHA was recorded for this image.",
        );
      }
    } catch (error) {
      deps.reporter.warn(
        deps.redactor.redact(
          `The Swarm stack is deployed and healthy, but OpsCrew could not create the deploy tag on GitHub: ${errorText(error)}`,
        ),
      );
    }
  }
  if (published.storedNow && published.prUrl === undefined && !published.published) {
    // No file changed, so no push starts a build with them.
    deps.reporter.info(
      `OpsCrew stored the build's values in GitHub Actions again. If you changed one, the app gets it only in a new image: run ${posix.basename(plan.cicd.workflowPath)} on ${published.base} in GitHub Actions, and when it has finished, run \`${rerun}\` again.`,
    );
  }
  deps.reporter.info(ownSwarmNextVersion(published, rerun, "deployed"));

  return {
    swarmPlanHash: hash,
    ...(storagePlanHash === undefined ? {} : { storagePlanHash }),
    applied: true,
    stackApplied: true,
    outputs,
    ...publishedFields(published),
  };
}
