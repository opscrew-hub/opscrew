/**
 * Pull-request previews on a Docker Swarm in the user's Portainer (feature 113, plan.md D7, ADR
 * 0026's amendment of 2026-12-30): the Cloudflare Tunnel that serves them, the preview gate that
 * starts them for GitHub, and the one token GitHub gets. No server, no SSH, no Portainer key for
 * GitHub.
 */
import { join } from "node:path";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  DEPLOY_SECRETS,
  PREVIEW_GATE_SECRET,
  PREVIEW_GATE_VARIABLES,
  previewGateHostname,
} from "@opscrew/iac-templates";
import { ghcrImageFor, onGitHub } from "@opscrew/plan-schema";
import { deploySetupCheck, resumeCheck } from "../check/provision";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { swarmDataNode } from "../portainer/swarm";
import { setupCloudflare, setupGitHub } from "../provision/credentials";
import { planAndApply } from "../provision/plan-apply";
import { follows } from "../provision/plan-steps";
import {
  REGISTRY_TOKEN_VAR,
  requirePortainerConnection,
  requirePortainerToken,
} from "../provision/portainer";
import { connectPortainer, type PortainerFlowInput } from "../provision/portainer-flow";
import {
  PORTAINER_SECRETS_RECORD,
  placeDeploySecrets,
  seeUserTokens,
  setDeploySecrets,
} from "../provision/secrets";
import {
  applySharedCloudflare,
  planSharedCloudflare,
  sharedCloudflareClient,
} from "../provision/shared-cloudflare";
import { recordConnection } from "../provision/stack-plan";
import {
  currentOutputs,
  deployBranchFor,
  deploymentRecord,
  deploySecretsStep,
  previewsMergeNote,
  provisionEngine,
  publicOutputs,
  publishDeployment,
  withLearnedZone,
} from "../provision/steps";
import type { LaterPlan, ProvisionOptions, ProvisionResult } from "../provision/types";
import { assertValuesCurrent } from "../rotate/record";
import { planFile } from "../runners/words";
import {
  approvalEntry,
  approveAndWriteRenderedFiles,
  type PlanApproval,
  stringOutput,
  writePlanIfChanged,
} from "../shared";
import { STACK_FOLLOWS, STACK_PLAN } from "../shared/apply-command";
import { tunnelChange } from "../shared/tunnel-connections";
import { appZoneDomain, requireAppZonePreviews, waitForPreviewsPack } from "./app-zone";
import { gateFiles } from "./gate-files";
import {
  inspectGateSwarm,
  type PreviewGate,
  previewGateStep,
  renderGate,
  requireAdminToken,
  requireGatePlan,
} from "./gate-stack";
import {
  currentPreviewGateToken,
  nextPreviewGateToken,
  OLD_PACKAGE_TOKEN,
  PACKAGE_TOKEN_WARNING,
  type PreviewGateToken,
  requirePackageToken,
} from "./gate-tokens";
import { refusedBeforeChange } from "./host";
import { previewEnvironment, requireIgnoredValues, requirePreviewValues } from "./setup";

/**
 * Provisions the previews of `input.plan`: everything that could stop it is read and checked first,
 * then OpsCrew's shared Cloudflare change, the files, the tunnel and the gate, each with its own
 * approval, then the token in GitHub and the pull request with the workflow.
 */
export async function provisionPortainerSwarmPreviews(
  deps: PhaseDeps,
  options: ProvisionOptions,
  input: PortainerFlowInput,
): Promise<ProvisionResult> {
  const { git, phase, saved } = input;
  const { root, environment, app } = deps.paths;
  const services = options.services ?? {};
  const command = `opscrew ${phase}${await commandFlags(root, environment, app)}`;
  let plan = requireGatePlan(input.plan);
  if (!onGitHub(plan.cicd)) {
    throw refusedBeforeChange(
      "PHASE_PRECONDITION",
      "Previews on a Docker Swarm work only for a repository on GitHub.",
      `Remove environment.previews from ${planFile(plan)}.`,
    );
  }

  // 1. What is on this computer: the newest token, and the previews' own values, never prod's, and
  // none git could take.
  await assertValuesCurrent(deps);
  await requireIgnoredValues(deps, command);
  const env = await previewEnvironment(deps, plan);
  requirePreviewValues(deps, env, command);

  // 2. Access, and what the Swarm runs, read-only.
  deps.reporter.step("Checking your Portainer, Cloudflare and GitHub access");
  const connection = await requirePortainerConnection(deps, plan);
  const token = requirePortainerToken(deps);
  const github = await setupGitHub(deps, git, services);
  const repository = `${github.owner}/${github.repo}`;
  const keepsToken = plan.environment?.previews?.privateImage === true;
  const publicImage = options.publicImage ?? connection.publicImage ?? false;
  if (!keepsToken && !publicImage) throw privateImage(plan, repository, command);
  const packageToken = keepsToken ? await requirePackageToken(deps, command) : undefined;
  if (keepsToken) deps.reporter.warn(PACKAGE_TOKEN_WARNING);
  const cloudflare = await setupCloudflare(deps, plan, services);
  if (cloudflare === undefined) {
    throw new OpsCrewError("PHASE_PRECONDITION", "These previews need a domain on Cloudflare.", {
      hint: `Set dns.provider to "cloudflare" with dns.zone in ${planFile(plan)}.`,
    });
  }
  const connected = await connectPortainer(deps, {
    plan,
    connection,
    token,
    services: services.portainer ?? {},
    phase,
    command,
  });
  const { client, valueKey, facts } = connected;
  requireAdminToken(facts, command);
  const dataNodeId = await swarmDataNode(deps.paths, plan, facts, command);
  const { facts: swarm } = await inspectGateSwarm(
    deps,
    { plan, client, connection, again: command },
    phase,
  );
  const belowZone = appZoneDomain(plan);
  if (belowZone !== undefined) {
    await requireAppZonePreviews(deps.paths, sharedCloudflareClient(deps, services), {
      zoneId: cloudflare.zoneId,
      zone: cloudflare.zoneName,
      domain: belowZone,
      again: command,
    });
  }
  await seeUserTokens(deps, plan);
  const gateToken: PreviewGateToken & { keep?: () => Promise<void> } =
    options.replaceTokens?.previewGate === true
      ? await nextPreviewGateToken(deps, services.portainer?.randomBytes)
      : await currentPreviewGateToken(deps, swarm.compose, services.portainer?.randomBytes);

  // 3. Where the secrets go, the branch the files go on, and the zone.
  const shared = await planSharedCloudflare(deps, {
    services,
    plan,
    cloudflare,
    command,
    tls: { minTls: true },
  });
  const commits = !(options.planOnly === true && saved.apply === undefined);
  const placed = await placeDeploySecrets(deps, github, plan, {
    command,
    phase,
    planOnly: !commits,
  });
  const branch = await deployBranchFor(deps, {
    git,
    github,
    plan: placed.plan,
    phase,
    commits,
    push: options.push !== false,
  });
  await input.extras.ready?.();
  const learned = withLearnedZone(deps, placed.plan, cloudflare, command);
  plan = requireGatePlan(learned.plan);
  const gate = (): PreviewGate => ({
    plan,
    client,
    connection,
    valueKey,
    dataNodeId,
    repository,
    env,
    tokenSha256: gateToken.sha256,
    packageToken,
    again: command,
  });
  const rendered = renderGate(gate(), swarm.swarmId);

  // 4. OpsCrew's shared rules in the zone, then the files and the tunnel.
  const zone =
    shared === undefined
      ? undefined
      : await applySharedCloudflare(deps, shared, {
          app: plan.app.name,
          planOnly: options.planOnly === true,
          command,
          phase,
        });
  if (zone?.infrastructureWaits) {
    return { ...zone.fields, later: zone.later, applied: false, outputs: {} };
  }
  const check = await deploySetupCheck(deps, plan, github);
  const files = [
    ...(await gateFiles(deps, plan, { github, cloudflare, recipe: rendered.repoFiles })),
    ...check.files,
  ];
  // A saved plan is applied with the infrastructure code it was made from.
  await approveAndWriteRenderedFiles(
    deps,
    root,
    saved.apply === undefined ? files : files.filter((file) => file.kind !== "infra"),
  );
  const { engine, env: engineEnv } = await provisionEngine(deps, plan, options);
  // Only a webhook's tunnel needs Portainer's address, and these previews have none.
  delete engineEnv.TF_VAR_portainer_origin;
  const dir = join(root, plan.infra.dir);
  const infrastructure = await planAndApply(deps, {
    engine,
    dir,
    env: engineEnv,
    deployPlan: plan,
    files,
    command,
    phase,
    costDelta: null,
    ...(saved.apply === undefined ? {} : { approvePlanHash: saved.apply }),
    ...(options.planOnly === true ? { planOnly: true } : {}),
    ...(input.extras.approvalNotes === undefined
      ? {}
      : { approvalNotes: input.extras.approvalNotes }),
  });
  const outputs = await currentOutputs(infrastructure, engine, dir, engineEnv);
  const tunnelToken = stringOutput(outputs, "tunnel_token");
  const step = (planOnly: boolean, value: string) =>
    previewGateStep(deps, gate(), {
      rendered,
      tunnelToken: value,
      phase,
      planOnly,
      services: services.portainer ?? {},
      branchRules: placed.branchRules,
      readable: placed.readable ?? [],
    });

  if (!commits) {
    const later: LaterPlan[] = [...(zone?.later ?? [])];
    const changes = infrastructure.plan?.changes ?? [];
    let shown: Awaited<ReturnType<typeof step>> | undefined;
    if (tunnelToken === undefined || tunnelChange(changes, "create", "replace")) {
      follows(deps, later, {
        plan: STACK_PLAN,
        why: `${STACK_FOLLOWS} once this infrastructure plan is applied, because the preview gate needs the Cloudflare Tunnel's token. Applying it shows the gate's plan and asks for its approval separately (in scripts: run with \`--approve\` and this hash, then again with \`--approve\` and the gate's hash and \`--confirm ${plan.app.name}\`).`,
      });
    } else {
      shown = await step(true, tunnelToken);
    }
    if (learned.zoneLearned) await writePlanIfChanged(deps, plan);
    return {
      ...(infrastructure.planHash === undefined ? {} : { planHash: infrastructure.planHash }),
      ...zone?.fields,
      // Also when the gate is as approved: then no stack plan follows the infrastructure's.
      ...(shown === undefined ? {} : { stackPlanHash: shown.hash }),
      ...(shown?.changes === true
        ? { typedNames: { [shown.hash]: { phrase: plan.app.name, deletes: true } } }
        : {}),
      ...(later.length > 0 ? { later } : {}),
      applied: false,
      outputs: {},
    };
  }

  const approvals: PlanApproval[] = (zone?.approvals ?? []).map(approvalEntry);
  if (infrastructure.approval !== undefined) approvals.push(approvalEntry(infrastructure.approval));
  const record = deploymentRecord(deps, { plan, url: undefined, iac: infrastructure, approvals });
  await writePlanIfChanged(deps, record(false));
  if (tunnelToken === undefined) {
    throw new OpsCrewError(
      "ENGINE_FAILED",
      "The infrastructure state has no tunnel token, which the preview gate needs. Nothing in Portainer was changed.",
      {
        hint: `Run \`${command}\` again: it plans what is missing. If the tunnel was deleted in the Cloudflare dashboard, the next plan makes a new one.`,
      },
    );
  }

  // 5. The gate: the standing approval.
  const stack = await step(false, tunnelToken);
  await gateToken.keep?.();
  if (!keepsToken && swarm.compose?.includes(PREVIEW_GATE_VARIABLES.packageToken) === true) {
    deps.reporter.warn(OLD_PACKAGE_TOKEN);
  }
  if (stack.approval !== undefined) approvals.push(approvalEntry(stack.approval));
  await recordConnection(deps, connection, { publicImage });
  plan = requireGatePlan(record(stack.applied));
  await writePlanIfChanged(deps, plan);

  // 6. The gate's token in GitHub, with the values the build needs.
  const names = env.build.names;
  const secretsStored = await deploySecretsStep(deps, {
    store: options.secrets !== false,
    plan,
    save: () =>
      setDeploySecrets(
        deps,
        github,
        plan,
        {
          [PREVIEW_GATE_SECRET]: gateToken.token,
          [DEPLOY_SECRETS.buildEnv]: env.build.env,
          [DEPLOY_SECRETS.buildSecrets]: env.build.secrets,
        },
        names,
        phase,
        {
          record: PORTAINER_SECRETS_RECORD,
          refusedState: "The preview gate runs in your Portainer, and nothing can ask it yet.",
          about: `The token works only at the preview gate (https://${previewGateHostname(plan)}); it is no key of Portainer or Docker. The previews' build values: ${names.length === 0 ? "none" : listText(names)}.`,
        },
      ),
    where: { host: PORTAINER_SECRETS_RECORD, owner: github.owner, repo: github.repo },
    noun: "app",
  });

  // 7. The pull request with the workflow.
  const { plan: published, published: result } = await publishDeployment(deps, {
    git,
    github,
    plan,
    files: [...files.map((file) => file.path), ...check.removed],
    push: options.push !== false,
    secretsStored,
    phase,
    branch,
    dependabot: undefined,
    ...(options.recovery === undefined ? {} : { recovery: options.recovery }),
  });
  if (secretsStored) deps.reporter.info(previewsMergeNote(published, result));
  await resumeCheck(deps, github, published, { command, phase });
  if (belowZone !== undefined) {
    await waitForPreviewsPack(
      deps,
      sharedCloudflareClient(deps, services),
      {
        zoneId: cloudflare.zoneId,
        domain: belowZone,
        verifyCommand: `opscrew verify${await commandFlags(root, environment, app)}`,
      },
      services,
    );
  }
  return {
    ...(infrastructure.planHash === undefined ? {} : { planHash: infrastructure.planHash }),
    ...zone?.fields,
    applied: infrastructure.applied,
    stackPlanHash: stack.hash,
    stackApplied: stack.applied,
    outputs: publicOutputs(outputs),
    branch: result.branch,
    base: result.base,
    ...(result.prUrl === undefined ? {} : { prUrl: result.prUrl }),
    published: result.published,
    pushed: result.pushed,
  };
}

/** The stop for an image the gate can't pull: GitHub sends it no token of its own. */
function privateImage(
  plan: PreviewGate["plan"],
  repository: string,
  command: string,
): OpsCrewError {
  return refusedBeforeChange(
    "PHASE_PRECONDITION",
    `The preview gate pulls ${ghcrImageFor(repository, plan.app.key)} without a login, and nobody told OpsCrew that this image is public.`,
    `If it is public, or you make it so (anyone can then pull the app's image), run \`${command} --public-image\`. To keep it private, set environment.previews.privateImage: true in ${planFile(plan)} and ${REGISTRY_TOKEN_VAR} to a GitHub token that only reads packages, then run \`${command}\` again. ${PACKAGE_TOKEN_WARNING}`,
  );
}
