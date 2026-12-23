import { publishProject } from "@opscrew/agents";
import type { Command } from "commander";
import type { CliContext } from "../context";
import { createPhaseDeps } from "../deps";
import {
  collect,
  refusePlanOnlyWithApprove,
  runApprovalPlanOnly,
  runPhaseCommand,
} from "../ui/deploy";
import { printNextSteps } from "../ui/output";
import { checkApproveFlags } from "./provision";

interface PublishFlags {
  to: string;
  host?: string;
  owner?: string;
  name?: string;
  planOnly?: boolean;
  approve?: string[];
}

const SUMMARY = "Create a private repository on your Git host and push this project to it";

/**
 * `opscrew publish --to <platform>` (feature 102): shows every file and commit that would leave
 * this computer, then, after one approval bound to their hash, creates a private repository, pushes
 * the current branch and adds it as `origin`. Exit codes: 0 done, already done or `--plan-only`, 1
 * refused or not approved, 2 error.
 */
export function register(program: Command, ctx: CliContext): void {
  program
    .command("publish")
    .summary(SUMMARY)
    .description(
      [
        SUMMARY,
        "",
        "It shows where the project goes and every file that would be sent, and asks once. The",
        "repository is always private. Files such as .env, private keys and .opscrew never leave",
        "this computer, and a secret in a file or in an old commit stops it. Nothing is ever",
        "force-pushed. Run it again after a failure: it goes on where it stopped.",
      ].join("\n"),
    )
    .requiredOption("--to <platform>", "Where to publish: github, gitlab, forgejo or gitea")
    .option("--host <host>", "The host of your own GitLab, Forgejo or Gitea")
    .option(
      "--owner <owner>",
      "The user, organisation or group that owns it (default: your token's user)",
    )
    .option("--name <name>", "The repository's name (default: this folder's name)")
    .option("--plan-only", "Show what would be sent, and its SHA-256 hash, and change nothing")
    .option(
      "--approve <hash>",
      "In a script: approve exactly what --plan-only showed, by its SHA-256 hash",
      collect,
    )
    .action(async (flags: PublishFlags) => {
      await runPhaseCommand(ctx, async () => {
        const command = `opscrew publish --to ${flags.to}`;
        const hashes = checkApproveFlags("publish", flags, `${command} --plan-only`);
        refusePlanOnlyWithApprove(flags.planOnly, hashes, command);
        const deps = createPhaseDeps(ctx, {
          ai: false,
          approveHashes: hashes,
          ...(flags.planOnly === true ? { planOnly: true } : {}),
        });
        const result = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
          publishProject(deps, {
            to: flags.to,
            ...(flags.host === undefined ? {} : { host: flags.host }),
            ...(flags.owner === undefined ? {} : { owner: flags.owner }),
            ...(flags.name === undefined ? {} : { name: flags.name }),
          }),
        );
        if (result === undefined) return;
        if (result.changed) ctx.report?.addChange(`Published ${result.branch} to ${result.url}`);
        printNextSteps(ctx, result.nextSteps);
      });
    });
}
