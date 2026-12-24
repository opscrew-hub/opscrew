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
  hasPoolProgram,
  inspectAutoscale,
  planPoolRemoval,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRecord, PhaseName, RemoteExec, UserFacingError } from "@opscrew/contracts";
import { errorText, isUserFacingError, listText, OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, onOneServer, poolServers } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import {
  approveAndApplyHostPlan,
  approveHostPlan,
  type HostAdapterApi,
  type HostPlanStep,
  hasDeployment,
  PlanRefusedError,
} from "../shared";
import {
  leftPool,
  type PoolRecord,
  poolCostText,
  poolLeavesPlan,
  poolRecordOf,
  readPoolFile,
  readPoolRecord,
  requireSamePoolApp,
} from "../shared/pool-record";
import { deployShell } from "../status/certificates";
import { autoscaleConfirmPhrase } from "./autoscale";
import { sharesOf } from "./own";
import {
  approvePoolDeletion,
  deleteCreatedServersFromHere,
  forgetPool,
  hasPoolToken,
  type PoolFromHereInput,
  planAppGone,
  planPoolDeletion,
  poolQuestion,
  readPoolHost,
  readPoolList,
  requireNoneListed,
  savePoolDeletion,
  showPoolDeletion,
} from "./pool-from-here";
import type { ProvisionServices } from "./types";

export interface PoolRemovalInput {
  plan: DeployPlan;
  /** `everything`: the whole app goes. `left`: only a pool that the plan doesn't have (any more). */
  what: "everything" | "left";
  /** The command that goes on after a stop, with its flags. */
  command: string;
  /** The same for a script, with every flag it needs but the pool's own (default `command`). */
  scriptCommand?: string | undefined;
  phase: PhaseName;
  /** The infrastructure's state says that OpsCrew deleted `app`. */
  appDeleted?: boolean | undefined;
  /**
   * This command deletes `app` itself next. What an emptied pool's list says before that isn't the last
   * word, so {@link settleEmptiedPool} looks after it.
   */
  appGoesNext?: boolean | undefined;
  /** With `--plan-only`: what OpsCrew couldn't look at or show is kept here for the run's result. */
  notChecked?: string[] | undefined;
  services?:
    | (Pick<ProvisionServices, "remote" | "serverPool" | "sleep"> & {
        own?: { host?: Partial<HostAdapterApi> | undefined } | undefined;
      })
    | undefined;
  /** Reads what `app` has of the pool (tests; default over SSH). */
  inspect?: ((remote: RemoteExec) => ReturnType<typeof inspectAutoscale>) | undefined;
}

/** What `--approve` and `--confirm` a pool's removal needs. */
export interface PoolApproval {
  hash: string;
  /** Absent for a plan that deletes nothing. */
  confirm?: string;
}

/** How a pool goes. */
type Removal =
  /** The program on `app` deletes the servers, or only its credential is left there. */
  | { by: "app"; step: HostPlanStep; known: PoolRecord | undefined; names: string[] }
  | { by: "here"; input: PoolFromHereInput }
  /**
   * Its list was empty before; the user gives their word on it ({@link planAppGone}). `blocked`: why
   * OpsCrew can't look at `app`.
   */
  | {
      by: "user";
      input: PoolFromHereInput;
      why?: string | undefined;
      blocked?: UserFacingError | undefined;
    }
  /** Its list is empty, and `app` doesn't make any again. */
  | { by: "record" };

/**
 * The pool that goes with the whole app: this computer's record. Without one another computer may have
 * installed the plan's: from then on its slots have keys.
 */
export async function wholePool(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<PoolRecord | undefined> {
  const read = await readPoolFile(deps.paths);
  if (read !== undefined) return read === "gone" ? undefined : read;
  return poolServers(plan).some((server) => server.publicKey !== undefined)
    ? poolRecordOf(plan)
    : undefined;
}

/** The name to type for the pool that goes with the app; undefined when no local file knows one. */
export async function poolConfirmName(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<string | undefined> {
  return (await wholePool(deps, plan)) === undefined ? undefined : autoscaleConfirmPhrase(plan);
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

/** How the pool that goes, goes; undefined when there is none. Changes nothing. */
async function planRemoval(deps: PhaseDeps, input: PoolRemovalInput): Promise<Removal | undefined> {
  const { plan, what, services = {} } = input;
  const known =
    what === "everything" ? await wholePool(deps, plan) : await readPoolRecord(deps.paths);
  if (known !== undefined) {
    if (what === "left" && (await leftPool(deps, plan)) === undefined) return undefined;
    requireSamePoolApp(known, plan);
    return planKnownRemoval(deps, input, known);
  }
  // An app on another app's server can't have a pool, and its deploy key may be gone by now.
  if (!onOneServer(plan.target.provider) || sharesOf(plan) !== undefined) return undefined;
  if (input.appDeleted === true) return undefined;

  // Another computer may have installed one: then only `app` knows of it.
  let remote: RemoteExec | undefined;
  let answer = "";
  try {
    remote = await deployShell(deps, plan, services);
    answer = (await remote?.run(poolQuestion(plan.app.name), { timeoutMs: 30_000 }))?.stdout ?? "";
  } catch (error) {
    // Nothing says that there was a pool, so a server that can't be reached is no reason to stop.
    if (!isUserFacingError(error)) throw error;
  }
  if (remote === undefined || !/^pool_program:/m.test(answer)) {
    // OpsCrew never puts a pool on a server whose access isn't public.
    const asks = plan.target.provider !== "own" || plan.target.access === "public";
    if (hasDeployment(plan) && asks) {
      input.notChecked?.push(
        `Whether another computer gave ${plan.app.name} servers on demand, which may still cost money (the server app couldn't be asked)`,
      );
      deps.reporter.warn(
        `OpsCrew couldn't ask the server app of ${plan.app.name} whether another computer gave it servers on demand, and this computer has no record of any. If it had some, they may still exist and cost money: look at the pool's project in its provider's console.`,
      );
    }
    return undefined;
  }
  const program = /^pool_program:yes$/m.test(answer);
  // The scaling's own step deletes an unused token beside a scaling that stays.
  const scales =
    plan.scaling?.autoscale !== undefined || plan.scaling?.workerAutoscale !== undefined;
  const token = /^pool_token:(yes|unknown)$/m.test(answer) && (what === "everything" || !scales);
  return program || token ? planOnApp(deps, input, remote, undefined, program) : undefined;
}

/**
 * {@link planRemoval} of a pool that is on record.
 *
 * With its token here, the provider's list is always read before the record goes. A mark that the pool
 * was empty (the record's, or a removal's on `app`) only saves the typed word: `app` may have made
 * servers after it, or come back from an image that has it.
 */
async function planKnownRemoval(
  deps: PhaseDeps,
  input: PoolRemovalInput,
  known: PoolRecord,
): Promise<Removal | undefined> {
  const { plan, what, command, scriptCommand, appDeleted, services = {} } = input;
  const here: PoolFromHereInput = {
    plan,
    record: known,
    command,
    scriptCommand,
    appDeleted,
    services,
  };
  let host: Awaited<ReturnType<typeof readPoolHost>>;
  try {
    host = await readPoolHost(deps, here);
  } catch (error) {
    if (known.emptied !== true || what !== "everything" || !isUserFacingError(error)) throw error;
    if (input.appGoesNext === true) return laterLook(deps, plan);
    await requireNoneListed(deps, here, error);
    return { by: "user", input: here, why: errorText(error), blocked: error };
  }
  if (host.state === "program") return planOnApp(deps, input, host.remote, known, true);
  if (host.state !== "silent") {
    const removed = host.state === "no-program" && host.emptied;
    if (removed || known.emptied === true) {
      if (!hasPoolToken(deps, here)) {
        // The removal on `app` saw the list empty and took the program away. Else that one was still there.
        return removed ? { by: "record" } : { by: "user", input: here };
      }
      if ((await readPoolList(deps, here, true)).resources.length === 0) return { by: "record" };
    }
  } else if (known.emptied === true) {
    // `app` comes back before anything is installed over the pool: that ends it.
    if (what === "left") return undefined;
    if (input.appGoesNext === true) return laterLook(deps, plan);
    if (!hasPoolToken(deps, here)) return { by: "user", input: here, why: `${host.why}.` };
  }
  deps.reporter.warn(
    host.state === "silent"
      ? `The server app doesn't answer (${host.why}), so the program there can't delete ${plan.app.name}'s servers on demand. OpsCrew does it from this computer.`
      : host.state === "deleted"
        ? `The server app is deleted already. OpsCrew deletes ${plan.app.name}'s servers on demand from this computer.`
        : `The server app doesn't have the program that made ${plan.app.name}'s servers on demand. OpsCrew deletes them from this computer.`,
  );
  return { by: "here", input: here };
}

/** Leaves an emptied pool to {@link settleEmptiedPool}. */
function laterLook(deps: Pick<PhaseDeps, "reporter">, plan: DeployPlan): undefined {
  deps.reporter.info(
    `The provider listed none of ${plan.app.name}'s servers on demand when OpsCrew last looked. OpsCrew comes back to them once the server app is deleted: nothing makes any then.`,
  );
  return undefined;
}

/** The host plan with which `app` deletes the servers, its program and its credential. */
async function planOnApp(
  deps: PhaseDeps,
  input: PoolRemovalInput,
  remote: RemoteExec,
  known: PoolRecord | undefined,
  program: boolean,
): Promise<Removal | undefined> {
  const { plan, what, command, scriptCommand, phase, services = {} } = input;
  const app = plan.app.name;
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
  if (program && !hasPoolProgram(facts, app)) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The server app of ${app} has the program for servers on demand, but OpsCrew couldn't read what it has of it, so its servers may still exist. Nothing was deleted.`,
      { hint: `Run \`${command}\` again. If this stays, look at \`opscrew status\`.` },
    );
  }
  const recipe = facts.pool?.recipes?.[app];
  if (program && known === undefined && what === "left") {
    // Without its recipe OpsCrew can't tell, so it changes nothing.
    if (recipe === undefined) {
      input.notChecked?.push(
        `Which servers on demand ${app} has, which may still cost money (what the server app has of them couldn't be read)`,
      );
      deps.reporter.warn(
        `The server app of ${app} has the program for servers on demand, but OpsCrew couldn't read which servers it makes, so it left them as they are. They may still exist and cost money: look at the pool's project in its provider's console, then run \`${command}\` again.`,
      );
      return undefined;
    }
    const { provider, location, slots } = recipe;
    if (!poolLeavesPlan({ provider, location, names: slots }, plan)) return undefined;
  }
  const hostPlan = planPoolRemoval({ app, facts });
  if (hostPlan === undefined) return undefined;
  const names = [
    ...new Set([...(known?.servers.map((server) => server.name) ?? []), ...(recipe?.slots ?? [])]),
  ];
  const host = services.own?.host;
  const step: HostPlanStep = {
    plan: hostPlan,
    remote,
    apply: (r, p, given) => {
      const options = { ...given, rootImage };
      return host?.apply === undefined ? applyHostPlan(r, p, options) : host.apply(r, p, options);
    },
    verifyLogin: async () => true,
    server: "app",
    command,
    approveCommand: scriptCommand,
    phase,
    secrets: async () => ({}),
    ...(program
      ? {
          title: `Delete ${app}'s servers on demand`,
          planOf: "the servers on demand",
          upToDate: `${app} has no servers on demand.`,
          intro: [
            `Every server, address and disk of the pool is deleted at the provider${names.length === 0 ? "" : ` (at most ${listText(names)})`}. They run copies of the app and hold none of its data. Until the provider's list is empty, the program and its token stay on app and nothing else changes.`,
          ],
          allowDestroy: true,
          confirmPhrase: autoscaleConfirmPhrase(plan),
          applying: `Deleting ${app}'s servers on demand; this can take some minutes`,
        }
      : {
          title: `Delete the unused controller token of "${app}"`,
          planOf: "the unused controller token",
          upToDate: `"${app}" has no unused controller token.`,
          applying: `Deleting the unused controller token of "${app}"`,
        }),
  };
  return { by: "app", step, known, names };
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
  const removal = await planRemoval(deps, input);
  return removal === undefined ? [] : carryOut(deps, input, removal);
}

async function carryOut(
  deps: PhaseDeps,
  input: PoolRemovalInput,
  removal: Removal,
): Promise<ApprovalRecord[]> {
  if (removal.by === "here") return [await deleteCreatedServersFromHere(deps, removal.input)];
  if (removal.by === "app") return removeOnApp(deps, input, removal);
  const approvals: ApprovalRecord[] = [];
  if (removal.by === "user") {
    const gone = planAppGone(deps, removal.input, removal.why);
    approvals.push(await approvePoolDeletion(deps, removal.input, gone));
    // The approval may have waited for hours.
    if (removal.blocked) await requireNoneListed(deps, removal.input, removal.blocked);
  }
  await forgetPool(deps);
  deps.reporter.success(`${input.plan.app.name} has no servers on demand any more.`);
  return approvals;
}

/**
 * Shows what {@link removeCreatedServers} would do, for `--plan-only`, and returns what a script needs
 * to approve it; undefined when there is nothing to approve. It never stops the run: what it can't
 * show goes to the input's `notChecked` too.
 */
export async function previewCreatedServers(
  deps: PhaseDeps,
  input: PoolRemovalInput,
): Promise<PoolApproval | undefined> {
  try {
    const removal = await planRemoval(deps, input);
    if (removal === undefined || removal.by === "record") return undefined;
    if (removal.by === "app") {
      const { hash, changes } = await approveHostPlan(deps, { ...removal.step, planOnly: true });
      const confirm = removal.step.confirmPhrase;
      return changes.length === 0
        ? undefined
        : { hash, ...(confirm === undefined ? {} : { confirm }) };
    }
    const deletion =
      removal.by === "here"
        ? await planPoolDeletion(deps, removal.input)
        : planAppGone(deps, removal.input, removal.why);
    showPoolDeletion(deps, deletion);
    await savePoolDeletion(deps, deletion);
    return { hash: deletion.hash, confirm: deletion.confirmPhrase };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    input.notChecked?.push(
      deps.redactor.redact(`The deletion of the servers on demand (${errorText(error)})`),
    );
    deps.reporter.warn(
      deps.redactor.redact(
        `The servers on demand of ${input.plan.app.name} go first, and OpsCrew can't show that plan now. ${errorText(error)}${error.hint === undefined ? "" : ` ${error.hint}`}`,
      ),
    );
    return undefined;
  }
}

async function removeOnApp(
  deps: PhaseDeps,
  { command, plan, what }: PoolRemovalInput,
  { step, known, names }: Extract<Removal, { by: "app" }>,
): Promise<ApprovalRecord[]> {
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  try {
    const outcome = await approveAndApplyHostPlan(deps, step);
    // Only an empty list lets the step finish.
    if (outcome.applied && step.allowDestroy === true) await forgetPool(deps);
    return outcome.approval === undefined ? [] : [outcome.approval];
  } catch (error) {
    if (!(error instanceof HostApplyError)) throw error;
    const listed = /aren't all gone: ([a-z0-9, -]+)\./.exec(error.message)?.[1]?.split(", ");
    const left = listed ?? names;
    const cost = poolCostText(known, left);
    const rotate = `\`opscrew rotate controller-token${flags}\``;
    // `rotate` takes the pool from this computer's record or from the plan.
    const elsewhere =
      known === undefined && (what === "left" || plan.scaling?.pool === undefined)
        ? `, on the computer that set the pool up: ${rotate}. This computer has no record of the pool, so here that command works only once you put scaling.pool back in opscrew/plan.yaml as it was; take it out again afterwards.`
        : `: ${rotate}.`;
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${error.message}${left.length === 0 ? "" : ` ${listText(left)} may still cost money${cost}.`}`,
      {
        hint: `Run \`${command}\` again: it goes on with what is left. If the provider refuses the pool's token, put a new one on app first${elsewhere}`,
        cause: error,
      },
    );
  }
}

/**
 * `app` can't be reached (`error`), so the command stops. When nothing answers there, the servers on
 * demand it made are deleted from this computer all the same, with an approval of their own: they cost
 * money.
 * @throws always: `error`, with a word on them when they are deleted or can't be.
 */
export async function deletePoolOfLostServer(
  deps: PhaseDeps,
  input: PoolRemovalInput,
  error: unknown,
): Promise<never> {
  if (!isUserFacingError(error)) throw error;
  const { plan, what } = input;
  const known = what === "everything" ? await wholePool(deps, plan) : await leftPool(deps, plan);
  if (known === undefined) throw error;
  requireSamePoolApp(known, plan);
  let removal: Removal | undefined;
  try {
    removal = await planKnownRemoval(deps, input, known);
  } catch (look) {
    if (!isUserFacingError(look)) throw look;
    throw new OpsCrewError("COMMAND_FAILED", `${error.message} ${look.message}`, {
      hint: [error.hint, look.hint].filter((hint) => hint !== undefined).join(" "),
      cause: error,
    });
  }
  // With its program there the next run deletes them, once the login works again.
  if (removal?.by !== "here" && removal?.by !== "user") throw error;
  try {
    await carryOut(deps, input, removal);
  } catch (refused) {
    // `app` may only be off for a while: then it isn't the servers on demand that stop the run.
    if (known.emptied !== true || !(refused instanceof PlanRefusedError)) throw refused;
    deps.reporter.info(`${refused.message} ${refused.hint ?? ""}`.trim());
    throw error;
  }
  const { displayName } = cloudProvider(known.provider);
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `${error.message} ${plan.app.name}'s servers on demand at ${displayName} are deleted.${what === "everything" ? " The app itself is still on your server." : ""}`,
    { ...(error.hint === undefined ? {} : { hint: error.hint }), cause: error },
  );
}

/**
 * Deletes a pool that left the plan from this computer when nothing answers at `app`, before a
 * command waits for it. In any other case the removal waits for `app` too.
 */
export async function removeLeftPoolOfSilentApp(
  deps: PhaseDeps,
  input: Omit<PoolRemovalInput, "what">,
): Promise<ApprovalRecord[]> {
  const known = await leftPool(deps, input.plan);
  if (known === undefined || known.emptied === true) return [];
  try {
    const host = await readPoolHost(deps, { ...input, record: known });
    if (host.state !== "silent") return [];
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return [];
  }
  return removeCreatedServers(deps, { ...input, what: "left" });
}

/**
 * Ends the mark of an emptied pool ({@link PoolRecord.emptied}) once OpsCrew deleted `app`: until then
 * the program there could make servers, so the list counts only now, and what is there goes like any
 * other. A stop doesn't end the rest of the teardown, which can't be taken back: it is returned, for the
 * command to throw at its end. The record stays, and the next run goes on with it.
 */
export async function settleEmptiedPool(
  deps: PhaseDeps,
  input: PoolRemovalInput,
): Promise<{ approvals: ApprovalRecord[]; stopped?: OpsCrewError }> {
  if ((await readPoolRecord(deps.paths))?.emptied !== true) return { approvals: [] };
  try {
    return { approvals: await removeCreatedServers(deps, { ...input, appDeleted: true }) };
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    deps.reporter.warn(`${error.message} OpsCrew finishes the rest of the teardown first.`);
    const stopped = new OpsCrewError(
      error instanceof OpsCrewError ? error.code : "COMMAND_FAILED",
      `${input.plan.app.name} is torn down, but OpsCrew isn't done with its servers on demand. ${error.message}`,
      { ...(error.hint === undefined ? {} : { hint: error.hint }), cause: error },
    );
    return { approvals: [], stopped };
  }
}
