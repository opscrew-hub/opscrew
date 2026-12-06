import { execFileSync } from "node:child_process";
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
        initialPolicyJson: '{"groups":{"group:opscrew-admins":["admin@"]},"acls":[]}\n',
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
        initialPolicyJson: '{"groups":{"group:opscrew-admins":["admin@"]},"acls":[]}\n',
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

  it("enforces sequential minor-version upgrade at plan time", () => {
    expect(() =>
      planHeadscale({
        app: "my-app",
        runAs: "login",
        enable: {
          composeYaml: SAMPLE_COMPOSE,
          configYaml: SAMPLE_CONFIG,
          proxy: "caddy",
          proxyFiles: SAMPLE_PROXY,
          hostname: "hs.example.com",
          previousVersion: "0.28.0",
          version: "0.30.0",
        },
      }),
    ).toThrow(/skipping minor versions/i);

    expect(() =>
      planHeadscale({
        app: "my-app",
        runAs: "login",
        enable: {
          composeYaml: SAMPLE_COMPOSE,
          configYaml: SAMPLE_CONFIG,
          proxy: "caddy",
          proxyFiles: SAMPLE_PROXY,
          hostname: "hs.example.com",
          previousVersion: "0.29.8",
          version: "0.28.9",
        },
      }),
    ).toThrow(/Downgrading Headscale/i);

    const sequential = planHeadscale({
      app: "my-app",
      runAs: "login",
      enable: {
        composeYaml: SAMPLE_COMPOSE,
        configYaml: SAMPLE_CONFIG,
        proxy: "caddy",
        proxyFiles: SAMPLE_PROXY,
        hostname: "hs.example.com",
        previousVersion: "0.28.5",
        version: "0.29.8",
      },
    });
    expect(sequential.steps[0]?.title).toContain("sequential upgrade from v0.28.5");
  });

  it("renders enable scripts with owner guard, on-host upgrade guard, pre-upgrade SQLite backup, and health verify", () => {
    const plan = planHeadscale({
      app: "my-app",
      runAs: "root",
      enable: {
        composeYaml: SAMPLE_COMPOSE,
        configYaml: SAMPLE_CONFIG,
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
    expect(scripts.apply).toContain('if [ ! -f "$DIR/config/policy.hujson" ]; then');
    expect(scripts.apply).toContain(`docker compose -p ${HEADSCALE_HOST_PROJECT}`);
    expect(scripts.apply).toContain("caddy reload");
    expect(scripts.verify).toContain("headscale health");
    expect(scripts.verify).toContain(".version");
  });

  it("keeps data volume by default on disable and marks deleteData only when keepData is false", () => {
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

    const dropPlan = planHeadscale({
      app: "my-app",
      runAs: "login",
      disable: { proxy: "caddy", keepData: false },
    });
    expect(dropPlan.deleteData).toBe(true);
    const dropScripts = headscaleStepScripts(dropPlan.steps[0] as HostStep);
    expect(dropScripts.apply).toContain("down -v");
    expect(dropScripts.apply).toContain(`volume rm -f ${HEADSCALE_HOST_VOLUME}`);
    expect(dropScripts.verify).toContain(`docker volume inspect ${HEADSCALE_HOST_VOLUME}`);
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

  it("integrates containerized opscrew-headscale detection into tailscale-mesh inspection and policy apply", () => {
    expect(TAILSCALE_INSPECT_SNIPPET).toContain(`docker compose -p ${HEADSCALE_HOST_PROJECT}`);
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
        headscalePolicy: '{"groups":{"group:opscrew-admins":["admin@"]},"acls":[]}\n',
      },
    };
    const scripts = tailscaleMeshStepScripts(step);
    expect(scripts.apply).toContain("headscale_addon_dir");
    expect(scripts.apply).toContain("exec -T headscale headscale policy check");
    expect(scripts.apply).toContain("kill -s HUP headscale");
  });
});
