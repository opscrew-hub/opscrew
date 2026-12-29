import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONTROLLER_DECISION_SCRIPT, CONTROLLER_DECISION_SHA256 } from "@opscrew/controllers";
import { sha256Hex } from "@opscrew/core";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { desiredFor, ownServer, SH_AVAILABLE, shSyntax } from "./__fixtures__/helpers";
import {
  AUTOSCALE_CREDENTIAL_DISCLOSURE,
  AUTOSCALE_LEASE_TTL_MS,
  AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION,
  AUTOSCALE_SCRIPT_VERSION,
  AUTOSCALE_V1_NO_SAVINGS_NOTICE,
  autoscaleCredentialDisclosure,
  autoscaleFileHashes,
  autoscaleRecipeText,
  autoscaleServiceDropInText,
  autoscaleStep,
  autoscaleStepScripts,
  autoscaleTimerDropInText,
  parseAutoscaleFacts,
  planAutoscale,
  renderAutoscaleScript,
} from "./autoscale";
import { COPY_CONTROL_KNOWN_HOSTS_REL, COPY_CONTROL_PRIVATE_KEY_REL } from "./copy-control";
import { crashLoopStepScripts } from "./crash-loop";
import type { AutoscaleFacts } from "./facts";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { planHost, planTeardown, planUndo } from "./plan";
import type { DesiredWebAutoscale as DesiredAutoscale } from "./types";

const APP_IMAGE = `ghcr.io/acme/shop@sha256:${"7".repeat(64)}`;
const NODE_IMAGE = `node:24-alpine@sha256:${"1".repeat(64)}`;
const COPY_KEY_SHA = "e".repeat(64);
const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForWeb2";
const KNOWN_HOSTS = `10.99.0.12 ${HOST_KEY}\n`;

const BASE_DESIRED: DesiredAutoscale = {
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
      sustainedSeconds: 180,
    },
  ],
  monthlyBudgetCap: { amount: 50, currency: "EUR" },
  allowScaleInRemoval: true,
  pricing: {
    billing: "kept",
    monthlyTotal: 20,
    currency: "EUR",
    asOf: "2026-10-12",
    provider: "hetzner",
    serverType: "cx22",
  },
  copies: [
    {
      name: "web-2",
      address: "10.99.0.12",
      sshPort: 22,
      hostKey: HOST_KEY,
    },
  ],
  drainSeconds: 30,
  healthCheckPath: "/healthz",
  healthCheckIntervalSeconds: 5,
  primaryHost: "app",
  copyKeySha256: COPY_KEY_SHA,
  timerIntervalSec: 60,
  nodeImage: NODE_IMAGE,
};

function installedFacts(app = "shop", desired: DesiredAutoscale = BASE_DESIRED): AutoscaleFacts {
  const hashes = autoscaleFileHashes();
  const recipeSha = sha256Hex(autoscaleRecipeText(app, desired));
  const dropInSha = sha256Hex(
    autoscaleServiceDropInText({
      app,
      recipeSha256: recipeSha,
      bundleSha256: hashes.bundle,
      copyKeySha256: desired.copyKeySha256,
      nodeImage: desired.nodeImage,
    }),
  );
  const timerDropInSha = sha256Hex(autoscaleTimerDropInText(app, desired.timerIntervalSec));
  return {
    version: AUTOSCALE_SCRIPT_VERSION,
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
      },
    ],
  };
}

function writeShim(binDir: string, name: string, body: string): void {
  const path = join(binDir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(path, 0o755);
}

function toPosixPath(p: string): string {
  const normalized = p.replaceAll("\\", "/");
  return /^[A-Za-z]:\//.test(normalized)
    ? `/${normalized[0]?.toLowerCase()}${normalized.slice(2)}`
    : normalized;
}

interface CopyFixtureState {
  running: boolean;
  cpuPercent: number | null;
  memoryPercent: number | null;
  unreachable?: boolean;
  healthy?: boolean;
  /** It answers its health check once the controller slept this long. */
  healthyAfterSec?: number;
  /** How its copy command ends for a start and a stop: 75 while something else is at work there. */
  exitCode?: number;
}

interface AutoscaleFixtureOptions {
  desired?: DesiredAutoscale;
  nowSec?: number;
  nowIso?: string;
  primaryCpuPercent?: number | null;
  primaryMemoryPercent?: number | null;
  copies?: Record<string, CopyFixtureState>;
  activeCopies?: string[];
  state?: Record<string, unknown> | null;
  lockHeld?: boolean;
  paused?: boolean;
  /** What the first line of `.snapshots/.held` says; "" for a restore. */
  held?: string;
  /** A move's marker (`.move.waiting`). */
  move?: string;
  /** `container`: a canary runs. `proxy`: only kamal-proxy still has one. */
  canary?: "container" | "proxy";
  stopped?: boolean;
  /** `opscrew maintenance on` closed the app (feature 107). */
  closed?: boolean;
  cryptLocked?: boolean;
  tamperRecipe?: boolean;
  tamperBundle?: boolean;
  startUpstreamsExitCode?: number;
  /** How many of the first `start.sh upstreams` calls fail. */
  startUpstreamsFails?: number;
  /** Replaces `docker run` decision output while keeping recipe/bundle SHA checks active. */
  decisionOverride?: Record<string, unknown>;
  /** What `.controllers/actions.log` holds already. */
  log?: string;
  /** What `.controllers/autoscale.alerted` holds: the refusals that were said and last. */
  alerted?: string;
  /** The run's id, as systemd gives it. */
  invocation?: string;
}

async function runAutoscaleFixture(opts: AutoscaleFixtureOptions = {}) {
  const desired = opts.desired ?? BASE_DESIRED;
  const root = await tempDir("opscrew-autoscale-");
  const binDir = join(root, "bin");
  const appsDir = join(root, "apps");
  const appDir = join(appsDir, "shop");
  const ctrlDir = join(appDir, ".controllers");
  const lockDir = join(root, "lock-state");
  const bundlePath = join(root, "controller-decision.mjs");
  const scriptPath = join(root, "autoscale.sh");
  const eventsLog = join(root, "events.log");

  mkdirSync(binDir, { recursive: true });
  mkdirSync(ctrlDir, { recursive: true });
  mkdirSync(lockDir, { recursive: true });

  const scriptText = renderAutoscaleScript();
  const recipeText = autoscaleRecipeText("shop", desired);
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
    join(ctrlDir, "autoscale.json"),
    opts.tamperRecipe ? recipeText.replace('"maxCopies": 2', '"maxCopies": 9') : recipeText,
    "utf8",
  );
  writeFileSync(join(appDir, COPY_CONTROL_PRIVATE_KEY_REL), "DUMMY-TEST-KEY\n", "utf8");
  writeFileSync(join(appDir, COPY_CONTROL_KNOWN_HOSTS_REL), KNOWN_HOSTS, "utf8");

  if (opts.activeCopies !== undefined) {
    writeFileSync(join(ctrlDir, "active-copies"), `${opts.activeCopies.join("\n")}\n`, "utf8");
  }
  if (opts.paused) {
    writeFileSync(join(ctrlDir, "paused"), "paused\n", "utf8");
  }
  writeFileSync(join(appDir, ".env"), `APP_IMAGE=${APP_IMAGE}\nOTHER=1\n`, "utf8");
  if (opts.held !== undefined) {
    mkdirSync(join(appDir, ".snapshots"), { recursive: true });
    writeFileSync(join(appDir, ".snapshots/.held"), opts.held, "utf8");
  }
  if (opts.move !== undefined) writeFileSync(join(appDir, ".move.waiting"), opts.move, "utf8");
  if (opts.closed) writeFileSync(join(appDir, ".maintenance"), "{}", "utf8");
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
  if (opts.state !== undefined && opts.state !== null) {
    writeFileSync(join(ctrlDir, "autoscale.state.json"), `${JSON.stringify(opts.state)}\n`, "utf8");
  }

  const nowSec = opts.nowSec ?? 1_760_000_600;
  const nowIso = opts.nowIso ?? "2026-10-12T10:10:00Z";

  // Kept .controllers/start.sh fake: models OPSCREW_CONTROLLER_LOCKED=1 bypass only for upstreams.
  const startExit = opts.startUpstreamsExitCode ?? 0;
  writeFileSync(
    join(ctrlDir, "start.sh"),
    `#!/bin/sh
if [ "\${OPSCREW_CONTROLLER_LOCKED:-}" != 1 ] || [ "\${1:-}" != upstreams ]; then
  flock -n 7 || { echo "deadlock: .start.lock already held" >&2; exit 99; }
fi
active=""
if [ -f '${toPosixPath(join(ctrlDir, "active-copies"))}' ]; then
  active="$(tr '\\n' ',' < '${toPosixPath(join(ctrlDir, "active-copies"))}' | sed 's/,$//')"
fi
printf 'start.sh:%s:locked=%s:active=%s\\n' "\${1:-}" "\${OPSCREW_CONTROLLER_LOCKED:-}" "$active" >> '${toPosixPath(eventsLog)}'
if [ "$(grep -c '^start.sh:' '${toPosixPath(eventsLog)}')" -le ${opts.startUpstreamsFails ?? 0} ]; then exit 1; fi
exit ${startExit}
`,
    "utf8",
  );
  chmodSync(join(ctrlDir, "start.sh"), 0o700);

  // Fake date, which a later run can move.
  const clock = join(root, "clock");
  writeFileSync(clock, `${nowIso} ${nowSec}\n`, "utf8");
  const slept = join(root, "slept");
  const atStart = join(root, "state-at-start.json");
  writeFileSync(slept, "0\n", "utf8");
  writeShim(
    binDir,
    "date",
    `case "$*" in
  "-u +%Y-%m-%dT%H:%M:%SZ %s") cat '${toPosixPath(clock)}' ;;
  +%s) echo $(( $(cut -d ' ' -f 2 '${toPosixPath(clock)}') + $(cat '${toPosixPath(slept)}') )) ;;
  *) exec /usr/bin/date "$@" ;;
esac`,
  );

  // Fake sleep (records seconds into events.log without waiting)
  writeShim(
    binDir,
    "sleep",
    `printf 'sleep:%s\\n' "$1" >> '${toPosixPath(eventsLog)}'
echo $(( $(cat '${toPosixPath(slept)}') + $1 )) > '${toPosixPath(slept)}'
exit 0`,
  );

  // Conflict-modeling flock fake
  if (opts.lockHeld) {
    mkdirSync(join(lockDir, "held"), { recursive: true });
  }
  writeShim(
    binDir,
    "flock",
    `mkdir '${toPosixPath(lockDir)}/held' 2>/dev/null || exit 1
exit 0`,
  );

  // Fake curl for copy health checks
  const copiesMap = opts.copies ?? {
    "10.99.0.12": { running: false, cpuPercent: 0, memoryPercent: 0, healthy: true },
  };
  const curlCases = Object.entries(copiesMap)
    .map(
      ([addr, state]) =>
        `  *://${addr}:*) printf 'curl:%s\\n' "$url" >> '${toPosixPath(eventsLog)}'; ${state.healthyAfterSec === undefined ? "" : `[ "$(cat '${toPosixPath(slept)}')" -ge ${state.healthyAfterSec} ] || exit 22; `}exit ${state.healthy === false ? 22 : 0} ;;`,
    )
    .join("\n");
  writeShim(
    binDir,
    "curl",
    `url=""
for a in "$@"; do url="$a"; done
case "$url" in
${curlCases}
  *) printf 'curl:%s\\n' "$url" >> '${toPosixPath(eventsLog)}'; exit 0 ;;
esac`,
  );

  // Fake ssh for copy-control commands (stats / start / stop)
  const sshCases = Object.entries(copiesMap)
    .map(([addr, state]) => {
      if (state.unreachable) {
        return `  deploy@${addr}) printf 'ssh:%s:%s:unreachable\\n' "$target" "$cmd" >> '${toPosixPath(eventsLog)}'; exit 255 ;;`;
      }
      const statusJson = JSON.stringify({ running: state.running });
      const statsJson = JSON.stringify({
        running: state.running,
        cpuPercent: state.cpuPercent,
        memoryPercent: state.memoryPercent,
      });
      return `  deploy@${addr})
    printf 'ssh:%s:%s\\n' "$target" "$cmd" >> '${toPosixPath(eventsLog)}'
    case "$cmd" in start*) cp '${toPosixPath(join(ctrlDir, "autoscale.state.json"))}' '${toPosixPath(atStart)}' ;; esac
    case "$cmd" in
      status) printf '%s\\n' '${statusJson}' ;;
      stats) printf '%s\\n' '${statsJson}' ;;
      'start ${APP_IMAGE}' | stop) exit ${state.exitCode ?? 0} ;;
      *) exit 2 ;;
    esac
    ;;`;
    })
    .join("\n");
  writeShim(
    binDir,
    "ssh",
    `# Without -n, ssh reads the list its caller's loop still goes through.
case " $* " in *" -n "*) ;; *) cat > /dev/null ;; esac
target=""
cmd=""
for a in "$@"; do
  case "$a" in
    deploy@*) target="$a" ;;
    stats|start*|stop|status) cmd="$a" ;;
  esac
done
case "$target" in
${sshCases}
  *) printf 'ssh:unexpected:%s:%s\\n' "$target" "$cmd" >> '${toPosixPath(eventsLog)}'; exit 1 ;;
esac`,
  );

  // Fake docker: supports `docker ps`, `docker stats --no-stream`, and `docker run` (invokes real Node on bundle)
  const primaryCpu = opts.primaryCpuPercent !== undefined ? opts.primaryCpuPercent : 15;
  const primaryMem = opts.primaryMemoryPercent !== undefined ? opts.primaryMemoryPercent : 30;
  const nodeBin = toPosixPath(process.execPath);
  const nodeBundleArg = bundlePath.replaceAll("\\", "/");
  const statsOut =
    primaryCpu === null && primaryMem === null
      ? ""
      : `${primaryCpu ?? "--"}% ${primaryMem ?? "--"}%`;

  const dockerRunAction =
    opts.decisionOverride !== undefined
      ? `printf '%s\\n' '${JSON.stringify(opts.decisionOverride).replaceAll("'", "'\\''")}'`
      : `exec '${nodeBin}' '${nodeBundleArg}'`;
  writeShim(
    binDir,
    "docker",
    `case "$1" in
  compose)
    echo 'primary-cid-1'
    ;;
  ps)
    case "$*" in
      *service=canary*) ${opts.canary === "container" ? "echo canary-1" : ":"} ;;
      *service=app-proxy*) echo proxy-1 ;;
    esac
    ;;
  exec)
    echo '{"shop": {"targets": ["app-1:3000"], "rollout": {"enabled": ${opts.canary === "proxy"}, "targets": []}}}'
    ;;
  stats)
    echo '${statsOut}'
    ;;
  run)
    ${dockerRunAction}
    ;;
  *)
    exit 0
    ;;
esac`,
  );

  if (opts.log !== undefined) writeFileSync(join(ctrlDir, "actions.log"), opts.log, "utf8");
  if (opts.alerted !== undefined) {
    writeFileSync(join(ctrlDir, "autoscale.alerted"), opts.alerted, "utf8");
  }

  const env = {
    ...process.env,
    PATH: `${toPosixPath(binDir)}:${process.env.PATH ?? ""}`,
    ...(opts.invocation !== undefined ? { INVOCATION_ID: opts.invocation } : {}),
    OPSCREW_APP: "shop",
    OPSCREW_APPS_DIR: toPosixPath(appsDir),
    OPSCREW_UNLOCKED_DIR: toPosixPath(unlockedDir),
    OPSCREW_DECISION_BUNDLE: toPosixPath(bundlePath),
    OPSCREW_RECIPE_SHA256: expectedRecipeSha,
    OPSCREW_BUNDLE_SHA256: expectedBundleSha,
    OPSCREW_COPY_KEY_SHA256: desired.copyKeySha256,
    OPSCREW_NODE_IMAGE: desired.nodeImage,
  };

  // Each run has an id of its own, as systemd gives it. The machine the tests run on may have one in
  // its environment, which would make them all one run.
  let runs = 0;
  const run = () =>
    spawnSync("sh", [toPosixPath(scriptPath)], {
      env: { ...env, INVOCATION_ID: opts.invocation ?? `run-${++runs}` },
      encoding: "utf8",
      timeout: 60_000,
    });
  const res = run();
  /** The mark a run left (ADR 0042, "one hold", point 3). */
  const mark = () => {
    const path = join(ctrlDir, "autoscale.run");
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  };
  /** Runs it again `later` seconds after the first run; the log's lines and its mark then. */
  const again = (later: number) => {
    const at = nowSec + later;
    writeFileSync(clock, `${new Date(at * 1000).toISOString().slice(0, 19)}Z ${at}\n`, "utf8");
    // The kernel frees the lock when a run ends.
    if (!opts.lockHeld) rmSync(join(lockDir, "held"), { recursive: true, force: true });
    const { status } = run();
    const log = existsSync(actionsPath) ? readFileSync(actionsPath, "utf8").trim() : "";
    return {
      status,
      mark: mark(),
      actions: log === "" ? [] : log.split("\n").map((l) => JSON.parse(l) as { action: string }),
    };
  };

  const actionsPath = join(ctrlDir, "actions.log");
  const statePath = join(ctrlDir, "autoscale.state.json");
  const activePath = join(ctrlDir, "active-copies");

  const actions = existsSync(actionsPath)
    ? readFileSync(actionsPath, "utf8")
        .trim()
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
    : [];
  const state = existsSync(statePath)
    ? (JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>)
    : null;
  const activeCopies = existsSync(activePath)
    ? readFileSync(activePath, "utf8")
        .trim()
        .split("\n")
        .filter((l) => l !== "")
    : null;
  const events = existsSync(eventsLog)
    ? readFileSync(eventsLog, "utf8")
        .trim()
        .split("\n")
        .filter((l) => l !== "")
    : [];

  return {
    exitCode: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    actions,
    state,
    /** Its state file when it started a copy. */
    stateAtStart: existsSync(atStart)
      ? (JSON.parse(readFileSync(atStart, "utf8")) as Record<string, unknown>)
      : undefined,
    activeCopies,
    events,
    mark: mark(),
    again,
    appDir,
    ctrlDir,
    root,
  };
}

describe("autoscale controller recipe, plan, and hash binding", () => {
  it("discloses ADR 0042 D3/D4 notices plainly", () => {
    expect(AUTOSCALE_CREDENTIAL_DISCLOSURE).toContain("no cloud, GitHub or registry credential");
    expect(AUTOSCALE_CREDENTIAL_DISCLOSURE).toContain("copy command for this app");
    expect(AUTOSCALE_CREDENTIAL_DISCLOSURE).toContain("docker group");
    expect(AUTOSCALE_V1_NO_SAVINGS_NOTICE).toContain("saves no money");
    // With servers on demand a cloud credential is on `app`, and the text may not say otherwise.
    const pool = autoscaleCredentialDisclosure(true);
    expect(pool).not.toContain("no cloud");
    expect(pool).toMatch(/token of the pool's own project.*only root can read.*docker group/);
    // What holds the pool alone, as its provider calls it.
    expect(autoscaleCredentialDisclosure(true, "project")).toBe(pool);
    expect(autoscaleCredentialDisclosure(true, "data centre")).toBe(
      pool.replace("the pool's own project", "the pool's own data centre"),
    );
    expect(autoscaleCredentialDisclosure(false)).toBe(AUTOSCALE_CREDENTIAL_DISCLOSURE);
  });

  it("writes top-level cooldownSeconds and zero secrets in autoscale.json", () => {
    const recipe = JSON.parse(autoscaleRecipeText("shop", BASE_DESIRED)) as {
      schemaVersion: number;
      controller: string;
      cooldownSeconds: number;
      policy: Record<string, unknown>;
    };
    expect(recipe.schemaVersion).toBe(1);
    expect(recipe.controller).toBe("autoscale");
    expect(recipe.cooldownSeconds).toBe(300);
    expect(recipe.policy.app).toBe("shop");
    expect(recipe.policy.minCopies).toBe(1);
    expect(recipe.policy.maxCopies).toBe(2);
    expect(recipe.policy.allowScaleInRemoval).toBe(true);
    expect(JSON.stringify(recipe)).not.toContain("PRIVATE KEY");
  });

  it("hashes every policy bound, pricing table, copy list, and copy key into hostPlanHash", () => {
    const basePlan = planAutoscale({ app: "shop", desired: BASE_DESIRED });
    const baseHash = hostPlanHash(basePlan);

    const mutations: Array<[string, DesiredAutoscale]> = [
      ["minCopies", { ...BASE_DESIRED, minCopies: 2 }],
      ["maxCopies", { ...BASE_DESIRED, maxCopies: 3 }],
      ["cooldownSeconds", { ...BASE_DESIRED, cooldownSeconds: 600 }],
      [
        "triggers",
        {
          ...BASE_DESIRED,
          triggers: [
            { metric: "cpu_percent", scaleOutAbove: 80, scaleInBelow: 20, sustainedSeconds: 180 },
          ],
        },
      ],
      ["monthlyBudgetCap", { ...BASE_DESIRED, monthlyBudgetCap: { amount: 75, currency: "EUR" } }],
      ["allowScaleInRemoval", { ...BASE_DESIRED, allowScaleInRemoval: false }],
      [
        "pricing.monthlyTotal",
        {
          ...BASE_DESIRED,
          pricing: {
            billing: "kept",
            provider: "hetzner",
            serverType: "cx22",
            monthlyTotal: 25,
            currency: "EUR",
            asOf: "2026-10-12",
          },
        },
      ],
      [
        "pricing.asOf",
        {
          ...BASE_DESIRED,
          pricing: {
            billing: "kept",
            provider: "hetzner",
            serverType: "cx22",
            monthlyTotal: 20,
            currency: "EUR",
            asOf: "2026-10-13",
          },
        },
      ],
      [
        "copies",
        {
          ...BASE_DESIRED,
          copies: [{ name: "web-2", address: "10.99.0.13", sshPort: 22 }],
        },
      ],
      ["drainSeconds", { ...BASE_DESIRED, drainSeconds: 45 }],
      ["healthCheckPath", { ...BASE_DESIRED, healthCheckPath: "/ready" }],
      ["copyKeySha256", { ...BASE_DESIRED, copyKeySha256: "f".repeat(64) }],
      ["timerIntervalSec", { ...BASE_DESIRED, timerIntervalSec: 30 }],
      ["nodeImage", { ...BASE_DESIRED, nodeImage: `node:24-alpine@sha256:${"2".repeat(64)}` }],
    ];

    for (const [label, mutated] of mutations) {
      const nextHash = hostPlanHash(planAutoscale({ app: "shop", desired: mutated }));
      expect(nextHash, `changing ${label} must change hostPlanHash`).not.toBe(baseHash);
    }
  });

  it("plans in-place when installed facts match and blocks on newer server script version", () => {
    const inPlace = autoscaleStep(installedFacts(), "shop", BASE_DESIRED);
    expect(inPlace?.state).toBe("in-place");

    const newerFacts: AutoscaleFacts = {
      ...installedFacts(),
      version: AUTOSCALE_PROVIDER_LB_SCRIPT_VERSION + 1,
    };
    const blocked = autoscaleStep(newerFacts, "shop", BASE_DESIRED);
    expect(blocked?.state).toBe("blocked");
    expect(blocked?.reason).toContain("newer than this OpsCrew CLI");
  });

  it("integrates into planHost, planTeardown, and planUndo", async () => {
    const fake = await ownServer();
    const facts = await inspectHost(fake);
    const desired = desiredFor(fake);
    facts.autoscale = installedFacts(desired.app, BASE_DESIRED);
    const setupPlan = planHost(facts, { ...desired, autoscale: BASE_DESIRED }, "opscrew provision");
    expect(setupPlan.steps.find((s) => s.id === "autoscale")?.state).toBe("in-place");

    // A plan that scales installs the controller by a host plan of its own: this one leaves it.
    const removed = planHost(facts, desired, "opscrew provision");
    expect(removed.steps.find((s) => s.id === "autoscale")?.params.remove).toBe(true);
    const apart = planHost(facts, { ...desired, autoscaleApart: true }, "opscrew provision");
    expect(apart.steps.some((s) => s.id === "autoscale")).toBe(false);

    const teardownPlan = planTeardown(
      facts,
      { app: desired.app, projectId: desired.projectId, deleteData: false },
      "opscrew destroy",
    );
    const removeStep = teardownPlan.steps.find((s) => s.id === "autoscale");
    expect(removeStep?.state).toBe("change");
    expect(removeStep?.params.remove).toBe(true);

    const undoPlan = planUndo(facts, { repositoryUrl: desired.repositoryUrl }, "opscrew destroy");
    expect(undoPlan.steps.find((s) => s.id === "autoscale")?.params.remove).toBe(true);
  });

  it("parses autoscale inspect output cleanly", () => {
    const hashes = autoscaleFileHashes();
    const out = [
      `version ${AUTOSCALE_SCRIPT_VERSION}`,
      `script 755 root ${hashes.script}`,
      `bundle 644 root ${hashes.bundle}`,
      `service 644 root ${hashes.service}`,
      `timer 644 root ${hashes.timer}`,
      `app shop dropIn 644 root ${"a".repeat(64)}`,
      `app shop timerDropIn 644 root ${"b".repeat(64)}`,
      `app shop recipe 644 root ${"c".repeat(64)}`,
      "app shop timer yes yes",
    ].join("\n");
    const parsed = parseAutoscaleFacts(out);
    expect(parsed.version).toBe(AUTOSCALE_SCRIPT_VERSION);
    expect(parsed.instances).toHaveLength(1);
    expect(parsed.instances[0]?.app).toBe("shop");
    expect(parsed.instances[0]?.timer).toEqual({ enabled: true, active: true });
  });

  it.skipIf(!SH_AVAILABLE)("passes sh -n syntax checks for controller and step scripts", () => {
    shSyntax(renderAutoscaleScript());
    const installPlan = planAutoscale({ app: "shop", desired: BASE_DESIRED });
    const installScripts = autoscaleStepScripts(installPlan.steps[0]!);
    shSyntax(installScripts.check);
    shSyntax(installScripts.apply);
    shSyntax(installScripts.verify);

    const removePlan = planAutoscale({ app: "shop", remove: true, facts: installedFacts() });
    const removeScripts = autoscaleStepScripts(removePlan.steps[0]!);
    shSyntax(removeScripts.check);
    shSyntax(removeScripts.apply);
    shSyntax(removeScripts.verify);

    // Also verify crash-loop removal script still passes sh -n after shared-bundle guard.
    const clRemove = crashLoopStepScripts({
      id: "crash-loop",
      title: "Remove crash-loop",
      scope: "shared",
      state: "change",
      params: { remove: true, apps: "shop", shared: true },
    });
    shSyntax(clRemove.check);
    shSyntax(clRemove.apply);
    shSyntax(clRemove.verify);
  });
});

describe.skipIf(!SH_AVAILABLE)("autoscale.sh real-shell execution", () => {
  it("stays noop when metrics are within bounds and writes no actions.log entry", async () => {
    const res = await runAutoscaleFixture({
      primaryCpuPercent: 40,
      primaryMemoryPercent: 35,
      activeCopies: [],
    });
    expect(
      res.exitCode,
      `${res.stderr} actions=${JSON.stringify(res.actions)} events=${JSON.stringify(res.events)}`,
    ).toBe(0);
    expect(res.actions).toEqual([]);
    expect(res.events.some((e) => e.includes(":start") || e.includes(":stop"))).toBe(false);
    expect(res.events.some((e) => e.startsWith("start.sh:"))).toBe(false);
    expect(res.state).not.toBeNull();
  });

  it("scales out when sustained CPU exceeds scaleOutAbove: start -> health check -> active-copies -> start.sh upstreams -> actions.log", async () => {
    const nowSec = 1_760_000_600;
    const res = await runAutoscaleFixture({
      nowSec,
      primaryCpuPercent: 85,
      primaryMemoryPercent: 40,
      activeCopies: [],
      copies: {
        "10.99.0.12": { running: false, cpuPercent: 0, memoryPercent: 0, healthy: true },
      },
      state: {
        cpuHotSinceMs: (nowSec - 240) * 1000,
      },
    });
    expect(
      res.exitCode,
      `${res.stderr} actions=${JSON.stringify(res.actions)} events=${JSON.stringify(res.events)}`,
    ).toBe(0);
    expect(res.activeCopies).toEqual(["web-2"]);
    expect(res.actions).toHaveLength(1);
    expect(res.actions[0]?.controller).toBe("autoscale");
    expect(res.actions[0]?.action).toBe("scale-out");
    expect(res.actions[0]?.copies).toEqual(["web-2"]);

    // Verify exact scale-out order: ssh start -> curl health -> start.sh upstreams
    const startIdx = res.events.indexOf(`ssh:deploy@10.99.0.12:start ${APP_IMAGE}`);
    const curlIdx = res.events.findIndex((e) =>
      e.startsWith("curl:http://10.99.0.12:18090/healthz"),
    );
    const upstreamsIdx = res.events.findIndex(
      (e) => e === "start.sh:upstreams:locked=1:active=web-2",
    );
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(curlIdx).toBeGreaterThan(startIdx);
    expect(upstreamsIdx).toBeGreaterThan(curlIdx);
  });

  it("skips silently during cooldown without appending to actions.log", async () => {
    const nowSec = 1_760_000_600;
    const res = await runAutoscaleFixture({
      nowSec,
      primaryCpuPercent: 90,
      activeCopies: [],
      state: {
        lastScaleAtMs: (nowSec - 60) * 1000,
        cpuHotSinceMs: (nowSec - 240) * 1000,
      },
    });
    expect(
      res.exitCode,
      `${res.stderr} actions=${JSON.stringify(res.actions)} events=${JSON.stringify(res.events)}`,
    ).toBe(0);
    expect(res.actions).toEqual([]);
    expect(res.events.some((e) => e.includes(":start"))).toBe(false);
  });

  it("scales in in exact ADR 0042 order: active-copies -> start.sh upstreams -> drain sleep -> ssh stop -> actions.log", async () => {
    const nowSec = 1_760_000_600;
    const res = await runAutoscaleFixture({
      nowSec,
      primaryCpuPercent: 10,
      primaryMemoryPercent: 20,
      activeCopies: ["web-2"],
      copies: {
        "10.99.0.12": { running: true, cpuPercent: 12, memoryPercent: 18, healthy: true },
      },
      state: {
        cpuCoolSinceMs: (nowSec - 240) * 1000,
      },
    });
    expect(
      res.exitCode,
      `${res.stderr} actions=${JSON.stringify(res.actions)} events=${JSON.stringify(res.events)}`,
    ).toBe(0);
    expect(res.activeCopies).toEqual([]);
    expect(res.actions).toHaveLength(1);
    expect(res.actions[0]?.action).toBe("scale-in");
    expect(res.actions[0]?.copies).toEqual([]);

    // Drain wait is drainSeconds (30) + 2 * healthCheckIntervalSeconds (10) = 40s.
    const upstreamsIdx = res.events.findIndex((e) => e === "start.sh:upstreams:locked=1:active=");
    const sleepIdx = res.events.findIndex((e) => e === "sleep:40");
    const stopIdx = res.events.findIndex((e) => e === "ssh:deploy@10.99.0.12:stop");
    expect(upstreamsIdx).toBeGreaterThanOrEqual(0);
    expect(sleepIdx).toBeGreaterThan(upstreamsIdx);
    expect(stopIdx).toBeGreaterThan(sleepIdx);
  });

  it("does not scale in when a copy metric is missing (null)", async () => {
    const nowSec = 1_760_000_600;
    const res = await runAutoscaleFixture({
      nowSec,
      primaryCpuPercent: 10,
      activeCopies: ["web-2"],
      copies: {
        "10.99.0.12": { running: true, cpuPercent: null, memoryPercent: 18, healthy: true },
      },
      state: {
        cpuCoolSinceMs: (nowSec - 240) * 1000,
      },
    });
    expect(
      res.exitCode,
      `${res.stderr} actions=${JSON.stringify(res.actions)} events=${JSON.stringify(res.events)}`,
    ).toBe(0);
    expect(res.activeCopies).toEqual(["web-2"]);
    expect(res.actions).toEqual([]);
    expect(res.events.some((e) => e.includes(":stop"))).toBe(false);
  });

  it("refuses scale-out with refused-budget and alertOwner when monthlyBudgetCap is exceeded", async () => {
    const nowSec = 1_760_000_600;
    const tightBudget: DesiredAutoscale = {
      ...BASE_DESIRED,
      billing: "per-copy",
      monthlyBudgetCap: { amount: 25, currency: "EUR" },
      pricing: {
        billing: "per-copy",
        unitMonthlyCost: 20,
        fixedMonthlyCost: 0,
        currency: "EUR",
        asOf: "2026-10-12",
        provider: "hetzner",
        serverType: "cx22",
      },
    };
    const res = await runAutoscaleFixture({
      desired: tightBudget,
      nowSec,
      primaryCpuPercent: 90,
      activeCopies: [],
      state: {
        cpuHotSinceMs: (nowSec - 240) * 1000,
      },
    });
    expect(
      res.exitCode,
      `${res.stderr} actions=${JSON.stringify(res.actions)} events=${JSON.stringify(res.events)}`,
    ).toBe(0);
    expect(res.activeCopies).toEqual([]);
    expect(res.actions).toHaveLength(1);
    expect(res.actions[0]?.action).toBe("refused-budget");
    expect(res.actions[0]?.alertOwner).toBe(true);
    expect(res.events.some((e) => e.includes(":start"))).toBe(false);
  });

  it("records refused-state when a copy is unreachable and alerts once past cooldown", async () => {
    const nowSec = 1_760_000_600;
    const first = await runAutoscaleFixture({
      nowSec,
      primaryCpuPercent: 85,
      activeCopies: [],
      copies: {
        "10.99.0.12": { running: false, cpuPercent: null, memoryPercent: null, unreachable: true },
      },
    });
    expect(first.exitCode, first.stderr).toBe(0);
    expect(first.actions).toHaveLength(1);
    expect(first.actions[0]?.action).toBe("refused-state");
    expect(first.actions[0]?.alertOwner).toBeUndefined();

    const sustained = await runAutoscaleFixture({
      nowSec,
      primaryCpuPercent: 85,
      activeCopies: [],
      copies: {
        "10.99.0.12": { running: false, cpuPercent: null, memoryPercent: null, unreachable: true },
      },
      state: {
        unreachableSinceMs: (nowSec - 400) * 1000,
      },
    });
    expect(sustained.exitCode, sustained.stderr).toBe(0);
    expect(sustained.actions).toHaveLength(1);
    expect(sustained.actions[0]?.action).toBe("refused-state");
    expect(sustained.actions[0]?.alertOwner).toBe(true);
    expect(sustained.events.some((e) => e.includes(":start"))).toBe(false);
  });

  it("refuses tampered recipe and tampered decision bundle with recipe-changed", async () => {
    const tamperedRecipe = await runAutoscaleFixture({ tamperRecipe: true });
    expect(tamperedRecipe.exitCode).not.toBe(0);
    expect(tamperedRecipe.actions).toHaveLength(1);
    expect(tamperedRecipe.actions[0]?.action).toBe("recipe-changed");
    expect(tamperedRecipe.actions[0]?.alertOwner).toBe(true);
    expect(tamperedRecipe.events).toEqual([]);

    const tamperedBundle = await runAutoscaleFixture({ tamperBundle: true });
    expect(tamperedBundle.exitCode).not.toBe(0);
    expect(tamperedBundle.actions).toHaveLength(1);
    expect(tamperedBundle.actions[0]?.action).toBe("recipe-changed");
    expect(tamperedBundle.events).toEqual([]);
  });

  it("skips silently when .stopped exists in the app folder (T7907)", async () => {
    const res = await runAutoscaleFixture({
      stopped: true,
      primaryCpuPercent: 95,
      activeCopies: [],
    });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.events).toEqual([]);
    expect(res.actions).toEqual([]);
    expect(res.state).toBeNull();
  });

  it("skips silently when .crypt exists and /run/opscrew/unlocked/<app> is missing (T8116)", async () => {
    const res = await runAutoscaleFixture({
      cryptLocked: true,
      primaryCpuPercent: 95,
      activeCopies: [],
    });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.events).toEqual([]);
    expect(res.actions).toEqual([]);
    expect(res.state).toBeNull();
  });

  it.each<[string, AutoscaleFixtureOptions]>([
    ["a restore holds the app", { held: "" }],
    ["a rotation holds it", { held: `rotation ${"a".repeat(64)}\n` }],
    ["a promotion holds it", { held: "promotion p1\n" }],
    ["a move has not copied its data yet", { move: "switching\n" }],
    ["its deploys are paused", { paused: true }],
    ["a canary runs", { canary: "container" }],
    ["kamal-proxy still sends requests to a canary", { canary: "proxy" }],
  ])("changes nothing while %s", async (_what, opts) => {
    const res = await runAutoscaleFixture({ ...opts, primaryCpuPercent: 95, activeCopies: [] });
    expect({ ...res, ctrlDir: "", root: "", stdout: "" }).toMatchObject({
      exitCode: 0,
      stderr: "",
      actions: [],
      state: null,
      activeCopies: [],
      events: [],
    });
  });

  it("leaves a copy where a deploy or a hold is at work, without an alert or a cooldown", async () => {
    const nowSec = 1_760_000_600;
    const hotSince = (nowSec - 240) * 1000;
    const out = await runAutoscaleFixture({
      nowSec,
      primaryCpuPercent: 85,
      activeCopies: [],
      copies: { "10.99.0.12": { running: false, cpuPercent: 0, memoryPercent: 0, exitCode: 75 } },
      state: { cpuHotSinceMs: hotSince },
    });
    expect([out.exitCode, out.stderr, out.actions, out.activeCopies]).toEqual([0, "", [], []]);
    expect(out.events).toContain(`ssh:deploy@10.99.0.12:start ${APP_IMAGE}`);
    expect(out.events.some((e) => e.startsWith("start.sh:"))).toBe(false);
    // The next run asks again at once: the load still counts from where it began.
    expect(out.state).toMatchObject({ cpuHotSinceMs: hotSince });
    expect(out.state).not.toHaveProperty("lastScaleAtMs");
    expect(out.state).not.toHaveProperty("lease");

    const lastScaleAtMs = (nowSec - 4000) * 1000;
    const down: AutoscaleFixtureOptions = {
      nowSec,
      primaryCpuPercent: 10,
      activeCopies: ["web-2"],
      copies: { "10.99.0.12": { running: true, cpuPercent: 12, memoryPercent: 18, exitCode: 75 } },
      state: { cpuCoolSinceMs: hotSince, lastScaleAtMs },
    };
    const back = await runAutoscaleFixture(down);
    expect([back.exitCode, back.stderr, back.actions]).toEqual([0, "", []]);
    expect(back.activeCopies).toEqual(["web-2"]);
    expect(back.events.filter((e) => e.startsWith("start.sh:"))).toEqual([
      "start.sh:upstreams:locked=1:active=",
      "start.sh:upstreams:locked=1:active=web-2",
    ]);
    expect(back.state).toMatchObject({ cpuCoolSinceMs: hotSince, lastScaleAtMs });
    expect(back.state).not.toHaveProperty("lease");
  });

  it("alerts when a copy without figures holds back a scale-out for the whole cooldown", async () => {
    const nowSec = 1_760_000_600;
    const three: DesiredAutoscale = {
      ...BASE_DESIRED,
      statelessCopies: ["web-2", "web-3"],
      maxCopies: 3,
      copies: [
        { name: "web-2", address: "10.99.0.12", sshPort: 22 },
        { name: "web-3", address: "10.99.0.13", sshPort: 22 },
      ],
    };
    const run = (primaryCpuPercent: number, state: Record<string, unknown>) =>
      runAutoscaleFixture({
        desired: three,
        nowSec,
        primaryCpuPercent,
        activeCopies: ["web-2"],
        copies: {
          "10.99.0.12": { running: true, cpuPercent: null, memoryPercent: null },
          "10.99.0.13": { running: false, cpuPercent: 0, memoryPercent: 0 },
        },
        state,
      });
    const first = await run(95, {});
    expect([first.exitCode, first.stderr, first.actions]).toEqual([0, "", []]);
    expect(first.state).toMatchObject({ noFiguresSinceMs: nowSec * 1000 });

    const later = await run(95, { noFiguresSinceMs: (nowSec - 300) * 1000 });
    expect(later.actions).toMatchObject([{ action: "refused-state", alertOwner: true }]);
    expect(later.actions[0]?.reason).toBe(
      "No CPU or memory figures come from web-2, so the web copies can't scale out. Check that the app's container runs there, then its Docker.",
    );
    // Without load it holds nothing back, and the time starts anew.
    const calm = await run(40, { noFiguresSinceMs: (nowSec - 300) * 1000 });
    expect(calm.actions).toEqual([]);
    expect(calm.state).not.toHaveProperty("noFiguresSinceMs");
  });

  /** Runs one after another on one log; the actions each of them added. */
  const actionsOfRuns = async (steps: AutoscaleFixtureOptions[], before = "") => {
    let [log, alerted] = [before, ""];
    const added: unknown[][] = [];
    for (const [i, step] of steps.entries()) {
      const run = { activeCopies: [], primaryCpuPercent: 50, log, alerted, invocation: `run-${i}` };
      const res = await runAutoscaleFixture({ ...run, ...step });
      const file = (name: string) => {
        const path = join(res.ctrlDir, name);
        return existsSync(path) ? readFileSync(path, "utf8") : "";
      };
      const now = file("actions.log");
      expect(now.startsWith(log)).toBe(true);
      added.push(res.actions.slice(log.split("\n").length - 1).map((a) => a.action));
      [log, alerted] = [now, file("autoscale.alerted")];
    }
    return added;
  };
  const alertLine = (holder: string) =>
    `{"time":"2026-10-12T10:00:00Z","controller":"autoscale","recipeHash":"${"e".repeat(64)}","action":"refused-state","reason":"x","holder":"${holder}","alertOwner":true}\n`;

  it("closes each alert once it recovered, and says it again when it comes back", async () => {
    const nowSec = 1_760_000_600;
    const hot = { nowSec, primaryCpuPercent: 90, state: { cpuHotSinceMs: (nowSec - 240) * 1000 } };
    const copy = (state: Partial<CopyFixtureState>) => ({
      "10.99.0.12": { running: false, cpuPercent: 0, memoryPercent: 0, ...state },
    });
    const faults: [string, AutoscaleFixtureOptions][] = [
      ["refused-state", { nowSec, copies: copy({ unreachable: true }) }],
      [
        "refused-state",
        {
          nowSec,
          copies: copy({ unreachable: true }),
          state: { unreachableSinceMs: (nowSec - 400) * 1000 },
        },
      ],
      [
        "refused-budget",
        { ...hot, desired: { ...BASE_DESIRED, monthlyBudgetCap: { amount: 1, currency: "EUR" } } },
      ],
      // This alert and the decision to change nothing come in one run.
      [
        "refused-state",
        {
          nowSec,
          primaryCpuPercent: null,
          primaryMemoryPercent: null,
          state: { noFiguresSinceMs: (nowSec - 300) * 1000 },
        },
      ],
      ["recipe-changed", { tamperRecipe: true }],
      ["recipe-changed", { tamperBundle: true }],
      ["refused-state", { decisionOverride: { action: "x" } }],
      ["refused-state", { ...hot, copies: copy({ exitCode: 1 }) }],
      ["refused-state", { ...hot, copies: copy({ healthy: false }) }],
    ];
    for (const [action, fault] of faults) {
      expect([fault, await actionsOfRuns([fault, fault, {}, {}, fault, {}])]).toEqual([
        fault,
        [[action], [], ["resumed"], [], [action], ["resumed"]],
      ]);
    }
  }, 600_000);

  it("keeps an alert open until the next attempt, or while a copy that should be off still runs", async () => {
    const nowSec = 1_760_000_600;
    const since = (sec: number) => (nowSec - sec) * 1000;
    const running = {
      "10.99.0.12": { running: true, cpuPercent: 10, memoryPercent: 10, healthy: true },
    };
    const two = { nowSec, activeCopies: ["web-2"], copies: running, primaryCpuPercent: 10 };
    const open: AutoscaleFixtureOptions[] = [
      // Each failed start waits for the load to last, then for the cooldown, before the next.
      { nowSec, primaryCpuPercent: 90 },
      {
        nowSec,
        primaryCpuPercent: 90,
        state: { cpuHotSinceMs: since(240), lastScaleAtMs: since(60) },
      },
      { ...two },
      { nowSec, copies: running },
    ];
    for (const run of open) {
      expect([run, await actionsOfRuns([run], alertLine("run-x"))]).toEqual([run, [[]]]);
    }
    const over: AutoscaleFixtureOptions[] = [
      {},
      { nowSec, primaryCpuPercent: 10 },
      { ...two, primaryCpuPercent: 90 },
      { ...two, desired: { ...BASE_DESIRED, allowScaleInRemoval: false } },
      // Hot, with every copy there is.
      {
        ...two,
        primaryCpuPercent: 90,
        copies: { "10.99.0.12": { running: true, cpuPercent: 90, memoryPercent: 10 } },
      },
    ];
    for (const run of over) {
      expect([run, await actionsOfRuns([run], alertLine("run-x"))]).toEqual([run, [["resumed"]]]);
    }
    // A worker that an earlier recipe scaled: nothing here scales workers.
    expect(await actionsOfRuns([{}, {}], alertLine("run-x:reports"))).toEqual([["resumed"], []]);
  }, 600_000);

  it("stops a copy that never served, once the front proxy surely doesn't send to it, and starts it again later", async () => {
    const nowSec = 1_760_000_600;
    const hot = {
      nowSec,
      activeCopies: [],
      primaryCpuPercent: 90,
      state: { cpuHotSinceMs: (nowSec - 240) * 1000 },
    };
    const ill = {
      "10.99.0.12": { running: false, cpuPercent: 0, memoryPercent: 0, healthy: false },
    };
    const start = `ssh:deploy@10.99.0.12:start ${APP_IMAGE}`;
    const stop = "ssh:deploy@10.99.0.12:stop";
    const without = "start.sh:upstreams:locked=1:active=";
    const cases: [AutoscaleFixtureOptions, string[]][] = [
      [{ copies: ill }, [start, without, stop]],
      // The proxy may have taken the new list all the same: its requests end first.
      [{ startUpstreamsFails: 1 }, [start, `${without}web-2`, without, "sleep:40", stop]],
      // Nobody knows what the proxy does: the copy goes on.
      [{ startUpstreamsExitCode: 1 }, [start, `${without}web-2`, without]],
      [{ copies: ill, startUpstreamsExitCode: 1 }, [start, without]],
    ];
    for (const [fault, events] of cases) {
      const res = await runAutoscaleFixture({ ...hot, ...fault });
      expect(res.exitCode).toBe(1);
      expect(res.actions).toMatchObject([{ action: "refused-state", alertOwner: true }]);
      expect(res.activeCopies).toEqual([]);
      const seen = res.events.filter((e) => !/^(curl:|sleep:2$)|:(status|stats)$/.test(e));
      expect([fault, seen]).toEqual([fault, events]);
    }
    const again = await runAutoscaleFixture({
      ...hot,
      state: { ...hot.state, lastScaleAtMs: (nowSec - 300) * 1000 },
      log: alertLine("run-x"),
    });
    expect(again.events).toContain(start);
    expect(again.actions.at(-1)).toMatchObject({ action: "scale-out" });
    expect(again.activeCopies).toEqual(["web-2"]);
  }, 600_000);

  it("gives a copy the plan's deploy.healthTimeoutSeconds, and the run and its lease that much longer (#621)", async () => {
    const nowSec = 1_760_000_600;
    const slow = {
      nowSec,
      activeCopies: [],
      primaryCpuPercent: 90,
      state: { cpuHotSinceMs: (nowSec - 240) * 1000 },
      copies: {
        "10.99.0.12": { running: false, cpuPercent: 0, memoryPercent: 0, healthyAfterSec: 240 },
      },
    };
    const short = await runAutoscaleFixture(slow);
    expect(short.actions).toMatchObject([{ action: "refused-state" }]);
    const desired = (healthTimeoutSeconds: number) => ({ ...BASE_DESIRED, healthTimeoutSeconds });
    const waits = await runAutoscaleFixture({ ...slow, desired: desired(300) });
    expect(waits.exitCode, waits.stderr).toBe(0);
    expect(waits.actions).toMatchObject([{ action: "scale-out" }]);
    expect(waits.activeCopies).toEqual(["web-2"]);
    const over = await runAutoscaleFixture({ ...slow, desired: desired(120) });
    expect(over.actions).toMatchObject([{ action: "refused-state" }]);

    // Another run's lease lasts as long as its wait may.
    const ends = nowSec * 1000 + AUTOSCALE_LEASE_TTL_MS;
    expect(short.stateAtStart).toMatchObject({ lease: { expiresAtMs: ends } });
    expect(waits.stateAtStart).toMatchObject({ lease: { expiresAtMs: ends + 300_000 } });

    const plain = planAutoscale({ app: "shop", desired: BASE_DESIRED });
    const plan = planAutoscale({ app: "shop", desired: desired(300) });
    expect(hostPlanHash(plan)).not.toBe(hostPlanHash(plain));
    expect(plain.steps[0]?.params).not.toHaveProperty("healthTimeoutSeconds");
    expect(plan.steps[0]?.params).toMatchObject({ healthTimeoutSeconds: 300 });
    expect(autoscaleRecipeText("shop", BASE_DESIRED)).not.toContain("healthTimeoutSeconds");
    const dropIn = {
      app: "shop",
      recipeSha256: "a".repeat(64),
      bundleSha256: "b".repeat(64),
      copyKeySha256: COPY_KEY_SHA,
      nodeImage: NODE_IMAGE,
    };
    expect(autoscaleServiceDropInText(dropIn)).not.toContain("TimeoutStartSec");
    expect(autoscaleServiceDropInText({ ...dropIn, healthTimeoutSeconds: 300 })).toContain(
      "TimeoutStartSec=1200\n",
    );
    const pool = { ...dropIn, healthTimeoutSeconds: 300, pool: { interface: "wg-opscrew1" } };
    // The rounds of the copies made on demand get it too.
    expect(autoscaleServiceDropInText(pool)).toContain("TimeoutStartSec=3900\n");
    expect(autoscaleServiceDropInText({ ...pool, healthTimeoutSeconds: undefined })).toContain(
      "TimeoutStartSec=2700\n",
    );
  }, 600_000);

  it("updates the front proxy before it closes an alert, and only then", async () => {
    const calls = async (options: AutoscaleFixtureOptions) => {
      const res = await runAutoscaleFixture({
        activeCopies: ["web-2"],
        copies: { "10.99.0.12": { running: true, cpuPercent: 50, memoryPercent: 10 } },
        primaryCpuPercent: 50,
        ...options,
      });
      expect(res.exitCode).toBe(0);
      return [
        res.events.filter((e) => e.startsWith("start.sh:")),
        res.actions.slice(options.log === undefined ? 0 : 1).map((a) => a.action),
      ];
    };
    const update = ["start.sh:upstreams:locked=1:active=web-2"];
    const log = alertLine("run-x");
    expect(await calls({ log })).toEqual([update, ["resumed"]]);
    // It still leaves a copy out, so the alert stays.
    expect(await calls({ log, startUpstreamsExitCode: 1 })).toEqual([update, []]);
    // Nothing is open: the proxy is left alone.
    expect(await calls({})).toEqual([[], []]);
    const closed = log.replace("refused-state", "resumed").replace(',"alertOwner":true', "");
    expect(await calls({ log: closed })).toEqual([[], []]);
  }, 600_000);

  it("tries a front proxy update that failed again only after the cooldown, but at once for a new attempt", async () => {
    const nowSec = 1_760_000_600;
    const run = async (at: number, options: AutoscaleFixtureOptions) => {
      const res = await runAutoscaleFixture({
        nowSec: nowSec + at,
        activeCopies: [],
        primaryCpuPercent: 50,
        log: alertLine("run-x"),
        ...options,
      });
      expect([res.exitCode, res.stderr]).toEqual([0, ""]);
      const updates = res.events.filter((e) => e.startsWith("start.sh:")).length;
      return { state: res.state, seen: [updates, res.actions.slice(1).map((a) => a.action)] };
    };
    const failed = await run(0, { startUpstreamsExitCode: 1 });
    expect(failed.seen).toEqual([1, []]);
    expect(failed.state).toMatchObject({ upstreamsTriedAtMs: nowSec * 1000 });
    expect(failed.state).not.toHaveProperty("lease");

    // The alert stays, and the time isn't put off by the runs between.
    let state = failed.state;
    for (const at of [60, 299]) {
      const waits = await run(at, { state });
      expect(waits.seen).toEqual([0, []]);
      expect(waits.state).toMatchObject({ upstreamsTriedAtMs: nowSec * 1000 });
      state = waits.state;
    }
    const still = await run(300, { state, startUpstreamsExitCode: 1 });
    expect(still.seen).toEqual([1, []]);
    expect(still.state).toMatchObject({ upstreamsTriedAtMs: (nowSec + 300) * 1000 });
    const works = await run(300, { state });
    expect(works.seen).toEqual([1, ["resumed"]]);
    expect(works.state).not.toHaveProperty("upstreamsTriedAtMs");
    // The server's clock was set back.
    expect((await run(-60, { state })).seen).toEqual([1, ["resumed"]]);

    const attempt = await run(60, {
      primaryCpuPercent: 90,
      state: { ...state, cpuHotSinceMs: (nowSec - 240) * 1000 },
    });
    expect(attempt.seen).toEqual([1, ["scale-out"]]);
    expect(attempt.state).not.toHaveProperty("upstreamsTriedAtMs");
  }, 600_000);

  it("honors live lease left by another run and proceeds once lease expires", async () => {
    const nowSec = 1_760_000_600;
    const liveLease = await runAutoscaleFixture({
      nowSec,
      primaryCpuPercent: 90,
      activeCopies: [],
      state: {
        cpuHotSinceMs: (nowSec - 240) * 1000,
        lease: {
          holder: "other-run",
          expiresAtMs: nowSec * 1000 + 300_000,
        },
      },
    });
    expect(liveLease.exitCode).toBe(0);
    expect(liveLease.actions).toHaveLength(1);
    expect(liveLease.actions[0]?.action).toBe("refused-state");
    expect(liveLease.actions[0]?.reason).toContain('held by "other-run"');
    expect(liveLease.events.some((e) => e.includes(":start"))).toBe(false);
    expect((liveLease.state?.lease as { holder?: string } | undefined)?.holder).toBe("other-run");

    const expiredLease = await runAutoscaleFixture({
      nowSec,
      primaryCpuPercent: 90,
      activeCopies: [],
      state: {
        cpuHotSinceMs: (nowSec - 240) * 1000,
        lease: {
          holder: "crashed-run",
          expiresAtMs: nowSec * 1000 - AUTOSCALE_LEASE_TTL_MS - 60_000,
        },
      },
    });
    expect(expiredLease.exitCode, expiredLease.stderr).toBe(0);
    expect(expiredLease.actions).toHaveLength(1);
    expect(expiredLease.actions[0]?.action).toBe("scale-out");
  });

  it("exits 0 silently when .start.lock is held by a deploy or paused sentinel exists", async () => {
    const locked = await runAutoscaleFixture({
      lockHeld: true,
      primaryCpuPercent: 90,
      activeCopies: [],
    });
    expect(locked.exitCode).toBe(0);
    expect(locked.actions).toEqual([]);
    expect(locked.events).toEqual([]);

    const paused = await runAutoscaleFixture({
      paused: true,
      primaryCpuPercent: 90,
      activeCopies: [],
    });
    expect(paused.exitCode).toBe(0);
    expect(paused.actions).toEqual([]);
    expect(paused.events).toEqual([]);
  });

  it("removal starts stopped copies, deletes active-copies, restores upstreams, keeps actions.log and shared bundle if crash-loop exists", async () => {
    const root = await tempDir("opscrew-autoscale-remove-");
    const binDir = join(root, "bin");
    const appsDir = join(root, "apps");
    const appDir = join(appsDir, "shop");
    const ctrlDir = join(appDir, ".controllers");
    const libDir = join(root, "lib");
    const unitDir = join(root, "units");
    const logPath = join(root, "remove.log");

    mkdirSync(binDir, { recursive: true });
    mkdirSync(ctrlDir, { recursive: true });
    mkdirSync(libDir, { recursive: true });
    mkdirSync(unitDir, { recursive: true });

    writeFileSync(
      join(ctrlDir, "autoscale.json"),
      autoscaleRecipeText("shop", BASE_DESIRED),
      "utf8",
    );
    writeFileSync(join(ctrlDir, "autoscale.state.json"), "{}\n", "utf8");
    writeFileSync(join(ctrlDir, "active-copies"), "app\n", "utf8");
    writeFileSync(join(ctrlDir, "actions.log"), '{"action":"scale-out"}\n', "utf8");
    writeFileSync(join(appDir, COPY_CONTROL_PRIVATE_KEY_REL), "DUMMY-KEY\n", "utf8");
    writeFileSync(join(appDir, COPY_CONTROL_KNOWN_HOSTS_REL), KNOWN_HOSTS, "utf8");
    writeFileSync(
      join(ctrlDir, "start.sh"),
      `#!/bin/sh\nprintf 'start.sh:%s\\n' "$1" >> '${toPosixPath(logPath)}'\n`,
      "utf8",
    );
    chmodSync(join(ctrlDir, "start.sh"), 0o700);

    // Fake shared files (including crash-loop.sh so bundle must be preserved!)
    const autoScript = join(libDir, "autoscale.sh");
    const crashScript = join(libDir, "crash-loop.sh");
    const bundleFile = join(libDir, "controller-decision.mjs");
    const svcUnit = join(unitDir, "opscrew-autoscale@.service");
    const tmrUnit = join(unitDir, "opscrew-autoscale@.timer");
    for (const f of [autoScript, crashScript, bundleFile, svcUnit, tmrUnit]) {
      writeFileSync(f, "stub\n", "utf8");
    }

    writeFileSync(join(appDir, ".env"), `APP_IMAGE=${APP_IMAGE}\n`, "utf8");
    writeShim(binDir, "systemctl", "exit 0");
    writeShim(binDir, "flock", "exit 0");
    writeShim(
      binDir,
      "ssh",
      `target=""; cmd=""
for a in "$@"; do
  case "$a" in deploy@*) target="$a" ;; start*) cmd="$a" ;; esac
done
printf 'ssh:%s:%s\\n' "$target" "$cmd" >> '${toPosixPath(logPath)}'`,
    );

    const removePlan = planAutoscale({ app: "shop", remove: true, facts: installedFacts() });
    const scripts = autoscaleStepScripts(removePlan.steps[0]!);
    const patchedApply = scripts.apply
      .replace(
        "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        `PATH='${toPosixPath(binDir)}':/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
      )
      .replaceAll("'/srv/apps'", `'${toPosixPath(appsDir)}'`)
      .replaceAll("'/usr/local/lib/opscrew/autoscale.sh'", `'${toPosixPath(autoScript)}'`)
      .replaceAll("'/usr/local/lib/opscrew/crash-loop.sh'", `'${toPosixPath(crashScript)}'`)
      .replaceAll(
        "'/usr/local/lib/opscrew/controller-decision.mjs'",
        `'${toPosixPath(bundleFile)}'`,
      )
      .replaceAll("'/etc/systemd/system/opscrew-autoscale@.service'", `'${toPosixPath(svcUnit)}'`)
      .replaceAll("'/etc/systemd/system/opscrew-autoscale@.timer'", `'${toPosixPath(tmrUnit)}'`)
      .replaceAll(
        '"/etc/systemd/system/opscrew-autoscale@',
        `"${toPosixPath(unitDir)}/opscrew-autoscale@`,
      );

    const res = spawnSync("sh", ["-s"], {
      input: patchedApply,
      env: { ...process.env, PATH: `${toPosixPath(binDir)}:${process.env.PATH ?? ""}` },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(join(ctrlDir, "autoscale.json"))).toBe(false);
    expect(existsSync(join(ctrlDir, "autoscale.state.json"))).toBe(false);
    expect(existsSync(join(ctrlDir, "active-copies"))).toBe(false);
    expect(existsSync(join(ctrlDir, "actions.log"))).toBe(true);
    expect(existsSync(autoScript)).toBe(false);
    // crash-loop.sh still exists, so shared controller-decision.mjs MUST be kept!
    expect(existsSync(bundleFile)).toBe(true);
    const log = readFileSync(logPath, "utf8").trim().split("\n");
    expect(log).toEqual([`ssh:deploy@10.99.0.12:start ${APP_IMAGE}`, "start.sh:upstreams"]);
  });

  it("asks every copy, not only the first: ssh never reads the list of them", async () => {
    const copy = { running: true, cpuPercent: 40, memoryPercent: 40, healthy: true };
    const names = ["web-2", "web-3", "web-4"];
    const res = await runAutoscaleFixture({
      desired: {
        ...BASE_DESIRED,
        statelessCopies: names,
        maxCopies: 4,
        copies: names.map((name, i) => ({ name, address: `10.99.0.${12 + i}`, sshPort: 22 })),
      },
      activeCopies: names,
      copies: { "10.99.0.12": copy, "10.99.0.13": copy, "10.99.0.14": copy },
    });
    expect({ exitCode: res.exitCode, stderr: res.stderr }).toEqual({ exitCode: 0, stderr: "" });
    for (const command of ["status", "stats"]) {
      const asked = res.events.filter((e) => e.startsWith("ssh:") && e.endsWith(`:${command}`));
      expect(new Set(asked)).toEqual(
        new Set(["12", "13", "14"].map((n) => `ssh:deploy@10.99.0.${n}:${command}`)),
      );
    }
  });

  it("refuses out-of-bounds scale-out and scale-in decisions independently (never trusts decision bundle alone, ADR 0042 D2)", async () => {
    const twoCopyDesired: DesiredAutoscale = {
      ...BASE_DESIRED,
      statelessCopies: ["web-2", "web-3"],
      minCopies: 1,
      maxCopies: 2,
      copies: [
        { name: "web-2", address: "10.99.0.12", sshPort: 22 },
        { name: "web-3", address: "10.99.0.13", sshPort: 22 },
      ],
    };

    // 1. scale-out past maxCopies (web-2 already active -> total 2 == maxCopies 2 -> adding web-3 would be 3 > 2)
    const pastMax = await runAutoscaleFixture({
      desired: twoCopyDesired,
      activeCopies: ["web-2"],
      copies: {
        "10.99.0.12": { running: true, cpuPercent: 90, memoryPercent: 50, healthy: true },
        "10.99.0.13": { running: false, cpuPercent: 0, memoryPercent: 0, healthy: true },
      },
      decisionOverride: { action: "scale-out", ensureCopy: "web-3", reason: "buggy evaluator" },
    });
    expect(pastMax.exitCode).toBe(1);
    expect(pastMax.actions).toHaveLength(1);
    expect(pastMax.actions[0]?.action).toBe("refused-state");
    expect(pastMax.actions[0]?.alertOwner).toBe(true);
    expect(pastMax.actions[0]?.reason).toContain("maxCopies (2)");
    expect(pastMax.events.some((e) => e.includes(":start") || e.startsWith("start.sh:"))).toBe(
      false,
    );

    // 2. scale-out of a copy that is already active (even when maxCopies allows more)
    const alreadyActive = await runAutoscaleFixture({
      desired: { ...twoCopyDesired, maxCopies: 3 },
      activeCopies: ["web-2"],
      copies: {
        "10.99.0.12": { running: true, cpuPercent: 90, memoryPercent: 50, healthy: true },
        "10.99.0.13": { running: false, cpuPercent: 0, memoryPercent: 0, healthy: true },
      },
      decisionOverride: { action: "scale-out", ensureCopy: "web-2", reason: "duplicate start" },
    });
    expect(alreadyActive.exitCode).toBe(1);
    expect(alreadyActive.actions[0]?.action).toBe("refused-state");
    expect(alreadyActive.actions[0]?.alertOwner).toBe(true);
    expect(alreadyActive.actions[0]?.reason).toContain("already active");
    expect(alreadyActive.events.some((e) => e.includes(":start"))).toBe(false);

    // 3. scale-in below minCopies (minCopies=2, web-2 active -> removing web-2 leaves 1 < 2)
    const belowMin = await runAutoscaleFixture({
      desired: { ...BASE_DESIRED, minCopies: 2, maxCopies: 2 },
      activeCopies: ["web-2"],
      copies: {
        "10.99.0.12": { running: true, cpuPercent: 5, memoryPercent: 10, healthy: true },
      },
      decisionOverride: { action: "scale-in", removeCopy: "web-2", reason: "buggy scale-in" },
    });
    expect(belowMin.exitCode).toBe(1);
    expect(belowMin.actions[0]?.action).toBe("refused-state");
    expect(belowMin.actions[0]?.alertOwner).toBe(true);
    expect(belowMin.actions[0]?.reason).toContain("minCopies (2)");
    expect(belowMin.events.some((e) => e.includes(":stop") || e.startsWith("start.sh:"))).toBe(
      false,
    );

    // 4. scale-in of an inactive copy (web-2 is not active)
    const notActive = await runAutoscaleFixture({
      desired: BASE_DESIRED,
      activeCopies: [],
      copies: {
        "10.99.0.12": { running: false, cpuPercent: 0, memoryPercent: 0, healthy: true },
      },
      decisionOverride: { action: "scale-in", removeCopy: "web-2", reason: "stop inactive" },
    });
    expect(notActive.exitCode).toBe(1);
    expect(notActive.actions[0]?.action).toBe("refused-state");
    expect(notActive.actions[0]?.alertOwner).toBe(true);
    expect(notActive.actions[0]?.reason).toContain("not active");
    expect(notActive.events.some((e) => e.includes(":stop"))).toBe(false);
  });
});

describe.runIf(SH_AVAILABLE)("the mark every autoscaler run leaves (T10015)", () => {
  const NOW = 1_760_000_600;
  const HOT = { primaryCpuPercent: 95, activeCopies: [], state: { cpuHotSinceMs: 1 } };

  it("says ok when it changed nothing, and when it started a copy", async () => {
    const calm = await runAutoscaleFixture({ activeCopies: [] });
    expect(calm.exitCode).toBe(0);
    expect(calm.mark).toBe(`${NOW} ok ${NOW}\n`);
    const out = await runAutoscaleFixture(HOT);
    expect(out.actions.map((a) => a.action)).toEqual(["scale-out"]);
    expect(out.mark).toBe(`${NOW} ok ${NOW}\n`);
    expect(out.again(60).mark).toBe(`${NOW + 60} ok ${NOW}\n`);
  });

  it.each([
    ["busy", { lockHeld: true }],
    ["held", { held: "" }],
    ["held", { move: "m-1" }],
    ["locked", { cryptLocked: true }],
    ["canary", { canary: "container" }],
    ["paused", { paused: true }],
    ["stopped", { stopped: true }],
    ["stopped", { closed: true }],
    ["held", { stopped: true, held: "promotion db:1" }],
  ] satisfies [string, AutoscaleFixtureOptions][])(
    "says %s when it waits for that",
    async (why, opts) => {
      const run = await runAutoscaleFixture(opts);
      expect(run.exitCode).toBe(0);
      expect(run.actions).toEqual([]);
      expect(run.mark).toBe(`${NOW} ${why} ${NOW}\n`);
      expect(run.again(1860).mark).toBe(`${NOW + 1860} ${why} ${NOW}\n`);
    },
  );

  it("says busy when the copy's own server has a deploy at work", async () => {
    const run = await runAutoscaleFixture({
      ...HOT,
      copies: {
        "10.99.0.12": { running: false, cpuPercent: 0, memoryPercent: 0, exitCode: 75 },
      },
    });
    expect(run.exitCode).toBe(0);
    expect(run.mark).toBe(`${NOW} busy ${NOW}\n`);
  });

  it("logs a refusal that lasts when it starts, then once an hour", async () => {
    const dear = await runAutoscaleFixture({
      ...HOT,
      desired: { ...BASE_DESIRED, monthlyBudgetCap: { amount: 10, currency: "EUR" } },
    });
    expect(dear.actions.map((a) => a.action)).toEqual(["refused-budget"]);
    expect(dear.mark).toBe(`${NOW} refused ${NOW}\n`);
    expect(dear.again(60).actions).toHaveLength(1);
    // A run that only waits says nothing of the refusal, so it still counts as the same one.
    mkdirSync(join(dear.appDir, ".snapshots"), { recursive: true });
    writeFileSync(join(dear.appDir, ".snapshots/.held"), "", "utf8");
    expect(dear.again(120)).toMatchObject({ mark: `${NOW + 120} held ${NOW + 120}\n` });
    rmSync(join(dear.appDir, ".snapshots/.held"));
    expect(dear.again(3540).actions).toHaveLength(1);
    expect(dear.again(3600).actions.map((a) => a.action)).toEqual([
      "refused-budget",
      "refused-budget",
    ]);
    expect(dear.again(3660).actions).toHaveLength(2);
  });

  it("logs a refusal again at once when it ended in between", async () => {
    const run = await runAutoscaleFixture({ tamperRecipe: true });
    expect(run.exitCode).toBe(1);
    expect(run.mark).toBe(`${NOW} refused ${NOW}\n`);
    const recipe = join(run.ctrlDir, "autoscale.json");
    const tampered = readFileSync(recipe, "utf8");
    expect(run.again(60).actions).toHaveLength(1);
    writeFileSync(recipe, autoscaleRecipeText("shop", BASE_DESIRED), "utf8");
    expect(run.again(120)).toMatchObject({ status: 0, mark: `${NOW + 120} ok ${NOW + 120}\n` });
    writeFileSync(recipe, tampered, "utf8");
    expect(run.again(180).actions.map((a) => a.action)).toEqual([
      "recipe-changed",
      "resumed",
      "recipe-changed",
    ]);
  });

  it("says a silent copy when it starts and again as an alert past the cooldown, then hourly", async () => {
    const run = await runAutoscaleFixture({
      activeCopies: [],
      copies: {
        "10.99.0.12": { running: false, cpuPercent: 0, memoryPercent: 0, unreachable: true },
      },
    });
    expect(run.actions).toMatchObject([{ action: "refused-state" }]);
    expect(run.again(60).actions).toHaveLength(1);
    expect(run.again(300).actions.at(-1)).toMatchObject({ alertOwner: true });
    expect(run.again(360).actions).toHaveLength(2);
    expect(run.again(3900).actions).toHaveLength(3);
  });

  it("starts with a mark at the install, and goes with the controller", () => {
    const install = planAutoscale({ app: "shop", desired: BASE_DESIRED }).steps[0] as never;
    expect(autoscaleStepScripts(install).apply).toContain("autoscale.run");
    const remove = planAutoscale({ app: "shop", remove: true, facts: installedFacts() })
      .steps[0] as never;
    expect(autoscaleStepScripts(remove).apply).toContain("autoscale.run");
    expect(autoscaleStepScripts(remove).check).toContain("autoscale.run");
  });
});
