import type { ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { AZURE_MANAGED_PROVIDER, applyAzureOverrides, designAzureTarget } from "./index";

/**
 * Feature 083 (T8311): the app's plain environment variables (`appEnv`) and the stop grace reach
 * Container Apps' container through the contract's `renderHcl`, never as a secret.
 */

const facts = {
  schemaVersion: 1,
  name: "shop",
  appKind: "fullstack",
  platformExport: "none",
  port: 8080,
  services: [],
  envVars: [],
  warnings: [],
} as unknown as ProjectFacts;

const requirements = {
  schemaVersion: 1,
  expectedMonthlyUsers: "1k-10k",
  budgetMonthly: { amount: 40, currency: "USD" },
  provider: "azure",
  region: "eu-central",
  uptime: "standard",
  dataCriticality: "important",
} as unknown as Requirements;

const target = (sets: string[] = []) =>
  applyAzureOverrides(designAzureTarget({ facts, requirements, preset: "lean" }).target, [
    "compute=container-apps",
    ...sets,
  ]).target;

function compute(
  t: ReturnType<typeof target>,
  extra: { appEnv?: Record<string, string>; stopGraceSeconds?: number; secretNames?: string[] },
): string {
  const files = AZURE_MANAGED_PROVIDER.renderHcl?.({
    appName: "shop",
    environment: "prod",
    target: t,
    githubRepo: "acme/shop",
    ...extra,
  });
  return files?.find((f) => f.path === "compute.tf")?.content ?? "";
}

describe("083 T8311 the app's plain environment and stop grace on Container Apps", () => {
  it("renders each variable, sorted, and the termination grace in the template", () => {
    const hcl = compute(target(), {
      appEnv: { OPSCREW_PHP_MEMORY_LIMIT: "256M", APP_ENV: "prod" },
      stopGraceSeconds: 30,
    });
    expect(hcl).toContain("termination_grace_period_seconds = 30");
    expect(hcl).toMatch(
      /env \{\n\s+name {2}= "APP_ENV"\n\s+value = "prod"\n\s+\}\n\s+env \{\n\s+name {2}= "OPSCREW_PHP_MEMORY_LIMIT"\n\s+value = "256M"/,
    );
  });

  it("without them, has no grace and only the port of the sample that runs before a deploy", () => {
    const hcl = compute(target(), {});
    expect(hcl).not.toContain("termination_grace_period_seconds");
    expect(hcl.match(/env \{\n\s+name {2}= "(\w+)"/g)).toHaveLength(1);
    expect(hcl).toContain('"ASPNETCORE_HTTP_PORTS"');
  });

  it("refuses a planned secret's name, another compute, a bad name or value, and a bad grace", () => {
    expect(() =>
      compute(target(), { appEnv: { APP_SECRET: "x" }, secretNames: ["APP_SECRET"] }),
    ).toThrow(/APP_SECRET is one of the app's secrets/);
    expect(() => compute(target(["compute=app-service"]), { appEnv: { A: "1" } })).toThrow(
      /only on Container Apps, not on app-service/,
    );
    expect(() => compute(target(), { appEnv: { "1BAD": "x" } })).toThrow(/can't name a variable/);
    expect(() => compute(target(), { appEnv: { A: "x\ny" } })).toThrow(/single line/);
    expect(() => compute(target(), { stopGraceSeconds: 601 })).toThrow(/from 0 to 600/);
  });
});
