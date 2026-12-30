// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * Feature 115 (T11502): multi-server crash-loop rollback controller tests covering FR-11501 to
 * FR-11509 and SC-11501 to SC-11504 using real POSIX `sh` and the real `controller-decision.mjs`
 * bundle.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONTROLLER_DECISION_SCRIPT, CONTROLLER_DECISION_SHA256 } from "@opscrew/controllers";
import { sha256Hex } from "@opscrew/core";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { SH_AVAILABLE } from "./__fixtures__/helpers";
import {
  CRASH_LOOP_CREDENTIAL_DISCLOSURE,
  CRASH_LOOP_KNOWN_HOSTS_REL,
  CRASH_LOOP_MULTI_SCRIPT_VERSION,
  CRASH_LOOP_SCRIPT_VERSION,
  crashLoopCredentialDisclosure,
  crashLoopFileHashes,
  crashLoopRecipeText,
  crashLoopServiceDropInText,
  crashLoopStepScripts,
  planCrashLoop,
  renderCrashLoopScript,
} from "./crash-loop";
import { hostPlanHash } from "./hash";
import type { DesiredCrashLoop } from "./types";

const NODE_IMAGE = `node:24-alpine@sha256:${"1".repeat(64)}`;
const COPY_KEY_SHA = "e".repeat(64);
const CURR = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const PREV = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
const OTHER = `ghcr.io/acme/shop@sha256:${"9".repeat(64)}`;
const MIG_A = "c".repeat(64);
const MIG_B = "d".repeat(64);

function expectedSettingsHash(appEnv: string): string {
  return sha256Hex(`app.env:${sha256Hex(appEnv)}\n`);
}

function toPosixPath(p: string): string {
  const normalized = p.replaceAll("\\", "/");
  return /^[A-Za-z]:\//.test(normalized)
    ? `/${normalized[0]?.toLowerCase()}${normalized.slice(2)}`
    : normalized;
}

function writeShim(binDir: string, name: string, body: string): void {
  const file = join(binDir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(file, 0o755);
}

interface CopyFixtureState {
  name: string;
  address: string;
  sshPort?: number;
  role: "web" | "worker";
  reachable?: boolean;
  running?: boolean;
  restarts?: number;
  gate?: "open" | "closed";
  currentDigest?: string | null;
  runningDigest?: string | null;
  previousDigest?: string | null;
  previousImagePresent?: boolean;
  settingsUnchanged?: boolean | null;
  hasStartScript?: boolean;
  busy?: boolean;
  gateCloseFails?: boolean;
  rollbackFails?: boolean;
  rollbackLeavesUnhealthy?: boolean;
  /** Simulate SIGKILL of crash-loop.sh right when this copy receives rollback. */
  killControllerOnRollback?: boolean;
}

interface MultiFixtureOptions {
  loadBalancerKind?: "edge" | "provider";
  copies?: CopyFixtureState[];
  appRestarts?: number;
  appRunning?: boolean;
  appMig?: string | null;
  prevMig?: string | null;
  appEnvContent?: string;
  relSettingsHash?: string | null;
  prevRelSettingsHash?: string | null;
  activeCopiesFile?: string[] | null;
  appStartFails?: boolean;
  /** The `start.sh upstreams` call from which on it exits 1 (1: every call). */
  upstreamsFailFrom?: number;
  killControllerOnAppStart?: boolean;
  state?: Record<string, unknown> | null;
  nowSec?: number;
}

const DEFAULT_COPIES: CopyFixtureState[] = [
  { name: "web-2", address: "10.200.4.2", role: "web", restarts: 4, running: true },
  { name: "web-3", address: "10.200.4.3", role: "web", restarts: 0, running: true },
  { name: "worker-1", address: "10.200.4.4", role: "worker", restarts: 0, running: false },
];

async function runMultiFixture(opts: MultiFixtureOptions = {}) {
  const root = await tempDir("opscrew-cl-multi-");
  const binDir = join(root, "bin");
  const appsDir = join(root, "apps");
  const appDir = join(appsDir, "shop");
  const ctrlDir = join(appDir, ".controllers");
  const copiesDir = join(root, "copies");
  const bundlePath = join(root, "controller-decision.mjs");
  const scriptPath = join(root, "crash-loop.sh");
  const eventLog = join(root, "events.log");

  mkdirSync(binDir, { recursive: true });
  mkdirSync(ctrlDir, { recursive: true });
  mkdirSync(copiesDir, { recursive: true });

  const copies = opts.copies ?? DEFAULT_COPIES;
  const lbKind = opts.loadBalancerKind ?? "edge";
  const desired: DesiredCrashLoop = {
    environment: "prod",
    server: "app",
    restartThreshold: 3,
    observationWindowSeconds: 300,
    previousReleaseSource: "recorded-digest",
    timerIntervalSec: 30,
    nodeImage: NODE_IMAGE,
    copies: copies.map((c) => ({
      name: c.name,
      address: c.address,
      sshPort: c.sshPort ?? 22,
      role: c.role,
      hostKey: `${c.address} ssh-ed25519 AAAA`,
    })),
    loadBalancerKind: lbKind,
    copyKeySha256: COPY_KEY_SHA,
    drainSeconds: 0,
    healthCheckIntervalSeconds: 5,
    healthCheckRetries: 1,
    healthCheckPath: "/health",
  };

  const scriptText = renderCrashLoopScript({ multiServer: true });
  const recipeText = crashLoopRecipeText("shop", desired);
  const expectedRecipeSha = sha256Hex(recipeText);
  const expectedBundleSha = CONTROLLER_DECISION_SHA256;

  writeFileSync(scriptPath, scriptText, "utf8");
  chmodSync(scriptPath, 0o755);
  writeFileSync(bundlePath, CONTROLLER_DECISION_SCRIPT, "utf8");
  writeFileSync(join(ctrlDir, "crash-loop.json"), recipeText, "utf8");
  writeFileSync(join(ctrlDir, "copy-control.key"), "fake-key\n", "utf8");
  writeFileSync(
    join(appDir, CRASH_LOOP_KNOWN_HOSTS_REL),
    copies.map((c) => `${c.address} ssh-ed25519 AAAA`).join("\n") + "\n",
    "utf8",
  );

  const nowSec = opts.nowSec ?? 1_760_000_120;
  const nowIso = "2026-10-12T10:02:00Z";
  const appEnv = opts.appEnvContent ?? "APP_SECRET=never-print-this\n";
  const settingsHash = expectedSettingsHash(appEnv);
  writeFileSync(join(appDir, "app.env"), appEnv, "utf8");
  writeFileSync(join(appDir, ".env"), `APP_IMAGE=${CURR}\n`, "utf8");
  writeFileSync(join(appDir, ".env.previous"), `APP_IMAGE=${PREV}\n`, "utf8");

  const relHash = opts.relSettingsHash === undefined ? settingsHash : opts.relSettingsHash;
  const prevHash = opts.prevRelSettingsHash === undefined ? settingsHash : opts.prevRelSettingsHash;
  writeFileSync(
    join(appDir, ".release"),
    `${JSON.stringify({
      digest: CURR,
      finishedAt: "2026-10-12T10:01:00Z",
      finishedAtMs: (nowSec - 60) * 1000,
      outcome: "finished",
      releaseCommandRan: false,
      migrationRecord: opts.appMig === undefined ? MIG_A : opts.appMig,
      ...(relHash === null ? {} : { settingsHash: relHash }),
    })}\n`,
    "utf8",
  );
  writeFileSync(
    join(appDir, ".release.previous"),
    `${JSON.stringify({
      digest: PREV,
      finishedAt: "2026-10-12T09:00:00Z",
      finishedAtMs: (nowSec - 3600) * 1000,
      outcome: "finished",
      releaseCommandRan: false,
      migrationRecord: opts.prevMig === undefined ? MIG_A : opts.prevMig,
      ...(prevHash === null ? {} : { settingsHash: prevHash }),
    })}\n`,
    "utf8",
  );

  if (opts.activeCopiesFile !== undefined && opts.activeCopiesFile !== null) {
    writeFileSync(join(ctrlDir, "active-copies"), `${opts.activeCopiesFile.join("\n")}\n`, "utf8");
  }
  if (opts.state !== undefined && opts.state !== null) {
    writeFileSync(
      join(ctrlDir, "crash-loop.state.json"),
      `${JSON.stringify(opts.state)}\n`,
      "utf8",
    );
  }

  // Persist per-copy state files read/mutated by fake ssh shim.
  for (const c of copies) {
    const cDir = join(copiesDir, c.address);
    mkdirSync(cDir, { recursive: true });
    writeFileSync(
      join(cDir, "state.json"),
      JSON.stringify({
        name: c.name,
        reachable: c.reachable ?? true,
        running: c.running ?? c.role === "web",
        restarts: c.restarts ?? 0,
        gate: c.gate ?? "open",
        currentDigest: c.currentDigest === undefined ? CURR : c.currentDigest,
        runningDigest: c.runningDigest === undefined ? CURR : c.runningDigest,
        previousDigest: c.previousDigest === undefined ? PREV : c.previousDigest,
        previousImagePresent: c.previousImagePresent ?? true,
        settingsUnchanged: c.settingsUnchanged === undefined ? true : c.settingsUnchanged,
        hasStartScript: c.hasStartScript ?? true,
        busy: c.busy ?? false,
        gateCloseFails: c.gateCloseFails ?? false,
        rollbackFails: c.rollbackFails ?? false,
        rollbackLeavesUnhealthy: c.rollbackLeavesUnhealthy ?? false,
        killControllerOnRollback: c.killControllerOnRollback ?? false,
      }),
      "utf8",
    );
  }

  // App's kept start.sh handles both `upstreams` and `<digest> rollback`.
  writeFileSync(
    join(ctrlDir, "start.sh"),
    `#!/bin/sh
if [ "\${1:-}" = "upstreams" ]; then
  ac=$(tr '\\n' ',' < '${toPosixPath(join(ctrlDir, "active-copies"))}' 2>/dev/null || true)
  printf 'upstreams:%s\\n' "$ac" >> '${toPosixPath(eventLog)}'
  calls=$(grep -c '^upstreams:' '${toPosixPath(eventLog)}')
  [ "$calls" -lt ${opts.upstreamsFailFrom ?? 1_000} ] || exit 1
  exit 0
fi
printf 'app:rollback:%s\\n' "\${1:-}" >> '${toPosixPath(eventLog)}'
${
  opts.killControllerOnAppStart
    ? `kill -9 $PPID 2>/dev/null || true; sleep 2; exit 137`
    : opts.appStartFails
      ? `exit 1`
      : `printf 'APP_IMAGE=%s\\n' "$1" > '${toPosixPath(join(appDir, ".env"))}'\nexit 0`
}
`,
    "utf8",
  );
  chmodSync(join(ctrlDir, "start.sh"), 0o700);

  // Shims: date, sleep, flock, timeout, docker, ssh.
  writeShim(binDir, "date", `echo "${nowIso} ${nowSec}"`);
  writeShim(binDir, "sleep", "exit 0");
  writeShim(binDir, "flock", "exit 0");
  writeShim(binDir, "timeout", 'shift; exec "$@"');

  const nodeBin = toPosixPath(process.execPath);
  const appRestarts = opts.appRestarts ?? 0;
  const appRunning = opts.appRunning ?? true;
  writeShim(
    binDir,
    "docker",
    `case "$1" in
  ps)
    case "$*" in
      *com.docker.compose.service=app*) echo "cid-app-1" ;;
    esac ;;
  inspect)
    case "$*" in
      *Config.Image*) echo "${CURR} ${appRunning ? "true" : "false"} ${appRestarts}" ;;
      *) echo "true" ;;
    esac ;;
  image)
    if [ "$2" = "inspect" ]; then
      if [ "$3" = "${PREV}" ] || [ "$3" = "${CURR}" ]; then exit 0; fi
      exit 1
    fi ;;
  run)
    exec '${nodeBin}' '${toPosixPath(bundlePath)}' ;;
esac`,
  );

  // Node-backed fake ssh talking to per-copy state files.
  const sshHandler = join(root, "fake-ssh.mjs");
  writeFileSync(
    sshHandler,
    `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const copiesDir = ${JSON.stringify(copiesDir)};
const eventLog = ${JSON.stringify(eventLog)};
const args = process.argv.slice(2);
const targetIdx = args.findIndex((a) => a.startsWith("deploy@"));
const addr = args[targetIdx].slice("deploy@".length);
const cmd = args.slice(targetIdx + 1).join(" ").trim();
const file = join(copiesDir, addr, "state.json");
const st = JSON.parse(readFileSync(file, "utf8"));
if (!st.reachable) process.exit(255);
if (cmd === "status") {
  console.log(JSON.stringify({
    app: "shop",
    running: st.running,
    status: st.running ? "running" : "missing",
    restarts: st.restarts,
    gate: st.gate,
    currentDigest: st.currentDigest,
    runningDigest: st.runningDigest,
    previousDigest: st.previousDigest,
    previousImagePresent: st.previousImagePresent,
    settingsUnchanged: st.settingsUnchanged,
    hasStartScript: st.hasStartScript,
    busy: st.busy,
  }));
  process.exit(0);
}
if (cmd === "gate-close" && st.gateCloseFails) process.exit(1);
if (cmd === "gate-close") {
  st.gate = "closed";
  writeFileSync(file, JSON.stringify(st));
  appendFileSync(eventLog, st.name + ":gate-close\\n");
  console.log(JSON.stringify({ app: "shop", action: "gate-close" }));
  process.exit(0);
}
if (cmd === "gate-open") {
  st.gate = "open";
  writeFileSync(file, JSON.stringify(st));
  appendFileSync(eventLog, st.name + ":gate-open\\n");
  console.log(JSON.stringify({ app: "shop", action: "gate-open" }));
  process.exit(0);
}
if (cmd.startsWith("rollback ")) {
  const dig = cmd.slice("rollback ".length);
  appendFileSync(eventLog, st.name + ":rollback:" + dig + "\\n");
  if (st.killControllerOnRollback) {
    // Signal parent crash-loop.sh by writing a marker exit code 137 and killing parent if unix.
    try { process.kill(Number(process.env.KILL_TARGET_PID || 0), "SIGKILL"); } catch {}
    process.exit(137);
  }
  if (st.rollbackFails) process.exit(1);
  st.currentDigest = st.rollbackLeavesUnhealthy ? st.currentDigest : dig;
  st.runningDigest = dig;
  st.running = !st.rollbackLeavesUnhealthy;
  st.restarts = 0;
  writeFileSync(file, JSON.stringify(st));
  console.log(JSON.stringify({ app: "shop", action: "rollback", image: dig }));
  process.exit(0);
}
process.exit(2);
`,
    "utf8",
  );
  writeShim(binDir, "ssh", `exec '${nodeBin}' '${toPosixPath(sshHandler)}' "$@"`);

  const runOnce = (holder = "inv-1") => {
    const res = spawnSync(
      "sh",
      [
        "-c",
        'PATH="$1:$PATH"; export PATH; shift; exec sh "$@"',
        "_",
        toPosixPath(binDir),
        toPosixPath(scriptPath),
      ],
      {
        env: {
          ...process.env,
          LC_ALL: "C",
          OPSCREW_APP: "shop",
          OPSCREW_APPS_DIR: toPosixPath(appsDir),
          OPSCREW_DECISION_BUNDLE: toPosixPath(bundlePath),
          OPSCREW_RECIPE_SHA256: expectedRecipeSha,
          OPSCREW_BUNDLE_SHA256: expectedBundleSha,
          OPSCREW_COPY_KEY_SHA256: COPY_KEY_SHA,
          OPSCREW_NODE_IMAGE: NODE_IMAGE,
          INVOCATION_ID: holder,
        },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    const readJson = (p: string) =>
      existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>) : null;
    const actionsRaw = existsSync(join(ctrlDir, "actions.log"))
      ? readFileSync(join(ctrlDir, "actions.log"), "utf8").trim()
      : "";
    const actions = actionsRaw
      ? actionsRaw.split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
      : [];
    const events = existsSync(eventLog)
      ? readFileSync(eventLog, "utf8").trim().split("\n").filter(Boolean)
      : [];
    const copyStates = Object.fromEntries(
      copies.map((c) => [
        c.name,
        JSON.parse(readFileSync(join(copiesDir, c.address, "state.json"), "utf8")) as Record<
          string,
          unknown
        >,
      ]),
    );
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      state: readJson(join(ctrlDir, "crash-loop.state.json")),
      paused: readJson(join(ctrlDir, "paused")),
      activeCopies: existsSync(join(ctrlDir, "active-copies"))
        ? readFileSync(join(ctrlDir, "active-copies"), "utf8").trim().split("\n").filter(Boolean)
        : null,
      appGateClosed: existsSync(join(ctrlDir, "gate", "out")),
      actions,
      events,
      copyStates,
      settingsHash,
    };
  };

  return { runOnce, root, appDir, ctrlDir, copiesDir, eventLog, desired, settingsHash };
}

describe("Feature 115 T11502: multi-server crash-loop controller", () => {
  it("keeps single-server script, recipe, drop-in, and disclosure unchanged (SC-11504)", () => {
    const single = renderCrashLoopScript();
    const multi = renderCrashLoopScript({ multiServer: true });
    expect(single).toContain(`# opscrew-crash-loop version ${CRASH_LOOP_SCRIPT_VERSION}`);
    expect(multi).toContain(`# opscrew-crash-loop version ${CRASH_LOOP_MULTI_SCRIPT_VERSION}`);
    expect(single).not.toContain("COPIES_TABLE");
    expect(single).not.toContain("OPSCREW_COPY_KEY_SHA256");
    expect(crashLoopCredentialDisclosure()).toBe(CRASH_LOOP_CREDENTIAL_DISCLOSURE);
    expect(crashLoopCredentialDisclosure(["web-2", "worker-1"])).toContain("web-2, worker-1");
    expect(crashLoopFileHashes().script).not.toBe(
      crashLoopFileHashes({ multiServer: true }).script,
    );
  });

  it("plans multi-server crash-loop step with copies, copyKeySha256, and known_hosts hashed into hostPlanHash", () => {
    const base: DesiredCrashLoop = {
      environment: "prod",
      server: "app",
      restartThreshold: 3,
      observationWindowSeconds: 300,
      previousReleaseSource: "recorded-digest",
      timerIntervalSec: 30,
      nodeImage: NODE_IMAGE,
      copies: [
        {
          name: "web-2",
          address: "10.200.4.2",
          sshPort: 22,
          role: "web",
          hostKey: "10.200.4.2 ssh-ed25519 AAAA",
        },
        {
          name: "worker-1",
          address: "10.200.4.3",
          sshPort: 22,
          role: "worker",
          hostKey: "10.200.4.3 ssh-ed25519 BBBB",
        },
      ],
      loadBalancerKind: "provider",
      copyKeySha256: COPY_KEY_SHA,
    };
    const p1 = planCrashLoop({ app: "shop", desired: base });
    const p2 = planCrashLoop({ app: "shop", desired: { ...base, loadBalancerKind: "edge" } });
    expect(hostPlanHash(p1)).not.toBe(hostPlanHash(p2));
    expect(p1.steps[0]?.params.scriptVersion).toBe(CRASH_LOOP_MULTI_SCRIPT_VERSION);
    expect(p1.steps[0]?.params.knownHostsSha256).toMatch(/^[0-9a-f]{64}$/);
    const scripts = crashLoopStepScripts(p1.steps[0]!);
    expect(scripts.apply).toContain("crash-loop.known_hosts");
    expect(scripts.verify).toContain("crash-loop.known_hosts");
    const dropIn = crashLoopServiceDropInText({
      app: "shop",
      recipeSha256: "a".repeat(64),
      bundleSha256: CONTROLLER_DECISION_SHA256,
      nodeImage: NODE_IMAGE,
      copyKeySha256: COPY_KEY_SHA,
      copyCount: 2,
    });
    expect(dropIn).toContain(`OPSCREW_COPY_KEY_SHA256=${COPY_KEY_SHA}`);
  });

  describe.skipIf(!SH_AVAILABLE)(
    "real POSIX sh behavior (FR-11501..FR-11509, SC-11502..SC-11503)",
    () => {
      it("passes POSIX sh -n and has zero eval", () => {
        const script = renderCrashLoopScript({ multiServer: true });
        expect(script).not.toMatch(/\beval\b/);
        const res = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
        expect(res.status, res.stderr).toBe(0);
      });

      it("watches each web copy independently and ignores worker restarts (FR-11501)", async () => {
        // 2 restarts on app + 2 on web-2 + 10 on worker-1 with threshold 3 -> NO rollback.
        const fx = await runMultiFixture({
          appRestarts: 2,
          copies: [
            { name: "web-2", address: "10.200.4.2", role: "web", restarts: 2, running: true },
            {
              name: "worker-1",
              address: "10.200.4.4",
              role: "worker",
              restarts: 10,
              running: false,
            },
          ],
        });
        const res = fx.runOnce();
        expect(res.status, res.stderr).toBe(0);
        expect(res.events).toEqual([]);
        expect(res.actions).toEqual([]);
        expect(res.paused).toBeNull();
      });

      it("rolls back app, then each web copy, then each worker server serially behind edge LB and takes crashing copy out first (FR-11502, FR-11504, FR-11505, FR-11508)", async () => {
        const fx = await runMultiFixture({ loadBalancerKind: "edge" });
        const res = fx.runOnce();
        expect(res.status, res.stderr).toBe(0);
        // Order: crashing web-2 leaves upstreams -> app rolls back -> web-2 rolls back -> web-2 rejoins ->
        // web-3 leaves upstreams -> web-3 rolls back -> web-3 rejoins -> worker-1 rolls back.
        expect(res.events).toEqual([
          "upstreams:web-3,",
          `app:rollback:${PREV}`,
          `web-2:rollback:${PREV}`,
          "upstreams:web-2,web-3,",
          "upstreams:web-2,",
          `web-3:rollback:${PREV}`,
          "upstreams:web-2,web-3,",
          `worker-1:rollback:${PREV}`,
        ]);
        expect(res.activeCopies).toEqual(["web-2", "web-3"]);
        expect(res.paused).toMatchObject({ fromDigest: CURR, toDigest: PREV });
        expect(res.state).toMatchObject({
          armed: false,
          disarmed: true,
          rollbackProgress: "completed",
          rolledBackReleases: [CURR],
          serverReleases: { app: PREV, "web-2": PREV, "web-3": PREV, "worker-1": PREV },
        });
        expect(res.actions[0]).toMatchObject({
          action: "rollback-once",
          alertOwner: true,
          from: CURR,
          to: PREV,
          copies: ["app", "web-2", "web-3", "worker-1"],
        });
        // Settings hash is NEVER printed anywhere (D4).
        expect(res.stdout + res.stderr + JSON.stringify(res.actions)).not.toContain(
          res.settingsHash,
        );
      });

      it("uses 112's health gate behind a provider load balancer and never takes the last healthy copy out (FR-11502, FR-11508, D5)", async () => {
        const fx = await runMultiFixture({ loadBalancerKind: "provider" });
        const res = fx.runOnce();
        expect(res.status, res.stderr).toBe(0);
        expect(res.events).toEqual([
          "web-2:gate-close",
          `app:rollback:${PREV}`,
          `web-2:rollback:${PREV}`,
          "web-2:gate-open",
          "web-3:gate-close",
          `web-3:rollback:${PREV}`,
          "web-3:gate-open",
          `worker-1:rollback:${PREV}`,
        ]);
        expect(res.appGateClosed).toBe(false);
        expect(res.copyStates["web-2"]?.gate).toBe("open");
        expect(res.copyStates["web-3"]?.gate).toBe("open");

        // Last healthy copy protection: app is down (running=false) and web-2 is the ONLY web copy.
        // When precondition fails (changed migration), web-2 must NOT be taken out of load!
        const lastFx = await runMultiFixture({
          loadBalancerKind: "provider",
          appRunning: false,
          appMig: MIG_B,
          prevMig: MIG_A,
          copies: [
            { name: "web-2", address: "10.200.4.2", role: "web", restarts: 4, running: true },
          ],
        });
        const lastRes = lastFx.runOnce();
        expect(lastRes.status, lastRes.stderr).toBe(0);
        expect(lastRes.events).toEqual([]);
        expect(lastRes.copyStates["web-2"]?.gate).toBe("open");
        expect(lastRes.actions[0]).toMatchObject({
          action: "stop-schema-unknown",
          alertOwner: true,
        });
      });

      const preconditionCases: Array<{
        name: string;
        opts: MultiFixtureOptions;
        expectReason: RegExp;
      }> = [
        {
          name: "unreachable web copy",
          opts: {
            copies: [
              { name: "web-2", address: "10.200.4.2", role: "web", restarts: 4, running: true },
              { name: "web-3", address: "10.200.4.3", role: "web", reachable: false },
            ],
          },
          expectReason: /web-3 did not answer/i,
        },
        {
          name: "unreachable worker server",
          opts: {
            copies: [
              { name: "web-2", address: "10.200.4.2", role: "web", restarts: 4, running: true },
              { name: "worker-1", address: "10.200.4.4", role: "worker", reachable: false },
            ],
          },
          expectReason: /worker-1 did not answer/i,
        },
        {
          name: "web copy on different release",
          opts: {
            copies: [
              { name: "web-2", address: "10.200.4.2", role: "web", restarts: 4, running: true },
              { name: "web-3", address: "10.200.4.3", role: "web", currentDigest: OTHER },
            ],
          },
          expectReason: /web-3 does not run the same release/i,
        },
        {
          name: "worker on different previous release",
          opts: {
            copies: [
              { name: "web-2", address: "10.200.4.2", role: "web", restarts: 4, running: true },
              { name: "worker-1", address: "10.200.4.4", role: "worker", previousDigest: OTHER },
            ],
          },
          expectReason: /worker-1 does not hold the same previous release/i,
        },
        {
          name: "copy missing previous image",
          opts: {
            copies: [
              { name: "web-2", address: "10.200.4.2", role: "web", restarts: 4, running: true },
              {
                name: "worker-1",
                address: "10.200.4.4",
                role: "worker",
                previousImagePresent: false,
              },
            ],
          },
          expectReason: /worker-1 is missing the previous release image/i,
        },
        {
          name: "migration record changed",
          opts: { appMig: MIG_B, prevMig: MIG_A },
          expectReason: /migration|schema/i,
        },
        {
          name: "migration record missing",
          opts: { appMig: null, prevMig: null },
          expectReason: /migration|schema/i,
        },
        {
          name: "app settings changed since previous release",
          opts: { prevRelSettingsHash: "f".repeat(64) },
          expectReason: /settings on server app changed/i,
        },
        {
          name: "app settings unknown (missing settingsHash)",
          opts: { relSettingsHash: null },
          expectReason: /settings state on server app is unknown/i,
        },
        {
          name: "copy settings changed",
          opts: {
            copies: [
              {
                name: "web-2",
                address: "10.200.4.2",
                role: "web",
                restarts: 4,
                running: true,
                settingsUnchanged: false,
              },
            ],
          },
          expectReason: /settings on server web-2 changed/i,
        },
        {
          name: "copy settings unknown",
          opts: {
            copies: [
              {
                name: "web-2",
                address: "10.200.4.2",
                role: "web",
                restarts: 4,
                running: true,
                settingsUnchanged: null,
              },
            ],
          },
          expectReason: /settings state on server web-2 is unknown/i,
        },
        {
          name: "copy busy or held",
          opts: {
            copies: [
              { name: "web-2", address: "10.200.4.2", role: "web", restarts: 4, running: true },
              { name: "worker-1", address: "10.200.4.4", role: "worker", busy: true },
            ],
          },
          expectReason: /hold is active on server worker-1/i,
        },
        {
          name: "copy missing start.sh",
          opts: {
            copies: [
              {
                name: "web-2",
                address: "10.200.4.2",
                role: "web",
                restarts: 4,
                running: true,
                hasStartScript: false,
              },
            ],
          },
          expectReason: /start\.sh.*missing on server web-2/i,
        },
      ];

      it.each(preconditionCases)(
        "leaves every server untouched when FR-11503 precondition fails: $name (SC-11502)",
        async (tc) => {
          const fx = await runMultiFixture(tc.opts);
          const res = fx.runOnce();
          expect(res.status, tc.name).toBe(0);
          // ZERO servers switched!
          expect(
            res.events.filter((e) => e.includes(":rollback:")),
            tc.name,
          ).toEqual([]);
          expect(res.paused, tc.name).toBeNull();
          expect(res.actions, tc.name).toHaveLength(1);
          expect(res.actions[0]?.alertOwner, tc.name).toBe(true);
          expect(String(res.actions[0]?.reason ?? ""), tc.name).toMatch(tc.expectReason);
          // Never print settings hash anywhere!
          expect(JSON.stringify(res.actions), tc.name).not.toContain(fx.settingsHash);
          // Crashing web-2 was still taken out of load when app is healthy (FR-11502).
          expect(res.activeCopies, tc.name).not.toContain("web-2");
        },
      );

      it("stops halfway when a web copy fails to switch, keeps it out of load, pauses deploys, and records per-server releases (FR-11506)", async () => {
        const fx = await runMultiFixture({
          loadBalancerKind: "provider",
          copies: [
            {
              name: "web-2",
              address: "10.200.4.2",
              role: "web",
              restarts: 4,
              running: true,
              rollbackFails: true,
            },
            { name: "web-3", address: "10.200.4.3", role: "web", restarts: 0, running: true },
            {
              name: "worker-1",
              address: "10.200.4.4",
              role: "worker",
              restarts: 0,
              running: false,
            },
          ],
        });
        const res = fx.runOnce();
        expect(res.status).toBe(1);
        // Stopped at web-2: web-3 and worker-1 were NEVER touched!
        expect(res.events).toEqual([
          "web-2:gate-close",
          `app:rollback:${PREV}`,
          `web-2:rollback:${PREV}`,
        ]);
        // Failed web-2 stays gated out!
        expect(res.copyStates["web-2"]?.gate).toBe("closed");
        expect(res.paused).toMatchObject({ reason: "crash-loop-rollback-failed" });
        expect(res.state).toMatchObject({
          armed: false,
          disarmed: true,
          rollbackProgress: "failed",
          failedServer: "web-2",
          serverReleases: {
            app: PREV,
            "web-2": CURR,
            "web-3": CURR,
            "worker-1": CURR,
          },
        });
        expect(res.actions[0]).toMatchObject({ action: "rollback-failed", alertOwner: true });
        expect(String(res.actions[0]?.reason)).toContain("web-2");
        expect(String(res.actions[0]?.reason)).toContain(`app=sha256:${"b".repeat(12)}`);
        expect(String(res.actions[0]?.reason)).toContain(`web-2=sha256:${"a".repeat(12)}`);

        // The timer runs again while web-2 still crashes in the release's window: the alert that
        // names each server's release stays the newest line.
        const second = fx.runOnce("inv-2");
        expect(second.status, second.stderr).toBe(0);
        expect(second.events).toEqual(res.events);
        expect(second.actions).toEqual(res.actions);
        expect(second.state).toMatchObject({ rollbackProgress: "failed", failedServer: "web-2" });
      });

      it("reports interrupted state and never repeats when a prior run was killed mid-rollback (FR-11505, SC-11503)", async () => {
        // Simulate a killed run that switched app to PREV and died before switching web-2 and worker-1.
        const fx = await runMultiFixture({
          state: {
            armed: false,
            disarmed: true,
            disarmedReason: `rolling back ${CURR} to ${PREV}`,
            lastRollbackAt: "2026-10-12T10:01:30Z",
            rolledBackReleases: [CURR],
            rollbackProgress: "in-progress",
            serverReleases: { app: PREV, "web-2": CURR, "worker-1": CURR },
            lease: { holder: "inv-killed", expiresAtMs: 1_760_000_120_000 + 900_000 },
          },
          copies: [
            { name: "web-2", address: "10.200.4.2", role: "web", restarts: 4, running: true },
            {
              name: "worker-1",
              address: "10.200.4.4",
              role: "worker",
              restarts: 0,
              running: false,
            },
          ],
        });
        writeFileSync(join(fx.appDir, ".env"), `APP_IMAGE=${PREV}\n`, "utf8");
        const res = fx.runOnce("inv-after-kill");
        expect(res.status, res.stderr).toBe(0);
        // Never repeats ANY rollback!
        expect(res.events).toEqual([]);
        expect(res.paused).not.toBeNull();
        expect(res.state).toMatchObject({
          armed: false,
          disarmed: true,
          rollbackProgress: "interrupted",
          rolledBackReleases: [CURR],
          serverReleases: { app: PREV, "web-2": CURR, "worker-1": CURR },
        });
        expect(res.actions[0]).toMatchObject({ action: "rollback-failed", alertOwner: true });
        expect(String(res.actions[0]?.reason)).toContain("interrupted halfway");
        expect(String(res.actions[0]?.reason)).toContain(`app=sha256:${"b".repeat(12)}`);
        expect(String(res.actions[0]?.reason)).toContain(`web-2=sha256:${"a".repeat(12)}`);

        // A third run stays disarmed and still never repeats, and its alert stays the newest line.
        const third = fx.runOnce("inv-third");
        expect(third.status).toBe(0);
        expect(third.events).toEqual([]);
        expect(third.actions).toEqual(res.actions);
      });

      describe("a copy that can't leave or rejoin load stops the rollback there", () => {
        const webCopies: CopyFixtureState[] = [
          { name: "web-2", address: "10.200.4.2", role: "web", restarts: 4, running: true },
          { name: "web-3", address: "10.200.4.3", role: "web", restarts: 0, running: true },
        ];
        const stopped = {
          armed: false,
          disarmed: true,
          rollbackProgress: "failed",
          failedServer: "web-2",
        };

        it("the front proxy never lets it go: not rolled back, and still counted as in load", async () => {
          const fx = await runMultiFixture({ copies: webCopies, upstreamsFailFrom: 1 });
          const res = fx.runOnce();
          expect(res.status).toBe(1);
          expect(res.paused).toMatchObject({ reason: "crash-loop-rollback-failed" });
          expect(res.state).toMatchObject(stopped);
          expect(res.events.filter((event) => !event.startsWith("upstreams:"))).toEqual([
            `app:rollback:${PREV}`,
          ]);
          expect(res.activeCopies).toEqual(["web-2", "web-3"]);
          expect(res.actions[0]).toMatchObject({ action: "rollback-failed", alertOwner: true });
          const reason = String(res.actions[0]?.reason);
          expect(reason).toContain("could not remove copy from front proxy");
          expect(reason).toContain("may still be in load");
          expect(reason).not.toContain("stays out of load");
        });

        it("the front proxy doesn't take it back: it stays out of load", async () => {
          const fx = await runMultiFixture({ copies: webCopies, upstreamsFailFrom: 2 });
          const res = fx.runOnce();
          expect(res.status).toBe(1);
          expect(res.state).toMatchObject(stopped);
          expect(res.activeCopies).toEqual(["web-3"]);
          const reason = String(res.actions[0]?.reason);
          expect(reason).toContain("could not return copy to front proxy");
          expect(reason).toContain("stays out of load");
        });

        it("its health gate doesn't close behind a provider load balancer: not rolled back", async () => {
          const fx = await runMultiFixture({
            loadBalancerKind: "provider",
            copies: webCopies.map((c) => (c.name === "web-2" ? { ...c, gateCloseFails: true } : c)),
          });
          const res = fx.runOnce();
          expect(res.status).toBe(1);
          expect(res.state).toMatchObject(stopped);
          expect(res.events).toEqual([`app:rollback:${PREV}`]);
          const reason = String(res.actions[0]?.reason);
          expect(reason).toContain("could not close health gate");
          expect(reason).toContain("may still be in load");
        });

        it("app itself fails: still in load behind the front proxy, out of it with its gate closed", async () => {
          const front = await runMultiFixture({ copies: webCopies, appStartFails: true });
          const inLoad = front.runOnce();
          expect(inLoad.status).toBe(1);
          expect(inLoad.state).toMatchObject({ rollbackProgress: "failed", failedServer: "app" });
          expect(String(inLoad.actions[0]?.reason)).toContain("may still be in load");

          const gated = await runMultiFixture({
            loadBalancerKind: "provider",
            copies: webCopies,
            appStartFails: true,
          });
          const out = gated.runOnce();
          expect(out.status).toBe(1);
          expect(out.appGateClosed).toBe(true);
          expect(String(out.actions[0]?.reason)).toContain("stays out of load");
        });

        it("a refusal doesn't say it was taken out of load", async () => {
          const fx = await runMultiFixture({
            upstreamsFailFrom: 1,
            copies: webCopies.map((c) => (c.name === "web-3" ? { ...c, currentDigest: OTHER } : c)),
          });
          const res = fx.runOnce();
          expect(res.status, res.stderr).toBe(0);
          expect(res.actions[0]).toMatchObject({ action: "refused-state" });
          expect(String(res.actions[0]?.reason)).not.toContain("taken out of load");
        });
      });
    },
  );
});
