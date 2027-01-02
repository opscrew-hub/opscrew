import { join } from "node:path";
import { type HostFacts, inspectHost } from "@opscrew/connector-ssh-host";
import type { ResourceChange } from "@opscrew/contracts";
import { isUserFacingError, readTextIfExists, tfstateFile } from "@opscrew/core";
import { hasPreviewGate, usesTunnel } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  isManagedCloudTarget,
  isServerlessProvider,
  readArtifact,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { dnssrvDrift } from "../dnssrv/drift";
import { commandFlags } from "../environments/choice";
import { hostingDrift } from "../hosting/drift";
import { localDrift } from "../localhost/drift";
import { isOwnSwarmPlan, readOwnSwarmPin } from "../own/swarm";
import { previewServer, previewServerAddress } from "../previews/host";
import { planProvider, providerProfile } from "../providers";
import { reprobeAutoscalePoolToken } from "../provision/autoscale-pool";
import { checkProvider } from "../provision/credentials";
import { requireNoMoveInProgress } from "../provision/guard";
import { ownEngineEnv, ownTarget } from "../provision/own";
import { previewDeploymentFiles } from "../provision/render";
import { requireStorageKey } from "../provision/storage";
import { signedReleasesDrift } from "../release/signed/check";
import { hasDeployment, stringOutput } from "../shared";
import { keptPipelineHint } from "../shared/files";
import { withHostKey } from "../shared/host-keys";
import { stateHoldsNothing } from "../shared/infra-state";
import { editedPipelineFiles, pipelineProblem } from "../shared/pipeline-set";
import { leftPoolLine, unreadPoolLine } from "../shared/pool-record";
import { appDeployed } from "../status/run";
import { deploySecretsDrift, pipelineDrift } from "../status/server-secrets";
import { storageVolumeDrift } from "../storage-server/status";
import { tuningDrift } from "../tuning";
import { adoptionDrift } from "./adopted";
import { cloudDrift, nothingDeployed } from "./cloud";
import { cloudflareRulesDrift } from "./cloudflare-rules";
import { dataCryptDrift } from "./crypt";
import { firewallDrift } from "./firewalls";
import { gameMigrationDriftNote } from "./game-migrate";
import { cloudRunnerDrift, type HostDrift, ownHostDrift, serverComponentDrift } from "./host";
import {
  compareInfrastructure,
  driftEngine,
  finishDriftReport,
  inspectState,
  storageDrift,
} from "./infra";
import { kubernetesDrift } from "./kubernetes";
import { linuxGsmDrift } from "./linuxgsm";
import { mailServerDrift } from "./mail-server";
import { monitoringDrift } from "./monitoring";
import { ownSwarmDrift } from "./own-swarm";
import { ownSwarmPreviewsDrift } from "./own-swarm-previews";
import { poolProjectDrift } from "./pool";
import { portainerDrift } from "./portainer";
import { gatePreviewsDrift } from "./portainer-previews";
import { appZoneDrift, previewRecipeDrift } from "./previews";
import { providerBackupsNotes } from "./provider-backups";
import { namedDifferences, type ServersDriftOptions, serversDrift } from "./servers";
import { siteDrift } from "./site";
import type { DriftedResource, DriftOptions, DriftReport } from "./types";
import { workflowDrift } from "./workflow";

/**
 * A server the user owns whose plan manages nothing on Cloudflare (no DNS, no tunnel) has no cloud
 * resources at all: its check is the server alone, so missing or empty state is no reason to stop.
 */
async function ownWithoutCloudResources(plan: DeployPlan, statePath: string): Promise<boolean> {
  if (plan.target.provider !== "own") return false;
  if (plan.dns.provider === "cloudflare" || usesTunnel(plan)) return false;
  return stateHoldsNothing(statePath);
}

/** Shown when a server the user owns has no cloud resources to compare. */
const NO_CLOUD_RESOURCES_NOTE =
  "OpsCrew manages no DNS records or tunnel for this app, so there are no cloud resources to compare; only your server and the generated files were checked.";

/**
 * `opscrew drift`: compares the live infrastructure with the state (refresh-only plan, changes made
 * outside OpsCrew), the state with the infrastructure code (normal plan, changes not applied yet)
 * and the repository's generated files with what OpsCrew renders from `opscrew/plan.yaml`; the
 * app's bucket at a provider, once created, the same way in its own root and state.
 * Read-only: never applies, writes its plan files under `.opscrew/plans/drift-*.tfplan` without a
 * sidecar (so they can never be approved) and deletes them afterwards, even on errors. Stops with
 * `PHASE_PRECONDITION` while `opscrew retarget` is moving the deployment.
 *
 * On a server the user owns (FR-911) the infrastructure is Cloudflare's alone (DNS, tunnel,
 * Access), planned with the server's address only in `TF_VAR_*`; then OpsCrew connects with the
 * pinned host key, inspects the server read-only and reports every way it differs from OpsCrew's
 * host record and setup (`report.host`). Without DNS or a tunnel there are no cloud resources, so
 * missing state is no reason to stop there.
 *
 * In the user's Portainer (FR-1013) it compares the stacks, the registry entry and the deploy
 * branch with what OpsCrew sets up now (`report.portainer`, see `portainerDrift`); for previews on
 * a Docker Swarm there, their gate and what else the Swarm runs (`gatePreviewsDrift`). For those on
 * the user's own Swarm, what provision installed on the manager (`ownSwarmPreviewsDrift`).
 *
 * On Cloudflare's hosting and GitHub Pages it compares the site with its plan and its IaC state
 * (`report.site`, see `siteDrift`).
 *
 * On a hosting account it compares the account and the agent's deploy key with OpsCrew's record and
 * the committed files (`report.hosting`, see `hostingDrift`).
 *
 * On a managed cloud (AWS, Azure, Google Cloud) it compares the infrastructure files, the live
 * resources and the running workflow (`cloudDrift`).
 *
 * In a preview environment it also compares the recipe on the preview server with the committed
 * one (`previewRecipeDrift`).
 */
export async function runDrift(given: PhaseDeps, options: DriftOptions = {}): Promise<DriftReport> {
  const deps = await withHostKey(given, options.hostKey);
  const plan = await readArtifact("plan", deps.paths.files.plan);
  try {
    return await driftOf(deps, plan, options);
  } catch (error) {
    // Servers on demand cost money, also when the check stops before it comes to them (100).
    const pool = isUserFacingError(error) ? await unreadPoolLine(deps, plan) : undefined;
    if (pool !== undefined) deps.reporter.warn(pool);
    throw error;
  }
}

async function driftOf(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DriftOptions,
): Promise<DriftReport> {
  const services = options.services ?? {};
  const ownServer = plan.target.provider === "own";
  // Previews on another environment's server (spec.md US9): only their root and their recipe are
  // theirs; the server and its setup are that environment's (`opscrew drift --env <it>`).
  const sharedHost = plan.environment?.previews?.server?.environment;

  // 1. Preconditions: no move in progress, a deployment and its state (no network yet)
  requireNoMoveInProgress(plan);
  if (isManagedCloudTarget(plan.target)) return cloudDrift(deps, plan, options);
  // An own Swarm's record is there before the first stage, also of a deploy that stopped (#619).
  const swarm = isOwnSwarmPlan(plan);
  if (!hasDeployment(plan) && !(swarm && (await readOwnSwarmPin(deps.paths)) !== undefined)) {
    throw nothingDeployed();
  }
  if (hasPreviewGate(plan)) return gatePreviewsDrift(deps, plan, options);
  if (plan.target.provider === "portainer") return portainerDrift(deps, plan, options);
  if (plan.target.provider === "kubernetes") return kubernetesDrift(deps, plan, options);
  if (swarm && plan.environment?.previews !== undefined) {
    return ownSwarmPreviewsDrift(deps, plan, options);
  }
  if (swarm) return ownSwarmDrift(deps, plan, options);
  if (plan.target.provider === "localhost") return localDrift(deps, plan);
  if (plan.target.provider === "hosting") {
    const report = await hostingDrift(deps, plan);
    const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    const workflows = await workflowDrift(deps, plan, services, flag);
    if (workflows === undefined) return report;
    return {
      ...report,
      workflows,
      clean: report.clean && workflows.findings.length === 0,
    };
  }
  if (isServerlessProvider(plan.target.provider)) return siteDrift(deps, plan, options);
  const statePath = tfstateFile(deps.paths);
  const cloudResources = !(await ownWithoutCloudResources(plan, statePath));
  const stateKind = cloudResources ? await inspectState(deps, statePath) : undefined;

  // 2. Credentials (Cloudflare inside the file preview) and the rendered-file comparison
  const usesCloudflare = plan.dns.provider === "cloudflare";
  const provider = planProvider(plan);
  const cloud = providerProfile(provider).displayName;
  deps.reporter.step(
    sharedHost !== undefined
      ? "Checking your Cloudflare access"
      : ownServer
        ? `Checking the login to your server${usesCloudflare ? " and your Cloudflare access" : ""}`
        : `Checking your ${cloud}${usesCloudflare ? " and Cloudflare" : ""} access`,
  );
  if (sharedHost === undefined) await checkProvider(deps, provider, services);
  const rules = await cloudflareRulesDrift(deps, services);
  // Previews below the app's zone: their certificate pack and Total TLS, in the same zone.
  const zone = await appZoneDrift(deps, plan, services);
  const cloudflareRules =
    rules === undefined && zone.length === 0 ? undefined : [...(rules ?? []), ...zone];
  deps.reporter.step("Comparing the generated files with what OpsCrew renders from the plan");
  const preview = await previewDeploymentFiles(deps, {
    services,
    foreignRecords: "report",
    createDeployKey: false,
    allowGameRuntimeSwitch: true,
  });

  // 3. Engine, state encryption, and 4. the refresh-only plan (drift) and normal plan (pending)
  const { engine, env } = await driftEngine(deps, plan, options, stateKind);
  let drift: DriftedResource[] = [];
  let pending: ResourceChange[] = [];
  let tunnelId: string | undefined;
  let planJsons: unknown[] = [];
  const notes: string[] = [];

  if (!cloudResources) {
    notes.push(NO_CLOUD_RESOURCES_NOTE);
  } else {
    const compared = await compareInfrastructure(deps, {
      plan,
      engine,
      engineEnv: env,
      statePath,
      mirrored: providerProfile(provider).mirroredAttributes,
      changedFiles: preview.changed,
      ...(ownServer
        ? {
            // The server's address reaches the engine only as TF_VAR_* (FR-902), as in provision.
            prepare: async (readOutputs) => {
              // On another environment's server, that environment's address (`previewServer`).
              const address =
                sharedHost === undefined
                  ? undefined
                  : await previewServerAddress(await previewServer(deps, plan));
              await ownEngineEnv(
                deps,
                { target: ownTarget(plan), ...(address === undefined ? {} : { address }) },
                env,
                readOutputs,
              );
            },
          }
        : {}),
    });
    // The firewalls the providers' connectors apply (ADR 0029, D8), against the state's outputs,
    // with what the connectors note of them, and what OpsCrew knows of the automated backups they
    // turn on, as notes. A server the user ordered is read at its provider (D14).
    drift = [
      ...compared.drift,
      ...(await firewallDrift(deps, plan, compared.outputs, services.firewalls, notes)),
      ...(await adoptionDrift(deps, plan, compared.outputs, services.provider?.adoption)),
    ];
    notes.push(...(await providerBackupsNotes(deps, plan, compared.outputs)));
    pending = compared.pending;
    notes.push(...compared.notes);
    planJsons = [compared.refreshPlanJson, compared.planJson].filter((j) => j !== undefined);
    // The connector on the server must run for the tunnel the state holds.
    if (ownServer && usesTunnel(plan)) {
      tunnelId = stringOutput((await compared.outputs()) ?? {}, "tunnel_id");
    }
  }

  // 4b. The app's bucket at a provider, once created (FR-1331).
  const storage = await storageDrift(deps, {
    plan,
    engine,
    engineEnv: env,
    changedFiles: preview.changed,
    key: () => requireStorageKey(deps, plan, services, { command: "opscrew drift", asks: false }),
  });
  drift = [...drift, ...storage.drift];
  pending = [...pending, ...storage.pending];
  notes.push(...storage.notes);
  // 4b. OpsCrew Managed DNS (#187): the domain's records against the server's recorded address.
  drift = [...drift, ...(await dnssrvDrift(deps, plan, services.dnssrv, notes))];

  // 5. A server the user owns: compare the server with OpsCrew's record and setup (read-only);
  // a server OpsCrew created: the app's components, once it was deployed, and the server's runner
  // (read-only, as deploy).
  let host: HostDrift | undefined;
  if (sharedHost !== undefined) {
    const flags = await commandFlags(deps.paths.root, sharedHost, deps.paths.app);
    notes.push(
      `The previews run on ${sharedHost}'s server: \`opscrew drift${flags}\` checks that server and its setup.`,
    );
  } else if (ownServer) {
    host = await ownHostDrift(deps, plan, {
      ...(services.own !== undefined ? { own: services.own } : {}),
      serverAgent: preview.serverAgent,
      ...(options.hostKey !== undefined ? { hostKey: options.hostKey } : {}),
      ...(tunnelId !== undefined ? { tunnelId } : {}),
      ...(services.cloudflare !== undefined ? { cloudflare: services.cloudflare } : {}),
    });
    notes.push(...(host.notes ?? []));
  } else {
    // A mail server's containers are mailcow's own (compared below).
    const components =
      appDeployed(plan) && plan.mailServer === undefined
        ? await serverComponentDrift(deps, plan, services, notes)
        : undefined;
    const runner = await cloudRunnerDrift(deps, plan, services, notes);
    host =
      runner === undefined
        ? components
        : { differences: [...(components?.differences ?? []), ...runner] };
  }

  // 5b. The private network on every server, and the extra servers' files and containers (feature
  // 018); with extra servers, each of the app server's differences names it too.
  // Each server is inspected once, for its network and its monitoring alike.
  const inspected = new Map<string, Promise<HostFacts>>();
  const inspect: ServersDriftOptions["inspect"] = (remote, options) => {
    const facts = inspected.get(remote.host) ?? inspectHost(remote, options);
    inspected.set(remote.host, facts);
    return facts;
  };
  if (plan.network !== undefined) {
    const servers = await serversDrift(deps, plan, notes, { services, inspect });
    const app = namedDifferences(plan, APP_SERVER, host?.differences ?? []);
    host = { differences: [...app, ...servers] };
  }
  if (plan.servers?.some((s) => s.storage !== undefined) && planJsons.length > 0) {
    const seen = new Set<string>();
    const volumeDiffs = planJsons
      .flatMap((json) => storageVolumeDrift(json))
      .filter((item) => {
        const key = `${item.id}:${item.message}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((item) => ({
        area: "data-volume" as const,
        title: `Server ${item.server}: Storage volume (${item.kind})`,
        detail: `${item.message} ${item.fix}`,
        restoredByProvision: true,
      }));
    if (volumeDiffs.length > 0) {
      host = { ...host, differences: [...(host?.differences ?? []), ...volumeDiffs] };
    }
  }
  // 5c. Self-hosted monitoring (feature 020): each server's Alloy, and the stack on its server.
  const monitoring = await monitoringDrift(deps, plan, notes, { services, inspect });
  if (monitoring.length > 0) {
    host = { ...host, differences: [...(host?.differences ?? []), ...monitoring] };
  }
  // 5d. A preview environment (feature 022): the recipe on its server against the committed one.
  if (plan.environment?.previews !== undefined) {
    const recipe = await previewRecipeDrift(deps, plan, notes, { services, inspect });
    host = { ...host, differences: [...(host?.differences ?? []), ...recipe] };
  }
  // 5d1. Encryption at rest (feature 081, FR-8119): marker, mount point immutable attribute, unit & scripts.
  const cryptDiffs = await dataCryptDrift(deps, plan, services, notes);
  if (cryptDiffs.length > 0) {
    host = { ...host, differences: [...(host?.differences ?? []), ...cryptDiffs] };
  }
  // The app's deploy secrets, when its server has them (feature 122).
  const storeDiffs = await deploySecretsDrift(
    deps,
    plan,
    services.remote === undefined ? undefined : { remote: services.remote },
    notes,
  );
  // What is left of its old pipeline, when its user releases it (feature 123).
  storeDiffs.push(...(await pipelineDrift(deps, plan, services, notes)));
  storeDiffs.push(...(await signedReleasesDrift(deps, plan, services, notes)));
  if (storeDiffs.length > 0) {
    host = { ...host, differences: [...(host?.differences ?? []), ...storeDiffs] };
  }
  // 5d1a. The kernel settings of `tuning` (feature 106) on every server but the user's own `app`,
  // whose setup is compared above.
  const tuningDiffs = await tuningDrift(deps, plan, services, notes);
  if (tuningDiffs.length > 0) {
    host = { ...host, differences: [...(host?.differences ?? []), ...tuningDiffs] };
  }
  // 5d1b. A game server's bare-metal LinuxGSM runtime (feature 082, #398): its service, user,
  // folders and agent, or a service an earlier runtime left on a Docker game server's server.
  // Feature 092 (FR-9270): while a game runtime migration is recorded, report the move as a note
  // and propose no change to the game's steps.
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const gameMigrationNote = gameMigrationDriftNote(plan, flag);
  if (gameMigrationNote !== undefined) notes.push(gameMigrationNote);
  const gameDiffs =
    sharedHost === undefined && gameMigrationNote === undefined
      ? await linuxGsmDrift(deps, plan, services, notes)
      : [];
  if (gameDiffs.length > 0) {
    host = { ...host, differences: [...(host?.differences ?? []), ...gameDiffs] };
  }

  // 5d1c. A mail server (feature 103): mailcow, and its domain's DNS records.
  const mailDiffs = await mailServerDrift(deps, plan, services, notes);
  if (mailDiffs.length > 0) {
    host = { ...host, differences: [...(host?.differences ?? []), ...mailDiffs] };
  }

  // 5e. Marked workflows on GitHub's deploy branch against their approved markers (FR-6105).

  // 5d2. On-demand autoscaling cloud pool (ADR 0042 D5): re-probe controller token isolation read-only
  // so resources added to the pool project after provisioning are flagged as drift.
  const poolReprobe = await reprobeAutoscalePoolToken(deps, plan, { pool: services.serverPool });
  const pool = poolProjectDrift(poolReprobe, flag);
  notes.push(...pool.notes);
  const left = await leftPoolLine(deps, plan);
  if (left !== undefined) notes.push(left);
  if (pool.difference !== undefined) {
    host = { ...host, differences: [...(host?.differences ?? []), pool.difference] };
  }

  // A pipeline and its scripts of two OpsCrew versions, or one it runs missing (issue #749).
  const onDisk = (path: string) => readTextIfExists(join(deps.paths.root, path));
  const mix = await pipelineProblem(plan.cicd.workflowPath, onDisk, deps.version);
  if (mix !== undefined) {
    const edited = await editedPipelineFiles(plan.cicd.workflowPath, onDisk, deps.version);
    notes.push(
      `The deploys can fail as the repository is: ${mix}. ${keptPipelineHint({ command: `opscrew provision${flag}`, paths: edited, mixed: true })}`,
    );
  }

  const workflows =
    plan.mailServer === undefined ? await workflowDrift(deps, plan, services, flag) : undefined;

  return finishDriftReport(deps, plan, {
    drift,
    pending,
    files: {
      changed: preview.changed,
      created: preview.created,
      ...(preview.edited !== undefined ? { edited: preview.edited } : {}),
    },
    foreignDnsRecords: preview.foreignDnsRecords ?? [],
    ...(host !== undefined ? { host } : {}),
    ...(cloudflareRules !== undefined ? { cloudflareRules } : {}),
    ...(workflows !== undefined ? { workflows } : {}),
    engine: engine.info,
    provider,
    notes,
  });
}
