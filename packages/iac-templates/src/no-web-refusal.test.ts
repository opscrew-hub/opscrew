import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "./__fixtures__/plans";
import { renderHostingWorkflow } from "./hosting/workflow";
import { renderPortainerStack } from "./portainer-target/stack";

/** A synthetic plan without a web process reaching a refused renderer path (T6802). */
function withoutWebProcess(plan: DeployPlan): DeployPlan {
  const { port: _port, healthPath: _hp, ...app } = plan.app;
  return {
    ...plan,
    app: { ...app, healthCheck: { kind: "process" } },
  };
}

describe("requireWebProcess refusals in @opscrew/iac-templates (T6802)", () => {
  it("throws INTERNAL when a plan without a web process reaches the Portainer stack", () => {
    const base = testPlan({ domain: "shop.example.com" });
    const portainerPlan: DeployPlan = withoutWebProcess({
      ...base,
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 2,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "caddy" },
      },
    });
    let thrown: unknown;
    try {
      renderPortainerStack(portainerPlan, testContext());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OpsCrewError);
    expect((thrown as OpsCrewError).code).toBe("INTERNAL");
    expect((thrown as OpsCrewError).message).toBe(
      "A plan without a web process reached the Portainer stack.",
    );
  });

  it("throws INTERNAL when a plan without a web process reaches the hosting release", () => {
    const base = testPlan({ domain: "shop.example.com" });
    const hostingPlan: DeployPlan = withoutWebProcess({
      ...base,
      target: {
        provider: "hosting",
        panel: "cpanel",
        app: "php",
        webRoot: "public",
        docroot: "direct",
        cron: [],
      },
    });
    let thrown: unknown;
    try {
      renderHostingWorkflow(hostingPlan);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OpsCrewError);
    expect((thrown as OpsCrewError).code).toBe("INTERNAL");
    expect((thrown as OpsCrewError).message).toBe(
      "A plan without a web process reached the hosting release.",
    );
  });
});
