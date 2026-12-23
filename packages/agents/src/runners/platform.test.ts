import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import { canonicalJson, findExecutable, OpsCrewError, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { gitPlatform } from "@opscrew/git-platforms";
import { PLATFORM_RUNNERS } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDestroy } from "../destroy";
import { runDrift } from "../drift";
import { ED25519_FINGERPRINT, OWN_IPV4, ownProject } from "../drift/__fixtures__/own-project";
import { cloudRunnerDrift } from "../drift/host";
import { runProvision } from "../provision/run";
import type { ProvisionServices } from "../provision/types";
import { hostKeyFingerprint } from "../shared";
import {
  createdServerFacts,
  createProject,
  createTestPhaseDeps,
  FakeDestroyGitHub,
  FakeEngine,
  FakeGitPlatform,
  FakeHostServer,
  FakeRunnerMachine,
  FakeServers,
  fakeSharedCloudflare,
  firstAppLook,
  HOST_KEY,
  listedPlatformRunner,
  MACHINE_IPV4,
  ownPlan,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  ScriptedDestroyEngine,
  SERVER_IPV4,
  testPlan,
  writeFakeState,
} from "../testing";
import { noOtherApps } from "../testing/other-apps";
import { FakeCloudRunnerHost } from "./__fixtures__/cloud-host";
import { applyCloudRunner } from "./cloud";
import {
  addRunnerHost,
  applyMachineRunner,
  applyRunnerHost,
  readRunnerHost,
  removeMachineRunners,
} from "./machine";
import type { PlatformRepository } from "./platform";
import { planServerRunner, runnerCalls } from "./server";
import { runnerChecks, runnerStatusLines } from "./status";

/** The runners of GitLab, Forgejo and Gitea (feature 102), over the fakes of GitHub's tests. */

const HOSTS = {
  gitlab: {
    provider: "gitlab-ci",
    registry: "gitlab-registry",
    host: "gitlab.com",
    name: "GitLab",
  },
  forgejo: {
    provider: "forgejo-actions",
    registry: "forgejo-registry",
    host: "codeberg.org",
    name: "Forgejo",
  },
  gitea: {
    provider: "gitea-actions",
    registry: "gitea-registry",
    host: "gitea.com",
    name: "Gitea",
  },
} as const;
type Host = keyof typeof HOSTS;
const ALL = Object.keys(HOSTS) as Host[];

/** The runner's name: 8 hex of the SHA-256 of the server's address, then the app's. */
const nameOn = (address: string) => `${sha256Hex(address).slice(0, 8)}-shop-prod`;
const NAME = nameOn(SERVER_IPV4);

function onPlatform(
  host: Host,
  environment: Record<string, unknown> = { runner: "server" },
  plan: DeployPlan = testPlan({ userSecret: false }),
): DeployPlan {
  const { provider, registry } = HOSTS[host];
  return DeployPlanSchema.parse({
    ...plan,
    dns: { provider: "none", proxied: false },
    cicd: { provider, registry, branch: "main", workflowPath: undefined },
    environment,
  });
}

/** The same app as a native LinuxGSM game. */
function game(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    services: [],
    app: {
      ...plan.app,
      env: [],
      publicPorts: [{ port: 2456, protocol: "udp", purpose: "Game traffic" }],
    },
    deploy: { ...plan.deploy, strategy: "recreate" },
    gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "vhserver" } },
    observability: { check: { enabled: false } },
  });
}

/** A project whose origin is on `host`, on a Hetzner server, with no GitHub token anywhere. */
async function world(host: Host, plan: DeployPlan) {
  const project = await createProject(plan);
  const url = `https://${HOSTS[host].host}/acme/shop.git`;
  await project.git(project.root, "remote", "set-url", "origin", url);
  await project.git(project.root, "remote", "set-url", "--push", "origin", project.bare);
  const env: Record<string, string | undefined> = {
    ...process.env,
    OPSCREW_HOME: join(project.root, ".home-opscrew"),
    HCLOUD_TOKEN: fakeSecret("hcloud-token"),
    GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
  };
  const handler = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({
    root: project.root,
    env,
    runner: projectRunner(),
    approvalHandler: handler,
  });
  const git = new FakeGitPlatform(host !== "gitea");
  const machine = new FakeCloudRunnerHost();
  const server = new FakeHostServer(createdServerFacts());
  const services: ProvisionServices = {
    engine: async () => new FakeEngine(),
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    github: null,
    gitPlatform: git.client,
    tcpConnect: async () => true,
    remote: readyRemote,
    sleep: async () => undefined,
    sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
    otherApps: { inspect: noOtherApps },
    runnerHost: machine,
    serverHost: server,
    // A native game's own host plan goes through this one.
    own: {
      host: {
        inspect: (remote) => server.inspect(remote),
        apply: (remote, hostPlan, options) => server.apply(remote, hostPlan, options),
      },
    },
  };
  const readPlan = () => readArtifact("plan", deps.paths.files.plan);
  return { ...project, gitIn: project.git, host, deps, handler, git, machine, services, readPlan };
}
type World = Awaited<ReturnType<typeof world>>;

const RUN = { phase: "provision", command: "opscrew provision" } as const;
const apply = async (w: World, over: { runner?: string; planOnly?: boolean } = {}) =>
  applyCloudRunner(w.deps, {
    ...RUN,
    plan: DeployPlanSchema.parse({
      ...(await w.readPlan()),
      environment: { runner: over.runner ?? "server" },
    }),
    services: w.services,
    ...(over.planOnly ? { planOnly: true } : {}),
  });

async function allFiles(dir: string): Promise<string> {
  const out: string[] = [];
  for (const entry of await readdir(dir)) {
    if (entry === ".git") continue;
    const path = join(dir, entry);
    out.push(
      (await stat(path)).isDirectory() ? await allFiles(path) : await readFile(path, "utf8"),
    );
  }
  return out.join("\n");
}

/** Every place a token must never reach: output, audit, approvals, plans and other files. */
async function expectNoToken(w: World): Promise<void> {
  const text = [
    w.deps.reporter.text(),
    JSON.stringify(w.deps.audit.entries),
    JSON.stringify(w.handler.requests),
    canonicalJson(w.machine.applies.map(({ plan }) => plan)),
    await allFiles(w.root),
  ].join("\n");
  expect(w.git.tokens.length).toBeGreaterThan(0);
  for (const token of w.git.tokens) expect(text).not.toContain(token);
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

describe("the checks before a runner is planned", () => {
  const check = (id: string, git: FakeGitPlatform, plan: DeployPlan = onPlatform("gitlab")) =>
    planServerRunner(
      {
        platform: gitPlatform(id),
        remote: { host: "git.example.com", owner: "acme", repo: "shop", fullPath: "acme/shop" },
        client: git.client,
      },
      plan,
      { arch: "arm64", host: SERVER_IPV4 },
    );

  it.each(ALL)(
    "plans %s's pinned runner for this repository alone, by its checksum",
    async (id) => {
      const { step, settings } = await check(id, new FakeGitPlatform());
      const pin = PLATFORM_RUNNERS[id];
      expect(step).toEqual({
        platform: id,
        label: "opscrew-shop-prod",
        name: NAME,
        repositoryUrl: "https://git.example.com/acme/shop",
        instanceUrl: "https://git.example.com",
        version: pin?.version,
        asset: "linux-arm64",
        ...pin?.assets["linux-arm64"],
        ...(pin?.node === undefined
          ? {}
          : { node: { version: pin.node.version, ...pin.node.assets["linux-arm64"] } }),
        // No runner of this name yet; it matters only when the server has one.
        listedIds: [],
      });
      expect(settings).toBeUndefined();
    },
  );

  it.each(["public", "internal"] as const)(
    "refuses a repository that is %s",
    async (visibility) => {
      const git = new FakeGitPlatform();
      git.visibility = visibility;
      const error = await failure(check("gitlab", git));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(`acme/shop on GitLab is ${visibility}`);
      expect(error.hint).toContain("Make the repository private");
      expect(git.calls).toEqual([]);
    },
  );

  it.each([
    ["forgejo", "14.0.4+gitea-1.22.0", "15.0.0"],
    ["forgejo", "not a version", "15.0.0"],
    ["gitea", "1.26.1", "1.26.2"],
    ["gitea", "1.9.9", "1.26.2"],
  ])("refuses %s %s, older than the runner works with", async (id, version, minimum) => {
    const git = new FakeGitPlatform();
    git.version = version;
    const error = await failure(check(id, git));
    expect(error.message).toContain(`runs ${gitPlatform(id).displayName} ${version}`);
    expect(error.message).toContain(`needs ${minimum} or newer. Nothing was changed.`);
  });

  it.each([
    ["forgejo", "15.0.0+gitea-1.22.0"],
    ["gitea", "1.26.2"],
    ["gitea", "2.0.0"],
  ])("takes %s %s", async (id, version) => {
    const git = new FakeGitPlatform();
    git.version = version;
    expect((await check(id, git)).step?.platform).toBe(id);
  });

  it("refuses a deploy branch GitLab does not protect, whose jobs the runner never takes", async () => {
    const git = new FakeGitPlatform();
    git.branchProtected = false;
    expect((await failure(check("gitlab", git))).message).toContain(
      "The branch main of acme/shop is not protected on GitLab",
    );
    git.branchProtected = true;
    expect((await check("gitlab", git)).step).toBeDefined();
  });

  it("says that a platform without a pinned runner has none", async () => {
    expect((await failure(check("bitbucket", new FakeGitPlatform()))).message).toContain(
      "OpsCrew installs no self-hosted runner for Bitbucket",
    );
  });
});

describe("the registration calls", () => {
  const PROD = onPlatform("gitlab");
  async function calls(git: FakeGitPlatform) {
    const deps = await createTestPhaseDeps();
    const repository: PlatformRepository = {
      platform: gitPlatform("gitlab"),
      remote: { host: "gitlab.com", owner: "acme", repo: "shop", fullPath: "acme/shop" },
      client: git.client,
    };
    const { platformRunner } = runnerCalls(deps, async () => repository, {
      phase: "provision",
      own: { plan: PROD, host: SERVER_IPV4 },
    });
    if (platformRunner === undefined) throw new Error("no calls");
    return { deps, ...platformRunner };
  }

  it("replaces what a stopped install left, and only what this repository lists", async () => {
    const git = new FakeGitPlatform();
    git.runners = [
      listedPlatformRunner(5, NAME),
      listedPlatformRunner(6, "0123abcd-shop-prod"),
      listedPlatformRunner(7, "someone-elses"),
    ];
    const { deps, register, remove } = await calls(git);
    const runner = { app: "shop", name: NAME, label: "opscrew-shop-prod" };
    // The id kept on the server is one a job could have changed: 7 is another's runner.
    const made = await register({ ...runner, id: 7 });
    expect(git.calls).toEqual([
      "delete acme/shop 5",
      `register acme/shop ${NAME} opscrew-shop-prod`,
    ]);
    expect(deps.redactor.redact(`x ${made.token} x`)).not.toContain(made.token);

    git.calls.length = 0;
    await remove({ app: "shop", id: 7 });
    expect(git.calls).toEqual(["delete acme/shop 41"]);
    expect(deps.reporter.text()).toContain(
      "The server names the runner someone-elses at GitLab as that of shop, but OpsCrew did not register it under that name, so it stays.",
    );
    // Nor another environment's; another app's by its own name only.
    git.runners.push(
      listedPlatformRunner(8, "0123abcd-shop-staging"),
      listedPlatformRunner(9, "0123abcd-docs-prod"),
    );
    await remove({ app: "shop", id: 8 });
    await remove({ app: "docs", id: 8 });
    expect(git.runners.map((r) => r.id)).toEqual([6, 7, 8, 9]);
    await remove({ app: "docs", id: 9 });
    // Registered before the server's address changed: the id finds it, its name fits.
    git.runners.push(listedPlatformRunner(10, "89abcdef-shop-prod"));
    await remove({ app: "shop", id: 10 });
    await remove({ app: "shop" });
    expect(git.runners.map((r) => r.id)).toEqual([6, 7, 8]);
    expect(deps.audit.entries.map((entry) => entry.action)).toEqual([
      `delete the self-hosted runner ${NAME}`,
      `delete the self-hosted runner ${NAME}`,
      "delete the self-hosted runner 0123abcd-docs-prod",
      "delete the self-hosted runner 89abcdef-shop-prod",
    ]);
  });

  it("makes no token once the repository is no longer private, although the plan was approved", async () => {
    const git = new FakeGitPlatform();
    const { register } = await calls(git);
    git.visibility = "public";
    const error = await failure(register({ app: "shop", name: NAME, label: "opscrew-shop-prod" }));
    expect(error.message).toContain("No runner was installed");
    expect(git.tokens).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))("the runner on a server OpsCrew creates", () => {
  it.each(
    (["gitlab", "gitea", "forgejo"] as const).flatMap((host) => [
      [host, "a web app"] as const,
      [host, "a native game"] as const,
    ]),
  )("provisions on %s %s with no GitHub token (SC-10204)", async (host, what) => {
    const plan = onPlatform(host);
    const w = await world(host, what === "a web app" ? plan : game(plan));
    const result = await runProvision(w.deps, { services: w.services });
    expect(result.applied).toBe(true);
    const [first] = w.machine.applies;
    expect(first?.plan.steps.map((step) => step.id)).toEqual(["platform-runner"]);
    expect(first?.plan.steps[0]?.params).toMatchObject({
      platform: host,
      runAs: "login",
      user: "deploy",
      label: "opscrew-shop-prod",
      name: NAME,
    });
    const request = w.handler.requests.find((r) => r.title.includes("runner"));
    expect(request).toMatchObject({
      kind: "host-apply",
      title: `Install the ${HOSTS[host].name} runner on the server, run as deploy`,
      planHash: first?.options.approvedHash,
    });
    expect(w.git.calls.filter((call) => /^(register|delete)/.test(call))).toEqual([
      `register acme/shop ${NAME} opscrew-shop-prod`,
    ]);
    const workflow = await readFile(join(w.root, (await w.readPlan()).cicd.workflowPath), "utf8");
    expect(workflow).toContain("opscrew-shop-prod");
    await expectNoToken(w);
    expect(w.deps.reporter.text()).not.toMatch(/GitHub Actions runner/);
  });

  it.each(ALL)(
    "on %s: in place, registered again when deleted there, removed on a switch",
    async (host) => {
      const w = await world(host, onPlatform(host));
      await runProvision(w.deps, { services: w.services });
      const { applies } = w.machine;

      // In place: nothing asked, and drift finds nothing and calls nothing.
      w.git.calls.length = 0;
      expect((await apply(w))?.applied).toBe(false);
      const notes: string[] = [];
      expect(await cloudRunnerDrift(w.deps, await w.readPlan(), w.services, notes)).toEqual([]);
      expect([notes, w.git.calls]).toEqual([[], []]);
      expect(applies).toHaveLength(1);

      // An older runner on the server is drift that provision fixes.
      const facts = w.machine.facts;
      const [fact] = facts.runners;
      if (fact === undefined) throw new Error("no runner");
      w.machine.facts = { ...facts, runners: [{ ...fact, version: "1.0.0" }] };
      expect(await cloudRunnerDrift(w.deps, await w.readPlan(), w.services, notes)).toEqual([
        expect.objectContaining({
          area: "platform-runner",
          title: "The self-hosted runner",
          detail: expect.stringContaining("at 1.0.0, older than"),
          restoredByProvision: true,
        }),
      ]);
      w.machine.facts = facts;

      // Deleted on the platform by hand: registered again.
      w.git.runners = [];
      expect((await apply(w))?.applied).toBe(true);
      expect(w.git.runners.map((runner) => runner.name)).toEqual([NAME]);
      expect(applies.at(-1)?.plan.steps[0]?.reason).toContain("no longer lists it");

      // Registered anew by a run that then failed: the platform lists the name, but the server
      // still runs the runner with the old id. Gitea's id is known only on the server.
      if (host !== "gitea") {
        w.git.runners = [listedPlatformRunner(70, NAME)];
        expect((await apply(w))?.applied).toBe(true);
        expect(w.git.runners).toHaveLength(1);
        expect(w.git.runners[0]?.id).toBe(w.machine.facts.runners[0]?.id);
        expect((await apply(w))?.applied).toBe(false);
      }

      // Back to the platform's own machines: the registration and the server's runner go.
      const other = listedPlatformRunner(90, "0123abcd-shop-prod");
      w.git.runners = [...w.git.runners, other];
      expect((await apply(w, { runner: "github" }))?.applied).toBe(true);
      expect(w.git.runners).toEqual([other]);
      expect(w.machine.facts.runners).toEqual([]);
      expect(await apply(w, { runner: "github" })).toBeUndefined();
      await expectNoToken(w);
    },
  );

  it("a plan-only run registers nothing", async () => {
    const w = await world("gitlab", onPlatform("gitlab"));
    await runProvision(w.deps, { services: w.services });
    w.machine.facts = { ...w.machine.facts, runners: [] };
    w.git.calls.length = 0;
    const outcome = await apply(w, { planOnly: true });
    expect(outcome?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(w.git.calls).toEqual([]);
  });

  it("stops before anything is created for a repository that is not private", async () => {
    const w = await world("gitea", onPlatform("gitea"));
    w.git.visibility = "public";
    const engine = new FakeEngine();
    const services = { ...w.services, engine: async () => engine };
    const error = await failure(runProvision(w.deps, { services }));
    expect(error.message).toContain("acme/shop on Gitea is public");
    expect(engine.applied).toEqual([]);
    expect(w.git.calls).toEqual([]);
  });

  it("status and secure report it as GitHub's: missing, offline, online, and a repository made public", async () => {
    const w = await world("forgejo", onPlatform("forgejo"));
    const plan = await w.readPlan();
    const lines = async () => (await runnerStatusLines(w.deps, plan, w.services)).join("\n");
    const check = async (id: string) =>
      (await runnerChecks(w.deps, plan, w.services)).find((result) => result.id === id);
    expect(await lines()).toContain("not registered (run `opscrew provision`)");
    expect(await check("runner-online")).toMatchObject({
      status: "warn",
      message: "Forgejo lists no runner for this environment, so its deploy jobs wait.",
    });
    w.git.runners = [listedPlatformRunner(1, NAME, { online: false })];
    expect(await lines()).toContain("offline");
    w.git.runners = [listedPlatformRunner(1, NAME)];
    expect(await lines()).toBe(
      "Self-hosted runner (opscrew-shop-prod, on the server):\n  online\n  repository: private",
    );
    expect(await check("runner-public-repository")).toMatchObject({ status: "pass" });
    w.git.visibility = "public";
    expect(await check("runner-public-repository")).toMatchObject({
      status: "fail",
      severity: "high",
      message: expect.stringContaining("The repository is public on Forgejo"),
    });
    expect(await lines()).toContain(
      "repository: public, which a self-hosted runner must not serve",
    );
  });

  describe("destroy", () => {
    async function destroyable() {
      const w = await world("gitea", onPlatform("gitea"));
      await runProvision(w.deps, { services: w.services });
      await writeFakeState(w.deps.paths);
      const other = listedPlatformRunner(90, "0123abcd-shop-prod");
      w.git.runners = [...w.git.runners, other];
      w.git.calls.length = 0;
      const engine = new ScriptedDestroyEngine();
      const destroy = async () =>
        runDestroy(w.deps, {
          services: {
            engine: async () => engine,
            provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
            servers: new FakeServers(),
            github: new FakeDestroyGitHub(),
            gitPlatform: w.git.client,
            sleep: async () => undefined,
            otherApps: await firstAppLook(w.deps.paths),
          },
        });
      return { ...w, other, engine, destroy };
    }

    it("deletes this server's registration through the API, without reaching the server", async () => {
      const w = await destroyable();
      const applies = w.machine.applies.length;
      await w.destroy();
      expect(w.git.runners).toEqual([w.other]);
      expect(w.machine.applies).toHaveLength(applies);
      expect(w.deps.reporter.text()).toContain("Deleted the server's runner at Gitea");
    });

    it("refuses before any change while the runner runs a job", async () => {
      const w = await destroyable();
      w.git.runners = w.git.runners.map((runner) => ({ ...runner, busy: runner.name === NAME }));
      const error = await failure(w.destroy());
      expect(error.message).toBe(
        `The self-hosted runner ${NAME} is running a job. Nothing was changed.`,
      );
      expect(w.engine.applied).toEqual([]);
      expect(w.git.calls).toEqual([]);
    });
  });
});

describe.skipIf(!findExecutable("git"))("the runner on the user's own server", () => {
  it.each(ALL)(
    "on %s: installed with the host plan, no drift, removed by destroy",
    async (host) => {
      const { provider, registry } = HOSTS[host];
      const base = ownPlan();
      const s = await ownProject({
        plan: DeployPlanSchema.parse({
          ...base,
          cicd: { ...base.cicd, provider, registry, workflowPath: undefined },
          environment: { runner: "server" },
        }),
      });
      const url = `https://${HOSTS[host].host}/acme/shop.git`;
      await s.git(s.root, "remote", "set-url", "origin", url);
      await s.git(s.root, "remote", "set-url", "--push", "origin", s.bare);
      const git = new FakeGitPlatform(host !== "gitea");
      const services = { ...s.services, github: null, gitPlatform: git.client };
      const name = nameOn(OWN_IPV4);
      const result = await runProvision(s.deps, { services, hostKey: ED25519_FINGERPRINT });
      const apply = s.host.applies.at(-1);
      expect(apply?.options.approvedHash).toBe(result.hostPlanHash);
      // One runner step, with the rest of the server's host plan and its one approval.
      expect(apply?.plan.steps.filter((step) => step.id.endsWith("-runner"))).toEqual([
        expect.objectContaining({
          id: "platform-runner",
          state: "change",
          params: expect.objectContaining({ platform: host, name, user: "deploy" }),
        }),
      ]);
      expect(git.runners.map((runner) => runner.name)).toEqual([name]);

      const report = await runDrift(s.deps, { services });
      const differences = report.host?.differences ?? [];
      expect(differences.filter((item) => item.area.endsWith("-runner"))).toEqual([]);

      s.engine.changes = [];
      await runDestroy(s.deps, {
        services: {
          engine: services.engine,
          github: null,
          gitPlatform: git.client,
          cloudflare: { verifyToken: async () => ({ ok: true, message: "ok" }) },
          ...(services.sharedCloudflare ? { sharedCloudflare: services.sharedCloudflare } : {}),
          ...(services.own !== undefined ? { own: services.own } : {}),
        },
      });
      const teardown = s.host.applies.at(-1)?.plan;
      expect(teardown?.purpose).toBe("teardown");
      expect(teardown?.steps.find((step) => step.id === "platform-runner")?.params).toMatchObject({
        app: "shop",
        remove: true,
      });
      expect(git.runners).toEqual([]);
      const text = [
        s.deps.reporter.text(),
        JSON.stringify(s.deps.audit.entries),
        JSON.stringify(s.handler.requests),
        await allFiles(s.root),
      ].join("\n");
      expect(git.tokens).toHaveLength(1);
      for (const token of git.tokens) expect(text).not.toContain(token);
    },
  );
});

describe.skipIf(!findExecutable("git"))("the runner on a runner machine", () => {
  const HOST_KEY_FINGERPRINT = hostKeyFingerprint(HOST_KEY.split(" ")[1] as string);
  const MACHINE_RUNNER = nameOn(MACHINE_IPV4);
  const machinePlan = onPlatform("gitlab", {
    runner: "host",
    runnerHost: { name: "home", arch: "amd64" },
  });

  async function onMachine() {
    const w = await world("gitlab", machinePlan);
    const machine = new FakeRunnerMachine();
    const runnerMachine = {
      host: machine,
      remote: (connection: { host: string }) => readyRemote(connection.host),
    };
    const added = await addRunnerHost(w.deps, {
      name: "home",
      ssh: { user: "ana", host: MACHINE_IPV4 },
      hostKey: HOST_KEY_FINGERPRINT,
      services: runnerMachine,
    });
    await applyRunnerHost(w.deps, {
      name: "home",
      approvedHash: added.hash,
      services: runnerMachine,
    });
    const services = { runnerMachine, gitPlatform: w.git.client };
    await applyMachineRunner(w.deps, { ...RUN, plan: machinePlan, services });
    return { ...w, runnerHost: machine, services };
  }

  it.each([
    "https://dev.azure.com/acme/My%20Project/_git/My%20Repo",
    "git@ssh.dev.azure.com:v3/acme/My%20Project/My%20Repo",
  ])("may be added and set up for %s", async (origin) => {
    const w = await world("gitlab", machinePlan);
    await w.gitIn(w.root, "remote", "set-url", "origin", origin);
    const machine = new FakeRunnerMachine();
    const services = {
      host: machine,
      remote: (connection: { host: string }) => readyRemote(connection.host),
    };
    const { plan, hash } = await addRunnerHost(w.deps, {
      name: "home",
      ssh: { user: "ana", host: MACHINE_IPV4 },
      hostKey: HOST_KEY_FINGERPRINT,
      services,
    });
    expect(plan.findings).toEqual([]);
    expect(JSON.stringify(plan)).not.toMatch(/github/i);
    await applyRunnerHost(w.deps, { name: "home", approvedHash: hash, services });
    expect((await readRunnerHost(w.deps.paths, "home"))?.docker).toBe(true);
  });

  it("is installed there, and removed with its registration", async () => {
    const w = await onMachine();
    expect(w.git.runners.map((runner) => runner.name)).toEqual([MACHINE_RUNNER]);
    expect(w.handler.requests.at(-1)?.title).toBe(
      "Install the GitLab runner of shop on the runner machine home, run as deploy",
    );
    await removeMachineRunners(w.deps, { ...RUN, plan: machinePlan, services: w.services });
    expect(w.git.runners).toEqual([]);
    expect(w.runnerHost.facts.runners).toEqual([]);
    await expectNoToken(w);
  });

  it("loses only its registration when the machine is gone", async () => {
    const w = await onMachine();
    const gone = {
      ...w.services,
      runnerMachine: {
        ...w.services.runnerMachine,
        host: {
          ...w.runnerHost,
          inspect: async () => {
            throw new OpsCrewError("COMMAND_FAILED", "OpsCrew could not reach the machine.");
          },
        },
      },
    };
    await removeMachineRunners(w.deps, { ...RUN, plan: machinePlan, services: gone as never });
    expect(w.git.runners).toEqual([]);
    expect((await readRunnerHost(w.deps.paths, "home"))?.environments).toEqual([]);
    expect(w.deps.reporter.text()).toContain(
      "deleted the registration of the runner of shop at GitLab",
    );
  });
});
