import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONTROLLER_DECISION_SCRIPT, CONTROLLER_DECISION_SHA256 } from "@opscrew/controllers";
import { sha256Hex } from "@opscrew/core";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { desiredFor, ownServer, SH_AVAILABLE, shSyntax } from "./__fixtures__/helpers";
import {
  CONTROLLER_DECISION_BUNDLE,
  CRASH_LOOP_CREDENTIAL_DISCLOSURE,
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
  nowSec?: number;
  nowIso?: string;
  release?: Record<string, unknown> | null;
  prevRelease?: Record<string, unknown> | null;
  envPrevious?: string | null;
  state?: Record<string, unknown> | null;
  restartCount?: number;
  imagePresent?: boolean;
  lockHeld?: boolean;
  canaryRunning?: boolean;
  tamperRecipe?: boolean;
  tamperBundle?: boolean;
  startExitCode?: number;
  overrideDecisionJson?: string;
  holder?: string;
}

async function runCrashLoopFixture(opts: FixtureRunOptions = {}) {
  const root = await tempDir("opscrew-crash-loop-");
  const binDir = join(root, "bin");
  const appsDir = join(root, "apps");
  const appDir = join(appsDir, "shop");
  const ctrlDir = join(appDir, ".controllers");
  const bundlePath = join(root, "controller-decision.mjs");
  const scriptPath = join(root, "crash-loop.sh");
  const dockerLog = join(root, "docker.log");
  const startLog = join(root, "start.log");

  mkdirSync(binDir, { recursive: true });
  mkdirSync(ctrlDir, { recursive: true });

  const scriptText = renderCrashLoopScript();
  const recipeText = crashLoopRecipeText("shop", BASE_DESIRED);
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

  // Kept .controllers/start.sh fake
  const startExit = opts.startExitCode ?? 0;
  writeFileSync(
    join(ctrlDir, "start.sh"),
    `#!/bin/sh\nprintf 'OPSCREW_CONTROLLER_ROLLBACK=%s args=%s %s\\n' "\${OPSCREW_CONTROLLER_ROLLBACK:-}" "\${1:-}" "\${2:-}" >> '${toPosixPath(startLog)}'\nexit ${startExit}\n`,
    "utf8",
  );
  chmodSync(join(ctrlDir, "start.sh"), 0o700);

  // Fake date
  writeShim(
    binDir,
    "date",
    `if [ "$*" = "-u +%Y-%m-%dT%H:%M:%SZ %s" ]; then echo '${nowIso} ${nowSec}'; exit 0; fi\nexec /usr/bin/date "$@"`,
  );

  // Fake flock
  writeShim(binDir, "flock", opts.lockHeld ? "exit 1" : "exit 0");

  // Fake docker (logs invocations and executes real Node on the mounted decision bundle!)
  const restartCount = opts.restartCount ?? 3;
  const imagePresent = opts.imagePresent !== false;
  const canaryRunning = opts.canaryRunning === true;
  const nodeBin = toPosixPath(process.execPath);
  const nodeBundleArg = bundlePath.replaceAll("\\", "/");
  const overrideLine =
    opts.overrideDecisionJson !== undefined
      ? `printf '%s\\n' '${opts.overrideDecisionJson.replaceAll("'", "'\\''")}'\n  exit 0`
      : `exec '${nodeBin}' '${nodeBundleArg}'`;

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
        echo web-cid-1
        exit 0 ;;
    esac
    exit 0 ;;
  inspect)
    echo '${restartCount}'
    exit 0 ;;
  image)
    ${imagePresent ? "exit 0" : "exit 1"} ;;
  run)
    ${overrideLine} ;;
esac
exit 0`,
  );

  const envPath = `${toPosixPath(binDir)}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  const run = spawnSync("sh", [toPosixPath(scriptPath)], {
    env: {
      ...process.env,
      PATH: envPath,
      LC_ALL: "C",
      OPSCREW_APP: "shop",
      OPSCREW_APPS_DIR: toPosixPath(appsDir),
      OPSCREW_DECISION_BUNDLE: toPosixPath(bundlePath),
      OPSCREW_RECIPE_SHA256: expectedRecipeSha,
      OPSCREW_BUNDLE_SHA256: expectedBundleSha,
      OPSCREW_NODE_IMAGE: NODE_IMAGE,
      INVOCATION_ID: opts.holder ?? "inv-test-1",
    },
    encoding: "utf8",
    timeout: 20_000,
  });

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
  };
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
      expect(installScripts.payload).toBeDefined();

      const removeStep = planCrashLoop({ app: "shop", remove: true }).steps[0];
      if (removeStep === undefined) throw new Error("expected remove step");
      const removeScripts = crashLoopStepScripts(removeStep);
      expect(shSyntax(removeScripts.check)).toEqual({ ok: true, stderr: "" });
      expect(shSyntax(removeScripts.apply)).toEqual({ ok: true, stderr: "" });
      expect(shSyntax(removeScripts.verify)).toEqual({ ok: true, stderr: "" });

      const rearmStep = planCrashLoopRearm({ app: "shop" }).steps[0];
      if (rearmStep === undefined) throw new Error("expected rearm step");
      const rearmScripts = crashLoopStepScripts(rearmStep);
      expect(shSyntax(rearmScripts.check)).toEqual({ ok: true, stderr: "" });
      expect(shSyntax(rearmScripts.apply)).toEqual({ ok: true, stderr: "" });
      expect(shSyntax(rearmScripts.verify)).toEqual({ ok: true, stderr: "" });
    }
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

      // Isolated decision container call: --rm -i --network none --read-only, pinned Node image, NO Docker socket
      const runCall = res.dockerCalls.find((c) => c.startsWith("run "));
      expect(runCall).toBeDefined();
      expect(runCall).toContain("--rm");
      expect(runCall).toContain("-i");
      expect(runCall).toContain("--network none");
      expect(runCall).toContain("--read-only");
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
    });

    it("preserves lease after crashed rollback and recovers once the lease expires", async () => {
      const nowSec = 1_760_000_120;
      // 1. Mid-action failure (start.sh exits 1) -> keeps unexpired lease in state file
      const crashed = await runCrashLoopFixture({
        nowSec,
        restartCount: 4,
        startExitCode: 1,
        holder: "inv-crashed",
      });
      expect(crashed.status).toBe(1);
      expect(crashed.paused).toBeUndefined();
      expect(crashed.state).toMatchObject({
        disarmed: false,
        lease: { holder: "inv-crashed", expiresAtMs: nowSec * 1000 + 120_000 },
      });
      expect(crashed.actions[0]).toMatchObject({
        action: "rollback-failed",
        alertOwner: true,
      });

      // 2. Concurrent / retry run BEFORE lease expiry -> skips silently
      const whileLeased = await runCrashLoopFixture({
        nowSec: nowSec + 30,
        restartCount: 4,
        state: crashed.state,
        holder: "inv-retry-early",
      });
      expect(whileLeased.status).toBe(0);
      expect(whileLeased.dockerCalls.filter((c) => c.startsWith("run "))).toEqual([]);
      expect(whileLeased.startCalls).toEqual([]);
      expect(whileLeased.actions).toEqual([]);

      // 3. Run AFTER lease expiry -> recovers lease and executes rollback-once
      const afterExpiry = await runCrashLoopFixture({
        nowSec: nowSec + 130,
        release: {
          digest: CURRENT_DIGEST,
          finishedAt: "2026-10-12T10:01:00Z",
          finishedAtMs: (nowSec - 60) * 1000,
          outcome: "finished",
          releaseCommandRan: false,
          migrationRecord: MIG_A,
        },
        restartCount: 4,
        state: crashed.state,
        holder: "inv-recovered",
      });
      expect(afterExpiry.status).toBe(0);
      expect(afterExpiry.startCalls).toHaveLength(1);
      expect(afterExpiry.state).toMatchObject({ disarmed: true });
      expect(afterExpiry.actions[0]).toMatchObject({
        action: "rollback-once",
        holder: "inv-recovered",
      });
    });

    it("rearm script removes paused marker and clears disarmed while preserving rolledBackReleases and actions.log", async () => {
      const root = await tempDir("opscrew-crash-loop-rearm-");
      const ctrlDir = join(root, "srv", "apps", "shop", ".controllers");
      mkdirSync(ctrlDir, { recursive: true });
      writeFileSync(
        join(ctrlDir, "paused"),
        `${JSON.stringify({ fromDigest: CURRENT_DIGEST, toDigest: PREVIOUS_DIGEST, pausedAt: "2026-10-12T10:02:00Z" })}\n`,
      );
      writeFileSync(
        join(ctrlDir, "crash-loop.state.json"),
        `${JSON.stringify({ disarmed: true, disarmedReason: "rolled back", rolledBackReleases: [CURRENT_DIGEST] })}\n`,
      );
      writeFileSync(join(ctrlDir, "actions.log"), '{"action":"rollback-once"}\n');

      const rearmStep = planCrashLoopRearm({ app: "shop" }).steps[0];
      if (rearmStep === undefined) throw new Error("expected rearm step");
      const scripts = crashLoopStepScripts(rearmStep);
      const rewrite = (s: string) => s.replaceAll("/srv/apps", `${toPosixPath(root)}/srv/apps`);
      const checkBefore = spawnSync("sh", ["-c", rewrite(scripts.check)], { encoding: "utf8" });
      expect(checkBefore.stdout.trim()).toBe("state=change");

      const applied = spawnSync("sh", ["-c", rewrite(scripts.apply)], { encoding: "utf8" });
      expect(applied.status, applied.stderr).toBe(0);

      const verified = spawnSync("sh", ["-c", rewrite(scripts.verify)], { encoding: "utf8" });
      expect(verified.status, verified.stderr).toBe(0);

      const checkAfter = spawnSync("sh", ["-c", rewrite(scripts.check)], { encoding: "utf8" });
      expect(checkAfter.stdout.trim()).toBe("state=in-place");

      expect(existsSync(join(ctrlDir, "paused"))).toBe(false);
      expect(JSON.parse(readFileSync(join(ctrlDir, "crash-loop.state.json"), "utf8"))).toEqual({
        armed: true,
        disarmed: false,
        rolledBackReleases: [CURRENT_DIGEST],
      });
      expect(readFileSync(join(ctrlDir, "actions.log"), "utf8")).toBe(
        '{"action":"rollback-once"}\n',
      );
    });
  },
);
