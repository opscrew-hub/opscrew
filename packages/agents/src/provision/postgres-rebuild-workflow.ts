import { join } from "node:path";
import {
  canonicalJson,
  OpsCrewError,
  readTextIfExists,
  sha256Hex,
  writeFileAtomic,
} from "@opscrew/core";
import { renderWorkflowFiles, workflowStepPaths } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { RebuildInput } from "./postgres-rebuild";
import { postgresSnapshotScripts } from "./postgres-rebuild-release";
import { deploymentPreviewContext } from "./render";
import type { ProvisionServices } from "./types";

type Read = (path: string) => Promise<string | undefined>;
interface ChangedFile {
  path: string;
  source: string;
  target: string;
}
const stop = (message: string) => new OpsCrewError("PHASE_PRECONDITION", message);

/** Hash the YAML, every executed generated helper, and its checkout line-ending rules at one revision. */
export async function workflowDigestAt(plan: DeployPlan, read: Read, workflow?: string) {
  const yaml = workflow ?? (await read(plan.cicd.workflowPath));
  if (!yaml) return undefined;
  const entries = await Promise.all(
    workflowStepPaths(plan, yaml)
      .sort()
      .map(async (path) => {
        const body = await read(path);
        return body === undefined ? undefined : [path, sha256Hex(body)];
      }),
  );
  if (entries.some((entry) => entry === undefined)) return undefined;
  return sha256Hex(canonicalJson({ yaml: sha256Hex(yaml), helpers: entries }));
}

/** Use the same renderer as normal provision. A released workflow must include the new database's restore commands. */
export async function prepareWorkflow(
  deps: PhaseDeps,
  services: ProvisionServices,
  input: RebuildInput,
  generation: string,
  committed: Read,
) {
  const { plan, change } = input;
  const {
    sourcePlan,
    source: stockScript,
    target: replacementScript,
  } = postgresSnapshotScripts(plan, change.service.name, change.recorded);
  const targetPlan = DeployPlanSchema.parse({
    ...plan,
    deployment: {
      ...plan.deployment,
      postgresDataGenerations: {
        ...plan.deployment.postgresDataGenerations,
        [change.service.name]: generation,
      },
    },
  });
  let render = services.postgresWorkflowFiles;
  if (!render) {
    const { context } = await deploymentPreviewContext(deps, plan, {
      services,
      createDeployKey: false,
      foreignRecords: "report",
    });
    render = (deployPlan) => renderWorkflowFiles(deployPlan, context);
  }
  const before = new Map(render(sourcePlan).map((f) => [f.path, f.content]));
  const after = new Map(render(targetPlan).map((f) => [f.path, f.content]));
  // Cross-file creation/removal would also need a matching reviewed Git removal during cancellation.
  if (before.size !== after.size || [...before.keys()].some((p) => !after.has(p)))
    throw stop(
      "The target changes which helper files the workflow runs. This PostgreSQL rebuild supports an unchanged set of generated helper paths.",
    );
  const source = await workflowDigestAt(plan, async (p) => before.get(p));
  const target = await workflowDigestAt(plan, async (p) => after.get(p));
  if (!source || !target || (await workflowDigestAt(plan, committed)) !== source)
    throw stop(
      "The release workflow or its scripts differ from those generated for the current PostgreSQL settings. Regenerate and merge the source deployment from the same provisioning environment before staging this rebuild.",
    );
  const files: ChangedFile[] = [];
  for (const [path, old] of before) {
    const next = after.get(path);
    if (next === undefined) throw stop("The target workflow is missing a generated file.");
    if (old !== next) files.push({ path, source: old, target: next });
  }
  return {
    source,
    target,
    files,
    snapshot: { source: sha256Hex(stockScript), target: sha256Hex(replacementScript) },
  };
}

/** A retry may find either the original or already-written version. Preserve every unrelated local edit. */
export async function writeWorkflowChanges(root: string, files: ChangedFile[]) {
  for (const { path, source, target } of files) {
    const old = (await readTextIfExists(join(root, path)))?.replace(/\r\n/g, "\n");
    if (old !== source && old !== target)
      throw stop(`Preserve the local changes to ${path} before staging the PostgreSQL release.`);
    if (old !== target) await writeFileAtomic(join(root, path), target);
  }
}
