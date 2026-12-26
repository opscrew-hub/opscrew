/**
 * The deploy workflow of an app that `opscrew stop` stopped at its cloud ends before it changes
 * anything (feature 110, FR-11011): its first look, run in a shell with the cloud's CLI as a fake.
 */
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedCloudProviderId } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { managedCloudProject } from "../testing";

interface Step {
  name: string;
  if?: string;
  env?: Record<string, string>;
  run?: string;
}

const ENDS = "End here when the app is stopped";
const HAS_BASH = spawnSync("bash", ["-c", "python3 -c 'print(1)'"]).status === 0;

async function stepsOf(cloud: ManagedCloudProviderId, compute: string): Promise<Step[]> {
  const { deps, plan } = await managedCloudProject(cloud, {
    setFlags: [`compute=${compute}`],
    facts: { services: [] },
  });
  const text = await readFile(join(deps.paths.root, plan.cicd.workflowPath), "utf8");
  return (parse(text) as { jobs: { deploy: { steps: Step[] } } }).jobs.deploy.steps;
}

/** Runs `step` where the cloud's CLI answers `says`, or fails with it. */
function run(step: Step | undefined, says: string, status = 0) {
  const tools = ["aws", "gcloud", "curl", "az"].map(
    (name) =>
      `${name}() { echo "$*" >> /dev/null; printf '%s\\n' "$SAYS" >&${status === 0 ? 1 : 2}; return ${status}; }`,
  );
  const env = Object.fromEntries(
    Object.entries(step?.env ?? {}).map(([name, value]) => [
      name,
      value.replace(/\$\{\{ [^}]+ \}\}/g, "x"),
    ]),
  );
  const ran = spawnSync("bash", ["-c", `${tools.join("\n")}\n${step?.run}`], {
    encoding: "utf8",
    env: { ...process.env, ...env, SAYS: says },
  });
  return { status: ran.status, text: ran.stdout + ran.stderr };
}

const scaling = (scalingMode: string, manualInstanceCount?: number) =>
  JSON.stringify({ scaling: { scalingMode, manualInstanceCount } });

/** What the cloud says of an app that is stopped, and of apps that aren't. */
const SAYS: readonly [ManagedCloudProviderId, string, string, readonly string[]][] = [
  ["aws", "ecs-fargate", "0", ["2", "1"]],
  ["aws", "lambda-web", "0", ["None", "10"]],
  ["gcp", "cloud-run", scaling("MANUAL"), [scaling("MANUAL", 2), scaling("AUTOMATIC"), "{}"]],
  ["gcp", "compute-engine", "TERMINATED", ["RUNNING", "STAGING"]],
  ["azure", "container-apps", "Stopped", ["Running", ""]],
  ["azure", "app-service", "Stopped", ["Running"]],
  ["azure", "vm-compose", "PowerState/deallocated", ["PowerState/running"]],
  // Shut down from inside.
  ["azure", "vm-compose", "PowerState/stopped", ["PowerState/starting", ""]],
];

describe.skipIf(!HAS_BASH)("a deploy of an app that is stopped", () => {
  it.each(SAYS)(
    "on %s with %s ends before it changes anything",
    async (cloud, compute, off, on) => {
      const steps = await stepsOf(cloud, compute);
      const at = steps.findIndex(({ name }) => name === ENDS);
      const before = steps
        .slice(0, at)
        .filter(({ name }) => /deploy|release|update|register/i.test(name));
      expect(at).toBeGreaterThan(0);
      expect(before).toEqual([]);
      const ended = run(steps[at], off);
      expect(ended.status, ended.text).toBe(1);
      expect(ended.text).toContain("npx opscrew start (its environment is prod)");
      for (const says of on) {
        const { status, text } = run(steps[at], says);
        expect(status, `${says}: ${text}`).toBe(0);
      }
      // No answer isn't one that says that it runs.
      const refused = run(steps[at], "AccessDenied", 1);
      expect(refused.status).not.toBe(0);
      expect(refused.text).not.toContain("The app is stopped");
    },
  );

  it("goes on where Lambda has no function yet", async () => {
    const step = (await stepsOf("aws", "lambda-web")).find(({ name }) => name === ENDS);
    expect(run(step, "ResourceNotFoundException", 1).status).toBe(0);
  });

  it("says after the deploy on Lightsail, whose role can't look before it, that nothing runs", async () => {
    const steps = await stepsOf("aws", "lightsail-containers");
    expect(steps.map(({ name }) => name)).not.toContain(ENDS);
    const run = steps.find(({ name }) => name.includes("Lightsail"))?.run ?? "";
    const tail = run.slice(run.indexOf("read -r VERSION"));
    const said = (sent: string) =>
      spawnSync("bash", ["-c", tail], {
        encoding: "utf8",
        env: { ...process.env, SENT: sent, HEALTH_PATH: "/", APP_PORT: "1", SERVICE_NAME: "s" },
      });
    expect(said("3\tTrue")).toMatchObject({
      status: 1,
      stdout: expect.stringContaining("npx opscrew start"),
    });
    expect(said("3\tFalse")).toMatchObject({
      status: 0,
      stdout: expect.stringContaining("Sent deployment 3"),
    });
  });
});
