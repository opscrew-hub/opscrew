/** `destroy` and an app's servers on demand (feature 100, T10021) when its own server is no help. */
import { isUserFacingError, OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { deleteCreatedServersFromHere, readPoolHost } from "../provision/pool-from-here";
import { removeCreatedServers } from "../provision/pool-removal";
import { readPoolRecord } from "../shared/pool-record";
import type { DestroyResult, DestroyServices } from "./types";

interface PoolContext {
  services: DestroyServices;
  /** The command that goes on, with its flags. */
  command: string;
}

/**
 * With nothing deployed: deletes the servers on demand this computer still knows of. Undefined
 * when it knows of none.
 */
export async function removePoolOnly(
  deps: PhaseDeps,
  plan: DeployPlan,
  { services, command }: PoolContext,
): Promise<DestroyResult | undefined> {
  if ((await readPoolRecord(deps.paths)) === undefined) return undefined;
  deps.reporter.info(
    `Nothing is deployed for ${plan.app.name}, but it may still have servers that OpsCrew made on demand. OpsCrew deletes only those.`,
  );
  await removeCreatedServers(deps, {
    plan,
    what: "everything",
    command,
    phase: "provision",
    services,
  });
  return { destroyed: [], secretsRemoved: [], remaining: [] };
}

/**
 * The user's own server can't be reached (`error`), so `destroy` can't take the app off it. When it
 * never answers, the servers on demand it made are deleted from this computer all the same, with an
 * approval of their own: they cost money.
 * @throws always: `error`, with a word on them when they are deleted.
 */
export async function deletePoolOfLostServer(
  deps: PhaseDeps,
  plan: DeployPlan,
  { services, command }: PoolContext,
  error: unknown,
): Promise<never> {
  if (!isUserFacingError(error)) throw error;
  const record = await readPoolRecord(deps.paths);
  if (record === undefined) throw error;
  const host = await readPoolHost(deps, plan, services);
  if (host.state !== "silent") throw error;
  deps.reporter.warn(
    `${error.message} ${plan.app.name}'s servers on demand would go on costing money, so OpsCrew deletes them from this computer.`,
  );
  await deleteCreatedServersFromHere(deps, { plan, record, command, services });
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `${error.message} The servers on demand of ${plan.app.name} are deleted. The app itself is still on your server.`,
    { ...(error.hint === undefined ? {} : { hint: error.hint }), cause: error },
  );
}
