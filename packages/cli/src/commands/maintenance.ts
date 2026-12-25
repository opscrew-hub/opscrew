import { type MaintenanceVerb, maintainApp, writeMaintenancePage } from "@opscrew/agents";
import { OpsCrewError } from "@opscrew/core";
import { readArtifact } from "@opscrew/plan-schema";
import type { Command } from "commander";
import { checkConfirmName, FlagConfirmation } from "../approval";
import type { CliContext } from "../context";
import { createPhaseDeps, servicesOf } from "../deps";
import { quietReporter } from "../reporter";
import { collect, refusePlanOnlyWithApprove, runApprovalPlanOnly } from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment } from "../ui/environment";
import { printNextSteps } from "../ui/output";
import { checkApproveFlags } from "./provision";

interface MaintenanceFlags extends AppEnvFlags {
  /** `--reason <text>` (`on` only): why, which only OpsCrew's own output shows. */
  reason?: string;
  /** `--plan-only`: print the plan and its SHA-256 hash without changing anything. */
  planOnly?: boolean;
  /** `--approve <hash>`: in a script, approve the plan with this SHA-256 hash, once. */
  approve?: string[];
  /** `--confirm <app name>` (`on` only): confirm closing the app in a script. */
  confirm?: string;
  /** `--json`: print the result as JSON. */
  json?: boolean;
}

const META: Record<MaintenanceVerb, { summary: string; description: string[] }> = {
  on: {
    summary: "Close an environment's app for maintenance and show visitors a page",
    description: [
      "Close an environment's app for maintenance and show visitors a page.",
      "",
      "Visitors get the maintenance page on every address first. Then the web copies finish their",
      "requests and stop, and the workers and cron stop once their jobs are done, on every server.",
      "Databases, caches and queues keep running. Only `opscrew maintenance off` opens the app: a",
      "deploy, a restore or a restart of the server leaves it closed. Closing requires typing the",
      "app's name (or passing --confirm <app name> with --approve <hash> in a script).",
      "",
      "The page is opscrew/maintenance.html when it exists (`opscrew maintenance page` writes one",
      "to start from), else OpsCrew's own. Run the command again to change the page or the reason.",
    ],
  },
  off: {
    summary: "Open an app that `opscrew maintenance on` closed",
    description: [
      "Open an app that `opscrew maintenance on` closed.",
      "",
      "Starts the web copies and checks each one's health while nobody reaches it, then the workers",
      "and cron, and lets visitors in last. When a copy fails its check the app stays closed.",
    ],
  },
};

function registerVerb(maintenance: Command, ctx: CliContext, verb: MaintenanceVerb): void {
  const { summary, description } = META[verb];
  const command = maintenance.command(verb).summary(summary).description(description.join("\n"));
  if (verb === "on") {
    command.option(
      "--reason <text>",
      'Why, in one line of at most 200 characters: `opscrew status` shows it, visitors never see it. Closing again keeps it; "" removes it',
    );
  }
  command
    .option("--plan-only", "Show the plan and its SHA-256 hash without changing anything")
    .option(
      "--approve <hash>",
      "In a script: approve the plan with this SHA-256 hash (it works once)",
      collect,
    );
  if (verb === "on") {
    command.option(
      "--confirm <name>",
      "In a script: type the app's name to confirm closing it (with --approve <hash>)",
    );
  }
  command.option("--json", "Print the result as JSON");

  addEnvOption(command).action(async (flags: MaintenanceFlags) => {
    const cmd = `opscrew maintenance ${verb}`;
    const json = flags.json === true;
    if (json && flags.planOnly === true) {
      throw new OpsCrewError("INVALID_INPUT", "--json does not go with --plan-only.", {
        hint: "Run it with --report <file> for the plan and its hash as JSON.",
      });
    }
    const hashes = checkApproveFlags(`maintenance ${verb}`, flags, cmd);
    refusePlanOnlyWithApprove(flags.planOnly, hashes, cmd);
    const { app, name, flag } = await chooseEnvironment(ctx, flags, `maintenance ${verb}`);
    const confirm = verb === "on" ? flags.confirm?.trim() : undefined;
    const deps = createPhaseDeps(ctx, {
      ai: false,
      app,
      environment: name,
      approveHashes: hashes,
      // With --json, stdout holds only the result.
      ...(json ? { reporter: quietReporter(ctx.reporter) } : {}),
      ...(flags.planOnly === true ? { planOnly: true } : {}),
      ...(verb === "on" && flags.planOnly !== true
        ? {
            wrapApprovals: (base, clock) =>
              new FlagConfirmation(base, {
                kinds: ["remote-exec"],
                what: "closing the app",
                names: confirm === undefined || confirm === "" ? [] : [confirm],
                hashes,
                interactive: ctx.isInteractive,
                print: json ? ctx.stderr : ctx.stdout,
                clock,
                showInScript: true,
              }),
          }
        : {}),
    });
    if (confirm !== undefined) {
      const plan = await readArtifact("plan", deps.paths.files.plan);
      checkConfirmName(
        confirm,
        plan.app.name,
        "the app's name",
        `To close the app in a script, run \`${cmd}${flag} --approve <hash> --confirm ${plan.app.name}\`.`,
      );
    }

    const services = servicesOf(ctx).appControl;
    const result = await runApprovalPlanOnly(ctx, flags.planOnly, () =>
      maintainApp(deps, {
        verb,
        ...(flags.reason === undefined ? {} : { reason: flags.reason }),
        ...(hashes.length > 0 ? { approved: hashes } : {}),
        ...(services === undefined ? {} : { services }),
      }),
    );
    if (result === undefined) return;
    ctx.report?.setSummary(result.summary);
    const next = result.closed
      ? `run \`opscrew maintenance off${flag}\` to open the app again.`
      : `run \`opscrew status${flag}\` to confirm the services are running.`;
    if (result.changed) {
      ctx.report?.addChange(result.summary);
      ctx.report?.addNextStep(next);
    }
    if (json) {
      ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    if (result.changed) printNextSteps(ctx, [next]);
  });
}

function registerPage(maintenance: Command, ctx: CliContext): void {
  const command = maintenance
    .command("page")
    .summary("Write the maintenance page to opscrew/maintenance.html, for you to change")
    .description(
      [
        "Write the maintenance page to opscrew/maintenance.html, for you to change.",
        "",
        "`opscrew maintenance on` shows visitors that file from then on: commit it with the project.",
        "A page that is there already stays as it is, and nothing on a server changes.",
      ].join("\n"),
    )
    .option("--json", "Print the result as JSON");
  addEnvOption(command).action(async (flags: MaintenanceFlags) => {
    const { app, name, flag } = await chooseEnvironment(ctx, flags, "maintenance page");
    const deps = createPhaseDeps(ctx, { ai: false, app, environment: name });
    const result = await writeMaintenancePage(deps.paths);
    if (flags.json === true) {
      ctx.stdout(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    if (!result.written) {
      ctx.reporter.info(`${result.file} is there already, so OpsCrew left it as it is.`);
      return;
    }
    const summary = `Wrote OpsCrew's maintenance page to ${result.file}.`;
    ctx.reporter.success(summary);
    ctx.report?.addChange(summary);
    printNextSteps(ctx, [
      `change ${result.file} as you like, keep everything it shows inside that one file, and commit it.`,
      `run \`opscrew maintenance on${flag}\` when you close the app: visitors get this page.`,
    ]);
  });
}

/** Registers `opscrew maintenance on`, `off` and `page` (feature 107). */
export function register(program: Command, ctx: CliContext): void {
  const maintenance = program
    .command("maintenance")
    .description("Close an app for planned maintenance, with a page for its visitors, and open it");
  registerVerb(maintenance, ctx, "on");
  registerVerb(maintenance, ctx, "off");
  registerPage(maintenance, ctx);
}
