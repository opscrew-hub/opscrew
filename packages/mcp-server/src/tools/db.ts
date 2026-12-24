import type { McpServer } from "@modelcontextprotocol/server";
import {
  approvalRequestLines,
  isPromotionEnding,
  type ProvisionServices,
  promoteReplica,
} from "@opscrew/agents";
import type { ApprovalHandler, ApprovalRequest } from "@opscrew/contracts";
import { approvalDecision, isUserFacingError } from "@opscrew/core";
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

/** Test-only collaborators for `opscrew_db_promote`. */
export interface DbToolOptions {
  /** The promotion run instead of the agents' own. */
  promoteReplica?: typeof promoteReplica;
  /** The servers' shells, GitHub and the waits of the promotion. */
  services?: ProvisionServices;
}

const TOOL = "opscrew_db_promote";

/**
 * `opscrew_db_promote` (057, design 8.): the app switched to its PostgreSQL standby. Without
 * `planHash` it returns the promotion's plan and hash, refusing its approval without a dialog, so
 * nothing changes. With the `planHash` the user reviewed, it promotes only after the user typed
 * the standby's server name (and the old primary's, when it can't be reached) in the client's
 * dialogs; a plan whose hash changed since is refused without a dialog. `options` is for tests.
 */
export function registerDbTools(
  server: McpServer,
  deps: ResolvedMcpDeps,
  options: DbToolOptions = {},
): void {
  const promote = options.promoteReplica ?? promoteReplica;
  registerDialogTool(
    server,
    TOOL,
    {
      title: "Switch the app to its database's standby",
      description:
        "Promote a PostgreSQL standby and point the app at it; the old primary stops for good. Only when the user asks. Without planHash: the plan and its hash, changing nothing; show it to the user. With the planHash they reviewed: the USER types the server name(s) in a dialog.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        db: z
          .string()
          .min(1)
          .optional()
          .describe("Only when several databases have a replica: its name."),
        planHash: z
          .string()
          .regex(/^[0-9a-fA-F]{64}$/)
          .optional()
          .describe("The hash a call without it returned, once the user reviewed that plan."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: REQUIRES_USER,
    },
    ({ projectDir, app, environment, db, planHash }, ctx: CallExtra) =>
      runTool(deps, ctx, TOOL, projectDir, async (call) => {
        const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
        const database = db?.trim() || undefined;
        const terminal = `npx opscrew db promote${database === undefined ? "" : ` ${database}`}${flag}`;
        const run = (approvalHandler: ApprovalHandler) =>
          call.phaseDeps({ approvalHandler, app: appKey, environment: name }).then((phase) =>
            promote(phase, {
              ...(database === undefined ? {} : { db: database }),
              ...(options.services === undefined ? {} : { services: options.services }),
            }),
          );
        const refuse = (reason: string) => approvalDecision(deps.clock, TOOL, false, { reason });

        if (planHash === undefined) {
          // The plan only: its approval is refused without a dialog, before anything changes.
          let shown: ApprovalRequest | undefined;
          const planning: ApprovalHandler = {
            request: async (request) => {
              if (shown === undefined && request.planHash !== undefined) shown = request;
              return refuse(`${TOOL} without planHash only shows the plan`);
            },
          };
          try {
            await run(planning);
          } catch (error) {
            if (shown === undefined || !isUserFacingError(error)) throw error;
            if (error.code !== "APPROVAL_REFUSED") throw error;
            return {
              text: [
                shown.title,
                "",
                ...approvalRequestLines(shown),
                `Nothing was changed. Show this plan to the user. Only when they ask to promote, call ${TOOL} again with planHash ${shown.planHash} and the same inputs: they type ${shown.confirmPhrase} in a dialog (and the old server's name too when the plan says it can't be reached).`,
              ].join("\n"),
              data: { promotionHash: shown.planHash, confirm: shown.confirmPhrase },
            };
          }
          throw new Error(`${TOOL} finished without asking for the promotion's approval`);
        }

        requireDialogs(ctx, terminal);
        const wanted = planHash.toLowerCase();
        const dialogs = dialogHandler(deps, ctx);
        let changed: string | undefined;
        /** The reviewed plan's dialog was shown; what follows it is shown in full in its own. */
        let asked = false;
        let ended = false;
        const approvals: ApprovalHandler = {
          request: async (request) => {
            const reviewed =
              request.planHash === undefined || request.planHash.toLowerCase() === wanted;
            if (isPromotionEnding(request) && (reviewed || asked)) {
              // Not promoted: whether to end what an earlier run of it left instead.
              const decision = await dialogs.request(request);
              ended = decision.approved;
              return decision;
            }
            if (reviewed) {
              asked = true;
              return dialogs.request(request);
            }
            changed ??= request.planHash;
            return refuse(
              `the plan changed since the user reviewed it: its hash is now ${changed}`,
            );
          },
        };
        try {
          await run(approvals);
        } catch (error) {
          // The agent's hint names `--confirm` and `--approve` for a terminal: never offered here.
          if (isUserFacingError(error) && error.code === "APPROVAL_REFUSED") {
            withHint(
              error,
              changed === undefined
                ? `The user did not approve it; nothing was changed. Call ${TOOL} again only when the user asks, or ask them to run \`${terminal}\` in their terminal.`
                : `Call ${TOOL} without planHash to show the user the new plan.`,
            );
          }
          throw error;
        }
        if (ended) {
          return {
            text: `Nothing was promoted. The user ended the promotion that an earlier run left part way: the database stays on its server, and that promotion no longer holds the app.`,
            data: { ended: true, approvals: dialogs.decisions },
          };
        }
        return {
          text: `Promoted the standby (promotion ${wanted}): it is the primary now, and the app uses it. Next: the user runs \`npx opscrew provision${flag}\` to publish the rewritten files and resume the deploys, then \`npx opscrew db replica rebuild${database === undefined ? "" : ` ${database}`}${flag}\` in a terminal to make the old primary the standby again. If the app's own server was lost with the old primary, the app has no server: the user merges the rewritten opscrew/plan.yaml into the deploy branch, then runs \`npx opscrew retarget --to <target> --server-lost app${flag}\` instead of provision.`,
          data: { promotionHash: wanted, approvals: dialogs.decisions },
        };
      }),
  );
}
