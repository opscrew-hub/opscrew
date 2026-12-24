import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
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
      const base = testPlan();
      const plan = {
        ...base,
        servers: [
          {
            name: "db",
            target: {
              provider: "hetzner",
              mode: "vps-compose",
              location: "nbg1",
              serverType: "cx33",
              backups: false,
            },
          },
        ],
        deployment: { lastApplyAt: "2026-10-11T12:30:00.000Z", lastPlanHash: "a".repeat(64) },
      } as DeployPlan;
      await mkdir(join(root, plan.infra.dir), { recursive: true });
      await writeFile(
        join(root, plan.infra.dir, "terraform.tfvars.json"),
        JSON.stringify({ db_location: "nbg1", db_server_type: "cx43" }),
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
      const size = { location: "nbg1", serverType: "cx33" };
      expect(await deployedExtraServers(root, left, plan, ["db", "new"])).toEqual(
        new Map([["db", size]]),
      );
      // Changed since: the files are all that says it.
      const changed = { ...left, servers: [] };
      expect(await deployedExtraServers(root, changed, plan, ["db"])).toEqual(
        new Map([["db", { ...size, serverType: "cx43" }]]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
