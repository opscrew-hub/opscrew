import type { ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { applyGcpOverrides, designGcpTarget, GCP_MANAGED_PROVIDER } from "./index";

/**
 * Feature 083 (T8311): the app's plain environment variables (`appEnv`) reach Cloud Run's
 * container through the contract's `renderHcl`, never as a secret. Cloud Run's stop grace is
 * fixed, so `stopGraceSeconds` changes nothing.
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
  provider: "gcp",
  region: "us-east",
  uptime: "standard",
  dataCriticality: "important",
} as unknown as Requirements;

const target = (sets: string[] = []) =>
  applyGcpOverrides(designGcpTarget({ facts, requirements, preset: "lean" }).target, sets).target;

function compute(
  t: ReturnType<typeof target>,
  extra: { appEnv?: Record<string, string>; stopGraceSeconds?: number; secretNames?: string[] },
): string {
  const files = GCP_MANAGED_PROVIDER.renderHcl?.({
    appName: "shop",
    environment: "prod",
    target: t,
    githubRepo: "acme/shop",
    ...extra,
  });
  return files?.find((f) => f.path === "compute.tf")?.content ?? "";
}

describe("083 T8311 the app's plain environment on Cloud Run", () => {
  it("renders each variable, sorted, and no secret; the stop grace changes nothing", () => {
    const hcl = compute(target(), {
      appEnv: { OPSCREW_PHP_MEMORY_LIMIT: "256M", APP_ENV: "prod" },
      secretNames: ["APP_SECRET"],
      stopGraceSeconds: 120,
    });
    expect(hcl).toMatch(
      /env \{\n\s+name {2}= "APP_ENV"\n\s+value = "prod"\n\s+\}\n\n\s+env \{\n\s+name {2}= "OPSCREW_PHP_MEMORY_LIMIT"\n\s+value = "256M"\n\s+\}\n {4}\}/,
    );
    expect(hcl).toBe(
      compute(target(), {
        appEnv: { OPSCREW_PHP_MEMORY_LIMIT: "256M", APP_ENV: "prod" },
        secretNames: ["APP_SECRET"],
      }),
    );
  });

  it("without them, the service is as before", () => {
    expect(compute(target(), {})).not.toMatch(/env \{/);
  });

  it("refuses a planned secret's name, Compute Engine, and a bad name or value", () => {
    expect(() =>
      compute(target(), { appEnv: { APP_SECRET: "x" }, secretNames: ["APP_SECRET"] }),
    ).toThrow(/APP_SECRET is one of the app's secrets/);
    expect(() => compute(target(["compute=compute-engine"]), { appEnv: { A: "1" } })).toThrow(
      /only on Cloud Run, not on compute-engine/,
    );
    expect(() => compute(target(), { appEnv: { "1BAD": "x" } })).toThrow(/can't name a variable/);
    expect(() => compute(target(), { appEnv: { A: "x\ny" } })).toThrow(/single line/);
  });

  it("renders stop_grace_period on Compute Engine only when stopGraceSeconds is given (#623)", () => {
    const vm = target(["compute=compute-engine"]);
    expect(compute(vm, {})).not.toContain("stop_grace_period:");
    expect(compute(vm, { stopGraceSeconds: 35 })).toContain(
      "restart: unless-stopped\\n    stop_grace_period: 35s\\n",
    );
    expect(() => compute(vm, { stopGraceSeconds: 0 })).toThrow(/whole number above 0/);
  });
});
