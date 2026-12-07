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
  /** `--plan-only`: print the reboot plan and its hash without restarting the server. */
  planOnly?: boolean;
  /** `--approve <hash>`: in a script, approve the reboot plan with this SHA-256 hash. */
  approve?: string[];
  /** `--no-wait`: return once the cloud provider accepts the restart without polling health. */
  wait?: boolean;
}

const SUMMARY =
  "Cleanly reboot a cloud server OpsCrew created through its provider API and wait for the app to answer";

/**
 * `opscrew reboot [--server-name <name>] [--plan-only] [--approve <hash>] [--no-wait]` (issue #200):
 * cleanly restarts a cloud server OpsCrew created through its provider's API after a SHA-256
 * hash-bound approval, then waits for the app's health endpoint to return 200 again.
 * Exit codes: 0 done (or `--plan-only`), 1 refused or not approved, 2 error.
 */
export function register(program: Command, ctx: CliContext): void {
  const command = program
    .command("reboot")
    .summary(SUMMARY)
    .description(
      [
        SUMMARY,
        "",
        "Useful after unattended security updates leave /var/run/reboot-required on a cloud server",
        "where the unprivileged deploy SSH user has no sudo. Containers start again on their own.",
      ].join("\n"),
    )
    .option(
      "--server-name <name>",
      "Reboot one of the app's extra servers instead of the app's server",
    )
    .option(
      "--plan-only",
      "Show the reboot plan and its SHA-256 hash without restarting the server",
    )
    .option(
      "--approve <hash>",
      "In a script: approve the reboot plan with this SHA-256 hash",
      collect,
    )
    .option(
      "--no-wait",
      "Return once the provider accepts the restart without waiting for the health check",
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
