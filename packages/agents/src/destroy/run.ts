import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalRecord, ResourceChange } from "@opscrew/contracts";
import { exists, listText, lowerFirst, OpsCrewError, plural, tfstateFile } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import { engineLabel } from "@opscrew/iac-engine";
import {
  cloudTarget,
  hasPreviewGate,
  runnerLabel,
  usesDns01OriginCertificate,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  giteaOf,
  headscaleOf,
  isCloudProvider,
  isManagedCloudTarget,
  readDeployedPlan,
  releasedByUser,
} from "@opscrew/plan-schema";
import { planUptimeTeardown, type UptimeStep } from "../check/uptime";
import { cloudOfPlan } from "../clouds";
import type { PhaseDeps } from "../context";
import { recordCertificate } from "../dnssrv/edge";
import { commandFlags } from "../environments/choice";
import { hasGameMigration, requireNoGameMigration } from "../game-migrate";
import { destroyHosting } from "../hosting/destroy";
import { destroyLocalhost } from "../localhost/destroy";
import { isOwnSwarmPlan } from "../own/swarm";
import { acmStaysOn, appZoneDomain } from "../previews/app-zone";
import { requireNoStrandedGate } from "../previews/gate-neighbours";
import { requireNoSharedPreviews } from "../previews/host";
import { destroyOwnSwarmPreviews } from "../previews/swarm";
import { planProvider, providerProfile } from "../providers";
import { checkProvider, providerBucket } from "../provision";
import { LOST_MOVE_WAYS, requireNoCloudflareMove } from "../provision/guard";
import { removeMailcowSecrets } from "../provision/mailcow-secrets";
import { ownDnsNote } from "../provision/own-dns";
import {
  createdServersLine,
  type PoolRemovalInput,
  previewCreatedServers,
  removeCreatedServers,
  settleEmptiedPool,
} from "../provision/pool-removal";
import { placeWords } from "../retarget/sides";
import { readPendingRotation, rotationBegan, unfinishedRotation } from "../rotate/values-pending";
import {
  deleteRegistrations,
  plannedWording,
  planWhere,
  removeMachineRunners,
  requireIdleRunners,
  runnerRepository,
  serverRunnerName,
} from "../runners";
import {
  chooseEngine,
  describeChanges,
  hasDeployment,
  planStop,
  refusalReason,
  serverAddress,
} from "../shared";
import { removeFirewalls } from "../shared/firewalls";
import { withHostKey } from "../shared/host-keys";
import { placedEngine, requireOwnPlace } from "../shared/managed-place";
import { plannedKnownHosts } from "../shared/own-server";
import { readPoolRecord } from "../shared/pool-record";
import { extraCloudProviders, extraCloudServers } from "../shared/servers";
import {
  deletedTunnels,
  requireTunnelClosed,
  tunnelBusyError,
  tunnelChange,
  tunnelSafeEngine,
  waitForTunnelToClose,
} from "../shared/tunnel-connections";
import { requireNoOtherApps } from "../shares/guard";
import { offsiteCopiesLeft } from "../snapshot/offsite";
import {
  approveBalancerCertificateRemoval,
  planBalancerCertificateRemoval,
  removeBalancerCertificate,
} from "./balancer-certificate";
import {
  cancelDates,
  cancelFailedHint,
  cancelledIn,
  cancelledServers,
  cancelledText,
  cancelNotes,
  dataSnapshotOffer,
  nothingSavedLine,
  shutDown,
  shutdownLines,
} from "./cancel";
import {
  dataWarning,
  deletesProtectedServer,
  deletesServer,
  deletionPlanProblems,
  planHeading,
} from "./checks";
import {
  COMMAND,
  CONTINUES_WITH_LEFT,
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
  recordTeardown,
  removeDeploySecrets,
  requireInfraCode,
  resolveGitHub,
  setupEngine,
  teardownScope,
  teardownStateNotHere,
  typeNameHint,
} from "./common";
import {
  applyApprovedPlan,
  assertDeletionPlan,
  confirmDeletion,
  type DeletionSession,
  deletionSession,
  discardPlan,
  forgetHostKeys,
  liftProtection,
  previewDeletion,
  remainingAfterDeletion,
  removeSnapshotRecord,
  type ServerApiInput,
  savePlan,
  snapshotKeptNote,
} from "./deletion";
import { removeDeploymentRecords, removeNamesBeforeEdge, withoutNames } from "./dnssrv";
import { destroyKubernetes } from "./kubernetes";
import { mailDnsRemovalText, planMailDnsRemoval, removeMailDns, withoutMailDns } from "./mail-dns";
import { leaveSharedMonitoring, requireNoMonitoringSenders } from "./monitoring";
import { deletesItsData, destroyOwnServer, offsiteCopiesStay } from "./own";
import { destroyOwnSwarm } from "./own-swarm";
import { destroyCommands, poolScriptLine, removePoolOnly } from "./pool";
import { destroyPortainer } from "./portainer";
import { destroyGatePreviews } from "./portainer-previews";
import { destroySharedPreviews } from "./previews";
import { destroyCloudflareWorkers, destroyGithubPages } from "./serverless";
import {
  confirmExtraServers,
  declaredExtraProtectedServers,
  declaredExtraProtectionVars,
  earlierSnapshotsLines,
  extraDataLoss,
  extraOwnServers,
  extraProtectionVars,
  extraServersRemaining,
  forgetExtraCloudServers,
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
  bucketDeletionWarning,
  bucketKept,
  bucketStays,
  bucketStillListed,
  deleteBucket,
  discardBucketDeletion,
  failIfBucketListed,
  planBucketDeletion,
} from "./storage";
import {
  cancelTerm,
  type DestroyTexts,
  destroyConfirmPrompt,
  destroyTexts,
  noProviderSnapshot,
  snapshotsOutlive,
} from "./texts";
import type { DestroyOptions, DestroyResult } from "./types";

const UNSEEN =
  "OpsCrew couldn't look at this server. Everything on it is deleted, also the data of any other app there.";

/**
 * Input variable that lifts the server's delete and rebuild protection (Hetzner root module, T303).
 * Providers without delete protection (DigitalOcean) have no such variable and get no `-var`.
 */
const PROTECTION_VARIABLE = "delete_protection";
/** Everything the plan and apply steps share. */
interface DestroyContext {
  /** Engine, root module and wording shared with the move's deletion steps. */
  session: DeletionSession;
  plan: DeployPlan;
  texts: DestroyTexts;
  /** `-var`s of every plan: delete protection off where the provider has it. */
  vars?: Readonly<Record<string, string>>;
  /** Delay between polls of the tunnel's connections (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Deletes the server's runner registration at GitHub, right before the server is deleted. */
  unregisterRunner?: () => Promise<void>;
  /** That nobody could look at the server for other apps ({@link DestroyOptions.serverOff}). */
  unseen?: string;
  /** With extra servers, a line per server (`serverLines`) in the destroy plan's approval. */
  servers?: readonly string[];
  /** The environment's entry leaving the Cloudflare uptime Worker (`planUptimeTeardown`). */
  uptime?: UptimeStep;
  /**
   * The app's servers (the extra ones too) whose provider cancels them at the end of their term
   * instead of deleting them (`cancelledServers`): each is shut down after the destroy plan's
   * approval and before its apply, through its provider's API (`input`).
   */
  cancel?: { servers: readonly ServerSnapshot[]; input: ServerApiInput };
  /** The lines naming the snapshots taken earlier that stay (`earlierSnapshotsLines`), for the approval. */
  earlierSnapshots?: readonly string[];
}

/**
 * 0. A move to another provider is in progress (`plan.retarget`): two servers may exist and the
 * state is transitional, so destroy refuses before any check or change.
 */
function moveInProgress(plan: DeployPlan): OpsCrewError {
  const to = placeWords(plan.target);
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `A move to ${to} is in progress, so OpsCrew will not delete this deployment.`,
    {
      hint:
        plan.retarget?.lost !== undefined
          ? `${LOST_MOVE_WAYS} Then run \`opscrew destroy\` again if you still want to delete the deployment.`
          : plan.retarget?.from.plan !== undefined
            ? "Run `opscrew retarget` to continue the move, `opscrew retarget --finish` to complete it after the switch, or `opscrew retarget --abort` to go back until then. Then run `opscrew destroy` again if you still want to delete the deployment."
            : "Run `opscrew retarget` to continue the move, `opscrew retarget --finish` to complete it once traffic reaches the new server, or `opscrew retarget --abort` to go back before the DNS switch. Then run `opscrew destroy` again if you still want to delete the deployment.",
    },
  );
}

/** 1. A deployment and its state must be on this computer, with its infrastructure code. */
async function requirePreconditions(deps: PhaseDeps, plan: DeployPlan) {
  if (!(await exists(tfstateFile(deps.paths)))) {
    if (!hasDeployment(plan)) throw nothingDeployed(plan);
    throw await teardownStateNotHere(deps.paths.root, plan);
  }
  await requireInfraCode(deps, plan, "the teardown");
}

/**
 * 7. The destroy plan, approved with `allowDestroy` and the typed server name, then applied.
 * Returns the deleted resources and the approval (none when nothing was left to delete).
 */
async function destroyInfrastructure(
  ctx: DestroyContext,
  snapshotId: string | undefined,
  protectionOff: boolean,
  confirmed: { addresses: ReadonlySet<string>; serverIds: readonly string[] },
): Promise<{
  destroyed: ResourceChange[];
  approval?: ApprovalRecord;
  /** The approval of the tunnel-only plan, when Cloudflare refused the tunnel at first. */
  tunnelApproval?: ApprovalRecord;
  /** The servers cancelled: when each one's contract ends, or that it is not known. */
  cancelled?: string[];
}> {
  const { session, plan, texts } = ctx;
  const { deps } = session;
  const name = plan.app.name;
  // Once this run lifted delete protection (Hetzner), every later stop says so and how to undo it.
  const lifted = protectionOff
    ? ` Delete protection on ${name} is already lifted, so the ${texts.noun} is not protected against deletion now.`
    : "";
  const hintAfterLift = (hint: string) =>
    protectionOff
      ? `Run \`opscrew provision\` to turn delete protection back on, or ${lowerFirst(hint)}`
      : hint;
  deps.reporter.step("Planning the teardown");
  // The teardown plan's options, which a plan made again after a connector's cancel reuses.
  const planOptions = { ...(ctx.vars ? { vars: ctx.vars } : {}), destroy: true };
  const summary = await savePlan(session, "destroy", planOptions);
  try {
    if (summary.changes.length === 0) {
      deps.reporter.info("Nothing is left to delete.");
      return { destroyed: [] };
    }
    // The whole root module is deleted (no prefix), but only what the user confirmed, and only the
    // server the snapshot was taken of (by the id the confirmed preview named).
    assertDeletionPlan(
      session,
      summary,
      { confirmed: confirmed.addresses, serverIds: confirmed.serverIds },
      (problem) =>
        problem === "unbounded"
          ? {
              note: `${protectionOff ? "Nothing was deleted." : "Nothing was changed."}${lifted}`,
              hint: hintAfterLift(DRIFT_THEN_DESTROY),
            }
          : problem === "unconfirmed"
            ? {
                note: `Nothing was deleted.${lifted}`,
                hint: hintAfterLift(
                  "Run `opscrew destroy` again to see the current list and confirm it.",
                ),
              }
            : {
                note: `Nothing was deleted.${lifted}${snapshotKeptNote(texts, snapshotId)}`,
                hint: hintAfterLift(
                  "Run `opscrew drift` to see what changed, then run `opscrew destroy` again to see the current list and confirm it.",
                ),
              },
    );
    const serverDeleted = deletesServer(summary.changes, session.provider);
    // The servers whose deletion is their provider's cancel: each is shut down first (after the
    // approval).
    const inPlan = cancelledIn(ctx.cancel?.servers ?? [], summary.changes);
    const cancel =
      ctx.cancel !== undefined && inPlan.length > 0
        ? { servers: inPlan, input: ctx.cancel.input, text: cancelledText(inPlan, name) }
        : undefined;
    const warning = dataWarning(plan, serverDeleted);
    const unrecoverable =
      cloudTarget(plan.target).backups && texts.keptBackups
        ? `What is stored on the ${texts.noun} can only be recovered from the automatic backups ${texts.company} keeps for a while after this.`
        : `What is stored on the ${texts.noun} cannot be recovered after this.`;
    const snapshotLine =
      snapshotId !== undefined
        ? `Snapshot: ${texts.snapshotRef(snapshotId)} keeps a copy of the ${texts.noun} (${texts.snapshotBilled}; OpsCrew never deletes it).`
        : serverDeleted && isCloudProvider(session.provider) && !snapshotsOutlive(session.provider)
          ? `Snapshot: none; ${texts.company} snapshots go with the ${texts.noun}.`
          : serverDeleted
            ? `Snapshot: none. ${unrecoverable}`
            : "Snapshot: none.";
    const providers =
      plan.dns.provider === "cloudflare"
        ? `${texts.displayName} and Cloudflare`
        : texts.displayName;
    const count = summary.changes.length;
    // After the apply: when the cancelled server's contract ends, as the provider answers it.
    const done = async (): Promise<string[] | undefined> => {
      if (cancel === undefined) {
        deps.reporter.success(`Deleted ${plural(count, "resource")}.`);
        return undefined;
      }
      deps.reporter.success(`Applied the teardown plan (${plural(count, "resource")}).`);
      const lines = await cancelDates(session, cancel.servers, cancel.input);
      for (const line of lines) deps.reporter.info(line);
      return lines;
    };
    const approval = await deps.approvals.request({
      kind: "iac-apply",
      title: cancel
        ? `Delete ${name} on ${providers} and cancel ${cancel.text} (${plural(count, "resource")} in the plan)`
        : `Delete ${name} on ${providers} (${plural(count, "resource")} to delete)`,
      details: [
        planHeading(summary, "destroy plan"),
        ...describeChanges(summary.changes),
        ...(cancel
          ? [...shutdownLines(cancel.servers, name), ...cancelNotes(cancel.servers, name)]
          : []),
        ...(ctx.servers ?? []),
        ...(ctx.unseen !== undefined && serverDeleted ? [ctx.unseen] : []),
        ...(warning ? [warning] : []),
        snapshotLine,
        ...(ctx.earlierSnapshots ?? []),
        // The off-server copies outlive the server, wherever they are: OpsCrew never deletes them.
        ...(offsiteCopiesStay(plan) === "" ? [] : [offsiteCopiesStay(plan).trim()]),
        ...(giteaOf(plan) === undefined
          ? []
          : [
              `Self-hosted Gitea (${giteaOf(plan)?.hostname}) and all of its Git repositories and database on this server will also be permanently deleted.`,
            ]),
        ...(headscaleOf(plan) === undefined
          ? []
          : [
              `Self-hosted Headscale (${headscaleOf(plan)?.hostname}) and its SQLite database and Noise private key on this server will also be permanently deleted.`,
            ]),
        ...(tunnelChange(summary.changes, "delete") && !serverDeleted
          ? [
              "OpsCrew applies this plan once Cloudflare reports no active connections for the tunnel (Cloudflare deletes a tunnel only after its connector has stopped).",
            ]
          : []),
        ...checkPauseNote(plan, ctx.uptime),
        ...(cancel ? [nothingSavedLine(cancel.servers, name)] : []),
        `Plan hash: ${summary.planHash}`,
      ].join("\n"),
      planHash: summary.planHash,
      allowDestroy: true,
      confirmPhrase: name,
      ...(cancel
        ? {}
        : {
            costDelta: { amount: -plan.cost.monthly.amount, currency: plan.cost.monthly.currency },
          }),
    });
    if (!approval.approved) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `The teardown was not approved${refusalReason(approval)}. Nothing was deleted.${lifted}${snapshotKeptNote(texts, snapshotId)}`,
        {
          hint: protectionOff
            ? `Run \`opscrew provision\` to turn delete protection back on, or run \`opscrew destroy\` again and type ${name} to delete the deployment.`
            : typeNameHint(name),
        },
      );
    }
    await deps.approvals.assertApprovedPlan(summary.planHash, { allowDestroy: true });
    // The server's runner goes with the server, so GitHub forgets it first.
    if (serverDeleted) await ctx.unregisterRunner?.();
    if (cancel) await shutDown(session, cancel.servers, cancel.input);
    // Portainer's subdomain: its tunnel connector runs on the server. Deleted with the server, its
    // connections may outlast it and Cloudflare refuses the tunnel (1022); then this run waits
    // until Cloudflare reports no active connections and deletes the tunnel with a plan of its own
    // (see deleteTunnelLeft). A rerun that deletes only the tunnel waits first, too.
    const tunnel = tunnelChange(summary.changes, "delete");
    const tunnelLeft = `The ${texts.noun} is deleted; the Cloudflare Tunnel is still there.`;
    if (tunnel && !serverDeleted) {
      await requireTunnelClosed(deps, summary, {
        command: COMMAND,
        already: tunnelLeft,
        ...(ctx.sleep !== undefined ? { options: { sleep: ctx.sleep } } : {}),
      });
    }
    deps.reporter.step(
      cancel
        ? `Cancelling ${cancel.text} and deleting the rest (this usually takes a minute or two)`
        : "Deleting the infrastructure (this usually takes a minute or two)",
    );
    const engine = tunnelSafeEngine(session.engine);
    try {
      await applyApprovedPlan(tunnel ? { ...session, engine } : session, summary, {
        allowDestroy: true,
        planOptions,
        what: cancel
          ? `cancelling ${cancel.text} and deleting the rest`
          : "deleting the infrastructure",
        hint: cancel
          ? cancelFailedHint(cancel.servers, name, session.command)
          : CONTINUES_WITH_LEFT,
      });
    } catch (error) {
      if (!engine.refusedBusyTunnel || !(error instanceof OpsCrewError)) throw error;
      if (engine.onlyBusyTunnel && serverDeleted) {
        // The server went, so its firewall that its provider's connector applies goes too: nothing
        // is wanted any more, and the plan for what is left no longer knows it (ADR 0029, D8).
        await removeFirewalls(session, summary.planJson, {});
        // The connector went with the server, but its connections outlasted it: wait, then show
        // and apply the plan for the tunnel that is left, in this same run.
        const tunnelApproval = await deleteTunnelLeft(ctx, summary, {
          refused: error,
          tunnelLeft,
          confirmed: confirmed.addresses,
          snapshotId,
        });
        const cancelled = await done();
        return {
          destroyed: summary.changes,
          approval,
          ...(tunnelApproval !== undefined ? { tunnelApproval } : {}),
          ...(cancelled !== undefined ? { cancelled } : {}),
        };
      }
      if (engine.onlyBusyTunnel) {
        throw tunnelBusyError({
          command: COMMAND,
          reason: "refused",
          already: tunnelLeft,
          cause: error,
        });
      }
      // Something else failed as well: its words stay, and the tunnel's refusal is explained.
      throw new OpsCrewError(error.code, error.message, {
        hint: `${error.hint ?? ""} Cloudflare also refused to delete the app's Cloudflare Tunnel because it still had active connections; that resolves itself within a few minutes.`.trim(),
        cause: error,
      });
    }
    const cancelled = await done();
    return {
      destroyed: summary.changes,
      approval,
      ...(cancelled !== undefined ? { cancelled } : {}),
    };
  } finally {
    await discardPlan(summary);
  }
}

/**
 * 7b. The destroy plan deleted the server, but Cloudflare refused its tunnel (1022) because the
 * connector's connections outlasted the server. Waits (read-only, bounded) until Cloudflare
 * reports no active connections, then plans the deletion of what is left, shows it with its own
 * `iac-apply` approval (`allowDestroy` and the typed app name, as for the teardown; only deletes
 * of what the user confirmed) and applies it. Stops with the plain 1022 message (run it again in a
 * few minutes) when the connections do not close in time, and with a plain next step when that
 * plan is refused (then nothing more is deleted). Returns the approval (none when nothing was
 * left).
 */
async function deleteTunnelLeft(
  ctx: DestroyContext,
  first: { planJson: unknown },
  input: {
    refused: OpsCrewError;
    tunnelLeft: string;
    confirmed: ReadonlySet<string>;
    snapshotId: string | undefined;
  },
): Promise<ApprovalRecord | undefined> {
  const { session, plan, texts } = ctx;
  const { deps } = session;
  const name = plan.app.name;
  const busy = () =>
    tunnelBusyError({
      command: COMMAND,
      reason: "refused",
      already: input.tunnelLeft,
      cause: input.refused,
    });
  const tunnels = deletedTunnels(first.planJson);
  if (tunnels.length === 0) throw busy();
  deps.reporter.info(
    `The ${texts.noun} is deleted, but Cloudflare refused to delete the app's Cloudflare Tunnel while it still had active connections (they can outlast the ${texts.noun} for a few minutes). OpsCrew waits until they close, then shows the plan that deletes the tunnel.`,
  );
  for (const tunnel of tunnels) {
    const wait = await waitForTunnelToClose(
      deps,
      tunnel,
      ctx.sleep !== undefined ? { sleep: ctx.sleep } : {},
    );
    if (!wait.closed) throw busy();
  }

  deps.reporter.step("Planning the deletion of the Cloudflare Tunnel");
  const summary = await savePlan(session, "destroy-tunnel", {
    ...(ctx.vars ? { vars: ctx.vars } : {}),
    destroy: true,
  });
  try {
    if (summary.changes.length === 0) {
      deps.reporter.info("Nothing is left to delete.");
      return undefined;
    }
    // Only deletes of what the user confirmed, and no server.
    const servers = summary.changes.filter((change) => deletesServer([change], session.provider));
    const serverAddresses = new Set(servers.map((change) => change.address));
    const problems = deletionPlanProblems(summary.changes, { confirmed: input.confirmed });
    const outside = [
      ...problems.notDeletes,
      ...problems.unconfirmed
        .filter((address) => !serverAddresses.has(address))
        .map((address) => `delete ${address}`),
      ...servers.map(
        (change) =>
          `${change.action} ${change.address} (a ${texts.noun}: this plan may delete only what is left of the tunnel)`,
      ),
    ];
    if (outside.length > 0) {
      // With a server still in the plan, nothing is claimed about what the first apply deleted.
      const already = servers.length > 0 ? "" : ` ${input.tunnelLeft}`;
      throw planStop(
        `The plan for what is left would do more than delete what you confirmed, so OpsCrew stopped before applying it.${already}`,
        outside,
        "Run `opscrew drift` to see what changed, then run `opscrew destroy` again to see the current list and confirm it.",
      );
    }
    // Shown before the approval, which the typed name may already grant (the CLI).
    deps.reporter.info(
      [
        "The plan for what is left deletes these resources:",
        ...describeChanges(summary.changes),
      ].join("\n"),
    );
    const count = summary.changes.length;
    const approval = await deps.approvals.request({
      kind: "iac-apply",
      title: `Delete the Cloudflare Tunnel of ${name} (${plural(count, "resource")} to delete)`,
      details: [
        planHeading(summary, "destroy plan"),
        ...describeChanges(summary.changes),
        `The ${texts.noun} is deleted already; Cloudflare reports no active connections for the tunnel now, so this plan deletes what is left.`,
        `Plan hash: ${summary.planHash}`,
      ].join("\n"),
      planHash: summary.planHash,
      allowDestroy: true,
      confirmPhrase: name,
    });
    if (!approval.approved) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `The deletion of the app's Cloudflare Tunnel was not approved${refusalReason(approval)}. ${input.tunnelLeft}${snapshotKeptNote(texts, input.snapshotId)}`,
        {
          hint: `Run \`opscrew destroy\` again and type ${name} when you are ready (in a script: \`opscrew destroy --confirm ${name}\`); it deletes what is left.`,
        },
      );
    }
    await deps.approvals.assertApprovedPlan(summary.planHash, { allowDestroy: true });
    deps.reporter.step("Deleting the Cloudflare Tunnel");
    const engine = tunnelSafeEngine(session.engine);
    try {
      await applyApprovedPlan({ ...session, engine }, summary, {
        allowDestroy: true,
        what: "deleting the Cloudflare Tunnel",
        hint: `${input.tunnelLeft} Fix the cause shown above, then run \`opscrew destroy\` again; it continues with what is left.`,
      });
    } catch (error) {
      if (engine.refusedBusyTunnel && engine.onlyBusyTunnel) throw busy();
      throw error;
    }
    return approval;
  } finally {
    await discardPlan(summary);
  }
}

/** 9. What still exists after the teardown, in plain English. */
function remainingAfterDestroy(input: {
  plan: DeployPlan;
  texts: DestroyTexts;
  snapshotId: string | undefined;
  /** The ids of the app's server's snapshots taken earlier, read before the teardown. */
  earlierSnapshots: readonly string[] | undefined;
  github: GitHubTarget;
  secretsRemoved: readonly string[];
  /** `--delete-data`: the bucket goes with the app's data; otherwise it is said to stay. */
  bucketDeleted: boolean;
  /** Absent when the app goes on elsewhere. */
  files: DeploymentFiles | undefined;
}): string[] {
  const { plan, texts, github, files } = input;
  const bucket = input.bucketDeleted ? undefined : bucketKept(plan);
  return [
    ...remainingAfterDeletion({
      provider: planProvider(plan),
      app: plan.app.name,
      snapshotId: input.snapshotId,
      earlierSnapshots: input.earlierSnapshots,
      backups: cloudTarget(plan.target).backups,
    }),
    ...(bucket !== undefined ? [bucket] : []),
    ...deploySecretsLeft(github, { plan, removed: input.secretsRemoved }),
    ...(plan.mailServer !== undefined
      ? [
          ...(files === undefined
            ? []
            : [
                `The deployment files in the repository (${files.folder}/): \`${files.provision}\` creates a new ${texts.noun} from them.`,
              ]),
        ]
      : [
          ...(releasedByUser(plan) ? [] : [containerImagesLeft(github, plan)]),
          ...zeroTrustLeft(plan),
          ...(files === undefined
            ? []
            : [
                `The deployment files in the repository (${files.folder}/${releasedByUser(plan) ? "" : ` and ${plan.cicd.workflowPath}`}). ${deploysAfterDestroy(plan)} until \`${files.provision}\` creates a new ${texts.noun} from these files.`,
              ]),
        ]),
    "The project's SSH deploy key on this computer, kept so a new deployment can reuse it.",
  ];
}

/**
 * `opscrew destroy`: tears a deployment down through the same plan → approval → apply path as
 * provisioning (constitution I). In order: preconditions → credentials (the planned provider;
 * Cloudflare when used; GitHub optional) → engine and `init` → a preview destroy plan (never
 * applied) and the typed confirmation → optional server snapshot → on providers with delete
 * protection (Hetzner), a protection-lifting plan that may only change the server's protection
 * (`iac-apply` approval) → the destroy plan (`iac-apply` approval with `allowDestroy` and the
 * server name typed to confirm) → removal of the GitHub deploy secrets (`github-secrets`
 * approval), the pinned host key and the server's address in OpsCrew's local state. A refusal or
 * failure at any step leaves everything after it untouched, and running it again continues where
 * it stopped.
 *
 * A server the user owns is never deleted, rebuilt or snapshotted: see `destroyOwnServer` (the
 * Cloudflare resources, then a teardown host plan, then optionally the undo host plan). The
 * server-less targets have their own flows: `destroyCloudflareWorkers` and `destroyGithubPages`;
 * so does a hosting account: `destroyHosting`.
 *
 * Previews below the app's zone: their pack goes with the root, and Advanced Certificate Manager
 * stays on, which the result's `remaining` and the reporter say (spec.md US10 #4).
 */
export async function runDestroy(
  given: PhaseDeps,
  options: DestroyOptions = {},
): Promise<DestroyResult> {
  const deps = await withHostKey(given, options.hostKey);
  const { plan, notice } = await readDeployedPlan(deps.paths.files.plan);
  if (notice !== undefined) deps.reporter.warn(notice);
  if (hasGameMigration(plan)) {
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    requireNoGameMigration(plan, `opscrew destroy${flags}`, { flags, forDestroy: true });
  }
  const result = await destroyDeployment(deps, plan, options).finally(async () => {
    if (options.planOnly === true) await rm(plannedKnownHosts(deps.paths), { force: true });
  });
  if (appZoneDomain(plan) === undefined) return result;
  const acm = acmStaysOn(plan.dns.zone as string);
  deps.reporter.info(acm);
  return { ...result, remaining: [...result.remaining, acm] };
}

/**
 * {@link runDestroy} of an app a managed cloud runs. Its state is as its provision wrote
 * it, beside its files and without OpsCrew's passphrase.
 */
async function destroyAtCloud(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DestroyOptions,
): Promise<DestroyResult> {
  const chosen = await chooseEngine(
    deps,
    options.engine ?? plan.infra.engine,
    options.services?.engine,
  );
  deps.reporter.info(`Using ${engineLabel(chosen.info.name)} ${chosen.info.version}.`);
  await requireOwnPlace(deps, plan, { command: "destroy", engine: chosen });
  const input = {
    plan,
    engine: placedEngine(deps, plan, chosen),
    deleteData: options.deleteData === true,
  };
  const { destroyed, planSummary, recordsLeft } = await cloudOfPlan(plan).destroy(deps, input);
  return {
    destroyed: destroyed ? planSummary.changes : [],
    secretsRemoved: [],
    remaining: [...recordsLeft],
  };
}

/** {@link runDestroy} of the deployment of `plan`, by its target. */
async function destroyDeployment(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DestroyOptions,
): Promise<DestroyResult> {
  // 0. Never during a move: it has its own deletions (`opscrew retarget --finish` / `--abort`,
  // and `opscrew cloudflare move --finish` / `--abort` for a move to another Cloudflare account).
  if (plan.retarget !== undefined) throw moveInProgress(plan);
  // Nor past a preview gate that the plan doesn't have any more (113), whatever its target is now.
  await requireNoStrandedGate(deps.paths, plan);
  if (isManagedCloudTarget(plan.target)) return destroyAtCloud(deps, plan, options);
  const services = options.services ?? {};
  requireNoCloudflareMove(plan);
  // Nor while other environments send to this one's monitoring server.
  await requireNoMonitoringSenders(deps, plan);
  // Nor while another environment's previews run on this one's server (FR-2230).
  const where = await planWhere(deps.paths.root, plan);
  const here = `opscrew destroy${where.flag}`;
  await requireNoSharedPreviews(deps.paths, `destroying ${deps.paths.environment}`, here);
  // Nor while the data that stays may have either password of an unfinished rotation. A move's old
  // side is past that: the app runs elsewhere, so no rotation there can go on or back.
  const dataStays =
    ["own", "portainer"].includes(plan.target.provider) &&
    options.deleteData !== true &&
    options.moved !== true &&
    !deletesItsData(plan);
  if (dataStays) {
    const rotation = await readPendingRotation(deps);
    if (rotation !== undefined && rotationBegan(rotation)) {
      throw unfinishedRotation(
        rotation,
        deps.paths.environment,
        where.flag,
        "and the app's data, which stays, may have its old or its new passwords. Nothing was changed.",
        ` Or delete the data with the app: \`${here} --delete-data\`.`,
      );
    }
  }
  // Those behind a preview gate in the user's Portainer (113): the gate goes with every preview.
  if (hasPreviewGate(plan)) return destroyGatePreviews(deps, plan, options);
  // Own Swarm pull-request previews (ADR 0026 & ADR 0045): remove key, GC timer, preview stacks & recipe.
  if (isOwnSwarmPlan(plan) && plan.environment?.previews !== undefined) {
    return destroyOwnSwarmPreviews(deps, plan, options);
  }
  // Previews on another environment's server: they go, and that server stays.
  if (plan.environment?.previews?.server !== undefined) {
    return destroySharedPreviews(deps, plan, options);
  }
  if (plan.target.provider === "localhost") return destroyLocalhost(deps, plan, options);
  if (plan.target.provider === "cloudflare-workers") {
    return destroyCloudflareWorkers(deps, plan, options);
  }
  if (plan.target.provider === "github-pages") return destroyGithubPages(deps, plan, options);
  if (isOwnSwarmPlan(plan)) return destroyOwnSwarm(deps, plan, options);
  if (plan.target.provider === "own") return destroyOwnServer(deps, plan, options);
  if (plan.target.provider === "portainer") return destroyPortainer(deps, plan, options);
  if (plan.target.provider === "hosting") return destroyHosting(deps, plan, options);
  if (plan.target.provider === "kubernetes") return destroyKubernetes(deps, plan, options);
  const name = plan.app.name;
  const provider = planProvider(plan);
  const profile = providerProfile(provider);
  const texts = destroyTexts(provider);

  // 1. Preconditions. With nothing deployed, only what a stopped provision left in OpsCrew's
  // shared Cloudflare rules, when the record lists any.
  if (!(await exists(tfstateFile(deps.paths))) && !hasDeployment(plan)) {
    const pool = await removePoolOnly(deps, plan, {
      ...destroyCommands(plan, where.flag, options),
      services,
      // A server its provider cancels runs on until the end of its term.
      appDeleted: plan.deployment.destroyedAt !== undefined && cancelTerm(provider) === undefined,
      planOnly: options.planOnly,
    });
    const removed = await removeSharedOnly(deps, plan, services, options.planOnly);
    if (removed !== undefined) return removed;
    if (pool !== undefined) return pool;
  }
  await requirePreconditions(deps, plan);

  // 2. Credentials
  const usesCloudflare = plan.dns.provider === "cloudflare";
  deps.reporter.step(
    `Checking your ${listText([profile.displayName, ...(usesCloudflare ? ["Cloudflare"] : []), ...(onGitHub(plan) ? ["GitHub"] : [])])} access`,
  );
  await checkProvider(deps, provider, services);
  // The extra servers at another provider are deleted too: that provider's token as well.
  const extras = extraCloudServers(plan);
  for (const cloud of extraCloudProviders(plan, provider)) {
    await checkProvider(deps, cloud, services);
  }
  await checkCloudflare(deps, plan, services);
  const github = await resolveGitHub(deps, plan, services);
  // The server's runner: its registration is deleted through its Git platform's API before the server, so
  // a missing token, or a runner GitHub would not delete because it runs a job, stops here, before
  // anything changes.
  const { flag } = await planWhere(deps.paths.root, plan);
  const command = `opscrew destroy${flag}`;
  const words = plannedWording(plan);
  const runnerRepo =
    plan.environment?.runner === "server" ? await runnerRepository(deps, services) : undefined;
  if (runnerRepo !== undefined) await requireIdleRunners(runnerRepo, plan, command);

  // 3. Engine, state encryption, init
  const setup = await setupEngine(deps, plan, options);
  const { engine, env } = setup;
  const session = deletionSession(
    {
      ...teardownScope(deps, plan, provider, options.planOnly),
      firewalls: services.firewalls,
      servers: services.servers,
      objectStorage: services.objectStorage,
    },
    { ...setup, dir: join(deps.paths.root, plan.infra.dir) },
  );
  // Delete protection off for the app's server and each extra Hetzner server, where it exists.
  const protectionVars = {
    ...(profile.deleteProtection ? { [PROTECTION_VARIABLE]: "false" } : {}),
    ...extraProtectionVars(plan),
  };
  const vars = Object.keys(protectionVars).length > 0 ? protectionVars : undefined;
  const ctx: DestroyContext = {
    session,
    plan,
    texts,
    ...(vars ? { vars } : {}),
    ...(services.sleep ? { sleep: services.sleep } : {}),
  };

  // 4. Preview: what the teardown deletes (this plan is never applied). The server's address is
  // read now, while the state still has it (its host key is forgotten after the teardown).
  deps.reporter.step("Planning the teardown to see what it deletes");
  const preview = await previewDeletion(session, {
    suffix: "destroy-preview",
    ...(vars ? { vars } : {}),
    destroy: true,
  });
  const address = await serverAddress(deps, plan, {
    engine: async () => engine,
    engineEnv: env,
  });
  // Nor, while apps from other repositories share the app's server, a teardown that deletes it
  // (FR-3012); a rerun once it is gone only finishes the cleanup.
  const appServerGoes = preview.changes.some(
    (change) => change.address.startsWith("module.server.") && deletesServer([change], provider),
  );
  // Also one that its provider had called deleted: this plan still finds it.
  if (appServerGoes) {
    const looked = await requireNoOtherApps(
      deps,
      plan,
      "destroying the server",
      options.again ?? here,
      {
        skip: options.skipOtherAppsCheck,
        noSkip: options.again !== undefined,
        unseen: options.serverOff !== undefined,
        services: services.otherApps,
      },
    );
    if (!looked && options.serverOff !== undefined) ctx.unseen = UNSEEN;
  }
  if (runnerRepo !== undefined && address === undefined) {
    // Without the address OpsCrew cannot tell this server's runner from another's: never by the
    // label alone, so none is deleted.
    deps.reporter.warn(
      `OpsCrew does not know the server's address on this computer, so it cannot tell which registration at ${words.name} is this server's runner and deletes none. Once the server is gone, remove the offline runner with the label ${runnerLabel(plan)} ${words.settings}.`,
    );
  } else if (runnerRepo !== undefined && address !== undefined) {
    // This server's runner only: its exact name (from the login's host) and the environment's label.
    ctx.unregisterRunner = async () => {
      const deleted = await deleteRegistrations(deps, runnerRepo, plan, {
        phase: "provision",
        name: serverRunnerName(plan, address.ipv4),
        command,
      });
      if (deleted > 0) {
        deps.reporter.info(
          `Deleted the server's runner at ${words.name}; the runner itself goes with the server.`,
        );
      }
    };
  }
  // This app's hostnames in OpsCrew's shared Cloudflare rules (read-only now; removed after the
  // infrastructure is deleted, so a run that stopped before that continues with them).
  const shared = await planSharedRemoval(deps, plan, services);
  const cloudflarePlan = removalDetails(shared);
  // The environment's entry in the Cloudflare uptime Worker likewise (removed where the check's
  // pause runs).
  const uptime = await planUptimeTeardown(deps, plan, { services, github, command: COMMAND });
  if (uptime !== undefined) ctx.uptime = uptime;
  // The load balancer's certificate at the provider, which no infrastructure state knows.
  const certificate = planBalancerCertificateRemoval(deps, plan, services);
  // The user's own extra servers go after the infrastructure, so a run that stopped between the two
  // finishes them on the next run.
  const ownLeft = extraOwnServers(plan).length > 0 && plan.deployment.destroyedAt === undefined;
  if (
    preview.changes.length === 0 &&
    address === undefined &&
    cloudflarePlan === undefined &&
    !ownLeft &&
    certificate === undefined &&
    (await readPoolRecord(deps.paths)) === undefined
  ) {
    throw nothingDeployed(plan);
  }
  // With --delete-data, the app's bucket too (its own root and plan); without, it stays.
  const bucket =
    options.deleteData === true ? await planBucketDeletion(session, plan, setup) : undefined;
  // Each server the teardown deletes, by the id the state records (names need not be unique),
  // and whether it gets a snapshot first; the app's server is the one under module.server.
  const { serverIds } = preview;
  const snapshots = serverSnapshots(plan, preview, options.snapshot);
  const declaredExtraProtected = await declaredExtraProtectedServers(session.dir, plan, snapshots);
  const allProtectionVars = {
    ...protectionVars,
    ...(await declaredExtraProtectionVars(session.dir, plan, snapshots)),
  };
  if (Object.keys(allProtectionVars).length > 0) ctx.vars = allProtectionVars;
  const serverInState = snapshots.some((s) => s.server === APP_SERVER && s.inState);
  // The servers whose provider cancels them at the end of their term instead of deleting them.
  const cancelling = cancelledServers(snapshots);
  if (cancelling.length > 0) ctx.cancel = { servers: cancelling, input: services };
  // The snapshots taken earlier that outlive the servers: read once, now, for the summary, the
  // approval and "What remains" (a provider may not answer for them once the server is gone).
  const earlier = await readEarlierSnapshots(session, snapshots, services);
  if (preview.changes.length > 0) {
    deps.reporter.info(
      ["The teardown deletes these resources:", ...describeChanges(preview.changes)].join("\n"),
    );
  } else {
    deps.reporter.info("The infrastructure is already deleted; OpsCrew finishes the cleanup.");
  }
  const mailDns = await planMailDnsRemoval(deps, plan, services, address);
  const mailDnsText = mailDnsRemovalText(mailDns);
  if (mailDnsText !== undefined) deps.reporter.info(mailDnsText);
  if (certificate?.delete !== undefined) deps.reporter.info(certificate.text);
  const { recordedSizes, offsiteCopyDates } = await readStorageRemovalContext(deps, plan, services);
  const servers = serverLines(plan, snapshots, {
    changes: preview.changes,
    offsiteCopyDates,
    recordedSizes,
  });
  ctx.servers = servers;
  if (servers.length > 0) deps.reporter.info(["The app's servers:", ...servers].join("\n"));
  if (cloudflarePlan !== undefined) deps.reporter.info(cloudflarePlan);
  const onDemand = await createdServersLine(deps, plan);
  if (onDemand !== undefined) deps.reporter.info(onDemand);
  // With `--delete-data`, the data on the user's own extra servers goes too (its server named).
  const ownLoss = options.deleteData === true ? extraDataLoss(plan) : undefined;
  const warning =
    [
      ctx.unseen,
      dataWarning(plan, serverInState),
      ownLoss,
      preview.changes.length === 0 ? undefined : await ownDnsNote(deps, plan, { teardown: true }),
    ]
      .filter((text) => text !== undefined)
      .join(" ") || undefined;
  if (warning) deps.reporter.warn(warning);
  // Said here too, so a script (which sees no approval's details) learns where the copies stay.
  const copies = offsiteCopiesStay(plan).trim();
  if (copies !== "") deps.reporter.info(copies);
  const kept = options.deleteData === true ? undefined : providerBucket(plan);
  if (bucket !== undefined) deps.reporter.warn(bucketDeletionWarning(bucket));
  else if (kept !== undefined) deps.reporter.info(bucketStays(kept));
  const snapshotFirst = snapshots.some((s) => s.server === APP_SERVER && s.wanted);
  if (snapshotFirst) {
    deps.reporter.info(
      `A snapshot of the ${texts.noun} is taken first, so its data can be restored later (${texts.snapshotBilling}; \`--no-snapshot\` skips it).`,
    );
  }
  for (const snapshot of snapshots.filter((s) => s.server !== APP_SERVER && s.wanted)) {
    const extra = destroyTexts(snapshot.provider);
    deps.reporter.info(
      `A snapshot of server ${snapshot.server} (${snapshot.name}) is taken first too (${extra.snapshotBilling}; \`--no-snapshot\` skips it).`,
    );
  }
  for (const line of earlierSnapshotsLines(name, snapshots, earlier)) deps.reporter.info(line);
  if (cancelling.length > 0) {
    // Said before the prompt: the servers stay billed to the end of their term.
    deps.reporter.warn(cancelNotes(cancelling, name).join("\n"));
  }
  if (serverInState && !profile.deleteProtection && cancelTerm(provider) === undefined) {
    // Said before the prompt: nothing else stands between the typed name and the deletion.
    deps.reporter.warn(
      `${profile.displayName} has no delete protection for ${texts.noun}s, so the only safeguard is OpsCrew's own confirmation: once you confirm with the name ${name}, the ${texts.noun} is deleted as soon as the destroy plan is applied.`,
    );
  }
  // Where a provider's snapshots go with its server, OpsCrew's own data snapshot is offered instead.
  const unkept = snapshots.filter((s) => s.inState && !snapshotsOutlive(s.provider));
  if (options.snapshot === true) {
    for (const cloud of new Set(unkept.map((s) => s.provider))) {
      deps.reporter.info(noProviderSnapshot(cloud));
    }
  }
  const withData = unkept.filter((s) => s.data.serverData);
  if (withData.length > 0) deps.reporter.info(dataSnapshotOffer(plan, withData, flag));
  for (const note of checkPauseNote(plan, uptime)) deps.reporter.info(note);
  const poolRemoval: PoolRemovalInput = {
    ...destroyCommands(plan, flag, options),
    plan,
    what: "everything",
    phase: "provision",
    appDeleted: !serverInState && cancelTerm(provider) === undefined,
    appGoesNext: serverInState && cancelTerm(provider) === undefined,
    services,
  };
  const pool =
    options.planOnly === true ? await previewCreatedServers(deps, poolRemoval) : undefined;
  const confirmation = {
    name,
    confirmPrompt: destroyConfirmPrompt(name, provider),
    provider,
    deleteProtection: profile.deleteProtection,
    resources: [...preview.changes, ...(bucket?.summary.changes ?? [])],
    snapshot: snapshotFirst,
    ...(warning ? { dataWarning: warning } : {}),
    ...(cloudflarePlan !== undefined ? { cloudflarePlan } : {}),
    ...(servers.length > 0 ? { servers } : {}),
    ...(pool === undefined ? {} : { pool: { script: poolScriptLine(poolRemoval, pool) } }),
  };
  // The app's name, then each extra cloud server's own name (including any dropped from plan.yaml still in state).
  await confirmDeletion(session, confirmation, options.confirm)
    .then(() => confirmExtraServers(session, plan, confirmation, options.confirm, snapshots))
    .catch(async (error: unknown) => {
      if (bucket !== undefined) await discardBucketDeletion(bucket);
      throw error;
    });

  // 4a. The environment's runner comes off its runner machine (`runner: host`) and any other
  // machine that has it, first and alone, with its own approval; a machine it cannot reach stops
  // the run before anything is deleted.
  const machines = await removeMachineRunners(deps, {
    plan,
    services,
    phase: "provision",
    command,
  }).catch(async (error: unknown) => {
    if (bucket !== undefined) await discardBucketDeletion(bucket);
    throw error;
  });

  // 4b–7b. The app's bucket: R2's first, since Cloudflare refuses a bucket that holds files and then
  // nothing else is deleted yet; a Hetzner or Spaces bucket after the server, like its other data.
  // Its planned deletion never outlives this run.
  let bucketDeleted: BucketDeleted | undefined;
  let deleted: Awaited<ReturnType<typeof destroyInfrastructure>>;
  let snapshotIds: Record<string, string | undefined> = {};
  let protection: Awaited<ReturnType<typeof liftProtection>>;
  let current = plan;
  let poolApprovals: ApprovalRecord[] = [];
  let poolStopped: OpsCrewError | undefined;
  let ownApprovals: ApprovalRecord[] = [];
  let monitoringApprovals: ApprovalRecord[] = [];
  let mailDnsApproval: ApprovalRecord | undefined;
  let certificateApproval: ApprovalRecord | undefined;
  let serverGone = false;
  let names: Awaited<ReturnType<typeof removeNamesBeforeEdge>>;
  try {
    // Asked first, done last: the load balancer uses it until the infrastructure is gone.
    certificateApproval = await approveBalancerCertificateRemoval(deps, certificate, command);
    // An edge in front of OpsCrew Managed DNS (#599): no name may be left at an edge that is gone.
    names = await removeNamesBeforeEdge(deps, plan, {
      client: services.dnssrv,
      address,
      changes: preview.changes,
      outputs: () => engine.output(session.dir, { env }),
      command,
    });
    // The servers autoscaling made, while `app` can still delete them: if any is left, nothing else
    // is deleted.
    poolApprovals = await removeCreatedServers(deps, poolRemoval);
    // Another environment's monitoring server this one sends to: left first, over its
    // owner's login, while nothing is deleted yet.
    monitoringApprovals = await leaveSharedMonitoring(deps, plan, services);
    // A mail server's own records first: they lead to the server.
    mailDnsApproval = await removeMailDns(deps, mailDns, command);

    if (bucket?.bucket.provider === "r2") bucketDeleted = await deleteBucket(bucket);

    // 5. Snapshots (inside the confirmed flow: after the typed names, before anything is deleted),
    // of every server the teardown deletes that wants one
    snapshotIds = await snapshotServers(session, snapshots, {
      choice: options.snapshot ?? "auto",
      ...(services.servers ? { servers: services.servers } : {}),
      ...(services.sleep ? { sleep: services.sleep } : {}),
      ...(services.now ? { now: services.now } : {}),
    });
    const snapshotId = snapshotIds[APP_SERVER];
    ctx.earlierSnapshots = earlierSnapshotsLines(name, snapshots, earlier, snapshotIds);

    // 6. Lift delete protection (only where the provider has it), on every Hetzner server
    protection = await liftProtection(session, {
      vars: allProtectionVars,
      names: [
        ...(profile.deleteProtection ? [name] : []),
        ...declaredExtraProtected.map((server) => server.resource),
      ],
      serverInState: deletesProtectedServer(preview.changes),
      ...(snapshotId !== undefined ? { snapshotId } : {}),
      mismatchHint:
        "The infrastructure was probably changed outside OpsCrew, or its files no longer match what was applied. Run `opscrew drift` to see the differences and `opscrew provision` to bring everything back in line, then run `opscrew destroy` again.",
    });

    // 7. Destroy
    deleted = await destroyInfrastructure(ctx, snapshotId, protection.off, {
      addresses: preview.addresses,
      serverIds,
    });
    serverGone = true;
    if (poolRemoval.appGoesNext === true) {
      const settled = await settleEmptiedPool(deps, poolRemoval);
      poolApprovals.push(...settled.approvals);
      poolStopped = settled.stopped;
    }
    if (bucket !== undefined && bucket.bucket.provider !== "r2") {
      bucketDeleted = await deleteBucket(bucket, {
        ...(services.sleep ? { sleep: services.sleep } : {}),
      });
    }

    // 7a. The user's own extra servers: public SSH opened again first when it is closed (removing
    // a private network deletes the SSH rule on it), then OpsCrew's part removed from each.
    current = await reopenPublicSsh(deps, plan, extraOwnServers(plan), services);
    ownApprovals = await removeExtraOwnServers(deps, current, {
      deleteData: options.deleteData === true,
      services,
    });
  } catch (error) {
    if (names?.deleted === true && !serverGone) throw withoutNames(error);
    throw mailDnsApproval !== undefined && !serverGone ? withoutMailDns(deps, error) : error;
  } finally {
    if (bucket !== undefined) await discardBucketDeletion(bucket);
  }
  // 7b2. The load balancer that used it is gone.
  const certificateLeft = await removeBalancerCertificate(deps, certificate);
  const { destroyed, approval: destroyApproval, tunnelApproval, cancelled } = deleted;
  const snapshotId = snapshotIds[APP_SERVER];

  // 7c. This app's hostnames leave OpsCrew's shared Cloudflare rules (`cloudflare-apply`)
  const sharedApproval = await applySharedRemoval(deps, plan, shared);

  // 8. Cleanup: deploy secrets, pinned host key, plan, stored-secrets record, phase state
  await pauseCheckForTeardown(deps, github, plan, destroyApproval, uptime);
  const secretsRemoved = await removeDeploySecrets(deps, github, {
    plan,
    done: "The infrastructure is deleted.",
    reach: "a server",
  });
  if ((await forgetHostKeys(deps, [address?.ipv4, address?.ipv6])) > 0) {
    deps.reporter.info(`Removed the ${texts.noun}'s SSH host key from OpsCrew's known_hosts.`);
  }
  await forgetExtraCloudServers(deps, plan, snapshots);
  const approvals = [
    ...machines.map((outcome) => outcome.approval),
    ...poolApprovals,
    ...monitoringApprovals,
    mailDnsApproval,
    certificateApproval,
    ...ownApprovals,
    bucketDeleted?.approval,
    protection.approval,
    destroyApproval,
    tunnelApproval,
    sharedApproval,
  ];
  await recordTeardown(deps, current, approvals, {
    summary: "infrastructure destroyed",
    forgetAddress: true,
  });
  // The mail server is gone with its mail, so its passwords open nothing any more.
  if (plan.mailServer !== undefined) await removeMailcowSecrets(deps.paths);
  await removeSnapshotRecord(deps, "destroy");
  // 8b. OpsCrew Managed DNS (#187): the records OpsCrew wrote, now that the server is gone, through
  // their own removal plan. A refusal or failure leaves them listed: the teardown stands.
  const dnsLeft =
    names?.left ?? (await removeDeploymentRecords(deps, plan, services.dnssrv, address));
  // The server and the ACME token on it are gone; the token itself ends in the dashboard (#599).
  if (usesDns01OriginCertificate(plan)) {
    await recordCertificate(deps.paths, undefined);
    const { provider, domain } = plan.dns;
    const elsewhere = provider === "dnssrv" ? undefined : edgeProvider(provider);
    dnsLeft.push(
      elsewhere === undefined
        ? `the ACME token of _acme-challenge.${domain} in OpsCrew Managed DNS: its copy went with the server; revoke it in the OpsCrew dashboard`
        : `the token in ${elsewhere.acmeDns01?.envVar} at ${elsewhere.displayName}: its copy went with the server; delete it at ${elsewhere.acmeDns01?.createUrl}`,
    );
  }
  const snapshotNames = new Set([
    ...extras.map((server) => server.resource),
    ...snapshots.flatMap((s) => (s.server !== APP_SERVER && s.name !== undefined ? [s.name] : [])),
  ]);
  for (const resource of snapshotNames) await removeSnapshotRecord(deps, "destroy", resource);
  await deps.audit.append({
    kind: "phase",
    actor: "opscrew",
    action: "destroy",
    phase: "provision",
    target: name,
    detail: `infrastructure destroyed: ${destroyed.length} resources deleted, ${secretsRemoved.length} deploy secrets removed${snapshotId !== undefined ? `, ${texts.snapshotRef(snapshotId)} kept` : ""}${bucket !== undefined ? (bucketDeleted?.stillListed ? ", the app's bucket still listed" : ", the app's bucket deleted") : ""}`,
  });
  deps.reporter.success(`${name} is torn down. opscrew/plan.yaml records when.`);

  // 9. What remains
  const remaining = remainingAfterDestroy({
    plan,
    texts,
    snapshotId,
    earlierSnapshots: earlier[APP_SERVER],
    github,
    secretsRemoved,
    bucketDeleted: options.deleteData === true,
    files: options.moved === true ? undefined : await deploymentFiles(deps, plan),
  });
  // The extra servers' snapshots and kept backups, each by its name at the provider.
  remaining.push(...extraServersRemaining(plan, snapshotIds, earlier, snapshots));
  remaining.push(...bucketStillListed(bucketDeleted));
  remaining.push(...(await offsiteCopiesLeft(deps, plan, async () => engine)));
  remaining.push(...certificateLeft);
  remaining.push(...dnsLeft, ...(mailDns?.before ?? []), ...(mailDns?.left ?? []));
  // The cancelled servers, billed until their contracts end.
  remaining.unshift(...(cancelled ?? []));
  deps.reporter.info(["What remains:", ...remaining.map((item) => `  - ${item}`)].join("\n"));
  if (poolStopped !== undefined) throw poolStopped;
  failIfBucketListed(bucketDeleted);
  return {
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    destroyed,
    secretsRemoved,
    remaining,
  };
}
