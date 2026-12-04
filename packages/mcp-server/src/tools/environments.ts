import type { McpServer } from "@modelcontextprotocol/server";
import {
  addEnvironment,
  appFlag,
  backupsOnOrderPage,
  deployJobPlace,
  listEnvironments,
  orderPageBackupsText,
  type PromoteServices,
  promote,
  promotedText,
  removeEnvironment,
  setEnvironment,
  shellWord,
  WORKER_SECRET_NAME,
} from "@opscrew/agents";
import type { ApprovalHandler, ComputeCatalog } from "@opscrew/contracts";
import { formatMoney, isUserFacingError, OpsCrewError } from "@opscrew/core";
import { readArtifact } from "@opscrew/plan-schema";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { bareAnswerNames } from "./answers";
import { type CallExtra, registerDialogTool } from "./dialog-tool";
import { dialogHandler, REQUIRES_USER, requireDialogs } from "./elicitation";
import {
  andApp,
  appInput,
  projectDirInput,
  requireServerTarget,
  runTool,
  toolApp,
  withHint,
} from "./shared";

/** Test-only collaborators for the environment tools. */
export interface EnvironmentToolOptions {
  /** The price list `opscrew_env_add` designs with (production: the provider's, live or dated). */
  catalog?: ComputeCatalog;
  /** GitHub and the target's read-only check for `opscrew_promote`. */
  promote?: PromoteServices;
}

const NAME_INPUT = z.string().min(1).describe("Environment name, e.g. staging (a-z, 0-9, -).");

/**
 * The environment tools (contracts/environments.md "Commands"): `opscrew_env_add`,
 * `opscrew_env_set`, `opscrew_env_list`, `opscrew_env_remove`, and `opscrew_promote`, whose
 * `promote` approval only the user grants, in a dialog that shows the promotion's hash.
 * `options` is for tests only.
 */
export function registerEnvironmentTools(
  server: McpServer,
  deps: ResolvedMcpDeps,
  options: EnvironmentToolOptions = {},
): void {
  server.registerTool(
    "opscrew_env_list",
    {
      title: "List the app's environments",
      description:
        "List the app's environments: where each runs, how it gets new versions, where its deploy job runs and whether it is deployed. Writes nothing.",
      inputSchema: z.object({ ...projectDirInput, ...appInput }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ projectDir, app }, ctx) =>
      runTool(deps, ctx, "opscrew_env_list", projectDir, async (call) => {
        const appKey = await toolApp(call.projectDir, app);
        const environments = await listEnvironments((await call.phaseDeps({ app: appKey })).paths);
        const lines = environments.map(
          (env) =>
            `- ${env.name}: runs on ${env.target}, ${env.from === "main" ? `deployed on each push to ${env.branch}` : `promoted from ${env.from}`}, deploy job on ${deployJobPlace(env.runner, env.runnerHost)}, ${env.deployed ? "deployed" : "not deployed"}`,
        );
        return {
          text:
            environments.length === 0
              ? "The app has no environment yet: design one first (opscrew_design_options, opscrew_select_design; pass environment to start with a non-prod environment such as staging)."
              : ["The app's environments:", ...lines].join("\n"),
          data: { environments },
        };
      }),
  );

  server.registerTool(
    "opscrew_env_add",
    {
      title: "Add an environment",
      description:
        "Add an environment beside prod (staging, dev, …) from the user's answers that differ from prod's, and design it with its cost; offer promotion first when a branch is named like it. Next: `npx opscrew provision --env <name>` or opscrew_plan with environment.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        name: NAME_INPUT,
        answers: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
          .optional()
          .describe(
            "Answers by question id (provider, region, domain, from, branch, runner, build, …).",
          ),
        optionId: z
          .string()
          .optional()
          .describe("The user's design option (default the recommended)."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    ({ projectDir, app, name, answers, optionId }, ctx) =>
      runTool(deps, ctx, "opscrew_env_add", projectDir, async (call) => {
        const appKey = await toolApp(call.projectDir, app);
        const phase = await call.phaseDeps({ app: appKey, environment: name });
        const { design } = await addEnvironment(phase, {
          answers: bareAnswerNames(answers ?? {}),
          design: {
            ...(optionId === undefined ? {} : { optionId }),
            ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
          },
        });
        const { chosen, plan } = design;
        return {
          text: [
            `Added the ${name} environment: ${chosen.title} (${chosen.id}), about ${formatMoney(chosen.cost.monthly)} a month.`,
            // Backups only the provider's order page prices are not in that price (Contabo's).
            ...(chosen.backups && backupsOnOrderPage(chosen.target.provider)
              ? [orderPageBackupsText(chosen.target.provider, "that price")]
              : []),
            ...design.warnings.map((warning) => `Warning: ${warning}`),
            `Next: the user provisions it with \`npx opscrew provision${await appFlag(call.projectDir, appKey)} --env ${name}\` in a terminal, or call opscrew_plan with environment ${name}${andApp(appKey)}.`,
          ].join("\n"),
          data: {
            environment: plan.environment,
            branch: plan.cicd.branch,
            option: chosen.id,
            monthly: chosen.cost.monthly,
            options: design.options.map((option) => option.id),
          },
        };
      }),
  );

  server.registerTool(
    "opscrew_env_set",
    {
      title: "Change how an environment gets new versions",
      description:
        "Change an environment's deploy source (main or another environment, never a cycle), branch, runner and build place. It reaches GitHub with the next provision.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        name: NAME_INPUT,
        from: z
          .string()
          .min(1)
          .optional()
          .describe("main, or the environment it is promoted from."),
        branch: z.string().min(1).optional().describe("The branch it follows from main."),
        runner: z.enum(["github", "server", "local", "host"]).optional(),
        runnerHost: z
          .string()
          .min(1)
          .optional()
          .describe("With runner host: the machine (default the only one)."),
        build: z
          .enum(["github", "runner"])
          .optional()
          .describe("With runner: where the image is built."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ projectDir, app, name, from, branch, runner, runnerHost, build }, ctx) =>
      runTool(deps, ctx, "opscrew_env_set", projectDir, async (call) => {
        if (runner === undefined && (runnerHost !== undefined || build !== undefined)) {
          throw new OpsCrewError("INVALID_INPUT", "runnerHost and build go with runner.", {
            hint: 'For example runner "host", runnerHost "home" and build "runner".',
          });
        }
        if (from === undefined && branch === undefined && runner === undefined) {
          throw new OpsCrewError("INVALID_INPUT", "Pass from, branch, runner or several of them.", {
            hint: "from changes how the environment gets new versions; branch the branch it follows from main; runner (with runnerHost and build) where its deploy job runs.",
          });
        }
        const lines: string[] = [];
        const appKey = await toolApp(call.projectDir, app);
        const phase = await call.phaseDeps({ app: appKey, environment: name });
        // A hosting account's releases build on GitHub's runners: only runner github fits there.
        if (runner !== undefined && runner !== "github") {
          const current = await readArtifact("plan", phase.paths.files.plan).catch(() => undefined);
          if (current !== undefined) {
            requireServerTarget(
              current,
              `opscrew_env_set with runner ${runner}`,
              "Nothing to set up: GitHub's own runners build each release, and the agent on the account deploys it.",
            );
          }
        }
        const plan = await setEnvironment(phase, {
          ...(from === undefined ? {} : { from }),
          ...(branch === undefined ? {} : { branch }),
          ...(runner === undefined
            ? {}
            : {
                runner: {
                  runner,
                  ...(runnerHost === undefined ? {} : { runnerHost }),
                  ...(build === undefined ? {} : { build }),
                },
              }),
        });
        const environment = plan.environment;
        const source = environment?.deploySource ?? { from: "main" as const };
        if (runner !== undefined) {
          lines.push(
            `The ${name} environment's deploy job runs on ${deployJobPlace(environment?.runner ?? "github", environment?.runnerHost?.name)}${environment?.build === "runner" ? ", which also builds its image" : "; GitHub's machines build its image"}.`,
          );
        }
        if (branch !== undefined && from === undefined) {
          lines.push(
            source.from === "promote"
              ? `The ${name} environment follows ${plan.cicd.branch} once it is built from main again (from main); until then only opscrew_promote deploys it.`
              : `The ${name} environment is built and deployed on each push to ${plan.cicd.branch}.`,
          );
        }
        if (from !== undefined) {
          lines.push(
            `The ${name} environment ${source.from === "promote" ? `is deployed only by opscrew_promote, with the image ${source.source} runs` : `is built and deployed on each push to ${plan.cicd.branch}`}.`,
          );
        }
        lines.push(
          `Next: apply the change with \`npx opscrew provision${await appFlag(call.projectDir, appKey)} --env ${name}\`, or opscrew_plan with environment ${name}${andApp(appKey)}.`,
        );
        return {
          text: lines.join(" "),
          data: {
            deploySource: source,
            branch: plan.cicd.branch,
            runner: environment?.runner ?? "github",
            ...(environment?.runnerHost === undefined
              ? {}
              : { runnerHost: environment.runnerHost }),
            build: environment?.build ?? "github",
          },
        };
      }),
  );

  registerDialogTool(
    server,
    "opscrew_env_remove",
    {
      title: "Remove an environment",
      description:
        "Remove an environment's files and local data. Refused while deployed (`npx opscrew destroy --env <name>` first), while another is promoted from it, and for prod. Only when the user asks; they type its name in a dialog.",
      inputSchema: z.object({ ...projectDirInput, ...appInput, name: NAME_INPUT }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: REQUIRES_USER,
    },
    ({ projectDir, app, name }, ctx: CallExtra) =>
      runTool(deps, ctx, "opscrew_env_remove", projectDir, async (call) => {
        const appKey = await toolApp(call.projectDir, app);
        requireDialogs(
          ctx,
          `npx opscrew env remove ${name}${await appFlag(call.projectDir, appKey)}`,
        );
        const phase = await call.phaseDeps({
          approvalHandler: dialogHandler(deps, ctx),
          app: appKey,
          environment: name,
        });
        // It deletes the environment's deploy key, passphrase and secrets: the user types its name.
        // prod is refused by removeEnvironment before anything is asked.
        if (name !== "prod") {
          const approval = await phase.approvals.request({
            kind: "repo-write",
            title: `Remove the ${name} environment's files`,
            details: `This removes the ${name} environment's files: its plan and answers, its infrastructure code and deploy workflow, and what OpsCrew keeps for it on this computer (its deploy key, state passphrase and generated secrets). OpsCrew refuses while it is deployed.`,
            allowDestroy: true,
            confirmPhrase: name,
          });
          if (!approval.approved) {
            throw new OpsCrewError(
              "APPROVAL_REFUSED",
              `The user did not confirm removing the ${name} environment, so nothing was removed.`,
              { hint: "Call opscrew_env_remove again only when the user asks." },
            );
          }
        }
        const removed = await removeEnvironment(phase);
        return {
          text: `Removed the ${name} environment's files${removed.length === 0 ? "; none were left" : `: ${removed.join(", ")}`}.`,
          data: { removed },
        };
      }),
  );

  registerDialogTool(
    server,
    "opscrew_promote",
    {
      title: "Promote an image to an environment",
      description:
        "Deploy to a promoted environment exactly the image or build its source runs; the USER approves it in a dialog. To undo a release, the user runs `npx opscrew rollback` in their terminal instead.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        to: NAME_INPUT.describe("Target environment, e.g. prod."),
        digest: z
          .string()
          .optional()
          .describe("Only when the user names it: an image digest (sha256:…)."),
        version: z
          .string()
          .optional()
          .describe("Only when the user names it: an earlier Worker version or Pages run id."),
        allowOldSecrets: z
          .array(z.string().regex(WORKER_SECRET_NAME))
          .min(1)
          .optional()
          .describe(
            "Only after a refused rollback, once the user confirmed: the secret names listed.",
          ),
        requireChecks: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe("GitHub Actions check-run names required on the promoted commit."),
        overrideCheck: z
          .boolean()
          .optional()
          .describe("Only when the user explicitly asked to bypass failing checks."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: REQUIRES_USER,
    },
    (
      { projectDir, app, to, digest, version, allowOldSecrets, requireChecks, overrideCheck },
      ctx: CallExtra,
    ) =>
      runTool(deps, ctx, "opscrew_promote", projectDir, async (call) => {
        const appKey = await toolApp(call.projectDir, app);
        const flag = await appFlag(call.projectDir, appKey);
        const checkFlags = [
          ...(requireChecks ?? []).map((name) => ` --require-check ${shellWord(name)}`),
          ...(overrideCheck === true ? [" --override-check"] : []),
        ].join("");
        requireDialogs(
          ctx,
          `npx opscrew promote${flag} --to ${to}${digest === undefined ? "" : ` --digest ${digest}`}${version === undefined ? "" : ` --version ${version}`}${allowOldSecrets === undefined ? "" : ` --allow-old-secrets ${allowOldSecrets.join(",")}`}${checkFlags}`,
        );
        const dialogs = dialogHandler(deps, ctx);
        // The hash the user's dialog shows, for the result.
        let hash: string | undefined;
        const approvals: ApprovalHandler = {
          request: (request) => {
            if (request.kind === "promote") hash = request.planHash;
            return dialogs.request(request);
          },
        };
        const phase = await call.phaseDeps({
          approvalHandler: approvals,
          app: appKey,
          environment: to,
        });
        let result: Awaited<ReturnType<typeof promote>>;
        try {
          result = await promote(phase, {
            target: to,
            ...(digest === undefined ? {} : { digest }),
            ...(version === undefined ? {} : { version }),
            ...(allowOldSecrets === undefined ? {} : { allowOldSecrets }),
            ...(requireChecks === undefined ? {} : { requireChecks }),
            ...(overrideCheck === true ? { overrideCheck: true } : {}),
            ...(options.promote === undefined ? {} : { services: options.promote }),
          });
        } catch (error) {
          // Promote's own hint names `--approve <hash>` for a terminal: never offered here.
          if (isUserFacingError(error) && error.code === "APPROVAL_REFUSED") {
            withHint(
              error,
              `The user declined; nothing was deployed. Call opscrew_promote again only when the user asks, or ask them to run \`npx opscrew promote${flag} --to ${to}\` in their terminal.`,
            );
          }
          throw error;
        }
        const what = promotedText(result);
        if (result.status === "waiting") {
          // Not a failure or a timeout: GitHub holds the run for the environment's reviewer.
          return {
            text: `The deploy run for ${what} to ${to} (promotion ${hash}) waits in GitHub for a required reviewer: ${result.runUrl}\nThe deploy goes on once the reviewer approves it in GitHub. ${result.digest === undefined ? `Once the run succeeded, call opscrew_verify with environment ${to}${andApp(appKey)}.` : `Once the run succeeded, call opscrew_promote with to ${to}${andApp(appKey)} again: it records the image without a new deploy.`}`,
            data: { ...result, promotionHash: hash, approvals: dialogs.decisions },
          };
        }
        return {
          text: `Deployed ${what} to ${to} (promotion ${hash})${result.runUrl === undefined ? "." : `: ${result.runUrl}`}\nNext: call opscrew_verify with environment ${to}${andApp(appKey)}.`,
          data: { ...result, promotionHash: hash, approvals: dialogs.decisions },
        };
      }),
  );
}
