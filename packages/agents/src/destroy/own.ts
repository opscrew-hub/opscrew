import { join } from "node:path";
import {
  appDirs,
  EDGE_DIR,
  GITEA_HOST_PROJECT,
  gameDataOf,
  giteaHostDir,
  HEADSCALE_HOST_PROJECT,
  HostApplyError,
  type HostFacts,
  type HostPlan,
  HostPlanSchema,
  headscaleHostDir,
  hostPlanHash,
  isTuningStep,
  linuxGsmHomeDir,
  linuxGsmUser,
  MAILCOW_DIR,
  MAILCOW_PROJECT,
  otherActiveApps,
  PORTAINER_PROJECT,
  planAddon,
  planTeardown,
  planUndo,
  readableRecords,
  snapshotsDir,
} from "@opscrew/connector-ssh-host";
import { type ApprovalRecord, GITEA_PUBLIC_NETWORK, type ResourceChange } from "@opscrew/contracts";
import {
  listText,
  lowerFirst,
  OpsCrewError,
  plural,
  readTextIfExists,
  replaceNames,
  tfstateFile,
  upperFirst,
} from "@opscrew/core";
import { IMAGES, offsiteExpires, offsitePlace, usesTunnel } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  backupsBucketOf,
  type DeployPlan,
  releasedByUser,
  servicesOn,
  snapshotOffsiteOf,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { GITEA_ADDON, HEADSCALE_ADDON } from "../addons/with-data";
import { planUptimeTeardown } from "../check/uptime";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { noteNamesOfTeardown } from "../home/left";
import { refusedBeforeChange } from "../previews/host";
import { providerProfile } from "../providers";
import {
  checkProvider,
  type OwnServerSession,
  ownEngineEnv,
  ownServerLoginCheck,
  ownTarget,
  providerBucket,
} from "../provision";
import { type CreatedTarget, createdTarget } from "../provision/created";
import { destroyDataEncryptionLines } from "../provision/data-encryption";
import { removeMailcowSecrets } from "../provision/mailcow-secrets";
import { connectSecondApp, secondAppAdapter, sharesOf } from "../provision/own";
import {
  createdServersLine,
  deletePoolOfLostServer,
  type PoolRemovalInput,
  previewCreatedServers,
  removeCreatedServers,
  settleEmptiedPool,
} from "../provision/pool-removal";
import { removeReadKeys, withSignedReleasesRemoved } from "../release/signed";
import {
  deleteRegistrations,
  lazyRepository,
  planWhere,
  type RunnerRepository,
  removeKeptRegistrations,
  removeMachineRunners,
  reportRunnerSopsOutcome,
  requireIdleRunners,
  runnerCalls,
  serverRunnerName,
} from "../runners";
import {
  adapterBlocked,
  adoptsServers,
  approvalEntry,
  approveAndApplyHostPlan,
  chooseEngine,
  describeChanges,
  type HostAdapterApi,
  type HostPlanOutcome,
  hasDeployment,
  hasState,
  hostPlanFile,
  type ProjectEngine,
  readOwnServer,
  readServerAddresses,
  readValidJson,
  recordAdoptedServer,
  recordCreatedServer,
  recordOwnServer,
  writePlan,
} from "../shared";
import { boundHostAdapter } from "../shared/host-plan";
import { connectAndInspectOwnServer, inspectOwnHost } from "../shared/own-server";
import { cloudServerName, extraCloudProviders, extraCloudServers } from "../shared/servers";
import { readDeployPublicKey } from "../shared/ssh-keys";
import { readShares } from "../shares/reference";
import { offsiteCopiesLeft } from "../snapshot/offsite";
import { removedAppPortsLines, removedSiteLines } from "../status/other-apps";
import { serverShell } from "../status/servers";
import { tuningByHand } from "../tuning";
import {
  cancelDates,
  cancelFailedHint,
  cancelledIn,
  cancelledServers,
  cancelNotes,
  dataSnapshotOffer,
  shutDown,
  shutdownLines,
} from "./cancel";
import { deletesProtectedServer, serverData } from "./checks";
import {
  applyCloudflareRemoval,
  approveCloudflareRemoval,
  type CloudflareRemoval,
  type CloudflareRemovalWords,
  COMMAND,
  checkCloudflare,
  checkPauseNote,
  containerImagesLeft,
  type DeploymentFiles,
  DRIFT_THEN_DESTROY,
  deploymentFiles,
  deploySecretsLeft,
  deploysAfterDestroy,
  type GitHubTarget,
  nothingDeployed,
  onGitHub,
  pauseCheckForTeardown,
  previewCloudflareRemoval,
  type RemovalServerWords,
  recordTeardown,
  removeDeploySecrets,
  requireInfraCode,
  resolveGitHub,
  SHOWS_PLAN_AGAIN,
  setupEngine,
  stoppedPartWay,
  teardownScope,
  teardownStateNotHere,
  teardownSummary,
} from "./common";
import {
  confirmDeletion,
  type DeletionSession,
  deletionSession,
  discardPlan,
  liftProtection,
  removeSnapshotRecord,
} from "./deletion";
import { removeDeploymentRecords } from "./dnssrv";
import { deleteHomeRecords, proposeOutsideCheckRemoval, updaterTokenLeft } from "./home";
import { mailDnsRemovalText, planMailDnsRemoval, removeMailDns, withoutMailDns } from "./mail-dns";
import { leaveSharedMonitoring } from "./monitoring";
import { destroyCommands, poolScriptLine, removePoolOnly } from "./pool";
import {
  confirmExtraServers,
  declaredExtraProtectedServers,
  declaredExtraProtectionVars,
  droppedExtraServers,
  droppedSnapshots,
  type EarlierSnapshots,
  earlierSnapshotsLines,
  extraDataLoss,
  extraOwnData,
  extraOwnServers,
  extraProtectionVars,
  extraServersRemaining,
  forgetExtraCloudServers,
  hostAdapter,
  project,
  readEarlierSnapshots,
  readStorageRemovalContext,
  removeExtraOwnServers,
  reopenPublicSsh,
  type ServerSnapshot,
  serverLines,
  serverSnapshots,
  snapshotServers,
} from "./servers";
import {
  applySharedRemoval,
  planSharedRemoval,
  removalDetails,
  removeSharedOnly,
  zeroTrustLeft,
} from "./shared-rules";
import {
  type BucketDeleted,
  type BucketDeletion,
  bucketDeletionWarning,
  bucketKept,
  bucketStays,
  bucketStillListed,
  deleteBucket,
  discardBucketDeletion,
  failIfBucketListed,
  planBucketDeletion,
} from "./storage";
import { confirmsRemovalByEmail, destroyConfirmPrompt, snapshotsOutlive } from "./texts";
import type { DestroyOptions, DestroyResult } from "./types";

/** Said wherever the teardown of a server the user owns is described (FR-912, FR-913). */
const SERVER_STAYS =
  "Your server itself stays: OpsCrew never deletes, rebuilds or reinstalls it, and takes no snapshot of it. Backups are your responsibility.";

/** {@link SERVER_STAYS} for a second app: the server is the first app's (`first`). */
export function sharedServerStays(first: string): string {
  return `The server is the one OpsCrew created for "${first}", and it stays until that app's \`opscrew destroy\`.`;
}

/**
 * Forgets that a second app's own deploy key is on the server (`own.joined`), from a fresh read,
 * once a teardown removed it: with the first app's folder, its next login is the first app's
 * deploy login again. With the server's facts this computer never has the first app's key, so the
 * app's connection to the shared server goes: `opscrew interview` with fresh facts and a new join
 * add the app again.
 */
async function forgetJoined(paths: PhaseDeps["paths"]): Promise<void> {
  const own = await readOwnServer(paths);
  if (own?.joined !== true) return;
  if (own.shares !== undefined && "facts" in own.shares) {
    await recordOwnServer(paths, undefined);
    return;
  }
  const { joined: _joined, ...rest } = own;
  await recordOwnServer(paths, rest);
}

/** What the teardown on the user's server needs once connected. */
export interface OwnHost {
  session: OwnServerSession;
  apply: HostAdapterApi["apply"];
  verifyLogin: () => Promise<boolean>;
  /** The project's repository, for a runner's remove token and registration (read when needed). */
  repository: () => Promise<RunnerRepository>;
}

/**
 * Stops before anything changes when this app's name belongs to another project on the server (its
 * record says so): OpsCrew removes only what it set up for this app. Other OpsCrew apps on the
 * server stay as they are.
 */
function requireOwnApp(plan: DeployPlan, projectId: string, facts: HostFacts): void {
  const owner = readableRecords(facts.apps).find((record) => record.app === plan.app.name);
  if (owner === undefined || owner.projectId === projectId) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Your server runs an OpsCrew app named "${owner.app}" from another project, so OpsCrew removes nothing from it. Nothing was changed.`,
    {
      hint: "Run `opscrew destroy` in the project of that app, or check with `opscrew interview` that this project points at the right server.",
    },
  );
}

/**
 * `--undo-host` for the second app `app`, refused before any change: the server's setup is the
 * first app's (`first`), which OpsCrew created the server for.
 */
function undoRefused(app: string, first: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `"${app}" runs on the server OpsCrew created for "${first}", whose setup (Docker, the deploy user, SSH and the firewall) belongs to that app, so \`--undo-host\` would undo it for "${first}" too. Nothing was changed.`,
    {
      hint: `Run \`opscrew destroy\` without --undo-host to remove "${app}" only; the server goes with "${first}" (\`opscrew destroy\` in its repository).`,
    },
  );
}

/** The other OpsCrew apps set up on the server, which the teardown leaves as they are. */
function otherApps(plan: DeployPlan, facts: HostFacts): string[] {
  return otherActiveApps(facts.apps, plan.app.name).map((record) => record.app);
}

/**
 * Stops (`PHASE_PRECONDITION`, nothing changed) when a teardown or undo plan cannot run; the
 * findings of a plan made for `command` already say to run it again.
 */
function requireNoHostBlockers(plan: HostPlan, what: string, command: string, already = ""): void {
  const blocked = plan.steps.filter((step) => step.state === "blocked");
  if (plan.findings.length === 0 && blocked.length === 0) return;
  throw adapterBlocked({
    cannot: `OpsCrew cannot ${what}`,
    nothing: `changed nothing on your server${already}`,
    findings: plan.findings,
    blocked,
    fallbackHint: `Fix what blocks these steps on the server, then run \`${command}\` again.`,
  });
}

/**
 * A stop after this run lifted the delete protection of `servers` and before they were deleted:
 * it says they are unprotected now, and that `opscrew provision` turns the protection back on.
 * A host apply's error keeps its own words (the steps it applied).
 */
function stillUnprotected(error: unknown, servers: readonly string[]): unknown {
  if (!(error instanceof OpsCrewError) || error instanceof HostApplyError) return error;
  return new OpsCrewError(
    error.code,
    `${error.message} Delete protection on ${listText([...servers])} is already lifted, so ${servers.length === 1 ? "it is" : "they are"} not protected against deletion now.`,
    {
      hint: `Run \`opscrew provision\` to turn delete protection back on, or ${lowerFirst(error.hint ?? `run \`${COMMAND}\` again.`)}`,
      cause: error,
    },
  );
}

/** Why the tunnel goes last, said in the approval and the summary. */
const TUNNEL_AFTER_SERVER =
  "Cloudflare deletes a tunnel only after its connector on your server has stopped,";

/** The root module of the own server OpsCrew created (ADR 0029, D15): the teardown deletes it. */
const CREATED_MODULE = "module.server.";

/**
 * How the teardown words the own server OpsCrew created (074 design 8), or the one the user ordered
 * that OpsCrew adopted (ADR 0029, D14), which the teardown releases and never deletes.
 */
interface CreatedWords {
  /** What its provider calls a server. */
  noun: string;
  /** Where it was created, by its provider's display name. */
  on: string;
  /** The server, as in "this deletes the VM shop on Proxmox VE". */
  it: string;
  /** True for a server OpsCrew adopted: released, never deleted. */
  released: boolean;
  /** True when the provider's destroy confirms termination through the account's emails. */
  confirmByEmail?: boolean;
  /** What the teardown's plan does to it, as in "this deletes …" or "this releases …". */
  fate: string;
  /** What stays where it was created, said with each approval and in what remains. */
  stays: string;
}

/**
 * Whether the teardown of `plan` deletes all of its data without `--delete-data`: with its server,
 * which OpsCrew created for it, while no service keeps data on an extra server of the user's.
 */
export function deletesItsData(plan: DeployPlan): boolean {
  const created = sharesOf(plan) === undefined ? createdTarget(plan) : undefined;
  return (
    created !== undefined && !adoptsServers(created.provider) && extraOwnData(plan).length === 0
  );
}

/** {@link CreatedWords} of the server `created` OpsCrew made (or adopted) for the app `name`. */
function createdWords(created: CreatedTarget, name: string): CreatedWords {
  const provider = cloudProvider(created.provider);
  const noun = provider.serverNoun;
  const on = provider.displayName;
  if (adoptsServers(created.provider)) {
    const it = `the ${noun} you ordered for ${name} at ${on}`;
    return {
      noun,
      on,
      it,
      released: true,
      fate: `releases ${it}: OpsCrew clears its tag and shuts it down, and never deletes it or wipes its disk`,
      stays: `Everything else on ${on} stays, and so does the ${noun} you ordered: OpsCrew releases it and never deletes it. ${on} bills it until you cancel it in ${provider.texts.destroy.console}.`,
    };
  }
  const it = `the ${noun} ${name} on ${on}`;
  if (confirmsRemovalByEmail(created.provider)) {
    return {
      noun,
      on,
      it,
      released: false,
      confirmByEmail: true,
      fate: `terminates ${it} with everything on it; Terraform requests termination and confirms it from the account's emails, which can take up to 30 minutes`,
      stays: `Everything else on ${on} stays: Terraform requested and confirmed termination for ${it}. If destroy stopped after the request, the ${noun} awaits the email's confirmation (${provider.texts.destroy.console}).`,
    };
  }
  return {
    noun,
    on,
    it,
    released: false,
    fate: `deletes ${it} with everything on it, its disks and its own snapshots`,
    stays: `Everything else on ${on} stays: OpsCrew deletes only the ${noun} ${name} it created, with its disks and its own snapshots.`,
  };
}

/**
 * What deleting the created server deletes with it, for the warning before the typed name; for a
 * server OpsCrew adopted, that it stays on its disk until the server is cancelled. Only what is on
 * that server: with `deleteData`, the data on the user's own extra servers is named after it.
 */
export function createdDataLoss(plan: DeployPlan, vm: CreatedWords, deleteData: boolean): string {
  const here = createdServerLoss(plan, vm);
  const extra = deleteData ? extraDataLoss(plan) : undefined;
  return extra === undefined ? here : `${here} ${extra}`;
}

/** {@link createdDataLoss} of the created server alone. */
function createdServerLoss(plan: DeployPlan, vm: CreatedWords): string {
  const lost = [
    ...serverData({ ...plan, services: servicesOn(plan, APP_SERVER) }),
    `everything the app stored in ${appDirs(plan.app.name).data} and in its Docker volumes`,
  ];
  if (vm.released) {
    return `OpsCrew releases the ${vm.noun} and never deletes it, so ${listText(lost)} stay on its disk until you cancel it at ${vm.on}, which deletes everything on it.${offsiteCopiesStay(plan)}`;
  }
  if (vm.confirmByEmail) {
    return `Terminating the ${vm.noun} deletes everything on it: ${listText(lost)}.${offsiteCopiesStay(plan)} Terraform requests termination from ${vm.on} and confirms it from the account's emails, which can take up to 30 minutes.`;
  }
  return `Deleting the ${vm.noun} also deletes everything on it: ${listText(lost)}.${offsiteCopiesStay(plan)} Its own snapshots go with it, so this cannot be undone unless you have your own backup.`;
}

/**
 * How the teardown's plan is worded when it deletes (or releases) the created server too (`gone`:
 * the state no longer holds it, so the plan deletes only what is left).
 */
function createdServerWords(vm: CreatedWords, gone: boolean): RemovalServerWords {
  const done = vm.released ? "released" : "deleted";
  return {
    deletes: (appChanges) =>
      gone
        ? `${upperFirst(vm.it)} is ${done} already; this plan deletes what is left.`
        : `This ${vm.fate}. ${
            appChanges
              ? `OpsCrew removes the app from the ${vm.noun} first (the next approval) and applies this plan after that.`
              : `Nothing of the app is left on the ${vm.noun} to remove first.`
          }`,
    nothingLeft: `Nothing is left to delete on ${vm.on} or Cloudflare.`,
    left: `The app is removed from the ${vm.noun}; the ${vm.noun} itself is still there.`,
    applying: gone
      ? "deleting the Cloudflare resources"
      : `${vm.released ? "releasing" : "deleting"} ${vm.it}`,
  };
}

/**
 * The intro of the removal of a preview environment's previews from the server (`stays`: what
 * stays of the server, which a created server's words say goes with the teardown).
 */
export function previewsRemovalIntro(name: string, stays: string = SERVER_STAYS): string[] {
  return [
    `This removes every preview of ${name} with its data, then the previews' recipe and values, the preview key and the hourly cleanup; the app's removal follows.`,
    stays,
  ];
}

/** Whether the infrastructure state still holds the created server (`module.server`). */
async function stateHoldsServer(deps: PhaseDeps, setup: ProjectEngine): Promise<boolean> {
  const listed = await setup.engine
    .stateResources(tfstateFile(deps.paths), { env: setup.env })
    // A state OpsCrew cannot list is treated as holding it: the teardown connects as before.
    .catch(() => [CREATED_MODULE]);
  return listed.some((address) => address.startsWith(CREATED_MODULE));
}

/**
 * A teardown or undo host plan through {@link approveAndApplyHostPlan}: saved as
 * `.opscrew/plans/host-<hash>.json` and shown after `intro`, approved as `host-apply` by its hash
 * with `allowDestroy` and the typed app `name`, checked, and applied through the host adapter
 * (which refuses any other plan and calls `verifyLogin` around SSH and firewall changes). Audited
 * by the plan's hash as `host teardown …` or `host undo …`, never with the server's address. A
 * failed apply also says `afterFailure` (what already happened before it), when given. A plan
 * for another app stops with `INTERNAL` before anything is asked (exported for tests).
 */
export async function applyHostPlanApproved(
  deps: PhaseDeps,
  host: OwnHost,
  plan: HostPlan,
  request: {
    /** The app's plan, whose runner registration GitHub may keep after the removal. */
    deployPlan: DeployPlan;
    /** The app's name, which the user types to approve the plan. */
    name: string;
    title: string;
    intro: readonly string[];
    refused: string;
    /** What the user runs again after a failure: `opscrew destroy`, with `--undo-host` if given. */
    command: string;
    afterFailure?: string;
  },
): Promise<HostPlanOutcome> {
  const { afterFailure, name } = request;
  // requireOwnApp checked the server; a plan that names another app is a bug, never approved.
  if (plan.app !== "" && plan.app !== name) {
    throw new OpsCrewError(
      "INTERNAL",
      `The ${plan.purpose} host plan is for the app "${plan.app}", not "${name}", so OpsCrew stopped before asking to approve it. Nothing on your server was changed.`,
      { hint: "This is a bug in OpsCrew; please report it." },
    );
  }
  const outcome = await approveAndApplyHostPlan(deps, {
    plan,
    remote: host.session.remote,
    apply:
      afterFailure === undefined
        ? host.apply
        : async (remote, hostPlan, options) => {
            try {
              return await host.apply(remote, hostPlan, options);
            } catch (error) {
              // Say what already happened (redacted, and never the server's address).
              const stopped = stoppedPartWay(error, {
                place: "your server",
                afterFailure,
                say: (text) =>
                  replaceNames(
                    deps.redactor.redact(text),
                    ownServerNames(host.session),
                    "your server",
                  ),
              });
              // The steps the adapter applied before the failure stay known to the audit.
              throw error instanceof HostApplyError
                ? new HostApplyError(stopped.code, stopped.message, error.applied, {
                    ...(stopped.hint !== undefined ? { hint: stopped.hint } : {}),
                    cause: error,
                  })
                : stopped;
            }
          },
    verifyLogin: host.verifyLogin,
    title: request.title,
    server: "your server",
    upToDate: "Nothing on your server needs to change.",
    command: request.command,
    phase: "provision",
    allowDestroy: true,
    confirmPhrase: name,
    intro: request.intro,
    refused: { message: request.refused, hint: SHOWS_PLAN_AGAIN },
    auditAs: `host ${plan.purpose}`,
    secrets: async () => ({}),
    ...runnerCalls(deps, host.repository, {
      phase: "provision",
      own: { plan: request.deployPlan, host: host.session.connection.host },
    }),
  });
  if (outcome.stillRegistered !== undefined) {
    await removeKeptRegistrations(deps, host.repository, request.deployPlan, {
      // Destroy and its undo are audited as the provision phase, as the rest of their host plans.
      phase: "provision",
      stillRegistered: outcome.stillRegistered,
      host: host.session.connection.host,
    });
  }
  reportRunnerSopsOutcome(deps, outcome, request.deployPlan);
  return outcome;
}

/**
 * The purpose (`setup`, `teardown` or `undo`) of the host plan saved as
 * `.opscrew/plans/host-<hash>.json`, or `undefined` when no valid plan with exactly that hash is
 * there. Lets an approval handler tell the undo host plan from the teardown, which ask for the same
 * typed app name but are approved separately. A setup plan that is a preview environment's removal
 * from a server it shares (only `previews` steps that remove them, deleting data) is
 * `previews-removal`, which `opscrew destroy` approves with the typed name as it approves the
 * teardown.
 */
export async function savedHostPlanPurpose(
  paths: Pick<PhaseDeps["paths"], "files">,
  hash: string | undefined,
): Promise<HostPlan["purpose"] | "previews-removal" | undefined> {
  if (hash === undefined || !/^[0-9a-f]{64}$/.test(hash)) return undefined;
  const saved = await readValidJson(hostPlanFile(paths, hash), HostPlanSchema);
  if (saved === undefined || hostPlanHash(saved) !== hash) return undefined;
  const previewsRemoval =
    saved.purpose === "setup" &&
    saved.deleteData === true &&
    saved.steps.length > 0 &&
    saved.steps.every((step) => step.id === "previews" && step.params.remove === true);
  return previewsRemoval ? "previews-removal" : saved.purpose;
}

/** The server's address and host names as OpsCrew knows them (kept out of errors). */
function ownServerNames(session: Pick<OwnServerSession, "connection">): string[] {
  const { host, publicIpv4, publicIpv6 } = session.connection;
  return [host, publicIpv4, publicIpv6].filter(
    (name): name is string => name !== undefined && name !== "",
  );
}

/** The app's snapshots in its folder on the server (D17), when it has any. */
export function appSnapshots(facts: HostFacts, app: string): string | undefined {
  return facts.snapshotDirs.includes(app) ? snapshotsDir(app) : undefined;
}

/**
 * The sentence that says the off-server copies of the snapshots (`snapshots.offsite`) stay where
 * they are after the data is deleted, with a space before it, or "" without them: OpsCrew never
 * deletes the copies' bucket, the user's own bucket or their folder on the user's machine.
 */
export function offsiteCopiesStay(plan: DeployPlan): string {
  const offsite = snapshotOffsiteOf(plan);
  if (offsite === undefined) return "";
  const bucket = backupsBucketOf(plan);
  return bucket !== undefined && offsiteExpires(bucket.provider)
    ? ` The off-server copies of the snapshots in the bucket ${bucket.bucket} stay until its lifecycle rule expires them.`
    : ` The off-server copies of the snapshots stay in ${offsitePlace(plan, offsite)}: OpsCrew never deletes them, and with no more uploads nothing deletes the old ones.`;
}

/** The folder of the app's bare-metal LinuxGSM game server (`/srv/gamesrv/<app>`) when it's there. */
function gameFiles(facts: HostFacts, app: string): string | undefined {
  return facts.linuxGsm?.some((item) => item.app === app && item.home) === true
    ? linuxGsmHomeDir(app)
    : undefined;
}

/**
 * True when app data is on the server: files in its data folder, a Docker volume of the app, its
 * snapshots, a Docker game's world, backups, config recovery copies or action log in its folder,
 * or its bare-metal game server's files.
 */
function hasAppData(facts: HostFacts, app: string): boolean {
  const data = facts.dirs.find((dir) => dir.path === appDirs(app).data);
  return (
    (data?.entries ?? 0) > 0 ||
    facts.volumeProjects.includes(app) ||
    appSnapshots(facts, app) !== undefined ||
    gameDataOf(facts, app).length > 0 ||
    gameFiles(facts, app) !== undefined
  );
}

/** The mail server's data is on the server: mailcow's volumes, its folder with them. */
function hasMail(plan: DeployPlan, facts: HostFacts): boolean {
  return plan.mailServer !== undefined && facts.volumeProjects.includes(MAILCOW_PROJECT);
}

/**
 * The server-wide add-ons no teardown of the user's own server removes: `opscrew addon disable`
 * does, from the project whose plan turned each on.
 */
const LEFT_ADDONS = [
  {
    ...GITEA_ADDON,
    project: GITEA_HOST_PROJECT,
    dir: giteaHostDir("root"),
    /** Turned off with its data kept, its folder stays too. */
    keepsDir: false,
    /** What goes of a folder that stays. */
    files: [],
    /** Its networks outside its Compose project. */
    networks: [GITEA_PUBLIC_NETWORK],
  },
  {
    ...HEADSCALE_ADDON,
    project: HEADSCALE_HOST_PROJECT,
    dir: headscaleHostDir("root"),
    keepsDir: true,
    files: ["compose.yaml", "config/config.yaml"],
    networks: [],
  },
] as const;

type LeftAddon = (typeof LEFT_ADDONS)[number];

function addonRuns(facts: HostFacts, addon: LeftAddon): boolean {
  return facts.containers.some((container) => container.project === addon.project);
}

/**
 * The commands that remove a running add-on of {@link LEFT_ADDONS} by hand; its Docker volumes stay.
 * With `keepData` so does what `addon disable` keeps of its folder.
 */
function addonByHand(addon: LeftAddon, keepData: boolean): string[] {
  const { id, project, dir, files, networks } = addon;
  const sites = `${EDGE_DIR}/sites/opscrew-${id}.*`;
  return [
    `\`docker compose -p ${project} down\``,
    ...networks.map((network) => `\`docker network rm -f ${network}\``),
    keepData && addon.keepsDir
      ? `\`rm -f ${[sites, ...files.map((file) => `${dir}/${file}`)].join(" ")}\``
      : `\`rm -rf ${sites} ${dir}\``,
  ];
}

/** Whether `key` (a public key line) can still log in as the deploy user. */
function deployLoginWorks(facts: HostFacts, key: string): boolean {
  const parts = (line: string) => line.trim().split(/\s+/).slice(0, 2).join(" ");
  return facts.deployUser?.keys.some((line) => parts(line) === parts(key)) === true;
}

/**
 * Stops the teardown of `plan`'s app, before any change, while its plan has one of
 * {@link LEFT_ADDONS}: with the app gone no project could turn it off any more, and with the
 * server's last app it holds the edge's network, so the teardown would stop halfway. Once an
 * earlier destroy took the app's deploy key off the server `addon disable` can't log in there: then
 * it goes on and says what stays ({@link addonsLeft}), and only an add-on that still runs beside the
 * server's last app stops it, with the commands that remove it by hand.
 */
async function requireAddonsOff(
  deps: PhaseDeps,
  plan: DeployPlan,
  facts: HostFacts,
  command: string,
): Promise<void> {
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const again = `Then run \`${command}${flags}\` again.`;
  const name = plan.app.name;
  const key = await readTextIfExists(deps.paths.files.deployKeyPub);
  // Without the key here, `addon disable` says what to do about it.
  const canDisable = key === undefined || deployLoginWorks(facts, key);
  const on = canDisable ? LEFT_ADDONS.filter((addon) => addon.on(plan)) : [];
  if (on.length > 0) {
    const them = on.length === 1 ? "it" : "them";
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      `Your server has ${listText(on.map((addon) => addon.label))}, which ${name} turned on and removing ${name} doesn't remove: nothing could turn ${them} off afterwards.`,
      `Turn ${them} off first: ${listText(on.map((addon) => `\`opscrew addon disable ${addon.id}${flags}\``))}. Without \`--delete-data\` that keeps ${listText(on.map((addon) => addon.data))} on the server. ${again}`,
    );
  }
  if (otherApps(plan, facts).length > 0) return;
  const running = LEFT_ADDONS.filter((addon) => addonRuns(facts, addon));
  if (running.length === 0) return;
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    `Your server still runs ${listText(running.map((addon) => addon.label))}, which holds the network of the shared edge that goes with ${name}, and ${name} can't turn it off any more.`,
    `To remove it yourself, its data kept, run as root on the server: ${running.flatMap((addon) => addonByHand(addon, true)).join(" and ")}. ${again}`,
  );
}

/**
 * What stays of {@link LEFT_ADDONS} on the server after the teardown, one sentence each with the
 * commands that remove it. One that runs for another app on the server isn't this app's to name.
 */
function addonsLeft(plan: DeployPlan, facts: HostFacts): string[] {
  return LEFT_ADDONS.flatMap((addon) => {
    const runs = addonRuns(facts, addon);
    const volumes = facts.volumeProjects.includes(addon.project);
    if (runs ? !addon.on(plan) : !volumes) return [];
    const place = `the Docker volumes of the Compose project "${addon.project}"${runs || addon.keepsDir ? ` and the folder ${addon.dir}` : ""}`;
    const commands = [
      ...(runs ? addonByHand(addon, false) : []),
      ...(volumes ? [volumeRm(addon.project)] : []),
      ...(!runs && addon.keepsDir ? [`\`rm -rf ${addon.dir}\``] : []),
    ];
    return [
      `${upperFirst(addon.label)}${runs ? " keeps running on your server, with" : "'s data stays on your server:"} ${addon.data} (${place}). To remove ${runs ? "it with its data" : "that"} yourself when you no longer need it, run as root on the server: ${commands.join(" and ")}.${runs ? " The shared edge (Caddy) forgets its address at the next deploy of an app there." : ""}`,
    ];
  });
}

/**
 * What is deleted with `deleteData`, for the warning shown before the typed confirmation, and what
 * isn't ({@link addonsLeft}).
 */
function dataLoss(plan: DeployPlan, facts: HostFacts): string {
  // Every component's data: the named volumes (Kafka's, Redpanda's, SQLite's, the kept folder's)
  // and the data folders alike, since the teardown removes the app's whole Compose project and
  // folder.
  const lost = serverData({ ...plan, services: servicesOn(plan, APP_SERVER) });
  lost.push(
    `everything the app stored in ${appDirs(plan.app.name).data} and in its Docker volumes`,
  );
  const snapshots = appSnapshots(facts, plan.app.name);
  if (snapshots !== undefined) lost.push(`its snapshots in ${snapshots}`);
  lost.push(...gameDataOf(facts, plan.app.name));
  const game = gameFiles(facts, plan.app.name);
  if (game !== undefined) {
    lost.push(`its game server's files in ${game} with its user ${linuxGsmUser(plan.app.name)}`);
  }
  // Portainer is shared: it goes only with the last app (never a second app's, which isn't).
  if (
    facts.portainer.dataVolume &&
    otherApps(plan, facts).length === 0 &&
    sharesOf(plan) === undefined
  ) {
    lost.push("Portainer's data");
  }
  // The services' data on the user's extra servers, each named with its server.
  const extra = extraOwnData(plan);
  lost.push(...extra);
  const undone =
    snapshots === undefined
      ? "OpsCrew takes no snapshot of your own server"
      : "The app's snapshots go with it";
  return `Removing the app also deletes its data on your ${extra.length === 0 ? "server" : "servers"}: ${listText(lost)}.${offsiteCopiesStay(plan)} ${undone}, so this cannot be undone unless you have your own backup.${
    sharesOf(plan) === undefined
      ? addonsLeft(plan, facts)
          .map((line) => ` ${line}`)
          .join("")
      : ""
  }`;
}

/** `docker volume rm` for every volume of the Compose project `project`. */
function volumeRm(project: string): string {
  return `\`docker volume rm $(docker volume ls -q --filter label=com.docker.compose.project=${project})\``;
}

/**
 * Exactly which data stays on the server after a teardown without `deleteData` (the data
 * directory, the app's Compose volumes, its snapshots, a Docker game's world, backups, config
 * recovery copies and action log, and with the last app Portainer's volumes) and the commands that
 * remove it, or `undefined` when there is none.
 */
function keptData(facts: HostFacts, app: string, last: boolean, mail: boolean): string | undefined {
  const parts: string[] = [];
  const commands: string[] = [];
  if (mail) {
    parts.push(
      `all the mail with mailcow's settings (the folder ${MAILCOW_DIR} and the Docker volumes of the Compose project "${MAILCOW_PROJECT}")`,
    );
    commands.push(volumeRm(MAILCOW_PROJECT), `\`rm -rf ${MAILCOW_DIR}\``);
  }
  const data = appDirs(app).data;
  if ((facts.dirs.find((dir) => dir.path === data)?.entries ?? 0) > 0) {
    parts.push(`the directory ${data}`);
    commands.push(`\`rm -rf ${data}\``);
  }
  if (facts.volumeProjects.includes(app)) {
    parts.push(`the Docker volumes of the Compose project "${app}"`);
    commands.push(volumeRm(app));
  }
  // The snapshots and a Docker game's data are all that the teardown leaves in the app's folder.
  const snapshots = appSnapshots(facts, app);
  const inFolder = [
    ...(snapshots === undefined ? [] : [`the app's snapshots in ${snapshots}`]),
    ...gameDataOf(facts, app),
  ];
  if (inFolder.length > 0) {
    parts.push(...inFolder);
    commands.push(`\`rm -rf ${appDirs(app).app}\``);
  }
  const game = gameFiles(facts, app);
  if (game !== undefined) {
    parts.push(`the game server's files in ${game} and its user ${linuxGsmUser(app)}`);
    commands.push(`\`rm -rf ${game} && userdel ${linuxGsmUser(app)}\``);
  }
  if (last && (facts.portainer.dataVolume || facts.volumeProjects.includes(PORTAINER_PROJECT))) {
    parts.push(
      `Portainer's data (the Docker volumes of the Compose project "${PORTAINER_PROJECT}")`,
    );
    commands.push(volumeRm(PORTAINER_PROJECT));
  }
  if (parts.length === 0) return undefined;
  return `The app's data stays on your server: ${parts.join(", ")}. OpsCrew took no snapshot. To remove it yourself when you no longer need it, run as root on the server: ${commands.join(" and ")}.`;
}

/**
 * Refuses `deleteData` when the app's data is on the server but no teardown would delete it: the
 * app was removed before (`removedBefore`), or nothing of it is left for the teardown to remove
 * (OpsCrew deletes an app's data only together with the app). Says which data stays and how to
 * remove it by hand (`kept`, see {@link keptData}). Nothing has changed when it is thrown.
 */
function dataNotDeletable(name: string, kept: string, removedBefore: boolean): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    removedBefore
      ? `OpsCrew cannot delete the app's data: ${name} was removed from your server before (opscrew/plan.yaml records when), and OpsCrew deletes an app's data only in the teardown that removes the app, so a new \`opscrew destroy\` cannot delete it. Nothing was changed.`
      : `OpsCrew cannot delete the app's data: nothing of ${name} is left on your server for the teardown to remove (no containers, no runtime files), and OpsCrew deletes an app's data only together with the app. Nothing was changed.`,
    {
      hint: `${kept} ${
        removedBefore
          ? "Then run `opscrew destroy --undo-host` without `--delete-data` to undo OpsCrew's host changes."
          : "Then run `opscrew destroy` again without `--delete-data`."
      }`,
    },
  );
}

/** What still exists after the teardown of a server the user owns, in plain English. */
function remainingOnOwnServer(input: {
  plan: DeployPlan;
  github: GitHubTarget;
  secretsRemoved: readonly string[];
  /** What data stays on the server and how to remove it (see {@link keptData}). */
  keptData: string | undefined;
  /** The add-ons' data that stays, or an add-on itself (see {@link addonsLeft}). */
  addons: readonly string[];
  /** The app's bucket at a provider when it stays (see `bucketKept`). */
  keptBucket: string | undefined;
  undone: boolean;
  removedApp: boolean;
  /** The other OpsCrew apps on the server, which stay with what they share. */
  others: readonly string[];
  /** Portainer runs on the server (shared by the apps). */
  portainer: boolean;
  /** Absent when the app goes on elsewhere. */
  files: DeploymentFiles | undefined;
  /** A second app's first app, whose server OpsCrew created: its setup and the edge stay. */
  firstApp?: string;
  /** The own server OpsCrew created, which the teardown deleted with everything on it. */
  vm?: CreatedWords;
}): string[] {
  const { plan, github, others, files, firstApp, vm } = input;
  if (vm !== undefined) {
    return [
      vm.stays,
      ...(input.keptBucket !== undefined ? [input.keptBucket] : []),
      ...(input.removedApp
        ? [
            ...deploySecretsLeft(github, { plan, removed: input.secretsRemoved }),
            ...(plan.mailServer !== undefined
              ? [
                  ...(files === undefined
                    ? []
                    : [
                        `The deployment files in the repository (${files.folder}/): \`${files.provision}\` creates a new ${vm.noun} from them.`,
                      ]),
                ]
              : [
                  ...(releasedByUser(plan) ? [] : [containerImagesLeft(github, plan)]),
                  ...zeroTrustLeft(plan),
                  ...(files === undefined
                    ? []
                    : [
                        `The deployment files in the repository (${files.folder}/${releasedByUser(plan) ? "" : ` and ${plan.cicd.workflowPath}`}). ${deploysAfterDestroy(plan)} until \`${files.provision}\` creates a new ${vm.noun} from these files.`,
                      ]),
                ]),
            `The ${vm.noun}'s address and login in .opscrew/server.json are cleared with it, and the project's SSH deploy key on this computer stays: \`opscrew interview\` asks about a new ${vm.noun} again.`,
          ]
        : []),
    ];
  }
  const items = [
    firstApp !== undefined
      ? sharedServerStays(firstApp)
      : "Your server itself: OpsCrew never deletes, rebuilds or reinstalls it, and took no snapshot. Backups of anything on it are your responsibility.",
  ];
  if (firstApp !== undefined) {
    const apps = [firstApp, ...others].map((app) => `"${app}"`);
    items.push(
      `The server's setup (Docker, the deploy user, SSH and the firewall), the other OpsCrew ${apps.length === 1 ? "app" : "apps"} on it (${listText(apps)}) and what the apps share, the edge: they belong to "${firstApp}", which OpsCrew created the server for.`,
    );
  } else if (others.length > 0) {
    items.push(
      `The other OpsCrew ${others.length === 1 ? "app" : "apps"} on your server (${listText(others.map((app) => `"${app}"`))}) and what the apps share: the edge (Caddy and kamal-proxy)${input.portainer ? " and Portainer, which go" : ", which goes"} with the last app.`,
    );
  }
  if (firstApp === undefined) {
    items.push(
      input.undone
        ? "Docker stays installed on your server, because other software may use it; remove it yourself with apt if you no longer need it."
        : "OpsCrew's host setup on your server (Docker, the deploy user, SSH hardening, the firewall rules, fail2ban and automatic updates). `opscrew destroy --undo-host` reverses OpsCrew's changes and leaves Docker installed.",
    );
  }
  if (input.keptData !== undefined) items.push(input.keptData);
  items.push(...input.addons);
  if (input.keptBucket !== undefined) items.push(input.keptBucket);
  if (!input.removedApp) return items;
  items.push(
    ...deploySecretsLeft(github, { plan, removed: input.secretsRemoved }),
    ...(plan.mailServer !== undefined
      ? [
          ...(files === undefined
            ? []
            : [
                `The deployment files in the repository (${files.folder}/): \`${files.provision}\` sets the mail server up again from them.`,
              ]),
        ]
      : [
          ...(releasedByUser(plan) ? [] : [containerImagesLeft(github, plan)]),
          ...zeroTrustLeft(plan),
          ...(files === undefined
            ? []
            : [
                `The deployment files in the repository (${files.folder}/${releasedByUser(plan) ? "" : ` and ${plan.cicd.workflowPath}`}). ${deploysAfterDestroy(plan)} until \`${files.provision}\` prepares your server again from these files.`,
              ]),
        ]),
    "How OpsCrew reaches your server (.opscrew/server.json) with its confirmed host key, and the project's SSH deploy key on this computer, kept so a new deployment can reuse them.",
  );
  return items;
}

/**
 * `opscrew destroy` for a server the user owns (FR-912). It never deletes, rebuilds, reinstalls or
 * snapshots the server. In order, each step only after the one before succeeded: preconditions →
 * credentials (the recorded SSH login; Cloudflare when the plan uses it; GitHub optional) →
 * connect with the pinned host key and inspect the server read-only (a server of another OpsCrew
 * app stops everything) → the Cloudflare destroy preview and the teardown host plan, both checked
 * before anything changes, shown, and confirmed once with the typed app name → the Cloudflare
 * destroy plan (`iac-apply`, `allowDestroy` + typed app name) → the teardown host plan
 * (`host-apply`, `allowDestroy` + typed app name: the app's containers, runtime files, the tunnel
 * connector, Portainer and its record; the app's data only with `deleteData`). When the Cloudflare
 * plan deletes the tunnel, both are approved first, then the teardown is applied, then OpsCrew
 * waits until Cloudflare reports no active connections for the tunnel (it refuses to delete one
 * that has them) and only then applies the Cloudflare plan → the deploy secrets
 * (tunnel ones included) and OpsCrew's local record of the deployment. A preview environment's
 * previews, recipe, preview key and cleanup go first, with `planAddon("previews", { disable })`
 * (`host-apply`, `allowDestroy` + typed app name), listed in the same confirmation. With `undoHost`, the undo
 * host plan follows as a separate `host-apply` approval; it also runs alone after an earlier
 * destroy. A refusal or failure leaves everything after it untouched; running it again continues.
 */
export async function destroyOwnServer(
  deps: PhaseDeps,
  given: DeployPlan,
  options: DestroyOptions,
): Promise<DestroyResult> {
  let plan = given;
  const services = options.services ?? {};
  const own = services.own ?? {};
  // The address the domain's records point at, read before the teardown forgets it (#187).
  const recordedAddress =
    given.dns.provider === "dnssrv"
      ? (await readServerAddresses(deps.paths)).deployment
      : undefined;
  const name = plan.app.name;
  const deleteData = options.deleteData === true;
  // A second app on a server OpsCrew created for another app: only its own parts go.
  const shares = sharesOf(plan);
  if (shares !== undefined && options.undoHost === true) throw undoRefused(name, shares.app);
  // An own server OpsCrew created (ADR 0029, D15) is deleted with the rest of the teardown.
  const created = shares === undefined ? createdTarget(plan) : undefined;
  const vm = created === undefined ? undefined : createdWords(created, name);
  let undoHost = options.undoHost === true;
  if (vm !== undefined && undoHost) {
    // Its host setup goes with it: there is nothing on it to undo.
    deps.reporter.info(
      vm.released
        ? `\`--undo-host\` has nothing to undo: OpsCrew releases ${vm.it} with the teardown, with OpsCrew's changes on it, and cancelling it at ${vm.on} deletes them with it.`
        : `\`--undo-host\` has nothing to undo: the ${vm.noun} OpsCrew created goes with the teardown, with OpsCrew's changes on it.`,
    );
    undoHost = false;
  }
  // What the user runs again after a stop, in the findings and the hints of the host adapter.
  const command = undoHost ? `${COMMAND} --undo-host` : COMMAND;
  // The servers autoscaling made (feature 100) go on their own, with an approval of their own.
  const poolRemoval: PoolRemovalInput = {
    ...destroyCommands(given, (await planWhere(deps.paths.root, plan)).flag, options),
    plan: given,
    what: "everything",
    phase: "provision",
    services,
  };
  const stateHere = await hasState(deps.paths);
  // A finished teardown records `destroyedAt`; an interrupted one does not, so it continues.
  const removeApp = hasDeployment(plan) || (stateHere && plan.deployment.destroyedAt === undefined);
  if (!removeApp && !undoHost) {
    // Only what a stopped provision left in OpsCrew's shared Cloudflare rules, when any.
    const pool = await removePoolOnly(deps, plan, {
      ...poolRemoval,
      services,
      appDeleted: plan.deployment.destroyedAt !== undefined && vm?.released === false,
      planOnly: options.planOnly,
    });
    const removed = await removeSharedOnly(deps, plan, services, options.planOnly);
    if (removed !== undefined) return removed;
    if (pool !== undefined) return pool;
    throw nothingDeployed(plan);
  }
  // An extra server its provider's connector removes is cancelled through `services.servers`.
  // A created server's firewall goes after the plan that deletes it (`removeFirewalls`).
  const scope = {
    ...teardownScope(deps, plan, "own", options.planOnly),
    servers: services.servers,
    adoption: services.adoption,
    firewalls: services.firewalls,
  };
  // The extra servers OpsCrew created are in the same root module: deleted with the rest, each
  // after its own typed name, with Hetzner's delete protection lifted first.
  const extras = extraCloudServers(given);
  const vars = extraProtectionVars(given);
  const extra = {
    servers: [
      ...(vm !== undefined ? [CREATED_MODULE] : []),
      ...extras.map((server) => server.module),
    ],
    ...(Object.keys(vars).length > 0 ? { vars } : {}),
  };
  // 1. Preconditions: the state of the cloud resources (Cloudflare's and the extra servers OpsCrew
  // created, when the plan has any) and the infrastructure code that matches it. Without the state
  // OpsCrew cannot remove the DNS records, the tunnel or those servers, so it changes nothing, not
  // even on the server.
  const managesCloudResources =
    plan.dns.provider === "cloudflare" || usesTunnel(plan) || extras.length > 0 || vm !== undefined;
  if (removeApp && managesCloudResources && !stateHere)
    throw await teardownStateNotHere(deps.paths.root, plan);
  if (removeApp && stateHere) {
    await requireInfraCode(
      deps,
      plan,
      `the removal of the app's ${extras.length > 0 ? "cloud" : "Cloudflare"} resources`,
    );
  }
  // 1b. A created server the state no longer holds was deleted by an earlier run that stopped
  // after it: nothing reaches it again, and the teardown finishes what is left.
  const early =
    vm !== undefined && removeApp && stateHere ? await setupEngine(deps, plan, options) : undefined;
  const gone = early !== undefined && !(await stateHoldsServer(deps, early));
  /** Nothing on it can be read or removed. */
  const unread = gone || options.serverOff !== undefined;
  const cloudflareWhat = usesTunnel(given)
    ? "Cloudflare Tunnel, its DNS records and Access"
    : "DNS records on Cloudflare";
  // What stays of the server: a second app's is the first app's; a created one goes.
  const stays = vm?.stays ?? (shares === undefined ? SERVER_STAYS : sharedServerStays(shares.app));
  const onCloudflare = plan.dns.provider === "cloudflare" || usesTunnel(given);
  const serverWhat =
    vm === undefined || gone
      ? cloudflareWhat
      : `${vm.noun} ${name}${onCloudflare ? ` and its ${cloudflareWhat}` : ""}`;
  const words: CloudflareRemovalWords = {
    what:
      extras.length === 0
        ? serverWhat
        : `${serverWhat} and the ${extras.length === 1 ? "server" : "servers"} ${listText(extras.map((server) => server.resource))}`,
    place: "your server",
    tunnelAfter: TUNNEL_AFTER_SERVER,
    stays,
    ...(vm !== undefined ? { server: createdServerWords(vm, gone) } : {}),
  };

  // 2. Credentials: the extra servers' providers too, whose servers the teardown deletes
  const cloudflare = removeApp && stateHere && plan.dns.provider === "cloudflare";
  const clouds = removeApp && stateHere ? extraCloudProviders(given) : [];
  const access = [
    ...clouds.map((cloud) => `your ${providerProfile(cloud).displayName} access`),
    ...(cloudflare ? ["your Cloudflare access"] : []),
    ...(onGitHub(plan) ? ["GitHub access"] : []),
  ];
  deps.reporter.step(
    unread
      ? `Checking ${access.length === 0 ? "what this computer recorded" : listText(access)}`
      : `Checking the login to your server${clouds.map((cloud) => `, your ${providerProfile(cloud).displayName} access`).join("")}${cloudflare ? ", your Cloudflare access" : ""}${removeApp && onGitHub(plan) ? " and GitHub access" : ""}`,
  );
  if (!unread) await checkProvider(deps, "own", services);
  for (const cloud of clouds) await checkProvider(deps, cloud, services);
  if (cloudflare) await checkCloudflare(deps, plan, services);
  const github: GitHubTarget = removeApp ? await resolveGitHub(deps, plan, services) : {};
  // The host plans never touch a runner another repository registered on the server. Without a
  // GitHub remote named origin the repository is unknown: they leave every runner, and say so.
  const repository = await project(deps);
  const runnerRepo = lazyRepository(deps, services);
  // The server's runner, which GitHub does not delete while it runs a job: checked before anything
  // changes.
  if (
    removeApp &&
    plan.environment?.runner === "server" &&
    repository.repositoryUrl !== undefined
  ) {
    await requireIdleRunners(await runnerRepo(), plan, command);
  }

  // 2a. An add-on no teardown removes stops the run before its first change, which with public SSH
  // closed comes before the server is inspected below.
  const addonsStay =
    removeApp && !unread && vm === undefined && shares === undefined && options.moved !== true;

  // 2b. With public SSH closed, it opens again first on the user's servers (each with a host plan
  // of its own, reached over the private network): their networks go with the teardown, and with
  // them the SSH rule on the network's interface.
  const lost = (error: unknown) =>
    options.planOnly === true
      ? Promise.reject(error)
      : deletePoolOfLostServer(deps, poolRemoval, error);
  if (addonsStay && plan.network?.publicSsh === false) {
    const look = async () => {
      const { remote } = await serverShell(deps, plan, APP_SERVER, services);
      return hostAdapter(services).inspect(remote);
    };
    await requireAddonsOff(deps, plan, await look().catch(lost), command);
  }
  plan = await reopenPublicSsh(
    deps,
    plan,
    [...(unread ? [] : [APP_SERVER]), ...extraOwnServers(plan)],
    services,
  ).catch(lost);

  // 3. Connect (pinned host key) and inspect (read-only); never another app's server. A second
  // app logs in with its own deploy key and reads the records as root through Docker: the first
  // app's folder isn't needed.
  const adapter = shares === undefined ? undefined : secondAppAdapter(own.host);
  const inspected = unread
    ? undefined
    : adapter === undefined
      ? await connectAndInspectOwnServer(deps, {
          hostKey: options.hostKey,
          services: own,
          phase: "provision",
          detail: "destroy",
        }).catch(lost)
      : await connectSecondApp(deps, plan, {
          services: { ...own, host: adapter },
          phase: "provision",
          detail: "destroy",
        });
  const session = inspected?.session;
  const host: OwnHost | undefined =
    session === undefined
      ? undefined
      : {
          session,
          apply: (remote, hostPlan, applyOptions) =>
            (adapter ?? boundHostAdapter(own.host)).apply(remote, hostPlan, applyOptions),
          verifyLogin:
            own.verifyLogin ??
            ownServerLoginCheck(deps, session, {
              deployKeyFile: deps.paths.files.deployKey,
              ...(own.homeDir !== undefined ? { homeDir: own.homeDir } : {}),
            }),
          repository: runnerRepo,
        };
  const facts = inspected?.facts;
  if (facts !== undefined) {
    requireOwnApp(plan, deps.paths.projectId, facts);
    if (addonsStay) await requireAddonsOff(deps, plan, facts, command);
  }
  // What a host plan leaves on the server, and why (a step that keeps it), said once each.
  const noted = new Set<string>();
  const noteKept = (hostPlan: HostPlan | undefined) => {
    for (const item of hostPlan?.steps ?? []) {
      if (item.params.keep !== true || item.reason === undefined || noted.has(item.reason))
        continue;
      // A server that goes with the teardown takes its settings with it.
      if (isTuningStep(item) && vm !== undefined) continue;
      noted.add(item.reason);
      const next = !isTuningStep(item)
        ? ""
        : shares === undefined
          ? " To put the settings back too, update OpsCrew and run `opscrew destroy --undo-host` once no other OpsCrew app is on the server."
          : ` ${tuningByHand(plan.app.name)}`;
      deps.reporter.warn(`${item.reason}${next}`);
    }
  };

  // 4. What the teardown removes: checked before anything changes, shown, confirmed once
  let iac: (DeletionSession & { provider: "own" }) | undefined;
  let resources: ResourceChange[] = [];
  let confirmed: ReadonlySet<string> = new Set();
  let engineSetup: ProjectEngine | undefined;
  /** The extra servers OpsCrew created that the teardown deletes, each with or without a snapshot. */
  let snapshots: ServerSnapshot[] = [];
  /** Their snapshots taken earlier, read once now (a provider may not answer once they are gone). */
  let earlier: EarlierSnapshots = {};
  let effectiveWords = words;
  if (removeApp && stateHere) {
    const setup = early ?? (await setupEngine(deps, plan, options));
    const dir = join(deps.paths.root, plan.infra.dir);
    // The server's address reaches the engine only as TF_VAR_* (FR-902).
    await ownEngineEnv(
      deps,
      { target: ownTarget(plan) },
      setup.env,
      () => setup.engine.output(dir, { env: setup.env }).catch(() => undefined),
      { destroying: true },
    );
    iac = deletionSession(scope, { ...setup, dir });
    const preview = await previewCloudflareRemoval(iac, words, {
      ...extra,
      extraModules: (changes) =>
        droppedExtraServers(plan, { changes }).map((server) => server.module),
    });
    ({ resources, confirmed } = preview);
    snapshots = serverSnapshots(
      plan,
      { changes: resources, planJson: preview.planJson },
      options.snapshot,
    );
    // Check credentials for any dropped extra server's provider not already checked above.
    const dropped = droppedSnapshots(given, snapshots);
    const checkedProviders = new Set(clouds);
    for (const cloud of new Set(dropped.map((s) => s.provider))) {
      if (!checkedProviders.has(cloud)) await checkProvider(deps, cloud, services);
    }
    if (dropped.length > 0) {
      const allResources = [
        ...extras.map((server) => server.resource),
        ...dropped.map((s) => s.name ?? cloudServerName(given, s.server)),
      ];
      const serverPhrase = `the ${allResources.length === 1 ? "server" : "servers"} ${listText(allResources)}`;
      effectiveWords = {
        ...words,
        what: onCloudflare || vm !== undefined ? `${serverWhat} and ${serverPhrase}` : serverPhrase,
      };
    }
    earlier = await readEarlierSnapshots(iac, snapshots, services);
    engineSetup = setup;
  }
  // The extra servers the teardown deletes whose provider cancels them instead (FR-2609).
  const cancelling = cancelledServers(snapshots);
  // Without its record (deleted on the server) the plan names the app (T931).
  const appTeardown =
    removeApp && facts !== undefined
      ? planTeardown(
          facts,
          {
            deleteData,
            app: name,
            projectId: deps.paths.projectId,
            ...repository,
            ...(plan.mailServer === undefined ? {} : { mailServer: true as const }),
            // A second app is never the last one, and removes only its own key lines.
            ...(shares === undefined
              ? {}
              : {
                  shares: true as const,
                  image: IMAGES.busybox.ref,
                  deployKey: await readDeployPublicKey(
                    deps,
                    `cannot remove ${name} from the server`,
                  ),
                  firstApp: shares.app,
                }),
          },
          command,
        )
      : undefined;
  const teardown =
    appTeardown === undefined || session === undefined
      ? appTeardown
      : await withSignedReleasesRemoved(plan, appTeardown, session.remote);
  if (teardown !== undefined) {
    requireNoHostBlockers(teardown, `remove ${name} from your server`, command);
  }
  noteKept(teardown);
  const hostSteps = (teardown?.steps ?? []).filter((step) => step.state === "change");
  // A preview environment: its previews with their data, the recipe, the preview key and the
  // cleanup go first, in a destroying host plan of their own (planned now, from the facts).
  const previews =
    removeApp && facts !== undefined && plan.environment?.previews !== undefined
      ? planAddon("previews", {
          app: name,
          runAs: "root",
          facts,
          ...(github.owner !== undefined && github.repo !== undefined
            ? { repository: `${github.owner}/${github.repo}` }
            : {}),
          disable: {},
        })
      : undefined;
  const previewSteps = (previews?.steps ?? []).filter((step) => step.state === "change");
  // The teardown deletes the app's data (with `deleteData`) in its step that removes the app, and
  // the game server's files in the step that removes the game server.
  const deletesData =
    deleteData &&
    (teardown?.steps ?? []).some(
      (step) =>
        step.state === "change" &&
        (step.id === "app-dirs" ||
          ((step.id === "linuxgsm" || step.id === "mailcow-install") &&
            step.params.purgeData === true)),
    );
  const others = facts === undefined ? [] : otherApps(plan, facts);
  // Read before the teardown forgets the first app: what its plan still limits after it (108).
  const siteLeft =
    removeApp && shares !== undefined && facts !== undefined
      ? await removedSiteLines(deps, plan, facts, await readShares(deps.paths))
      : [];
  const kept =
    facts === undefined
      ? undefined
      : keptData(facts, name, others.length === 0 && shares === undefined, hasMail(plan, facts));
  // A second app's server is its first app's, and so are its add-ons.
  const addons = facts === undefined || shares !== undefined ? [] : addonsLeft(plan, facts);
  const hasData = facts !== undefined && (hasAppData(facts, name) || hasMail(plan, facts));
  if (vm === undefined && deleteData && kept !== undefined) {
    // Never a `--delete-data` that silently keeps the data (Constitution IX).
    if (!removeApp) throw dataNotDeletable(name, kept, true);
    if (hasData && !deletesData) throw dataNotDeletable(name, kept, false);
  } else if (deleteData && !removeApp) {
    deps.reporter.info(
      "None of the app's data is left on your server, so `--delete-data` has nothing to delete.",
    );
  }
  // A created server's data goes with it, whatever `--delete-data` says.
  const dataWarning =
    vm !== undefined
      ? gone
        ? deleteData === true
          ? extraDataLoss(plan)
          : undefined
        : createdDataLoss(plan, vm, deleteData === true)
      : deleteData && facts !== undefined && hasData
        ? dataLoss(plan, facts)
        : deleteData && removeApp
          ? extraDataLoss(plan)
          : undefined;
  /** The created server's resources the teardown deletes (none for any other server). */
  const vmChanges =
    vm === undefined ? [] : resources.filter((change) => change.address.startsWith(CREATED_MODULE));
  const snapshotsHere = facts === undefined ? undefined : appSnapshots(facts, name);
  const gameHere = facts === undefined ? undefined : gameFiles(facts, name);
  // What stays besides the data folder and the volumes, said after them: ", and X" or ", X, and Y".
  const keptParts = [
    ...(snapshotsHere === undefined ? [] : [`its snapshots in ${snapshotsHere}`]),
    ...(facts === undefined ? [] : gameDataOf(facts, name)),
    ...(gameHere === undefined ? [] : [`its game server's files in ${gameHere}`]),
    ...(facts !== undefined && hasMail(plan, facts)
      ? [`all the mail with mailcow's settings in ${MAILCOW_DIR}`]
      : []),
  ];
  const keptSnapshots = keptParts
    .map((part, i) => `, ${i === keptParts.length - 1 ? "and " : ""}${part}`)
    .join("");
  // This app's hostnames in OpsCrew's shared Cloudflare rules: removed after the rest.
  const shared = removeApp ? await planSharedRemoval(deps, plan, services) : undefined;
  const cloudflarePlan = removalDetails(shared);
  const mailDns = removeApp
    ? await planMailDnsRemoval(
        deps,
        plan,
        services,
        (await readServerAddresses(deps.paths)).deployment,
      )
    : undefined;
  const mailDnsText = mailDnsRemovalText(mailDns);
  // The environment's entry in the Cloudflare uptime Worker likewise, where the check's pause runs.
  const uptime = removeApp
    ? await planUptimeTeardown(deps, plan, { services, github, command: COMMAND })
    : undefined;
  let bucket: BucketDeletion | undefined;
  if (removeApp) {
    const removed = [...previewSteps, ...hostSteps].map((step) => step.title);
    deps.reporter.info(
      teardownSummary({
        resources: resources.filter((change) => !vmChanges.includes(change)),
        removed,
        words,
        ...(vm !== undefined && vmChanges.length > 0
          ? {
              notes: [`Then it ${vm.fate}:`, ...describeChanges(vmChanges)],
            }
          : {}),
      }),
    );
    if (cloudflarePlan !== undefined) deps.reporter.info(cloudflarePlan);
    if (mailDnsText !== undefined) deps.reporter.info(mailDnsText);
    if (dataWarning !== undefined) deps.reporter.warn(dataWarning);
    else if (vm === undefined && hasData) {
      // `--delete-data` works only while the teardown still removes the app; after that OpsCrew
      // deletes no data of it.
      const canDelete =
        plan.deployment.destroyedAt === undefined &&
        (teardown?.steps ?? []).some((step) => step.id === "app-dirs");
      const kept = `The app's data on your server (${appDirs(name).data} and its Docker volumes${keptSnapshots}) is kept.`;
      deps.reporter.info(
        canDelete
          ? `${kept} To delete the data as well, cancel now and run \`opscrew destroy --delete-data\`.`
          : kept,
      );
    }
    // With --delete-data, the app's bucket too (its own root and plan), planned last before the
    // confirmation, so nothing else can stop the run with it left behind.
    if (deleteData && engineSetup !== undefined) {
      bucket = await planBucketDeletion(scope, plan, engineSetup);
    }
    const keptBucket = deleteData ? undefined : providerBucket(plan);
    if (bucket !== undefined) deps.reporter.warn(bucketDeletionWarning(bucket));
    else if (keptBucket !== undefined) deps.reporter.info(bucketStays(keptBucket));
    for (const note of checkPauseNote(plan, uptime)) deps.reporter.info(note);
    const { recordedSizes, offsiteCopyDates } = await readStorageRemovalContext(
      deps,
      plan,
      services,
    );
    const servers = serverLines(plan, snapshots, {
      changes: resources,
      offsiteCopyDates,
      recordedSizes,
    });
    // The extra servers a provider cancels: billed to the end of their term (said before the names).
    if (cancelling.length > 0) deps.reporter.warn(cancelNotes(cancelling, name).join("\n"));
    const withData = snapshots.filter(
      (s) => s.inState && !snapshotsOutlive(s.provider) && s.data.serverData,
    );
    // The created server: OpsCrew's own snapshot, off the server, is offered first; its
    // provider's snapshots go with it. A server OpsCrew adopted is released with its disk.
    if (created !== undefined && vm?.released !== true && vmChanges.length > 0) {
      withData.unshift({
        server: APP_SERVER,
        provider: created.provider,
        module: CREATED_MODULE,
        inState: true,
        ids: [],
        data: { serverData: true, backups: false },
        wanted: false,
      });
    }
    if (withData.length > 0) {
      const { flag } = await planWhere(deps.paths.root, plan);
      deps.reporter.info(dataSnapshotOffer(plan, withData, flag));
    }
    if (servers.length > 0) deps.reporter.info(["The app's servers:", ...servers].join("\n"));
    const onDemand = removeApp ? await createdServersLine(deps, plan) : undefined;
    if (onDemand !== undefined) deps.reporter.info(onDemand);
    for (const line of earlierSnapshotsLines(name, snapshots, earlier)) deps.reporter.info(line);
    const confirmation = {
      name,
      confirmPrompt: destroyConfirmPrompt(
        name,
        "own",
        vm === undefined
          ? undefined
          : {
              noun: vm.noun,
              gone,
              released: vm.released,
              ...(vm.confirmByEmail ? { confirmByEmail: true } : {}),
            },
      ),
      provider: "own" as const,
      deleteProtection: false,
      resources: [...resources, ...(bucket?.summary.changes ?? [])],
      snapshot: false,
      ...(dataWarning !== undefined ? { dataWarning } : {}),
      hostSteps: removed,
      ...(cloudflarePlan !== undefined ? { cloudflarePlan } : {}),
      ...(servers.length > 0 ? { servers } : {}),
    };
    // The app's name, then each extra cloud server's own name (including any dropped from plan.yaml still in state).
    const pool =
      options.planOnly === true && removeApp
        ? await previewCreatedServers(deps, {
            ...poolRemoval,
            plan,
            appDeleted: gone && vm?.released === false,
          })
        : undefined;
    await confirmDeletion(
      scope,
      pool === undefined
        ? confirmation
        : { ...confirmation, pool: { script: poolScriptLine(poolRemoval, pool) } },
      options.confirm,
    )
      .then(() => confirmExtraServers(scope, plan, confirmation, options.confirm, snapshots))
      .catch(async (error: unknown) => {
        if (bucket !== undefined) await discardBucketDeletion(bucket);
        throw error;
      });
  }

  // 4a. The environment's runner comes off its runner machine (`runner: host`) and any other
  // machine that has it, first and alone, with its own approval; a machine it cannot reach stops
  // the run before anything is deleted.
  const machines = removeApp
    ? await removeMachineRunners(deps, {
        plan,
        services,
        phase: "provision",
        command: `${COMMAND}${(await planWhere(deps.paths.root, plan)).flag}`,
      }).catch(async (error: unknown) => {
        if (bucket !== undefined) await discardBucketDeletion(bucket);
        throw error;
      })
    : [];
  // The servers autoscaling made, while `app` can still delete them: if any is left, nothing else
  // is deleted.
  const poolApprovals = removeApp
    ? await removeCreatedServers(deps, {
        ...poolRemoval,
        plan,
        appDeleted: gone && vm?.released === false,
        appGoesNext: !gone && vm?.released === false,
      }).catch(async (error: unknown) => {
        if (bucket !== undefined) await discardBucketDeletion(bucket);
        throw error;
      })
    : [];
  // An earlier run deleted the server and its runner with it: only the registration can be left.
  if (
    removeApp &&
    gone &&
    plan.environment?.runner === "server" &&
    repository.repositoryUrl !== undefined
  ) {
    const address = (await readServerAddresses(deps.paths)).own?.host;
    if (address !== undefined) {
      const name = serverRunnerName(plan, address);
      try {
        await deleteRegistrations(deps, await runnerRepo(), plan, {
          phase: "provision",
          name,
          command,
        });
      } catch (error) {
        // The runner itself is gone: its listing is no reason to stop the rest of the removal.
        if (!(error instanceof OpsCrewError)) throw error;
        deps.reporter.warn(
          `${error.message} If the repository's runner settings still list ${name}, delete it there: its server is gone.`,
        );
      }
    }
  }
  // Another environment's monitoring server this one sends to: left over its owner's login,
  // while nothing is deleted yet.
  const monitoringApprovals = removeApp
    ? await leaveSharedMonitoring(deps, plan, services).catch(async (error: unknown) => {
        if (bucket !== undefined) await discardBucketDeletion(bucket);
        throw error;
      })
    : [];

  // 4b. The app's bucket: R2's first, since Cloudflare refuses a bucket that holds files and then
  // nothing else is deleted yet; any other after the app (at the end of the block below).
  let bucketDeleted: BucketDeleted | undefined;
  if (bucket?.bucket.provider === "r2") bucketDeleted = await deleteBucket(bucket);

  // 5–6. The Cloudflare resources (DNS records, tunnel, Access) and the app on the server (teardown
  // host plan). Both are approved before anything changes. Cloudflare first, unless its plan
  // deletes the tunnel: Cloudflare refuses that while the connector on the server still runs, so
  // then the server goes first and the Cloudflare plan follows once the tunnel has no connections.
  let destroyed: ResourceChange[] = [];
  let removal: CloudflareRemoval | undefined;
  // When the cancelled extra servers' contracts end, read back after the apply.
  const cancelled: string[] = [];
  /**
   * Applies the approved removal: the extra servers in it that their provider cancels are shut
   * down first, and their end dates read back after.
   */
  const applyRemoval = async (session: DeletionSession, approved: CloudflareRemoval) => {
    const inPlan = cancelledIn(cancelling, approved.summary.changes);
    await shutDown(session, inPlan, services);
    // A failed apply: a provider may have refused the cancel (where to cancel by hand), or its
    // connector cancelled them already; either way they are off.
    const deleted = await applyCloudflareRemoval(
      session,
      approved,
      services.sleep,
      inPlan.length > 0 ? cancelFailedHint(inPlan, name, command) : undefined,
    );
    const lines = await cancelDates(session, inPlan, services);
    for (const line of lines) deps.reporter.info(line);
    cancelled.push(...lines);
    return deleted;
  };
  const hostPlans: { teardown?: string; undo?: string } = {};
  let teardownApproval: ApprovalRecord | undefined;
  let previewsApproval: ApprovalRecord | undefined;
  let protectionApproval: ApprovalRecord | undefined;
  let extraApprovals: ApprovalRecord[] = [];
  /** The servers whose delete protection this run lifted, said in every stop before they go. */
  let lifted: string[] = [];
  let snapshotIds: Record<string, string | undefined> = {};
  let mailDnsApproval: ApprovalRecord | undefined;
  try {
    // A mail server's own records first: they lead to the server.
    mailDnsApproval = await removeMailDns(deps, mailDns, command);
    if (previews !== undefined && previewSteps.length > 0 && host !== undefined) {
      const result = await applyHostPlanApproved(deps, host, previews, {
        deployPlan: plan,
        name,
        command,
        title: `Remove the previews of ${name} from your server with their data`,
        intro: previewsRemovalIntro(name, vm?.stays),
        refused: `The removal of the previews of ${name} was not approved, so nothing on your server was changed.`,
      });
      previewsApproval = result.approval;
      deps.reporter.success(`Removed the previews of ${name} from your server.`);
    }
    // The extra servers' snapshots (their own records), before anything is deleted.
    if (iac !== undefined && snapshots.length > 0) {
      snapshotIds = await snapshotServers(iac, snapshots, {
        choice: options.snapshot ?? "auto",
        ...(services.servers ? { servers: services.servers } : {}),
        ...(services.sleep ? { sleep: services.sleep } : {}),
        ...(services.now ? { now: services.now } : {}),
      });
    }
    // The extra Hetzner servers' delete protection, lifted with a plan of its own first (only for
    // dropped servers whose `<name>_delete_protection` variable is still declared in variables.tf).
    const declaredProtected =
      iac === undefined ? [] : await declaredExtraProtectedServers(iac.dir, given, snapshots);
    const allProtectionVars =
      iac === undefined ? {} : await declaredExtraProtectionVars(iac.dir, given, snapshots);
    if (iac !== undefined && Object.keys(allProtectionVars).length > 0) {
      const names = declaredProtected.map((server) => server.resource);
      const protection = await liftProtection(iac, {
        vars: allProtectionVars,
        names,
        serverInState: deletesProtectedServer(resources),
        mismatchHint: DRIFT_THEN_DESTROY,
      });
      protectionApproval = protection.approval;
      if (protection.off) lifted = names;
    }
    const removalExtra = {
      servers: [
        ...new Set([
          ...extra.servers,
          ...snapshots.filter((s) => s.server !== APP_SERVER && s.inState).map((s) => s.module),
        ]),
      ],
      ...(Object.keys(allProtectionVars).length > 0 ? { vars: allProtectionVars } : {}),
    };
    if (iac !== undefined && resources.length > 0) {
      removal = await approveCloudflareRemoval(iac, {
        ...removalExtra,
        confirmed,
        appChanges: hostSteps.length > 0,
        words: effectiveWords,
        // The check's pause is said in the typed confirmation it goes under (the host plan's when
        // there is one).
        notes: removeApp && hostSteps.length === 0 ? checkPauseNote(plan, uptime) : [],
        // The extra servers this plan cancels: shut down first, billed to the end of their term.
        // Then the snapshots taken earlier that stay.
        planNotes: (changes) => {
          const inPlan = cancelledIn(cancelling, changes);
          return [
            ...shutdownLines(inPlan, name),
            ...cancelNotes(inPlan, name),
            ...earlierSnapshotsLines(name, snapshots, earlier, snapshotIds),
          ];
        },
      });
    }
    // The plan goes after the app when it deletes the tunnel or the server the app runs on.
    const removalLast = removal !== undefined && (removal.tunnel || vm !== undefined);
    if (iac !== undefined && removal !== undefined && !removalLast) {
      destroyed = await applyRemoval(iac, removal);
    }
    if (teardown !== undefined && hostSteps.length > 0 && host !== undefined) {
      /** True for a second app when its teardown removed its deploy key's line (`applied`). */
      const removedKey = (applied: readonly string[]) =>
        shares !== undefined && applied.includes("deploy-key");
      const serverFirst = removalLast;
      const already = serverFirst
        ? vm !== undefined
          ? " and nothing was deleted"
          : " and nothing in Cloudflare was deleted"
        : destroyed.length > 0
          ? ". The app's Cloudflare resources are deleted already"
          : "";
      const afterFailure = serverFirst
        ? vm !== undefined
          ? `Nothing was deleted yet (the ${vm.noun} is ${vm.released ? "released" : "deleted"} only after the app is off it). Run \`opscrew destroy\` again to finish.`
          : "Nothing in Cloudflare was deleted yet (the tunnel goes only after the app is off your server). Run `opscrew destroy` again to finish."
        : destroyed.length > 0
          ? "The app's Cloudflare resources are deleted already; the app is still on your server. Run `opscrew destroy` again to finish."
          : undefined;
      if (facts !== undefined) await noteNamesOfTeardown(deps, facts, plan);
      const result = await applyHostPlanApproved(deps, host, teardown, {
        deployPlan: plan,
        name,
        command,
        title: `Remove ${name} from your server (${plural(hostSteps.length, "change")})`,
        intro: [
          vm !== undefined
            ? `This removes ${name} from the ${vm.noun} first, so that it stops cleanly; the approved plan then ${vm.fate}.`
            : deleteData
              ? `This removes ${name} from your server, including its data.`
              : `This removes ${name} from your server; its data in ${appDirs(name).data} and its Docker volumes${keptSnapshots}${keptSnapshots === "" ? "" : ","} stay.`,
          ...(dataWarning !== undefined ? [dataWarning] : []),
          ...(deleteData ? destroyDataEncryptionLines(plan) : []),
          ...(serverFirst && vm === undefined
            ? [
                `${TUNNEL_AFTER_SERVER} so this goes first; the approved Cloudflare plan follows once Cloudflare reports no active connections for the tunnel.`,
              ]
            : []),
          ...checkPauseNote(plan, uptime),
          stays,
        ],
        refused: `The removal of ${name} from your server was not approved, so nothing on your server was changed${already}.`,
        ...(afterFailure !== undefined ? { afterFailure } : {}),
      }).catch(async (error: unknown) => {
        // Stopped after the app's key line went: the next login is the first app's again.
        if (removedKey(error instanceof HostApplyError ? error.applied : [])) {
          await forgetJoined(deps.paths);
        }
        throw error;
      });
      // A second app's key line is off the server: its next login is the first app's again.
      if (removedKey(result.steps)) await forgetJoined(deps.paths);
      if (facts !== undefined) await noteNamesOfTeardown(deps, facts, plan);
      hostPlans.teardown = result.hash;
      teardownApproval = result.approval;
      deps.reporter.success(
        `Removed ${name} from your server (${plural(result.steps.length, "change")}).`,
      );
    }
    if (iac !== undefined && removal !== undefined && removalLast) {
      destroyed = await applyRemoval(iac, removal);
    }
    // The user's own extra servers: OpsCrew's part removed from each, after the app.
    if (removeApp) {
      extraApprovals = await removeExtraOwnServers(deps, plan, { deleteData, services });
    }
    if (bucket !== undefined && bucket.bucket.provider !== "r2") {
      bucketDeleted = await deleteBucket(bucket, {
        ...(services.sleep ? { sleep: services.sleep } : {}),
      });
    }
  } catch (error) {
    const stopped =
      lifted.length > 0 && destroyed.length === 0 ? stillUnprotected(error, lifted) : error;
    throw mailDnsApproval !== undefined && teardownApproval === undefined
      ? withoutMailDns(deps, stopped)
      : stopped;
  } finally {
    // Never left behind for a later apply (applyCloudflareRemoval deletes it, too).
    if (removal !== undefined) await discardPlan(removal.summary);
    if (bucket !== undefined) await discardBucketDeletion(bucket);
  }

  // 6a. At home: the records the address updater kept, once the teardown removed it from the
  // server, through their own plan approved by its hash with the app's name typed.
  if (removeApp) await deleteHomeRecords(deps, plan, command, facts);

  // 6b. This app's hostnames leave OpsCrew's shared Cloudflare rules (`cloudflare-apply`)
  const sharedApproval = await applySharedRemoval(deps, plan, shared);

  // 7. Deploy secrets (tunnel ones included) and OpsCrew's record of the deployment
  let secretsRemoved: string[] = [];
  let current = plan;
  let poolStopped: OpsCrewError | undefined;
  /** At home: the outside check's workflow, while no pull request removes it. */
  let homeLeft: string[] = [];
  if (removeApp) {
    await pauseCheckForTeardown(deps, github, plan, teardownApproval ?? removal?.approval, uptime);
    secretsRemoved = await removeDeploySecrets(deps, github, {
      plan,
      done:
        options.serverOff !== undefined
          ? "What the app had outside your server is removed."
          : "The app is removed from your server and Cloudflare.",
      reach: "your server",
    });
    if (plan.deployment.signedReleases !== undefined) {
      await removeReadKeys(deps, plan, { phase: "provision", services }, { last: true });
    }
    // The address DNS pointed at goes; the login and the confirmed host key stay (the server stays).
    // The extra servers OpsCrew deleted are forgotten.
    await forgetExtraCloudServers(deps, plan, snapshots);
    if (vm?.released === false) {
      const settled = await settleEmptiedPool(deps, { ...poolRemoval, plan });
      poolApprovals.push(...settled.approvals);
      poolStopped = settled.stopped;
    }
    const approvals = [
      ...machines.map((outcome) => outcome.approval),
      ...poolApprovals,
      ...monitoringApprovals,
      mailDnsApproval,
      bucketDeleted?.approval,
      protectionApproval,
      removal?.approval,
      previewsApproval,
      teardownApproval,
      ...extraApprovals,
      sharedApproval,
    ];
    current = await recordTeardown(deps, plan, approvals, {
      summary:
        vm === undefined
          ? options.serverOff !== undefined
            ? "app given up on your server, which gave no answer"
            : "app removed from your server"
          : vm.released
            ? `app removed and its ${vm.noun} released`
            : `app and its ${vm.noun} removed`,
      forgetAddress: true,
    });
    // With its mail deleted, the mail server's passwords open nothing any more.
    if (plan.mailServer !== undefined && (vm !== undefined || deletesData)) {
      await removeMailcowSecrets(deps.paths);
    }
    if (vm !== undefined) {
      // The server is gone: its login and the interview's answers about it go too.
      await recordOwnServer(deps.paths, undefined);
      await recordCreatedServer(deps.paths, undefined);
      await recordAdoptedServer(deps.paths, undefined);
    }
    await deps.audit.append({
      kind: "phase",
      actor: "opscrew",
      action: "destroy",
      phase: "provision",
      target: name,
      detail:
        vm === undefined && options.serverOff !== undefined
          ? `app given up: nothing on the server was read or changed, ${plural(destroyed.length, "Cloudflare resource")} deleted, ${plural(secretsRemoved.length, "deploy secret")} removed`
          : vm === undefined
            ? `app removed: ${plural(destroyed.length, "Cloudflare resource")} deleted, ${plural(hostSteps.length, "change")} on the server, ${plural(secretsRemoved.length, "deploy secret")} removed${deleteData ? ", app data deleted" : ", app data kept"}; the server itself stays`
            : `app removed: ${plural(hostSteps.length, "change")} on the ${vm.noun}, then ${plural(destroyed.length, "resource")} ${vm.released ? `removed and the ${vm.noun} released, never deleted` : `deleted with the ${vm.noun}`}, ${plural(secretsRemoved.length, "deploy secret")} removed`,
    });
    deps.reporter.success(
      vm === undefined && options.serverOff !== undefined
        ? `OpsCrew's records of ${name} on your server are removed; nothing on the server was changed.`
        : vm === undefined
          ? `${name} is removed. Your server stays as it is otherwise; opscrew/plan.yaml records when.`
          : vm.released
            ? `${name} is removed, and ${vm.it} is released; opscrew/plan.yaml records when. Cancel it at ${vm.on} to stop its billing.`
            : `${name} is removed, with the ${vm.noun} OpsCrew created for it; opscrew/plan.yaml records when.`,
    );
    // With the repository's last app at home, a pull request removes the outside check.
    homeLeft = [
      ...updaterTokenLeft(plan),
      ...(await proposeOutsideCheckRemoval(deps, plan, github)),
    ];
  }

  // 8. --undo-host: reverse OpsCrew's own host changes, as a separate approved plan
  let undone = false;
  // Never a created server (its undo goes with it), so the server was reached above.
  if (undoHost && host !== undefined && facts !== undefined) {
    const after =
      removeApp && hostSteps.length > 0
        ? await inspectOwnHost(deps, host.session, {
            services: own,
            phase: "provision",
            detail: "destroy",
          })
        : facts;
    requireOwnApp(plan, deps.paths.projectId, after);
    const undo = planUndo(after, repository, command);
    requireNoHostBlockers(
      undo,
      "undo its changes to your server",
      command,
      removeApp ? ` (the app itself is removed already)` : "",
    );
    noteKept(undo);
    const undoSteps = undo.steps.filter((step) => step.state === "change");
    if (undoSteps.length === 0) {
      // An undo removes OpsCrew's record last, so a missing record usually means it ran before.
      deps.reporter.info(
        after.record === null
          ? "OpsCrew's record of its changes (/etc/opscrew/host.json) is not on your server, so there is nothing for OpsCrew to undo."
          : "OpsCrew's changes to your server are undone already.",
      );
      undone = true;
    } else {
      // The undo deletes what OpsCrew created (the deploy user and its home directory, packages
      // it installed): a destroy, so it needs allowDestroy and the typed app name (Constitution I).
      const deletesDeployUser = undoSteps.some((step) => step.id === "deploy-user");
      const result = await applyHostPlanApproved(deps, host, undo, {
        deployPlan: plan,
        name,
        command,
        title: `Undo OpsCrew's changes to your server (${plural(undoSteps.length, "change")})`,
        intro: [
          "This reverses what OpsCrew changed on your server, from its record in /etc/opscrew/host.json, and leaves alone anything OpsCrew did not install. Docker stays installed (other software may use it).",
          ...(deletesDeployUser
            ? [
                "It deletes the deploy user OpsCrew created and its home directory with everything in it; this cannot be undone.",
              ]
            : []),
          `SSH and firewall changes are undone under a safety switch: the server puts them back on its own unless new logins as deploy and as ${host.session.connection.user} still work afterwards.`,
          SERVER_STAYS,
        ],
        refused: removeApp
          ? `Undoing OpsCrew's changes to your server was not approved. ${name} is removed; OpsCrew's host setup stays.`
          : "Undoing OpsCrew's changes to your server was not approved, so nothing on your server was changed.",
      });
      hostPlans.undo = result.hash;
      if (result.approval) {
        current = { ...current, approvals: [...current.approvals, approvalEntry(result.approval)] };
      }
      await writePlan(deps, deps.paths.files.plan, current);
      undone = true;
      deps.reporter.success(
        `Undid OpsCrew's changes to your server (${plural(result.steps.length, "change")}).`,
      );
    }
  }

  // 8b. OpsCrew Managed DNS (#187): the records OpsCrew wrote for the app, once it is removed from
  // the server, through their own removal plan; a refusal leaves them listed.
  const dnsLeft = removeApp
    ? await removeDeploymentRecords(deps, plan, services.dnssrv, recordedAddress)
    : [];

  // 9. What remains
  const remaining = remainingOnOwnServer({
    plan,
    github,
    secretsRemoved,
    // Read before the teardown, which deletes it only with `deleteData` and only when it ran.
    keptData: deletesData && hostPlans.teardown !== undefined ? undefined : kept,
    addons,
    keptBucket: removeApp && !deleteData ? bucketKept(plan) : undefined,
    undone,
    removedApp: removeApp,
    others,
    portainer: facts?.portainer.installed ?? false,
    files: options.moved === true ? undefined : await deploymentFiles(deps, plan),
    ...(shares !== undefined ? { firstApp: shares.app } : {}),
    ...(vm !== undefined ? { vm } : {}),
  });
  if (vm === undefined && options.serverOff !== undefined) {
    remaining.unshift(
      `${name} on your server, with its data: the server gave no answer, so OpsCrew removed nothing there. If it comes back, the app there may start by itself. Stop it at once with \`docker compose down\` in ${appDirs(name).app}, before it works beside the app that runs elsewhere now.`,
    );
  }
  // The extra servers OpsCrew deleted: their snapshots and kept backups, by their names.
  remaining.push(...extraServersRemaining(given, snapshotIds, earlier, snapshots));
  // The cancelled extra servers, billed until their contracts end.
  remaining.unshift(...cancelled);
  if (removeApp) {
    const snapshotNames = new Set([
      ...extras.map((server) => server.resource),
      ...snapshots.flatMap((s) =>
        s.server !== APP_SERVER && s.name !== undefined ? [s.name] : [],
      ),
    ]);
    for (const resource of snapshotNames) await removeSnapshotRecord(deps, "destroy", resource);
  }
  remaining.push(
    ...bucketStillListed(bucketDeleted),
    ...(await offsiteCopiesLeft(deps, plan, () =>
      chooseEngine(deps, options.engine ?? plan.infra.engine, services.engine),
    )),
    ...homeLeft,
    ...dnsLeft,
    ...(mailDns?.before ?? []),
    ...(mailDns?.left ?? []),
  );
  // A second app's public ports in the cloud firewall, which only the first app's plan closes.
  if (removeApp) remaining.push(...(await removedAppPortsLines(deps, plan)), ...siteLeft);
  deps.reporter.info(["What remains:", ...remaining.map((item) => `  - ${item}`)].join("\n"));
  if (poolStopped !== undefined) throw poolStopped;
  failIfBucketListed(bucketDeleted);
  return {
    destroyed,
    secretsRemoved,
    remaining,
    ...(hostPlans.teardown !== undefined || hostPlans.undo !== undefined ? { hostPlans } : {}),
  };
}
