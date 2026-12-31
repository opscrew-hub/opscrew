import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CanaryGitHubApi, DriftReport } from "@opscrew/agents";
import { DEPLOYED_AT, FakeGitHub, testPlan } from "@opscrew/agents/testing";
import { type ApplyResult, type HostPlan, hostPlanHash } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { RunReportSchema, resolveProjectPaths } from "@opscrew/core";
import { CANARY_INPUTS, ROLLBACK_INPUTS } from "@opscrew/iac-templates";
import { writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { main } from "../program";
import { createTestContext } from "../test-context";

const REPO = "ghcr.io/acme/shop";
const SHA = "d".repeat(64);
const DIGEST = `${REPO}@sha256:${SHA}`;
const WORKFLOW_CONTENT = "name: OpsCrew deploy\non: workflow_dispatch\n";
const dirs: string[] = [];
/** The environment with OpsCrew's folder for the project at `cwd`. */
const homeOf = (cwd: string) => ({ OPSCREW_HOME: join(cwd, "opscrew-home") });

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function gitBlobSha(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

class CliCanaryGitHub extends FakeGitHub implements CanaryGitHubApi {
  readonly workflowFiles = new Map<string, string>();
  readonly dispatchedCalls: Array<{
    workflowFile: string;
    ref: string;
    inputs: Record<string, string> | undefined;
  }> = [];
  nextRunId = 55;

  override async fileSha(_owner: string, _repo: string, path: string) {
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
  async runAttemptJobs() {
    return [{ name: "Deploy to the server", conclusion: "success" }];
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

async function setup() {
  const cwd = await mkdtemp(join(tmpdir(), "opscrew-cli-canary-"));
  dirs.push(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/shop.git"], { cwd });
  const paths = resolveProjectPaths(cwd, { env: homeOf(cwd) });
  const base = testPlan();
  const plan = {
    ...base,
    scaling: { canary: { enabled: true } },
    deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
  };
  await writeArtifact("plan", paths.files.plan, plan);
  const wfAbs = join(cwd, plan.cicd.workflowPath);
  await mkdir(dirname(wfAbs), { recursive: true });
  await writeFile(wfAbs, WORKFLOW_CONTENT, "utf8");
  const github = new CliCanaryGitHub();
  github.workflowFiles.set(plan.cicd.workflowPath, WORKFLOW_CONTENT);
  return { cwd, github };
}

describe("opscrew canary (Feature 058 Wave A)", () => {
  it("lists start, set, promote, abort, and status in --help", async () => {
    const { cwd } = await setup();
    const ctx = createTestContext({ cwd, env: homeOf(cwd) });
    expect(await main(["node", "opscrew", "canary", "--help"], ctx)).toBe(0);
    expect(ctx.output).toContain("start");
    expect(ctx.output).toContain("set");
    expect(ctx.output).toContain("promote");
    expect(ctx.output).toContain("abort");
    expect(ctx.output).toContain("status");
  });

  it("reports the image and hash of set, abort and promote plans, and refuses another --image (#605)", async () => {
    const { cwd, github } = await setup();
    const applied: HostPlan[] = [];
    let image = DIGEST;
    const services = {
      canary: {
        github,
        drift: cleanDrift,
        remote: async (server: string): Promise<RemoteExec> => ({
          host: server,
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        }),
        apply: async (_r: RemoteExec, plan: HostPlan, opts: { approvedHash: string }) => {
          if (opts.approvedHash !== hostPlanHash(plan)) throw new Error("hash mismatch");
          applied.push(plan);
          return { applied: plan.steps.map((s) => s.id), skipped: [] };
        },
        readStatus: async () => ({
          app: "shop",
          activeTargets: ["shop-app-1:3000"],
          rolloutEnabled: true,
          rolloutPercentage: 20,
          rolloutTargets: ["shop-canary-1:3000"],
          canaryContainer: "shop-canary-1",
          canaryRunning: true,
          canaryImage: image,
          canaryRestarts: 0,
        }),
      },
    };
    const canary = async (...args: string[]) => {
      const ctx = withServices(createTestContext({ cwd, env: homeOf(cwd) }), services);
      const file = join(cwd, "report.json");
      const code = await main(["node", "opscrew", "--report", file, "canary", ...args], ctx);
      const report = RunReportSchema.parse(JSON.parse(await readFile(file, "utf8")));
      return { code, ctx, report };
    };

    for (const args of [["set", "--percent", "50"], ["abort"], ["promote"]]) {
      const planned = await canary(...args, "--plan-only");
      expect(planned.code, planned.ctx.errors).toBe(0);
      expect(planned.report.status).toBe("needs-approval");
      expect(planned.report.plans).toHaveLength(1);
      expect(planned.report.plans[0]).toMatchObject({
        kind: "host-apply",
        title: expect.stringContaining(DIGEST),
        planHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        approved: false,
      });
      expect(planned.ctx.output).toContain(
        `opscrew canary ${args.join(" ")} --approve ${planned.report.plans[0]?.planHash}`,
      );
    }
    expect(applied).toEqual([]);

    // Approved for one canary, run once another replaced it: nothing changes.
    const aborting = await canary("abort", "--plan-only");
    const hash = aborting.report.plans[0]?.planHash ?? "";
    image = `${REPO}@sha256:${"e".repeat(64)}`;
    const replaced = await canary("abort", "--approve", hash);
    expect(replaced.code).toBe(1);
    expect(replaced.report.status).not.toBe("ok");
    for (const args of [["set", "--percent", "50"], ["abort"], ["promote"]]) {
      const refused = await canary(...args, "--image", DIGEST);
      expect(refused.code).toBe(1);
      expect(refused.report.failure?.code).toBe("PHASE_PRECONDITION");
      expect(refused.ctx.errors).toContain(image);
    }
    expect(applied).toEqual([]);

    image = DIGEST;
    const aborted = await canary("abort", "--image", DIGEST, "--approve", hash);
    expect(aborted.code, aborted.ctx.errors).toBe(0);
    expect(aborted.report.status).toBe("ok");
    expect(applied).toHaveLength(1);
  });

  it("says that the canary restarts, in the line's present form (#611, finding 15)", async () => {
    const { cwd, github } = await setup();
    let state: object = {};
    const services = {
      canary: {
        github,
        remote: async (server: string): Promise<RemoteExec> => ({
          host: server,
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        }),
        readStatus: async () => ({
          app: "shop",
          activeTargets: ["shop-app-1:3000"],
          rolloutEnabled: true,
          rolloutPercentage: 10,
          rolloutTargets: ["shop-canary-1:3000"],
          canaryContainer: "shop-canary-1",
          canaryRunning: true,
          canaryImage: DIGEST,
          canaryRestarts: 7,
          ...state,
        }),
      },
    };
    const first = async () => {
      const ctx = withServices(createTestContext({ cwd, env: homeOf(cwd) }), services);
      expect(await main(["node", "opscrew", "canary", "status"], ctx), ctx.errors).toBe(0);
      return ctx.output.split("\n")[0];
    };
    expect(await first()).toBe(`Server app: canary=running image=${DIGEST} restarts=7`);
    state = { canaryRestarting: true, canaryHealth: "unhealthy" };
    expect(await first()).toBe(
      `Server app: canary=restarting image=${DIGEST} restarts=7 health=unhealthy`,
    );
  });

  it("says that no canary was there after a promotion, and which one is unfinished (#611)", async () => {
    const { cwd, github } = await setup();
    let promoted: { promotedImage?: string } = { promotedImage: DIGEST };
    const services = {
      canary: {
        github,
        drift: cleanDrift,
        remote: async (server: string): Promise<RemoteExec> => ({
          host: server,
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        }),
        apply: async (): Promise<ApplyResult> => ({ applied: ["canary-rollout"], skipped: [] }),
        readStatus: async () => ({
          app: "shop",
          activeTargets: ["shop-app-1:3000"],
          rolloutEnabled: false,
          rolloutPercentage: 0,
          rolloutTargets: [],
          canaryContainer: null,
          canaryRunning: false,
          canaryImage: null,
          canaryRestarts: 0,
          ...promoted,
        }),
      },
    };
    const run = async (...args: string[]) => {
      const ctx = withServices(createTestContext({ cwd, env: homeOf(cwd) }), services);
      const code = await main(["node", "opscrew", "canary", ...args], ctx);
      return { code, ctx };
    };
    const unfinished = await run("status");
    expect(unfinished.code, unfinished.ctx.errors).toBe(0);
    expect(unfinished.ctx.output).toContain(`Canary promotion: not finished for ${DIGEST}`);
    expect(unfinished.ctx.output).toContain("run `opscrew canary promote`");

    const dry = await run("abort");
    const hash = /--approve ([0-9a-f]{64})/.exec(`${dry.ctx.output}\n${dry.ctx.errors}`)?.[1];
    const aborted = await run("abort", "--approve", hash ?? "");
    expect(aborted.code, aborted.ctx.errors).toBe(0);
    expect(aborted.ctx.output).toContain("No canary was on app: only what an earlier one left");
    expect(aborted.ctx.output).not.toContain("Aborted canary rollout");

    promoted = {};
    expect((await run("status")).ctx.output).not.toContain("Canary promotion");
  });

  it("dispatches canary start via deploy workflow with --approve <hash>, reads status, and promotes via workflow", async () => {
    const { cwd, github } = await setup();
    const applied: HostPlan[] = [];
    let canaryActive = false;
    const services = {
      canary: {
        github,
        drift: cleanDrift,
        remote: async (server: string): Promise<RemoteExec> => ({
          host: server,
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        }),
        apply: async (_r: RemoteExec, plan: HostPlan, opts: { approvedHash: string }) => {
          if (opts.approvedHash !== hostPlanHash(plan)) throw new Error("hash mismatch");
          applied.push(plan);
          return { applied: plan.steps.map((s) => s.id), skipped: [] };
        },
        readStatus: async () => ({
          app: "shop",
          activeTargets: ["shop-app-1:3000"],
          rolloutEnabled: canaryActive,
          rolloutPercentage: canaryActive ? 20 : 0,
          rolloutTargets: canaryActive ? ["shop-canary-1:3000"] : [],
          canaryContainer: canaryActive ? "shop-canary-1" : null,
          canaryRunning: canaryActive,
          canaryImage: canaryActive ? DIGEST : null,
          canaryRestarts: 0,
        }),
      },
    };

    // 1. Without --approve in non-TTY script, refuses and prints the exact hash
    const first = withServices(createTestContext({ cwd, env: homeOf(cwd) }), services);
    expect(
      await main(
        ["node", "opscrew", "canary", "start", "--image", DIGEST, "--percent", "20"],
        first,
      ),
    ).toBe(1);
    expect(github.dispatchedCalls).toHaveLength(0);
    const match = /--approve ([0-9a-f]{64})/.exec(`${first.output}\n${first.errors}`);
    expect(match?.[1]).toMatch(/^[0-9a-f]{64}$/);

    // 2. With --approve <hash>, dispatches the deploy workflow in canary mode
    const second = withServices(createTestContext({ cwd, env: homeOf(cwd) }), services);
    expect(
      await main(
        [
          "node",
          "opscrew",
          "canary",
          "start",
          "--image",
          DIGEST,
          "--percent",
          "20",
          "--approve",
          match?.[1] as string,
        ],
        second,
      ),
    ).toBe(0);
    expect(applied).toHaveLength(0);
    expect(github.dispatchedCalls[0]).toEqual({
      workflowFile: "opscrew-deploy.yml",
      ref: "main",
      inputs: {
        [ROLLBACK_INPUTS.digest]: `sha256:${SHA}`,
        [CANARY_INPUTS.mode]: "canary",
        [CANARY_INPUTS.percent]: "20",
      },
    });
    expect(second.output).toContain("Canary rollout started at 20%");
    expect(second.output).toContain("https://github.com/acme/shop/actions/runs/55");
    canaryActive = true;

    // 3. Read-only status prints structured canary and rollout info
    const third = withServices(createTestContext({ cwd, env: homeOf(cwd) }), services);
    expect(await main(["node", "opscrew", "canary", "status"], third)).toBe(0);
    expect(third.output).toContain("Server app: canary=running");
    expect(third.output).toContain("rollout=enabled (20%)");
    expect(third.output).toContain("shop-canary-1:3000");

    // 4. Promote with --approve <hash> clears rollout via host plan and dispatches deploy workflow
    const promoteDry = withServices(createTestContext({ cwd, env: homeOf(cwd) }), services);
    expect(await main(["node", "opscrew", "canary", "promote"], promoteDry)).toBe(1);
    const promoteHash = /--approve ([0-9a-f]{64})/.exec(
      `${promoteDry.output}\n${promoteDry.errors}`,
    )?.[1];
    expect(promoteHash).toMatch(/^[0-9a-f]{64}$/);

    const promoteRun = withServices(createTestContext({ cwd, env: homeOf(cwd) }), services);
    expect(
      await main(
        ["node", "opscrew", "canary", "promote", "--approve", promoteHash as string],
        promoteRun,
      ),
    ).toBe(0);
    expect(applied).toHaveLength(1);
    expect(github.dispatchedCalls[1]).toEqual({
      workflowFile: "opscrew-deploy.yml",
      ref: "main",
      inputs: { [ROLLBACK_INPUTS.digest]: `sha256:${SHA}` },
    });
    expect(promoteRun.output).toContain(`sha256:${SHA}`);
    expect(promoteRun.output).toContain("https://github.com/acme/shop/actions/runs/56");
  });
});
