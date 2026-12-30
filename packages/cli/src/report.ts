import { readFileSync } from "node:fs";
import path from "node:path";
import { createSealedSecretSink, type SealedSecretTargets } from "@opscrew/connector-github";
import {
  type ApprovalDecision,
  type ApprovalHandler,
  type ApprovalRequest,
  type Clock,
  RUN_REPORT_SCHEMA_VERSION,
  type RunReport,
  type RunReportFailure,
  type RunReportJoinRequest,
  type RunReportMailTest,
  type RunReportMorePlan,
  type RunReportPlan,
  type RunReportPullRequest,
  type RunReportSecret,
  type RunReportStatus,
  type RunReportVerify,
  type SealedSecretSink,
} from "@opscrew/contracts";
import {
  CostLedger,
  countValidCostEntriesSync,
  firstLineOf,
  isActionsRun,
  isUserFacingError,
  OpsCrewError,
  type Redactor,
  summarizeRunCosts,
  systemClock,
  writeRunReport,
} from "@opscrew/core";
import { CommanderError } from "commander";
import { parse as parseYaml } from "yaml";
import { CliExit } from "./exit";
import type { PlannedHash } from "./ui/deploy";

/** Global CLI flags that configure Feature 041 `report.json` and sealed-box secret handoff. */
export interface ReportGlobalFlags {
  report?: string;
  secretsKeyId?: string;
  secretsKey?: string;
  envSecretsKeyId?: string;
  envSecretsKey?: string;
  envSecretsName?: string;
}

/**
 * Operations that require the user's own local computer and are refused when running inside
 * GitHub Actions (`OPSCREW_ACTIONS_RUN=1`).
 */
export const ACTIONS_EXCLUDED_OPS = new Set([
  "localhost",
  "localhost trust",
  "localhost untrust",
  "mcp",
  "mcp install",
  "mcp uninstall",
  "vpn",
  "vpn add",
  "vpn remove",
  "vpn list",
  "vpn grant",
  "vpn revoke",
  "secrets folder",
]);

export { isActionsRun };

/** Refuses local-only operations when running inside GitHub Actions (`OPSCREW_ACTIONS_RUN=1`). */
export function checkActionsAllowed(op: string, env: Record<string, string | undefined>): void {
  if (!isActionsRun(env)) return;
  const top = op.split(" ")[0] ?? op;
  if (ACTIONS_EXCLUDED_OPS.has(op) || ACTIONS_EXCLUDED_OPS.has(top)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `\`opscrew ${op}\` needs your own computer and cannot run in GitHub Actions.`,
      {
        hint: `Run \`npx opscrew ${op}\` locally on your computer instead.`,
      },
    );
  }
}

/**
 * Refuses `localhost` and home-hosting (`target.home`) plans when running inside GitHub Actions
 * (`OPSCREW_ACTIONS_RUN=1`), per FR-4108. Silently skips if the plan file does not exist yet.
 */
export function checkActionsPlanFile(
  planFilePath: string,
  env: Record<string, string | undefined>,
): void {
  if (!isActionsRun(env)) return;
  let raw: string;
  try {
    raw = readFileSync(planFilePath, "utf8");
  } catch {
    return;
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null) return;
  const target = (parsed as { target?: { provider?: unknown; home?: unknown } }).target;
  if (typeof target !== "object" || target === null) return;
  if (target.provider === "localhost") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Plans targeting `localhost` run on your own computer and cannot run in GitHub Actions.",
      { hint: "Run this command locally on your computer instead." },
    );
  }
  if (target.provider === "own" && target.home !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Plans targeting a home server (`target.home`) require local network access and cannot run in GitHub Actions.",
      { hint: "Run this command locally on your computer instead." },
    );
  }
}

/** Resolves `--report <path>` or `OPSCREW_REPORT_PATH` against `cwd`. */
export function resolveReportPath(
  cwd: string,
  flags: Pick<ReportGlobalFlags, "report">,
  env: Record<string, string | undefined>,
): string | undefined {
  const raw = flags.report?.trim() || env.OPSCREW_REPORT_PATH?.trim();
  if (raw === undefined || raw === "") return undefined;
  return path.resolve(cwd, raw);
}

/**
 * Resolves sealed-secret public keys from CLI flags or `OPSCREW_SECRETS_*` env vars.
 * Returns `undefined` when no key option is supplied; throws `INVALID_INPUT` if partially supplied.
 */
export function resolveSealedTargets(
  flags: Omit<ReportGlobalFlags, "report">,
  env: Record<string, string | undefined>,
): SealedSecretTargets | undefined {
  const repoKeyId = flags.secretsKeyId?.trim() || env.OPSCREW_SECRETS_KEY_ID?.trim();
  const repoKey = flags.secretsKey?.trim() || env.OPSCREW_SECRETS_KEY?.trim();
  const envKeyId = flags.envSecretsKeyId?.trim() || env.OPSCREW_ENV_SECRETS_KEY_ID?.trim();
  const envKey = flags.envSecretsKey?.trim() || env.OPSCREW_ENV_SECRETS_KEY?.trim();
  const envName = flags.envSecretsName?.trim() || env.OPSCREW_ENV_SECRETS_NAME?.trim();

  const hasRepo = Boolean(repoKeyId || repoKey);
  const hasEnv = Boolean(envKeyId || envKey);
  if (!hasRepo && !hasEnv) return undefined;
  if (!hasRepo) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Environment secrets public key was passed without the repository secrets public key.",
      { hint: "Also pass --secrets-key-id and --secrets-key for repository secrets." },
    );
  }
  return {
    repo: { keyId: repoKeyId ?? "", publicKey: repoKey ?? "" },
    ...(hasEnv
      ? {
          environment: {
            name: envName ?? "",
            keyId: envKeyId ?? "",
            publicKey: envKey ?? "",
          },
        }
      : {}),
  };
}

const APPROVAL_WAIT_CODES = new Set([
  "APPROVAL_REFUSED",
  "PLAN_NOT_APPROVED",
  "DESTROY_NOT_APPROVED",
]);

/** Collects structured facts throughout one CLI run and writes `report.json` v1 on exit. */
export class ReportCollector {
  readonly filePath: string | undefined;
  readonly sealedSecrets: SealedSecretSink | undefined;
  private op = "opscrew";
  private app: string | undefined;
  private environment = "prod";
  private planOnly = false;
  private summary: string | undefined;
  private readonly plans: RunReportPlan[] = [];
  private readonly changes: string[] = [];
  private readonly nextSteps: string[] = [];
  private morePlans: readonly RunReportMorePlan[] = [];
  private pullRequest: RunReportPullRequest | undefined;
  private verify: RunReportVerify | undefined;
  private joinRequest: RunReportJoinRequest | undefined;
  private mailTest: RunReportMailTest | undefined;
  /** Secrets sealed outside {@link sealedSecrets}: another repository's (feature 095). */
  private readonly otherSecrets: RunReportSecret[] = [];
  private costsFile: string | undefined;
  private initialCostEntries = 0;
  private readonly startedAt: string;
  private readonly clock: Clock;
  private readonly redactor: Redactor;
  private readonly version: string;

  constructor(options: {
    filePath?: string;
    sealedTargets?: SealedSecretTargets;
    clock?: Clock;
    redactor: Redactor;
    version: string;
  }) {
    this.filePath = options.filePath;
    this.clock = options.clock ?? systemClock;
    this.redactor = options.redactor;
    this.version = options.version;
    this.startedAt = this.clock.now().toISOString();
    this.sealedSecrets =
      options.sealedTargets === undefined
        ? undefined
        : createSealedSecretSink(options.sealedTargets, options.redactor);
  }

  setOp(op: string, planOnly = false): void {
    this.op = op;
    this.planOnly = planOnly;
  }

  markPlanOnly(): void {
    this.planOnly = true;
  }

  setTarget(target: { app?: string | undefined; environment?: string | undefined }): void {
    if (target.app !== undefined) this.app = target.app;
    if (target.environment !== undefined) this.environment = target.environment;
  }

  attachCosts(costsFile: string): void {
    if (this.costsFile !== undefined) return;
    this.costsFile = costsFile;
    this.initialCostEntries = countValidCostEntriesSync(costsFile);
  }

  setSummary(text: string): void {
    this.summary = text;
  }

  addChange(text: string): void {
    this.changes.push(text);
  }

  setPullRequest(pr: RunReportPullRequest): void {
    this.pullRequest = pr;
  }

  setVerify(verify: RunReportVerify): void {
    this.verify = verify;
  }

  /** The join request `opscrew shares request` made (feature 095), as `joinRequest`. */
  setJoinRequest(request: RunReportJoinRequest): void {
    this.joinRequest = request;
  }

  /** The answer of `opscrew mail test`, as `mailTest`: only when the test ran. */
  setMailTest(result: RunReportMailTest): void {
    this.mailTest = result;
  }

  /**
   * A secret sealed outside this run's sink, to another repository's Actions secrets public key
   * (`opscrew shares export`'s server facts, feature 095): listed in `secrets[]` after the sink's.
   */
  addSealedSecret(secret: RunReportSecret): void {
    this.otherSecrets.push(secret);
  }

  addNextStep(step: string): void {
    const clean = this.redactor.redact(step);
    if (!this.nextSteps.includes(clean)) this.nextSteps.push(clean);
  }

  recordApproval(request: ApprovalRequest, decision: ApprovalDecision): void {
    const plan: RunReportPlan = {
      kind: request.kind,
      title: request.title,
      details: request.details,
      ...(request.planHash === undefined ? {} : { planHash: request.planHash }),
      allowDestroy: request.allowDestroy === true,
      needsConfirm: request.confirmPhrase !== undefined || request.allowDestroy === true,
      ...(request.confirmPhrase === undefined ? {} : { confirmPhrase: request.confirmPhrase }),
      ...(request.costDelta === undefined ? {} : { costDelta: request.costDelta }),
      ...(request.policy === undefined ? {} : { policy: request.policy }),
      approved: decision.approved,
      ...(decision.reason === undefined ? {} : { reason: decision.reason }),
    };
    this.plans.push(plan);
  }

  /**
   * Records hashes printed by a `--plan-only` command that didn't call `approvals.request`
   * directly (such as `provision --plan-only`, `addon --plan-only`, `portainer --plan-only`).
   */
  recordPlannedHashes(
    planned: readonly PlannedHash[],
    approveCommand: string,
    extra?: { allowDestroy?: boolean; confirmPhrase?: string },
  ): void {
    this.planOnly = true;
    for (const item of planned) {
      const exists = this.plans.some(
        (existing) => existing.planHash?.toLowerCase() === item.hash.toLowerCase(),
      );
      if (exists) continue;
      this.plans.push({
        kind: item.label.includes("host")
          ? "host-apply"
          : item.label.includes("stack")
            ? "stack-apply"
            : item.label.includes("Cloudflare")
              ? "cloudflare-apply"
              : item.label.includes("Pages")
                ? "pages-apply"
                : item.label.includes("hosting")
                  ? "hosting-apply"
                  : item.label.includes("Kubernetes") || item.label.includes("k8s")
                    ? "k8s-apply"
                    : "iac-apply",
        title: item.label,
        details: `Saved plan awaiting approval (${item.label}).`,
        planHash: item.hash,
        allowDestroy: extra?.allowDestroy === true,
        needsConfirm: extra?.confirmPhrase !== undefined || extra?.allowDestroy === true,
        ...(extra?.confirmPhrase === undefined ? {} : { confirmPhrase: extra.confirmPhrase }),
        approved: false,
      });
    }
    this.addNextStep(`Review the plan above and run: ${approveCommand}`);
  }

  /** Wraps `handler` so every approval request and decision (or thrown error) is recorded. */
  wrapApprovalHandler(handler: ApprovalHandler): ApprovalHandler {
    return {
      request: async (request: ApprovalRequest): Promise<ApprovalDecision> => {
        try {
          const decision = await handler.request(request);
          this.recordApproval(request, decision);
          return decision;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.recordApproval(request, {
            approved: false,
            approver: "error",
            decidedAt: this.clock.now().toISOString(),
            reason: firstLineOf(message, this.redactor),
          });
          throw error;
        }
      },
    };
  }

  /** Records the plans that can only be made once this run's are applied. */
  recordMorePlans(plans: readonly RunReportMorePlan[]): void {
    this.morePlans = plans;
  }

  /** Builds and atomically writes `report.json` when `filePath` was configured. */
  async finalize(outcome: { exitCode: number; error?: unknown }): Promise<RunReport | undefined> {
    if (this.filePath === undefined) return undefined;
    const finishedAt = this.clock.now().toISOString();
    const costEntries =
      this.costsFile === undefined
        ? []
        : (await new CostLedger(this.costsFile, this.clock).entries()).slice(
            this.initialCostEntries,
          );
    const costs = summarizeRunCosts(costEntries);
    const hasPendingPlan = this.plans.some((plan) => !plan.approved);

    let status: RunReportStatus;
    let failure: RunReportFailure | undefined;

    const rootError =
      outcome.error instanceof CliExit && outcome.error.cause !== undefined
        ? outcome.error.cause
        : outcome.error;

    if (outcome.exitCode === 0 && outcome.error === undefined) {
      status = this.planOnly && hasPendingPlan ? "needs-approval" : "ok";
    } else if (
      isUserFacingError(rootError) &&
      APPROVAL_WAIT_CODES.has(rootError.code) &&
      hasPendingPlan
    ) {
      status = "needs-approval";
      if (rootError.hint) this.addNextStep(rootError.hint);
    } else {
      status = "failed";
      failure = this.buildFailure(rootError, outcome.exitCode);
      if (failure.hint) this.addNextStep(failure.hint);
    }

    const report: RunReport = {
      schemaVersion: RUN_REPORT_SCHEMA_VERSION,
      op: this.op,
      ...(this.app === undefined ? {} : { app: this.app }),
      environment: this.environment,
      opscrewVersion: this.version,
      startedAt: this.startedAt,
      finishedAt,
      status,
      ...(this.summary === undefined ? {} : { summary: this.summary }),
      plans: this.plans,
      changes: this.changes,
      secrets: [...(this.sealedSecrets?.entries() ?? []), ...this.otherSecrets],
      deletedSecrets: [...(this.sealedSecrets?.deletedEntries() ?? [])],
      costs,
      ...(this.pullRequest === undefined ? {} : { pullRequest: this.pullRequest }),
      ...(this.verify === undefined ? {} : { verify: this.verify }),
      ...(failure === undefined ? {} : { failure }),
      ...(this.joinRequest === undefined ? {} : { joinRequest: this.joinRequest }),
      ...(this.mailTest === undefined ? {} : { mailTest: this.mailTest }),
      ...(this.morePlans.length === 0 ? {} : { morePlans: [...this.morePlans] }),
      nextSteps: this.nextSteps,
    };

    return writeRunReport(this.filePath, report, this.redactor);
  }

  private buildFailure(error: unknown, exitCode: number): RunReportFailure {
    if (error instanceof CommanderError) {
      return {
        code: "CLI_USAGE",
        step: this.op,
        firstLine: firstLineOf(error.message, this.redactor),
      };
    }
    if (isUserFacingError(error)) {
      return {
        code: error.code,
        step: this.op,
        firstLine: firstLineOf(error.message, this.redactor),
        ...(error.hint === undefined ? {} : { hint: this.redactor.redact(error.hint) }),
      };
    }
    if (error instanceof CliExit) {
      return {
        code: exitCode === 1 ? "REFUSED" : "FAILED",
        step: this.op,
        firstLine: `Command exited with code ${exitCode}.`,
      };
    }
    const message =
      error instanceof Error ? error.message : String(error ?? `Exit code ${exitCode}`);
    return {
      code: "UNEXPECTED",
      step: this.op,
      firstLine: firstLineOf(message, this.redactor),
    };
  }
}
