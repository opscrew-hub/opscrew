/**
 * The own id of an app's pool of servers on demand (`specs/100-worker-autoscaling/plan.md`, point 13).
 *
 * Another project of the user can have an app with the same name and environment, so names and labels
 * never say whose a server is: only what carries the id is the pool's. The first `provision` makes it.
 * From then on this computer's record and the recipe on `app` have it, each enough without the other.
 */
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { PoolIdSchema } from "@opscrew/controllers";
import {
  OpsCrewError,
  type ProjectPaths,
  readTextIfExists,
  toPosixRelative,
  writeFileAtomic,
} from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { poolPlace } from "./pool-place";
import { type PoolRecord, poolRecordFile, readPoolRecord, writePoolRecord } from "./pool-record";

/** An id that nothing at any provider carries yet. */
export function newPoolId(): string {
  return randomBytes(6).toString("hex");
}

/**
 * Where a new id waits for its approval: a plan that was shown is approved by its hash in a later run,
 * which has to make the same plan.
 */
function nextIdFile(paths: Pick<ProjectPaths, "files">): string {
  return join(paths.files.plansDir, "pool-id");
}

/** What tells one pool from another. */
export interface KnownPool {
  plan: Pick<DeployPlan, "app">;
  /** The id in the recipe on `app`; undefined without the program there, or when `app` can't be asked. */
  onApp: string | undefined;
  /** The command to run again after a stop. */
  command: string;
}

/**
 * Stops when `record` and `app` have different ids: another computer has set the pool up again since.
 * Whichever OpsCrew went by, servers with the other one would be forgotten while they cost money.
 * @throws OpsCrewError `PHASE_PRECONDITION`.
 */
export function requireSamePoolId(
  deps: Pick<PhaseDeps, "paths">,
  record: PoolRecord | undefined,
  { plan, onApp, command }: KnownPool,
): void {
  const here = record?.poolId;
  if (record === undefined || here === undefined || onApp === undefined || here === onApp) return;
  const { displayName, consoleUrl } = cloudProvider(record.provider);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This computer's record and the server app have different ids for the pool of ${plan.app.name}'s servers on demand: ${here} here, and ${onApp} on app. Another computer has set the pool up again since. Nothing was changed.`,
    {
      hint: `Continue on that other computer. To continue here, look in the pool's ${poolPlace(record.provider)} at ${displayName} (${consoleUrl}) and delete the servers, addresses and disks that carry ${here}: nothing else does that any more, and they cost money. Once none is left, delete ${toPosixRelative(deps.paths.root, poolRecordFile(deps.paths))} and run \`${command}\` again: it takes the id from app.`,
    },
  );
}

/**
 * The id of `plan`'s pool: this computer's record has it, else `app`, else it is a new one, which is
 * the same until {@link recordPool}. With both of them lost, OpsCrew takes nothing at the provider for
 * the pool's, and its probe names what is there.
 * @throws OpsCrewError as {@link requireSamePoolId}, or when the record is damaged.
 */
export async function poolIdOf(deps: Pick<PhaseDeps, "paths">, pool: KnownPool): Promise<string> {
  const record = await readPoolRecord(deps.paths);
  requireSamePoolId(deps, record, pool);
  const known = record?.poolId ?? pool.onApp;
  if (known !== undefined) return known;
  const file = nextIdFile(deps.paths);
  const waiting = PoolIdSchema.safeParse((await readTextIfExists(file))?.trim());
  if (waiting.success) return waiting.data;
  const id = newPoolId();
  await writeFileAtomic(file, `${id}\n`);
  return id;
}

/** Puts the pool that is approved now on record, with its own id. */
export async function recordPool(
  paths: Pick<ProjectPaths, "files" | "stateDir">,
  record: PoolRecord,
  poolId: string,
): Promise<void> {
  await writePoolRecord(paths, { ...record, poolId });
  await rm(nextIdFile(paths), { force: true });
}
