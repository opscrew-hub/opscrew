import type { McpServer } from "@modelcontextprotocol/server";
import {
  type AppControlServices,
  maintainApp,
  shellWord,
  writeMaintenancePage,
} from "@opscrew/agents";
import { isUserFacingError, OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { type CallExtra, registerDialogTool } from "./dialog-tool";
import { dialogHandler, REQUIRES_USER, requireDialogs } from "./elicitation";
import {
  appInput,
  environmentInput,
  projectDirInput,
  runTool,
  toolEnvironment,
  withHint,
} from "./shared";

/** Test-only collaborators for `opscrew_maintenance` (production uses the real ones). */
export interface MaintenanceToolOptions {
  services?: AppControlServices;
}

/**
 * `opscrew_maintenance` (feature 107): closes an environment's app for planned maintenance, with a
 * page for its visitors, opens it again, or writes that page for the user to change. The user approves
 * closing and opening in a dialog, and types the app's name to close it; the model never approves.
 */
export function registerMaintenanceTool(
  server: McpServer,
  deps: ResolvedMcpDeps,
  options: MaintenanceToolOptions = {},
): void {
  registerDialogTool(
    server,
    "opscrew_maintenance",
    {
      title: "Maintenance mode",
      description:
        "Close an app for planned maintenance (on: visitors get a page, web/workers/cron stop, databases keep running) or open it (off), after user dialog approval. page: write opscrew/maintenance.html for the user to edit.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        action: z.enum(["on", "off", "page"]).describe("What to do."),
        reason: z
          .string()
          .optional()
          .describe(
            "on: why, one line up to 200 characters; visitors never see it. Closing again keeps it; an empty one removes it.",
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
    ({ projectDir, app, environment, action, reason }, ctx: CallExtra) =>
      runTool(deps, ctx, "opscrew_maintenance", projectDir, async (call) => {
        const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
        if (reason !== undefined && action !== "on") {
          throw new OpsCrewError("INVALID_INPUT", "reason only goes with the action on.");
        }
        if (action === "page") {
          const phase = await call.phaseDeps({ app: appKey, environment: name });
          const page = await writeMaintenancePage(phase.paths);
          return {
            text: page.written
              ? `Wrote OpsCrew's maintenance page to ${page.file}. The user can change it, with everything it shows inside that one file, and commits it; opscrew_maintenance with action on shows it to visitors.`
              : `${page.file} is there already, so OpsCrew left it as it is.`,
            data: { ...page },
          };
        }
        const terminal = `npx opscrew maintenance ${action}${reason === undefined ? "" : ` --reason ${shellWord(reason)}`}${flag}`;
        requireDialogs(ctx, terminal);
        const dialogs = dialogHandler(deps, ctx);
        const phase = await call.phaseDeps({
          approvalHandler: dialogs,
          app: appKey,
          environment: name,
        });
        try {
          const result = await maintainApp(phase, {
            verb: action,
            ...(reason === undefined ? {} : { reason }),
            ...(options.services === undefined ? {} : { services: options.services }),
          });
          return {
            text: [
              result.summary,
              ...result.servers
                .filter((each) => each.services.length > 0)
                .map(
                  (each) =>
                    `${action === "on" ? "Stopped" : "Started"} on ${each.name}: ${each.services.join(", ")}.`,
                ),
              ...result.warnings.map((warning) => `Warning: ${warning}`),
              result.closed
                ? "Only opscrew_maintenance with action off opens the app again: a deploy leaves it closed."
                : "Next: call opscrew_status to confirm the services are running.",
            ].join("\n"),
            data: { ...result, approvals: dialogs.decisions },
          };
        } catch (error) {
          // The command's own hint names `--approve <hash>` for a terminal: never offered here.
          if (isUserFacingError(error) && error.code === "APPROVAL_REFUSED") {
            withHint(
              error,
              `The user declined; nothing was changed. Call opscrew_maintenance again only when the user asks, or ask them to run \`${terminal}\` in their terminal.`,
            );
          }
          throw error;
        }
      }),
  );
}
