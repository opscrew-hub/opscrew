import { unlockData } from "@opscrew/agents";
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

interface UnlockFlags extends AppEnvFlags {
  /** `--plan-only`: print the unlock plan and its SHA-256 hash without unlocking the data. */
  planOnly?: boolean;
  /** `--approve <hash>`: in a script, approve the unlock plan with this SHA-256 hash, once for this boot. */
  approve?: string[];
}

const SUMMARY = "Unlock an encrypted environment's data after a server restart";

/**
 * `opscrew unlock [--env <name>] [--plan-only] [--approve <hash>]` (feature 081, T8115):
 * opens an encrypted environment's LUKS2 container after a server restart using the key in the
 * local SOPS/age recovery copy, passed only on standard input to `opscrew-unlock <app> user`,
 * after an approval bound to the server's current boot ID.
 */
export function register(program: Command, ctx: CliContext): void {
  const command = program
    .command("unlock")
    .summary(SUMMARY)
    .description(
      [
        SUMMARY,
        "",
        "Opens the LUKS2 data container on the server with the key from your local recovery copy",
        "and starts the app (unless the app is stopped). The key is piped only on standard input",
        "to `/usr/local/sbin/opscrew-unlock <app> user` and never enters plans, logs or disk.",
        "",
        "The plan's hash covers the server's boot ID, so --approve <hash> works once for the",
        "current boot. If the data is already unlocked, nothing is asked.",
      ].join("\n"),
    )
    .option("--plan-only", "Show the unlock plan and its SHA-256 hash without unlocking the data")
    .option(
      "--approve <hash>",
      "In a script: approve the unlock plan with this SHA-256 hash (valid for the current boot)",
      collect,
    );
  addEnvOption(command).action(async (flags: UnlockFlags) => {
    await runPhaseCommand(ctx, async () => {
      const hashes = checkApproveFlags("unlock", flags, "opscrew unlock");
      refusePlanOnlyWithApprove(flags.planOnly, hashes, "opscrew unlock");
      const { app, name, flag } = await chooseEnvironment(ctx, flags, "unlock");
      const deps = createPhaseDeps(ctx, {
        ai: false,
        app,
        environment: name,
        approveHashes: hashes,
        ...(flags.planOnly === true ? { planOnly: true } : {}),
      });
      const services = servicesOf(ctx).unlock;
      const result = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
        unlockData(deps, {
          ...(services === undefined ? {} : { services }),
        }),
      );
      if (result === undefined) return;
      if (!result.alreadyUnlocked) {
        ctx.report?.addChange(`Unlocked encrypted data for ${name}`);
        printNextSteps(ctx, [
          `run \`opscrew status${flag}\` to check the encrypted data and running components.`,
        ]);
      }
    });
  });
}
