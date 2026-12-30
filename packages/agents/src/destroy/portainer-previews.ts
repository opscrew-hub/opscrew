/**
 * `opscrew destroy --env <preview>` for previews on a Docker Swarm in the user's Portainer (feature
 * 113, plan.md D7, term 5): the preview gate takes no more requests and removes every preview with
 * its data, then its own stack goes, then the Cloudflare Tunnel its connector ran for, then the
 * token GitHub had. The Swarm, Portainer and every other stack stay.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { inspectPreviewGate, planPreviewGateRemoval } from "@opscrew/connector-portainer";
import type { ApprovalRecord, ResourceChange } from "@opscrew/contracts";
import { plural } from "@opscrew/core";
import { portainerTarget, previewRecipeDir, previewWorkflowPath } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { swarmPinFile } from "../portainer/swarm";
import { removeGate, requireAdminToken } from "../previews/gate-stack";
import { forgetPreviewGateToken } from "../previews/gate-tokens";
import { requirePortainerConnection, requirePortainerToken } from "../provision/portainer";
import { hasDeployment, hasState, inspectRecordedPortainer } from "../shared";
import {
  applyCloudflareRemoval,
  approveCloudflareRemoval,
  type CloudflareRemoval,
  type CloudflareRemovalWords,
  COMMAND,
  checkCloudflare,
  containerImagesLeft,
  deploySecretsLeft,
  nothingDeployed,
  onGitHub,
  previewCloudflareRemoval,
  recordTeardown,
  removeDeploySecrets,
  requireInfraCode,
  resolveGitHub,
  setupEngine,
  teardownScope,
  teardownStateNotHere,
  teardownSummary,
} from "./common";
import { confirmDeletion, deletionSession, discardPlan } from "./deletion";
import { approveTeardown, forgetLocalStackFiles, requireNoStackBlockers } from "./portainer";
import {
  applySharedRemoval,
  planSharedRemoval,
  removalDetails,
  removeSharedOnly,
} from "./shared-rules";
import { destroyConfirmPrompt } from "./texts";
import type { DestroyOptions, DestroyResult } from "./types";

const STAYS =
  "Your Docker Swarm, Portainer itself and every stack OpsCrew did not create for these previews stay as they are.";

const WORDS: CloudflareRemovalWords = {
  what: "Cloudflare Tunnel of the previews, its DNS records and Access",
  place: "your Portainer",
  tunnelAfter:
    "Cloudflare deletes a tunnel only after its connector has stopped, and the connector runs in the preview gate's stack,",
  stays: STAYS,
};

/** Why every preview goes with the gate, said in the approval. */
const WITH_DATA =
  "Every preview is removed with its data: its databases and files are deleted for good. OpsCrew takes no backup of a preview.";

/**
 * Removes the previews behind the preview gate of `plan` (see the module's comment), each step only
 * after the one before succeeded. Everything is shown and confirmed once with the typed
 * `<app>-<env>`; the gate's removal is approved by its hash with `allowDestroy`. A run that stopped
 * part-way goes on where it stopped.
 */
export async function destroyGatePreviews(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DestroyOptions,
): Promise<DestroyResult> {
  const services = options.services ?? {};
  const portainer = services.portainer ?? {};
  const name = plan.app.name;
  const stateHere = await hasState(deps.paths);
  if (!hasDeployment(plan) && !(stateHere && plan.deployment.destroyedAt === undefined)) {
    // A run that only planned the gate made a token for it, which would count as a gate's.
    if (options.planOnly !== true) await forgetPreviewGateToken(deps.paths);
    // Only what a stopped provision left in OpsCrew's shared Cloudflare rules, when any.
    const removed = await removeSharedOnly(deps, plan, services, options.planOnly);
    if (removed !== undefined) return removed;
    throw nothingDeployed(plan);
  }
  // 1. The state of the tunnel, without which it can't be removed, and the code it is described in.
  if (!stateHere) throw await teardownStateNotHere(deps.paths.root, plan);
  await requireInfraCode(deps, plan, "the removal of the previews' Cloudflare Tunnel");
  const connection = await requirePortainerConnection(deps, plan);

  // 2. Access, and what the Swarm runs (read-only).
  deps.reporter.step(
    `Checking your Portainer, Cloudflare${onGitHub(plan) ? " and GitHub" : ""} access`,
  );
  const token = requirePortainerToken(deps);
  await checkCloudflare(deps, plan, services);
  const github = await resolveGitHub(deps, plan, services);
  const target = portainerTarget(plan.target);
  const { client, facts } = await inspectRecordedPortainer(deps, {
    plan,
    target,
    connection,
    token,
    client: portainer.client,
    step: "Inspecting your Portainer (read-only)",
    phase: "provision",
    detail: "destroy",
  });
  requireAdminToken(facts, COMMAND);
  const { environmentId } = target;
  const gate = planPreviewGateRemoval(await inspectPreviewGate(client, environmentId, name), {
    app: name,
    environmentId,
  });
  requireNoStackBlockers(gate, `the previews of ${name}`);
  const work = gate.changes.filter(({ state }) => state === "change");

  // 3. What goes, shown and confirmed once.
  const scope = teardownScope(deps, plan, "portainer", options.planOnly);
  const setup = await setupEngine(deps, plan, options);
  const session = deletionSession(scope, { ...setup, dir: join(deps.paths.root, plan.infra.dir) });
  const { resources, confirmed } = await previewCloudflareRemoval(session, WORDS);
  const shared = await planSharedRemoval(deps, plan, services);
  const cloudflarePlan = removalDetails(shared);
  const titles = work.map(({ title }) => title);
  deps.reporter.info(teardownSummary({ resources, removed: titles, words: WORDS }));
  if (cloudflarePlan !== undefined) deps.reporter.info(cloudflarePlan);
  if (work.length > 0) deps.reporter.warn(WITH_DATA);
  await confirmDeletion(
    scope,
    {
      name,
      confirmPrompt: destroyConfirmPrompt(name, "portainer"),
      provider: "portainer",
      deleteProtection: false,
      resources,
      snapshot: false,
      ...(work.length > 0 ? { dataWarning: WITH_DATA } : {}),
      stackChanges: titles,
      ...(cloudflarePlan === undefined ? {} : { cloudflarePlan }),
    },
    options.confirm,
  );

  // 4. Both are approved before anything changes; the gate goes first, for the tunnel's connector.
  let destroyed: ResourceChange[] = [];
  let removal: CloudflareRemoval | undefined;
  let gateApproval: ApprovalRecord | undefined;
  let stackHash: string | undefined;
  let kept: string[] = [];
  try {
    if (resources.length > 0) {
      removal = await approveCloudflareRemoval(session, {
        confirmed,
        appChanges: work.length > 0,
        words: WORDS,
      });
    }
    if (work.length > 0) {
      const approved = await approveTeardown(deps, {
        plan: gate,
        environment: facts.environment?.name,
        name,
        intro: [
          `This removes the previews of ${name} and the gate that starts them from your Docker Swarm.`,
          WITH_DATA,
          "GitHub Actions can start no preview from then on.",
          STAYS,
        ],
        refused: `The removal of the previews of ${name} was not approved, so nothing in your Portainer was changed and nothing in Cloudflare was deleted.`,
      });
      kept = await removeGate(deps, {
        client,
        approved,
        phase: "provision",
        services: portainer,
        again: COMMAND,
      });
      gateApproval = approved.approval;
      stackHash = approved.hash;
      deps.reporter.success(`Removed the previews of ${name} and their gate from your Portainer.`);
    }
    if (removal !== undefined) {
      destroyed = await applyCloudflareRemoval(session, removal, services.sleep);
    }
  } finally {
    // Never left behind for a later apply (applyCloudflareRemoval deletes it, too).
    if (removal !== undefined) await discardPlan(removal.summary);
  }
  const sharedApproval = await applySharedRemoval(deps, plan, shared);

  // 5. The token in GitHub, then what this computer kept for the gate.
  const secretsRemoved = await removeDeploySecrets(deps, github, {
    plan,
    done: "The previews are removed from your Portainer and Cloudflare.",
    reach: "your Portainer",
  });
  await forgetPreviewGateToken(deps.paths);
  await rm(swarmPinFile(deps.paths), { force: true });
  await forgetLocalStackFiles(deps);
  await recordTeardown(deps, plan, [removal?.approval, gateApproval, sharedApproval], {
    summary: "previews removed from your Portainer",
    forgetAddress: false,
  });
  await deps.audit.append({
    kind: "phase",
    actor: "opscrew",
    action: "destroy",
    phase: "provision",
    target: name,
    detail: `previews removed: ${plural(destroyed.length, "Cloudflare resource")} deleted, ${plural(work.length, "change")} in Portainer, ${plural(secretsRemoved.length, "deploy secret")} removed; Portainer itself stays`,
  });
  deps.reporter.success(`The previews of ${name} are removed. ${STAYS}`);
  const remaining = [
    STAYS,
    ...kept.map(
      (stack) =>
        `The stack ${stack}, which only has a preview's name: it carries no label of these previews, so OpsCrew left it alone.`,
    ),
    "The images of the previews on your Swarm's nodes, until you remove unused images there: OpsCrew removes none.",
    ...(plan.environment?.previews?.privateImage === true
      ? [
          "The GitHub token the gate read the app's image with: OpsCrew kept no copy of it. Delete it at https://github.com/settings/tokens when nothing else uses it.",
        ]
      : []),
    ...deploySecretsLeft(github, { plan, removed: secretsRemoved }),
    `The previews' files in the repository (${previewRecipeDir(plan)}/ and ${previewWorkflowPath(plan)}): each pull request still starts that workflow, which finds no gate and fails. Delete both, unless you set the previews up again.`,
    containerImagesLeft(github, plan),
  ];
  deps.reporter.info(["What remains:", ...remaining.map((item) => `  - ${item}`)].join("\n"));
  return {
    destroyed,
    secretsRemoved,
    remaining,
    ...(stackHash === undefined ? {} : { stackPlan: stackHash }),
  };
}
