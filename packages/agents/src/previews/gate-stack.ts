/**
 * The preview gate's stack in the user's Portainer (feature 113, plan.md D7, ADR 0026's amendment of
 * 2026-12-30): rendered from the plan, planned against what the Swarm runs, approved by its hash
 * with the typed `<app>-<env>`, and applied. Its approval is the standing one GitHub Actions acts
 * under afterwards.
 */
import {
  applyPreviewGate,
  inspectPreviewGate,
  type PortainerClient,
  type PortainerFacts,
  type PreviewGateFacts,
  planPreviewGate,
  removePreviewGate,
  type StackPlan,
  stackPlanHash,
  valueFingerprints,
} from "@opscrew/connector-portainer";
import type { ApprovalRecord, PhaseName } from "@opscrew/contracts";
import { errorText, listText, OpsCrewError, writeFileAtomic } from "@opscrew/core";
import {
  hasPreviewGate,
  PREVIEW_GATE_CLOSE,
  PREVIEW_GATE_RUNNER_PATH,
  PREVIEW_GATE_VARIABLES,
  type PreviewGatePlan,
  previewGateDisclosure,
  previewGateHostname,
  previewGateValues,
  type RenderedPreviewGate,
  renderPreviewGate,
  swarmPreviewAppEnv,
} from "@opscrew/iac-templates";
import { type DeployPlan, ghcrImageFor } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { recordSwarmDataNode } from "../portainer/swarm";
import { stackPlanFile } from "../provision/portainer";
import { describeStackPlan, requireNoStackBlockers } from "../provision/stack-plan";
import type { PortainerServices } from "../provision/types";
import { planFile } from "../runners/words";
import type { PortainerConnection } from "../shared";
import { requestApproval } from "../shared/approvals";
import { type GateNeighbours, requirePreviewSwarm } from "./gate-neighbours";
import { refusedBeforeChange, sharedServerWarning } from "./host";
import {
  type PreviewEnvironment,
  type PreviewsHostInput,
  previewBoundLines,
  readableSecretLines,
  valuesFile,
} from "./setup";

/** `plan` as one whose previews a gate in the user's Portainer starts. */
export function requireGatePlan(plan: DeployPlan): PreviewGatePlan {
  if (hasPreviewGate(plan)) return plan;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${planFile(plan)} has no previews on a Docker Swarm in Portainer. Nothing was changed.`,
  );
}

/**
 * Refuses the token of a Portainer user who isn't an administrator: Portainer shows such a user
 * only some stacks, and the gate has full access to all of them.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before any change.
 */
export function requireAdminToken(facts: Pick<PortainerFacts, "user">, again: string): void {
  if (facts.user?.role === "admin") return;
  throw refusedBeforeChange(
    "PHASE_PRECONDITION",
    "Your Portainer token belongs to a user who doesn't see every stack, so OpsCrew can't tell what runs beside the preview gate.",
    `Make the token as an administrator of Portainer, then run \`${again}\` again.`,
  );
}

/** The gate of one preview environment, with the Portainer it is in. */
export interface PreviewGate {
  plan: PreviewGatePlan;
  client: PortainerClient;
  connection: PortainerConnection;
  valueKey: Uint8Array;
  /** The Swarm's node the gate and the previews' data stay on, which Portainer reaches. */
  dataNodeId: string;
  /** `<owner>/<repo>`. */
  repository: string;
  env: PreviewEnvironment;
  /** The SHA-256 of the token GitHub has. */
  tokenSha256: string;
  /** With `previews.privateImage`: the user's package token. */
  packageToken?: string | undefined;
  /** The command that runs this again. */
  again: string;
}

/**
 * What runs on the Swarm now and may stay beside the gate (`requirePreviewSwarm`, ADR 0026's term
 * 6), read-only.
 * @throws OpsCrewError `INVALID_INPUT` or `PHASE_PRECONDITION`, before any change.
 */
export async function inspectGateSwarm(
  deps: Pick<PhaseDeps, "paths" | "audit">,
  gate: Pick<PreviewGate, "plan" | "client" | "connection" | "again">,
  phase: PhaseName,
): Promise<{ facts: PreviewGateFacts; neighbours: GateNeighbours }> {
  const { plan, client, connection, again } = gate;
  const facts = await inspectPreviewGate(client, connection.environmentId, plan.app.name);
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "inspect the Docker Swarm for the preview gate (read-only)",
    phase,
    target: `portainer environment ${connection.environmentId}`,
    decision: "allow",
  });
  return {
    facts,
    neighbours: await requirePreviewSwarm(deps.paths, plan, { facts, connection, again }),
  };
}

/** The gate of `gate`'s plan on the Swarm `clusterId`: its stack file, its configs and the recipe. */
export function renderGate(
  gate: Pick<PreviewGate, "plan" | "repository" | "dataNodeId" | "env" | "tokenSha256">,
  clusterId: string,
): RenderedPreviewGate {
  const { plan, repository, dataNodeId, env, tokenSha256 } = gate;
  return renderPreviewGate(plan, {
    repository,
    imageName: ghcrImageFor(repository, plan.app.key),
    clusterId,
    dataNodeId,
    env: env.templates,
    tokenSha256,
  });
}

/**
 * The previews' own values as the gate's stack has them: the stack holds the app's variables under
 * names of its own, so the values come under those.
 */
export const gateAppValues = (env: Pick<PreviewEnvironment, "values">): string =>
  previewGateValues(swarmPreviewAppEnv(env.values));

/** The values of the gate's stack in Portainer (secrets). */
function gateValues(gate: PreviewGate, tunnelToken: string): Record<string, string> {
  return {
    [PREVIEW_GATE_VARIABLES.tunnelToken]: tunnelToken,
    [PREVIEW_GATE_VARIABLES.values]: gateAppValues(gate.env),
    ...(gate.packageToken === undefined
      ? {}
      : { [PREVIEW_GATE_VARIABLES.packageToken]: gate.packageToken }),
  };
}

/** What the approval of the gate's plan says besides the plan itself, one line each. */
function gateApprovalLines(
  deps: Pick<PhaseDeps, "paths">,
  gate: PreviewGate,
  rendered: RenderedPreviewGate,
  input: { neighbours: GateNeighbours } & Pick<
    PreviewsHostInput,
    "branchRules" | "readable" | "planOnly"
  >,
): string[] {
  const { plan, repository } = gate;
  const previews = plan.environment?.previews;
  const { stacks, containers } = input.neighbours;
  const beside = [...stacks, ...containers];
  const host = previews?.server?.environment;
  return [
    ...(host === undefined ? [] : [sharedServerWarning(host, "Docker Swarm")]),
    ...previewGateDisclosure(plan),
    beside.length === 0
      ? "Nothing else runs on this Swarm now. What you add later is within the gate's reach too."
      : `On this Swarm now, and so within the gate's reach: ${listText(beside)}.`,
    "The standing approval: GitHub Actions will create, update and delete previews of same-repository pull requests within these bounds without asking again; each preview's data is deleted when it ends.",
    "Its bounds, which the gate enforces whatever a pull request's workflow asks:",
    ...previewBoundLines(plan, {
      addresses: `pr-<number>-<random>.${previews?.domain}, a random part nobody can guess, through a Cloudflare Tunnel beside ${previewGateHostname(plan)}; your Swarm opens no port.`,
      recipe: rendered.repoFiles,
      imageName: ghcrImageFor(repository, plan.app.key),
      valueNames: gate.env.valueNames,
      file: valuesFile(deps),
      secrets: "its passwords and keys are made at the gate for it and never leave your Swarm.",
      memoryCapMb: rendered.recipe.memoryCapMb,
    }),
    `Only runs of pull requests from branches of ${repository} get the gate's token: forks' and Dependabot's runs get no secrets. Changing a bound or a value is a new plan to approve.`,
    ...readableSecretLines(repository, input),
  ];
}

/**
 * Runs `work` on the gate's stack under the approval the caller holds, audited by the plan's hash
 * only: its start, then `done`, or that it failed.
 */
async function audited<T>(
  deps: Pick<PhaseDeps, "audit" | "redactor">,
  input: { what: "stack apply" | "stack teardown"; hash: string; phase: PhaseName; done: string },
  work: () => Promise<T>,
): Promise<T> {
  const { what, hash, phase } = input;
  const audit = (action: string, decision: "approved" | "refused", detail?: string) =>
    deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action,
      phase,
      target: hash,
      decision,
      ...(detail === undefined ? {} : { detail }),
    });
  await audit(`${what} started`, "approved", "changes: preview-gate-stack");
  try {
    const result = await work();
    await audit(input.done, "approved");
    return result;
  } catch (error) {
    await audit(`${what} failed`, "refused", deps.redactor.redact(errorText(error)));
    throw error;
  }
}

/** What {@link previewGateStep} did. */
export interface PreviewGateResult {
  /** The stack plan's hash. */
  hash: string;
  /** Whether the plan changes anything in Portainer. */
  changes: boolean;
  applied: boolean;
  approval?: ApprovalRecord;
}

/**
 * The gate's plan: made from what the Swarm runs now, saved and shown, then (but with `planOnly`)
 * approved by its hash with the typed `<app>-<env>`, and applied. A gate that is as planned asks
 * nothing.
 */
export async function previewGateStep(
  deps: PhaseDeps,
  gate: PreviewGate,
  input: {
    /** What {@link renderGate} made, whose files the pull request commits. */
    rendered: RenderedPreviewGate;
    tunnelToken: string;
    phase: PhaseName;
    planOnly: boolean;
    services: Pick<PortainerServices, "wait">;
  } & Pick<PreviewsHostInput, "branchRules" | "readable">,
): Promise<PreviewGateResult> {
  const { plan, client, connection, valueKey, again } = gate;
  const { rendered, phase, planOnly } = input;
  const app = plan.app.name;
  const { facts, neighbours } = await inspectGateSwarm(deps, gate, phase);
  const values = gateValues(gate, input.tunnelToken);
  for (const [name, value] of Object.entries(values)) deps.redactor.addLiteral(value, name);
  const stackPlan = planPreviewGate(facts, {
    app,
    environmentId: connection.environmentId,
    compose: rendered.stackYaml,
    configs: rendered.configs.map(({ name, sha256 }) => ({ name, sha256 })),
    fingerprints: valueFingerprints(valueKey, values),
    others: neighbours.stacks,
  });
  requireNoStackBlockers(stackPlan, again);
  const hash = stackPlanHash(stackPlan);
  if (stackPlan.changes.every(({ state }) => state === "in-place")) {
    deps.reporter.success("The preview gate in your Portainer is as you approved it.");
    if (!planOnly) await recordSwarmDataNode(deps.paths, gate.dataNodeId);
    return { hash, changes: false, applied: false };
  }
  await writeFileAtomic(
    stackPlanFile(deps.paths, hash),
    `${JSON.stringify(stackPlan, null, 2)}\n`,
    { mode: 0o600 },
  );
  const details = [
    describeStackPlan(stackPlan, hash, connection.environmentName),
    "",
    ...gateApprovalLines(deps, gate, rendered, { ...input, neighbours }),
  ].join("\n");
  if (planOnly) {
    deps.reporter.info(details);
    deps.reporter.info(
      `Saved the preview gate's plan (hash ${hash}); nothing in Portainer was changed. A script approves it with \`${again} --approve ${hash} --confirm ${app}\`.`,
    );
    return { hash, changes: true, applied: false };
  }
  const approval = await requestApproval(deps, {
    kind: "stack-apply",
    title: `Let GitHub Actions run previews of ${gate.repository}'s pull requests on your Docker Swarm, through a gate with full access to it`,
    details,
    hash,
    guard: { allowDestroy: true, confirmPhrase: app },
    refused: {
      plan: "preview gate's plan",
      unchanged: "Nothing in Portainer was changed.",
      again,
      confirm: app,
    },
  });
  await deps.approvals.assertApprovedStackPlan(hash, { allowDestroy: true });
  deps.reporter.step("Setting up the preview gate in your Portainer (this can take a few minutes)");
  const { applied } = await audited(
    deps,
    { what: "stack apply", hash, phase, done: "stack change preview-gate-stack" },
    () =>
      applyPreviewGate(client, stackPlan, {
        approvedHash: hash,
        confirmPhrase: app,
        allowDestroy: true,
        compose: rendered.stackYaml,
        configs: Object.fromEntries(rendered.configs.map(({ name, content }) => [name, content])),
        env: values,
        valueKey,
        again,
        ...(input.services.wait === undefined ? {} : { wait: input.services.wait }),
      }),
  );
  await recordSwarmDataNode(deps.paths, gate.dataNodeId);
  deps.reporter.success("The preview gate runs in your Portainer.");
  return { hash, changes: true, applied, approval };
}

/**
 * Removes the gate of an approved removal plan (`planPreviewGateRemoval`): the gate takes no more
 * requests and removes every preview with its data, then its stack, volumes and configs go. Returns
 * the names of stacks that only look like a preview, which stay.
 */
export async function removeGate(
  deps: PhaseDeps,
  input: {
    client: PortainerClient;
    /** The plan the user approved, by its hash, with the typed `<app>-<env>`. */
    approved: { plan: StackPlan; hash: string };
    phase: PhaseName;
    services: Pick<PortainerServices, "wait">;
    again: string;
  },
): Promise<string[]> {
  const { client, approved, phase, services, again } = input;
  const { plan, hash } = approved;
  await deps.approvals.assertApprovedStackPlan(hash, { allowDestroy: true });
  deps.reporter.step("Removing the previews and their gate (this can take a few minutes)");
  const { kept } = await audited(
    deps,
    { what: "stack teardown", hash, phase, done: "stack teardown preview-gate-stack" },
    () =>
      removePreviewGate(client, plan, {
        approvedHash: hash,
        confirmPhrase: plan.app,
        allowDestroy: true,
        close: [PREVIEW_GATE_RUNNER_PATH, PREVIEW_GATE_CLOSE],
        again,
        ...(services.wait === undefined ? {} : { wait: services.wait }),
      }),
  );
  return kept;
}
