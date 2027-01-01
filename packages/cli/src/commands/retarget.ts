import {
  abortRetarget,
  finishRetarget,
  LOST_NAME,
  type MoveCloudId,
  type MoveTargetId,
  NEW_STORAGE_KEY_VARS,
  type RetargetResult,
  type RetargetServices,
  readEnvironmentRequirements,
  readHostKeys,
  runRetarget,
} from "@opscrew/agents";
import type { ApprovalDecision, ApprovalHandler, ApprovalRequest, Clock } from "@opscrew/contracts";
import {
  approvalDecision,
  errorMessage,
  isPlanHash,
  isUserFacingError,
  OpsCrewError,
  systemClock,
} from "@opscrew/core";
import {
  type DeployPlan,
  isCloudProvider,
  ManagedCloudProviderSchema,
  readArtifact,
  type ServerlessProvider,
  ServerlessProviderSchema,
} from "@opscrew/plan-schema";
import { CLOUD_CREDENTIALS, CLOUD_TARGET_PROVIDERS } from "@opscrew/providers";
import { type Command, Option } from "commander";
import {
  askTypedName,
  formatRequest,
  hashListed,
  withAllowDowntime,
  withServerLost,
  withServerRepair,
} from "../approval";
import type { CliContext } from "../context";
import { createPhaseDeps, promptsOf, servicesOf } from "../deps";
import { CliExit, REFUSED_EXIT_CODE } from "../exit";
import {
  collect,
  refusePlanOnlyWithApprove,
  runApprovalPlanOnly,
  runPhaseCommand,
} from "../ui/deploy";
import { addEnvOption, type ChosenEnvironment, chooseEnvironment } from "../ui/environment";
import { recordPlans } from "../ui/events/result";
import { ON_HOSTING_INSTEAD, requireServer } from "../ui/hosting";
import { chooseOption } from "../ui/options";
import { printNextSteps } from "../ui/output";
import { checkPortainerCert, PORTAINER_CERT_DESCRIPTION } from "../ui/portainer";
import { startQuestion } from "../ui/retarget";
import { encryptedKeyPrompt } from "../ui/encrypted-key-prompt";
import { createStorageKeyPrompt } from "../ui/storage-key-prompt";
import {
  addHostKeyOption,
  engineOption,
  pagesVerificationPrompt,
  skipOtherAppsOption,
  YES_DESCRIPTION,
} from "./provision";
import { chooseEmptyInTerminal, newSideAnswers, parsePortainerAddress } from "./retarget-answers";
import { readKeyFile } from "./secrets";

/** Flags of `opscrew retarget` (FR-501, FR-2315). */
export interface RetargetFlags {
  planOnly?: boolean;
  to?: MoveTargetId | MoveCloudId | ServerlessProvider;
  option?: string;
  /** `--answers <file>`: the own server's (`server.*`) or Portainer's (`portainer.*`) answers. */
  answers?: string;
  /** `--host-key SHA256:…`: the new own server's host key, trusted without a prompt. */
  hostKey?: string;
  /** `--password-logins off|keep`: the choice a new own server with password users needs. */
  passwordLogins?: "off" | "keep";
  /** `--portainer-address <ipv4[,ipv6]>`: the Portainer host's public address. */
  portainerAddress?: string;
  /** `--portainer-cert SHA256:…`: Portainer's certificate fingerprint, trusted without a prompt. */
  portainerCert?: string;
  /** `--empty <service>` (repeatable): what starts empty on the new side instead of being copied. */
  empty?: string[];
  /**
   * `--server-lost app`: the app's server is gone for good, so the move goes on without it; with
   * `--finish` and `--abort`, a move whose old server died on the way ends without it.
   */
  serverLost?: string;
  /** `--confirm-off app`: what answers at the lost server's address isn't that server. */
  confirmOff?: string;
  /** `--restore <id>`: the copy off the server a lost server's data comes back from. */
  restore?: string;
  /** `--key-file <file>`: the age key that opens those copies; it stays on this computer. */
  keyFile?: string;
  /** `--public-image`: the app's image is public, so Portainer pulls it without a registry entry. */
  publicImage?: boolean;
  /** `--keep-bucket`: the app's bucket stays at the provider being left. */
  keepBucket?: boolean;
  /** `--pages-verification <value>`: GitHub's domain verification value (a move to GitHub Pages). */
  pagesVerification?: string;
  approve?: string;
  allowDowntime?: boolean;
  dnsSwitched?: boolean;
  engine?: "tofu" | "terraform";
  finish?: boolean;
  abort?: boolean;
  /** `--snapshot` true, `--no-snapshot` false, neither undefined (finish only). */
  snapshot?: boolean;
  /** Each `--confirm <name>`: the app's name, or the bucket's for its deletion. */
  confirm?: string[];
  yes?: boolean;
  /** `--skip-other-apps-check`: start the move without the look for other apps on the server. */
  skipOtherAppsCheck?: boolean;
  /** `--app <key>`: the repository's app. */
  app?: string;
  /** `--env <name>`: the app's environment. */
  env?: string;
}

export interface RetargetApprovalOptions {
  /** True when a person answers the prompts (no flag approves anything then, except below). */
  interactive: boolean;
  /** `--approve <hash>`. */
  approve?: string;
  /** The names given with `--confirm`, or typed at the confirmation prompts so far. */
  typed: () => readonly string[];
  /** Where approved requests are shown (`ctx.stdout`, which redacts). */
  print: (text: string) => void;
  /** The run's clock (default: the real time). */
  clock?: Clock;
}

/**
 * The plans of a move that can ask for a typed name: a server's or a bucket's infrastructure
 * plan, the teardown host plan of the user's own server, the stack teardown in the user's
 * Portainer, and a site's Cloudflare and Pages plans.
 */
const NAMED_KINDS: readonly ApprovalRequest["kind"][] = [
  "iac-apply",
  "host-apply",
  "stack-apply",
  "cloudflare-apply",
  "pages-apply",
];

/**
 * The approvals of `opscrew retarget` on top of the normal handler (`base`); the maintenance
 * window's `--allow-downtime` is `MaintenanceWindowApproval`'s, around this handler:
 * - a plan that asks for a typed name (its `confirmPhrase`: the app's, or the bucket's for the
 *   bucket's deletion) is approved in a script only when `--approve` names its hash and one of the
 *   `--confirm` values is that name, and in a terminal once that name was typed at a confirmation
 *   prompt;
 * - everything else goes to `base`: plans by `--approve <hash>`, `--yes` for the GitHub
 *   secrets, the push and the pull request, or the interactive prompt.
 */
export class RetargetApprovalHandler implements ApprovalHandler {
  constructor(
    private readonly base: ApprovalHandler,
    private readonly options: RetargetApprovalOptions,
  ) {}

  async request(request: ApprovalRequest): Promise<ApprovalDecision> {
    const { interactive, approve, typed, print } = this.options;
    const clock = this.options.clock ?? systemClock;
    const phrase = NAMED_KINDS.includes(request.kind) ? request.confirmPhrase : undefined;
    if (phrase === undefined) return this.base.request(request);
    const what = request.allowDestroy === true ? "deleting" : "this plan";
    if (!interactive) {
      const named = approve !== undefined && hashListed([approve], request.planHash);
      if (named && typed().includes(phrase)) {
        print(`  ✓ ${request.title} (approved with --approve and --confirm)\n`);
        return approvalDecision(clock, "--approve and --confirm flags", true, {
          confirmation: phrase,
        });
      }
      return approvalDecision(clock, "--approve and --confirm flags", false, {
        reason: named
          ? `${what} needs --confirm ${phrase}`
          : `${what} needs --approve with this plan's hash ${request.planHash ?? ""} and --confirm ${phrase}`,
      });
    }
    if (typed().includes(phrase)) {
      print(formatRequest(request));
      print(`  ✓ ${request.title} (confirmed with the typed name)\n`);
      return approvalDecision(clock, "typed name", true, { confirmation: phrase });
    }
    return this.base.request(request);
  }
}

/** Plain-English usage problems of a flag combination; empty when the flags fit together. */
export function flagProblems(flags: RetargetFlags): string[] {
  const problems: string[] = [];
  const mode = flags.finish ? "--finish" : flags.abort ? "--abort" : undefined;
  if (flags.finish && flags.abort) problems.push("Use either --finish or --abort, not both.");
  if (mode !== undefined) {
    const runOnly = [
      ...(flags.to !== undefined ? ["--to"] : []),
      ...(flags.option !== undefined ? ["--option"] : []),
      ...(flags.answers !== undefined ? ["--answers"] : []),
      ...(flags.hostKey !== undefined ? ["--host-key"] : []),
      ...(flags.passwordLogins !== undefined ? ["--password-logins"] : []),
      ...(flags.portainerAddress !== undefined ? ["--portainer-address"] : []),
      ...(flags.portainerCert !== undefined ? ["--portainer-cert"] : []),
      ...(flags.pagesVerification !== undefined ? ["--pages-verification"] : []),
      ...(flags.empty !== undefined ? ["--empty"] : []),
      ...(flags.restore !== undefined ? ["--restore"] : []),
      ...(flags.keyFile !== undefined ? ["--key-file"] : []),
      ...(flags.publicImage ? ["--public-image"] : []),
      ...(flags.keepBucket ? ["--keep-bucket"] : []),
      ...(flags.allowDowntime ? ["--allow-downtime"] : []),
      ...(flags.dnsSwitched ? ["--dns-switched"] : []),
    ];
    if (runOnly.length > 0) {
      problems.push(
        `${runOnly.join(", ")} only ${runOnly.length === 1 ? "applies" : "apply"} when starting or continuing a move, not with ${mode}.`,
      );
    }
  }
  if (flags.snapshot !== undefined && !flags.finish) {
    problems.push(
      `${flags.snapshot ? "--snapshot" : "--no-snapshot"} is only used with --finish (the snapshot of the old server).`,
    );
  }
  const approve = flags.approve?.trim();
  if (approve !== undefined && !isPlanHash(approve)) {
    problems.push(
      "--approve expects the 64-character SHA-256 plan hash that an earlier `opscrew retarget` run printed.",
    );
  }
  try {
    readHostKeys(flags.hostKey, undefined);
  } catch (error) {
    problems.push(errorMessage(error));
  }
  const to = flags.to;
  if (to !== undefined) {
    const wrong = sideFlags(flags)
      .filter((flag) => !flag.targets.includes(to))
      .map((flag) => flag.name);
    if (wrong.length > 0) {
      problems.push(
        `${wrong.join(", ")} ${wrong.length === 1 ? "does" : "do"} not apply to a move to ${to}.`,
      );
    }
  }
  return problems;
}

/** Where a move can go: a server target, or a site host for a site. */
type RetargetTo = NonNullable<RetargetFlags["to"]>;

/**
 * The ids of the cloud providers a move can go to, from the registry: its cloud targets, not those
 * whose servers are set up by host plans (ADR 0029, D15).
 */
const CLOUDS: readonly RetargetTo[] = CLOUD_TARGET_PROVIDERS.map((p) => p.id).filter(
  isCloudProvider,
);

const SERVERS: readonly RetargetTo[] = [...CLOUDS, "own", "portainer"];

/** The clouds whose managed services a move goes to (feature 104). */
const MANAGED: readonly RetargetTo[] = ManagedCloudProviderSchema.options;

/**
 * The given flags that only some targets use: the own server's and Portainer's answers, the
 * bucket's (between cloud providers), GitHub Pages' verification, and a server move's maintenance
 * window, its option and its data (a site's move has none).
 */
function sideFlags(flags: RetargetFlags): { name: string; targets: readonly RetargetTo[] }[] {
  const all: [given: boolean, name: string, targets: readonly RetargetTo[]][] = [
    [flags.answers !== undefined, "--answers", ["own", "portainer"]],
    [flags.hostKey !== undefined, "--host-key", ["own"]],
    [flags.passwordLogins !== undefined, "--password-logins", ["own"]],
    [flags.portainerAddress !== undefined, "--portainer-address", ["portainer"]],
    [flags.portainerCert !== undefined, "--portainer-cert", ["portainer"]],
    [flags.publicImage === true, "--public-image", ["portainer"]],
    [flags.keepBucket === true, "--keep-bucket", CLOUDS],
    [flags.pagesVerification !== undefined, "--pages-verification", ["github-pages"]],
    [flags.option !== undefined, "--option", [...CLOUDS, ...MANAGED]],
    [flags.empty !== undefined, "--empty", [...SERVERS, ...MANAGED]],
    [flags.serverLost !== undefined, "--server-lost", SERVERS],
    [flags.confirmOff !== undefined, "--confirm-off", SERVERS],
    [flags.restore !== undefined, "--restore", SERVERS],
    [flags.keyFile !== undefined, "--key-file", SERVERS],
    [flags.allowDowntime === true, "--allow-downtime", [...SERVERS, ...MANAGED]],
  ];
  return all.filter(([given]) => given).map(([, name, targets]) => ({ name, targets }));
}

/** `flag` with its `value` as a shell takes it, or nothing without one. */
function given(flag: string, value: string | undefined): string[] {
  if (value === undefined) return [];
  return [`${flag} ${/^[\w./~:,+=@-]+$/.test(value) ? value : `"${value}"`}`];
}

/** Flags a scripted run repeats with every command it is told to run next. */
function repeatedFlags(flags: RetargetFlags, environment: ChosenEnvironment): string[] {
  return [
    ...(environment.flag !== "" ? [environment.flag.trim()] : []),
    ...(flags.engine !== undefined ? [`--engine ${flags.engine}`] : []),
    // The new side's choices that later steps use (the stacks, the host plan, the Pages record).
    ...(flags.publicImage === true ? ["--public-image"] : []),
    ...(flags.passwordLogins !== undefined ? [`--password-logins ${flags.passwordLogins}`] : []),
    ...(flags.pagesVerification !== undefined
      ? [`--pages-verification ${flags.pagesVerification}`]
      : []),
    // A lost server's data comes back in a later run, which needs the key too.
    ...given("--key-file", flags.keyFile),
    ...(flags.yes === true ? ["--yes"] : []),
  ];
}

/**
 * What a move off a lost server was started with, for the command that starts it again: everything
 * but its target, `--server-lost`, `--option`, `--restore` and `--empty`, which the run says itself.
 */
function startFlags(flags: RetargetFlags): string[] {
  return [
    ...given("--answers", flags.answers),
    ...given("--host-key", flags.hostKey?.trim()),
    ...given("--password-logins", flags.passwordLogins),
    ...given("--portainer-address", flags.portainerAddress),
    ...given("--portainer-cert", flags.portainerCert),
    ...(flags.publicImage === true ? ["--public-image"] : []),
    ...(flags.keepBucket === true ? ["--keep-bucket"] : []),
    ...given("--engine", flags.engine),
    ...given("--confirm-off", flags.confirmOff?.trim()),
    ...given("--key-file", flags.keyFile),
    ...(flags.skipOtherAppsCheck === true ? ["--skip-other-apps-check"] : []),
    ...(flags.yes === true ? ["--yes"] : []),
  ];
}

/** The new bucket's key in a script, read from these variables (there is no flag for a key). */
const NEW_BUCKET_KEY = `${NEW_STORAGE_KEY_VARS.accessKeyId} and ${NEW_STORAGE_KEY_VARS.secretAccessKey}`;

/** Advice for an approval a non-interactive run refused (unless the error already says how). */
function scriptHint(ctx: CliContext, flags: RetargetFlags): (error: unknown) => string | undefined {
  return (error) => {
    if (ctx.isInteractive || !isUserFacingError(error) || error.code !== "APPROVAL_REFUSED") {
      return undefined;
    }
    if (`${error.message} ${error.hint ?? ""}`.includes("--confirm")) return undefined;
    const yes =
      flags.yes === true
        ? ""
        : "add --yes to approve storing the GitHub deploy secrets, pushing and opening the pull request; ";
    return `This run is not interactive: ${yes}each infrastructure plan needs --approve <hash>, the maintenance window --allow-downtime, and deletions --confirm <name> (the app's, or the bucket's for its deletion) with --approve <hash>. A bucket moving to the new provider takes its key from ${NEW_BUCKET_KEY}. A changed SSH host key needs an interactive terminal.`;
  };
}

/**
 * Stops before anything runs when a `--confirm` is no name a move's plans ask to be typed: the
 * app's, or a bucket's of the move (the one being left, or the new one).
 */
function checkConfirmNames(
  given: readonly string[],
  plan: DeployPlan,
  command: string,
  lost: boolean,
): void {
  const names = [
    plan.app.name,
    // What giving a lost server up asks to be typed.
    ...(lost ? [LOST_NAME] : []),
    ...(plan.storage?.objectStorage?.bucket !== undefined
      ? [plan.storage.objectStorage.bucket]
      : []),
    ...(plan.retarget?.from.objectStorage?.bucket !== undefined
      ? [plan.retarget.from.objectStorage.bucket]
      : []),
  ];
  const wrong = given.find((name) => !names.includes(name.trim()));
  if (wrong === undefined) return;
  throw new OpsCrewError(
    "APPROVAL_REFUSED",
    `--confirm ${wrong} does not match the app name or a bucket of the move, so nothing was changed.`,
    { hint: `Run \`${command} --confirm ${plan.app.name}\` with the app name.` },
  );
}

/** The plain refusal of a move to a hosting account (`--to hosting`, or the answers' target). */
function noMoveToHosting(): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "`opscrew retarget` doesn't move an app to a hosting account: a move runs the app on a server next to the old one and copies its data, and a hosting account has no server. Nothing was changed.",
    { hint: ON_HOSTING_INSTEAD.retarget },
  );
}

async function runCommand(
  ctx: CliContext,
  flags: RetargetFlags,
  environment: ChosenEnvironment,
): Promise<RetargetResult> {
  const problems = flagProblems(flags);
  if (problems.length > 0) {
    throw new OpsCrewError("INVALID_INPUT", problems.join(" "), {
      hint: "Run `opscrew retarget --help` to see how the flags fit together.",
    });
  }
  const certFingerprint = checkPortainerCert(flags.portainerCert);
  const identity = flags.keyFile === undefined ? undefined : await readKeyFile(ctx, flags.keyFile);
  const portainerAddress =
    flags.portainerAddress === undefined
      ? undefined
      : parsePortainerAddress(flags.portainerAddress);
  const approve = flags.approve?.trim() || undefined;
  const mode = flags.finish ? "finish" : flags.abort ? "abort" : "run";
  const deps0 = createPhaseDeps(ctx, {
    ai: false,
    app: environment.app,
    environment: environment.name,
  });
  // A bucket's key when this computer has none yet, and GitHub Pages' verification value.
  const services: RetargetServices = {
    ...(ctx.isInteractive
      ? {
          askStorageKey: createStorageKeyPrompt(promptsOf(ctx), ctx.stdout),
          askEncryptedKey: encryptedKeyPrompt(promptsOf(ctx)),
          askPagesVerification: pagesVerificationPrompt(promptsOf(ctx), {
            what: "the move",
            rerun: "opscrew retarget",
          }),
        }
      : {}),
    ...servicesOf(ctx).retarget,
  };
  const plan = await readArtifact("plan", deps0.paths.files.plan);
  requireServer(plan, "`opscrew retarget`", ON_HOSTING_INSTEAD.retarget);
  const command = `opscrew retarget${environment.flag}${mode === "run" ? "" : ` --${mode}`}`;
  refusePlanOnlyWithApprove(flags.planOnly, approve, command);
  const lost = flags.serverLost !== undefined || plan.retarget?.lost !== undefined;
  checkConfirmNames(flags.confirm ?? [], plan, command, lost);
  // The names given with --confirm, and those typed at the prompts as they come.
  const typed = [...(flags.confirm ?? [])];
  const common = {
    ...(approve !== undefined ? { approvePlanHash: approve } : {}),
    ...(flags.engine !== undefined ? { engine: flags.engine } : {}),
    ...(flags.serverLost !== undefined ? { serverLost: flags.serverLost.trim() } : {}),
    ...(flags.confirmOff !== undefined ? { confirmOff: flags.confirmOff.trim() } : {}),
    services,
  };
  const prompts = promptsOf(ctx);

  if (mode === "run") {
    const deps = createPhaseDeps(ctx, {
      app: environment.app,
      environment: environment.name,
      ai: false,
      approveHashes: approve === undefined ? [] : [approve],
      ...(flags.planOnly === true ? { planOnly: true } : {}),
      ...(flags.yes === true ? { assumeYes: true } : {}),
      wrapApprovals: (base, clock) => {
        const handler = new RetargetApprovalHandler(base, {
          interactive: ctx.isInteractive,
          ...(approve !== undefined ? { approve } : {}),
          typed: () => typed,
          print: ctx.stdout,
          clock,
        });
        // The new server's repair when its first boot failed: the app's name, typed or --confirm.
        const given = { names: typed, hashes: approve === undefined ? [] : [approve] };
        const repair = withServerRepair(ctx, given, handler, clock);
        const gone = lost ? withServerLost(ctx, given, repair, clock) : repair;
        return withAllowDowntime(ctx, flags.allowDowntime, gone, clock);
      },
    });
    const option = flags.option?.trim() || undefined;
    // The new side's answers and the data's questions only when a move starts.
    const starting = plan.retarget === undefined;
    const requirements = starting
      ? await readEnvironmentRequirements(deps0.paths).catch(() => undefined)
      : undefined;
    const budget =
      ctx.isInteractive && option === undefined ? requirements?.budgetMonthly : undefined;
    const to = flags.to ?? requirements?.provider;
    if (to === "hosting") throw noMoveToHosting();
    const side = starting
      ? await newSideAnswers(ctx, deps0, {
          to,
          plan,
          flags: {
            ...(flags.answers !== undefined ? { answers: flags.answers } : {}),
            ...(portainerAddress !== undefined ? { portainerAddress } : {}),
            ...(certFingerprint !== undefined ? { portainerCert: certFingerprint } : {}),
          },
        })
      : {};
    const hostKey = flags.hostKey?.trim();
    return runRetarget(deps, {
      ...common,
      // A recorded move warns that only its start uses the Portainer host's address.
      ...(portainerAddress !== undefined ? { portainerAddress } : {}),
      ...side,
      ...(flags.to !== undefined ? { to: flags.to } : {}),
      ...(option !== undefined ? { option } : {}),
      ...(hostKey !== undefined ? { hostKey } : {}),
      ...(flags.passwordLogins !== undefined ? { passwordLogins: flags.passwordLogins } : {}),
      ...(flags.publicImage === true ? { publicImage: true } : {}),
      ...(flags.keepBucket === true ? { keepBucket: true } : {}),
      ...(flags.pagesVerification !== undefined
        ? { pagesVerification: flags.pagesVerification }
        : {}),
      ...(flags.empty !== undefined ? { empty: flags.empty } : {}),
      ...(flags.serverLost !== undefined ? { startFlags: startFlags(flags) } : {}),
      ...(flags.restore !== undefined ? { restore: flags.restore.trim() } : {}),
      ...(identity !== undefined ? { identity } : {}),
      ...(flags.allowDowntime === true ? { allowDowntime: true } : {}),
      ...(flags.dnsSwitched === true ? { dnsSwitched: true } : {}),
      ...(flags.skipOtherAppsCheck === true ? { skipOtherAppsCheck: true } : {}),
      ...(ctx.isInteractive
        ? {
            ...(to !== undefined
              ? { chooseEmpty: chooseEmptyInTerminal(ctx, { provider: to }) }
              : {}),
            nameEmpty: async ({ owner, loses }) =>
              (await askTypedName(
                prompts,
                `OpsCrew has no copy of ${owner} to bring back. ${loses} Type ${owner} to start it empty (anything else cancels)`,
                owner,
              )) === owner,
            ...(option === undefined
              ? {
                  choose: (options) =>
                    chooseOption(options, {
                      prompts,
                      write: ctx.stdout,
                      ...(budget === undefined ? {} : { budget }),
                    }),
                }
              : {}),
            confirmStart: async (summary) => {
              const answer = await prompts.confirm({
                message: startQuestion(summary),
                initialValue: false,
              });
              return !prompts.isCancel(answer) && answer === true;
            },
          }
        : {}),
    });
  }

  // --finish and --abort delete a side: the app name, typed or given with --confirm.
  const name = plan.app.name;
  const scripted = typed.length > 0;
  // Finishing a move off a lost server deletes nothing, unless that server answers again. Giving one
  // up asks for a name of its own first, and each deletion after it still for the app's.
  const forgets = lost && (mode === "finish" || flags.serverLost !== undefined);
  if (!scripted && !ctx.isInteractive && flags.planOnly !== true && !forgets) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `${mode === "finish" ? "Finishing the move deletes the old side" : "Aborting the move deletes the new side"} (a server OpsCrew created, or the app and its data on your own server or in your Portainer), which needs the app name typed by a person, and this run is not interactive. Nothing was changed.`,
      {
        hint: `Run \`${command}\` in a terminal, or \`${command} --confirm ${name}\` in a script.`,
      },
    );
  }
  const deps = createPhaseDeps(ctx, {
    app: environment.app,
    environment: environment.name,
    ai: false,
    approveHashes: approve === undefined ? [] : [approve],
    ...(flags.planOnly === true ? { planOnly: true } : {}),
    ...(flags.yes === true ? { assumeYes: true } : {}),
    wrapApprovals: (base, clock) => {
      const handler = new RetargetApprovalHandler(base, {
        interactive: ctx.isInteractive,
        ...(approve !== undefined ? { approve } : {}),
        typed: () => typed,
        print: ctx.stdout,
        clock,
      });
      const given = { names: typed, hashes: approve === undefined ? [] : [approve] };
      return lost ? withServerLost(ctx, given, handler, clock) : handler;
    },
  });
  const confirm = async (preview: { name: string; confirmPrompt?: string }) => {
    if (flags.planOnly === true) {
      const details =
        preview.confirmPrompt ??
        `Type ${preview.name} to delete everything listed above (anything else cancels)`;
      ctx.stdout(`\n${details}\n`);
      ctx.report?.markPlanOnly();
      ctx.report?.recordApproval(
        {
          kind: "iac-apply",
          title: `${mode === "finish" ? "Finish" : "Abort"} move (${preview.name})`,
          details,
          allowDestroy: true,
          confirmPhrase: preview.name,
        },
        {
          approved: false,
          approver: "--plan-only flag",
          decidedAt: deps.clock.now().toISOString(),
          reason: "Stopped before applying (--plan-only).",
        },
      );
      return false;
    }
    if (scripted || !ctx.isInteractive) return typed.includes(preview.name);
    // A provider that cancels the old server instead of deleting it says so (`confirmPrompt`).
    const answer = await askTypedName(
      prompts,
      preview.confirmPrompt ??
        `Type ${preview.name} to delete everything listed above (anything else cancels)`,
      preview.name,
    );
    if (answer !== undefined) typed.push(answer);
    return answer === preview.name;
  };
  if (mode === "finish") {
    return finishRetarget(deps, {
      ...common,
      snapshot: flags.snapshot === undefined ? "auto" : flags.snapshot,
      confirm,
    });
  }
  return abortRetarget(deps, { ...common, confirm });
}

/**
 * What a `--plan-only` run of a move did change: `PLAN_ONLY_FILES_NOTE`'s files and, when it
 * started the move, the plan, which names the move before its first plan can be made.
 */
function planOnlyNote(flag: string): string {
  return `Any generated files these plans are made from are now in this checkout (\`git status\` shows what changed there). A move that this run started is recorded in opscrew/plan.yaml, and \`opscrew retarget${flag} --abort\` takes it back. Nothing else was changed.`;
}

/** The help's paragraph on how a move works, wrapped by {@link wrapHelp}. */
const HOW_A_MOVE_WORKS = [
  "OpsCrew prepares the new side next to the old one (a new server on a cloud provider, the app set up",
  "on your own server, or its stacks in your Portainer), deploys the app there with your deploy",
  "workflow, copies the app's data in a maintenance window (each data mount, unless you start it",
  "empty), switches DNS and keeps the old side (with its app stopped) until you finish the move.",
  "Your own server and your Portainer are never deleted: finishing removes only the app from them.",
  `The cloud providers' credentials (${CLOUD_CREDENTIALS}), PORTAINER_API_KEY for Portainer and`,
  "your GitHub access are needed for the sides involved. A bucket at the provider being left moves",
  "to the new provider's object storage (--keep-bucket leaves it). A move to AWS, Azure or Google Cloud uses",
  "their managed database, cache and containers, copies one PostgreSQL or MySQL database, and leaves the bucket",
  "where it is. An app on AWS moves to a server with its database, and with its files when the",
  "server's design has a bucket. A site moves between Cloudflare's",
  "hosting and GitHub Pages, with no maintenance window.",
].join(" ");

/** `text` wrapped at word boundaries into lines of at most 90 characters, each indented by two. */
function wrapHelp(text: string): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line !== "" && line.length + 1 + word.length > 90) {
      lines.push(`  ${line}`);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  return [...lines, `  ${line}`];
}

/**
 * `opscrew retarget`: moves a live deployment between any two server targets (FR-501, ADR 0027):
 * a cloud provider, the user's own server (`--to own`, its answers from `--answers` or asked) or
 * Portainer (`--to portainer`, likewise, plus its host's public address); the new side next to the
 * old one, the app deployed there, its data copied in a maintenance window (`--empty` or a question
 * per service starts it empty), DNS switched; `--finish` removes the old side, `--abort` (before
 * the switch) the new one, never the user's server or Portainer itself. Every
 * infrastructure plan is approved by its hash; scripts stop at each plan with the hash and the
 * command to continue. Exit codes: 0 done (switched, finished or aborted), 1 stopped on purpose (a
 * plan to approve, a flag to pass, a refusal), 2 error.
 */
export function register(program: Command, ctx: CliContext): void {
  const command = program
    .command("retarget")
    .description(
      "Move the live deployment to another cloud provider, your own server or your Portainer (a site: to the other site host), with its data, step by step",
    )
    .addOption(
      new Option(
        "--to <target>",
        "Where to move to: a cloud provider, AWS, Azure or Google Cloud (their managed services), your own server (own) or your existing Portainer; a site moves between cloudflare-workers and github-pages (default: the one in your answers)",
      )
        .choices([
          ...CLOUDS,
          "own",
          "portainer",
          ...ServerlessProviderSchema.options,
          // Offered only to say plainly that a move can't go there.
          "hosting",
          ...ManagedCloudProviderSchema.options,
        ])
        .conflicts(["finish", "abort"]),
    )
    .option("--option <id>", "Server option to move to without asking (ids are listed by the run)")
    .option(
      "--answers <file>",
      "Your own server's (server.*) or your Portainer's (portainer.*) answers from a YAML or JSON file, as `opscrew interview --answers` takes them, instead of asking; server.shares names the folder of another of your OpsCrew apps, to move beside it on its server",
    )
    .option("--portainer-cert <fingerprint>", PORTAINER_CERT_DESCRIPTION)
    .option(
      "--portainer-address <ipv4[,ipv6]>",
      "Your existing Portainer: the public address of its host, where its Caddy serves the app and the app's DNS records point (a terminal asks)",
    )
    .addOption(
      new Option(
        "--password-logins <choice>",
        "Your own server, when other users log in with a password and no SSH key: turn password logins off anyway, or keep them",
      ).choices(["off", "keep"]),
    )
    .option(
      "--public-image",
      "Your existing Portainer: the app's image on GitHub Container Registry is public, so Portainer pulls it without a registry entry (give it again on each run of the move)",
    )
    .option(
      "--empty <service>",
      "Start this service's data empty on the new side instead of copying it (app for the app's own files); repeat for each (a terminal asks)",
      collect,
    )
    .option(
      "--server-lost <name>",
      "The app's own server (app) is gone for good: set the app up on the new side without it. OpsCrew first asks whether it really is gone, and names what can't be brought back. When it dies during an ordinary move, give this with --finish after the switch, or with --abort before the data is copied. In a script, --approve with the printed hash and --confirm app approve it",
    )
    .option(
      "--confirm-off <name>",
      "With --server-lost: you know that the machine which answers at the old server's address (app) isn't your old server, for example because its provider gave the address to someone else. OpsCrew says when it needs this",
    )
    .option(
      "--restore <id>",
      "With --server-lost: bring the data back from this copy off the server (snapshots.offsite) instead of the newest complete one. Also for a move whose data isn't back yet, to take another copy",
    )
    .option(
      "--key-file <file>",
      "With --server-lost: your age key file, which opens the copies off the server. It stays on this computer; give it again on each run until the data is back",
    )
    .option(
      "--keep-bucket",
      "Leave the app's bucket at the cloud provider being left (it keeps billing there) instead of moving it to the new provider's object storage",
    )
    .option(
      "--pages-verification <value>",
      "A site moving to GitHub Pages: the value of GitHub's domain verification record, which GitHub shows in your account's Pages settings once you add the domain there (a terminal asks for it)",
    )
    .option(
      "--plan-only",
      "Show the move's next plan and its hash; writes the move's infrastructure files to this checkout. A run that starts a move also records it in opscrew/plan.yaml, which `opscrew retarget --abort` takes back; nothing else is changed",
    )
    .option(
      "--approve <hash>",
      "Apply exactly the saved plan with this hash (printed by the previous run) and continue",
    )
    .option(
      "--allow-downtime",
      "In a non-interactive run, allow the maintenance window that copies the app's data",
    )
    .option(
      "--dns-switched",
      "You changed the DNS records (or the address) to the new side yourself",
    )
    .addOption(engineOption())
    .addOption(
      new Option(
        "--finish",
        "After the switch, delete the old server, or remove the app from your own server or Portainer (asks for the app name)",
      ).conflicts("abort"),
    )
    .option(
      "--abort",
      "Before the switch, delete the new server (or remove the app from your own server or Portainer) and go back",
    )
    .option("--snapshot", "With --finish, take a snapshot of the old server first")
    .option("--no-snapshot", "With --finish, do not take a snapshot of the old server first")
    .option(
      "--confirm <name>",
      "The name a deletion asks to be typed, for scripts and CI: the app's, or the bucket's for its deletion; repeat for both (--confirm shop --confirm shop-uploads). The app's name also approves restarting the new server when its first boot failed, and installing it again with --approve and the install's hash",
      collect,
    )
    .option("--yes", YES_DESCRIPTION)
    .addOption(skipOtherAppsOption().conflicts(["finish", "abort"]));
  addHostKeyOption(addEnvOption(command))
    .addHelpText(
      "after",
      [
        "",
        "How a move works:",
        ...wrapHelp(HOW_A_MOVE_WORKS),
        "",
        "  opscrew retarget --to digitalocean   start the move, or continue it after a stop",
        "  opscrew retarget --to own            move to your own server (asks how to reach it),",
        "                                       or beside another of your OpsCrew apps on its server",
        "  opscrew retarget --to portainer      move into your Portainer (asks for it)",
        "  opscrew retarget --to aws            move to AWS: its database, cache and containers",
        "  opscrew retarget --to azure          move to Azure, likewise",
        "  opscrew retarget --to gcp            move to Google Cloud, likewise",
        "  opscrew retarget --to github-pages   move a site to GitHub Pages",
        "  opscrew retarget --to <place> --server-lost app",
        "                                       the old server is gone: go on without it, its data",
        "                                       back from a copy off the server (--key-file <file>)",
        "  opscrew retarget --finish            after the switch, remove the old side",
        "  opscrew retarget --abort             before the switch, undo the move (one to or from",
        "                                       AWS, Azure or Google Cloud, until --finish)",
        "",
        "In scripts each infrastructure plan stops with its hash: run the printed command with",
        "--approve <hash> to apply it. The maintenance window needs --allow-downtime, the GitHub",
        "steps --yes, and a plan that deletes needs --confirm <name> as the run says: the app's,",
        "or the bucket's for its deletion (--finish and --abort always need one). A move to your",
        "own server or Portainer takes their answers with --answers <file> (and --host-key,",
        "--portainer-cert and --portainer-address); --empty <service> starts that service's data",
        `empty. The new bucket's key comes from ${NEW_STORAGE_KEY_VARS.accessKeyId} and`,
        `${NEW_STORAGE_KEY_VARS.secretAccessKey}; a terminal asks for it.`,
        "`opscrew status` shows where a move stands.",
      ].join("\n"),
    )
    .action(async ({ to, ...rest }: Omit<RetargetFlags, "to"> & { to?: string }) => {
      if (to === "hosting") throw noMoveToHosting();
      const flags: RetargetFlags = {
        ...rest,
        ...(to === undefined ? {} : { to: to as NonNullable<RetargetFlags["to"]> }),
      };
      let environment: ChosenEnvironment = { app: undefined, name: "prod", flag: "" };
      const result = await runPhaseCommand(
        ctx,
        async () => {
          environment = await chooseEnvironment(ctx, flags, "retarget");
          return runApprovalPlanOnly(
            ctx,
            flags.planOnly,
            () => runCommand(ctx, flags, environment),
            planOnlyNote(environment.flag),
          );
        },
        scriptHint(ctx, flags),
      );
      if (result === undefined) return;
      if (result.pendingPlanHash !== undefined) {
        if (flags.planOnly === true) ctx.stdout(`\n${planOnlyNote(environment.flag)}\n`);
        ctx.stdout(`\nPlan hash (SHA-256): ${result.pendingPlanHash}\n`);
        const planned = [{ label: "retarget plan", hash: result.pendingPlanHash }];
        const approve = `opscrew retarget${environment.flag} --approve ${result.pendingPlanHash}`;
        ctx.report?.recordPlannedHashes(planned, approve);
        recordPlans(ctx, planned, approve);
      }
      const repeat = repeatedFlags(flags, environment);
      printNextSteps(ctx, [
        ...result.next,
        ...(!result.done && !ctx.isInteractive && repeat.length > 0
          ? [`Pass ${repeat.join(" ")} again with that command.`]
          : []),
      ]);
      if (!result.done && flags.planOnly !== true) throw new CliExit(REFUSED_EXIT_CODE);
    });
}
