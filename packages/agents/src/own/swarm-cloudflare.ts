/**
 * The environment's infrastructure root on the user's own Docker Swarm, which holds only what is at
 * Cloudflare: an app's Cloudflare Access (FR-11313) or its previews' wildcard record (FR-11314).
 */
import { mkdir } from "node:fs/promises";
import type { IacApproval } from "@opscrew/contracts";
import { OpsCrewError, redactOutput, tfstateFile } from "@opscrew/core";
import type { PhaseDeps } from "../context";
import { lastLines } from "../provision/plan-apply";
import type { ProjectEngine } from "../shared";

/**
 * Initialises the root in `dir` with the environment's own state. Without its path the engine keeps
 * the state beside the code in the repository, where `destroy` and `drift` never look.
 */
export async function initSwarmRoot(
  deps: Pick<PhaseDeps, "paths">,
  { engine, env }: ProjectEngine,
  dir: string,
): Promise<void> {
  await mkdir(deps.paths.files.tfstateDir, { recursive: true });
  await engine.init(dir, { env, backendConfig: { path: tfstateFile(deps.paths) } });
}

/**
 * Applies the approved plan in `planFile`; `command` goes on after a failure, which the engine only
 * reports and this throws (`ENGINE_FAILED`): what comes next relies on it.
 */
export async function applySwarmRoot(
  deps: Pick<PhaseDeps, "redactor">,
  { engine, env }: ProjectEngine,
  input: { dir: string; planFile: string; approval: IacApproval; command: string },
): Promise<void> {
  const { ok, log } = await engine.apply(input.dir, input.planFile, input.approval, { env });
  if (ok) return;
  throw new OpsCrewError(
    "ENGINE_FAILED",
    `The change at Cloudflare failed:\n${lastLines(redactOutput(log, deps.redactor.redact))}`,
    { hint: `Fix what it names, then run \`${input.command}\` again: it plans what is left.` },
  );
}
