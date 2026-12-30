import { readFile } from "node:fs/promises";
import { BUILDPACKS_OFFERS } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { nextOffered } from "../design/runtime-version";
import { runDns } from "../dns/run";
import { createProject, createTestPhaseDeps, ScriptedRunner, testPlan } from "../testing";
import { droppedRuntime, requireOfferedRuntime } from "./offered-runtime";
import { type RunProvisionOptions, runProvision } from "./run";
import { updateWorkflows } from "./workflows-update";

type Build = NonNullable<DeployPlan["app"]["build"]>;

function planFor(runtime: Build["runtime"], build: Partial<Build> = {}, more: object = {}) {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    ...more,
    app: {
      ...base.app,
      build: {
        builder: "buildpacks",
        chosen: "auto",
        reason: "test",
        runtime,
        probe: "bash",
        ...build,
      },
    },
  });
}
const RUBY = { language: "ruby", version: "4.0.6" } as const;

const failure = (run: Promise<unknown>) =>
  run.then(
    () => {
      throw new Error("It went on.");
    },
    (error: { code?: string; message: string; hint?: string }) => error,
  );

describe("nextOffered", () => {
  it("is the oldest release after the recorded one, as precise as it was recorded", () => {
    const offers = ["8.0.513", "17.0.21", "27.0.1", "1.26.10", "1.26.11", "1.27.3"];
    expect(nextOffered("1.25", offers)).toBe("1.26");
    expect(nextOffered("1.26.9", offers)).toBe("1.26.10");
    expect(nextOffered("26", offers)).toBe("27");
  });

  it("is the newest one when nothing is newer", () => {
    expect(nextOffered("4.0.11", ["4.0.10", "3.4.13", "4.0.9"])).toBe("4.0.10");
  });
});

describe("a runtime version the Buildpacks builder dropped", () => {
  it("finds the recorded version the builder no longer has", () => {
    expect(droppedRuntime(planFor(RUBY))).toEqual({
      name: "Ruby",
      version: "4.0.6",
      next: nextOffered("4.0.6", BUILDPACKS_OFFERS.ruby),
    });
    expect(droppedRuntime(planFor({ language: "go", version: "1.25" }))?.next).toBe("1.26");
  });

  it("leaves everything else alone", () => {
    const newest = BUILDPACKS_OFFERS.ruby.at(-1) as string;
    for (const plan of [
      planFor({ language: "ruby", version: newest }),
      planFor(RUBY, { builder: "railpack" }),
      planFor({ language: "python", version: "3.9" }),
      planFor(RUBY, {}, { environment: { deploySource: { from: "promote", source: "staging" } } }),
      testPlan(),
    ]) {
      expect(droppedRuntime(plan)).toBeUndefined();
      expect(() => requireOfferedRuntime(plan, { command: "opscrew x", flags: "" })).not.toThrow();
    }
  });

  it.each([
    ["opscrew provision", runProvision],
    ["opscrew provision", (deps) => runProvision(deps, { planOnly: true })],
    ["opscrew dns", (deps) => runDns(deps, { domain: "new.example.com" })],
    ["opscrew workflows update", updateWorkflows],
  ] as [string, (deps: Awaited<ReturnType<typeof createTestPhaseDeps>>) => Promise<unknown>][])(
    "%s stops before it changes anything, naming the next version and Railpack",
    async (command, run) => {
      const { root } = await createProject(planFor(RUBY));
      const ran: string[] = [];
      const runner = new ScriptedRunner(async (program, args) => {
        ran.push([program, ...args].join(" "));
        return { exitCode: 1, stdout: "", stderr: "" };
      });
      const deps = await createTestPhaseDeps({ root, runner });
      const before = await readFile(deps.paths.files.plan, "utf8");
      const error = await failure(run(deps));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("with Buildpacks and Ruby 4.0.6");
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain(`Ruby ${nextOffered("4.0.6", BUILDPACKS_OFFERS.ruby)}`);
      expect(error.hint).toContain("Railpack");
      expect(error.hint).toContain(`Then run \`${command}\` again.`);
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
      expect(ran.filter((line) => !line.startsWith("git "))).toEqual([]);
    },
  );

  /** `runProvision` for `plan` on a computer where every command and the server fail. */
  async function provision(plan: DeployPlan, options: RunProvisionOptions) {
    const { root } = await createProject(plan);
    const runner = new ScriptedRunner(() => ({ exitCode: 1, stdout: "", stderr: "" }));
    const deps = await createTestPhaseDeps({ root, runner });
    let reached = false;
    const services: RunProvisionOptions["services"] = {
      postgresRebuildRemote: async () => {
        reached = true;
        return {
          host: "203.0.113.10",
          run: async () => ({ exitCode: 0, stdout: "absent\n", stderr: "" }),
        };
      },
    };
    const error = await failure(runProvision(deps, { ...options, services }));
    return { error, reached, shown: deps.reporter.text() };
  }

  it("stops for an app on another Git host too", async () => {
    const plan = planFor(
      RUBY,
      {},
      {
        dns: { provider: "none", proxied: false },
        cicd: {
          provider: "gitlab-ci",
          registry: "gitlab-registry",
          branch: "main",
          workflowPath: undefined,
        },
      },
    );
    const { error } = await provision(plan, {});
    expect(error.message).toContain("with Buildpacks and Ruby 4.0.6");
    expect(error.hint).toContain("Railpack");
  });

  it("lets a PostgreSQL rebuild in progress go on, or be cancelled", async () => {
    const base = testPlan({ deployed: true });
    const staged = planFor(
      RUBY,
      {},
      {
        services: base.services.map((service) =>
          service.kind === "postgres"
            ? { ...service, version: "17", options: { extensions: ["vector"], logins: "separate" } }
            : service,
        ),
        deployment: { ...base.deployment, postgresDataGenerations: { db: "a".repeat(64) } },
      },
    );
    // Its data generation isn't in this computer's record: the server is asked for the release.
    const going = await provision(staged, {});
    expect(going.reached).toBe(true);
    expect(going.error.message).toContain("No matching staged PostgreSQL release");
    const cancelled = await provision(planFor(RUBY), { cancelPostgresRebuild: true });
    expect(cancelled.reached).toBe(true);
    expect(cancelled.error.message).toContain("No matching staged PostgreSQL release");
  });

  it("only warns when a token is replaced without a push", async () => {
    const replaceTokens = { registry: true };
    const quiet = await provision(planFor(RUBY), { replaceTokens, push: false });
    expect(quiet.error.message).not.toContain("with Buildpacks and Ruby");
    expect(quiet.shown).toContain("doesn't offer Ruby 4.0.6");
    const pushed = await provision(planFor(RUBY), { replaceTokens });
    expect(pushed.error.message).toContain("with Buildpacks and Ruby 4.0.6");
  });

  it("says how to choose Railpack when the user chose Buildpacks", () => {
    const plan = planFor(RUBY, { chosen: "user" });
    expect(() => requireOfferedRuntime(plan, { command: "opscrew provision", flags: "" })).toThrow(
      expect.objectContaining({
        hint: expect.stringContaining("set app.build.builder to railpack in opscrew/plan.yaml"),
      }),
    );
  });
});
