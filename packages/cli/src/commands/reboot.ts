import { rebootServer } from "@opscrew/agents";
import type { Command } from "commander";
import type { CliContext } from "../context";
import { createPhaseDeps, servicesOf } from "../deps";
import {
  collect,
  refusePlanOnlyWithApprove,
  runApprovalPlanOnly,
  runPhaseCommand,
} from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment } from "../ui/environment";
import { printNextSteps } from "../ui/output";
import { checkApproveFlags } from "./provision";

interface RebootFlags extends AppEnvFlags {
  /** `--server-name <name>`: one of the app's extra servers instead of the app's server. */
  serverName?: string;
  /** `--plan-only`: print the reboot plan and its hash without rebooting the server. */
  planOnly?: boolean;
  /** `--approve <hash>`: in a script, approve the reboot plan with this SHA-256 hash, once. */
  approve?: string[];
  /** `--no-wait`: return once the server is started again, without checking the app. */
  wait?: boolean;
}

const SUMMARY =
  "Reboot a cloud server OpsCrew created (a graceful shutdown, then a start) and wait for the app to answer";

/**
 * `opscrew reboot [--server-name <name>] [--plan-only] [--approve <hash>] [--no-wait]` (issue #200):
 * shuts a cloud server OpsCrew created down gracefully through its provider's API and starts it
 * again, after an approval bound to the plan's SHA-256 hash, then waits for the app's health
 * endpoint to answer. The hash covers the server's boot ID and the other apps on it, so
 * `--approve <hash>` works once. Exit codes: 0 done (or `--plan-only`), 1 refused or not
 * approved, 2 error.
 */
export function register(program: Command, ctx: CliContext): void {
  const command = program
    .command("reboot")
    .summary(SUMMARY)
    .description(
      [
        SUMMARY,
        "",
        "For a server whose security updates wait for a reboot (`opscrew secure` reports it): the",
        "deploy login on a server OpsCrew created has no sudo. OpsCrew shuts the server down",
        "gracefully through its provider's API, never forced, and starts it again; the app's",
        "containers start again on their own.",
        "",
        "The plan's hash covers the server's boot ID and the other apps on it, so --approve <hash>",
        "works once: after the reboot, or once another app joins the server, it no longer matches.",
        "When OpsCrew can't read the boot ID over SSH, only the terminal can approve the reboot.",
      ].join("\n"),
    )
    .option(
      "--server-name <name>",
      "Reboot one of the app's extra servers instead of the app's server",
    )
    .option("--plan-only", "Show the reboot plan and its SHA-256 hash without rebooting the server")
    .option(
      "--approve <hash>",
      "In a script: approve the reboot plan with this SHA-256 hash (it works once)",
      collect,
    )
    .option(
      "--no-wait",
      "Return once the server is started again, without checking that the app answers",
    );
  addEnvOption(command).action(async (flags: RebootFlags) => {
    await runPhaseCommand(ctx, async () => {
      const hashes = checkApproveFlags("reboot", flags, "opscrew reboot");
      refusePlanOnlyWithApprove(flags.planOnly, hashes, "opscrew reboot");
      const { app, name, flag } = await chooseEnvironment(ctx, flags, "reboot");
      const deps = createPhaseDeps(ctx, {
        ai: false,
        app,
        environment: name,
        approveHashes: hashes,
        ...(flags.planOnly === true ? { planOnly: true } : {}),
      });
      const services = servicesOf(ctx).reboot;
      const serverName = flags.serverName?.trim();
      const result = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
        rebootServer(deps, {
          ...(serverName === undefined || serverName === "" ? {} : { serverName }),
          ...(flags.wait === false ? { wait: false } : {}),
          ...(services === undefined ? {} : { services }),
        }),
      );
      if (result === undefined) return;
      ctx.report?.addChange(`Rebooted ${result.server.name} (${result.server.provider})`);
      printNextSteps(ctx, [
        `run \`opscrew secure${flag}\` to confirm no pending reboot warning remains.`,
        ...(result.checked
          ? []
          : [`run \`opscrew verify${flag}\` once the server is back to check the live site.`]),
      ]);
    });
  });
}
