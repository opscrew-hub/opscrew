/**
 * T6804: start script, rollback, hold scripts, CI workflows (all 5 providers) and runbook for
 * apps without a web process (FR-6807, FR-6808, FR-6809).
 */
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { noWebCommandPlan, noWebProcessPlan, testContext } from "../__fixtures__/plans";
import { renderDeployment } from "../render";
import { renderRunbook } from "../runbook";
import { renderWorkflow, renderWorkflowFiles } from "./index";
import {
  holdApp,
  holdRequests,
  pauseRequests,
  resumeApp,
  resumeRequests,
  rollbackCommands,
  switchCommands,
} from "./switch";

const CI_PROVIDERS = [
  {
    provider: "github-actions",
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    registry: "ghcr",
  },
  {
    provider: "gitlab-ci",
    workflowPath: ".gitlab-ci.yml",
    registry: "gitlab-registry",
  },
  {
    provider: "forgejo-actions",
    workflowPath: ".forgejo/workflows/opscrew-deploy.yml",
    registry: "forgejo-registry",
  },
  {
    provider: "bitbucket-pipelines",
    workflowPath: "bitbucket-pipelines.yml",
    registry: "ghcr",
    registryHost: "ghcr.io/acme",
  },
  {
    provider: "azure-pipelines",
    workflowPath: "azure-pipelines.yml",
    registry: "ghcr",
    registryHost: "ghcr.io/acme",
  },
] as const;

describe("apps without a web process: start, rollback, hold scripts (FR-6807, FR-6808)", () => {
  it("renders start, rollback and hold scripts for a process-checked app", () => {
    const plan = noWebProcessPlan();
    const start = switchCommands(plan, []).join("\n");
    const rollback = rollbackCommands(plan).join("\n");

    expect(start).not.toContain("install_edge");
    expect(start).not.toContain("app-proxy");
    expect(start).toContain("docker compose up -d --no-deps --remove-orphans app");
    expect(start).toContain("The app container did not keep running for 30 seconds");
    // FR-6808: earlier site removal when a web deploy preceded this plan
    expect(start).toContain("caddy conf vhconf vhost map additions");
    expect(start).toMatchSnapshot("start-process");
    expect(rollback).toMatchSnapshot("rollback-process");

    expect(holdRequests(plan, ["echo bye"])).toEqual([]);
    expect(pauseRequests(plan)).toBe("");
    expect(resumeRequests(plan)).toBe("");
    expect(holdApp(plan)).toEqual(["docker compose stop app"]);
    expect(resumeApp(plan)).toEqual(["docker compose start app"]);
  });

  it("renders start and rollback scripts for a command-checked app", () => {
    const plan = noWebCommandPlan("python -m bot.health");
    const start = switchCommands(plan, []).join("\n");
    const rollback = rollbackCommands(plan).join("\n");

    expect(start).not.toContain("install_edge");
    expect(start).not.toContain("app-proxy");
    expect(start).toContain("{{.State.Health.Status}}");
    expect(start).toContain("python -m bot.health");
    expect(start).toContain("did not pass its health check");
    expect(start).toMatchSnapshot("start-command");
    expect(rollback).toMatchSnapshot("rollback-command");
  });
});

describe("apps without a web process: CI workflows (FR-6809)", () => {
  for (const cfg of CI_PROVIDERS) {
    const { provider, workflowPath } = cfg;
    for (const [label, base] of [
      ["process", noWebProcessPlan()],
      ["command", noWebCommandPlan("python -m bot.health")],
    ] as const) {
      it(`renders ${provider} (${label}) with no HTTP health step and no edge check`, () => {
        const plan = DeployPlanSchema.parse({
          ...base,
          cicd: { ...base.cicd, ...cfg },
        });
        const file = renderWorkflow(plan, testContext());
        expect(file.path).toBe(workflowPath);
        expect(file.content).not.toContain("Validate the edge");
        expect(file.content).not.toContain("id: health");
        expect(file.content).not.toContain("curl -fsS");
        expect(file.content).not.toContain("wget -qO");
        if (
          provider === "gitlab-ci" ||
          provider === "bitbucket-pipelines" ||
          provider === "azure-pipelines"
        ) {
          expect(file.content).toContain(
            "The app has no web process: the start step checked it on the server.",
          );
        }
        expect(file.content).toMatchSnapshot(`${provider}-${label}`);
      });
    }
  }

  it("renders split workflow files and full deployment without edge or site files", () => {
    const plan = noWebProcessPlan();
    const files = renderWorkflowFiles(plan, testContext());
    expect(files.length).toBeGreaterThanOrEqual(1);
    const all = renderDeployment(plan, testContext());
    expect(all.filter((f) => f.kind === "runtime").map((f) => f.path)).toEqual([
      "opscrew/runtime/compose.yaml",
    ]);
  });
});

describe("apps without a web process: runbook", () => {
  it("names no URL and describes the process or command health check", () => {
    const ctx = testContext({ serverIpv4: "203.0.113.10" });
    const procRunbook = renderRunbook(noWebProcessPlan(), ctx);
    expect(procRunbook.content).not.toMatch(/https?:\/\/(203\.0\.113\.10|<server>)/);
    expect(procRunbook.content).not.toContain("## The shared edge");
    expect(procRunbook.content).toContain("no web process");
    expect(procRunbook.content).toMatchSnapshot("runbook-process");

    const cmdRunbook = renderRunbook(noWebCommandPlan("python -m bot.health"), ctx);
    expect(cmdRunbook.content).not.toMatch(/https?:\/\/(203\.0\.113\.10|<server>)/);
    expect(cmdRunbook.content).toContain("python -m bot.health");
    expect(cmdRunbook.content).toMatchSnapshot("runbook-command");

    const ownRunbook = renderRunbook(noWebProcessPlan({ provider: "own" }), ctx);
    expect(ownRunbook.content).not.toContain("http://<server>");
    expect(ownRunbook.content).not.toContain("## The shared edge");
  });
});
