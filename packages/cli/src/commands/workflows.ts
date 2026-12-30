import path from "node:path";
import { checkWorkflows, FIRST_APP, updateWorkflows } from "@opscrew/agents";
import { exists } from "@opscrew/core";
import { environmentsOf } from "@opscrew/plan-schema";
import type { Command } from "commander";
import { withReplacedFiles } from "../approval";
import type { CliContext } from "../context";
import { createPhaseDeps, servicesOf } from "../deps";
import { CliExit, REFUSED_EXIT_CODE } from "../exit";
import { resolveCliApp } from "../ui/app";
import { assumeYesHint, collect, runPhaseCommand } from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment } from "../ui/environment";
import { printNextSteps, textTable } from "../ui/output";

interface WorkflowsCheckFlags {
  json?: boolean;
}

/**
 * Walks up from `cwd` to locate the enclosing OpsCrew project or Git repository root, falling
 * back to `cwd` when neither `opscrew/` nor `.git` is present above it (strictly offline).
 */
async function resolveProjectRoot(cwd: string): Promise<string> {
  const start = path.resolve(cwd);
  let dir = start;
  while (true) {
    if ((await exists(path.join(dir, "opscrew"))) || (await exists(path.join(dir, ".git")))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

/**
 * `opscrew workflows check [--json]`: inspects generated workflow and pipeline files in this
 * checkout offline against their own markers and the CLI's table of known-affected revisions
 * (feature 061, FR-6106). Exits 1 when any file is affected or edited past an affected revision, or
 * when a workflow can't run with the scripts beside it.
 */
async function runCheck(ctx: CliContext, flags: WorkflowsCheckFlags): Promise<void> {
  const affected = servicesOf(ctx).workflowsAffected;
  const root = await resolveProjectRoot(ctx.cwd);
  const result = await checkWorkflows({
    root,
    version: ctx.version,
    ...(affected !== undefined ? { affected } : {}),
  });

  if (flags.json === true) {
    ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) throw new CliExit(REFUSED_EXIT_CODE);
    return;
  }

  if (result.files.length === 0) {
    for (const note of result.notes ?? []) {
      ctx.stdout(`Note: ${note}\n`);
    }
    ctx.stdout("No generated workflow files found in this checkout.\n");
    return;
  }

  const rows: string[][] = [
    ["Path", "State", "Template", "Generator"],
    ...result.files.map((file) => [
      file.path,
      file.affected ? `${file.state} (affected)` : file.state,
      file.template !== undefined && file.revision !== undefined
        ? `${file.template}@${file.revision}`
        : "-",
      file.generator ?? "-",
    ]),
  ];
  ctx.stdout(`${textTable(rows)}\n`);
  if (result.notes !== undefined && result.notes.length > 0) {
    ctx.stdout("\n");
    for (const note of result.notes) {
      ctx.stdout(`Note: ${note}\n`);
    }
  }

  const problems = result.problems ?? [];
  if (problems.length > 0) {
    ctx.stdout("\n");
    for (const problem of problems) {
      ctx.stdout(
        `! ${problem}, so its runs can fail. Fix: run \`npx opscrew provision\` and take OpsCrew's version of these files, or put back the scripts it was written with.\n`,
      );
    }
  }

  const affectedFiles = result.files.filter((file) => file.affected);
  if (affectedFiles.length > 0) {
    ctx.stdout("\n");
    for (const file of affectedFiles) {
      for (const advisory of file.advisories) {
        ctx.stdout(
          `! ${file.path} (${advisory.id}): ${advisory.summary} Fix: ${advisory.repair}.\n`,
        );
      }
    }
  }
  if (!result.ok) throw new CliExit(REFUSED_EXIT_CODE);
}

interface WorkflowsUpdateFlags extends AppEnvFlags {
  yes?: boolean;
  /** Every `--confirm <path>`: an edited file to replace. */
  confirm?: string[];
}

/**
 * `opscrew workflows update [--env <name>] [--yes] [--confirm <path>]`: writes the environment's pipeline files again
 * from its plan after a change to `cicd.skipPaths` or `app.sharedPaths`, through provision's
 * `repo-write` approval and pull request, and changes nothing else (077 design 7). Prod unless
 * `--env` names another environment.
 */
async function runUpdate(ctx: CliContext, flags: WorkflowsUpdateFlags): Promise<void> {
  await runPhaseCommand(
    ctx,
    async () => {
      const app = await resolveCliApp(ctx, flags.app, "workflows update");
      const env =
        (flags.env?.trim() || undefined) ??
        ((await environmentsOf(ctx.cwd, app)).includes("prod") ? "prod" : undefined);
      // The app already chosen, so a terminal isn't asked twice.
      const chosen = await chooseEnvironment(
        ctx,
        { ...flags, app: app ?? FIRST_APP, env },
        "workflows update",
      );
      const deps = createPhaseDeps(ctx, {
        ai: false,
        app: chosen.app,
        environment: chosen.name,
        ...(flags.yes === true ? { assumeYes: true } : {}),
        wrapApprovals: (base, clock) =>
          withReplacedFiles(
            ctx,
            (flags.confirm ?? []).map((value) => value.trim()),
            base,
            clock,
          ),
      });
      const { provision } = servicesOf(ctx);
      const result = await updateWorkflows(
        deps,
        provision === undefined ? {} : { services: provision },
      );
      if (result.prUrl !== undefined) {
        printNextSteps(ctx, [`review and merge ${result.prUrl}.`]);
      }
    },
    assumeYesHint(ctx, flags.yes),
  );
}

/** Registers `opscrew workflows check [--json]` (offline; no MCP tool) and `workflows update`. */
export function register(program: Command, ctx: CliContext): void {
  const workflows = program
    .command("workflows")
    .description("Inspect or update the generated workflow and pipeline files");

  workflows
    .command("check")
    .description(
      "Check generated workflow files against their markers and known-affected template revisions offline",
    )
    .option("--json", "Print machine-readable JSON output")
    .action((flags: WorkflowsCheckFlags) => runCheck(ctx, flags));

  const update = workflows
    .command("update")
    .description(
      "Write the deploy workflow again after a change to cicd.skipPaths or app.sharedPaths, with no infrastructure change, and open its pull request",
    )
    .option(
      "--yes",
      "In a non-interactive run, approve writing the pipeline files, pushing and the pull request",
    )
    .option(
      "--confirm <path>",
      "The path of a pipeline file or script you edited, to replace it with OpsCrew's version (for scripts; again for each such file)",
      collect,
    );
  addEnvOption(update).action((flags: WorkflowsUpdateFlags) => runUpdate(ctx, flags));
}
