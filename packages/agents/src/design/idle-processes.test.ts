import type { DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { type CloudCompute, computeRuns, idleProcesses } from "./idle-processes";

const NONE = {} as ProjectFacts;
/** A job library whose worker has no command OpsCrew knows: the plan has no worker for it. */
const LIBRARY = {
  workers: [{ name: "bullmq", source: "library", single: false, evidence: ["dependency:bullmq"] }],
} as unknown as ProjectFacts;

const processes = (workers: string[], cron: string[], enabled = true) =>
  ({
    workers: workers.map((name) => ({ name, enabled })),
    cron: cron.map((name) => ({ name, enabled })),
  }) as unknown as DeployPlan["processes"];

const SERVERS = ["ec2-compose", "vm-compose", "compute-engine"] as const;

describe("the workers and cron jobs a managed cloud's compute doesn't run", () => {
  it.each([
    ["cloud-run", "Cloud Run", "compute-engine"],
    ["container-apps", "Azure Container Apps", "vm-compose"],
    ["app-service", "Azure App Service", "vm-compose"],
    ["lambda-web", "AWS Lambda", "ec2-compose"],
    ["lightsail-containers", "Amazon Lightsail", "ec2-compose"],
  ] as const)("names both on %s, and the server that runs them", (compute, place, server) => {
    expect(idleProcesses(compute, LIBRARY, processes(["worker"], ["cleanup"]))).toBe(
      `On ${place}, OpsCrew runs only the web process of an app: the workers worker and bullmq and the cron job cleanup won't run there. A server runs them beside the app: choose one with \`opscrew design --set compute=${server}\` (an app that is deployed already moves there), or run them somewhere else.`,
    );
  });

  it.each(["ecs-fargate", "ecs-ec2"] as const)("names only the cron jobs on %s", (compute) => {
    const text = idleProcesses(compute, LIBRARY, processes(["worker"], ["cleanup"]));
    expect(text).toMatch(
      /^On Amazon ECS, OpsCrew runs no scheduled jobs yet: the cron job cleanup won't run there\. A server runs it /,
    );
    expect(idleProcesses(compute, NONE, processes(["worker"], []))).toBeUndefined();
  });

  it("says nothing on a server, which runs both", () => {
    for (const compute of SERVERS) {
      expect(computeRuns(compute)).toMatchObject({ workers: true, cron: true });
      expect(
        idleProcesses(compute, LIBRARY, processes(["worker"], ["cleanup"])),
        compute,
      ).toBeUndefined();
    }
  });

  it("says nothing when there are none, or all are turned off", () => {
    const every: CloudCompute[] = ["cloud-run", "container-apps", "ecs-fargate", "lambda-web"];
    for (const compute of every) {
      expect(idleProcesses(compute, NONE, processes([], []))).toBeUndefined();
      expect(idleProcesses(compute, NONE, processes(["worker"], ["cleanup"], false))).toBe(
        undefined,
      );
    }
  });
});
