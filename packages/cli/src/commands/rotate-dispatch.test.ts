// Feature 025 (T2515): each name of `opscrew rotate` reaches its target's rotation, through the
// fakes the agents tests use; a deploy key's provider copy, `--all`, `--qr`, a grant's password and
// a rotation on this computer that GitHub doesn't deploy.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ensureDeployKey, type VpnServices } from "@opscrew/agents";
import {
  FAKE_SOPS,
  FakeEngine,
  FakeGitHub,
  FakeGitPlatform,
  FakeHold,
  FakeSops,
  firstAppLook,
  freshFacts,
  portainerPlan,
  sitePlan,
  testKeyMaker,
  testPlan,
  writeFakeState,
} from "@opscrew/agents/testing";
import {
  type ApplyOptions,
  type ApplyResult,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalRequest,
  CommandRunner,
  FetchLike,
  RemoteExec,
} from "@opscrew/contracts";
import { type ProjectPaths, Redactor, resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type HoldCheckFacts, PIPELINES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { CliServices } from "../deps";
import { DeployRunner, deployProject } from "../ui/__fixtures__/deploy";
import { localPlan, withEnvironments } from "../ui/__fixtures__/environments";
import { GIT, projectContext, run, type TempProject } from "../ui/__fixtures__/harness";
import { rotationApprovals } from "./rotate";

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

const NOW = new Date("2026-11-09T12:00:00.000Z");
const HASH = "ab".repeat(32);
const DB_PASSWORD = fakeSecret("generic-password", "cli-dispatch-db");
const SESSION_SECRET = fakeSecret("generic-password", "cli-dispatch-session");

/** Approves every request that reaches it and records it. */
class ApproveAll implements ApprovalHandler {
  readonly requests: ApprovalRequest[] = [];
  async request(request: ApprovalRequest): Promise<ApprovalDecision> {
    this.requests.push(request);
    return { approved: true, approver: "test", decidedAt: NOW.toISOString() };
  }
}

/** GitHub's fake whose runs, started to put new values in place, pass. */
class RunsPass extends FakeGitHub {
  /** The jobs of a run whose deploy ran, whatever the app's target. */
  async runAttemptJobs() {
    return ["Deploy to the server", "Deploy to Cloudflare", "Check the LinuxGSM service"].map(
      (name) => ({ name, conclusion: "success" }),
    );
  }
  async waitForWorkflowRun(_owner: string, _repo: string, options: { runId: number }) {
    return {
      id: options.runId,
      status: "completed" as const,
      conclusion: "success",
      htmlUrl: `https://github.com/acme/shop/actions/runs/${options.runId}`,
      headSha: "abc1234def",
    };
  }
}

/** A git project for `plan` with the database's password and the session secret kept here. */
async function setup(plan: DeployPlan, origin?: string) {
  const p = await deployProject(plan, origin);
  project = p;
  p.env.OPSCREW_SOPS_BIN = FAKE_SOPS;
  const paths = resolveProjectPaths(p.root, { env: p.env });
  await mkdir(paths.projectHomeDir, { recursive: true });
  await writeFile(
    path.join(paths.projectHomeDir, "generated_values.json"),
    `${JSON.stringify({ dbPassword: DB_PASSWORD, env: { SESSION_SECRET } })}\n`,
  );
  return { p, paths };
}

/** A run's context: a script, GitHub faked, `approvals` (default: every one given). */
function context(
  p: TempProject,
  options: { approvals?: ApprovalHandler; services?: CliServices } = {},
) {
  const github = new RunsPass();
  const ctx = projectContext(p, {
    services: {
      runner: new FakeSops().runner(new DeployRunner()),
      clock: { now: () => NOW },
      approvalHandler: options.approvals ?? new ApproveAll(),
      provision: { github },
      rotate: { github },
      ...options.services,
    },
  });
  return { ctx, github };
}

/**
 * The servers of a deployed app on its own private network, as `opscrew vpn` reaches them: the host
 * adapter's inspection and apply, the key maker, WireGuard's read, and the look for apps from
 * other repositories on the server, which finds none.
 */
async function vpnServices(paths: ProjectPaths) {
  const keys = testKeyMaker("device");
  const applies: HostPlan[] = [];
  const vpn: VpnServices = {
    remote: async (server): Promise<RemoteExec> => ({
      host: server,
      run: async () => ({ exitCode: 0, stdout: "docker\n", stderr: "" }),
    }),
    host: {
      inspect: async () => freshFacts({ user: "deploy", privilege: "docker" }),
      async apply(_remote: RemoteExec, plan: HostPlan, o: ApplyOptions): Promise<ApplyResult> {
        if (o.approvedHash !== hostPlanHash(plan)) throw new Error("host plan hash mismatch");
        applies.push(plan);
        return {
          applied: plan.steps.filter((s) => s.state === "change").map((s) => s.id),
          skipped: [],
        };
      },
    },
    keys,
    readWireGuard: async () => [],
    otherApps: await firstAppLook(paths),
  };
  return { vpn, keys, applies };
}

describe("a deploy key's copy at the provider", () => {
  // `replaceDeployKeyObject`'s request: an infrastructure plan that replaces a resource.
  const replacement: ApprovalRequest = {
    kind: "iac-apply",
    title: "Replace the deploy key's copy at the provider for prod",
    details: "~ hcloud_ssh_key.deploy (replace)",
    planHash: HASH,
    allowDestroy: true,
    confirmPhrase: "shop",
  };

  it("is approved in a script only with --confirm <app> and --approve <hash>", async () => {
    const { p } = await setup(testPlan({ deployed: true, userSecret: false }));
    const { ctx } = context(p);
    const handler = (confirm: string | undefined, hashes: string[]) =>
      rotationApprovals(ctx, { hashes, confirm, yes: false })(refuseAll(), { now: () => NOW });
    const without = await handler(undefined, [HASH]).request(replacement);
    expect(without.approved).toBe(false);
    expect(without.reason).toContain("add --confirm shop");
    expect((await handler("shop", []).request(replacement)).approved).toBe(false);
    expect((await handler("shop", [HASH]).request(replacement)).approved).toBe(true);
    // The request was shown first, so the user sees what is replaced.
    expect(ctx.output).toContain("Replace the deploy key's copy at the provider for prod");
  });

  it("takes --confirm with deploy-key", async () => {
    const { p } = await setup(testPlan({ deployed: true, userSecret: false }));
    const { ctx } = context(p, { approvals: refuseAll() });
    await run(ctx, "rotate", "deploy-key", "--confirm", "shop");
    expect(ctx.errors).not.toContain("--confirm goes only");
  });
});

/** A handler that refuses everything (a script without the flags a request needs). */
function refuseAll(): ApprovalHandler {
  return {
    request: async () => ({ approved: false, approver: "test", decidedAt: NOW.toISOString() }),
  };
}

describe.skipIf(GIT === undefined)("opscrew rotate's dispatch", () => {
  it("services on a server reach the server's rotation, over SSH", async () => {
    const { p } = await setup(testPlan({ deployed: true, userSecret: false }));
    const hosts: string[] = [];
    const remote = (host: string): RemoteExec => ({
      host,
      run: async () => {
        hosts.push(host);
        return { exitCode: 1, stdout: "", stderr: "the fake server stops here" };
      },
    });
    const github = new RunsPass();
    const { ctx } = context(p, { services: { provision: { github, remote } } });
    expect(await run(ctx, "rotate", "db")).not.toBe(0);
    expect(hosts.length).toBeGreaterThan(0);
  });

  it("a native game's RCON password reaches its own secret and a deploy, never the server over SSH", async () => {
    const base = testPlan({ deployed: true, userSecret: false });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, env: [{ name: "RCON_PASSWORD", secret: true, source: "generated" }] },
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
        agent: {
          enabled: true,
          console: "linuxgsm",
          allowedActions: ["status", "world-backup"],
          worldDir: "world",
          backupLimits: { dir: "copies", maxCount: 3, minFreeDiskMb: 1024 },
          rcon: {
            port: 19999,
            passwordVar: "RCON_PASSWORD",
            protocol: "bercon",
            dialect: "arma-reforger",
          },
          controls: [{ id: "players.list", version: 1, handler: "players.list" }],
        },
      },
    });
    const { p, paths } = await setup(plan);
    await mkdir(path.join(p.root, ".github", "workflows"), { recursive: true });
    await writeFile(
      path.join(p.root, plan.cicd.workflowPath),
      `name: Deploy\njobs:\n  deploy:\n    steps:\n      - run: systemctl is-active opscrew-gamesrv-${plan.app.name}.service\n`,
    );
    const password = fakeSecret("generic-password", "cli-dispatch-rcon");
    await writeFile(
      path.join(paths.projectHomeDir, "generated_values.json"),
      `${JSON.stringify({ env: { RCON_PASSWORD: password } })}\n`,
    );
    const { ctx, github } = context(p);
    expect(await run(ctx, "rotate", "app:RCON_PASSWORD"), ctx.errors).toBe(0);
    expect(github.dispatches).toHaveLength(1);
    const fresh = github.secrets.get("OPSCREW_GAME_RCON_PASSWORD");
    expect(fresh).toMatch(/^[A-Za-z0-9]{24,128}$/);
    expect(fresh).not.toBe(password);
    expect(ctx.output + ctx.errors).not.toContain(fresh);
  });

  it("a native game's RCON password rotates on GitLab too, and nothing else does (#637)", async () => {
    const base = testPlan({ deployed: true, userSecret: false, postgres: false });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, env: [{ name: "RCON_PASSWORD", secret: true, source: "generated" }] },
      deploy: { ...base.deploy, strategy: "recreate" },
      cicd: {
        ...base.cicd,
        provider: "gitlab-ci",
        registry: "gitlab-registry",
        workflowPath: ".gitlab-ci.yml",
      },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "cssserver" },
        agent: {
          enabled: true,
          console: "rcon",
          allowedActions: ["status", "world-backup"],
          worldDir: "world",
          backupLimits: { dir: "copies", maxCount: 3, minFreeDiskMb: 1024 },
          rcon: { port: 27015, passwordVar: "RCON_PASSWORD", protocol: "source" },
        },
      },
    });
    const { p, paths } = await setup(plan, "https://gitlab.com/acme/shop.git");
    await writeFile(
      path.join(p.root, plan.cicd.workflowPath),
      `deploy:\n  script:\n    - systemctl is-active opscrew-gamesrv-${plan.app.name}.service\n`,
    );
    const file = path.join(paths.projectHomeDir, "generated_values.json");
    const password = fakeSecret("generic-password", "cli-dispatch-rcon-gitlab");
    await writeFile(file, `${JSON.stringify({ env: { RCON_PASSWORD: password } })}\n`);
    const host = new FakeGitPlatform();
    const services = { provision: { gitPlatform: host.client } };
    const { ctx, github } = context(p, { services });
    expect(await run(ctx, "rotate", "app:RCON_PASSWORD"), ctx.errors).toBe(0);
    expect(host.calls).toEqual(["secret OPSCREW_GAME_RCON_PASSWORD"]);
    expect(github.dispatches).toEqual([]);
    const fresh = JSON.parse(await readFile(file, "utf8")).env.RCON_PASSWORD;
    expect(fresh).not.toBe(password);
    expect(ctx.output + ctx.errors).not.toContain(fresh);
    expect(ctx.output).toContain("commit opscrew/credentials.yaml");

    // `--all` names no command that is refused here.
    const all = context(p, { services }).ctx;
    expect(await run(all, "rotate", "--all"), all.errors).toBe(0);
    expect(host.calls).toHaveLength(2);
    expect(all.output).not.toMatch(/opscrew rotate (?!controller-token|recovery-key)/);

    const refused = context(p, { services }).ctx;
    expect(await run(refused, "rotate", "data-key")).not.toBe(0);
    expect(refused.errors).toContain("This one is on GitLab");
  });

  /** Azure DevOps, whose deploys pass. */
  class AzurePipelines extends FakeGitPlatform {
    readonly changes: string[] = [];
    override async triggerPipeline() {
      this.calls.push("run");
      return this.passed() as never;
    }
    async listPipelineRuns() {
      return [this.passed()];
    }
    async getPipelineRun() {
      return this.passed();
    }
    override async createChangeRequest(
      remote: { fullPath: string; host: string },
      input: { title: string; head: string; base: string },
    ) {
      this.changes.push(input.title);
      return super.createChangeRequest(remote, input);
    }
    private passed() {
      return { id: 3, status: "success", url: "https://dev.azure.com/acme/Shop/_build/3" };
    }
  }

  async function onAzure() {
    const plan = DeployPlanSchema.parse({
      ...testPlan({ deployed: true, userSecret: false }),
      cicd: {
        provider: "azure-pipelines",
        registry: "acr",
        registryHost: "acmeshop.azurecr.io",
        branch: "main",
        workflowPath: ".azure-pipelines/opscrew-deploy.yml",
      },
    });
    const made = await setup(plan, "https://dev.azure.com/acme/Shop/_git/web");
    const host = new AzurePipelines();
    const remote = (address: string): RemoteExec => ({
      host: address,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const services: CliServices = {
      provision: {
        gitPlatform: host.client,
        remote,
        sleep: async () => {},
        engine: async () => new FakeEngine({ changes: [] }),
      },
      // The registry takes every login.
      fetch: async (_url, init) =>
        new Response(null, { status: init?.method === "POST" ? 202 : 200 }),
    };
    return { ...made, plan, host, services };
  }

  it("the deploy key and the registry token rotate on Azure DevOps, and the rest says so (#763)", async () => {
    const { p, paths, host, services } = await onAzure();
    await ensureDeployKey(paths, new Redactor());
    const old = await readFile(paths.files.deployKeyPub, "utf8");
    const { ctx, github } = context(p, { services });
    expect(await run(ctx, "rotate", "deploy-key"), ctx.errors).toBe(0);
    expect(host.calls).toEqual(["secret OPSCREW_SSH_PRIVATE_KEY", "run"]);
    expect(await readFile(paths.files.deployKeyPub, "utf8")).not.toBe(old);
    expect(host.changes).toEqual([expect.stringContaining("rotated deploy-key of shop in prod")]);
    expect(ctx.output).toContain("/acme/Shop/web/pulls/9");
    expect(github.dispatches).toEqual([]);

    const refused = context(p, { services }).ctx;
    expect(await run(refused, "rotate", "check-key")).not.toBe(0);
    expect(refused.errors).toContain(
      "This repository is on Azure DevOps, so it has none. Nothing was changed.",
    );
  });

  /** An app on a server, deployed from GitLab, whose server answers nothing useful. */
  async function onGitLab() {
    const base = testPlan({ deployed: true, userSecret: false });
    const plan = DeployPlanSchema.parse({
      ...base,
      supplyChain: { ...base.supplyChain, sign: false },
      cicd: {
        provider: "gitlab-ci",
        registry: "gitlab-registry",
        branch: "main",
        workflowPath: ".gitlab-ci.yml",
        deployTags: { enabled: false },
      },
    });
    const made = await setup(plan, "https://gitlab.com/acme/shop.git");
    const host = new AzurePipelines();
    const hosts: string[] = [];
    const remote = (address: string): RemoteExec => ({
      host: address,
      run: async () => {
        hosts.push(address);
        return { exitCode: 1, stdout: "", stderr: "the fake server stops here" };
      },
    });
    // The pipeline on the branch that deploys, as this version of OpsCrew writes it.
    const { template, revision } = PIPELINES["gitlab-ci"].checksHoldSince as HoldCheckFacts;
    const pipeline = `# opscrew: generator=0.2.18 template=${template}@${revision} digest=sha256:${"0".repeat(64)}\n`;
    const local = new FakeSops().runner(new DeployRunner());
    const runner: CommandRunner = {
      run: async (command, args, options) => {
        if (args.includes("fetch")) return { exitCode: 0, stdout: "", stderr: "" };
        if (args.includes("show")) return { exitCode: 0, stdout: pipeline, stderr: "" };
        return local.run(command, args, options);
      },
    };
    const services: CliServices = {
      runner,
      provision: {
        gitPlatform: host.client,
        remote,
        sleep: async () => {},
        engine: async () => new FakeEngine({ changes: [] }),
      },
    };
    return { ...made, host, hosts, services };
  }

  it.each([["db"], ["app"], ["--all"], ["grant:laptop/db"]])(
    "%s reaches the server's rotation from a repository on GitLab too (#775)",
    async (name) => {
      const { p, host, hosts, services } = await onGitLab();
      const { ctx, github } = context(p, { services });
      expect(await run(ctx, "rotate", name)).not.toBe(0);
      expect(ctx.errors).not.toContain("only for a repository on GitHub");
      if (name !== "grant:laptop/db") expect(hosts.length).toBeGreaterThan(0);
      expect(host.calls).toEqual([]);
      expect(github.secrets.size).toBe(0);
    },
  );

  it.each([
    ["access-token", "Access"],
    ["edge-origin-token", "edge"],
    ["storage-links", "storage"],
    ["storage-sftp", "storage"],
    ["ntfy", "uptime Worker"],
  ])(
    "%s says what this environment lacks, not that its host isn't GitHub (#775)",
    async (name, lacks) => {
      const { p, host, services } = await onGitLab();
      const { ctx } = context(p, { services });
      expect(await run(ctx, "rotate", name)).not.toBe(0);
      expect(ctx.errors).not.toContain("only for a repository on GitHub");
      expect(ctx.errors).toContain(lacks);
      expect(ctx.errors).toContain("Nothing was changed.");
      expect(host.calls).toEqual([]);
    },
  );

  it("what needs nothing of the Git host rotates on GitLab, recorded in a merge request (#775)", async () => {
    const { p, paths, host, services } = await onGitLab();
    await mkdir(paths.projectHomeDir, { recursive: true });
    await writeFile(
      paths.files.statePassphrase,
      fakeSecret("generic-password", "cli-dispatch-passphrase"),
    );
    const { ctx, github } = context(p, { services });
    expect(await run(ctx, "rotate", "state-passphrase"), ctx.errors).toBe(0);
    expect(host.calls).toEqual([]);
    expect(host.changes).toEqual([expect.stringContaining("rotated state-passphrase of shop")]);
    expect(github.dispatches).toEqual([]);
  });

  it("edge-origin-token rotates on Forgejo to its end, with the app held meanwhile (#775)", async () => {
    const base = testPlan({ deployed: true, userSecret: false, domain: "shop.example.com" });
    const plan = DeployPlanSchema.parse({
      ...base,
      dns: { ...base.dns, provider: "bunny", zone: "example.com", proxied: true },
      security: { ...base.security, httpAllowedFrom: "edge", wafCustomRules: true },
      supplyChain: { ...base.supplyChain, sign: false },
      cicd: {
        provider: "forgejo-actions",
        branch: "main",
        workflowPath: ".forgejo/workflows/opscrew-deploy.yml",
        deployTags: { enabled: false },
      },
    });
    const { p, paths } = await setup(plan, "https://codeberg.org/acme/shop.git");
    p.env.BUNNYNET_API_KEY = fakeSecret("generic-password", "cli-dispatch-bunny");
    const file = path.join(paths.projectHomeDir, "generated_values.json");
    const old = "11".repeat(32);
    await writeFile(file, `${JSON.stringify({ edgeOriginToken: { current: old } })}\n`);
    await writeFakeState(paths);

    const host = new AzurePipelines();
    const { calls } = host;
    const hold = new FakeHold((step) => calls.push(`app ${step}`));
    const remote = (address: string): RemoteExec => ({
      host: address,
      run: async (command, options) => {
        const answer = hold.answer(command, options?.input);
        if (answer !== undefined) return answer;
        calls.push(
          options?.input?.includes(old) ? "server takes both" : "server takes the new one",
        );
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    let sent = old;
    const edgeFetch: FetchLike = async (url, init) => {
      if (init?.method === "POST") {
        sent = (JSON.parse(String(init.body)) as { ActionParameter2: string }).ActionParameter2;
        calls.push("edge sends the new one");
        return new Response(null, { status: 201 });
      }
      if (!String(url).includes("/pullzone/")) return new Response("not found", { status: 404 });
      const rule = {
        Guid: "guid-1",
        ActionType: 6,
        ActionParameter1: "X-OpsCrew-Origin-Token",
        ActionParameter2: sent,
        Description: "OpsCrew origin verification header",
        Enabled: true,
        Triggers: [{ Type: 0, PatternMatches: ["*"], Parameter1: "" }],
      };
      return Response.json({ Id: 55, Name: "opscrew-shop", EdgeRules: [rule] });
    };
    const engine = new FakeEngine({ outputs: { bunny_pullzone_id: 55 } });
    engine.output = async () => engine.outputs;
    const { ctx, github } = context(p, {
      services: {
        provision: {
          gitPlatform: host.client,
          remote,
          edgeFetch,
          sleep: async () => {},
          engine: async () => engine,
        },
      },
    });
    expect(await run(ctx, "rotate", "edge-origin-token"), ctx.errors).toBe(0);
    expect(calls).toEqual([
      "app hold",
      "secret OPSCREW_EDGE_ORIGIN_TOKEN",
      "server takes both",
      "edge sends the new one",
      "server takes the new one",
      "secret OPSCREW_EDGE_ORIGIN_TOKEN",
      "app release",
    ]);
    expect(JSON.parse(await readFile(file, "utf8")).edgeOriginToken).toEqual({ current: sent });
    expect(sent).not.toBe(old);
    expect(ctx.output + ctx.errors).not.toContain(sent);
    expect(host.changes).toEqual([expect.stringContaining("rotated edge-origin-token of shop")]);
    expect(github.secrets.size).toBe(0);
  });

  it("registry-token on Azure DevOps stores the login set here and proposes its record (#763)", async () => {
    const { p, host, services } = await onAzure();
    const token = fakeSecret("generic-password", "cli-dispatch-registry");
    p.env.OPSCREW_REGISTRY_USER = "acme";
    p.env.OPSCREW_REGISTRY_TOKEN = token;
    const { ctx } = context(p, { services });
    expect(await run(ctx, "rotate", "registry-token"), ctx.errors).toBe(0);
    expect(host.calls).toEqual([
      "secret OPSCREW_REGISTRY_USER",
      "secret OPSCREW_REGISTRY_TOKEN",
      "run",
    ]);
    expect(host.changes).toHaveLength(1);
    expect(ctx.output + ctx.errors).not.toContain(token);
  });

  it("services in Portainer reach the Portainer rotation", async () => {
    const { p } = await setup(portainerPlan());
    const { ctx } = context(p);
    expect(await run(ctx, "rotate", "db")).not.toBe(0);
    expect(ctx.errors).toContain("OpsCrew does not know how to reach your Portainer");
  });

  it("services on this computer reach its rotation, with no GitHub repository", async () => {
    project = await withEnvironments({ dev: localPlan("dev") });
    const dev = resolveProjectPaths(project.root, { env: project.env, environment: "dev" });
    await mkdir(dev.projectHomeDir, { recursive: true });
    await writeFile(
      path.join(dev.projectHomeDir, "generated_values.json"),
      `${JSON.stringify({ dbPassword: DB_PASSWORD })}\n`,
    );
    const ctx = projectContext(project, { services: { approvalHandler: new ApproveAll() } });
    expect(await run(ctx, "rotate", "db", "--env", "dev")).not.toBe(0);
    // The rotation on this computer reads the app's folder, and asks no GitHub repository.
    expect(ctx.errors).toContain("db.env in the app's folder on this computer");
    expect(ctx.errors).not.toContain("GitHub");
  });

  it("--drop-previous names the previous values through dropPreviousNames", async () => {
    const { p } = await setup(testPlan({ deployed: true, userSecret: false }));
    const { ctx } = context(p);
    expect(await run(ctx, "rotate", "app", "--drop-previous")).not.toBe(0);
    expect(ctx.errors).toContain("keeps no previous value of APP_KEY and BETTER_AUTH_SECRET");
  });

  it("--all rotates the app's own secrets in one plan, typed name once, and lists no app:*", async () => {
    const base = sitePlan({ render: "ssr", deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [
          { name: "SESSION_SECRET", secret: true, source: "generated" },
          { name: "CRON_SECRET", secret: true, source: "generated" },
        ],
      },
    });
    const { p, paths } = await setup(plan);
    await writeFile(
      path.join(paths.projectHomeDir, "generated_values.json"),
      `${JSON.stringify({ env: { SESSION_SECRET, CRON_SECRET: fakeSecret("generic-password", "cli-cron") } })}\n`,
    );
    const approvals = new ApproveAll();
    const refused = context(p, { approvals }).ctx;
    expect(await run(refused, "rotate", "--all")).toBe(1);
    expect(refused.errors).toContain("add --confirm example-app");
    const hash = /Rotation hash: ([0-9a-f]{64})/.exec(refused.output)?.[1] as string;
    expect(hash, refused.output).toMatch(/^[0-9a-f]{64}$/);
    // One plan for both secrets, with the typed name once.
    expect(refused.output).toContain("app:SESSION_SECRET");
    expect(refused.output).toContain("app:CRON_SECRET");

    const { ctx, github } = context(p, { approvals });
    expect(
      await run(ctx, "rotate", "--all", "--confirm", "example-app", "--approve", hash),
      ctx.errors,
    ).toBe(0);
    expect(ctx.output.match(/confirmed with --confirm example-app/g)).toHaveLength(1);
    expect(github.dispatches).toHaveLength(1);
    // Nothing is left to rotate one by one: no app:* is named after the plan.
    expect(ctx.output).not.toContain("Next:");
  });

  it("device:<name> --qr draws the new configuration as a QR code, never its key", async () => {
    const { p, paths } = await setup(testPlan({ deployed: true, userSecret: false }));
    const { vpn, keys } = await vpnServices(paths);
    const added = context(p, { services: { vpn } }).ctx;
    expect(await run(added, "vpn", "add", "laptop"), added.errors).toBe(0);

    const { ctx } = context(p, { services: { vpn } });
    expect(await run(ctx, "rotate", "device:laptop", "--qr"), ctx.errors).toBe(0);
    expect(ctx.output).toContain("Scan it in the WireGuard app");
    expect(ctx.output).toMatch(/[▀▄█]{10}/);
    for (const pair of keys.made) expect(ctx.output).not.toContain(pair.privateKey);
  });

  it("grant:<device>/<service> shows the new password once", async () => {
    const { p, paths } = await setup(testPlan({ deployed: true, userSecret: false }));
    const { vpn } = await vpnServices(paths);
    const added = context(p, { services: { vpn } }).ctx;
    expect(await run(added, "vpn", "add", "laptop"), added.errors).toBe(0);
    const granted = context(p, { services: { vpn } }).ctx;
    expect(await run(granted, "vpn", "grant", "laptop", "db"), granted.errors).toBe(0);
    const old = /Password: (\S+)/.exec(granted.output)?.[1] as string;

    const { ctx } = context(p, { services: { vpn } });
    expect(await run(ctx, "rotate", "grant:laptop/db"), ctx.errors).toBe(0);
    expect(ctx.output.split("Password: ")).toHaveLength(2);
    const fresh = /Password: (\S+)/.exec(ctx.output)?.[1] as string;
    expect(fresh).toMatch(/^[A-Za-z0-9]{16,}$/);
    expect(fresh).not.toBe(old);
  });

  it("on this computer without a repository, writes the record and says to commit it", async () => {
    project = await withEnvironments({ dev: localPlan("dev") });
    const paths = resolveProjectPaths(project.root, { env: project.env, environment: "dev" });
    await mkdir(path.dirname(paths.files.statePassphrase), { recursive: true });
    await writeFile(paths.files.statePassphrase, `${fakeSecret("generic-password", "cli-pass")}\n`);
    const ctx = projectContext(project, {
      services: {
        approvalHandler: new ApproveAll(),
        provision: { engine: async () => new FakeEngine() },
      },
    });
    expect(await run(ctx, "rotate", "state-passphrase", "--env", "dev"), ctx.errors).toBe(0);
    expect(ctx.output).toContain("commit opscrew/credentials.yaml");
    expect(
      await readFile(path.join(project.root, "opscrew", "credentials.yaml"), "utf8"),
    ).toContain("state-passphrase:");
  });
});

describe("a mail server's passwords (103)", () => {
  it("are not rotated: the command says how to change them in mailcow", async () => {
    const close = setMailServerEnabledForTests(true);
    try {
      const { healthPath: _path, port: _port, ...app } = testPlan().app;
      const base = testPlan({ domain: "mail.example.com", deployed: true });
      const { p } = await setup(
        DeployPlanSchema.parse({
          ...base,
          app: { ...app, name: "post", env: [], healthCheck: { kind: "process" } },
          services: [],
          codeChanges: [],
          deploy: { strategy: "recreate" },
          security: { ...base.security, httpAllowedFrom: "any" },
          dns: { ...base.dns, domain: "mail.example.com", zone: "example.com", proxied: false },
          mailServer: {
            runtime: "mailcow",
            hostname: "mail.example.com",
            domain: "example.com",
            timezone: "Europe/Berlin",
          },
        }),
      );
      const approvals = new ApproveAll();
      const { ctx } = context(p, { approvals });
      const code = await run(ctx, "rotate", "mailcow");
      expect(code).not.toBe(0);
      expect(ctx.errors).toContain("OpsCrew doesn't rotate mailcow's passwords");
      expect(ctx.errors).toContain("https://mail.example.com/admin");
      expect(approvals.requests).toEqual([]);
    } finally {
      close();
    }
  });
});
