import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  HEADSCALE_HOST_PROJECT,
  HEADSCALE_HOST_VOLUME,
  HEADSCALE_UPGRADE_GUARD_SH,
  type HostStep,
  headscaleHostDir,
  headscaleStepScripts,
  hostPlanHash,
  planHeadscale,
} from "./index";
import { TAILSCALE_INSPECT_SNIPPET, tailscaleMeshStepScripts } from "./tailscale";

const SAMPLE_COMPOSE = `name: opscrew-headscale
services:
  headscale:
    image: ghcr.io/juanfont/headscale:v0.29.8@sha256:f549a444481d7ab0ad8b506a7ee43cadb00001a20fbaec34b56f8ccb136735e0
`;

const SAMPLE_CONFIG = `server_url: https://hs.example.com
listen_addr: 0.0.0.0:8080
`;

const SAMPLE_POLICY = '{"groups":{"group:opscrew-admins":["admin@"]},"acls":[]}\n';

const SAMPLE_PROXY = [
  {
    filename: "opscrew-headscale.caddy",
    content: "hs.example.com {\n  reverse_proxy opscrew-headscale:8080\n}\n",
  },
];

describe("planHeadscale and headscaleStepScripts", () => {
  it("builds a deterministic hash-bindable enable plan with zero secrets", () => {
    const first = planHeadscale({
      app: "my-app",
      runAs: "login",
      enable: {
        composeYaml: SAMPLE_COMPOSE,
        configYaml: SAMPLE_CONFIG,
        initialPolicyJson: SAMPLE_POLICY,
        proxy: "caddy",
        proxyFiles: SAMPLE_PROXY,
        hostname: "hs.example.com",
        version: "0.29.8",
      },
    });
    const second = planHeadscale({
      app: "my-app",
      runAs: "login",
      enable: {
        composeYaml: SAMPLE_COMPOSE,
        configYaml: SAMPLE_CONFIG,
        initialPolicyJson: SAMPLE_POLICY,
        proxy: "caddy",
        proxyFiles: SAMPLE_PROXY,
        hostname: "hs.example.com",
        version: "0.29.8",
      },
    });
    expect(hostPlanHash(first)).toBe(hostPlanHash(second));
    expect(first.purpose).toBe("setup");
    expect(first.deleteData).toBeUndefined();
    expect(first.steps[0]?.id).toBe("headscale");
    expect(first.steps[0]?.title).toContain("v0.29.8");
    expect(first.steps[0]?.title).toContain("https://hs.example.com");
  });

  it("refuses empty initialPolicyJson", () => {
    expect(() =>
      planHeadscale({
        app: "my-app",
        runAs: "login",
        enable: {
          composeYaml: SAMPLE_COMPOSE,
          configYaml: SAMPLE_CONFIG,
          initialPolicyJson: "   ",
          proxy: "caddy",
          proxyFiles: SAMPLE_PROXY,
          hostname: "hs.example.com",
          version: "0.29.8",
        },
      }),
    ).toThrow(/initial Headscale policy/i);
  });

  it("renders enable scripts with owner guard, on-host upgrade guard, fail-closed SQLite backup, and health verify", () => {
    const plan = planHeadscale({
      app: "my-app",
      runAs: "root",
      enable: {
        composeYaml: SAMPLE_COMPOSE,
        configYaml: SAMPLE_CONFIG,
        initialPolicyJson: SAMPLE_POLICY,
        proxy: "caddy",
        proxyFiles: SAMPLE_PROXY,
        hostname: "hs.example.com",
        version: "0.29.8",
      },
    });
    const scripts = headscaleStepScripts(plan.steps[0] as HostStep);
    expect(scripts.check).toContain("check_headscale_upgrade");
    expect(scripts.check).toContain(headscaleHostDir("root"));
    expect(scripts.apply).toContain("check_headscale_upgrade");
    expect(scripts.apply).toContain("db-v${CUR_VER}-to-v${TARGET_VER}-");
    expect(scripts.apply).toContain("docker cp");
    expect(scripts.apply).toContain("restarted the previous version and aborted");
    expect(scripts.apply).toContain('if [ ! -f "$DIR/config/policy.hujson" ]; then');
    expect(scripts.apply).toContain(`docker compose -p ${HEADSCALE_HOST_PROJECT}`);
    expect(scripts.apply).toContain("exec -T caddy curl");
    expect(scripts.apply).toContain("http://127.0.0.1:2019/load");
    expect(scripts.verify).toContain("headscale health");
    expect(scripts.verify).toContain(".version");
  });

  it("keeps backups, policy.hujson, .version, and volume on keepData disable, and destroys all on deleteData", () => {
    const keepPlan = planHeadscale({
      app: "my-app",
      runAs: "login",
      disable: { proxy: "caddy" },
    });
    expect(keepPlan.purpose).toBe("teardown");
    expect(keepPlan.deleteData).toBeUndefined();
    const keepScripts = headscaleStepScripts(keepPlan.steps[0] as HostStep);
    expect(keepScripts.apply).not.toContain("down -v");
    expect(keepScripts.apply).not.toContain(`volume rm -f ${HEADSCALE_HOST_VOLUME}`);
    expect(keepScripts.apply).not.toContain("rm -rf");
    expect(keepScripts.apply).toContain("compose.yaml");
    expect(keepScripts.apply).toContain("config/config.yaml");
    expect(keepScripts.apply).toContain(".owner");
    expect(keepScripts.verify).not.toContain("[ ! -d");

    const dropPlan = planHeadscale({
      app: "my-app",
      runAs: "login",
      disable: { proxy: "caddy", keepData: false },
    });
    expect(dropPlan.deleteData).toBe(true);
    const dropScripts = headscaleStepScripts(dropPlan.steps[0] as HostStep);
    expect(dropScripts.apply).toContain("down -v");
    expect(dropScripts.apply).toContain(`volume rm -f ${HEADSCALE_HOST_VOLUME}`);
    expect(dropScripts.apply).toContain("rm -rf");
    expect(dropScripts.verify).toContain(`docker volume inspect ${HEADSCALE_HOST_VOLUME}`);
  });

  it("real POSIX sh: keep-data disable preserves backups, policy.hujson and .version, and blocks later downgrade", () => {
    const root = mkdtempSync(path.join(tmpdir(), "opscrew-hs-keepdata-"));
    try {
      const hsDir = path.join(root, "headscale");
      const edgeDir = path.join(root, "edge");
      const binDir = path.join(root, "bin");
      mkdirSync(path.join(hsDir, "config"), { recursive: true });
      mkdirSync(path.join(hsDir, "backups"), { recursive: true });
      mkdirSync(path.join(edgeDir, "sites"), { recursive: true });
      mkdirSync(binDir, { recursive: true });

      const posix = (p: string) => p.replaceAll("\\", "/");
      writeFileSync(path.join(hsDir, ".owner"), "my-app\n");
      writeFileSync(path.join(hsDir, ".version"), "0.29.8\n");
      writeFileSync(path.join(hsDir, "compose.yaml"), SAMPLE_COMPOSE);
      writeFileSync(path.join(hsDir, "config", "config.yaml"), SAMPLE_CONFIG);
      writeFileSync(path.join(hsDir, "config", "policy.hujson"), '{"custom":true}\n');
      writeFileSync(path.join(hsDir, "backups", "db-old.sqlite"), "sqlite-bytes");
      writeFileSync(path.join(edgeDir, "sites", "opscrew-headscale.caddy"), "site\n");

      // Stub docker binary so scripts execute without touching a real daemon.
      writeFileSync(path.join(binDir, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      const keepPlan = planHeadscale({
        app: "my-app",
        runAs: "root",
        disable: { proxy: "caddy", keepData: true },
      });
      const keepScripts = headscaleStepScripts(keepPlan.steps[0] as HostStep);
      const loginHsDir = path.join(root, "login-headscale");
      const rewritePaths = (s: string) =>
        s
          .replaceAll(headscaleHostDir("root"), posix(hsDir))
          .replaceAll(headscaleHostDir("login"), posix(loginHsDir))
          .replaceAll("/srv/edge", posix(edgeDir));

      const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };
      execFileSync("sh", ["-c", rewritePaths(keepScripts.apply)], { env, encoding: "utf8" });

      // Preserved: backups/, config/policy.hujson, .owner (L4), and .version
      expect(readFileSync(path.join(hsDir, ".owner"), "utf8").trim()).toBe("my-app");
      expect(readFileSync(path.join(hsDir, ".version"), "utf8").trim()).toBe("0.29.8");
      expect(readFileSync(path.join(hsDir, "config", "policy.hujson"), "utf8")).toBe(
        '{"custom":true}\n',
      );
      expect(readFileSync(path.join(hsDir, "backups", "db-old.sqlite"), "utf8")).toBe(
        "sqlite-bytes",
      );

      // Another app cannot take over the kept data after a keep-data disable (L4).
      const foreignEnable = headscaleStepScripts(
        planHeadscale({
          app: "other-app",
          runAs: "root",
          enable: {
            composeYaml: SAMPLE_COMPOSE,
            configYaml: SAMPLE_CONFIG,
            initialPolicyJson: SAMPLE_POLICY,
            proxy: "caddy",
            proxyFiles: SAMPLE_PROXY,
            hostname: "hs2.example.com",
            version: "0.29.8",
          },
        }).steps[0] as HostStep,
      );
      let foreignFailed = false;
      let foreignStderr = "";
      try {
        execFileSync("sh", ["-c", rewritePaths(foreignEnable.apply)], {
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        foreignFailed = true;
        foreignStderr = String((err as { stderr?: unknown }).stderr ?? "");
      }
      expect(foreignFailed).toBe(true);
      expect(foreignStderr).toContain("my-app");
      expect(foreignStderr).toContain("opscrew addon disable headscale");

      // Re-enabling with a downgrade (0.28.9) must be refused by the preserved .version marker.
      const downgradePlan = planHeadscale({
        app: "my-app",
        runAs: "root",
        enable: {
          composeYaml: SAMPLE_COMPOSE,
          configYaml: SAMPLE_CONFIG,
          initialPolicyJson: SAMPLE_POLICY,
          proxy: "caddy",
          proxyFiles: SAMPLE_PROXY,
          hostname: "hs.example.com",
          version: "0.28.9",
        },
      });
      const downgradeScripts = headscaleStepScripts(downgradePlan.steps[0] as HostStep);
      let failed = false;
      let stderr = "";
      try {
        execFileSync("sh", ["-c", rewritePaths(downgradeScripts.apply)], {
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        failed = true;
        stderr = String((err as { stderr?: unknown }).stderr ?? "");
      }
      expect(failed).toBe(true);
      expect(stderr).toMatch(/downgrade/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("real POSIX sh: refuses an upgrade over kept data whose compose.yaml is gone, so no migration runs without a backup", () => {
    const root = mkdtempSync(path.join(tmpdir(), "opscrew-hs-kept-upgrade-"));
    try {
      const hsDir = path.join(root, "headscale");
      const edgeDir = path.join(root, "edge");
      const binDir = path.join(root, "bin");
      const dockerLog = path.join(root, "docker.log");
      mkdirSync(path.join(hsDir, "config"), { recursive: true });
      mkdirSync(path.join(edgeDir, "sites"), { recursive: true });
      mkdirSync(binDir, { recursive: true });
      const posix = (p: string) => p.replaceAll("\\", "/");
      // The state a keep-data disable leaves: .version and policy kept, compose.yaml removed.
      writeFileSync(path.join(hsDir, ".version"), "0.28.4\n");
      writeFileSync(path.join(hsDir, "config", "policy.hujson"), '{"custom":true}\n');
      writeFileSync(
        path.join(binDir, "docker"),
        `#!/bin/sh\necho "$*" >> "${posix(dockerLog)}"\nexit 0\n`,
        { mode: 0o755 },
      );
      const upgradePlan = planHeadscale({
        app: "my-app",
        runAs: "root",
        enable: {
          composeYaml: SAMPLE_COMPOSE,
          configYaml: SAMPLE_CONFIG,
          initialPolicyJson: SAMPLE_POLICY,
          proxy: "caddy",
          proxyFiles: SAMPLE_PROXY,
          hostname: "hs.example.com",
          version: "0.29.8",
        },
      });
      const scripts = headscaleStepScripts(upgradePlan.steps[0] as HostStep);
      const loginHsDir = path.join(root, "login-headscale");
      const script = scripts.apply
        .replaceAll(headscaleHostDir("root"), posix(hsDir))
        .replaceAll(headscaleHostDir("login"), posix(loginHsDir))
        .replaceAll("/srv/edge", posix(edgeDir));
      const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };
      let failed = false;
      let stderr = "";
      try {
        execFileSync("sh", ["-c", script], {
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        failed = true;
        stderr = String((err as { stderr?: unknown }).stderr ?? "");
      }
      expect(failed).toBe(true);
      expect(stderr).toContain("Enable v0.28.4 first");
      expect(readFileSync(path.join(hsDir, ".version"), "utf8").trim()).toBe("0.28.4");
      const calls = existsSync(dockerLog) ? readFileSync(dockerLog, "utf8") : "";
      expect(calls).not.toMatch(/\bup\b/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("real POSIX sh: pre-upgrade backup fails closed on docker cp failure and restarts old version", () => {
    const root = mkdtempSync(path.join(tmpdir(), "opscrew-hs-backup-fail-"));
    try {
      const hsDir = path.join(root, "headscale");
      const edgeDir = path.join(root, "edge");
      const binDir = path.join(root, "bin");
      const logFile = path.join(root, "docker.log");
      mkdirSync(path.join(hsDir, "config"), { recursive: true });
      mkdirSync(path.join(edgeDir, "sites"), { recursive: true });
      mkdirSync(binDir, { recursive: true });

      const posix = (p: string) => p.replaceAll("\\", "/");
      writeFileSync(path.join(hsDir, ".owner"), "my-app\n");
      writeFileSync(path.join(hsDir, ".version"), "0.28.4\n");
      writeFileSync(path.join(hsDir, "compose.yaml"), "old-compose\n");
      writeFileSync(path.join(hsDir, "config", "config.yaml"), "old-config\n");
      writeFileSync(path.join(hsDir, "config", "policy.hujson"), SAMPLE_POLICY);

      // Stub docker: `ps -aq` returns a CID, `cp` fails, `up -d` is logged.
      writeFileSync(
        path.join(binDir, "docker"),
        `#!/bin/sh
echo "$*" >> ${JSON.stringify(posix(logFile))}
case "$*" in
  *"ps -aq"*) echo "cid-old-123"; exit 0 ;;
  cp*) exit 1 ;;
  *) exit 0 ;;
esac
`,
        { mode: 0o755 },
      );

      const upgradePlan = planHeadscale({
        app: "my-app",
        runAs: "root",
        enable: {
          composeYaml: SAMPLE_COMPOSE,
          configYaml: SAMPLE_CONFIG,
          initialPolicyJson: SAMPLE_POLICY,
          proxy: "caddy",
          proxyFiles: SAMPLE_PROXY,
          hostname: "hs.example.com",
          version: "0.29.8",
        },
      });
      const scripts = headscaleStepScripts(upgradePlan.steps[0] as HostStep);
      const loginHsDir = path.join(root, "login-headscale");
      const script = scripts.apply
        .replaceAll(headscaleHostDir("root"), posix(hsDir))
        .replaceAll(headscaleHostDir("login"), posix(loginHsDir))
        .replaceAll("/srv/edge", posix(edgeDir));
      const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };

      let failed = false;
      let stderr = "";
      try {
        execFileSync("sh", ["-c", script], {
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        failed = true;
        stderr = String((err as { stderr?: unknown }).stderr ?? "");
      }
      expect(failed).toBe(true);
      expect(stderr).toContain("Failed to back up Headscale's SQLite database");
      // Old version and compose file stayed untouched, and old container was restarted.
      expect(readFileSync(path.join(hsDir, ".version"), "utf8").trim()).toBe("0.28.4");
      expect(readFileSync(path.join(hsDir, "compose.yaml"), "utf8")).toBe("old-compose\n");
      const dockerLog = readFileSync(logFile, "utf8");
      expect(dockerLog).toContain("up -d");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces sequential minor-version upgrades in real POSIX sh", () => {
    const runGuard = (from: string, to: string): { ok: boolean; stderr: string } => {
      try {
        execFileSync(
          "sh",
          [
            "-c",
            `set -eu\n${HEADSCALE_UPGRADE_GUARD_SH}\ncheck_headscale_upgrade "$1" "$2"`,
            "--",
            from,
            to,
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
        return { ok: true, stderr: "" };
      } catch (err) {
        const stderr =
          typeof err === "object" && err !== null && "stderr" in err
            ? String((err as { stderr?: unknown }).stderr ?? "")
            : "";
        return { ok: false, stderr };
      }
    };

    expect(runGuard("", "0.29.8").ok).toBe(true);
    expect(runGuard("0.29.8", "0.29.8").ok).toBe(true);
    expect(runGuard("0.29.5", "0.29.8").ok).toBe(true);
    expect(runGuard("0.28.4", "0.29.8").ok).toBe(true);

    const skipped = runGuard("0.28.4", "0.30.0");
    expect(skipped.ok).toBe(false);
    expect(skipped.stderr).toContain("0.29.x");

    const downgradeMinor = runGuard("0.29.8", "0.28.9");
    expect(downgradeMinor.ok).toBe(false);
    expect(downgradeMinor.stderr).toContain("downgrade");

    const downgradePatch = runGuard("0.29.8", "0.29.7");
    expect(downgradePatch.ok).toBe(false);
    expect(downgradePatch.stderr).toContain("downgrade");

    const malformed = runGuard("latest", "0.29.8");
    expect(malformed.ok).toBe(false);
    expect(malformed.stderr).toContain("Invalid Headscale version");
  });

  it("guards containerized opscrew-headscale inspection behind docker_up and wires policy apply", () => {
    expect(TAILSCALE_INSPECT_SNIPPET).toContain(
      `docker_up && docker compose -p ${HEADSCALE_HOST_PROJECT}`,
    );
    const step: HostStep = {
      id: "tailscale-mesh",
      title: "Join Headscale",
      state: "change",
      scope: "app",
      params: {
        provider: "headscale",
        controlUrl: "https://hs.example.com",
        hostname: "my-app-app",
        tags: "tag:opscrew-my-app",
        sshPort: 22,
        acceptDns: false,
        headscalePolicy: SAMPLE_POLICY,
      },
    };
    const scripts = tailscaleMeshStepScripts(step);
    expect(scripts.apply).toContain("headscale_addon_dir");
    expect(scripts.apply).toContain("exec -T headscale headscale policy check");
    expect(scripts.apply).toContain("kill -s HUP headscale");
  });

  it("real POSIX sh: refuses a second app while another app owns addons/headscale (same runAs and cross-runAs)", () => {
    const root = mkdtempSync(path.join(tmpdir(), "opscrew-hs-owner-refuse-"));
    try {
      const rootHsDir = path.join(root, "root-headscale");
      const loginHsDir = path.join(root, "login-headscale");
      const edgeDir = path.join(root, "edge");
      const binDir = path.join(root, "bin");
      mkdirSync(path.join(rootHsDir, "config"), { recursive: true });
      mkdirSync(path.join(edgeDir, "sites"), { recursive: true });
      mkdirSync(binDir, { recursive: true });

      const posix = (p: string) => p.replaceAll("\\", "/");
      writeFileSync(path.join(rootHsDir, ".owner"), "app-one\n");
      writeFileSync(path.join(rootHsDir, ".version"), "0.29.8\n");
      writeFileSync(path.join(rootHsDir, "compose.yaml"), "app-one-compose\n");
      writeFileSync(path.join(rootHsDir, "config", "config.yaml"), "app-one-config\n");
      writeFileSync(path.join(rootHsDir, "config", "policy.hujson"), SAMPLE_POLICY);
      writeFileSync(path.join(binDir, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      const rewrite = (s: string) =>
        s
          .replaceAll(headscaleHostDir("root"), posix(rootHsDir))
          .replaceAll(headscaleHostDir("login"), posix(loginHsDir))
          .replaceAll("/srv/edge", posix(edgeDir));
      const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };

      const run = (script: string): { ok: boolean; stderr: string } => {
        try {
          execFileSync("sh", ["-c", rewrite(script)], {
            env,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          });
          return { ok: true, stderr: "" };
        } catch (err) {
          return {
            ok: false,
            stderr: String((err as { stderr?: unknown }).stderr ?? ""),
          };
        }
      };

      // 1. Same runAs ("root"): second app is refused on enable check, enable apply, and disable apply.
      const secondEnableRoot = headscaleStepScripts(
        planHeadscale({
          app: "app-two",
          runAs: "root",
          enable: {
            composeYaml: SAMPLE_COMPOSE,
            configYaml: SAMPLE_CONFIG,
            initialPolicyJson: SAMPLE_POLICY,
            proxy: "caddy",
            proxyFiles: SAMPLE_PROXY,
            hostname: "hs2.example.com",
            version: "0.29.8",
          },
        }).steps[0] as HostStep,
      );
      const rCheckSame = run(secondEnableRoot.check);
      expect(rCheckSame.ok).toBe(false);
      expect(rCheckSame.stderr).toContain("app-one");
      expect(rCheckSame.stderr).toContain("app-two");

      const rApplySame = run(secondEnableRoot.apply);
      expect(rApplySame.ok).toBe(false);
      expect(rApplySame.stderr).toContain("app-one");

      const secondDisableRoot = headscaleStepScripts(
        planHeadscale({
          app: "app-two",
          runAs: "root",
          disable: { proxy: "caddy", keepData: false },
        }).steps[0] as HostStep,
      );
      const rDisableSame = run(secondDisableRoot.apply);
      expect(rDisableSame.ok).toBe(false);
      expect(rDisableSame.stderr).toContain("app-one");

      // 2. Cross-runAs ("login" while "root" owns addons/headscale): second app is refused on check and apply.
      const secondEnableLogin = headscaleStepScripts(
        planHeadscale({
          app: "app-two",
          runAs: "login",
          enable: {
            composeYaml: SAMPLE_COMPOSE,
            configYaml: SAMPLE_CONFIG,
            initialPolicyJson: SAMPLE_POLICY,
            proxy: "caddy",
            proxyFiles: SAMPLE_PROXY,
            hostname: "hs2.example.com",
            version: "0.29.8",
          },
        }).steps[0] as HostStep,
      );
      const rCheckCross = run(secondEnableLogin.check);
      expect(rCheckCross.ok).toBe(false);
      expect(rCheckCross.stderr).toContain("app-one");

      const rApplyCross = run(secondEnableLogin.apply);
      expect(rApplyCross.ok).toBe(false);
      expect(rApplyCross.stderr).toContain("app-one");
      expect(existsSync(path.join(loginHsDir, ".owner"))).toBe(false);

      // First app's files remain untouched.
      expect(readFileSync(path.join(rootHsDir, ".owner"), "utf8").trim()).toBe("app-one");
      expect(readFileSync(path.join(rootHsDir, "compose.yaml"), "utf8")).toBe("app-one-compose\n");
      expect(readFileSync(path.join(rootHsDir, "config", "config.yaml"), "utf8")).toBe(
        "app-one-config\n",
      );

      // 3. Unowned active installation (compose.yaml present without .owner) is also refused.
      rmSync(path.join(rootHsDir, ".owner"));
      const rUnowned = run(secondEnableLogin.apply);
      expect(rUnowned.ok).toBe(false);
      expect(rUnowned.stderr).toContain("without an owner marker");
      expect(readFileSync(path.join(rootHsDir, "compose.yaml"), "utf8")).toBe("app-one-compose\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("real POSIX sh: refuses when opscrew-headscale container already exists without an owner marker, and allows the owner's own runs", () => {
    const root = mkdtempSync(path.join(tmpdir(), "opscrew-hs-owner-self-"));
    try {
      const rootHsDir = path.join(root, "root-headscale");
      const loginHsDir = path.join(root, "login-headscale");
      const edgeDir = path.join(root, "edge");
      const binDir = path.join(root, "bin");
      mkdirSync(path.join(rootHsDir, "config"), { recursive: true });
      mkdirSync(path.join(edgeDir, "sites"), { recursive: true });
      mkdirSync(binDir, { recursive: true });

      const posix = (p: string) => p.replaceAll("\\", "/");
      // Stub docker reports a running opscrew-headscale container (simulating an existing
      // root-owned installation whose 0700 directory a login user cannot inspect).
      writeFileSync(
        path.join(binDir, "docker"),
        `#!/bin/sh
case "$*" in
  *"ps -aq"*) echo "cid-existing-hs"; exit 0 ;;
  *"ps --status running --services"*) echo "headscale"; exit 0 ;;
  *) exit 0 ;;
esac
`,
        { mode: 0o755 },
      );

      const rewrite = (s: string) =>
        s
          .replaceAll(headscaleHostDir("root"), posix(rootHsDir))
          .replaceAll(headscaleHostDir("login"), posix(loginHsDir))
          .replaceAll("/srv/edge", posix(edgeDir));
      const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };

      // Without .owner in loginHsDir, a running opscrew-headscale container causes refusal.
      const loginEnable = headscaleStepScripts(
        planHeadscale({
          app: "app-two",
          runAs: "login",
          enable: {
            composeYaml: SAMPLE_COMPOSE,
            configYaml: SAMPLE_CONFIG,
            initialPolicyJson: SAMPLE_POLICY,
            proxy: "caddy",
            proxyFiles: SAMPLE_PROXY,
            hostname: "hs2.example.com",
            version: "0.29.8",
          },
        }).steps[0] as HostStep,
      );
      let failed = false;
      let stderr = "";
      try {
        execFileSync("sh", ["-c", rewrite(loginEnable.apply)], {
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        failed = true;
        stderr = String((err as { stderr?: unknown }).stderr ?? "");
      }
      expect(failed).toBe(true);
      expect(stderr).toContain(HEADSCALE_HOST_PROJECT);
      expect(existsSync(path.join(loginHsDir, ".owner"))).toBe(false);

      // Owner's own run (with matching .owner in rootHsDir) passes both check and apply.
      writeFileSync(path.join(rootHsDir, ".owner"), "app-one\n");
      writeFileSync(path.join(rootHsDir, ".version"), "0.29.8\n");
      writeFileSync(path.join(rootHsDir, "compose.yaml"), SAMPLE_COMPOSE);
      writeFileSync(path.join(rootHsDir, "config", "config.yaml"), SAMPLE_CONFIG);
      writeFileSync(path.join(rootHsDir, "config", "policy.hujson"), SAMPLE_POLICY);

      const ownerEnable = headscaleStepScripts(
        planHeadscale({
          app: "app-one",
          runAs: "root",
          enable: {
            composeYaml: SAMPLE_COMPOSE,
            configYaml: SAMPLE_CONFIG,
            initialPolicyJson: SAMPLE_POLICY,
            proxy: "caddy",
            proxyFiles: SAMPLE_PROXY,
            hostname: "hs.example.com",
            version: "0.29.8",
          },
        }).steps[0] as HostStep,
      );
      const checkOut = execFileSync("sh", ["-c", rewrite(ownerEnable.check)], {
        env,
        encoding: "utf8",
      });
      expect(checkOut).toContain("state=");
      execFileSync("sh", ["-c", rewrite(ownerEnable.apply)], { env, encoding: "utf8" });
      expect(readFileSync(path.join(rootHsDir, ".owner"), "utf8").trim()).toBe("app-one");
      expect(readFileSync(path.join(rootHsDir, "compose.yaml"), "utf8")).toBe(SAMPLE_COMPOSE);

      // Owner's own disable apply also passes (L3).
      writeFileSync(path.join(binDir, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const ownerDisable = headscaleStepScripts(
        planHeadscale({
          app: "app-one",
          runAs: "root",
          disable: { proxy: "caddy", keepData: false },
        }).steps[0] as HostStep,
      );
      execFileSync("sh", ["-c", rewrite(ownerDisable.apply)], { env, encoding: "utf8" });
      expect(existsSync(rootHsDir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("real POSIX sh: failed container stop on disable keeps .owner and lets the owner retry (B1), and docker errors fail closed (L2)", () => {
    const root = mkdtempSync(path.join(tmpdir(), "opscrew-hs-b1-"));
    try {
      const rootHsDir = path.join(root, "root-headscale");
      const loginHsDir = path.join(root, "login-headscale");
      const edgeDir = path.join(root, "edge");
      const binDir = path.join(root, "bin");
      mkdirSync(path.join(rootHsDir, "config"), { recursive: true });
      mkdirSync(path.join(edgeDir, "sites"), { recursive: true });
      mkdirSync(binDir, { recursive: true });

      const posix = (p: string) => p.replaceAll("\\", "/");
      writeFileSync(path.join(rootHsDir, ".owner"), "app-one\n");
      writeFileSync(path.join(rootHsDir, ".version"), "0.29.8\n");
      writeFileSync(path.join(rootHsDir, "compose.yaml"), SAMPLE_COMPOSE);
      writeFileSync(path.join(rootHsDir, "config", "config.yaml"), SAMPLE_CONFIG);
      writeFileSync(path.join(edgeDir, "sites", "opscrew-headscale.caddy"), "site\n");

      // Stub docker whose `down` fails and container stays present.
      writeFileSync(
        path.join(binDir, "docker"),
        `#!/bin/sh
case "$*" in
  *down*) exit 1 ;;
  *"ps -aq"*) echo "cid-still-running"; exit 0 ;;
  *) exit 0 ;;
esac
`,
        { mode: 0o755 },
      );

      const rewrite = (s: string) =>
        s
          .replaceAll(headscaleHostDir("root"), posix(rootHsDir))
          .replaceAll(headscaleHostDir("login"), posix(loginHsDir))
          .replaceAll("/srv/edge", posix(edgeDir));
      const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` };

      const disableScripts = headscaleStepScripts(
        planHeadscale({
          app: "app-one",
          runAs: "root",
          disable: { proxy: "caddy", keepData: false },
        }).steps[0] as HostStep,
      );

      let failed = false;
      let stderr = "";
      try {
        execFileSync("sh", ["-c", rewrite(disableScripts.apply)], {
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        failed = true;
        stderr = String((err as { stderr?: unknown }).stderr ?? "");
      }
      expect(failed).toBe(true);
      expect(stderr).toContain("Could not stop Headscale's container, so nothing was removed");
      // .owner, compose.yaml, and edge site survive untouched so the owner is never locked out.
      expect(readFileSync(path.join(rootHsDir, ".owner"), "utf8").trim()).toBe("app-one");
      expect(existsSync(path.join(rootHsDir, "compose.yaml"))).toBe(true);
      expect(existsSync(path.join(edgeDir, "sites", "opscrew-headscale.caddy"))).toBe(true);

      // Once Docker recovers, the owner's retry passes the guard and completes cleanly.
      writeFileSync(path.join(binDir, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      execFileSync("sh", ["-c", rewrite(disableScripts.apply)], { env, encoding: "utf8" });
      expect(existsSync(rootHsDir)).toBe(false);

      // L2: when docker compose ps fails while .owner is absent, the guard fails closed.
      writeFileSync(path.join(binDir, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const freshEnable = headscaleStepScripts(
        planHeadscale({
          app: "app-two",
          runAs: "login",
          enable: {
            composeYaml: SAMPLE_COMPOSE,
            configYaml: SAMPLE_CONFIG,
            initialPolicyJson: SAMPLE_POLICY,
            proxy: "caddy",
            proxyFiles: SAMPLE_PROXY,
            hostname: "hs2.example.com",
            version: "0.29.8",
          },
        }).steps[0] as HostStep,
      );
      let dockerErrFailed = false;
      let dockerErrStderr = "";
      try {
        execFileSync("sh", ["-c", rewrite(freshEnable.apply)], {
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        dockerErrFailed = true;
        dockerErrStderr = String((err as { stderr?: unknown }).stderr ?? "");
      }
      expect(dockerErrFailed).toBe(true);
      expect(dockerErrStderr).toContain("Could not check running containers");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
