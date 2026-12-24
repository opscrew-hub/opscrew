/**
 * `opscrew provision` after the app's server is gone (feature 105, FR-10508 and FR-10511): it never
 * puts an empty server in its place by itself, and never sends anyone in a circle.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import { findExecutable, type OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { generatedValuesFile } from "../shared/app-secrets";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  FakeRunnerGitHub,
  fakeSharedCloudflare,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  testPlan,
} from "../testing";
import { lostServerNotes, remakesLostServer } from "./lost-guard";
import { runProvision } from "./run";
import type { ProvisionServices } from "./types";

const DEPLOYED: Partial<DeployPlan["deployment"]> = {
  firstDeployAt: "2026-10-12T09:00:00.000Z",
};
/** A plan that creates the app's server at Hetzner. */
const CREATES = {
  changes: [
    {
      address: "module.server.hcloud_server.this",
      type: "hcloud_server",
      name: "this",
      provider: "registry.opentofu.org/hetznercloud/hcloud",
      action: "create" as const,
    },
  ],
};

const planWith = (deployment: Partial<DeployPlan["deployment"]>): DeployPlan => {
  const plan = testPlan({ deployed: true, userSecret: false });
  return DeployPlanSchema.parse({
    ...plan,
    deployment: { ...plan.deployment, ...deployment },
  });
};
const GENERATION = "a".repeat(64);
/** Its database was moved to a newer PostgreSQL in place: `opscrew retarget` can't move it yet. */
const migrated = (): DeployPlan => {
  const plan = planWith(DEPLOYED);
  return DeployPlanSchema.parse({
    ...plan,
    services: plan.services.map((service) => ({
      ...service,
      version: "17",
      options: { logins: "separate", extensions: ["vector"] },
    })),
    deployment: { ...plan.deployment, postgresDataGenerations: { db: GENERATION } },
  });
};
/** What this computer keeps of that database. */
const migratedValues = () => ({
  dbPassword: fakeSecret("generic-password", "db"),
  services: {
    db: {
      "owner-password": fakeSecret("generic-password", "owner"),
      "runtime-password": fakeSecret("generic-password", "runtime"),
    },
  },
  postgresExtensions: { db: ["vector"] },
  postgresDataGenerations: { db: GENERATION },
});

/** `opscrew provision` whose server is gone: nothing answers there, and the state's plan makes one. */
async function setup(plan: DeployPlan) {
  const project = await createProject(plan);
  const handler = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  const engine = new FakeEngine({ ...CREATES });
  const services: ProvisionServices = {
    otherApps: {
      inspect: async () => {
        throw new Error("ssh: connect to host port 22: Connection timed out");
      },
    },
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    github: new FakeGitHub(),
    tcpConnect: async () => true,
    remote: (host) => ({
      ...readyRemote(host),
      // Until the plan is applied, nothing of the old server answers.
      run: async (...args) =>
        engine.applied.length === 0
          ? { exitCode: 255, stdout: "", stderr: "ssh: connect to host: Connection timed out" }
          : readyRemote(host).run(...args),
    }),
    sleep: async () => undefined,
    sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
  };
  return { deps, handler, engine, services };
}

describe("remakesLostServer", () => {
  it("is true only for a new server in the place of one that held the app's data", () => {
    const deployed = planWith(DEPLOYED);
    expect(remakesLostServer(deployed, CREATES)).toBe(true);
    // Its first deploy is on record by where its services ran.
    expect(remakesLostServer(planWith({ placement: { db: "app" } }), CREATES)).toBe(true);
    expect(remakesLostServer(deployed, { changes: [] })).toBe(false);
    const [server] = CREATES.changes;
    expect(
      remakesLostServer(deployed, {
        changes: [{ ...(server as (typeof CREATES.changes)[0]), action: "replace" }],
      }),
    ).toBe(false);
    // A plan from before OpsCrew recorded either, or whose deploy was never verified.
    expect(remakesLostServer(planWith({}), CREATES)).toBe(true);
    // Never applied, taken down since, or nothing of the app was kept there.
    expect(remakesLostServer(testPlan(), CREATES)).toBe(false);
    const down = planWith({ ...DEPLOYED, destroyedAt: "2026-10-20T09:00:00.000Z" });
    expect(remakesLostServer(down, CREATES)).toBe(false);
    expect(remakesLostServer({ ...deployed, services: [] }, CREATES)).toBe(false);
  });
});

describe("lostServerNotes", () => {
  it("names the restore a database that was moved in place needs, and what starts empty", () => {
    const [note] = lostServerNotes(migrated(), CREATES, " --env staging");
    expect(note).toContain("starts empty: db");
    expect(note).toContain(
      "`opscrew restore <id> --from offsite --key-file <file> --only db --env staging`",
    );
    expect(note).toContain("deploy again after the restore");
    const [other] = lostServerNotes(
      { ...planWith(DEPLOYED), dataEncryption: {} as NonNullable<DeployPlan["dataEncryption"]> },
      CREATES,
      "",
    );
    expect(other).toContain("`opscrew restore <id> --from offsite --key-file <file>`");
    expect(lostServerNotes(testPlan(), CREATES, "")).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))("opscrew provision after the app's server is gone", () => {
  it.each([false, true])(
    "stops before the approval and names the move that brings the app back (plan only: %s)",
    async (planOnly) => {
      const { deps, handler, engine, services } = await setup(planWith(DEPLOYED));
      const error = (await runProvision(deps, { services, planOnly }).catch(
        (e: unknown) => e,
      )) as OpsCrewError;
      expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
      expect(error.message).toContain("The server shop ran on is gone");
      expect(error.message).toContain("It held db");
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain("`opscrew retarget --to hetzner --server-lost app`");
      expect(engine.applied).toEqual([]);
      expect(handler.requests.filter((r) => r.kind === "iac-apply")).toEqual([]);
    },
  );

  it("goes on for an app that move refuses, once its name is typed, and says what starts empty", async () => {
    const { deps, handler, engine, services } = await setup(migrated());
    await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
    await writeFile(generatedValuesFile(deps), JSON.stringify(migratedValues()));
    const seen = await runProvision(deps, { services, planOnly: true });
    expect(seen.planHash).toBeDefined();
    expect(deps.reporter.text()).toContain("What was on it starts empty: db");
    expect(engine.applied).toEqual([]);
    await runProvision(deps, { services }).catch(() => undefined);
    const asked = handler.requests.find((r) => r.kind === "iac-apply");
    expect(asked).toMatchObject({ confirmPhrase: "shop" });
    expect(asked?.details).toContain("What was on it starts empty: db");
    expect(engine.applied).toHaveLength(1);
  });

  it.each([true, false])(
    "gets as far when its runner is on the server that is gone (plan only: %s)",
    async (planOnly) => {
      const app = DeployPlanSchema.parse({ ...migrated(), environment: { runner: "server" } });
      const { deps, handler, engine, services } = await setup(app);
      await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
      await writeFile(generatedValuesFile(deps), JSON.stringify(migratedValues()));
      const run = runProvision(deps, {
        services: { ...services, runnerGitHub: new FakeRunnerGitHub() },
        planOnly,
      });
      if (planOnly) {
        expect((await run).planHash).toBeDefined();
        expect(deps.reporter.text()).toContain("shown once that server exists");
      } else {
        await run.catch(() => undefined);
        expect(handler.requests.find((r) => r.kind === "iac-apply")).toMatchObject({
          confirmPhrase: "shop",
        });
      }
      expect(engine.applied).toHaveLength(planOnly ? 0 : 1);
    },
  );

  it("stops at a runner it can't read on a server that is still there", async () => {
    const { deps, handler, engine, services } = await setup(
      DeployPlanSchema.parse({ ...planWith(DEPLOYED), environment: { runner: "server" } }),
    );
    // The plan changes a record, and makes no server.
    engine.scenario.changes = CREATES.changes.map((server) => ({
      ...server,
      address: "module.server.hcloud_firewall.this",
      type: "hcloud_firewall",
      action: "update" as const,
    }));
    const error = await runProvision(deps, {
      services: { ...services, runnerGitHub: new FakeRunnerGitHub() },
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ message: "OpsCrew could not read the runner on the server." });
    expect(engine.applied).toEqual([]);
    expect(handler.requests.filter((r) => r.kind === "iac-apply")).toEqual([]);
  });

  it.each([
    { planOnly: true, changes: true },
    { planOnly: true, changes: false },
    { planOnly: false, changes: false },
  ])(
    "says so too where the plan asks for no approval (plan only: $planOnly, changes: $changes)",
    async ({ planOnly, changes }) => {
      const { deps, engine, services } = await setup(
        DeployPlanSchema.parse({ ...planWith(DEPLOYED), environment: { runner: "server" } }),
      );
      engine.scenario.changes = !changes
        ? []
        : CREATES.changes.map((server) => ({
            ...server,
            address: "module.server.hcloud_firewall.this",
            type: "hcloud_firewall",
            action: "update" as const,
          }));
      const error = await runProvision(deps, {
        services: { ...services, runnerGitHub: new FakeRunnerGitHub() },
        planOnly,
      }).catch((e: unknown) => e);
      expect(error).toMatchObject({ message: "OpsCrew could not read the runner on the server." });
      expect(engine.applied).toEqual([]);
    },
  );

  it("stops for a plan that doesn't say whether its first deploy ran", async () => {
    const { deps, engine, services } = await setup(planWith({}));
    const error = (await runProvision(deps, { services }).catch((e: unknown) => e)) as OpsCrewError;
    expect(error.message).toContain("The server shop ran on is gone");
    expect(error.message).toContain("It can have held db");
    expect(error.hint).toContain("`opscrew retarget --to hetzner --server-lost app`");
    expect(engine.applied).toEqual([]);
  });

  it("asks nothing more of an app that was never deployed", async () => {
    const { deps, handler, engine, services } = await setup(testPlan({ userSecret: false }));
    await runProvision(deps, { services });
    const asked = handler.requests.find((r) => r.kind === "iac-apply");
    expect(asked?.confirmPhrase).toBeUndefined();
    expect(engine.applied).toHaveLength(1);
  });
});
