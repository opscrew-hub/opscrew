import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONTROLLER_DECISION_SCRIPT, CONTROLLER_DECISION_SHA256 } from "@opscrew/controllers";
import { sha256Hex } from "@opscrew/core";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { desiredFor, ownServer, SH_AVAILABLE, shSyntax } from "./__fixtures__/helpers";
import {
  CONTROLLER_DECISION_BUNDLE,
  CRASH_LOOP_CREDENTIAL_DISCLOSURE,
  CRASH_LOOP_LEASE_TTL_MS,
  CRASH_LOOP_MULTI_SCRIPT_VERSION,
  CRASH_LOOP_SCRIPT,
  CRASH_LOOP_SCRIPT_VERSION,
  CRASH_LOOP_SERVICE_TEXT,
  CRASH_LOOP_SERVICE_UNIT,
  CRASH_LOOP_TIMER_TEXT,
  CRASH_LOOP_TIMER_UNIT,
  crashLoopFileHashes,
  crashLoopRecipeText,
  crashLoopServiceDropInPath,
  crashLoopServiceDropInText,
  crashLoopStepScripts,
  crashLoopTimer,
  crashLoopTimerDropInPath,
  crashLoopTimerDropInText,
  parseCrashLoopFacts,
  planCrashLoop,
  planCrashLoopRearm,
  renderCrashLoopScript,
} from "./crash-loop";
import type { CrashLoopFacts } from "./facts";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { planHost, planTeardown, planUndo } from "./plan";
import type { DesiredCrashLoop } from "./types";

const NODE_IMAGE = `node:24-alpine@sha256:${"1".repeat(64)}`;
const CURRENT_DIGEST = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const PREVIOUS_DIGEST = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
const MIG_A = "c".repeat(64);
const MIG_B = "d".repeat(64);

const BASE_DESIRED: DesiredCrashLoop = {
  environment: "prod",
  server: "app",
  restartThreshold: 3,
  observationWindowSeconds: 300,
  previousReleaseSource: "recorded-digest",
  timerIntervalSec: 30,
  nodeImage: NODE_IMAGE,
};

function installedFacts(app = "shop", desired: DesiredCrashLoop = BASE_DESIRED): CrashLoopFacts {
  const hashes = crashLoopFileHashes();
  const recipeSha = sha256Hex(crashLoopRecipeText(app, desired));
  const dropInSha = sha256Hex(
    crashLoopServiceDropInText({
      app,
      recipeSha256: recipeSha,
      bundleSha256: hashes.bundle,
      nodeImage: desired.nodeImage,
    }),
  );
  const timerDropInSha = sha256Hex(crashLoopTimerDropInText(app, desired.timerIntervalSec));
  return {
    version: CRASH_LOOP_SCRIPT_VERSION,
    script: { mode: "755", owner: "root", sha256: hashes.script },
    bundle: { mode: "644", owner: "root", sha256: hashes.bundle },
    service: { mode: "644", owner: "root", sha256: hashes.service },
    timer: { mode: "644", owner: "root", sha256: hashes.timer },
    instances: [
      {
        app,
        dropIn: { mode: "644", owner: "root", sha256: dropInSha },
        timerDropIn: { mode: "644", owner: "root", sha256: timerDropInSha },
        recipe: { mode: "644", owner: "root", sha256: recipeSha },
        timer: { enabled: true, active: true },
        paused: false,
        disarmed: false,
      },
    ],
  };
}

/** Writes an executable POSIX shim script into `binDir`. */
function writeShim(binDir: string, name: string, body: string): void {
  const path = join(binDir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(path, 0o755);
}

/** Converts Windows path separators to POSIX for Git Bash / sh execution. */
function toPosixPath(p: string): string {
  const normalized = p.replaceAll("\\", "/");
  return /^[A-Za-z]:\//.test(normalized)
    ? `/${normalized[0]?.toLowerCase()}${normalized.slice(2)}`
    : normalized;
}

interface FixtureRunOptions {
  desired?: DesiredCrashLoop;
  nowSec?: number;
  nowIso?: string;
  release?: Record<string, unknown> | null;
  prevRelease?: Record<string, unknown> | null;
  envPrevious?: string | null;
  state?: Record<string, unknown> | null;
  restartCount?: number;
  containers?: Array<{ id: string; image: string; restarts: number }>;
  imagePresent?: boolean;
  lockHeld?: boolean;
  canaryRunning?: boolean;
  /** Files in the app's folder, by path: a hold, paused deploys. */
  files?: Record<string, string>;
  stopped?: boolean;
  cryptLocked?: boolean;
  tamperRecipe?: boolean;
  tamperBundle?: boolean;
  startExitCode?: number;
  /** The rollback goes on until the controller marks its run, and seconds pass at once. */
  startWaitsForMark?: boolean;
  overrideDecisionJson?: string;
  holder?: string;
}

async function runCrashLoopFixture(opts: FixtureRunOptions = {}) {
  const root = await tempDir("opscrew-crash-loop-");
  const binDir = join(root, "bin");
  const appsDir = join(root, "apps");
  const appDir = join(appsDir, "shop");
  const ctrlDir = join(appDir, ".controllers");
  const lockDir = join(root, "lock-state");
  const bundlePath = join(root, "controller-decision.mjs");
  const scriptPath = join(root, "crash-loop.sh");
  const dockerLog = join(root, "docker.log");
  const startLog = join(root, "start.log");

  mkdirSync(binDir, { recursive: true });
  mkdirSync(ctrlDir, { recursive: true });
  mkdirSync(lockDir, { recursive: true });

  const scriptText = renderCrashLoopScript();
  const recipeText = crashLoopRecipeText("shop", opts.desired ?? BASE_DESIRED);
  const expectedRecipeSha = sha256Hex(recipeText);
  const expectedBundleSha = CONTROLLER_DECISION_SHA256;

  writeFileSync(scriptPath, scriptText, "utf8");
  chmodSync(scriptPath, 0o755);
  writeFileSync(
    bundlePath,
    opts.tamperBundle ? `${CONTROLLER_DECISION_SCRIPT}\n// tampered\n` : CONTROLLER_DECISION_SCRIPT,
    "utf8",
  );
  writeFileSync(
    join(ctrlDir, "crash-loop.json"),
    opts.tamperRecipe ? recipeText.replace("3", "99") : recipeText,
    "utf8",
  );

  const nowSec = opts.nowSec ?? 1_760_000_120;
  const nowIso = opts.nowIso ?? "2026-10-12T10:02:00Z";

  if (opts.release !== null) {
    const rel = opts.release ?? {
      digest: CURRENT_DIGEST,
      finishedAt: "2026-10-12T10:01:00Z",
      finishedAtMs: (nowSec - 60) * 1000,
      outcome: "finished",
      releaseCommandRan: false,
      migrationRecord: MIG_A,
    };
    writeFileSync(join(appDir, ".release"), `${JSON.stringify(rel)}\n`, "utf8");
  }

  if (opts.prevRelease !== null) {
    const prev = opts.prevRelease ?? {
      digest: PREVIOUS_DIGEST,
      finishedAt: "2026-10-12T09:00:00Z",
      finishedAtMs: (nowSec - 3600) * 1000,
      outcome: "finished",
      releaseCommandRan: false,
      migrationRecord: MIG_A,
    };
    writeFileSync(join(appDir, ".release.previous"), `${JSON.stringify(prev)}\n`, "utf8");
  }

  for (const [path, text] of Object.entries(opts.files ?? {})) {
    mkdirSync(join(appDir, path, ".."), { recursive: true });
    writeFileSync(join(appDir, path), text, "utf8");
  }
  if (opts.stopped) {
    writeFileSync(
      join(appDir, ".stopped"),
      JSON.stringify({ stoppedAt: "2026-12-11T10:00:00Z", runId: "1-1" }),
      "utf8",
    );
  }
  const unlockedDir = join(root, "run-unlocked");
  mkdirSync(unlockedDir, { recursive: true });
  if (opts.cryptLocked) {
    mkdirSync(join(appDir, ".crypt"), { recursive: true });
  }

  if (opts.envPrevious !== null) {
    writeFileSync(
      join(appDir, ".env.previous"),
      opts.envPrevious ?? `APP_IMAGE=${PREVIOUS_DIGEST}\nSECRET_KEY=never-leak-this-secret\n`,
      "utf8",
    );
  }

  if (opts.state !== undefined && opts.state !== null) {
    writeFileSync(
      join(ctrlDir, "crash-loop.state.json"),
      `${JSON.stringify(opts.state)}\n`,
      "utf8",
    );
  }

  // Kept .controllers/start.sh fake: models PR #181's startLock rule (only skips flock when
  // OPSCREW_CONTROLLER_ROLLBACK=1 and mode=rollback; otherwise tries flock and catches deadlock).
  const startExit = opts.startExitCode ?? 0;
  writeFileSync(
    join(ctrlDir, "start.sh"),
    `#!/bin/sh
if [ "\${OPSCREW_CONTROLLER_ROLLBACK:-}" != 1 ] || [ "\${2:-}" != rollback ]; then
  flock -n 7 || { echo "deadlock: .start.lock already held" >&2; exit 99; }
fi
printf 'OPSCREW_CONTROLLER_ROLLBACK=%s args=%s %s\\n' "\${OPSCREW_CONTROLLER_ROLLBACK:-}" "\${1:-}" "\${2:-}" >> '${toPosixPath(startLog)}'
${
  opts.startWaitsForMark === true
    ? `i=0
while [ ! -f .controllers/crash-loop.run ] && [ "$i" -lt 600 ]; do i=$((i + 1)); command -p sleep 0.1; done
if [ -f .controllers/crash-loop.run ]; then echo marked >> '${toPosixPath(startLog)}'; fi`
    : ""
}
exit ${startExit}
`,
    "utf8",
  );
  chmodSync(join(ctrlDir, "start.sh"), 0o700);

  // Fake date, which a later run can move.
  const clock = join(root, "clock");
  writeFileSync(clock, `${nowIso} ${nowSec}\n`, "utf8");
  writeShim(
    binDir,
    "date",
    `case "$*" in
  "-u +%Y-%m-%dT%H:%M:%SZ %s") cat '${toPosixPath(clock)}' ;;
  *) exec /usr/bin/date "$@" ;;
esac`,
  );

  if (opts.startWaitsForMark === true) writeShim(binDir, "sleep", "exit 0");

  // Conflict-modeling flock fake: acquires an exclusive directory lock so re-acquiring on a
  // second fd (like start.sh without OPSCREW_CONTROLLER_ROLLBACK=1) fails immediately.
  if (opts.lockHeld) {
    mkdirSync(join(lockDir, "held"), { recursive: true });
  }
  writeShim(binDir, "flock", `mkdir '${toPosixPath(lockDir)}/held' 2>/dev/null || exit 1\nexit 0`);

  // Fake docker (logs invocations and executes real Node on the mounted decision bundle!)
  const containers = opts.containers ?? [
    { id: "web-cid-1", image: CURRENT_DIGEST, restarts: opts.restartCount ?? 3 },
  ];
  const imagePresent = opts.imagePresent !== false;
  const canaryRunning = opts.canaryRunning === true;
  const nodeBin = toPosixPath(process.execPath);
  const nodeBundleArg = bundlePath.replaceAll("\\", "/");
  const overrideLine =
    opts.overrideDecisionJson !== undefined
      ? `printf '%s\\n' '${opts.overrideDecisionJson.replaceAll("'", "'\\''")}'\n  exit 0`
      : `exec '${nodeBin}' '${nodeBundleArg}'`;

  const containerIdsOut = containers.map((c) => `echo '${c.id}'`).join("\n        ");
  const inspectCases = containers
    .map((c) => `      ${c.id}) echo '${c.image} ${c.restarts}' ;;`)
    .join("\n");

  writeShim(
    binDir,
    "docker",
    `printf '%s\\n' "$*" >> '${toPosixPath(dockerLog)}'
case "$1" in
  ps)
    case "$*" in
      *com.docker.compose.service=canary*)
        ${canaryRunning ? "echo canary-cid-1" : ":"}
        exit 0 ;;
      *com.docker.compose.service=app-proxy*)
        exit 0 ;;
      *com.docker.compose.service=app*)
        ${containerIdsOut}
        exit 0 ;;
    esac
    exit 0 ;;
  inspect)
    cid=''
    for arg in "$@"; do cid=$arg; done
    case "$cid" in
${inspectCases}
      *) echo '' ;;
    esac
    exit 0 ;;
  image)
    ${imagePresent ? "exit 0" : "exit 1"} ;;
  run)
    ${overrideLine} ;;
esac
exit 0`,
  );

  const envPath = `${toPosixPath(binDir)}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  const runOnce = () => {
    if (!opts.lockHeld && existsSync(join(lockDir, "held"))) {
      // Simulate kernel releasing flock when the previous invocation process exited.
      spawnSync("sh", ["-c", `rmdir '${toPosixPath(lockDir)}/held' 2>/dev/null || true`]);
    }
    return spawnSync("sh", [toPosixPath(scriptPath)], {
      env: {
        ...process.env,
        PATH: envPath,
        LC_ALL: "C",
        OPSCREW_APP: "shop",
        OPSCREW_APPS_DIR: toPosixPath(appsDir),
        OPSCREW_UNLOCKED_DIR: toPosixPath(unlockedDir),
        OPSCREW_DECISION_BUNDLE: toPosixPath(bundlePath),
        OPSCREW_RECIPE_SHA256: expectedRecipeSha,
        OPSCREW_BUNDLE_SHA256: expectedBundleSha,
        OPSCREW_NODE_IMAGE: NODE_IMAGE,
        INVOCATION_ID: opts.holder ?? "inv-test-1",
      },
      encoding: "utf8",
      timeout: 60_000,
    });
  };

  const snapshot = (run: ReturnType<typeof runOnce>) => {
    const readOpt = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined);
    const actionsRaw = readOpt(join(ctrlDir, "actions.log"));
    const actions = actionsRaw
      ? actionsRaw
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
    const stateRaw = readOpt(join(ctrlDir, "crash-loop.state.json"));
    const pausedRaw = readOpt(join(ctrlDir, "paused"));
    return {
      root,
      appDir,
      ctrlDir,
      status: run.status,
      stdout: run.stdout,
      stderr: run.stderr,
      dockerCalls: (readOpt(dockerLog) ?? "").trim().split("\n").filter(Boolean),
      startCalls: (readOpt(startLog) ?? "").trim().split("\n").filter(Boolean),
      actions,
      actionsRaw,
      state: stateRaw ? (JSON.parse(stateRaw) as Record<string, unknown>) : undefined,
      paused: pausedRaw ? (JSON.parse(pausedRaw) as Record<string, unknown>) : undefined,
      /** The mark this run left (ADR 0042, "one hold", point 3). */
      mark: readOpt(join(ctrlDir, "crash-loop.run")),
      /** Runs it again, `later` seconds after the first run. */
      runAgain: (later = 0) => {
        const at = nowSec + later;
        const iso = later === 0 ? nowIso : `${new Date(at * 1000).toISOString().slice(0, 19)}Z`;
        writeFileSync(clock, `${iso} ${at}\n`, "utf8");
        return snapshot(runOnce());
      },
    };
  };

  return snapshot(runOnce());
}

describe("crash-loop controller files, hashes, and planning (ADR 0042 Follow-up PR 3)", () => {
  it("renders valid POSIX shell script with version on line 2 and expected unit templates", () => {
    const script = renderCrashLoopScript();
    expect(script.split("\n").slice(0, 2)).toEqual([
      "#!/bin/sh",
      `# opscrew-crash-loop version ${CRASH_LOOP_SCRIPT_VERSION}`,
    ]);
    expect(CRASH_LOOP_SERVICE_TEXT).toContain("User=deploy");
    expect(CRASH_LOOP_SERVICE_TEXT).toContain(`ExecStart=${CRASH_LOOP_SCRIPT}`);
    expect(CRASH_LOOP_SERVICE_TEXT).toContain("TimeoutStartSec=900");
    expect(CRASH_LOOP_LEASE_TTL_MS).toBe(900_000);
    expect(CRASH_LOOP_TIMER_TEXT).toContain("OnUnitActiveSec=30s");
    expect(CRASH_LOOP_CREDENTIAL_DISCLOSURE).toContain("no cloud, GitHub or registry credential");
    if (SH_AVAILABLE) {
      expect(shSyntax(script)).toEqual({ ok: true, stderr: "" });
      const installStep = planCrashLoop({ app: "shop", desired: BASE_DESIRED }).steps[0];
      if (installStep === undefined) throw new Error("expected install step");
      const installScripts = crashLoopStepScripts(installStep);
      expect(shSyntax(installScripts.check)).toEqual({ ok: true, stderr: "" });
      expect(shSyntax(installScripts.apply)).toEqual({ ok: true, stderr: "" });
      expect(shSyntax(installScripts.verify)).toEqual({ ok: true, stderr: "" });
      expect(installScripts.apply).toContain('docker pull "$NODE_IMAGE"');
      expect(installScripts.payload).toBeDefined();

      const removeStep = planCrashLoop({ app: "shop", remove: true }).steps[0];
      if (removeStep === undefined) throw new Error("expected remove step");
      const removeScripts = crashLoopStepScripts(removeStep);
      expect(shSyntax(removeScripts.check)).toEqual({ ok: true, stderr: "" });
      expect(shSyntax(removeScripts.apply)).toEqual({ ok: true, stderr: "" });
      expect(shSyntax(removeScripts.verify)).toEqual({ ok: true, stderr: "" });
      // Removal keeps .controllers/paused and actions.log so removing the controller never lifts a deploy pause.
      expect(removeScripts.apply).not.toContain("/.controllers/paused");

      const rearmStep = planCrashLoopRearm({ app: "shop" }).steps[0];
      if (rearmStep === undefined) throw new Error("expected rearm step");
      const rearmScripts = crashLoopStepScripts(rearmStep);
      expect(shSyntax(rearmScripts.check)).toEqual({ ok: true, stderr: "" });
      expect(shSyntax(rearmScripts.apply)).toEqual({ ok: true, stderr: "" });
      expect(shSyntax(rearmScripts.verify)).toEqual({ ok: true, stderr: "" });
      expect(rearmScripts.apply).toContain("flock -w 60 9");
    }
  });

  it("blocks installing when the server already runs a newer crash-loop controller version", () => {
    const newer = {
      ...installedFacts("shop", BASE_DESIRED),
      version: CRASH_LOOP_MULTI_SCRIPT_VERSION + 1,
    };
    const plan = planCrashLoop({ app: "shop", desired: BASE_DESIRED, facts: newer });
    expect(plan.steps[0]?.state).toBe("blocked");
    expect(plan.steps[0]?.reason).toMatch(/newer than this OpsCrew CLI/i);
  });

  it("changes hostPlanHash whenever ANY bound, interval, server name, or image changes", () => {
    const baseHash = hostPlanHash(planCrashLoop({ app: "shop", desired: BASE_DESIRED }));
    const mutations: DesiredCrashLoop[] = [
      { ...BASE_DESIRED, restartThreshold: 4 },
      { ...BASE_DESIRED, observationWindowSeconds: 600 },
      { ...BASE_DESIRED, environment: "staging" },
      { ...BASE_DESIRED, server: "web-2" },
      { ...BASE_DESIRED, timerIntervalSec: 60 },
      { ...BASE_DESIRED, nodeImage: `node:24-alpine@sha256:${"2".repeat(64)}` },
    ];
    for (const mutated of mutations) {
      expect(hostPlanHash(planCrashLoop({ app: "shop", desired: mutated }))).not.toBe(baseHash);
    }
    expect(hostPlanHash(planCrashLoop({ app: "other", desired: BASE_DESIRED }))).not.toBe(baseHash);
  });

  it("gives the run the plan's deploy.healthTimeoutSeconds twice on top, only when it is set (#621)", () => {
    const desired = { ...BASE_DESIRED, healthTimeoutSeconds: 900 };
    const plain = planCrashLoop({ app: "shop", desired: BASE_DESIRED });
    const plan = planCrashLoop({ app: "shop", desired });
    expect(hostPlanHash(plan)).not.toBe(hostPlanHash(plain));
    expect(plain.steps[0]?.params).not.toHaveProperty("healthTimeoutSeconds");
    expect(plan.steps[0]?.params).toMatchObject({ healthTimeoutSeconds: 900 });
    expect(crashLoopRecipeText("shop", BASE_DESIRED)).not.toContain("healthTimeoutSeconds");
    const dropIn = {
      app: "shop",
      recipeSha256: "a".repeat(64),
      bundleSha256: "b".repeat(64),
      nodeImage: NODE_IMAGE,
    };
    expect(crashLoopServiceDropInText(dropIn)).not.toContain("TimeoutStartSec");
    expect(crashLoopServiceDropInText({ ...dropIn, healthTimeoutSeconds: 900 })).toContain(
      "TimeoutStartSec=2700\n",
    );
  });

  it("plans install, settles cleanly to in-place, updates on bound change, and removes via planHost/teardown/undo", async () => {
    const fake = await ownServer();
    const facts = await inspectHost(fake);
    const desired = desiredFor(fake);
    const withController = { ...desired, crashLoop: BASE_DESIRED };

    // 1. Fresh server -> change
    const freshPlan = planHost(facts, withController, "opscrew provision");
    const stepFresh = freshPlan.steps.find((s) => s.id === "crash-loop");
    expect(stepFresh).toMatchObject({ id: "crash-loop", state: "change", scope: "app" });

    // 2. Installed server -> settles to in-place
    const installedHostFacts = { ...facts, crashLoop: installedFacts("shop", BASE_DESIRED) };
    const settledPlan = planHost(installedHostFacts, withController, "opscrew provision");
    expect(settledPlan.steps.find((s) => s.id === "crash-loop")?.state).toBe("in-place");

    // 3. Bound change -> back to change with new hash
    const changedPlan = planHost(
      installedHostFacts,
      { ...desired, crashLoop: { ...BASE_DESIRED, restartThreshold: 5 } },
      "opscrew provision",
    );
    expect(changedPlan.steps.find((s) => s.id === "crash-loop")?.state).toBe("change");
    expect(hostPlanHash(changedPlan)).not.toBe(hostPlanHash(settledPlan));

    // 4. Removed from desired -> remove: true, shared: true (last app)
    const removedPlan = planHost(installedHostFacts, desired, "opscrew provision");
    expect(removedPlan.steps.find((s) => s.id === "crash-loop")).toMatchObject({
      id: "crash-loop",
      state: "change",
      params: { remove: true, apps: "shop", shared: true },
    });

    // 5. Teardown and Undo include crash-loop removal
    const teardown = planTeardown(
      installedHostFacts,
      { app: "shop", deleteData: false, projectId: desired.projectId },
      "opscrew destroy",
    );
    expect(teardown.steps.find((s) => s.id === "crash-loop")?.params).toEqual({
      remove: true,
      apps: "shop",
      shared: true,
    });
    const undo = planUndo(
      {
        ...installedHostFacts,
        apps: [],
        record: { schemaVersion: 1, apps: [], opscrewVersion: "0.1.0", changes: [] },
      },
      {},
      "opscrew destroy --undo-host",
    );
    expect(undo.steps.find((s) => s.id === "crash-loop")?.params).toEqual({
      remove: true,
      apps: "shop",
      shared: true,
    });
  });

  it("parses CRASH_LOOP_INSPECT_SNIPPET output into CrashLoopFacts", () => {
    const hashes = crashLoopFileHashes();
    const recipeSha = sha256Hex(crashLoopRecipeText("shop", BASE_DESIRED));
    const dropInSha = sha256Hex(
      crashLoopServiceDropInText({
        app: "shop",
        recipeSha256: recipeSha,
        bundleSha256: hashes.bundle,
        nodeImage: NODE_IMAGE,
      }),
    );
    const timerDropInSha = sha256Hex(crashLoopTimerDropInText("shop", 30));
    const parsed = parseCrashLoopFacts(
      [
        `script 755 root ${hashes.script}`,
        `bundle 644 root ${hashes.bundle}`,
        `service 644 root ${hashes.service}`,
        `timer 644 root ${hashes.timer}`,
        `version ${CRASH_LOOP_SCRIPT_VERSION}`,
        "app shop",
        `dropin shop 644 root ${dropInSha}`,
        `timerdropin shop 644 root ${timerDropInSha}`,
        `recipe shop 644 root ${recipeSha}`,
        "unit shop enabled active",
        "paused shop yes",
        "disarmed shop yes",
      ].join("\n"),
    );
    expect(parsed.version).toBe(CRASH_LOOP_SCRIPT_VERSION);
    expect(parsed.instances).toEqual([
      {
        app: "shop",
        dropIn: { mode: "644", owner: "root", sha256: dropInSha },
        timerDropIn: { mode: "644", owner: "root", sha256: timerDropInSha },
        recipe: { mode: "644", owner: "root", sha256: recipeSha },
        timer: { enabled: true, active: true },
        paused: true,
        disarmed: true,
      },
    ]);

    // Rearm plan detects paused/disarmed -> change; armed+unpaused -> in-place
    const rearmChange = planCrashLoopRearm({ app: "shop", facts: parsed });
    expect(rearmChange.steps[0]?.state).toBe("change");
    expect(rearmChange.steps[0]?.params).toEqual({ rearm: true, app: "shop" });

    const rearmSettled = planCrashLoopRearm({
      app: "shop",
      facts: installedFacts("shop", BASE_DESIRED),
    });
    expect(rearmSettled.steps[0]?.state).toBe("in-place");
  });

  it("paths and unit names match ADR 0042 D1/D6/D10", () => {
    expect(crashLoopTimer("shop")).toBe("opscrew-crash-loop@shop.timer");
    expect(crashLoopServiceDropInPath("shop")).toBe(
      "/etc/systemd/system/opscrew-crash-loop@shop.service.d/recipe.conf",
    );
    expect(crashLoopTimerDropInPath("shop")).toBe(
      "/etc/systemd/system/opscrew-crash-loop@shop.timer.d/interval.conf",
    );
    expect(CRASH_LOOP_SERVICE_UNIT).toBe("/etc/systemd/system/opscrew-crash-loop@.service");
    expect(CRASH_LOOP_TIMER_UNIT).toBe("/etc/systemd/system/opscrew-crash-loop@.timer");
    expect(CONTROLLER_DECISION_BUNDLE).toBe("/usr/local/lib/opscrew/controller-decision.mjs");
  });
});

describe.runIf(SH_AVAILABLE)(
  "crash-loop.sh POSIX script execution against fixture app folders and fakes",
  () => {
    it("executes rollback-once with isolated docker run, OPSCREW_CONTROLLER_ROLLBACK=1, paused marker, disarmed state, and redacted actions.log", async () => {
      const res = await runCrashLoopFixture({ restartCount: 3 });
      expect(res.status, res.stderr).toBe(0);

      // Isolated & hardened decision container call: --rm -i --pull=never --network none --read-only
      // --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 --pids-limit 64 --memory 128m
      const runCall = res.dockerCalls.find((c) => c.startsWith("run "));
      expect(runCall).toBeDefined();
      expect(runCall).toContain("--rm");
      expect(runCall).toContain("-i");
      expect(runCall).toContain("--pull=never");
      expect(runCall).toContain("--network none");
      expect(runCall).toContain("--read-only");
      expect(runCall).toContain("--cap-drop ALL");
      expect(runCall).toContain("--security-opt no-new-privileges");
      expect(runCall).toContain("--user 65534:65534");
      expect(runCall).toContain("--pids-limit 64");
      expect(runCall).toContain("--memory 128m");
      expect(runCall).toContain(NODE_IMAGE);
      expect(runCall).not.toContain("docker.sock");

      // Invoked kept .controllers/start.sh with OPSCREW_CONTROLLER_ROLLBACK=1 <prevDigest> rollback
      expect(res.startCalls).toEqual([
        `OPSCREW_CONTROLLER_ROLLBACK=1 args=${PREVIOUS_DIGEST} rollback`,
      ]);

      // Wrote .controllers/paused in PR #181 canonical JSON format
      expect(res.paused).toEqual({
        fromDigest: CURRENT_DIGEST,
        toDigest: PREVIOUS_DIGEST,
        pausedAt: "2026-10-12T10:02:00Z",
        reason: "crash-loop-rollback",
      });

      // Wrote disarmed nextState with rolledBackReleases updated and lease cleared
      expect(res.state).toEqual({
        armed: false,
        disarmed: true,
        disarmedReason: `rolled back ${CURRENT_DIGEST} to ${PREVIOUS_DIGEST}`,
        lastRollbackAt: "2026-10-12T10:02:00Z",
        rolledBackReleases: [CURRENT_DIGEST],
      });

      // Appended JSONL action log with alertOwner: true and zero secrets
      expect(res.actions).toHaveLength(1);
      expect(res.actions[0]).toMatchObject({
        time: "2026-10-12T10:02:00Z",
        controller: "crash-loop",
        recipeHash: sha256Hex(crashLoopRecipeText("shop", BASE_DESIRED)),
        action: "rollback-once",
        alertOwner: true,
        holder: "inv-test-1",
        from: CURRENT_DIGEST,
        to: PREVIOUS_DIGEST,
      });
      expect(res.actionsRaw).not.toContain("never-leak-this-secret");
    });

    it("returns immediately outside observation window without invoking docker", async () => {
      const nowSec = 1_760_000_500;
      const res = await runCrashLoopFixture({
        nowSec,
        release: {
          digest: CURRENT_DIGEST,
          finishedAt: "2026-10-12T09:50:00Z",
          finishedAtMs: (nowSec - 400) * 1000, // > 300s observation window
          outcome: "finished",
          releaseCommandRan: false,
          migrationRecord: MIG_A,
        },
        restartCount: 10,
      });
      expect(res.status).toBe(0);
      expect(res.dockerCalls.filter((c) => c.startsWith("run "))).toEqual([]);
      expect(res.startCalls).toEqual([]);
      expect(res.actions).toEqual([]);
    });

    it("takes no action and logs nothing on noop (below restart threshold)", async () => {
      const res = await runCrashLoopFixture({ restartCount: 2 });
      expect(res.status).toBe(0);
      expect(res.startCalls).toEqual([]);
      expect(res.paused).toBeUndefined();
      expect(res.actions).toEqual([]);
      // Lease was cleared after clean noop
      expect(res.state).toEqual({ armed: true, disarmed: false, rolledBackReleases: [] });
    });

    it("stops and alerts on stop-schema-unknown when migration records differ or are missing", async () => {
      const res = await runCrashLoopFixture({
        restartCount: 4,
        prevRelease: {
          digest: PREVIOUS_DIGEST,
          finishedAt: "2026-10-12T09:00:00Z",
          finishedAtMs: 1_759_996_400_000,
          outcome: "finished",
          releaseCommandRan: true,
          migrationRecord: MIG_B,
        },
      });
      expect(res.status).toBe(0);
      expect(res.startCalls).toEqual([]);
      expect(res.paused).toBeUndefined();
      expect(res.actions).toHaveLength(1);
      expect(res.actions[0]).toMatchObject({
        action: "stop-schema-unknown",
        alertOwner: true,
      });
    });

    it("stops and alerts on stop-invalid-target when previous image is not present locally", async () => {
      const res = await runCrashLoopFixture({ restartCount: 4, imagePresent: false });
      expect(res.status).toBe(0);
      expect(res.startCalls).toEqual([]);
      expect(res.actions).toHaveLength(1);
      expect(res.actions[0]).toMatchObject({
        action: "stop-invalid-target",
        alertOwner: true,
      });
    });

    it("alerts without rolling back when already disarmed and seeing a new crash loop", async () => {
      const res = await runCrashLoopFixture({
        restartCount: 5,
        state: {
          disarmed: true,
          disarmedReason: "earlier rollback",
          rolledBackReleases: [PREVIOUS_DIGEST],
        },
      });
      expect(res.status).toBe(0);
      expect(res.startCalls).toEqual([]);
      expect(res.actions).toHaveLength(1);
      expect(res.actions[0]).toMatchObject({
        action: "disarmed",
        alertOwner: true,
      });
    });

    it("refuses with recipe-changed (exit 2) when recipe file or decision bundle hash differs", async () => {
      const tamperedRecipe = await runCrashLoopFixture({ tamperRecipe: true, restartCount: 5 });
      expect(tamperedRecipe.status).toBe(2);
      expect(tamperedRecipe.dockerCalls).toEqual([]);
      expect(tamperedRecipe.startCalls).toEqual([]);
      expect(tamperedRecipe.actions).toHaveLength(1);
      expect(tamperedRecipe.actions[0]).toMatchObject({
        action: "recipe-changed",
        alertOwner: true,
      });

      const tamperedBundle = await runCrashLoopFixture({ tamperBundle: true, restartCount: 5 });
      expect(tamperedBundle.status).toBe(2);
      expect(tamperedBundle.dockerCalls).toEqual([]);
      expect(tamperedBundle.actions[0]).toMatchObject({
        action: "recipe-changed",
        alertOwner: true,
      });
    });

    it("refuses out-of-bounds or unexpected decisions from the decision container (never trusts bundle alone)", async () => {
      const evilDigest = `ghcr.io/evil/app@sha256:${"f".repeat(64)}`;
      const res = await runCrashLoopFixture({
        restartCount: 5,
        overrideDecisionJson: JSON.stringify({
          action: "rollback-once",
          fromDigest: CURRENT_DIGEST,
          toDigest: evilDigest,
          databaseStep: "keep",
          keepServers: true,
          keepDataVolumes: true,
          disarmController: true,
        }),
      });
      expect(res.status).toBe(3);
      expect(res.startCalls).toEqual([]);
      expect(res.actions[0]).toMatchObject({
        action: "refused-decision",
        alertOwner: true,
      });
    });

    it("skips silently when .start.lock is held or when a canary rollout is active", async () => {
      const locked = await runCrashLoopFixture({ lockHeld: true, restartCount: 5 });
      expect(locked.status).toBe(0);
      expect(locked.dockerCalls).toEqual([]);
      expect(locked.startCalls).toEqual([]);
      expect(locked.actions).toEqual([]);

      const canary = await runCrashLoopFixture({ canaryRunning: true, restartCount: 5 });
      expect(canary.status).toBe(0);
      expect(canary.dockerCalls.filter((c) => c.startsWith("run "))).toEqual([]);
      expect(canary.startCalls).toEqual([]);
      expect(canary.actions).toEqual([]);

      const stopped = await runCrashLoopFixture({ stopped: true, restartCount: 5 });
      expect(stopped.status).toBe(0);
      expect(stopped.dockerCalls).toEqual([]);
      expect(stopped.startCalls).toEqual([]);
      expect(stopped.actions).toEqual([]);
      expect(stopped.paused).toBeUndefined();
      expect(stopped.state).toBeUndefined();

      const cryptLocked = await runCrashLoopFixture({ cryptLocked: true, restartCount: 5 });
      expect(cryptLocked.status).toBe(0);
      expect(cryptLocked.dockerCalls).toEqual([]);
      expect(cryptLocked.startCalls).toEqual([]);
      expect(cryptLocked.actions).toEqual([]);
      expect(cryptLocked.paused).toBeUndefined();
      expect(cryptLocked.state).toBeUndefined();

      // Someone's hold, a move before its data came, and deploys paused by hand.
      for (const [path, text] of [
        [".snapshots/.held", ""],
        [".snapshots/.held", `rotation ${"a".repeat(64)}\n`],
        [".snapshots/.held", "promotion p1\n"],
        [".move.waiting", "switching\n"],
        [".controllers/paused", "{}\n"],
      ] as const) {
        const res = await runCrashLoopFixture({ files: { [path]: text }, restartCount: 5 });
        expect([path, text, res.status, res.startCalls, res.actions, res.state]).toEqual([
          path,
          text,
          0,
          [],
          [],
          undefined,
        ]);
        expect(res.dockerCalls.filter((c) => c.startsWith("run "))).toEqual([]);
      }
    });

    it("still alerts after its own rollback paused deploys and disarmed it, but not while the app is held", async () => {
      const state = {
        disarmed: true,
        disarmedReason: "earlier rollback",
        rolledBackReleases: [PREVIOUS_DIGEST],
      };
      const paused = { ".controllers/paused": "{}\n" };
      const alerted = await runCrashLoopFixture({ files: paused, restartCount: 5, state });
      expect(alerted.startCalls).toEqual([]);
      expect(alerted.actions).toMatchObject([{ action: "disarmed", alertOwner: true }]);
      const held = await runCrashLoopFixture({
        files: { ...paused, ".snapshots/.held": "promotion p1\n" },
        restartCount: 5,
        state,
      });
      expect(held.actions).toEqual([]);
    });

    it("ignores restarts from stopped containers belonging to an older release image", async () => {
      const res = await runCrashLoopFixture({
        containers: [
          { id: "old-web-cid", image: PREVIOUS_DIGEST, restarts: 12 },
          { id: "cur-web-cid", image: CURRENT_DIGEST, restarts: 2 },
        ],
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.startCalls).toEqual([]);
      expect(res.paused).toBeUndefined();
      expect(res.actions).toEqual([]);
    });

    /** A line of actions.log, as the controller writes it. */
    const logLine = (action: string, time: string) =>
      `{"time":"${time}","controller":"crash-loop","recipeHash":"${"e".repeat(64)}","action":"${action}","reason":"x","alertOwner":true,"holder":"inv-0"}\n`;
    const LOG = ".controllers/actions.log";
    const ALERTED = ".controllers/crash-loop.alerted";

    it("closes an alert once, when the controller is armed and a later release passes its health checks", async () => {
      for (const action of [
        "stop-schema-unknown",
        "stop-invalid-target",
        "already-rolled-back",
        "refused-decision",
        // Resumed by an older version, which wrote no line of it: the controller is armed again.
        "rollback-once",
        "rollback-failed",
        "disarmed",
      ]) {
        const res = await runCrashLoopFixture({
          restartCount: 0,
          files: { [LOG]: logLine(action, "2026-10-12T10:00:30Z"), [ALERTED]: "key\n" },
        });
        expect(res.status, res.stderr).toBe(0);
        expect(res.actions).toHaveLength(2);
        expect(res.actions[1]).toMatchObject({
          controller: "crash-loop",
          action: "resolved",
          alertOwner: false,
          holder: "inv-test-1",
        });
        // The same alert is said again should it come back.
        expect(existsSync(join(res.ctrlDir, "crash-loop.alerted"))).toBe(false);
        expect(res.runAgain().actions).toHaveLength(2);
      }
    });

    it("keeps an alert open for the release it is about, while disarmed, and while deploys are paused", async () => {
      const cases: FixtureRunOptions[] = [
        // The release this alert is about finished before it.
        { files: { [LOG]: logLine("stop-schema-unknown", "2026-10-12T10:01:30Z") } },
        ...[
          "rollback-once",
          "rollback-failed",
          "disarmed",
          "stop-schema-unknown",
          "recipe-changed",
        ].flatMap((action) => {
          const log = { [LOG]: logLine(action, "2026-10-12T10:00:30Z") };
          return [
            {
              files: log,
              state: { armed: false, disarmed: true, rolledBackReleases: [PREVIOUS_DIGEST] },
            },
            { files: { ...log, ".controllers/paused": "{}\n" } },
          ];
        }),
      ];
      for (const options of cases) {
        const res = await runCrashLoopFixture({ restartCount: 0, ...options });
        expect(res.status, res.stderr).toBe(0);
        expect([options, res.actions.length]).toEqual([options, 1]);
      }
    });

    it("closes a recipe-changed alert once, when the recipe matches again, also with no new release", async () => {
      const res = await runCrashLoopFixture({
        release: null,
        files: { [LOG]: logLine("recipe-changed", "2026-10-12T10:00:30Z"), [ALERTED]: "key\n" },
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.actions).toHaveLength(2);
      expect(res.actions[1]).toMatchObject({ action: "resolved", alertOwner: false });
      expect(existsSync(join(res.ctrlDir, "crash-loop.alerted"))).toBe(false);
      expect(res.runAgain().actions).toHaveLength(2);
    });

    it("says the alert from before a changed recipe again, as it was, once the recipe matches", async () => {
      // The release it is about still runs.
      const stop = logLine("stop-schema-unknown", "2026-10-12T10:01:30Z");
      const changed = logLine("recipe-changed", "2026-10-12T10:01:40Z");
      const res = await runCrashLoopFixture({
        restartCount: 0,
        files: { [LOG]: stop + changed + changed, [ALERTED]: "key\n" },
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.actionsRaw).toBe(stop + changed + changed + stop);
      expect(existsSync(join(res.ctrlDir, "crash-loop.alerted"))).toBe(false);
      expect(res.runAgain().actions).toHaveLength(4);

      // One that was closed before the recipe changed stays closed.
      const closed = logLine("resolved", "2026-10-12T10:01:35Z").replace("true", "false");
      const none = await runCrashLoopFixture({
        restartCount: 0,
        files: { [LOG]: stop + closed + changed },
      });
      expect(none.actions.at(-1)).toMatchObject({ action: "resolved", holder: "inv-test-1" });
    });

    it("closes the last alert when the controller is removed, but not while deploys are paused", async () => {
      const autoscale = `{"time":"2026-10-12T10:03:00Z","controller":"autoscale","recipeHash":"${"f".repeat(64)}","action":"scale-out","reason":"x","holder":"inv-1"}\n`;
      const alert = `${logLine("stop-schema-unknown", "2026-10-12T10:02:00Z")}${autoscale}`;
      const closed = `${alert}${logLine("resolved", "2026-10-12T10:04:00Z").replace("true", "false")}`;
      const cases: [string, string | undefined, boolean, number][] = [
        ["an open alert", alert, false, 1],
        ["paused", alert, true, 0],
        ["closed already", closed, false, 0],
        ["only the autoscaler's lines", autoscale, false, 0],
        ["no log", undefined, false, 0],
      ];
      const { apply } = crashLoopStepScripts({
        id: "crash-loop",
        title: "",
        state: "change",
        scope: "app",
        reason: "",
        params: { remove: true, apps: "shop", shared: false },
      });
      for (const [name, log, paused, lines] of cases) {
        const root = await tempDir("opscrew-crash-loop-remove-");
        const binDir = join(root, "bin");
        const ctrlDir = join(root, "srv/apps/shop/.controllers");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(ctrlDir, { recursive: true });
        writeShim(binDir, "systemctl", "exit 0");
        writeFileSync(join(ctrlDir, "crash-loop.json"), "{}\n");
        if (log !== undefined) writeFileSync(join(ctrlDir, "actions.log"), log);
        if (paused) writeFileSync(join(ctrlDir, "paused"), "{}\n");
        const run = spawnSync("sh", ["-s"], {
          input: apply
            .replace(/^PATH=/m, `PATH=${toPosixPath(binDir)}:`)
            .replaceAll("/srv/apps", `${toPosixPath(root)}/srv/apps`),
          encoding: "utf8",
        });
        expect([name, run.status, run.stderr]).toEqual([name, 0, ""]);
        expect(existsSync(join(ctrlDir, "crash-loop.json"))).toBe(false);
        expect(existsSync(join(ctrlDir, "paused"))).toBe(paused);
        const file = join(ctrlDir, "actions.log");
        expect([name, existsSync(file)]).toEqual([name, log !== undefined]);
        if (log === undefined) continue;
        const after = readFileSync(file, "utf8");
        expect(after.startsWith(log)).toBe(true);
        const added = after
          .slice(log.length)
          .split("\n")
          .filter((l) => l !== "");
        expect([name, added.length]).toEqual([name, lines]);
        if (lines === 0) continue;
        expect(JSON.parse(added[0] ?? "")).toEqual({
          time: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
          controller: "crash-loop",
          recipeHash: "e".repeat(64),
          action: "resolved",
          reason: expect.any(String),
          alertOwner: false,
          holder: "host-plan",
        });
      }
    });

    it("deduplicates repeated alert lines across consecutive 30s ticks", async () => {
      const first = await runCrashLoopFixture({
        restartCount: 4,
        prevRelease: {
          digest: PREVIOUS_DIGEST,
          finishedAt: "2026-10-12T09:00:00Z",
          finishedAtMs: 1_759_996_400_000,
          outcome: "finished",
          releaseCommandRan: true,
          migrationRecord: MIG_B,
        },
      });
      expect(first.status).toBe(0);
      expect(first.actions).toHaveLength(1);
      const second = first.runAgain();
      expect(second.status).toBe(0);
      expect(second.actions).toHaveLength(1);
    });

    it("says that it runs while a slow rollback goes on (#621)", async () => {
      const res = await runCrashLoopFixture({ restartCount: 4, startWaitsForMark: true });
      expect(res.status, res.stderr).toBe(0);
      expect(res.startCalls).toContain("marked");
      expect(res.actions).toMatchObject([{ action: "rollback-once" }]);
    });

    it("holds its lease as long as a rollback may take with deploy.healthTimeoutSeconds (#621)", async () => {
      const nowSec = 1_760_000_120;
      const res = await runCrashLoopFixture({
        desired: { ...BASE_DESIRED, healthTimeoutSeconds: 900 },
        nowSec,
        restartCount: 4,
        startExitCode: 1,
      });
      expect(res.state).toMatchObject({
        lease: { expiresAtMs: nowSec * 1000 + CRASH_LOOP_LEASE_TTL_MS + 1_800_000 },
      });
    });

    it("disarms and pauses even when start.sh fails (enforcing 'once'), while pre-action leases recover after expiry", async () => {
      const nowSec = 1_760_000_120;
      // 1. Mid-action failure (start.sh exits 1) -> disarms BEFORE start.sh, writes paused marker,
      //    and keeps unexpired lease so a failed rollback is NEVER retried automatically.
      const failed = await runCrashLoopFixture({
        nowSec,
        restartCount: 4,
        startExitCode: 1,
        holder: "inv-failed",
      });
      expect(failed.status).toBe(1);
      expect(failed.paused).toEqual({
        fromDigest: CURRENT_DIGEST,
        toDigest: PREVIOUS_DIGEST,
        pausedAt: "2026-10-12T10:02:00Z",
        reason: "crash-loop-rollback-failed",
      });
      expect(failed.state).toMatchObject({
        armed: false,
        disarmed: true,
        rolledBackReleases: [CURRENT_DIGEST],
        lease: { holder: "inv-failed", expiresAtMs: nowSec * 1000 + CRASH_LOOP_LEASE_TTL_MS },
      });
      expect(failed.actions[0]).toMatchObject({
        action: "rollback-failed",
        alertOwner: true,
      });

      // 2. Even AFTER the failed rollback's lease expires, it stays disarmed and does NOT retry start.sh.
      const afterFailedExpiry = await runCrashLoopFixture({
        nowSec: nowSec + 950,
        release: {
          digest: CURRENT_DIGEST,
          finishedAt: "2026-10-12T10:01:00Z",
          finishedAtMs: (nowSec + 950 - 60) * 1000,
          outcome: "finished",
          releaseCommandRan: false,
          migrationRecord: MIG_A,
        },
        restartCount: 4,
        state: failed.state,
        files: { [LOG]: `${JSON.stringify(failed.actions[0])}\n` },
        holder: "inv-after-fail",
      });
      expect(afterFailedExpiry.status).toBe(0);
      expect(afterFailedExpiry.startCalls).toEqual([]);
      // Its alert stays the newest line: "disarmed" wouldn't say that the rollback failed.
      expect(afterFailedExpiry.actions).toEqual(failed.actions);

      // 3. Pre-action lease left by a process killed BEFORE start.sh (still armed):
      //    skipped while lease is unexpired, then recovered once the 900s lease expires.
      const preActionState = {
        armed: true,
        disarmed: false,
        rolledBackReleases: [],
        lease: { holder: "inv-killed", expiresAtMs: nowSec * 1000 + CRASH_LOOP_LEASE_TTL_MS },
      };
      const whileLeased = await runCrashLoopFixture({
        nowSec: nowSec + 30,
        restartCount: 4,
        state: preActionState,
        holder: "inv-retry-early",
      });
      expect(whileLeased.status).toBe(0);
      expect(whileLeased.dockerCalls.filter((c) => c.startsWith("run "))).toEqual([]);
      expect(whileLeased.startCalls).toEqual([]);
      expect(whileLeased.actions).toEqual([]);

      const afterPreActionExpiry = await runCrashLoopFixture({
        nowSec: nowSec + 910,
        release: {
          digest: CURRENT_DIGEST,
          finishedAt: "2026-10-12T10:01:00Z",
          finishedAtMs: (nowSec + 910 - 60) * 1000,
          outcome: "finished",
          releaseCommandRan: false,
          migrationRecord: MIG_A,
        },
        restartCount: 4,
        state: preActionState,
        holder: "inv-recovered",
      });
      expect(afterPreActionExpiry.status).toBe(0);
      expect(afterPreActionExpiry.startCalls).toHaveLength(1);
      expect(afterPreActionExpiry.state).toMatchObject({ disarmed: true });
      expect(afterPreActionExpiry.actions[0]).toMatchObject({
        action: "rollback-once",
        holder: "inv-recovered",
      });
    });

    it("rearm script acquires .start.lock, removes paused/alerted markers, clears disarmed while preserving rolledBackReleases, and adds a resumed line to actions.log", async () => {
      const root = await tempDir("opscrew-crash-loop-rearm-");
      const binDir = join(root, "bin");
      const flockLog = join(root, "flock.log");
      const ctrlDir = join(root, "srv", "apps", "shop", ".controllers");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(ctrlDir, { recursive: true });
      writeShim(binDir, "flock", `printf '%s\\n' "$*" >> '${toPosixPath(flockLog)}'\nexit 0`);
      writeFileSync(
        join(ctrlDir, "paused"),
        `${JSON.stringify({ fromDigest: CURRENT_DIGEST, toDigest: PREVIOUS_DIGEST, pausedAt: "2026-10-12T10:02:00Z" })}\n`,
      );
      writeFileSync(join(ctrlDir, "crash-loop.alerted"), "disarmed:abc\n");
      writeFileSync(
        join(ctrlDir, "crash-loop.state.json"),
        `${JSON.stringify({ disarmed: true, disarmedReason: "rolled back", rolledBackReleases: [CURRENT_DIGEST] })}\n`,
      );
      const autoscale = `{"time":"2026-10-12T10:03:00Z","controller":"autoscale","recipeHash":"${"f".repeat(64)}","action":"scale-out","reason":"x","holder":"inv-1"}\n`;
      const before = `${logLine("rollback-once", "2026-10-12T10:02:00Z")}${autoscale}`;
      writeFileSync(join(ctrlDir, "actions.log"), before);

      const rearmStep = planCrashLoopRearm({ app: "shop" }).steps[0];
      if (rearmStep === undefined) throw new Error("expected rearm step");
      const scripts = crashLoopStepScripts(rearmStep);
      const rewrite = (s: string) =>
        s
          .replace(
            "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            `PATH=${toPosixPath(binDir)}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
          )
          .replaceAll("/srv/apps", `${toPosixPath(root)}/srv/apps`);
      const checkBefore = spawnSync("sh", ["-c", rewrite(scripts.check)], { encoding: "utf8" });
      expect(checkBefore.stdout.trim()).toBe("state=change");

      const applied = spawnSync("sh", ["-c", rewrite(scripts.apply)], { encoding: "utf8" });
      expect(applied.status, applied.stderr).toBe(0);
      expect(readFileSync(flockLog, "utf8").trim()).toBe("-w 60 9");

      const verified = spawnSync("sh", ["-c", rewrite(scripts.verify)], { encoding: "utf8" });
      expect(verified.status, verified.stderr).toBe(0);

      const checkAfter = spawnSync("sh", ["-c", rewrite(scripts.check)], { encoding: "utf8" });
      expect(checkAfter.stdout.trim()).toBe("state=in-place");

      expect(existsSync(join(ctrlDir, "paused"))).toBe(false);
      expect(existsSync(join(ctrlDir, "crash-loop.alerted"))).toBe(false);
      expect(JSON.parse(readFileSync(join(ctrlDir, "crash-loop.state.json"), "utf8"))).toEqual({
        armed: true,
        disarmed: false,
        rolledBackReleases: [CURRENT_DIGEST],
      });
      const after = readFileSync(join(ctrlDir, "actions.log"), "utf8");
      expect(after.startsWith(before)).toBe(true);
      const added = after.slice(before.length).trimEnd().split("\n");
      expect(added).toHaveLength(1);
      expect(JSON.parse(added[0] ?? "")).toEqual({
        time: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
        controller: "crash-loop",
        recipeHash: "e".repeat(64),
        action: "resumed",
        reason: expect.any(String),
        alertOwner: false,
        holder: "rollback-resume",
      });

      // Without a log it resumes all the same, and makes none.
      rmSync(join(ctrlDir, "actions.log"));
      writeFileSync(join(ctrlDir, "paused"), "{}\n");
      const without = spawnSync("sh", ["-c", rewrite(scripts.apply)], { encoding: "utf8" });
      expect([without.status, without.stderr]).toEqual([0, ""]);
      expect(existsSync(join(ctrlDir, "paused"))).toBe(false);
      expect(existsSync(join(ctrlDir, "actions.log"))).toBe(false);
    });
  },
);

describe.runIf(SH_AVAILABLE)("the mark every crash-loop run leaves (T10015)", () => {
  const NOW = 1_760_000_120;

  it("says ok when it had nothing to do, and when it rolled back", async () => {
    const calm = await runCrashLoopFixture({ restartCount: 0 });
    expect(calm.mark).toBe(`${NOW} ok ${NOW}\n`);
    const outside = await runCrashLoopFixture({ release: null });
    expect(outside.mark).toBe(`${NOW} ok ${NOW}\n`);
    const rolledBack = await runCrashLoopFixture();
    expect(rolledBack.actions.map((a) => a.action)).toEqual(["rollback-once"]);
    expect(rolledBack.mark).toBe(`${NOW} ok ${NOW}\n`);
  });

  it.each([
    ["busy", { lockHeld: true }],
    ["held", { files: { ".snapshots/.held": "" } }],
    ["held", { files: { ".move.waiting": "m-1" } }],
    ["locked", { cryptLocked: true }],
    ["canary", { canaryRunning: true }],
    ["paused", { files: { ".controllers/paused": "{}" } }],
    ["stopped", { stopped: true }],
    ["stopped", { files: { ".maintenance": "{}" } }],
    // A promotion marks the app as stopped too while it runs, so the hold is what it says.
    ["held", { stopped: true, files: { ".snapshots/.held": "promotion db:1" } }],
  ] satisfies [string, FixtureRunOptions][])(
    "says %s when it waits for that",
    async (why, opts) => {
      const run = await runCrashLoopFixture(opts);
      expect(run.status).toBe(0);
      expect(run.actions).toEqual([]);
      expect(run.mark).toBe(`${NOW} ${why} ${NOW}\n`);
    },
  );

  it("keeps since when it has said the same, and starts again when that changes", async () => {
    const first = await runCrashLoopFixture({ files: { ".snapshots/.held": "" } });
    expect(first.runAgain(30).mark).toBe(`${NOW + 30} held ${NOW}\n`);
    expect(first.runAgain(1900).mark).toBe(`${NOW + 1900} held ${NOW}\n`);
    rmSync(join(first.appDir, ".snapshots/.held"));
    expect(first.runAgain(1930).mark).toBe(`${NOW + 1930} ok ${NOW + 1930}\n`);
    // A clock that went back can't make "since" later than now, and a broken line counts for nothing.
    expect(first.runAgain(10).mark).toBe(`${NOW + 10} ok ${NOW + 10}\n`);
    writeFileSync(join(first.ctrlDir, "crash-loop.run"), "12 ok\n", "utf8");
    expect(first.runAgain(40).mark).toBe(`${NOW + 40} ok ${NOW + 40}\n`);
  });

  it("says refused or failed with the run's own exit code", async () => {
    const tampered = await runCrashLoopFixture({ tamperRecipe: true });
    expect(tampered.status).toBe(2);
    expect(tampered.mark).toBe(`${NOW} refused ${NOW}\n`);
    const failed = await runCrashLoopFixture({ startExitCode: 1 });
    expect(failed.status).toBe(1);
    expect(failed.mark).toBe(`${NOW} failed ${NOW}\n`);
  });

  it("logs a refusal that lasts when it starts, then once an hour", async () => {
    const first = await runCrashLoopFixture({ tamperRecipe: true });
    expect(first.actions).toHaveLength(1);
    expect(first.runAgain(30).actions).toHaveLength(1);
    expect(first.runAgain(3570).actions).toHaveLength(1);
    const later = first.runAgain(3600);
    expect(later.actions.map((a) => a.action)).toEqual(["recipe-changed", "recipe-changed"]);
    expect(first.runAgain(3630).actions).toHaveLength(2);
  });

  it("starts with a mark at the install, and goes with the controller", () => {
    const install = crashLoopStepScripts(
      planCrashLoop({ app: "shop", desired: BASE_DESIRED }).steps[0] as never,
    );
    expect(install.apply).toContain("crash-loop.run");
    const remove = crashLoopStepScripts(
      planCrashLoop({ app: "shop", remove: true, facts: installedFacts() }).steps[0] as never,
    );
    expect(remove.apply).toContain("crash-loop.run");
    expect(remove.check).toContain("crash-loop.run");
    expect(remove.check).toContain("crash-loop.known_hosts");
  });

  it("allows scaling down from multi-server to single-server and removes stale crash-loop.known_hosts (B1)", async () => {
    const v9Facts: CrashLoopFacts = {
      ...installedFacts(),
      version: CRASH_LOOP_MULTI_SCRIPT_VERSION,
    };
    const scaleDownPlan = planCrashLoop({ app: "shop", desired: BASE_DESIRED, facts: v9Facts });
    expect(scaleDownPlan.steps[0]?.state).toBe("change");

    // A genuinely newer CLI version (v10+) is still blocked.
    const v10Facts: CrashLoopFacts = {
      ...installedFacts(),
      version: CRASH_LOOP_MULTI_SCRIPT_VERSION + 1,
    };
    const newerPlan = planCrashLoop({ app: "shop", desired: BASE_DESIRED, facts: v10Facts });
    expect(newerPlan.steps[0]?.state).toBe("blocked");

    const step = scaleDownPlan.steps[0];
    if (step === undefined) throw new Error("expected crash-loop step");
    const scripts = crashLoopStepScripts(step);
    expect(scripts.check).toContain(`MAX_VERSION='${CRASH_LOOP_MULTI_SCRIPT_VERSION}'`);
    expect(scripts.apply).toContain(`MAX_VERSION='${CRASH_LOOP_MULTI_SCRIPT_VERSION}'`);

    // Execute check, apply, verify against a simulated multi-server install with a stale known_hosts file.
    const root = await tempDir("opscrew-crash-loop-v9-to-v8-");
    const binDir = join(root, "bin");
    const libDir = join(root, "usr/local/lib/opscrew");
    const systemdDir = join(root, "etc/systemd/system");
    const ctrlDir = join(root, "srv/apps/shop/.controllers");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(libDir, { recursive: true });
    mkdirSync(systemdDir, { recursive: true });
    mkdirSync(ctrlDir, { recursive: true });
    writeFileSync(
      join(libDir, "crash-loop.sh"),
      `#!/bin/sh\n# opscrew-crash-loop version ${CRASH_LOOP_MULTI_SCRIPT_VERSION}\n`,
    );
    const staleKh = join(ctrlDir, "crash-loop.known_hosts");
    writeFileSync(staleKh, "10.0.0.2 ssh-ed25519 AAAA_STALE\n");
    writeShim(binDir, "systemctl", "exit 0");
    writeShim(binDir, "docker", "exit 0");
    writeShim(binDir, "chown", "exit 0");
    writeShim(binDir, "install", 'for a in "$@"; do case "$a" in /*) mkdir -p "$a" ;; esac; done');
    writeShim(
      binDir,
      "stat",
      'f=""; for a in "$@"; do f="$a"; done; case "$f" in *crash-loop.sh) echo "755 root" ;; *) echo "644 root" ;; esac',
    );
    const rewrite = (s: string) =>
      s
        .replace(/^PATH=/m, `PATH=${toPosixPath(binDir)}:`)
        .replaceAll("/usr/local/lib/opscrew", toPosixPath(libDir))
        .replaceAll("/etc/systemd/system", toPosixPath(systemdDir))
        .replaceAll("/srv/apps", `${toPosixPath(root)}/srv/apps`);

    const checkBefore = spawnSync("sh", ["-c", rewrite(scripts.check)], { encoding: "utf8" });
    expect([checkBefore.status, checkBefore.stdout.trim(), checkBefore.stderr]).toEqual([
      0,
      "state=change",
      "",
    ]);

    const applyRun = spawnSync("sh", ["-c", rewrite(scripts.apply)], {
      input: scripts.payload,
      encoding: "utf8",
    });
    expect([applyRun.status, applyRun.stderr]).toEqual([0, ""]);
    expect(existsSync(staleKh)).toBe(false);

    const verifyRun = spawnSync("sh", ["-c", rewrite(scripts.verify)], { encoding: "utf8" });
    expect([verifyRun.status, verifyRun.stderr]).toEqual([0, ""]);

    const checkAfter = spawnSync("sh", ["-c", rewrite(scripts.check)], { encoding: "utf8" });
    expect([checkAfter.status, checkAfter.stdout.trim(), checkAfter.stderr]).toEqual([
      0,
      "state=in-place",
      "",
    ]);

    // If a stale known_hosts reappears, check reports state=change.
    writeFileSync(staleKh, "10.0.0.2 ssh-ed25519 AAAA_STALE\n");
    const checkStale = spawnSync("sh", ["-c", rewrite(scripts.check)], { encoding: "utf8" });
    expect([checkStale.status, checkStale.stdout.trim()]).toEqual([0, "state=change"]);
  });
});
