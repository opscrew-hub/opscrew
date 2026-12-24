/**
 * What `opscrew provision` asks before it installs an app's servers on demand, and what it says when
 * the one that it tries first fails (feature 100, T10008; ADR 0042, amendment of 2026-12-23, points 5,
 * 13, 14 and 16).
 *
 * The questions are read-only and come before the run changes anything: does the credential reach the
 * pool alone, and is the pool's project free of servers that belong to somebody else (`./pool-owner`).
 */
import { poolCredentialText } from "@opscrew/connector-ssh-host";
import type { RemoteExec, ServerPoolApi } from "@opscrew/contracts";
import { isUserFacingError, listText, OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import {
  mayHaveMade,
  poolCostText,
  poolLeavesPlan,
  poolRecordOf,
  readPoolRecord,
} from "../shared/pool-record";
import { type PoolAccess, poolAccess, poolTokenVariables, probePool } from "./autoscale-pool";
import { resourceText } from "./pool-from-here";
import {
  askedFor,
  askPoolProgram,
  listedSlots,
  type PoolProgram,
  strangers,
  strangersError,
} from "./pool-owner";

/** An app's pool whose credential and project were looked at. */
export interface PreparedPool {
  access: PoolAccess;
  /** The credential as `app` keeps it; undefined when only `app` has it. */
  credential: string | undefined;
  /** The pool's calls with that credential. */
  api: ServerPoolApi | undefined;
  /** This app's servers from before `app` was lost and made anew, for people; undefined for none. */
  earlier?: string | undefined;
}

export interface PreparePoolInput {
  plan: DeployPlan;
  /** The command to run again after a stop. */
  command: string;
  /** The shell of `app`, asked for only when `app` has to answer; undefined while there is none. */
  remote: () => Promise<RemoteExec | undefined>;
  /** The pool's calls (tests; default the provider's). */
  pool?: ServerPoolApi | undefined;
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
  return new OpsCrewError(
    "CREDENTIALS_MISSING",
    `${plan.app.name}'s servers on demand (${listText(names)}) need a token of their own at ${provider.displayName}: the server app keeps it, and makes and deletes them with it. Nothing was changed.`,
    {
      hint: `Make a new project at ${provider.displayName} (${provider.consoleUrl}) for them alone, and in it a token that can create and delete servers. Set ${listText(envVars)} to it and run \`${command}\` again. The token OpsCrew uses for your other servers can't be this one: whoever gets into app could use it on them.`,
    },
  );
}

/**
 * Looks at the credential of `plan`'s pool and at what its project has. Undefined without a pool.
 * Read-only: it may run any number of times before the first approval.
 * @throws OpsCrewError `CREDENTIALS_MISSING` when neither this computer nor `app` has the credential;
 * `PHASE_PRECONDITION` when it reaches more than the pool, or its project has servers with this app's
 * labels that neither this computer nor the program on `app` made; the provider's own error
 * when it can't be asked.
 */
export async function preparePool(
  deps: PhaseDeps,
  { plan, command, remote, pool }: PreparePoolInput,
): Promise<PreparedPool | undefined> {
  const at = plan.scaling?.pool;
  const access = poolAccess(deps, plan, at);
  if (at === undefined || access === undefined) return undefined;
  const { provider, envVars, credential } = access;
  const app = plan.app.name;
  const record = await readPoolRecord(deps.paths);
  const ask = async () => {
    const shell = await remote();
    return shell === undefined ? undefined : askPoolProgram(shell, app);
  };
  const unchanged = "Nothing was changed.";
  if (credential === undefined) {
    // `app` keeps the one it has as long as its pool stays where it is.
    const there = await ask().catch(() => undefined);
    if (there === undefined || poolLeavesPlan(there.place, plan)) {
      throw missingPoolCredential(plan, access, command);
    }
    const listed = there.asked ? [] : listedSlots(there);
    const names = listed.map((slot) => slot.name);
    const earlier = listText(listed.map(({ name, id }) => `server ${name} (id ${id})`));
    if (listed.length > 0 && !mayHaveMade(record, provider.id, names)) {
      throw strangersError({ plan, access, others: earlier, command, unchanged });
    }
    deps.reporter.info(
      `${listText(envVars)} isn't set here, so OpsCrew didn't check the token of ${app}'s servers on demand again. The one on app stays.`,
    );
    return {
      access,
      credential: undefined,
      api: undefined,
      ...(listed.length === 0 ? {} : { earlier }),
    };
  }

  const api = pool ?? access.open(credential);
  const probed = await asked(deps, () => probePool(deps, access, api));
  if (!probed.ok) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${sentence(deps, probed.reason)} Nothing was changed.`,
      {
        hint: `Set ${listText(envVars)} to a token that reaches the servers on demand of ${app} alone, then run \`${command}\` again.`,
      },
    );
  }

  const { resources } = await asked(deps, () => api.list());
  let earlier: string | undefined;
  if (resources.length > 0) {
    let program: PoolProgram | undefined;
    try {
      program = await ask();
    } catch (error) {
      // An app that is lost answers nobody, and its servers go on: the plan that makes it anew comes first.
      const names = resources.map((resource) => resource.name);
      if (!mayHaveMade(record, provider.id, names)) {
        const why = sentence(deps, error instanceof Error ? error.message : String(error));
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `${provider.displayName} has ${listText(resources.map(resourceText))} with the labels of ${app} (${plan.environment?.name ?? "prod"}). This computer has no record of making that, and app couldn't be asked: ${why} ${unchanged}`,
          { hint: `Run \`${command}\` again once app answers over SSH.` },
        );
      }
    }
    const others = strangers(resources, { program, record, provider: provider.id });
    if (others.length > 0) throw strangersError({ plan, access, others, command, unchanged });
    if (!askedFor(program, provider.id)) earlier = listText(resources.map(resourceText));
  }
  return {
    access,
    credential: poolCredentialText(credential),
    api,
    ...(earlier === undefined ? {} : { earlier }),
  };
}

/** What the step says when no server of the try can be left. */
const NOTHING_LEFT = /Nothing of it is left at your provider|No server was tried/;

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
  const hint = [
    ...(/\bHTTP 403\b/.test(error.message)
      ? [
          `Unless ${displayName} names a limit of your account there, the token can only read: make one in the same project that can create and delete servers, and set ${listText(poolTokenVariables(at))} to it.`,
        ]
      : []),
    ...(NOTHING_LEFT.test(error.message)
      ? []
      : [
          `A server it made may still be there: ${one}${cost}. The program on app deletes it by itself and tries that every minute. If app is off or it stays, open the pool's project at ${displayName} (${consoleUrl}) and delete the server and its address there.`,
        ]),
    `Scaling on demand stays off, and the app runs as before, until you run \`${command}\` again and a server passes the try.`,
  ].join(" ");
  return new OpsCrewError(error.code, error.message, { hint, cause: error });
}
