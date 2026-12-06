import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { afterEach, describe, expect, it } from "vitest";
import { applyHostPlan } from "./apply";
import {
  AUTOSCALE_POOL_ACTION_SCRIPT,
  AUTOSCALE_V2_CREDENTIAL_DISCLOSURE,
  autoscalePoolStepScripts,
  autoscalePoolTokenFile,
  planAutoscalePool,
  renderAutoscalePoolActionScript,
} from "./autoscale-pool";
import { hostPlanHash } from "./hash";
import { stepScripts } from "./steps";

const TEST_TOKEN = ["hcloud", "pool", "0123456789abcdef0123456789abcdef"].join("_");
const TEST_TOKEN_2 = ["hcloud", "pool", "fedcba9876543210fedcba9876543210"].join("_");
const TEST_PASS = ["pool", "passphrase", "0123456789abcdef0123456789"].join("-");
const TEST_WG_KEYS = JSON.stringify({
  "web-2": { ip: "10.88.0.50", private_key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
});
const POOL_FILES = {
  "versions.tf": 'terraform { required_version = ">= 1.7.0" }\n',
  "main.tf": "# test pool root\n",
};

const HAVE_SH = spawnSync("sh", ["-c", "exit 0"], { encoding: "utf8" }).status === 0;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("autoscale-pool host step and runtime (ADR 0042 v2, #194)", () => {
  it("builds hash-bound install, rotate, and remove plans with zero secrets in plan JSON or scripts", () => {
    const base = {
      app: "shop",
      providerTokenEnv: "HCLOUD_TOKEN",
      allowedCopies: ["web-2", "web-3"],
      controllerTokenSha256: sha256Hex(TEST_TOKEN),
      poolPassphraseSha256: sha256Hex(TEST_PASS),
      poolWgKeysSha256: sha256Hex(TEST_WG_KEYS),
      poolFiles: POOL_FILES,
      allowDestroy: true,
    };
    const plan = planAutoscalePool(base);
    expect(plan.deleteData).toBe(true);
    expect(plan.steps).toHaveLength(1);
    const step = plan.steps[0];
    if (step === undefined) throw new Error("expected step");
    expect(step.id).toBe("autoscale-pool");
    expect(JSON.stringify(plan)).not.toContain(TEST_TOKEN);
    expect(JSON.stringify(plan)).not.toContain(TEST_PASS);
    expect(JSON.stringify(plan)).not.toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");

    const hBase = hostPlanHash(plan);
    expect(
      hostPlanHash(planAutoscalePool({ ...base, controllerTokenSha256: sha256Hex(TEST_TOKEN_2) })),
    ).not.toBe(hBase);
    expect(hostPlanHash(planAutoscalePool({ ...base, allowedCopies: ["web-2"] }))).not.toBe(hBase);
    expect(
      hostPlanHash(
        planAutoscalePool({ ...base, poolFiles: { ...POOL_FILES, "main.tf": "# v2\n" } }),
      ),
    ).not.toBe(hBase);

    const scripts = stepScripts(plan, step);
    expect(scripts.secrets?.names).toEqual([
      "controllerToken",
      "poolStatePassphrase",
      "poolWireguardKeys",
    ]);
    expect(scripts.apply).not.toContain(TEST_TOKEN);
    expect(scripts.apply).not.toContain(TEST_PASS);
    expect(AUTOSCALE_V2_CREDENTIAL_DISCLOSURE).toContain("probeControllerToken");

    const rotatePlan = planAutoscalePool({
      app: "shop",
      rotateTokenOnly: true,
      controllerTokenSha256: sha256Hex(TEST_TOKEN_2),
    });
    const rotateStep = rotatePlan.steps[0];
    if (rotateStep === undefined) throw new Error("expected rotate step");
    const rotateScripts = stepScripts(rotatePlan, rotateStep);
    expect(rotateScripts.secrets?.names).toEqual(["controllerToken"]);
    expect(rotateScripts.verify).toContain(autoscalePoolTokenFile("shop"));

    const removePlan = planAutoscalePool({
      app: "shop",
      providerTokenEnv: "HCLOUD_TOKEN",
      remove: true,
    });
    expect(removePlan.deleteData).toBe(true);
    const removeStep = removePlan.steps[0];
    if (removeStep === undefined) throw new Error("expected remove step");
    const removeScripts = autoscalePoolStepScripts(removeStep);
    expect(removeScripts.secrets).toBeUndefined();
    expect(removeScripts.apply).toContain("destroy-all");
    expect(removeScripts.apply).toContain(AUTOSCALE_POOL_ACTION_SCRIPT);
  });

  it("delivers install and rotation secrets strictly on stdin and redacts echoed tokens", async () => {
    const installPlan = planAutoscalePool({
      app: "shop",
      providerTokenEnv: "HCLOUD_TOKEN",
      allowedCopies: ["web-2"],
      controllerTokenSha256: sha256Hex(TEST_TOKEN),
      poolPassphraseSha256: sha256Hex(TEST_PASS),
      poolWgKeysSha256: sha256Hex(TEST_WG_KEYS),
      poolFiles: POOL_FILES,
    });
    const calls: Array<{ command: string; stdin?: string }> = [];
    const fakeRemote: RemoteExec = {
      host: "198.51.100.10",
      async run(command, options): Promise<CommandResult> {
        calls.push({ command, ...(options?.input !== undefined ? { stdin: options.input } : {}) });
        if (command.includes("id -u")) {
          return { exitCode: 0, stdout: "root\n", stderr: "", timedOut: false };
        }
        if (command.includes(".check")) {
          return { exitCode: 0, stdout: "state=change\n", stderr: "", timedOut: false };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };

    const res = await applyHostPlan(fakeRemote, installPlan, {
      approvedHash: hostPlanHash(installPlan),
      command: "opscrew provision",
      secrets: {
        controllerToken: TEST_TOKEN,
        poolStatePassphrase: TEST_PASS,
        poolWireguardKeys: TEST_WG_KEYS,
      },
      verifyLogin: async () => true,
    });
    expect(res.applied).toEqual(["autoscale-pool"]);
    const applyCall = calls.find((c) => c.command.includes("autoscale-pool.apply"));
    expect(applyCall).toBeDefined();
    expect(applyCall?.command).not.toContain(TEST_TOKEN);
    expect(applyCall?.command).not.toContain(TEST_PASS);
    const stdinLines = (applyCall?.stdin ?? "").trimEnd().split("\n");
    expect(stdinLines[0]).toBe(TEST_TOKEN);
    expect(stdinLines[1]).toBe(TEST_PASS);
    expect(Buffer.from(stdinLines[2] ?? "", "base64").toString("utf8")).toBe(TEST_WG_KEYS);

    // Rotation redacts echoed token on error.
    const rotatePlan = planAutoscalePool({
      app: "shop",
      rotateTokenOnly: true,
      controllerTokenSha256: sha256Hex(TEST_TOKEN_2),
    });
    const failingRemote: RemoteExec = {
      host: "198.51.100.10",
      async run(command): Promise<CommandResult> {
        if (command.includes("id -u")) {
          return { exitCode: 0, stdout: "root\n", stderr: "", timedOut: false };
        }
        if (command.includes(".check")) {
          return { exitCode: 0, stdout: "state=change\n", stderr: "", timedOut: false };
        }
        if (command.includes("autoscale-pool.rotate.apply")) {
          return { exitCode: 1, stdout: "", stderr: `leaked ${TEST_TOKEN_2}`, timedOut: false };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };
    let caught: Error | undefined;
    try {
      await applyHostPlan(failingRemote, rotatePlan, {
        approvedHash: hostPlanHash(rotatePlan),
        command: "opscrew rotate controller-token",
        secrets: { controllerToken: TEST_TOKEN_2 },
        verifyLogin: async () => true,
      });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeDefined();
    expect(caught?.message).not.toContain(TEST_TOKEN_2);
  });

  it.skipIf(!HAVE_SH)("every generated shell script passes POSIX sh -n syntax check", () => {
    const installPlan = planAutoscalePool({
      app: "shop",
      providerTokenEnv: "HCLOUD_TOKEN",
      allowedCopies: ["web-2"],
      controllerTokenSha256: sha256Hex(TEST_TOKEN),
      poolPassphraseSha256: sha256Hex(TEST_PASS),
      poolWgKeysSha256: sha256Hex(TEST_WG_KEYS),
      poolFiles: POOL_FILES,
    });
    const rotatePlan = planAutoscalePool({
      app: "shop",
      rotateTokenOnly: true,
      controllerTokenSha256: sha256Hex(TEST_TOKEN_2),
    });
    const removePlan = planAutoscalePool({
      app: "shop",
      providerTokenEnv: "HCLOUD_TOKEN",
      remove: true,
    });
    const step1 = installPlan.steps[0];
    const step2 = rotatePlan.steps[0];
    const step3 = removePlan.steps[0];
    if (step1 === undefined || step2 === undefined || step3 === undefined) {
      throw new Error("expected steps");
    }
    const s1 = autoscalePoolStepScripts(step1);
    const s2 = autoscalePoolStepScripts(step2);
    const s3 = autoscalePoolStepScripts(step3);

    for (const [label, script] of [
      ["renderAutoscalePoolActionScript", renderAutoscalePoolActionScript()],
      ["install.check", s1.check],
      ["install.apply", s1.apply],
      ["install.verify", s1.verify],
      ["rotate.check", s2.check],
      ["rotate.apply", s2.apply],
      ["rotate.verify", s2.verify],
      ["remove.check", s3.check],
      ["remove.apply", s3.apply],
      ["remove.verify", s3.verify],
    ]) {
      const res = spawnSync("sh", ["-n"], { input: script, encoding: "utf8", timeout: 60_000 });
      expect(res.status, `${label}: ${res.stderr}`).toBe(0);
    }
  });

  it.skipIf(!HAVE_SH)(
    "autoscale-pool-action.sh runs bounded ensure/destroy/destroy-all with OpenTofu + docker save|ssh docker load and refuses unapproved copies",
    () => {
      const root = makeTempDir("opscrew-pool-act-");
      const binDir = join(root, "bin");
      const appsRoot = join(root, "apps");
      const secretsRoot = join(root, "secrets");
      const poolDir = join(appsRoot, "shop", ".controllers", "pool");
      const appSecrets = join(secretsRoot, "shop");
      const scriptPath = join(root, "autoscale-pool-action.sh");
      const tofuLog = join(root, "tofu.log");
      const sshLog = join(root, "ssh.log");

      mkdirSync(binDir, { recursive: true });
      mkdirSync(poolDir, { recursive: true });
      mkdirSync(appSecrets, { recursive: true });

      writeFileSync(join(appSecrets, "controller-token"), `${TEST_TOKEN}\n`, { mode: 0o600 });
      writeFileSync(join(appSecrets, "pool-state.passphrase"), `${TEST_PASS}\n`, { mode: 0o600 });
      writeFileSync(join(appSecrets, "pool-wg-keys.json"), TEST_WG_KEYS, { mode: 0o600 });
      writeFileSync(
        join(appsRoot, "shop", ".controllers", "autoscale.json"),
        JSON.stringify({ policy: { statelessCopies: ["web-2", "web-3"] } }),
      );
      writeFileSync(scriptPath, renderAutoscalePoolActionScript(), { mode: 0o755 });

      const toSh = (p: string) => p.replace(/\\/g, "/");
      const tofuStub = `#!/bin/sh
set -eu
printf 'TOFU_TOKEN_SET=%s PASS_SET=%s WG_SET=%s ARGS=%s\\n' "\${HCLOUD_TOKEN:+yes}" "\${TF_VAR_state_passphrase:+yes}" "\${TF_VAR_pool_wg_keys:+yes}" "$*" >> "${toSh(tofuLog)}"
`;
      const dockerStub = `#!/bin/sh
set -eu
printf 'FAKE_TAR_BYTES_FOR_%s\\n' "$2"
`;
      const sshStub = `#!/bin/sh
set -eu
body=$(cat)
printf 'SSH_ARGS=%s STDIN=%s\\n' "$*" "$body" >> "${toSh(sshLog)}"
`;
      const stubs: ReadonlyArray<readonly [string, string]> = [
        ["tofu", tofuStub],
        ["docker", dockerStub],
        ["ssh", sshStub],
      ];
      for (const [name, content] of stubs) {
        const p = join(binDir, name);
        writeFileSync(p, content, { mode: 0o755 });
        chmodSync(p, 0o755);
      }

      const baseEnv = {
        ...process.env,
        PATH: `${binDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
        OPSCREW_APPS_ROOT: toSh(appsRoot),
        OPSCREW_POOL_SECRETS_ROOT: toSh(secretsRoot),
        OPSCREW_POOL_TOKEN_ENV: "HCLOUD_TOKEN",
        OPSCREW_POOL_SKIP_PERM_CHECK: "1",
        OPSCREW_RUNNING_IMAGE: `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`,
        OPSCREW_COPY_WG_IP: "10.88.0.50",
      };

      // 1. ensure web-2 -> calls tofu apply with active_copies=["web-2"] and transfers image over ssh
      const r1 = spawnSync("sh", [toSh(scriptPath), "ensure", "shop", "web-2"], {
        encoding: "utf8",
        timeout: 60_000,
        env: baseEnv,
      });
      expect(r1.status, r1.stderr).toBe(0);
      expect(readFileSync(tofuLog, "utf8")).toContain(
        "TOFU_TOKEN_SET=yes PASS_SET=yes WG_SET=yes ARGS=-chdir=",
      );
      expect(readFileSync(tofuLog, "utf8")).toContain('-var=active_copies=["web-2"]');
      expect(readFileSync(sshLog, "utf8")).toContain("deploy@10.88.0.50 docker load");
      expect(readFileSync(sshLog, "utf8")).toContain(
        "FAKE_TAR_BYTES_FOR_ghcr.io/acme/shop@sha256:",
      );

      // 2. destroy web-2 -> calls tofu apply with active_copies=[]
      const r2 = spawnSync("sh", [toSh(scriptPath), "destroy", "shop", "web-2"], {
        encoding: "utf8",
        timeout: 60_000,
        env: baseEnv,
      });
      expect(r2.status, r2.stderr).toBe(0);
      expect(readFileSync(tofuLog, "utf8")).toContain("-var=active_copies=[]");

      // 3. destroy-all -> calls tofu destroy and clears .provisioned-copies
      const r3 = spawnSync("sh", [toSh(scriptPath), "destroy-all", "shop"], {
        encoding: "utf8",
        timeout: 60_000,
        env: baseEnv,
      });
      expect(r3.status, r3.stderr).toBe(0);
      expect(readFileSync(tofuLog, "utf8")).toContain("destroy -input=false -auto-approve");
      expect(existsSync(join(poolDir, ".provisioned-copies"))).toBe(false);

      // 4. Negative: unapproved copy name refused before calling tofu
      const badCopy = spawnSync("sh", [toSh(scriptPath), "ensure", "shop", "evil-9"], {
        encoding: "utf8",
        timeout: 60_000,
        env: baseEnv,
      });
      expect(badCopy.status).not.toBe(0);
      expect(badCopy.stderr).toContain("not in the approved statelessCopies recipe");
    },
  );
});
