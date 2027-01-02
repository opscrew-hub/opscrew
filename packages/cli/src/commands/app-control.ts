import { type AppControlVerb, controlApp } from "@opscrew/agents";
import { readArtifact } from "@opscrew/plan-schema";
import type { Command } from "commander";
import { checkConfirmName, FlagConfirmation } from "../approval";
import type { CliContext } from "../context";
import { createPhaseDeps, servicesOf } from "../deps";
import { collect, refusePlanOnlyWithApprove, runApprovalPlanOnly } from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment } from "../ui/environment";
import { printNextSteps } from "../ui/output";
import { checkApproveFlags } from "./provision";

interface AppControlFlags extends AppEnvFlags {
  /** `--service <name>`: act on one stateless service (or start one data service) only. */
  service?: string;
  /** `--plan-only`: print the plan and its SHA-256 hash without changing anything. */
  planOnly?: boolean;
  /** `--approve <hash>`: in a script, approve the plan with this SHA-256 hash, once. */
  approve?: string[];
  /** `--confirm <app name>` (stop only): confirm stopping the app in a script. */
  confirm?: string;
}

const META: Record<AppControlVerb, { summary: string; description: string[] }> = {
  start: {
    summary: "Start a stopped environment's app (or one of its services)",
    description: [
      "Start a stopped environment's app (or one of its services).",
      "",
      "Starts existing containers in order (data services first, waiting until healthy, then the",
      "rest) and removes the stopped marker on a whole-app start. Never recreates containers or",
      "applies config changes; run a deploy for a new image or values.",
      "On AWS, Azure and Google Cloud it starts the whole app as the plan has it.",
    ],
  },
  stop: {
    summary: "Stop an environment's app (or one stateless service), keeping every volume",
    description: [
      "Stop an environment's app (or one stateless service), keeping every volume.",
      "",
      "Stops the app and stateless services first, then data services cleanly (120 s timeout),",
      "writes the stopped marker so OpsCrew's controllers, status and uptime check know the stop",
      "was on purpose, and keeps every data volume untouched. Stopping requires typing the app's",
      "name (or passing --confirm <app name> with --approve <hash> in a script).",
      "On AWS, Azure and Google Cloud it stops the whole app the cloud's own way, without a marker.",
    ],
  },
  restart: {
    summary: "Restart an environment's app (or one stateless service) without applying changes",
    description: [
      "Restart an environment's app (or one stateless service) without applying changes.",
      "",
      "Stops and starts the last deployed containers with their existing image and values.",
      "Restarting applies no change to Compose files, images or environment values: run a deploy",
      "(`opscrew values set --redeploy`, `opscrew provision`, or push a commit; where you release",
      "the app yourself, `opscrew release`) for that.",
    ],
  },
};

function registerVerb(program: Command, ctx: CliContext, verb: AppControlVerb): void {
  const { summary, description } = META[verb];
  const command = program
    .command(verb)
    .summary(summary)
    .description(description.join("\n"))
    .option("--service <name>", `Only ${verb} this Compose service of the environment`)
    .option("--plan-only", `Show the ${verb} plan and its SHA-256 hash without changing anything`)
    .option(
      "--approve <hash>",
      `In a script: approve the ${verb} plan with this SHA-256 hash (it works once)`,
      collect,
    );

  if (verb === "stop") {
    command.option(
      "--confirm <name>",
      "In a script: type the app's name to confirm stopping it (with --approve <hash>)",
    );
  }

  addEnvOption(command).action(async (flags: AppControlFlags) => {
    const cmd = `opscrew ${verb}`;
    const hashes = checkApproveFlags(verb, flags, cmd);
    refusePlanOnlyWithApprove(flags.planOnly, hashes, cmd);
    const { app, name, flag } = await chooseEnvironment(ctx, flags, verb);
    const confirm = verb === "stop" ? flags.confirm?.trim() : undefined;

    const deps = createPhaseDeps(ctx, {
      ai: false,
      app,
      environment: name,
      approveHashes: hashes,
      ...(flags.planOnly === true ? { planOnly: true } : {}),
      ...(verb === "stop" && flags.planOnly !== true
        ? {
            wrapApprovals: (base, clock) =>
              new FlagConfirmation(base, {
                kinds: ["remote-exec"],
                what: "stopping the app",
                names: confirm === undefined || confirm === "" ? [] : [confirm],
                hashes,
                interactive: ctx.isInteractive,
                print: ctx.stdout,
                clock,
                showInScript: true,
              }),
          }
        : {}),
    });

    if (verb === "stop" && confirm !== undefined) {
      const plan = await readArtifact("plan", deps.paths.files.plan);
      checkConfirmName(
        confirm,
        plan.app.name,
        "the app's name",
        `To stop the app in a script, run \`opscrew stop${flag} --approve <hash> --confirm ${plan.app.name}\`.`,
      );
    }

    const services = servicesOf(ctx).appControl;
    const service = flags.service?.trim();
    const result = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
      controlApp(deps, {
        verb,
        ...(service === undefined || service === "" ? {} : { service }),
        ...(hashes.length > 0 ? { approved: hashes } : {}),
        ...(services === undefined ? {} : { services }),
      }),
    );
    if (result === undefined) return;
    if (result.changed) {
      ctx.report?.addChange(result.summary);
      const svcFlag = service === undefined || service === "" ? "" : ` --service ${service}`;
      const nextStep =
        verb === "stop"
          ? `run \`opscrew start${svcFlag}${flag}\` to start it again.`
          : `run \`opscrew status${flag}\` to confirm the services are running.`;
      ctx.report?.addNextStep(nextStep);
      printNextSteps(ctx, [nextStep]);
    }
  });
}

/**
 * Registers `opscrew start`, `opscrew stop` and `opscrew restart` (feature 079, FR-7901).
 */
export function register(program: Command, ctx: CliContext): void {
  registerVerb(program, ctx, "start");
  registerVerb(program, ctx, "stop");
  registerVerb(program, ctx, "restart");
}
