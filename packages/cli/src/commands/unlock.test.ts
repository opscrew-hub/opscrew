import { randomBytes } from "node:crypto";
import { type UnlockServices, unlockCommand } from "@opscrew/agents";
import { firstAppLook } from "@opscrew/agents/testing";
import { cryptKeyId } from "@opscrew/connector-ssh-host";
import { resolveProjectPaths } from "@opscrew/core";
import { DeployPlanSchema, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { run } from "../ui/__fixtures__/harness";
import { stagingProjects } from "../ui/__fixtures__/snapshots";

const BOOT_A = "0f6d2c1e-8a4b-4c3d-9e2f-1a2b3c4d5e6f";
const BOOT_B = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

const projects = stagingProjects();
const { project } = projects;

function inspectOutput(unlocked: boolean): string {
  return [
    "backing=file",
    "backingPresent=yes",
    `unlocked=${unlocked ? "2026-12-13T05:00:00Z user" : ""}`,
    `mounted=${unlocked ? "yes" : "no"}`,
    `marker=${unlocked ? "opscrew-crypt 1 shop" : ""}`,
    `unit=${unlocked ? "active" : "inactive"}`,
    `size=${20 * 1024 ** 3}`,
    `used=${4 * 1024 ** 3}`,
    `disk=${20 * 1024 ** 3}`,
    `filesystem=${20 * 1024 ** 3}`,
  ].join("\n");
}

async function setup(options: { unlocked?: boolean; bootId?: string } = {}) {
  const ctx = await projects.setup({});
  const { root, env } = project();
  const paths = resolveProjectPaths(root, { env, environment: "staging" });
  await firstAppLook(paths);
  const existing = await readArtifact("plan", paths.files.plan);
  await writeArtifact(
    "plan",
    paths.files.plan,
    DeployPlanSchema.parse({
      ...existing,
      dataEncryption: { backing: "file", sizeGb: 20 },
    }),
  );
  const key = randomBytes(32).toString("base64");
  const keyId = cryptKeyId(key);
  let unlockedCalled = false;
  const unlock: UnlockServices = {
    remote: (host) => ({
      host,
      async run(command, runOpts) {
        if (command.includes("backingPresent=")) {
          return {
            exitCode: 0,
            stdout: `${inspectOutput(options.unlocked === true)}\n`,
            stderr: "",
          };
        }
        if (command.includes("cat /proc/sys/kernel/random/boot_id")) {
          return { exitCode: 0, stdout: `${options.bootId ?? BOOT_A}\n`, stderr: "" };
        }
        if (command.includes(".stopped")) {
          return { exitCode: 0, stdout: "absent\n", stderr: "" };
        }
        if (command === unlockCommand(existing.app.name, "user")) {
          unlockedCalled = runOpts?.input === `${key}\n`;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (command.includes("tail -n 1")) {
          return { exitCode: 0, stdout: "2026-12-13T06:00:00Z user unlocked\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    }),
    readDataKey: async () => ({ key, keyId, created: false }),
  };
  return {
    ctx: withServices(ctx, { unlock }),
    key,
    keyId,
    unlockedCalled: () => unlockedCalled,
  };
}

describe("opscrew unlock CLI (T8115)", () => {
  it("prints plan hash with --plan-only, accepts --approve for that boot, and refuses another boot's hash", async () => {
    const planRun = await setup({ bootId: BOOT_A });
    const planCode = await run(planRun.ctx, "unlock", "--env", "staging", "--plan-only");
    expect(planCode).toBe(0);
    expect(planRun.unlockedCalled()).toBe(false);
    expect(planRun.ctx.output).not.toContain(planRun.key);
    const match = /Plan hash: ([0-9a-f]{64})/.exec(planRun.ctx.output);
    expect(match?.[1]).toBeTruthy();
    const hashA = match?.[1] as string;

    // Matching boot ID and hash succeeds.
    const okRun = await setup({ bootId: BOOT_A });
    // Re-plan on okRun because keyId differs per random key:
    const planOkCode = await run(okRun.ctx, "unlock", "--env", "staging", "--plan-only");
    expect(planOkCode).toBe(0);
    const okHash = /Plan hash: ([0-9a-f]{64})/.exec(okRun.ctx.output)?.[1] as string;
    const approveCode = await run(okRun.ctx, "unlock", "--env", "staging", "--approve", okHash);
    expect(approveCode).toBe(0);
    expect(okRun.unlockedCalled()).toBe(true);

    // Different boot ID with previous boot's hash is refused.
    const staleRun = await setup({ bootId: BOOT_B });
    const staleCode = await run(staleRun.ctx, "unlock", "--env", "staging", "--approve", hashA);
    expect(staleCode).toBe(1);
    expect(staleRun.unlockedCalled()).toBe(false);
  });

  it("exits 0 without asking approval when data is already unlocked", async () => {
    const open = await setup({ unlocked: true });
    const code = await run(open.ctx, "unlock", "--env", "staging");
    expect(code).toBe(0);
    expect(open.ctx.output).toContain("already unlocked");
    expect(open.unlockedCalled()).toBe(false);
  });
});
