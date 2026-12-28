// Feature 116: `environment.encryptedEnvFile` on plans (T11607, FR-11607).
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { previewPlanOf } from "./__fixtures__/preview-plan";
import { CICD_HOSTS, type CicdProvider } from "./cicd-hosts";
import {
  DeployPlanSchema,
  EncryptedEnvFileSchema,
  parseArtifact,
  serializeArtifact,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);

async function loadPlanFixture(name = "plan.yaml") {
  return parseArtifact("plan", await readFile(new URL(name, FIXTURES), "utf8"), name);
}

function planIssues(plan: unknown): string[] {
  const result = DeployPlanSchema.safeParse(plan);
  return result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

function expectIssue(found: string[], path: string, ...parts: string[]) {
  const atPath = found.filter((line) => line.startsWith(`${path}: `));
  expect(atPath.length, found.join("\n")).toBeGreaterThanOrEqual(1);
  for (const part of parts) expect(atPath[0]).toContain(part);
}

describe("EncryptedEnvFileSchema", () => {
  it("accepts repo-relative dotenv paths", () => {
    for (const valid of [".env", ".env.production", "config/prod.env", "deploy/env/.env.staging"]) {
      expect(EncryptedEnvFileSchema.parse(valid)).toBe(valid);
    }
  });

  it("refuses absolute, traversal, whitespace, flag-like and internal paths", () => {
    for (const bad of [
      "",
      ".",
      "..",
      "/etc/app.env",
      "C:/app/.env",
      "config\\prod.env",
      "config/../.env",
      "config/./.env",
      "config/",
      "config//prod.env",
      "-flag.env",
      "dir/-flag.env",
      "my file.env",
      ".env\nEXTRA=1",
      ".git/config",
      ".opscrew/plan.yaml",
    ]) {
      expect(EncryptedEnvFileSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe("DeployPlanSchema environment.encryptedEnvFile rules (116, FR-11607)", () => {
  it("is absent by default and existing fixture plans round-trip unchanged", async () => {
    const plan = await loadPlanFixture();
    expect(plan.environment?.encryptedEnvFile).toBeUndefined();
    const yaml = serializeArtifact("plan", plan);
    expect(yaml).not.toContain("encryptedEnvFile");
  });

  it("accepts environment.encryptedEnvFile with runner server or runner host", async () => {
    const base = await loadPlanFixture();
    const onServer = DeployPlanSchema.parse({
      ...base,
      environment: { runner: "server", encryptedEnvFile: ".env.production" },
    });
    expect(onServer.environment?.encryptedEnvFile).toBe(".env.production");

    const onHost = DeployPlanSchema.parse({
      ...base,
      environment: {
        runner: "host",
        runnerHost: { name: "build-box", arch: "amd64" },
        encryptedEnvFile: "config/prod.env",
      },
    });
    expect(onHost.environment?.encryptedEnvFile).toBe("config/prod.env");
  });

  it("refuses hosted runners (default or explicit github) with the reason", async () => {
    const base = await loadPlanFixture();
    const implicitHosted = planIssues({
      ...base,
      environment: { encryptedEnvFile: ".env.production" },
    });
    expectIssue(
      implicitHosted,
      "environment.encryptedEnvFile",
      'requires environment.runner "server" or "host"',
      "Git host",
    );

    const explicitHosted = planIssues({
      ...base,
      environment: { runner: "github", encryptedEnvFile: ".env.production" },
    });
    expectIssue(
      explicitHosted,
      "environment.encryptedEnvFile",
      'requires environment.runner "server" or "host"',
      "Git host",
    );
  });

  it("refuses runner local on localhost targets with the reason", async () => {
    const local = await loadPlanFixture("before-placement/plan-localhost.yaml");
    const issues = planIssues({
      ...local,
      environment: { runner: "local", encryptedEnvFile: ".env" },
    });
    expectIssue(
      issues,
      "environment.encryptedEnvFile",
      'requires environment.runner "server" or "host"',
      '"local"',
    );
  });

  it("refuses preview environments", async () => {
    const preview = previewPlanOf(await loadPlanFixture());
    const issues = planIssues({
      ...preview,
      environment: { ...preview.environment, encryptedEnvFile: ".env.preview" },
    });
    expectIssue(issues, "environment.encryptedEnvFile", "preview environment");
  });

  it("refuses own Docker Swarm targets", async () => {
    const own = await loadPlanFixture("before-placement/plan-own.yaml");
    const issues = planIssues({
      ...own,
      target: { ...own.target, swarm: true },
      environment: { runner: "server", encryptedEnvFile: ".env.production" },
    });
    expectIssue(issues, "environment.encryptedEnvFile", "Docker Swarm");
  });

  it("refuses CI providers that do not support self-hosted server/host runners", async () => {
    const base = await loadPlanFixture();
    const noRunnerProviders = (Object.keys(CICD_HOSTS) as CicdProvider[]).filter(
      (id) => !CICD_HOSTS[id].serverRunner,
    );
    expect(noRunnerProviders.length).toBeGreaterThan(0);
    for (const provider of noRunnerProviders) {
      const issues = planIssues({
        ...base,
        cicd: { ...base.cicd, provider },
        environment: { runner: "server", encryptedEnvFile: ".env.production" },
      });
      expect(issues.length, provider).toBeGreaterThan(0);
    }
  });
});
