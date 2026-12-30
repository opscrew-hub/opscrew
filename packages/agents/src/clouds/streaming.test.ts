/**
 * The command that `streaming-no-edge` prints for each managed cloud, given to the provider's own
 * `--set` on a design that has the cloud's edge.
 */
import type { ManagedCloudProviderDefinition } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import { evaluateStreamingPolicies } from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { loadAwsPlugin } from "../aws/loader";
import { loadAzurePlugin } from "../azure/loader";
import { loadGcpPlugin } from "../gcp/loader";
import { createTestPhaseDeps, nextPostgresFacts, testPlan } from "../testing";

const LOADERS = { aws: loadAwsPlugin, azure: loadAzurePlugin, gcp: loadGcpPlugin };

/** The policy's result for the app, streaming, on `target` with its domain on DNS only. */
function check(target: unknown) {
  const base = testPlan();
  const plan = {
    ...base,
    app: { ...base.app, streaming: true },
    dns: { provider: "none", domain: "radio.example.com", proxied: false, www: false },
    target,
  } as DeployPlan;
  const [result] = evaluateStreamingPolicies(plan);
  if (result === undefined) throw new Error("The policy said nothing.");
  return result;
}

describe("the command that takes a cloud's edge away from an app that streams", () => {
  it.each([
    ["aws", "balanced", { cloudFront: true }],
    ["aws", "production-ha", { cloudFront: true }],
    ["azure", "production-ha", {}],
    ["gcp", "balanced", {}],
    ["gcp", "production-ha", {}],
  ] as const)(
    "is taken by %s's %s design, and the policy then passes",
    async (id, preset, pins) => {
      const deps = await createTestPhaseDeps();
      const plugin: ManagedCloudProviderDefinition = await LOADERS[id](deps, {
        allowWorkspaceFallback: true,
      });
      const designed = plugin.designTarget?.({
        facts: nextPostgresFacts(),
        requirements: {
          schemaVersion: 1,
          answeredAt: "2026-12-30T12:00:00.000Z",
          expectedMonthlyUsers: "1k-10k",
          budgetMonthly: { amount: 500, currency: "USD" },
          provider: id,
          region: "eu-central",
          uptime: "standard",
          dataCriticality: "important",
          keepExternalServices: {},
          dnsProvider: "other",
          domain: "radio.example.com",
        },
        preset,
        pins,
      });
      const before = check(designed?.target);
      expect(before.passed).toBe(false);
      const flag = /--set (\S+)`/.exec(before.message)?.[1] ?? "";
      const after = plugin.applyOverrides?.({ target: designed?.target, setFlags: [flag] });
      expect(check(after?.target).passed).toBe(true);
    },
  );
});
