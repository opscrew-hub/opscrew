import type { McpServer } from "@modelcontextprotocol/server";
import {
  type AppValueRow,
  appValueRows,
  changeAppValues,
  changePlatformAppValues,
  checkValueChange,
  chooseDeployBranch,
  type ProvisionServices,
  publishDeploySetup,
  publishPlatformDeployment,
  readAppValues,
  requireGitRepo,
  setupGitHub,
  setupGitPlatform,
  usesDirectPlatformSecrets,
} from "@opscrew/agents";
import { listText, OpsCrewError, Redactor } from "@opscrew/core";
import { readArtifact } from "@opscrew/plan-schema";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { type CallExtra, registerDialogTool } from "./dialog-tool";
import { dialogHandler, REQUIRES_USER, requireDialogs } from "./elicitation";
import { appInput, environmentInput, projectDirInput, runTool, toolEnvironment } from "./shared";

/** Test-only collaborators for the app values tools. */
export interface ValuesToolOptions {
  provisionServices?: Pick<
    ProvisionServices,
    "github" | "gitPlatform" | "askStorageKey" | "objectStorage"
  >;
}

/** Built-in pattern detector (no registered literals) to catch secret-shaped strings passed to plain keys. */
const PATTERN_REDACTOR = new Redactor();

function formatPlainValue(value: string): string {
  return value.replace(/\r\n?/g, "\\n").replace(/\n/g, "\\n");
}

function formatValueRow(row: AppValueRow): string {
  const kind = row.secret ? "secret" : "plain";
  const state = row.set === undefined ? "set: unknown" : row.set ? "set" : "unset";
  const plain =
    !row.secret && row.value !== undefined ? `, value: ${formatPlainValue(row.value)}` : "";
  return `- ${row.name} (${kind}, from ${row.source}, ${state}${plain})`;
}

/**
 * The app values tools (#175):
 * - `opscrew_values_list` (read-only): lists declared variables, secret flag, source, set/unset
 *   status from the local record, and plain values ONLY when `secret: false` (never secrets).
 * - `opscrew_values_set` (dialog-gated): updates ONLY declared `secret: false` variables in
 *   `opscrew/plan.yaml`, refusing any `secret: true`, undeclared, or secret-shaped value before
 *   asking or reaching GitHub/CI.
 */
export function registerValuesTools(
  server: McpServer,
  deps: ResolvedMcpDeps,
  options: ValuesToolOptions = {},
): void {
  server.registerTool(
    "opscrew_values_list",
    {
      title: "List app values",
      description:
        "List declared app env vars (secret flag, source, set status, plain value for secret: false only; never secrets). Read-only.",
      inputSchema: z.object({ ...projectDirInput, ...appInput, ...environmentInput }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ projectDir, app, environment }, ctx) =>
      runTool(deps, ctx, "opscrew_values_list", projectDir, async (call) => {
        const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
        const phase = await call.phaseDeps({ app: appKey, environment: name });
        const plan = await readArtifact("plan", phase.paths.files.plan);
        const record = await readAppValues(phase);
        const rows = appValueRows(plan, record).map((row) =>
          !row.secret && row.value !== undefined
            ? { ...row, value: phase.redactor.redact(row.value) }
            : row,
        );
        if (rows.length === 0) {
          return {
            text: `The app has no values in ${name}.`,
            data: { environment: name, hasRecord: record !== undefined, values: [] },
          };
        }
        const lines = [
          `App values in ${name}:`,
          ...rows.map(formatValueRow),
          ...(record === undefined
            ? [
                "",
                `Set/unset status is only available on a computer with ${name}'s recorded values (\`opscrew provision${flag}\` or \`opscrew secrets restore${flag}\`).`,
              ]
            : []),
          "",
          `Non-secret (plain) declared variables can be updated with opscrew_values_set; secret variables must be set in the user's terminal (\`npx opscrew values set${flag} <NAME>\`).`,
        ];
        return {
          text: lines.join("\n"),
          data: { environment: name, hasRecord: record !== undefined, values: rows },
        };
      }),
  );

  registerDialogTool(
    server,
    "opscrew_values_set",
    {
      title: "Set plain app values",
      description:
        "Update declared non-secret (secret: false) app env vars in CI after user dialog approval. Refuses secrets, secret-shaped, or undeclared keys.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        values: z
          .record(z.string().min(1), z.string().min(1))
          .describe("Declared secret: false variable names to plain values."),
        redeploy: z.boolean().optional().describe("Redeploy afterwards (user choice only)."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      _meta: REQUIRES_USER,
    },
    ({ projectDir, app, environment, values, redeploy }, ctx: CallExtra) =>
      runTool(deps, ctx, "opscrew_values_set", projectDir, async (call) => {
        const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
        const redeployFlag = redeploy === true ? " --redeploy" : "";
        requireDialogs(ctx, `npx opscrew values set${flag} --from-file <file>${redeployFlag}`);
        const phase = await call.phaseDeps({
          approvalHandler: dialogHandler(deps, ctx),
          app: appKey,
          environment: name,
        });
        const entries = Object.entries(values);
        if (entries.length === 0) {
          throw new OpsCrewError(
            "INVALID_INPUT",
            "Give at least one declared non-secret variable to set. Nothing was changed.",
            { hint: 'Pass values as { VARIABLE_NAME: "plain value" }.' },
          );
        }
        const plan = await readArtifact("plan", phase.paths.files.plan);
        // Enforce strict secret & declaration boundary BEFORE checking CI or asking the user.
        for (const [key, val] of entries) {
          const declared = plan.app.env.find((variable) => variable.name === key);
          if (declared === undefined) {
            phase.redactor.addLiteral(val, "app-env");
            throw new OpsCrewError(
              "INVALID_INPUT",
              `${key} is not declared in app.env in opscrew/plan.yaml, so opscrew_values_set cannot set it. Nothing was changed.`,
              {
                hint: `To add a new variable (or set a secret), run \`npx opscrew values set${flag} ${key}\` in your terminal, or declare it with \`secret: false\` in opscrew/declared.yaml and run \`opscrew design\` and \`opscrew provision${flag}\`.`,
              },
            );
          }
          if (declared.secret) {
            phase.redactor.addLiteral(val, "app-env");
            throw new OpsCrewError(
              "INVALID_INPUT",
              `${key} is marked secret in opscrew/plan.yaml, so it cannot be set through MCP chat tools. Nothing was changed.`,
              {
                hint: `Run \`npx opscrew values set${flag} ${key}\` in your own terminal so the secret never enters chat.`,
              },
            );
          }
          if (PATTERN_REDACTOR.redact(val) !== val) {
            phase.redactor.addLiteral(val, "app-env");
            throw new OpsCrewError(
              "INVALID_INPUT",
              `The value given for ${key} looks like a secret, so opscrew_values_set refused it. Nothing was changed.`,
              {
                hint: `Mark ${key} as \`secret: true\` in opscrew/plan.yaml and set it in your own terminal with \`npx opscrew values set${flag} ${key}\`.`,
              },
            );
          }
        }
        const services = options.provisionServices ?? {};
        const names = entries.map(([key]) => key);
        const checked = await checkValueChange(
          phase,
          plan,
          {
            set: names,
            unset: [],
            ...(redeploy === true ? { redeploy: true } : {}),
          },
          services,
        );
        const git = await requireGitRepo(phase);
        if (usesDirectPlatformSecrets(plan.cicd.provider)) {
          const setup = await setupGitPlatform(phase, plan, {
            ...(services.gitPlatform !== undefined ? { client: services.gitPlatform } : {}),
          });
          const changed = await changePlatformAppValues(phase, plan, checked, values, setup);
          const published = await publishPlatformDeployment(phase, {
            git,
            setup,
            plan: changed.plan,
            files: [],
            push: true,
            secretsStored: true,
            phase: "provision",
          });
          const lines = [
            `Updated ${listText(names)} in ${name}.`,
            ...(changed.runUrl !== undefined ? [`Deploy run: ${changed.runUrl}`] : []),
            ...(published.published.prUrl !== undefined
              ? [`${setup.platform.texts.changeRequestNoun}: ${published.published.prUrl}`]
              : []),
          ];
          return {
            text: lines.join("\n"),
            data: {
              environment: name,
              updated: names,
              ...(changed.runUrl !== undefined ? { runUrl: changed.runUrl } : {}),
              ...(published.published.prUrl !== undefined
                ? { prUrl: published.published.prUrl }
                : {}),
            },
          };
        }
        const github = await setupGitHub(phase, git, services);
        const branch = await chooseDeployBranch(phase, git, github, plan);
        const changed = await changeAppValues(phase, plan, checked, values, github);
        const published = await publishDeploySetup(phase, {
          git,
          github,
          plan: changed.plan,
          paths: [],
          push: true,
          branch,
        });
        const lines = [
          `Updated ${listText(names)} in ${name}.`,
          ...(changed.runUrl !== undefined ? [`Deploy run: ${changed.runUrl}`] : []),
          ...(published.prUrl !== undefined ? [`Pull request: ${published.prUrl}`] : []),
        ];
        return {
          text: lines.join("\n"),
          data: {
            environment: name,
            updated: names,
            ...(changed.runUrl !== undefined ? { runUrl: changed.runUrl } : {}),
            ...(published.prUrl !== undefined ? { prUrl: published.prUrl } : {}),
          },
        };
      }),
  );
}
