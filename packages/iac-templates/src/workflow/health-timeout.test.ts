// `deploy.healthTimeoutSeconds` (#617, T7013): how long a new copy may take, wherever one is waited
// for, and unchanged without it.
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { noWebCommandPlan, testContext, testPlan } from "../__fixtures__/plans";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { previewPlan } from "../previews/__fixtures__/plans";
import { renderCompose } from "../runtime";
import { renderSwarmStack } from "../swarm";
import { plainPhp, withBuild, withPlan } from "./__fixtures__/plans";
import { renderWorkflowFiles } from "./index";
import { renderPreviewWorkflow } from "./preview";

const BASE = withBuild(testPlan({ domain: "shop.example.com" }), "railpack", {
  language: "node",
  version: "22",
});
const withTimeout = (plan: DeployPlan, healthTimeoutSeconds: number, deploy = {}) =>
  withPlan(plan, { deploy: { healthTimeoutSeconds, ...deploy } });
const workflow = (plan: DeployPlan) =>
  renderWorkflowFiles(plan, testContext())
    .map((file) => file.content)
    .join("\n");
/** The values `flag` has in `text`, each once. */
const values = (text: string, flag: string) => [
  ...new Set([...text.matchAll(new RegExp(`${flag} (\\d+)s`, "g"))].map((match) => match[1])),
];

describe("deploy.healthTimeoutSeconds", () => {
  it("is kamal-proxy's wait for every new copy: a deploy's, a rollback's and a canary's", () => {
    const canary = DeployPlanSchema.parse({ ...BASE, scaling: { canary: { enabled: true } } });
    expect(values(workflow(BASE), "--deploy-timeout")).toEqual(["60"]);
    expect(values(workflow(withTimeout(BASE, 300)), "--deploy-timeout")).toEqual(["300"]);
    expect(values(workflow(plainPhp(BASE)), "--deploy-timeout")).toEqual(["60"]);
    expect(values(workflow(withTimeout(canary, 300)), "--deploy-timeout")).toEqual(["300"]);
  });

  it("holds a recreate's requests for at least the drain and that wait", () => {
    const recreate = { strategy: "recreate" } as const;
    expect(values(workflow(withPlan(BASE, { deploy: recreate })), "--max-pause")).toEqual(["90"]);
    expect(values(workflow(withTimeout(BASE, 60, recreate)), "--max-pause")).toEqual(["90"]);
    expect(values(workflow(withTimeout(BASE, 300, recreate)), "--max-pause")).toEqual(["330"]);
  });

  it("is the start period of the app's health check, on servers and a Swarm", () => {
    const period = (plan: DeployPlan) =>
      parse(renderCompose(plan).content).services.app.healthcheck.start_period;
    expect(period(BASE)).toBe("30s");
    expect(period(withTimeout(BASE, 300))).toBe("300s");
    const command = noWebCommandPlan("node health.js");
    expect(period(command)).toBe("60s");
    expect(period(withTimeout(command, 300))).toBe("300s");
    const swarm = (plan: DeployPlan) =>
      parse(
        renderSwarmStack(withPlan(plan, { deploy: { snapshots: false } }), testContext(), {
          configs: "file",
          dataNodeId: "x7g2m9k4p1q8r5t3v6w0y2z4a",
        }).stack.content,
      ).services.app.healthcheck.start_period;
    const stack = withBuild(portainerTestPlan({ web: { mode: "caddy" } }), "railpack");
    expect(swarm(withTimeout(stack, 300))).toBe("300s");
    expect(swarm(stack)).not.toBe("300s");
  });

  it("is waited out for an app without a web server", () => {
    const plan = noWebCommandPlan("node health.js");
    expect(workflow(plan)).toContain("_deadline=$(( $(date +%s) + 150 ))");
    expect(workflow(withTimeout(plan, 600))).toContain("_deadline=$(( $(date +%s) + 690 ))");
  });

  it("is what the step after a cancelled deploy waits longer for the start script (#621)", () => {
    expect(workflow(BASE)).toContain("flock -w 900 7");
    expect(workflow(BASE)).toContain("after 15 minutes");
    const slow = workflow(withTimeout(BASE, 330));
    expect(slow).toContain("flock -w 1230 7");
    expect(slow).not.toContain("flock -w 900 7");
    expect(slow).toContain("after 21 minutes");
  });

  it("is a preview's wait when it is longer than 180 seconds (#621)", () => {
    const wait = (plan: DeployPlan) =>
      /deadline=\$\(\(SECONDS \+ (\d+)\)\)/.exec(
        renderPreviewWorkflow(plan, testContext()).content,
      )?.[1];
    const preview = previewPlan({ secrets: "environment" });
    expect(wait(preview)).toBe("180");
    expect(wait(withTimeout(preview, 120))).toBe("180");
    expect(wait(withTimeout(preview, 600))).toBe("600");
  });

  it("gives the user's Portainer that much longer to serve the new version", () => {
    const plan = portainerTestPlan();
    expect(workflow(plan)).toContain("for attempt in $(seq 1 60); do");
    expect(workflow(withTimeout(plan, 300))).toContain("for attempt in $(seq 1 90); do");
  });
});
