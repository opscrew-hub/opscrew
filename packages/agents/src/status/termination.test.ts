import { Redactor } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import { ownPlan, testPlan } from "../testing";
import { AWAITING_EMAIL_CONFIRMATION_STATUS, emailTerminationStatusReport } from "./termination";

function ovhVpsPlan(destroyedAt?: string): DeployPlan {
  const base = ownPlan();
  return DeployPlanSchema.parse({
    ...base,
    target: {
      ...base.target,
      created: {
        provider: "ovhcloudvps",
        location: "DE",
        serverType: "vps-2027-model1",
      },
    },
    deployment: {
      ...base.deployment,
      ...(destroyedAt !== undefined ? { destroyedAt } : {}),
    },
  });
}

function makeDeps() {
  const entries: unknown[] = [];
  const audit = {
    async append(entry: unknown) {
      entries.push(entry);
    },
  } as unknown as PhaseDeps["audit"];
  return {
    deps: {
      env: {},
      fetch: globalThis.fetch,
      redactor: new Redactor(),
      version: "0.1.0",
      audit,
    },
    entries,
  };
}

describe("emailTerminationStatusReport (T8005)", () => {
  it("makes zero API calls for non-confirm-by-email providers", async () => {
    const { deps, entries } = makeDeps();
    let called = false;
    const res = await emailTerminationStatusReport(deps, testPlan(), {
      async findAppServers() {
        called = true;
        return [];
      },
    });
    expect(called).toBe(false);
    expect(entries).toHaveLength(0);
    expect(res).toEqual({ lines: [], awaiting: [] });
  });

  it("reports 'termination awaiting the email confirmation' when the VPS is pending termination", async () => {
    const { deps, entries } = makeDeps();
    const res = await emailTerminationStatusReport(deps, ovhVpsPlan(), {
      async findAppServers() {
        return [
          {
            id: "vps-001.vps.ovh.net",
            name: "opscrew-app:shop",
            status: AWAITING_EMAIL_CONFIRMATION_STATUS,
          },
        ];
      },
    });
    expect(entries).toHaveLength(1);
    expect(res.awaiting).toEqual([
      { id: "vps-001.vps.ovh.net", name: "opscrew-app:shop", provider: "ovhcloudvps" },
    ]);
    expect(res.lines[0]).toContain("termination awaiting the email confirmation");
    expect(res.lines[0]).toContain("billing stops only once confirmed");
  });

  it("reports awaiting when plan.deployment.destroyedAt is set and the VPS still exists", async () => {
    const { deps } = makeDeps();
    const res = await emailTerminationStatusReport(deps, ovhVpsPlan("2026-12-12T10:00:00Z"), {
      async findAppServers() {
        return [{ id: "vps-002.vps.ovh.net", name: "opscrew-app:shop", status: "running" }];
      },
    });
    expect(res.awaiting).toHaveLength(1);
    expect(res.lines[0]).toContain("termination awaiting the email confirmation");
  });

  it("returns no lines once the VPS is gone", async () => {
    const { deps } = makeDeps();
    const res = await emailTerminationStatusReport(deps, ovhVpsPlan("2026-12-12T10:00:00Z"), {
      async findAppServers() {
        return [];
      },
    });
    expect(res).toEqual({ lines: [], awaiting: [] });
  });
});
