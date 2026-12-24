/**
 * What `opscrew provision` asks before it installs an app's servers on demand, and what it says when
 * the one that it tries first fails (feature 100, T10008; ADR 0042, amendment of 2026-12-23, points 5,
 * 13, 14 and 16).
 *
 * The questions are read-only and come before the run changes anything: which id the pool has
 * (`../shared/pool-id`), and does the credential reach what carries it and nothing else.
 */
import { poolCredentialText } from "@opscrew/connector-ssh-host";
import type { PoolResource, RemoteExec, ServerPoolApi } from "@opscrew/contracts";
import { isUserFacingError, listText, OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { poolIdOf } from "../shared/pool-id";
import { poolPlace, poolSetup } from "../shared/pool-place";
import { poolCostText, poolLeavesPlan, poolRecordOf, readPoolRecord } from "../shared/pool-record";
import {
  askPoolProgram,
  outsidePoolHint,
  type PoolAccess,
  type PoolProgram,
  poolAccess,
  poolTokenVariables,
  probePool,
} from "./autoscale-pool";
import type { ProvisionServices } from "./types";

/** An app's pool whose credential and project were looked at. */
export interface PreparedPool {
  access: PoolAccess;
  /** The pool's own id, which `api` goes by. */
  poolId: string;
  /** The credential as `app` keeps it; undefined when only `app` has it. */
  credential: string | undefined;
  /** The pool's calls with that credential. */
  api: ServerPoolApi | undefined;
  /** What the provider has of the pool; undefined without `api`. */
  listed?: readonly PoolResource[] | undefined;
}

export interface PreparePoolInput {
  plan: DeployPlan;
  /** The command to run again after a stop. */
  command: string;
  /** The shell of `app`; undefined while there is none. */
  remote: () => Promise<RemoteExec | undefined>;
  /** Opens the pool (tests; default the provider's calls). */
  pool?: ProvisionServices["serverPool"] | undefined;
}

/** `reason` as a sentence of its own, without a secret. */
const sentence = (deps: Pick<PhaseDeps, "redactor">, reason: string) =>
  `${deps.redactor.redact(reason).replace(/\.$/, "")}.`;

/** Runs a question to the provider; when it can't be asked, its own error says that nothing changed. */
async function asked<T>(deps: Pick<PhaseDeps, "redactor">, question: () => Promise<T>): Promise<T> {
  try {
    return await question();
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    throw new OpsCrewError(
      error.code as OpsCrewError["code"],
      `${sentence(deps, error.message)} Nothing was changed.`,
      { ...(error.hint === undefined ? {} : { hint: error.hint }), cause: error },
    );
  }
}

/** The stop when the credential is set nowhere: how to make it. */
export function missingPoolCredential(
  plan: DeployPlan,
  { provider, envVars }: PoolAccess,
  command: string,
): OpsCrewError {
  const names = (poolRecordOf(plan)?.servers ?? []).map((server) => server.name);
  const setup = poolSetup(provider.id);
  const make =
    setup === undefined
      ? `Make a new ${poolPlace(provider.id)} at ${provider.displayName} (${provider.consoleUrl}) for them alone, and in it a token that can create and delete servers.`
      : `Open ${provider.displayName}'s console (${provider.consoleUrl}). ${setup}`;
  return new OpsCrewError(
    "CREDENTIALS_MISSING",
    `${plan.app.name}'s servers on demand (${listText(names)}) need a token of their own at ${provider.displayName}: the server app keeps it, and makes and deletes them with it. Nothing was changed.`,
    {
      hint: `${make} Set ${listText(envVars)} to ${envVars.length === 1 ? "it" : "them"} and run \`${command}\` again. The token OpsCrew uses for your other servers can't be this one: whoever gets into app could use it on them.`,
    },
  );
}

/**
 * Looks at the credential of `plan`'s pool and at what its project has. Undefined without a pool.
 * Read-only: it may run any number of times before the first approval.
 * @throws OpsCrewError `CREDENTIALS_MISSING` when neither this computer nor `app` has the credential;
 * `PHASE_PRECONDITION` when this computer and `app` have different ids for the pool, or its project has
 * anything without the id, also servers with this app's names and labels; the provider's own error when
 * it can't be asked.
 */
export async function preparePool(
  deps: PhaseDeps,
  { plan, command, remote, pool }: PreparePoolInput,
): Promise<PreparedPool | undefined> {
  const at = plan.scaling?.pool;
  const access = poolAccess(deps, plan, at);
  if (at === undefined || access === undefined) return undefined;
  const { envVars, credential } = access;
  const app = plan.app.name;
  // An `app` that is lost answers nobody, and the plan that makes it anew comes first.
  let program: PoolProgram | undefined;
  let silent = "";
  try {
    const shell = await remote();
    program = shell === undefined ? undefined : await askPoolProgram(shell, app);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    silent = ` OpsCrew couldn't ask app whether the program there made any of it: ${sentence(deps, error.message)}`;
  }
  // `app` keeps the credential it has as long as its pool stays where it is.
  if (credential === undefined && (program === undefined || poolLeavesPlan(program.place, plan))) {
    throw missingPoolCredential(plan, access, command);
  }
  const poolId = await poolIdOf(deps, { plan, onApp: program?.poolId, command });
  if (credential === undefined) {
    deps.reporter.info(
      `${listText(envVars)} isn't set here, so OpsCrew didn't check the token of ${app}'s servers on demand again. The one on app stays.`,
    );
    return { access, poolId, credential: undefined, api: undefined };
  }

  const api = pool?.(poolId) ?? access.open(credential, poolId);
  const probed = await asked(deps, () => probePool(deps, access, api));
  if (!probed.ok) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${sentence(deps, probed.reason)}${silent} Nothing was changed.`,
      { hint: outsidePoolHint(plan, access, command) },
    );
  }
  const { resources } = await asked(deps, () => api.list());
  return {
    access,
    poolId,
    credential: poolCredentialText(credential),
    api,
    listed: resources,
  };
}

/**
 * For the approval that puts the program on an `app` without one: the servers this computer has on
 * record while the provider lists none. A token of another project lists none either, and nothing would
 * ever delete them. Undefined when nothing says that one may run.
 */
export async function unlistedServersText(
  deps: Pick<PhaseDeps, "paths">,
  { plan, command }: Pick<PreparePoolInput, "plan" | "command">,
  { access, poolId, listed }: PreparedPool,
): Promise<string | undefined> {
  if (listed === undefined || listed.length > 0) return undefined;
  const record = await readPoolRecord(deps.paths);
  if (record === undefined || record.emptied === true) return undefined;
  const names = record.servers.map((server) => server.name);
  const { id, displayName, consoleUrl } = access.provider;
  const place = poolPlace(id);
  return `This computer has ${listText(names)} on record from an earlier setup, and app doesn't have the program that deletes them. They may still run and cost money${poolCostText(record, names)}. ${displayName} lists none of them for this token, and it says the same to a token of another ${place}. So look through your ${place}s at ${displayName} (${consoleUrl}) for these names with ${plan.app.name} in front, or for the pool's id ${poolId}. If one is there, don't approve this: set ${listText(access.envVars)} to a token of its ${place} and run \`${command}\` again. If the last run broke off while it installed the program, none was made yet, and you can go on.`;
}

/** What to do when this run's token went to an `app` that has another computer's pool. */
export function otherPoolTokenHint(plan: DeployPlan): string {
  return `This run's token is on app already. If it isn't one for the ${poolPlace(plan.scaling?.pool?.provider)} of the pool there, set the right one and run \`opscrew rotate controller-token\` for this app and environment on the computer that set that pool up.`;
}

/** What the step says when no server of the try can be left. */
const NOTHING_LEFT = /Nothing of it is left at your provider|No server was tried/;
/** What it says when the provider may still make one, as its create had no known end. */
const NONE_LISTED = /Your provider lists nothing of it now/;

/**
 * `error` of the one server that an install tries, with a hint that names what may be left: `names`
 * are the servers it may have tried, one of them at a time.
 */
export function rehearsalError(
  error: OpsCrewError,
  input: { plan: DeployPlan; names: readonly string[]; command: string },
): OpsCrewError {
  const { plan, names, command } = input;
  const at = plan.scaling?.pool;
  if (at === undefined) return error;
  const { displayName, consoleUrl } = cloudProvider(at.provider);
  const [first] = names;
  const one = names.length === 1 ? `${first}` : `one of ${listText(names)}`;
  const cost = first === undefined ? "" : poolCostText(poolRecordOf(plan), [first]);
  const forbidden = /\bHTTP 403\b/.test(error.message);
  const none = NONE_LISTED.test(error.message);
  const hint = [
    ...(forbidden
      ? [
          `Unless ${displayName} names a limit of your account there, the token can only read: make one in the same ${poolPlace(at.provider)} that can create and delete servers, and set ${listText(poolTokenVariables(at))} to it.`,
        ]
      : []),
    ...(none && !forbidden
      ? [
          `If ${displayName} still makes ${one}, it costs money${cost}: app raises an alert then, and \`${command}\` deletes it before the next try.`,
        ]
      : []),
    ...(none || NOTHING_LEFT.test(error.message)
      ? []
      : [
          `A server it made may still be there: ${one}${cost}. The program on app deletes it by itself and tries that every minute. If app is off or it stays, open the pool's ${poolPlace(at.provider)} at ${displayName} (${consoleUrl}) and delete the server and its address there.`,
        ]),
    `Scaling on demand stays off, and the app runs as before, until you run \`${command}\` again and a server passes the try.`,
  ].join(" ");
  return new OpsCrewError(error.code, error.message, { hint, cause: error });
}
