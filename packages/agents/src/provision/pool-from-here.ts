/**
 * Deleting an app's servers on demand from this computer, for when the program on `app` that makes
 * and deletes them is gone or never answers (feature 100, T10021; ADR 0042, amendment of 2026-12-23,
 * point 16).
 *
 * It goes through the program's own contract with the provider (`ServerPoolApi`): the provider's list
 * says what carries the pool's own id, and only its empty list says that all of it is gone. Until then
 * this computer's record stays (`shared/pool-record`).
 */
import { rm } from "node:fs/promises";
import { join, posix } from "node:path";
import {
  autoscalePoolTokenFile,
  POOL_GONE_FILE,
  poolDropInPath,
  poolRecipePath,
} from "@opscrew/connector-ssh-host";
import type {
  ApprovalRecord,
  PoolProbeResult,
  PoolResource,
  RemoteExec,
  ServerPoolApi,
  UserFacingError,
} from "@opscrew/contracts";
import {
  canonicalJson,
  errorText,
  exists,
  HOLD_FILE,
  isUserFacingError,
  listText,
  OpsCrewError,
  sha256Hex,
  toPosixRelative,
  writeFileAtomic,
} from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { PlanRefusedError } from "../shared";
import type { OwnServerDeps } from "../shared/own-server";
import { newPoolId } from "../shared/pool-id";
import { poolPlace } from "../shared/pool-place";
import {
  clearPoolRecord,
  type PoolRecord,
  poolCostText,
  poolRecordFile,
  writePoolRecord,
} from "../shared/pool-record";
import { appServerShell } from "../shared/server-address";
import { clearApprovedControllerHash } from "../status/controllers";
import { autoscaleConfirmPhrase } from "./autoscale";
import { type PoolAccess, poolAccess, poolTokenVariables, probePool } from "./autoscale-pool";
import { deployLogin } from "./origin-tls";
import type { ProvisionServices } from "./types";

/** How long OpsCrew waits for the provider's list to be empty, and between two looks at it. */
const EMPTY_WITHIN_MS = 5 * 60_000;
const LOOK_EVERY_MS = 5_000;
/** How often in a row the provider may fail to answer before OpsCrew stops. */
const FAILURES = 3;

/** ssh's own words when nothing at the address took the connection. */
const NO_CONNECTION =
  /^ssh: connect to host \S+ port \d+: (connection timed out|operation timed out|no route to host|host is down)/im;
/** Another server has the address now: its host key isn't the one pinned for `app`. */
const NOT_APP = /remote host identification has changed/i;

/** What `app` is to a pool. */
export type PoolHost =
  /** It has the program: that deletes the servers. */
  | { state: "program"; remote: RemoteExec; more: PoolMore }
  /** It answers without the program. `emptied`: a removal there saw the provider's list empty. */
  | { state: "no-program"; remote: RemoteExec; emptied: boolean; more: PoolMore }
  /** Nothing takes a connection there. The program may still run. */
  | { state: "silent"; why: string }
  /** OpsCrew deleted it. */
  | { state: "deleted" };

/** What `app` says of a pool besides its program. */
export interface PoolMore {
  /** The recipe or the copies' settings are there. Without the program a removal was cut off. */
  left: boolean;
  /** A credential rotation that has begun and isn't done holds the app there. */
  rotation: boolean;
}

/** Reads {@link PoolMore} from the answer to {@link poolQuestion}. */
export function poolMore(answer: string): PoolMore {
  return {
    left: /^pool_left:yes$/m.test(answer),
    rotation: /^pool_held:rotation$/m.test(answer),
  };
}

export interface PoolFromHereInput {
  plan: DeployPlan;
  /** The pool whose servers go: this computer's record, or without one the plan's, which has no id. */
  record: PoolRecord;
  /** The command that goes on after a stop, with its flags. */
  command: string;
  /** The same for a script, with every flag it needs but the pool's own (default `command`). */
  scriptCommand?: string | undefined;
  /** The infrastructure's state says that OpsCrew deleted `app`. */
  appDeleted?: boolean | undefined;
  /**
   * What `app` is, where the caller asks for it in a way of its own instead of over SSH: `retarget
   * --server-lost app`, during which this computer's record of `app` may be the new server's. It is
   * called again right before anything is deleted, and throws when `app` isn't gone.
   */
  look?: (() => Promise<PoolHost>) | undefined;
  /** The name a larger plan's approval has typed (default: the pool's own). */
  confirmPhrase?: string | undefined;
  services?: Pick<ProvisionServices, "remote" | "serverPool" | "sleep"> | undefined;
}

/**
 * The one read-only question to `app`, as `deploy`: is the program there, did a removal see the
 * provider's list empty, is the pool's credential there, what else is, and does a credential rotation
 * hold the app. The credential's folder is root's, so the answer to that can be `unknown`.
 */
export function poolQuestion(app: string): string {
  const token = autoscalePoolTokenFile(app);
  const folders = [posix.dirname(token)];
  while (folders[0] !== "/etc/opscrew") folders.unshift(posix.dirname(folders[0] as string));
  const hidden = folders.map((dir) => `{ [ -d '${dir}' ] && [ ! -x '${dir}' ]; }`).join(" || ");
  const recipe = poolRecipePath(app);
  const ctrl = posix.dirname(recipe);
  const gone = `${ctrl}/${POOL_GONE_FILE}`;
  const hold = `${posix.dirname(ctrl)}/${HOLD_FILE}`;
  return [
    `if [ -e '${poolDropInPath(app)}' ]; then echo pool_program:yes; else echo pool_program:no; fi`,
    `if [ -e '${gone}' ]; then echo pool_gone:yes; fi`,
    `if [ -e '${token}' ]; then echo pool_token:yes; elif ${hidden}; then echo pool_token:unknown; fi`,
    `if [ -e '${recipe}' ] || [ -d '${ctrl}/created' ]; then echo pool_left:yes; fi`,
    `if [ -f '${hold}' ] && [ "$(sed -n '1s/ .*//p' '${hold}')" = rotation ]; then echo pool_held:rotation; fi`,
  ].join("; ");
}

/** How the user has OpsCrew forget a pool that is gone. */
function forgetByHand(
  { paths }: Pick<PhaseDeps, "paths">,
  { plan }: Pick<PoolFromHereInput, "plan">,
): string {
  // Without the record, slots with keys in the plan would name the pool again.
  const fromPlan =
    plan.scaling?.pool === undefined
      ? ""
      : ` and take scaling.pool out of ${toPosixRelative(paths.root, paths.files.plan)}`;
  return `delete ${toPosixRelative(paths.root, poolRecordFile(paths))}${fromPlan}`;
}

/** How the user ends it by hand when OpsCrew can't. */
function byHand(
  deps: Pick<PhaseDeps, "paths">,
  input: Pick<PoolFromHereInput, "plan" | "record">,
): string {
  const { record } = input;
  const { displayName, consoleUrl } = cloudProvider(record.provider);
  return `If you can't, open the pool's ${poolPlace(record.provider)} at ${displayName} (${consoleUrl}), delete the servers ${listText(record.servers.map((server) => server.name))} with their addresses and disks, and, once none is left, ${forgetByHand(deps, input)}.`;
}

/**
 * Whether `app` answers and has the program for servers on demand (read-only). Only ssh's own "no
 * connection" and a changed host key count as silence: whatever else keeps OpsCrew from looking says
 * nothing about the program there.
 * @throws OpsCrewError when OpsCrew can't look at it.
 */
export async function readPoolHost(
  deps: OwnServerDeps,
  input: Pick<PoolFromHereInput, "plan" | "record" | "appDeleted" | "look" | "services">,
): Promise<PoolHost> {
  const { plan, services = {} } = input;
  if (input.look !== undefined) return input.look();
  if (input.appDeleted === true) return { state: "deleted" };
  const unknown = (why: string, first: string) =>
    new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew can't look at the server app of ${plan.app.name}: ${deps.redactor.redact(why).replace(/\.$/, "")}. The program that makes and deletes its servers on demand may be at work there, so nothing was deleted.`,
      { hint: `${first} Then run this again. ${byHand(deps, input)}` },
    );
  const own = plan.target.provider === "own" ? plan.target : undefined;
  if (own !== undefined && own.access !== "public") {
    throw unknown(
      "its access isn't public, and OpsCrew has no login to it for this",
      "Set the server's access back to public.",
    );
  }
  if (!(await exists(deps.paths.files.deployKey))) {
    throw unknown(
      "this computer doesn't have the app's deploy key",
      "Use the computer that set the app up, or put the project's OpsCrew folder back from a copy.",
    );
  }
  const login = await deployLogin(deps, plan);
  if (login === undefined) {
    throw unknown(
      "this computer has no address of it on record",
      "Use the computer that set the app up, or put .opscrew/server.json back from a copy.",
    );
  }
  const VPN = "Turn on this computer's connection to the app's private network (VPN).";
  let remote: RemoteExec;
  let result: Awaited<ReturnType<RemoteExec["run"]>>;
  try {
    remote = await appServerShell(deps, plan, login, services);
    result = await remote.run(poolQuestion(plan.app.name), { timeoutMs: 30_000 });
  } catch (error) {
    // Over the private network: this computer's own VPN may be off.
    if (!isUserFacingError(error)) throw error;
    throw unknown(errorText(error), VPN);
  }
  if (result.exitCode === 0) {
    const more = poolMore(result.stdout);
    if (/^pool_program:yes$/m.test(result.stdout)) return { state: "program", remote, more };
    if (/^pool_program:no$/m.test(result.stdout)) {
      const emptied = /^pool_gone:yes$/m.test(result.stdout);
      return { state: "no-program", remote, emptied, more };
    }
  }
  const repair = "Make the login to app work again.";
  if (result.timedOut === true) throw unknown("it took too long to answer", repair);
  if (result.exitCode === 255 && NOT_APP.test(result.stderr)) {
    return { state: "silent", why: "another server answers at its address" };
  }
  if (result.exitCode === 255 && NO_CONNECTION.test(result.stderr)) {
    if (remote.host !== login.host) {
      throw unknown("it doesn't answer at its private address", VPN);
    }
    return { state: "silent", why: "nothing answers SSH at its address" };
  }
  if (/host key verification failed/i.test(result.stderr)) {
    throw unknown(
      "this computer has no host key of it on record",
      "Use the computer that set the app up, or put the project's known_hosts file back from a copy.",
    );
  }
  throw unknown(
    result.exitCode === 0
      ? "its answer was not what OpsCrew asked for"
      : result.stderr.trim().split(/\r?\n/).at(-1)?.slice(0, 300) || `exit code ${result.exitCode}`,
    repair,
  );
}

/**
 * What there is to delete, for an approval to name, and the hash that binds the approval to it. With
 * no resources the approval is the user's word that the pool's project is empty.
 */
export interface PoolDeletion {
  resources: readonly PoolResource[];
  /** The approval's lines: every resource, the cost, and what OpsCrew can't know. */
  lines: string[];
  title: string;
  hash: string;
  /** What the hash is of: names and the provider's ids, no secret. */
  content: string;
  confirmPhrase: string;
}

/** One resource of a pool as a message names it. */
export function resourceText(resource: PoolResource): string {
  const { kind, name, id } = resource;
  return resource.kind === "server"
    ? `server ${name} (${resource.serverType}, ${resource.location}, id ${id})`
    : `${kind} of ${name} (id ${id})`;
}

/** Where a deletion's approval is kept, so `--approve <hash>` isn't taken for another plan's. */
export function poolDeletionFile(paths: Pick<PhaseDeps["paths"], "files">, hash: string): string {
  return join(paths.files.plansDir, `pool-${hash}.json`);
}

/** What an approval is of, with its hash. */
function boundTo(
  { plan, record }: PoolFromHereInput,
  action: string,
  resources: readonly PoolResource[],
): Pick<PoolDeletion, "hash" | "content"> {
  const content = JSON.stringify({
    action,
    app: plan.app.name,
    environment: plan.environment?.name ?? "prod",
    provider: record.provider,
    location: record.location,
    resources: resources.map(({ kind, name, id }) => ({ kind, name, id })),
  });
  return { hash: sha256Hex(content), content };
}

/** Keeps `deletion` for an approval by its hash in a later run. */
export async function savePoolDeletion(
  deps: Pick<PhaseDeps, "paths">,
  { hash, content }: PoolDeletion,
): Promise<void> {
  await writeFileAtomic(poolDeletionFile(deps.paths, hash), `${content}\n`);
}

const keyOf = ({ kind, id }: PoolResource) => `${kind} ${id}`;

/** Refuses while the program is there to do it: two of them would work against each other. */
async function requireNoProgram(
  deps: PhaseDeps,
  input: PoolFromHereInput,
): Promise<Exclude<PoolHost, { state: "program" }>> {
  const host = await readPoolHost(deps, input);
  if (host.state !== "program") return host;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The server app of ${input.plan.app.name} answers and has the program that makes and deletes its servers on demand, so OpsCrew doesn't delete them from this computer. Nothing was deleted.`,
    {
      hint: `Take the pool out of ${toPosixRelative(deps.paths.root, deps.paths.files.plan)} and run \`opscrew provision\`: the program deletes them.`,
    },
  );
}

/** The provider's calls with the pool's credential, from this computer's environment. */
async function openPool(
  deps: PhaseDeps,
  input: PoolFromHereInput,
): Promise<{ pool: ServerPoolApi; access: PoolAccess; provider: string; again: string }> {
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
  const place = poolPlace(provider.id);
  const again = `If ${provider.displayName} refuses the token, create one for the pool's ${place} at ${provider.consoleUrl} and set ${variables} to it. Then run \`${input.command}\` again: it goes on with what is left.`;
  // Nothing carries a new id: without the pool's own, only an empty project says that nothing is left.
  const poolId = input.record.poolId ?? newPoolId();
  if (input.services?.serverPool !== undefined) {
    const pool = input.services.serverPool(poolId);
    return { pool, access, provider: provider.displayName, again };
  }
  if (access.credential === undefined) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `OpsCrew needs the token of ${input.plan.app.name}'s on-demand pool to delete its servers at ${provider.displayName} (${listText(input.record.servers.map((server) => server.name))}). Nothing was deleted.`,
      {
        hint: `Set ${variables} on this computer to the pool's token. If you don't have it any more, create one for the pool's ${place} at ${provider.consoleUrl}. Then run \`${input.command}\` again. ${byHand(deps, input)}`,
      },
    );
  }
  const pool = access.open(access.credential, poolId);
  return { pool, access, provider: provider.displayName, again };
}

/** Forgets the pool: nothing of it is left, and nothing makes any of it again. */
export async function forgetPool(deps: Pick<PhaseDeps, "paths">): Promise<void> {
  await clearPoolRecord(deps.paths);
  await clearApprovedControllerHash(deps.paths, "pool");
}

/** What to look for at the provider when OpsCrew can't tell an empty pool from another project. */
function consoleLine({ record }: PoolFromHereInput): string {
  const { displayName, consoleUrl } = cloudProvider(record.provider);
  return `Look in ${displayName}'s console (${consoleUrl}), in the ${poolPlace(record.provider)} that is the pool's: no server named ${listText(record.servers.map((server) => server.name))}, and no address or disk of one, may be left there. They cost money until they are deleted.`;
}

/** Whether this computer can read the provider's list. */
export function hasPoolToken(deps: PhaseDeps, input: PoolFromHereInput): boolean {
  return (
    input.services?.serverPool !== undefined ||
    poolAccess(deps, input.plan, input.record)?.credential !== undefined
  );
}

/**
 * The provider's list of the pool (read-only). When it is empty, the token was seen to reach the pool's
 * project alone. `marked`: the pool was seen empty before, so the user may have deleted its token since.
 * A list that has something ends the record's mark of an emptied pool.
 * @throws OpsCrewError when the token is missing or reaches more than the pool, or the provider can't
 * be read.
 */
export async function readPoolList(
  deps: PhaseDeps,
  input: PoolFromHereInput,
  marked: boolean = input.record.emptied === true,
): Promise<{ resources: readonly PoolResource[]; provider: string }> {
  const { plan, record, command } = input;
  const app = plan.app.name;
  const opened = await openPool(deps, input);
  const { pool, access, provider } = opened;
  const variables = listText(access.envVars);
  const place = poolPlace(record.provider);
  const again = marked
    ? `${opened.again} If you deleted it because the servers were gone, take ${variables} out of the environment and run \`${command}\` again.`
    : opened.again;
  deps.reporter.step(`Reading ${app}'s servers on demand at ${provider}`);
  const all = record.servers.map((server) => server.name);
  let resources: readonly PoolResource[];
  let probed: PoolProbeResult = { ok: true };
  try {
    ({ resources } = await pool.list());
    // What it lists carries the pool's id. An empty list says nothing about whose project it is.
    if (resources.length === 0) probed = await probePool(deps, access, pool);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not read ${app}'s servers on demand at ${provider}, so ${listText(all)} may still exist and cost money${poolCostText(record, all)}: ${deps.redactor.redact(errorText(error))} Nothing was deleted.`,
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
  if (!probed.ok && record.poolId === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This computer doesn't know the id of ${app}'s pool of servers on demand, so OpsCrew can't tell which servers at ${provider} are its own. ${deps.redactor.redact(probed.reason)} Servers it made cost money until they are deleted. Nothing was deleted.`,
      {
        hint: `Run \`${command}\` on the computer that set the pool up: its record has the id. ${byHand(deps, input)} Make sure first that they are ${app}'s: another app with the same name and environment would have the same names there.`,
      },
    );
  }
  if (!probed.ok) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The token lists none of ${app}'s servers on demand, and it isn't one for the pool's ${place} alone: ${deps.redactor.redact(probed.reason)} So ${listText(all)} may still exist and cost money${poolCostText(record, all)}. Nothing was deleted.`,
      {
        hint: `Set ${variables} to a token of the pool's ${place}. ${again} If it is a token of that ${place} already, nothing of the pool is left there, since all of it carries the id ${record.poolId}. Then ${forgetByHand(deps, input)}.`,
      },
    );
  }
  if (resources.length > 0 && record.emptied === true) {
    const { emptied: _emptied, ...kept } = record;
    await writePoolRecord(deps.paths, kept);
  }
  return { resources, provider };
}

/**
 * Stops when the provider lists something of the pool while OpsCrew can't look at `app` (`blocked`): the
 * program there may be at work, so this computer doesn't delete it. Does nothing without the token.
 * @throws OpsCrewError `COMMAND_FAILED`, or as {@link readPoolList}.
 */
export async function requireNoneListed(
  deps: PhaseDeps,
  input: PoolFromHereInput,
  blocked: UserFacingError,
): Promise<void> {
  if (!hasPoolToken(deps, input)) return;
  const { resources, provider } = await readPoolList(deps, input);
  if (resources.length === 0) return;
  const names = [...new Set(resources.map((resource) => resource.name))];
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `${blocked.message} ${provider} lists ${listText(resources.map(resourceText))}, which cost money until they are deleted${poolCostText(input.record, names)}.`,
    { ...(blocked.hint === undefined ? {} : { hint: blocked.hint }), cause: blocked },
  );
}

/**
 * Reads what the provider has of the pool, without changing anything there. An empty list covers only
 * the token's own project, so the approval then is the user's word that the pool's project is empty.
 *
 * `retarget --server-lost app` (feature 105) puts the lines and the hash into its first approval and
 * gives that approval to {@link runPoolDeletion}.
 * @throws OpsCrewError when the program on `app` can do it or OpsCrew can't look at `app`, the token
 * is missing or reaches more than the pool, or the provider can't be read.
 */
export async function planPoolDeletion(
  deps: PhaseDeps,
  input: PoolFromHereInput,
): Promise<PoolDeletion> {
  const { plan, record } = input;
  const app = plan.app.name;
  const confirmPhrase = input.confirmPhrase ?? autoscaleConfirmPhrase(plan);
  const place = poolPlace(record.provider);
  const host = await requireNoProgram(deps, input);
  const { resources, provider } = await readPoolList(deps, input);
  const silent =
    host.state === "silent"
      ? `The program that made them is on app, and OpsCrew can't reach it: ${host.why}. If app still runs somewhere, its program can make servers again.`
      : undefined;
  const token = `Once this is done, delete the pool's token at ${provider}.`;
  if (resources.length === 0) {
    return {
      resources,
      title: `Confirm that ${app}'s servers on demand are gone`,
      ...boundTo(input, "confirm that the on-demand pool is empty", []),
      confirmPhrase,
      lines: [
        `${provider} lists no server, address or disk of ${app}'s on-demand pool. A list covers only the ${place} of the token, so with a token of another ${place} it is empty too.`,
        consoleLine(input),
        ...(silent === undefined ? [] : [silent]),
        `Typing ${confirmPhrase} confirms that the pool's ${place} has none of them${record.emptied === true && silent !== undefined ? " and that app is gone for good" : ""}. ${token}`,
      ],
    };
  }
  const sorted = [...resources].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));
  const names = [...new Set(sorted.map((resource) => resource.name))];
  return {
    resources: sorted,
    title: `Delete ${app}'s servers on demand from this computer`,
    ...boundTo(input, "delete the on-demand pool's servers from this computer", sorted),
    confirmPhrase,
    lines: [
      `OpsCrew deletes these at ${provider}, from this computer, with the pool's own token:`,
      ...sorted.map((resource) => `- ${resourceText(resource)}`),
      `They cost money until they are deleted${poolCostText(record, names)}. They run copies of the app and hold none of its data. A job a worker runs there now is cut off.`,
      `${silent ?? "The program that made them isn't on app any more."} ${token}`,
    ],
  };
}

/**
 * For a pool whose list was empty before while `app` never answered, on a computer without its token:
 * the user's word that ends the mark on the record. With `why`, `app` still can't be seen, and the word
 * is also that it is gone for good; without, it was made anew or deleted since.
 */
export function planAppGone(
  deps: Pick<PhaseDeps, "redactor">,
  input: PoolFromHereInput,
  why: string | undefined,
): PoolDeletion {
  const app = input.plan.app.name;
  const confirmPhrase = input.confirmPhrase ?? autoscaleConfirmPhrase(input.plan);
  const { displayName } = cloudProvider(input.record.provider);
  const place = poolPlace(input.record.provider);
  if (why === undefined) {
    const envVars = poolTokenVariables(input.record);
    return {
      resources: [],
      title: `Confirm that ${app}'s servers on demand are gone`,
      ...boundTo(input, "confirm that the on-demand pool is empty", []),
      confirmPhrase,
      lines: [
        `${displayName} listed none of ${app}'s servers on demand when OpsCrew last looked. The server app didn't answer then, and the program on it may have made some since.`,
        consoleLine(input),
        `Typing ${confirmPhrase} confirms that the pool's ${place} has none of them. OpsCrew then forgets the pool.${envVars.length === 0 ? "" : ` To have OpsCrew look instead, set ${listText(envVars)} to the pool's token and run \`${input.command}\` again.`}`,
      ],
    };
  }
  return {
    resources: [],
    title: `Confirm that the server app of ${app} is gone for good`,
    ...boundTo(input, "confirm that app and its on-demand pool are gone", []),
    confirmPhrase,
    lines: [
      `${displayName} listed none of ${app}'s servers on demand when OpsCrew last looked, but the server app hasn't been seen since: ${deps.redactor.redact(why)}`,
      "If it still runs somewhere, the program on it can make servers again.",
      consoleLine(input),
      `Typing ${confirmPhrase} confirms that app is gone for good and that the pool's ${place} has none of them. OpsCrew then forgets the pool.`,
    ],
  };
}

/** The approval of something larger that a deletion is part of, whose `details` the user read. */
export interface LargerApproval {
  kind: "remote-exec";
  /** The approved hash: the SHA-256 of `bound` as canonical JSON. */
  hash: string;
  /** All that approval is bound to. Its `details` hold the deletion's lines and its hash. */
  bound: Readonly<Record<string, unknown>> & { readonly details: string };
}

/**
 * Stops unless the user approved `deletion`, with deletions allowed: by its own hash, or in the
 * larger approval `approved`. That one counts only when its hash is really that of a text with
 * `deletion`'s hash in it, whatever its caller says.
 * @throws OpsCrewError `PLAN_NOT_APPROVED` or `DESTROY_NOT_APPROVED`.
 */
export async function assertPoolApproval(
  deps: Pick<PhaseDeps, "approvals" | "audit">,
  deletion: Pick<PoolDeletion, "hash">,
  approved?: LargerApproval,
): Promise<void> {
  if (approved === undefined) {
    await deps.approvals.assertApprovedPlan(deletion.hash, { allowDestroy: true });
    return;
  }
  const { hash, bound } = approved;
  if (sha256Hex(canonicalJson(bound)) !== hash || !bound.details.includes(deletion.hash)) {
    await deps.audit.append({
      kind: "approval",
      actor: "opscrew",
      action: approved.kind,
      target: hash,
      decision: "refused",
      detail: `the approval didn't name this deletion of servers on demand (${deletion.hash})`,
    });
    throw new OpsCrewError(
      "PLAN_NOT_APPROVED",
      "This deletes servers on demand, but what you approved doesn't name them. Nothing was deleted.",
      { hint: "Run the command again: it lists them and asks for your approval." },
    );
  }
  const { allowDestroy } = await deps.approvals.assertApprovedRemoteExec(approved.hash);
  if (allowDestroy === true) return;
  await deps.audit.append({
    kind: "approval",
    actor: "opscrew",
    action: approved.kind,
    target: approved.hash,
    decision: "refused",
    detail: "the approval didn't allow deleting servers on demand",
  });
  throw new OpsCrewError(
    "DESTROY_NOT_APPROVED",
    "This deletes servers on demand, but the approval did not allow deleting anything. Nothing was deleted.",
    { hint: "Run the command again and type the name it asks for to approve the deletion." },
  );
}

/**
 * Deletes what the user approved: `deletion` by its own hash, or in the larger approval `approved`,
 * which had `deletion`'s lines and hash in it ({@link assertPoolApproval}). Once the provider's list
 * is empty it forgets the pool, or, while `app` never answered, notes that the program there may make servers again.
 * @throws OpsCrewError naming what is left, what it costs and the command that goes on; the record
 * then stays.
 */
export async function runPoolDeletion(
  deps: PhaseDeps,
  input: PoolFromHereInput,
  deletion: PoolDeletion,
  approved?: LargerApproval,
): Promise<void> {
  const { plan, record } = input;
  await assertPoolApproval(deps, deletion, approved);
  // The approval may have waited for hours: `app` may be back.
  const host = await requireNoProgram(deps, input);
  const { pool, provider, again } = await openPool(deps, input);
  const sleep =
    input.services?.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const named = new Set(deletion.resources.map(keyOf));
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
    const made = left.filter((resource) => !named.has(keyOf(resource)));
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
  const listed = `${plan.app.name}'s servers on demand are deleted: ${provider} lists no server, address or disk of them.`;
  const token = "Delete the pool's token there too, unless you use it again.";
  if (host.state !== "silent" || (record.emptied === true && deletion.resources.length === 0)) {
    await forgetPool(deps);
    deps.reporter.success(`${listed} ${token}`);
    return;
  }
  await writePoolRecord(deps.paths, { ...record, emptied: true });
  deps.reporter.success(
    `${listed} ${token} That also keeps the program on app, which didn't answer, from making others. \`opscrew status\` and \`opscrew drift\` mention them until app was seen without that program or is deleted.`,
  );
}

/** Asks for the approval of `deletion` on its own. @throws PlanRefusedError when it isn't given. */
export async function approvePoolDeletion(
  deps: PhaseDeps,
  input: PoolFromHereInput,
  deletion: PoolDeletion,
): Promise<ApprovalRecord> {
  const details = showPoolDeletion(deps, deletion);
  const approval = await deps.approvals.request({
    kind: "iac-apply",
    title: deletion.title,
    details,
    planHash: deletion.hash,
    allowDestroy: true,
    confirmPhrase: deletion.confirmPhrase,
  });
  if (approval.approved) {
    await rm(poolDeletionFile(deps.paths, deletion.hash), { force: true });
    return approval;
  }
  await savePoolDeletion(deps, deletion);
  throw new PlanRefusedError({
    plan: "deletion",
    ...(approval.reason ? { reason: approval.reason } : {}),
    unchanged:
      deletion.resources.length === 0
        ? "OpsCrew keeps its record of the servers on demand."
        : "No server on demand was deleted, and they go on costing money.",
    hint: `To approve it later without prompts, run: ${input.scriptCommand ?? input.command} --approve ${deletion.hash} --confirm ${deletion.confirmPhrase}`,
  });
}

/** Shows `deletion`'s lines and its hash. Returns the text. */
export function showPoolDeletion(deps: Pick<PhaseDeps, "reporter">, deletion: PoolDeletion) {
  const details = [...deletion.lines, `Plan hash: ${deletion.hash}`].join("\n");
  deps.reporter.info(details);
  return details;
}

/**
 * {@link planPoolDeletion} and {@link runPoolDeletion} with an approval of their own.
 * @throws PlanRefusedError when it isn't approved.
 */
export async function deleteCreatedServersFromHere(
  deps: PhaseDeps,
  input: PoolFromHereInput,
): Promise<ApprovalRecord> {
  const deletion = await planPoolDeletion(deps, input);
  const approval = await approvePoolDeletion(deps, input, deletion);
  await runPoolDeletion(deps, input, deletion);
  return approval;
}
