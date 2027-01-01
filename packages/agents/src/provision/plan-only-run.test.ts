/**
 * `opscrew provision --plan-only` on a server OpsCrew created: the host plans a run that applies
 * makes after the infrastructure are shown with their hashes, and nothing is changed or asked.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hostPlanHash } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { fakeSecret, sopsDotenv, sopsValue } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { FakeCloudRunnerHost } from "../runners/__fixtures__/cloud-host";
import { boundHostAdapter, readServerAddresses, recordServerAddress } from "../shared";
import { readApprovedControllerHashes } from "../status/controllers";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  FakeHostServer,
  FakeRunnerGitHub,
  FakeTunedServers,
  freshTuning,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  testPlan,
  withServerSecrets,
  writeFakeState,
} from "../testing";
import { noOtherApps } from "../testing/other-apps";
import { crashLoopConfirmPhrase } from "./crash-loop";
import { followingPlans, notCheckedTexts } from "./more-plans";
import { runProvision, unfinished } from "./run";
import { SERVER_SECRETS_FOLLOW } from "./server-secrets-provision";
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
  await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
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
    own: { host: boundHostAdapter(host) },
  };
  return { ...project, deps, engine, handler, host, ran, services };
}

describe.skipIf(!findExecutable("git"))("provision --plan-only with server secrets (122)", () => {
  it("says in one line that the deploy secrets have two approvals later", async () => {
    const line = (s: Awaited<ReturnType<typeof deployed>>) =>
      s.deps.reporter.lines.filter((each) => JSON.stringify(each).includes("Two approvals"));
    const s = await deployed(withServerSecrets(testPlan({ deployed: true })));
    const services: ProvisionServices = {
      ...s.services,
      runnerHost: new FakeCloudRunnerHost(),
      runnerGitHub: new FakeRunnerGitHub(),
    };
    const planned = await runProvision(s.deps, { services, planOnly: true });
    expect(line(s)).toHaveLength(1);
    expect(planned.later).toContainEqual(SERVER_SECRETS_FOLLOW);
    const other = await deployed(testPlan({ deployed: true }));
    await runProvision(other.deps, { services: other.services, planOnly: true });
    expect(line(other)).toEqual([]);
  });
});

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
      const planned = await runProvision(s.deps, { services: s.services, planOnly: true });
      expect(s.host.applies).toEqual([]);
      expect(s.handler.requests.filter(({ kind }) => kind !== "repo-write")).toEqual([]);
      expect(s.ran.filter((text) => /opscrew-host: \S*apply/.test(text))).toEqual([]);
      expect(s.engine.calls).not.toContain("apply");

      await runProvision(s.deps, { services: s.services });
      const hashes = s.host.applies
        .filter(({ plan: applied }) => applied.steps.some(({ id }) => id === step))
        .map(({ plan: applied }) => hostPlanHash(applied));
      expect(hashes).toHaveLength(1);
      const [hash = ""] = hashes;
      expect(planned.serverHostPlanHashes).toContain(hash);
      expect(planned.typedNames?.[hash]).toEqual(
        typed ? { phrase: crashLoopConfirmPhrase(plan), deletes: false } : undefined,
      );
    },
  );

  it("shows the server's tuning, applies the same plan and records where it is (106)", async () => {
    const plan = DeployPlanSchema.parse({
      ...base,
      tuning: [{ setting: "vm.swappiness", value: 10 }],
    });
    const s = await deployed(plan);
    const servers = new FakeTunedServers({ [SERVER_IPV4]: freshTuning() }, s.services.remote);
    const services: ProvisionServices = {
      ...s.services,
      remote: servers.remote,
      own: {
        host: boundHostAdapter({
          inspect: s.services.own?.host?.inspect,
          apply: servers.apply,
        } as never),
      },
    };
    const planned = await runProvision(s.deps, { services, planOnly: true });
    expect(servers.applies).toEqual([]);
    expect((await readArtifact("plan", s.deps.paths.files.plan)).deployment.tuned).toBeUndefined();
    await runProvision(s.deps, { services });
    expect(servers.applies.map((item) => hostPlanHash(item.plan))).toEqual(
      planned.serverHostPlanHashes,
    );
    expect(servers.servers[SERVER_IPV4]?.live["vm.swappiness"]).toBe("10");
    const after = await readArtifact("plan", s.deps.paths.files.plan);
    expect(after.deployment.tuned).toEqual(["app"]);
    expect(after.approvals.at(-1)?.planHash).toBe(planned.serverHostPlanHashes?.[0]);

    // Taken out of the plan, the next run takes it back from the server.
    await s.git(s.root, "checkout", "-q", "main");
    await s.git(s.root, "merge", "-q", "opscrew/deploy-setup");
    const { tuning: _gone, ...untuned } = after;
    await writeArtifact("plan", s.deps.paths.files.plan, untuned);
    await runProvision(s.deps, { services });
    expect(servers.servers[SERVER_IPV4]).toEqual(freshTuning());
  });

  it("treats a server its plan replaces as one that isn't there yet, and names what follows", async () => {
    const plan = DeployPlanSchema.parse({
      ...base,
      snapshots: { schedule: { every: "daily", keep: 2 }, drills: { schedule: "weekly" } },
      tuning: [{ setting: "vm.swappiness", value: 10 }],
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
    s.engine.scenario.changes = [
      {
        address: "module.server.hcloud_server.this",
        type: "hcloud_server",
        name: "this",
        provider: "registry.opentofu.org/hetznercloud/hcloud",
        action: "replace",
      },
    ];
    const planned = await runProvision(s.deps, { services: s.services, planOnly: true });
    expect(planned.planHash).toBeDefined();
    expect(followingPlans(planned)).toEqual([
      { plan: "the host plan for the restore drills", certain: true },
      { plan: "the crash-loop controller's host plan", certain: true },
      { plan: "the host plan that tunes the server", certain: true },
    ]);
    // Nothing of the server that goes is planned.
    expect(planned.serverHostPlanHashes).toBeUndefined();
    expect(s.ran.filter((text) => text.includes("crash-loop.inspect"))).toEqual([]);
    // Its address stays on record until the plan is applied.
    expect((await readServerAddresses(s.deps.paths)).deployment?.ipv4).toBe(SERVER_IPV4);
  });

  it("writes down where tuning may be before it tunes, so a cut run is taken back later (106)", async () => {
    const s = await deployed(
      DeployPlanSchema.parse({ ...base, tuning: [{ setting: "vm.swappiness", value: 10 }] }),
    );
    const servers = new FakeTunedServers({ [SERVER_IPV4]: freshTuning() }, s.services.remote);
    const planFile = s.deps.paths.files.plan;
    let recorded: string[] | undefined;
    const services: ProvisionServices = {
      ...s.services,
      remote: servers.remote,
      own: {
        host: boundHostAdapter({
          inspect: s.services.own?.host?.inspect,
          apply: async () => {
            recorded = (await readArtifact("plan", planFile)).deployment.tuned;
            throw new Error("cut off");
          },
        } as never),
      },
    };
    await expect(runProvision(s.deps, { services })).rejects.toThrow("cut off");
    expect(recorded).toEqual(["app"]);
  });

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
    expect(planned.later?.map(({ why }) => why).join("\n")).toMatch(
      /The crash-loop controller's host plan can't be made yet: [\s\S]*blog/,
    );
  });
});

describe.skipIf(!findExecutable("git"))(
  "a controller the plan doesn't have any more (#668)",
  () => {
    const plan = testPlan({ deployed: true });
    const FILE = `644 root ${"a".repeat(64)}`;
    /** What the server's inspection says of each controller, installed for `app`. */
    const FACTS: Record<string, (app: string) => string> = {
      "crash-loop": (app) =>
        `app ${app}\ndropin ${app} ${FILE}\nrecipe ${app} ${FILE}\nunit ${app} enabled active\n`,
      autoscale: (app) =>
        `app ${app}\napp ${app} dropIn ${FILE}\napp ${app} recipe ${FILE}\napp ${app} timer yes yes\n`,
    };

    /** A fresh checkout: neither this computer nor the committed plan knows of a controller. */
    async function checkout(answer: { stdout?: string; exitCode?: number }, app = plan.app.name) {
      const s = await deployed(plan);
      const reach = s.services.remote;
      const services: ProvisionServices = {
        ...s.services,
        remote: (name): RemoteExec => {
          const inner = reach?.(name) as RemoteExec;
          return {
            host: name,
            run: async (command, options) => {
              const result = await inner.run(command, options);
              if (command.includes("echo installed:read")) {
                return { exitCode: 0, stdout: "", stderr: "", ...answer };
              }
              const text = `${command}\n${options?.input ?? ""}`;
              const facts = /opscrew-host: (crash-loop|autoscale)\.inspect/.exec(text)?.[1];
              return facts === undefined
                ? result
                : { exitCode: 0, stdout: FACTS[facts]?.(app) ?? "", stderr: "" };
            },
          };
        },
      };
      expect(await readApprovedControllerHashes(s.deps.paths)).toEqual({});
      const asked = () => s.ran.filter((text) => text.includes("echo installed:read")).length;
      return { ...s, services, asked };
    }

    it.each([
      ["crashLoop", "crash-loop"],
      ["autoscale", "autoscale"],
    ])(
      "plans the removal of an installed %s, and the approved run removes it",
      async (part, step) => {
        const s = await checkout({
          stdout: `pool_program:no\ninstalled:${part}\ninstalled:read\n`,
        });
        const planned = await runProvision(s.deps, { services: s.services, planOnly: true });
        expect(s.asked()).toBe(1);
        expect(s.host.applies).toEqual([]);
        expect(planned.serverHostPlanHashes).toHaveLength(1);
        const [hash = ""] = planned.serverHostPlanHashes ?? [];
        expect(planned.typedNames?.[hash]).toEqual({
          phrase: crashLoopConfirmPhrase(plan),
          deletes: false,
        });
        expect(planned.notChecked).toBeUndefined();

        await runProvision(s.deps, { services: s.services });
        expect(s.asked()).toBe(2);
        const applied = s.host.applies.map((item) => item.plan);
        expect(applied.map(hostPlanHash)).toEqual([hash]);
        expect(applied[0]?.steps).toMatchObject([{ id: step, params: { remove: true } }]);
      },
    );

    it("plans and says nothing when the server has none", async () => {
      const s = await checkout({ stdout: "pool_program:no\ninstalled:read\n" }, "blog");
      const planned = await runProvision(s.deps, { services: s.services, planOnly: true });
      expect(planned.serverHostPlanHashes ?? []).toEqual([]);
      expect([planned.later, planned.notChecked]).toEqual([undefined, undefined]);
      await runProvision(s.deps, { services: s.services });
      expect(s.host.applies).toEqual([]);
      expect(s.deps.reporter.text()).not.toMatch(/crash-loop|autoscal/);
    });

    it.each([
      ["the server didn't answer", { exitCode: 255 }],
      ["its login can't read the app's folder", { stdout: "installed:hidden\ninstalled:read\n" }],
    ])("says that it couldn't look when %s", async (why, answer) => {
      const s = await checkout(answer);
      const planned = await runProvision(s.deps, { services: s.services, planOnly: true });
      expect(planned.serverHostPlanHashes ?? []).toEqual([]);
      expect(planned.notChecked).toContainEqual(
        expect.objectContaining({
          text: expect.stringMatching(
            /^Whether the server still has the crash-loop rollback(,| or) the autoscaler.*which the plan doesn't have/,
          ),
        }),
      );
      expect(notCheckedTexts(planned.notChecked).join("\n")).toContain(`(${why})`);
      expect(followingPlans(planned)).toContainEqual({
        plan: expect.stringMatching(/^the host plan that removes the crash-loop rollback/),
        certain: false,
        when: "if the server still has it; it couldn't be checked",
      });
      await runProvision(s.deps, { services: s.services });
      expect(s.deps.reporter.text()).toContain(
        "OpsCrew couldn't look whether the server still has",
      );
    });
  },
);

describe.skipIf(!findExecutable("git"))("provision with an encrypted values file (116)", () => {
  const encrypted = sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("stripe") });

  it("stops before anything changes or is asked, and still plans", async () => {
    const s = await deployed(testPlan({ deployed: true }));
    await writeFile(join(s.root, "production.env"), encrypted);
    await expect(runProvision(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(
        /^production\.env is encrypted with SOPS.*Nothing was changed\.$/,
      ),
    });
    expect(s.handler.requests).toEqual([]);
    expect(s.engine.calls).toEqual([]);
    expect(s.host.applies).toEqual([]);
    expect(s.ran.filter((text) => /opscrew-host: \S*apply/.test(text))).toEqual([]);

    await runProvision(s.deps, { services: s.services, planOnly: true });
    expect(s.engine.calls).toContain("plan");
  });

  it("goes on with --no-secrets, which reads no values file", async () => {
    const s = await deployed(testPlan({ deployed: true }));
    await writeFile(join(s.root, "production.env"), encrypted);
    await runProvision(s.deps, { services: s.services, secrets: false });
    expect(s.engine.calls).toContain("plan");
  });

  it("stops at the scheduled drill's encrypted .env.preview too", async () => {
    const plan = DeployPlanSchema.parse({
      ...testPlan({ deployed: true }),
      snapshots: { schedule: { every: "daily", keep: 2 }, drills: { schedule: "weekly" } },
    });
    const s = await deployed(plan);
    await writeFile(join(s.root, ".env.preview"), encrypted);
    await expect(runProvision(s.deps, { services: s.services })).rejects.toThrow(
      ".env.preview is encrypted with SOPS",
    );
    expect(s.engine.calls).toEqual([]);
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
      {
        plan: "the switch of db to another server",
        why: "The move of db to another server isn't finished.",
      },
    ]);
    expect(unfinished(moving("switched"), "provision")).toEqual([]);
    expect(unfinished(plan, "provision")).toEqual([]);
  });
});
