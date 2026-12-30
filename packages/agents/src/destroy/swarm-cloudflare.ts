/**
 * What a teardown on the user's own Docker Swarm removes at Cloudflare: the app's Cloudflare Access
 * (FR-11313) or its previews' wildcard record (FR-11314). Everything of the environment's
 * infrastructure state goes, planned and approved before anything changes; a state that holds
 * anything outside Cloudflare stops the run.
 */
import { join } from "node:path";
import type { ApprovalRequest, ResourceChange } from "@opscrew/contracts";
import { tfstateFile } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { applySwarmRoot } from "../own/swarm-cloudflare";
import { chooseEngine, stateContents } from "../shared";
import { COMMAND, cloudflareOnly, requireInfraCode, setupEngine } from "./common";
import { discardPlan } from "./deletion";
import type { DestroyOptions } from "./types";

/** The planned removal; `apply` only once its `request` is approved. */
export interface CloudflarePartRemoval {
  request: ApprovalRequest;
  changes: ResourceChange[];
  apply: () => Promise<void>;
  /** Deletes the saved plan, so it is never applied later. */
  discard: () => Promise<void>;
}

/**
 * Plans the removal of `what` (`Cloudflare Access`), as the environment's state has it: `undefined`
 * when the state holds nothing. `prepare` gives the engine's environment what the code needs.
 */
export async function planCloudflarePartRemoval(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DestroyOptions,
  input: {
    what: string;
    title: string;
    prepare?: (env: Record<string, string | undefined>) => Promise<void>;
  },
): Promise<CloudflarePartRemoval | undefined> {
  const holds = await stateContents(deps, tfstateFile(deps.paths), () =>
    chooseEngine(deps, options.engine ?? plan.infra.engine, options.services?.engine),
  );
  if (holds === "nothing") return undefined;
  await requireInfraCode(deps, plan, `the removal of ${input.what}`);
  const setup = await setupEngine(deps, plan, options);
  const { engine, env } = setup;
  await input.prepare?.(env);
  const dir = join(deps.paths.root, plan.infra.dir);
  const planFile = join(deps.paths.files.plansDir, "own-swarm-cloudflare-destroy.tfplan");
  const summary = await engine.plan(dir, planFile, { destroy: true, env });
  const { planHash, changes } = summary;
  const discard = () => discardPlan(summary);
  try {
    cloudflareOnly(changes, "Nothing was changed.");
  } catch (error) {
    await discard();
    throw error;
  }
  if (changes.length === 0) {
    await discard();
    return undefined;
  }
  return {
    request: {
      kind: "iac-apply",
      planHash,
      title: input.title,
      details: changes.map(({ action, address }) => `${action}: ${address}`).join("\n"),
      allowDestroy: true,
      confirmPhrase: plan.app.name,
    },
    changes,
    apply: async () => {
      const approval = { approvedPlanHash: planHash, allowDestroy: true };
      await applySwarmRoot(deps, setup, { dir, planFile, approval, command: COMMAND });
      await deps.audit.append({
        kind: "iac",
        actor: "opscrew",
        action: `remove ${input.what} of "${plan.app.name}" (${planHash.slice(0, 12)})`,
        target: "cloudflare",
        decision: "allow",
      });
    },
    discard,
  };
}
