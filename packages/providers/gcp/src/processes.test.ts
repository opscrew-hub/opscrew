/** Workers and scheduled jobs on Cloud Run (feature 110, T11002). */
import type { ManagedCloudJob, ManagedCloudWorker } from "@opscrew/contracts";
import type { ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  applyGcpOverrides,
  createGcpConnector,
  designGcpTarget,
  renderGcpDeployWorkflow,
  renderGcpHcl,
} from "./index";
import { gcpJobName, gcpWorkerPoolName } from "./processes";
import { gcpContainerSize } from "./sizes";

const { target } = designGcpTarget({
  facts: { services: [] } as unknown as ProjectFacts,
  requirements: { region: "eu-central", dnsProvider: "none" } as unknown as Requirements,
  preset: "balanced",
});
const worker: ManagedCloudWorker = {
  name: "mailer",
  command: "node m.js",
  start: ["node", "m.js"],
  count: 1,
  single: false,
  memoryMb: 512,
};
const job: ManagedCloudJob = {
  name: "tick",
  schedule: "0 * * * *",
  start: ["node", "t.js"],
  memoryMb: 512,
  timeoutSeconds: 3600,
  callsApp: true,
};
const app = { appName: "shop", environment: "prod" };
interface Beside {
  workers?: ManagedCloudWorker[];
  jobs?: ManagedCloudJob[];
}
const workflow = (beside: Beside) =>
  renderGcpDeployWorkflow({
    ...app,
    branch: "main",
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    target,
    secretNames: ["MAIL_KEY"],
    ...beside,
  }).content;
const infrastructure = (beside: Beside) =>
  renderGcpHcl({ ...app, target, github: { owner: "acme", repo: "shop" }, ...beside });

describe("an app's workers and jobs on Cloud Run", () => {
  it("have names that Google takes, each its own", () => {
    const long = "a-very-long-name-of-a-worker-that-goes-on";
    const names = [long, `${long}-too`, "mailer", "end-"].flatMap((name) => [
      gcpWorkerPoolName(app, name),
      gcpJobName(app, name),
      gcpWorkerPoolName({ ...app, environment: "staging" }, name),
    ]);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[a-z][a-z0-9-]{0,47}[a-z0-9]$/);
  });

  it("change nothing for an app that has none", () => {
    expect(infrastructure({ workers: [], jobs: [] })).toEqual(infrastructure({}));
    expect(workflow({ workers: [], jobs: [] })).toBe(workflow({}));
    const others = infrastructure({ workers: [worker], jobs: [job] });
    // The jobs' schedules read whether the app is stopped.
    const variable = /\nvariable "stopped" \{\n[^}]+\}\n/;
    const rest = others
      .filter(({ path }) => path !== "processes.tf")
      .map((file) => ({ ...file, content: file.content.replace(variable, "") }));
    expect(rest).toEqual(infrastructure({}));
    expect(others.some(({ content }) => variable.test(content))).toBe(true);
  });

  it("have only what the app has of the two", () => {
    const tf = (beside: Beside) =>
      infrastructure(beside).find(({ path }) => path === "processes.tf")?.content ?? "";
    expect(tf({ workers: [worker] })).not.toMatch(/_job|scheduler/);
    expect(tf({ jobs: [job] })).not.toContain("worker_pool");
    expect(workflow({ workers: [worker] })).toContain("- name: Give the workers the image");
    expect(workflow({ jobs: [job] })).toContain("- name: Give the scheduled jobs the image");
  });

  it("get the CPUs that Cloud Run needs for their memory, and at most 32 GB", () => {
    const cpus = [256, 4096, 4097, 8193, 16_385, 24_577].map((mb) => gcpContainerSize(mb)?.cpu);
    expect(cpus).toEqual([1, 1, 2, 4, 6, 8]);
    expect(gcpContainerSize(256)?.memoryMb).toBe(512);
    for (const beside of [
      { workers: [{ ...worker, memoryMb: 32_769 }] },
      { jobs: [{ ...job, memoryMb: 32_769 }] },
    ]) {
      expect(() => workflow(beside)).toThrow(/gets 32769 MB .*at most 32768 MB/);
    }
  });

  it("count in the price: each copy all month, the jobs' runs and their schedules", () => {
    const price = (...setFlags: string[]) =>
      applyGcpOverrides(target, setFlags).target.components.compute?.monthlyCostUsd ?? 0;
    const alone = price();
    // A CPU and half a GB. Every price has what the region costs above the list's.
    const copy = price("compute.workerMemoryMb=256") - alone;
    expect(copy).toBeCloseTo(33.67, 1);
    expect(price("compute.workerMemoryMb=256,512") - alone).toBeCloseTo(2 * copy, 1);
    expect(price("compute.jobCpuSeconds=1000000") - alone).toBeCloseTo(19.44, 1);
    expect(price("compute.jobGbSeconds=1000000") - alone).toBeCloseTo(2.16, 1);
    expect(price("compute.scheduledJobs=10") - alone).toBeCloseTo(1.08, 1);
  });
});

/** A Google Cloud that has `there`, by the end of the address; `asked` gets each request's body. */
function connectorOf(
  there: Record<string, unknown>,
  asked: string[] = [],
  answer?: (url: string) => Response,
) {
  return createGcpConnector({
    fetch: async (input, init) => {
      const path = String(input).split("?")[0] ?? "";
      asked.push(String(init?.body ?? ""));
      if (answer !== undefined) return answer(path);
      const [, body] = Object.entries(there).find(([end]) => path.endsWith(end)) ?? [];
      return new Response(JSON.stringify(body ?? {}), { status: body === undefined ? 404 : 200 });
    },
    env: { GOOGLE_CLOUD_PROJECT: "acme-1", GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic" },
    redactor: {
      addLiteral: () => undefined,
      redact: (text) => text,
      redactDeep: <T>(value: T): T => value,
    },
  });
}
const at = { ...app, region: "europe-west1", computeKind: "cloud-run" };
const WEB = "/services/opscrew-shop-prod";
const MAILER = `/workerPools/${gcpWorkerPoolName(app, "mailer")}`;
const works = (manualInstanceCount?: number, env: object[] = []) => ({
  terminalCondition: { state: "CONDITION_SUCCEEDED" },
  scaling: { manualInstanceCount },
  template: { containers: [{ env }] },
});

describe("the status and logs of an app with workers and jobs on Cloud Run", () => {
  it("names each, with its copies or its last run", async () => {
    const jobAt = (name: string) => `/locations/europe-west1/jobs/${gcpJobName(app, name)}`;
    const connector = createGcpConnector({
      fetch: async (input) => {
        const url = String(input);
        const last = { completionStatus: "EXECUTION_FAILED", createTime: "2026-12-24T03:00:00Z" };
        const body = url.includes(WEB)
          ? works()
          : url.includes(MAILER)
            ? works(2)
            : url.startsWith("https://cloudscheduler.googleapis.com/")
              ? { schedule: "0 3 * * *", state: "ENABLED" }
              : url.endsWith(jobAt("report"))
                ? { latestCreatedExecution: last }
                : {};
        return new Response(JSON.stringify(body), { status: 200 });
      },
      env: { GOOGLE_CLOUD_PROJECT: "acme-1", GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic" },
      redactor: {
        addLiteral: () => undefined,
        redact: (text) => text,
        redactDeep: <T>(value: T): T => value,
      },
    });
    const status = await connector.readStatus({
      ...at,
      workers: ["mailer"],
      jobs: ["report", "tick"],
    });
    // A job that failed once is said, and the app still works.
    expect(status.healthy).toBe(true);
    const service = "cloud-run-job";
    expect(status.services).toEqual([
      {
        ...{ name: "mailer", service: "cloud-run-worker-pool", status: "Ready" },
        detail: "2 copies; opscrew logs shows whether they keep running",
      },
      {
        ...{ name: "report", service, status: "last run Failed" },
        detail: "0 3 * * * UTC, started 2026-12-24T03:00:00Z",
      },
      { name: "tick", service, status: "not run yet", detail: "0 3 * * * UTC" },
    ]);
  });

  it("says when a job's schedule can't be read, or may not start it", async () => {
    const detail = async (timer: object, status = 200) => {
      const connector = connectorOf({}, [], (url) =>
        url.startsWith("https://cloudscheduler.googleapis.com/")
          ? new Response(JSON.stringify(timer), { status })
          : new Response(JSON.stringify(url.endsWith(WEB) ? works() : {}), { status: 200 }),
      );
      const { services } = await connector.readStatus({ ...at, jobs: ["tick"] });
      return services[0]?.detail ?? services[0]?.status;
    };
    const schedule = "0 3 * * *";
    expect(await detail({ schedule, state: "ENABLED" })).toBe("0 3 * * * UTC");
    expect(await detail({ schedule, state: "DISABLED" })).toMatch(
      /UTC, Google Cloud turned .* off/,
    );
    expect(await detail({ schedule, state: "UPDATE_FAILED" })).toContain("opscrew provision");
    expect(await detail({}, 403)).toBe("its schedule couldn't be read (HTTP 403)");
    expect(await detail({}, 404)).toBe("has no schedule");
  });

  it("isn't healthy without one of its workers, or with one that is stopped", async () => {
    const read = (there: Record<string, unknown>) =>
      connectorOf({ [WEB]: works(), ...there }).readStatus({ ...at, workers: ["mailer"] });
    for (const [there, status] of [
      [{}, "MISSING"],
      [{ [MAILER]: works() }, "Stopped"],
    ] as const) {
      const answer = await read(there);
      expect(answer.healthy).toBe(false);
      expect(answer.services.map((one) => one.status)).toEqual([status]);
    }
  });

  it("shows their lines with the name each has in the plan", async () => {
    const asked: string[] = [];
    const entry = (type: string, labels: object, textPayload: string) => ({
      ...{ resource: { type, labels }, textPayload, logName: "web" },
      timestamp: "2026-12-24T03:00:00Z",
    });
    const pool = gcpWorkerPoolName(app, "mailer");
    const connector = connectorOf(
      {
        "entries:list": {
          entries: [
            entry("cloud_run_revision", { service_name: "opscrew-shop-prod" }, "a"),
            entry("cloud_run_worker_pool", { worker_pool_name: pool }, "b"),
            entry("cloud_run_workerpool", { workerpool_name: pool }, "d"),
            entry("cloud_run_job", { job_name: gcpJobName(app, "tick") }, "c"),
          ],
        },
      },
      asked,
    );
    const input = { ...at, logGroup: "opscrew-shop-prod" };
    const lines = await connector.readLogs({
      ...input,
      beside: { ...app, workers: ["mailer"], jobs: ["tick"] },
    });
    expect(lines.map(({ stream, message }) => `${stream} ${message}`).sort()).toEqual([
      "mailer b",
      "mailer d",
      "tick c",
      "web a",
    ]);
    expect(asked[0]).toContain(pool);
    await connector.readLogs(input);
    expect(asked[1]).not.toContain("worker_pool");
  });
});

it("finds a setting that only a worker has, before a deploy takes it away", async () => {
  const connector = connectorOf({
    [WEB]: works(1, [{ name: "BOTH", value: "web" }]),
    [MAILER]: works(1, [
      { name: "BOTH", value: "worker" },
      { name: "ITS_OWN", value: "by-hand" },
      { name: "OPSCREW_DEPLOY", value: "77-1" },
    ]),
  });
  const input = { ...at, settings: {}, former: {} };
  const names = async (workers?: string[]) =>
    (await connector.runningVariables?.({ ...input, ...(workers && { workers }) }))?.map(
      ({ name }) => name,
    );
  expect(await names()).toEqual(["BOTH"]);
  expect(await names(["mailer"])).toEqual(["BOTH", "ITS_OWN"]);
});
