import { join } from "node:path";
import type { PlanSummary } from "@opscrew/contracts";
import { listText, readTextIfExists } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { parse } from "yaml";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { changeGenerated, GeneratedValuesSchema, generatedValuesFile } from "./app-secrets";
import { readValidJson } from "./files";

type Processes = Pick<DeployPlan, "processes">;
type Kind = "worker" | "cron job";

const keyOf = (kind: Kind, name: string) => `${kind} ${name}`;

/** The plan's enabled workers and scheduled jobs. */
function enabledOf({ processes }: Processes): { kind: Kind; name: string }[] {
  const enabled = (kind: Kind, entries: readonly { name: string; enabled: boolean }[]) =>
    entries.flatMap(({ name, enabled }) => (enabled ? [{ kind, name }] : []));
  return [...enabled("worker", processes.workers), ...enabled("cron job", processes.cron)];
}

/**
 * The files of an earlier `provision`, from the repository's root, that say what its deploy runs: on
 * EC2 those of OpsCrew's own servers, elsewhere the workflow, which has it inside.
 */
export type DeployFiles =
  | { readonly compose: string; readonly crontab: string }
  | { readonly workflow: string };

const ComposeSchema = z.looseObject({ services: z.record(z.string(), z.unknown()) });

/** A Compose file's services; none for one that can't be read. */
function servicesOf(text: string): string[] {
  try {
    return Object.keys(ComposeSchema.parse(parse(text)).services);
  } catch {
    return [];
  }
}

/** The services beside the app that a cloud's deploy workflow starts, which it has as JSON. */
function deployedServices(workflow: string): string[] {
  const [, whole, copies] =
    /PROCESSES = (?:json\.loads\(r"""([\s\S]*?)"""\)|(\{.*\}))/.exec(workflow) ?? [];
  const json = whole ?? copies;
  if (json === undefined) return [];
  try {
    // Google Cloud's has the services themselves, and Azure's how many containers each has.
    if (whole !== undefined) return Object.keys(ComposeSchema.parse(JSON.parse(json)).services);
    return Object.keys(z.record(z.string(), z.number()).parse(JSON.parse(json)));
  } catch {
    return [];
  }
}

const ProcessListSchema = z.array(
  z.looseObject({ kind: z.enum(["worker", "job"]), name: z.string() }),
);

/** The workers of a workflow for ECS of OpsCrew 0.2.17 and before: each one's task definition. */
function taskDefinitions(workflow: string): string[] {
  const [, json] = /^ +WORKER_TASK_DEFINITIONS: (".*")$/m.exec(workflow) ?? [];
  if (json === undefined) return [];
  try {
    return Object.keys(z.record(z.string(), z.unknown()).parse(JSON.parse(JSON.parse(json)))).map(
      (name) => keyOf("worker", name),
    );
  } catch {
    return [];
  }
}

/** What a workflow for Azure Container Apps, Cloud Run or ECS deploys beside the app: its step has the list as JSON. */
function processList(workflow: string): string[] {
  const [, json] = /^ +PROCESSES: (".*")$/m.exec(workflow) ?? [];
  if (json === undefined) return taskDefinitions(workflow);
  try {
    return ProcessListSchema.parse(JSON.parse(JSON.parse(json))).map(({ kind, name }) =>
      keyOf(kind === "job" ? "cron job" : "worker", name),
    );
  } catch {
    return [];
  }
}

/** Those of `processes` that the deploy `files` under `root` run. */
async function inFiles(root: string, files: DeployFiles, processes: ReturnType<typeof enabledOf>) {
  const read = async (file: string) => (await readTextIfExists(join(root, file))) ?? "";
  let runs: (one: { kind: Kind; name: string }) => boolean;
  if ("compose" in files) {
    const services = servicesOf(await read(files.compose));
    // Each job has a comment line of its own there.
    const jobs = new Set(
      [...(await read(files.crontab)).matchAll(/^# ([\w-]+)(?::.*)?$/gm)].map(([, name]) => name),
    );
    runs = ({ kind, name }) => (kind === "worker" ? services.includes(name) : jobs.has(name));
  } else {
    const text = await read(files.workflow);
    const services = deployedServices(text);
    const list = processList(text);
    // Each job has a comment line of its own in the crontab, which the workflow has as a string.
    runs = ({ kind, name }) =>
      list.includes(keyOf(kind, name)) ||
      (kind === "worker"
        ? services.includes(name)
        : services.includes("cron") && new RegExp(`# ${name}(?![\\w-])`).test(text));
  }
  return processes.filter(runs).map(({ kind, name }) => keyOf(kind, name));
}

const keptOf = async (deps: Pick<PhaseDeps, "paths">) =>
  (await readValidJson(generatedValuesFile(deps), GeneratedValuesSchema))?.serverProcesses;

/**
 * What the next deploy adds to an app that is deployed on a managed cloud (feature 110), on its
 * server or on a compute that runs each by itself: the plan's enabled workers and scheduled jobs that the last
 * whole `provision` didn't have ({@link keepProcesses}). An app that was provisioned before OpsCrew
 * kept them, or on another computer, has them in its deploy `files`, as they are before this run
 * writes them. Undefined when it adds none. `starts`: when they do.
 */
export async function addedProcesses(
  deps: Pick<PhaseDeps, "paths">,
  plan: Processes,
  files: DeployFiles,
  to: "the app's server" | "the app" = "the app's server",
  starts: "with the next deploy" | "with this apply" = "with the next deploy",
): Promise<string | undefined> {
  const planned = enabledOf(plan);
  let before = await keptOf(deps);
  if (before === undefined) {
    const ran = await inFiles(deps.paths.root, files, planned);
    before = ran;
    // This run changes the files, also when it only plans: the next one has to say the same.
    if (ran.length < planned.length) {
      await changeGenerated(deps, (values) => ({ ...values, serverProcesses: ran }));
    }
  }
  const had = new Set(before);
  const added = planned.filter(({ kind, name }) => !had.has(keyOf(kind, name)));
  if (added.length === 0) return undefined;
  const parts = (["worker", "cron job"] as const).flatMap((kind) => {
    const names = added.filter((one) => one.kind === kind).map(({ name }) => name);
    return names.length === 0
      ? []
      : [`the ${kind}${names.length === 1 ? "" : "s"} ${listText(names)}`];
  });
  return `Since the last provision from this computer, this adds to ${to}, beside its web process: ${parts.join(" and ")}. ${added.length === 1 ? "It starts" : "They start"} ${starts}.`;
}

/** Keeps which workers and scheduled jobs a whole `provision` of `plan` has: none on a compute without. */
export async function keepProcesses(
  deps: Pick<PhaseDeps, "paths">,
  plan: Processes,
  runsThem: boolean,
): Promise<void> {
  const now = runsThem ? enabledOf(plan).map(({ kind, name }) => keyOf(kind, name)) : [];
  const kept = await keptOf(deps);
  if (JSON.stringify(kept ?? []) === JSON.stringify(now)) return;
  await changeGenerated(deps, (values) => ({ ...values, serverProcesses: now }));
}

const MadeSchema = z.looseObject({
  /** Azure's: "Multiple" for a worker that may run only once. */
  revision_mode: z.string().nullish(),
  /** Google Cloud's have it as a label. */
  labels: z.record(z.string(), z.string()).nullish(),
});
const ProcessChangesSchema = z.looseObject({
  resource_changes: z.array(
    z.looseObject({
      address: z.string(),
      change: z.looseObject({ before: MadeSchema.nullish(), after: MadeSchema.nullish() }),
    }),
  ),
});

/** Whether a worker in a plan may run only once at a time; undefined when it doesn't say. */
function isSingle(worker: z.infer<typeof MadeSchema> | null | undefined): boolean | undefined {
  const mode = worker?.revision_mode ?? worker?.labels?.["opscrew-single"];
  return mode == null ? undefined : mode === "Multiple" || mode === "true";
}

/** Workers and jobs that are resources of their own, and the web process beside them. */
const PROCESS =
  /^(?:azurerm_container_app(?:_job)?|google_cloud_run_v2_(?:worker_pool|job)|aws_ecs_(?:service|task_definition(?=\.job)))\.(worker|job)\["([^"]+)"\]$/;
const WEB_PROCESSES = [
  ["azurerm_container_app.app", "Container Apps"],
  ["google_cloud_run_v2_service.app", "Cloud Run"],
  ["aws_ecs_service.app", "ECS"],
] as const;

/**
 * What to do before the next push when a plan of Azure Container Apps, Cloud Run or ECS takes a worker or
 * a scheduled job away, or changes whether a worker may run only once: the deploy workflow on the
 * branch still has them as they were, so its deploys fail until the new one is merged. Undefined for
 * any other plan.
 */
export function mergeFirstText(
  { changes, planJson }: Pick<PlanSummary, "changes" | "planJson">,
  workflow: string,
): string | undefined {
  const goes = (address: string) =>
    changes.some((one) => one.address === address && one.action === "delete");
  // Without the web process there, the app moves to another compute, and they run on there.
  const left = WEB_PROCESSES.find(([address]) => goes(address))?.[1];
  const planned = ProcessChangesSchema.safeParse(planJson).data?.resource_changes ?? [];
  const parts = planned.flatMap(({ address, change }) => {
    const [, kind, name] = PROCESS.exec(address) ?? [];
    if (name === undefined) return [];
    if (goes(address)) {
      const what = kind === "worker" ? "worker" : "cron job";
      return [`the ${what} ${name} ${left === undefined ? "goes" : `leaves ${left}`}`];
    }
    const [before, after] = [isSingle(change.before), isSingle(change.after)];
    if (before === undefined || after === undefined || before === after) return [];
    return [
      after
        ? `the worker ${name} may run only once at a time from now on`
        : `the worker ${name} may run twice for a moment from now on, during a deploy`,
    ];
  });
  return parts.length === 0
    ? undefined
    : `Merge the deploy workflow that this run wrote (${workflow}) before you push anything else: ${listText(parts)}, and until then every deploy fails, and the app keeps the version it has.`;
}
