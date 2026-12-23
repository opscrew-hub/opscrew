/**
 * The move's record, `cloudflareMove` in each covered environment's `opscrew/plan.yaml`: its steps
 * and the reading and writing of it. Ids, flags and times only (data model 1).
 */
import { isDeepStrictEqual } from "node:util";
import type { OpsCrewError, ProjectPaths } from "@opscrew/core";
import {
  appsOf,
  type CloudflareMove,
  type DeployPlan,
  environmentsOf,
  readArtifact,
  readOptionalArtifact,
  readOptionalDeployedPlan,
} from "@opscrew/plan-schema";
import { appPaths } from "../apps/list";
import type { PhaseDeps } from "../context";
import { environmentPaths } from "../environments/paths";
import { writePlan } from "../shared";
import { bug } from "./texts";

/** What the move starts with: the zone, A's account and zone, B's account (its zone once made). */
export type MoveStart = Pick<CloudflareMove, "zone" | "from" | "to" | "dsAtStart">;

/** A covered environment's plan and paths. */
export interface MoveRecordPlan {
  environment: string;
  paths: ProjectPaths;
  plan: DeployPlan;
}

/** A step the record can't take: callers check first, so this is OpsCrew's bug. */
function outOfOrder(move: CloudflareMove, change: string): OpsCrewError {
  const at = move.abort === undefined ? move.step : `${move.step}, being aborted`;
  return bug(`The move of ${move.zone} is ${at}, so its record can't be ${change}.`);
}

/** The record written after the start's confirmation. */
export function startedMove(start: MoveStart, now: Date): CloudflareMove {
  return { ...start, step: "started", startedAt: now.toISOString() };
}

/** The record with B's zone id once B's zone exists; the same record when it names it already. */
export function withTargetZone(move: CloudflareMove, zoneId: string): CloudflareMove {
  if (move.to.zoneId === zoneId) return move;
  if (move.to.zoneId !== undefined) throw outOfOrder(move, `given another zone in ${zoneId}`);
  return { ...move, to: { ...move.to, zoneId } };
}

/**
 * The record at `step`: `prepared` after `started`, `adopted` after `prepared`, with its time; the
 * same record when it is there already. Never while an abort runs.
 */
export function advancedMove(
  move: CloudflareMove,
  step: "prepared" | "adopted",
  now: Date,
): CloudflareMove {
  if (move.abort === undefined && move.step === step) return move;
  const before = step === "prepared" ? "started" : "prepared";
  if (move.abort !== undefined || move.step !== before) throw outOfOrder(move, `marked ${step}`);
  const at = now.toISOString();
  return { ...move, step, ...(step === "prepared" ? { preparedAt: at } : { adoptedAt: at }) };
}

/**
 * The record with the abort at `step`: `started` first, `removed` after it; the same record when it
 * is there already. Never once B took the app over (`adopted`).
 */
export function abortingMove(move: CloudflareMove, step: "started" | "removed"): CloudflareMove {
  if (move.abort?.step === step) return move;
  const valid =
    move.step !== "adopted" &&
    (step === "started" ? move.abort === undefined : move.abort?.step === "started");
  if (!valid) throw outOfOrder(move, `marked as an abort ${step}`);
  return { ...move, abort: { step } };
}

/**
 * The plans of the environments of the app `paths` belong to (`environmentsOf`), those that have
 * one, each with its paths (the record is `plan.cloudflareMove`). With `deployed`, for `status`
 * only, plans are read as it reads its own (`readDeployedPlan`): the move writes them back, so
 * it never reads one with a setting left out.
 */
export async function readMoveRecords(
  paths: ProjectPaths,
  options: { deployed?: true } = {},
): Promise<MoveRecordPlan[]> {
  const found: MoveRecordPlan[] = [];
  for (const environment of await environmentsOf(paths.root, paths.app)) {
    const own = environmentPaths(paths, environment);
    const plan =
      options.deployed === true
        ? await readOptionalDeployedPlan(own.files.plan)
        : await readOptionalArtifact("plan", own.files.plan);
    if (plan !== undefined) found.push({ environment, paths: own, plan });
  }
  return found;
}

/** The move `envs` record: the first environment's record of it. */
export function recordedMove(envs: readonly MoveRecordPlan[]): CloudflareMove | undefined {
  return envs.find((env) => env.plan.cloudflareMove !== undefined)?.plan.cloudflareMove;
}

/**
 * The moves the repository's apps other than `paths`' own record, each with its app's key: one
 * per environment that records one, app by app.
 */
export async function otherAppMoves(
  paths: ProjectPaths,
): Promise<{ key: string | undefined; move: CloudflareMove }[]> {
  const found: { key: string | undefined; move: CloudflareMove }[] = [];
  for (const { key } of await appsOf(paths.root)) {
    if (key === paths.app) continue;
    for (const { plan } of await readMoveRecords(appPaths(paths, key))) {
      if (plan.cloudflareMove !== undefined) found.push({ key, move: plan.cloudflareMove });
    }
  }
  return found;
}

const STEPS: readonly CloudflareMove["step"][] = ["started", "prepared", "adopted"];
const ABORT_STEPS = ["started", "removed"] as const;

/**
 * Stops (`INTERNAL`) unless `next` follows `current`, the record on disk: the same zone and A's
 * pieces, no earlier step, an abort neither dropped nor moved back, and B's zone id kept.
 */
function requireFollows(current: CloudflareMove, next: CloudflareMove): void {
  const abortAt = (move: CloudflareMove) =>
    move.abort === undefined ? -1 : ABORT_STEPS.indexOf(move.abort.step);
  const follows =
    next.zone === current.zone &&
    isDeepStrictEqual(next.from, current.from) &&
    STEPS.indexOf(next.step) >= STEPS.indexOf(current.step) &&
    abortAt(next) >= abortAt(current) &&
    (current.to.zoneId === undefined || next.to.zoneId === current.to.zoneId);
  if (!follows) throw outOfOrder(current, `replaced by one at ${next.step}`);
}

/**
 * Writes `move` as the record of the environment `paths` belong to (removes it when `undefined`),
 * into its plan as it is on disk now, atomically and validated (`ARTIFACT_INVALID` leaves the plan
 * as it was); a plan that holds that record already stays as it is. Over a record there, `move`
 * must follow it (`INTERNAL` otherwise, nothing written); `undefined`, the end, always goes.
 * Returns the plan.
 */
export async function writeMoveRecord(
  deps: Pick<PhaseDeps, "clock">,
  paths: ProjectPaths,
  move: CloudflareMove | undefined,
): Promise<DeployPlan> {
  const onDisk = await readArtifact("plan", paths.files.plan);
  if (isDeepStrictEqual(onDisk.cloudflareMove, move)) return onDisk;
  if (onDisk.cloudflareMove !== undefined && move !== undefined) {
    requireFollows(onDisk.cloudflareMove, move);
  }
  const { cloudflareMove: _old, ...rest } = onDisk;
  const plan: DeployPlan = {
    ...rest,
    ...(move === undefined ? {} : { cloudflareMove: move }),
    updatedAt: deps.clock.now().toISOString(),
  };
  await writePlan(deps, paths.files.plan, plan);
  return plan;
}
