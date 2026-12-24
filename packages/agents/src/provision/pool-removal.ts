/**
 * Taking away an app's servers on demand that the plan doesn't have any more (feature 100, T10021;
 * ADR 0042, amendment of 2026-12-23, points 15 and 16): `opscrew provision` before it installs
 * anything over them, `opscrew destroy` before it deletes the server that knows them.
 *
 * The program on `app` deletes them. When `app` is lost, or was made anew without the program, OpsCrew
 * does it from this computer (`pool-from-here.ts`). Either way this computer's record stays until the
 * provider's list was empty.
 */
import {
  applyHostPlan,
  HostApplyError,
  inspectAutoscale,
  planPoolRemoval,
  poolDropInPath,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRecord, PhaseName, RemoteExec } from "@opscrew/contracts";
import { isUserFacingError, listText, OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, onOneServer, poolServers } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { approveAndApplyHostPlan, type HostAdapterApi } from "../shared";
import {
  type PoolRecord,
  poolCostText,
  poolLeavesPlan,
  poolRecordOf,
  readPoolFile,
  readPoolRecord,
  recordPlace,
} from "../shared/pool-record";
import { deployShell } from "../status/certificates";
import { autoscaleConfirmPhrase } from "./autoscale";
import { sharesOf } from "./own";
import { deleteCreatedServersFromHere, forgetPool, readPoolHost } from "./pool-from-here";
import type { ProvisionServices } from "./types";

export interface PoolRemovalInput {
  plan: DeployPlan;
  /** `everything`: the whole app goes. `left`: only a pool that the plan doesn't have (any more). */
  what: "everything" | "left";
  /** The command that goes on after a stop, with its flags. */
  command: string;
  phase: PhaseName;
  services?:
    | (Pick<ProvisionServices, "remote" | "serverPool" | "sleep"> & {
        own?: { host?: Partial<HostAdapterApi> | undefined } | undefined;
      })
    | undefined;
  /** Reads what `app` has of the pool (tests; default over SSH). */
  inspect?: ((remote: RemoteExec) => ReturnType<typeof inspectAutoscale>) | undefined;
}

/**
 * The pool that goes with the whole app: this computer's record. Without one another computer may have
 * installed the plan's: from then on its slots have keys.
 */
async function wholePool(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<PoolRecord | undefined> {
  const read = await readPoolFile(deps.paths);
  if (read !== undefined) return read === "gone" ? undefined : read;
  return poolServers(plan).some((server) => server.publicKey !== undefined)
    ? poolRecordOf(plan)
    : undefined;
}

/**
 * The servers that `destroy` deletes besides the ones the plan keeps, for its summary: a line, or
 * none. Reads only local files.
 */
export async function createdServersLine(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<string | undefined> {
  const record = await wholePool(deps, plan);
  if (record === undefined) return undefined;
  const names = record.servers.map((server) => server.name);
  return `Servers on demand at ${record.provider}, deleted first, with an approval of their own: those of ${listText(names)} that exist now.`;
}

/**
 * Deletes the pool's servers at the provider and removes its program and credential, when the plan
 * doesn't have it any more or the whole app goes. Does nothing, and asks `app` one read-only question
 * at most, for an app without one. Returns the approvals it was given.
 * @throws OpsCrewError naming what is left, what it costs and the command that goes on. Nothing may
 * then be installed over the pool, and `app` may not be deleted.
 */
export async function removeCreatedServers(
  deps: PhaseDeps,
  input: PoolRemovalInput,
): Promise<ApprovalRecord[]> {
  const { plan, what, command, phase, services = {} } = input;
  const known =
    what === "everything" ? await wholePool(deps, plan) : await readPoolRecord(deps.paths);
  // An app on another app's server can't have a pool, and its deploy key may be gone by now.
  const never = !onOneServer(plan.target.provider) || sharesOf(plan) !== undefined;
  if (known === undefined && never) return [];
  if (known !== undefined && what === "left" && !poolLeavesPlan(recordPlace(known), plan)) {
    return [];
  }

  let remote: RemoteExec | undefined;
  if (known === undefined) {
    // Another computer may have installed it: then only `app` knows of it.
    let found = "";
    try {
      remote = await deployShell(deps, plan, services);
      const command = `if [ -e '${poolDropInPath(plan.app.name)}' ]; then echo pool_program:yes; fi`;
      found = (await remote?.run(command, { timeoutMs: 30_000 }))?.stdout ?? "";
    } catch (error) {
      // Nothing says that there was a pool, so a server that can't be reached is no reason to stop.
      if (!isUserFacingError(error)) throw error;
    }
    if (remote === undefined || !/^pool_program:yes$/m.test(found)) return [];
  } else {
    const host = await readPoolHost(deps, plan, services);
    if (host.state !== "program") {
      deps.reporter.warn(
        host.state === "silent"
          ? `The server app doesn't answer (${host.why}), so the program there can't delete ${plan.app.name}'s servers on demand. OpsCrew does it from this computer.`
          : `The server app doesn't have the program that made ${plan.app.name}'s servers on demand. OpsCrew deletes them from this computer.`,
      );
      const approval = await deleteCreatedServersFromHere(deps, {
        plan,
        record: known,
        command,
        services,
      });
      return approval === undefined ? [] : [approval];
    }
    remote = host.remote;
  }

  const rootImage = IMAGES.caddy.ref;
  const facts =
    input.inspect === undefined
      ? await inspectAutoscale(remote, "docker", rootImage)
      : await input.inspect(remote);
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "inspect the program for servers on demand (read-only)",
    target: "app",
    decision: "allow",
  });
  const recipe = facts.pool?.recipes?.[plan.app.name];
  if (known === undefined && what === "left") {
    // Without its recipe OpsCrew can't tell, so it changes nothing.
    if (recipe === undefined) return [];
    const { provider, location, slots } = recipe;
    if (!poolLeavesPlan({ provider, location, names: slots }, plan)) return [];
  }
  const hostPlan = planPoolRemoval({ app: plan.app.name, facts });
  if (hostPlan === undefined) return [];

  const names = [
    ...new Set([...(known?.servers.map((server) => server.name) ?? []), ...(recipe?.slots ?? [])]),
  ];
  const host = services.own?.host;
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  try {
    const outcome = await approveAndApplyHostPlan(deps, {
      plan: hostPlan,
      remote,
      apply: (r, p, given) => {
        const options = { ...given, rootImage };
        return host?.apply === undefined ? applyHostPlan(r, p, options) : host.apply(r, p, options);
      },
      verifyLogin: async () => true,
      title: `Delete ${plan.app.name}'s servers on demand`,
      server: "app",
      planOf: "the servers on demand",
      upToDate: `${plan.app.name} has no servers on demand.`,
      intro: [
        `Every server, address and disk of the pool is deleted at the provider${names.length === 0 ? "" : ` (at most ${listText(names)})`}. They run copies of the app and hold none of its data. Until the provider's list is empty, the program and its token stay on app and nothing else changes.`,
      ],
      command,
      phase,
      allowDestroy: true,
      confirmPhrase: autoscaleConfirmPhrase(plan),
      secrets: async () => ({}),
      applying: `Deleting ${plan.app.name}'s servers on demand; this can take some minutes`,
    });
    // Only an empty list lets the step finish.
    if (outcome.applied) await forgetPool(deps);
    return outcome.approval === undefined ? [] : [outcome.approval];
  } catch (error) {
    if (!(error instanceof HostApplyError)) throw error;
    const listed = /aren't all gone: ([a-z0-9, -]+)\./.exec(error.message)?.[1]?.split(", ");
    const left = listed ?? names;
    const cost = poolCostText(known, left);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${error.message}${left.length === 0 ? "" : ` ${listText(left)} may still cost money${cost}.`}`,
      {
        hint: `Run \`${command}\` again: it goes on with what is left. If the provider refuses the pool's token, put a new one on app first: \`opscrew rotate controller-token${flags}\`.`,
        cause: error,
      },
    );
  }
}
