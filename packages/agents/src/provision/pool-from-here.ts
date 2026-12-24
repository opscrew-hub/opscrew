/**
 * Deleting an app's servers on demand from this computer, for when the program on `app` that makes
 * and deletes them is gone or never answers (feature 100, T10021; ADR 0042, amendment of 2026-12-23,
 * point 16).
 *
 * It goes through the program's own contract with the provider (`ServerPoolApi`): the provider's list
 * says what is the pool's, and only its empty list says that all of it is gone. Until then this
 * computer's record stays (`shared/pool-record`).
 */
import { poolDropInPath } from "@opscrew/connector-ssh-host";
import type { ApprovalRecord, PoolResource, RemoteExec, ServerPoolApi } from "@opscrew/contracts";
import { errorText, isUserFacingError, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { PlanRefusedError } from "../shared";
import { clearPoolRecord, type PoolRecord, poolCostText } from "../shared/pool-record";
import { deployShell } from "../status/certificates";
import { clearApprovedControllerHash } from "../status/controllers";
import { autoscaleConfirmPhrase } from "./autoscale";
import { poolAccess } from "./autoscale-pool";
import type { ProvisionServices } from "./types";

/** How long OpsCrew waits for the provider's list to be empty, and between two looks at it. */
const EMPTY_WITHIN_MS = 5 * 60_000;
const LOOK_EVERY_MS = 5_000;
/** How often in a row the provider may fail to answer before OpsCrew stops. */
const FAILURES = 3;

/** ssh's words when nothing at the address answered at all. */
const NO_ANSWER =
  /timed out|no route to host|network is unreachable|host is down|could not resolve|name or service not known/i;
/** Another server has the address now: the pinned host key says that it isn't `app`. */
const NOT_APP = /host key verification failed|remote host identification has changed/i;

/** What `app` is to a pool: it has the program, answers without it, or never answers. */
export type PoolHost =
  | { state: "program"; remote: RemoteExec }
  | { state: "no-program"; remote: RemoteExec }
  | { state: "silent"; why: string };

export interface PoolFromHereInput {
  plan: DeployPlan;
  /** The pool whose servers go: this computer's record. */
  record: PoolRecord;
  /** The command that goes on after a stop, with its flags. */
  command: string;
  services?: Pick<ProvisionServices, "remote" | "serverPool" | "sleep"> | undefined;
}

/**
 * Whether `app` answers and has the program for servers on demand (read-only).
 * @throws OpsCrewError when something answers and OpsCrew can't look: the program may be at work.
 */
export async function readPoolHost(
  deps: Pick<PhaseDeps, "paths" | "runner" | "redactor">,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "remote"> = {},
): Promise<PoolHost> {
  const unknown = (why: string) =>
    new OpsCrewError(
      "COMMAND_FAILED",
      `The server app of ${plan.app.name} answers, but OpsCrew can't look at it: ${deps.redactor.redact(why)}. The program that makes and deletes its servers on demand may be at work there, so nothing was deleted.`,
      {
        hint: "Make the login to app work again, then run this again: the program there deletes them. If app is lost, turn it off or delete it at its provider first: OpsCrew then deletes them from this computer.",
      },
    );
  let remote: RemoteExec | undefined;
  let result: Awaited<ReturnType<RemoteExec["run"]>>;
  try {
    remote = await deployShell(deps, plan, services);
    if (remote === undefined) {
      return { state: "silent", why: "this computer has no address or key of it" };
    }
    result = await remote.run(
      `if [ -e '${poolDropInPath(plan.app.name)}' ]; then echo pool_program:yes; else echo pool_program:no; fi`,
      { timeoutMs: 30_000 },
    );
  } catch (error) {
    // Over the private network a silent server is an error of its own.
    if (!isUserFacingError(error)) throw error;
    return { state: "silent", why: deps.redactor.redact(errorText(error)) };
  }
  if (result.exitCode === 0) {
    if (/^pool_program:yes$/m.test(result.stdout)) return { state: "program", remote };
    if (/^pool_program:no$/m.test(result.stdout)) return { state: "no-program", remote };
    throw unknown("its answer was not what OpsCrew asked for");
  }
  if (NOT_APP.test(result.stderr)) {
    return { state: "silent", why: "another server answers at its address" };
  }
  if (result.timedOut === true || (result.exitCode === 255 && NO_ANSWER.test(result.stderr))) {
    return { state: "silent", why: "it doesn't answer over SSH" };
  }
  throw unknown(
    result.stderr.trim().split(/\r?\n/).at(-1)?.slice(0, 300) || `exit code ${result.exitCode}`,
  );
}

/** What there is to delete, for an approval to name, and the hash that binds the approval to it. */
export interface PoolDeletion {
  resources: readonly PoolResource[];
  /** The approval's lines: every resource, the cost, and what OpsCrew can't know. */
  lines: string[];
  hash: string;
  confirmPhrase: string;
}

function resourceText(resource: PoolResource): string {
  const { kind, name, id } = resource;
  return resource.kind === "server"
    ? `server ${name} (${resource.serverType}, ${resource.location}, id ${id})`
    : `${kind} of ${name} (id ${id})`;
}

const keyOf = ({ kind, id }: PoolResource) => `${kind} ${id}`;

/** Refuses while the program is there to do it: two of them would work against each other. */
async function requireNoProgram(
  deps: PhaseDeps,
  input: PoolFromHereInput,
): Promise<Exclude<PoolHost, { state: "program" }>> {
  const host = await readPoolHost(deps, input.plan, input.services);
  if (host.state !== "program") return host;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The server app of ${input.plan.app.name} answers and has the program that makes and deletes its servers on demand, so OpsCrew doesn't delete them from this computer. Nothing was deleted.`,
    {
      hint: "Take the pool out of opscrew/plan.yaml and run `opscrew provision`: the program deletes them.",
    },
  );
}

/** The provider's calls with the pool's credential, from this computer's environment. */
async function openPool(
  deps: PhaseDeps,
  input: PoolFromHereInput,
): Promise<{ pool: ServerPoolApi; provider: string; again: string }> {
  const access = poolAccess(deps, input.plan, input.record);
  if (access === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This version of OpsCrew can't delete servers on demand at ${input.record.provider}. Nothing was deleted.`,
      { hint: "Update OpsCrew, then run this again." },
    );
  }
  const { envVars, provider } = access;
  const variables = listText(envVars);
  const again = `If ${provider.displayName} refuses the token, create one for the pool's project at ${provider.consoleUrl} and set ${variables} to it. Then run \`${input.command}\` again: it goes on with what is left.`;
  if (input.services?.serverPool !== undefined) {
    return { pool: input.services.serverPool, provider: provider.displayName, again };
  }
  if (access.credential === undefined) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `OpsCrew needs the token of ${input.plan.app.name}'s on-demand pool to delete its servers at ${provider.displayName} (${listText(input.record.servers.map((server) => server.name))}). Nothing was deleted.`,
      {
        hint: `Set ${variables} on this computer to the pool's token. If you don't have it any more, create one for the pool's project at ${provider.consoleUrl}. Then run \`${input.command}\` again.`,
      },
    );
  }
  return { pool: access.open(access.credential), provider: provider.displayName, again };
}

/** Forgets the pool. Call it only once the provider's list was empty. */
export async function forgetPool(deps: Pick<PhaseDeps, "paths">): Promise<void> {
  await clearPoolRecord(deps.paths);
  await clearApprovedControllerHash(deps.paths, "pool");
}

/**
 * Reads what the provider has of the pool, without changing anything there. Undefined when that is
 * nothing: the pool is then forgotten, unless `readOnly` is set.
 *
 * `retarget --server-lost app` (feature 105) puts the lines and the hash into its first approval and
 * gives that approval's hash to {@link runPoolDeletion}.
 * @throws OpsCrewError when the program on `app` can do it, the token is missing, or the provider
 * can't be read.
 */
export async function planPoolDeletion(
  deps: PhaseDeps,
  input: PoolFromHereInput,
  options: { readOnly?: boolean } = {},
): Promise<PoolDeletion | undefined> {
  const { plan, record } = input;
  const host = await requireNoProgram(deps, input);
  const { pool, provider, again } = await openPool(deps, input);
  deps.reporter.step(`Reading ${plan.app.name}'s servers on demand at ${provider}`);
  let resources: readonly PoolResource[];
  try {
    ({ resources } = await pool.list());
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not read ${plan.app.name}'s servers on demand at ${provider}, so ${listText(record.servers.map((server) => server.name))} may still exist and cost money${poolCostText(
        record,
        record.servers.map((server) => server.name),
      )}: ${deps.redactor.redact(errorText(error))} Nothing was deleted.`,
      { hint: again },
    );
  }
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "list the on-demand pool's servers, addresses and disks (read-only)",
    target: record.provider,
    decision: "allow",
  });
  if (resources.length === 0) {
    if (options.readOnly !== true) {
      await forgetPool(deps);
      deps.reporter.info(`${provider} has no server, address or disk of the on-demand pool.`);
    }
    return undefined;
  }
  const sorted = [...resources].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));
  const hash = sha256Hex(
    JSON.stringify({
      action: "delete the on-demand pool's servers from this computer",
      app: plan.app.name,
      environment: plan.environment?.name ?? "prod",
      provider: record.provider,
      location: record.location,
      resources: sorted.map(({ kind, name, id }) => ({ kind, name, id })),
    }),
  );
  const names = [...new Set(sorted.map((resource) => resource.name))];
  return {
    resources: sorted,
    hash,
    confirmPhrase: autoscaleConfirmPhrase(plan),
    lines: [
      `OpsCrew deletes these at ${provider}, from this computer, with the pool's own token:`,
      ...sorted.map((resource) => `- ${resourceText(resource)}`),
      `They cost money until they are deleted${poolCostText(record, names)}. They run copies of the app and hold none of its data. A job a worker runs there now is cut off.`,
      host.state === "silent"
        ? `The program that made them is on app, and OpsCrew can't reach it: ${host.why}. If app still runs somewhere, its program can make servers again. Once this is done, delete the pool's token at ${provider}.`
        : "The program that made them isn't on app any more. Once this is done, delete the pool's token at the provider.",
    ],
  };
}

/**
 * Deletes what an approval of `approvedHash` named: `deletion`'s own hash, or that of a larger plan
 * whose approval had `deletion`'s lines and hash in it. It forgets the pool once the provider's list
 * is empty.
 * @throws OpsCrewError naming what is left, what it costs and the command that goes on; the record
 * then stays.
 */
export async function runPoolDeletion(
  deps: PhaseDeps,
  input: PoolFromHereInput,
  deletion: PoolDeletion,
  approvedHash: string = deletion.hash,
): Promise<void> {
  const { plan, record } = input;
  await deps.approvals.assertApprovedPlan(approvedHash, { allowDestroy: true });
  // The approval may have waited for hours: `app` may be back.
  await requireNoProgram(deps, input);
  const { pool, provider, again } = await openPool(deps, input);
  const sleep =
    input.services?.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const approved = new Set(deletion.resources.map(keyOf));
  deps.reporter.step(`Deleting ${plan.app.name}'s servers on demand at ${provider}`);

  let left: readonly PoolResource[] = deletion.resources;
  let why = "";
  let failures = 0;
  const stop = (reason: string, hint = again) => {
    const names = [...new Set(left.map((resource) => resource.name))];
    return new OpsCrewError(
      "COMMAND_FAILED",
      `Not everything of ${plan.app.name}'s on-demand pool is deleted at ${provider}. Left, as far as OpsCrew knows: ${listText(left.map(resourceText))}. That goes on costing money${poolCostText(record, names)}.${reason === "" ? "" : ` ${deps.redactor.redact(reason)}`}`,
      { hint },
    );
  };
  for (let waited = 0; ; waited += LOOK_EVERY_MS) {
    try {
      left = (await pool.list()).resources;
      failures = 0;
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      why = errorText(error);
      failures += 1;
      if (failures >= FAILURES) throw stop(why);
      await sleep(LOOK_EVERY_MS);
      continue;
    }
    if (left.length === 0) break;
    const made = left.filter((resource) => !approved.has(keyOf(resource)));
    if (made.length > 0) {
      throw stop(
        `${listText(made.map(resourceText))} ${made.length === 1 ? "wasn't" : "weren't"} there when you approved, so something still makes servers with the pool's token: OpsCrew stopped.`,
        `If app still runs, turn it off, or delete the pool's token at ${provider} and create another. Then run \`${input.command}\` again: it shows what is there now.`,
      );
    }
    if (waited >= EMPTY_WITHIN_MS) throw stop(why);
    why = "";
    for (const name of new Set(left.map((resource) => resource.name))) {
      try {
        await pool.delete(name);
      } catch (error) {
        if (!isUserFacingError(error)) throw error;
        why = errorText(error);
      }
      await deps.audit.append({
        kind: "provider-call",
        actor: "opscrew",
        action: `ask for the deletion of server on demand ${name}, with its address and disks`,
        target: record.provider,
        decision: "approved",
      });
    }
    await sleep(LOOK_EVERY_MS);
  }
  await forgetPool(deps);
  deps.reporter.success(
    `${plan.app.name}'s servers on demand are deleted: ${provider} lists no server, address or disk of them. Delete the pool's token there too, unless you use it again.`,
  );
}

/**
 * {@link planPoolDeletion} and {@link runPoolDeletion} with an approval of their own. Undefined when
 * the provider had nothing of the pool.
 * @throws PlanRefusedError when it isn't approved.
 */
export async function deleteCreatedServersFromHere(
  deps: PhaseDeps,
  input: PoolFromHereInput,
): Promise<ApprovalRecord | undefined> {
  const deletion = await planPoolDeletion(deps, input);
  if (deletion === undefined) return undefined;
  const details = [...deletion.lines, `Plan hash: ${deletion.hash}`].join("\n");
  deps.reporter.info(details);
  const approval = await deps.approvals.request({
    kind: "iac-apply",
    title: `Delete ${input.plan.app.name}'s servers on demand from this computer`,
    details,
    planHash: deletion.hash,
    allowDestroy: true,
    confirmPhrase: deletion.confirmPhrase,
  });
  if (!approval.approved) {
    throw new PlanRefusedError({
      plan: "deletion",
      ...(approval.reason ? { reason: approval.reason } : {}),
      unchanged: "No server on demand was deleted, and they go on costing money.",
      hint: `To delete them later without prompts, run: ${input.command} --approve ${deletion.hash} --confirm ${deletion.confirmPhrase}`,
    });
  }
  await runPoolDeletion(deps, input, deletion);
  return approval;
}
