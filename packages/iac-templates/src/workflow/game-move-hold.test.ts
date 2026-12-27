/**
 * 092-pre: deploy-time move-hold for Docker game workflows (`switch.ts`),
 * held-path `worldDir` guard (`game-agent.ts`), and byte-identity checks for
 * web apps, non-game no-web apps, and native LinuxGSM games.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { noWebCommandPlan, noWebProcessPlan, testContext, testPlan } from "../__fixtures__/plans";
import {
  MOVE_COPIED,
  MOVE_COPIED_NOTICE_NO_WEB,
  MOVE_HELD_TEST,
  MOVE_HOLD_SENTINEL,
  MOVE_WAITING,
} from "../index";
import { shellQuote } from "../runtime/services";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { runSh, shWorks } from "./__fixtures__/sh";
import { WRITE_ENV_WITH_IDS } from "./agent";
import { gameAgentUploadLines } from "./game-agent";
import { renderWorkflow } from "./index";
import { MOVE_COPIED_NOTICE, MOVE_WAITING_NOTICE, switchCommands } from "./switch";

function dockerGamePlan(
  options: {
    withAgent?: boolean;
    worldDir?: string;
    backupDir?: string;
    withUpdate?: boolean;
    withTypedConfig?: boolean;
  } = {},
) {
  const {
    withAgent = true,
    backupDir = "worlds",
    withUpdate = true,
    withTypedConfig = false,
  } = options;
  const worldDir = "worldDir" in options ? options.worldDir : "serverfiles/saves";
  const base = noWebProcessPlan();
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      runtime: "docker",
      ...(withAgent
        ? {
            agent: {
              enabled: true,
              dataDir: "data",
              appDataPath: "/data",
              console: "linuxgsm",
              ...(worldDir !== undefined ? { worldDir } : {}),
              allowedActions: [
                "status",
                "restart",
                ...(withUpdate ? ["game-update"] : []),
                ...(withTypedConfig ? ["config-edit"] : []),
              ],
              ...(withUpdate
                ? {
                    updateLimits: {
                      requireBackupFirst: true,
                      minIntervalSeconds: 300,
                      minFreeDiskMb: 1024,
                    },
                  }
                : {}),
              ...(backupDir !== undefined
                ? {
                    backupLimits: {
                      dir: backupDir,
                      maxCount: 5,
                      minFreeDiskMb: 512,
                    },
                  }
                : {}),
              ...(withTypedConfig
                ? {
                    writableConfigs: [
                      {
                        path: "server.properties",
                        format: "properties",
                        fields: [
                          {
                            pointer: "/motd",
                            type: "string",
                            maxLength: 120,
                            access: "read-write",
                          },
                        ],
                      },
                    ],
                  }
                : {}),
            },
          }
        : {}),
    },
  });
}

describe("092-pre: deploy-time move-hold for Docker game workflows", () => {
  it("keeps web apps, non-game no-web apps, native LinuxGSM games, and non-runtime=docker game plans unchanged", () => {
    // 1. Web app: keeps MOVE_COPIED_NOTICE verbatim and omits the Docker-game sentinel.
    const webStart = switchCommands(testPlan(), []).join("\n");
    expect(webStart).toContain(MOVE_HELD_TEST);
    expect(webStart).toContain(shellQuote(MOVE_COPIED_NOTICE));
    expect(webStart).not.toContain(MOVE_HOLD_SENTINEL);
    expect(webStart).not.toContain(shellQuote(MOVE_COPIED_NOTICE_NO_WEB));

    // 2. Non-game no-web apps: no deploy-time move-hold block at all.
    for (const plan of [noWebProcessPlan(), noWebCommandPlan("python -m bot.health")]) {
      const start = switchCommands(plan, []).join("\n");
      expect(start).not.toContain(`if [ "$MODE" = deploy ] && ${MOVE_HELD_TEST}`);
      expect(start).not.toContain(MOVE_HOLD_SENTINEL);
      expect(start).not.toContain(MOVE_WAITING_NOTICE);
      expect(start).not.toContain(MOVE_COPIED_NOTICE);
      expect(start).not.toContain(MOVE_COPIED_NOTICE_NO_WEB);
      expect(start).not.toContain("its domain still leads");
    }

    // 3. Native LinuxGSM game: no deploy-time move-hold block in switchCommands or workflow.
    const nativeBase = noWebProcessPlan();
    const nativePlan = DeployPlanSchema.parse({
      ...nativeBase,
      gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
    });
    const nativeStart = switchCommands(nativePlan, []).join("\n");
    expect(nativeStart).not.toContain(`if [ "$MODE" = deploy ] && ${MOVE_HELD_TEST}`);
    expect(nativeStart).not.toContain(MOVE_HOLD_SENTINEL);
    const nativeWorkflow = renderWorkflow(nativePlan, testContext()).content;
    expect(nativeWorkflow).not.toContain(MOVE_HOLD_SENTINEL);
    expect(nativeWorkflow).not.toContain(MOVE_WAITING);

    // 4. Plan with gameServer.agent enabled but runtime NOT explicitly "docker": must NOT key off hasGameAgent.
    const implicitAgentPlan = DeployPlanSchema.parse({
      ...noWebProcessPlan(),
      deploy: { strategy: "recreate", drainSeconds: 30 },
      gameServer: {
        agent: {
          enabled: true,
          allowedActions: ["status", "restart"],
        },
      },
    });
    const implicitStart = switchCommands(implicitAgentPlan, []).join("\n");
    expect(implicitStart).not.toContain(`if [ "$MODE" = deploy ] && ${MOVE_HELD_TEST}`);
    expect(implicitStart).not.toContain(MOVE_HOLD_SENTINEL);
  });

  it("emits the deploy-time move-hold block before the first docker compose up and game-agent start for Docker games", () => {
    const plan = dockerGamePlan({ withAgent: true });
    const start = switchCommands(plan, []).join("\n");

    const sentinelIdx = start.indexOf(MOVE_HOLD_SENTINEL);
    const firstComposeUpIdx = start.indexOf("docker compose up");
    const appStartIdx = start.indexOf("docker compose up -d --no-deps --remove-orphans app");
    const agentStartIdx = start.indexOf("docker compose up -d --no-deps --force-recreate");

    expect(sentinelIdx).toBeGreaterThan(-1);
    expect(firstComposeUpIdx).toBeGreaterThan(-1);
    expect(appStartIdx).toBeGreaterThan(-1);
    expect(agentStartIdx).toBeGreaterThan(-1);

    // Sentinel sits inside the deploy-time hold block before the very first `docker compose up`
    // and before both app start and game-agent start.
    expect(sentinelIdx).toBeLessThan(firstComposeUpIdx);
    expect(sentinelIdx).toBeLessThan(appStartIdx);
    expect(sentinelIdx).toBeLessThan(agentStartIdx);

    // Uses the shared predicate and no-web copied notice (never mentions a web domain).
    expect(start).toContain(`if [ "$MODE" = deploy ] && ${MOVE_HELD_TEST}; then`);
    expect(start).toContain(shellQuote(MOVE_WAITING_NOTICE));
    expect(start).toContain(shellQuote(MOVE_COPIED_NOTICE_NO_WEB));
    expect(start).not.toContain("its domain still leads");

    // Held Docker game with gameAgent and WITHOUT serverAgent still writes OPSCREW_DEPLOY_UID/GID
    // and never invokes undefined `progress`.
    const holdBlockEnd = start.indexOf("\nfi\n", sentinelIdx);
    expect(holdBlockEnd).toBeGreaterThan(sentinelIdx);
    const holdBlock = start.slice(sentinelIdx, holdBlockEnd);
    expect(holdBlock).toContain(WRITE_ENV_WITH_IDS);
    expect(holdBlock).toContain("OPSCREW_DEPLOY_UID=");
    expect(holdBlock).toContain("OPSCREW_DEPLOY_GID=");
    expect(holdBlock).not.toContain('progress "$progress_step" done');

    // Rendered workflow also carries the sentinel and zero domain notices.
    const wf = workflowWithScripts(plan, testContext()).content;
    expect(wf).toContain(MOVE_HOLD_SENTINEL);
    expect(wf).not.toContain("its domain still leads");
  });

  it("writes progress done on the held path when serverAgent is on, and emits hold even without gameAgent", () => {
    const withAgent = dockerGamePlan({ withAgent: true });
    const withServerAgent = switchCommands(withAgent, [], undefined, {
      serverAgent: "on",
    }).join("\n");
    const sentinelIdx = withServerAgent.indexOf(MOVE_HOLD_SENTINEL);
    const holdBlockEnd = withServerAgent.indexOf("\nfi\n", sentinelIdx);
    const holdBlock = withServerAgent.slice(sentinelIdx, holdBlockEnd);
    expect(holdBlock).toContain(WRITE_ENV_WITH_IDS);
    expect(holdBlock).toContain('progress "$progress_step" done');

    // Docker game WITHOUT gameAgent still gets the move-hold block before docker compose up,
    // using plain APP_IMAGE write (no UID/GID needed without either agent).
    const noAgent = dockerGamePlan({ withAgent: false });
    const noAgentStart = switchCommands(noAgent, []).join("\n");
    const noAgentSentinel = noAgentStart.indexOf(MOVE_HOLD_SENTINEL);
    const noAgentFirstUp = noAgentStart.indexOf("docker compose up");
    expect(noAgentSentinel).toBeGreaterThan(-1);
    expect(noAgentSentinel).toBeLessThan(noAgentFirstUp);
    expect(noAgentStart).not.toContain("its domain still leads");
    const noAgentHoldBlock = noAgentStart.slice(
      noAgentSentinel,
      noAgentStart.indexOf("\nfi\n", noAgentSentinel),
    );
    expect(noAgentHoldBlock).not.toContain("OPSCREW_DEPLOY_UID=");

    // Preview scripts omit the deploy-time move-hold block.
    const previewStart = switchCommands(withAgent, [], undefined, { preview: true }).join("\n");
    expect(previewStart).not.toContain(MOVE_HOLD_SENTINEL);
  });
});

describe("#509: a reader of the run can tell a started app from one a move holds", () => {
  type Step = { id?: string; name?: string; if?: string; run?: string };
  type Job = { name?: string; steps?: Step[] };
  const jobs = (plan: Parameters<typeof renderWorkflow>[0]) =>
    Object.values(
      (parse(workflowWithScripts(plan, testContext()).content) as { jobs: Record<string, Job> })
        .jobs,
    );
  const steps = (plan: Parameters<typeof renderWorkflow>[0]) =>
    jobs(plan).flatMap((job) => job.steps ?? []);
  const HEALTH = "Check that the app is healthy";

  it("gives a Docker game the waiting output and a health step with the web apps' condition", () => {
    const web = steps(testPlan()).find((s) => s.name === HEALTH);
    const started = "steps.start.outputs.waiting != 'true' && steps.start.outputs.moved != 'true'";
    // Only an app with a web part can be closed for maintenance.
    expect(web?.if).toBe(`${started} && steps.start.outputs.closed != 'true'`);
    for (const withAgent of [true, false]) {
      const game = steps(dockerGamePlan({ withAgent }));
      const start = game.findIndex((s) => s.id === "start");
      const health = game.findIndex((s) => s.name === HEALTH);
      expect(health).toBeGreaterThan(start);
      expect(game[health]?.if).toBe(started);
      const run = game[start]?.run ?? "";
      expect(run).toContain(`grep -qxF ${shellQuote(MOVE_WAITING_NOTICE)}`);
      // On copied data the game does start here, so the run counts as a deploy.
      expect(run).not.toContain('echo "moved=true"');
    }
  });

  it("adds neither to an app without a web process that isn't a Docker game", () => {
    const plain = steps(noWebProcessPlan());
    expect(plain.some((s) => s.name === HEALTH)).toBe(false);
    expect(plain.find((s) => s.id === "start")?.run).not.toContain("waiting=true");
  });

  it("keeps the names that readers of a run match", () => {
    for (const plan of [testPlan(), dockerGamePlan()]) {
      const names = steps(plan).map((s) => s.name);
      expect(names).toContain("Start the new version");
      expect(names).toContain(HEALTH);
      expect(jobs(plan).map((job) => job.name)).toContain("Label the deployed image");
    }
  });
});

describe("092-pre: gameAgentUploadLines worldDir guard while move-held", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("keeps output unchanged when worldDir is unset", () => {
    const plan = dockerGamePlan({
      withAgent: true,
      worldDir: undefined,
      backupDir: "worlds",
      withUpdate: false,
    });
    const lines = gameAgentUploadLines(plan, "/srv/apps/bot", (cmd) => `ssh host '${cmd}'`);
    expect(lines).toHaveLength(2);
    const prep = lines[1] ?? "";
    expect(prep).not.toContain(MOVE_HELD_TEST);
    expect(prep).not.toContain(MOVE_WAITING);
    expect(prep).toContain(
      "mkdir -p game-data/data game-backups/worlds && touch game-agent.audit.jsonl && chmod 0640 game-agent.audit.jsonl",
    );
  });

  it("guards worldDir mkdir inside the else-branch of MOVE_HELD_TEST without chown -R/chmod -R", () => {
    const plan = dockerGamePlan({
      withAgent: true,
      worldDir: "serverfiles/saves",
      backupDir: "worlds",
      withUpdate: true,
      withTypedConfig: true,
    });
    const captured: string[] = [];
    const lines = gameAgentUploadLines(plan, "/srv/apps/bot", (cmd) => {
      captured.push(cmd);
      return `ssh host '${cmd}'`;
    });
    expect(lines).toHaveLength(2);
    const cmd = captured[1] ?? "";

    // No single quotes in the remote command (safe inside OVER_SSH single quotes).
    expect(cmd).not.toContain("'");
    // No recursive chown/chmod that could touch or mutate game-data/<dataDir>.
    expect(cmd).not.toMatch(/\b(?:chown|chmod)\s+-R\b/);

    // Verify exact branch structure: held (then) creates ONLY empty dataDir + siblings,
    // while worldDir sits strictly in the else-branch.
    const ifMarker = `if ${MOVE_HELD_TEST}; then `;
    const ifIdx = cmd.indexOf(ifMarker);
    const elseIdx = cmd.indexOf("; else ", ifIdx);
    const fiIdx = cmd.indexOf("; fi", elseIdx);
    expect(ifIdx).toBeGreaterThan(-1);
    expect(elseIdx).toBeGreaterThan(ifIdx);
    expect(fiIdx).toBeGreaterThan(elseIdx);

    const thenBranch = cmd.slice(ifIdx + ifMarker.length, elseIdx);
    const elseBranch = cmd.slice(elseIdx + "; else ".length, fiIdx);
    const afterFi = cmd.slice(fiIdx + "; fi".length);

    expect(thenBranch).toBe("mkdir -p game-data/data game-backups/worlds game-control/data");
    expect(thenBranch).not.toContain("serverfiles/saves");
    expect(elseBranch).toBe(
      "mkdir -p game-data/data game-data/data/serverfiles/saves game-backups/worlds game-control/data",
    );
    expect(afterFi).toBe(
      " && mkdir -p -m 0700 game-config-recovery/data && touch game-agent.audit.jsonl && chmod 0640 game-agent.audit.jsonl",
    );
  });

  it.skipIf(!shWorks())(
    "executes the upload mkdir guard: empty game-data/<dataDir> while held, full tree after copied or without marker",
    () => {
      const plan = dockerGamePlan({
        withAgent: true,
        worldDir: "serverfiles/saves",
        backupDir: "worlds",
        withUpdate: true,
        withTypedConfig: false,
      });

      const runUpload = (markerContent: string | undefined) => {
        const dir = mkdtempSync(join(tmpdir(), "opscrew-g92pre-upload-")).replaceAll("\\", "/");
        dirs.push(dir);
        mkdirSync(dir, { recursive: true });
        if (markerContent !== undefined) {
          writeFileSync(join(dir, MOVE_WAITING), markerContent);
        }
        const captured: string[] = [];
        gameAgentUploadLines(plan, dir, (cmd) => {
          captured.push(cmd);
          return cmd;
        });
        const res = runSh(["set -eu", captured[1] ?? ""], [], {});
        expect(res.status, res.output).toBe(0);
        return dir;
      };

      // 1. Held (empty .move.waiting): game-data/data exists and is EMPTY; siblings exist.
      const heldDir = runUpload("");
      expect(existsSync(join(heldDir, "game-data/data"))).toBe(true);
      expect(readdirSync(join(heldDir, "game-data/data"))).toEqual([]);
      expect(existsSync(join(heldDir, "game-data/data/serverfiles/saves"))).toBe(false);
      expect(existsSync(join(heldDir, "game-backups/worlds"))).toBe(true);
      expect(existsSync(join(heldDir, "game-control/data"))).toBe(true);
      expect(existsSync(join(heldDir, "game-agent.audit.jsonl"))).toBe(true);

      // 2. Copied (.move.waiting says "copied"): worldDir IS created.
      const copiedDir = runUpload(`${MOVE_COPIED}\n`);
      expect(existsSync(join(copiedDir, "game-data/data/serverfiles/saves"))).toBe(true);

      // 3. No marker: worldDir IS created.
      const normalDir = runUpload(undefined);
      expect(existsSync(join(normalDir, "game-data/data/serverfiles/saves"))).toBe(true);
    },
  );
});
