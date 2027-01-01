import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type ApplyOptions,
  type ApplyResult,
  type CanaryStatus,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import {
  CANARY_INPUTS,
  checkEnvironmentKey,
  DEPLOY_PAUSED_VARIABLE,
  IMAGES,
  ROLLBACK_INPUTS,
} from "@opscrew/iac-templates";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import type { DriftReport } from "../drift";
import { gitBlobSha } from "../promote/shared";
import {
  createTestPhaseDeps,
  DEPLOYED_AT,
  FakeGitHub,
  ScriptedApprovalHandler,
  ScriptedRunner,
  testPlan,
} from "../testing";
import {
  type CanaryGitHubApi,
  type CanaryServices,
  canaryStatus,
  canaryStatusReport,
  runCanary,
  unfinishedPromotionLines,
} from "./canary";

const REPO = "ghcr.io/acme/shop";
const SHA = "c".repeat(64);
const DIGEST = `${REPO}@sha256:${SHA}`;
const WORKFLOW_CONTENT = "name: OpsCrew deploy\non: workflow_dispatch\n";

let tempRoot: string | undefined;
afterEach(async () => {
  if (tempRoot !== undefined) {
    await rm(tempRoot, { recursive: true, force: true });
    tempRoot = undefined;
  }
});

function idleStatus(app: string): CanaryStatus {
  return {
    app,
    activeTargets: ["shop-app-1:3000"],
    rolloutEnabled: false,
    rolloutPercentage: 0,
    rolloutTargets: [],
    canaryContainer: null,
    canaryRunning: false,
    canaryImage: null,
    canaryRestarts: 0,
  };
}

function runningStatus(app: string, overrides: Partial<CanaryStatus> = {}): CanaryStatus {
  return {
    app,
    activeTargets: ["shop-app-1:3000"],
    rolloutEnabled: true,
    rolloutPercentage: 25,
    rolloutTargets: ["shop-canary-1:3000"],
    canaryContainer: "shop-canary-1",
    canaryRunning: true,
    canaryImage: DIGEST,
    canaryRestarts: 0,
    ...overrides,
  };
}

/** Real `FakeGitHub` subclass covering all `CanaryGitHubApi` methods and capturing workflow inputs. */
class FakeCanaryGitHub extends FakeGitHub implements CanaryGitHubApi {
  readonly workflowFiles = new Map<string, string>();
  readonly dispatchedCalls: Array<{
    workflowFile: string;
    ref: string;
    inputs: Record<string, string> | undefined;
  }> = [];
  nextRunId = 100;

  override async fileSha(_owner: string, _repo: string, path: string, _ref: string) {
    const content = this.workflowFiles.get(path);
    return content === undefined ? undefined : gitBlobSha(content);
  }

  override async dispatchWorkflow(
    _owner: string,
    _repo: string,
    workflowFile: string,
    ref: string,
    inputs?: Record<string, string>,
    onAccepted?: () => Promise<void>,
  ) {
    const runId = this.nextRunId++;
    this.dispatches.push({ workflowFile, ref });
    this.dispatchedCalls.push({ workflowFile, ref, inputs });
    await onAccepted?.();
    return { runId, url: `https://github.com/acme/shop/actions/runs/${runId}` };
  }

  async waitForWorkflowRun(_owner: string, _repo: string, options: { runId: number }) {
    return {
      id: options.runId,
      status: "completed" as const,
      conclusion: "success" as const,
      htmlUrl: `https://github.com/acme/shop/actions/runs/${options.runId}`,
      createdAt: "2026-12-03T18:00:00Z",
      headSha: "a".repeat(40),
    };
  }

  override async taggedDigest() {
    return undefined;
  }
  override async imageFacts() {
    return undefined;
  }
  override async workflowRun() {
    return undefined;
  }
  async getWorkflowRun(_owner: string, _repo: string, runId: number) {
    return this.waitForWorkflowRun("acme", "shop", { runId });
  }
  async pagesRuns() {
    return [];
  }
  /** How the runs' deploy job ended. */
  deployJob: string | null = "success";
  async runAttemptJobs() {
    return [{ name: "Deploy to the server", conclusion: this.deployJob }];
  }
  async rerunWorkflowRun() {}
  override async runArtifacts() {
    return [];
  }
  async listCheckRuns() {
    return [];
  }
}

const cleanDrift = async (): Promise<DriftReport> => ({
  drift: [],
  pending: [],
  files: { created: [], changed: [] },
  foreignDnsRecords: [],
  clean: true,
  checkedAt: "2026-12-03T18:00:00Z",
  provider: "hetzner",
});

function gitOriginRunner(): ScriptedRunner {
  return new ScriptedRunner((cmd, args) => {
    if (cmd === "git" && args.includes("get-url")) {
      return { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `unexpected: ${cmd} ${args.join(" ")}` };
  });
}

async function writeWorkflow(root: string, plan: DeployPlan, github: FakeCanaryGitHub) {
  const abs = join(root, plan.cicd.workflowPath);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, WORKFLOW_CONTENT, "utf8");
  github.workflowFiles.set(plan.cicd.workflowPath, WORKFLOW_CONTENT);
}

/** A provisioned plan with canaries on, whose app also runs on the copy server `web2`. */
function twoServerPlan(): DeployPlan {
  const base = testPlan();
  const key = () => randomBytes(32).toString("base64");
  return {
    ...base,
    scaling: { canary: { enabled: true } },
    app: { ...base.app, servers: ["web2"] },
    servers: [
      {
        name: "web2",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "fsn1",
          serverType: "cx22",
          backups: false,
        },
      },
    ],
    network: {
      range: "10.200.4.0/24",
      members: [
        { name: "app", address: "10.200.4.1", port: 51820, publicKey: key() },
        { name: "web2", address: "10.200.4.2", port: 51820, publicKey: key() },
      ],
      devices: [],
      grants: [],
      publicSsh: true,
    },
    deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
  };
}

/** `runCanary`'s services for the two servers, each with the status `statuses` gives it. */
function twoServers(statuses: Record<string, CanaryStatus | Error>) {
  const applied: HostPlan[] = [];
  const services: CanaryServices = {
    expectedImageRepo: REPO,
    github: null,
    remote: async (server) => ({
      host: server,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    }),
    readStatus: async (remote) => {
      const status = statuses[remote.host];
      if (status === undefined || status instanceof Error) {
        throw status ?? new Error(`no status for ${remote.host}`);
      }
      return status;
    },
    apply: async (_remote, plan, options): Promise<ApplyResult> => {
      if (options.approvedHash !== hostPlanHash(plan)) throw new Error("hash mismatch");
      applied.push(plan);
      return { applied: ["canary-rollout"], skipped: [] };
    },
  };
  return { applied, services };
}

describe("who a canary is read and changed as (#784)", () => {
  const own = {
    provider: "own",
    mode: "vps-compose",
    arch: "amd64",
    access: "public",
    edge: "kamal-proxy",
  } as const;
  const planOn = (target: DeployPlan["target"]): DeployPlan => {
    const base = testPlan();
    return {
      ...base,
      target,
      scaling: { canary: { enabled: true } },
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    };
  };
  const cloud = testPlan().target;
  if (cloud.provider === "own") throw new Error("testPlan runs on a cloud server");

  it.each([
    ["a server OpsCrew created", cloud, { runAs: "login" }],
    ["your own server", own, { rootImage: IMAGES.caddy.ref }],
    [
      "another app's server, as a second app",
      { ...own, shares: { app: "first", provider: "hetzner" } },
      { runAs: "login" },
    ],
  ] as [string, DeployPlan["target"], { runAs?: "login"; rootImage?: string }][])(
    "on %s: status, set, promote and abort",
    async (_where, target, access) => {
      const deps = await createTestPhaseDeps({
        approvalHandler: new ScriptedApprovalHandler(() => true),
        runner: gitOriginRunner(),
      });
      tempRoot = deps.paths.root;
      const plan = planOn(target);
      await writeArtifact("plan", deps.paths.files.plan, plan);
      const github = new FakeCanaryGitHub();
      await writeWorkflow(deps.paths.root, plan, github);
      const { services } = twoServers({ app: runningStatus("shop") });
      const reads: unknown[] = [];
      const applies: { runAs: unknown; rootImage: string | undefined }[] = [];
      const recording: CanaryServices = {
        ...services,
        github,
        drift: cleanDrift,
        readStatus: async (_remote, app, options) => {
          reads.push(options);
          return runningStatus(app);
        },
        apply: async (_remote, hostPlan, options) => {
          applies.push({
            runAs: hostPlan.steps[0]?.params.runAs,
            rootImage: options.rootImage,
          });
          return { applied: ["canary-rollout"], skipped: [] };
        },
      };
      await canaryStatus(deps, recording);
      await runCanary(deps, { action: "set", percent: 50, services: recording });
      await runCanary(deps, { action: "promote", services: recording });
      await runCanary(deps, { action: "abort", services: recording });
      expect(reads).toEqual(Array(4).fill({ server: "app", ...access }));
      // Docker makes an own server's login root only in a pinned image; the login step needs none.
      expect(applies).toEqual(Array(3).fill({ runAs: access.runAs, rootImage: IMAGES.caddy.ref }));
    },
  );
});

describe("the canary's image in the plans of set and abort (#605)", () => {
  const OTHER = `${REPO}@sha256:${"e".repeat(64)}`;
  const setup = async (allow: (planHash: string | undefined) => boolean = () => true) => {
    const handler = new ScriptedApprovalHandler((request) => allow(request.planHash));
    const deps = await createTestPhaseDeps({
      approvalHandler: handler,
      runner: gitOriginRunner(),
    });
    tempRoot = deps.paths.root;
    await writeArtifact("plan", deps.paths.files.plan, twoServerPlan());
    return { deps, handler };
  };

  it("names each server's own canary, in its plan and in the result", async () => {
    const { deps, handler } = await setup();
    const { applied, services } = twoServers({
      app: runningStatus("shop"),
      web2: runningStatus("shop", { canaryImage: OTHER }),
    });
    for (const action of ["set", "abort"] as const) {
      applied.length = 0;
      const planned = await runCanary(deps, { action, percent: 50, planOnly: true, services });
      expect(applied).toEqual([]);
      expect(planned.applied).toBe(false);
      expect(planned.hostPlans).toEqual([
        {
          server: "app",
          image: DIGEST,
          hash: planned.hostPlanHashes[0],
          title: expect.any(String),
        },
        {
          server: "web2",
          image: OTHER,
          hash: planned.hostPlanHashes[1],
          title: expect.any(String),
        },
      ]);
      expect(planned.hostPlans?.[0]?.title).toContain(DIGEST);
      expect(planned.hostPlans?.[1]?.title).toContain(OTHER);
      expect(planned.approveCommand).toBe(
        `opscrew canary ${action}${action === "set" ? " --percent 50" : ""} --approve ${planned.hostPlanHashes[0]} --approve ${planned.hostPlanHashes[1]}`,
      );
      const done = await runCanary(deps, { action, percent: 50, services });
      expect(done.hostPlanHashes).toEqual(planned.hostPlanHashes);
      expect(applied.map((plan) => plan.steps[0]?.params.image)).toEqual([DIGEST, OTHER]);
    }
    expect(handler.requests[1]?.title).toContain(OTHER);
  });

  it("refuses with --image, before anything changes, when one server's canary is another", async () => {
    const { deps, handler } = await setup();
    const { applied, services } = twoServers({
      app: runningStatus("shop"),
      web2: runningStatus("shop", { canaryImage: OTHER }),
    });
    for (const action of ["set", "abort"] as const) {
      await expect(
        runCanary(deps, { action, percent: 50, image: DIGEST, services }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(new RegExp(`server web2 runs ${OTHER}`)),
      });
      await expect(
        runCanary(deps, { action, percent: 50, image: `${REPO}:latest`, services }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(applied).toEqual([]);
    expect(handler.requests).toEqual([]);
  });

  it("takes --image when every canary runs that digest", async () => {
    const { deps } = await setup();
    const { applied, services } = twoServers({
      app: runningStatus("shop"),
      web2: runningStatus("shop"),
    });
    const planned = await runCanary(deps, {
      action: "set",
      percent: 50,
      image: DIGEST,
      planOnly: true,
      services,
    });
    expect(planned.approveCommand).toContain(`--percent 50 --image ${DIGEST} --approve `);
    // The option changes no plan: the image is in it either way.
    const without = await runCanary(deps, { action: "set", percent: 50, services });
    expect(without.hostPlanHashes).toEqual(planned.hostPlanHashes);
    expect(applied).toHaveLength(2);
  });

  it("changes no server until every server's plan is approved", async () => {
    let first: string | undefined;
    const { deps } = await setup((hash) => {
      first ??= hash;
      return hash === first;
    });
    const { applied, services } = twoServers({
      app: runningStatus("shop"),
      web2: runningStatus("shop", { canaryImage: OTHER }),
    });
    await expect(runCanary(deps, { action: "abort", services })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      // The command to run next approves the first server's plan as well.
      hint: expect.stringMatching(/opscrew canary abort --approve [0-9a-f]{64} --approve /),
    });
    expect(applied).toEqual([]);
  });

  it("makes no plan of set without a canary whose digest it can name on every server", async () => {
    const { deps, handler } = await setup();
    const cases: Array<[CanaryStatus | Error, RegExp]> = [
      [idleStatus("shop"), /No canary was found on server web2/],
      [
        runningStatus("shop", { canaryImage: `${REPO}:latest` }),
        /server web2 runs ghcr\.io\/acme\/shop:latest, which names no digest/,
      ],
      [new Error("app-proxy is down"), /app-proxy is down/],
    ];
    for (const [web2, message] of cases) {
      const { applied, services } = twoServers({ app: runningStatus("shop"), web2 });
      await expect(runCanary(deps, { action: "set", percent: 50, services })).rejects.toThrow(
        message,
      );
      expect(applied).toEqual([]);
    }
    expect(handler.requests).toEqual([]);
  });

  it("aborts what it can't name: no canary, a tag, or a server it can't read", async () => {
    const { deps } = await setup();
    const cases: Array<[CanaryStatus | Error, string]> = [
      [idleStatus("shop"), "none"],
      [runningStatus("shop", { canaryImage: `${REPO}:latest` }), "unknown"],
      [new Error("app-proxy is down"), "unknown"],
    ];
    for (const [web2, image] of cases) {
      const { applied, services } = twoServers({ app: runningStatus("shop"), web2 });
      const done = await runCanary(deps, { action: "abort", services });
      expect(done.hostPlans?.map((plan) => plan.image)).toEqual([DIGEST, image]);
      expect(applied.map((plan) => plan.steps[0]?.params.image)).toEqual([DIGEST, image]);
      // --image: a server without a canary is fine, one that can't be checked is not.
      const checked = runCanary(deps, { action: "abort", image: DIGEST, services });
      if (image === "none") await expect(checked).resolves.toMatchObject({ applied: true });
      else await expect(checked).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    }
  });

  const github = async (root: string) => {
    const fake = new FakeCanaryGitHub();
    await writeWorkflow(root, twoServerPlan(), fake);
    return fake;
  };

  it("refuses promote before anything changes when a server runs another canary or none", async () => {
    const { deps, handler } = await setup();
    const fake = await github(deps.paths.root);
    const cases: Array<[CanaryStatus, RegExp]> = [
      [runningStatus("shop", { canaryImage: OTHER }), new RegExp(`server web2 runs ${OTHER}`)],
      [idleStatus("shop"), /No canary was found on server web2/],
      [
        runningStatus("shop", { canaryImage: `${REPO}:latest` }),
        /server web2 runs ghcr\.io\/acme\/shop:latest, which names no digest/,
      ],
      // It was promoted there once, but another image.
      [{ ...idleStatus("shop"), promotedImage: OTHER }, /No canary was found on server web2/],
    ];
    for (const [web2, message] of cases) {
      const { applied, services } = twoServers({ app: runningStatus("shop"), web2 });
      for (const planOnly of [true, false]) {
        await expect(
          runCanary(deps, {
            action: "promote",
            planOnly,
            services: { ...services, github: fake, drift: cleanDrift },
          }),
        ).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
          message: expect.stringMatching(message),
        });
      }
      expect(applied).toEqual([]);
    }
    expect(handler.requests).toEqual([]);
    expect(fake.dispatchedCalls).toEqual([]);
  });

  it("takes --image on promote, and refuses when the canaries run another", async () => {
    const { deps } = await setup();
    const { applied, services } = twoServers({
      app: runningStatus("shop"),
      web2: runningStatus("shop"),
    });
    const planned = await runCanary(deps, {
      action: "promote",
      image: DIGEST,
      planOnly: true,
      services,
    });
    expect(planned.approveCommand).toContain(`opscrew canary promote --image ${DIGEST} --approve `);
    await expect(
      runCanary(deps, { action: "promote", image: OTHER, planOnly: true, services }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/server app runs .*server web2 runs /),
    });
    await expect(
      runCanary(deps, { action: "promote", image: `${REPO}:latest`, services }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(applied).toEqual([]);
  });

  it("finishes a promote that stopped half-way, with the hashes approved before", async () => {
    const { deps } = await setup();
    const fake = await github(deps.paths.root);
    const statuses: Record<string, CanaryStatus> = {
      app: runningStatus("shop"),
      web2: runningStatus("shop"),
    };
    const { services } = twoServers(statuses);
    services.github = fake;
    services.drift = cleanDrift;
    let broken = true;
    services.apply = async (remote): Promise<ApplyResult> => {
      if (remote.host === "web2" && broken) throw new Error("web2 went away");
      if (statuses[remote.host]?.canaryImage === null) {
        return { applied: [], skipped: ["canary-rollout"] };
      }
      statuses[remote.host] = { ...idleStatus("shop"), promotedImage: DIGEST };
      return { applied: ["canary-rollout"], skipped: [] };
    };
    const planned = await runCanary(deps, { action: "promote", planOnly: true, services });
    await expect(runCanary(deps, { action: "promote", services })).rejects.toThrow(
      "web2 went away",
    );
    expect(fake.dispatchedCalls).toEqual([]);

    broken = false;
    const finished = await runCanary(deps, { action: "promote", services });
    expect(finished.hostPlanHashes).toEqual(planned.hostPlanHashes);
    expect(finished).toMatchObject({ applied: true, promotedDigest: `sha256:${SHA}` });
    expect(fake.dispatchedCalls).toHaveLength(1);

    // It stopped after the last server and before the deploy: the servers say which image.
    const again = await runCanary(deps, { action: "promote", services });
    expect(again).toMatchObject({ applied: true, promotedDigest: `sha256:${SHA}` });
    expect(fake.dispatchedCalls).toHaveLength(2);

    // Deployed on app already, not yet on web2.
    statuses.app = { ...idleStatus("shop"), releaseImage: DIGEST };
    await runCanary(deps, { action: "promote", services });
    expect(fake.dispatchedCalls).toHaveLength(3);

    // Deployed everywhere: nothing is left to promote.
    statuses.web2 = { ...idleStatus("shop"), releaseImage: DIGEST };
    await expect(runCanary(deps, { action: "promote", services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
    });
    expect(fake.dispatchedCalls).toHaveLength(3);
  });

  it("still aborts on the servers it reaches when another can't be reached", async () => {
    const { deps } = await setup();
    const { applied, services } = twoServers({ app: runningStatus("shop") });
    const remote = services.remote;
    services.remote = async (server) => {
      if (server === "web2" || remote === undefined) throw new Error("web2 is unreachable");
      return remote(server);
    };
    services.apply = async (shell, plan): Promise<ApplyResult> => {
      await shell.run("true");
      applied.push(plan);
      return { applied: ["canary-rollout"], skipped: [] };
    };
    await expect(runCanary(deps, { action: "abort", services })).rejects.toThrow(
      "web2 is unreachable",
    );
    expect(applied.map((plan) => plan.steps[0]?.params.server)).toEqual(["app"]);
    const saved = await readArtifact("plan", deps.paths.files.plan);
    expect(saved.approvals).toHaveLength(1);
  });

  it("goes on with the abort after a server where it fails, and names each one (#611, finding 4)", async () => {
    const { deps } = await setup();
    const { applied, services } = twoServers({
      app: runningStatus("shop"),
      web2: runningStatus("shop"),
    });
    const down = new Set(["app"]);
    services.apply = async (shell, plan): Promise<ApplyResult> => {
      if (down.has(shell.host)) throw new Error(`${shell.host} is unreachable.`);
      applied.push(plan);
      return { applied: ["canary-rollout"], skipped: [] };
    };
    await expect(runCanary(deps, { action: "abort", services })).rejects.toMatchObject({
      message: "The canary was not aborted on server app (app is unreachable). It is done on web2.",
      hint: expect.stringContaining("`opscrew canary abort`"),
    });
    expect(applied.map((plan) => plan.steps[0]?.params.server)).toEqual(["web2"]);
    expect((await readArtifact("plan", deps.paths.files.plan)).approvals).toHaveLength(1);

    down.add("web2");
    await expect(runCanary(deps, { action: "abort", services })).rejects.toMatchObject({
      message:
        "The canary was not aborted on server app (app is unreachable), server web2 (web2 is unreachable). It is done on no server.",
    });
    // Only an abort: a set or a promote stops where it fails.
    applied.length = 0;
    down.delete("web2");
    await expect(runCanary(deps, { action: "set", percent: 50, services })).rejects.toThrow(
      "app is unreachable",
    );
    expect(applied).toEqual([]);
  });

  it("refuses to raise the share of a stopped canary (#611, finding 5)", async () => {
    const { deps, handler } = await setup();
    const { applied, services } = twoServers({
      app: runningStatus("shop"),
      web2: runningStatus("shop", { canaryRunning: false }),
    });
    for (const image of [undefined, DIGEST]) {
      await expect(
        runCanary(deps, {
          action: "set",
          percent: 50,
          ...(image === undefined ? {} : { image }),
          services,
        }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("The canary on server web2 is stopped"),
        hint: expect.stringContaining("`opscrew canary abort`"),
      });
    }
    // A stopped canary is what an abort is for.
    await expect(runCanary(deps, { action: "abort", services })).resolves.toMatchObject({
      abortedOn: ["app", "web2"],
      clearedOn: [],
    });
    expect(applied).toHaveLength(2);
    expect(handler.requests).toHaveLength(2);
  });

  it("refuses to promote or raise a canary that keeps restarting (#611, finding 15)", async () => {
    const { deps, handler } = await setup();
    const fake = await github(deps.paths.root);
    const cases: Array<[Partial<CanaryStatus>, RegExp]> = [
      [{ canaryRestarting: true, canaryRestarts: 7 }, /web2 is restarting \(7 restarts\)/],
      [{ canaryRestarts: 1, canaryUpSeconds: 119 }, /web2 restarted 1 time, .*2 minutes/],
      [{ canaryRestarts: 1 }, /web2 restarted 1 time/],
      [{ canaryHealth: "unhealthy" }, /web2 is unhealthy/],
    ];
    for (const [web2, message] of cases) {
      const { applied, services } = twoServers({
        app: runningStatus("shop"),
        web2: runningStatus("shop", web2),
      });
      const all = { ...services, github: fake, drift: cleanDrift };
      for (const options of [{ action: "promote" }, { action: "set", percent: 50 }] as const) {
        await expect(runCanary(deps, { ...options, services: all })).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
          message: expect.stringMatching(message),
          hint: expect.stringContaining("opscrew canary abort"),
        });
      }
      expect(applied).toEqual([]);
      // Fewer visitors, or none, always.
      await runCanary(deps, { action: "set", percent: 10, services: all });
      await runCanary(deps, { action: "abort", services: all });
      expect(applied).toHaveLength(4);
    }
    expect(handler.requests).toHaveLength(16);
    expect(fake.dispatchedCalls).toEqual([]);
  });

  it("goes on with a canary that restarted once and runs since, naming the count (#611, finding 15)", async () => {
    const { deps } = await setup();
    const fake = await github(deps.paths.root);
    const { applied, services } = twoServers({
      app: runningStatus("shop"),
      web2: runningStatus("shop", {
        canaryRestarts: 1,
        canaryUpSeconds: 120,
        canaryHealth: "healthy",
      }),
    });
    const all = { ...services, github: fake, drift: cleanDrift };
    const result = await runCanary(deps, { action: "promote", services: all });
    expect(result.hostPlans?.map(({ title }) => title)).toEqual([
      expect.not.stringContaining("restarted"),
      expect.stringContaining("restarted 1 time"),
    ]);
    expect(applied.map((plan) => plan.steps[0]?.params.restarts)).toEqual([undefined, 1]);
  });

  it("says on which servers a canary was there to abort (#611, finding 7)", async () => {
    const { deps } = await setup();
    const { services } = twoServers({ app: idleStatus("shop"), web2: runningStatus("shop") });
    expect(await runCanary(deps, { action: "abort", services })).toMatchObject({
      applied: true,
      abortedOn: ["web2"],
      clearedOn: ["app"],
    });
    services.apply = async () => ({ applied: [], skipped: ["canary-rollout"] });
    expect(await runCanary(deps, { action: "abort", services })).toMatchObject({
      applied: false,
      abortedOn: [],
      clearedOn: [],
    });
  });

  it("counts a copy's promotion only while the app server's does (#611, finding 3)", async () => {
    const { deps } = await setup();
    const fake = await github(deps.paths.root);
    const old = { ...idleStatus("shop"), releaseImage: OTHER };
    // Promoted and deployed, then rolled back: only the copy's file still looks as before.
    const statuses: Record<string, CanaryStatus> = {
      app: old,
      web2: { ...old, promotedImage: DIGEST },
    };
    const { applied, services } = twoServers(statuses);
    services.github = fake;
    services.drift = cleanDrift;
    for (const image of [undefined, DIGEST]) {
      await expect(
        runCanary(deps, { action: "promote", ...(image === undefined ? {} : { image }), services }),
      ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    }
    expect((await canaryStatusReport(deps, services)).unfinishedPromotion).toBeUndefined();
    expect(applied).toEqual([]);
    expect(fake.dispatchedCalls).toEqual([]);

    // The app server's own promotion of that image counts, and so does its release.
    for (const app of [
      { ...old, promotedImage: DIGEST },
      { ...idleStatus("shop"), releaseImage: DIGEST },
    ]) {
      statuses.app = app;
      await runCanary(deps, { action: "promote", services });
    }
    expect(fake.dispatchedCalls).toHaveLength(2);
  });

  it("deploys a promoted canary of the running release's image too, for its values (#611, finding 16)", async () => {
    const { deps, handler } = await setup();
    const fake = await github(deps.paths.root);
    const release = { releaseImage: DIGEST };
    const statuses: Record<string, CanaryStatus> = {
      app: runningStatus("shop", release),
      web2: runningStatus("shop", release),
    };
    const { services } = twoServers(statuses);
    services.github = fake;
    services.drift = cleanDrift;
    services.apply = async (remote): Promise<ApplyResult> => {
      if (statuses[remote.host]?.canaryImage === null) {
        return { applied: [], skipped: ["canary-rollout"] };
      }
      statuses[remote.host] = { ...idleStatus("shop"), ...release, promotedImage: DIGEST };
      return { applied: ["canary-rollout"], skipped: [] };
    };
    const promoted = await runCanary(deps, { action: "promote", services });
    expect(promoted).toMatchObject({ applied: true, promotedDigest: `sha256:${SHA}` });
    expect(promoted.deployStatus).toBeDefined();
    expect(handler.requests).toHaveLength(2);
    expect(fake.dispatchedCalls).toHaveLength(1);
    // Status keeps its own rule: every server runs that image, so nothing is unfinished.
    expect((await canaryStatusReport(deps, services)).unfinishedPromotion).toBeUndefined();

    // Again: the servers are done, and the deploy starts again.
    const again = await runCanary(deps, { action: "promote", services });
    expect(again.applied).toBe(true);
    expect(fake.dispatchedCalls).toHaveLength(2);
  });

  it("says in the status which promotion is unfinished and what to run (#611, finding 6)", async () => {
    const { deps } = await setup();
    const old = { ...idleStatus("shop"), releaseImage: OTHER };
    const promoted = { ...old, promotedImage: DIGEST };
    const report = async (app: CanaryStatus, web2: CanaryStatus) =>
      (await canaryStatusReport(deps, twoServers({ app, web2 }).services)).unfinishedPromotion;

    const half = await report(promoted, runningStatus("shop"));
    expect(half).toEqual({
      image: DIGEST,
      promoted: ["app"],
      waiting: ["web2"],
      command: "opscrew canary promote",
    });
    expect(half === undefined ? [] : unfinishedPromotionLines(half)).toEqual([
      `Canary promotion: not finished for ${DIGEST} (done on server app, not done on server web2).`,
      "  Unless its deploy runs now, run `opscrew canary promote`.",
    ]);
    const undeployed = await report(promoted, promoted);
    expect(undeployed).toMatchObject({ promoted: ["app", "web2"], waiting: [] });
    expect(undeployed === undefined ? "" : unfinishedPromotionLines(undeployed)[0]).toContain(
      "its deploy has not finished",
    );
    // Deployed on app, not yet on web2.
    expect(await report({ ...idleStatus("shop"), releaseImage: DIGEST }, promoted)).toMatchObject({
      promoted: ["app", "web2"],
      command: "opscrew canary promote",
    });
    // A promote would be refused: only an abort is left.
    expect(await report(promoted, runningStatus("shop", { canaryImage: OTHER }))).toMatchObject({
      waiting: ["web2"],
      command: "opscrew canary abort",
    });
    expect(await report(promoted, old)).toMatchObject({ command: "opscrew canary abort" });
    // Nothing is unfinished: no canary, a running one, a release that finished.
    const deployed = { ...idleStatus("shop"), releaseImage: DIGEST };
    expect(await report(old, old)).toBeUndefined();
    expect(await report(runningStatus("shop"), runningStatus("shop"))).toBeUndefined();
    expect(await report(deployed, deployed)).toBeUndefined();
    // The canary had the running release's image: every server runs it already (finding 12).
    const same = { ...deployed, promotedImage: DIGEST };
    expect(await report(same, same)).toBeUndefined();
    expect(await report(deployed, same)).toBeUndefined();
    expect(await report(same, runningStatus("shop", { releaseImage: DIGEST }))).toMatchObject({
      waiting: ["web2"],
    });
  });
});

describe("058 runCanary & canaryStatus (Wave A)", () => {
  it("refuses unsupported targets (portainer, localhost, serverless, previews) and unprovisioned plans", async () => {
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    tempRoot = deps.paths.root;
    const base = testPlan();

    // 1. Unprovisioned server plan
    await writeArtifact("plan", deps.paths.files.plan, base);
    await expect(
      runCanary(deps, {
        action: "start",
        percent: 10,
        image: DIGEST,
        services: { expectedImageRepo: REPO, github: null },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    await expect(canaryStatus(deps)).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });

    // 2. Portainer target
    await writeArtifact("plan", deps.paths.files.plan, {
      ...base,
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 1,
        redeploy: "updater",
        web: { mode: "proxy", port: 8080 },
        arch: "amd64",
      },
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    });
    await expect(canaryStatus(deps)).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });

    // 3. Localhost target
    await writeArtifact("plan", deps.paths.files.plan, {
      ...base,
      target: {
        provider: "localhost",
        mode: "local-compose",
        arch: "amd64",
        ports: { https: 8443, http: 8080 },
        image: "local-build",
        edge: "caddy",
      },
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    });
    await expect(canaryStatus(deps)).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });

    // 4. Serverless target (cloudflare-workers)
    await writeArtifact("plan", deps.paths.files.plan, {
      ...base,
      target: {
        provider: "cloudflare-workers",
        mode: "workers-assets",
        worker: "shop",
        render: "static",
        notFound: "404-page",
        workersDev: true,
        previewUrls: false,
        site: { tool: "none", outputDir: "dist" },
      },
      dns: { ...base.dns, provider: "cloudflare", domain: "shop.example.com", proxied: true },
      services: [],
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    });
    await expect(canaryStatus(deps)).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });

    // 5. Preview environment
    await writeArtifact("plan", deps.paths.files.plan, {
      ...base,
      app: { ...base.app, name: `${base.app.name}-previews` },
      dns: { ...base.dns, provider: "cloudflare", zone: "example.com", proxied: true },
      security: { ...base.security, httpAllowedFrom: "edge" },
      environment: {
        name: "previews",
        deploySource: { from: "main" },
        runner: "github",
        previews: { domain: "preview.example.com", cap: 3, lifetimeDays: 7 },
      },
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    });
    await expect(canaryStatus(deps)).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
  });

  it("refuses canary start when scaling.canary.enabled is not true and says to run opscrew provision", async () => {
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
      runner: gitOriginRunner(),
    });
    tempRoot = deps.paths.root;
    const base = testPlan();
    await writeArtifact("plan", deps.paths.files.plan, {
      ...base,
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    });

    await expect(
      runCanary(deps, {
        action: "start",
        percent: 10,
        image: DIGEST,
        services: { github: new FakeCanaryGitHub(), drift: cleanDrift },
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining("opscrew provision"),
    });
  });

  it("refuses foreign registry images on start because the canary container gets app.env", async () => {
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
      runner: gitOriginRunner(),
    });
    tempRoot = deps.paths.root;
    const base = testPlan();
    await writeArtifact("plan", deps.paths.files.plan, {
      ...base,
      scaling: { canary: { enabled: true } },
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    });

    const github = new FakeCanaryGitHub();
    await expect(
      runCanary(deps, {
        action: "start",
        percent: 10,
        image: `ghcr.io/evil/other@sha256:${SHA}`,
        services: { github, drift: cleanDrift },
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    await expect(
      runCanary(deps, {
        action: "start",
        percent: 10,
        image: `docker.io/acme/shop@sha256:${SHA}`,
        services: { github, drift: cleanDrift },
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("refuses start, set, and promote while a deploy workflow is running, but NEVER blocks abort", async () => {
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
      runner: gitOriginRunner(),
    });
    tempRoot = deps.paths.root;
    const base = testPlan();
    const plan = {
      ...base,
      scaling: { canary: { enabled: true } },
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    };
    await writeArtifact("plan", deps.paths.files.plan, plan);

    const github = new FakeCanaryGitHub();
    await writeWorkflow(deps.paths.root, plan, github);
    github.workflowRuns = [
      {
        id: 42,
        status: "in_progress",
        conclusion: null,
        htmlUrl: "https://github.com/acme/shop/actions/runs/42",
        createdAt: "2026-12-03T18:00:00Z",
        headSha: "a".repeat(40),
      },
    ];

    const applied: HostPlan[] = [];
    const services: CanaryServices = {
      github,
      drift: cleanDrift,
      remote: async (server: string): Promise<RemoteExec> => ({
        host: server,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      }),
      apply: async (_r: RemoteExec, hp: HostPlan): Promise<ApplyResult> => {
        applied.push(hp);
        return { applied: ["canary-rollout"], skipped: [] };
      },
      readStatus: async () => runningStatus(base.app.name),
    };

    await expect(
      runCanary(deps, { action: "start", percent: 10, image: DIGEST, services }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    await expect(runCanary(deps, { action: "set", percent: 50, services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
    });
    await expect(runCanary(deps, { action: "promote", services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
    });
    expect(applied).toHaveLength(0);
    expect(github.dispatchedCalls).toHaveLength(0);

    // Abort MUST succeed even while the deploy workflow is in progress.
    const aborted = await runCanary(deps, { action: "abort", services });
    expect(aborted.applied).toBe(true);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.steps[0]?.params).toMatchObject({ action: "abort", server: "app" });
  });

  it("drains a PHP runtime's canary as long as its request timeout, as the workflow's cleanup does (083)", async () => {
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
      runner: gitOriginRunner(),
    });
    tempRoot = deps.paths.root;
    const base = testPlan();
    await writeArtifact("plan", deps.paths.files.plan, {
      ...base,
      app: {
        ...base.app,
        build: {
          builder: "generated-dockerfile",
          chosen: "user",
          reason: "PHP-FPM.",
          runtime: { language: "php", version: "8.4" },
          probe: "php",
          phpRuntime: "php-fpm",
          phpRequestTimeoutSeconds: 900,
        },
      },
      scaling: { canary: { enabled: true } },
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    });
    const applied: HostPlan[] = [];
    const aborted = await runCanary(deps, {
      action: "abort",
      services: {
        github: new FakeCanaryGitHub(),
        drift: cleanDrift,
        remote: async (server: string): Promise<RemoteExec> => ({
          host: server,
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        }),
        apply: async (_r: RemoteExec, hp: HostPlan): Promise<ApplyResult> => {
          applied.push(hp);
          return { applied: ["canary-rollout"], skipped: [] };
        },
        readStatus: async () => runningStatus(base.app.name),
      },
    });
    expect(aborted.applied).toBe(true);
    // drainSecondsOf(plan): the request timeout, above deploy.drainSeconds (30).
    expect(applied[0]?.steps[0]?.params).toMatchObject({ action: "abort", drainSeconds: 900 });
  });

  it("refuses canary start and canary promote while deploys are paused (OPSCREW_DEPLOY_PAUSED)", async () => {
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
      runner: gitOriginRunner(),
    });
    tempRoot = deps.paths.root;
    const base = testPlan();
    const plan = {
      ...base,
      scaling: { canary: { enabled: true } },
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    };
    await writeArtifact("plan", deps.paths.files.plan, plan);

    const github = new FakeCanaryGitHub();
    await writeWorkflow(deps.paths.root, plan, github);
    github.variables.set(
      DEPLOY_PAUSED_VARIABLE,
      JSON.stringify({
        [checkEnvironmentKey(plan)]: {
          reason: "rollback",
          since: "2026-12-04T00:00:00.000Z",
          image: `sha256:${SHA}`,
          commit: "a".repeat(40),
        },
      }),
    );

    const applied: HostPlan[] = [];
    let currentCanary = idleStatus(base.app.name);
    const services: CanaryServices = {
      github,
      drift: cleanDrift,
      remote: async (server: string): Promise<RemoteExec> => ({
        host: server,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      }),
      apply: async (_r: RemoteExec, hp: HostPlan): Promise<ApplyResult> => {
        applied.push(hp);
        return { applied: ["canary-rollout"], skipped: [] };
      },
      readStatus: async () => currentCanary,
    };

    await expect(
      runCanary(deps, { action: "start", percent: 10, image: DIGEST, services }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("paused"),
    });

    currentCanary = runningStatus(base.app.name);
    await expect(runCanary(deps, { action: "promote", services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("paused"),
    });

    expect(applied).toHaveLength(0);
    expect(github.dispatchedCalls).toHaveLength(0);
  });

  it("dispatches real deploy workflow via FakeGitHub for start (mode=canary) and promote, and host plans for set/abort", async () => {
    let allow = false;
    const handler = new ScriptedApprovalHandler(() => allow);
    const deps = await createTestPhaseDeps({
      approvalHandler: handler,
      runner: gitOriginRunner(),
    });
    tempRoot = deps.paths.root;
    const base = testPlan();
    const plan = {
      ...base,
      scaling: { canary: { enabled: true } },
      app: { ...base.app, releaseCommand: "pnpm db:migrate" },
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    };
    await writeArtifact("plan", deps.paths.files.plan, plan);

    const github = new FakeCanaryGitHub();
    await writeWorkflow(deps.paths.root, plan, github);

    const applied: Array<{ server: string; plan: HostPlan }> = [];
    let currentCanary = idleStatus(base.app.name);
    const services: CanaryServices = {
      github,
      drift: cleanDrift,
      remote: async (server: string): Promise<RemoteExec> => ({
        host: server,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      }),
      apply: async (remote: RemoteExec, hp: HostPlan, opts: ApplyOptions): Promise<ApplyResult> => {
        if (opts.approvedHash !== hostPlanHash(hp)) throw new Error("hash mismatch");
        applied.push({ server: remote.host, plan: hp });
        return { applied: ["canary-rollout"], skipped: [] };
      },
      readStatus: async () => currentCanary,
    };

    // 1. Denied start dispatches nothing and runs no host plan.
    await expect(
      runCanary(deps, { action: "start", percent: 10, image: DIGEST, services }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(github.dispatchedCalls).toEqual([]);
    expect(applied).toEqual([]);

    // 2. Approved start dispatches the real workflow with mode=canary, canary_percent=10, and digest.
    allow = true;
    const started = await runCanary(deps, {
      action: "start",
      percent: 10,
      image: DIGEST,
      services,
    });
    expect(started.applied).toBe(true);
    expect(started.hostPlanHashes).toHaveLength(1);
    expect(started.deployRunUrl).toBe("https://github.com/acme/shop/actions/runs/100");
    expect(started.deployStatus).toBe("deployed");
    expect(applied).toEqual([]);
    expect(github.dispatchedCalls).toEqual([
      {
        workflowFile: "opscrew-deploy.yml",
        ref: "main",
        inputs: {
          [ROLLBACK_INPUTS.digest]: `sha256:${SHA}`,
          [CANARY_INPUTS.mode]: "canary",
          [CANARY_INPUTS.percent]: "10",
        },
      },
    ]);

    // 2b. Once a canary is active, starting another is refused up front before touching GitHub.
    currentCanary = runningStatus(base.app.name);
    await expect(
      runCanary(deps, { action: "start", percent: 25, image: DIGEST, services }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(github.dispatchedCalls).toHaveLength(1);

    // 3. set applies a hash-approved host plan (no workflow dispatch).
    const updated = await runCanary(deps, { action: "set", percent: 50, services });
    expect(updated.applied).toBe(true);
    expect(applied[0]?.plan.purpose).toBe("canary");
    expect(applied[0]?.plan.steps[0]?.params).toMatchObject({
      action: "set",
      server: "app",
      percent: 50,
      image: DIGEST,
      runAs: "login",
    });

    // 4. promote binds the canary digest into the host plan hash AND dispatches the deploy workflow.
    const promoted = await runCanary(deps, { action: "promote", services });
    expect(promoted.applied).toBe(true);
    expect(promoted.promotedDigest).toBe(`sha256:${SHA}`);
    expect(promoted.deployRunUrl).toBe("https://github.com/acme/shop/actions/runs/101");
    expect(promoted.deployStatus).toBe("deployed");
    expect(applied[1]?.plan.steps[0]?.params).toMatchObject({
      action: "promote",
      server: "app",
      image: DIGEST,
    });
    expect(github.dispatchedCalls[1]).toEqual({
      workflowFile: "opscrew-deploy.yml",
      ref: "main",
      inputs: { [ROLLBACK_INPUTS.digest]: `sha256:${SHA}` },
    });

    // 5. abort applies a hash-approved host plan.
    const aborted = await runCanary(deps, { action: "abort", services });
    expect(aborted.applied).toBe(true);
    expect(applied[2]?.plan.steps[0]?.params).toMatchObject({
      action: "abort",
      server: "app",
      image: DIGEST,
    });

    // 6. Read-only status makes zero approvals.
    const beforeReqs = handler.requests.length;
    const status = await canaryStatus(deps, services);
    expect(handler.requests.length).toBe(beforeReqs);
    expect(status[0]).toMatchObject({
      server: "app",
      status: { canaryRunning: true, canaryImage: DIGEST, rolloutPercentage: 25 },
    });
  });

  it("takes no run whose deploy job was skipped for a canary, nor for its promotion", async () => {
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
      runner: gitOriginRunner(),
    });
    tempRoot = deps.paths.root;
    const base = testPlan();
    const plan = {
      ...base,
      scaling: { canary: { enabled: true } },
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    };
    await writeArtifact("plan", deps.paths.files.plan, plan);
    const github = new FakeCanaryGitHub();
    await writeWorkflow(deps.paths.root, plan, github);
    github.deployJob = "skipped";
    let status = idleStatus(base.app.name);
    const services: CanaryServices = {
      github,
      drift: cleanDrift,
      remote: async (server: string): Promise<RemoteExec> => ({
        host: server,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      }),
      apply: async (): Promise<ApplyResult> => ({ applied: ["canary-rollout"], skipped: [] }),
      readStatus: async () => status,
    };
    await expect(
      runCanary(deps, { action: "start", percent: 10, image: DIGEST, services }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "prod's deploy run skipped its deploy job (https://github.com/acme/shop/actions/runs/100), so the canary did not start.",
    });
    status = runningStatus(base.app.name);
    await expect(runCanary(deps, { action: "promote", services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        "so the canary's version was not deployed, and the canary is stopped",
      ),
      hint: expect.stringContaining("opscrew canary promote"),
    });
    expect(github.dispatchedCalls).toHaveLength(2);
  });

  it("can't tell of a canary, nor of its promotion, whose deploy job has no conclusion", async () => {
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
      runner: gitOriginRunner(),
    });
    tempRoot = deps.paths.root;
    const base = testPlan();
    const plan = {
      ...base,
      scaling: { canary: { enabled: true } },
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    };
    await writeArtifact("plan", deps.paths.files.plan, plan);
    const github = new FakeCanaryGitHub();
    await writeWorkflow(deps.paths.root, plan, github);
    github.deployJob = null;
    let status = idleStatus(base.app.name);
    const services: CanaryServices = {
      github,
      drift: cleanDrift,
      sleep: async () => {},
      remote: async (server: string): Promise<RemoteExec> => ({
        host: server,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      }),
      apply: async (): Promise<ApplyResult> => ({ applied: ["canary-rollout"], skipped: [] }),
      readStatus: async () => status,
    };
    await expect(
      runCanary(deps, { action: "start", percent: 10, image: DIGEST, services }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("OpsCrew can't tell whether the canary runs"),
    });
    status = runningStatus(base.app.name);
    await expect(runCanary(deps, { action: "promote", services })).rejects.toMatchObject({
      message: expect.stringContaining("OpsCrew doesn't count the canary's version as deployed"),
      hint: "Open the run to see it. Then look at `opscrew status`: if the canary's version runs, its promotion is done. If it doesn't, run `opscrew canary promote` again.",
    });
  });

  it("refuses promote when no canary is running or when canary is already the active target", async () => {
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    tempRoot = deps.paths.root;
    const base = testPlan();
    await writeArtifact("plan", deps.paths.files.plan, {
      ...base,
      scaling: { canary: { enabled: true } },
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    });

    const remote = async (server: string): Promise<RemoteExec> => ({
      host: server,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });

    await expect(
      runCanary(deps, {
        action: "promote",
        services: {
          expectedImageRepo: REPO,
          github: null,
          remote,
          readStatus: async () =>
            runningStatus(base.app.name, { canaryRunning: false, canaryImage: null }),
        },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });

    await expect(
      runCanary(deps, {
        action: "promote",
        services: {
          expectedImageRepo: REPO,
          github: null,
          remote,
          readStatus: async () =>
            runningStatus(base.app.name, {
              activeTargets: ["shop-canary-1:3000"],
              canaryContainer: "shop-canary-1",
            }),
        },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
  });

  it("gives each copy server a distinct plan hash on set and persists server 1's approval when server 2 fails", async () => {
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ approvalHandler: handler });
    tempRoot = deps.paths.root;
    await writeArtifact("plan", deps.paths.files.plan, twoServerPlan());

    const seenPlans: HostPlan[] = [];
    const services: CanaryServices = {
      expectedImageRepo: REPO,
      github: null,
      remote: async (server: string): Promise<RemoteExec> => ({
        host: server,
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      }),
      apply: async (remote: RemoteExec, hp: HostPlan): Promise<ApplyResult> => {
        seenPlans.push(hp);
        if (remote.host === "web2") {
          throw new Error("simulated ssh failure on web2");
        }
        return { applied: ["canary-rollout"], skipped: [] };
      },
      readStatus: async () => runningStatus("shop"),
    };

    await expect(runCanary(deps, { action: "set", percent: 25, services })).rejects.toThrow(
      "simulated ssh failure on web2",
    );

    expect(seenPlans).toHaveLength(2);
    const [firstPlan, secondPlan] = seenPlans;
    expect(firstPlan?.steps[0]?.params).toMatchObject({
      server: "app",
      action: "set",
      percent: 25,
    });
    expect(secondPlan?.steps[0]?.params).toMatchObject({
      server: "web2",
      action: "set",
      percent: 25,
    });
    if (!firstPlan || !secondPlan) throw new Error("expected two host plans");
    expect(hostPlanHash(firstPlan)).not.toBe(hostPlanHash(secondPlan));

    const saved = await readArtifact("plan", deps.paths.files.plan);
    expect(saved.approvals.some((a) => a.planHash === hostPlanHash(firstPlan))).toBe(true);
  });
});
