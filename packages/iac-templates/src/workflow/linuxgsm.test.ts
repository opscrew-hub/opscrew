import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { noWebProcessPlan, testContext } from "../__fixtures__/plans";
import { renderDeployment } from "../render";
import { renderRunbook } from "../runbook";
import { renderCompose } from "../runtime";
import { DEPLOY_SECRETS, deploySecretNamesFor, renderWorkflowFiles } from "./index";

function nativePlan(provider: "own" | "hetzner" = "own") {
  const base = noWebProcessPlan({ provider, builder: "railpack" });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      publicPorts: [{ port: 2001, protocol: "udp", purpose: "Game traffic" }],
    },
    gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
    observability: { check: { enabled: false } },
  });
}

describe("bare-metal LinuxGSM deployment (#367)", () => {
  it.each(["own", "hetzner"] as const)("leaves the game port to systemd on %s", (provider) => {
    const plan = nativePlan(provider);
    const files = renderDeployment(plan, testContext());
    const compose = renderCompose(plan);
    expect(parse(compose.content).services).not.toHaveProperty("app");
    expect(compose.content).not.toMatch(/APP_IMAGE|2001:2001/);
    if (provider === "hetzner") {
      const vars = files.find((file) => file.path.endsWith("/terraform.tfvars.json"));
      expect(JSON.parse(vars?.content ?? "{}").public_ports).toEqual([{ port: 2001, protocol: "udp" }]);
    }
    const runbook = renderRunbook(plan, testContext());
    expect(runbook.content).toContain("opscrew-gamesrv-bot.service");
    expect(runbook.content).not.toMatch(/docker compose .*app|builds the image/i);
  });

  it("checks the approved service over pinned SSH with no image or app build step", () => {
    const plan = nativePlan();
    const [workflow, ...scripts] = renderWorkflowFiles(plan, testContext({ sshPort: 2222 }));
    const { jobs, on } = parse(workflow.content);
    expect(jobs.deploy.if).toContain("refs/heads/main");
    expect(jobs.deploy.if).toContain("OPSCREW_DEPLOY_PAUSED");
    expect(jobs.deploy.environment).toBe("production");
    expect(on.workflow_dispatch).toEqual({});
    expect(workflow.content).toContain("StrictHostKeyChecking=yes");
    expect(workflow.content).toContain("Port=2222");
    const text = [workflow, ...scripts].map((file) => file.content).join("\n");
    expect(text).toContain("systemctl is-active");
    expect(text).toContain("opscrew-gamesrv-bot.service");
    expect(text).not.toMatch(
      /docker|railpack|buildpack|APP_IMAGE|OPSCREW_BUILD|ghcr\.io|packages: write/i,
    );
    expect(text).not.toMatch(/systemctl (?:start|stop|restart|enable)|auto-install/);
    expect(deploySecretNamesFor(plan)).toEqual([
      DEPLOY_SECRETS.host,
      DEPLOY_SECRETS.sshKey,
      DEPLOY_SECRETS.knownHosts,
    ]);
  });

  it("never renders a second copy of the game for the LinuxGSM console", () => {
    const plan = DeployPlanSchema.parse({
      ...nativePlan(),
      gameServer: {
        ...nativePlan().gameServer,
        agent: { enabled: true, console: "linuxgsm", allowedActions: ["status"] },
      },
    });
    const files = renderDeployment(plan, testContext());
    const runtime = files
      .filter((file) => file.kind === "runtime")
      .map((f) => f.content)
      .join("\n");
    expect(runtime).not.toMatch(/APP_IMAGE|opscrew-console-relay|docker\.sock/);
  });

  it.each(["docker", undefined])("keeps the image and port for runtime %s", (runtime) => {
    const plan = DeployPlanSchema.parse({ ...nativePlan(), gameServer: { runtime } });
    expect(parse(renderCompose(plan).content).services.app.ports).toEqual(["2001:2001/udp"]);
    expect(renderWorkflowFiles(plan, testContext())[0].content).toContain("Railpack");
  });
});
