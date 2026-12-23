/**
 * The commands of a deployed app on AWS, Azure and Google Cloud (issue #531), each from its own
 * entry point: what it reads or changes there, and the plain refusal of what OpsCrew doesn't do.
 * `opscrew drift` has its own file (`drift/cloud.test.ts`).
 */
import type { ManagedCloudProviderId } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { type LogOptions, readLogs } from "./logs";
import { imageStatusLines } from "./shared/phase-status";
import { componentStatusReport, tlsStatusReport } from "./status";
import { CLOUD_FACTS, MANAGED_CLOUDS, managedCloudProject } from "./testing";

/** Each cloud's output that holds the app's address. */
const ADDRESS: Record<ManagedCloudProviderId, string> = {
  aws: "app_endpoint",
  azure: "app_fqdn",
  gcp: "alb_ip",
};

/** The log store each cloud's lines come from. */
const STORE: Record<ManagedCloudProviderId, { group: string; label: string }> = {
  aws: { group: "/opscrew/shop-api/prod/app", label: "CloudWatch Logs" },
  azure: { group: "workspace-1", label: "Azure Log Analytics" },
  gcp: { group: "opscrew-shop-api-prod", label: "Google Cloud Logging" },
};

const methods = (calls: readonly { method: string }[]) => calls.map((call) => call.method);

describe.each(MANAGED_CLOUDS)("opscrew status on %s", (id) => {
  const { compute, name } = CLOUD_FACTS[id];

  it("shows the compute, the address and the services, and nothing of a server", async () => {
    const { deps, plan, services, cloud } = await managedCloudProject(id, {
      outputs: { [ADDRESS[id]]: "app.example.net" },
    });
    const report = await componentStatusReport(deps, plan, { services });
    const text = report.lines.join("\n");
    expect(text).toContain(compute);
    expect(text).toContain(": healthy");
    expect(text).toContain("App address: app.example.net");
    expect(text).toContain("Service postgres");
    expect(report.cloud?.compute.kind).toBe(compute);
    expect(methods(cloud.calls)).toEqual(["readStatus"]);
    expect(text).not.toMatch(/server|SSH|Docker/i);
    expect(imageStatusLines(plan)).toEqual([]);
    expect((await tlsStatusReport(deps, plan)).lines.join("\n")).not.toContain("Proxy:");
  });

  it("says what to do before anything is deployed, and reads nothing", async () => {
    const { deps, plan, cloud } = await managedCloudProject(id, { deployed: false });
    const report = await componentStatusReport(deps, plan);
    expect(report.lines[0]).toContain(`${name}: this computer holds no state`);
    expect(report.lines[0]).toContain("`opscrew provision`");
    expect(cloud.calls).toEqual([]);
  });

  it("shows why the cloud could not be read instead of failing", async () => {
    const { deps, plan, services } = await managedCloudProject(id, {
      cloud: {
        readStatus: async () => {
          throw Object.assign(new Error("The token expired."), {
            code: "CREDENTIALS_INVALID",
            hint: "Sign in again.",
          });
        },
      },
    });
    const report = await componentStatusReport(deps, plan, { services });
    expect(report.lines).toContain(
      `OpsCrew could not read the app on ${name}. The token expired. Sign in again.`,
    );
  });
});

describe("opscrew status on an AWS compute whose state isn't read", () => {
  it("doesn't call it healthy", async () => {
    const { deps, plan, services, cloud } = await managedCloudProject("aws", {
      setFlags: ["compute.service=lambda-web"],
    });
    expect(plan.target).toMatchObject({ compute: "lambda-web" });
    const report = await componentStatusReport(deps, plan, { services });
    expect(report.cloud).toBeUndefined();
    expect(report.lines[0]).toContain("`opscrew verify` checks that the app answers");
    expect(report.lines.join("\n")).not.toContain("healthy");
    expect(methods(cloud.calls)).toEqual(["verifyCredentials"]);
  });
});

async function lines(read: Awaited<ReturnType<typeof readLogs>>): Promise<string[]> {
  const all: string[] = [];
  for await (const line of read) all.push(`${line.time} ${line.text}`);
  return all;
}

describe.each(MANAGED_CLOUDS)("opscrew logs on %s", (id) => {
  const { name } = CLOUD_FACTS[id];
  const { group, label } = STORE[id];

  it("reads the cloud's log store, oldest first, from --since", async () => {
    const { deps, plan, services, cloud } = await managedCloudProject(id, {
      outputs: { log_analytics_workspace_id: "workspace-1" },
      cloud: {
        readLogs: async () => [
          { timestamp: "2026-10-11T11:59:00.000Z", stream: "app", message: "newer" },
          { timestamp: "2026-10-11T11:58:00.000Z", stream: "app", message: "older" },
        ],
      },
    });
    const read = await readLogs(deps, plan, { since: "15m", tail: 50, services });
    expect(read.first).toBe(`${label} (${group}): 2 lines`);
    expect(await lines(read)).toEqual([
      "2026-10-11T11:58:00.000Z older",
      "2026-10-11T11:59:00.000Z newer",
    ]);
    expect(cloud.calls).toEqual([
      {
        method: "readLogs",
        input: expect.objectContaining({
          logGroup: group,
          limit: 50,
          since: new Date("2026-10-11T11:45:00.000Z"),
        }),
      },
    ]);
  });

  it.each([
    ["--follow", { follow: true }],
    ["--service", { service: "worker" }],
    ["--failed", { failed: true }],
  ] satisfies [string, LogOptions][])("refuses %s plainly", async (option, flags) => {
    const { deps, plan, cloud } = await managedCloudProject(id);
    await expect(readLogs(deps, plan, flags)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining(`on ${name}.`),
      hint: expect.stringContaining(`without ${option}`),
    });
    expect(cloud.calls).toEqual([]);
  });
});

describe("opscrew logs on AWS's other computes", () => {
  it("reads Lambda's own log group", async () => {
    const { deps, plan, cloud } = await managedCloudProject("aws", {
      setFlags: ["compute.service=lambda-web"],
    });
    await readLogs(deps, plan);
    expect(cloud.calls[0]?.input).toMatchObject({ logGroup: "/aws/lambda/opscrew-shop-api-prod" });
  });

  it("names Lightsail's own place", async () => {
    const { deps, plan, cloud } = await managedCloudProject("aws", {
      setFlags: ["compute.service=lightsail-containers"],
    });
    await expect(readLogs(deps, plan)).rejects.toMatchObject({
      hint: expect.stringContaining("aws lightsail get-container-log"),
    });
    expect(cloud.calls).toEqual([]);
  });
});
