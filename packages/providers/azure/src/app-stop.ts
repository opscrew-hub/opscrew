/**
 * Stops the app on Azure and starts it again (features 104 and 110), with no change of the
 * infrastructure and no new revision. On Container Apps the app and each worker have a stop of their
 * own; a job's schedule is suspended before them and resumed after them, and a run that is under way
 * ends. An App Service has a stop of its own too. A server stops with everything on it, and Azure
 * gives its processors back, so they cost nothing; its disk and its address stay.
 * https://learn.microsoft.com/rest/api/resource-manager/containerapps/container-apps/stop
 * https://learn.microsoft.com/rest/api/resource-manager/containerapps/jobs/suspend
 * https://learn.microsoft.com/rest/api/appservice/web-apps/stop
 * https://learn.microsoft.com/rest/api/compute/virtual-machines/deallocate
 */
import type { ManagedAppPart, ManagedCloudConnector, ManagedRunningApp } from "@opscrew/contracts";
import {
  AzureProviderError,
  azureAppResourceName,
  azureJobName,
  azureResourceGroupName,
  azureWorkerName,
} from "./connector";

/** The first version of Container Apps whose answer says whether an app runs. */
export const APPS_VERSION = "2025-01-01";
/** The first one that suspends a job. */
export const JOBS_VERSION = "2026-07-01";
/** An Azure server that is off, and whose processors Azure keeps for it. */
export const SHUT_DOWN = "PowerState/stopped";
const POLL_MS = 3_000;
const POLLS = 100;

/** What a stop that was cut off can leave of a job whose schedule is off. */
const RUN_LEFT = "a run of it is still under way";

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  readonly text: string;
  readonly headers: Headers;
}

interface Tools {
  readonly arm: (method: "GET" | "POST", path: string) => Promise<Answer>;
  readonly refused: (what: string, answer: Answer, group: string) => Error;
  /** Waits for a change that Azure goes on with after its answer. */
  readonly finished: (started: Answer, what: string) => Promise<unknown>;
  /** The name of the app's App Service, which has a part of the subscription's in it. */
  readonly webApp: (app: ManagedRunningApp) => string;
  readonly sleep: (ms: number) => Promise<void>;
}

type StopInput = Parameters<NonNullable<ManagedCloudConnector["stopApp"]>>[0];
type StartInput = Parameters<NonNullable<ManagedCloudConnector["startApp"]>>[0];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown) => (isRecord(value) ? value : {});
const records = (value: unknown) => (Array.isArray(value) ? value : []).filter(isRecord);

const good = ({ status }: Answer) => status >= 200 && status < 300;

/** What one kind of resource is called when it is stopped, and how to ask for that. */
interface Resource {
  readonly path: string;
  readonly version: string;
  /** In a message: "the worker mailer". */
  readonly what: string;
  /** Where the answer to `GET` has the state. */
  readonly view?: string;
  readonly state: (found: Record<string, unknown>) => unknown;
  readonly stopped: string;
  /** Another state in which it doesn't run, and what a stop still ends then. */
  readonly half?: { readonly state: string; readonly left: string };
  /** Its state after a start, where a start that Azure took may not be over yet. */
  readonly runs?: string;
  readonly actions: { readonly stop: string; readonly start: string };
  /** What changes with a deploy. */
  readonly detail: (found: Record<string, unknown>) => unknown;
}

interface Part {
  readonly kind: ManagedAppPart["kind"];
  readonly name: string;
  readonly resource: Resource;
}

const properties = (found: Record<string, unknown>) => recordOf(found.properties);
const STOP = { stop: "stop", start: "start" } as const;

/** The parts of the app that Azure stops one by one: on a server and an App Service, one. */
function partsOf({ webApp }: Tools, app: ManagedRunningApp): Part[] {
  const web = (resource: Omit<Resource, "what">): Part => ({
    kind: "web",
    name: "app",
    resource: { ...resource, what: "the app" },
  });
  const own = azureAppResourceName(app.appName, app.environment);
  if (app.computeKind === "app-service") {
    return [
      web({
        path: `Microsoft.Web/sites/${encodeURIComponent(webApp(app))}`,
        version: "2023-12-01",
        state: (found) => properties(found).state,
        stopped: "Stopped",
        runs: "Running",
        actions: STOP,
        detail: (found) => recordOf(properties(found).siteConfig).linuxFxVersion,
      }),
    ];
  }
  if (app.computeKind === "vm-compose") {
    return [
      web({
        path: `Microsoft.Compute/virtualMachines/${encodeURIComponent(own)}`,
        version: "2024-03-01",
        view: "/instanceView",
        state: ({ statuses }) =>
          records(statuses)
            .map(({ code }) => String(code))
            .find((code) => code.startsWith("PowerState/")),
        stopped: "PowerState/deallocated",
        // `shutdown` on the server itself: a stop still gives its processors back.
        half: {
          state: SHUT_DOWN,
          left: "it was shut down from inside, so Azure bills the server as if it ran",
        },
        runs: "PowerState/running",
        actions: { stop: "deallocate", start: "start" },
        detail: () => "",
      }),
    ];
  }
  if (app.computeKind !== "container-apps") {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `OpsCrew can't stop or start an app on ${app.computeKind ?? "an unknown compute"} at Azure.`,
    );
  }
  const containerApp = (name: string) => ({
    path: `Microsoft.App/containerApps/${encodeURIComponent(name)}`,
    version: APPS_VERSION,
    state: (found: Record<string, unknown>) => properties(found).runningStatus,
    stopped: "Stopped",
    actions: STOP,
    detail: (found: Record<string, unknown>) => properties(found).latestRevisionName,
  });
  return [
    web(containerApp(own)),
    ...(app.workers ?? []).map((name) => ({
      kind: "worker" as const,
      name,
      resource: { ...containerApp(azureWorkerName(name)), what: `the worker ${name}` },
    })),
    ...(app.jobs ?? []).map((name) => ({
      kind: "job" as const,
      name,
      resource: {
        path: `Microsoft.App/jobs/${encodeURIComponent(azureJobName(name))}`,
        version: JOBS_VERSION,
        what: `the schedule of the job ${name}`,
        state: (found: Record<string, unknown>) => properties(found).runningState,
        stopped: "Suspended",
        runs: "Ready",
        actions: { stop: "suspend", start: "resume" },
        detail: (found: Record<string, unknown>) => {
          const { configuration, template } = properties(found);
          const [container] = records(recordOf(template).containers);
          const { cronExpression } = recordOf(recordOf(configuration).scheduleTriggerConfig);
          return [cronExpression, container?.image].join(" ");
        },
      },
    })),
  ];
}

function callsOf({ arm, refused, finished, sleep }: Tools, app: ManagedRunningApp) {
  const group = azureResourceGroupName(app.appName, app.environment);
  const ask = (method: "GET" | "POST", { path, version }: Resource, action = "") =>
    arm(
      method,
      `/subscriptions/{subscriptionId}/resourceGroups/${encodeURIComponent(group)}/providers/${path}${action}?api-version=${version}`,
    );
  /** What Azure says of it; `undefined` without it. */
  const read = async (resource: Resource) => {
    const answer = await ask("GET", resource, resource.view);
    if (answer.status === 404) return undefined;
    if (!good(answer)) throw refused(`Azure didn't show ${resource.what}`, answer, group);
    const found = recordOf(answer.json);
    const state = resource.state(found);
    return {
      state: typeof state === "string" ? state : "unknown",
      detail: String(resource.detail(found) ?? ""),
    };
  };
  const change = async (resource: Resource, action: string, what: string) => {
    const answer = await ask("POST", resource, `/${action}`);
    if (!good(answer)) throw refused(what, answer, group);
    return answer;
  };
  const until = async (
    resource: Resource,
    what: string,
    done: (state: string | undefined) => boolean,
  ) => {
    for (let poll = 0; ; poll++) {
      const now = (await read(resource))?.state;
      if (done(now)) return;
      if (poll >= POLLS) {
        throw new AzureProviderError(
          "PROVIDER_ERROR",
          `${what}: its status is still ${now ?? "missing"}.`,
          { hint: "Look at it in the Azure portal, then run the command again." },
        );
      }
      await sleep(POLL_MS);
    }
  };
  /** Whether a run of the job is under way. */
  const underWay = async ({ name, resource }: Part) => {
    const answer = await ask("GET", resource, "/executions");
    if (answer.status === 404) return false;
    if (!good(answer)) {
      throw refused(`Azure didn't show the runs of the job ${name}`, answer, group);
    }
    return records(recordOf(answer.json).value).some(({ properties: run }) =>
      ["Running", "Processing"].includes(String(recordOf(run).status)),
    );
  };
  return {
    read,
    stop: async (resource: Resource) => {
      const what = `Azure didn't stop ${resource.what}`;
      const started = await change(resource, resource.actions.stop, what);
      await finished(started, `the stop of ${resource.what}`);
      await until(resource, what, (now) => now === undefined || now === resource.stopped);
    },
    start: async (resource: Resource) => {
      const now = (await read(resource))?.state;
      if (now === (resource.runs ?? "Running")) return;
      const what = `Azure didn't start ${resource.what} again`;
      const started = await change(resource, resource.actions.start, what);
      await finished(started, `the start of ${resource.what}`);
      const { runs } = resource;
      if (runs !== undefined) await until(resource, what, (state) => state === runs);
    },
    underWay,
    /** Ends each run of a job that is under way, and waits until none is. */
    endRuns: async (part: Part) => {
      const { name, resource } = part;
      if (!(await underWay(part))) return;
      const what = `Azure didn't end the run of the job ${name}`;
      await finished(await change(resource, "stop", what), `the end of the job ${name}'s run`);
      for (let poll = 0; await underWay(part); poll++) {
        if (poll >= POLLS) {
          throw new AzureProviderError("PROVIDER_ERROR", `${what}: it still runs.`, {
            hint: "Look at the job in the Azure portal, then run the command again.",
          });
        }
        await sleep(POLL_MS);
      }
    },
  };
}

const KEYS = { worker: "workers", job: "jobs" } as const;

/** The connector's `stopApp`. */
export async function stopAzureApp(tools: Tools, input: StopInput): Promise<void> {
  const calls = callsOf(tools, input);
  if (input.keepWeb === true && input.computeKind === "vm-compose") {
    throw new AzureProviderError(
      "INVALID_INPUT",
      "OpsCrew can't stop the workers on the app's server without the app: they stop with the server.",
    );
  }
  const parts = partsOf(tools, input).filter(
    ({ kind }) => kind !== "web" || input.keepWeb !== true,
  );
  const on: (Part & { state: string })[] = [];
  for (const part of parts) {
    const found = await calls.read(part.resource);
    if (found !== undefined && found.state !== part.resource.stopped) {
      on.push({ ...part, state: found.state });
    }
  }
  if (on.length > 0) {
    const web = on.find(({ kind }) => kind === "web");
    const beside = (wanted: keyof typeof KEYS) => {
      const of = on.filter(({ kind }) => kind === wanted);
      return of.length === 0
        ? {}
        : { [KEYS[wanted]]: Object.fromEntries(of.map(({ name }) => [name, {}])) };
    };
    await input.note({
      ...(web === undefined ? {} : { web: { runningStatus: web.state } }),
      ...beside("worker"),
      ...beside("job"),
    });
  }
  // The jobs' times first: a run may call the app.
  const jobsFirst = [...on].sort((a, b) => Number(b.kind === "job") - Number(a.kind === "job"));
  for (const { resource } of jobsFirst) await calls.stop(resource);
  // Also those of a stop that was cut off before.
  for (const part of parts) if (part.kind === "job") await calls.endRuns(part);
}

/** The connector's `startApp`. */
export async function startAzureApp(tools: Tools, input: StartInput): Promise<void> {
  const { web, workers = {}, jobs = {} } = input.stopped;
  const calls = callsOf(tools, input);
  const parts = partsOf(tools, {
    ...input,
    workers: Object.keys(workers),
    jobs: Object.keys(jobs),
  });
  for (const { kind, resource } of parts) {
    if (kind !== "web" || web !== undefined) await calls.start(resource);
  }
}

/** The connector's `appParts`. */
export async function azureAppParts(
  tools: Tools,
  input: ManagedRunningApp,
): Promise<readonly ManagedAppPart[]> {
  const calls = callsOf(tools, input);
  const parts: ManagedAppPart[] = [];
  for (const part of partsOf(tools, input)) {
    const { kind, name, resource } = part;
    const found = await calls.read(resource);
    const half = found !== undefined && found.state === resource.half?.state;
    const off = half || found?.state === resource.stopped;
    const state = found === undefined ? "missing" : off ? "off" : "on";
    const left = half
      ? resource.half?.left
      : off && kind === "job" && (await calls.underWay(part))
        ? RUN_LEFT
        : undefined;
    parts.push({
      kind,
      name,
      state,
      detail: found?.detail ?? "",
      ...(left === undefined ? {} : { left }),
    });
  }
  return parts;
}
