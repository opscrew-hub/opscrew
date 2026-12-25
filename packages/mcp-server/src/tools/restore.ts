import type { McpServer } from "@modelcontextprotocol/server";
import {
  type DrillSnapshotOptions,
  drillSnapshot,
  restoreSnapshot,
  shellWord,
} from "@opscrew/agents";
import { listText, OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { type CallExtra, registerDialogTool } from "./dialog-tool";
import { dialogHandler, REQUIRES_USER, requireDialogs } from "./elicitation";
import {
  andApp,
  appInput,
  environmentInput,
  projectDirInput,
  runTool,
  ToolFailure,
  toolEnvironment,
  withRefusalHint,
} from "./shared";

/**
 * `opscrew_restore` (096 US4, FR-9613): `opscrew restore <id>` and `opscrew restore --drill [<id>]`
 * through the same agents' functions with the same options. Both are destroy-grade: the user
 * types the app's name (`<app>-drill` for a drill) in the dialog the agents' approval becomes, and
 * the approval checks it as the terminal does. A client without dialogs is refused before
 * anything runs.
 */
/** The drill outcomes the terminal ends with exit code 0 (`opscrew restore --drill`). */
const DRILL_PASSED: ReadonlySet<string> = new Set(["healthy", "removed", "none"]);

/** `options` is for tests only. */
export function registerRestoreTool(
  server: McpServer,
  deps: ResolvedMcpDeps,
  options: Pick<DrillSnapshotOptions, "services"> = {},
): void {
  registerDialogTool(
    server,
    "opscrew_restore",
    {
      title: "Restore a snapshot",
      description:
        "Put a snapshot's data back (everything written since is lost), or with drill prove one restores in a throwaway copy (default the latest). The user types the app's name (<app>-drill for a drill) in a dialog.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        id: z.string().trim().min(1).optional().describe("Snapshot id from opscrew_snapshots."),
        drill: z
          .boolean()
          .optional()
          .describe(
            "Restore into a throwaway copy; data stays. On AWS, Azure and Google Cloud a drill and a restore each make a paid database server, up to hours.",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: REQUIRES_USER,
    },
    ({ projectDir, app, environment, id, drill }, ctx: CallExtra) =>
      runTool(deps, ctx, "opscrew_restore", projectDir, async (call) => {
        if (id === undefined && drill !== true) {
          throw new OpsCrewError("INVALID_INPUT", "opscrew_restore needs the snapshot's id.", {
            hint: "opscrew_snapshots lists the snapshots and their ids; drill true drills the latest.",
          });
        }
        const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
        const word = id === undefined ? "" : ` ${shellWord(id)}`;
        const terminal = `npx opscrew restore${drill === true ? " --drill" : ""}${word}${flag}`;
        requireDialogs(ctx, terminal);
        const dialogs = dialogHandler(deps, ctx);
        const phase = await call.phaseDeps({
          approvalHandler: dialogs,
          app: appKey,
          environment: name,
        });
        try {
          if (drill === true) {
            const report = await drillSnapshot(phase, id, options);
            const data = { report, approvals: dialogs.decisions };
            // As the terminal exits 1, a drill that didn't pass is an error the model can't miss,
            // with its report beside it.
            if (!DRILL_PASSED.has(report.outcome)) {
              throw new ToolFailure("COMMAND_FAILED", report.summary, data, {
                hint: "Fix what the drill found, then call opscrew_restore with drill true again when the user asks.",
              });
            }
            return { text: report.summary, data };
          }
          const restored = await restoreSnapshot(phase, id ?? "", options);
          const saved = Object.values(restored.saved);
          return {
            text: [
              `Restored the snapshot ${restored.id} ${restored.where}: ${listText(restored.services.map((service) => service.name))}.`,
              ...(saved.length === 0
                ? []
                : [`The data as it was just before is in the snapshot ${listText(saved)}.`]),
              `Next: call opscrew_verify with environment ${name}${andApp(appKey)} to check the app.`,
            ].join("\n"),
            data: { ...restored, approvals: dialogs.decisions },
          };
        } catch (error) {
          // The agents' hint names `--confirm` and `--approve` for a script: never offered here.
          return withRefusalHint(
            error,
            `Nothing was changed. Call opscrew_restore again only when the user asks, or ask them to run \`${terminal}\` in their terminal.`,
          );
        }
      }),
  );
}
