import type { McpServer } from "@modelcontextprotocol/server";
import {
  applyCommand,
  appRunsLine,
  BACKUPS_PLAN_SUFFIX,
  CHECK_MARK,
  describeChanges,
  describePlan,
  type FollowingPlan,
  findSavedPlan,
  followingPlans,
  isPostgresExtensionEnableRequest,
  isPostgresRehearsalRequest,
  laterTexts,
  loginsNeedSecrets,
  type MailServerOutcome,
  type MorePlansFields,
  mailReplaceLines,
  mailServerRest,
  notCheckedText,
  notCheckedTexts,
  OFFSITE_KEY_VARS,
  OWN_SERVER_BACKUPS_NOTE,
  type PendingPlan,
  type PlanField,
  PostgresRecoveryError,
  type ProvisionResult,
  type ProvisionServices,
  pendingPlans,
  portainerImageOptions,
  portainerNotes,
  previewDeploymentFiles,
  REPLACEABLE_TOKENS,
  type RunSecureOptions,
  type RunVerifyOptions,
  readSavedLocalPlan,
  readSavedPlanChanges,
  remakesLostServer,
  requireNoUnmigratedRuntimeSwitch,
  restText,
  runProvision,
  runSecure,
  runVerify,
  type SavedPlan,
  STACK_FOLLOWS,
  STORAGE_KEY_VARS,
  STORAGE_PLAN_SUFFIX,
  stackFollowsReason,
  stackPlanName,
  storageOrderPlanFile,
  stringOutput,
  summarizeChecks,
} from "@opscrew/agents";
import type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalRequest,
  CheckResult,
  Clock,
} from "@opscrew/contracts";
import {
  approvalDecision,
  exists,
  formatMoney,
  isPlanHash,
  isUserFacingError,
  OpsCrewError,
  type ProjectPaths,
  resolveProjectPaths,
  upperFirst,
} from "@opscrew/core";
import {
  backupsBucketOf,
  type DeployPlan,
  onOneServer,
  readArtifact,
  releasedByUser,
} from "@opscrew/plan-schema";
import { CLOUD_CREDENTIALS } from "@opscrew/providers";
import { DEEP_TOOL_NAME, type DeepToolResult } from "@opscrew/secops";
import { z } from "zod";
import type { ResolvedMcpDeps } from "../deps";
import { type CallExtra, registerDialogTool } from "./dialog-tool";
import {
  dialogHandler,
  type ElicitationApprovalHandler,
  REQUIRES_USER,
  requireDialogs,
} from "./elicitation";
import {
  appInput,
  appliedCloudflarePlan,
  environmentInput,
  IDEMPOTENT_WRITE,
  projectDirInput,
  runTool,
  skipOtherAppsCheckInput,
  skipOtherAppsFlag,
  type ToolCall,
  toolEnvironment,
} from "./shared";

/**
 * Test-only collaborators for the deploy tools. Production leaves them unset, so every phase uses
 * its real defaults (engine binary, provider APIs, SSH, DNS, TLS, TCP).
 */
export interface DeployToolOptions {
  /** Fakes for `runProvision` / `previewDeploymentFiles` (engine, cloud provider, GitHub, SSH, waits). */
  provisionServices?: ProvisionServices;
  /** Fakes for `runSecure` (remote shell, TCP probe). */
  secure?: Pick<
    RunSecureOptions,
    "remote" | "tcpConnect" | "probeTimeoutMs" | "portainer" | "docker"
  >;
  /** Fakes for `runVerify` (resolver, fetch, TLS, TCP, Cloudflare ranges). */
  verify?: RunVerifyOptions;
  /** Replaces `runProvision` (tests of the user's Portainer, whose flow `@opscrew/agents` tests). */
  runProvision?: typeof runProvision;
}

/**
 * Approval handler for `opscrew_plan`: the user's call of that tool (Claude Code asks for it every
 * time, see `anthropic/requiresUserInteraction`) approves writing the generated deployment files
 * into the repository, which git shows and can undo. Everything else is refused.
 */
class PlanToolApprovalHandler implements ApprovalHandler {
  constructor(private readonly clock: Clock) {}
  async request(request: ApprovalRequest): Promise<ApprovalDecision> {
    const approved = request.kind === "repo-write";
    return approvalDecision(
      this.clock,
      "user (opscrew_plan tool call)",
      approved,
      approved
        ? {}
        : {
            reason:
              "opscrew_plan only plans. Apply the plan with opscrew_apply or `opscrew provision --approve <hash>`.",
          },
    );
  }
}

const servicesOption = (options: DeployToolOptions) =>
  options.provisionServices !== undefined ? { services: options.provisionServices } : {};

/** Keep operator-only diagnostics out of both the text and the shared tool reporter. */
async function runDeployProvision(
  call: ToolCall,
  provision: typeof runProvision,
  phase: Parameters<typeof runProvision>[0],
  options: NonNullable<Parameters<typeof runProvision>[1]>,
) {
  let maintenance = typeof options.postgresRebuildHash === "string";
  try {
    const result = await provision(phase, {
      ...options,
      onPostgresRebuild: () => {
        maintenance = true;
      },
    });
    maintenance ||= result.postgresRebuildPlanHash !== undefined;
    return result;
  } catch (error) {
    if (!maintenance || error instanceof PostgresRecoveryError) throw error;
    if (isUserFacingError(error) && error.code === "APPROVAL_REFUSED")
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        "PostgreSQL maintenance was declined. Call opscrew_plan when you are ready.",
      );
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "PostgreSQL maintenance could not continue. Call opscrew_plan to check the current step and approval hash. The terminal provision command with --plan-only shows the detailed diagnostic.",
    );
  } finally {
    if (maintenance) call.reporter.messages.length = 0;
  }
}

/** Plan file details for the result (the engine's raw plan JSON is left out: it is large). */
function planData(saved: SavedPlan) {
  return {
    planHash: saved.planHash,
    engine: saved.engine,
    createdAt: saved.createdAt,
    changes: saved.changes,
    counts: saved.counts,
    hasDestroy: saved.hasDestroy,
    policy: saved.policy,
  };
}

/**
 * The plan of a bucket, for the user: the app's (the `storage` root, with its monthly price, its
 * source and date) or the off-server copies' (the `backups` root). Its changes, its policy results,
 * and where the user's own key for it comes from.
 */
function bucketPlanText(saved: SavedPlan, plan: DeployPlan, root: "storage" | "backups"): string {
  const storage = root === "storage" ? plan.storage?.objectStorage : undefined;
  // The backups root holds only a bucket OpsCrew plans: never the user's own bucket or machine.
  const bucket = root === "storage" ? storage?.bucket : backupsBucketOf(plan)?.bucket;
  const vars = root === "storage" ? STORAGE_KEY_VARS : OFFSITE_KEY_VARS;
  const failed = saved.policy.filter((result) => !result.passed);
  return [
    `Plan of ${root === "storage" ? "the app's bucket" : "the bucket of the off-server copies of the app's snapshots"}${bucket === undefined ? "" : ` ${bucket}`}${root === "storage" ? " (object storage)" : ""}, with its own hash ${saved.planHash}:`,
    ...describeChanges(saved.changes),
    ...(storage === undefined
      ? []
      : [
          `Cost: about ${formatMoney({ amount: storage.price.monthly, currency: storage.price.currency })} a month (from ${storage.price.source}, checked on ${storage.price.checkedOn}).`,
        ]),
    saved.policy.length === 0
      ? "Security policies: no automated policy check covers this plan's resources. Show the user each one above before they approve."
      : `Security policies: ${saved.policy.length - failed.length} passed, ${failed.length} failed.`,
    ...failed.map((result) => `  ✗ [${result.severity}] ${result.title}: ${result.message}`),
    `${root === "storage" ? "The app's key" : "The key"} for it is the user's own: \`opscrew provision\` in a terminal asks for it, or it comes from ${vars.accessKeyId} and ${vars.secretAccessKey}. Never ask for it in the chat.`,
  ].join("\n");
}

function checkLines(checks: readonly CheckResult[]): string[] {
  return checks.map(
    (c) =>
      `${CHECK_MARK[c.status]} [${c.severity}] ${c.title}: ${c.message}${c.status === "fail" && c.remediation ? ` Fix: ${c.remediation}` : ""}`,
  );
}

/** The deeper checks per tool: its version, the results that count, then its known noise apart. */
function deepLines(runs: readonly DeepToolResult[]): string[] {
  return runs.flatMap((run) => {
    const index = run.hardeningIndex === undefined ? "" : `, hardening index ${run.hardeningIndex}`;
    const noise = run.results.filter((result) => result.noise !== undefined);
    return [
      "",
      `Deeper check: ${DEEP_TOOL_NAME[run.tool]} ${run.version}${index}`,
      ...checkLines(run.results.filter((result) => result.noise === undefined)),
      ...noise.map((result) => `  known noise: ${result.title} (${result.noise})`),
    ];
  });
}

/** The CLI's `--password-logins off|keep` for a server the user owns. */
const PASSWORD_LOGINS_INPUT = z.enum(["off", "keep"]).optional();

/** The CLI's `--public-image` (true) and `--private-image` (false) for the user's Portainer. */
const PUBLIC_IMAGE_INPUT = z
  .boolean()
  .optional()
  .describe(
    "Portainer, only when the user says so: is the app's image public? Same for plan and apply.",
  );

/** The CLI's `--replace-token repository|registry` for the user's Portainer. */
const REPLACE_TOKENS_INPUT = z
  .array(z.enum(REPLACEABLE_TOKENS))
  .max(2)
  .optional()
  .describe("Portainer, after the user rotated a token: resend it. Same for plan and apply.");

/** The CLI's `--pages-verification <value>` for a site on GitHub Pages. */
const PAGES_VERIFICATION_INPUT = z
  .string()
  .optional()
  .describe("GitHub Pages, when asked: the user's verification value. Same for plan and apply.");

/** What to do about a missing or damaged saved plan through MCP. */
const PLAN_AGAIN =
  "Call opscrew_plan again, show the new plans to the user and apply their hashes.";

/** True when `hash` names the saved plan that orders object storage at a provider. */
async function isStorageOrder(paths: Pick<ProjectPaths, "files">, hash: string): Promise<boolean> {
  return exists(storageOrderPlanFile(paths, hash));
}

/** Whether this server's environment has the app's production values, so an apply stores them. */
function storesSecrets(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env.OPSCREW_APP_ENV_FILE ?? "").trim() !== "";
}

/** The stop when no saved `what` (`plan`, `host plan`, `stack plan`) has `hash`. */
function noSavedPlan(what: string, hash: string): OpsCrewError {
  return new OpsCrewError("PLAN_HASH_MISMATCH", `No saved ${what} has the hash ${hash}.`, {
    hint: PLAN_AGAIN,
  });
}

/** What to do about a damaged saved plan, whatever its kind. */
const PLAN_HINTS = { host: PLAN_AGAIN, stack: PLAN_AGAIN, local: PLAN_AGAIN };

/**
 * The inputs of opscrew_apply that take a plan's hash by its own name. Every other plan's hash goes
 * to `otherPlanHashes`, so a new kind of plan is asked for without a change here.
 */
const APPLY_INPUTS: Partial<Record<PlanField, string>> = {
  hostPlanHash: "hostPlanHash",
  stackPlanHash: "stackPlanHash",
  cloudflarePlanHash: "cloudflarePlanHash",
  storagePlanHash: "storagePlanHash",
  backupsPlanHash: "backupsPlanHash",
  pagesPlanHash: "pagesPlanHash",
  pagesVerificationPlanHash: "pagesVerificationPlanHash",
};

/** The plans whose hash opscrew_apply also takes as `planHash`, the first of them that waits. */
const PRIMARY_FIELDS: readonly PlanField[] = [
  "planHash",
  "hostPlanHash",
  "stackPlanHash",
  "localPlanHash",
];

/** The arguments of opscrew_apply that name every plan of `pending`. */
function applyArguments(pending: readonly PendingPlan[]): {
  args: string[];
  /** The hashes for `otherPlanHashes`. */
  others: string[];
} {
  const primary = PRIMARY_FIELDS.flatMap((field) =>
    pending.filter((plan) => plan.field === field),
  )[0];
  const named: string[] = [];
  const runners: string[] = [];
  const others: string[] = [];
  for (const plan of pending) {
    if (plan === primary) continue;
    const input = APPLY_INPUTS[plan.field];
    if (input !== undefined) named.push(`${input} ${plan.hash}`);
    else if (plan.field === "runnerHostPlanHashes") runners.push(plan.hash);
    else others.push(plan.hash);
  }
  // The host or stack plan follows the infrastructure's, then the rest in the order they apply.
  const beside = named.filter((arg) => /^(host|stack)PlanHash /.test(arg));
  return {
    args: [
      ...(primary === undefined ? [] : [`planHash ${primary.hash}`]),
      ...beside,
      ...named.filter((arg) => !beside.includes(arg)),
      ...(runners.length > 0 ? [`runnerHostPlanHashes ${JSON.stringify(runners)}`] : []),
      ...(others.length > 0 ? [`otherPlanHashes ${JSON.stringify(others)}`] : []),
    ],
    others,
  };
}

/**
 * The hashes of `pending` under the result's own names, as opscrew_plan returns them; of those,
 * `applicable` are the ones opscrew_apply takes.
 */
function plansData(
  pending: readonly PendingPlan[],
  applicable: readonly PendingPlan[] = pending,
): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const { field, hash } of pending) {
    if (!field.endsWith("Hashes")) data[field] = hash;
    else data[field] = [...((data[field] as string[] | undefined) ?? []), hash];
  }
  const { others } = applyArguments(applicable);
  return {
    ...data,
    ...(others.length > 0 ? { otherPlanHashes: others } : {}),
    plans: pending.map(({ hash, label }) => ({ hash, label })),
  };
}

/**
 * The text of each plan of `pending`: a saved infrastructure plan's own, or how OpsCrew described
 * it while planning (the first message of several lines that names its hash, else any that does).
 */
function planTexts(
  messages: readonly { message: string }[],
  pending: readonly PendingPlan[],
  plan: DeployPlan,
): string[] {
  // A server the user owns, their Portainer or their hosting account costs nothing more.
  const unpriced = ["own", "portainer", "hosting"].includes(plan.target.provider);
  const texts = pending.map(({ field, label, hash, saved }) => {
    if (saved !== undefined && field === "storagePlanHash") {
      return bucketPlanText(saved, plan, "storage");
    }
    if (saved !== undefined && field === "backupsPlanHash") {
      return bucketPlanText(saved, plan, "backups");
    }
    if (saved !== undefined) {
      const costUnchanged = unpriced || field !== "planHash";
      return describePlan(saved, plan, costUnchanged ? { costUnchanged } : {});
    }
    const named = messages.filter(({ message }) => message.includes(hash));
    const described = named.find(({ message }) => message.includes("\n")) ?? named[0];
    return described?.message ?? `${upperFirst(label)}, with the hash ${hash}.`;
  });
  return [...new Set(texts)];
}

/** `this plan`, `both plans` … for `count` plans. */
function plansWords(count: number): string {
  return (
    ["this plan", "both plans", "all three plans", "all four plans"][count - 1] ??
    `all ${count} plans`
  );
}

/** The names the user types for the plans whose hash isn't enough. */
function typedNamesLine(pending: readonly PendingPlan[]): string[] {
  const typed = pending.filter(({ confirm }) => confirm.length > 0);
  const phrases = [...new Set(typed.map(({ confirm }) => confirm.join(" ")))];
  if (phrases.length === 0) return [];
  if (typed.every(({ deletes }) => deletes === true)) {
    return [
      phrases.length === 1
        ? `This plan deletes or replaces resources; the user must type "${phrases[0]}" to approve it.`
        : `Some of these plans delete or replace resources; the user must type the name each dialog asks for (${phrases.map((phrase) => `"${phrase}"`).join(", ")}).`,
    ];
  }
  return typed.map(
    ({ label, hash, confirm, deletes }) =>
      `To approve the ${label} (${hash.slice(0, 12)}), the user must type "${confirm.join(" ")}"${deletes === true ? ", because it deletes or replaces something" : ""}.`,
  );
}

/** The terminal command that sets up a hosting account, and why it runs there. */
function hostingTerminal(flag: string): string {
  return `A hosting account is set up from the user's terminal: hosting plan B (the app) is built from the agent's first report once plan A (the agent) is applied, and each is shown and approved by its own hash there. Ask the user to run \`npx opscrew provision${flag}\` in the project directory.`;
}

/** `opscrew_apply` on a hosting account: {@link hostingTerminal}. */
function hostingInTerminal(flag: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "opscrew_apply doesn't set up a hosting account. Nothing was changed.",
    { hint: hostingTerminal(flag) },
  );
}

/** Where a Kubernetes target is provisioned: in the user's terminal under hash-bound `k8s-apply`. */
function kubernetesTerminal(flag: string): string {
  return `Kubernetes targets are provisioned from the user's terminal so OpsCrew can apply Server-Side Apply plans under hash-bound \`k8s-apply\` approval and keep Secrets in memory only. Ask the user to run \`npx opscrew provision${flag}\` in the project directory.`;
}

/** `opscrew_apply` on a Kubernetes target: {@link kubernetesTerminal}. */
function kubernetesInTerminal(flag: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "opscrew_apply does not apply Kubernetes plans directly. Nothing in the cluster was changed.",
    { hint: kubernetesTerminal(flag) },
  );
}

/** `opscrew_plan` on a Kubernetes target: returns the planned hashes and terminal apply command. */
function kubernetesPlanReply(
  messages: readonly { message: string }[],
  input: { pending: readonly PendingPlan[]; plan: DeployPlan; result: ProvisionResult },
  flag: string,
): { text: string; data: Record<string, unknown> } {
  const { pending, plan, result } = input;
  const hashes = pending.map(({ hash }) => hash);
  if (hashes.length === 0) {
    return {
      text: `Your Kubernetes cluster already matches the plan; nothing would change. ${kubernetesTerminal(flag)}`,
      data: { upToDate: true },
    };
  }
  const command = applyCommand(`provision${flag}`, hashes);
  const texts = planTexts(messages, pending, plan);
  const infra = pending.find(({ field }) => field === "planHash")?.saved;
  return {
    text: [
      ...texts.flatMap((text) => [text, ""]),
      `Nothing in the Kubernetes cluster was changed. Show ${hashes.length === 1 ? "this plan" : "these plans"} to the user. ${kubernetesTerminal(flag)} To apply these exact reviewed plans in a terminal: \`npx ${command}\`.`,
    ].join("\n"),
    data: {
      ...plansData(pending),
      ...(infra !== undefined ? planData(infra) : {}),
      ...morePlansData(result),
      applyCommand: command,
    },
  };
}

/**
 * The answer while only a database's promotion waits to be published (the app's zone moves to
 * another Cloudflare account): what provision said, then the terminal command, since it stores
 * deploy secrets, which no tool does.
 */
function promotionReply(
  messages: readonly { message: string }[],
  promotion: NonNullable<ProvisionResult["promotion"]>,
  flag: string,
): { text: string; data: Record<string, unknown> } {
  return {
    text: [
      ...messages.map(({ message }) => message),
      ...(promotion.resumed
        ? []
        : [
            `Show this to the user, then ask them to run \`npx opscrew provision${flag}\` in their terminal: it publishes the promotion's files, stores the deploy secrets after their approval, and resumes the deploys once the pull request is merged. No tool stores the secrets.`,
          ]),
    ].join("\n"),
    data: { promotion },
  };
}

/**
 * `opscrew_plan` on a hosting account: the DNS records' plan on Cloudflare and each hosting plan
 * that changes something, as OpsCrew described them with their
 * hashes, and the terminal command that approves them (`--yes` never approves a plan).
 */
function hostingPlanReply(
  messages: readonly { message: string }[],
  input: { pending: readonly PendingPlan[]; plan: DeployPlan; result: ProvisionResult },
  flag: string,
): { text: string; data: Record<string, unknown> } {
  const { pending, plan, result } = input;
  const hashes = pending.map(({ hash }) => hash);
  if (hashes.length === 0) {
    return {
      text: `The user's hosting account and its DNS records already match the plans; nothing would change. ${hostingTerminal(flag)} It finishes the remaining steps (the certificate, the GitHub keys and the pull request).`,
      data: { upToDate: true },
    };
  }
  const command = applyCommand(`provision${flag}`, hashes, { yes: true });
  const texts = planTexts(messages, pending, plan);
  const dns = pending.find(({ field }) => field === "planHash")?.saved;
  return {
    text: [
      ...texts.flatMap((text) => [text, ""]),
      `Nothing on the user's hosting account or in DNS was changed. Show ${hashes.length === 1 ? "this plan" : "these plans"} to the user. ${hostingTerminal(flag)} In a script: \`npx ${command}\` (--yes stores the release signing key and the agent's deploy key on GitHub and opens the pull request; it never approves a plan, which only its hash does). When the run stops at hosting plan B, it prints its hash for the next run.`,
    ].join("\n"),
    data: {
      ...plansData(pending),
      ...(dns !== undefined ? planData(dns) : {}),
      ...morePlansData(result),
      applyCommand: command,
    },
  };
}

/**
 * `opscrew_plan` on a mail server (feature 103) with no plan to approve: what is left, or that
 * nothing is.
 */
function mailRestReply(
  messages: readonly { message: string }[],
  outcome: MailServerOutcome,
  flag: string,
  cost: DeployPlan["cost"] | undefined,
): { text: string; data: Record<string, unknown> } {
  const rest = mailServerRest(outcome, `npx opscrew provision${flag}`);
  return {
    text: rest.upToDate
      ? `${rest.text} Next: call opscrew_verify and opscrew_secure.`
      : [
          ...replacedRecordTexts(messages, outcome),
          rest.text,
          "The user runs that in a terminal in the project directory.",
        ].join("\n"),
    data: {
      ...(rest.upToDate ? { upToDate: true } : {}),
      ...mailData(outcome),
      ...(cost === undefined ? {} : { cost }),
    },
  };
}

/** The plan of each record someone else made, as OpsCrew described it. */
function replacedRecordTexts(
  messages: readonly { message: string }[],
  outcome: MailServerOutcome,
): string[] {
  return outcome.replaces.flatMap(({ hash }) => [
    messages.find(({ message }) => message.includes(hash))?.message ?? hash,
    "",
  ]);
}

/** The plans that can only be made once the ones shown are applied, as the CLI's last line has them. */
function morePlansData(result: MorePlansFields): {
  morePlans?: FollowingPlan[];
} {
  const morePlans = followingPlans(result);
  return morePlans.length === 0 ? {} : { morePlans };
}

/** What a mail server's run left, in the structured content. */
function mailData(outcome: MailServerOutcome): Record<string, unknown> {
  return {
    ...(outcome.later.length > 0 ? { later: laterTexts(outcome.later) } : {}),
    ...(outcome.replaces.length > 0 ? { replaces: outcome.replaces } : {}),
  };
}

/**
 * What `opscrew_apply` did with mailcow and the mail domain's records, what is left of them, and
 * the next step: a mail server has no deploy secrets, pull request or deploy run.
 */
function mailApplyLines(
  result: ProvisionResult & { mailServer: MailServerOutcome },
  plan: DeployPlan,
  flag: string,
): string[] {
  const { applied, later, dns, firewall = [] } = result.mailServer;
  const mailcow = (result.serverHostPlanHashes ?? []).filter((hash) => !firewall.includes(hash));
  return [
    applied.mailcow
      ? `Set up mailcow (host plan ${mailcow.join(", ")}).`
      : "mailcow needed no change.",
    ...(applied.dns
      ? [
          result.mailDnsPlanHash === undefined
            ? "Wrote the mail DNS records the user approved."
            : `Wrote the mail DNS records (plan ${result.mailDnsPlanHash}).`,
        ]
      : dns
        ? ["OpsCrew's own mail DNS records needed no change."]
        : [
            `OpsCrew doesn't manage the mail domain's DNS records: \`npx opscrew provision${flag}\` in a terminal lists the ones to set.`,
          ]),
    ...laterTexts(later),
    ...mailReplaceLines(result.mailServer, `npx opscrew provision${flag}`),
    `The user signs in at https://${plan.mailServer?.hostname}/admin as "admin" and creates the mailboxes there. \`npx opscrew provision${flag}\` in a terminal says where the password is: never read it into the chat.`,
    "",
    "Next: call opscrew_verify to check the mail server from outside, then opscrew_secure. The user commits opscrew/plan.yaml and the files OpsCrew wrote.",
  ];
}

/**
 * The dialogs of `opscrew_apply`, which show a Cloudflare plan (`cloudflare-apply`) only when its
 * hash is the `cloudflarePlanHash` opscrew_plan returned, or one of its `otherPlanHashes`: any other Cloudflare plan (it changed
 * since, or the hash was not passed) is refused before a dialog, so the user never approves a
 * Cloudflare plan the chat did not show. A plan of the app's bucket (a saved plan of the `storage`
 * root) is shown likewise only when its hash is the `storagePlanHash` given, a plan of the
 * off-server copies' bucket (the `backups` root) only when its hash is the `backupsPlanHash`
 * given, and a GitHub Pages site's Pages plan (`pages-apply`) only when its hash is the
 * `pagesPlanHash` given.
 */
class CloudflarePlanGate implements ApprovalHandler {
  /** The hashes of the plans the user approved in a dialog. */
  readonly approved = new Set<string>();
  /** True once a Cloudflare plan with another hash was refused. */
  refusedOther = false;
  /** True when that was the next zone's plan, after the plan of the zone the app left. */
  zoneLeft = false;
  /** True once a bucket plan with another hash was refused. */
  refusedBucket = false;
  /** True once a plan of the off-server copies' bucket with another hash was refused. */
  refusedBackups = false;
  /** True once a Pages plan with another hash was refused. */
  refusedPages = false;

  constructor(
    private readonly dialogs: ElicitationApprovalHandler,
    private readonly hash: string | undefined,
    private readonly storage: {
      hash: string | undefined;
      /** The `backups` root's plan hash given (`backupsPlanHash`). */
      backups: string | undefined;
      /**
       * The app's paths once the phase prepared the project's folder: only then is its id the one
       * the folder records, which a saved plan names.
       */
      paths: () => ProjectPaths;
    },
    private readonly pagesHash: string | undefined,
    /** The hashes given as `otherPlanHashes`: the uptime check's Cloudflare plan is among them. */
    private readonly others: readonly string[],
    private readonly clock: Clock,
  ) {}

  async request(request: ApprovalRequest): Promise<ApprovalDecision> {
    const decision = await this.decide(request);
    if (decision.approved && request.planHash !== undefined) {
      this.approved.add(request.planHash.toLowerCase());
    }
    return decision;
  }

  private async decide(request: ApprovalRequest): Promise<ApprovalDecision> {
    const planHash = request.planHash?.toLowerCase();
    if (request.kind === "pages-apply" && (planHash === undefined || planHash !== this.pagesHash)) {
      this.refusedPages = true;
      return approvalDecision(this.clock, "opscrew_apply", false, {
        reason:
          this.pagesHash === undefined
            ? "opscrew_apply was not given this Pages plan's pagesPlanHash"
            : `its hash is not the pagesPlanHash ${this.pagesHash}; the Pages plan changed since opscrew_plan returned it`,
      });
    }
    // A bucket root's saved plan, by its file's ending, is shown only under the hash given for it.
    const saved =
      request.kind === "iac-apply" && planHash !== undefined
        ? await findSavedPlan(this.storage.paths(), planHash)
        : undefined;
    if (saved !== undefined) {
      if (saved.planFile.endsWith(STORAGE_PLAN_SUFFIX) && planHash !== this.storage.hash) {
        this.refusedBucket = true;
        return approvalDecision(this.clock, "opscrew_apply", false, {
          reason:
            this.storage.hash === undefined
              ? "opscrew_apply was not given this bucket plan's storagePlanHash"
              : `its hash is not the storagePlanHash ${this.storage.hash}; the bucket plan changed since opscrew_plan returned it`,
        });
      }
      if (saved.planFile.endsWith(BACKUPS_PLAN_SUFFIX) && planHash !== this.storage.backups) {
        this.refusedBackups = true;
        return approvalDecision(this.clock, "opscrew_apply", false, {
          reason:
            this.storage.backups === undefined
              ? "opscrew_apply was not given this plan's backupsPlanHash"
              : `its hash is not the backupsPlanHash ${this.storage.backups}; the plan of the off-server copies' bucket changed since opscrew_plan returned it`,
        });
      }
    }
    if (
      request.kind !== "cloudflare-apply" ||
      (planHash !== undefined && (planHash === this.hash || this.others.includes(planHash)))
    ) {
      return this.dialogs.request(request);
    }
    this.refusedOther = true;
    this.zoneLeft =
      this.hash !== undefined && this.approved.has(this.hash) && !/uptime/i.test(request.title);
    return approvalDecision(this.clock, "opscrew_apply", false, {
      reason:
        this.hash === undefined
          ? "opscrew_apply was not given this Cloudflare plan's cloudflarePlanHash"
          : `its hash is not the cloudflarePlanHash ${this.hash}; the Cloudflare plan changed since opscrew_plan returned it`,
    });
  }
}

/**
 * Where the deployment files are after `opscrew_apply`: a pull request, a branch (pushed or still
 * to push), or unchanged, with `result.base`, the branch the deploy pull request goes into.
 */
function publishedLines(result: ProvisionResult): string[] {
  const { base } = result;
  if (result.published === false) {
    if (result.prUrl) {
      return [
        `The deployment files did not change, so nothing was committed. The pull request from earlier is still open: ${result.prUrl}`,
      ];
    }
    return [
      "The deployment files did not change, so nothing was committed and no pull request was opened.",
      ...(result.branch !== undefined && result.branch !== base
        ? [
            `They are already on ${base} on GitHub, but this clone is still on ${result.branch}: switch to ${base} and pull (\`git switch ${base} && git pull\`).`,
          ]
        : []),
    ];
  }
  if (result.prUrl) return [`Pull request with the deployment files: ${result.prUrl}`];
  if (result.pushed === false && result.branch) {
    return [
      `The deployment files are committed on branch ${result.branch}, which still needs pushing: push it (\`git push -u origin ${result.branch}\`) and open a pull request into ${base}.`,
    ];
  }
  return result.branch ? [`Deployment files committed on branch ${result.branch}.`] : [];
}

/**
 * The next step after `opscrew_apply`; `secrets` says whether this call stored the deploy secrets, and
 * `release` is the terminal command that deploys an app its user releases (feature 123).
 */
function nextLine(result: ProvisionResult, secrets: boolean, release?: string): string {
  if (release !== undefined) {
    const merge =
      result.published === false && !result.prUrl
        ? ""
        : `${result.pushed === false && !result.prUrl ? "once the branch is pushed, " : ""}merge the pull request (that deploys nothing) and pull it, then `;
    return `${secrets ? "Next" : "Then"}: ${merge}ask the user to run \`${release}\` in a terminal, which no tool does, then call opscrew_verify.`;
  }
  if (result.published === false && !result.prUrl) {
    return secrets
      ? "Next: call opscrew_verify to check the live site."
      : "Then call opscrew_verify to check the live site.";
  }
  if (result.pushed === false && !result.prUrl) {
    return secrets
      ? "Next: once the branch is pushed, merge its pull request to deploy, then call opscrew_verify."
      : "Then, once the branch is pushed, merge its pull request to deploy and call opscrew_verify.";
  }
  return secrets
    ? "Next: merge the pull request to deploy, then call opscrew_verify."
    : "Then merge the pull request to deploy and call opscrew_verify.";
}

function outputsLines(result: ProvisionResult, own: boolean): string[] {
  // A server the user owns or their Portainer: no address leaves OpsCrew's local state.
  if (own) return [];
  const lines: string[] = [];
  for (const [key, label] of [
    ["server_ipv4", "Server IPv4"],
    ["server_ipv6", "Server IPv6"],
    ["url", "URL"],
  ] as const) {
    const value = stringOutput(result.outputs, key);
    if (value !== undefined) lines.push(`${label}: ${value}`);
  }
  return lines;
}

/**
 * The deploy tools: `opscrew_render` (read-only preview of the generated files), `opscrew_plan`
 * (writes the files, plans, saves the plan and returns its hash; never applies), `opscrew_apply`
 * (applies exactly a saved plan after the user approves it in an MCP elicitation dialog; refuses
 * with the `opscrew provision --approve <hash>` command when the client cannot elicit, and names
 * plain `opscrew provision` after the user declines), `opscrew_secure` and `opscrew_verify`.
 * `options` is for tests only.
 */
export function registerDeployTools(
  server: McpServer,
  deps: ResolvedMcpDeps,
  options: DeployToolOptions = {},
): void {
  server.registerTool(
    "opscrew_render",
    {
      title: "Preview the deployment files",
      description:
        "Preview the files OpsCrew generates from opscrew/plan.yaml, each new, changed or unchanged; writes nothing in the repository (it may create the deploy key in the OpsCrew home). Next: opscrew_plan.",
      inputSchema: z.object({ ...projectDirInput, ...appInput, ...environmentInput }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ projectDir, app, environment }, ctx) =>
      runTool(deps, ctx, "opscrew_render", projectDir, async (call) => {
        const { appKey, name } = await toolEnvironment(call.projectDir, app, environment);
        const phase = await call.phaseDeps({ app: appKey, environment: name });
        const preview = await previewDeploymentFiles(phase, servicesOption(options));
        const kindOf = new Map(preview.files.map((f) => [f.path, f.kind]));
        const line = (status: string) => (path: string) =>
          `  ${status.padEnd(9)} ${path} (${kindOf.get(path) ?? "file"})`;
        const toWrite = preview.created.length + preview.changed.length;
        const text = [
          `Deployment files for ${preview.plan.app.name} (${preview.files.length} files):`,
          ...preview.created.map(line("new")),
          ...preview.changed.map(line("changed")),
          ...preview.unchanged.map(line("unchanged")),
          "",
          toWrite === 0
            ? "The repository already has these files. Next: call opscrew_plan to plan the infrastructure."
            : `${toWrite} file${toWrite === 1 ? "" : "s"} would be written. Nothing was written. Next: call opscrew_plan; it writes the files and plans the infrastructure without creating anything.`,
        ].join("\n");
        return {
          text,
          data: {
            files: preview.files,
            created: preview.created,
            changed: preview.changed,
            unchanged: preview.unchanged,
          },
        };
      }),
  );

  server.registerTool(
    "opscrew_plan",
    {
      title: "Plan the infrastructure",
      description: `Write the generated files and make each plan the deployment needs, with its hash, changes, monthly cost and policy results. Never applies: show the plans to the user, then call opscrew_apply with the hashes. Needs the provider's credentials (${CLOUD_CREDENTIALS}; PORTAINER_API_KEY for Portainer) and GitHub access, from the server's environment or OpsCrew's credentials file (\`npx opscrew credentials set <NAME>\`).`,
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        engine: z
          .enum(["auto", "tofu", "terraform"])
          .optional()
          .describe("IaC engine; default the plan's choice."),
        passwordLogins: PASSWORD_LOGINS_INPUT.describe(
          "Own server, when OpsCrew asked: the user's choice.",
        ),
        publicImage: PUBLIC_IMAGE_INPUT,
        replaceTokens: REPLACE_TOKENS_INPUT,
        pagesVerification: PAGES_VERIFICATION_INPUT,
        ...skipOtherAppsCheckInput,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: REQUIRES_USER,
    },
    (
      {
        projectDir,
        app,
        environment,
        engine,
        passwordLogins,
        publicImage,
        replaceTokens,
        pagesVerification,
        skipOtherAppsCheck,
      },
      ctx,
    ) =>
      runTool(deps, ctx, "opscrew_plan", projectDir, async (call) => {
        const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
        const phase = await call.phaseDeps({
          approvalHandler: new PlanToolApprovalHandler(deps.clock),
          app: appKey,
          environment: name,
        });
        const result = await runDeployProvision(call, options.runProvision ?? runProvision, phase, {
          planOnly: true,
          ...(engine !== undefined ? { engine } : {}),
          ...(passwordLogins === undefined ? {} : { passwordLogins }),
          ...portainerImageOptions(publicImage, replaceTokens),
          ...(pagesVerification === undefined ? {} : { pagesVerification }),
          ...(skipOtherAppsCheck === true ? { skipOtherAppsCheck: true } : {}),
          ...servicesOption(options),
        });
        const plan = await readArtifact("plan", phase.paths.files.plan);
        if (result.postgresRebuildPlanHash !== undefined) {
          return {
            text: [
              result.postgresRebuildSummary?.text ?? "PostgreSQL maintenance is pending.",
              ...(result.postgresRebuildSummary?.minutes === undefined
                ? []
                : [`Estimated duration: ${result.postgresRebuildSummary.minutes} minutes.`]),
              `PostgreSQL maintenance hash: ${result.postgresRebuildPlanHash}`,
              "Show the plan to the user. Apply only this postgresRebuildPlanHash in opscrew_apply.",
            ].join("\n"),
            data: {
              postgresRebuildPlanHash: result.postgresRebuildPlanHash,
              phase: result.postgresRebuildSummary?.phase,
              postgresCutover: result.postgresCutover === true,
              ...morePlansData(result),
            },
          };
        }
        // Only a database's promotion waits, while the app's zone moves to another Cloudflare
        // account: it stores deploy secrets, which no tool does.
        if (result.promotion !== undefined) {
          return promotionReply(call.reporter.messages, result.promotion, flag);
        }
        // Every plan that waits, from the list the CLI reads too.
        const pending = await pendingPlans(phase.paths, plan, result, PLAN_HINTS);
        const { messages } = call.reporter;
        if (plan.target.provider === "hosting") {
          return hostingPlanReply(messages, { pending, plan, result }, flag);
        }
        if (plan.target.provider === "kubernetes") {
          return kubernetesPlanReply(messages, { pending, plan, result }, flag);
        }
        const own = plan.target.provider === "own";
        const portainer = plan.target.provider === "portainer";
        const local = plan.target.provider === "localhost";
        const { mailServer } = result;
        const cost = own || portainer ? undefined : plan.cost;
        const notChecked = notCheckedTexts(result.notChecked);
        const later = laterTexts(result.later);
        const provision = `npx opscrew provision${flag}`;
        if (pending.length === 0) {
          if (mailServer !== undefined) return mailRestReply(messages, mailServer, flag, cost);
          const rest = restText(result, provision, "opscrew_secure and opscrew_verify");
          if (rest !== undefined) {
            return {
              text: `${rest} ${later.length > 0 ? "The user runs that" : `The user runs \`${provision}\``} in a terminal in the project directory.`,
              data: {
                ...(later.length > 0 ? { later } : {}),
                ...(notChecked.length > 0 ? { notChecked } : {}),
                ...morePlansData(result),
                cost,
              },
            };
          }
          const matched = own
            ? "Cloudflare and the user's server already match the plans"
            : portainer
              ? "Cloudflare and the user's Portainer already match the plans"
              : local
                ? "The app on the user's computer already matches the local plan"
                : "The infrastructure already matches the plan";
          return {
            text: `${matched}; there is nothing to apply. Next: call opscrew_secure and opscrew_verify, or run \`opscrew provision${flag}\` in a terminal to finish any remaining steps.`,
            data: {
              upToDate: true,
              ...(result.planHash ? { planHash: result.planHash } : {}),
              ...(result.stackPlanHash ? { stackPlanHash: result.stackPlanHash } : {}),
              cost,
            },
          };
        }
        // A switch of the logins needs the deploy secrets: without them, no dialog can carry it out.
        const terminalOnly =
          storesSecrets(phase.env) || !loginsNeedSecrets(plan)
            ? []
            : pending.filter(({ field }) => field === "postgresLoginsPlanHash");
        const applicable = pending.filter((item) => !terminalOnly.includes(item));
        const has = (field: PlanField) => pending.some((item) => item.field === field);
        const saved = pending.find(({ field }) => field === "planHash")?.saved;
        const stackFollows = portainer
          ? stackFollowsReason(result, saved !== undefined)
          : undefined;
        // The terminal run repeats this call's engine, password-logins and image choices, and the
        // skipped look for other apps on the server.
        const command = `${applyCommand(
          `provision${flag}`,
          pending.map(({ hash }) => hash),
          {
            ...(engine === "tofu" || engine === "terraform" ? { engine } : {}),
            ...(passwordLogins === undefined ? {} : { passwordLogins }),
            ...(publicImage === undefined ? {} : { publicImage }),
            ...(replaceTokens === undefined ? {} : { replaceTokens }),
          },
        )}${skipOtherAppsFlag(skipOtherAppsCheck)}`;
        /** What the stack plan that follows needs typed. */
        const stackName = stackPlanName(plan);
        const { args } = applyArguments(applicable);
        const unchecked = notCheckedText(result);
        const applyArgs = [
          ...args,
          ...(passwordLogins === undefined ? [] : [`passwordLogins "${passwordLogins}"`]),
          ...(publicImage === undefined ? [] : [`publicImage ${publicImage}`]),
          ...(replaceTokens === undefined || replaceTokens.length === 0
            ? []
            : [`replaceTokens ${JSON.stringify(replaceTokens)}`]),
        ].join(" and ");
        const text = [
          ...planTexts(messages, pending, plan).flatMap((shown) => [shown, ""]),
          ...(mailServer === undefined ? [] : replacedRecordTexts(messages, mailServer)),
          `Nothing was created${own ? " and nothing on the user's server was changed" : portainer ? " and nothing in the user's Portainer was changed" : local ? " and nothing on the user's computer was changed" : ""}. Show ${plansWords(pending.length)} to the user. ${applicable.length === 0 ? "The user runs this in a terminal:" : `To apply exactly ${applicable.length > 1 ? "these plans" : "this plan"}, call opscrew_apply with ${applyArgs}: OpsCrew then asks the user to approve each in a dialog. Without that dialog, the user can run this in a terminal:`}`,
          `  ${command}`,
          ...terminalOnly.map(
            ({ label, hash }) =>
              `Not for opscrew_apply: the ${label} (${hash}) needs the app's production values, and OPSCREW_APP_ENV_FILE is not set for this MCP server. The user runs \`${provision}\` in a terminal in the project directory: it asks for those values and for this approval, then makes the switch.`,
          ),
          ...(result.swarmPlanHash === undefined
            ? []
            : [
                "On the user's Docker Swarm a plan always waits, because applying it deploys the stack again. When the stack already runs and nothing changed since the last deploy, there is nothing to apply: go on with opscrew_verify.",
              ]),
          ...(has("cloudflarePlanHash") && !PRIMARY_FIELDS.some(has)
            ? [
                "When the infrastructure needs a change once this Cloudflare plan is applied (for example the one-time PIN login it adds), opscrew_apply shows that plan to the user in its own dialog. When this Cloudflare plan removes the app from a zone it left, the new zone's Cloudflare plan needs another opscrew_plan after this apply.",
              ]
            : []),
          ...(stackFollows !== undefined
            ? [
                `The stack plan for the user's Portainer follows once ${stackFollows}: opscrew_apply then shows it to the user in its own dialog${stackName === undefined ? "" : `, where they must type "${stackName}"`}. In a terminal script that takes three runs: \`opscrew provision${flag} --plan-only\`, the command above, then \`opscrew provision${flag} --approve <stack plan hash>${stackName === undefined ? "" : ` --confirm ${stackName}`}\`.`,
              ]
            : []),
          // The sentence above says it of the stack plan already.
          ...later.filter((why) => stackFollows === undefined || !why.startsWith(STACK_FOLLOWS)),
          ...(unchecked === undefined ? [] : [unchecked]),
          ...(mailServer === undefined
            ? []
            : [...laterTexts(mailServer.later), ...mailReplaceLines(mailServer, provision)]),
          ...(saved !== undefined && remakesLostServer(plan, saved)
            ? ["This plan makes a new, empty server in place of the one that is gone."]
            : []),
          ...typedNamesLine(applicable),
        ].join("\n");
        return {
          text,
          data: {
            ...plansData(pending, applicable),
            ...(terminalOnly.length > 0
              ? { terminalPlanHashes: terminalOnly.map(({ hash }) => hash) }
              : {}),
            ...(saved === undefined ? {} : planData(saved)),
            ...(stackFollows !== undefined ? { stackPlanFollows: true } : {}),
            ...(later.length > 0 ? { later } : {}),
            ...(notChecked.length > 0 ? { notChecked } : {}),
            ...(mailServer === undefined ? {} : mailData(mailServer)),
            ...morePlansData(result),
            cost,
            applyCommand: command,
          },
        };
      }),
  );

  registerDialogTool(
    server,
    "opscrew_apply",
    {
      title: "Apply an approved plan",
      description:
        "Pass the hashes and choices from opscrew_plan. The user approves each plan in a dialog. Deployment opens a PR. For hosting or missing OPSCREW_APP_ENV_FILE, finish with `npx opscrew provision`.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        postgresRebuildPlanHash: z
          .string()
          .optional()
          .describe("Postgres maintenance hash (alone)."),
        planHash: z.string().optional().describe("IaC plan hash."),
        cloudflarePlanHash: z.string().optional().describe("Cloudflare plan hash."),
        hostPlanHash: z.string().optional().describe("Host plan hash."),
        stackPlanHash: z.string().optional().describe("Portainer stack hash."),
        storagePlanHash: z.string().optional().describe("Bucket plan hash."),
        backupsPlanHash: z.string().optional().describe("Backups bucket hash."),
        runnerHostPlanHashes: z.array(z.string()).optional().describe("Runner host hashes."),
        otherPlanHashes: z.array(z.string()).optional().describe("Other plans' hashes."),
        pagesPlanHash: z.string().optional().describe("Pages plan hash."),
        pagesVerificationPlanHash: z.string().optional().describe("Pages verify hash."),
        passwordLogins: PASSWORD_LOGINS_INPUT,
        publicImage: PUBLIC_IMAGE_INPUT,
        replaceTokens: REPLACE_TOKENS_INPUT,
        pagesVerification: PAGES_VERIFICATION_INPUT,
        keyOut: z.string().optional().describe("User-chosen recovery age key path outside repo."),
        ...skipOtherAppsCheckInput,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      _meta: REQUIRES_USER,
    },
    (
      {
        projectDir,
        app,
        environment,
        postgresRebuildPlanHash,
        planHash,
        cloudflarePlanHash,
        hostPlanHash,
        stackPlanHash,
        storagePlanHash,
        backupsPlanHash,
        runnerHostPlanHashes,
        otherPlanHashes,
        pagesPlanHash,
        pagesVerificationPlanHash,
        passwordLogins,
        publicImage,
        replaceTokens,
        pagesVerification,
        keyOut,
        skipOtherAppsCheck,
      },
      ctx: CallExtra,
    ) =>
      runTool(deps, ctx, "opscrew_apply", projectDir, async (call) => {
        const once = (hashes: readonly string[] = []) => [
          ...new Set(hashes.map((value) => value.toLowerCase())),
        ];
        const runnerHashes = once(runnerHostPlanHashes);
        const otherHashes = once(otherPlanHashes);
        const given = [
          planHash,
          cloudflarePlanHash,
          hostPlanHash,
          stackPlanHash,
          storagePlanHash,
          backupsPlanHash,
          pagesPlanHash,
          pagesVerificationPlanHash,
        ];
        if (postgresRebuildPlanHash !== undefined) {
          if (
            !isPlanHash(postgresRebuildPlanHash) ||
            runnerHashes.length > 0 ||
            otherHashes.length > 0 ||
            [
              ...given,
              passwordLogins,
              publicImage,
              replaceTokens,
              pagesVerification,
              keyOut,
              skipOtherAppsCheck,
            ].some((v) => v !== undefined)
          )
            throw new OpsCrewError(
              "INVALID_INPUT",
              "Pass the PostgreSQL maintenance hash from opscrew_plan by itself.",
            );
          const hash = postgresRebuildPlanHash.toLowerCase();
          const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
          const rebuildPaths = resolveProjectPaths(call.projectDir, {
            env: deps.env,
            app: appKey,
            environment: name,
          });
          const rebuildTarget = await readArtifact("plan", rebuildPaths.files.plan).catch(
            () => undefined,
          );
          if (rebuildTarget !== undefined) {
            await requireNoUnmigratedRuntimeSwitch(
              { paths: rebuildPaths, runner: deps.runner },
              rebuildTarget,
              `opscrew_apply${flag}`,
              { flags: flag },
            );
          }
          requireDialogs(ctx, `opscrew provision${flag}`);
          const dialogs = dialogHandler(deps, ctx);
          const phase = await call.phaseDeps({
            app: appKey,
            environment: name,
            approvalHandler: {
              async request(request) {
                if (
                  (request.kind !== "iac-apply" &&
                    !isPostgresRehearsalRequest(request) &&
                    !isPostgresExtensionEnableRequest(request)) ||
                  request.planHash?.toLowerCase() !== hash
                )
                  throw new OpsCrewError(
                    "PHASE_PRECONDITION",
                    "The PostgreSQL maintenance plan changed. Call opscrew_plan again.",
                  );
                return dialogs.request(request);
              },
            },
          });
          const result = await runDeployProvision(
            call,
            options.runProvision ?? runProvision,
            phase,
            {
              postgresRebuildHash: hash,
              approveHashes: [hash],
              ...servicesOption(options),
            },
          );
          if (result.postgresRebuildPlanHash !== hash)
            throw new OpsCrewError(
              "PHASE_PRECONDITION",
              "The requested PostgreSQL maintenance result could not be verified.",
            );
          const next = result.postgresActivated
            ? "New database active. Call opscrew_plan for the application release."
            : result.postgresReleaseStaged || result.postgresCancellationStaged
              ? "Merge the generated release files, then call opscrew_plan."
              : result.postgresCancelled
                ? "PostgreSQL maintenance cancelled. Call opscrew_plan for the current deployment."
                : result.postgresRebuildArchive
                  ? "Rehearsal verified. Call opscrew_plan for release staging."
                  : "Call opscrew_plan for the next PostgreSQL maintenance step.";
          return {
            text: next,
            data: {
              applied: result.applied,
              postgresRebuildPlanHash: hash,
              phase: result.postgresRebuildSummary?.phase,
              postgresActivated: result.postgresActivated === true,
              postgresReleaseStaged: result.postgresReleaseStaged === true,
              postgresCancelled: result.postgresCancelled === true,
              postgresCancellationStaged: result.postgresCancellationStaged === true,
            },
          };
        }
        if (
          (planHash === undefined &&
            cloudflarePlanHash === undefined &&
            storagePlanHash === undefined &&
            backupsPlanHash === undefined &&
            pagesPlanHash === undefined &&
            pagesVerificationPlanHash === undefined &&
            runnerHashes.length === 0 &&
            otherHashes.length === 0) ||
          [...given, ...runnerHashes, ...otherHashes].some(
            (value) => value !== undefined && !isPlanHash(value),
          )
        ) {
          throw new OpsCrewError(
            "INVALID_INPUT",
            "planHash, cloudflarePlanHash, storagePlanHash, backupsPlanHash, pagesPlanHash, pagesVerificationPlanHash, runnerHostPlanHashes or otherPlanHashes (and hostPlanHash or stackPlanHash) must be the 64-character SHA-256 hashes returned by opscrew_plan.",
            { hint: "Call opscrew_plan, show the plan to the user and pass its planHash." },
          );
        }
        const hash = planHash?.toLowerCase();
        const cloudflareHash = cloudflarePlanHash?.toLowerCase();
        const hostHash = hostPlanHash?.toLowerCase();
        const stackHash = stackPlanHash?.toLowerCase();
        const storageHash = storagePlanHash?.toLowerCase();
        const backupsHash = backupsPlanHash?.toLowerCase();
        const pagesHash = pagesPlanHash?.toLowerCase();
        const verificationHash = pagesVerificationPlanHash?.toLowerCase();
        const hashes = [
          ...[
            cloudflareHash,
            storageHash,
            backupsHash,
            pagesHash,
            hash,
            verificationHash,
            hostHash,
            stackHash,
          ].filter((value): value is string => value !== undefined),
          ...runnerHashes,
          ...otherHashes,
        ];
        const { appKey, name, flag } = await toolEnvironment(call.projectDir, app, environment);
        const paths = resolveProjectPaths(call.projectDir, {
          env: deps.env,
          app: appKey,
          environment: name,
        });
        // A hosting account or Kubernetes target is set up in the terminal, before any dialog.
        const target = await readArtifact("plan", paths.files.plan).catch(() => undefined);
        if (target?.target.provider === "hosting") throw hostingInTerminal(flag);
        if (target?.target.provider === "kubernetes") throw kubernetesInTerminal(flag);
        if (target !== undefined) {
          await requireNoUnmigratedRuntimeSwitch(
            { paths: paths, runner: deps.runner },
            target,
            `opscrew_apply${flag}`,
            { flags: flag },
          );
        }
        const terminal = `${applyCommand(`provision${flag}`, hashes, {
          ...(passwordLogins === undefined ? {} : { passwordLogins }),
          ...(publicImage === undefined ? {} : { publicImage }),
          ...(replaceTokens === undefined ? {} : { replaceTokens }),
        })}${skipOtherAppsFlag(skipOtherAppsCheck)}`;
        requireDialogs(ctx, terminal);
        const handler = dialogHandler(deps, ctx);
        const gate = new CloudflarePlanGate(
          handler,
          cloudflareHash,
          {
            hash: storageHash,
            backups: backupsHash,
            // A dialog comes only after phaseDeps, which prepares the project's folder.
            paths: () => phase.paths,
          },
          pagesHash,
          otherHashes,
          deps.clock,
        );
        const phase = await call.phaseDeps({
          approvalHandler: gate,
          app: appKey,
          environment: name,
        });
        const saved = hash === undefined ? undefined : await findSavedPlan(phase.paths, hash);
        const plan = await readArtifact("plan", phase.paths.files.plan);
        const own = plan.target.provider === "own";
        const portainer = plan.target.provider === "portainer";
        const local = plan.target.provider === "localhost";
        const savedChanges = (kind: "host" | "stack", planHash: string) =>
          readSavedPlanChanges(phase.paths, kind, planHash, PLAN_AGAIN);
        // A server (the user's own, or the server runner's on one OpsCrew created) whose
        // infrastructure needs no change: the hash names the host plan.
        const onServer = onOneServer(plan.target.provider);
        const hostOnly =
          hash !== undefined &&
          saved === undefined &&
          onServer &&
          (await savedChanges("host", hash)) !== undefined;
        // The user's Portainer whose Cloudflare setup needs no change: the hash names the stack plan.
        const stackOnly =
          hash !== undefined &&
          saved === undefined &&
          portainer &&
          (await savedChanges("stack", hash)) !== undefined;
        // The user's computer: the hash names the local plan.
        const localOnly =
          hash !== undefined &&
          local &&
          (await readSavedLocalPlan(phase.paths, hash, PLAN_AGAIN)) !== undefined;
        if (hash !== undefined && saved === undefined && !hostOnly && !stackOnly && !localOnly) {
          throw noSavedPlan("plan", hash);
        }
        for (const runnerHash of runnerHashes) {
          if ((await savedChanges("host", runnerHash)) === undefined) {
            throw noSavedPlan("host plan of a runner machine", runnerHash);
          }
        }
        if (
          hostHash !== undefined &&
          (!onServer || (await savedChanges("host", hostHash)) === undefined)
        ) {
          throw noSavedPlan("host plan", hostHash);
        }
        if (
          stackHash !== undefined &&
          (!portainer || (await savedChanges("stack", stackHash)) === undefined)
        ) {
          throw noSavedPlan("stack plan", stackHash);
        }
        // The storage of a provider that sells it apart is ordered first, under a plan of its own.
        if (
          storageHash !== undefined &&
          (await findSavedPlan(phase.paths, storageHash)) === undefined &&
          !(await isStorageOrder(phase.paths, storageHash))
        ) {
          throw noSavedPlan("bucket plan", storageHash);
        }
        if (
          backupsHash !== undefined &&
          (await findSavedPlan(phase.paths, backupsHash)) === undefined
        ) {
          throw noSavedPlan("plan of the off-server copies' bucket", backupsHash);
        }
        if (
          verificationHash !== undefined &&
          (await findSavedPlan(phase.paths, verificationHash)) === undefined
        ) {
          throw noSavedPlan("plan of GitHub's verification record", verificationHash);
        }
        const secrets = storesSecrets(phase.env);
        let result: ProvisionResult;
        try {
          // The hashes only pick the saved plans: every approval still comes from the user's dialog.
          result = await runDeployProvision(call, options.runProvision ?? runProvision, phase, {
            approveHashes: [
              ...new Set([
                ...(hash === undefined ? [] : [hash]),
                ...(hostHash === undefined ? [] : [hostHash]),
                ...(stackHash === undefined ? [] : [stackHash]),
                ...(storageHash === undefined ? [] : [storageHash]),
                ...(backupsHash === undefined ? [] : [backupsHash]),
                ...(cloudflareHash === undefined ? [] : [cloudflareHash]),
                ...(pagesHash === undefined ? [] : [pagesHash]),
                ...(verificationHash === undefined ? [] : [verificationHash]),
                ...runnerHashes,
                ...otherHashes,
              ]),
            ],
            ...(saved === undefined ? {} : { engine: saved.engine.name }),
            ...(passwordLogins === undefined ? {} : { passwordLogins }),
            ...portainerImageOptions(publicImage, replaceTokens),
            ...(pagesVerification === undefined ? {} : { pagesVerification }),
            ...(keyOut !== undefined ? { recovery: { keyOut: async () => keyOut } } : {}),
            ...(skipOtherAppsCheck === true ? { skipOtherAppsCheck: true } : {}),
            secrets,
            postgresRebuildHash: false,
            ...servicesOption(options),
          });
        } catch (error) {
          throw refusalWithNextStep(error, handler, gate, flag, plan.mailServer !== undefined);
        }
        if (result.promotion !== undefined) {
          return promotionReply(call.reporter.messages, result.promotion, flag);
        }
        // The user's computer without its local runner: no GitHub secrets, workflow or pull request.
        const localOnlyRun = local && result.published === undefined;
        // Nor for a mail server, which deploys nothing, or a Swarm, whose stack is deployed here.
        const { mailServer, swarmPlanHash } = result;
        const deploysNothing =
          localOnlyRun || mailServer !== undefined || swarmPlanHash !== undefined;
        const release = releasedByUser(plan) ? `npx opscrew release${flag}` : undefined;
        const secretsNote =
          secrets || deploysNothing
            ? []
            : [
                "",
                `The deploy secrets are NOT stored yet: OpsCrew never asks for production values through this chat. Ask the user to run \`opscrew provision${flag}\` in a terminal in the project directory. It finds no infrastructure changes, then asks for the production environment values and ${release === undefined ? "stores the GitHub Actions secrets" : "writes them on the app's server, and takes away what an old pipeline could reach"}.`,
              ];
        const asked = (planHash: string) => gate.approved.has(planHash);
        const applied = otherHashes.filter((other) => asked(other) && other !== swarmPlanHash);
        const unasked = otherHashes.filter((other) => !asked(other));
        const text = [
          ...(result.cloudflarePlanHash !== undefined
            ? [appliedCloudflarePlan(result.cloudflarePlanHash)]
            : cloudflareHash !== undefined
              ? ["OpsCrew's shared Cloudflare resources needed no change."]
              : []),
          ...(result.pagesPlanHash !== undefined &&
          handler.decisions.some((d) => d.kind === "pages-apply" && d.approved)
            ? [`Applied the Pages plan ${result.pagesPlanHash} to the GitHub Pages site.`]
            : pagesHash !== undefined
              ? ["The GitHub Pages site needed no change."]
              : []),
          ...(result.storagePlanHash !== undefined
            ? [`Applied the plan of the app's bucket ${result.storagePlanHash}.`]
            : storageHash !== undefined
              ? ["The app's bucket needed no change."]
              : []),
          ...(result.backupsPlanHash !== undefined
            ? [`Applied the plan of the off-server copies' bucket ${result.backupsPlanHash}.`]
            : backupsHash !== undefined
              ? ["The off-server copies' bucket needed no change."]
              : []),
          local
            ? result.localApplied === true
              ? `Ran the app on the user's computer (local plan ${result.localPlanHash}).`
              : "The app on the user's computer needed no change."
            : swarmPlanHash !== undefined
              ? `Deployed the app's stack on the user's Docker Swarm (plan ${swarmPlanHash}).`
              : saved !== undefined
                ? result.applied
                  ? `Applied plan ${saved.planHash}.`
                  : `Plan ${saved.planHash} had nothing left to apply; the infrastructure already matches it.`
                : result.applied && result.planHash !== undefined
                  ? `Applied the infrastructure plan ${result.planHash}.`
                  : "The infrastructure needed no change.",
          ...(own && swarmPlanHash === undefined
            ? [
                result.hostApplied === true
                  ? `Prepared the user's server (host plan ${result.hostPlanHash}).`
                  : "The user's server needed no change.",
                OWN_SERVER_BACKUPS_NOTE,
              ]
            : result.hostPlanHash !== undefined
              ? [
                  result.hostApplied === true
                    ? `Applied the server's host plan ${result.hostPlanHash} (its runner).`
                    : "The server's runner needed no change.",
                ]
              : []),
          ...(portainer
            ? [
                result.stackApplied === true
                  ? `Set up the app's stacks in the user's Portainer (stack plan ${result.stackPlanHash}).`
                  : "The user's Portainer needed no change.",
                portainerNotes(plan),
              ]
            : []),
          ...(result.runnerHostPlanHashes !== undefined
            ? [`The runner machines' host plans: ${result.runnerHostPlanHashes.join(", ")}.`]
            : []),
          ...(applied.length > 0
            ? [`Applied the other plans the user approved: ${applied.join(", ")}.`]
            : []),
          ...(unasked.length > 0
            ? [
                `Not asked for in this run, so not applied by it: ${unasked.join(", ")}. Call opscrew_plan again to see whether anything is left of ${unasked.length === 1 ? "that plan" : "those plans"}.`,
              ]
            : []),
          ...outputsLines(result, own || portainer),
          ...(mailServer !== undefined
            ? mailApplyLines({ ...result, mailServer }, plan, flag)
            : [
                ...publishedLines(result),
                ...laterTexts(result.later),
                ...secretsNote,
                "",
                localOnlyRun
                  ? "Next: call opscrew_verify to check the app on the user's computer."
                  : swarmPlanHash !== undefined
                    ? "Next: call opscrew_verify to check the live site. Merging builds a new version's image and deploys nothing on a Swarm: once the deploy workflow has built it, opscrew_plan and opscrew_apply put it live."
                    : nextLine(result, secrets, release),
              ]),
        ].join("\n");
        return {
          text,
          data: {
            planHash: hash,
            ...(result.cloudflarePlanHash !== undefined
              ? { cloudflarePlanHash: result.cloudflarePlanHash }
              : {}),
            ...(result.storagePlanHash !== undefined
              ? { storagePlanHash: result.storagePlanHash }
              : {}),
            ...(result.backupsPlanHash !== undefined
              ? { backupsPlanHash: result.backupsPlanHash }
              : {}),
            applied: result.applied,
            ...(result.hostPlanHash !== undefined
              ? { hostPlanHash: result.hostPlanHash, hostApplied: result.hostApplied === true }
              : {}),
            ...(result.stackPlanHash !== undefined
              ? { stackPlanHash: result.stackPlanHash, stackApplied: result.stackApplied === true }
              : {}),
            ...(result.localPlanHash !== undefined
              ? { localPlanHash: result.localPlanHash, localApplied: result.localApplied === true }
              : {}),
            ...(result.runnerHostPlanHashes !== undefined
              ? { runnerHostPlanHashes: result.runnerHostPlanHashes }
              : {}),
            outputs: own || portainer ? {} : result.outputs,
            ...(swarmPlanHash === undefined ? {} : { swarmPlanHash }),
            ...(result.later === undefined ? {} : { later: laterTexts(result.later) }),
            ...(swarmPlanHash !== undefined
              ? {}
              : mailServer === undefined
                ? { secretsStored: secrets }
                : {
                    ...(result.serverHostPlanHashes === undefined
                      ? {}
                      : { serverHostPlanHashes: result.serverHostPlanHashes }),
                    ...(result.mailDnsPlanHash === undefined
                      ? {}
                      : { mailDnsPlanHash: result.mailDnsPlanHash }),
                    mailServer,
                  }),
            ...(otherHashes.some(asked) ? { otherPlanHashes: otherHashes.filter(asked) } : {}),
            approvals: handler.decisions,
            ...(result.prUrl ? { prUrl: result.prUrl } : {}),
            ...(result.branch ? { branch: result.branch } : {}),
            ...(secrets || deploysNothing ? {} : { nextStep: `opscrew provision${flag}` }),
          },
        };
      }),
  );

  server.registerTool(
    "opscrew_secure",
    {
      title: "Security check of the deployment",
      description:
        "Re-scan, re-check policies, check the server's hardening (in Portainer, the app's stack) and probe its ports from outside; deep adds Lynis, ssh-audit and testssl.sh. Writes opscrew/SECURITY_REPORT.md; changes nothing.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        offline: z.boolean().optional().describe("Skip the online dependency lookup."),
        deep: z
          .boolean()
          .optional()
          .describe("Also run Lynis, ssh-audit and testssl.sh; only when the user asks."),
      }),
      annotations: IDEMPOTENT_WRITE,
    },
    ({ projectDir, app, environment, offline, deep }, ctx) =>
      runTool(deps, ctx, "opscrew_secure", projectDir, async (call) => {
        const { appKey, name } = await toolEnvironment(call.projectDir, app, environment);
        const phase = await call.phaseDeps({ app: appKey, environment: name });
        const result = await runSecure(phase, {
          offline: offline ?? false,
          scanners: deps.scanners(),
          ...options.secure,
          ...(deep === true ? { deep: true } : {}),
        });
        const plan = await readArtifact("plan", phase.paths.files.plan).catch(() => undefined);
        const inPortainer = plan?.target.provider === "portainer";
        const lines = [
          result.summary.trimEnd(),
          ...(result.hostChecks.length > 0
            ? [
                "",
                inPortainer ? "Checks of the app's stack in Portainer:" : "Server checks:",
                ...checkLines(result.hostChecks),
              ]
            : []),
          ...(inPortainer && plan !== undefined ? ["", portainerNotes(plan)] : []),
          ...(result.probes.length > 0
            ? ["", "Outside probes:", ...checkLines(result.probes)]
            : []),
          ...(result.deep !== undefined ? deepLines(result.deep) : []),
          "",
          `Report: ${result.reportPath}`,
        ];
        return {
          text: lines.join("\n"),
          data: {
            passed: result.passed,
            summary: result.summary,
            problems: result.problems,
            hostChecks: result.hostChecks,
            probes: result.probes,
            ...(result.deep !== undefined ? { deep: result.deep } : {}),
            policies: result.policies,
            scan: { counts: result.scan.counts, findings: result.scan.findings.length },
            reportPath: result.reportPath,
          },
        };
      }),
  );

  server.registerTool(
    "opscrew_verify",
    {
      title: "Verify the live deployment",
      description:
        "Check the live deployment from outside (DNS, HTTPS, redirect, health, headers, no .env or .git served, origin hidden, last deploy run) and write opscrew/RUNBOOK.md. Run it after the deploy pull request is merged.",
      inputSchema: z.object({
        ...projectDirInput,
        ...appInput,
        ...environmentInput,
        url: z
          .string()
          .optional()
          .describe("Portainer behind the user's own proxy only: the app's address there."),
      }),
      annotations: IDEMPOTENT_WRITE,
    },
    ({ projectDir, app, environment, url }, ctx) =>
      runTool(deps, ctx, "opscrew_verify", projectDir, async (call) => {
        const { appKey, name } = await toolEnvironment(call.projectDir, app, environment);
        const phase = await call.phaseDeps({ app: appKey, environment: name });
        const route = url?.trim();
        const result = await runVerify(phase, {
          ...options.verify,
          ...(route === undefined || route === "" ? {} : { url: route }),
        });
        // Portainer's address is never shown, not even inside the route the user gave.
        const checked = result.url === undefined ? undefined : phase.redactor.redact(result.url);
        const subject = checked ?? result.plan.app.name;
        const checks = phase.redactor.redactDeep(result.checks);
        const summary = summarizeChecks(checks);
        const text = [
          result.passed
            ? checked === undefined
              ? appRunsLine(subject, checks, summary)
              : `${checked} is live and healthy (${summary}).`
            : `Verification of ${subject} found problems (${summary}). Fix them and call opscrew_verify again.`,
          ...checkLines(checks),
          // A preview environment has no runbook.
          ...(result.runbookPath === undefined ? [] : ["", `Runbook: ${result.runbookPath}`]),
        ].join("\n");
        return {
          text,
          data: {
            passed: result.passed,
            ...(checked === undefined ? {} : { url: checked }),
            summary,
            checks,
            runbookPath: result.runbookPath,
          },
        };
      }),
  );
}

/**
 * Adds the next step to a refusal: a new opscrew_plan when a Cloudflare or bucket plan
 * opscrew_plan did not return was refused (`gate`); otherwise the user declined in a dialog, so
 * the step is opscrew_apply again or plain `opscrew provision` in a terminal (which shows each plan
 * and asks; always for a `mail` server), never `--approve <hash>`, which would apply without asking.
 */
function refusalWithNextStep(
  error: unknown,
  handler: ElicitationApprovalHandler,
  gate: Pick<
    CloudflarePlanGate,
    "refusedOther" | "refusedBucket" | "refusedBackups" | "refusedPages" | "zoneLeft"
  >,
  flag: string,
  mail: boolean,
): unknown {
  if (isUserFacingError(error) && error.code === "PLAN_HASH_MISMATCH") {
    return new OpsCrewError(error.code, error.message, {
      hint: `${PLAN_AGAIN} What was applied before this stays applied.`,
      cause: error,
    });
  }
  if (!isUserFacingError(error) || error.code !== "APPROVAL_REFUSED") return error;
  if (gate.refusedPages) {
    return new OpsCrewError(
      "APPROVAL_REFUSED",
      "opscrew_plan did not return this Pages plan to the user, so OpsCrew did not show or apply it, and the GitHub Pages site was not changed.",
      {
        hint: "Call opscrew_plan again, show the user its Pages plan and pass its pagesPlanHash to opscrew_apply with the other hashes.",
        cause: error,
      },
    );
  }
  // Cloudflare is changed once its shared plan or the infrastructure plan was approved, and the
  // GitHub Pages site once its Pages plan was.
  const applyApproved = handler.decisions.some(
    (d) =>
      (d.kind === "iac-apply" || d.kind === "cloudflare-apply" || d.kind === "pages-apply") &&
      d.approved,
  );
  if (gate.refusedBucket) {
    return new OpsCrewError(
      "APPROVAL_REFUSED",
      "opscrew_plan did not return this plan of the app's bucket to the user, so OpsCrew did not show or apply it, and the bucket was not changed.",
      {
        hint: "Call opscrew_plan, show the user its bucket plan and pass its storagePlanHash to opscrew_apply with the other hashes.",
        cause: error,
      },
    );
  }
  if (gate.refusedBackups) {
    return new OpsCrewError(
      "APPROVAL_REFUSED",
      "opscrew_plan did not return this plan of the off-server copies' bucket to the user, so OpsCrew did not show or apply it, and the bucket was not changed.",
      {
        hint: "Call opscrew_plan, show the user that plan and pass its backupsPlanHash to opscrew_apply with the other hashes.",
        cause: error,
      },
    );
  }
  if (gate.refusedOther) {
    // The app moved zones: the removal from the zone it left is applied, the new zone's plan is not.
    // The uptime check's plan and the like have names of their own (`otherPlanHashes`).
    const leftApplied = gate.zoneLeft;
    return new OpsCrewError(
      "APPROVAL_REFUSED",
      leftApplied
        ? "The Cloudflare plan for the zone the app left is applied. The Cloudflare plan for its new zone was not returned by opscrew_plan, so nothing in the new zone was changed."
        : error.message,
      {
        hint: "Call opscrew_plan again, show the user its Cloudflare plans and pass every hash it returns (cloudflarePlanHash, otherPlanHashes and the rest) to opscrew_apply.",
        cause: error,
      },
    );
  }
  if (mail) {
    // Its server isn't behind Cloudflare: nothing here may say that changes there are applied.
    return new OpsCrewError("APPROVAL_REFUSED", error.message, {
      hint: `When the user is ready, call opscrew_plan again and show what is left, or ask them to run \`opscrew provision${flag}\` in a terminal in the project directory: it goes on from what is there, shows each plan that is left and asks.`,
      cause: error,
    });
  }
  const hostRefused = handler.decisions.some((d) => d.kind === "host-apply" && !d.approved);
  const stackRefused = handler.decisions.some((d) => d.kind === "stack-apply" && !d.approved);
  const k8sRefused = handler.decisions.some((d) => d.kind === "k8s-apply" && !d.approved);
  if (stackRefused || hostRefused || k8sRefused) {
    // The user's Portainer, own server, runner machine, Kubernetes cluster or computer: Cloudflare
    // may already be changed; the declined plan's target is not. A host plan's refusal names its
    // machine.
    const declined = stackRefused
      ? applyApproved
        ? "The user declined the stack plan. The Cloudflare changes are applied; nothing in the user's Portainer was changed."
        : "The user declined the stack plan; nothing in the user's Portainer was changed."
      : k8sRefused
        ? applyApproved
          ? "The user declined the Kubernetes plan. External infrastructure changes were applied; nothing in the Kubernetes cluster was changed."
          : "The user declined the Kubernetes plan; nothing in the Kubernetes cluster was changed."
        : `${error.message}${applyApproved ? " The Cloudflare changes are applied." : ""}`;
    return new OpsCrewError("APPROVAL_REFUSED", declined, {
      hint: `When the user is ready, call opscrew_plan again (it shows what is still missing) and opscrew_apply with its hashes, or ask them to run \`opscrew provision${flag}\` in a terminal in the project directory.`,
      cause: error,
    });
  }
  const next = applyApproved
    ? `Ask the user to run \`opscrew provision${flag}\` in a terminal in the project directory when ready; it continues where this stopped.`
    : `Nothing was applied. When the user is ready, call opscrew_apply again, or ask them to run \`opscrew provision${flag}\` in a terminal in the project directory: it shows each plan and asks.`;
  return new OpsCrewError("APPROVAL_REFUSED", error.message, { hint: next, cause: error });
}
