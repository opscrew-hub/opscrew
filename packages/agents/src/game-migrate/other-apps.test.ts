import type { HostFacts } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, firstAppLook, freshFacts, ownPlan, testPlan } from "../testing";
import { readOtherAppsForMigration } from "./other-apps";

function cloudNativePlan() {
  const base = testPlan({ provider: "hetzner", deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "armarserver" },
    },
  });
}

function ownNativePlan() {
  const base = ownPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "armarserver" },
    },
  });
}

describe("readOtherAppsForMigration (issue #632 item 4)", () => {
  it("reads active and unreadable other apps on a cloud VPS and excludes self", async () => {
    const plan = cloudNativePlan();
    const deps = await createTestPhaseDeps({});
    const services = await firstAppLook(deps.paths, [
      { app: "blog", state: "active", memoryMb: 256, repository: "https://github.com/acme/blog" },
      { app: "old-site", state: "kept", memoryMb: 128 },
    ]);
    const origInspect = services.inspect;
    services.inspect = async (remote, opts) => {
      const facts = await origInspect(remote, opts);
      return {
        ...facts,
        apps: [...facts.apps, { name: "mystery", record: null }],
      };
    };

    const others = await readOtherAppsForMigration(deps, plan, { services });
    expect(others).toEqual(["blog", "mystery"]);
  });

  it("returns empty when a cloud VPS hosts no other OpsCrew apps", async () => {
    const plan = cloudNativePlan();
    const deps = await createTestPhaseDeps({});
    const services = await firstAppLook(deps.paths, []);
    expect(await readOtherAppsForMigration(deps, plan, { services })).toEqual([]);
  });

  it("fails closed on a cloud VPS when the server cannot be inspected", async () => {
    const plan = cloudNativePlan();
    const deps = await createTestPhaseDeps({});
    await expect(readOtherAppsForMigration(deps, plan)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("could not inspect the server for other OpsCrew apps"),
    });
  });

  it("reads other active and unreadable apps on a standalone own server via inspectHost", async () => {
    const plan = ownNativePlan();
    const deps = await createTestPhaseDeps({});
    const facts: HostFacts = {
      ...freshFacts(),
      apps: [
        {
          name: plan.app.name,
          record: {
            schemaVersion: 1,
            app: plan.app.name,
            state: "active",
            memoryMb: 2048,
            deployKey: "ssh-ed25519 AAAA",
            web: false,
          },
        },
        {
          name: "billing",
          record: {
            schemaVersion: 1,
            app: "billing",
            state: "active",
            memoryMb: 512,
            deployKey: "ssh-ed25519 BBBB",
            web: true,
          },
        },
        { name: "newer-app", record: null },
      ],
    };
    const fakeRemote = {
      host: "192.0.2.10",
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };

    const others = await readOtherAppsForMigration(deps, plan, {
      remote: fakeRemote,
      services: { inspect: async () => facts },
    });
    expect(others).toEqual(["billing", "newer-app"]);
  });

  it("fails closed on an own server when inspectHost fails", async () => {
    const plan = ownNativePlan();
    const deps = await createTestPhaseDeps({});
    const fakeRemote = {
      host: "192.0.2.10",
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    const err = await readOtherAppsForMigration(deps, plan, {
      remote: fakeRemote,
      services: {
        inspect: async () => {
          throw new OpsCrewError("COMMAND_FAILED", "ssh failed");
        },
      },
    }).then(
      () => undefined,
      (e: unknown) => e as OpsCrewError,
    );
    expect(err?.code).toBe("PHASE_PRECONDITION");
    expect(err?.message).toContain("could not inspect the server for other OpsCrew apps");
  });
});
