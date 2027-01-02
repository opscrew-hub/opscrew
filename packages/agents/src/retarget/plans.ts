import { rm } from "node:fs/promises";
import type {
  ApprovalRecord,
  ApprovalRequest,
  Money,
  PlanSummary,
  ResourceChange,
  ResourceMove,
} from "@opscrew/contracts";
import { isUserFacingError, listText, OpsCrewError, upperFirst } from "@opscrew/core";
import { engineLabel, hashFile } from "@opscrew/iac-engine";
import { DNS_STATE_RENAMES, type RenderedFile } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  applyApprovedPlan,
  type DeletionSession,
  savePlan as saveDeletionPlan,
} from "../destroy/deletion";
import {
  findSavedPlan,
  isMovesOnly,
  type PlanAndApplyOptions,
  planAndApply,
  type SavedPlan,
} from "../provision";
import { savedPlanOf, writePlanSidecar } from "../provision/plan-apply";
import { planStop, serverWords } from "../shared";
import { syncFirewalls } from "../shared/firewalls";
import { applyServerFirewallUpdates, type ServerFirewallRun } from "../shared/server-firewall";
import { leavesBalancer } from "./lost-balancer";
import { forgetGivenUp, leftBy } from "./lost-provider";
import {
  clearPending,
  type MoveAction,
  pendingMatches,
  readPending,
  writePending,
} from "./pending";
import type { MoveSession } from "./session";
import { givenUpServers, isSharedMove, sharedUnused } from "./shared-key";

/** What a plan step needs of a run: a server move's session, or a site move's. */
export type PlanSession = Pick<
  MoveSession,
  "deps" | "services" | "engine" | "dir" | "env" | "plan" | "command" | "approve"
> & {
  /** Present on server move sessions (`MoveSession`), used to reach `module.server_previous`. */
  servers?: MoveSession["servers"];
  /** The old side is given up (`gave-up.ts`). */
  gaveUp?: MoveSession["gaveUp"];
};

/** What a plan step came to. */
export type PlanStep =
  | {
      kind: "applied";
      outputs: Record<string, unknown>;
      planHash: string;
      /** What the applied plan changed. */
      changes: readonly ResourceChange[];
      approval?: ApprovalRecord;
    }
  | { kind: "unchanged"; outputs: Record<string, unknown> }
  | PendingPlan;

/** A plan that waits for `--approve <hash>`, with the flags that go with it. */
export interface PendingPlan {
  kind: "pending";
  planHash: string;
  /** `--confirm <app>`, for a plan that also deletes what a server given up left. */
  flags?: readonly string[];
}

/** A plan ready to apply (its hash), one waiting for `--approve <hash>`, or nothing to change. */
export type PreparedPlan =
  | { kind: "ready"; planHash: string }
  | PendingPlan
  | { kind: "unchanged"; outputs: Record<string, unknown> };

export interface InfraPlanInput {
  action: MoveAction;
  /** The layout's rendered files (checked for engine-specific constructs before planning). */
  files: readonly RenderedFile[];
  /** The plan the policies and the approval describe (default: the session's). */
  deployPlan?: DeployPlan;
  /** Stops (throws) when the plan does more than this step may do. */
  check: (saved: SavedPlan) => void;
  /** Plain-English notes added to the approval details. */
  notes?: readonly string[];
  /**
   * Monthly cost change the approval shows (default: the new server's monthly price, right for
   * the plan that creates it); `null` for a plan that changes nothing billed (DNS switch, restore).
   */
  costDelta?: Money | null;
  /** The next step when the new provider cannot create the server's size in its location. */
  redesignHint?: string;
  /** Awaited after the approval, right before the apply; a throw stops with nothing applied. */
  beforeApply?: () => Promise<void>;
}

/**
 * True for one of the DNS module's one-time state renames ({@link DNS_STATE_RENAMES}: its A or
 * AAAA record to its count's index), which change nothing at Cloudflare.
 */
export function isDnsRecordCountMove(move: ResourceMove): boolean {
  return DNS_STATE_RENAMES.some((rename) => move.from === rename.from && move.to === rename.to);
}

/**
 * A plan check that stops (`PHASE_PRECONDITION`, before any approval) with `lead` and `hint`
 * unless every change is one `change` lets through (a text says what is in the way) and every state
 * move one `move` lets through:
 * without `change` no change is allowed, without `move` no move but the DNS records' one-time
 * rename ({@link isDnsRecordCountMove}), which always passes.
 */
export function planBounded(bounds: {
  lead: string;
  change?: (change: ResourceChange, planJson: unknown) => boolean | string;
  move?: (move: ResourceMove) => boolean;
  hint: string;
}): (saved: Pick<SavedPlan, "changes" | "moves" | "planJson">) => void {
  return (saved) => {
    const problems = [
      ...saved.changes.flatMap((change) => {
        const passes = bounds.change?.(change, saved.planJson);
        if (passes === true) return [];
        const why = typeof passes === "string" ? ` (${passes})` : "";
        return [`${change.action} ${change.address}${why}`];
      }),
      ...(saved.moves ?? [])
        .filter((move) => !isDnsRecordCountMove(move) && bounds.move?.(move) !== true)
        .map((move) => `move ${move.from} → ${move.to}`),
    ];
    if (problems.length > 0) throw planStop(bounds.lead, problems, bounds.hint);
  };
}

/**
 * The phase deps with a reporter that keeps steps and warnings but drops info and success lines:
 * an interactive run plans first (to check the plan) and `planAndApply` prints the plan again
 * with the approval, so it is shown once.
 */
export function quietly(deps: PhaseDeps): PhaseDeps {
  const shown = deps.reporter;
  return {
    ...deps,
    reporter: {
      step: (message) => shown.step(message),
      info: () => undefined,
      success: () => undefined,
      warn: (message) => shown.warn(message),
      error: (message) => shown.error(message),
    },
  };
}

function serverFirewallRun(session: PlanSession, input: InfraPlanInput): ServerFirewallRun {
  const previousHost = session.servers?.from?.ipv4;
  return {
    plan: input.deployPlan ?? session.plan,
    ...(session.services.remote !== undefined ? { remote: session.services.remote } : {}),
    ...(session.services.serverHost !== undefined ? { host: session.services.serverHost } : {}),
    ...(previousHost !== undefined ? { previousHost } : {}),
    // An abort's last plan names the old server `app` again.
    ...(session.gaveUp !== undefined
      ? { lost: input.action === "abort-rename" ? [APP_SERVER] : ["previous"] }
      : {}),
  };
}

/**
 * `input` of a move whose app gave other servers up (`names`): the plan may also delete what those
 * left, with the key only they shared at a provider, or give that key to the new server. Its check
 * doesn't see any of it, and its approval names what goes. Without such a server it stays as it is.
 */
function withGivenUp(
  input: InfraPlanInput,
  plan: DeployPlan,
  names: readonly string[],
): InfraPlanInput {
  if (names.length === 0) return input;
  const unused = sharedUnused(plan);
  return {
    ...input,
    check: (saved) =>
      input.check({
        ...saved,
        changes: saved.changes.filter(
          (change) => leftBy(names, change) === undefined && !isUnused(unused, change),
        ),
        ...(saved.moves === undefined
          ? {}
          : { moves: saved.moves.filter((move) => !isSharedMove(plan, move)) }),
      }),
  };
}

const isUnused = (unused: ReadonlySet<string>, change: ResourceChange): boolean =>
  change.action === "delete" && unused.has(change.address);

/** The approval's line for each server given up whose rest `saved` deletes, and for their key. */
function givenUpNotes(
  saved: Pick<SavedPlan, "changes">,
  plan: DeployPlan,
  names: readonly string[],
): string[] {
  if (names.length === 0) return [];
  const unused = sharedUnused(plan);
  const shared = saved.changes.filter((change) => isUnused(unused, change));
  const rest = names.flatMap((name) => {
    const left = saved.changes.filter(
      (change) => leftBy([name], change) !== undefined || leavesBalancer(name, change),
    );
    if (left.length === 0) return [];
    return [
      `It also deletes what server ${name} left when you gave it up: ${listText(left.map(({ address }) => address))}. None of that holds data.`,
    ];
  });
  if (shared.length === 0) return rest;
  return [
    ...rest,
    `It also deletes ${listText(shared.map(({ address }) => address))}, which no server of the app uses there since you gave ${listText(names.map(serverWords))} up. None of that holds data.`,
  ];
}

function planAndApplyOptions(
  session: PlanSession,
  input: InfraPlanInput,
  names: readonly string[],
): PlanAndApplyOptions {
  const { notes = [] } = input;
  return {
    engine: session.engine,
    dir: session.dir,
    env: session.env,
    deployPlan: input.deployPlan ?? session.plan,
    files: input.files,
    command: session.command,
    phase: "retarget",
    firewalls: session.services.firewalls,
    serverFirewall: serverFirewallRun(session, input),
    ...(names.length > 0
      ? {
          approvalNotes: (saved: SavedPlan) => [
            ...notes,
            ...givenUpNotes(saved, session.plan, names),
          ],
        }
      : notes.length > 0
        ? { approvalNotes: notes }
        : {}),
    ...(input.costDelta !== undefined ? { costDelta: input.costDelta } : {}),
    ...(input.redesignHint !== undefined ? { redesignHint: input.redesignHint } : {}),
    ...(input.beforeApply !== undefined ? { beforeApply: input.beforeApply } : {}),
  };
}

/** Deletes a saved plan and its sidecar so it can never be applied later. */
export async function discardSaved(planFile: string): Promise<void> {
  await rm(planFile, { force: true });
  await rm(`${planFile}.json`, { force: true });
}

/**
 * The saved plan `--approve <hash>` names, when its file still has that hash and was made with
 * this run's engine; otherwise the waiting plan is forgotten and the run stops (nothing changed).
 */
async function approvedSavedPlan(session: PlanSession, planHash: string): Promise<SavedPlan> {
  const { deps } = session;
  let saved: SavedPlan | undefined;
  try {
    saved = await findSavedPlan(deps.paths, planHash, {
      hint: `Run \`${session.command}\` without --approve to plan again, review the plan and approve the new hash.`,
    });
  } catch (error) {
    // A damaged sidecar: forget the waiting plan so the next run plans this step again.
    await clearPending(deps);
    throw error;
  }
  const intact =
    saved !== undefined && (await hashFile(saved.planFile).catch(() => "")) === saved.planHash;
  if (saved !== undefined && intact && saved.engine.name === session.engine.info.name) {
    return saved;
  }
  await clearPending(deps);
  const why =
    saved === undefined || !intact
      ? "is missing or was changed after it was saved"
      : `was made with ${engineLabel(saved.engine.name)}, but this run uses ${engineLabel(session.engine.info.name)}`;
  throw new OpsCrewError(
    "PLAN_HASH_MISMATCH",
    `The plan you approved (hash ${planHash}) ${why}, so OpsCrew will not apply it. Nothing was changed.`,
    {
      hint: `Run \`${session.command}\` without --approve to plan again, review the plan and approve the new hash.`,
    },
  );
}

/**
 * The saved plan of `action` that `--approve <hash>` names, re-checked with `check` (a plan that
 * fails it is deleted and forgotten), or `undefined` when `--approve` names no plan this step
 * waits for. The approval is used up either way.
 */
async function approvedPending(
  session: PlanSession,
  action: MoveAction,
  check: (saved: SavedPlan) => void,
): Promise<SavedPlan | undefined> {
  const { deps } = session;
  const pending = await readPending(deps);
  if (!pendingMatches(pending, action, session.approve)) return undefined;
  session.approve = undefined;
  const saved = await approvedSavedPlan(session, pending.planHash);
  try {
    check(saved);
  } catch (error) {
    await discardSaved(saved.planFile);
    await clearPending(deps);
    throw error;
  }
  return saved;
}

/**
 * Plans an infrastructure step through `planAndApply` (validation, policies, saved plan), or, with
 * `--approve <hash>` naming the plan this step saved earlier, takes that saved plan. `check` runs
 * before any approval. Interactive runs get a plan ready to apply; non-interactive runs stop with
 * the hash (constitution I: scripts name every plan they apply).
 */
export async function prepareInfraPlan(
  session: PlanSession,
  given: InfraPlanInput,
): Promise<PreparedPlan> {
  const { deps } = session;
  const names = await givenUpServers(session);
  const input = withGivenUp(given, session.plan, names);
  const approved = await approvedPending(session, input.action, input.check);
  if (approved !== undefined) return { kind: "ready", planHash: approved.planHash };
  await forgetGivenUp(session, true);
  const planned = await planAndApply(deps.interactive ? quietly(deps) : deps, {
    ...planAndApplyOptions(session, input, names),
    planOnly: true,
  });
  const saved = planned.plan;
  if (saved === undefined || (saved.changes.length === 0 && !isMovesOnly(saved))) {
    // Nothing to apply, as after a step whose firewall could not be set: it is set again.
    await syncFirewalls(
      {
        deps,
        phase: "retarget",
        command: session.command,
        firewalls: session.services.firewalls,
      },
      planned.outputs,
    );
    const pendingFirewall = planned.serverFirewallPlans?.find((o) =>
      o.plan.steps.some((step) => step.state === "change"),
    );
    if (pendingFirewall !== undefined) {
      if (deps.interactive || session.approve === pendingFirewall.hash) {
        if (session.approve === pendingFirewall.hash) session.approve = undefined;
        await applyServerFirewallUpdates(session.deps, {
          run: serverFirewallRun(session, input),
          planJson: saved?.planJson,
          planOnly: false,
          command: session.command,
          phase: "retarget",
        });
      } else {
        return { kind: "pending", planHash: pendingFirewall.hash };
      }
    }
    return { kind: "unchanged", outputs: planned.outputs };
  }
  try {
    input.check(saved);
  } catch (error) {
    await discardSaved(saved.planFile);
    throw error;
  }
  await writePending(deps, input.action, saved.planHash);
  if (deps.interactive) return { kind: "ready", planHash: saved.planHash };
  const notes = givenUpNotes(saved, session.plan, names);
  for (const note of notes) deps.reporter.info(note);
  return {
    kind: "pending",
    planHash: saved.planHash,
    ...(notes.length > 0 ? { flags: ["--confirm", session.plan.app.name] } : {}),
  };
}

/**
 * Applies a prepared plan through `planAndApply` (approval bound to the hash, then apply). A
 * refused approval keeps the saved plan (`--approve <hash>` can apply it later); any other outcome
 * forgets it.
 */
export async function applyInfraPlan(
  session: PlanSession,
  input: InfraPlanInput,
  planHash: string,
): Promise<{
  outputs: Record<string, unknown>;
  changes: readonly ResourceChange[];
  approval?: ApprovalRecord;
}> {
  try {
    const result = await planAndApply(session.deps, {
      ...planAndApplyOptions(session, input, await givenUpServers(session)),
      approvePlanHash: planHash,
    });
    await clearPending(session.deps);
    return {
      outputs: result.outputs,
      changes: result.plan?.changes ?? [],
      ...(result.approval ? { approval: result.approval } : {}),
    };
  } catch (error) {
    if (!(isUserFacingError(error) && error.code === "APPROVAL_REFUSED")) {
      await clearPending(session.deps);
    }
    throw error;
  }
}

/** {@link prepareInfraPlan} then, when a plan is ready, {@link applyInfraPlan}. */
export async function planThenApply(
  session: PlanSession,
  input: InfraPlanInput,
): Promise<PlanStep> {
  const prepared = await prepareInfraPlan(session, input);
  if (prepared.kind !== "ready") return prepared;
  const applied = await applyInfraPlan(session, input, prepared.planHash);
  return { kind: "applied", planHash: prepared.planHash, ...applied };
}

/** What a deletion step checks and shows of its plan: one just made, or the saved one. */
export type DeletionPlan = Pick<PlanSummary, "engine" | "planFile" | "planHash" | "changes"> & {
  planJson?: unknown;
};

export interface DeletionStepInput {
  action: MoveAction;
  /** Plan file name suffix under `.opscrew/plans/`. */
  suffix: string;
  /** `-var`s of the plan (only variables the layout declares). */
  vars?: Readonly<Record<string, string>>;
  /** Stops (throws) when the plan does more than this step may do. */
  check: (plan: DeletionPlan) => void;
  /** The `iac-apply` approval for the plan (with `allowDestroy` and the app name for deletes). */
  request: (plan: DeletionPlan) => ApprovalRequest;
  /** The error when the approval is refused. */
  refused: (approval: ApprovalRecord, planHash: string) => OpsCrewError;
  allowDestroy: boolean;
  /** The apply in words, e.g. `deleting the old server`. */
  what: string;
  /** Hint after a failed apply. */
  hint: string;
  /**
   * Runs after the approval and before the apply (the shutdown of a server its provider cancels);
   * a throw stops the run with nothing applied.
   */
  beforeApply?: (plan: DeletionPlan) => Promise<void>;
}

/**
 * A plan of a move's deletion (finish or abort): the protection lift or the bounded removal of a
 * server module. Planned with the destroy helpers' `savePlan` (variables allowed), checked before
 * any approval, approved with its own `iac-apply` request (bound to the hash; deletions with
 * `allowDestroy` and the typed app name) and applied with `applyApprovedPlan`. Non-interactive
 * runs stop with the hash; `--approve <hash>` re-checks the saved plan and applies it. The plan
 * file is deleted after any apply attempt; a refused approval keeps it for `--approve`.
 */
export async function deletionStep(
  session: MoveSession,
  del: DeletionSession,
  input: DeletionStepInput,
): Promise<PlanStep> {
  const { deps } = session;
  // The step's plan options, which a plan made again after a connector's cancel reuses.
  const planOptions = input.vars ? { vars: input.vars } : {};
  let summary: DeletionPlan | undefined = await approvedPending(session, input.action, input.check);
  if (summary === undefined) {
    const fresh = await saveDeletionPlan(del, input.suffix, planOptions);
    if (fresh.changes.length === 0) {
      await discardSaved(fresh.planFile);
      return { kind: "unchanged", outputs: {} };
    }
    try {
      input.check(fresh);
    } catch (error) {
      await discardSaved(fresh.planFile);
      throw error;
    }
    await writePlanSidecar(deps, savedPlanOf(fresh, []));
    await writePending(deps, input.action, fresh.planHash);
    if (!deps.interactive) {
      const request = input.request(fresh);
      deps.reporter.info(
        `${request.title}\n${request.details}\nSaved the plan (hash ${fresh.planHash}); nothing was changed.`,
      );
      return { kind: "pending", planHash: fresh.planHash };
    }
    summary = fresh;
  }
  const approval = await deps.approvals.request(input.request(summary));
  if (!approval.approved) throw input.refused(approval, summary.planHash);
  try {
    await deps.approvals.assertApprovedPlan(summary.planHash, {
      allowDestroy: input.allowDestroy,
    });
    await input.beforeApply?.(summary);
    deps.reporter.step(upperFirst(input.what));
    await applyApprovedPlan(del, summary, {
      allowDestroy: input.allowDestroy,
      planOptions,
      what: input.what,
      hint: input.hint,
    });
  } finally {
    await discardSaved(summary.planFile);
    await clearPending(deps);
  }
  return {
    kind: "applied",
    outputs: {},
    planHash: summary.planHash,
    changes: summary.changes,
    approval,
  };
}
