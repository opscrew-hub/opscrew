/**
 * `opscrew provision --plan-only` on a server OpsCrew created: the host plans a run that applies
 * makes after the infrastructure are shown with their hashes, and nothing is changed or asked.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hostPlanHash } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  FakeHostServer,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  testPlan,
  writeFakeState,
} from "../testing";
import { noOtherApps } from "../testing/other-apps";
import { crashLoopConfirmPhrase } from "./crash-loop";
import { runProvision, unfinished } from "./run";
import type { ProvisionServices } from "./types";

const ISOLATION = "other_apps:\npreviews:no\nother_runner:no\nalert:yes\n";

async function deployed(plan: DeployPlan) {
  const project = await createProject(plan);
  await writeFile(join(project.root, "production.env"), "STRIPE_SECRET_KEY=kept\n");
  const handler = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: {
      ...process.env,
      OPSCREW_HOME: join(project.root, ".home-opscrew"),
      HCLOUD_TOKEN: fakeSecret("hcloud-token"),
      OPSCREW_APP_ENV_FILE: "production.env",
    },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  await writeFakeState(deps.paths);
  const engine = new FakeEngine({ changes: [] });
  engine.applied.push({ planFile: "prior.plan", approval: { approvedPlanHash: "a".repeat(64) } });
  /** Every command and script the server was given. */
  const ran: string[] = [];
  const host = new FakeHostServer();
  const services: ProvisionServices = {
    otherApps: { inspect: noOtherApps },
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    github: new FakeGitHub(),
    tcpConnect: async () => true,
    sleep: async () => undefined,
    remote: (name): RemoteExec => {
      const ready = readyRemote(name);
      return {
        host: name,
        run: async (command, options) => {
          const text = `${command}\n${options?.input ?? ""}`;
          ran.push(text);
          const stdout = text.includes("other_runner:")
            ? ISOLATION
            : /opscrew-host: (crash-loop|game-agent)\.inspect/.test(text)
              ? ""
              : undefined;
          return stdout === undefined
            ? ready.run(command, options)
            : { exitCode: 0, stdout, stderr: "" };
        },
      };
    },
    own: { host },
  };
  return { deps, engine, handler, host, ran, services };
}

describe.skipIf(!findExecutable("git"))("provision --plan-only on a created server (#536)", () => {
  const base = testPlan({ deployed: true });
  const recreate = { ...base, deploy: { ...base.deploy, strategy: "recreate" } };
  it.each([
    {
      name: "the crash-loop controller",
      step: "crash-loop",
      plan: DeployPlanSchema.parse({
        ...base,
        scaling: {
          crashLoopRollback: {
            app: base.app.name,
            environment: "prod",
            restartThreshold: 4,
            observationWindowSeconds: 420,
            previousReleaseSource: "recorded-digest",
          },
        },
      }),
      typed: true,
    },
    {
      name: "the game server's limits",
      step: "game-agent",
      plan: DeployPlanSchema.parse({
        ...recreate,
        gameServer: { agent: { enabled: true, allowedActions: ["status", "restart"] } },
      }),
      typed: false,
    },
  ])(
    "shows $name with its hash and changes nothing; the run that applies asks for the same one",
    async ({ plan, step, typed }) => {
      const s = await deployed(plan);
      // The addresses of the server come with a run that applies.
      await runProvision(s.deps, { services: s.services });
      const hashOf = (from: number) =>
        s.host.applies
          .slice(from)
          .filter(({ plan: applied }) => applied.steps.some(({ id }) => id === step))
          .map(({ plan: applied }) => hostPlanHash(applied));
      const [hash] = hashOf(0);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);

      const before = {
        applies: s.host.applies.length,
        ran: s.ran.length,
        requests: s.handler.requests.length,
      };
      const planned = await runProvision(s.deps, { services: s.services, planOnly: true });
      expect(planned.serverHostPlanHashes).toContain(hash);
      expect(planned.typedNames?.[hash as string]).toEqual(
        typed ? { phrase: crashLoopConfirmPhrase(plan), deletes: false } : undefined,
      );
      expect(s.host.applies).toHaveLength(before.applies);
      expect(
        s.handler.requests.slice(before.requests).filter(({ kind }) => kind !== "repo-write"),
      ).toEqual([]);
      expect(s.ran.slice(before.ran).filter((text) => /opscrew-host: \S*apply/.test(text))).toEqual(
        [],
      );
      expect(s.engine.calls).not.toContain("apply");

      await runProvision(s.deps, { services: s.services });
      expect(hashOf(before.applies)).toEqual([hash]);
    },
  );

  it("names the controller's plan as one that can't be made yet when another app is on the server", async () => {
    const plan = DeployPlanSchema.parse({
      ...base,
      scaling: {
        crashLoopRollback: {
          app: base.app.name,
          environment: "prod",
          restartThreshold: 4,
          observationWindowSeconds: 420,
          previousReleaseSource: "recorded-digest",
        },
      },
    });
    const s = await deployed(plan);
    await runProvision(s.deps, { services: s.services });
    const reach = s.services.remote;
    const shared: ProvisionServices = {
      ...s.services,
      remote: (name): RemoteExec => {
        const inner = reach?.(name) as RemoteExec;
        return {
          host: name,
          run: async (command, options) => {
            const result = await inner.run(command, options);
            return result.stdout === ISOLATION
              ? { ...result, stdout: ISOLATION.replace("other_apps:", "other_apps: blog") }
              : result;
          },
        };
      },
    };
    const planned = await runProvision(s.deps, { services: shared, planOnly: true });
    expect(planned.later?.join("\n")).toMatch(
      /The crash-loop controller's host plan can't be made yet: [\s\S]*blog/,
    );
  });
});

describe("what a plan-only run says is unfinished", () => {
  it("names a move until it switched", () => {
    const plan = testPlan({ deployed: true });
    const moving = (step: string) =>
      ({
        ...plan,
        move: { service: "db", from: "app", to: "data", step, copy: "dump" },
      }) as DeployPlan;
    expect(unfinished(moving("started"), "provision")).toEqual([
      "The move of db to another server isn't finished.",
    ]);
    expect(unfinished(moving("switched"), "provision")).toEqual([]);
    expect(unfinished(plan, "provision")).toEqual([]);
  });
});
