/**
 * The servers on demand of an app whose server is lost (feature 105, from #555 of feature 100): only
 * the program on that server deleted them, so they would run on and cost money. `retarget
 * --server-lost app` names them in its first approval, with what they cost, and deletes them from
 * this computer with the pool's own token before it creates or records anything. A run that stops in
 * between leaves no move, and the next one asks only for what is left at the provider.
 */
import { type DeployPlan, isCloudTarget } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  assertPoolApproval,
  forgetPool,
  hasPoolToken,
  type LargerApproval,
  type PoolDeletion,
  type PoolFromHereInput,
  type PoolHost,
  planAppGone,
  planPoolDeletion,
  runPoolDeletion,
} from "../provision/pool-from-here";
import { wholePool } from "../provision/pool-removal";
import { requireSamePoolApp } from "../shared/pool-record";
import type { LostProof } from "./lost";
import { LOST_NAME } from "./lost-refusals";
import type { RetargetServices } from "./types";

/** What becomes of the servers on demand, for the first approval. */
export interface LostPool {
  /** The approval's lines: each server, address and disk, what they cost, and the list's hash. */
  lines: string[];
  /** False when there is nothing left to delete there and OpsCrew only forgets the pool. */
  deletes: boolean;
  /**
   * Deletes them under the first approval, which must hold the list's hash. `look` asks once more whether the lost server
   * is really gone, as that approval may have waited for hours, and throws when it isn't.
   */
  run(approved: LargerApproval, look: () => Promise<LostProof["proof"]>): Promise<void>;
}

/** The lost server as `pool-from-here.ts` sees it. Nothing here asks it over SSH. */
function lostHost(plan: DeployPlan, proof: LostProof["proof"]): PoolHost {
  return proof === "deleted" && isCloudTarget(plan.target)
    ? { state: "deleted" }
    : { state: "silent", why: "it is given up as lost, as said above" };
}

/**
 * The deletion of `plan`'s servers on demand, or undefined when it has none. Changes nothing.
 * `command` starts the same move again.
 * @throws OpsCrewError when the pool's token is missing or reaches more than the pool, or its
 * provider can't be read; each names the way on.
 */
export async function planLostPool(
  deps: PhaseDeps,
  plan: DeployPlan,
  how: {
    proof: LostProof["proof"];
    command: string;
    flags: string;
    services: Pick<RetargetServices, "serverPool" | "sleep">;
  },
): Promise<LostPool | undefined> {
  const { proof, command, flags, services } = how;
  const record = await wholePool(deps, plan);
  if (record === undefined) return undefined;
  requireSamePoolApp(record, plan);
  const host = lostHost(plan, proof);
  const input: PoolFromHereInput = {
    plan,
    record,
    command,
    confirmPhrase: LOST_NAME,
    look: async () => host,
    services,
  };
  // Its list was empty before, and the user may have deleted its token since, as OpsCrew says to.
  const byWord = record.emptied === true && !hasPoolToken(deps, input);
  const deletion: PoolDeletion = byWord
    ? planAppGone(deps, input, host.state === "silent" ? `${host.why}.` : undefined)
    : await planPoolDeletion(deps, input);
  return {
    lines: [
      ...deletion.lines,
      `SHA-256 of that list: ${deletion.hash}`,
      ...(deletion.resources.length === 0
        ? []
        : [
            "They go first, before anything is created, and undoing the move doesn't bring them back.",
          ]),
      ...(plan.scaling?.pool === undefined
        ? []
        : [
            `The plan keeps its scaling settings: \`opscrew provision${flags}\` after \`--finish\` puts the program for servers on demand on the new server.`,
          ]),
    ],
    deletes: deletion.resources.length > 0,
    run: async (approved, look) => {
      if (byWord) {
        await assertPoolApproval(deps, deletion, approved);
        await look();
        await forgetPool(deps);
        return;
      }
      const again = async () => lostHost(plan, await look());
      await runPoolDeletion(deps, { ...input, look: again }, deletion, approved);
    },
  };
}

/**
 * `scaling` without the keys of the servers on demand: those servers are gone, and the lost server
 * knew their private keys. The next install makes new ones.
 */
export function withoutPoolKeys(
  scaling: NonNullable<DeployPlan["scaling"]>,
): NonNullable<DeployPlan["scaling"]> {
  const { pool } = scaling;
  if (pool === undefined) return scaling;
  return {
    ...scaling,
    pool: { ...pool, slots: pool.slots.map(({ publicKey: _key, ...slot }) => slot) },
  };
}
