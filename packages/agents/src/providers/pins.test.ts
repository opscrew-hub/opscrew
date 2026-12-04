/**
 * Ensures every managed-cloud provider pins all workflow actions as `owner/name@<40-hex> # vX.Y.Z`
 * and stays in sync with core's `ACTIONS` table for any shared action (feature 061, plan design 4).
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { IacEngine, ManagedCloudConnector, PlanSummary } from "@opscrew/contracts";
import { ApprovalGate, findExecutable, MemoryApprovalStore } from "@opscrew/core";
import { ACTIONS, contentDigest, parseMarker } from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { loadAwsPlugin } from "../aws/loader";
import { runAwsProvision } from "../aws/provision";
import { loadAzurePlugin } from "../azure/loader";
import { loadGcpPlugin } from "../gcp/loader";
import { publishManagedCloudDeployment } from "../provision/run";
import { publishDeployment } from "../provision/steps";
import { gitClient } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  FakeGitHub,
  projectRunner,
  ScriptedApprovalHandler,
  testPlan,
} from "../testing";

const PIN_RE = /^([\w.-]+\/[\w.-]+(?:\/[\w.-]+)*)@([0-9a-f]{40}) # (v\d+\.\d+\.\d+)$/;

/** Action repo -> `{ sha, tag, full }` for every action in core's `ACTIONS` table. */
function coreActionPins(): Map<string, { sha: string; tag: string; full: string }> {
  const map = new Map<string, { sha: string; tag: string; full: string }>();
  for (const pin of Object.values(ACTIONS)) {
    const match = PIN_RE.exec(pin);
    if (!match) continue;
    const [, repo, sha, tag] = match as unknown as [string, string, string, string];
    map.set(repo, { sha, tag, full: pin });
  }
  return map;
}

/** Checks every `uses:` line in `workflowYaml` for commit pinning and consistency with `ACTIONS`. */
function checkWorkflowPins(
  provider: string,
  workflowYaml: string,
  corePins: ReadonlyMap<string, { sha: string; tag: string; full: string }>,
): string[] {
  const errors: string[] = [];
  for (const rawLine of workflowYaml.split(/\r?\n/)) {
    const match = /^\s*(?:-\s*)?uses:\s*(.+?)\s*$/.exec(rawLine);
    if (!match) continue;
    const value = match[1] as string;
    const parsed = PIN_RE.exec(value);
    if (!parsed) {
      errors.push(
        `${provider}: unpinned or untagged action "${value}" (expected owner/name@<40-hex> # vX.Y.Z)`,
      );
      continue;
    }
    const [, repo, sha] = parsed as unknown as [string, string, string, string];
    const core = corePins.get(repo);
    if (core !== undefined && core.sha !== sha) {
      errors.push(
        `${provider}: ${repo} is pinned to "${value}", which differs from core ACTIONS ("${core.full}")`,
      );
    }
  }
  return errors;
}

describe("managed-cloud provider workflow pins (feature 061 T6106)", () => {
  const corePins = coreActionPins();

  it("every AWS, Azure, and GCP workflow pins actions as owner/name@<sha> # vX.Y.Z matching core ACTIONS", async () => {
    const deps = await createTestPhaseDeps();
    const aws = await loadAwsPlugin(deps, { allowWorkspaceFallback: true });
    const azure = await loadAzurePlugin(deps, { allowWorkspaceFallback: true });
    const gcp = await loadGcpPlugin(deps, { allowWorkspaceFallback: true });

    expect(aws.workflowTemplate?.id).toBe("aws-deploy");
    expect(azure.workflowTemplate?.id).toBe("azure-deploy");
    expect(gcp.workflowTemplate?.id).toBe("gcp-deploy");

    const workflows: { provider: string; content: string }[] = [
      {
        provider: "aws (ecs-fargate arm64)",
        content: aws.renderWorkflow({
          appName: "shop",
          environment: "prod",
          branch: "main",
          target: {
            provider: "aws",
            mode: "aws-managed",
            preset: "balanced",
            region: "eu-central-1",
            compute: "ecs-fargate",
            components: {
              compute: {
                service: "ecs-fargate",
                config: { cpu: 512, memoryMb: 1024, desiredCount: 1, architecture: "arm64" },
                monthlyCostUsd: 20,
                why: "test",
                alternatives: [],
              },
            },
          },
        }).content,
      },
      {
        provider: "aws (ecs-fargate x86_64)",
        content: aws.renderWorkflow({
          appName: "shop",
          environment: "prod",
          branch: "main",
          target: {
            provider: "aws",
            mode: "aws-managed",
            preset: "balanced",
            region: "eu-central-1",
            compute: "ecs-fargate",
            components: {
              compute: {
                service: "ecs-fargate",
                config: { cpu: 512, memoryMb: 1024, desiredCount: 1, architecture: "x86_64" },
                monthlyCostUsd: 20,
                why: "test",
                alternatives: [],
              },
            },
          },
        }).content,
      },
      {
        provider: "azure (container-apps)",
        content: azure.renderWorkflow({
          appName: "shop",
          environment: "prod",
          branch: "main",
          target: {
            provider: "azure",
            mode: "azure-managed",
            preset: "balanced",
            region: "westeurope",
            compute: "container-apps",
            components: {
              compute: {
                service: "container-apps",
                config: {},
                monthlyCostUsd: 20,
                why: "test",
                alternatives: [],
              },
            },
          },
        }).content,
      },
      {
        provider: "gcp (cloud-run)",
        content: gcp.renderWorkflow({
          appName: "shop",
          environment: "prod",
          branch: "main",
          target: {
            provider: "gcp",
            mode: "gcp-managed",
            preset: "balanced",
            region: "europe-west3",
            compute: "cloud-run",
            components: {
              compute: {
                service: "cloud-run",
                config: {},
                monthlyCostUsd: 20,
                why: "test",
                alternatives: [],
              },
            },
          },
        }).content,
      },
    ];

    for (const { provider, content } of workflows) {
      const errors = checkWorkflowPins(provider, content, corePins);
      expect(errors, errors.join("\n")).toEqual([]);
    }
  });

  it("fails when a provider pins a shared action to a different commit than core ACTIONS or drops the tag", () => {
    const drifted = `      - uses: actions/checkout@${"0".repeat(40)} # v6.0.2\n      - uses: azure/login@v2\n`;
    const errors = checkWorkflowPins("example", drifted, corePins);
    expect(errors).toEqual([
      expect.stringContaining("actions/checkout"),
      expect.stringContaining('unpinned or untagged action "azure/login@v2"'),
    ]);
  });

  it.skipIf(!findExecutable("git"))(
    "writes the managed-cloud workflow via approveAndWriteRenderedFiles with marker, protects edits, and opens the deploy-setup pull request",
    async () => {
      const plan = DeployPlanSchema.parse({
        ...testPlan(),
        dns: { provider: "none", proxied: false },
        target: {
          provider: "aws",
          mode: "aws-managed",
          region: "eu-central-1",
          preset: "balanced",
          compute: "ecs-fargate",
          components: {
            compute: {
              service: "ecs-fargate",
              config: { cpu: 512, memoryMb: 1024, desiredCount: 1 },
              monthlyCostUsd: 20,
              why: "test",
            },
          },
        },
      });
      const project = await createProject(plan);
      let declineReplace = false;
      const handler = new ScriptedApprovalHandler(
        (req) => !(declineReplace && req.title.startsWith("Replace ")),
      );
      const baseDeps = await createTestPhaseDeps({
        root: project.root,
        runner: projectRunner(),
        approvalHandler: handler,
        version: "0.2.14",
      });
      const store = new MemoryApprovalStore();
      const deps = {
        ...baseDeps,
        approvals: new ApprovalGate({
          handler,
          store,
          audit: baseDeps.audit,
          clock: baseDeps.clock,
        }),
      };
      const planHash = "a".repeat(64);
      const summary: PlanSummary = {
        engine: { name: "tofu", version: "1.9.0", binary: "/fake/tofu" },
        dir: join(project.root, plan.infra.dir),
        planFile: join(project.root, plan.infra.dir, "aws.tfplan"),
        planHash,
        createdAt: "2026-12-04T00:00:00.000Z",
        changes: [],
        counts: { create: 0, update: 0, delete: 0, replace: 0 },
        hasDestroy: false,
        planJson: { resource_changes: [] },
      };
      const engine = {
        info: summary.engine,
        init: async () => {},
        validate: async () => ({ valid: true, diagnostics: [] }),
        plan: async () => summary,
        apply: async () => ({
          ok: true,
          planHash,
          outputs: {},
          stdout: "",
          stderr: "",
          durationMs: 1,
        }),
        output: async () => ({}),
      } as unknown as IacEngine;
      const connector = {
        verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
      } as unknown as ManagedCloudConnector;
      const github = new FakeGitHub();

      const first = await runAwsProvision(deps, {
        plan,
        engine,
        githubRepo: "acme/shop",
        connector,
        allowWorkspaceFallback: true,
      });
      const { published } = await publishDeployment(deps, {
        git: gitClient(deps),
        github: { api: github, owner: "acme", repo: "shop", defaultBranch: "main" },
        plan,
        files: first.renderedFiles,
        push: true,
        secretsStored: true,
        phase: "provision",
        branch: undefined,
        dependabot: undefined,
      });
      expect(published.prUrl).toMatch(/^https:\/\/github\.com\/acme\/shop\/pull\//);
      expect(github.pulls[0]?.body).toContain("Amazon Web Services (AWS)");
      expect(github.pulls[0]?.body).toContain(plan.cicd.workflowPath);

      const wfPath = join(project.root, plan.cicd.workflowPath);
      const writtenWf = await readFile(wfPath, "utf8");
      expect(parseMarker(writtenWf)).toEqual({
        generator: "0.2.14",
        template: "aws-deploy",
        revision: 1,
        digest: contentDigest(writtenWf),
      });

      const records = await store.list();
      const writeApproval = records.find((r) => r.kind === "repo-write");
      expect(writeApproval?.artifacts).toEqual([
        {
          path: plan.cicd.workflowPath,
          digest: contentDigest(writtenWf),
          template: "aws-deploy",
          revision: 1,
        },
      ]);
      const commitAudit = deps.audit.entries.find((e) => e.kind === "git" && e.action === "commit");
      expect(commitAudit?.approvalId).toBe(writeApproval?.id);
      expect(commitAudit?.artifacts).toEqual(writeApproval?.artifacts);

      // Hand-editing the workflow triggers a per-file diff approval; declining keeps it byte for byte.
      const handEdited = `${writtenWf}# local custom step\n`;
      await writeFile(wfPath, handEdited);
      declineReplace = true;
      const countBefore = handler.requests.length;
      await runAwsProvision(deps, {
        plan,
        engine,
        githubRepo: "acme/shop",
        connector,
        allowWorkspaceFallback: true,
      });
      const replaceReq = handler.requests.slice(countBefore).find((r) => r.kind === "repo-write");
      expect(replaceReq?.details).toContain("edited by hand");
      expect(replaceReq?.details).toContain("-# local custom step");
      expect(await readFile(wfPath, "utf8")).toBe(handEdited);
    },
  );

  it("refusing the deploy workflow approval on a managed cloud writes neither the workflow nor infra files", async () => {
    const plan = DeployPlanSchema.parse({
      ...testPlan(),
      dns: { provider: "none", proxied: false },
      target: {
        provider: "aws",
        mode: "aws-managed",
        region: "eu-central-1",
        preset: "balanced",
        compute: "ecs-fargate",
        components: {
          compute: {
            service: "ecs-fargate",
            config: { cpu: 512, memoryMb: 1024, desiredCount: 1 },
            monthlyCostUsd: 20,
            why: "test",
          },
        },
      },
    });
    const project = await createProject(plan);
    const handler = new ScriptedApprovalHandler((req) => req.kind !== "repo-write");
    const deps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: handler,
      version: "0.2.14",
    });
    const engine = {
      info: { name: "tofu", version: "1.9.0", binary: "/fake/tofu" },
      init: async () => {},
      validate: async () => ({ valid: true, diagnostics: [] }),
      plan: async () => {
        throw new Error("engine.plan should not run after a refused workflow write");
      },
      apply: async () => {
        throw new Error("engine.apply should not run");
      },
      output: async () => ({}),
    } as unknown as IacEngine;
    const connector = {
      verifyCredentials: async () => ({ ok: true, accountId: "123456789012" }),
    } as unknown as ManagedCloudConnector;

    await expect(
      runAwsProvision(deps, {
        plan,
        engine,
        githubRepo: "acme/shop",
        connector,
        allowWorkspaceFallback: true,
      }),
    ).rejects.toThrow(/Nothing was written/);

    expect(existsSync(join(project.root, plan.cicd.workflowPath))).toBe(false);
    expect(existsSync(join(project.root, plan.infra.dir, "main.tf"))).toBe(false);
  });

  it("warns with a tailored non-git hint when the project is not a git repository", async () => {
    const plan = DeployPlanSchema.parse({
      ...testPlan(),
      dns: { provider: "none", proxied: false },
      target: {
        provider: "aws",
        mode: "aws-managed",
        region: "eu-central-1",
        preset: "balanced",
        compute: "ecs-fargate",
        components: {
          compute: {
            service: "ecs-fargate",
            config: { cpu: 512, memoryMb: 1024, desiredCount: 1 },
            monthlyCostUsd: 20,
            why: "test",
          },
        },
      },
    });
    const project = await createProject(plan);
    const baseDeps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: new ScriptedApprovalHandler(() => true),
      version: "0.2.14",
      env: {},
    });
    const deps = {
      ...baseDeps,
      runner: {
        run: async () => ({
          exitCode: 128,
          stdout: "",
          stderr: "fatal: not a git repository",
          durationMs: 1,
        }),
      },
    };

    const result = await publishManagedCloudDeployment(deps, plan, [plan.cicd.workflowPath], {});
    expect(result).toEqual({});
    const warnings = baseDeps.reporter.lines
      .filter((line) => line.level === "warn")
      .map((line) => line.message);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("The deploy-setup pull request was not opened");
    expect(warnings[0]).toContain("not a git repository");
    expect(warnings[0]).toContain("git init");
    expect(warnings[0]).not.toContain("GITHUB_TOKEN");
    expect(warnings[0]).toContain("opscrew provision");
  });

  it("warns about missing GitHub credentials when github service is null", async () => {
    const plan = DeployPlanSchema.parse({
      ...testPlan(),
      dns: { provider: "none", proxied: false },
      target: {
        provider: "aws",
        mode: "aws-managed",
        region: "eu-central-1",
        preset: "balanced",
        compute: "ecs-fargate",
        components: {},
      },
    });
    const project = await createProject(plan);
    const baseDeps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: new ScriptedApprovalHandler(() => true),
      version: "0.2.14",
      env: {},
    });
    const deps = {
      ...baseDeps,
      runner: {
        run: async (_cmd: string, args: readonly string[]) => {
          if (args.includes("--is-inside-work-tree")) {
            return { exitCode: 0, stdout: "true\n", stderr: "", durationMs: 1 };
          }
          if (args.includes("get-url")) {
            return {
              exitCode: 0,
              stdout: "https://github.com/acme/shop.git\n",
              stderr: "",
              durationMs: 1,
            };
          }
          return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
        },
      },
    };

    const result = await publishManagedCloudDeployment(deps, plan, [plan.cicd.workflowPath], {
      services: { github: null },
    });
    expect(result).toEqual({});
    const warnings = baseDeps.reporter.lines
      .filter((line) => line.level === "warn")
      .map((line) => line.message);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("The deploy-setup pull request was not opened");
    expect(warnings[0]).toContain("GITHUB_TOKEN");
  });

  it("rethrows non-user-facing errors during managed-cloud publish setup", async () => {
    const plan = DeployPlanSchema.parse({
      ...testPlan(),
      dns: { provider: "none", proxied: false },
      target: {
        provider: "aws",
        mode: "aws-managed",
        region: "eu-central-1",
        preset: "balanced",
        compute: "ecs-fargate",
        components: {},
      },
    });
    const project = await createProject(plan);
    const baseDeps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: new ScriptedApprovalHandler(() => true),
      version: "0.2.14",
      env: {},
    });
    const deps = {
      ...baseDeps,
      runner: {
        run: async (_cmd: string, args: readonly string[]) => {
          if (args.includes("--is-inside-work-tree")) {
            return { exitCode: 0, stdout: "true\n", stderr: "", durationMs: 1 };
          }
          if (args.includes("get-url")) {
            return {
              exitCode: 0,
              stdout: "https://github.com/acme/shop.git\n",
              stderr: "",
              durationMs: 1,
            };
          }
          return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
        },
      },
    };

    await expect(
      publishManagedCloudDeployment(deps, plan, [plan.cicd.workflowPath], {
        services: {
          github: {
            getRepo: async () => {
              throw new TypeError("unexpected github api bug");
            },
          } as unknown as import("../provision/types").GitHubApi,
        },
      }),
    ).rejects.toThrow(TypeError);
  });
});
