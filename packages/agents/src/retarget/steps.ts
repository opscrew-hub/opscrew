import { rm } from "node:fs/promises";
import { join, posix } from "node:path";
import type { GitClient } from "@opscrew/connector-github";
import { COMPOSE_PROJECT_LABEL, COMPOSE_SERVICE_LABEL } from "@opscrew/connector-portainer";
import type { AuditInput, PhaseName } from "@opscrew/contracts";
import {
  formatMoney,
  isUserFacingError,
  listText,
  OpsCrewError,
  readTextIfExists,
  writeFileAtomic,
} from "@opscrew/core";
import {
  checkServerSecret,
  DEPLOY_SECRETS,
  EDGE_PROXIES,
  edgeProxy,
  MOVE_WAITING,
  OFFSITE_ENV_SECRET,
  type RenderedFile,
  ROLLBACK_INPUTS,
  renderCloudInit,
  serverDeploySecrets,
  usesOriginMtls,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  isCloudProvider,
  isCloudTarget,
  isManagedCloudProvider,
  monitoringServerName,
  secretsOnServer,
  snapshotOffsiteOf,
  targetArch,
} from "@opscrew/plan-schema";
import { z } from "zod";
import { checkReachesOverSsh, renderedCheckKeyLine } from "../check/provision";
import { checkServerEntries } from "../check/servers";
import type { PhaseDeps } from "../context";
import { orderPageBackupsText, orderPageProviders } from "../design/backups";
import { setupFeeOf } from "../design/cost";
import { forgetHostKeys } from "../destroy/deletion";
import { followsBranch, onWorkflowBranch, workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { imageInputs } from "../promote/redeploy";
import { providerProfile, vpsConnector } from "../providers";
import {
  buildAppEnvironment,
  deploySecrets,
  deploySecretsStoredFor,
  type GitHubSetup,
  type PublishPhase,
  providerBucket,
  publishDeploySetup,
  requireStorageKey,
  setDeploySecrets,
  storageLogin,
} from "../provision";
import { formatEdgeOriginTokenSecret } from "../provision/edge-origin-token";
import { originTlsSecret } from "../provision/origin-tls";
import { PORTAINER_SECRETS_RECORD, portainerDeploySecrets } from "../provision/secrets";
import { REST_ON_SERVER } from "../provision/server-secrets-provision";
import { offsiteEnvFile, offsiteSetup } from "../provision/storage";
import { knownRecipients, SOPS_CONFIG_PATH } from "../secrets/store";
import {
  continuesHint,
  createsServer,
  knownHostsName,
  type NewServerRepair,
  prepareRenderedFile,
  readServerAddresses,
  readValidJson,
  readyNewServer,
  sameRenderedCopy,
  serverOfProvider,
  serverWords,
  startBilling,
  withOneTime,
  writeRenderedFiles,
} from "../shared";
import { requireBasicAuthSecret } from "../shared/app-secrets";
import { deploymentBranchSnapshot } from "../shared/deploy-branch";
import { readableDeployPause, requireDeploysRun } from "../shared/deploy-pause";
import { deployWaitMs } from "../shared/deploy-run";
import { firstBootPackages } from "../shared/encrypted-files";
import { codeOf, hintOf, reasonOf } from "../shared/errors";
import { startWorkflow } from "../shared/start-run";
import { moveProvider } from "../shared/vps-target";
import { readWorkflowScripts } from "../shared/workflow-scripts";
import { recordStoredValues } from "../values/record";
import { bucketKeys, copyBucket, createBucket, movingBucket, renameBucket } from "./bucket";
import { snapshotsBeforeMove } from "./closed";
import { edgeMove, edgeOriginSecret, newOriginCertificate, recordEdgeOrigin } from "./edge";
import { oldSideTarget, previousCloud } from "./layouts";
import { isLostMove, lostImage, newSideExists, requireStillLost, startsPinned } from "./lost";
import { balancerBounds, balancerServes, balancerStage } from "./lost-balancer";
import { holdCopies, joinBalancerNetwork, recordPrivateAddress } from "./lost-balancer-steps";
import { endLostLeftovers } from "./lost-leftovers";
import { beforeLostPlan, lostPlanCheck, requireServerCreated } from "./lost-plan";
import { joinMoveNetwork, moveMonitoring, sideServer } from "./network";
import { type PendingPlan, type PlanSession, planBounded, planThenApply } from "./plans";
import { endPromotionPause, promotionToEnd } from "./promotion";
import type { MoveServer } from "./removal";
import { moveRunnerLabel } from "./runner";
import { sameAddress } from "./servers";
import {
  auditMove,
  auditStep,
  type MoveSession,
  moveOf,
  newServer,
  pinHost,
  recordAdopted,
  recordNewServer,
  renderFiles,
  saveMove,
  savePlan,
  serverOf,
  useLayout,
  withApply,
} from "./session";
import { composeProject, moveSide, placeWords, sideTarget, sideWords } from "./sides";
import type { MoveSide } from "./sides/types";
import { writeNewStore } from "./store";
import {
  ABORT_COMMAND,
  approveCommand,
  edgeName,
  providerWords,
  RUN_COMMAND,
  rootSwitches,
} from "./texts";
import type { RetargetGitHubApi, RetargetOptions, RetargetResult } from "./types";
import { copiesData, stepBefore } from "./window";

export { type DeploymentBranchSnapshot, deploymentBranchSnapshot } from "../shared/deploy-branch";

/**
 * A non-interactive run stopped before an apply: the plan's hash and the command that applies it,
 * with `flags` and those the plan itself asks for.
 */
export function pendingStop(
  session: Pick<MoveSession, "plan" | "command">,
  plan: string | PendingPlan,
  flags: readonly string[] = [],
  before: readonly string[] = [],
): RetargetResult {
  const { planHash, flags: named = [] } = typeof plan === "string" ? { planHash: plan } : plan;
  const all = flags.includes("--confirm") ? flags : [...named, ...flags];
  return {
    step: moveOf(session).step,
    done: false,
    pendingPlanHash: planHash,
    next: [
      ...before,
      `Review the plan above, then run \`${approveCommand(session.command, planHash, all)}\` to apply it and continue.`,
    ],
  };
}

/**
 * True when this run applies the hash-bound plan `hash` now: an interactive run (its approval is
 * asked for), or `--approve <hash>` names exactly it (used up here). A non-interactive run without
 * it only shows the plan and stops ({@link pendingStop}).
 */
export function appliesNow(session: Pick<PlanSession, "approve" | "deps">, hash: string): boolean {
  if (session.approve === hash) {
    session.approve = undefined;
    return true;
  }
  return session.deps.interactive;
}

/** True once a move off a lost server (105) can only go forward: `--abort` refuses from there. */
function onlyForward(session: Pick<MoveSession, "plan">): boolean {
  return isLostMove(session) && !stepBefore(moveOf(session).step, "created");
}

const DRIFT_HINT = `The infrastructure no longer matches what OpsCrew applied. Run \`${ABORT_COMMAND}\` to undo the move, then \`opscrew drift\` to see the differences and \`opscrew provision\` to bring them back in line, and start the move again.`;

/** The same with the old server lost, when nothing needs it to go back. */
const LOST_DRIFT_HINT = `\`${ABORT_COMMAND}\` still undoes the move while no new server exists.`;

/**
 * Step 2: the moves-only plan that renames a cloud old side's server to `module.server_previous`.
 * Any other old side is an address in the move's root, and a lost one keeps its name there: the
 * step is recorded with no plan.
 */
export async function renameStep(session: MoveSession): Promise<RetargetResult | undefined> {
  const { deps } = session;
  const move = moveOf(session);
  const lost = isLostMove(session);
  if (!isCloudProvider(move.from.target.provider) || lost) {
    await saveMove(session, { ...move, step: "renamed" });
    await auditStep(
      session,
      "renamed",
      `nothing to rename: the old side is ${lost ? "lost" : "no server module"}`,
    );
    return undefined;
  }
  // The bucket the move takes along is renamed first in its own root's state.
  const bucketStop = await renameBucket(session);
  if (bucketStop !== undefined) return bucketStop;
  const old = providerWords(previousCloud(move).provider);
  deps.reporter.step(
    `Renaming the current ${old.noun} in the infrastructure state (nothing changes in your cloud)`,
  );
  const files = await useLayout(session, "rename");
  const outcome = await planThenApply(session, {
    action: "rename",
    files,
    check: planBounded({
      lead: "The rename plan would do more than rename resources in the infrastructure state, so OpsCrew stopped. Nothing was changed.",
      move: (m) =>
        m.from.startsWith("module.server.") && m.to.startsWith("module.server_previous."),
      hint: DRIFT_HINT,
    }),
    notes: [
      `This only renames the current ${old.noun} from module.server to module.server_previous in OpsCrew's infrastructure state, so that the new server can take its place. Nothing changes in your cloud.`,
    ],
    costDelta: null,
  });
  if (outcome.kind === "pending") return pendingStop(session, outcome);
  if (outcome.kind === "unchanged") {
    deps.reporter.info("The infrastructure state already uses the move's names.");
  }
  const at = deps.clock.now().toISOString();
  await saveMove(
    session,
    { ...moveOf(session), step: "renamed" },
    outcome.kind === "applied" ? withApply(session.plan, outcome, at) : {},
  );
  await auditStep(session, "renamed", "the live server is module.server_previous in the state");
  return undefined;
}

/**
 * Waits for SSH on the new server, pins its host key and waits for its first-boot setup. The new
 * server holds nothing before the move deploys to it, so a failed first boot is repaired through
 * its provider (FR-3109) when the outputs give its id (`serverId`). An install approved by
 * `--approve <hash>` uses that flag up.
 */
async function waitForNewServer(
  session: MoveSession,
  host: string,
  serverId: string | undefined,
): Promise<void> {
  const { deps, plan } = session;
  const provider = moveProvider(plan.target);
  const profile = providerProfile(provider);
  const target = plan.target;
  const repair: NewServerRepair | undefined =
    serverId === undefined || !isCloudTarget(target)
      ? undefined
      : {
          servers: session.services.servers?.[provider] ?? vpsConnector(provider, deps).servers,
          serverId,
          app: plan.app.name,
          image: target.image,
          // As the create step's files render it: the new server serves the web.
          userData: async () =>
            renderCloudInit({
              sshPublicKey: session.deployKey.publicKeyOpenSsh.trim(),
              checkKeyLine: await renderedCheckKeyLine(
                deps,
                plan,
                `${session.github.owner}/${session.github.repo}`,
              ),
              packages: await firstBootPackages(deps, plan),
              web: true,
            }),
          command: session.command,
          script: `run \`${session.command} --confirm ${plan.app.name}\``,
        };
  const ready = await readyNewServer(deps, {
    host,
    server: `new ${profile.serverNoun}`,
    profile,
    keyFile: session.deployKey.privateKeyFile,
    again: `${continuesHint(RUN_COMMAND)} To remove the new ${profile.serverNoun} instead, run \`${ABORT_COMMAND}\`.`,
    services: session.services,
    ...(repair !== undefined ? { repair } : {}),
  });
  if (ready.installHash !== undefined && ready.installHash === session.approve) {
    session.approve = undefined;
  }
}

/**
 * Step 3 for a cloud new side (`cloudSide`'s `prepare`): the plan that creates the new server as
 * `module.server` next to the old side; its addresses (the new provider's entry of the `servers`
 * output) go to OpsCrew's local state; then SSH, host key, cloud-init.
 */
export async function createStep(session: MoveSession): Promise<RetargetResult | undefined> {
  const { deps } = session;
  const move = moveOf(session);
  const fresh = providerWords(moveProvider(session.plan.target));
  const old = sideWords(move.from.target, "old");
  deps.reporter.step(`Creating the new ${fresh.noun} on ${fresh.name}`);
  const lost = isLostMove(session);
  // With the old side lost, the app's records point at the new server from its creation.
  const files = await useLayout(session, lost ? "finish" : "both");
  const { domain } = session.plan.dns;
  const made = !lost || (await newSideExists(session));
  const bounds = lost ? await balancerBounds(session) : undefined;
  const balancer = lost ? balancerStage(session.plan) : undefined;
  const serves = lost && balancerServes(session.plan);
  if (!made) await beforeLostPlan(session);
  // What a lost server OpsCrew created left at its provider goes with this plan.
  const leaves = lost && isCloudProvider(move.from.target.provider);
  // An edge that takes its origin through its API gets it at the switch.
  const originInRoot = lost && edgeMove(session.plan) && !usesOriginMtls(session.plan);
  const outcome = await planThenApply(session, {
    action: "create",
    files,
    // The approval may have waited: the old server must still be gone right before the apply.
    ...(lost ? { beforeApply: () => requireStillLost(session) } : {}),
    check: lost
      ? lostPlanCheck(session, made, LOST_DRIFT_HINT, bounds)
      : planBounded({
          lead: "The plan for the new server would also change, replace or delete what is already running, so OpsCrew stopped. Nothing was changed.",
          change: (c) =>
            c.action !== "delete" &&
            c.action !== "replace" &&
            !c.address.startsWith("module.server_previous."),
          // State moves change nothing that runs.
          move: () => true,
          hint: DRIFT_HINT,
        }),
    notes: [
      ...(lost
        ? [
            `This creates the new ${fresh.noun} on ${fresh.name} in place of ${old}, which is lost. Nothing on ${old} is asked or changed.`,
            ...(leaves
              ? [
                  `What it deletes is only what ${old} left at ${placeWords(move.from.target)}, such as its firewall and its SSH key${balancer === undefined || serves ? "" : ", and settings of the load balancer that are made anew, which ${domain} doesn't lead to now"}. No server, volume or snapshot is deleted there.`,
                ]
              : []),
            ...(balancer === undefined
              ? []
              : [
                  ...(bounds === undefined || bounds.givenUp.length === 0
                    ? []
                    : [
                        `It takes ${listText(bounds.givenUp.map(serverWords))}, which you gave up, out of the load balancer and its network where ${bounds.givenUp.length === 1 ? "it is" : "they are"} still in them.`,
                      ]),
                  `It also puts the new ${fresh.noun} behind the load balancer in the lost one's place. The load balancer sends it visitors only once the app is healthy there, and nothing changes for your other servers behind it.${serves ? ` ${domain} stays at the load balancer.` : ""}`,
                ]),
            ...(rootSwitches(session.plan) && !edgeMove(session.plan) && !serves
              ? [
                  `It points ${domain} at the new ${fresh.noun} too; the app answers there once OpsCrew has deployed it.`,
                ]
              : []),
            ...(originInRoot
              ? [
                  `It also points ${edgeName(session.plan)}'s origin server at the new ${fresh.noun}; the app answers there once OpsCrew has deployed it.`,
                ]
              : []),
            `The new ${fresh.noun} costs about ${formatMoney(session.plan.cost.monthly)} per month from its creation on${balancer === undefined ? "" : ", with the load balancer you already pay for"}. Once it exists, the move can't be aborted any more.`,
          ]
        : [
            `This creates the new ${fresh.noun} on ${fresh.name} next to ${old}; your app keeps running there.`,
            `The new ${fresh.noun} is billed until the move is finished or aborted: about ${formatMoney(session.plan.cost.monthly)} per month extra while both run.`,
          ]),
      // Backups only the provider's order page prices are not in that price (Contabo's).
      ...orderPageProviders([session.plan.target]).map((provider) =>
        orderPageBackupsText(provider, "that price"),
      ),
      `Then OpsCrew deploys the app there with the deploy workflow and keeps its web server (${EDGE_PROXIES[edgeProxy(session.plan)].label}) stopped until ${lost ? "the app runs" : "traffic is switched to it"}.`,
    ],
    // `opscrew design` refuses during a move: another size means aborting and starting again.
    redesignHint: lost
      ? `Run \`${ABORT_COMMAND}\`, then start the move again and pick another option: \`${RUN_COMMAND} --to ${moveProvider(session.plan.target)} --server-lost ${APP_SERVER} --option <id>\`. The abort removes what was already created.`
      : `Run \`${ABORT_COMMAND}\` (your app keeps running on ${old}), then start the move again and pick another option: \`${RUN_COMMAND} --to ${moveProvider(session.plan.target)} --option <id>\`. Nothing that was already created is removed until you abort.`,
  });
  if (outcome.kind === "pending") {
    return pendingStop(session, outcome, [
      ...(leaves ? ["--confirm", session.plan.app.name] : []),
      ...(session.confirmedOff === true ? ["--confirm-off", APP_SERVER] : []),
    ]);
  }
  if (!made && outcome.kind === "unchanged") requireServerCreated(session, []);
  // The new server is the one on the new provider (a move between clouds changes the provider).
  const next = serverOfProvider(outcome.outputs, moveProvider(session.plan.target));
  if (next === undefined) {
    throw new OpsCrewError(
      "ENGINE_FAILED",
      `The new ${fresh.noun}'s address is unknown after the apply.`,
      { hint: `Run \`${RUN_COMMAND}\` again; it reads the address from the infrastructure state.` },
    );
  }
  // A provider may give the lost server's address again: its host key there is another one now.
  const { from, next: known } = session.servers;
  if (lost && known === undefined && from !== undefined && sameAddress(from, next.address)) {
    await forgetHostKeys(deps, [from.ipv4, from.ipv6]);
  }
  // The address goes to OpsCrew's local state, never into opscrew/plan.yaml.
  await recordNewServer(session, next.address);
  if (originInRoot) await recordEdgeOrigin(session, "new");
  // The new side is billed from its creation, with the setup fee its provider charged when the
  // plan created the server. Nothing to apply means an earlier run's apply created it and stopped
  // before this step ended: the times are recorded now if they weren't, the fee once (031 US4).
  const at = deps.clock.now().toISOString();
  const { plan } = session;
  const created =
    outcome.kind === "unchanged" ||
    createsServer(outcome.changes, providerProfile(moveProvider(plan.target)));
  const fee =
    isCloudTarget(plan.target) && created
      ? await setupFeeOf(deps, plan.target, at, plan.cost.monthly.currency)
      : undefined;
  const charged = (plan.cost.oneTime ?? []).some(
    (paid) => paid.item === fee?.item && Date.parse(paid.at) >= Date.parse(move.startedAt),
  );
  const running = startBilling(plan.cost, at);
  const cost = fee === undefined || charged ? running : withOneTime(running, fee);
  if (outcome.kind === "applied") {
    await savePlan(session, { ...plan, ...withApply(plan, outcome, at), cost });
    await recordAdopted(session);
  } else if (cost !== plan.cost) {
    await savePlan(session, { ...plan, cost });
  }
  await recordPrivateAddress(session, outcome.outputs);
  await waitForNewServer(session, next.address.ipv4, next.id);
  // The new bucket, when the move takes the bucket along.
  const bucketStop = await createBucket(session);
  return bucketStop;
}

/** The new side's choices from the command line that its steps use. */
type SideChoices = Pick<RetargetOptions, "hostKey" | "passwordLogins" | "publicImage">;

/** The new side with the command line's choices and the image the old side runs. */
function newSide(session: MoveSession, options: SideChoices) {
  return moveSide(session, "new", {
    ...options,
    image: (s) => runningImage(s, "so it did not deploy it in your Portainer."),
  });
}

/**
 * Step 3: the new side made ready for the app through its approval (`prepare`): a cloud server's
 * IaC plan, the user's own server's host plan, the Portainer environment checked for its stacks.
 */
export async function prepareStep(
  session: MoveSession,
  options: SideChoices,
): Promise<RetargetResult | undefined> {
  // The version the new side starts with, before anything is created for it.
  await firstDeployInputs(session, "Nothing was created on the new side.");
  await promotionToEnd(session, "Nothing was created on the new side.");
  // A cloud server's plan asks right before its apply; the user's own new side is asked for here.
  if (!isCloudProvider(session.plan.target.provider)) await requireStillLost(session);
  const stop = await newSide(session, options).prepare(session);
  if (stop !== undefined) return stop;
  if (moveOf(session).step === "created") return undefined;
  await saveMove(session, { ...moveOf(session), step: "created" });
  await auditStep(
    session,
    "created",
    `${sideWords(session.plan.target, "new")} is ready for the app`,
  );
  return undefined;
}

/** How to undo the move, for a hint, once it did something. */
function undoesHint(session: MoveSession): string {
  return moveOf(session).step === "started" || onlyForward(session)
    ? ""
    : `; \`${ABORT_COMMAND}\` undoes the move`;
}

/**
 * The image the old side runs (its app container's, a `ghcr.io/…@sha256:…` reference), which a
 * Portainer new side, and the new side of an environment that takes only promotions, deploys: the
 * same version on both sides. `outcome` ends the refusal: what OpsCrew did not do.
 */
async function runningImage(session: MoveSession, outcome: string): Promise<string> {
  if (isLostMove(session)) return lostImage(session, outcome);
  const old = moveSide(session, "old");
  const docker = await old.docker(session);
  try {
    const project = composeProject(old, session.plan);
    const [app] = await docker.client.listContainers([
      `${COMPOSE_PROJECT_LABEL}=${project}`,
      `${COMPOSE_SERVICE_LABEL}=app`,
    ]);
    const image = app?.image;
    if (image === undefined || !/^ghcr\.io\/[^@\s]+@sha256:[0-9a-f]{64}$/.test(image)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew cannot tell which version of the app runs on ${sideWords(moveOf(session).from.target, "old")} (its app container runs no image from GitHub Container Registry by digest), ${outcome}`,
        {
          hint: `Check that the app runs there, then run \`${RUN_COMMAND}\` again${undoesHint(session)}.`,
        },
      );
    }
    return image;
  } finally {
    await docker.close();
  }
}

/**
 * The inputs of the new side's first deploy with the workflow: none for an environment that
 * follows a branch, which builds it. One that takes only promotions builds nothing, so it gets the
 * image the old side runs ({@link imageInputs}); none for a Portainer, whose stacks are applied
 * with that image. A lost server's app that was rolled back starts with that version too, which its
 * workflow deploys while the rollback's pause stays. Read-only: the move asks it before it starts, creates or stores anything.
 * `unchanged` ends its refusals.
 */
export async function firstDeployInputs(
  session: MoveSession,
  unchanged: string,
): Promise<Record<string, string>> {
  const { deps, plan } = session;
  if (plan.target.provider === "portainer") return {};
  // A rolled-back app starts with the version it was rolled back to (105).
  // behind a provider's load balancer with the one its other servers run (126).
  const pinned = isLostMove(session) && (await startsPinned(session, unchanged));
  if (followsBranch(plan) && !pinned) return {};
  const environment = deps.paths.environment;
  const image = await runningImage(
    session,
    `and ${environment} takes only the images \`opscrew promote\` deploys, so OpsCrew has none to start the app with on the new side. ${unchanged}`,
  );
  return deployInputsOf(session, image, unchanged, pinned);
}

/** The inputs that have the deploy workflow deploy `image`, on a server `newMachine` or not. */
export async function deployInputsOf(
  session: MoveSession,
  image: string,
  unchanged: string,
  newMachine = true,
): Promise<Record<string, string>> {
  const { deps, plan, github } = session;
  const environment = deps.paths.environment;
  return imageInputs(
    deps,
    { api: session.githubApi, owner: github.owner, repo: github.repo },
    plan,
    image,
    {
      where: sideWords(moveOf(session).from.target, "old"),
      unchanged,
      newMachine,
      hint: isLostMove(session)
        ? `Choose a new side with the processor of the lost server (${targetArch(moveOf(session).from.target)}), which the app's version is built for, and check that its image is still on GitHub. Then run \`${RUN_COMMAND}\` again${undoesHint(session)}.`
        : `Put a version of the app built for the new side there first (\`opscrew promote --to ${environment}\`), then run \`${RUN_COMMAND}\` again${undoesHint(session)}.`,
    },
  );
}

/** How the deploy workflow reaches a side over SSH: its address and its pinned host key there. */
interface SecretsReach {
  host: string;
  port: number;
  knownHosts: string;
}

/**
 * The known_hosts lines of the user's own server, pinned under its admin login (`login`), named
 * again for where the deploy workflow reaches it: its public address on the login's port.
 */
async function ownKnownHosts(
  session: MoveSession,
  login: { host: string; port: number },
  host: string,
): Promise<string> {
  const lines = await pinnedLines(session, login.host, login.port, host);
  if (lines.length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew has not pinned your server's SSH host key on this computer, so it cannot give it to GitHub Actions' deploys. Nothing was changed.",
      { hint: `Run \`${RUN_COMMAND}\` in a terminal to confirm the key, or pass \`--host-key\`.` },
    );
  }
  return `${lines.join("\n")}\n`;
}

/** The known_hosts lines pinned for `pinned` on `port`, named for `host`; empty without any. */
async function pinnedLines(
  session: MoveSession,
  pinned: string,
  port: number,
  host: string,
): Promise<string[]> {
  const name = knownHostsName(pinned, port);
  const text = (await readTextIfExists(session.deps.paths.files.knownHosts)) ?? "";
  return text
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter(([names]) => names?.split(",").includes(name))
    .map(([, type, key]) => `${knownHostsName(host, port)} ${type} ${key}`);
}

/** `lines` as the secret takes them: it is never empty, and without a key no deploy connects. */
const known = (lines: readonly string[]): string =>
  `${lines.length === 0 ? "# OpsCrew has no host key of this server" : lines.join("\n")}\n`;

/**
 * Where the deploy workflow reaches the `which` side over SSH: a cloud server at its address with
 * its host key pinned (or checked) now, the user's own server at its public address on its
 * login's port, with the key confirmed at its inspection. An old side that is given up (105) can't
 * be asked for its key: the one OpsCrew has is stored, so that a push no longer deploys to the new
 * side, which goes.
 */
async function secretsReach(session: MoveSession, which: MoveServer): Promise<SecretsReach> {
  const target = which === "new" ? session.plan.target : moveOf(session).from.target;
  const address = serverOf(session, which);
  const gone = which === "old" && session.gaveUp !== undefined;
  if (gone && isCloudProvider(target.provider)) {
    return {
      host: address.ipv4,
      port: 22,
      knownHosts: known(await pinnedLines(session, address.ipv4, 22, address.ipv4)),
    };
  }
  if (isCloudProvider(target.provider)) {
    const pinned = await pinHost(session, address.ipv4, target.provider);
    return { host: address.ipv4, port: 22, knownHosts: pinned.knownHostsLines };
  }
  const local = await readServerAddresses(session.deps.paths);
  const login = which === "new" ? local.own : local.retarget?.fromOwn;
  if (login === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew does not know how to reach ${sideWords(target, which)} on this computer: its login is not in .opscrew/server.json. Nothing was changed.`,
      {
        hint: "Run the command on the computer that started the move, or copy its .opscrew/server.json here, then try again.",
      },
    );
  }
  return {
    host: address.ipv4,
    port: login.port,
    knownHosts: gone
      ? known(await pinnedLines(session, login.host, login.port, address.ipv4))
      : await ownKnownHosts(session, login, address.ipv4),
  };
}

/**
 * What the `which` side's deploys need, before anything is stored: its plan, where its server is
 * reached (none in the user's Portainer), the app's environment and the values by their names. A
 * side over SSH gets the deploy key, its address and pinned host key, the app's environment and its
 * off-server copies' login; the user's Portainer gets the build's values only
 * (`portainerDeploySecrets`: the app's own values live in its stack's environment there).
 */
async function sideSecrets(session: MoveSession, which: MoveServer) {
  const { deps } = session;
  const target = sideTarget(session, which);
  // The plan as that side runs the app: its secrets are the ones its deploy workflow reads. The
  // old side's is the bucket being left, when the move takes the bucket along.
  const leaving = which === "old" ? moveOf(session).from.objectStorage : undefined;
  const plan: DeployPlan = {
    ...session.plan,
    target,
    ...(leaving !== undefined
      ? { storage: { ...session.plan.storage, objectStorage: leaving } }
      : {}),
  };
  const words = sideWords(target, which);
  // A bucket that stays where it is (FR-1332) keeps its key (`startMove` checked it is known); a
  // bucket that moves gives each side its own bucket's login.
  const key =
    providerBucket(plan) === undefined
      ? undefined
      : await requireStorageKey(deps, plan, session.services, {
          command: session.command,
          already:
            which === "new"
              ? "The new side is ready; set the key and run the command again to continue the move."
              : "The old side runs again; set the key and run the command again to finish going back.",
        });
  const storage = key === undefined ? {} : { storage: storageLogin(plan, key, session.cloudflare) };
  const portainer = target.provider === "portainer";
  const reach = portainer ? undefined : await secretsReach(session, which);
  let environment: Awaited<ReturnType<typeof buildAppEnvironment>>;
  try {
    // Without a domain, host lists (`ALLOWED_HOSTS`) name the server these secrets point to.
    environment = await buildAppEnvironment(
      deps,
      plan,
      session.services,
      reach?.host,
      portainer ? { portainer: true, ...storage } : storage,
    );
  } catch (error) {
    if (error instanceof OpsCrewError && error.code === "INVALID_INPUT") {
      throw new OpsCrewError(error.code, error.message, {
        // Some name provision, which can't run during a move.
        hint:
          error.hint?.replace("`opscrew provision`", `\`${session.command}\``) ??
          `Correct the file named by OPSCREW_APP_ENV_FILE, or run \`${session.command}\` in a terminal to type the values in.`,
      });
    }
    throw error;
  }
  if (reach === undefined) {
    return { plan, words, reach, environment, values: portainerDeploySecrets({ environment }) };
  }
  const basicAuthEntry = await requireBasicAuthSecret(deps, plan);
  const originToken = await edgeOriginSecret(session);
  // The off-server copies' login, as provision stores it.
  const offsite = await offsiteLogin(session, plan, which);
  const values = deploySecrets({
    plan,
    host: reach.host,
    privateKey: session.deployKey.privateKeyOpenSsh,
    knownHosts: reach.knownHosts,
    ...(offsite === undefined ? {} : { offsite }),
    environment,
    ...(session.site.edge.originTls !== undefined
      ? { originTls: originTlsSecret(session.site.values) }
      : {}),
    ...(basicAuthEntry !== undefined ? { basicAuth: basicAuthEntry } : {}),
    ...(originToken === undefined
      ? {}
      : { edgeOriginToken: formatEdgeOriginTokenSecret(originToken) }),
  });
  return { plan, words, reach, environment, values };
}

/**
 * The off-server copies' login for the `which` side's deploys, as provision stores it. An abort needs
 * none where the old side has it still, and goes on without it.
 */
export async function offsiteLogin(
  session: MoveSession,
  plan: DeployPlan,
  which: MoveServer,
  already = "The deploy secrets were not changed.",
): Promise<string | undefined> {
  const { deps, services, cloudflare, command } = session;
  if (snapshotOffsiteOf(plan) === undefined) return undefined;
  if (which === "old" && secretsOnServer(plan)) return undefined;
  try {
    if ((await knownRecipients(deps.paths))?.[0] === undefined) {
      const { root, environment, app } = deps.paths;
      const provision = `\`opscrew provision${await commandFlags(root, environment, app)}\``;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The copies off the server are encrypted to the age key of the app's recovery copy, and this checkout doesn't name that key. ${already}`,
        {
          hint: `The repository has it in ${SOPS_CONFIG_PATH}: bring that file here with \`git pull\`, then run \`${command}\` again. If the repository never had it, ${provision} makes one while no move is open.`,
        },
      );
    }
    const { values } = await offsiteSetup(deps, plan, services, {
      key: undefined,
      cloudflare,
      command,
      already,
    });
    return offsiteEnvFile(values);
  } catch (error) {
    if (which === "new" || !isUserFacingError(error)) throw error;
    deps.reporter.warn(
      `This computer can't give GitHub the login of the copies off the server (${error.message}), so what GitHub has of it stays. If those copies fail later, run \`opscrew provision\`.`,
    );
    return undefined;
  }
}

/**
 * Stores the deploy secrets for the `which` side after the `github-secrets` approval: the new one
 * at step `deployed`, the old one on abort. For a plan that keeps them on the app's own server only
 * what the build reads goes to GitHub: the new server's store is written before this
 * ({@link writeNewStore}), and the old one's never changed.
 */
export async function storeDeploySecrets(session: MoveSession, which: MoveServer): Promise<void> {
  const { deps } = session;
  const { plan, words, reach, environment, values } = await sideSecrets(session, which);
  const onServer = secretsOnServer(plan);
  deps.reporter.step(
    onServer
      ? `Storing at GitHub what the build for ${words} reads`
      : `Pointing the GitHub deploy secrets at ${words}`,
  );
  try {
    if (reach === undefined) {
      await setDeploySecrets(deps, session.github, plan, values, environment.names, "retarget", {
        record: PORTAINER_SECRETS_RECORD,
      });
    } else {
      await setDeploySecrets(deps, session.github, plan, values, environment.names, "retarget", {
        ...(onServer ? { restOnServer: true as const, about: REST_ON_SERVER } : {}),
        // The extra servers stay where they are: their address and host key secrets stay too.
        keep: [
          ...(plan.servers ?? []).flatMap((server) =>
            Object.values(serverDeploySecrets(server.name)),
          ),
          ...(snapshotOffsiteOf(plan) === undefined ? [] : [OFFSITE_ENV_SECRET]),
        ],
        // The scheduled check reads each server's disk over SSH with its key: its list follows, as
        // provision stores it.
        ...(plan.observability?.check?.enabled === true && checkReachesOverSsh(plan)
          ? {
              checkServer: checkServerSecret(
                await checkServerEntries(deps, plan, {
                  host: reach.host,
                  port: reach.port,
                  user: "deploy",
                  knownHosts: reach.knownHosts,
                }),
              ),
            }
          : {}),
      });
    }
  } catch (error) {
    if (error instanceof OpsCrewError && error.code === "APPROVAL_REFUSED") {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        onServer
          ? "What the build reads was not stored at GitHub, so nothing was deployed."
          : `The deploy secrets were not changed, so they still point to ${which === "new" ? "the old side" : "the new side"}.`,
        { hint: `Run \`${session.command}\` again when you are ready.` },
      );
    }
    throw error;
  }
  // The values the new server's store had are on record since; the old one's are the app's again.
  const appEnv = values[DEPLOY_SECRETS.appEnv];
  if (onServer && which === "old" && appEnv !== undefined) {
    const buildEnv = values[DEPLOY_SECRETS.buildEnv];
    await recordStoredValues(deps, plan, {
      appEnv,
      ...(buildEnv === undefined ? {} : { buildEnv }),
    });
  }
  await auditMove(session, {
    kind: "secret-set",
    action: "point deploy secrets",
    target: `${session.github.owner}/${session.github.repo}`,
    decision: "approved",
    detail: onServer
      ? `GitHub has what the build for ${words} reads; the deploy secrets are on that server`
      : `deploy secrets point to ${words}`,
  });
}

/** Line endings and the trailing newline do not count when two workflows are compared. */
export function normalised(text: string): string {
  return text.replace(/\r\n/g, "\n").trimEnd();
}

/** Fetch the branch once so all referenced scripts are read from the same fetched tree. */
export async function deploymentBranchFiles(
  session: Pick<MoveSession, "deps">,
  branch: string,
): Promise<(path: string) => Promise<string | undefined>> {
  return (await deploymentBranchSnapshot(session.deps, branch)).read;
}

/**
 * The files a side's deploy reads from the repository: the deploy workflow and the runtime files
 * it uploads to a server (Compose files, the edge's sites) or Portainer's stack template, which
 * share the path `<runtimeDir>/compose.yaml`.
 */
function deployFiles(files: readonly RenderedFile[]): RenderedFile[] {
  return files.filter((file) => file.kind === "workflow" || file.kind === "runtime");
}

/** Where a side's deploy files stand on GitHub against the ones a plan renders. */
export type DeployFilesProposal =
  | { kind: "merged" }
  | { kind: "proposed"; merge: string; branch: string; prUrl?: string | undefined }
  | { kind: "waiting"; why: string[]; branch: string };

/** Inputs for {@link proposeRenderedDeployFiles} (session-free GitHub deploy-file proposal). */
export interface ProposeRenderedDeployFilesInput {
  readonly deps: PhaseDeps;
  readonly git: GitClient;
  readonly github: GitHubSetup;
  readonly plan: DeployPlan;
  /** Rendered files for `plan` (filtered to `workflow` and `runtime` files here). */
  readonly files: readonly RenderedFile[];
  /** Optional target deploy branch override (defaults to `workflowBranch(plan, github.defaultBranch)`). */
  readonly branch?: string | undefined;
  /** Optional branch file reader (defaults to fetching `branch` via {@link deploymentBranchSnapshot}). */
  readonly readBranchFile?: ((path: string) => Promise<string | undefined>) | undefined;
  /** Phase recorded in `publishDeploySetup` (default `"retarget"`). */
  readonly phase?: PublishPhase | undefined;
  /** Skip the unmigrated game runtime-switch guard for `opscrew game migrate`'s own pull requests. */
  readonly allowGameRuntimeSwitch?: boolean | undefined;
}

/**
 * Session-free GitHub part of {@link proposeDeployFiles}: compares `files`' deploy files against
 * the deploy branch (preserving newer image/action pins), writes differing files, and publishes
 * them in one pull request. Returns `merged` when the branch already holds them all, `proposed`
 * when a pull request (or branch) was opened, or `waiting` when an earlier pull request is in the
 * way.
 */
export async function proposeRenderedDeployFiles(
  input: ProposeRenderedDeployFilesInput,
): Promise<DeployFilesProposal> {
  const { deps, git, github, plan, files } = input;
  const branch = input.branch ?? workflowBranch(plan, github.defaultBranch);
  const effectivePlan: DeployPlan =
    input.branch !== undefined && input.branch !== plan.cicd.branch
      ? { ...plan, cicd: { ...plan.cicd, branch: input.branch } }
      : plan;
  const read = input.readBranchFile ?? (await deploymentBranchSnapshot(deps, branch)).read;
  const differing: RenderedFile[] = [];
  for (const file of deployFiles(files)) {
    const committed = await read(file.path);
    const prepared = prepareRenderedFile(file, committed, deps.version);
    if (committed === undefined || !sameRenderedCopy(committed, prepared)) {
      differing.push(prepared);
    }
  }
  if (differing.length === 0) return { kind: "merged" };
  await writeRenderedFiles(deps.paths.root, differing, { version: deps.version });
  try {
    const published = await publishDeploySetup(deps, {
      git,
      github,
      plan: effectivePlan,
      paths: differing.map((file) => file.path),
      push: true,
      phase: input.phase ?? "retarget",
      ...(input.allowGameRuntimeSwitch === true ? { allowGameRuntimeSwitch: true } : {}),
    });
    return {
      kind: "proposed",
      branch,
      ...(published.prUrl !== undefined ? { prUrl: published.prUrl } : {}),
      merge: published.prUrl
        ? `Merge ${published.prUrl}`
        : `Push the branch ${published.branch} and merge it into ${branch}`,
    };
  } catch (error) {
    if (!(isUserFacingError(error) && error.code === "PHASE_PRECONDITION")) throw error;
    return {
      kind: "waiting",
      branch,
      why: [
        deps.redactor.redact(error.message),
        ...(error.hint !== undefined ? [deps.redactor.redact(error.hint)] : []),
      ],
    };
  }
}

/**
 * Proposes `plan`'s rendered deploy files that GitHub's branch does not hold in one pull request
 * (newer image and action pins there, Dependabot's, are kept): `merged` when it holds them all. `waiting`
 * when an earlier run's pull request is in the way (this clone is on its branch). `login` is the
 * slot of the user's own server whose SSH port the workflow uses.
 */
export async function proposeDeployFiles(
  session: MoveSession,
  plan: DeployPlan,
  login: "own" | "fromOwn" = "own",
): Promise<DeployFilesProposal> {
  return proposeRenderedDeployFiles({
    deps: session.deps,
    git: session.git,
    github: session.github,
    plan,
    files: await renderFiles(session, undefined, plan, login),
    phase: "retarget",
  });
}

/**
 * True when the move's new side renders other deploy files than the old side (the workflow's SSH
 * port or build runner's architecture, Portainer's workflow and stack template against a server's
 * Compose and edge files): GitHub's must change for the new side's deploys. Asked while the old
 * side's login is still set aside.
 */
export async function deployFilesChanged(session: MoveSession): Promise<boolean> {
  const { plan } = session;
  const move = moveOf(session);
  if (isManagedCloudProvider(move.from.target.provider)) return true;
  const oldPlan: DeployPlan = {
    ...plan,
    target: oldSideTarget(move),
    deploy: move.from.deploy,
    tuning: move.from.tuning,
    snapshots: snapshotsBeforeMove(plan),
    app: { ...plan.app, ...(move.from.build !== undefined ? { build: move.from.build } : {}) },
  };
  const old = new Map(
    deployFiles(await renderFiles(session, undefined, oldPlan, "fromOwn")).map((file) => [
      file.path,
      normalised(file.content),
    ]),
  );
  return deployFiles(await renderFiles(session)).some(
    (file) => old.get(file.path) !== normalised(file.content),
  );
}

/**
 * True when the deploy workflow on GitHub's branch doesn't know a move's marker (FR-3027): an
 * earlier OpsCrew committed it, so its start script runs the release command and starts the app on
 * a server whose data the move hasn't copied yet. A workflow OpsCrew can't read there is left to
 * its dispatch, as before.
 */
async function workflowIgnoresMarker(session: MoveSession): Promise<boolean> {
  const { plan } = session;
  const branch = workflowBranch(plan, session.github.defaultBranch);
  const committed = await readWorkflowScripts(plan, await deploymentBranchFiles(session, branch));
  return committed !== undefined && !committed.includes(MOVE_WAITING);
}

/**
 * Before the new side's first deploy: when its deploy files (the workflow, the runtime files the
 * deploy uploads or Portainer's stack template) differ from the old side's, or when the move waits
 * for its data on a server (`waits`) and GitHub's workflow doesn't know the marker
 * ({@link workflowIgnoresMarker}), GitHub's branch must hold the new ones first. Until it does,
 * they go into a pull request and the move stops; the next run continues once it is merged.
 */
async function deployFilesStop(
  session: MoveSession,
  waits: boolean,
): Promise<RetargetResult | undefined> {
  const changed = await deployFilesChanged(session);
  if (!changed && !(waits && (await workflowIgnoresMarker(session)))) return undefined;
  return deployFilesProposal(session, changed);
}

/**
 * Before the maintenance window on a server (FR-3027): its deploy of the app on the copied data
 * needs GitHub's workflow to know the move's marker. One that doesn't goes into the same pull
 * request as {@link deployFilesStop}'s, and the move stops before any change.
 */
export async function markerWorkflowStop(
  session: MoveSession,
): Promise<RetargetResult | undefined> {
  if (!(await workflowIgnoresMarker(session))) return undefined;
  return deployFilesProposal(session, false);
}

/**
 * Proposes the new side's deploy files that GitHub's branch does not hold, and stops until they
 * are merged: they differ from the old side's (`changed`), or GitHub's workflow is an earlier
 * OpsCrew's, without the move's marker. With `promoted`, the deploys are paused for a database's
 * promotion, whose files these are too. Nothing to propose: `undefined`.
 */
async function deployFilesProposal(
  session: MoveSession,
  changed: boolean,
  promoted = false,
): Promise<RetargetResult | undefined> {
  const { deps, plan } = session;
  const move = moveOf(session);
  const words = sideWords(plan.target, "new");
  deps.reporter.step(`Checking the deploy files for ${words} on GitHub`);
  const proposal = await proposeDeployFiles(session, plan);
  if (proposal.kind === "merged") return undefined;
  const differs = changed
    ? `The deploy files for ${words} differ from those on ${proposal.branch}`
    : `The deploy workflow on ${proposal.branch} is an earlier OpsCrew's, which ${
        isLostMove(session) && !copiesData(plan)
          ? `checks the app through its address, where ${words} may not answer yet`
          : `would run the release command and start the app on ${words} before ${isLostMove(session) ? "its data is back" : "the move copies its data"} there`
      }`;
  // The restore of a lost server's copy, right after the deploy, needs its key.
  const next = move.lost?.restore === undefined ? RUN_COMMAND : `${RUN_COMMAND} --key-file <file>`;
  // A rollback's pin outlives a move to a Portainer, so merging alone deploys nothing there.
  const pause = promoted ? undefined : await readableDeployPause(session.github, plan);
  const { root, environment, app } = deps.paths;
  const merged =
    pause?.reason === "rollback"
      ? `\`opscrew rollback\` holds the app at an earlier version, so merging deploys nothing. Pushes deploy to ${words} once you run \`opscrew rollback --resume${await commandFlags(root, environment, app)}\`.`
      : `once it is merged, every push deploys to ${words}, where the deploy secrets point now.`;
  return {
    step: move.step,
    done: false,
    next:
      proposal.kind === "waiting"
        ? [
            `${differs}, and they are not merged yet: ${proposal.why.join(" ")}`,
            `Once they are merged, run \`${next}\` again to deploy the app there and continue the move.`,
          ]
        : [
            promoted
              ? `${differs}. ${proposal.merge}: the deploys stay paused for the database's promotion, so merging deploys nothing.`
              : `${differs}. ${proposal.merge}: ${merged}`,
            `Then run \`${next}\` again to ${promoted ? "end that pause, " : ""}deploy the app there and continue the move${onlyForward(session) ? "" : ` (\`${ABORT_COMMAND}\` undoes it)`}.`,
          ],
  };
}

/** One run of the deploy workflow for the new side, and what its messages say. */
export interface DeployRun {
  /**
   * The dispatch's inputs: none to build the branch, the image's digest to deploy it alone (with
   * its tag in an environment that takes only promotions).
   */
  inputs: Record<string, string>;
  /** What the run is for, after "Running the deploy workflow (<file> on <branch>) ". */
  purpose: string;
  /** Said after a failure: where the users are served. */
  still: string;
  /** What to do after a failed run, before it is run again. */
  hint: string;
}

/**
 * The run of the deploy workflow before the copy (step `deployed`) with `inputs`
 * ({@link firstDeployInputs}): a build of the branch, or the image the old side runs, whose deploy
 * on a server that waits for the move's data brings up only the image and the services.
 */
function firstDeploy(session: MoveSession, inputs: Record<string, string>): DeployRun {
  const words = sideWords(session.plan.target, "new");
  if (isLostMove(session)) {
    return {
      inputs,
      purpose: `for ${words}`,
      still: "Your app stays offline until this deploy succeeds. Nothing else changed.",
      hint: `Open the run to see what failed and push a fix (deploys now go to ${words}), then run \`${RUN_COMMAND}\` again: it deploys again.`,
    };
  }
  return {
    inputs,
    purpose: `for ${words}`,
    still: `The app on ${sideWords(moveOf(session).from.target, "old")} still serves your users. Nothing else changed.`,
    hint: `Open the run to see what failed and push a fix (deploys now go to ${words}), then run \`${RUN_COMMAND}\` again. To go back instead, run \`${ABORT_COMMAND}\`.`,
  };
}

/** Inputs for {@link dispatchAndWaitDeployWorkflow} (session-free GitHub deploy dispatch). */
export interface DispatchDeployWorkflowInput {
  readonly deps: Pick<PhaseDeps, "audit" | "paths" | "reporter" | "redactor">;
  readonly github: {
    readonly api: Pick<
      RetargetGitHubApi,
      "dispatchWorkflow" | "waitForWorkflowRun" | "getRepoVariable"
    >;
    readonly owner: string;
    readonly repo: string;
  };
  readonly plan: DeployPlan;
  readonly how: DeployRun;
  /** Audit phase (default `"retarget"`). */
  readonly phase?: PhaseName | undefined;
  /** Command named in failure hint when dispatch/wait fails (default `RUN_COMMAND`). */
  readonly againCommand?: string | undefined;
  /**
   * Abort command named in failure hint when dispatch/wait fails (default `ABORT_COMMAND`); null
   * when the move can't be undone any more.
   */
  readonly abortCommand?: string | null | undefined;
  /** Optional custom audit writer (defaults to `deps.audit.append` with `actor: "opscrew"`). */
  readonly recordAudit?:
    | ((entry: Omit<AuditInput, "actor" | "phase">) => Promise<void>)
    | undefined;
}

/**
 * Session-free GitHub part of {@link runDeployWorkflow}: dispatches `plan`'s deploy workflow on
 * its branch with `how.inputs`, audits dispatch and completion, and waits for success.
 */
export async function dispatchAndWaitDeployWorkflow(
  input: DispatchDeployWorkflowInput,
): Promise<void> {
  const { deps, plan, how } = input;
  const { api: githubApi, owner, repo } = input.github;
  const phase = input.phase ?? "retarget";
  const again = input.againCommand ?? RUN_COMMAND;
  const abort = input.abortCommand === undefined ? ABORT_COMMAND : input.abortCommand;
  const undo = abort === null ? "" : `, or \`${abort}\` to undo the move`;
  const recordAudit =
    input.recordAudit ??
    ((entry: Omit<AuditInput, "actor" | "phase">) =>
      deps.audit.append({ actor: "opscrew", phase, ...entry }));

  const workflowFile = posix.basename(plan.cicd.workflowPath);
  const branch = plan.cicd.branch;
  const digest = how.inputs[ROLLBACK_INPUTS.digest];
  const paused = {
    branch,
    digest: digest !== undefined,
    unchanged: how.still,
    next: `Then run \`${again}\` again${undo}.`,
  };
  await requireDeploysRun(deps, input.github, plan, paused);
  deps.reporter.step(`Running the deploy workflow (${workflowFile} on ${branch}) ${how.purpose}`);
  let run: Awaited<ReturnType<typeof githubApi.waitForWorkflowRun>>;
  try {
    // Recorded as soon as GitHub accepts the dispatch, before any wait for its run.
    const { runId } = await startWorkflow(
      deps,
      plan,
      githubApi,
      owner,
      repo,
      workflowFile,
      branch,
      how.inputs,
      () =>
        recordAudit({
          kind: "provider-call",
          action: "dispatch workflow",
          target: `${owner}/${repo}`,
          detail: `${workflowFile} on ${branch}${digest === undefined ? "" : ` with ${digest}`}`,
        }),
    );
    run = await githubApi.waitForWorkflowRun(owner, repo, {
      workflowFile,
      ref: branch,
      runId,
      timeoutMs: deployWaitMs(plan),
      // In the maintenance window the app is offline while a reviewer is awaited.
      onWaiting: (url: string) =>
        deps.reporter.info(
          `The deploy run waits in GitHub for a required reviewer: approve it at ${url}. OpsCrew follows the run until it ends.`,
        ),
    });
  } catch (error) {
    throw new OpsCrewError(
      codeOf(error),
      deps.redactor.redact(`Running the deploy workflow failed: ${reasonOf(error)}. ${how.still}`),
      {
        hint: `${hintOf(error)}Check the workflow in your repository's Actions tab, then run \`${again}\` again${undo}.`,
      },
    );
  }
  const ok = run.conclusion === "success";
  await recordAudit({
    kind: "provider-call",
    action: "deploy workflow",
    target: run.htmlUrl,
    decision: ok ? "approved" : "refused",
    detail: `workflow run ${run.id} finished: ${run.conclusion ?? "no result"}`,
  });
  if (!ok) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The deploy workflow did not succeed (${run.conclusion ?? "no result"}): ${run.htmlUrl}. ${how.still}`,
      { hint: how.hint },
    );
  }
  await requireDeploysRun(deps, input.github, plan, { ...paused, ran: true });
  deps.reporter.success(`The deploy workflow succeeded (${run.htmlUrl}).`);
}

/** Dispatches the deploy workflow on its branch for `how` and waits for it to succeed. */
export async function runDeployWorkflow(session: MoveSession, how: DeployRun): Promise<void> {
  return dispatchAndWaitDeployWorkflow({
    deps: session.deps,
    github: {
      api: session.githubApi,
      owner: session.github.owner,
      repo: session.github.repo,
    },
    plan: onWorkflowBranch(session.plan, session.github.defaultBranch),
    how,
    phase: "retarget",
    againCommand: RUN_COMMAND,
    abortCommand: onlyForward(session) ? null : ABORT_COMMAND,
    recordAudit: (entry) => auditMove(session, entry),
  });
}

/**
 * `.opscrew/retarget-deployed.json`: the move (its `startedAt`) whose new side the deploy workflow
 * deployed, while step `deployed` is not recorded yet. Machine-local.
 */
function deployedFile(session: Pick<MoveSession, "deps">): string {
  return join(session.deps.paths.stateDir, "retarget-deployed.json");
}

/** Makes the next run deploy the new side again: what its first deploy must start has changed. */
export async function forgetDeployed(session: Pick<MoveSession, "deps">): Promise<void> {
  await rm(deployedFile(session), { force: true });
}

/** True when the deploy workflow already deployed this move's new side. */
async function deployedInThisMove(session: MoveSession): Promise<boolean> {
  const startedAt = await readValidJson(deployedFile(session), z.string());
  return startedAt === moveOf(session).startedAt;
}

/**
 * On a server, when the move has no data to copy: the marker says `copied` until the switch is
 * settled (`settleSwitch`). The deploys start the app there but don't check it through its domain,
 * which still leads to the old side, nor say that the version is live (#509).
 */
async function leaveCheckToMove(session: MoveSession, side: MoveSide, words: string) {
  if (side.markMove === undefined) return;
  await side.markMove(session, "copied");
  await auditMove(session, {
    kind: "remote-exec",
    action: "leave the app's check to the move",
    target: words,
    decision: "approved",
    detail: `the deploys on ${words} start the app, and the move checks it there until the switch`,
  });
}

/**
 * Step 4: with a private network, the new app server joins it first (`joinMoveNetwork`); on a
 * server, the marker that holds the app for the data the move copies (FR-3027), or that leaves its
 * check to the move when it copies none ({@link leaveCheckToMove}), before the
 * deploy secrets point to the new side (a server's over SSH, or the build values for the user's
 * Portainer), so every deploy there sees it; deploy files that differ for the new side wait for
 * their pull request first (before the secrets, when a database's promotion pauses the deploys,
 * whose pause ends here: `promotion.ts`); then the new side's deploy: on a server the deploy
 * workflow puts the app there (at the marker, only its image and services), and the side checks it
 * and stops its edge until the switch; in Portainer its stacks are applied with the version the old side runs;
 * then self-hosted monitoring's host plans for the new app server (`moveMonitoring`).
 */
export async function deployStep(
  session: MoveSession,
  options: SideChoices,
): Promise<RetargetResult | undefined> {
  const { deps, plan } = session;
  const side = newSide(session, options);
  const portainer = side.kind === "portainer";
  if (!portainer && session.servers.next === undefined) {
    // A step `created` always has the address; the create step reads it from the state again.
    await saveMove(session, { ...moveOf(session), step: "renamed" });
    return { step: "renamed", done: false, next: [`Run \`${RUN_COMMAND}\` again.`] };
  }
  // What an earlier command left when the server was lost: the new side exists now, and the deploy
  // secrets below hold the values a rotation ends with.
  if (isLostMove(session)) await endLostLeftovers(session);
  // The version it starts with, read before anything is stored: a promotion since the server was
  // created may have changed what the old side runs.
  const deployed = portainer || (await deployedInThisMove(session));
  const inputs = deployed
    ? {}
    : await firstDeployInputs(session, "No GitHub secret was changed and nothing was deployed.");
  const promotion = deployed
    ? undefined
    : await promotionToEnd(session, "No GitHub secret was changed and nothing was deployed.");
  // The new app server joins the private network before the deploy, so the app reaches its
  // services on the extra servers.
  const joined = await joinMoveNetwork(session);
  if (joined !== undefined) return joined;
  const balanced = await joinBalancerNetwork(session);
  if (balanced !== undefined) return balanced;
  const certificate = await newOriginCertificate(session);
  if (certificate !== undefined) return certificate;
  const words = sideWords(plan.target, "new");
  // A server's deploys bring up only the image and the services until the window copied the data.
  const waits = side.markMove !== undefined && copiesData(plan);
  if (!waits) await leaveCheckToMove(session, side, words);
  if (waits) {
    await holdCopies(session, true);
    await side.markMove?.(session, "waiting");
    await auditMove(session, {
      kind: "remote-exec",
      action: "hold the app for its data",
      target: words,
      decision: "approved",
      detail: `the deploys on ${words} bring up only the app's image and services until the move copied its data`,
    });
  }
  // The branch has to hold every file of the promoted app before anything lets it deploy.
  if (promotion !== undefined) {
    const pending = await deployFilesProposal(session, true, true);
    if (pending !== undefined) return pending;
  }
  // Its deploy secrets, before its runner can take a deploy that reads them.
  if (secretsOnServer(plan)) {
    const { plan: there, values, environment } = await sideSecrets(session, "new");
    const stored = await writeNewStore(session, side, {
      plan: there,
      secrets: values,
      variableNames: environment.names,
    });
    if (stored !== undefined) return stored;
  }
  // With the server's runner its label, and no secret, decides which server takes a deploy. It goes
  // before the secrets do: a push GitHub holds meanwhile was queued with the old side's values, and
  // an abort lets it run there.
  const runner = await moveRunnerLabel(session, side);
  if (runner !== undefined) return runner;
  const where = {
    host: portainer ? PORTAINER_SECRETS_RECORD : newServer(session).ipv4,
    owner: session.github.owner,
    repo: session.github.repo,
  };
  // Ones an earlier run stored may be from before the promotion.
  if (promotion === undefined && (await deploySecretsStoredFor(deps, plan, where))) {
    deps.reporter.info(
      secretsOnServer(plan)
        ? "GitHub has what the build reads already."
        : `The GitHub deploy secrets already point to ${words}.`,
    );
  } else {
    await storeDeploySecrets(session, "new");
  }
  if (promotion === undefined) {
    const pending = await deployFilesStop(
      session,
      // An earlier OpsCrew's workflow doesn't know the marker, and its check through the app's
      // domain can only fail while that leads to a lost server (105).
      waits || (isLostMove(session) && side.markMove !== undefined),
    );
    if (pending !== undefined) return pending;
  } else {
    await endPromotionPause(session);
  }
  // A script that stopped after the deploy (at a host plan's hash) does not deploy again.
  if (!deployed) {
    await runDeployWorkflow(session, firstDeploy(session, inputs));
    await writeFileAtomic(deployedFile(session), `${JSON.stringify(moveOf(session).startedAt)}\n`);
  }
  const stop = await side.deploy(session);
  if (stop !== undefined) return stop;
  // Self-hosted monitoring on the new app server (and the stack's own server), once the deploy
  // made the networks Alloy joins; the other servers' Alloy follows after the window.
  const stack = monitoringServerName(plan);
  if (stack !== undefined) {
    const monitored = await moveMonitoring(session, plan, () => sideServer(session, "new"), {
      servers: [APP_SERVER, stack],
    });
    if (monitored !== undefined) return monitored;
  }
  // The bucket's first copy, before the maintenance window (which copies only what changed).
  const bucket = movingBucket(plan);
  if (bucket !== undefined) await copyBucket(session, "copy", await bucketKeys(session, bucket));
  await saveMove(session, { ...moveOf(session), step: "deployed" });
  await forgetDeployed(session);
  if (waits) {
    deps.reporter.success(
      `The app's image and services are ready on ${words}; the app starts there once its data is ${isLostMove(session) ? "back." : "copied, and the old side still serves users."}`,
    );
    await auditStep(session, "deployed", `the app's image and services ready on ${words}`);
  } else {
    deps.reporter.success(
      isLostMove(session)
        ? `The app runs on ${words}; its users reach it once its web server starts.`
        : `The app runs on ${words}; the old side still serves users.`,
    );
    await auditStep(session, "deployed", `app deployed and healthy on ${words}`);
  }
  return undefined;
}
