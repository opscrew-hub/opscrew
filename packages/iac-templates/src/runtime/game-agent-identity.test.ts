// Byte identity of plans without typed config grants (feature 089, spec SC-8901, plan.md D8):
// every game fixture plan renders its agent script, its bounds manifest (version 1), Compose, the
// deploy steps and the approval note as the committed snapshots, recorded before typed mode existed.
// The agent's script itself changes with each feature of its own (101): only its hash moves then.
// A pin refresh changes none of them: pins are written as placeholders, as the other snapshots do.
import { sha256Hex } from "@opscrew/core";
import {
  DEFAULT_GAME_DATA_DIR,
  type DeployPlan,
  DeployPlanSchema,
  GAME_SERVER_ACTIONS,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { noWebProcessPlan, testContext, testPlan } from "../__fixtures__/plans";
import { withPinPlaceholders } from "../pin-snapshots";
import { renderWorkflowFiles } from "../workflow";
import { inEnvironment } from "../workflow/__fixtures__/plans";
import { gameAgentApprovalNote, renderGameAgentBounds, renderGameAgentFiles } from "./game-agent";
import { renderCompose } from "./index";

const VERSION = "0.2.17";

/** `base` (the test plan by default) with `agent` as its game agent and the recreate strategy. */
function gamePlan(agent: Record<string, unknown>, base: DeployPlan = testPlan()): DeployPlan {
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: { agent },
  });
}

/** The game fixture plans of this package's tests, by name. */
const PLANS: readonly (readonly [string, () => DeployPlan])[] = [
  [
    "full",
    () =>
      gamePlan({
        enabled: true,
        dataDir: DEFAULT_GAME_DATA_DIR,
        worldDir: "world",
        allowedActions: [...GAME_SERVER_ACTIONS],
        writableConfigs: [
          { path: "server.properties", allowedKeys: ["motd", "difficulty", "max-players", "pvp"] },
          { path: "config/world.ini", allowedKeys: ["view-distance", "gamemode"] },
        ],
        updateLimits: {
          requireBackupFirst: true,
          minIntervalSeconds: 600,
          minFreeDiskMb: 2048,
          buildMarkerPath: "version.txt",
        },
        backupLimits: { dir: "worlds", maxCount: 14, minFreeDiskMb: 2048 },
      }),
  ],
  [
    "status-staging",
    () =>
      gamePlan(
        { enabled: true, allowedActions: ["status"] },
        inEnvironment(testPlan(), { name: "staging" }),
      ),
  ],
  [
    "config-edit",
    () =>
      gamePlan({
        enabled: true,
        allowedActions: ["status", "config-edit", "restart"],
        writableConfigs: [{ path: "serverfiles/server.properties", allowedKeys: ["motd"] }],
      }),
  ],
  [
    "console-linuxgsm",
    () =>
      gamePlan({
        enabled: true,
        dataDir: "mc-data",
        appDataPath: "/data",
        console: "linuxgsm",
        allowedActions: ["status", "console-command", "config-edit"],
        writableConfigs: [{ path: "serverfiles/server.cfg", allowedKeys: ["hostname"] }],
      }),
  ],
  [
    "console-rcon",
    () =>
      gamePlan({
        enabled: true,
        dataDir: "mc-data",
        appDataPath: "/data",
        console: "rcon",
        rcon: { port: 25575, passwordVar: "RCON_PASSWORD" },
        allowedActions: ["status", "console-command", "restart"],
      }),
  ],
  [
    "native-linuxgsm",
    () =>
      DeployPlanSchema.parse({
        ...noWebProcessPlan({ provider: "own" }),
        gameServer: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "armarserver" },
          agent: {
            enabled: true,
            console: "linuxgsm",
            allowedActions: ["status", "restart", "config-edit", "world-backup"],
            writableConfigs: [{ path: "server.cfg", allowedKeys: ["name"] }],
            worldDir: "world",
            backupLimits: { dir: "copies", minFreeDiskMb: 100, maxCount: 1 },
          },
        },
      }),
  ],
];

/**
 * One output: its text with its SHA-256, or with `hashOnly` its SHA-256 alone, for the large ones
 * (the agent script and the workflow files).
 * Pins are placeholders before hashing, so a pin refresh changes no hash.
 */
function section(name: string, content: string | undefined, hashOnly = false): string {
  if (content === undefined) return `=== ${name}: none\n`;
  const text = withPinPlaceholders(content);
  const head = `=== ${name} sha256:${sha256Hex(text)}\n`;
  return hashOnly ? head : `${head}${text}${text.endsWith("\n") ? "" : "\n"}`;
}

/** Everything a game plan renders that typed mode must leave alone, as one text. */
function outputsOf(plan: DeployPlan): string {
  const native = plan.gameServer?.runtime === "linuxgsm";
  return [
    section("bounds", renderGameAgentBounds(plan)?.content),
    section("approval note", gameAgentApprovalNote(plan)),
    ...renderGameAgentFiles(plan).map((file) =>
      section(file.path, file.content, file.path.endsWith(".mjs")),
    ),
    ...(native
      ? []
      : [section("compose", renderCompose(plan, { opscrewVersion: VERSION }).content)]),
    ...renderWorkflowFiles(plan, testContext()).map((file) =>
      section(file.path, file.content, true),
    ),
  ].join("");
}

describe("game plans without typed config grants (SC-8901)", () => {
  it.each(PLANS)("%s renders byte for byte as before feature 089", async (name, plan) => {
    await expect(outputsOf(plan())).toMatchFileSnapshot(`./__snapshots__/identity/${name}.txt`);
  });
});
