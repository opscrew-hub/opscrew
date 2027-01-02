/**
 * Feature 112 (T11203): In, out, drain wait, health gate control, fail-open self-start (every
 * forbidding marker + concurrent returning controller), and recovery cooldown on kept copies
 * behind a provider load balancer (FR-11203 to FR-11205, D2, D3, D4, SC-11201, SC-11203).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONTROLLER_DECISION_SCRIPT, CONTROLLER_DECISION_SHA256 } from "@opscrew/controllers";
import { sha256Hex } from "@opscrew/core";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { cloudServer, SH_AVAILABLE, shSyntax } from "./__fixtures__/helpers";
import {
  AUTOSCALE_POOL_SCRIPT_VERSION,
  AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION,
  AUTOSCALE_SCRIPT_VERSION,
  AUTOSCALE_WORKERS_SCRIPT_VERSION,
  autoscaleFileHashes,
  autoscaleRecipeText,
  autoscaleStepScripts,
  planAutoscale,
  renderAutoscaleScript,
} from "./autoscale";
import {
  COPY_CONTROL_BUSY_EXIT,
  COPY_CONTROL_GATE_VERSION,
  COPY_CONTROL_KNOWN_HOSTS_REL,
  COPY_CONTROL_PRIVATE_KEY_REL,
  COPY_CONTROL_VERSION,
  CopyControlStatusSchema,
  copyControlScriptSha256,
  copyControlStepScripts,
  planCopyControl,
  renderCopyControlScript,
} from "./copy-control";
import {
  COPY_GATE_OUT_REL,
  COPY_SELF_START_LAST_CONTACT_REL,
  COPY_SELF_START_LOG_REL,
  COPY_SELF_START_MARKER_REL,
  COPY_SELF_START_SILENCE_SEC,
  CopySelfStartConfigSchema,
  renderCopySelfStartScript,
} from "./copy-self-start";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { LB_PRIVATE_INTERFACE } from "./network-filter";
import { planLoadBalancerPrivateFilter } from "./plan";
import type { DesiredWebAutoscale } from "./types";

const APP_IMAGE = `ghcr.io/acme/shop@sha256:${"7".repeat(64)}`;
const NODE_IMAGE = `node:24-alpine@sha256:${"1".repeat(64)}`;
const COPY_KEY_SHA = "e".repeat(64);
const PUB_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForProviderLbGate";
const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForWeb2";
const KNOWN_HOSTS = `10.99.0.12 ${HOST_KEY}\n`;

function writeShim(binDir: string, name: string, body: string): void {
  const p = join(binDir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(p, 0o755);
}

function toPosixPath(p: string): string {
  const normalized = p.replaceAll("\\", "/");
  return /^[A-Za-z]:\//.test(normalized)
    ? `/${normalized[0]?.toLowerCase()}${normalized.slice(2)}`
    : normalized;
}

const PROVIDER_LB_DESIRED: DesiredWebAutoscale = {
  environment: "prod",
  server: "app",
  billing: "kept",
  statelessCopies: ["web-2"],
  minCopies: 1,
  maxCopies: 2,
  cooldownSeconds: 300,
  triggers: [
    {
      metric: "cpu_percent",
      scaleOutAbove: 70,
      scaleInBelow: 25,
      sustainedSeconds: 0,
    },
  ],
  monthlyBudgetCap: { amount: 60, currency: "EUR" },
  allowScaleInRemoval: true,
  pricing: {
    billing: "kept",
    monthlyTotal: 25,
    currency: "EUR",
    asOf: "2026-12-27",
    provider: "hetzner",
    serverType: "cpx22",
  },
  copies: [{ name: "web-2", address: "10.99.0.12", sshPort: 22, hostKey: HOST_KEY }],
  drainSeconds: 30,
  healthCheckPath: "/healthz",
  healthCheckIntervalSeconds: 15,
  healthCheckRetries: 3,
  loadBalancerKind: "provider",
  primaryHost: "shop.example.com",
  copyKeySha256: COPY_KEY_SHA,
  timerIntervalSec: 60,
  nodeImage: NODE_IMAGE,
};

describe("feature 112 (T11203): Hetzner DOCKER-USER filter includes the gate port only when requested (D2, SC-11203)", () => {
  it("adds healthPort rule strictly for the load balancer IP and keeps non-gate plans identical", async () => {
    const fake = cloudServer();
    fake.dockerAccess = true;
    const facts = await inspectHost(fake, { rootImage: NODE_IMAGE });
    const withoutGate = planLoadBalancerPrivateFilter(
      facts,
      { app: "shop", address: "10.10.1.10", loadBalancerIp: "10.10.1.2" },
      "opscrew provision",
    );
    const withGate = planLoadBalancerPrivateFilter(
      facts,
      { app: "shop", address: "10.10.1.10", loadBalancerIp: "10.10.1.2", healthPort: 18091 },
      "opscrew provision",
    );

    expect(withoutGate.steps[0]?.params).toMatchObject({
      interface: LB_PRIVATE_INTERFACE,
      address: "10.10.1.10",
      rules: "18090=10.10.1.2",
    });
    expect(withGate.steps[0]?.params).toMatchObject({
      interface: LB_PRIVATE_INTERFACE,
      address: "10.10.1.10",
      rules: "18090=10.10.1.2 18091=10.10.1.2",
    });
    expect(hostPlanHash(withGate)).not.toBe(hostPlanHash(withoutGate));
  });
});

describe("feature 112 (T11203): copy-control v7 gate verbs, last-contact stamp, and self-start plan", () => {
  it("keeps non-gate copy-control v5 byte-identical and binds self-start bounds into hostPlanHash (SC-11203)", () => {
    const plain = renderCopyControlScript();
    expect(plain).toContain(`# opscrew-copy-control version ${COPY_CONTROL_VERSION}`);
    expect(plain).not.toContain("gate-open");
    expect(plain).not.toContain("last-contact");

    const gated = renderCopyControlScript({ gate: true });
    expect(gated).toContain(`# opscrew-copy-control version ${COPY_CONTROL_GATE_VERSION}`);
    expect(gated).toContain("gate-open");
    expect(gated).toContain("gate-close");
    expect(gated).toContain(COPY_SELF_START_LAST_CONTACT_REL);

    const selfStartScript = renderCopySelfStartScript();
    expect(selfStartScript).toContain(`SILENCE_SEC=${COPY_SELF_START_SILENCE_SEC}`);
    expect(shSyntax(gated)?.ok, shSyntax(gated)?.stderr).toBe(true);
    expect(shSyntax(selfStartScript)?.ok, shSyntax(selfStartScript)?.stderr).toBe(true);
    const lbScript = renderAutoscaleScript({ providerLb: true });
    expect(shSyntax(lbScript)?.ok, shSyntax(lbScript)?.stderr).toBe(true);

    const plainPlan = planCopyControl({ app: "shop", enabled: true, publicKey: PUB_KEY });
    expect(plainPlan.steps[0]?.params).not.toHaveProperty("gate");
    expect(plainPlan.steps[0]?.params).not.toHaveProperty("selfStartJson");

    const gatedPlan = planCopyControl({
      app: "shop",
      enabled: true,
      publicKey: PUB_KEY,
      selfStart: {
        proxyAddress: "10.99.0.12",
        healthCheckPath: "/healthz",
        primaryHost: "shop.example.com",
      },
    });
    expect(gatedPlan.steps[0]?.params).toMatchObject({
      scriptVersion: COPY_CONTROL_GATE_VERSION,
      scriptSha256: copyControlScriptSha256({ gate: true }),
      gate: true,
      selfStartSilenceSec: COPY_SELF_START_SILENCE_SEC,
    });
    expect(hostPlanHash(gatedPlan)).not.toBe(hostPlanHash(plainPlan));

    const gatedStep = gatedPlan.steps[0];
    expect(gatedStep).toBeDefined();
    if (!gatedStep) return;
    // L6: host plan step explicitly names the 10-minute fail-open self-start timer.
    expect(gatedStep.title).toContain("10-minute fail-open self-start timer");
    expect(gatedStep.reason).toContain("10 minutes without contact");
    expect(gatedStep.reason).toContain("never stops anything");
    const scripts = copyControlStepScripts(gatedStep);
    expect(scripts.apply).toContain("opscrew-copy-self-start@shop.timer");
    expect(scripts.verify).toContain("opscrew-copy-self-start@shop.timer");

    // B3: installing copy-control WITHOUT selfStart (switching from provider LB back to edge)
    // still detects leftover self-start timer/drop-in/gate-out files and removes them.
    const plainStep = plainPlan.steps[0];
    expect(plainStep).toBeDefined();
    if (!plainStep) return;
    const plainScripts = copyControlStepScripts(plainStep);
    expect(plainScripts.check).toContain("SS_DROPIN_DIR");
    expect(plainScripts.check).toContain("SS_TIMER_NAME");
    expect(plainScripts.apply).toContain('systemctl disable --now --quiet "$SS_TIMER_NAME"');
    expect(plainScripts.apply).toContain('rm -rf "$SS_DROPIN_DIR"');
    expect(plainScripts.verify).toContain('! -d "$SS_DROPIN_DIR"');

    // L4: strict healthCheckPath validation (rejects %, whitespace, quotes; defaults to /health).
    expect(CopySelfStartConfigSchema.parse({ proxyAddress: "10.99.0.12" }).healthCheckPath).toBe(
      "/health",
    );
    for (const badPath of ["/health%i", "/a b", "/h'x", "health"]) {
      expect(
        CopySelfStartConfigSchema.safeParse({
          proxyAddress: "10.99.0.12",
          healthCheckPath: badPath,
        }).success,
      ).toBe(false);
    }

    const removePlan = planCopyControl({ app: "shop", enabled: false, currentPresent: true });
    const removeStep = removePlan.steps[0];
    expect(removeStep).toBeDefined();
    if (!removeStep) return;
    const removeScripts = copyControlStepScripts(removeStep);
    expect(removeScripts.apply).toContain("opscrew-copy-self-start@shop.timer");
    expect(removeScripts.apply).toContain(COPY_GATE_OUT_REL);
  });

  it.skipIf(!SH_AVAILABLE)(
    "executes copy-control v7 status (stamping last-contact), gate-close, and gate-open",
    async () => {
      const root = await tempDir("opscrew-cc-gate-");
      const appsDir = join(root, "apps");
      const appDir = join(appsDir, "shop");
      const binDir = join(root, "bin");
      mkdirSync(appDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(appDir, "compose.yaml"), "services:\n  app: {}\n", "utf8");
      writeFileSync(join(appDir, ".env"), `APP_IMAGE=${APP_IMAGE}\n`, "utf8");

      // Patch APPS_DIR in the rendered script to point at the sandbox appsDir.
      const scriptPath = join(root, "copy-control.sh");
      writeFileSync(
        scriptPath,
        renderCopyControlScript({ gate: true }).replace(
          'APPS_DIR="/srv/apps"',
          `APPS_DIR="${toPosixPath(appsDir)}"`,
        ),
        "utf8",
      );
      chmodSync(scriptPath, 0o755);

      writeShim(
        binDir,
        "docker",
        [
          'case "$*" in',
          '  *"ps -aq app"*) echo "cid-1" ;;',
          '  *"inspect --format"*) echo "true running 0" ;;',
          '  *"image inspect"*) exit 0 ;;',
          "  *) exit 0 ;;",
          "esac",
        ].join("\n"),
      );
      writeShim(binDir, "date", 'echo "1700001000"');
      writeShim(binDir, "flock", "exit 0");

      const runCc = (cmd: string) =>
        spawnSync("sh", [toPosixPath(scriptPath), "shop"], {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${toPosixPath(binDir)}:${process.env.PATH ?? ""}`,
            SSH_ORIGINAL_COMMAND: cmd,
          },
        });

      const s1 = runCc("status");
      expect(s1.status, s1.stderr).toBe(0);
      expect(CopyControlStatusSchema.parse(JSON.parse(s1.stdout))).toEqual({
        app: "shop",
        running: true,
        status: "running",
        restarts: 0,
        gate: "open",
        selfStartedAt: null,
      });
      expect(readFileSync(join(appDir, COPY_SELF_START_LAST_CONTACT_REL), "utf8").trim()).toBe(
        "1700001000",
      );

      const closeRes = runCc("gate-close");
      expect(closeRes.status, closeRes.stderr).toBe(0);
      expect(existsSync(join(appDir, COPY_GATE_OUT_REL))).toBe(true);

      const s2 = runCc("status");
      expect(CopyControlStatusSchema.parse(JSON.parse(s2.stdout)).gate).toBe("closed");

      const openRes = runCc("gate-open");
      expect(openRes.status, openRes.stderr).toBe(0);
      expect(existsSync(join(appDir, COPY_GATE_OUT_REL))).toBe(false);

      const s3 = runCc("status");
      expect(CopyControlStatusSchema.parse(JSON.parse(s3.stdout)).gate).toBe("open");
    },
  );

  it.skipIf(!SH_AVAILABLE)(
    "removes leftover self-start timer and gate-out when switching back from provider LB to edge (B3)",
    async () => {
      const root = await tempDir("opscrew-cc-b3-");
      const binDir = join(root, "bin");
      const dropInDir = join(root, "etc/systemd/system/opscrew-copy-self-start@shop.service.d");
      const ssScript = join(root, "usr/local/lib/opscrew/copy-self-start.sh");
      const ssSvc = join(root, "etc/systemd/system/opscrew-copy-self-start@.service");
      const ssTmr = join(root, "etc/systemd/system/opscrew-copy-self-start@.timer");
      const ccScript = join(root, "usr/local/sbin/opscrew-copy-control");
      const gateOut = join(root, "srv/apps/shop/.controllers/gate/out");
      const selfStarted = join(root, "srv/apps/shop/.controllers/self-started");
      const homeDeploy = join(root, "home/deploy");
      const sshDir = join(homeDeploy, ".ssh");
      const authKeys = join(sshDir, "authorized_keys");
      const ctlLog = join(root, "systemctl.log");
      const timerActiveFlag = join(root, "timer.active");

      mkdirSync(binDir, { recursive: true });
      mkdirSync(dropInDir, { recursive: true });
      mkdirSync(join(root, "usr/local/lib/opscrew"), { recursive: true });
      mkdirSync(join(root, "usr/local/sbin"), { recursive: true });
      mkdirSync(join(root, "srv/apps/shop/.controllers/gate"), { recursive: true });
      mkdirSync(sshDir, { recursive: true });

      const v5Body = renderCopyControlScript();
      writeFileSync(ccScript, v5Body, "utf8");
      chmodSync(ccScript, 0o755);
      writeFileSync(join(dropInDir, "self-start.conf"), "[Service]\n", "utf8");
      writeFileSync(ssScript, "#!/bin/sh\n", "utf8");
      writeFileSync(ssSvc, "[Unit]\n", "utf8");
      writeFileSync(ssTmr, "[Timer]\n", "utf8");
      writeFileSync(gateOut, "", "utf8");
      writeFileSync(selfStarted, "1700000600\n", "utf8");
      writeFileSync(timerActiveFlag, "1\n", "utf8");

      const plainPlan = planCopyControl({ app: "shop", enabled: true, publicKey: PUB_KEY });
      const plainStep = plainPlan.steps[0];
      expect(plainStep).toBeDefined();
      if (!plainStep) return;
      const scripts = copyControlStepScripts(plainStep);

      const ctlLogP = toPosixPath(ctlLog);
      const timerFlagP = toPosixPath(timerActiveFlag);
      writeShim(binDir, "getent", `echo "deploy:x:1000:1000::${toPosixPath(homeDeploy)}:/bin/sh"`);
      writeShim(binDir, "chown", "exit 0");
      writeShim(
        binDir,
        "install",
        [
          "skip=0",
          'for a in "$@"; do',
          '  if [ "$skip" = 1 ]; then skip=0; continue; fi',
          '  case "$a" in -m|-o|-g) skip=1 ;; -*) ;; *) mkdir -p "$a" ;; esac',
          "done",
        ].join("\n"),
      );
      writeShim(binDir, "stat", 'echo "0:0:755"');
      writeShim(
        binDir,
        "systemctl",
        [
          `echo "systemctl:$*" >> "${ctlLogP}"`,
          'case "$1" in',
          `  is-enabled|is-active) [ -f "${timerFlagP}" ] && exit 0 || exit 3 ;;`,
          `  disable) rm -f "${timerFlagP}"; exit 0 ;;`,
          "  *) exit 0 ;;",
          "esac",
        ].join("\n"),
      );

      const rewrite = (script: string) =>
        script
          .replace(
            "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            `PATH='${toPosixPath(binDir)}':/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
          )
          .replaceAll("'/usr/local/sbin'", `'${toPosixPath(join(root, "usr/local/sbin"))}'`)
          .replaceAll("'/usr/local/sbin/opscrew-copy-control'", `'${toPosixPath(ccScript)}'`)
          .replaceAll("'/usr/local/lib/opscrew/copy-self-start.sh'", `'${toPosixPath(ssScript)}'`)
          .replaceAll(
            "'/etc/systemd/system/opscrew-copy-self-start@.service'",
            `'${toPosixPath(ssSvc)}'`,
          )
          .replaceAll(
            "'/etc/systemd/system/opscrew-copy-self-start@.timer'",
            `'${toPosixPath(ssTmr)}'`,
          )
          .replaceAll(
            "'/etc/systemd/system/opscrew-copy-self-start@shop.service.d'",
            `'${toPosixPath(dropInDir)}'`,
          )
          .replaceAll(
            "/etc/systemd/system/opscrew-copy-self-start@*.service.d",
            `${toPosixPath(join(root, "etc/systemd/system"))}/opscrew-copy-self-start@*.service.d`,
          )
          .replaceAll("'/srv/apps/shop/.controllers/gate/out'", `'${toPosixPath(gateOut)}'`)
          .replaceAll(
            "'/srv/apps/shop/.controllers/self-started'",
            `'${toPosixPath(selfStarted)}'`,
          );

      // Write matching authorized_keys so ONLY the leftover self-start files trigger state=change!
      const keyLineMatch = scripts.apply.match(/LINE='([^']+)'/);
      writeFileSync(authKeys, `${keyLineMatch?.[1] ?? ""}\n`, "utf8");

      const checkBefore = spawnSync("sh", ["-s"], {
        input: rewrite(scripts.check),
        encoding: "utf8",
      });
      expect(checkBefore.status, checkBefore.stderr).toBe(0);
      expect(checkBefore.stdout).toContain("state=change");

      const applyRes = spawnSync("sh", ["-s"], {
        input: rewrite(scripts.apply),
        encoding: "utf8",
      });
      expect(applyRes.status, applyRes.stderr).toBe(0);
      expect(existsSync(dropInDir)).toBe(false);
      expect(existsSync(gateOut)).toBe(false);
      expect(existsSync(selfStarted)).toBe(false);
      expect(existsSync(ssScript)).toBe(false);
      expect(existsSync(timerActiveFlag)).toBe(false);

      const verifyRes = spawnSync("sh", ["-s"], {
        input: rewrite(scripts.verify),
        encoding: "utf8",
      });
      expect(verifyRes.status, verifyRes.stderr).toBe(0);

      const checkAfter = spawnSync("sh", ["-s"], {
        input: rewrite(scripts.check),
        encoding: "utf8",
      });
      expect(checkAfter.status, checkAfter.stderr).toBe(0);
      expect(checkAfter.stdout).toContain("state=in-place");
    },
  );
});

describe("feature 112 (T11203): copy-self-start.sh silence bound, every forbidden marker, and concurrent controller return", () => {
  interface SelfStartHarnessOptions {
    nowSec: number;
    lastContactSec: number | null;
    running?: boolean;
    gateClosed?: boolean;
    healthy?: boolean;
    lockHeld?: boolean;
    updateContactDuringLock?: number;
    setupMarkers?: (appDir: string, unlockedDir: string) => void;
    canaryContainer?: boolean;
    canaryRollout?: boolean;
    uptimeSec?: number;
  }

  async function runSelfStart(opts: SelfStartHarnessOptions) {
    const root = await tempDir("opscrew-self-start-");
    const appsDir = join(root, "apps");
    const appDir = join(appsDir, "shop");
    const ctrlDir = join(appDir, ".controllers");
    const gateDir = join(ctrlDir, "gate");
    const unlockedDir = join(root, "unlocked");
    const binDir = join(root, "bin");
    const logFile = join(root, "calls.log");
    const stateRunning = join(root, "running.flag");
    mkdirSync(gateDir, { recursive: true });
    mkdirSync(unlockedDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    writeFileSync(join(appDir, "compose.yaml"), "services:\n  app: {}\n", "utf8");
    writeFileSync(join(appDir, ".env"), `APP_IMAGE=${APP_IMAGE}\n`, "utf8");
    if (opts.lastContactSec !== null) {
      writeFileSync(
        join(appDir, COPY_SELF_START_LAST_CONTACT_REL),
        `${opts.lastContactSec}\n`,
        "utf8",
      );
    }
    if (opts.gateClosed !== false) {
      writeFileSync(join(appDir, COPY_GATE_OUT_REL), "", "utf8");
    }
    if (opts.running === true) {
      writeFileSync(stateRunning, "1", "utf8");
    }
    opts.setupMarkers?.(appDir, unlockedDir);

    const ccScript = join(root, "copy-control.sh");
    writeFileSync(
      ccScript,
      renderCopyControlScript({ gate: true }).replace(
        'APPS_DIR="/srv/apps"',
        `APPS_DIR="${toPosixPath(appsDir)}"`,
      ),
      "utf8",
    );
    chmodSync(ccScript, 0o755);

    const uptimeFile = join(root, "proc-uptime");
    writeFileSync(uptimeFile, `${opts.uptimeSec ?? 3600}.00 7200.00\n`, "utf8");
    const ssScript = join(root, "self-start.sh");
    writeFileSync(ssScript, renderCopySelfStartScript(), "utf8");
    chmodSync(ssScript, 0o755);

    const logP = toPosixPath(logFile);
    const runP = toPosixPath(stateRunning);
    const lcP = toPosixPath(join(appDir, COPY_SELF_START_LAST_CONTACT_REL));

    writeShim(
      binDir,
      "date",
      `case "$*" in *+%s*) echo "${opts.nowSec}" ;; *) echo "2026-12-27T12:10:00Z" ;; esac`,
    );
    writeShim(binDir, "sleep", `echo "sleep:$1" >> "${logP}"`);
    writeShim(
      binDir,
      "flock",
      opts.lockHeld === true
        ? "exit 1"
        : opts.updateContactDuringLock !== undefined
          ? `printf '%s\\n' "${opts.updateContactDuringLock}" > "${lcP}"\nexit 0`
          : "exit 0",
    );
    writeShim(
      binDir,
      "curl",
      opts.healthy === false
        ? `echo "curl:fail:$*" >> "${logP}"\nexit 1`
        : `echo "curl:ok:$*" >> "${logP}"\nexit 0`,
    );
    writeShim(
      binDir,
      "docker",
      [
        `echo "docker:$*" >> "${logP}"`,
        'case "$*" in',
        `  *"service=canary"*) ${opts.canaryContainer === true ? 'echo "canary-1"' : "true"} ;;`,
        '  *"service=app-proxy"*) echo "proxy-1" ;;',
        `  *"kamal-proxy list --json"*) echo '${opts.canaryRollout === true ? '{"shop":{"targets":["app-1"],"rollout":{"enabled":true,"targets":["canary-1"]}}}' : '{"opscrew-balancer-check":{"targets":["127.0.0.1:8081"],"rollout":{"enabled":false,"targets":[]}},"shop":{"targets":["app-1"],"rollout":{"enabled":false,"targets":[]}},"shop-admin-stats":{"targets":["stats:3000"],"rollout":{"enabled":false,"targets":[]}}}'}' ;;`,
        `  *"ps -q app"*) if [ -f "${runP}" ]; then echo "app-1"; fi ;;`,
        `  *"inspect --format"*) if [ -f "${runP}" ]; then echo "true"; else echo "false"; fi ;;`,
        '  *"image inspect"*) exit 0 ;;',
        `  *"up -d"*) : > "${runP}"; exit 0 ;;`,
        "  *) exit 0 ;;",
        "esac",
      ].join("\n"),
    );

    const res = spawnSync("sh", [toPosixPath(ssScript)], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${toPosixPath(binDir)}:${process.env.PATH ?? ""}`,
        OPSCREW_APP: "shop",
        OPSCREW_APPS_DIR: toPosixPath(appsDir),
        OPSCREW_COPY_CONTROL_BIN: toPosixPath(ccScript),
        OPSCREW_SELF_START_PROXY_ADDR: "10.99.0.12",
        OPSCREW_SELF_START_PROXY_PORT: "18090",
        OPSCREW_SELF_START_HEALTH_PATH: "/healthz",
        OPSCREW_SELF_START_PRIMARY_HOST: "shop.example.com",
        OPSCREW_SELF_START_UPTIME_FILE: toPosixPath(uptimeFile),
        OPSCREW_UNLOCKED_DIR: toPosixPath(unlockedDir),
      },
    });

    const calls = existsSync(logFile)
      ? readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean)
      : [];
    return {
      res,
      calls,
      started: existsSync(stateRunning),
      gateOpen: !existsSync(join(appDir, COPY_GATE_OUT_REL)),
      selfStartedFile: existsSync(join(appDir, COPY_SELF_START_MARKER_REL))
        ? readFileSync(join(appDir, COPY_SELF_START_MARKER_REL), "utf8").trim()
        : undefined,
      selfStartLog: existsSync(join(appDir, COPY_SELF_START_LOG_REL))
        ? readFileSync(join(appDir, COPY_SELF_START_LOG_REL), "utf8").trim()
        : undefined,
      appDir,
      ccScript,
      binDir,
    };
  }

  it.skipIf(!SH_AVAILABLE)(
    "does nothing before 10 minutes (599s) and starts + opens gate at 10 minutes (600s) via copy-control (FR-11204, D4, SC-11201)",
    async () => {
      const tooEarly = await runSelfStart({ nowSec: 1_700_000_599, lastContactSec: 1_700_000_000 });
      expect(tooEarly.res.status, tooEarly.res.stderr).toBe(0);
      expect(tooEarly.started).toBe(false);
      expect(tooEarly.gateOpen).toBe(false);
      expect(tooEarly.selfStartedFile).toBeUndefined();

      const atTenMin = await runSelfStart({ nowSec: 1_700_000_600, lastContactSec: 1_700_000_000 });
      expect(atTenMin.res.status, atTenMin.res.stderr).toBe(0);
      expect(atTenMin.started).toBe(true);
      expect(atTenMin.gateOpen).toBe(true);
      expect(atTenMin.selfStartedFile).toBe("1700000600");
      expect(atTenMin.selfStartLog).toContain('"action":"self-start"');
      expect(atTenMin.selfStartLog).toContain('"silentSeconds":600');
      expect(
        atTenMin.calls.some(
          (c) => c.startsWith("curl:ok:") && c.includes("http://10.99.0.12:18090/healthz"),
        ),
      ).toBe(true);

      // L3: after a reboot (uptime < 600s), an old last-contact MUST NOT trigger self-start.
      const justBooted = await runSelfStart({
        nowSec: 1_700_002_000,
        lastContactSec: 1_700_000_000,
        uptimeSec: 120,
      });
      expect(justBooted.res.status, justBooted.res.stderr).toBe(0);
      expect(justBooted.started).toBe(false);
      expect(justBooted.gateOpen).toBe(false);

      // Once uptime reaches 600s, self-start proceeds normally.
      const bootedEnough = await runSelfStart({
        nowSec: 1_700_002_000,
        lastContactSec: 1_700_000_000,
        uptimeSec: 600,
      });
      expect(bootedEnough.res.status, bootedEnough.res.stderr).toBe(0);
      expect(bootedEnough.started).toBe(true);
      expect(bootedEnough.gateOpen).toBe(true);

      // Never opens gate if health check fails.
      const unhealthy = await runSelfStart({
        nowSec: 1_700_000_600,
        lastContactSec: 1_700_000_000,
        healthy: false,
      });
      expect(unhealthy.res.status).toBe(1);
      expect(unhealthy.gateOpen).toBe(false);
      expect(unhealthy.selfStartedFile).toBeUndefined();

      // Never stops an already running copy with open gate.
      const alreadyUp = await runSelfStart({
        nowSec: 1_700_000_700,
        lastContactSec: 1_700_000_000,
        running: true,
        gateClosed: false,
      });
      expect(alreadyUp.res.status).toBe(0);
      expect(alreadyUp.started).toBe(true);
      expect(alreadyUp.gateOpen).toBe(true);
      expect(alreadyUp.calls.some((c) => c.includes("stop"))).toBe(false);
    },
  );

  // T11203 Accept: one test for EACH marker that forbids a self-start.
  const FORBIDDEN_MARKERS: Array<{
    name: string;
    opts: Partial<SelfStartHarnessOptions>;
  }> = [
    {
      name: "hold (.snapshots/.held)",
      opts: {
        setupMarkers: (appDir) => {
          mkdirSync(join(appDir, ".snapshots"), { recursive: true });
          writeFileSync(join(appDir, ".snapshots/.held"), "rotation abc\n", "utf8");
        },
      },
    },
    {
      name: "move (.move.waiting)",
      opts: {
        setupMarkers: (appDir) => {
          writeFileSync(join(appDir, ".move.waiting"), "waiting\n", "utf8");
        },
      },
    },
    {
      name: "beside (.move.beside)",
      opts: {
        setupMarkers: (appDir) => {
          writeFileSync(join(appDir, ".move.beside"), "1\n", "utf8");
        },
      },
    },
    {
      name: "stopped (.stopped)",
      opts: {
        setupMarkers: (appDir) => {
          writeFileSync(join(appDir, ".stopped"), "stopped\n", "utf8");
        },
      },
    },
    {
      name: "closed (.maintenance)",
      opts: {
        setupMarkers: (appDir) => {
          writeFileSync(join(appDir, ".maintenance"), "closed\n", "utf8");
        },
      },
    },
    {
      name: "locked (.crypt without unlocked marker)",
      opts: {
        setupMarkers: (appDir) => {
          mkdirSync(join(appDir, ".crypt"), { recursive: true });
        },
      },
    },
    {
      name: "paused (.controllers/paused)",
      opts: {
        setupMarkers: (appDir) => {
          writeFileSync(join(appDir, ".controllers/paused"), "{}\n", "utf8");
        },
      },
    },
    {
      name: "canary (running canary container)",
      opts: { canaryContainer: true },
    },
    {
      name: "canary (active kamal-proxy rollout)",
      opts: { canaryRollout: true },
    },
  ];

  for (const marker of FORBIDDEN_MARKERS) {
    it.skipIf(!SH_AVAILABLE)(`forbids self-start while ${marker.name} is active`, async () => {
      const out = await runSelfStart({
        nowSec: 1_700_000_700,
        lastContactSec: 1_700_000_000,
        ...marker.opts,
      });
      expect(out.res.status, out.res.stderr).toBe(0);
      expect(out.started).toBe(false);
      expect(out.gateOpen).toBe(false);
      expect(out.selfStartedFile).toBeUndefined();
    });
  }

  it.skipIf(!SH_AVAILABLE)(
    "coordinates safely when the autoscaler program comes back while a copy is starting",
    async () => {
      // 1. If the autoscaler's status updated last-contact just before self-start got the lock,
      //    self-start re-checks under the lock and aborts cleanly without starting.
      const racedWithStatus = await runSelfStart({
        nowSec: 1_700_000_700,
        lastContactSec: 1_700_000_000,
        updateContactDuringLock: 1_700_000_695,
      });
      expect(racedWithStatus.res.status).toBe(0);
      expect(racedWithStatus.started).toBe(false);
      expect(racedWithStatus.gateOpen).toBe(false);

      // 2. While self-start holds .start.lock mid-start, an SSH call from the returning autoscaler
      //    (SSH_CONNECTION set, flock fails because lock is held) receives exit 75 (busy) and
      //    cannot bypass the lock even if OPSCREW_COPY_CONTROL_LOCKED were somehow present.
      const lockBusy = await runSelfStart({
        nowSec: 1_700_000_700,
        lastContactSec: 1_700_000_000,
        lockHeld: true,
      });
      expect(lockBusy.res.status).toBe(0);
      expect(lockBusy.started).toBe(false);

      const sshReturn = spawnSync("sh", [toPosixPath(lockBusy.ccScript), "shop"], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${toPosixPath(lockBusy.binDir)}:${process.env.PATH ?? ""}`,
          SSH_CONNECTION: "10.99.0.1 40000 10.99.0.12 22",
          SSH_ORIGINAL_COMMAND: `start ${APP_IMAGE}`,
          OPSCREW_COPY_CONTROL_LOCKED: "1",
        },
      });
      expect(sshReturn.status).toBe(COPY_CONTROL_BUSY_EXIT);
      expect(sshReturn.stdout).toContain('"action":"busy"');
    },
  );
});

describe("feature 112 (T11203): autoscale.sh behind a provider load balancer (in, out, D3 drain wait, FR-11205 recovery)", () => {
  interface ProviderAutoscaleRunOptions {
    desired?: DesiredWebAutoscale;
    nowSec: number;
    appCpu: number;
    copyRunning: boolean;
    copyGate: "open" | "closed";
    copySelfStartedAt?: number | null;
    copyCpu?: number;
    activeCopiesFile?: string;
    priorStateJson?: string;
    copyHealthy?: boolean;
    copyActionExit?: number;
    lockBusy?: boolean;
    setupAppMarkers?: (appDir: string) => void;
    unreachableAddresses?: readonly string[];
  }

  async function runProviderAutoscale(opts: ProviderAutoscaleRunOptions) {
    const desired = opts.desired ?? PROVIDER_LB_DESIRED;
    const root = await tempDir("opscrew-as-plb-");
    const appsDir = join(root, "apps");
    const appDir = join(appsDir, "shop");
    const ctrlDir = join(appDir, ".controllers");
    const binDir = join(root, "bin");
    const logFile = join(root, "events.log");
    mkdirSync(ctrlDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    writeFileSync(join(appDir, "compose.yaml"), "services:\n  app: {}\n", "utf8");
    writeFileSync(join(appDir, ".env"), `APP_IMAGE=${APP_IMAGE}\n`, "utf8");
    writeFileSync(join(appDir, COPY_CONTROL_PRIVATE_KEY_REL), "dummy-key\n", "utf8");
    writeFileSync(join(appDir, COPY_CONTROL_KNOWN_HOSTS_REL), KNOWN_HOSTS, "utf8");

    const recipeText = autoscaleRecipeText("shop", desired);
    const recipeSha = sha256Hex(recipeText);
    writeFileSync(join(ctrlDir, "autoscale.json"), recipeText, "utf8");
    if (opts.activeCopiesFile !== undefined) {
      writeFileSync(join(ctrlDir, "active-copies"), opts.activeCopiesFile, "utf8");
    }
    if (opts.priorStateJson !== undefined) {
      writeFileSync(join(ctrlDir, "autoscale.state.json"), opts.priorStateJson, "utf8");
    }
    opts.setupAppMarkers?.(appDir);

    const bundlePath = join(root, "controller-decision.mjs");
    writeFileSync(bundlePath, CONTROLLER_DECISION_SCRIPT, "utf8");
    const scriptPath = join(root, "autoscale.sh");
    writeFileSync(scriptPath, renderAutoscaleScript({ providerLb: true }), "utf8");
    chmodSync(scriptPath, 0o755);

    const logP = toPosixPath(logFile);
    const bundleP = toPosixPath(bundlePath);
    const statusJson = JSON.stringify({
      app: "shop",
      running: opts.copyRunning,
      status: opts.copyRunning ? "running" : "exited",
      restarts: 0,
      gate: opts.copyGate,
      selfStartedAt: opts.copySelfStartedAt ?? null,
    });
    const statsJson = JSON.stringify({
      app: "shop",
      running: opts.copyRunning,
      cpuPercent: opts.copyCpu ?? opts.appCpu,
      memoryPercent: 20,
    });

    writeShim(
      binDir,
      "date",
      [
        'case "$*" in',
        `  "-u +%Y-%m-%dT%H:%M:%SZ %s") echo "2026-12-27T12:15:00Z ${opts.nowSec}" ;;`,
        `  *+%s*) echo "${opts.nowSec}" ;;`,
        '  *) echo "2026-12-27T12:15:00Z" ;;',
        "esac",
      ].join("\n"),
    );
    writeShim(
      binDir,
      "timeout",
      ['t="$1"; shift', `echo "timeout:$t" >> "${logP}"`, 'exec "$@"'].join("\n"),
    );
    writeShim(binDir, "flock", opts.lockBusy === true ? "exit 1" : "exit 0");
    writeShim(binDir, "sleep", `echo "sleep:$1" >> "${logP}"`);
    writeShim(
      binDir,
      "curl",
      opts.copyHealthy === false
        ? `echo "curl:fail:$*" >> "${logP}"\nexit 1`
        : `echo "curl:ok:$*" >> "${logP}"\nexit 0`,
    );
    const unreachCheck =
      opts.unreachableAddresses && opts.unreachableAddresses.length > 0
        ? `case "$target" in ${opts.unreachableAddresses.map((a) => `deploy@${a}`).join("|")}) echo "ssh:$target:$cmd:unreachable" >> "${logP}"; exit 255 ;; esac`
        : "";
    writeShim(
      binDir,
      "ssh",
      [
        'target=""',
        'cmd=""',
        'for a in "$@"; do case "$a" in deploy@*) target="$a" ;; esac; cmd="$a"; done',
        unreachCheck,
        `echo "ssh:$cmd" >> "${logP}"`,
        `echo "ssh-host:$target:$cmd" >> "${logP}"`,
        'case "$cmd" in',
        `  status) echo '${statusJson}'; exit 0 ;;`,
        `  stats) echo '${statsJson}'; exit 0 ;;`,
        `  "start "* | stop | gate-open | gate-close) exit ${opts.copyActionExit ?? 0} ;;`,
        "  *) exit 2 ;;",
        "esac",
      ].join("\n"),
    );
    writeShim(
      binDir,
      "docker",
      [
        'case "$*" in',
        '  *"service=canary"*) true ;;',
        '  *"service=app-proxy"*) echo "proxy-1" ;;',
        '  *"kamal-proxy list --json"*) echo \'{"shop":{"targets":["app-1"],"rollout":{"enabled":false,"targets":[]}}}\' ;;',
        '  *"ps -q app"*) echo "app-1" ;;',
        `  *"stats --no-stream"*) echo "${opts.appCpu}% 20%" ;;`,
        `  *"run --rm -i"*) node "${bundleP}" ;;`,
        "  *) exit 0 ;;",
        "esac",
      ].join("\n"),
    );

    const res = spawnSync("sh", [toPosixPath(scriptPath)], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${toPosixPath(binDir)}:${process.env.PATH ?? ""}`,
        OPSCREW_APP: "shop",
        OPSCREW_APPS_DIR: toPosixPath(appsDir),
        OPSCREW_DECISION_BUNDLE: bundleP,
        OPSCREW_RECIPE_SHA256: recipeSha,
        OPSCREW_BUNDLE_SHA256: CONTROLLER_DECISION_SHA256,
        OPSCREW_COPY_KEY_SHA256: COPY_KEY_SHA,
        OPSCREW_NODE_IMAGE: NODE_IMAGE,
        INVOCATION_ID: "inv-provider-lb-1",
      },
    });

    const events = existsSync(logFile)
      ? readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean)
      : [];
    const actionsLog = existsSync(join(ctrlDir, "actions.log"))
      ? readFileSync(join(ctrlDir, "actions.log"), "utf8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>)
      : [];
    const state = existsSync(join(ctrlDir, "autoscale.state.json"))
      ? (JSON.parse(readFileSync(join(ctrlDir, "autoscale.state.json"), "utf8")) as Record<
          string,
          unknown
        >)
      : undefined;
    const activeCopies = existsSync(join(ctrlDir, "active-copies"))
      ? readFileSync(join(ctrlDir, "active-copies"), "utf8").trim()
      : undefined;

    return { res, events, actionsLog, state, activeCopies };
  }

  it.skipIf(!SH_AVAILABLE)(
    "scales out in exact order: start -> health check -> gate-open, never touching edge upstreams (FR-11203)",
    async () => {
      const out = await runProviderAutoscale({
        nowSec: 1_700_000_000,
        appCpu: 85,
        copyRunning: false,
        copyGate: "closed",
        activeCopiesFile: "",
      });
      expect(out.res.status, out.res.stderr).toBe(0);
      const startIdx = out.events.findIndex((e) => e.startsWith(`ssh:start ${APP_IMAGE}`));
      const healthIdx = out.events.findIndex((e) => e.startsWith("curl:ok:"));
      const openIdx = out.events.indexOf("ssh:gate-open");
      expect(startIdx).toBeGreaterThan(-1);
      expect(healthIdx).toBeGreaterThan(startIdx);
      expect(openIdx).toBeGreaterThan(healthIdx);
      expect(out.activeCopies).toBe("web-2");
      expect(out.actionsLog.some((a) => a.action === "scale-out")).toBe(true);
    },
  );

  it.skipIf(!SH_AVAILABLE)(
    "scales in in exact D3 order: gate-close -> wait (interval * retries + drainSeconds) -> stop (FR-11203, D3)",
    async () => {
      const out = await runProviderAutoscale({
        nowSec: 1_700_000_000,
        appCpu: 10,
        copyRunning: true,
        copyGate: "open",
        copyCpu: 10,
        activeCopiesFile: "web-2\n",
      });
      expect(out.res.status, out.res.stderr).toBe(0);
      const closeIdx = out.events.indexOf("ssh:gate-close");
      // D3 + B1: healthCheckIntervalSeconds (15) * healthCheckRetries (3) + drainSeconds (30) = 75s
      // (chunked in <=60s steps so touch_all_copies refreshes last-contact during long drains).
      const stopIdx = out.events.indexOf("ssh:stop");
      expect(closeIdx).toBeGreaterThan(-1);
      expect(stopIdx).toBeGreaterThan(closeIdx);
      const drainSlice = out.events.slice(closeIdx + 1, stopIdx);
      const totalSlept = drainSlice
        .filter((e) => e.startsWith("sleep:"))
        .reduce((sum, e) => sum + Number(e.slice("sleep:".length)), 0);
      expect(totalSlept).toBe(75);
      expect(drainSlice).toContain("ssh:status");
      expect(out.activeCopies).toBe("");
      expect(out.actionsLog.some((a) => a.action === "scale-in")).toBe(true);
    },
  );

  it.skipIf(!SH_AVAILABLE)(
    "refreshes every copy's contact even when app is held, paused, or locked (B1)",
    async () => {
      for (const scenario of [
        {
          label: "held",
          setupAppMarkers: (appDir: string) => {
            mkdirSync(join(appDir, ".snapshots"), { recursive: true });
            writeFileSync(join(appDir, ".snapshots/.held"), "restore\n", "utf8");
          },
        },
        {
          label: "paused",
          setupAppMarkers: (appDir: string) => {
            writeFileSync(join(appDir, ".controllers/paused"), "paused\n", "utf8");
          },
        },
        {
          label: "busy-lock",
          lockBusy: true,
        },
      ]) {
        const res = await runProviderAutoscale({
          nowSec: 1_700_000_000,
          appCpu: 90,
          copyRunning: false,
          copyGate: "closed",
          activeCopiesFile: "",
          lockBusy: scenario.lockBusy,
          setupAppMarkers: scenario.setupAppMarkers,
        });
        expect(res.res.status, `${scenario.label}: ${res.res.stderr}`).toBe(0);
        expect(res.events, scenario.label).toContain("ssh-host:deploy@10.99.0.12:status");
        expect(res.events.some((e) => e.startsWith("ssh:start "))).toBe(false);
      }
    },
  );

  it.skipIf(!SH_AVAILABLE)(
    "enforces copy_ssh timeout 20 and still refreshes later copies when an earlier sibling is unreachable (B1, L10)",
    async () => {
      const lbScriptText = renderAutoscaleScript({ providerLb: true });
      // Run on its own: a question is cut off after 20 seconds, a start or a stop never is.
      const copySsh = /^copy_ssh\(\) \{\n[\s\S]*?\n\}$/m.exec(lbScriptText)?.[0] ?? "";
      const limited = (command: string) =>
        spawnSync(
          "sh",
          [
            "-c",
            `timeout() { echo "limit $1"; }\nssh() { echo "no limit"; }\n${copySsh}\ncopy_ssh 10.99.0.12 22 "$1"`,
            "sh",
            command,
          ],
          { encoding: "utf8", env: { ...process.env, COPY_KEY: "key", KNOWN_HOSTS: "hosts" } },
        ).stdout.trim();
      for (const command of ["status", "stats"]) expect(limited(command)).toBe("limit 20");
      for (const command of ["start ghcr.io/acme/shop:1", "stop", "gate-open", "gate-close"]) {
        expect(limited(command)).toBe("no limit");
      }
      const twoCopyDesired: DesiredWebAutoscale = {
        ...PROVIDER_LB_DESIRED,
        statelessCopies: ["web-2", "web-3"],
        maxCopies: 3,
        copies: [
          { name: "web-2", address: "10.99.0.12", sshPort: 22, hostKey: HOST_KEY },
          { name: "web-3", address: "10.99.0.13", sshPort: 22, hostKey: HOST_KEY },
        ],
      };
      const withOneDown = await runProviderAutoscale({
        desired: twoCopyDesired,
        nowSec: 1_700_000_000,
        appCpu: 50,
        copyRunning: false,
        copyGate: "closed",
        activeCopiesFile: "",
        unreachableAddresses: ["10.99.0.12"],
      });
      expect(withOneDown.res.status, withOneDown.res.stderr).toBe(0);
      expect(withOneDown.events).toContain("timeout:20");
      expect(withOneDown.events).toContain("ssh-host:deploy@10.99.0.13:status");
    },
  );

  it.skipIf(!SH_AVAILABLE)(
    "refreshes copy contact every 60s during a 10+ minute drain without starting anything (B1)",
    async () => {
      const longDrain = await runProviderAutoscale({
        desired: { ...PROVIDER_LB_DESIRED, drainSeconds: 600 },
        nowSec: 1_700_000_000,
        appCpu: 10,
        copyRunning: true,
        copyGate: "open",
        copyCpu: 10,
        activeCopiesFile: "web-2\n",
      });
      expect(longDrain.res.status, longDrain.res.stderr).toBe(0);
      const closeIdx = longDrain.events.indexOf("ssh:gate-close");
      const stopIdx = longDrain.events.indexOf("ssh:stop");
      const drainEvents = longDrain.events.slice(closeIdx + 1, stopIdx);
      const statusTouches = drainEvents.filter((e) => e === "ssh:status").length;
      expect(statusTouches).toBeGreaterThanOrEqual(10);
      expect(longDrain.events.some((e) => e.startsWith("ssh:start "))).toBe(false);
    },
  );

  it.skipIf(!SH_AVAILABLE)(
    "adopts a self-started copy on recovery, logs its selfStartedAt once, honors cooldown, and prunes selfStartSeen (FR-11204, FR-11205, N1, N2)",
    async () => {
      const out = await runProviderAutoscale({
        nowSec: 1_700_001_000,
        appCpu: 10,
        copyRunning: true,
        copyGate: "open",
        copySelfStartedAt: 1_700_000_600,
        copyCpu: 10,
        activeCopiesFile: "",
      });
      expect(out.res.status, out.res.stderr).toBe(0);
      expect(out.activeCopies).toBe("web-2");
      expect(out.events.some((e) => e === "ssh:gate-close" || e === "ssh:stop")).toBe(false);
      const selfStartLogs = out.actionsLog.filter((a) => a.action === "self-start");
      expect(selfStartLogs).toHaveLength(1);
      // N1: records the copy's own selfStartedAt epoch, distinct from controller recovery time.
      expect(selfStartLogs[0]?.selfStartedAt).toBe(1_700_000_600);
      expect(out.state?.lastScaleAtMs).toBe(1_700_001_000_000);
      expect(out.state?.selfStartSeen).toBe("web-2:1700000600");

      // Second run right after: does NOT duplicate the self-start log entry and still stays in cooldown.
      const second = await runProviderAutoscale({
        nowSec: 1_700_001_060,
        appCpu: 10,
        copyRunning: true,
        copyGate: "open",
        copySelfStartedAt: 1_700_000_600,
        copyCpu: 10,
        activeCopiesFile: "web-2\n",
        priorStateJson: JSON.stringify(out.state),
      });
      expect(second.res.status, second.res.stderr).toBe(0);
      expect(second.events.some((e) => e === "ssh:gate-close" || e === "ssh:stop")).toBe(false);
      expect(second.actionsLog.filter((a) => a.action === "self-start")).toHaveLength(0);

      // N2: once the copy no longer reports selfStartedAt, selfStartSeen is pruned from state.
      const pruned = await runProviderAutoscale({
        nowSec: 1_700_001_120,
        appCpu: 50,
        copyRunning: true,
        copyGate: "open",
        copySelfStartedAt: null,
        copyCpu: 50,
        activeCopiesFile: "web-2\n",
        priorStateJson: JSON.stringify(second.state),
      });
      expect(pruned.res.status, pruned.res.stderr).toBe(0);
      expect(pruned.state?.selfStartSeen).toBeUndefined();
    },
  );

  it("keeps the other recipes' scripts as they are, byte for byte, and includes gate-open in provider LB removal (SC-11203, B4)", () => {
    expect(renderAutoscaleScript()).toContain(
      `# opscrew-autoscale version ${AUTOSCALE_SCRIPT_VERSION}`,
    );
    expect(renderAutoscaleScript()).not.toContain("gate-open");
    // A script whose text changes gets a new version too, past the newest one released: an older
    // OpsCrew never puts its own text back over it.
    expect({
      web: sha256Hex(renderAutoscaleScript()),
      workers: sha256Hex(renderAutoscaleScript({ workers: true })),
      pool: sha256Hex(renderAutoscaleScript({ pool: true })),
      versions: [
        AUTOSCALE_SCRIPT_VERSION,
        AUTOSCALE_WORKERS_SCRIPT_VERSION,
        AUTOSCALE_POOL_SCRIPT_VERSION,
        AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION,
      ],
    }).toEqual({
      web: "39e8f76625552d778e68ca48df80119f0d8dd61d2af443c7fc7d93022120db7f",
      workers: "af1f9c220da03cb437dd88fde7f42d543359e27205eef3d84e0eb4211fc61e0c",
      pool: "5c870e38902526a663e24817402c61ff8015eef3ae11cdeb195b5fc07990b4e1",
      versions: [21, 22, 23, 24],
    });
    expect(renderAutoscaleScript({ providerLb: true })).toContain(
      `# opscrew-autoscale version ${AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION}`,
    );

    const plan = planAutoscale({ app: "shop", desired: PROVIDER_LB_DESIRED });
    expect(plan.steps[0]?.params).toMatchObject({
      loadBalancerKind: "provider",
      healthCheckRetries: 3,
      scriptVersion: AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION,
      scriptSha256: autoscaleFileHashes({ providerLb: true }).script,
    });

    const removePlan = planAutoscale({
      app: "shop",
      remove: true,
      facts: {
        version: AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION,
        script: null,
        bundle: null,
        service: null,
        timer: null,
        instances: [
          {
            app: "shop",
            dropIn: null,
            timerDropIn: null,
            recipe: null,
            timer: { enabled: true, active: true },
          },
        ],
      },
    });
    const removeStep = removePlan.steps[0];
    expect(removeStep).toBeDefined();
    if (!removeStep) return;
    const removeScripts = autoscaleStepScripts(removeStep);
    expect(removeScripts.apply).toContain("gate-open");
  });
});
