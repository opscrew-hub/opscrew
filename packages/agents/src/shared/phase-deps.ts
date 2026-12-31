import type {
  ApprovalHandler,
  ApprovalStore,
  Clock,
  CommandRunner,
  FetchLike,
  Reporter,
  SealedSecretSink,
} from "@opscrew/contracts";
import {
  ApprovalGate,
  CostLedger,
  claimLocalState,
  JsonlApprovalStore,
  JsonlAuditLog,
  ProjectStateStore,
  prepareProjectHome,
  type Redactor,
  requireOwnLocalState,
  resolveProjectPaths,
} from "@opscrew/core";
import type { PhaseDeps } from "../context";

/** What {@link buildPhaseDeps} builds the phase's collaborators from. */
export interface PhaseDepsInput {
  /** Absolute project directory. */
  root: string;
  env: Record<string, string | undefined>;
  /** Home directory for `~/.opscrew` when `OPSCREW_HOME` is not set (default: the OS's). */
  homedir?: string;
  /**
   * The app the phase acts on (`resolveApp`'s answer): a further app's key; absent: the
   * repository's first app.
   */
  app?: string | undefined;
  /**
   * The app's environment the phase acts on (`resolveEnvironment`'s answer); absent or `prod`:
   * the app's prod.
   */
  environment?: string;
  /**
   * `unused`: the command reads no record of `.opscrew/`, so it goes on where records that came with
   * the repository stop every other one ({@link requireOwnLocalState}).
   */
  localState?: "unused";
  /**
   * The run says it put `.opscrew/` in place itself (`OPSCREW_STATE_RESTORED`), so records Git
   * tracks none of count as this computer's.
   */
  stateRestored?: boolean;
  reporter: Reporter;
  redactor: Redactor;
  /** Answers every approval request of the run. */
  approvalHandler: ApprovalHandler;
  /** Keeps the answers (default: the environment's `.opscrew/approvals.jsonl`). */
  approvalStore?: ApprovalStore;
  runner: CommandRunner;
  fetch: FetchLike;
  clock: Clock;
  interactive: boolean;
  version: string;
  /** Sealed secret sink for GitHub Actions runs (Feature 041). */
  sealedSecrets?: SealedSecretSink;
}

/**
 * The {@link PhaseDeps} of one CLI command or MCP tool call: the paths of the `app`'s (the first
 * app's by default) `environment` (prod's by default), the approval gate in front of
 * `approvalHandler`, and that environment's file-backed approvals, state and cost ledger, with the
 * user's audit log. No model runtime: the CLI adds one when a model may run.
 *
 * Every command and tool gets its deps here, so this is where records in `.opscrew/` that came with
 * the repository stop them, before one is read. Only a command that says it uses none goes on.
 */
export function buildPhaseDeps(input: PhaseDepsInput): PhaseDeps {
  const { env, clock, redactor } = input;
  const prepared = prepareProjectHome(input.root, {
    env,
    ...(input.homedir === undefined ? {} : { homedir: input.homedir }),
  });
  const paths = resolveProjectPaths(input.root, {
    env,
    ...(input.homedir === undefined ? {} : { homedir: input.homedir }),
    ...(input.app === undefined ? {} : { app: input.app }),
    ...(input.environment === undefined ? {} : { environment: input.environment }),
    projectHomeId: prepared.projectHomeId,
    projectId: prepared.projectId,
  });
  claimLocalState(paths, input.stateRestored);
  if (input.localState !== "unused") requireOwnLocalState(paths);
  const audit = new JsonlAuditLog({ dir: paths.auditDir, redact: redactor.redact, clock });
  return {
    paths,
    reporter: input.reporter,
    approvals: new ApprovalGate({
      handler: input.approvalHandler,
      store: input.approvalStore ?? new JsonlApprovalStore(paths.files.approvals),
      audit,
      clock,
    }),
    audit,
    state: new ProjectStateStore(paths.files.state, clock),
    costs: new CostLedger(paths.files.costs, clock),
    runner: input.runner,
    fetch: input.fetch,
    env,
    clock,
    redactor,
    interactive: input.interactive,
    version: input.version,
    ...(input.sealedSecrets === undefined ? {} : { sealedSecrets: input.sealedSecrets }),
  };
}
