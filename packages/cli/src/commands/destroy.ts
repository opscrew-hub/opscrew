import {
  type DestroyOptions,
  type DestroyPreview,
  type DestroyResult,
  destroyConfirmNames,
  destroyConfirmPrompt,
  type PhaseDeps,
  poolConfirmName,
  providerBucket,
  runDestroy,
  StoppedAfterPlanning,
  savedHostPlanPurpose,
  savedLocalPlanPurpose,
} from "@opscrew/agents";
import type { ApprovalDecision, ApprovalHandler, ApprovalRequest, Clock } from "@opscrew/contracts";
import { approvalDecision, OpsCrewError, systemClock } from "@opscrew/core";
import {
  type DeployPlan,
  isManagedCloudTarget,
  isServerlessProvider,
  readDeployedPlan,
} from "@opscrew/plan-schema";
import type { Command } from "commander";
import { askTypedName, checkConfirmName, hashListed } from "../approval";
import type { CliContext } from "../context";
import { createPhaseDeps, promptsOf, servicesOf } from "../deps";
import { collect, refusePlanOnlyWithApprove, runPhaseCommand } from "../ui/deploy";
import { addEnvOption, chooseEnvironment } from "../ui/environment";
import { confirmNameOf } from "../ui/hosting";
import { printNextSteps } from "../ui/output";
import {
  addHostKeyOption,
  checkApproveFlags,
  deployAgainStep,
  engineOption,
  skipOtherAppsOption,
} from "./provision";

/** The flags of `opscrew destroy`. */
export interface DestroyFlags {
  planOnly?: boolean;
  snapshot?: boolean;
  /**
   * Every `--confirm <name>`: the server name (the app's on the user's own server, in a Portainer,
   * on this computer or a site), then each extra cloud server's name at its provider, and
   * `<app>-<env>` for the servers on demand.
   */
  confirm?: string[];
  engine?: "tofu" | "terraform";
  /** Your own server: also reverse OpsCrew's host changes (a separate host plan and approval). */
  undoHost?: boolean;
  /** Also delete the app's data that stays otherwise (needs the typed app name). */
  deleteData?: boolean;
  hostKey?: string;
  /**
   * Repeated `--approve <hash>`: the undo host plan (`--undo-host`), the plan of the servers on
   * demand and the removal of the autoscaler's stack in Portainer, in a script.
   */
  approve?: string[];
  /** `--app <key>`: the repository's app. */
  app?: string;
  /** `--env <name>`: the app's environment. */
  env?: string;
  /** GitHub Pages: also delete GitHub's domain verification record. */
  deleteVerification?: boolean;
  /** `--skip-other-apps-check`: go on without the look for other apps on the server. */
  skipOtherAppsCheck?: boolean;
}

/** Where the undo host plan's own approval comes from (`--undo-host`). */
export interface UndoApproval {
  /** The purpose of the saved host plan with this hash (the undo plan is told apart by it). */
  purposeOf: (hash: string | undefined) => Promise<string | undefined>;
  /** `--confirm <app>` was given: a script, where only `--approve <hash>` can add the undo plan. */
  scripted: boolean;
  /** The `--approve` values. */
  hashes: readonly string[];
}

/**
 * What a script gave for the servers on demand, which go first (feature 100), or for the
 * autoscaler's stack on a Docker Swarm in Portainer (113).
 */
export interface PoolFlags {
  /** `<app>-<env>`, which their approvals ask for. */
  phrase: string;
  /** The `--confirm` values. */
  confirms: readonly string[];
}

/**
 * Approves this teardown's plans once the name was typed (or given with `--confirm`): the
 * infrastructure plans (lifting delete protection where the provider has it, then deleting) and,
 * on a server the user owns, the teardown host plan that asks for exactly that name; in the user's
 * Portainer, the stack teardown plan (a `stack-apply` with `allowDestroy` that asks for exactly
 * that name; a `stack-apply` without them is never covered); on GitHub Pages, the Pages plan that
 * removes the site (a `pages-apply` with `allowDestroy` that asks for exactly that name,
 * likewise); on every target, the Cloudflare plan that removes the app's hostnames from OpsCrew's
 * shared rules (a `cloudflare-apply` with `allowDestroy` that asks for exactly that name,
 * likewise). A `--confirm` run also approves
 * removing the GitHub deploy secrets (no prompts at all). `--yes` does not exist here.
 *
 * The undo host plan of `--undo-host` deletes the deploy user OpsCrew created (and its home), so
 * it asks for the app's name as well (`allowDestroy`), but always as its own approval: the name
 * typed for the teardown never covers it. In a terminal the base handler asks for the name again;
 * in a script it is approved only with `--confirm <app>` together with `--approve <its hash>`.
 * A preview environment's removal from a server it shares (a saved setup plan that only removes the
 * previews, `previews-removal`) is covered as the teardown is. A `host-apply` whose saved plan is not
 * known to be either (any other purpose, or the lookup failed) is never covered by the typed name
 * and goes to `base`, like everything else.
 *
 * The servers on demand, and the autoscaler's stack on a Docker Swarm in Portainer, have an approval
 * of their own, by `<app>-<env>`, which the name typed for the teardown never covers either: in a
 * script `--confirm <app>-<env>` together with `--approve <hash>`.
 * Exported for tests.
 */
export class TypedConfirmationHandler implements ApprovalHandler {
  constructor(
    private readonly base: ApprovalHandler,
    private readonly name: string,
    private readonly typed: () => string | undefined,
    private readonly approveSecrets: boolean,
    private readonly print: (text: string) => void,
    private readonly what: string,
    private readonly undo: UndoApproval,
    private readonly clock: Clock = systemClock,
    private readonly pool?: PoolFlags,
  ) {}

  /**
   * `purpose`: of the saved host plan a `host-apply` names. Only the teardown host plan is covered
   * by the typed name; any other or unknown purpose goes to the base handler (fail closed).
   */
  private covers(request: ApprovalRequest, purpose: string | undefined): boolean {
    if (request.kind === "iac-apply") {
      return request.confirmPhrase === undefined || request.confirmPhrase === this.name;
    }
    if (request.kind === "host-apply") {
      // The teardown, or a preview environment's removal from a server it shares.
      return (
        (purpose === "teardown" || purpose === "previews-removal") &&
        request.confirmPhrase === this.name
      );
    }
    if (
      request.kind === "stack-apply" ||
      request.kind === "cloudflare-apply" ||
      request.kind === "pages-apply" ||
      request.kind === "hosting-apply" ||
      request.kind === "k8s-apply"
    ) {
      // The user's Portainer's teardown, this app's hostnames leaving OpsCrew's shared Cloudflare
      // rules, the GitHub Pages site's removal and the app's removal from a hosting account (its
      // hostname typed): only a plan that deletes (allowDestroy) and asks for the name.
      return request.allowDestroy === true && request.confirmPhrase === this.name;
    }
    return this.approveSecrets && request.kind === "github-secrets";
  }

  /** The undo host plan's approval: `--confirm <app>` with `--approve <hash>`, or the base handler. */
  private async undoDecision(request: ApprovalRequest): Promise<ApprovalDecision> {
    if (!this.undo.scripted) return this.base.request(request);
    const decide = (approved: boolean, extra: Pick<ApprovalDecision, "confirmation" | "reason">) =>
      approvalDecision(this.clock, "--confirm and --approve flags", approved, extra);
    const listed = hashListed(this.undo.hashes, request.planHash);
    if (request.confirmPhrase === this.name && this.typed() === this.name && listed) {
      this.print(`  ✓ ${request.title} (confirmed with --confirm ${this.name} and --approve)\n`);
      return decide(true, { confirmation: this.name });
    }
    return decide(false, {
      reason: `it deletes the deploy user OpsCrew created and its home directory, so a script approves it only with --confirm ${this.name} together with --approve ${request.planHash ?? "<hash>"} (the hash of this undo plan)`,
    });
  }

  /** The servers on demand and the autoscaler's stack: both flags in a script, or the base handler. */
  private async poolDecision(request: ApprovalRequest, pool: PoolFlags): Promise<ApprovalDecision> {
    if (!this.undo.scripted) return this.base.request(request);
    const flags = `--confirm ${pool.phrase}`;
    const approved =
      pool.confirms.includes(pool.phrase) && hashListed(this.undo.hashes, request.planHash);
    if (approved) this.print(`  ✓ ${request.title} (confirmed with ${flags} and --approve)\n`);
    return approvalDecision(
      this.clock,
      "--confirm and --approve flags",
      approved,
      approved
        ? { confirmation: pool.phrase }
        : {
            reason: `a script approves it only with ${flags} together with --approve ${request.planHash ?? "<hash>"}`,
          },
    );
  }

  async request(request: ApprovalRequest): Promise<ApprovalDecision> {
    if (
      this.pool !== undefined &&
      request.allowDestroy === true &&
      request.confirmPhrase === this.pool.phrase &&
      (request.kind === "iac-apply" ||
        request.kind === "host-apply" ||
        request.kind === "stack-apply")
    ) {
      return this.poolDecision(request, this.pool);
    }
    let purpose: string | undefined;
    if (request.kind === "host-apply") {
      purpose = await this.undo.purposeOf(request.planHash).catch(() => undefined);
      if (purpose === "undo") return this.undoDecision(request);
    }
    if (this.covers(request, purpose) && this.typed() === this.name) {
      this.print(`  ✓ ${request.title} (confirmed with ${this.what})\n`);
      return approvalDecision(
        this.clock,
        `typed ${this.what.replace(/^the /, "").replace("'s", "")}`,
        true,
        request.confirmPhrase !== undefined ? { confirmation: this.name } : {},
      );
    }
    return this.base.request(request);
  }
}

/**
 * `opscrew destroy`: shows what the teardown deletes, has the user type the server name before
 * anything changes, takes a snapshot when data lives only on the server, lifts delete protection
 * (on providers that have it) and applies the destroy plan (each plan approved by hash), then removes the GitHub deploy
 * secrets after its own approval (FR-301). Non-interactive runs need `--confirm <server name>`.
 * Each extra server OpsCrew created (feature 018) needs its own name typed after it, or one more
 * `--confirm <app>-<server>` in a script.
 * On a server the user owns (FR-912) it removes only the app (Cloudflare resources and a teardown
 * host plan; the app's data only with `--delete-data`) after the app's name is typed, never the
 * server, and `--undo-host` adds the undo host plan as its own approval: it deletes the deploy user
 * OpsCrew created, so the app's name is typed again (`--confirm <app>` with `--approve <hash>` in
 * scripts). In the user's Portainer (FR-1014) it removes only what OpsCrew created there (its
 * stacks, registry entry and repository access) and on Cloudflare, after the app's name is typed;
 * the stack teardown plan is approved with that name, the app's data volumes only with
 * `--delete-data`. On this computer (the localhost target) it removes the app's containers,
 * networks and folders after the app's name is typed (the local teardown plan, approved by its
 * hash), its data volumes only with `--delete-data`. A site on Cloudflare's hosting or GitHub
 * Pages (FR-1608) is removed after the app's name is typed, each plan approved with that name;
 * GitHub's domain verification record goes only with `--delete-verification`. `--env` picks the
 * environment. Exit codes: 0 torn down, 1 refused or not confirmed, 2 error.
 */
export function register(program: Command, ctx: CliContext): void {
  const command = program
    .command("destroy")
    .description(
      "Delete the deployment's infrastructure, or remove the app from your own server, your Portainer, this computer, Cloudflare's hosting, GitHub Pages or your hosting account (asks for the name)",
    )
    .option(
      "--plan-only",
      "Show what would be deleted and its required --confirm names without changing anything",
    )
    .option("--snapshot", "Take a snapshot of the server first")
    .option("--no-snapshot", "Do not take a snapshot of the server first")
    .option(
      "--confirm <name>",
      "The server name (on your own server, in your Portainer, on this computer, Cloudflare's hosting or GitHub Pages, the app's name; on a hosting account, the app's hostname), to run without prompts (for scripts and CI); with extra servers OpsCrew created, give it again for each one's name (<app>-<server>), and with servers on demand, or the autoscaler's stack on a Docker Swarm in your Portainer, for <app>-<env>",
      collect,
    )
    .option(
      "--delete-verification",
      "GitHub Pages: also delete GitHub's domain verification record (kept by default, so the domain stays verified for your account)",
    )
    .addOption(engineOption())
    .option(
      "--undo-host",
      "Your own server: also reverse OpsCrew's changes to it (deploy user, SSH and firewall settings, automatic updates), as a separate plan you approve",
    )
    .option(
      "--delete-data",
      "Also delete the app's data: its Docker volumes and /srv/data on your own server, in your Portainer or on this computer, its databases' volumes in your Kubernetes cluster, its bucket at a provider with its files, and its storage on AWS, Azure or Google Cloud, which stays otherwise; asks for the name",
    )
    .option(
      "--approve <hash>",
      "In a script, a plan's hash that an earlier run or --plan-only printed: with --undo-host and --confirm <app>, the undo host plan's; with --confirm <app>-<env>, that of the servers on demand or of the autoscaler's stack in your Portainer (give it once per plan)",
      collect,
    );
  addEnvOption(command);
  addHostKeyOption(command)
    .addOption(skipOtherAppsOption())
    .action((flags: DestroyFlags) => runDestroyCommand(ctx, flags));
}

/**
 * The question asked before the user types the name: what the user's Portainer loses (the stack
 * teardown's changes, already listed above in full) and the prompt for the name.
 */
export function confirmMessage(preview: DestroyPreview): string {
  const prompt = preview.confirmPrompt ?? destroyConfirmPrompt(preview.name, preview.provider);
  const changes = preview.stackChanges ?? [];
  if (preview.provider !== "portainer" || changes.length === 0) return prompt;
  return `Removes from your Portainer: ${changes.join("; ")}.\n${prompt}`;
}

/**
 * Runs `opscrew destroy` with `flags` (exported for tests, which pass a fake `destroy`): checks
 * the flags against the plan's target, has the name typed (or takes `--confirm`), builds the
 * typed-name approval handler and prints what was removed and the next steps.
 */
export async function runDestroyCommand(
  ctx: CliContext,
  flags: DestroyFlags,
  destroy: (deps: PhaseDeps, options: DestroyOptions) => Promise<DestroyResult> = runDestroy,
): Promise<void> {
  // The deployment's name, typed or given; each extra server's name is checked on its own.
  let typed: string | undefined;
  // An extra server whose name a script did not give.
  let unconfirmed: string | undefined;
  let provider: DeployPlan["target"]["provider"] | undefined;
  let flag = "";
  const scriptHint = () =>
    unconfirmed === undefined
      ? undefined
      : `In a script, add --confirm ${unconfirmed}: each server OpsCrew created is deleted only with its own name.`;
  let planOnlyStopped = false;
  const teardown = async (): Promise<DestroyResult | undefined> => {
    const hashes = checkApproveFlags("destroy", flags);
    refusePlanOnlyWithApprove(flags.planOnly, hashes, "opscrew destroy");
    const hostKey = flags.hostKey?.trim();
    const environment = await chooseEnvironment(ctx, flags, "destroy");
    flag = environment.flag;
    const deps0 = createPhaseDeps(ctx, {
      ai: false,
      app: environment.app,
      environment: environment.name,
    });
    const { plan } = await readDeployedPlan(deps0.paths.files.plan);
    // A hosting account's removal is confirmed with the app's hostname.
    const name = confirmNameOf(plan);
    provider = plan.target.provider;
    const own = provider === "own";
    const portainer = provider === "portainer";
    const local = provider === "localhost";
    const site = isServerlessProvider(provider);
    const hosting = provider === "hosting";
    const kubernetes = provider === "kubernetes";
    const app = own || portainer || local || site || hosting || kubernetes;
    const what = hosting ? "the app's hostname" : app ? "the app's name" : "the server name";
    const confirms = (flags.confirm ?? []).map((value) => value.trim());
    const scripted = confirms.length > 0;
    const again = `opscrew destroy${flag}`;
    // Each extra server OpsCrew created is deleted only with its own name at its provider, and
    // any storage server's volume with `<app>-<server>-volume` beside it.
    const extras = destroyConfirmNames(plan).slice(1);
    // The servers on demand (100): their `--confirm`. With `--approve` the pool may be known only to
    // `app`, when another computer made it.
    const pool = await poolConfirmName(deps0, plan);
    const poolPhrase = `${plan.app.name}-${plan.environment?.name ?? "prod"}`;
    const poolName = pool !== undefined || hashes.length > 0 ? poolPhrase : undefined;
    const confirmFlags = [name, ...extras].map((value) => ` --confirm ${value}`).join("");
    // On the user's own Docker Swarm each plan asks for its own name, and only in a terminal.
    const ownSwarm = plan.target.provider === "own" && plan.target.swarm === true;
    const howTo = ownSwarm
      ? `To remove the app from your Docker Swarm, run \`${again}\` in a terminal: it asks for each plan with the name to type.`
      : `To ${own ? "remove the app from your server" : portainer ? "remove the app from your Portainer" : local ? "remove the app from this computer" : site ? "remove the site" : hosting ? "remove the app from your hosting account" : kubernetes ? "remove the app from your Kubernetes cluster" : "delete the deployment"}, run \`${again}${confirmFlags}\`.${pool === undefined ? "" : ` Its servers on demand go first, with an approval of their own: \`${again} --plan-only\` prints its hash, and a script adds \`--approve <hash> --confirm ${pool}\`.`}`;
    // A value that names no server stops; so does a script without the deployment's own name.
    checkConfirmName(
      confirms.find((value) => value !== name && value !== poolName && !extras.includes(value)),
      name,
      extras.length === 0 ? what : `${what} or an extra server's name (${extras.join(", ")})`,
      howTo,
    );
    if (scripted && !confirms.includes(name)) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `Add --confirm ${name}: the deployment is deleted only with its own name, as each extra server is with its own. Nothing was changed.`,
        { hint: howTo },
      );
    }
    if (flags.deleteVerification === true && provider !== "github-pages") {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "--delete-verification applies only to a site on GitHub Pages, whose domain GitHub verifies with a DNS record.",
        { hint: `Run \`${again}\` without it.` },
      );
    }
    if (
      site &&
      (flags.undoHost === true || flags.deleteData === true || flags.snapshot !== undefined)
    ) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `--undo-host, --delete-data and --snapshot do not apply to a site on ${provider === "github-pages" ? "GitHub Pages" : "Cloudflare's hosting"}: OpsCrew changed nothing on a machine of yours to undo, and keeps no data of the app's there to delete or snapshot.`,
        {
          hint: `Run \`${again}\` without them${provider === "github-pages" ? " (add --delete-verification to delete GitHub's domain verification record too)" : ""}.`,
        },
      );
    }
    if (hosting && flags.undoHost === true) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "--undo-host applies only to a server you already own; OpsCrew changes nothing on a hosting account but what it made there, which the removal takes away.",
        { hint: `Run \`${again}\` without it.` },
      );
    }
    if (kubernetes && (flags.undoHost === true || flags.snapshot !== undefined)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "--undo-host and --snapshot do not apply to a Kubernetes cluster: OpsCrew deletes only what it made in the namespace, and leaves the Namespace and its own login there.",
        {
          hint: `Run \`${again}\` without them (add --delete-data to delete the data of the app's databases in the cluster too). \`opscrew snapshot${flag}\` copies that data first.`,
        },
      );
    }
    if ((portainer || local) && flags.undoHost === true) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        portainer
          ? "--undo-host applies only to a server you already own; OpsCrew never changes the host your Portainer runs on, so there is nothing to undo there."
          : "--undo-host applies only to a server you already own; on this computer OpsCrew changes nothing outside its own folders and Docker objects, which the removal takes away.",
        { hint: `Run \`${again}\` without it (add --delete-data to delete the app's data).` },
      );
    }
    // On a server OpsCrew created, --delete-data deletes only the app's bucket at a provider.
    const bucket = providerBucket(plan) !== undefined;
    // On AWS, Azure and Google Cloud, only the app's files stay without it.
    const managed = isManagedCloudTarget(plan.target);
    if (!app && (flags.undoHost === true || (flags.deleteData === true && !bucket && !managed))) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        managed
          ? "--undo-host applies only to a server you already own; OpsCrew deletes what it made for the app in your cloud account."
          : bucket
            ? "--undo-host applies only to a server you already own; this deployment's server was created by OpsCrew and is deleted with its data."
            : "--undo-host and --delete-data apply only to a server you already own, your Portainer, this computer, AWS, Azure, Google Cloud or an app with a bucket at a provider; this deployment's server was created by OpsCrew and is deleted with its data.",
        { hint: `Run \`${again}\` without ${managed ? "it" : "them"}.` },
      );
    }
    if (!scripted && !ctx.isInteractive && flags.planOnly !== true) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `${app ? "Removing the app" : "Deleting the deployment"} needs ${what} typed by a person, and this run is not interactive. Nothing was changed.`,
        {
          hint: `Run \`${again}\` in a terminal, or \`${again}${confirmFlags}\` in a script.`,
        },
      );
    }
    if (scripted) typed = name;
    // The typed name covers only a saved teardown plan: on this computer the local plan's, else
    // the host plan's of the user's own server.
    const purposeOf = (hash: string | undefined) =>
      local ? savedLocalPlanPurpose(deps0.paths, hash) : savedHostPlanPurpose(deps0.paths, hash);
    const deps = createPhaseDeps(ctx, {
      ai: false,
      app: environment.app,
      environment: environment.name,
      approveHashes: hashes,
      ...(flags.planOnly === true ? { planOnly: true } : {}),
      wrapApprovals: (base, clock) =>
        new TypedConfirmationHandler(
          base,
          name,
          () => typed,
          scripted,
          ctx.stdout,
          what,
          { purposeOf, scripted, hashes },
          clock,
          { phrase: poolPhrase, confirms },
        ),
    });
    // `--approve` can grant only the undo host plan and the servers on demand here (with
    // `--confirm`), and the deletion of an unused controller token, never the rest.
    const services = servicesOf(ctx).destroy;
    try {
      return await destroy(deps, {
        // default: a snapshot when data lives only on the server (database, backups on)
        snapshot: flags.snapshot === undefined ? "auto" : flags.snapshot,
        ...(flags.engine === undefined ? {} : { engine: flags.engine }),
        ...(services === undefined ? {} : { services }),
        ...(flags.undoHost === true ? { undoHost: true } : {}),
        ...(flags.deleteData === true ? { deleteData: true } : {}),
        ...(flags.deleteVerification === true ? { deleteVerification: true } : {}),
        ...(flags.skipOtherAppsCheck === true ? { skipOtherAppsCheck: true } : {}),
        ...(hostKey === undefined ? {} : { hostKey }),
        ...(flags.planOnly === true ? { planOnly: true } : {}),
        confirm: async (preview) => {
          if (flags.planOnly === true) {
            const details = confirmMessage(preview);
            ctx.stdout(`\n${details}\n`);
            ctx.report?.markPlanOnly();
            ctx.report?.recordApproval(
              {
                kind:
                  preview.provider === "own"
                    ? "host-apply"
                    : preview.provider === "portainer"
                      ? "stack-apply"
                      : preview.provider === "github-pages"
                        ? "pages-apply"
                        : preview.provider === "hosting"
                          ? "hosting-apply"
                          : preview.provider === "kubernetes"
                            ? "k8s-apply"
                            : "iac-apply",
                title: `Destroy ${preview.name}`,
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
            if (preview.pool === undefined) ctx.report?.addNextStep(howTo);
            else {
              ctx.stdout(`\n${preview.pool.script}\n`);
              ctx.report?.addNextStep(preview.pool.script);
            }
            planOnlyStopped = true;
            return false;
          }
          // An extra cloud server, asked after the deployment's name: its own name.
          const extra = preview.server !== undefined;
          if (scripted) {
            if (!extra || confirms.includes(preview.name)) return true;
            unconfirmed = preview.name;
            return false;
          }
          const answer = await askTypedName(promptsOf(ctx), confirmMessage(preview), preview.name);
          if (!extra) typed = answer;
          return answer === preview.name;
        },
      });
    } catch (error) {
      if (planOnlyStopped || error instanceof StoppedAfterPlanning) {
        ctx.report?.markPlanOnly();
        ctx.stdout("\nStopped after planning (--plan-only). Nothing was changed.\n");
        return undefined;
      }
      throw error;
    }
  };
  const result = await runPhaseCommand(ctx, teardown, scriptHint);
  if (result === undefined || flags.planOnly === true) return;
  if (provider === "portainer") {
    if (result.stackPlan !== undefined) {
      ctx.stdout(`\nApplied the stack teardown plan ${result.stackPlan} to your Portainer.\n`);
    }
    printNextSteps(ctx, [
      deployAgainStep(flag),
      "your Portainer, its other stacks and the host stay as they are; OpsCrew never backs up the host itself, so back up anything else you keep there yourself.",
    ]);
    return;
  }
  if (provider === "localhost") {
    ctx.stdout(`\nWhat remains:\n${result.remaining.map((item) => `  - ${item}`).join("\n")}\n`);
    printNextSteps(ctx, [deployAgainStep(flag)]);
    return;
  }
  if (provider === "kubernetes") {
    if (result.k8sPlan !== undefined) {
      ctx.stdout(`\nApplied Kubernetes teardown plan ${result.k8sPlan}.\n`);
    }
    if (result.remaining.length > 0) {
      ctx.stdout(`\nWhat remains:\n${result.remaining.map((item) => `  - ${item}`).join("\n")}\n`);
    }
    printNextSteps(ctx, [deployAgainStep(flag)]);
    return;
  }
  printNextSteps(ctx, [
    deployAgainStep(flag),
    ...(provider === "own"
      ? [
          "your server stays as it is otherwise; back up anything on it yourself (OpsCrew cannot take snapshots of your own server).",
        ]
      : []),
  ]);
}
