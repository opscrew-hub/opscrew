import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { afterEach, describe, expect, it } from "vitest";
import { applyHostPlan } from "./apply";
import {
  DNSSRV_ACME_ENV_FILE,
  DNSSRV_ACME_HOOK_SCRIPT,
  DNSSRV_TLS_SCRIPT,
  dnssrvAcmeTlsStepScripts,
  dnssrvTlsTimer,
  planDnssrvAcmeTls,
  renderDnssrvTlsScript,
} from "./dnssrv-acme-tls";
import { hostPlanHash } from "./hash";
import { planAddon } from "./plan";
import { stepScripts } from "./steps";

const TEST_TOKEN = ["dnssrv", "acme", "testtoken0123456789abcdef"].join("_");
const TEST_HOOK = "#!/bin/sh\n# test acme dns01 hook\nexit 0\n";
const TEST_PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForUnitTestsOnlyDoNotUseInProd123456 opscrew-preview";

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

describe("dnssrv-acme-tls host step (#203)", () => {
  it("builds a hash-bound install plan sensitive to domain, URL, token hash, and hook script, with no secret in the plan", () => {
    const base = {
      app: "shop-preview",
      domain: "preview.example.com",
      dnssrvUrl: "https://dns.opscrew.dev",
      tokenSha256: sha256Hex(TEST_TOKEN),
      hookScript: TEST_HOOK,
    };
    const plan = planDnssrvAcmeTls(base);
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.id).toBe("dnssrv-acme-tls");
    expect(JSON.stringify(plan)).not.toContain(TEST_TOKEN);

    const hBase = hostPlanHash(plan);
    expect(hostPlanHash(planDnssrvAcmeTls({ ...base, domain: "pr.example.com" }))).not.toBe(hBase);
    expect(
      hostPlanHash(planDnssrvAcmeTls({ ...base, dnssrvUrl: "https://dns.staging.example" })),
    ).not.toBe(hBase);
    expect(
      hostPlanHash(planDnssrvAcmeTls({ ...base, tokenSha256: sha256Hex(`${TEST_TOKEN}2`) })),
    ).not.toBe(hBase);
    expect(hostPlanHash(planDnssrvAcmeTls({ ...base, hookScript: `${TEST_HOOK}# v2\n` }))).not.toBe(
      hBase,
    );
    expect(hostPlanHash(planDnssrvAcmeTls({ ...base, acmeEmail: "ops@example.com" }))).not.toBe(
      hBase,
    );

    const firstStep = plan.steps[0];
    if (firstStep === undefined) throw new Error("expected step");
    const scripts = stepScripts(plan, firstStep);
    expect(scripts.secrets?.names).toEqual(["dnssrvAcmeToken"]);
    expect(scripts.secrets?.required).toBe(true);
    expect(scripts.apply).not.toContain(TEST_TOKEN);
    expect(scripts.check).toContain(DNSSRV_ACME_ENV_FILE);
    expect(scripts.verify).toContain("APP='shop-preview'");
    expect(scripts.verify).toContain("opscrew-dnssrv-tls@$APP.timer");
    expect(dnssrvTlsTimer("shop-preview")).toBe("opscrew-dnssrv-tls@shop-preview.timer");
  });

  it("builds a removal plan with no required secrets", () => {
    const plan = planDnssrvAcmeTls({ app: "shop-preview", remove: true });
    expect(plan.steps).toHaveLength(1);
    const firstStep = plan.steps[0];
    if (firstStep === undefined) throw new Error("expected step");
    const scripts = dnssrvAcmeTlsStepScripts(firstStep);
    expect(scripts.secrets).toBeUndefined();
    expect(scripts.apply).toContain(DNSSRV_ACME_ENV_FILE);
    expect(scripts.apply).toContain(DNSSRV_ACME_HOOK_SCRIPT);
    expect(scripts.apply).toContain(DNSSRV_TLS_SCRIPT);
  });

  it("applies via applyHostPlan delivering dnssrvAcmeToken only on stdin and refusing invalid or missing tokens", async () => {
    const plan = planDnssrvAcmeTls({
      app: "shop-preview",
      domain: "preview.example.com",
      dnssrvUrl: "https://dns.opscrew.dev",
      tokenSha256: sha256Hex(TEST_TOKEN),
      hookScript: TEST_HOOK,
    });
    const hash = hostPlanHash(plan);

    const calls: Array<{ command: string; stdin?: string }> = [];
    const fakeRemote: RemoteExec = {
      host: "198.51.100.10",
      async run(command, options): Promise<CommandResult> {
        calls.push({ command, ...(options?.input !== undefined ? { stdin: options.input } : {}) });
        if (command.includes("id -u")) {
          return { exitCode: 0, stdout: "root\n", stderr: "", timedOut: false };
        }
        if (command.includes("dnssrv-acme-tls.check")) {
          return { exitCode: 0, stdout: "state=change\n", stderr: "", timedOut: false };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };

    // Missing token is refused before any apply call.
    await expect(
      applyHostPlan(fakeRemote, plan, {
        approvedHash: hash,
        command: "opscrew provision --env preview",
        verifyLogin: async () => true,
      }),
    ).rejects.toThrow(/ACME DNS-01 token|missing/i);

    // Malformed token is refused before any apply call.
    await expect(
      applyHostPlan(fakeRemote, plan, {
        approvedHash: hash,
        command: "opscrew provision --env preview",
        secrets: { dnssrvAcmeToken: "bad-token-without-prefix" },
        verifyLogin: async () => true,
      }),
    ).rejects.toThrow(/dnssrv_acme_/);

    calls.length = 0;
    const result = await applyHostPlan(fakeRemote, plan, {
      approvedHash: hash,
      command: "opscrew provision --env preview",
      secrets: { dnssrvAcmeToken: TEST_TOKEN },
      verifyLogin: async () => true,
    });
    expect(result.applied).toEqual(["dnssrv-acme-tls"]);

    const applyCall = calls.find((c) => c.command.includes("dnssrv-acme-tls.apply"));
    expect(applyCall).toBeDefined();
    expect(applyCall?.command).not.toContain(TEST_TOKEN);
    expect(applyCall?.stdin?.split("\n")[0]).toBe(TEST_TOKEN);
    // Token line + 5 base64 payload lines (hook, tlsScript, service, timer, drop-in).
    expect((applyCall?.stdin ?? "").trimEnd().split("\n")).toHaveLength(6);
  });

  it("redacts dnssrvAcmeToken if the remote command echoes it on stderr", async () => {
    const plan = planDnssrvAcmeTls({
      app: "shop-preview",
      domain: "preview.example.com",
      dnssrvUrl: "https://dns.opscrew.dev",
      tokenSha256: sha256Hex(TEST_TOKEN),
      hookScript: TEST_HOOK,
    });
    const fakeRemote: RemoteExec = {
      host: "198.51.100.10",
      async run(command): Promise<CommandResult> {
        if (command.includes("id -u")) {
          return { exitCode: 0, stdout: "root\n", stderr: "", timedOut: false };
        }
        if (command.includes("dnssrv-acme-tls.check")) {
          return { exitCode: 0, stdout: "state=change\n", stderr: "", timedOut: false };
        }
        if (command.includes("dnssrv-acme-tls.apply")) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `certbot failed while reading ${TEST_TOKEN}`,
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };

    let caught: Error | undefined;
    try {
      await applyHostPlan(fakeRemote, plan, {
        approvedHash: hostPlanHash(plan),
        command: "opscrew provision --env preview",
        secrets: { dnssrvAcmeToken: TEST_TOKEN },
        verifyLogin: async () => true,
      });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeDefined();
    expect(caught?.message).not.toContain(TEST_TOKEN);
  });

  it("planAddon('previews') with tlsMode: 'dnssrv-acme' omits previewTls secret and does not read cert from stdin", () => {
    const files = {
      "bin/opscrew-preview": "#!/bin/sh\nexit 0\n",
      "template/compose.yaml": "services:\n  web:\n    image: nginx:alpine\n",
    };
    const dnssrvPlan = planAddon("previews", {
      app: "shop-preview",
      runAs: "login",
      repository: "acme/shop",
      enable: {
        files,
        publicKey: TEST_PUBLIC_KEY,
        valueNames: ["API_KEY"],
        tlsMode: "dnssrv-acme",
      },
    });
    const dnssrvStep = dnssrvPlan.steps[0];
    if (dnssrvStep === undefined) throw new Error("expected dnssrv step");
    const dnssrvScripts = stepScripts(dnssrvPlan, dnssrvStep);
    expect(dnssrvScripts.secrets?.names).toEqual(["previewValues"]);
    expect(dnssrvScripts.apply).not.toContain("The previews' certificate did not arrive");
    expect(dnssrvScripts.apply).toContain("dnssrv-acme-tls");
    expect(dnssrvScripts.verify).toContain("origin.pem");
    expect(dnssrvScripts.verify).toContain("origin.key");

    const cfPlan = planAddon("previews", {
      app: "shop-preview",
      runAs: "login",
      repository: "acme/shop",
      enable: {
        files,
        publicKey: TEST_PUBLIC_KEY,
        valueNames: ["API_KEY"],
      },
    });
    const cfStep = cfPlan.steps[0];
    if (cfStep === undefined) throw new Error("expected cf step");
    const cfScripts = stepScripts(cfPlan, cfStep);
    expect(cfScripts.secrets?.names).toEqual(["previewValues", "previewTls"]);
  });

  it.skipIf(!HAVE_SH)("every generated shell script passes POSIX sh -n syntax check", () => {
    const installPlan = planDnssrvAcmeTls({
      app: "shop-preview",
      domain: "preview.example.com",
      dnssrvUrl: "https://dns.opscrew.dev",
      acmeEmail: "ops@example.com",
      tokenSha256: sha256Hex(TEST_TOKEN),
      hookScript: TEST_HOOK,
    });
    const removePlan = planDnssrvAcmeTls({ app: "shop-preview", remove: true });
    const installStep = installPlan.steps[0];
    const removeStep = removePlan.steps[0];
    if (installStep === undefined || removeStep === undefined) throw new Error("expected steps");
    const installScripts = dnssrvAcmeTlsStepScripts(installStep);
    const removeScripts = dnssrvAcmeTlsStepScripts(removeStep);

    for (const [label, script] of [
      ["renderDnssrvTlsScript", renderDnssrvTlsScript()],
      ["install.check", installScripts.check],
      ["install.preApply", installScripts.preApply ?? ""],
      ["install.apply", installScripts.apply],
      ["install.verify", installScripts.verify],
      ["remove.check", removeScripts.check],
      ["remove.apply", removeScripts.apply],
      ["remove.verify", removeScripts.verify],
    ]) {
      const res = spawnSync("sh", ["-n"], { input: script, encoding: "utf8", timeout: 60_000 });
      expect(res.status, `${label}: ${res.stderr}`).toBe(0);
    }
  });

  it.skipIf(!HAVE_SH)(
    "renderDnssrvTlsScript obtains a wildcard cert via certbot + hook and installs origin.pem/origin.key",
    () => {
      const root = makeTempDir("opscrew-dnssrv-tls-");
      const binDir = join(root, "bin");
      const edgeDir = join(root, "edge");
      const leLive = join(root, "le-live");
      const envFile = join(root, "dnssrv-acme.env");
      const hookPath = join(root, "opscrew-acme-dns01");
      const scriptPath = join(root, "opscrew-dnssrv-tls.sh");
      const certbotArgsLog = join(root, "certbot.args");
      const dockerArgsLog = join(root, "docker.args");

      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        envFile,
        `OPSCREW_DNSSRV_ACME_TOKEN=${TEST_TOKEN}\nOPSCREW_DNSSRV_URL=https://dns.opscrew.dev\n`,
        { mode: 0o600 },
      );
      writeFileSync(hookPath, TEST_HOOK, { mode: 0o755 });
      writeFileSync(scriptPath, renderDnssrvTlsScript(), { mode: 0o755 });

      const certbotStub = `#!/bin/sh
set -eu
printf '%s\\n' "$@" > "${certbotArgsLog.replace(/\\/g, "/")}"
mkdir -p "${leLive.replace(/\\/g, "/")}/shop-preview-wildcard"
printf '%s\\n' "-----BEGIN CERTIFICATE-----" "MOCKCERT" "-----END CERTIFICATE-----" > "${leLive.replace(/\\/g, "/")}/shop-preview-wildcard/fullchain.pem"
printf '%s\\n' "-----BEGIN PRIVATE KEY-----" "MOCKKEY" "-----END PRIVATE KEY-----" > "${leLive.replace(/\\/g, "/")}/shop-preview-wildcard/privkey.pem"
`;
      const dockerStub = `#!/bin/sh
set -eu
if [ "$1" = "ps" ]; then
  echo "caddy-container-123"
  exit 0
fi
printf '%s\\n' "$@" > "${dockerArgsLog.replace(/\\/g, "/")}"
`;
      writeFileSync(join(binDir, "certbot"), certbotStub, { mode: 0o755 });
      writeFileSync(join(binDir, "docker"), dockerStub, { mode: 0o755 });
      chmodSync(join(binDir, "certbot"), 0o755);
      chmodSync(join(binDir, "docker"), 0o755);

      const toSh = (p: string) => p.replace(/\\/g, "/");
      const res = spawnSync("sh", [toSh(scriptPath)], {
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...process.env,
          PATH: `${binDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
          OPSCREW_APP: "shop-preview",
          OPSCREW_WILDCARD_DOMAIN: "preview.example.com",
          OPSCREW_ACME_EMAIL: "ops@example.com",
          OPSCREW_DNSSRV_ACME_ENV: toSh(envFile),
          OPSCREW_ACME_HOOK: toSh(hookPath),
          OPSCREW_EDGE_DIR: toSh(edgeDir),
          OPSCREW_LE_LIVE_DIR: toSh(leLive),
        },
      });
      expect(res.status, res.stderr).toBe(0);

      const certbotArgs = readFileSync(certbotArgsLog, "utf8");
      expect(certbotArgs).toContain("--manual-auth-hook");
      expect(certbotArgs).toContain("--manual-cleanup-hook");
      expect(certbotArgs).toContain("*.preview.example.com");
      expect(certbotArgs).toContain("--email");
      expect(certbotArgs).toContain("ops@example.com");

      const certPath = join(edgeDir, "tls", "shop-preview", "origin.pem");
      const keyPath = join(edgeDir, "tls", "shop-preview", "origin.key");
      expect(existsSync(certPath)).toBe(true);
      expect(existsSync(keyPath)).toBe(true);
      expect(readFileSync(certPath, "utf8")).toContain("MOCKCERT");
      expect(readFileSync(keyPath, "utf8")).toContain("MOCKKEY");
      if (process.platform !== "win32") {
        expect(statSync(keyPath).mode & 0o777).toBe(0o600);
      }

      // Caddy loads the configuration through its admin API, with no second Caddy in its container.
      const dockerArgs = readFileSync(dockerArgsLog, "utf8").trim().split("\n");
      expect(dockerArgs.slice(0, 3)).toEqual(["exec", "caddy-container-123", "curl"]);
      expect(dockerArgs).toContain("http://127.0.0.1:2019/load");

      // Negative: invalid app name is refused before calling certbot.
      const badApp = spawnSync("sh", [toSh(scriptPath)], {
        encoding: "utf8",
        timeout: 60_000,
        env: {
          ...process.env,
          PATH: `${binDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
          OPSCREW_APP: "../evil",
          OPSCREW_WILDCARD_DOMAIN: "preview.example.com",
          OPSCREW_DNSSRV_ACME_ENV: toSh(envFile),
          OPSCREW_ACME_HOOK: toSh(hookPath),
          OPSCREW_EDGE_DIR: toSh(edgeDir),
          OPSCREW_LE_LIVE_DIR: toSh(leLive),
        },
      });
      expect(badApp.status).not.toBe(0);
      expect(badApp.stderr).toContain("invalid OPSCREW_APP");
    },
  );
});
