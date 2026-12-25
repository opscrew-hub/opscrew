/**
 * GitHub refuses a whole workflow when one step's `run` is longer than 21000 characters (#96). What
 * a deploy to a managed cloud runs has parts that grow with the app: its secrets, workers, scheduled
 * jobs and release command. So a large app's workflow is measured here on each kind of compute.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DeclaredAppSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { runAwsDesign } from "../aws/design";
import { runAzureDesign } from "../azure/design";
import { runGcpDesign } from "../gcp/design";
import { managedCloudProject, provisionManagedCloud } from "../testing/managed-cloud";

const MAX_RUN = 21_000;
/** What Linux takes for one variable of a program, which is where a long script goes instead. */
const MAX_ENV = 128 * 1024;
const several = <T>(count: number, one: (index: number) => T) =>
  Array.from({ length: count }, (_, index) => one(index + 1));

const COMMAND = "node --max-old-space-size=256 dist/packages/background/entrypoints";
const PROCESSES = DeclaredAppSchema.parse({
  schemaVersion: 1,
  processes: {
    workers: several(12, (index) => ({
      name: `background-worker-number-${index}`,
      command: `${COMMAND}/worker-${index}.js --queue "queue-${index}" --concurrency 25`,
      memoryMb: 256,
      single: index % 2 === 0,
    })),
    cron: several(30, (index) => ({
      name: `scheduled-report-number-${index}`,
      schedule: `${index} 3 * * *`,
      command: `${COMMAND}/report-${index}.js --kind "kind-${index}" && echo "report ${index} sent"`,
    })),
  },
});
const envVars = several(60, (index) => ({
  // Two digits each, so that they are in order.
  name: `THIRD_PARTY_INTEGRATION_NUMBER_${index + 10}_SECRET_KEY`,
  files: ["src/env.ts"],
  clientExposed: false,
  secretLikely: true,
}));

const COMPUTES = [
  ["aws", "ecs-fargate"],
  ["aws", "ecs-ec2"],
  ["aws", "ec2-compose"],
  ["azure", "container-apps"],
  ["azure", "vm-compose"],
  ["azure", "app-service"],
  ["gcp", "cloud-run"],
  ["gcp", "compute-engine"],
] as const;

describe("a large app's deploy workflow", () => {
  it.each(COMPUTES)("has no step on %s, %s that GitHub refuses", async (id, compute) => {
    // App Service runs no release command by itself.
    const releases = compute !== "app-service";
    const facts = {
      envVars,
      build: releases ? { releaseCommand: `${COMMAND}/migrate.js --all-tenants` } : {},
    };
    const setFlags = [`compute=${compute}`];
    if (compute === "ecs-ec2") setFlags.push("compute.instanceType=t4g.2xlarge");
    const { deps, engine } = await managedCloudProject(id, { deployed: false, setFlags, facts });
    const input = {
      optionId: `${id}-balanced`,
      allowWorkspaceFallback: true,
      setFlags,
      declared: PROCESSES,
    };
    const { plan } =
      id === "aws"
        ? await runAwsDesign(deps, input)
        : id === "azure"
          ? await runAzureDesign(deps, input)
          : await runGcpDesign(deps, input);
    await provisionManagedCloud(id, deps, { plan, engine, secrets: [] });
    const text = await readFile(join(deps.paths.root, plan.cicd.workflowPath), "utf8");
    const { jobs } = parse(text) as {
      jobs: Record<
        string,
        { steps: { name?: string; run?: string; env?: Record<string, unknown> }[] }
      >;
    };
    const lengths = Object.values(jobs).flatMap(({ steps }) =>
      steps.map(({ name, run = "" }) => ({ name, length: run.length })),
    );
    expect(lengths.length).toBeGreaterThan(3);
    expect(lengths.filter(({ length }) => length > MAX_RUN)).toEqual([]);
    const values = Object.values(jobs).flatMap(({ steps }) =>
      steps.flatMap(({ env = {} }) => Object.values(env).map((value) => String(value).length)),
    );
    expect(Math.max(...values)).toBeLessThan(MAX_ENV);
  });
});
