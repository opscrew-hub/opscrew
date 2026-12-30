import {
  applyCommand,
  closePublicSsh,
  notCheckedText,
  openPublicSsh,
  type PhaseDeps,
  type PublicSshOptions,
  type PublicSshResult,
  pendingPlans,
  restText,
  runProvision,
  runSecure,
} from "@opscrew/agents";
import { listText, OpsCrewError, toPosixRelative } from "@opscrew/core";
import { readArtifact } from "@opscrew/plan-schema";
import type { Command } from "commander";
import type { CliContext } from "../context";
import { createPhaseDeps, servicesOf } from "../deps";
import { CliExit, REFUSED_EXIT_CODE } from "../exit";
import {
  assumeYesHint,
  collect,
  keepMorePlans,
  type PlannedHash,
  printMorePlans,
  printPlanHashes,
  refusePlanOnlyWithApprove,
  runPlanOnlyCommand,
} from "../ui/deploy";
import { type AppEnvFlags, addEnvOption, chooseEnvironment } from "../ui/environment";
import { recordPlans } from "../ui/events/result";
import { printNextSteps } from "../ui/output";
import {
  checkApproveFlags,
  DAMAGED_PLAN_HINT,
  skipOtherAppsFlag,
  skipOtherAppsOption,
  YES_DESCRIPTION,
} from "./provision";

interface SecureFlags extends AppEnvFlags {
  planOnly?: boolean;
  deep?: boolean;
  closePublicSsh?: boolean;
  openPublicSsh?: boolean;
  /** Every `--approve <hash>`: the infrastructure plan's and each server's host plan's. */
  approve?: string[];
  yes?: boolean;
  /** `--skip-other-apps-check`: go on without the look for other apps on the server. */
  skipOtherAppsCheck?: boolean;
}

/**
 * `secure --close-public-ssh` or `--open-public-ssh` (feature 018, FR-1815): the conditions are
 * checked first, then the infrastructure plan (the cloud firewalls) and each server's host plan,
 * each approved by its hash, and the deploy-setup pull request (`--yes` in a script). With
 * `--plan-only` every plan is shown with its hash, and `opscrew/plan.yaml` stays as it was.
 */
async function publicSsh(ctx: CliContext, flags: SecureFlags): Promise<void> {
  const close = flags.closePublicSsh === true;
  const command = `secure ${close ? "--close-public-ssh" : "--open-public-ssh"}`;
  const planOnly = flags.planOnly === true;
  const outcome = await runPlanOnlyCommand(
    ctx,
    planOnly ? { yes: flags.yes } : undefined,
    async () => {
      const hashes = checkApproveFlags(command, flags, `opscrew ${command}`);
      refusePlanOnlyWithApprove(flags.planOnly, hashes, `opscrew ${command}`);
      if (planOnly) ctx.report?.markPlanOnly();
      const { app, name, flag } = await chooseEnvironment(ctx, flags, "secure");
      const deps = createPhaseDeps(ctx, {
        ai: false,
        app,
        environment: name,
        approveHashes: hashes,
        ...(flags.yes === true ? { assumeYes: true } : {}),
      });
      const provision = servicesOf(ctx).provision;
      const options: PublicSshOptions = {
        ...(planOnly ? { planOnly: true } : {}),
        ...(hashes.length > 0 ? { approveHashes: hashes } : {}),
        ...(flags.skipOtherAppsCheck === true ? { skipOtherAppsCheck: true } : {}),
        services: {
          ...servicesOf(ctx).vpn,
          provision: (d, o) =>
            runProvision(d, provision === undefined ? o : { ...o, services: provision }),
        },
      };
      const result = await (close ? closePublicSsh(deps, options) : openPublicSsh(deps, options));
      return { result, flag, planned: planOnly ? await plannedPlans(deps, result, flag) : [] };
    },
    assumeYesHint(ctx, flags.yes),
  );
  if (!planOnly || outcome === undefined) return;
  const { result, flag, planned } = outcome;
  ctx.stdout(`\n${planOnlyNote(result)}\n`);
  if (result.provision !== undefined) keepMorePlans(ctx, result.provision);
  if (planned.length === 0) {
    const rest =
      result.provision === undefined
        ? undefined
        : restText(result.provision, `opscrew ${command}${flag}`, `\`opscrew secure${flag}\``);
    ctx.stdout(`\n${rest ?? "Nothing to apply: the firewalls already match."}\n`);
    return;
  }
  if (planned.some(({ confirm }) => confirm.length > 0)) {
    printTypedPlans(ctx, planned, `opscrew ${command}${flag}${skipOtherAppsFlag(flags)}`);
  } else {
    printPlanHashes(
      ctx,
      planned,
      applyCommand(
        `${command}${flag}`,
        planned.map(({ hash }) => hash),
        flags.yes === true ? { yes: true } : {},
      ) + skipOtherAppsFlag(flags),
    );
  }
  if (result.provision === undefined) return;
  const unchecked = notCheckedText(result.provision);
  if (unchecked !== undefined) ctx.stdout(`${unchecked}\n`);
  printMorePlans(ctx, result.provision);
}

/** A plan of a `--plan-only` run, with the names typed to approve it (none: its hash is enough). */
interface PlannedPlan extends PlannedHash {
  confirm: readonly string[];
}

/**
 * The hashes of plans that `secure` can't apply with `--approve`, because it has no `--confirm` for
 * the names one of them needs typed: `command` asks for those in a terminal.
 */
function printTypedPlans(ctx: CliContext, planned: readonly PlannedPlan[], command: string): void {
  ctx.report?.recordPlannedHashes(planned, command);
  recordPlans(ctx, planned);
  const typed = planned.filter(({ confirm }) => confirm.length > 0);
  const names = typed.map(({ label, confirm }) => `${label} ("${confirm.join(" ")}")`);
  ctx.stdout(
    [
      "",
      "Plan hashes (SHA-256), one approval each:",
      "",
      ...planned.map(({ label, hash }) => `    ${label}: ${hash}`),
      "",
      `Approving these also needs a name typed, which OpsCrew asks for only in a terminal: ${listText(names)}. So no --approve command applies them. Review the plans above, then run this in a terminal; it shows each plan again and asks before applying it:`,
      "",
      `    ${command}`,
      "",
    ].join("\n"),
  );
}

/** What `secure --close-public-ssh|--open-public-ssh --plan-only` did change. */
function planOnlyNote(result: Pick<PublicSshResult, "planLeft">): string {
  const files =
    "Any generated files these plans are made from are now in this checkout (`git status` shows what changed there)";
  return result.planLeft === true
    ? `${files}. opscrew/plan.yaml was changed meanwhile and was not put back, as the warning above says. Nothing else was changed.`
    : `${files}, and opscrew/plan.yaml is as it was before. Nothing else was changed.`;
}

/** The plans a `--plan-only` run left to approve: provision's, then each server's host plan. */
async function plannedPlans(
  deps: PhaseDeps,
  result: PublicSshResult,
  flag: string,
): Promise<PlannedPlan[]> {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const pending =
    result.provision === undefined
      ? []
      : await pendingPlans(deps.paths, plan, result.provision, {
          ...DAMAGED_PLAN_HINT,
          local: `Run \`opscrew provision${flag} --plan-only\` again to save a new local plan, then approve its hash.`,
        });
  return [
    ...pending.map(({ label, hash, confirm }) => ({ label, hash, confirm })),
    ...(result.pendingHostPlans ?? []).map(({ server, hash }) => ({
      label: `public SSH on server ${server}`,
      hash,
      confirm: [],
    })),
  ];
}

/**
 * `opscrew secure`: re-runs the repository scan, re-checks the applied plan's policies, runs the
 * hardening checks on the server over SSH and probes its ports from outside, then writes
 * `opscrew/SECURITY_REPORT.md` (FR-216). `--deep` also runs Lynis on the server, and ssh-audit and
 * testssl.sh in Docker on this computer, read-only (FR-1420). A self-hosted runner's state is
 * among the checks (FR-1530). `--env` picks the environment, whose own report it writes.
 * `--close-public-ssh` and `--open-public-ssh` close SSH to the internet on every server of the
 * app (it answers on the private network only) or open it again, instead of the checks. Exit
 * codes: 0 nothing failed, 1 a check failed or a change was refused, 2 error.
 */
export function register(program: Command, ctx: CliContext): void {
  const command = program
    .command("secure")
    .description(
      "Check the servers' hardening and write the security report, or close or open public SSH",
    )
    .option(
      "--deep",
      "Also audit the whole server (Lynis), its SSH service (ssh-audit) and the TLS visitors see (testssl.sh); changes nothing",
    )
    .option(
      "--close-public-ssh",
      "Close SSH to the internet on every server of the app: it answers only on the app's private network (needs deploys on the server's own runner and this computer added with `opscrew vpn add <name> --this-computer`)",
    )
    .option(
      "--open-public-ssh",
      "Open SSH to the internet again on every server, to the allow-list the plan held before it closed",
    )
    .option(
      "--plan-only",
      "With --close-public-ssh or --open-public-ssh: show the plans and their hashes; writes the generated files to this checkout, leaves opscrew/plan.yaml as it was and changes nothing else",
    )
    .option(
      "--approve <hash>",
      "With --close-public-ssh or --open-public-ssh in a script: apply exactly the plan with this hash; give it once per plan (the infrastructure plan and each server's host plan)",
      collect,
    )
    .option("--yes", YES_DESCRIPTION)
    .addOption(skipOtherAppsOption("With --close-public-ssh or --open-public-ssh"));
  addEnvOption(command).action(async (flags: SecureFlags) => {
    const change = flags.closePublicSsh === true || flags.openPublicSsh === true;
    if (flags.closePublicSsh === true && flags.openPublicSsh === true) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "Use either --close-public-ssh or --open-public-ssh.",
        {
          hint: "Run `opscrew secure --close-public-ssh` to close public SSH, or `opscrew secure --open-public-ssh` to open it again.",
        },
      );
    }
    if (change && flags.deep === true) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "--deep checks the servers and changes nothing, so it does not go with --close-public-ssh or --open-public-ssh.",
        { hint: "Run them one after the other." },
      );
    }
    if (!change && (flags.approve !== undefined || flags.yes === true)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "--approve and --yes go with --close-public-ssh or --open-public-ssh: the checks change nothing.",
        { hint: "Run `opscrew secure` without them." },
      );
    }
    if (!change && flags.skipOtherAppsCheck === true) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "--skip-other-apps-check goes with --close-public-ssh or --open-public-ssh: the checks change nothing.",
        { hint: "Run `opscrew secure` without it." },
      );
    }
    if (change) {
      await publicSsh(ctx, flags);
      return;
    }
    const { app, name, flag } = await chooseEnvironment(ctx, flags, "secure");
    const deps = createPhaseDeps(ctx, { ai: false, app, environment: name });
    const result = await runSecure(deps, {
      ...servicesOf(ctx).secure,
      ...(flags.deep === true ? { deep: true } : {}),
    });
    if (result.passed) {
      printNextSteps(ctx, [
        `keep ${result.reportPath} with your records and run \`opscrew secure${flag}\` again after server or infrastructure changes.`,
        `run \`opscrew verify${flag}\` to check the live site and refresh ${toPosixRelative(deps.paths.root, deps.paths.files.runbook)}.`,
      ]);
      return;
    }
    printNextSteps(ctx, [
      `fix the problems listed in ${result.reportPath} (each one says how), then run \`opscrew secure${flag}\` again.`,
    ]);
    throw new CliExit(REFUSED_EXIT_CODE);
  });
}
