import {
  AGE_KEY_KINDS,
  appBucketName,
  applyCommand,
  approveLaterHint,
  asksSharedSecretsConsent,
  giveUpExtraServer,
  isRemovalLiftRequest,
  isSwarmAddonStack,
  knownRecipients,
  mailRecordWords,
  mailServerRest,
  moveInProgress,
  notCheckedText,
  type PhaseDeps,
  type ProvisionOptions,
  type ProvisionResult,
  pendingPlans,
  portainerImageOptions,
  REGISTRY_TOKEN_VAR,
  REPLACEABLE_TOKENS,
  REPOSITORY_TOKEN_VAR,
  type ReplaceableToken,
  type RunProvisionOptions,
  readHostKeys,
  readSavedPlanChanges,
  requireOfferedRuntime,
  requireSteamLogin,
  restText,
  runProvision,
  type SavedPlanKind,
  stackFollowsReason,
  stackPlanName,
  stringOutput,
  UPDATE_NODE,
} from "@opscrew/agents";
import type { ApprovalHandler, Clock } from "@opscrew/contracts";
import {
  ageKeyKind,
  agePostQuantumAvailable,
  approvalDecision,
  isActionsRun,
  isAgeRecipient,
  isPlanHash,
  listText,
  OpsCrewError,
  toPosixRelative,
  upperFirst,
} from "@opscrew/core";
import {
  type DeployPlan,
  isServerlessProvider,
  onGitHub,
  readArtifact,
  releasedByUser,
  ServerNameSchema,
} from "@opscrew/plan-schema";
import { type Command, InvalidArgumentError, Option } from "commander";
import {
  APPROVE_BY_HASH_KINDS,
  checkConfirmName,
  FlagConfirmation,
  formatRequest,
  namesFile,
  withAllowDowntime,
  withReplacedFiles,
  withServerLost,
  withServerRepair,
  withSharedSecretsConsent,
} from "../approval";
import type { CliContext } from "../context";
import { createPhaseDeps, promptsOf, servicesOf } from "../deps";
import {
  assumeYesHint,
  collect,
  keepMorePlans,
  PLAN_ONLY_FILES_NOTE,
  type PlannedHash,
  printMorePlans,
  printPlanHashes,
  runPhaseCommand,
  runPlanOnlyCommand,
} from "../ui/deploy";
import { encryptedKeyPrompt } from "../ui/encrypted-key-prompt";
import { createEnvBatchPrompt, createEnvPrompt } from "../ui/env-prompt";
import { addEnvOption, type ChosenEnvironment, chooseEnvironment } from "../ui/environment";
import { printNextSteps } from "../ui/output";
import { cancelled, type UiPrompts } from "../ui/prompts";
import { recoveryOptions, userPath } from "../ui/recovery";
import { createStorageKeyPrompt } from "../ui/storage-key-prompt";

/** Flags shared by `provision` and `dns`. */
export interface InfraFlags {
  cancelPostgresRebuild?: boolean;
  planOnly?: boolean;
  /** Every `--approve <hash>` (repeatable: on a server the user owns, one per plan). */
  approve?: string[];
  engine?: "tofu" | "terraform";
  /** False with `--no-push` (`dns` has no such flag, so it stays undefined there). */
  push?: boolean;
  yes?: boolean;
  /** `--host-key`: the fingerprints of the user's own servers (`readHostKeys`), for first contact. */
  hostKey?: string;
  /** `--password-logins off|keep` (`provision` only): the choice a server with password users needs. */
  passwordLogins?: "off" | "keep";
  /**
   * Every `--confirm <name>` (`provision` only), for a plan that removes something: the app's
   * name, and each extra server it deletes by its name at the provider (`<app>-<server>`); with
   * `--finish-move`, the moved service's name.
   */
  confirm?: string[];
  /** `--public-image` (`provision` only): the user's Portainer or cluster pulls a public image, with no credential. */
  publicImage?: boolean;
  /** `--private-image` (`provision` only): switch a remembered public image back to private. */
  privateImage?: boolean;
  /** `--replace-token repository|registry` (`provision` only, repeatable): send a rotated token again. */
  replaceToken?: ReplaceableToken[];
  /** `--key-out <path>` (`provision` only): the file the recovery copy's first age key goes to. */
  keyOut?: string;
  /** Every `--recipient <age1…>` (`provision` only): the age public keys the first copy is encrypted to. */
  recipient?: string[];
  /** `--pages-verification <value>` (`provision` only): GitHub's domain verification value. */
  pagesVerification?: string;
  /** `--allow-downtime` (`provision` only): a script approves a move's maintenance window. */
  allowDowntime?: boolean;
  /** `--finish-move` (`provision` only): delete a moved service's old copy, and nothing else. */
  finishMove?: boolean;
  /** `--server-lost <name>` (`provision` only): another server of the app is gone for good. */
  serverLost?: string;
  /** `--confirm-off <name>`: a machine at that server's address isn't it. */
  confirmOff?: string;
  /** `--skip-other-apps-check`: go on without the look for other apps on the server. */
  skipOtherAppsCheck?: boolean;
  /** `--rotate-storage-key`: replace the saved object-storage key instead of reusing it. */
  rotateStorageKey?: boolean;
  /** `--image <repo@sha256:64hex>` (Kubernetes targets): pinned image digest to deploy. */
  image?: string;
  /** `--app <key>`: the repository's app. */
  app?: string;
  /** `--env <name>`: the app's environment. */
  env?: string;
}

/**
 * GitHub Pages: the question for the value of GitHub's domain verification record, which GitHub
 * shows only on its settings `page` once the domain is added there. It is public in DNS, so the
 * answer is shown as typed. `cancel` names what a cancel stops and the command to run again.
 */
export function pagesVerificationPrompt(
  prompts: UiPrompts,
  cancel = { what: "provisioning", rerun: "opscrew provision" },
): NonNullable<ProvisionOptions["services"]>["askPagesVerification"] {
  return async ({ domain, page }) => {
    const answer = await prompts.text({
      message: `GitHub's verification value for ${domain}: on ${page}, click "Add a domain", enter ${domain} and paste the value of the TXT record GitHub shows (leave Verify for later)`,
    });
    if (prompts.isCancel(answer)) throw cancelled(cancel.what, cancel.rerun);
    return answer;
  };
}

/**
 * The scheduled check's webhook address, asked with hidden input (it is a secret); cancelling
 * leaves it unset, which provision says.
 */
export function checkWebhookPrompt(
  prompts: UiPrompts,
): NonNullable<ProvisionOptions["services"]>["askCheckWebhook"] {
  return async ({ prompt }) => {
    const answer = await prompts.password({ message: prompt });
    return prompts.isCancel(answer) ? undefined : answer;
  };
}

/** Commander parser of the repeatable `--replace-token repository|registry`. */
function collectToken(value: string, previous: ReplaceableToken[] | undefined): ReplaceableToken[] {
  const token = value.trim().toLowerCase();
  if (!(REPLACEABLE_TOKENS as readonly string[]).includes(token)) {
    throw new InvalidArgumentError(
      `Allowed choices are ${REPLACEABLE_TOKENS.join(", ")} (the repository token ${REPOSITORY_TOKEN_VAR} or the registry token ${REGISTRY_TOKEN_VAR}).`,
    );
  }
  const all = [...(previous ?? []), token as ReplaceableToken];
  return [...new Set(all)];
}

/**
 * `--public-image` (true) or `--private-image` (false), absent when neither was given so the
 * remembered choice applies. Both together are refused.
 */
function imageChoice(flags: Pick<InfraFlags, "publicImage" | "privateImage">): boolean | undefined {
  if (flags.publicImage === true && flags.privateImage === true) {
    throw new OpsCrewError("INVALID_INPUT", "Use either --public-image or --private-image.", {
      hint: "--public-image says the app's image on GitHub Container Registry is public (your Portainer or cluster pulls it without a credential); --private-image switches back to one that can only read it.",
    });
  }
  if (flags.publicImage === true) return true;
  return flags.privateImage === true ? false : undefined;
}

/**
 * The `--recipient` values, trimmed and without repeats, checked before anything runs: each an
 * age public key, at most two keys with `--key-out`'s new key (the main key and its backup), all
 * of one kind (078 FR-7807): the new key is of core's default kind. A value is never echoed, so a
 * private key pasted by mistake stays unprinted.
 */
function checkRecipients(flags: Pick<InfraFlags, "recipient" | "keyOut">): string[] {
  const recipients = [...new Set((flags.recipient ?? []).map((value) => value.trim()))];
  if (!recipients.every(isAgeRecipient)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "--recipient expects an age public key: one line that starts with age1.",
      {
        hint: "Pass the public half of your age key, which `age-keygen -y <key file>` prints, never the key itself (AGE-SECRET-KEY-PQ-1… or AGE-SECRET-KEY-1…).",
      },
    );
  }
  if (recipients.length + (flags.keyOut === undefined ? 0 : 1) > 2) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The recovery copy is encrypted to at most two age keys: your main key and a backup key.",
      { hint: "Give --recipient once or twice, or --key-out <path> with one --recipient." },
    );
  }
  const kinds = new Set(recipients.map(ageKeyKind));
  if (kinds.size > 1) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The two --recipient keys are a post-quantum age key and a legacy one. A copy sealed to both is only as strong as the legacy key, so OpsCrew changed nothing.",
      {
        hint: `Give two keys of one kind, both post-quantum (${AGE_KEY_KINDS["post-quantum"].form}) or both legacy (${AGE_KEY_KINDS.legacy.form}), or one --recipient.`,
      },
    );
  }
  const newKind = agePostQuantumAvailable() ? "post-quantum" : "legacy";
  const [backupKind] = kinds;
  if (flags.keyOut !== undefined && backupKind !== undefined && backupKind !== newKind) {
    const { name, form } = AGE_KEY_KINDS[newKind];
    const update = newKind === "legacy" ? ` ${UPDATE_NODE}` : "";
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--key-out makes ${name} age key and the --recipient backup key is ${AGE_KEY_KINDS[backupKind].name} one. A copy sealed to both is only as strong as the legacy key, so OpsCrew changed nothing.`,
      { hint: `Give ${name} backup key (${form}) with --recipient, or none.${update}` },
    );
  }
  return recipients;
}

/**
 * The recovery copy's first keys for `opscrew provision` ({@link recoveryOptions}), with the
 * `--recipient` keys: the first is the main key and a second the backup key; with `--key-out` the
 * new key is the main one and the recipient its backup. A terminal still offers a backup key when
 * none was given.
 */
function provisionRecovery(
  ctx: CliContext,
  keyOut: string | undefined,
  recipients: readonly string[],
): Pick<ProvisionOptions, "recovery"> {
  const [main, backup] = keyOut === undefined ? recipients : [undefined, recipients[0]];
  const base = recoveryOptions(ctx, keyOut, main);
  if (recipients.length === 0) return base;
  return {
    recovery: {
      ...base.recovery,
      given: recipients,
      ...(main === undefined ? {} : { recipient: async () => main }),
      ...(backup === undefined ? {} : { backup: async () => backup }),
    },
  };
}

/** Help text of `--yes` for the commands that write files, secrets and pull requests. */
export const YES_DESCRIPTION =
  "In a non-interactive run, approve writing the generated files, storing GitHub secrets, pushing and the pull request (infrastructure, host and hosting plans still need --approve <hash>)";

/** Help text of `--approve <hash>`, which may be given once per plan. */
export const APPROVE_DESCRIPTION =
  "Apply exactly the plan with this hash (from an earlier --plan-only run); give it once per plan (the Cloudflare plan of OpsCrew's shared rules and the infrastructure plan; on your own server also the host plan; in your Portainer also the stack plan; on GitHub Pages also the Pages plan and the plan of GitHub's verification record; on a hosting account its hosting plans A and B; with a runner machine also its host plan)";

/** Adds `--plan-only` and the repeatable `--approve <hash>` to `command`. */
export function addPlanApproveOptions(command: Command): Command {
  return command
    .option(
      "--plan-only",
      "Plan, run the policy checks and print the plan hash; writes the generated files to this checkout and changes nothing else",
    )
    .option("--approve <hash>", APPROVE_DESCRIPTION, collect);
}

/** `--engine tofu|terraform`, the infrastructure engine to use instead of the plan's. */
export function engineOption(): Option {
  return new Option(
    "--engine <name>",
    "Infrastructure engine to use instead of the plan's",
  ).choices(["tofu", "terraform"]);
}

/**
 * The next step once the deployment is gone (the plan and the repository files stay); `flag` is
 * the environment's ` --env <name>` ({@link ChosenEnvironment}).
 */
export function deployAgainStep(flag: string): string {
  return `run \`opscrew provision${flag}\` to deploy again (the plan and the repository files are kept).`;
}

/** The next step once the deploy run has finished, or with nothing to wait for: check the site. */
function verifyStep(flag: string, runbook: string, deploys: boolean): string {
  const check = `run \`opscrew verify${flag}\` to check the live site and write ${runbook}.`;
  return deploys ? `when the deploy run in GitHub Actions has finished, ${check}` : check;
}

/**
 * The next steps of an app its user releases, which no merge deploys (feature 123); `merges` while a pull
 * request with its files waits.
 */
export function releaseSteps(flag: string, runbook: string, merges: boolean): string[] {
  return [
    `${merges ? "merge the pull request, which deploys nothing, update this checkout (`git pull`) and " : ""}run \`opscrew release${flag}\` to put a commit live.`,
    verifyStep(flag, runbook, false),
  ];
}

/** The next step for a server: check its hardening (`report` is the environment's report). */
export function secureServerStep(flag: string, report: string): string {
  return `run \`opscrew secure${flag}\` to check the server's hardening and write ${report}.`;
}

/** The next step for a site on Cloudflare's hosting or GitHub Pages: check its headers. */
export function secureSiteStep(flag: string, report: string): string {
  return `run \`opscrew secure${flag}\` to check the site's security headers and write ${report}.`;
}

/** What `--skip-other-apps-check` does; it never approves a plan or a typed name. */
const SKIP_OTHER_APPS_CHECK_WORDS =
  "go on when OpsCrew can't look at the server for other apps, or when only their kept data is there";

/**
 * `--skip-other-apps-check`: a command that would break apps from other repositories on the
 * server OpsCrew created goes on when OpsCrew can't look there, or finds only their kept data. An
 * app that runs there is refused all the same. `scope` starts the help (for example "Beszel").
 */
export function skipOtherAppsOption(scope?: string): Option {
  return new Option(
    "--skip-other-apps-check",
    scope === undefined
      ? upperFirst(SKIP_OTHER_APPS_CHECK_WORDS)
      : `${scope}: ${SKIP_OTHER_APPS_CHECK_WORDS}`,
  );
}

/** ` --skip-other-apps-check` when it was given, for a printed command that runs it again. */
export function skipOtherAppsFlag(flags: { skipOtherAppsCheck?: boolean }): string {
  return flags.skipOtherAppsCheck === true ? " --skip-other-apps-check" : "";
}

/** Adds `--host-key <fingerprint>` (a server the user owns) to `command`. */
export function addHostKeyOption(command: Command): Command {
  return command.option(
    "--host-key <fingerprint>",
    "Your own server: trust this SSH host key fingerprint (SHA256:…) on the first connection, for scripts; check it on the server first. For extra servers of yours, a comma-separated list with <server>=SHA256:…. OPSCREW_HOST_KEY gives the same for every command of a job",
  );
}

/**
 * Checks `--approve` values (each a 64-character SHA-256 hash, not together with `--plan-only`)
 * and `--host-key` (its list of fingerprints, `readHostKeys`) before anything runs. `shows` is the command that
 * prints the plan's hash (default: `opscrew <command> --plan-only`). Returns the trimmed hashes.
 */
export function checkApproveFlags(
  command: string,
  flags: { planOnly?: boolean; approve?: string[]; hostKey?: string },
  shows = `opscrew ${command} --plan-only`,
): string[] {
  const hashes = (flags.approve ?? []).map((hash) => hash.trim());
  if (flags.planOnly === true && hashes.length > 0) {
    throw new OpsCrewError("INVALID_INPUT", "Use either --plan-only or --approve <hash>.", {
      hint: `Run \`opscrew ${command} --plan-only\` to see the plan and its hash, then \`opscrew ${command} --approve <hash>\` to apply it.`,
    });
  }
  if (hashes.some((hash) => !isPlanHash(hash))) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "--approve expects the 64-character SHA-256 plan hash that OpsCrew printed.",
      { hint: `Run \`${shows}\` to get the hash of the current plan.` },
    );
  }
  readHostKeys(flags.hostKey, undefined);
  return hashes;
}

/** What to do about a damaged saved host or stack plan in the terminal. */
export const DAMAGED_PLAN_HINT: Record<SavedPlanKind, string> = {
  host: "Run the command with --plan-only again to save a new host plan, then approve its hash.",
  stack:
    "Run `opscrew provision --plan-only` again to save a new stack plan, then approve its hash.",
};

/**
 * True when the saved host or stack plan `hash` changes something (so it needs its own approval);
 * false when no such plan was saved. A damaged one stops (see `readSavedPlanChanges`).
 */
export async function planChanges(
  deps: Pick<PhaseDeps, "paths">,
  kind: SavedPlanKind,
  hash: string,
): Promise<boolean> {
  return (await readSavedPlanChanges(deps.paths, kind, hash, DAMAGED_PLAN_HINT[kind])) === true;
}

/** True when `name` is the name at its provider of an extra server of the app `app`: `<app>-<server>`. */
function extraServerName(app: string, name: string): boolean {
  return (
    name.startsWith(`${app}-`) && ServerNameSchema.safeParse(name.slice(app.length + 1)).success
  );
}

/** `opscrew dns` for an environment on this computer, which has no DNS to set. */
function localhostHasNoDns(environment: ChosenEnvironment): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The ${environment.name} environment runs on this computer, which has no DNS: its https://<app>.localhost address needs no record, since this computer answers .localhost names itself. Nothing was changed.`,
    {
      hint: `Run \`opscrew provision${environment.flag}\` to run it on this computer; \`opscrew dns\` is for an environment on a server or in your Portainer.`,
    },
  );
}

/**
 * True for a `--confirm` value that is a repository's full name (`<workspace>/<repository>`), which
 * no app, server, bucket or DNS record name can be ({@link namesFile} comes first): it only answers the consent to store secrets
 * everyone who can push can read (`withSharedSecretsConsent`).
 */
const namesRepository = (value: string): boolean => value.includes("/");

/**
 * In a script's `--confirm` run that lifts, then only plans: approves the delete protection lift
 * (`isRemovalLiftRequest`, whose servers provision checked against `names` before planning it), the
 * only infrastructure change such a run applies; every other request goes to `base`.
 */
function removalLiftApproval(
  base: ApprovalHandler,
  names: readonly string[],
  print: (text: string) => void,
  clock: Clock,
): ApprovalHandler {
  const flags = names.map((name) => `--confirm ${name}`).join(" ");
  return {
    request: async (request) => {
      if (!isRemovalLiftRequest(request)) return base.request(request);
      print(formatRequest(request));
      print(`  ✓ ${request.title} (confirmed with ${flags})\n`);
      return approvalDecision(clock, "--confirm flags", true);
    },
  };
}

/**
 * Runs `provision` or `dns` from the command line: checks the flags, builds the phase deps (with
 * the `--approve <hash>` / `--yes` approval handler when no human is present and the terminal
 * prompt for production values when one is), runs the phase, maps errors to exit codes 1/2 and
 * prints the plan hashes or the next steps. On a server the user owns there are two plans (the
 * infrastructure and the host plan), each with its own hash and approval.
 *
 * In a script, `provision --confirm …` with neither `--plan-only` nor `--approve` lifts the delete
 * protection of the removed extra servers the names cover (`liftConfirmedBy`), then runs as
 * `--plan-only`: it plans their deletion and prints the `--approve <hash> … --confirm …` command.
 * With `--approve`, `--confirm <app>` also approves a new server's repair (`withServerRepair`): its
 * restart, and its install with that install's hash.
 */
export async function runInfraCommand(
  ctx: CliContext,
  command: "provision" | "dns",
  flags: InfraFlags,
  run: (deps: PhaseDeps, options: RunProvisionOptions) => Promise<ProvisionResult>,
): Promise<void> {
  const liftRun =
    command === "provision" &&
    !ctx.isInteractive &&
    flags.planOnly !== true &&
    (flags.confirm ?? []).some((value) => !namesRepository(value) && !namesFile(value.trim())) &&
    (flags.approve ?? []).length === 0;
  const planOnly = flags.planOnly === true || liftRun;
  // A wrong `--confirm` name is its own error, not a missing `--yes`.
  let wrongName = false;
  const yesHint = assumeYesHint(ctx, flags.yes, command);
  let flag = "";
  const outcome = await runPlanOnlyCommand(
    ctx,
    flags.planOnly === true ? { yes: flags.yes, stopsForYes: () => !wrongName } : undefined,
    async () => {
      const hashes = checkApproveFlags(command, flags);
      const recipients = checkRecipients(flags);
      const publicImage = imageChoice(flags);
      const hostKey = flags.hostKey?.trim();
      const all = (flags.confirm ?? []).map((value) => value.trim());
      const replaced = all.filter(namesFile);
      const given = all.filter((value) => !namesFile(value));
      const repositories = given.filter(namesRepository);
      const confirms = given.filter((value) => !namesRepository(value));
      const environment = await chooseEnvironment(ctx, flags, command);
      flag = environment.flag;
      const { paths } = createPhaseDeps(ctx, {
        ai: false,
        app: environment.app,
        environment: environment.name,
      });
      const planFile = paths.files.plan;
      if (command === "dns") {
        const plan = await readArtifact("plan", planFile).catch(() => undefined);
        if (plan?.target.provider === "localhost") throw localhostHasNoDns(environment);
      }
      // `--confirm` exists on `provision` only; without a plan the phase explains what to run.
      const planInfo =
        command === "provision"
          ? await readArtifact("plan", planFile)
              .then((plan) => ({
                app: plan.app.name,
                plan,
                env: plan.environment?.name ?? "prod",
                // A mail server's record that isn't OpsCrew's: `--confirm MX --confirm example.com`.
                records:
                  plan.mailServer === undefined ? undefined : mailRecordWords(plan.mailServer),
              }))
              .catch((error: unknown) => {
                if (confirms.length > 0) throw error;
                return undefined;
              })
          : undefined;
      const app = planInfo?.app;
      if (planInfo !== undefined) {
        // On a cloud, the bucket of the app that its design no longer has.
        const bucket =
          confirms.length === 0 ? undefined : await appBucketName(paths, planInfo.plan);
        const controllerPhrase = `${planInfo.app}-${planInfo.env}`;
        // The app's name, an extra server name (`<app>-<server>`), the controller standing-approval
        // phrase (`<app>-<env>`), or an add-on's stack on a Docker Swarm (`opscrew-<addon>`).
        // A repository's name answers only the consent for secrets, which other hosts don't ask.
        const names = asksSharedSecretsConsent(planInfo.plan)
          ? confirms
          : [...confirms, ...repositories];
        const wrong = names.find(
          (value) =>
            value !== planInfo.app &&
            value !== controllerPhrase &&
            value !== bucket &&
            !isSwarmAddonStack(planInfo.plan, value) &&
            planInfo.records?.has(value) !== true &&
            !extraServerName(planInfo.app, value),
        );
        wrongName = wrong !== undefined;
        checkConfirmName(
          wrong,
          planInfo.app,
          "the app's name",
          `To apply a plan that needs typed confirmation in a script, run \`opscrew ${command}${flag} --approve <hash> … --confirm ${planInfo.app}\` (or \`--confirm ${controllerPhrase}\` for a controller standing approval, or \`--confirm ${planInfo.app}-<server>\` for each extra server it deletes), as the --plan-only run prints.`,
        );
      }
      const deps = createPhaseDeps(ctx, {
        ai: false,
        app: environment.app,
        environment: environment.name,
        approveHashes: hashes,
        ...(flags.yes === true ? { assumeYes: true } : {}),
        wrapApprovals: (base, clock) => {
          const typedNames =
            app === undefined
              ? base
              : new FlagConfirmation(base, {
                  kinds: APPROVE_BY_HASH_KINDS,
                  what: "a plan that deletes or replaces resources",
                  names: confirms,
                  hashes,
                  interactive: ctx.isInteractive,
                  print: ctx.stdout,
                  clock,
                });
          const lift = liftRun
            ? removalLiftApproval(typedNames, confirms, ctx.stdout, clock)
            : typedNames;
          const repair = withServerRepair(ctx, { names: confirms, hashes }, lift, clock);
          const consent = withSharedSecretsConsent(ctx, repositories, repair, clock);
          const files = withReplacedFiles(ctx, replaced, consent, clock);
          return withAllowDowntime(ctx, flags.allowDowntime, files, clock);
        },
      });
      const result = await run(deps, {
        ...(flags.cancelPostgresRebuild ? { cancelPostgresRebuild: true } : {}),
        ...(planOnly ? { planOnly: true } : {}),
        ...(liftRun ? { liftConfirmedBy: confirms } : {}),
        ...(hashes.length === 0 ? {} : { approveHashes: hashes }),
        ...(flags.engine === undefined ? {} : { engine: flags.engine }),
        ...(flags.push === false ? { push: false } : {}),
        ...(hostKey === undefined ? {} : { hostKey }),
        ...(flags.passwordLogins === undefined ? {} : { passwordLogins: flags.passwordLogins }),
        ...portainerImageOptions(publicImage, flags.replaceToken),
        ...(command === "provision" ? provisionRecovery(ctx, flags.keyOut, recipients) : {}),
        ...(flags.pagesVerification === undefined
          ? {}
          : { pagesVerification: flags.pagesVerification }),
        ...(flags.skipOtherAppsCheck === true ? { skipOtherAppsCheck: true } : {}),
        ...(flags.rotateStorageKey === true ? { rotateStorageKey: true } : {}),
        ...(flags.image === undefined ? {} : { image: flags.image.trim() }),
        services: {
          ...(ctx.isInteractive
            ? {
                askEnv: createEnvPrompt(promptsOf(ctx), flag),
                askEnvBatch: createEnvBatchPrompt(promptsOf(ctx), flag, ctx.stdout),
                askCheckWebhook: checkWebhookPrompt(promptsOf(ctx)),
                askStorageKey: createStorageKeyPrompt(promptsOf(ctx), ctx.stdout),
                askEncryptedKey: encryptedKeyPrompt(promptsOf(ctx)),
                askPagesVerification: pagesVerificationPrompt(promptsOf(ctx)),
              }
            : {}),
          ...servicesOf(ctx).provision,
        },
      });
      const plan = await readArtifact("plan", deps.paths.files.plan).catch(() => undefined);
      const own = plan?.target.provider === "own";
      const portainer = plan?.target.provider === "portainer";
      const hosting = plan?.target.provider === "hosting";
      const kubernetes = plan?.target.provider === "kubernetes";
      // Cloudflare's hosting or GitHub Pages: no server.
      const site = plan !== undefined && isServerlessProvider(plan.target.provider);
      // Every plan that waits, from the list the MCP server reads too.
      const pending = planOnly
        ? await pendingPlans(deps.paths, plan, result, {
            ...DAMAGED_PLAN_HINT,
            local: `Run \`opscrew provision${flag} --plan-only\` again to save a new local plan, then approve its hash.`,
          })
        : [];
      const planned: PlannedHash[] = pending.map(({ label, hash }) => ({ label, hash }));
      // A database's promotion published while the app's zone moves: only its secrets have a hash.
      if (planOnly && result.promotion?.secretsHash !== undefined) {
        planned.push({
          label: "deploy secrets of the promoted database",
          hash: result.promotion.secretsHash,
        });
      }
      // The names a plan that deletes needs typed: the app's, and each extra server it deletes.
      const confirmNames = new Set(pending.flatMap(({ confirm }) => confirm));
      // Why the stack plan comes in a later run, when it does.
      const stackFollows =
        planOnly && portainer
          ? stackFollowsReason(
              result,
              pending.some(({ field }) => field === "planHash"),
            )
          : undefined;
      return {
        result,
        planned,
        own,
        portainer,
        hosting,
        kubernetes,
        site,
        plan,
        runbook: toPosixRelative(deps.paths.root, deps.paths.files.runbook),
        securityReport: toPosixRelative(deps.paths.root, deps.paths.files.securityReport),
        stackFollows,
        publicImage,
        recipients,
        typed: pending.filter(({ confirm }) => confirm.length > 0),
        confirmNames:
          command === "provision" && confirmNames.size > 0 ? [...confirmNames] : undefined,
        // No key for this app's recovery copy yet: the apply makes its first key. A run off GitHub
        // said what it needs, and one that seals its secrets needs nothing.
        keyWanted:
          planOnly &&
          !kubernetes &&
          !(
            isActionsRun(ctx.env) &&
            (ctx.report?.sealedSecrets !== undefined ||
              (plan !== undefined && !onGitHub(plan.cicd)))
          ) &&
          command === "provision" &&
          result.promotion === undefined &&
          flags.keyOut === undefined &&
          recipients.length === 0 &&
          (await knownRecipients(deps.paths)) === undefined,
        // `opscrew dns` has no --confirm: a deleting plan is approved in a terminal or by provision.
        dnsDeletes: confirmNames.size > 0 && command === "dns" ? plan?.app.name : undefined,
      };
    },
    (error) => (wrongName ? undefined : yesHint(error)),
  );
  // A --plan-only run in a script that stopped where it needs --yes, as it said.
  if (outcome === undefined) return;
  const result = outcome;

  const { outputs, applied } = result.result;
  if (result.result.postgresCancelled) {
    ctx.stdout(
      "The PostgreSQL upgrade was cancelled. The original database is live and deployments have resumed.\n",
    );
    return;
  }
  if (result.result.postgresActivated) {
    ctx.stdout(
      "The checked-in pgvector generation is live. OpsCrew retained the original cluster and both backups.\n",
    );
    return;
  }
  if (result.result.postgresReleaseStaged) {
    if (result.result.postgresCancellationStaged) {
      ctx.stdout(
        "The original PostgreSQL release files are staged. Merge them, then repeat provision --cancel-postgres-rebuild to resume deployments.\n",
      );
      return;
    }
    ctx.stdout(
      "The PostgreSQL release files are staged and deploys are paused. Merge the displayed files, then plan the production cutover.\n",
    );
    return;
  }
  if (result.result.postgresRebuildArchive !== undefined) {
    ctx.stdout(
      "The PostgreSQL restore rehearsal is complete. The source remains live. A fresh, write-fenced backup and separate approval are required for production cutover.\n",
    );
    return;
  }
  if (planOnly) keepMorePlans(ctx, result.result);
  // Only a database's promotion was published or shown, and the phase said what is left to do.
  const { promotion } = result.result;
  if (promotion !== undefined && (!planOnly || result.planned.length === 0)) {
    const { branch, base, pushed } = result.result;
    if (branch !== undefined && pushed === false) {
      printNextSteps(ctx, [
        `push ${branch} (\`git push -u origin ${branch}\`), open a pull request into ${base} and merge it, then run \`opscrew ${command}${flag}\` again to resume the deploys.`,
      ]);
    }
    return;
  }
  if (planOnly) {
    if (flags.planOnly === true) ctx.stdout(`\n${PLAN_ONLY_FILES_NOTE}\n`);
    if (result.planned.length > 0) {
      if (result.dnsDeletes !== undefined) {
        // `opscrew dns` has no --confirm, so no command of it applies this plan in a script.
        const hashes = result.planned.map((plan) => plan.hash).join(" ");
        ctx.stdout(`\n${approveLaterHint(`opscrew dns${flag}`, hashes, result.dnsDeletes)}\n`);
      } else {
        const names = result.confirmNames ?? [];
        const confirmFlags = names.map((name) => ` --confirm ${name}`).join("");
        const repository = result.result.confirmRepository;
        printPlanHashes(
          ctx,
          result.planned,
          `${applyCommand(
            `${command}${flag}`,
            result.planned.map((plan) => plan.hash),
            {
              ...(flags.engine === undefined ? {} : { engine: flags.engine }),
              ...(flags.hostKey === undefined ? {} : { hostKey: flags.hostKey.trim() }),
              ...(flags.passwordLogins === undefined
                ? {}
                : { passwordLogins: flags.passwordLogins }),
              // The stack plan's hash depends on these, so the approving run repeats them.
              ...(result.publicImage === undefined ? {} : { publicImage: result.publicImage }),
              ...(flags.replaceToken === undefined ? {} : { replaceTokens: flags.replaceToken }),
              ...(flags.push === false ? { push: false } : {}),
              ...(flags.yes === true ? { yes: true } : {}),
              ...(flags.keyOut === undefined ? {} : { keyOut: userPath(ctx, flags.keyOut) }),
            },
          )}${result.recipients.map((key) => ` --recipient ${key}`).join("")}${flags.image === undefined ? "" : ` --image ${flags.image.trim()}`}${skipOtherAppsFlag(flags)}${confirmFlags}${repository === undefined ? "" : ` --confirm ${repository}`}`,
        );
        if (result.keyWanted) {
          ctx.stdout(
            isActionsRun(ctx.env)
              ? "The first encrypted recovery copy of this app's secrets needs an age key: add --recipient <your age public key> to the command above.\n"
              : "The first encrypted recovery copy of this app's secrets needs an age key: in a script, add --recipient <your age public key>, or --key-out <file outside the repository> for a new key, to the command above (a terminal asks for them).\n",
          );
        }
        if (names.length > 0) {
          // The app's name, and each extra server it deletes by its name at the provider.
          const { typed } = result;
          const why = typed.every(({ deletes }) => deletes === true)
            ? "This plan deletes or replaces resources, so applying it"
            : `Approving the ${listText([...new Set(typed.map(({ label }) => label))])}`;
          ctx.stdout(
            `${why} also needs "${names.join(" ")}" typed: type it when the command asks in a terminal, or keep${confirmFlags} in the command above in a script.\n`,
          );
        }
        if (result.hosting) {
          ctx.stdout(
            `A hosting plan is approved only by its hash, never by --yes. In a script, add --yes to the command above for the rest (the release signing key and the agent's deploy key on GitHub, the files and the pull request). Hosting plan B (the app) is built from the agent's first report: when a run stops at it, run \`opscrew ${command}${flag} --approve <its hash> --yes\` with the hash it prints.\n`,
          );
        }
        if (result.stackFollows !== undefined) {
          const name = stackPlanName(result.plan);
          ctx.stdout(
            `The stack plan for your Portainer follows once ${result.stackFollows}. In a script that takes three runs: this one, the command above (it applies these plans and stops at the stack plan, printing its hash), then \`opscrew ${command}${flag} --approve <stack plan hash>${name === undefined ? "" : ` --confirm ${name}`}\`.\n`,
          );
        }
      }
      const unchecked = notCheckedText(result.result);
      if (unchecked !== undefined) ctx.stdout(`${unchecked}\n`);
      printMorePlans(ctx, result.result);
      return;
    }
    if (result.result.mailServer !== undefined) {
      const rest = mailServerRest(result.result.mailServer, `opscrew ${command}${flag}`);
      ctx.stdout(`\n${rest.text}\n`);
      return;
    }
    const rest = restText(
      result.result,
      `opscrew ${command}${flag}`,
      `\`opscrew secure${flag}\` and \`opscrew verify${flag}\``,
    );
    if (rest !== undefined) {
      ctx.stdout(`\n${rest}\n`);
      return;
    }
    if (result.plan?.target.provider === "localhost") {
      ctx.stdout("\nNothing to apply: the app on this computer already matches the local plan.\n");
      return;
    }
    if (result.kubernetes) {
      ctx.stdout("\nNothing to apply: your Kubernetes cluster already matches the plan.\n");
      return;
    }
    const matched = result.own
      ? "Cloudflare and your server already match the plans"
      : result.portainer
        ? "Cloudflare and your Portainer already match the plans"
        : result.hosting
          ? "your hosting account already matches the plans"
          : "the infrastructure already matches the plan";
    const remaining = result.portainer
      ? "the deploy branch, GitHub secrets and the pull request"
      : result.site
        ? "GitHub secrets and the pull request"
        : result.hosting
          ? "the certificate, the GitHub keys and the pull request"
          : "server readiness, GitHub secrets and the pull request";
    ctx.stdout(`\nNothing to apply: ${matched}.\n`);
    printNextSteps(ctx, [
      `run \`opscrew ${command}${flag}${flags.yes === true ? " --yes" : ""}\` to finish the remaining steps (${remaining}).`,
    ]);
    return;
  }

  // Nothing was committed (the files did not change, as the phase said): no deploy run follows
  // from this run, unless a pull request from earlier is still open. A branch whose push was
  // refused still needs it first.
  const { published, pushed, prUrl, branch, base } = result.result;
  const deploys = published !== false || prUrl !== undefined;
  // No pipeline deploys an app its user releases (feature 123).
  const released = result.plan !== undefined && releasedByUser(result.plan);
  const push =
    published === true && pushed === false && branch !== undefined
      ? [
          `push ${branch} (\`git push -u origin ${branch}\`) and open a pull request into ${base}${released ? "" : "; merging it deploys the app"}.`,
        ]
      : [];
  if (result.portainer) {
    printPortainerOutcome(ctx, result.result);
    printNextSteps(ctx, [...push, ...portainerNextSteps(result, deploys, flag)]);
    return;
  }
  if (result.plan?.target.provider === "localhost") {
    printNextSteps(ctx, [
      ...push,
      `run \`opscrew verify${flag}\` to check the app on this computer and write ${result.runbook}.`,
    ]);
    return;
  }

  const target = result.plan?.target;
  if (target?.provider === "own" && target.swarm === true) {
    // The run itself deploys to the user's Swarm; merging only builds the next image.
    const live = result.result.stackApplied === true;
    printNextSteps(ctx, [
      ...(push.length > 0
        ? [
            `push ${branch} (\`git push -u origin ${branch}\`) and open a pull request into ${base}; merging it builds the app's image.`,
          ]
        : []),
      live
        ? verifyStep(flag, result.runbook, false)
        : `once the image is built, run \`opscrew ${command}${flag}\` again on the updated ${base}: it deploys the app to your Swarm after you approve the plan.`,
    ]);
    return;
  }

  if (result.hosting) {
    printNextSteps(ctx, [
      ...push,
      verifyStep(flag, result.runbook, deploys),
      `run \`opscrew status${flag}\` to see the release your hosting account runs and the agent's last attempt.`,
    ]);
    return;
  }

  if (result.kubernetes) {
    if (result.result.k8sPlanHash !== undefined) {
      ctx.stdout(
        result.result.k8sApplied === true
          ? `\nApplied the Kubernetes plan ${result.result.k8sPlanHash} to your cluster.\n`
          : `\nYour Kubernetes cluster already matches the plan ${result.result.k8sPlanHash}; nothing changed.\n`,
      );
    }
    printNextSteps(ctx, [
      ...push,
      `run \`opscrew status${flag}\` to see whether the pods are ready and what the cluster says of them.`,
      `run \`opscrew drift${flag}\` to compare the cluster with the manifests in opscrew/; it changes nothing.`,
    ]);
    return;
  }

  // A server the user owns: its address stays in OpsCrew's local state and is not repeated here.
  const ipv4 = result.own ? undefined : stringOutput(outputs, "server_ipv4");
  if (ipv4 !== undefined) {
    ctx.stdout(`\n${applied ? "Created or updated" : "Using"} the server at ${ipv4}.\n`);
  }
  const snapshots = (data: string) =>
    `take snapshots of ${data} with \`opscrew snapshot${flag}\`, on a schedule with \`opscrew snapshot schedule on${flag}\` and an encrypted copy off the server with \`opscrew snapshot offsite on --to <provider>${flag}\``;
  const fresh = result.result.newServer === true;
  // A mail server is set up by this run itself: no deploy run follows it.
  if (result.result.mailServer !== undefined) {
    printNextSteps(ctx, [
      `run \`opscrew verify${flag}\` to check the mail server from outside and write ${result.runbook}.`,
      secureServerStep(flag, result.securityReport),
      `${snapshots("the mail and mailcow's settings")}.`,
      ...(fresh
        ? [`run \`opscrew benchmark${flag}\` if you want to know what the new server can do.`]
        : []),
    ]);
    return;
  }
  printNextSteps(ctx, [
    // First of all: nothing else is at work there yet, and a deploy would wait for its end.
    ...(fresh
      ? [
          `before ${released ? "your first release" : "you merge the first deploy"}, run \`opscrew benchmark${flag}\` if you want to know what the new server can do.`,
        ]
      : []),
    ...push,
    ...(released
      ? releaseSteps(flag, result.runbook, deploys)
      : [verifyStep(flag, result.runbook, deploys)]),
    result.site
      ? secureSiteStep(flag, result.securityReport)
      : secureServerStep(flag, result.securityReport),
    ...(result.own
      ? [`${snapshots("the app's data")}; backing up the server itself stays yours.`]
      : []),
  ]);
}

/**
 * `opscrew provision --finish-move`: deletes the old copy of the service a move switched to
 * another server (`runProvision` with `finishMove`), after the service's name is typed, or given
 * with `--confirm <service>` in a script, and nothing else.
 */
async function finishMoveCommand(ctx: CliContext, flags: InfraFlags): Promise<void> {
  await runPhaseCommand(ctx, async () => {
    const problems = [
      ...(flags.planOnly === true ? ["--plan-only"] : []),
      ...((flags.approve ?? []).length > 0 ? ["--approve"] : []),
      ...(flags.allowDowntime === true ? ["--allow-downtime"] : []),
    ];
    if (problems.length > 0) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `--finish-move only deletes a moved service's old copy, after you type the service's name, so it does not go with ${problems.join(" or ")}.`,
        {
          hint: "Run `opscrew provision --finish-move` in a terminal, or `opscrew provision --finish-move --confirm <service>` in a script.",
        },
      );
    }
    const { app, name, flag } = await chooseEnvironment(ctx, flags, "provision");
    const planFile = createPhaseDeps(ctx, { ai: false, app, environment: name }).paths.files.plan;
    // Without a move the phase says there is nothing to delete, before any approval.
    const service = (await readArtifact("plan", planFile)).move?.service;
    const confirms = (flags.confirm ?? []).map((value) => value.trim());
    const confirm = confirms.find((value) => value !== service) ?? confirms[0];
    if (service !== undefined) {
      checkConfirmName(
        confirm,
        service,
        "the moved service's name",
        `To delete its old copy in a script, run \`opscrew provision${flag} --finish-move --confirm ${service}\`.`,
      );
    }
    const deps = createPhaseDeps(ctx, {
      ai: false,
      app,
      environment: name,
      ...(service === undefined
        ? {}
        : {
            wrapApprovals: (base, clock) =>
              new FlagConfirmation(base, {
                kinds: ["remote-exec"],
                what: "deleting the moved service's old copy",
                names: confirms,
                hashes: [],
                interactive: ctx.isInteractive,
                print: ctx.stdout,
                clock,
              }),
          }),
    });
    const services = servicesOf(ctx).provision;
    await runProvision(deps, { finishMove: true, ...(services === undefined ? {} : { services }) });
  });
}

/**
 * `opscrew provision --server-lost <name>`: makes sure that another server of the app than its own
 * is gone, and forgets it once its name is typed, or given with `--approve <hash> --confirm <name>`
 * in a script (`giveUpExtraServer`). A terminal then goes on with the ordinary run, which takes the
 * server out of the deployment, unless a move is under way, which provision waits for.
 */
async function serverLostCommand(ctx: CliContext, flags: InfraFlags): Promise<void> {
  const { serverLost, confirmOff, approve: _hash, confirm: _name, ...ordinary } = flags;
  const name = serverLost?.trim() ?? "";
  let goesOn = false;
  let next = "opscrew provision";
  await runPhaseCommand(ctx, async () => {
    if (name === "") {
      throw new OpsCrewError("INVALID_INPUT", "--confirm-off goes only with --server-lost.", {
        hint: "Run `opscrew provision --server-lost <name> --confirm-off <name>` for a server that is gone for good, both times with its name.",
      });
    }
    if (flags.planOnly === true || flags.finishMove === true) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `--server-lost asks whether that server is gone and forgets it after you type its name; it plans nothing by itself, so it does not go with ${flags.planOnly === true ? "--plan-only" : "--finish-move"}.`,
        {
          hint: `Run \`opscrew provision --server-lost ${name}\` first, then the other command without it.`,
        },
      );
    }
    const hashes = checkApproveFlags("provision", flags);
    const environment = await chooseEnvironment(ctx, flags, "provision");
    next = `opscrew provision${environment.flag}`;
    const deps = createPhaseDeps(ctx, {
      ai: false,
      app: environment.app,
      environment: environment.name,
      approveHashes: hashes,
      wrapApprovals: (base, clock) =>
        withServerLost(
          ctx,
          { names: (flags.confirm ?? []).map((value) => value.trim()), hashes },
          base,
          clock,
        ),
    });
    const moves = (plan: DeployPlan) =>
      moveInProgress(plan) !== undefined || plan.cloudflareMove !== undefined;
    // What the run that follows in a terminal refuses, before the server is forgotten: no Steam login
    // (#636), and a language version the Buildpacks builder dropped.
    const before = await readArtifact("plan", deps.paths.files.plan);
    if (ctx.isInteractive && !moves(before)) {
      await requireSteamLogin(deps, before);
      requireOfferedRuntime(before, {
        command: `opscrew provision --server-lost ${name}`,
        flags: environment.flag,
      });
    }
    const { provision, retarget } = servicesOf(ctx);
    await giveUpExtraServer(deps, {
      name,
      ...(confirmOff === undefined ? {} : { confirmOff: confirmOff.trim() }),
      ...(flags.engine === undefined ? {} : { engine: flags.engine }),
      services: { ...provision, ...retarget },
    });
    const plan = await readArtifact("plan", deps.paths.files.plan);
    const moving = moves(plan);
    goesOn = ctx.isInteractive && !moving;
    if (goesOn) return;
    printNextSteps(ctx, [
      moving
        ? `go on with the move; after it, run \`${next}\` to take that server out of the deployment.`
        : `run \`${next}\` to take that server out of the deployment.`,
    ]);
  });
  // An error, or a refusal, has set the exit code.
  if (goesOn) await runInfraCommand(ctx, "provision", ordinary, runProvision);
}

/** What a run did in the user's Portainer: the stack plan's hash and whether it was applied. */
function printPortainerOutcome(ctx: CliContext, result: ProvisionResult): void {
  const lines: string[] = [];
  if (result.planHash !== undefined) {
    lines.push(
      result.applied
        ? `Applied the infrastructure plan ${result.planHash} (Cloudflare).`
        : `Cloudflare already matches the infrastructure plan ${result.planHash}.`,
    );
  }
  if (result.stackPlanHash !== undefined) {
    lines.push(
      result.stackApplied === true
        ? `Applied the stack plan ${result.stackPlanHash} to your Portainer.`
        : `Your Portainer already matches the stack plan ${result.stackPlanHash}; nothing in it changed.`,
    );
  }
  if (lines.length > 0) ctx.stdout(`\n${lines.join("\n")}\n`);
}

/**
 * The next steps after provisioning into the user's Portainer, by how visitors reach the app and
 * whether a deploy run follows (`deploys`), with the environment's `flag`, runbook and report.
 */
function portainerNextSteps(
  files: { plan: DeployPlan | undefined; runbook: string; securityReport: string },
  deploys: boolean,
  flag: string,
): string[] {
  const { plan, runbook } = files;
  const proxy = plan?.target.provider === "portainer" && plan.target.web.mode === "proxy";
  return [
    proxy
      ? `${deploys ? "when the deploy run in GitHub Actions has finished and" : "when"} your reverse proxy routes to the app, run \`opscrew verify${flag}\` (add \`--url <address>\` to check the address your proxy serves it on) to check the live site and write ${runbook}.`
      : verifyStep(flag, runbook, deploys),
    `run \`opscrew secure${flag}\` to check the app's stack and write ${files.securityReport} (the host, its firewall, SSH and Portainer's own security stay yours).`,
    `take snapshots of the app's data with \`opscrew snapshot${flag}\`, on a schedule with \`opscrew snapshot schedule on${flag}\` and an encrypted copy off the host with \`opscrew snapshot offsite on --to <provider>${flag}\`; backing up the Portainer host itself stays yours.`,
  ];
}

/**
 * `opscrew provision`: renders the deployment files, plans the infrastructure on the plan's
 * provider (and Cloudflare), runs the security policies and applies only after an approval bound to the plan
 * hash; then waits for the server, pins its host key, stores the GitHub deploy secrets and opens a
 * pull request (FR-213). On a server the user already owns it confirms and pins the host key
 * (`--host-key` in scripts), inspects the server and applies the host plan after its own approval
 * (one `--approve <hash>` per plan in scripts; `--yes` never approves either). In the user's
 * existing Portainer it shows the Cloudflare plan and the stack plan, each approved by its hash
 * (`--yes` never approves either); `--public-image`/`--private-image` and `--replace-token` change
 * what the stack plan sends. With servers of their own for some services (feature 018), each
 * server's host plan is approved by its own hash, a moving service's maintenance window by
 * `--allow-downtime` in scripts, and `--finish-move` deletes the moved service's old copy. Exit
 * codes: 0 done, 1 refused or a policy failed, 2 error.
 */
export function register(program: Command, ctx: CliContext): void {
  const command = program
    .command("provision")
    .description(
      "Plan and, after your approval, create the servers on your cloud, prepare your own server, or set up the app in your Portainer or on your hosting account",
    );
  addPlanApproveOptions(command);
  addEnvOption(command);
  addHostKeyOption(command)
    .addOption(
      new Option(
        "--password-logins <choice>",
        "Your own server, when other users log in with a password and no SSH key: turn password logins off anyway, or keep them",
      ).choices(["off", "keep"]),
    )
    .addOption(engineOption())
    .option(
      "--no-push",
      "Commit the generated files locally but do not push or open a pull request",
    )
    .option("--yes", YES_DESCRIPTION)
    .option(
      "--confirm <name>",
      "The app's name, to apply a plan that deletes or replaces resources without a prompt (for scripts; with --approve and that plan's hash); again for each extra server the plan deletes (<app>-<server>); for a plan that deletes the app's bucket on AWS or Google Cloud, the bucket's name instead; in a script without --approve, lifts the delete protection of the extra servers it names and only plans their deletion; with --approve, also approves restarting the app's new server when its first boot failed, or installing it again with --approve and the install's hash; with --finish-move, the moved service's name; on Bitbucket, <workspace>/<repository> alone agrees to store secrets everyone who can push can read; the path of a generated file you edited replaces it with OpsCrew's version, alone and again for each such file",
      collect,
    )
    .option(
      "--allow-downtime",
      "In a script: approve the maintenance window of a service moving to another of the app's servers (a terminal asks)",
    )
    .option(
      "--finish-move",
      "Once a moved service runs on its new server: delete its old copy and its data on the server it left (asks for the service's name), and nothing else",
    )
    .option(
      "--server-lost <name>",
      "Another server of the app than its own (servers in opscrew/plan.yaml) is gone for good: once it is out of the plan, make sure of that, forget it after you type its name, and go on without it. For the app's own server: `opscrew retarget --to <target> --server-lost app`",
    )
    .option(
      "--confirm-off <name>",
      "With --server-lost: you know that the machine which answers at that server's address isn't your server, or that the server is gone where OpsCrew can't tell. OpsCrew says when it needs this",
    )
    .option(
      "--cancel-postgres-rebuild",
      "Restore the staged PostgreSQL release files and resume deployments after their reviewed rollback commit",
    )
    .option(
      "--public-image",
      "Your existing Portainer or Kubernetes cluster: the app's image on GitHub Container Registry is public, so it is pulled without a credential (remembered)",
    )
    .option(
      "--private-image",
      "Your existing Portainer or Kubernetes cluster: switch a remembered public image back to private (pulled with a read-only token)",
    )
    .option(
      "--replace-token <which>",
      `Your existing Portainer: send a rotated token again, "repository" (${REPOSITORY_TOKEN_VAR}) or "registry" (${REGISTRY_TOKEN_VAR}); repeat for both`,
      collectToken,
    )
    .option(
      "--key-out <path>",
      "The first time OpsCrew makes the encrypted recovery copy of this app's secrets: write your new age key to this file, outside the repository (a terminal asks for it); the key is never printed",
    )
    .option(
      "--recipient <age1…>",
      "The first time OpsCrew makes the encrypted recovery copy of this app's secrets: encrypt it to this age public key of yours instead of a new key, so a script or CI writes no key file; give it again for a backup key, or with --key-out to add it as the new key's backup",
      collect,
    )
    .option(
      "--pages-verification <value>",
      "GitHub Pages: the value of GitHub's domain verification record, which GitHub shows in your account's Pages settings once you add the domain there (a terminal asks for it; it replaces a recorded one)",
    )
    .option(
      "--rotate-storage-key",
      "Replace the saved object-storage key (re-prompt in a terminal or read from OPSCREW_STORAGE_* / OPSCREW_OFFSITE_* environment variables)",
    )
    .option(
      "--image <repo@sha256:digest>",
      "Kubernetes targets: pinned container image digest (<registry>/<owner>/<repo>@sha256:<64-hex>) to deploy",
    )
    .addOption(skipOtherAppsOption())
    .action((flags: InfraFlags) =>
      flags.serverLost !== undefined || flags.confirmOff !== undefined
        ? serverLostCommand(ctx, flags)
        : flags.finishMove === true
          ? finishMoveCommand(ctx, flags)
          : runInfraCommand(ctx, "provision", flags, runProvision),
    );
}
