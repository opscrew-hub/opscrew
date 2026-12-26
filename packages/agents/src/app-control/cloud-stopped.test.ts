/**
 * What `opscrew status`, `provision` and `drift` do with an app that `opscrew stop` stopped on AWS,
 * Azure or Google Cloud (feature 110, FR-11011).
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ManagedCloudConnector, ManagedCloudProviderId } from "@opscrew/contracts";
import { hashFile } from "@opscrew/iac-engine";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDrift } from "../drift";
import { cloudStatusReport } from "../status/cloud";
import {
  fakeStops,
  MANAGED_CLOUDS,
  managedCloudProject,
  provisionManagedCloud,
  type ScriptedApprovalHandler,
} from "../testing";

const COMPUTE: Record<ManagedCloudProviderId, string> = {
  aws: "aws_ecs_service.app",
  azure: "azurerm_container_app.app",
  gcp: "google_cloud_run_v2_service.app",
};

const withProcesses = (plan: DeployPlan) =>
  DeployPlanSchema.parse({
    ...plan,
    processes: {
      ...plan.processes,
      workers: [{ name: "mailer", command: "node m.js", source: "user" }],
      cron: [{ name: "report", schedule: "@daily", command: "node r.js" }],
    },
  });

type Parts = Parameters<typeof fakeStops>[0];
const OFF: Parts = { app: "off", mailer: "off", report: "off" };

/** The deployed app with `parts` at its cloud, and what the engine's plans were told of a stop. */
async function project(
  id: ManagedCloudProviderId,
  parts: Parts,
  answers: Partial<ManagedCloudConnector> = {},
) {
  const { cloud } = fakeStops(parts);
  const made = await managedCloudProject(id, {
    edit: withProcesses,
    cloud: { runningVariables: async () => [], ...cloud, ...answers },
  });
  const { deps, engine, plan } = made;
  engine.resources = [...engine.resources, COMPUTE[id]];
  const told: (string | undefined)[] = [];
  const { plan: planned } = engine;
  engine.plan = async (dir, file, options) => {
    const stopped = options?.env?.TF_VAR_stopped;
    told.push(stopped);
    const summary = await planned(dir, file, options);
    // Azure's code doesn't have it.
    const variables = id === "azure" ? {} : { stopped: { value: stopped === "true" } };
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `plan ${told.length}`);
    return {
      ...summary,
      planHash: await hashFile(file),
      planJson: { ...(summary.planJson as object), variables },
    };
  };
  const provision = (planOnly = false) =>
    provisionManagedCloud(id, deps, { plan, engine, planOnly, secrets: [] });
  const approval = () =>
    (deps.approvalHandler as ScriptedApprovalHandler).requests
      .filter(({ kind }) => kind === "iac-apply")
      .at(-1)?.details ?? "";
  return { ...made, told, parts, provision, approval };
}

const change = {
  address: "test.one",
  type: "test",
  name: "one",
  provider: "test",
  action: "create" as const,
};

describe.each(MANAGED_CLOUDS)("an app that is stopped on %s", (id) => {
  it("status says that it is stopped, or what of it is", async () => {
    const { deps, plan, engine, parts } = await project(id, { ...OFF });
    const stopped = await cloudStatusReport(deps, plan, engine);
    expect(stopped.stopped).toEqual({ servers: ["app"] });
    expect(stopped.lines[0]).toBe("The app: stopped. Start it with `opscrew start`.");
    expect(stopped.lines[1]).toContain("not a fault");

    parts.report = "on";
    const some = await cloudStatusReport(deps, plan, engine);
    expect(some.stopped).toBeUndefined();
    expect(some.lines[0]).toBe(
      "Not all of the app is on: the web process and the worker mailer are stopped. `opscrew start` starts what is off.",
    );

    Object.assign(parts, { app: "on", mailer: "on" });
    const on = await cloudStatusReport(deps, plan, engine);
    expect(on.lines.join("\n")).not.toContain("stopped");
  });

  it("status claims nothing when the cloud doesn't say", async () => {
    const { deps, plan, engine } = await project(id, OFF, {
      appParts: async () => {
        throw new Error("HTTP 503");
      },
    });
    const { stopped, lines, cloud } = await cloudStatusReport(deps, plan, engine);
    expect(stopped).toBeUndefined();
    expect(lines.join("\n")).not.toContain("stopped");
    expect(cloud).toBeDefined();
  });

  it("provision leaves it stopped, and its approval says so", async () => {
    const { engine, provision, told, approval, parts, deps } = await project(id, { ...OFF });
    engine.pending = [change];
    await provision();
    expect(told).toEqual([id === "azure" ? undefined : "true"]);
    expect(approval()).toContain(
      "The app is stopped, and stays stopped: `opscrew start` starts it.",
    );
    engine.pending = [];
    await provision();
    expect(deps.reporter.text()).toContain("stays stopped");

    Object.assign(parts, { app: "on", mailer: "on", report: "on" });
    engine.pending = [change];
    await provision();
    expect(told.at(-1)).toBeUndefined();
    expect(approval()).not.toContain("stopped");
  });

  it.skipIf(id === "azure")(
    "provision doesn't apply a plan that was made before the stop",
    async () => {
      const { engine, plan, deps, parts, provision } = await project(id, {
        app: "on",
        mailer: "on",
        report: "on",
      });
      engine.pending = [change];
      const saved = await provision(true);
      Object.assign(parts, OFF);
      const options = {
        plan,
        engine,
        githubRepo: "acme/shop",
        approveHashes: [saved.planSummary.planHash],
      };
      const { runAwsProvision, runGcpProvision } = await import("../index");
      const run = id === "aws" ? runAwsProvision : runGcpProvision;
      await expect(run(deps, options)).rejects.toThrow("so applying it would start the app");
      expect(engine.applied).toBe(0);
    },
  );

  it("provision plans nothing when the cloud doesn't say whether it is stopped", async () => {
    let fails = false;
    const { engine, provision } = await project(id, OFF, {
      appParts: async () => {
        if (fails) throw new Error("HTTP 503");
        return [];
      },
    });
    fails = true;
    await expect(provision()).rejects.toThrow("couldn't tell whether the app is stopped");
    expect(engine.planned).toEqual([]);
  });

  it("drift compares with the code of a stopped app", async () => {
    const { deps, services, told } = await project(id, { ...OFF });
    const report = await runDrift(deps, { services });
    expect(told).toEqual(["true", "true"]);
    expect((report.notes ?? []).join(" ")).not.toContain("is stopped");
  });

  it("drift says when the cloud doesn't tell whether it is stopped", async () => {
    const { deps, services, told } = await project(id, OFF, {
      appParts: async () => {
        throw new Error("HTTP 503");
      },
    });
    const report = await runDrift(deps, { services });
    expect(told).toEqual([undefined, undefined]);
    expect(report.notes?.join(" ")).toContain("couldn't tell whether the app is stopped");
  });
});

it("a stopped app doesn't move to another compute, where it would run", async () => {
  const { engine, provision } = await project("aws", { ...OFF });
  engine.resources = ["aws_lightsail_container_service.app"];
  await expect(provision()).rejects.toThrow("from lightsail-containers to ecs-fargate");
  expect(engine.planned).toEqual([]);
});
