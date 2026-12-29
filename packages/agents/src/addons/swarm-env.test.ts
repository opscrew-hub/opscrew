import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ownPlan } from "../testing";
import { resolveSwarmAddonEnv } from "./swarm-env";

describe("resolveSwarmAddonEnv (Feature 113, B3)", () => {
  it("generates and redacts persistent monitoring, gitea, and beszel hub secrets", async () => {
    const deps = await createTestPhaseDeps();
    const base = ownPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      deploy: { ...base.deploy, snapshots: false },
      target: { ...base.target, swarm: true },
      gitea: {
        enabled: true,
        version: "28.4.0",
        hostname: "git.example.com",
        adminEmail: "admin@example.com",
      },
      observability: {
        beszel: { enabled: true, version: "0.21.1", mode: "hub", access: "local" },
      },
    });

    const mon1 = await resolveSwarmAddonEnv(deps, plan, "monitoring", ["OPSCREW_GRAFANA_PASSWORD"]);
    const mon2 = await resolveSwarmAddonEnv(deps, plan, "monitoring", ["OPSCREW_GRAFANA_PASSWORD"]);
    expect(mon1.OPSCREW_GRAFANA_PASSWORD).toBeTruthy();
    expect(mon2.OPSCREW_GRAFANA_PASSWORD).toBe(mon1.OPSCREW_GRAFANA_PASSWORD);
    expect(deps.redactor.redact(`pw=${mon1.OPSCREW_GRAFANA_PASSWORD}`)).not.toContain(
      mon1.OPSCREW_GRAFANA_PASSWORD as string,
    );

    const gitea = await resolveSwarmAddonEnv(deps, plan, "gitea", [
      "GITEA_ROOT_URL",
      "GITEA_SECRET_KEY",
    ]);
    expect(gitea.GITEA_ROOT_URL).toBe("https://git.example.com/");
    expect(gitea.GITEA_SECRET_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(deps.redactor.redact(`k=${gitea.GITEA_SECRET_KEY}`)).not.toContain(
      gitea.GITEA_SECRET_KEY as string,
    );

    const beszel = await resolveSwarmAddonEnv(deps, plan, "beszel", [
      "BESZEL_USER_EMAIL",
      "BESZEL_PASSWORD",
      "BESZEL_KEY",
      "BESZEL_TOKEN",
    ]);
    expect(beszel.BESZEL_USER_EMAIL).toBe("admin@opscrew.invalid");
    expect(beszel.BESZEL_PASSWORD).toBeTruthy();
    expect(beszel.BESZEL_KEY).toMatch(/^ssh-ed25519 /);
    expect(beszel.BESZEL_TOKEN).toMatch(/^[0-9a-f]{48}$/);
    expect(deps.redactor.redact(`t=${beszel.BESZEL_TOKEN}`)).not.toContain(
      beszel.BESZEL_TOKEN as string,
    );
  });

  it("fails closed when required grafana-cloud or external beszel agent secrets are missing", async () => {
    const deps = await createTestPhaseDeps();
    const base = ownPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      deploy: { ...base.deploy, snapshots: false },
      target: { ...base.target, swarm: true },
      observability: {
        grafanaCloud: {
          enabled: true,
          version: "1.21.3",
          metrics: { url: "https://prom.example.com/push", user: "123" },
          logs: { url: "https://logs.example.com/push", user: "456" },
        },
      },
    });

    await expect(
      resolveSwarmAddonEnv(deps, plan, "grafana-cloud", ["GRAFANA_API_KEY"]),
    ).rejects.toThrow(/missing required value \(GRAFANA_API_KEY\)/);

    const apiKey = fakeSecret("generic-password", "grafana-cloud-key");
    deps.env = { OPSCREW_GRAFANA_CLOUD_TOKEN: apiKey };
    const resolved = await resolveSwarmAddonEnv(deps, plan, "grafana-cloud", ["GRAFANA_API_KEY"]);
    expect(resolved.GRAFANA_API_KEY).toBe(apiKey);
    expect(deps.redactor.redact(`key=${apiKey}`)).not.toContain(apiKey);
  });
});
