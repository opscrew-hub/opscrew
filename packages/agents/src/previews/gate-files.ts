/**
 * The files of a preview gate's pull request (feature 113, plan.md D7), rendered one way for
 * provision, `opscrew render` and `opscrew drift`. The last two ask nobody for what the recipe
 * holds besides the plan: they read it from this computer's records and the committed recipe.
 */
import { join } from "node:path";
import { readTextIfExists } from "@opscrew/core";
import {
  type PreviewGatePlan,
  previewRecipeDir,
  type RenderedFile,
  type RenderedPreviewGate,
  renderInfra,
  renderSwarmPreviewWorkflow,
} from "@opscrew/iac-templates";
import type { PhaseDeps } from "../context";
import { readSwarmDataNode } from "../portainer/swarm";
import type { CloudflareSetup } from "../provision/credentials";
import { deploymentRenderContext, readRequirements } from "../provision/render";
import { type PreviewGate, renderGate } from "./gate-stack";
import { readPreviewGateTokenSha256 } from "./gate-tokens";
import { previewEnvironment } from "./setup";

/** Every file of the previews: the tunnel's root, the workflow and the gate's `recipe`. */
export async function gateFiles(
  deps: PhaseDeps,
  plan: PreviewGatePlan,
  input: {
    github: { owner: string; repo: string };
    cloudflare: CloudflareSetup | undefined;
    recipe: readonly RenderedFile[];
  },
): Promise<RenderedFile[]> {
  const context = await deploymentRenderContext(deps, {
    plan,
    requirements: await readRequirements(deps),
    github: input.github,
    deployPublicKey: "",
    cloudflare: input.cloudflare,
    edge: {},
  });
  return [
    ...renderInfra(plan, context),
    renderSwarmPreviewWorkflow(plan, context),
    ...input.recipe,
  ];
}

/** What the gate's files hold besides the plan and the values' names. */
export interface RecordedGate {
  clusterId?: string | undefined;
  dataNodeId?: string | undefined;
  tokenSha256?: string | undefined;
}

/**
 * {@link RecordedGate} as this computer recorded it and, for the Swarm's id and on another computer
 * than the one that set the gate up, as the committed recipe has it.
 */
export async function recordedGate(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  plan: PreviewGatePlan,
): Promise<RecordedGate> {
  const folder = join(deps.paths.root, previewRecipeDir(plan));
  const settings = (await readTextIfExists(join(folder, "settings.env"))) ?? "";
  const stack = (await readTextIfExists(join(folder, "gate", "swarm-stack.yaml"))) ?? "";
  const committed = (name: string) =>
    new RegExp(`^${name}=([A-Za-z0-9._-]{1,128})\\r?$`, "m").exec(settings)?.[1];
  return {
    clusterId: committed("CLUSTER_ID"),
    dataNodeId: (await readSwarmDataNode(deps.paths)) ?? committed("DATA_NODE_ID"),
    tokenSha256:
      (await readPreviewGateTokenSha256(deps)) ??
      /^\s+OPSCREW_GATE_TOKEN_SHA256: "?([0-9a-f]{64})"?\r?$/m.exec(stack)?.[1],
  };
}

/** The gate of `recorded`, which nothing was asked for; `undefined` while a part isn't known. */
export async function renderRecordedGate(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  gate: Pick<PreviewGate, "plan" | "repository">,
  recorded: RecordedGate,
): Promise<RenderedPreviewGate | undefined> {
  const { clusterId, dataNodeId, tokenSha256 } = recorded;
  if (clusterId === undefined || dataNodeId === undefined || tokenSha256 === undefined) {
    return undefined;
  }
  const env = await previewEnvironment(deps, gate.plan);
  return renderGate({ ...gate, dataNodeId, env, tokenSha256 }, clusterId);
}
