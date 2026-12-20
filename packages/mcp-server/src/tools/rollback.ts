import type { ElicitResult, McpServer } from "@modelcontextprotocol/server";
import { type RollbackResult, rollback, shellWord, WORKER_SECRET_NAME } from "@opscrew/agents";
import { isUserFacingError, OpsCrewError } from "@opscrew/core";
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
  toolEnvironment,
  withHint,
} from "./shared";

const ChoiceAnswer = z.object({ choice: z.string() });

/** One of the terminal's questions: its wording, its choices in order, and where it starts. */
interface Choice<T extends string> {
  message: string;
  choices: readonly { value: T; label: string }[];
  initial: T;
}

/**
 * Asks the user (never the model) the terminal's question `question` in a dialog: a form with
 * one field to pick a choice. Returns the value picked.
 * @throws `refusal` on a decline, a cancel, a client error or an answer not offered.
 */
async function askChoice<T extends string>(
  deps: Pick<ResolvedMcpDeps, "redactor">,
  extra: CallExtra,
  question: Choice<T>,
  refusal: OpsCrewError,
): Promise<T> {
  let result: ElicitResult;
  try {
    result = await extra.elicit({
      mode: "form",
      message: deps.redactor.redact(
        `${question.message}\n\nYour coding agent cannot choose this for you.`,
      ),
      requestedSchema: {
        type: "object",
        properties: {
          choice: {
            type: "string",
            title: question.message,
            oneOf: question.choices.map((choice) => ({ const: choice.value, title: choice.label })),
            default: question.initial,
          },
        },
        required: ["choice"],
      },
    });
  } catch {
    throw refusal;
  }
  const picked =
    result.action === "accept"
      ? ChoiceAnswer.safeParse(result.content ?? {}).data?.choice
      : undefined;
  const choice = question.choices.find((one) => one.value === picked);
  if (choice === undefined) throw refusal;
  return choice.value;
}

/**
 * `opscrew_rollback` (096 US4, FR-9612): `opscrew rollback` through the agents' `rollback`, with
 * the terminal's questions as dialogs: how to treat the database and whether a restore of the
 * snapshot keeps the app's queues, then the `promote` approval, which shows the release it returns
 * to and the database's treatment and, when the data changes, needs the app's name typed. Only the
 * user answers them; a client without dialogs is refused before anything runs. `to` and
 * `allowOldSecrets` are the CLI's `--to` and `--allow-old-secrets`, given only by the user.
 */
export function registerRollbackTool(server: McpServer, deps: ResolvedMcpDeps): void {
  registerDialogTool(
    server,
    "opscrew_rollback",
    {
      title: "Roll back an environment",
      description:
        "Put an environment back on its previous deployment (or `to`) with no build, after the user approves in a dialog showing that release and the database's treatment. Its deploys then pause until `npx opscrew rollback --resume`. to and allowOldSecrets: only when the user gives them.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        to: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Commit, digest or version to go back to, user-named."),
        allowOldSecrets: z
          .array(z.string().regex(WORKER_SECRET_NAME))
          .min(1)
          .optional()
          .describe("Confirmed secret names after refused rollback, user-given."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: REQUIRES_USER,
    },
    ({ projectDir, app, environment, to, allowOldSecrets }, ctx: CallExtra) =>
      runTool(deps, ctx, "opscrew_rollback", projectDir, async (call) => {
        const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
        const terminal = `npx opscrew rollback${flag}${to === undefined ? "" : ` --to ${shellWord(to)}`}${allowOldSecrets === undefined ? "" : ` --allow-old-secrets ${allowOldSecrets.join(",")}`}`;
        requireDialogs(ctx, terminal);
        const again = `Call opscrew_rollback again only when the user asks, or ask them to run \`${terminal}\` in their terminal.`;
        const dialogs = dialogHandler(deps, ctx);
        const phase = await call.phaseDeps({
          approvalHandler: dialogs,
          app: appKey,
          environment: name,
        });
        let result: RollbackResult;
        try {
          result = await rollback(phase, {
            ...(to === undefined ? {} : { to }),
            ...(allowOldSecrets === undefined ? {} : { allowOldSecrets }),
            chooseDatabase: (question) =>
              askChoice(
                deps,
                ctx,
                {
                  message: "How should the rollback treat the database?",
                  choices: question.offers.map((offer) => ({
                    value: offer.choice,
                    label: offer.text,
                  })),
                  initial: question.default,
                },
                new OpsCrewError(
                  "APPROVAL_REFUSED",
                  "The user cancelled the choice of how to treat the database. Nothing was changed.",
                  { hint: again },
                ),
              ),
            chooseKeepQueues: async (question) =>
              (await askChoice(
                deps,
                ctx,
                {
                  message:
                    "The snapshot holds the app's queues too. Restore them, or keep them as they are?",
                  choices: [
                    { value: "restore", label: question.restore },
                    { value: "keep", label: question.keep },
                  ],
                  initial: "restore",
                },
                new OpsCrewError(
                  "APPROVAL_REFUSED",
                  "The user cancelled the choice of what to do with the app's queues. Nothing was changed.",
                  { hint: again },
                ),
              )) === "keep",
          });
        } catch (error) {
          // The agent's hint names `--approve <hash>` for a script: never offered here.
          if (isUserFacingError(error) && error.code === "APPROVAL_REFUSED") {
            withHint(error, `The user did not approve it; nothing was rolled back. ${again}`);
          }
          throw error;
        }
        if (result.kind !== "rolled-back") {
          throw new Error(`rollback returned ${result.kind} for a rollback.`);
        }
        const { target } = result;
        const what =
          target.version ??
          target.commit?.slice(0, 7) ??
          target.digest?.slice(0, 19) ??
          "the earlier version";
        const environmentWords = `environment ${name}${andApp(appKey)}`;
        const data = { ...result, approvals: dialogs.decisions };
        if (result.status === "waiting") {
          return {
            text: `${name}'s rollback to ${what} waits in GitHub for a required reviewer: ${result.runUrl}\nOnce they approve it and the run has finished, call opscrew_rollback again with ${environmentWords}: it records the rollback, or puts the pause back if the run failed.`,
            data,
          };
        }
        return {
          text: [
            `Rolled ${name} back to ${what}${result.runUrl === undefined ? "." : `: ${result.runUrl}`}`,
            ...(result.paused
              ? [
                  `Its automatic deploys are paused until the user runs \`npx opscrew rollback${flag} --resume\` in a terminal, once the fix is pushed.`,
                ]
              : []),
            `Next: call opscrew_verify with ${environmentWords}.`,
          ].join("\n"),
          data,
        };
      }),
  );
}
