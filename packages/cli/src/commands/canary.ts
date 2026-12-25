import {
  type CanaryRunResult,
  canaryStateName,
  canaryStatusReport,
  runCanary,
  unfinishedPromotionLines,
} from "@opscrew/agents";
import { OpsCrewError } from "@opscrew/core";
import type { Command } from "commander";
import type { CliContext } from "../context";
import { createPhaseDeps, servicesOf } from "../deps";
import {
  collect,
  printPlanHashes,
  refusePlanOnlyWithApprove,
  runApprovalPlanOnly,
  runPhaseCommand,
} from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment } from "../ui/environment";

interface CanaryFlags extends AppEnvFlags {
  approve?: string[];
  planOnly?: boolean;
  percent?: string;
  image?: string;
}

function parsePercent(raw: string | undefined): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 99) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--percent must be a whole number between 1 and 99 (got "${raw ?? ""}").`,
      { hint: "Pass a split such as --percent 10 or --percent 50." },
    );
  }
  return n;
}

function hostPlanOptions(cmd: Command): Command {
  return addEnvOption(cmd)
    .option(
      "--plan-only",
      "Show the canary host plan and its SHA-256 hash without applying changes",
    )
    .option(
      "--approve <hash>",
      "Apply exactly the canary host plan with this hash (printed when a run stopped at it); give it once per server",
      collect,
    );
}

function startPlanOptions(cmd: Command): Command {
  return addEnvOption(cmd)
    .option(
      "--plan-only",
      "Show the canary start workflow-dispatch plan and its SHA-256 hash without dispatching",
    )
    .option(
      "--approve <hash>",
      "Dispatch exactly the canary start workflow plan with this hash (printed when a run stopped at it)",
      collect,
    );
}

/** `--image` of `set`, `promote` and `abort`: optional, since their plan names the canary's image anyway. */
const IMAGE_OPTION = [
  "--image <digest>",
  "Refuse unless the canary runs this image (<image>@sha256:<64 hex>) on every server",
] as const;

/**
 * After `--plan-only`: every server's plan with its hash (the server and the image in its label) for
 * the terminal, `report.json` and event mode, and the command that applies exactly them.
 */
function printCanaryPlans(ctx: CliContext, res: CanaryRunResult): void {
  if (res.hostPlans === undefined || res.approveCommand === undefined) return;
  printPlanHashes(
    ctx,
    res.hostPlans.map(({ title, hash }) => ({ label: `host plan: ${title}`, hash })),
    res.approveCommand,
  );
}

/** Registers `opscrew canary` (`start`, `set`, `promote`, `abort`, `status`) — Feature 058 Wave A. */
export function register(program: Command, ctx: CliContext): void {
  const canary = program
    .command("canary")
    .description(
      "Manage percentage-based canary rollouts on kamal-proxy (start, set, promote, abort, status)",
    );

  startPlanOptions(
    canary
      .command("start")
      .description(
        "Start a canary container with a pinned image digest and route a percentage of traffic",
      )
      .requiredOption("--image <digest>", "Immutable image digest (<image>@sha256:<64 hex>)")
      .option("--percent <n>", "Initial percentage of traffic routed to the canary (1-99)", "10"),
  ).action(async (flags: CanaryFlags) => {
    await runPhaseCommand(ctx, async () => {
      refusePlanOnlyWithApprove(flags.planOnly, flags.approve, "opscrew canary start");
      const percent = parsePercent(flags.percent);
      const { app, name } = await chooseEnvironment(ctx, flags, "canary start");
      const deps = createPhaseDeps(ctx, {
        ai: false,
        app,
        environment: name,
        approveHashes: flags.approve ?? [],
        ...(flags.planOnly === true ? { planOnly: true } : {}),
      });
      const res = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
        runCanary(deps, {
          action: "start",
          percent,
          ...(flags.image !== undefined ? { image: flags.image } : {}),
          ...(flags.planOnly === true ? { planOnly: true } : {}),
          ...(servicesOf(ctx).canary !== undefined ? { services: servicesOf(ctx).canary } : {}),
        }),
      );
      if (res?.applied === true) {
        const runPart = res.deployRunUrl !== undefined ? ` via ${res.deployRunUrl}` : "";
        const statusPart =
          res.deployStatus === "waiting" ? " (waiting for required GitHub reviewer)" : "";
        ctx.stdout(
          `Canary rollout started at ${percent}% across ${res.servers.join(", ")}${runPart}${statusPart}.\n`,
        );
      }
    });
  });

  hostPlanOptions(
    canary
      .command("set")
      .description("Adjust the percentage of traffic routed to the active canary (1-99)")
      .requiredOption("--percent <n>", "Percentage of traffic routed to the canary (1-99)")
      .option(...IMAGE_OPTION),
  ).action(async (flags: CanaryFlags) => {
    await runPhaseCommand(ctx, async () => {
      refusePlanOnlyWithApprove(flags.planOnly, flags.approve, "opscrew canary set");
      const percent = parsePercent(flags.percent);
      const { app, name } = await chooseEnvironment(ctx, flags, "canary set");
      const deps = createPhaseDeps(ctx, {
        ai: false,
        app,
        environment: name,
        approveHashes: flags.approve ?? [],
        ...(flags.planOnly === true ? { planOnly: true } : {}),
      });
      const res = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
        runCanary(deps, {
          action: "set",
          percent,
          ...(flags.image !== undefined ? { image: flags.image } : {}),
          ...(flags.planOnly === true ? { planOnly: true } : {}),
          ...(servicesOf(ctx).canary !== undefined ? { services: servicesOf(ctx).canary } : {}),
        }),
      );
      if (res !== undefined && flags.planOnly === true) printCanaryPlans(ctx, res);
      if (res?.applied === true) {
        ctx.stdout(`Canary traffic set to ${percent}% across ${res.servers.join(", ")}.\n`);
      }
    });
  });

  hostPlanOptions(
    canary
      .command("promote")
      .description(
        "Clear the canary rollout and hand off the canary image to the normal release deploy workflow",
      )
      .option(...IMAGE_OPTION),
  ).action(async (flags: CanaryFlags) => {
    await runPhaseCommand(ctx, async () => {
      refusePlanOnlyWithApprove(flags.planOnly, flags.approve, "opscrew canary promote");
      const { app, name } = await chooseEnvironment(ctx, flags, "canary promote");
      const deps = createPhaseDeps(ctx, {
        ai: false,
        app,
        environment: name,
        approveHashes: flags.approve ?? [],
        ...(flags.planOnly === true ? { planOnly: true } : {}),
      });
      const res = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
        runCanary(deps, {
          action: "promote",
          ...(flags.image !== undefined ? { image: flags.image } : {}),
          ...(flags.planOnly === true ? { planOnly: true } : {}),
          ...(servicesOf(ctx).canary !== undefined ? { services: servicesOf(ctx).canary } : {}),
        }),
      );
      if (res !== undefined && flags.planOnly === true) printCanaryPlans(ctx, res);
      if (res?.applied === true) {
        const digestPart = res.promotedDigest !== undefined ? ` (${res.promotedDigest})` : "";
        const runPart = res.deployRunUrl !== undefined ? ` via ${res.deployRunUrl}` : "";
        const statusPart =
          res.deployStatus === "waiting" ? " (waiting for required GitHub reviewer)" : "";
        ctx.stdout(
          `Promoted canary${digestPart} across ${res.servers.join(", ")}${runPart}${statusPart}.\n`,
        );
      }
    });
  });

  hostPlanOptions(
    canary
      .command("abort")
      .description("Stop routing traffic to the canary and remove the canary container")
      .option(...IMAGE_OPTION),
  ).action(async (flags: CanaryFlags) => {
    await runPhaseCommand(ctx, async () => {
      refusePlanOnlyWithApprove(flags.planOnly, flags.approve, "opscrew canary abort");
      const { app, name } = await chooseEnvironment(ctx, flags, "canary abort");
      const deps = createPhaseDeps(ctx, {
        ai: false,
        app,
        environment: name,
        approveHashes: flags.approve ?? [],
        ...(flags.planOnly === true ? { planOnly: true } : {}),
      });
      const res = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
        runCanary(deps, {
          action: "abort",
          ...(flags.image !== undefined ? { image: flags.image } : {}),
          ...(flags.planOnly === true ? { planOnly: true } : {}),
          ...(servicesOf(ctx).canary !== undefined ? { services: servicesOf(ctx).canary } : {}),
        }),
      );
      if (res !== undefined && flags.planOnly === true) printCanaryPlans(ctx, res);
      else if (res?.applied === true) {
        const { abortedOn = [], clearedOn = [] } = res;
        if (abortedOn.length > 0) {
          ctx.stdout(`Aborted canary rollout across ${abortedOn.join(", ")}.\n`);
        }
        if (clearedOn.length > 0) {
          ctx.stdout(
            `No canary was on ${clearedOn.join(", ")}: only what an earlier one left there was cleared.\n`,
          );
        }
      } else if (res !== undefined) {
        ctx.stdout(`No canary was left on ${res.servers.join(", ")}: nothing was changed.\n`);
      }
    });
  });

  addEnvOption(
    canary.command("status").description("Show current canary rollout state (read-only)"),
  ).action(async (flags: AppEnvFlags) => {
    await runPhaseCommand(ctx, async () => {
      const { app, name } = await chooseEnvironment(ctx, flags, "canary status");
      const deps = createPhaseDeps(ctx, { ai: false, app, environment: name });
      const report = await canaryStatusReport(deps, servicesOf(ctx).canary);
      for (const { server, status } of report.servers) {
        ctx.stdout(
          `Server ${server}: canary=${canaryStateName(status)}${
            status.canaryImage !== null ? ` image=${status.canaryImage}` : ""
          } restarts=${status.canaryRestarts}${
            status.canaryHealth !== undefined ? ` health=${status.canaryHealth}` : ""
          }\n`,
        );
        const rolloutText = status.rolloutEnabled
          ? `enabled (${status.rolloutPercentage ?? 0}%)`
          : "disabled";
        const rolloutTargets =
          status.rolloutTargets.length > 0 ? status.rolloutTargets.join(", ") : "none";
        const activeTargets =
          status.activeTargets.length > 0 ? status.activeTargets.join(", ") : "none";
        ctx.stdout(
          `  rollout=${rolloutText} rolloutTargets=${rolloutTargets} activeTargets=${activeTargets}\n`,
        );
      }
      if (report.unfinishedPromotion !== undefined) {
        for (const line of unfinishedPromotionLines(report.unfinishedPromotion)) {
          ctx.stdout(`${line}\n`);
        }
      }
    });
  });
}
