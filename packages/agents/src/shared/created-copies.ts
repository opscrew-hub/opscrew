/**
 * The app's copies on servers OpsCrew creates on demand, for the commands that change every copy
 * (feature 100; ADR 0042, amendment of 2026-12-23, points 11 and 12). Those servers have no record
 * on this computer and no login of OpsCrew's here: only `app` reaches them, and a command asks it to
 * bring them along ({@link bringCreatedCopies}) or to stop them ({@link stopCreatedCopies}), or it
 * refuses ({@link requireNoCreatedCopies}).
 */
import type { CommandResult, RemoteRunOptions } from "@opscrew/contracts";
import { listText, OpsCrewError, toPosixRelative } from "@opscrew/core";
import { CREATED_COPIES_PROGRAM, CREATED_STEP_SECONDS } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type AppCopy,
  type AppCopyFields,
  createdCopies,
  type PoolFields,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requireNoLeftPool } from "./pool-record";

/** What a plan has besides its kept copies when it has created ones, as a hint names it. */
export const ON_DEMAND_FIELDS =
  'scaling.pool and each scaling policy with poolMode: "on-demand" (scaling.autoscale, scaling.workerAutoscale)';

/** How {@link requireNoCreatedCopies} names the command it stops. */
export interface CreatedCopiesWords {
  /** Why those copies stop it, after "Only the app's server reaches those, so ". */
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
    `${plan.app.name} also runs on servers OpsCrew creates on demand (${listText(created.map((copy) => copy.server))}). Only the app's server reaches those, so ${words.why}. Nothing was changed.`,
    {
      hint:
        words.hint?.(file) ??
        `Take ${ON_DEMAND_FIELDS} out of ${file}, run \`opscrew design${flags}\` and \`opscrew provision${flags}\`, then run \`${words.again}\` again. Put them back afterwards.`,
    },
  );
}

/** How a command runs something on `app`, as the owner of the app's folder. */
export type RunOnApp = (command: string, options: RemoteRunOptions) => Promise<CommandResult>;

/**
 * Has `app`'s program for its created copies do `verb`. Returns how it ended and what it warned
 * about. Where the program isn't installed there is no created server, and nothing to do.
 */
async function askApp(
  run: RunOnApp,
  verb: { command: string; timeoutMs: number; env?: string },
): Promise<{ exitCode: number | undefined; warnings: string[] }> {
  const env = verb.env === undefined ? "" : `${verb.env} `;
  const command = `if [ ! -f ${CREATED_COPIES_PROGRAM} ]; then exit 0; fi; ${env}sh ${CREATED_COPIES_PROGRAM} ${verb.command}`;
  const result = await run(command, { timeoutMs: verb.timeoutMs }).catch(() => undefined);
  const warnings = (result?.stdout ?? "")
    .split(/\r?\n/)
    .flatMap((line) => (line.startsWith("warning: ") ? [line.slice("warning: ".length)] : []));
  return { exitCode: result?.exitCode, warnings };
}

/**
 * How long `app` may take for all of them, with the one it was at when its own limit came, which
 * `deploy.healthTimeoutSeconds` makes longer.
 */
const bringTimeoutMs = (healthTimeoutSeconds = 0) =>
  (CREATED_STEP_SECONDS + 300 + healthTimeoutSeconds) * 1000;

/** What holds the app while its created copies are brought along: a promotion's hold has the stopped marker too. */
export type CreatedCopiesHold = "rotation" | "promotion";

const bringVerb = (plan: { readonly app: { readonly name: string } }, hold: CreatedCopiesHold) => ({
  command: `${plan.app.name} bring-all ${CREATED_STEP_SECONDS} out-first`,
  env: `OPSCREW_CREATED_HELD=${hold === "promotion" ? "runs" : "1"}`,
});

/** The command {@link bringCreatedCopies} runs on `app`, as an approval shows it. */
export function bringCommand(
  plan: { readonly app: { readonly name: string } },
  hold: CreatedCopiesHold,
): string {
  const { command, env } = bringVerb(plan, hold);
  return `${env} sh ${CREATED_COPIES_PROGRAM} ${command}`;
}

/**
 * Has `app`, through `run` (its app folder's owner), bring each copy on a created server to the
 * release and the settings it runs now, while this command holds the app: the copies whose settings
 * no longer work get no requests until then. Nothing where `plan` has no such copies. It never
 * throws, since such a server holds nothing: what `app` couldn't bring gets no requests or new jobs,
 * and it tries again every minute. Returns whether every copy is on the new settings.
 */
export async function bringCreatedCopies(
  deps: Pick<PhaseDeps, "reporter" | "redactor">,
  plan: AppCopyFields & {
    readonly app: { readonly name: string };
    readonly deploy?: { readonly healthTimeoutSeconds?: number | undefined } | undefined;
  },
  run: RunOnApp,
  hold: CreatedCopiesHold = "rotation",
): Promise<boolean> {
  const created = createdCopies(plan);
  if (created.length === 0) return true;
  deps.reporter.step(
    `Bringing the copies on created servers (${listText(created.map((copy) => copy.server))}) to them`,
  );
  const { exitCode, warnings } = await askApp(run, {
    ...bringVerb(plan, hold),
    timeoutMs: bringTimeoutMs(plan.deploy?.healthTimeoutSeconds),
  });
  for (const warning of warnings) deps.reporter.warn(deps.redactor.redact(warning));
  if (exitCode === 0) return warnings.length === 0;
  if (exitCode !== 1 || warnings.length === 0) {
    deps.reporter.warn(
      "OpsCrew doesn't know whether each copy on a created server runs on the new settings: the app's server didn't say. It looks at them again every minute, and a copy it can't update gets no requests or new jobs.",
    );
  }
  return false;
}

/** The copies `plan` may have on created servers: all of them, or those of `service`. */
export function createdCopiesOf(plan: AppCopyFields, service?: string): AppCopy[] {
  return createdCopies(plan).filter(
    (copy) => service === undefined || copy.services.includes(service),
  );
}

/** `app` waits up to two minutes for each copy, and for its own lock. */
const STOP_EACH_MS = 150_000;
/** A worker may finish its job first, for at most 10 minutes (`stopGraceSeconds`). */
const STOP_WAIT_MS = 11 * 60_000;
const STOP_AGAIN_MS = 20_000;

/**
 * Has `app`, through `run` (its app folder's owner), stop each copy on a created server, web copies
 * once they get no more requests, and let those servers go: its pool's program deletes them within
 * minutes. With `service`, only the copies of that one. With `wait`, it asks again until a worker
 * has finished its job. Nothing where `plan` has no such copies. It never throws: what may still run
 * is said, and `app` goes on with it every minute. Returns whether all of them have stopped.
 */
export async function stopCreatedCopies(
  deps: Pick<PhaseDeps, "reporter" | "redactor">,
  plan: AppCopyFields & { readonly app: { readonly name: string } },
  run: RunOnApp,
  options: {
    service?: string | undefined;
    wait?: ((ms: number) => Promise<void>) | undefined;
  } = {},
): Promise<boolean> {
  const { service } = options;
  const created = createdCopiesOf(plan, service);
  if (created.length === 0) return true;
  deps.reporter.step(
    `Stopping the copies on created servers (${listText(created.map((copy) => copy.server))}), whose servers are deleted then`,
  );
  let said: Awaited<ReturnType<typeof askApp>>;
  for (let waited = 0; ; waited += STOP_AGAIN_MS) {
    said = await askApp(run, {
      command: `${plan.app.name} stop-all${service === undefined ? "" : ` ${service}`}`,
      timeoutMs: STOP_EACH_MS * (created.length + 1),
    });
    if (said.exitCode === 0 && said.warnings.length === 0) return true;
    if (said.exitCode !== 0 || options.wait === undefined || waited >= STOP_WAIT_MS) break;
    await options.wait(STOP_AGAIN_MS);
  }
  for (const warning of said.warnings) deps.reporter.warn(deps.redactor.redact(warning));
  if (said.exitCode !== 0 && said.warnings.length === 0) {
    deps.reporter.warn(
      "OpsCrew doesn't know whether each copy on a created server has stopped: the app's server didn't say.",
    );
  }
  return false;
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
