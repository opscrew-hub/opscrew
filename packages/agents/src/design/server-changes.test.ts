import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, isCloudTarget } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { networked, splitPlan } from "../network/__fixtures__/plans";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import { testPlan } from "../testing";
import { appServerChange, deployedAppServer, deployedExtraServers } from "./server-changes";

describe("the app's deployed server", () => {
  const plan = testPlan();
  const resized = { ...plan, target: { ...plan.target, serverType: "cx33" } };

  it("keeps its disk only once it exists, and its changes are said once planned", () => {
    const applied = {
      ...plan,
      deployment: { lastApplyAt: "2026-10-11T12:30:00.000Z", lastPlanHash: "a".repeat(64) },
    };
    expect(deployedAppServer(applied, "hetzner")).toEqual({
      location: "nbg1",
      serverType: "cx23",
    });
    expect(deployedAppServer(applied, "digitalocean")).toBeUndefined();

    // Only planned: no server yet, but the next provision still changes what was planned.
    const planned = { ...plan, deployment: { lastPlanHash: "a".repeat(64) } };
    expect(deployedAppServer(planned, "hetzner")).toBeUndefined();
    expect(appServerChange(planned, resized)).toMatchObject({ kind: "resize" });

    const destroyed = {
      ...applied,
      deployment: { ...applied.deployment, destroyedAt: "2026-10-12T12:30:00.000Z" },
    };
    expect(deployedAppServer(destroyed, "hetzner")).toBeUndefined();
  });
});

describe("the deployed extra servers", () => {
  it("are what the last provision left, not what a run that only planned wrote (#583)", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-server-changes-"));
    try {
      const plan: DeployPlan = {
        ...networked(splitPlan()).plan,
        deployment: { lastApplyAt: "2026-10-11T12:30:00.000Z", lastPlanHash: "a".repeat(64) },
      };
      const [data] = plan.servers ?? [];
      if (data === undefined || !isCloudTarget(data.target)) throw new Error("no extra server");
      const { location, serverType } = data.target;
      await mkdir(join(root, plan.infra.dir), { recursive: true });
      await writeFile(
        join(root, plan.infra.dir, "terraform.tfvars.json"),
        JSON.stringify({ data_location: location, data_server_type: "cx53" }),
      );
      const provisionedBy = "0.2.17";
      const left = {
        ...plan,
        deployment: {
          ...plan.deployment,
          provisionedPlanSha256: provisionedPlanSha256(plan, provisionedBy),
          provisionedBy,
        },
      };
      expect(await deployedExtraServers(root, left, plan, ["data", "new"])).toEqual(
        new Map([["data", { location, serverType }]]),
      );
      // Changed since: the files are all that says it.
      const changed = { ...left, app: { ...left.app, memoryMb: left.app.memoryMb + 64 } };
      expect(await deployedExtraServers(root, changed, plan, ["data"])).toEqual(
        new Map([["data", { location, serverType: "cx53" }]]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
