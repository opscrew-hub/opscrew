import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CanaryGitHubApi, DriftReport } from "@opscrew/agents";
import { DEPLOYED_AT, FakeGitHub, testPlan } from "@opscrew/agents/testing";
import { type HostPlan, hostPlanHash } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { resolveProjectPaths } from "@opscrew/core";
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
  const paths = resolveProjectPaths(cwd);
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
    const ctx = createTestContext({ cwd });
    expect(await main(["node", "opscrew", "canary", "--help"], ctx)).toBe(0);
    expect(ctx.output).toContain("start");
    expect(ctx.output).toContain("set");
    expect(ctx.output).toContain("promote");
    expect(ctx.output).toContain("abort");
    expect(ctx.output).toContain("status");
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
    const first = withServices(createTestContext({ cwd }), services);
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
    const second = withServices(createTestContext({ cwd }), services);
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
    const third = withServices(createTestContext({ cwd }), services);
    expect(await main(["node", "opscrew", "canary", "status"], third)).toBe(0);
    expect(third.output).toContain("Server app: canary=running");
    expect(third.output).toContain("rollout=enabled (20%)");
    expect(third.output).toContain("shop-canary-1:3000");

    // 4. Promote with --approve <hash> clears rollout via host plan and dispatches deploy workflow
    const promoteDry = withServices(createTestContext({ cwd }), services);
    expect(await main(["node", "opscrew", "canary", "promote"], promoteDry)).toBe(1);
    const promoteHash = /--approve ([0-9a-f]{64})/.exec(
      `${promoteDry.output}\n${promoteDry.errors}`,
    )?.[1];
    expect(promoteHash).toMatch(/^[0-9a-f]{64}$/);

    const promoteRun = withServices(createTestContext({ cwd }), services);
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
