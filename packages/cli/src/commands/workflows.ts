import { checkWorkflows } from "@opscrew/agents";
import type { Command } from "commander";
import type { CliContext } from "../context";
import { servicesOf } from "../deps";
import { CliExit, REFUSED_EXIT_CODE } from "../exit";
import { textTable } from "../ui/output";

interface WorkflowsCheckFlags {
  json?: boolean;
}

/**
 * `opscrew workflows check [--json]`: inspects generated workflow and pipeline files in this
 * checkout offline against their own markers and the CLI's table of known-affected revisions
 * (feature 061, FR-6106). Exits 1 when any file is affected or edited past an affected revision.
 */
async function runCheck(ctx: CliContext, flags: WorkflowsCheckFlags): Promise<void> {
  const affected = servicesOf(ctx).workflowsAffected;
  const result = await checkWorkflows({
    root: ctx.cwd,
    version: ctx.version,
    ...(affected !== undefined ? { affected } : {}),
  });

  if (flags.json === true) {
    ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) throw new CliExit(REFUSED_EXIT_CODE);
    return;
  }

  if (result.files.length === 0) {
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
    throw new CliExit(REFUSED_EXIT_CODE);
  }
}

/** Registers `opscrew workflows check [--json]` (offline; no MCP tool). */
export function register(program: Command, ctx: CliContext): void {
  const workflows = program
    .command("workflows")
    .description("Inspect generated workflow and pipeline files in this checkout offline");

  workflows
    .command("check")
    .description(
      "Check generated workflow files against their markers and known-affected template revisions offline",
    )
    .option("--json", "Print machine-readable JSON output")
    .action((flags: WorkflowsCheckFlags) => runCheck(ctx, flags));
}
