import type { McpServer } from "@modelcontextprotocol/server";
import {
  addEnvironment,
  appFlag,
  backupsOnOrderPage,
  builtOnPush,
  deployJobPlace,
  isOwnSwarmPlan,
  listEnvironments,
  orderPageBackupsText,
  type PromoteServices,
  pipelineBuilds,
  promote,
  promotedText,
  removeEnvironment,
  setEnvironment,
  shellWord,
  WORKER_SECRET_NAME,
} from "@opscrew/agents";
import type { ApprovalHandler, ComputeCatalog } from "@opscrew/contracts";
import { formatMoney, isUserFacingError, OpsCrewError } from "@opscrew/core";
import { readArtifact, releasedByUser } from "@opscrew/plan-schema";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { bareAnswerNames } from "./answers";
import { type CallExtra, registerDialogTool } from "./dialog-tool";
import { dialogHandler, REQUIRES_USER, requireDialogs } from "./elicitation";
import {
  andApp,
  appInput,
  cicdSetInput,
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
      title: "List environments",
      description: "List environments (target, deploy source, runner, deployed). Read-only.",
      inputSchema: z.object({ ...projectDirInput, ...appInput }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ projectDir, app }, ctx) =>
      runTool(deps, ctx, "opscrew_env_list", projectDir, async (call) => {
        const appKey = await toolApp(call.projectDir, app);
        const environments = await listEnvironments((await call.phaseDeps({ app: appKey })).paths);
        const lines = environments.map(
          (env) =>
            `- ${env.name}: runs on ${env.target}, ${env.from === "main" ? builtOnPush(env.branch ?? "main", env.ownSwarm === true, env.runner === "none") : `promoted from ${env.from}`}, deploy job on ${deployJobPlace(env.runner, env.runnerHost, env.cicd)}, ${env.deployed ? "deployed" : "not deployed"}`,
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
        "Add an environment (staging, dev, …) from answers differing from prod and design it with cost. Next: `npx opscrew provision --env <name>` or opscrew_plan.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        name: NAME_INPUT,
        answers: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
          .optional()
          .describe("Answers by question id."),
        optionId: z.string().optional().describe("Design option (default recommended)."),
        ...cicdSetInput,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    ({ projectDir, app, name, answers, optionId, set }, ctx) =>
      runTool(deps, ctx, "opscrew_env_add", projectDir, async (call) => {
        const appKey = await toolApp(call.projectDir, app);
        const phase = await call.phaseDeps({ app: appKey, environment: name });
        const { design } = await addEnvironment(phase, {
          answers: bareAnswerNames(answers ?? {}),
          design: {
            ...(optionId === undefined ? {} : { optionId }),
            ...(set === undefined ? {} : { setFlags: set }),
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
      title: "Configure environment deploy",
      description:
        "Change an environment's deploy source, branch, runner (none: the user releases it with `npx opscrew release`), build place or secrets.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        name: NAME_INPUT,
        from: z.string().min(1).optional().describe("main, or source environment."),
        branch: z.string().min(1).optional().describe("Branch followed from main."),
        runner: z.enum(["github", "server", "local", "host", "none"]).optional(),
        runnerHost: z.string().min(1).optional().describe("Runner machine (with runner host)."),
        build: z.enum(["github", "runner"]).optional().describe("Where the image builds."),
        secrets: z
          .enum(["server"])
          .optional()
          .describe("On the app's server; runner none needs it."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ projectDir, app, name, from, branch, runner, runnerHost, build, secrets }, ctx) =>
      runTool(deps, ctx, "opscrew_env_set", projectDir, async (call) => {
        if (runner === undefined && (runnerHost !== undefined || build !== undefined)) {
          throw new OpsCrewError("INVALID_INPUT", "runnerHost and build go with runner.", {
            hint: 'For example runner "host", runnerHost "home" and build "runner".',
          });
        }
        if ([from, branch, runner, secrets].every((value) => value === undefined)) {
          throw new OpsCrewError(
            "INVALID_INPUT",
            "Pass from, branch, runner, secrets or several of them.",
            {
              hint: "from changes how the environment gets new versions; branch the branch it follows from main; runner (with runnerHost and build) where its deploy job runs; secrets where its deploy secrets are kept.",
            },
          );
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
          ...(secrets === undefined ? {} : { secrets }),
        });
        const environment = plan.environment;
        const source = environment?.deploySource ?? { from: "main" as const };
        const built = builtOnPush(plan.cicd.branch, isOwnSwarmPlan(plan), releasedByUser(plan));
        const flags = `${await appFlag(call.projectDir, appKey)} --env ${name}`;
        if (secrets !== undefined) {
          lines.push(`The ${name} environment's deploy secrets stay on its own server.`);
        }
        if (runner === "none") {
          lines.push(
            `No pipeline deploys the ${name} environment: the user releases it with \`npx opscrew release${flags}\` in a terminal (no tool does it), once provisioning took the old pipeline's access away.`,
          );
        } else if (runner !== undefined) {
          lines.push(
            `The ${name} environment's deploy job runs on ${deployJobPlace(environment?.runner ?? "github", environment?.runnerHost?.name, plan.cicd)}${environment?.build === "runner" ? ", which also builds its image" : `; ${pipelineBuilds(plan.cicd)}`}.`,
          );
        }
        if (branch !== undefined && from === undefined) {
          lines.push(
            source.from === "promote"
              ? `The ${name} environment follows ${plan.cicd.branch} once it is built from main again (from main); until then only opscrew_promote deploys it.`
              : `The ${name} environment is ${built}.`,
          );
        }
        if (from !== undefined) {
          lines.push(
            `The ${name} environment ${source.from === "promote" ? `is deployed only by opscrew_promote, with the image ${source.source} runs` : `is ${built}`}.`,
          );
        }
        lines.push(
          `Next: apply the change with \`npx opscrew provision${flags}\`, or opscrew_plan with environment ${name}${andApp(appKey)}.`,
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
      title: "Promote to an environment",
      description:
        "Deploy a source environment's image/build to a promoted environment after user dialog approval. Rollbacks: opscrew_rollback.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        to: NAME_INPUT.describe("Target environment."),
        digest: z.string().optional().describe("Image digest (sha256:…), user-named."),
        version: z.string().optional().describe("Worker version / Pages run id, user-named."),
        allowOldSecrets: z
          .array(z.string().regex(WORKER_SECRET_NAME))
          .min(1)
          .optional()
          .describe("Confirmed secret names after refused rollback."),
        requireChecks: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe("Required GitHub check-run names."),
        overrideCheck: z.boolean().optional().describe("Bypass failing checks (user-requested)."),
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
