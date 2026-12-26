/**
 * Stops the app on Google Cloud and starts it again (features 104 and 110), with no change of the
 * infrastructure and no new revision. The Cloud Run service's scaling goes to zero instances set by
 * hand and back, and each worker pool's count to zero and back, with a label that a deploy reads. A job's schedule is paused before
 * all of it and resumed after it, and a run that is under way is cancelled. On Compute Engine the
 * server itself stops, with everything on it; its disk and its address stay.
 * https://docs.cloud.google.com/run/docs/configuring/services/manual-scaling
 * https://docs.cloud.google.com/run/docs/configuring/workerpools/manual-scaling
 * https://docs.cloud.google.com/scheduler/docs/reference/rest/v1/projects.locations.jobs/pause
 * https://docs.cloud.google.com/compute/docs/instances/stop-start-instance
 */
import type {
  ManagedAppPart,
  ManagedCloudConnector,
  ManagedRunningApp,
  ManagedStoppedPart,
} from "@opscrew/contracts";
import { GcpProviderError, gcpServiceName } from "./connector";
import { gcpJobName, gcpWorkerPoolName, SAMPLES, STOPPED_LABEL } from "./processes";

const POLL_MS = 2_000;
const POLLS = 150;
/** Cloud Run gives an instance ten seconds to end after it told it to. */
const GRACE_MS = 10_000;
const SETTINGS = ["scalingMode", "manualInstanceCount", "minInstanceCount"] as const;

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  readonly text: string;
}

interface Tools {
  readonly fetch: (
    method: "GET" | "POST" | "PATCH",
    url: string,
    payload?: unknown,
  ) => Promise<Answer>;
  readonly refused: (what: string, answer: Answer, permission?: string) => Error;
  readonly sleep: (ms: number) => Promise<void>;
}

type StopInput = Parameters<NonNullable<ManagedCloudConnector["stopApp"]>>[0];
type StartInput = Parameters<NonNullable<ManagedCloudConnector["startApp"]>>[0];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown) => (isRecord(value) ? value : {});
const good = ({ status }: Answer) => status >= 200 && status < 300;

const look = { hint: "Look at it in the Google Cloud console, then run the command again." };

/** One thing of the app's at Google Cloud; `undefined` without it. */
async function read(
  { fetch, refused }: Tools,
  url: string,
  what: string,
  permission: string,
): Promise<Record<string, unknown> | undefined> {
  const answer = await fetch("GET", url);
  if (answer.status === 404) return undefined;
  if (!good(answer) || !isRecord(answer.json)) {
    throw refused(`Google Cloud didn't show ${what}`, answer, permission);
  }
  return answer.json;
}

/** Whether a server is there and hasn't stopped: one that starts or stops hasn't yet. */
const runs = (server: Record<string, unknown> | undefined) =>
  server !== undefined && !["TERMINATED", "STOPPED"].includes(String(server.status));

/** The server of an app on Compute Engine, which has all of the app on it. */
function serverOf(tools: Tools, app: ManagedRunningApp) {
  const url = `https://compute.googleapis.com/compute/v1/projects/{projectId}/zones/${encodeURIComponent(app.region)}-a/instances/${encodeURIComponent(gcpServiceName(app.appName, app.environment))}`;
  const instance = () => read(tools, url, "the app's server", "compute.instances.get");
  return {
    instance,
    change: async (action: "stop" | "start") => {
      const what = `Compute Engine didn't ${action} the app's server`;
      const answer = await tools.fetch("POST", `${url}/${action}`);
      if (!good(answer)) throw tools.refused(what, answer, `compute.instances.${action}`);
      for (let poll = 0; ; poll++) {
        const found = await instance();
        if (action === "stop" ? !runs(found) : found?.status === "RUNNING") return;
        if (poll >= POLLS) {
          const now = String(found?.status ?? "not there");
          throw new GcpProviderError("PROVIDER_ERROR", `${what}: it is ${now}.`, look);
        }
        await tools.sleep(POLL_MS);
      }
    },
  };
}

/** The app's Cloud Run service, worker pools and jobs, by their names in the plan. */
function cloudRunOf(tools: Tools, app: ManagedRunningApp) {
  if (app.computeKind !== "cloud-run") {
    throw new GcpProviderError(
      "INVALID_INPUT",
      `OpsCrew can't stop or start an app on ${app.computeKind ?? "an unknown compute"} at Google Cloud, only one on Cloud Run or Compute Engine.`,
    );
  }
  const { fetch, refused, sleep } = tools;
  const place = `projects/{projectId}/locations/${encodeURIComponent(app.region)}`;
  const run = (kind: string, name: string) =>
    `https://run.googleapis.com/v2/${place}/${kind}/${encodeURIComponent(name)}`;
  const service = run("services", gcpServiceName(app.appName, app.environment));
  const pool = (name: string) => run("workerPools", gcpWorkerPoolName(app, name));
  const job = (name: string) => run("jobs", gcpJobName(app, name));
  const timer = (name: string) =>
    `https://cloudscheduler.googleapis.com/v1/${place}/jobs/${encodeURIComponent(gcpJobName(app, name))}`;

  /** Changes a scaling and waits until Cloud Run did it. */
  const scale = async (
    url: string,
    scaling: Record<string, unknown>,
    what: string,
    permission: string,
    more: Record<string, unknown> = {},
  ) => {
    const mask = [...Object.keys(scaling).map((name) => `scaling.${name}`), ...Object.keys(more)];
    const body = { scaling, ...more };
    let answer = await fetch("PATCH", `${url}?updateMask=${mask.join(",")}`, body);
    for (let poll = 0; ; poll++) {
      const operation = recordOf(answer.json);
      if (!good(answer)) throw refused(what, answer, permission);
      if (isRecord(operation.error)) {
        throw refused(what, { status: 200, text: String(operation.error.message ?? "") });
      }
      if (operation.done === true) return;
      if (typeof operation.name !== "string" || poll >= POLLS) {
        throw new GcpProviderError(
          "PROVIDER_ERROR",
          `${what}: it doesn't say that it is done.`,
          look,
        );
      }
      await sleep(POLL_MS);
      answer = await fetch("GET", `https://run.googleapis.com/v2/${operation.name}`);
    }
  };

  const poolOf = (name: string) =>
    read(tools, pool(name), `the worker ${name}`, "run.workerPools.get");

  /** The job's runs that are under way. */
  const underWay = async (name: string) => {
    const listed = await read(
      tools,
      `${job(name)}/executions`,
      `the runs of the job ${name}`,
      "run.executions.list",
    );
    const { executions } = listed ?? {};
    return (Array.isArray(executions) ? executions : [])
      .filter(isRecord)
      .filter(({ completionTime }) => completionTime === undefined);
  };

  return {
    underWay,
    service: () => read(tools, service, "the app's service", "run.services.get"),
    pool: poolOf,
    timer: (name: string) =>
      read(tools, timer(name), `the schedule of the job ${name}`, "cloudscheduler.jobs.get"),
    scaleService: (scaling: Record<string, unknown>, what: string) =>
      scale(service, scaling, what, "run.services.update"),
    scalePool: async (name: string, manualInstanceCount: number) => {
      const stops = manualInstanceCount === 0;
      const { [STOPPED_LABEL]: _before, ...labels } = recordOf((await poolOf(name))?.labels);
      await scale(
        pool(name),
        { scalingMode: "MANUAL", manualInstanceCount },
        `Cloud Run didn't ${stops ? "stop" : "start"} the worker ${name}`,
        "run.workerPools.update",
        { labels: { ...labels, ...(stops ? { [STOPPED_LABEL]: "true" } : {}) } },
      );
    },
    turn: async (name: string, action: "pause" | "resume") => {
      const answer = await fetch("POST", `${timer(name)}:${action}`, {});
      if (good(answer)) return;
      const what = `Cloud Scheduler didn't ${action} the schedule of the job ${name}`;
      throw refused(what, answer, `cloudscheduler.jobs.${action === "pause" ? "pause" : "enable"}`);
    },
    /** Cancels each run of the job, and waits until none is under way. */
    end: async (name: string) => {
      const told = new Set<string>();
      for (let poll = 0; ; poll++) {
        const run = await underWay(name);
        if (run.length === 0) return;
        if (poll >= POLLS) {
          throw new GcpProviderError(
            "PROVIDER_ERROR",
            `Cloud Run still runs the job ${name}, 5 minutes after OpsCrew cancelled it.`,
            look,
          );
        }
        for (const { name: execution } of run) {
          if (typeof execution !== "string" || told.has(execution)) continue;
          const url = `https://run.googleapis.com/v2/${execution}:cancel`;
          const answer = await fetch("POST", url, {});
          // It may have ended meanwhile, which the next look says.
          if (!good(answer) && answer.status !== 400 && answer.status !== 409) {
            throw refused(
              `Cloud Run didn't cancel a run of the job ${name}`,
              answer,
              "run.executions.cancel",
            );
          }
          told.add(execution);
        }
        await sleep(POLL_MS);
      }
    },
  };
}

const scalingOf = (found: Record<string, unknown>) => recordOf(found.scaling);
const instances = (scaling: Record<string, unknown>) => Number(scaling.manualInstanceCount ?? 0);
const isOff = (scaling: Record<string, unknown>) =>
  scaling.scalingMode === "MANUAL" && instances(scaling) === 0;

/** Whether a job's times count: also after a change of them that failed, as nothing says otherwise. */
const fires = (timer: Record<string, unknown> | undefined) =>
  timer !== undefined && !["PAUSED", "DISABLED"].includes(String(timer.state));

/** The connector's `stopApp`. */
export async function stopGcpApp(tools: Tools, input: StopInput): Promise<void> {
  if (input.computeKind === "compute-engine") {
    if (input.keepWeb === true) {
      throw new GcpProviderError(
        "INVALID_INPUT",
        "OpsCrew can't stop the workers on the app's server without the app: they stop with the server.",
      );
    }
    const server = serverOf(tools, input);
    if (!runs(await server.instance())) return;
    await input.note({ web: {} });
    return server.change("stop");
  }
  const run = cloudRunOf(tools, input);
  const { workers = [], jobs = [] } = input;
  const on = { workers: new Map<string, number>(), jobs: [] as string[] };
  const service = input.keepWeb === true ? undefined : await run.service();
  const web = service === undefined || isOff(scalingOf(service)) ? undefined : scalingOf(service);
  for (const name of workers) {
    const pool = await run.pool(name);
    if (pool === undefined) continue;
    const copies = instances(scalingOf(pool));
    // One that no deploy filled yet has no copy, and would get its first ones with the next deploy.
    const waits = input.keepWeb === true && recordOf(pool.labels)[STOPPED_LABEL] !== "true";
    if (copies > 0 || waits) on.workers.set(name, copies);
  }
  for (const name of jobs) {
    if (fires(await run.timer(name))) on.jobs.push(name);
  }
  if (web !== undefined || on.workers.size + on.jobs.length > 0) {
    await input.note({
      ...(web === undefined
        ? {}
        : {
            web: Object.fromEntries(
              SETTINGS.flatMap((name) => {
                const value = web[name];
                return typeof value === "string" || typeof value === "number"
                  ? [[name, value]]
                  : [];
              }),
            ),
          }),
      ...(on.workers.size === 0
        ? {}
        : {
            workers: Object.fromEntries(
              [...on.workers].map(([name, count]): [string, ManagedStoppedPart] => [
                name,
                count === 0 ? {} : { manualInstanceCount: count },
              ]),
            ),
          }),
      ...(on.jobs.length === 0 ? {} : { jobs: Object.fromEntries(on.jobs.map((n) => [n, {}])) }),
    });
  }
  for (const name of on.jobs) await run.turn(name, "pause");
  if (web !== undefined) {
    await run.scaleService(
      { scalingMode: "MANUAL", manualInstanceCount: 0 },
      "Cloud Run didn't stop the app",
    );
  }
  for (const name of on.workers.keys()) await run.scalePool(name, 0);
  // Also those of a stop that was cut off before.
  for (const name of jobs) await run.end(name);
  if ([...on.workers.values()].some((copies) => copies > 0)) await tools.sleep(GRACE_MS);
}

/** The connector's `startApp`. */
export async function startGcpApp(tools: Tools, input: StartInput): Promise<void> {
  const { web, workers = {}, jobs = {} } = input.stopped;
  if (input.computeKind === "compute-engine") {
    if (web === undefined) return;
    const server = serverOf(tools, input);
    if ((await server.instance())?.status === "RUNNING") return;
    return server.change("start");
  }
  const run = cloudRunOf(tools, input);
  const copies = (part: ManagedStoppedPart) =>
    Math.max(1, Number(part.manualInstanceCount ?? part.copies ?? 1));
  for (const [name, part] of Object.entries(workers)) await run.scalePool(name, copies(part));
  if (web !== undefined) {
    const byHand = web.scalingMode === "MANUAL";
    await run.scaleService(
      {
        scalingMode: byHand ? "MANUAL" : "AUTOMATIC",
        ...(byHand ? { manualInstanceCount: Number(web.manualInstanceCount ?? 1) } : {}),
        ...(web.minInstanceCount === undefined ? {} : { minInstanceCount: web.minInstanceCount }),
      },
      "Cloud Run didn't start the app again",
    );
  }
  // A job may call the app, so its times count again last.
  for (const name of Object.keys(jobs)) {
    if ((await run.timer(name))?.state !== "ENABLED") await run.turn(name, "resume");
  }
}

/** The connector's `appParts`. */
export async function gcpAppParts(
  tools: Tools,
  input: ManagedRunningApp,
): Promise<readonly ManagedAppPart[]> {
  if (input.computeKind === "compute-engine") {
    const found = await serverOf(tools, input).instance();
    const state = found === undefined ? "missing" : runs(found) ? "on" : "off";
    const { fingerprint } = recordOf(found?.metadata);
    return [{ kind: "web", name: "app", state, detail: String(fingerprint ?? "") }];
  }
  const run = cloudRunOf(tools, input);
  const service = await run.service();
  const revision = (found: Record<string, unknown> | undefined) =>
    String(found?.latestCreatedRevision ?? "");
  const parts: ManagedAppPart[] = [
    {
      kind: "web",
      name: "app",
      state: service === undefined ? "missing" : isOff(scalingOf(service)) ? "off" : "on",
      detail: revision(service),
    },
  ];
  for (const name of input.workers ?? []) {
    const pool = await run.pool(name);
    const image = JSON.stringify(recordOf(pool?.template).containers ?? "");
    // One that no deploy filled yet has Google's sample and no copy: nothing that a start starts.
    const none = pool === undefined || image.includes(SAMPLES);
    const state = none ? "missing" : instances(scalingOf(pool)) === 0 ? "off" : "on";
    parts.push({ kind: "worker", name, state, detail: revision(pool) });
  }
  for (const name of input.jobs ?? []) {
    const timer = await run.timer(name);
    const state = timer === undefined ? "missing" : fires(timer) ? "on" : "off";
    const left = state === "off" && (await run.underWay(name)).length > 0;
    parts.push({
      kind: "job",
      name,
      state,
      detail: String(timer?.schedule ?? ""),
      // As a stop that was cut off leaves it.
      ...(left ? { left: "a run of it is still under way" } : {}),
    });
  }
  return parts;
}
