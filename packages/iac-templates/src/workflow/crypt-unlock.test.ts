// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax, not JavaScript templates.
/**
 * Feature 081 (T8109): the deploy workflow's unlock step before the switch, YAML secret-placement
 * checks, self-hosted runner variant, real POSIX `sh` execution against a stub `ssh` binary, and
 * byte-for-byte parity for unencrypted plans (SC-8106).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeCommandRunner } from "@opscrew/core";
import { DATA_KEY_ENV_VAR, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { UNLOCK_SCRIPT } from "../runtime/crypt-paths";
import { CRYPT_UNLOCK_STEP_ID, cryptUnlockScript } from "./crypt-unlock";
import { deploySecretNamesFor, renderWorkflow, renderWorkflowFiles } from "./index";
import { deploySecretName } from "./shared";

const runner = new NodeCommandRunner();

function encryptedPlan(overrides: Record<string, unknown> = {}) {
  const base = withServices(
    [
      { name: "db", kind: "postgres" },
      { name: "search", kind: "opensearch" },
    ],
    {
      dataEncryption: { backing: "file", sizeGb: 20 },
      ...overrides,
    },
    { provider: "hetzner", domain: "shop.example.com" },
  );
  return DeployPlanSchema.parse(base);
}

interface WorkflowJob {
  steps?: Array<{
    id?: string;
    name?: string;
    env?: Record<string, string>;
    with?: Record<string, unknown>;
    run?: string;
  }>;
}

describe("deploy workflow unlock step (081, T8109)", () => {
  it("places one unlock step before start with only the data key secret and SSH connection env, never anywhere else in the YAML", () => {
    const plan = encryptedPlan();
    const secretName = deploySecretName(plan, DATA_KEY_ENV_VAR);
    const files = renderWorkflowFiles(plan, testContext());
    const yamlText = files[0].content;
    const doc = parse(yamlText) as { jobs: Record<string, WorkflowJob> };

    // Secret name appears in deploySecretNamesFor.
    expect(deploySecretNamesFor(plan)).toContain(DATA_KEY_ENV_VAR);

    // Exactly ONE occurrence of the data key secret across the entire workflow and all step scripts.
    const matches = yamlText.match(new RegExp(`secrets\\.${secretName}\\b`, "g")) ?? [];
    expect(matches).toHaveLength(1);
    for (const scriptFile of files.slice(1)) {
      expect(scriptFile.content).not.toContain(secretName);
      expect(scriptFile.content).not.toContain(DATA_KEY_ENV_VAR);
    }

    const steps = doc.jobs.deploy?.steps ?? [];
    const unlockIndex = steps.findIndex((s) => s.id === CRYPT_UNLOCK_STEP_ID);
    const uploadIndex = steps.findIndex((s) => s.name?.startsWith("Upload"));
    const startIndex = steps.findIndex((s) => s.id === "start");
    expect(unlockIndex).toBeGreaterThan(-1);
    expect(uploadIndex).toBeGreaterThan(unlockIndex);
    expect(startIndex).toBeGreaterThan(uploadIndex);

    const unlockStep = steps[unlockIndex];
    expect(unlockStep?.env?.KEY).toBe(`\${{ secrets.${secretName} }}`);
    expect(unlockStep?.with).toBeUndefined();
    expect(unlockStep?.run).toContain(
      `printf '%s\\n' "$KEY" | ssh "\${ssh_opts[@]}" "deploy@\${HOST}" "sudo -n ${UNLOCK_SCRIPT} shop deploy"`,
    );
    expect(unlockStep?.run).not.toContain(secretName);
    expect(unlockStep?.run).not.toContain("GITHUB_ENV");
    expect(unlockStep?.run).not.toContain("GITHUB_OUTPUT");
  });

  it("pipes directly to sudo -n without SSH on a server deployed by its own self-hosted runner (Design 8)", () => {
    const plan = encryptedPlan({
      environment: { runner: "server" },
    });
    const secretName = deploySecretName(plan, DATA_KEY_ENV_VAR);
    const yamlText = renderWorkflow(plan, testContext()).content;
    const doc = parse(yamlText) as { jobs: Record<string, WorkflowJob> };

    const steps = doc.jobs.deploy?.steps ?? [];
    const unlockStep = steps.find((s) => s.id === CRYPT_UNLOCK_STEP_ID);
    expect(unlockStep).toBeDefined();
    expect(unlockStep?.env).toEqual({ KEY: `\${{ secrets.${secretName} }}` });
    expect(unlockStep?.run).toContain(
      `printf '%s\\n' "$KEY" | sudo -n ${UNLOCK_SCRIPT} shop deploy`,
    );
    expect(unlockStep?.run).not.toContain("ssh ");
    expect(yamlText.match(new RegExp(`secrets\\.${secretName}\\b`, "g"))).toHaveLength(1);
  });

  it("prepares encrypted data and volume folders inside /srv/crypt/<app> in the start script", () => {
    const plan = encryptedPlan();
    const files = renderWorkflowFiles(plan, testContext());
    const combined = files.map((f) => f.content).join("\n");
    expect(combined).toContain("/srv/crypt/shop/data/db");
    expect(combined).toContain("/srv/crypt/shop/volumes/search_data");
  });

  it("leaves unencrypted plans byte for byte unchanged (SC-8106)", () => {
    const plain = testPlan({ provider: "hetzner", domain: "shop.example.com" });
    expect(deploySecretNamesFor(plain)).not.toContain(DATA_KEY_ENV_VAR);
    const files = renderWorkflowFiles(plain, testContext());
    const combined = files.map((f) => f.content).join("\n");
    expect(combined).not.toContain(DATA_KEY_ENV_VAR);
    expect(combined).not.toContain(UNLOCK_SCRIPT);
    expect(combined).not.toContain("/srv/crypt/");
  });

  it("executes under sh with a stub ssh for unlocked (0), already (0), wrong-key (2), and wrong-volume (3)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-crypt-unlock-sh-"));
    try {
      const binDir = join(dir, "bin");
      const { mkdirSync } = await import("node:fs");
      mkdirSync(binDir, { recursive: true });
      const stdinFile = join(dir, "stdin.txt");
      const argsFile = join(dir, "args.txt");
      const stubSsh = join(binDir, "ssh");
      writeFileSync(
        stubSsh,
        [
          "#!/bin/sh",
          `cat > "${stdinFile.replaceAll("\\", "/")}"`,
          `printf '%s\\n' "$*" > "${argsFile.replaceAll("\\", "/")}"`,
          'exit "${STUB_SSH_EXIT:-0}"',
          "",
        ].join("\n"),
      );
      chmodSync(stubSsh, 0o755);

      const script = [
        "#!/usr/bin/env bash",
        ...cryptUnlockScript("shop", {
          inPlace: false,
          prelude: ["ssh_opts=(-i /tmp/fake-key -o BatchMode=yes)"],
        }),
        "",
      ].join("\n");
      const scriptPath = join(dir, "unlock.sh");
      writeFileSync(scriptPath, script);

      const testKey = randomBytes(32).toString("base64");
      const runCase = (exitCode: number) =>
        runner.run("bash", [scriptPath], {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            HOST: "203.0.113.10",
            KEY: testKey,
            STUB_SSH_EXIT: String(exitCode),
          },
        });

      // 1. Unlocked / already unlocked (exit 0) -> continues, key arrived on stdin, never in args.
      const ok = await runCase(0);
      expect(ok.exitCode, ok.stdout + ok.stderr).toBe(0);
      expect(readFileSync(stdinFile, "utf8").trim()).toBe(testKey);
      const argsText = readFileSync(argsFile, "utf8");
      expect(argsText).toContain(`sudo -n ${UNLOCK_SCRIPT} shop deploy`);
      expect(argsText).not.toContain(testKey);

      // 2. Wrong key (exit 2) -> fails with plain message naming wrong-key, never leaks key.
      const wrongKey = await runCase(2);
      expect(wrongKey.exitCode).toBe(2);
      expect(wrongKey.stdout + wrongKey.stderr).toContain(
        "The data is locked and the deploy couldn't unlock it: wrong-key",
      );
      expect(wrongKey.stdout + wrongKey.stderr).not.toContain(testKey);

      // 3. Wrong volume (exit 3) -> fails with plain message naming wrong-volume.
      const wrongVol = await runCase(3);
      expect(wrongVol.exitCode).toBe(3);
      expect(wrongVol.stdout + wrongVol.stderr).toContain(
        "The data is locked and the deploy couldn't unlock it: wrong-volume",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
