import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTROLLER_RUN_RESULTS, checkKeyLine } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { BOOT } from "@opscrew/controllers/testing";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { CHECK_COMMAND, CONTROLLER_ALERTS, CONTROLLER_WAITS } from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateCrashLoopRollback } from "../scaling";
import { recordServerAddress } from "../shared";
import { createTestPhaseDeps, SERVER_IPV4, testPlan } from "../testing";
import {
  CONTROLLER_ALERT_ACTIONS,
  CONTROLLERS_MARK,
  type ControllerActionEntry,
  controllersCommand,
  isControllerAlertAction,
  openControllerAlert,
  parseControllerActionsLog,
  parseControllersOutput,
  recordApprovedControllerHash,
} from "./controllers";
import {
  controllerStatusLines,
  controllerStatusReport,
  syncControllerActionsToAudit,
} from "./controllers-report";

const NOW = new Date("2026-12-04T20:30:00.000Z");
const CRASH_HASH = sha256Hex("crash-loop-recipe-v1");
const AUTOSCALE_HASH = sha256Hex("autoscale-recipe-v1");
const OTHER_HASH = sha256Hex("tampered-recipe");
const POOL_HASH = sha256Hex("pool-recipe-v1");
const FROM_DIGEST = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const TO_DIGEST = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;

function deployedPlan() {
  const base = testPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    deployment: { ...base.deployment, firstDeployAt: "2026-12-01T10:00:00.000Z" },
  });
}

function actionLine(overrides: Partial<ControllerActionEntry> = {}): string {
  return JSON.stringify({
    time: "2026-12-04T20:10:00Z",
    controller: "crash-loop",
    recipeHash: CRASH_HASH,
    action: "rollback-once",
    reason: "Rolled back after 3 restarts within 300s.",
    from: FROM_DIGEST,
    to: TO_DIGEST,
    holder: "inv-001",
    alertOwner: true,
    ...overrides,
  });
}

function fakeControllersOutput(parts: {
  crashLoopHash?: string;
  autoscaleHash?: string;
  crashLoopState?: unknown;
  autoscaleState?: unknown;
  autoscaleRecipe?: unknown;
  paused?: unknown;
  pausedPresent?: boolean;
  pausedRaw?: string;
  activeCopies?: string[];
  actions?: string[];
  /** The server's clock, then each controller's mark: `crash-loop <time> <result> <since>`. */
  runs?: (string | number)[];
  /** `pool.json`, its hash and `pool.slots` of an app with servers on demand. */
  poolRecipe?: unknown;
  poolSlots?: string;
  /** What names the server's start. */
  poolBoot?: string;
}): string {
  const pausedExists =
    parts.pausedPresent ?? (parts.paused !== undefined || parts.pausedRaw !== undefined);
  return [
    `${CONTROLLERS_MARK}present`,
    `${CONTROLLERS_MARK}crash-loop-hash`,
    parts.crashLoopHash ?? "",
    `${CONTROLLERS_MARK}autoscale-hash`,
    parts.autoscaleHash ?? "",
    `${CONTROLLERS_MARK}crash-loop-state`,
    parts.crashLoopState === undefined ? "" : JSON.stringify(parts.crashLoopState),
    `${CONTROLLERS_MARK}autoscale-state`,
    parts.autoscaleState === undefined ? "" : JSON.stringify(parts.autoscaleState),
    `${CONTROLLERS_MARK}autoscale-recipe`,
    parts.autoscaleRecipe === undefined ? "" : JSON.stringify(parts.autoscaleRecipe),
    `${CONTROLLERS_MARK}paused-present`,
    pausedExists ? "yes" : "",
    `${CONTROLLERS_MARK}paused`,
    parts.pausedRaw !== undefined
      ? parts.pausedRaw
      : parts.paused === undefined
        ? ""
        : JSON.stringify(parts.paused),
    `${CONTROLLERS_MARK}active-copies`,
    ...(parts.activeCopies ?? []),
    ...(parts.runs === undefined ? [] : [`${CONTROLLERS_MARK}runs`, ...parts.runs]),
    ...(parts.poolRecipe === undefined
      ? []
      : [
          `${CONTROLLERS_MARK}pool-hash`,
          POOL_HASH,
          `${CONTROLLERS_MARK}pool-recipe`,
          JSON.stringify(parts.poolRecipe),
          `${CONTROLLERS_MARK}pool-boot`,
          parts.poolBoot ?? BOOT,
          `${CONTROLLERS_MARK}pool-slots`,
          ...(parts.poolSlots?.split("\n").slice(0, -1) ?? []),
        ]),
    `${CONTROLLERS_MARK}actions`,
    ...(parts.actions ?? []),
    "",
  ].join("\n");
}

describe("parseControllerActionsLog and openControllerAlert", () => {
  it("parses valid JSONL lines and skips blank or malformed lines", () => {
    const text = [
      "",
      "not json at all",
      JSON.stringify({ time: "bad-time", controller: "crash-loop" }),
      actionLine({ time: "2026-12-04T20:05:00Z", holder: "h1" }),
      actionLine({
        time: "2026-12-04T20:15:00Z",
        controller: "autoscale",
        recipeHash: AUTOSCALE_HASH,
        action: "scale-out",
        reason: "CPU stayed above 80% for 60s.",
        copies: ["web2"],
        from: undefined,
        to: undefined,
        holder: "h2",
        alertOwner: false,
      }),
    ].join("\n");

    const parsed = parseControllerActionsLog(text);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.action).toBe("rollback-once");
    expect(isControllerAlertAction(parsed[0] as ControllerActionEntry)).toBe(true);
    expect(parsed[1]?.action).toBe("scale-out");
    expect(isControllerAlertAction(parsed[1] as ControllerActionEntry)).toBe(false);
  });

  it("keeps a crash-loop alert open across autoscale scale-out and resolves it on resumed", () => {
    const entries = parseControllerActionsLog(
      [
        actionLine({ time: "2026-12-04T20:05:00Z", holder: "h1", action: "rollback-once" }),
        actionLine({
          time: "2026-12-04T20:10:00Z",
          controller: "autoscale",
          recipeHash: AUTOSCALE_HASH,
          action: "scale-out",
          reason: "Scaled out to web2.",
          copies: ["web2"],
          holder: "h2",
          alertOwner: false,
        }),
      ].join("\n"),
    );

    expect(openControllerAlert(entries, "crash-loop")?.action).toBe("rollback-once");
    expect(openControllerAlert(entries, "autoscale")).toBeUndefined();
    expect(openControllerAlert(entries)?.action).toBe("rollback-once");

    const resolved = parseControllerActionsLog(
      [
        ...entries.map((e) => JSON.stringify(e)),
        actionLine({
          time: "2026-12-04T20:20:00Z",
          action: "resumed",
          reason: "Deploys resumed and controller re-armed.",
          holder: "h3",
          alertOwner: false,
        }),
      ].join("\n"),
    );
    expect(openControllerAlert(resolved, "crash-loop")).toBeUndefined();
    expect(openControllerAlert(resolved)).toBeUndefined();
  });
});

describe("parseControllersOutput and controllerStatusLines", () => {
  it("parses paused/disarmed crash-loop state, recipe mismatch, active copies, cooldown left and last 5 actions", () => {
    const actions = [
      actionLine({
        time: "2026-12-04T19:01:00Z",
        holder: "h1",
        action: "stop-schema-unknown",
        reason: "Schema unknown 1.",
      }),
      actionLine({
        time: "2026-12-04T19:02:00Z",
        holder: "h2",
        action: "stop-schema-unknown",
        reason: "Schema unknown 2.",
      }),
      actionLine({
        time: "2026-12-04T19:03:00Z",
        holder: "h3",
        action: "stop-schema-unknown",
        reason: "Schema unknown 3.",
      }),
      actionLine({
        time: "2026-12-04T19:04:00Z",
        holder: "h4",
        action: "stop-schema-unknown",
        reason: "Schema unknown 4.",
      }),
      actionLine({
        time: "2026-12-04T19:05:00Z",
        holder: "h5",
        action: "stop-schema-unknown",
        reason: "Schema unknown 5.",
      }),
      actionLine({
        time: "2026-12-04T20:10:00Z",
        holder: "h6",
        action: "rollback-once",
        reason: "Rolled back after 3 restarts.",
      }),
      actionLine({
        time: "2026-12-04T20:28:00Z",
        controller: "autoscale",
        recipeHash: OTHER_HASH,
        action: "scale-out",
        reason: "High CPU sustained.",
        copies: ["web2", "web3"],
        from: undefined,
        to: undefined,
        holder: "a1",
        alertOwner: false,
      }),
    ];
    const stdout = fakeControllersOutput({
      crashLoopHash: CRASH_HASH,
      autoscaleHash: OTHER_HASH,
      crashLoopState: {
        armed: false,
        disarmedReason: "rolled back after crash loop",
        lastRollbackAt: "2026-12-04T20:10:00Z",
        rolledBackReleases: [FROM_DIGEST],
      },
      paused: {
        fromDigest: FROM_DIGEST,
        toDigest: TO_DIGEST,
        pausedAt: "2026-12-04T20:10:00Z",
        reason: "crash-loop rollback",
      },
      autoscaleState: {
        armed: true,
        lastScaleAtMs: NOW.getTime() - 180_000,
      },
      autoscaleRecipe: { cooldownSeconds: 300 },
      activeCopies: ["web2", "web3"],
      actions,
    });

    const parsed = parseControllersOutput(stdout, {
      nowMs: NOW.getTime(),
      approvedHashes: { "crash-loop": CRASH_HASH, autoscale: AUTOSCALE_HASH },
    });
    expect(parsed.present).toBe(true);
    expect(parsed.controllers).toHaveLength(2);

    const [crash, auto] = parsed.controllers;
    expect(crash).toMatchObject({
      controller: "crash-loop",
      state: "paused",
      armed: false,
      paused: true,
      disarmedReason: "rolled back after crash loop",
      installedRecipeHash: CRASH_HASH,
      approvedRecipeHash: CRASH_HASH,
      recipeHashMatches: true,
    });
    expect(crash?.recentActions).toHaveLength(5);
    expect(crash?.recentActions[0]?.action).toBe("rollback-once");
    expect(crash?.openAlert?.action).toBe("rollback-once");

    expect(auto).toMatchObject({
      controller: "autoscale",
      state: "armed",
      armed: true,
      paused: false,
      installedRecipeHash: OTHER_HASH,
      approvedRecipeHash: AUTOSCALE_HASH,
      recipeHashMatches: false,
      activeCopies: ["web2", "web3"],
      cooldownLeftSeconds: 120,
    });
    expect(auto?.openAlert).toBeUndefined();

    const lines = controllerStatusLines(
      { controllers: parsed.controllers, syncedAuditCount: 7 },
      " --env prod",
    );
    const text = lines.join("\n");
    expect(text).toContain(
      "Crash-loop rollback: paused and disarmed (rolled back after crash loop)",
    );
    expect(text).toContain("Run `npx opscrew rollback --env prod --resume` once the fix is ready.");
    expect(text).toContain(`sha256:${CRASH_HASH.slice(0, 12)} (matches approved recipe)`);
    expect(text).toContain("Open alert: rollback-once at 2026-12-04 20:10 UTC");
    expect(text).toContain(
      `sha256:${OTHER_HASH.slice(0, 12)} (mismatch: approved sha256:${AUTOSCALE_HASH.slice(0, 12)})`,
    );
    expect(text).toContain("Active copies: web2, web3; cooldown left: 120s");
  });

  it("supports disarmed: true format in crash-loop.state.json", () => {
    const stdout = fakeControllersOutput({
      crashLoopHash: CRASH_HASH,
      crashLoopState: { disarmed: true, disarmedReason: "manual disarm" },
    });
    const parsed = parseControllersOutput(stdout, { nowMs: NOW.getTime() });
    expect(parsed.controllers[0]).toMatchObject({
      state: "disarmed",
      armed: false,
      paused: false,
      disarmedReason: "manual disarm",
    });
  });

  it.each([
    ["empty", ""],
    ["non-JSON", "paused by rollback\n"],
  ])("reports paused state and resume command when .controllers/paused is %s", (_, raw) => {
    const stdout = fakeControllersOutput({
      crashLoopHash: CRASH_HASH,
      pausedPresent: true,
      pausedRaw: raw,
    });
    const parsed = parseControllersOutput(stdout, { nowMs: NOW.getTime() });
    expect(parsed.controllers[0]).toMatchObject({
      controller: "crash-loop",
      state: "paused",
      armed: false,
      paused: true,
    });
    expect(parsed.controllers[0]?.pause).toBeUndefined();
    const text = controllerStatusLines(
      { controllers: parsed.controllers, syncedAuditCount: 0 },
      " --env prod",
    ).join("\n");
    expect(text).toContain("Crash-loop rollback: paused and disarmed");
    expect(text).toContain(
      "Paused. Run `npx opscrew rollback --env prod --resume` once the fix is ready.",
    );
  });

  it("strips ASCII control characters and ANSI escape sequences from server-supplied strings", () => {
    const ansiReason = "\u001b[31mRolled back\u001b[0m\r\x07";
    const ansiHolder = "inv-\u001b[2J1\x00";
    const ansiDisarmed = "stopped\u001b[1m now\x07";
    const ansiPause = "pause\r\nreason\u001b[33m";
    const stdout = fakeControllersOutput({
      crashLoopHash: CRASH_HASH,
      crashLoopState: { armed: false, disarmedReason: ansiDisarmed },
      paused: { pausedAt: "2026-12-04T20:10:00Z", reason: ansiPause },
      actions: [actionLine({ reason: ansiReason, holder: ansiHolder })],
    });
    const parsed = parseControllersOutput(stdout, { nowMs: NOW.getTime() });
    const ctrl = parsed.controllers[0];
    expect(ctrl?.disarmedReason).toBe("stopped[1m now");
    expect(ctrl?.pause?.reason).toBe("pausereason[33m");
    expect(parsed.entries[0]?.reason).toBe("[31mRolled back[0m");
    expect(parsed.entries[0]?.holder).toBe("inv-[2J1");
    const rendered = controllerStatusLines(
      { controllers: parsed.controllers, syncedAuditCount: 0 },
      "",
    ).join("\n");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserts terminal control chars were stripped.
    expect(rendered).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
  });

  it("returns present: false when .controllers is absent", () => {
    const parsed = parseControllersOutput(`${CONTROLLERS_MARK}absent\n`, {
      nowMs: NOW.getTime(),
    });
    expect(parsed).toEqual({ present: false, entries: [], controllers: [] });
  });
});

describe("each controller's last run (ADR 0042, one hold, point 3)", () => {
  /** 2026-12-04 20:30 UTC on the server's clock, which may differ from this computer's. */
  const SERVER_NOW = Date.UTC(2026, 11, 4, 20, 30) / 1000;
  const shown = (...runs: string[]) => {
    const parsed = parseControllersOutput(
      fakeControllersOutput({
        crashLoopHash: CRASH_HASH,
        autoscaleHash: AUTOSCALE_HASH,
        runs: [SERVER_NOW, ...runs],
      }),
      { nowMs: NOW.getTime() + 3_600_000 },
    );
    return {
      controllers: parsed.controllers,
      text: controllerStatusLines(
        { controllers: parsed.controllers, syncedAuditCount: 0 },
        " --env staging",
      ).join("\n"),
    };
  };

  it("shows when each ran, by the server's own clock, and why it waited", () => {
    const { controllers, text } = shown(
      `crash-loop ${SERVER_NOW - 20} ok ${SERVER_NOW - 90_000}`,
      `autoscale ${SERVER_NOW - 60} paused ${SERVER_NOW - 600}`,
    );
    expect(controllers.map((each) => each.lastRun)).toEqual([
      { at: "2026-12-04T20:29:40.000Z", result: "ok", since: "2026-12-03T19:30:00.000Z" },
      { at: "2026-12-04T20:29:00.000Z", result: "paused", since: "2026-12-04T20:20:00.000Z" },
    ]);
    expect(text).toContain("    Last run: 2026-12-04 20:29 UTC, ok\n");
    expect(text).toContain(
      "    Last run: 2026-12-04 20:29 UTC. It did nothing: deploys are paused (since 2026-12-04 20:20 UTC)\n",
    );
    expect(text).not.toContain("doesn't run");
  });

  it("says that one doesn't run, or has waited for long, and what to do", () => {
    const stale = shown(`crash-loop ${SERVER_NOW - 601} ok ${SERVER_NOW - 601}`);
    expect(stale.controllers[0]?.lastRun?.alert).toBe("stale");
    expect(stale.text).toContain(
      "It last ran over 10 minutes ago, so it doesn't run now. `npx opscrew provision --env staging` starts its timer again; on the server, `systemctl status 'opscrew-crash-loop@*'` says why it stopped.",
    );
    // The timers go on while the app is stopped.
    const stopped = shown(`autoscale ${SERVER_NOW - 601} stopped ${SERVER_NOW - 90_000}`);
    expect(stopped.controllers[1]?.lastRun?.alert).toBe("stale");
    expect(stopped.text).toContain("It last ran over 10 minutes ago, so it doesn't run now.");
    const waits = shown(`autoscale ${SERVER_NOW} held ${SERVER_NOW - 1801}`);
    expect(waits.controllers[1]?.lastRun?.alert).toBe("waits");
    expect(waits.text).toContain("It has done nothing for over 30 minutes.");
  });

  it("doesn't call a stopped app or a refusal a wait, and knows a controller that hasn't run yet", () => {
    for (const result of ["stopped", "refused"]) {
      const { controllers } = shown(`autoscale ${SERVER_NOW} ${result} ${SERVER_NOW - 90_000}`);
      expect(controllers[1]?.lastRun).not.toHaveProperty("alert");
    }
    const fresh = shown(`crash-loop ${SERVER_NOW - 5} new ${SERVER_NOW - 5}`);
    expect(fresh.text).toContain("    Last run: none yet, installed 2026-12-04 20:29 UTC\n");
    expect(fresh.controllers[0]?.lastRun).not.toHaveProperty("alert");
    // An older controller leaves no mark, and a line in another form counts for nothing.
    for (const { controllers, text } of [
      shown(),
      shown("autoscale soon ok 1", "crash-loop 1 ok"),
    ]) {
      expect(controllers.every((each) => each.lastRun === undefined)).toBe(true);
      expect(text).toContain(
        "    Last run: not known until `npx opscrew provision --env staging` updates it",
      );
    }
  });
});

describe("the servers on demand (100, T10019)", () => {
  const at = (minute: number) => Date.UTC(2026, 11, 4, 20, minute) / 1000;
  const slot = (name: string, hourly: number) => ({
    name,
    serverType: "cx23",
    hourlyPrice: { amount: hourly, currency: "EUR" },
  });
  const RECIPE = {
    schemaVersion: 1,
    controller: "pool",
    app: "shop",
    environment: "prod",
    poolId: "0a1b2c3d4e5f",
    provider: "hetzner",
    location: "nbg1",
    startedHours: true,
    apiPrices: true,
    slots: [slot("web-2", 0.0136), slot("web-3", 0.0136), slot("job-2", 0.02)],
  };
  const shown = (over: Partial<Parameters<typeof fakeControllersOutput>[0]>) => {
    const { controllers, entries } = parseControllersOutput(
      fakeControllersOutput({
        autoscaleHash: AUTOSCALE_HASH,
        autoscaleRecipe: {
          policy: { poolMode: "on-demand" },
          pricing: {
            provider: "hetzner",
            serverType: "cx23",
            unitMonthlyCost: 10.1184,
            currency: "EUR",
          },
        },
        activeCopies: ["web-2"],
        poolRecipe: RECIPE,
        ...over,
      }),
      { nowMs: NOW.getTime(), approvedHashes: { pool: POOL_HASH } },
    );
    const text = controllerStatusLines({ controllers, syncedAuditCount: 0 }, "").join("\n");
    return { controllers, entries, text };
  };
  const SLOTS = [
    `slots 1 2 ${BOOT} ${at(29)}`,
    `web-2 ready 11 used ${at(0)} ${at(2)} - 0`,
    `web-3 waiting 12 used ${at(0)} ${at(5)} ${at(41)} 1`,
    `job-2 deleting 13 used ${at(1)} ${at(7)} - 0`,
    `job-3 none - new - ${at(7)} - 0`,
    `job-4 unsure - new - ${at(8)} ${at(38)} 4`,
    "end",
    "",
  ].join("\n");

  it("shows each server, its approved recipe and its last run", () => {
    const { controllers, text } = shown({
      poolSlots: SLOTS,
      runs: [at(30), `pool ${at(29)} ok ${at(1)}`],
    });
    expect(controllers.map((each) => each.controller)).toEqual(["autoscale", "pool"]);
    expect(controllers[1]).toMatchObject({
      recipeHashMatches: true,
      lastRun: { result: "ok" },
      pool: [
        { name: "web-2", state: "ready", since: "2026-12-04T20:02:00.000Z" },
        { name: "web-3", state: "waiting", until: "2026-12-04T20:41:00.000Z" },
        { name: "job-2", state: "deleting" },
        { name: "job-4", state: "unsure" },
      ],
    });
    expect(text).toContain("  Servers on demand: on\n");
    expect(text).toContain(
      "    Servers: web-2 (ready since 2026-12-04 20:02 UTC), web-3 (none, and no new one before 2026-12-04 20:41 UTC), job-2 (being deleted since 2026-12-04 20:07 UTC) and job-4 (making it failed or your provider doesn't list it any more, so something of it may be there and cost money; no new one before 2026-12-04 20:38 UTC)\n",
    );
  });

  it("counts what every server that exists costs, not only those with a copy", () => {
    const { controllers, text } = shown({ poolSlots: SLOTS });
    // (0.0136 + 0.02) x 744.
    expect(controllers[0]?.onDemand).toEqual({
      servers: ["web-2", "job-2"],
      provider: "hetzner",
      monthlyAll: { amount: 25, currency: "EUR" },
    });
    expect(text).toContain(
      "Servers on demand: 2 servers run now (web-2 and job-2), each billed for the hours it runs: at most €25.00 for all of them for a whole month.",
    );
    const none = shown({ activeCopies: [], poolSlots: `slots 1 0 ${BOOT} -\nend\n` });
    expect(none.text).toContain("    Servers: none now, so they cost nothing\n");
    expect(none.text).toContain("none run now, so they cost nothing now");
  });

  it("doesn't say that none exist when the record is missing, cut short or from before a restart", () => {
    const none = `slots 1 0 ${BOOT} -\nend\n`;
    for (const parts of [
      {},
      { poolSlots: SLOTS.replace("end\n", "") },
      // As an image of the server has it that was put back.
      { poolSlots: none, poolBoot: BOOT.replace(/1$/, "2") },
      { poolSlots: none, poolBoot: "" },
    ]) {
      const { controllers, text } = shown({ activeCopies: [], ...parts });
      expect(controllers[1]?.pool).toBe("unreadable");
      expect(controllers[0]).not.toHaveProperty("onDemand");
      expect(text).toContain(
        "    Servers: not known: .controllers/pool.slots is missing, damaged or from before the server's last restart.",
      );
      expect(text).not.toContain("cost nothing");
    }
  });

  it("says that scaling isn't on until the first server was tried (T10008)", () => {
    const line =
      "    Scaling isn't on yet: once a deploy has run with these servers in the plan, `npx opscrew provision` tries one of them and turns it on.\n";
    const none = `slots 1 0 ${BOOT} -\nend\n`;
    const waits = shown({
      autoscaleHash: undefined,
      autoscaleRecipe: undefined,
      activeCopies: [],
      poolSlots: none,
    });
    expect(waits.controllers.map((each) => each.controller)).toEqual(["pool"]);
    expect(waits.controllers[0]?.scalingWaits).toBe(true);
    expect(waits.text).toContain(line);
    // The controller of the kept servers it had before asks for none of these.
    const kept = shown({ autoscaleRecipe: { policy: { poolMode: "kept" } }, poolSlots: none });
    expect(kept.text).toContain(line);
    const on = shown({ poolSlots: SLOTS });
    expect(on.controllers[1]).not.toHaveProperty("scalingWaits");
    expect(on.text).not.toContain("isn't on yet");
  });

  it("rounds an older recipe's price for one server to cents", () => {
    const { controllers } = shown({ poolRecipe: undefined });
    expect(controllers[0]?.onDemand?.monthlyEach).toEqual({ amount: 10.12, currency: "EUR" });
  });

  it("shows the pool's own alert beside the autoscaler's, and what it did", async () => {
    const pool = (over: Partial<ControllerActionEntry>) =>
      actionLine({
        controller: "pool",
        recipeHash: POOL_HASH,
        from: undefined,
        to: undefined,
        ...over,
      });
    const { controllers, entries, text } = shown({
      poolSlots: SLOTS,
      actions: [
        pool({ action: "server-made", reason: "Made a server for web-2.", alertOwner: false }),
        pool({
          time: "2026-12-04T20:20:00Z",
          action: "refused-state",
          reason: "The server of job-2 isn't deleted yet.",
        }),
      ],
    });
    expect(controllers[0]).not.toHaveProperty("openAlert");
    expect(controllers[1]?.openAlert?.reason).toBe("The server of job-2 isn't deleted yet.");
    expect(text).toContain("server-made  Made a server for web-2.");

    const deps = await createTestPhaseDeps({ clock: { now: () => NOW } });
    expect(await syncControllerActionsToAudit(deps, deployedPlan(), entries)).toBe(2);
    expect(deps.audit.entries.map(({ action, decision }) => [action, decision])).toEqual([
      ["pool:server-made", "allow"],
      ["pool:refused-state", "deny"],
    ]);
  });
});

describe("controller alert action consistency across packages", () => {
  const extractAwkActions = (cmd: string): string[] => {
    const match = /act ~ \/\^\(([a-z0-9|-]+)\)\$\//.exec(cmd);
    expect(match?.[1]).toBeDefined();
    return (match?.[1] ?? "").split("|");
  };

  it("keeps CHECK_KEY_COMMAND, CHECK_COMMAND, CONTROLLER_ALERTS and CONTROLLER_ALERT_ACTIONS identical", () => {
    expect(extractAwkActions(checkKeyLine("ssh-ed25519 AAAA", "test"))).toEqual([
      ...CONTROLLER_ALERT_ACTIONS,
    ]);
    expect(extractAwkActions(CHECK_COMMAND)).toEqual([...CONTROLLER_ALERT_ACTIONS]);
    // The reads know `rollback-failed` by its `alertOwner: true`, so it is not in their lists.
    expect(Object.keys(CONTROLLER_ALERTS)).toEqual([
      ...CONTROLLER_ALERT_ACTIONS,
      "rollback-failed",
    ]);
  });

  it("reads every result a controller's script writes, and has words for each that waits", () => {
    const waits = CONTROLLER_RUN_RESULTS.filter((result) => !["ok", "new"].includes(result));
    expect(Object.keys(CONTROLLER_WAITS).sort()).toEqual([...waits].sort());
  });

  it("covers every evaluateCrashLoopRollback decision that sets alertOwner: true", () => {
    const policy = {
      app: "shop",
      environment: "prod",
      restartThreshold: 3,
      observationWindowSeconds: 600,
    };
    const baseObs = {
      releaseDigest: FROM_DIGEST,
      initialHealthCheckPassed: true,
      deployedAtMs: NOW.getTime() - 60_000,
      restartCount: 3,
      releaseMarkers: {
        currentMigrationRecord: "1".repeat(64),
        previousMigrationRecord: "1".repeat(64),
      },
    };
    const decisions = [
      // rollback-once
      evaluateCrashLoopRollback(
        policy,
        { disarmed: false, rolledBackReleases: [] },
        baseObs,
        { recordedDigestImage: TO_DIGEST },
        NOW.getTime(),
      ),
      // stop-schema-unknown
      evaluateCrashLoopRollback(
        policy,
        { disarmed: false, rolledBackReleases: [] },
        { ...baseObs, releaseMarkers: {} },
        { recordedDigestImage: TO_DIGEST },
        NOW.getTime(),
      ),
      // stop-invalid-target
      evaluateCrashLoopRollback(
        policy,
        { disarmed: false, rolledBackReleases: [] },
        baseObs,
        { recordedDigestImage: "ghcr.io/acme/shop:latest" },
        NOW.getTime(),
      ),
      // disarmed
      evaluateCrashLoopRollback(
        policy,
        { disarmed: true, disarmedReason: "previous rollback", rolledBackReleases: [] },
        baseObs,
        { recordedDigestImage: TO_DIGEST },
        NOW.getTime(),
      ),
      // already-rolled-back
      evaluateCrashLoopRollback(
        policy,
        { disarmed: false, rolledBackReleases: [FROM_DIGEST] },
        baseObs,
        { recordedDigestImage: TO_DIGEST },
        NOW.getTime(),
      ),
    ];

    const alertingActions = decisions.map((d) => {
      expect("alertOwner" in d && d.alertOwner).toBe(true);
      return d.action;
    });
    expect(alertingActions).toEqual([
      "rollback-once",
      "stop-schema-unknown",
      "stop-invalid-target",
      "disarmed",
      "already-rolled-back",
    ]);
    for (const action of alertingActions) {
      expect(CONTROLLER_ALERT_ACTIONS).toContain(action);
      expect(action in CONTROLLER_ALERTS).toBe(true);
    }
  });
});

describe("syncControllerActionsToAudit deduplication", () => {
  it("appends each new action once by (time, holder, controller, action) as target-originated and never duplicates across calls", async () => {
    const deps = await createTestPhaseDeps({ clock: { now: () => NOW } });
    const plan = deployedPlan();
    const secret = fakeSecret("generic-password", "controller-reason");
    deps.redactor.addLiteral(secret, "SECRET_VAL");
    const entries = parseControllerActionsLog(
      [
        actionLine({
          time: "2026-12-04T20:10:00Z",
          holder: "inv-1",
          action: "rollback-once",
          reason: `Rolled back cleanly (${secret}).`,
        }),
        // Duplicate (time, holder, controller, action) in the same batch must not be written twice.
        actionLine({
          time: "2026-12-04T20:10:00Z",
          holder: "inv-1",
          action: "rollback-once",
          reason: "Duplicate line.",
        }),
        actionLine({
          time: "2026-12-04T20:11:00Z",
          holder: "inv-2",
          controller: "autoscale",
          recipeHash: AUTOSCALE_HASH,
          action: "noop",
          reason: "Steady.",
          alertOwner: false,
        }),
        actionLine({
          time: "2026-12-04T20:12:00Z",
          holder: "inv-3",
          controller: "autoscale",
          recipeHash: AUTOSCALE_HASH,
          action: "refused-budget",
          reason: "Exceeds monthly cap.",
          alertOwner: true,
        }),
      ].join("\n"),
    );

    const first = await syncControllerActionsToAudit(deps, plan, entries);
    expect(first).toBe(2);
    expect(deps.audit.entries).toHaveLength(2);
    expect(deps.audit.entries[0]).toMatchObject({
      at: "2026-12-04T20:10:00Z",
      kind: "provider-call",
      actor: "opscrew",
      action: "crash-loop:rollback-once",
      target: "shop:prod",
      decision: "allow",
    });
    expect(deps.audit.entries[0]?.detail).toContain(
      `[target holder=inv-1 recipe=${CRASH_HASH.slice(0, 12)}]`,
    );
    expect(deps.audit.entries[0]?.detail).not.toContain(secret);
    expect(deps.audit.entries[1]).toMatchObject({
      at: "2026-12-04T20:12:00Z",
      action: "autoscale:refused-budget",
      target: "shop:prod",
      decision: "deny",
    });

    // Second call with the exact same entries appends nothing.
    const second = await syncControllerActionsToAudit(deps, plan, entries);
    expect(second).toBe(0);
    expect(deps.audit.entries).toHaveLength(2);

    // Same (time, holder) with a distinct action AND a distinct holder are both appended once.
    const extra = parseControllerActionsLog(
      [
        actionLine({
          time: "2026-12-04T20:10:00Z",
          holder: "inv-1",
          action: "disarmed",
          reason: "Disarmed right after rollback in the same second.",
        }),
        actionLine({
          time: "2026-12-04T20:12:00Z",
          holder: "inv-4",
          action: "already-rolled-back",
          reason: "Release already rolled back once.",
        }),
      ].join("\n"),
    );
    const third = await syncControllerActionsToAudit(deps, plan, [...entries, ...extra]);
    expect(third).toBe(2);
    expect(deps.audit.entries).toHaveLength(4);
    expect(deps.audit.entries[2]?.action).toBe("crash-loop:disarmed");
    expect(deps.audit.entries[3]?.action).toBe("crash-loop:already-rolled-back");
  });
});

describe("controllerStatusReport over SSH", () => {
  it("reads controller state, syncs audit log once across repeated status calls, and hides absent controllers", async () => {
    const deps = await createTestPhaseDeps({ clock: { now: () => NOW } });
    const plan = deployedPlan();
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    await mkdir(join(deps.paths.files.deployKey, ".."), { recursive: true });
    await writeFile(deps.paths.files.deployKey, "placeholder deploy key\n");
    await recordApprovedControllerHash(deps.paths, "crash-loop", CRASH_HASH);

    const stdout = fakeControllersOutput({
      crashLoopHash: CRASH_HASH,
      crashLoopState: { armed: true },
      actions: [
        actionLine({
          time: "2026-12-04T20:10:00Z",
          holder: "inv-99",
          action: "stop-schema-unknown",
          reason: "Migration records unavailable.",
        }),
      ],
    });
    const remote = (host: string): RemoteExec => ({
      host,
      run: async () => ({ exitCode: 0, stdout, stderr: "" }),
    });

    const first = await controllerStatusReport(deps, plan, { services: { remote } });
    expect(first.controllers?.syncedAuditCount).toBe(1);
    expect(first.controllers?.controllers[0]?.recipeHashMatches).toBe(true);
    expect(first.lines.join("\n")).toContain("Open alert: stop-schema-unknown");

    const second = await controllerStatusReport(deps, plan, { services: { remote } });
    expect(second.controllers?.syncedAuditCount).toBe(0);
    const controllerAudits = deps.audit.entries.filter((e) => e.action.startsWith("crash-loop:"));
    expect(controllerAudits).toHaveLength(1);
  });
});

function hasShTools(): boolean {
  const probe = spawnSync("sh", [
    "-c",
    "command -v sha256sum >/dev/null && command -v tail >/dev/null",
  ]);
  return probe.status === 0;
}

describe.skipIf(!hasShTools())("controllersCommand in a real shell", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  it("reads recipe hash, state, pause, active-copies and actions.log from disk without touching .env", async () => {
    dir = await mkdtemp(join(tmpdir(), "opscrew-controllers-cmd-"));
    const appPath = join(dir, "shop");
    const ctrlPath = join(appPath, ".controllers");
    await mkdir(ctrlPath, { recursive: true });
    const recipeText = '{"restartThreshold":3}\n';
    const expectedHash = sha256Hex(recipeText);
    const envSecret = fakeSecret("generic-password", "env-secret");
    await writeFile(join(appPath, ".env"), `APP_SECRET=${envSecret}\n`);
    await writeFile(join(ctrlPath, "crash-loop.json"), recipeText);
    await writeFile(join(ctrlPath, "crash-loop.state.json"), JSON.stringify({ armed: false }));
    await writeFile(
      join(ctrlPath, "paused"),
      JSON.stringify({ pausedAt: "2026-12-04T20:10:00Z", reason: "rollback" }),
    );
    await writeFile(
      join(ctrlPath, "actions.log"),
      `${actionLine({ recipeHash: expectedHash, holder: "shell-1" })}\n`,
    );

    const root = spawnSync("sh", ["-c", 'cd "$1" && pwd', "sh", dir], {
      encoding: "utf8",
    }).stdout.trim();
    const cmd = controllersCommand(deployedPlan()).replace("/srv/apps/shop", `${root}/shop`);
    const result = spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain(envSecret);

    const parsed = parseControllersOutput(result.stdout, {
      nowMs: NOW.getTime(),
      approvedHashes: { "crash-loop": expectedHash },
    });
    expect(parsed.present).toBe(true);
    expect(parsed.controllers[0]).toMatchObject({
      controller: "crash-loop",
      state: "paused",
      installedRecipeHash: expectedHash,
      recipeHashMatches: true,
    });
    expect(parsed.entries).toHaveLength(1);
  });

  it("detects an empty .controllers/paused marker file on disk as paused", async () => {
    dir = await mkdtemp(join(tmpdir(), "opscrew-controllers-paused-"));
    const appPath = join(dir, "shop");
    const ctrlPath = join(appPath, ".controllers");
    await mkdir(ctrlPath, { recursive: true });
    await writeFile(join(ctrlPath, "paused"), "");

    const root = spawnSync("sh", ["-c", 'cd "$1" && pwd', "sh", dir], {
      encoding: "utf8",
    }).stdout.trim();
    const cmd = controllersCommand(deployedPlan()).replace("/srv/apps/shop", `${root}/shop`);
    const result = spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);

    const parsed = parseControllersOutput(result.stdout, { nowMs: NOW.getTime() });
    expect(parsed.present).toBe(true);
    expect(parsed.controllers[0]).toMatchObject({
      controller: "crash-loop",
      state: "paused",
      armed: false,
      paused: true,
    });
    expect(parsed.controllers[0]?.pause).toBeUndefined();
  });
});

describe("multi-server crash-loop halfway-stop status (Feature 115, FR-11506)", () => {
  it("parses rollbackProgress, failedServer, and serverReleases and renders which server failed and each server's release", () => {
    const stdout = fakeControllersOutput({
      crashLoopHash: CRASH_HASH,
      crashLoopState: {
        armed: false,
        disarmed: true,
        disarmedReason: "rollback failed on web2",
        lastRollbackAt: "2026-12-04T20:15:00Z",
        rolledBackReleases: [FROM_DIGEST],
        rollbackProgress: "failed",
        failedServer: "web2",
        serverReleases: {
          app: TO_DIGEST,
          web2: FROM_DIGEST,
          worker1: FROM_DIGEST,
        },
      },
      paused: {
        fromDigest: FROM_DIGEST,
        toDigest: TO_DIGEST,
        pausedAt: "2026-12-04T20:15:00Z",
        reason: "crash-loop-rollback-failed",
      },
      actions: [
        actionLine({
          time: "2026-12-04T20:15:00Z",
          action: "rollback-failed",
          reason: "Rollback stopped on web2; that server may still be in load.",
          alertOwner: true,
        }),
      ],
    });

    const parsed = parseControllersOutput(stdout, {
      nowMs: NOW.getTime(),
      approvedHashes: { "crash-loop": CRASH_HASH },
    });
    const crash = parsed.controllers[0];
    expect(crash).toMatchObject({
      controller: "crash-loop",
      state: "paused",
      rollbackProgress: "failed",
      failedServer: "web2",
      serverReleases: {
        app: TO_DIGEST,
        web2: FROM_DIGEST,
        worker1: FROM_DIGEST,
      },
    });
    expect(crash?.openAlert?.action).toBe("rollback-failed");

    const lines = controllerStatusLines(
      { controllers: parsed.controllers, syncedAuditCount: 0 },
      "",
    ).join("\n");
    expect(lines).toContain("Rollback stopped halfway on server web2; deploys remain paused");
    // Only the alert knows whether it left the load.
    expect(lines).toContain("that server may still be in load");
    expect(lines).not.toContain("out of load");
    expect(lines).toContain(`app: sha256:${"b".repeat(12)}`);
    expect(lines).toContain(`web2: sha256:${"a".repeat(12)} (stopped here)`);
    expect(lines).toContain(`worker1: sha256:${"a".repeat(12)}`);
    expect(lines).toContain("Open alert: rollback-failed");
  });
});
