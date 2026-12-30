import type { McpServer } from "@modelcontextprotocol/server";
import {
  type DrillSnapshotOptions,
  drillSnapshot,
  type RestoredSnapshot,
  restoreSnapshot,
  shellWord,
} from "@opscrew/agents";
import { listText, OpsCrewError } from "@opscrew/core";
import { formatUtc } from "@opscrew/secops";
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

/** The time that the id of a server's snapshot says, or that a cloud's files go back to. */
function timeOf(id: string): string | undefined {
  const iso = id.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z");
  return /^\d{4}-\d\d-\d\dT/.test(iso) ? iso : undefined;
}

/** What puts back what the app had before the restore, as the terminal says it. */
function waysBack({ saved, savedAt }: RestoredSnapshot, flag: string): string[] {
  // A cloud's files go back to a time; a server's `files` is an extra server of that name.
  const files = saved.files?.includes("-") === true ? saved.files : undefined;
  const data = Object.fromEntries(
    Object.entries(saved).filter(([name]) => name !== "files" || files === undefined),
  );
  const line = (what: string, id: string, at: string | undefined, only = "") =>
    `${what} ${at === undefined ? "before the change" : `at ${formatUtc(at)}, before the change`}: \`npx opscrew restore ${shellWord(id)}${only}${flag}\`.`;
  // Machines whose snapshots have one id go back together.
  const ids = [...new Set(Object.values(data))];
  const lines = ids.map((id) => {
    const of = Object.keys(data)
      .filter((server) => data[server] === id)
      .map((server) => (server === "app" ? "the app's server" : `server ${server}`));
    return line(
      `The data${ids.length === 1 ? "" : ` of ${listText(of)}`} as it was`,
      id,
      savedAt ?? timeOf(id),
    );
  });
  return [
    ...(lines.length === 0
      ? []
      : [
          ...lines.slice(0, -1),
          `${lines.at(-1)} What the app wrote after that and before the change isn't in it.`,
        ]),
    ...(files === undefined
      ? []
      : [line("The files as they were", files, timeOf(files), " --only files")]),
  ];
}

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
        "Put a snapshot's data back (everything written since is lost), or with drill prove one restores in a throwaway copy (default the latest). The user types the app's name (<app>-drill for a drill) in a dialog. For a few deleted rows don't restore: in the user's terminal `npx opscrew restore --drill <id> --keep` keeps the copy to read them from.",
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
          return {
            text: [
              `Restored the snapshot ${restored.id} ${restored.where}: ${listText(restored.services.map((service) => service.name))}.`,
              ...waysBack(restored, flag),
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
