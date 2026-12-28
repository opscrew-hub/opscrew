import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dotenvxFile, dotenvxValue } from "@opscrew/core/testing";
import { snapshotParts } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, type HealthCheck } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createProject, createTestPhaseDeps, testPlan } from "../testing";
import { drillApprovalLines, drillEnvFor } from "./drill-core";

function noWebPlan(healthCheck: HealthCheck): DeployPlan {
  const base = testPlan({ deployed: true });
  const { port: _port, healthPath: _healthPath, ...appRest } = base.app;
  return DeployPlanSchema.parse({
    ...base,
    app: { ...appRest, name: "bot", healthCheck },
    deploy: { ...base.deploy, strategy: "recreate" },
    dns: { provider: "none", proxied: false, www: false },
    security: { ...base.security, httpAllowedFrom: "any" },
  });
}

describe("drillApprovalLines", () => {
  it("keeps the HTTP healthPath wording for a web app", () => {
    const plan = testPlan({ deployed: true });
    const parts = snapshotParts(plan);
    const lines = drillApprovalLines({ plan, parts, checked: true, valueNames: [] });
    expect(lines.health).toContain("the app's own health check (/api/health) until healthy");
  });

  it("names the command for a no-web plan with healthCheck.kind = command", () => {
    const plan = noWebPlan({ kind: "command", command: "python -m bot.health" });
    const parts = snapshotParts(plan);
    const lines = drillApprovalLines({ plan, parts, checked: true, valueNames: [] });
    expect(lines.health).toContain("python -m bot.health");
    expect(lines.health).toContain("until healthy, at most 5 minutes");
  });

  it("names the extended health wait when startPeriodSeconds is 600 (#300)", () => {
    const plan = noWebPlan({
      kind: "command",
      command: "python -m bot.health",
      startPeriodSeconds: 600,
    });
    const parts = snapshotParts(plan);
    const lines = drillApprovalLines({ plan, parts, checked: true, valueNames: [] });
    expect(lines.health).toContain("until healthy, at most 690 seconds");
  });

  it("says 'the process keeps running' for a no-web plan with healthCheck.kind = process", () => {
    const plan = noWebPlan({ kind: "process" });
    const parts = snapshotParts(plan);
    const lines = drillApprovalLines({ plan, parts, checked: false, valueNames: [] });
    expect(lines.health).toContain("the process keeps running");
    expect(lines.health).toContain("db must answer and hold at least one table");
  });
});

describe("drillEnvFor", () => {
  it("stops at an encrypted .env.preview, before the copy gets a value (116)", async () => {
    const plan = testPlan({ deployed: true });
    const { root } = await createProject(plan);
    const deps = await createTestPhaseDeps({ root });
    const value = dotenvxValue("preview");
    await writeFile(join(root, ".env.preview"), dotenvxFile([`STRIPE_SECRET_KEY=${value}`]));
    const error = await drillEnvFor(deps, plan).catch((e) => e);
    expect(error).toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining(".env.preview is encrypted with dotenvx"),
      hint: expect.stringContaining("plain NAME=value lines"),
    });
    expect(`${error.message} ${error.hint}`).not.toContain(value);
  });
});
