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
import { writePromotion } from "../promote/record";
import { generatedValuesFile } from "../shared/app-secrets";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  FakeRunnerGitHub,
  fakeSharedCloudflare,
  previewTestPlan,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  testPlan,
  writeStagingPlan,
} from "../testing";
import { infraConfirmPhrase, lostServerNotes, remakesLostServer } from "./lost-guard";
import { followingPlans } from "./more-plans";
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
  if (plan.environment?.deploySource?.from === "promote")
    await writeStagingPlan(project.root, plan);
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

describe("infraConfirmPhrase", () => {
  /** What a given-up extra server left goes with the same plan. */
  const LEFT = {
    address: "module.server_worker1.hcloud_firewall.this",
    type: "hcloud_firewall",
    name: "this",
    provider: "registry.opentofu.org/hetznercloud/hcloud",
    action: "delete" as const,
  };

  it("always asks for the app's name when an empty server takes a lost one's place", () => {
    const plan = planWith(DEPLOYED);
    expect(infraConfirmPhrase(plan, CREATES)).toBe("shop");
    expect(infraConfirmPhrase(plan, { changes: [...CREATES.changes, LEFT] })).toBe(
      "shop shop-worker1",
    );
    // Said once, also when the plan deletes something else of the app.
    const other = { ...LEFT, address: "module.server.hcloud_firewall.this" };
    expect(infraConfirmPhrase(plan, { changes: [...CREATES.changes, LEFT, other] })).toBe(
      "shop shop-worker1",
    );
  });

  it("asks for what it did before in any other plan", () => {
    const plan = planWith(DEPLOYED);
    expect(infraConfirmPhrase(plan, { changes: [LEFT] })).toBe("shop-worker1");
    expect(infraConfirmPhrase(testPlan(), { changes: [...CREATES.changes, LEFT] })).toBe(
      "shop-worker1",
    );
  });
});

/** Takes only promotions, and is on a server whose first deploy nobody recorded. */
const promoted = (deployment: Partial<DeployPlan["deployment"]> = {}): DeployPlan =>
  DeployPlanSchema.parse({
    ...planWith(deployment),
    environment: { deploySource: { from: "promote", source: "staging" } },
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

  it("goes on for previews and an environment nothing was promoted to, and says what starts empty", () => {
    const previews = previewTestPlan();
    expect(remakesLostServer(previews, CREATES)).toBe(true);
    const [preview] = lostServerNotes(previews, CREATES, " --env preview");
    expect(preview).toContain("The server shop-preview ran on is gone");
    expect(preview).toContain("next push");
    const [never] = lostServerNotes(promoted(), CREATES, "", { promoted: false });
    expect(never).toContain("nothing was promoted to it");
    expect(never).toContain("`opscrew promote`");
  });

  it("stops where a promotion is on record, here or in the plan", () => {
    for (const [plan, facts] of [
      [promoted(), { promoted: true }],
      [promoted(DEPLOYED), { promoted: false }],
      [promoted({ placement: { db: "app" } }), { promoted: false }],
      // Its deploy run may have succeeded since.
      [promoted(), { promoted: false, pending: true }],
      // One that follows a branch has no promotion to look for.
      [planWith({}), { promoted: false }],
    ] as const) {
      expect(() => lostServerNotes(plan, CREATES, "", facts)).toThrow("is gone from Hetzner Cloud");
    }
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

  /** The same app as a game in Docker, whose server's Docker provision reads before the plan (#653). */
  const dockerGame = () => {
    const plan = planWith(DEPLOYED);
    return DeployPlanSchema.parse({
      ...plan,
      deploy: { ...plan.deploy, strategy: "recreate" },
      gameServer: { runtime: "docker" },
    });
  };
  const noAnswer = {
    "ssh fails": async () => ({ exitCode: 255, stdout: "", stderr: "Connection timed out" }),
    "the connection throws": async () => {
      throw new Error("ssh: connect to host: Connection timed out");
    },
  };

  it.each(Object.entries(noAnswer))(
    "says the same for a game in Docker, also when its server is there but doesn't answer (%s)",
    async (_, run) => {
      const outcome = async (plan: DeployPlan, gone: boolean) => {
        const { deps, engine, services } = await setup(plan);
        if (!gone) {
          engine.scenario.changes = CREATES.changes.map((server) => ({
            ...server,
            address: "module.server.hcloud_firewall.this",
            type: "hcloud_firewall",
            action: "update" as const,
          }));
        }
        const asked: string[] = [];
        const result = await runProvision(deps, {
          services: {
            ...services,
            remote: (host) => ({
              host,
              run: async (command) => {
                asked.push(command);
                return run();
              },
            }),
          },
          planOnly: true,
        }).catch((e: unknown) => e as OpsCrewError);
        const read = asked.some((command) => command.startsWith("docker version"));
        return result instanceof Error
          ? { read, message: result.message, hint: (result as OpsCrewError).hint }
          : { read, planned: result.planHash !== undefined };
      };
      const app = await outcome(planWith(DEPLOYED), true);
      expect(app).toMatchObject({
        read: false,
        message: expect.stringContaining("The server shop ran on is gone"),
      });
      expect(await outcome(dockerGame(), true)).toEqual({ ...app, read: true });
      const silent = await outcome(planWith(DEPLOYED), false);
      expect(silent).toMatchObject({
        read: false,
        message: expect.stringMatching(/^OpsCrew could not .* on the server\.$/),
      });
      expect(await outcome(dockerGame(), false)).toEqual({ ...silent, read: true });
    },
  );

  it("goes on for an app that move refuses, once its name is typed, and says what starts empty", async () => {
    const { deps, handler, engine, services } = await setup(migrated());
    await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
    await writeFile(generatedValuesFile(deps), JSON.stringify(migratedValues()));
    const seen = await runProvision(deps, { services, planOnly: true });
    expect(seen.planHash).toBeDefined();
    // The remade server has its one plan: its first boot sets it up.
    expect(followingPlans(seen)).toEqual([]);
    expect(deps.reporter.text()).toContain("What was on it starts empty: db");
    expect(engine.applied).toEqual([]);
    await runProvision(deps, { services }).catch(() => undefined);
    const asked = handler.requests.find((r) => r.kind === "iac-apply");
    expect(asked).toMatchObject({ confirmPhrase: "shop" });
    expect(asked?.details).toContain("What was on it starts empty: db");
    expect(engine.applied).toHaveLength(1);
  });

  it("goes on for an environment nothing was promoted to, once the app's name is typed", async () => {
    const { deps, handler, engine, services } = await setup(promoted());
    await runProvision(deps, { services }).catch(() => undefined);
    const asked = handler.requests.find((r) => r.kind === "iac-apply");
    expect(asked).toMatchObject({ confirmPhrase: "shop" });
    expect(asked?.details).toContain("nothing was promoted to it");
    expect(engine.applied).toHaveLength(1);
  });

  it("stops for one whose promotion this computer recorded", async () => {
    const { deps, engine, services } = await setup(promoted());
    await writePromotion(deps.paths, {
      digest: `sha256:${"ab".repeat(32)}`,
      source: "staging",
      runUrl: "https://github.com/acme/shop/actions/runs/1",
      at: "2026-10-12T09:00:00.000Z",
      services: ["web"],
    });
    const error = (await runProvision(deps, { services }).catch((e: unknown) => e)) as OpsCrewError;
    expect(error.message).toContain("The server shop ran on is gone");
    expect(engine.applied).toEqual([]);
  });

  it("asks for the app's name beside the lost extra server's whose rest the plan deletes", async () => {
    const { deps, handler, engine, services } = await setup(promoted());
    engine.scenario.changes = [
      ...CREATES.changes,
      {
        address: "module.server_worker1.hcloud_firewall.this",
        type: "hcloud_firewall",
        name: "this",
        provider: "registry.opentofu.org/hetznercloud/hcloud",
        action: "delete",
      },
    ];
    await runProvision(deps, { services }).catch(() => undefined);
    const asked = handler.requests.find((r) => r.kind === "iac-apply");
    expect(asked).toMatchObject({ confirmPhrase: "shop shop-worker1", allowDestroy: true });
  });

  it.each([true, false])(
    "gets as far when its runner is on the server that is gone (plan only: %s)",
    async (planOnly) => {
      const app = DeployPlanSchema.parse({
        ...migrated(),
        environment: { runner: "server" },
        tuning: [{ setting: "vm.swappiness", value: 10 }],
      });
      const { deps, handler, engine, services } = await setup(app);
      await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
      await writeFile(generatedValuesFile(deps), JSON.stringify(migratedValues()));
      const run = runProvision(deps, {
        services: { ...services, runnerGitHub: new FakeRunnerGitHub() },
        planOnly,
      });
      if (planOnly) {
        const seen = await run;
        expect(seen.planHash).toBeDefined();
        expect(followingPlans(seen)).toEqual([
          { plan: "the host plan for the server's runner", certain: true },
          { plan: "the host plan that tunes the app's server", certain: true },
        ]);
        expect(deps.reporter.text()).toContain("shown once the server exists");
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
