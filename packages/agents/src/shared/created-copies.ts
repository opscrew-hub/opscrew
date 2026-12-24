/**
 * The app's copies on servers OpsCrew creates on demand, for the commands that can't reach them
 * (feature 100; ADR 0042, amendment of 2026-12-23, point 12). Those servers have no record on this
 * computer and no login of OpsCrew's here: only the controller on `app` reaches them.
 */
import { listText, OpsCrewError, toPosixRelative } from "@opscrew/core";
import { APP_SERVER, createdCopies, type PoolFields } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requireNoLeftPool } from "./pool-record";

/** What a plan has besides its kept copies when it has created ones, as a hint names it. */
export const ON_DEMAND_FIELDS =
  'scaling.pool and each scaling policy with poolMode: "on-demand" (scaling.autoscale, scaling.workerAutoscale)';

/** How {@link requireNoCreatedCopies} names the command it stops. */
export interface CreatedCopiesWords {
  /** Why those copies stop it, after "OpsCrew can't reach those servers yet, so ". */
  why: string;
  /** The command to run again afterwards. */
  again: string;
  /** What to do instead of scaling back, given the plan's file. */
  hint?: (file: string) => string;
}

/**
 * Stops a command that changes the app on every server it runs on while `plan` has copies on
 * servers created on demand: OpsCrew would leave those behind. A pool that left the plan counts until
 * its servers are known to be gone ({@link requireNoLeftPool}). Reads only local files.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export async function requireNoCreatedCopies(
  deps: Pick<PhaseDeps, "paths">,
  plan: PoolFields & { readonly app: { readonly name: string } },
  words: CreatedCopiesWords,
): Promise<void> {
  const created = createdCopies(plan);
  if (created.length === 0) return requireNoLeftPool(deps, plan, words);
  const { root, environment, app, files } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const file = toPosixRelative(root, files.plan);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} also runs on servers OpsCrew creates on demand (${listText(created.map((copy) => copy.server))}). OpsCrew can't reach those servers yet, so ${words.why}. Nothing was changed.`,
    {
      hint:
        words.hint?.(file) ??
        `Take ${ON_DEMAND_FIELDS} out of ${file}, run \`opscrew design${flags}\` and \`opscrew provision${flags}\`, then run \`${words.again}\` again. Put them back afterwards.`,
    },
  );
}

/** For `status`: the copies on demand and what each runs; undefined for a plan without them. */
export function createdCopiesLine(plan: PoolFields): string | undefined {
  const created = createdCopies(plan);
  if (created.length === 0) return undefined;
  const each = created.map(
    ({ server, services }) =>
      `${server} (${listText(services.map((name) => (name === APP_SERVER ? "web" : `worker ${name}`)))})`,
  );
  return `On demand: up to ${created.length} more ${created.length === 1 ? "server" : "servers"}, created when needed and deleted afterwards: ${each.join(", ")}.`;
}

/**
 * For a command that looks at the app's servers or adds up what they use: that it leaves out those on
 * demand, and why. Undefined for a plan without them.
 */
export function createdCopiesLeftOut(plan: PoolFields, what: string): string | undefined {
  const created = createdCopies(plan);
  if (created.length === 0) return undefined;
  return `${what} the servers on demand (${listText(created.map((copy) => copy.server))}): only the app's own server reaches them. \`opscrew status\` says which of them exist.`;
}
