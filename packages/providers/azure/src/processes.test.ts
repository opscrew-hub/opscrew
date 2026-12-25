/** Workers and scheduled jobs on Azure Container Apps (feature 110, T11003). */
import type { ManagedCloudJob, ManagedCloudRelease, ManagedCloudWorker } from "@opscrew/contracts";
import type { ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { RELEASE } from "./__fixtures__/release";
import {
  AZURE_MANAGED_PROVIDER,
  applyAzureOverrides,
  azureJobName,
  azureWorkerName,
  createAzureConnector,
  designAzureTarget,
} from "./index";

const { target } = designAzureTarget({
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
const workflow = (beside: Beside, more: { release?: ManagedCloudRelease } = {}) =>
  AZURE_MANAGED_PROVIDER.renderWorkflow?.({
    ...app,
    branch: "main",
    target,
    containerPort: 8080,
    secretNames: ["MAIL_KEY"],
    ...beside,
    ...more,
  }).content ?? "";
const infrastructure = (beside: Beside) =>
  AZURE_MANAGED_PROVIDER.renderHcl?.({
    ...app,
    target,
    githubRepo: "acme/shop",
    containerPort: 8080,
    ...beside,
  }) ?? [];

describe("an app's workers and jobs on Container Apps", () => {
  it("have names that Azure takes, each its own", () => {
    expect(azureWorkerName("mailer")).toBe("worker-mailer");
    expect(azureJobName("mailer")).toBe("job-mailer");
    const long = "a-very-long-name-of-a-worker-that-goes-on";
    const names = [long, `${long}-too`, "two--hyphens", "two-hyphens", "end-"].map(azureWorkerName);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^(?!.*--)[a-z][a-z0-9-]{0,30}[a-z0-9]$/);
  });

  it("change nothing for an app that has none", () => {
    expect(infrastructure({ workers: [], jobs: [] })).toEqual(infrastructure({}));
    expect(workflow({ workers: [], jobs: [] })).toBe(workflow({}));
    const paths = (beside: Beside) => infrastructure(beside).map(({ path }) => path);
    const others = paths({ workers: [worker], jobs: [job] }).filter(
      (one) => one !== "processes.tf",
    );
    expect(others).toEqual(paths({}));
  });

  it("have only what the app has of the two", () => {
    const tf = (beside: Beside) =>
      infrastructure(beside).find(({ path }) => path === "processes.tf")?.content ?? "";
    expect(tf({ workers: [worker] })).not.toMatch(/_job|scheduled/);
    expect(tf({ jobs: [job] })).not.toContain("local.workers");
    expect(workflow({ workers: [worker] })).toContain("- name: Give the workers the image");
    expect(workflow({ jobs: [job] })).toContain("- name: Give the scheduled jobs the image");
  });

  it("get the app's settings by name, and no value of a secret", () => {
    const text = workflow({ workers: [worker], jobs: [job] });
    const [, secrets = ""] = /^ +SECRETS: (.+)$/m.exec(text) ?? [];
    expect(JSON.parse(JSON.parse(secrets))).toEqual([{ name: "mail-key", vault: "MAIL-KEY" }]);
    // The step that puts the web process back when a worker fails comes with them.
    expect(text.indexOf("Put the workers and jobs before it back")).toBeGreaterThan(
      text.indexOf("Give the workers and the scheduled jobs"),
    );
    // It comes first: the app's new version runs by then, and a worker may be stopped.
    expect(text.indexOf("Put the version before it back")).toBeGreaterThan(
      text.indexOf("Put the workers and jobs before it back"),
    );
  });

  it("are checked before the release command, which may change the database", () => {
    const text = workflow({ workers: [worker] }, { release: RELEASE });
    const at = [
      "Check that the workers",
      "Run the release command",
      "Deploy the image",
      "Give the",
    ];
    const places = at.map((name) => text.indexOf(`- name: ${name}`));
    expect(places[0]).toBeGreaterThan(0);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  it("go back after a fresh sign-in, also when only their own step failed", () => {
    const text = workflow({ workers: [worker] }, { release: RELEASE });
    const names = [...text.matchAll(/- name: (.*)/g)].map(([, name = ""]) => name);
    const deploy = names.findIndex((name) => name.startsWith("Give the workers"));
    expect(names.slice(deploy + 1)).toEqual([
      "Sign in to Azure again",
      "Put the workers and jobs before it back",
      "Put the version before it back",
    ]);
    expect(text).toContain("if: ${{ failure() && steps.deploy.outcome != 'skipped' }}");
    expect(names.filter((name) => name.startsWith("Run the release command"))).toHaveLength(1);
  });

  it("get at most 8 GB of memory", () => {
    for (const beside of [
      { workers: [{ ...worker, memoryMb: 8193 }] },
      { jobs: [{ ...job, memoryMb: 8193 }] },
    ]) {
      expect(() => workflow(beside)).toThrow(/gets 8193 MB .*at most 8192 MB.*compute=vm-compose/);
    }
    expect(workflow({ workers: [{ ...worker, memoryMb: 8192 }] })).toContain("8Gi");
  });

  it("count in the price: each copy all month, and the jobs' runs", () => {
    const price = (...setFlags: string[]) =>
      applyAzureOverrides(target, setFlags).target.components.compute?.monthlyCostUsd ?? 0;
    const alone = price();
    // A quarter of a CPU and half a GB. Every price has what the region costs above the list's.
    const copy = price("compute.workerMemoryMb=256") - alone;
    expect(copy).toBeCloseTo(13, 0);
    expect(price("compute.workerMemoryMb=256,1024") - alone).toBeCloseTo(3 * copy, 0);
    expect(price("compute.jobGbSeconds=1000000") - alone).toBeCloseTo(16, 0);
  });
});

/** An Azure that has `there`, by the end of the address. */
function connectorOf(there: Record<string, unknown>) {
  return createAzureConnector({
    fetch: async (input) => {
      const path = String(input).split("?")[0] ?? "";
      const [, body] = Object.entries(there).find(([end]) => path.endsWith(end)) ?? [];
      return new Response(JSON.stringify(body ?? {}), { status: body === undefined ? 404 : 200 });
    },
    env: {
      AZURE_SUBSCRIPTION_ID: "sub-1",
      AZURE_ACCESS_TOKEN: "arm",
      AZURE_KEY_VAULT_ACCESS_TOKEN: "vault",
      AZURE_KEY_VAULT_URL: "https://kv-shop.vault.azure.net",
    },
    redactor: {
      addLiteral: () => undefined,
      redact: (text) => text,
      redactDeep: <T>(value: T): T => value,
    },
  });
}
const at = { ...app, region: "westeurope", computeKind: "container-apps" };
const WEB = "/containerApps/opscrew-shop-prod";
const running = (env: object[] = []) => ({
  properties: {
    runningStatus: "Running",
    configuration: {},
    template: {
      scale: { minReplicas: 2 },
      containers: [{ name: "app", image: "shop.azurecr.io/shop:1", env }],
    },
  },
});
const cron = {
  properties: { configuration: { scheduleTriggerConfig: { cronExpression: "0 3 * * *" } } },
};

describe("the status of an app with workers and jobs on Container Apps", () => {
  it("names each, with its copies or its last run", async () => {
    const connector = connectorOf({
      [WEB]: running(),
      "/worker-mailer": running(),
      "/job-report": cron,
      "/job-report/executions": {
        value: [
          { properties: { status: "Succeeded", startTime: "2026-12-23T03:00:00Z" } },
          { properties: { status: "Failed", startTime: "2026-12-24T03:00:00Z" } },
        ],
      },
      "/job-tick": cron,
    });
    const status = await connector.readStatus({
      ...at,
      workers: ["mailer"],
      jobs: ["report", "tick"],
    });
    // A job that failed once is said, and the app still works.
    expect(status.healthy).toBe(true);
    expect(status.services).toEqual([
      { name: "mailer", service: "container-apps-worker", status: "Running", detail: "2 copies" },
      {
        name: "report",
        service: "container-apps-job",
        status: "last run Failed",
        detail: "0 3 * * * UTC, started 2026-12-24T03:00:00Z",
      },
      {
        name: "tick",
        service: "container-apps-job",
        status: "not run yet",
        detail: "0 3 * * * UTC",
      },
    ]);
  });

  it("isn't healthy without one of its workers", async () => {
    const status = await connectorOf({ [WEB]: running() }).readStatus({
      ...at,
      workers: ["mailer"],
      jobs: ["report"],
    });
    expect(status.healthy).toBe(false);
    expect(status.services.map((one) => one.status)).toEqual(["MISSING", "MISSING"]);
  });
});

it("finds a setting that only a worker has, before a deploy takes it away", async () => {
  const connector = connectorOf({
    [WEB]: running([{ name: "BOTH", value: "web" }]),
    "/worker-mailer": running([
      { name: "BOTH", value: "worker" },
      { name: "ITS_OWN", value: "by-hand" },
    ]),
    "/secrets": { value: [] },
  });
  const input = { ...at, settings: {}, former: {} };
  const names = async (workers?: string[]) =>
    (await connector.runningVariables?.({ ...input, ...(workers && { workers }) }))?.map(
      ({ name }) => name,
    );
  expect(await names()).toEqual(["BOTH"]);
  expect(await names(["mailer"])).toEqual(["BOTH", "ITS_OWN"]);
});
