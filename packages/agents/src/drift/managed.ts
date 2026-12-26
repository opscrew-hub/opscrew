/**
 * `opscrew drift` on a managed cloud (AWS, Azure, Google Cloud; issue #531): the files OpsCrew
 * renders, the live resources against the state and the state against the code.
 */
import { join, posix } from "node:path";
import type { IacEngine, ManagedCloudRenderedFile, ResourceDrift } from "@opscrew/contracts";
import { readTextIfExists } from "@opscrew/core";
import { engineLabel } from "@opscrew/iac-engine";
import { type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { appStopped } from "../shared/cloud-parts";
import { isCloudHost, type ManagedAppAt } from "../shared/managed-cloud";
import { compareInfrastructure, finishDriftReport } from "./infra";
import type { AttributesByType } from "./schema";
import type { DriftReport } from "./types";

/** Settings the cloud or each deploy sets itself, which no generated file has. */
const SET_BY_THE_CLOUD: AttributesByType = {
  // The group's instance refresh and its scaling move it between the smallest and largest size.
  aws_autoscaling_group: ["desired_capacity"],
  // `gcloud run deploy`, which the deploy workflow runs, writes its own name and version here.
  google_cloud_run_v2_service: ["client", "client_version"],
  // `opscrew stop` and `opscrew start` set these at the cloud. A change by hand that differs from
  // the code still shows, as what an apply would change.
  aws_ecs_service: ["desired_count"],
  aws_appautoscaling_target: ["suspended_state"],
  aws_lambda_function: ["reserved_concurrent_executions"],
  aws_lightsail_container_service: ["is_disabled"],
  aws_scheduler_schedule: ["state"],
  google_cloud_scheduler_job: ["paused"],
  // The mark of a stopped worker. The labels of the code are compared as `labels`.
  google_cloud_run_v2_worker_pool: ["effective_labels"],
};

/** `aws_ecs_service.worker["mail"]` as the code names it: `aws_ecs_service.worker`. */
const withoutKeys = (address: string) => address.replace(/\[[^\]]*\]/g, "");

/**
 * The settings the generated code leaves to others (`lifecycle { ignore_changes }`, such as the
 * image each deploy sets), by resource address, each as a path without list positions
 * (`template.container.image`).
 */
export function ignoredByCode(
  files: readonly ManagedCloudRenderedFile[],
): Map<string, readonly string[]> {
  const ignored = new Map<string, readonly string[]>();
  for (const file of files) {
    for (const block of file.content.matchAll(
      /^resource "([^"]+)" "([^"]+)" \{\n([\s\S]*?)^\}/gm,
    )) {
      // On one line or several; a path in it can have a position or key of its own (`[0]`).
      const list = /^\s*ignore_changes\s*=\s*\[((?:[^[\]]|\[[^[\]]*\])*)\]/m.exec(
        block[3] ?? "",
      )?.[1];
      if (list === undefined) continue;
      const paths = withoutKeys(list)
        .split(",")
        .map((path) => path.trim())
        .filter((path) => path !== "");
      ignored.set(`${block[1]}.${block[2]}`, paths);
    }
  }
  return ignored;
}

/** Nothing set, however the engine writes it: the cloud answers `null` where the state has `""`. */
function isUnset(value: unknown): boolean {
  if (value === undefined || value === null || value === "" || value === false || value === 0) {
    return true;
  }
  return typeof value === "object" && Object.values(value).every(isUnset);
}

/**
 * The settings that differ between a resource's values before and after, as paths without list
 * positions (`template.max_replicas`); a block one side doesn't have is named itself.
 */
export function changedPaths(before: unknown, after: unknown, path = ""): string[] {
  if (isUnset(before) && isUnset(after)) return [];
  const nested = (value: unknown): value is object => typeof value === "object" && value !== null;
  if (!nested(before) || !nested(after)) return before === after ? [] : [path];
  if (path !== "" && (isUnset(before) || isUnset(after))) return [path];
  const list = Array.isArray(before) && Array.isArray(after);
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const found = keys.flatMap((key) =>
    changedPaths(
      (before as Record<string, unknown>)[key],
      (after as Record<string, unknown>)[key],
      list ? path : path === "" ? key : `${path}.${key}`,
    ),
  );
  return [...new Set(found)];
}

/** Just the part of a plan's JSON the changed settings' names come from. */
const DriftJsonSchema = z.looseObject({
  resource_drift: z
    .array(
      z.looseObject({
        address: z.string(),
        change: z.looseObject({ before: z.unknown(), after: z.unknown() }),
      }),
    )
    .nullish(),
});

/**
 * `drift` with each changed setting named by its whole path (`template.max_replicas`), without
 * those the code leaves to others (`ignored`); an update with none left is dropped. A resource
 * whose values the plan's JSON doesn't have keeps the names the engine gave.
 */
export function namedSettings(
  drift: readonly ResourceDrift[],
  planJson: unknown,
  ignored: ReadonlyMap<string, readonly string[]>,
): ResourceDrift[] {
  const parsed = DriftJsonSchema.safeParse(planJson);
  const changes = new Map(
    (parsed.success ? (parsed.data.resource_drift ?? []) : []).map((entry) => [
      entry.address,
      entry.change,
    ]),
  );
  return drift.flatMap((entry) => {
    if (entry.action !== "update" || entry.attributes.length === 0) return [entry];
    const change = changes.get(entry.address);
    const paths =
      change === undefined
        ? entry.attributes
        : changedPaths(change.before, change.after).filter((path) =>
            entry.attributes.includes(path.split(".")[0] as string),
          );
    const left = ignored.get(withoutKeys(entry.address)) ?? [];
    const attributes = paths.filter(
      (path) => !left.some((name) => path === name || path.startsWith(`${name}.`)),
    );
    return attributes.length === 0 ? [] : [{ ...entry, attributes }];
  });
}

/** The files of `rendered` that differ on disk, repository-relative. */
async function differingFiles(
  root: string,
  dir: string,
  rendered: readonly ManagedCloudRenderedFile[],
): Promise<DriftReport["files"]> {
  const files: DriftReport["files"] = { changed: [], created: [] };
  for (const file of rendered) {
    const onDisk = await readTextIfExists(join(root, dir, file.path));
    if (onDisk === file.content) continue;
    (onDisk === undefined ? files.created : files.changed).push(posix.join(dir, file.path));
  }
  return files;
}

/**
 * The drift report of an app on a managed cloud, read-only: its infrastructure files against
 * `renders` (each way provision may have written them, the closest one counts), then the engine's
 * refresh-only and normal plans in the root's own state. The caller has checked the credentials.
 */
export async function managedDrift(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    engine: IacEngine;
    renders: readonly (readonly ManagedCloudRenderedFile[])[];
    /** The app at its cloud, whose code leaves it off while it is stopped. */
    at: Pick<ManagedAppAt, "connector" | "app">;
  },
): Promise<DriftReport> {
  const { plan, engine } = input;
  if (!isManagedCloudTarget(plan.target)) throw new Error("not a managed cloud's plan");
  deps.reporter.step("Comparing the generated files with what OpsCrew renders from the plan");
  let closest: { files: DriftReport["files"]; rendered: readonly ManagedCloudRenderedFile[] } = {
    files: { changed: [], created: [] },
    rendered: [],
  };
  let fewest = Number.POSITIVE_INFINITY;
  for (const rendered of input.renders) {
    const files = await differingFiles(deps.paths.root, plan.infra.dir, rendered);
    const count = files.changed.length + files.created.length;
    if (count >= fewest) continue;
    fewest = count;
    closest = { files, rendered };
  }
  deps.reporter.info(`Using ${engineLabel(engine.info.name)} ${engine.info.version}.`);
  const { connector, app } = input.at;
  let stopped = false;
  const unread: string[] = [];
  try {
    // An EC2 host has a mark of its own, and no apply starts its app.
    if (!isCloudHost(plan)) stopped = appStopped((await connector.appParts?.(app)) ?? []);
  } catch {
    unread.push(
      "OpsCrew couldn't tell whether the app is stopped. If it is, what `opscrew stop` turned off shows here as a change to make.",
    );
  }
  const compared = await compareInfrastructure(deps, {
    plan,
    engine,
    engineEnv: { ...deps.env, ...(stopped ? { TF_VAR_stopped: "true" } : {}) },
    mirrored: SET_BY_THE_CLOUD,
    changedFiles: closest.files.changed,
  });
  return finishDriftReport(deps, plan, {
    drift: namedSettings(compared.drift, compared.refreshPlanJson, ignoredByCode(closest.rendered)),
    pending: compared.pending,
    files: closest.files,
    foreignDnsRecords: [],
    engine: engine.info,
    provider: plan.target.provider,
    notes: [...unread, ...compared.notes],
  });
}
