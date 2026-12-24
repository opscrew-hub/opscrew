/**
 * What this computer remembers of an app's servers on demand (feature 100, T10021; ADR 0042, amendment
 * of 2026-12-23, points 15 and 16): the pool as it was last approved. The provider's list says what
 * exists, but only the pool's credential reads it, and the plan alone can't say that a server is gone.
 * So this is written before the first server can be made and goes only once the list was empty.
 *
 * It holds no credential and no address.
 */
import { join } from "node:path";
import {
  errorText,
  formatMoney,
  isUserFacingError,
  listText,
  OpsCrewError,
  type ProjectPaths,
  readTextIfExists,
  toPosixRelative,
  writeFileAtomic,
} from "@opscrew/core";
import {
  CloudProviderSchema,
  POOL_HOURS_A_MONTH,
  type PoolFields,
  poolServers,
} from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";

const PoolRecordSchema = z.object({
  version: z.literal(1),
  /** The app and the environment its servers were made for: what their labels at the provider say. */
  app: z.string().min(1),
  environment: z.string().min(1),
  provider: CloudProviderSchema,
  location: z.string().min(1),
  servers: z
    .array(
      z.object({
        name: z.string().min(1),
        serverType: z.string().min(1),
        /** The approved price of an hour. */
        hourlyPrice: z.object({
          amount: z.number().nonnegative(),
          currency: z.enum(["EUR", "USD"]),
        }),
      }),
    )
    .min(1),
  /**
   * The provider's list was empty while `app` never answered: the program there may make servers
   * again, until `app` was seen without it, was deleted, or the user confirms that it is gone.
   */
  emptied: z.literal(true).optional(),
  /**
   * A plan with the try of a server was applied, or is about to be: from then on servers of these names
   * can be this app's. Before that the names alone say nothing, as another project of the user may have
   * servers with the same labels.
   */
  tried: z.literal(true).optional(),
});
export type PoolRecord = z.infer<typeof PoolRecordSchema>;

/** What the file says once the provider's list was empty, until a pool is installed again. */
const PoolGoneSchema = z.object({ version: z.literal(1), gone: z.literal(true) });

/** Where the record is: in the environment's own state folder. */
export function poolRecordFile(paths: Pick<ProjectPaths, "stateDir">): string {
  return join(paths.stateDir, "pool.json");
}

/** A plan as the record needs it: its pool, and the names its servers' labels carry. */
export type PoolPlan = PoolFields & {
  readonly app: { readonly name: string };
  readonly environment?: { readonly name?: string | undefined } | undefined;
};

/** `plan`'s pool as the record has it; undefined without one. */
export function poolRecordOf(plan: PoolPlan): PoolRecord | undefined {
  const pool = plan.scaling?.pool;
  const servers = poolServers(plan);
  if (pool === undefined || servers.length === 0) return undefined;
  return {
    version: 1,
    app: plan.app.name,
    environment: plan.environment?.name ?? "prod",
    provider: pool.provider,
    location: pool.location,
    servers: servers.map(({ name, serverType, hourlyPrice: { amount, currency } }) => ({
      name,
      serverType,
      hourlyPrice: { amount, currency },
    })),
  };
}

/**
 * The pool this computer last approved; undefined when none was, or its servers are known to be gone.
 * @throws OpsCrewError when the file is there and can't be read: that isn't "none".
 */
export async function readPoolRecord(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
): Promise<PoolRecord | undefined> {
  const read = await readPoolFile(paths);
  return read === undefined || read === "gone" ? undefined : read;
}

/**
 * Stops a command that would delete this computer's record with its folder (`env remove`, `app
 * remove`) while the record names a pool.
 * @throws OpsCrewError `PHASE_PRECONDITION`, also when the record can't be read.
 */
export async function requireNoPoolOnRecord(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
  words: { what: string; destroy: string; again: string },
): Promise<void> {
  const record = await readPoolRecord(paths);
  if (record === undefined) return;
  const names = record.servers.map((server) => server.name);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${words.what} may still have servers OpsCrew made on demand at ${record.provider} (${listText(names)})${poolCostText(record, names)}, and only this computer's record names them. OpsCrew removed none of its files.`,
    {
      hint: `Run \`${words.destroy}\` first: it deletes them. Then run \`${words.again}\` again.`,
    },
  );
}

/** {@link readPoolRecord}, or `gone` once this computer saw the provider's list empty. */
export async function readPoolFile(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
): Promise<PoolRecord | "gone" | undefined> {
  const file = poolRecordFile(paths);
  const text = await readTextIfExists(file);
  if (text === undefined) return undefined;
  try {
    const json: unknown = JSON.parse(text);
    return PoolGoneSchema.safeParse(json).success ? "gone" : PoolRecordSchema.parse(json);
  } catch {
    const shown = toPosixRelative(paths.root, file);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${shown} is damaged. It says which servers on demand OpsCrew may have made for this app, so OpsCrew doesn't go on without it. Nothing was changed.`,
      {
        hint: `Put ${shown} back from a copy. Without one, look in the provider's console: when the pool's project has no server, address or disk, delete ${shown}.`,
      },
    );
  }
}

export async function writePoolRecord(
  paths: Pick<ProjectPaths, "stateDir">,
  record: PoolRecord,
): Promise<void> {
  await writeFileAtomic(poolRecordFile(paths), `${JSON.stringify(record, null, 2)}\n`);
}

/**
 * Puts the pool that is approved now on record. `tried`: see {@link PoolRecord}; what an earlier run knew
 * of that stays while the pool stays where it is.
 */
export async function recordPool(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
  record: PoolRecord,
  tried = false,
): Promise<void> {
  const before = await readPoolRecord(paths);
  const same = before?.provider === record.provider && before.location === record.location;
  const known = tried || (same && before.tried === true);
  await writePoolRecord(paths, { ...record, ...(known ? { tried: true } : {}) });
}

/**
 * Whether servers of `names` at `provider`, which nothing on `app` asked for, can be this app's: from
 * before `app` was lost and made anew.
 */
export function mayHaveMade(
  record: PoolRecord | undefined,
  provider: string,
  names: readonly string[],
): boolean {
  return (
    record?.tried === true &&
    record.provider === provider &&
    names.every((name) => record.servers.some((server) => server.name === name))
  );
}

/**
 * Forgets the pool. Call it only once the provider's list was empty. The file then says so: a run of
 * `destroy` that goes on later has no need of the pool's token.
 */
export async function clearPoolRecord(paths: Pick<ProjectPaths, "stateDir">): Promise<void> {
  await writeFileAtomic(poolRecordFile(paths), `${JSON.stringify({ version: 1, gone: true })}\n`);
}

/**
 * Stops when `record`'s servers were made for another app name than the plan has now: their labels
 * carry the old one, so a list with the new name would be empty while they exist and cost money.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export function requireSamePoolApp(record: PoolRecord, plan: PoolPlan): void {
  const environment = plan.environment?.name ?? "prod";
  if (record.app === plan.app.name && record.environment === environment) return;
  const was = `${record.app} (${record.environment})`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The plan's app is ${plan.app.name} (${environment}), but the servers OpsCrew may have made on demand (${listText(record.servers.map((server) => server.name))}) carry the name ${was} at ${record.provider}. Under the new name OpsCrew would not find them, and they cost money. Nothing was changed.`,
    {
      hint: `Put ${record.app} back as app.name in opscrew/plan.yaml. To rename the app, first take scaling.pool out of the plan and run \`opscrew provision\`, which deletes them, then change the name.`,
    },
  );
}

/** A pool's place and the names it may have, as the record or a server's recipe has them. */
export interface PoolPlace {
  provider: string;
  location: string;
  names: readonly string[];
}

/** True when `old` may have a server that `plan`'s pool doesn't: all of it goes first. */
export function poolLeavesPlan(old: PoolPlace, plan: PoolFields): boolean {
  const pool = plan.scaling?.pool;
  if (pool === undefined || pool.provider !== old.provider || pool.location !== old.location) {
    return true;
  }
  const kept = new Set(poolServers(plan).map((server) => server.name));
  return old.names.some((name) => !kept.has(name));
}

export function recordPlace(record: PoolRecord): PoolPlace {
  const { provider, location, servers } = record;
  return { provider, location, names: servers.map((server) => server.name) };
}

/**
 * What the servers `names` cost at most, each for every hour of a month, at the approved prices: an
 * ending for a sentence that names them. Empty when a price isn't known.
 */
export function poolCostText(record: PoolRecord | undefined, names: readonly string[]): string {
  const prices = [...new Set(names)].map(
    (name) => record?.servers.find((server) => server.name === name)?.hourlyPrice,
  );
  const [first] = prices;
  if (first === undefined || prices.some((price) => price?.currency !== first.currency)) return "";
  const hour = prices.reduce((sum, price) => sum + (price?.amount ?? 0), 0);
  const month = {
    amount: Math.round(hour * POOL_HOURS_A_MONTH * 100) / 100,
    currency: first.currency,
  };
  return `, at most ${formatMoney(month)} for a whole month`;
}

/**
 * The pool on record when the plan doesn't have it (any more): its servers may still exist, run the
 * app and cost money. Reads only local files.
 */
export async function leftPool(
  deps: Pick<PhaseDeps, "paths">,
  plan: PoolPlan,
): Promise<PoolRecord | undefined> {
  const record = await readPoolRecord(deps.paths);
  if (record === undefined) return undefined;
  requireSamePoolApp(record, plan);
  return poolLeavesPlan(recordPlace(record), plan) ? record : undefined;
}

/**
 * Stops a command that changes the app or its data everywhere it runs while a pool that left the plan
 * may still have servers ({@link leftPool}): the plan doesn't name them, so the command would miss them.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export async function requireNoLeftPool(
  deps: Pick<PhaseDeps, "paths">,
  plan: PoolPlan,
  words: {
    why: string;
    again: string;
    /** What to do when `provision` can't run now, given its command and the record's file. */
    leftHint?: ((provision: string, file: string) => string) | undefined;
  },
): Promise<void> {
  const record = await leftPool(deps, plan);
  if (record === undefined) return;
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const names = record.servers.map((server) => server.name);
  const provision = `opscrew provision${flags}`;
  const file = toPosixRelative(root, poolRecordFile(deps.paths));
  if (record.emptied === true) {
    // Here `provision` does nothing while `app` doesn't answer: only the user knows that it is gone.
    const answers =
      words.leftHint === undefined
        ? `If the server app answers again, run \`${provision}\`: it makes sure that none is left. `
        : "";
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${record.provider} listed none of the servers OpsCrew created on demand for ${plan.app.name} (${listText(names)}) when OpsCrew last looked, but the server app didn't answer, and the program on it may have made some again since. OpsCrew can't tell from here, so ${words.why}. Nothing was changed.`,
      {
        hint: `${answers}If app is gone for good, look in the provider's console: once the pool's project has no server, address or disk, delete ${file}. Then run \`${words.again}\` again.`,
      },
    );
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} may still run on servers OpsCrew created on demand (${listText(names)}), which the plan doesn't have any more and which aren't known to be deleted. OpsCrew can't reach them from here, so ${words.why}. Nothing was changed.`,
    {
      hint:
        words.leftHint?.(provision, file) ??
        (words.again.startsWith("opscrew provision")
          ? `Run \`${provision}\` again: it deletes them at the provider first.`
          : `Run \`${provision}\`: it deletes them at the provider. Then run \`${words.again}\` again.`),
    },
  );
}

/** What `record` says once its list was empty while `app` never answered. */
function emptiedLine(record: PoolRecord): string {
  const names = record.servers.map((server) => server.name);
  return `Servers on demand: ${record.provider} listed none when OpsCrew last looked, but the server app didn't answer, and the program on it may make ${listText(names)} again${poolCostText(record, names)}. This ends once OpsCrew sees app without that program or deletes app, or once you confirm that app is gone when \`opscrew destroy\` asks. Until then, look at the pool's project in the provider's console now and then.`;
}

/**
 * One line for `status` and `drift` on a pool that left the plan or whose end isn't sure, or on a
 * damaged record; undefined without one.
 */
export async function leftPoolLine(
  deps: Pick<PhaseDeps, "paths">,
  plan: PoolPlan,
): Promise<string | undefined> {
  let record: PoolRecord | undefined;
  try {
    record = await leftPool(deps, plan);
    if (record === undefined) {
      const kept = await readPoolRecord(deps.paths);
      if (kept?.emptied === true) return emptiedLine(kept);
    } else if (record.emptied === true) return emptiedLine(record);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return errorText(error);
  }
  if (record === undefined) return undefined;
  const { root, environment, app } = deps.paths;
  const names = record.servers.map((server) => server.name);
  return `Servers on demand that the plan doesn't have any more may still exist at ${record.provider}, and cost money: ${listText(names)}${poolCostText(record, names)}. \`opscrew provision${await commandFlags(root, environment, app)}\` deletes them.`;
}

/**
 * One line for a `status` that couldn't read `app`: the pool this computer has on record, in the plan
 * or not ({@link leftPoolLine}); undefined without one.
 */
export async function unreadPoolLine(
  deps: Pick<PhaseDeps, "paths">,
  plan: PoolPlan,
): Promise<string | undefined> {
  const left = await leftPoolLine(deps, plan);
  if (left !== undefined) return left;
  const record = await readPoolRecord(deps.paths);
  if (record === undefined) return undefined;
  const names = record.servers.map((server) => server.name);
  return `Servers on demand: app couldn't be read, so OpsCrew doesn't know which exist now. This computer's record names ${listText(names)} at ${record.provider}${poolCostText(record, names)}.`;
}
