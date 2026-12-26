import { type AppRecord, appDirs, type HostFacts } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, firstAppLook, freshFacts, ownPlan, testPlan } from "../testing";
import { readOtherAppsForMigration } from "./other-apps";

function makeAppRecord(
  app: string,
  state: AppRecord["state"] = "active",
  memoryMb = 256,
): AppRecord {
  return {
    schemaVersion: 1,
    app,
    projectId: `proj-${app}`,
    state,
    access: null,
    hostnames: [],
    folders: appDirs(app),
    composeProject: app,
    services: [],
    memoryMb,
    deployKey: `ssh-ed25519 AAAA ${app}`,
  };
}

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
    const services = await firstAppLook(
      deps.paths,
      [makeAppRecord("blog", "active", 256), makeAppRecord("old-site", "data-kept", 128)],
      { unreadable: ["mystery"] },
    );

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
        { name: plan.app.name, record: makeAppRecord(plan.app.name, "active", 2048) },
        { name: "billing", record: makeAppRecord("billing", "active", 512) },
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
