/**
 * Taking away an app's servers on demand that the plan doesn't have any more (feature 100, T10021;
 * ADR 0042, amendment of 2026-12-23, points 15 and 16): `opscrew provision` before it installs
 * anything over them, `opscrew destroy` before it deletes the server that knows them.
 *
 * The program on `app` deletes them. When `app` is lost, or was made anew without the program, OpsCrew
 * does it from this computer (`pool-from-here.ts`). Either way this computer's record stays until the
 * provider's list was empty.
 *
 * What goes from `app` with them are the settings of their copies too, which a credential rotation that
 * has begun, and its undo, still read. So nothing goes there while one is unfinished, unless the whole
 * app goes ({@link requireNoRotation}).
 */
import {
  applyHostPlan,
  HostApplyError,
  hasPoolProgram,
  inspectAutoscale,
  POOL_EMPTIED_TEXT,
  POOL_ROTATION_TEXT,
  planPoolRemoval,
} from "@opscrew/connector-ssh-host";
import type {
  ApprovalRecord,
  PhaseName,
  RemoteExec,
  Reporter,
  UserFacingError,
} from "@opscrew/contracts";
import {
  errorText,
  isUserFacingError,
  listText,
  OpsCrewError,
  toPosixRelative,
} from "@opscrew/core";
import { checkEnvironmentKey, IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, onOneServer, poolServers } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { ADDON_ROTATION_HASH, readPendingRotation, rotateCommand } from "../rotate/values-pending";
import {
  approveAndApplyHostPlan,
  approveHostPlan,
  type HostAdapterApi,
  type HostPlanStep,
  hasDeployment,
  PlanRefusedError,
} from "../shared";
import {
  type DeployPause,
  namedPauseOf,
  rotationPauseRefusal,
} from "../shared/deploy-pause";
import { requireSamePoolId } from "../shared/pool-id";
import { poolPlace } from "../shared/pool-place";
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
import type { AppAnswer } from "./on-server";
import { sharesOf } from "./own";
import {
  approvePoolDeletion,
  deleteCreatedServersFromHere,
  forgetPool,
  hasPoolToken,
  type PoolFromHereInput,
  type PoolMore,
  planAppGone,
  planPoolDeletion,
  poolMore,
  poolQuestion,
  readPoolHost,
  readPoolList,
  requireNoneListed,
  savePoolDeletion,
  showPoolDeletion,
} from "./pool-from-here";
import type { NotChecked, ProvisionServices } from "./types";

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
  notChecked?: NotChecked[] | undefined;
  /** What pauses the environment's deploys, as GitHub says it: another computer's rotation does. */
  paused?: DeployPause | undefined;
  services?:
    | (Pick<ProvisionServices, "remote" | "serverPool" | "sleep"> & {
        own?: { host?: Partial<HostAdapterApi> | undefined } | undefined;
      })
    | undefined;
  /** What `app` answered to a question that has {@link poolQuestion} in it (default: asked now). */
  asked?: (() => Promise<AppAnswer>) | undefined;
  /** Reads what `app` has of the pool (tests; default over SSH). */
  inspect?: ((remote: RemoteExec) => ReturnType<typeof inspectAutoscale>) | undefined;
}

/** The plan of a pool's removal, as the list of what follows names it. */
const DELETION = "the deletion of the servers on demand";

/** What `--approve` and `--confirm` a pool's removal needs. */
export interface PoolApproval {
  hash: string;
  /** Absent for a plan that deletes nothing. */
  confirm?: string;
}

/** How a pool goes. */
type Removal =
  /**
   * The program on `app` deletes the servers, or only files are left there. `ends`: nothing of the pool
   * is left after it, so this computer forgets it.
   */
  | {
      by: "app";
      step: HostPlanStep;
      known: PoolRecord | undefined;
      names: string[];
      ends: boolean;
    }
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
 * installed the plan's: from then on its slots have keys. Its id only that computer and `app` know.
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

/** {@link requireNoRotation}'s stop: a credential rotation that has begun still needs the pool. */
class RotationNeedsPoolError extends OpsCrewError {
  constructor(message: string, hint: string) {
    super("PHASE_PRECONDITION", message, { hint });
    this.name = "RotationNeedsPoolError";
  }
}

/** The rotation this computer began and hasn't finished, of values that the app's servers hold. */
async function begunHere(deps: Pick<PhaseDeps, "paths" | "redactor">) {
  const pending = await readPendingRotation(deps);
  return pending === undefined ||
    pending.step === "planned" ||
    pending.target !== undefined ||
    pending.hash === ADDON_ROTATION_HASH
    ? undefined
    : pending;
}

/** The pause of a rotation that changes the app's settings; one with a name of its own (`NAMED_ROTATIONS`) doesn't. */
function pausedByRotation(deps: Pick<PhaseDeps, "paths">, { plan, paused }: PoolRemovalInput) {
  return paused?.reason === "rotation" &&
    namedPauseOf(paused.hash, deps.paths.environment, plan.app.name) === undefined
    ? paused
    : undefined;
}

/**
 * Refuses to take what `app` has of the pool while a credential rotation has begun: this computer's,
 * another one's that pauses the deploys, or one that holds the app (`held`, as `app` says). `rotate`
 * and its `--undo` read the copies' settings there, and couldn't go on without them.
 * @throws RotationNeedsPoolError saying how to finish or undo it.
 */
async function requireNoRotation(
  deps: PhaseDeps,
  input: PoolRemovalInput,
  held: boolean,
): Promise<void> {
  const { plan, command } = input;
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const why = `taking ${plan.app.name}'s servers on demand away now would delete settings that the rotation still needs, so OpsCrew took none of them away.`;
  const pending = await begunHere(deps);
  if (pending !== undefined) {
    const rotate = rotateCommand(pending.names, flags);
    const undo =
      pending.step === "switched" ? "" : `, or put the old values back with \`${rotate} --undo\``;
    throw new RotationNeedsPoolError(
      `The rotation of ${listText(pending.names)} in ${environment} is unfinished, and ${why}`,
      `Put opscrew/ back as it was when the rotation began, then finish it with \`${rotate}\`${undo}. After that, with scaling.pool out of ${toPosixRelative(root, deps.paths.files.plan)}, run \`${command}\`.`,
    );
  }
  const pause = pausedByRotation(deps, input);
  if (pause !== undefined) {
    const refusal = await rotationPauseRefusal(deps, {
      plan,
      environment: checkEnvironmentKey(plan),
      pause,
      flags,
      why: `and ${why}`,
      command,
    });
    throw new RotationNeedsPoolError(refusal.message, refusal.hint ?? "");
  }
  if (held) {
    throw new RotationNeedsPoolError(
      `A ${POOL_ROTATION_TEXT} of ${plan.app.name}, begun on another computer, is unfinished on the server app, and ${why}`,
      `Finish it with \`opscrew rotate\` and its services there, or put the old values back with \`--undo\` there. Then run \`${command}\` again.`,
    );
  }
}

const QUIET: Reporter = {
  step: () => undefined,
  info: () => undefined,
  success: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/**
 * Stops a command before it changes anything when it would take a pool away that a credential rotation
 * still needs ({@link requireNoRotation}). It asks `app` only when this computer has a pool on record
 * that left the plan, or knows of a rotation. Whatever else keeps OpsCrew from looking is left to
 * {@link removeCreatedServers}.
 */
export async function requireNoRotationNeedsPool(
  deps: PhaseDeps,
  input: PoolRemovalInput,
): Promise<void> {
  const rotates =
    (await begunHere(deps)) !== undefined || pausedByRotation(deps, input) !== undefined;
  const known = await readPoolRecord(deps.paths);
  const leaves = known !== undefined && (await leftPool(deps, input.plan)) !== undefined;
  if (!leaves && (!rotates || known !== undefined)) return;
  try {
    await planRemoval({ ...deps, reporter: QUIET }, { ...input, notChecked: undefined });
  } catch (error) {
    if (error instanceof RotationNeedsPoolError || !isUserFacingError(error)) throw error;
  }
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
    if (input.asked === undefined) {
      remote = await deployShell(deps, plan, services);
      const reply = await remote?.run(poolQuestion(plan.app.name), { timeoutMs: 30_000 });
      answer = reply?.stdout ?? "";
    } else {
      ({ shell: remote, stdout: answer } = await input.asked());
    }
  } catch (error) {
    // Nothing says that there was a pool, so a server that can't be reached is no reason to stop.
    if (!isUserFacingError(error)) throw error;
  }
  if (remote === undefined || !/^pool_program:/m.test(answer)) {
    // OpsCrew never puts a pool on a server whose access isn't public.
    const asks = plan.target.provider !== "own" || plan.target.access === "public";
    if (hasDeployment(plan) && asks) {
      input.notChecked?.push({
        text: `Whether another computer gave ${plan.app.name} servers on demand, which may still cost money (the server app couldn't be asked)`,
        plan: DELETION,
        when: "if there are any",
      });
      deps.reporter.warn(
        `OpsCrew couldn't ask the server app of ${plan.app.name} whether another computer gave it servers on demand, and this computer has no record of any. If it had some, they may still exist and cost money: look at the pool's ${poolPlace(plan.scaling?.pool?.provider)} in its provider's console.`,
      );
    }
    return undefined;
  }
  const program = /^pool_program:yes$/m.test(answer);
  // The scaling's own step deletes an unused token beside a scaling that stays.
  const scales =
    plan.scaling?.autoscale !== undefined || plan.scaling?.workerAutoscale !== undefined;
  const token = /^pool_token:(yes|unknown)$/m.test(answer) && (what === "everything" || !scales);
  const more = poolMore(answer);
  // The copies' settings, which a deploy that started before a removal puts there again. With the whole
  // app its folder goes.
  const left = more.left && what === "left" && plan.scaling?.pool === undefined;
  return program || token || left
    ? planOnApp(deps, input, remote, undefined, program, { ...more, left })
    : undefined;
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
  if (host.state === "program") {
    return planOnApp(deps, input, host.remote, known, true, host.more);
  }
  if (host.state !== "silent") {
    const removed = host.state === "no-program" && host.emptied;
    if (removed || known.emptied === true) {
      const token = hasPoolToken(deps, here);
      // The removal on `app` saw the list empty and took the program away. Else that one was still there.
      if (!token && !removed) return { by: "user", input: here };
      if (!token || (await readPoolList(deps, here, true)).resources.length === 0) {
        // One that was cut off left something there, which goes before the record does.
        const rest =
          host.state === "no-program" && host.more.left
            ? await planOnApp(deps, input, host.remote, known, false, host.more)
            : undefined;
        return rest ?? { by: "record" };
      }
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

/**
 * The host plan with which `app` deletes the servers, its program and its credential, or without the
 * program what is left there.
 */
async function planOnApp(
  deps: PhaseDeps,
  input: PoolRemovalInput,
  remote: RemoteExec,
  known: PoolRecord | undefined,
  program: boolean,
  more: PoolMore,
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
  requireSamePoolId(deps, known, { plan, onApp: recipe?.poolId, command });
  if (program && known === undefined && what === "left") {
    // Without its recipe OpsCrew can't tell, so it changes nothing.
    if (recipe === undefined) {
      input.notChecked?.push({
        text: `Which servers on demand ${app} has, which may still cost money (what the server app has of them couldn't be read)`,
        plan: DELETION,
        when: "if there are any",
      });
      deps.reporter.warn(
        `The server app of ${app} has the program for servers on demand, but OpsCrew couldn't read which servers it makes, so it left them as they are. They may still exist and cost money: look at the pool's ${poolPlace(plan.scaling?.pool?.provider)} in its provider's console, then run \`${command}\` again.`,
      );
      return undefined;
    }
    const { provider, location, slots } = recipe;
    if (!poolLeavesPlan({ provider, location, names: slots }, plan)) return undefined;
  }
  const hostPlan = planPoolRemoval({ app, facts, wholeApp: what === "everything" });
  if (hostPlan === undefined) return undefined;
  // An unused credential is no rotation's.
  if (what === "left" && (program || more.left))
    await requireNoRotation(deps, input, more.rotation);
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
      : more.left
        ? {
            title: `Remove what is left on app of ${app}'s servers on demand`,
            planOf: "what is left of the servers on demand",
            upToDate: `Nothing is left on app of ${app}'s servers on demand.`,
            applying: `Removing what is left on app of ${app}'s servers on demand`,
          }
        : {
            title: `Delete the unused controller token of "${app}"`,
            planOf: "the unused controller token",
            upToDate: `"${app}" has no unused controller token.`,
            applying: `Deleting the unused controller token of "${app}"`,
          }),
  };
  return { by: "app", step, known, names, ends: program || known !== undefined };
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
    input.notChecked?.push({
      text: deps.redactor.redact(`The deletion of the servers on demand (${errorText(error)})`),
      plan: DELETION,
      when: "if there are any",
    });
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
  { step, known, names, ends }: Extract<Removal, { by: "app" }>,
): Promise<ApprovalRecord[]> {
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  try {
    const outcome = await approveAndApplyHostPlan(deps, step);
    // Only an empty list lets the step finish.
    if (outcome.applied && ends) await forgetPool(deps);
    return outcome.approval === undefined ? [] : [outcome.approval];
  } catch (error) {
    if (!(error instanceof HostApplyError)) throw error;
    const again = `Run \`${command}\` again: it goes on with what is left.`;
    const emptied = step.allowDestroy !== true || error.message.includes(POOL_EMPTIED_TEXT);
    // It began while the step ran. The provider's reason may name one too, so not in that case.
    const rotates =
      error.message.includes(POOL_ROTATION_TEXT) && !error.message.includes("aren't all gone");
    if (emptied && !rotates) {
      throw new OpsCrewError("COMMAND_FAILED", error.message, { hint: again, cause: error });
    }
    const listed = /aren't all gone: ([a-z0-9, -]+)\./.exec(error.message)?.[1]?.split(", ");
    const left = emptied ? [] : (listed ?? names);
    const cost = poolCostText(known, left);
    const rotate = `\`opscrew rotate controller-token${flags}\``;
    // `rotate` takes the pool from this computer's record or from the plan.
    const elsewhere =
      known === undefined && (what === "left" || plan.scaling?.pool === undefined)
        ? `, on the computer that set the pool up: ${rotate}. This computer has no record of the pool, so here that command works only once you put scaling.pool back in ${toPosixRelative(root, deps.paths.files.plan)} as it was; take it out again afterwards.`
        : `: ${rotate}.`;
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${error.message}${left.length === 0 ? "" : ` ${listText(left)} may still cost money${cost}.`}`,
      {
        hint: rotates
          ? `Finish the rotation on the computer where it began (\`opscrew rotate\` and its services), or put the old values back with \`--undo\` there. Then run \`${command}\` again.`
          : `${again} If the provider refuses the pool's token, put a new one on app first${elsewhere}`,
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
    // Its program is there, as below, and the next run says what else is in the way.
    if (look instanceof RotationNeedsPoolError) throw error;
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
