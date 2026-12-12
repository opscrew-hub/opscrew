import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { swarmStackEnvKeys } from "../swarm";
import { portainerTestPlan } from "./__fixtures__/plans";
import {
  type PortainerStackFile,
  renderPlaceholderStack,
  renderPortainerConnectorStack,
  renderUpdaterStack,
} from "./index";

/*
 * Checks the Swarm forms of the updater, webhook connector and placeholder stacks with
 * `docker stack config`, which parses, validates and interpolates a stack as `docker stack deploy`
 * does (no Swarm needed).
 * Runs only with OPSCREW_DOCKER_TESTS=1; it writes only to its own temporary folder, which it
 * removes.
 */

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const help = spawnSync("docker", ["stack", "config", "--help"], { encoding: "utf8" });
  if (help.status !== 0) return "docker stack config is not available";
  return undefined;
}

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping docker stack config: ${reason}`);

/** Runs `docker stack config` on the stack with every variable it reads set. */
function stackConfig(stack: PortainerStackFile) {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-swarm-own-stack-"));
  try {
    const stackFile = join(dir, "stack.yaml");
    writeFileSync(stackFile, stack.content);
    const values = Object.fromEntries(
      swarmStackEnvKeys(stack.content).map((key) => [key, `value-of-${key.toLowerCase()}`]),
    );
    const result = spawnSync("docker", ["stack", "config", "-c", stackFile], {
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, ...values },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(reason !== undefined)("docker stack config (OPSCREW_DOCKER_TESTS=1)", () => {
  const base = portainerTestPlan({ redeploy: "cloudflare" });
  const plan = DeployPlanSchema.parse({ ...base, target: { ...base.target, swarm: true } });
  const cases: [string, PortainerStackFile][] = [
    ["the updater", renderUpdaterStack(plan)],
    ["the webhook connector", renderPortainerConnectorStack(plan)],
    ["the next webhook connector", renderPortainerConnectorStack(plan, { next: true })],
    ["the deploy branch's placeholder", { name: "opscrew-shop", ...renderPlaceholderStack(plan) }],
  ];

  for (const [name, stack] of cases) {
    it(`accepts the Swarm stack of ${name}`, () => {
      const result = stackConfig(stack);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("restart_policy:");
      expect(result.stdout).toContain("driver: overlay");
    });
  }
});
