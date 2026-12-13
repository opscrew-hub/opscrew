import { snapshotParts } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, type HealthCheck } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import { drillApprovalLines } from "./drill-core";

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
