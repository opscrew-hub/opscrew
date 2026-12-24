import type { McpServer } from "@modelcontextprotocol/server";
import { type GameSettingsServices, gameSettings, renderGameSettings } from "@opscrew/agents";
import { GAME_CONFIG_FORMATS, readArtifact } from "@opscrew/plan-schema";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { refuseUnconfirmedOwnServer } from "./elicitation";
import { appInput, environmentInput, projectDirInput, runTool, toolEnvironment } from "./shared";

/** Test-only collaborators for `opscrew_game_settings`. */
export interface GameToolOptions {
  services?: GameSettingsServices;
}

/**
 * `opscrew_game_settings` (feature 089, FR-8980): what `opscrew game settings --json` prints: the
 * files that could hold a game's settings, or one file's settings by name and type, never a value.
 * It grants nothing: that stays with the user, in the terminal or the declaration.
 */
export function registerGameSettingsTool(
  server: McpServer,
  deps: ResolvedMcpDeps,
  options: GameToolOptions = {},
): void {
  server.registerTool(
    "opscrew_game_settings",
    {
      title: "Game settings files",
      description:
        "List a game server's settings files, or with file one file's settings (name, type, access; never a value; secrets and names without a value only counted). Read-only. In the terminal, `npx opscrew game settings` grants some for the dashboard (--allow) and lists names without a value (--show-empty).",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        file: z.string().min(1).optional().describe("A path the list gave."),
        root: z.enum(["data", "home"]).optional().describe("The file's root in the list."),
        format: z.enum(GAME_CONFIG_FORMATS).optional().describe("Only when several formats fit."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ projectDir, app, environment, file, root, format }, ctx) =>
      runTool(deps, ctx, "opscrew_game_settings", projectDir, async (call) => {
        const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
        const phase = await call.phaseDeps({ app: appKey, environment: name });
        const plan = await readArtifact("plan", phase.paths.files.plan);
        await refuseUnconfirmedOwnServer(plan, phase.paths, "game settings", "Nothing was read.");
        const report = await gameSettings(phase, {
          ...(file === undefined ? {} : { path: file }),
          ...(root === undefined ? {} : { root }),
          ...(format === undefined ? {} : { format }),
          ...(options.services === undefined ? {} : { services: options.services }),
        });
        return { text: renderGameSettings(report, flag), data: { ...report } };
      }),
  );
}
