/**
 * Feature 121: decides whether `opscrew values set` / `unset` with `--redeploy` waits for a
 * pull/merge request or deploys right away, inspects open OpsCrew pull/merge requests targeting
 * the environment's deploy branch, checks whether merging triggers a deploy on path-filtered
 * hosts, and formats honest approval and post-publish next-step messages.
 */
import type { GitClient } from "@opscrew/connector-github";
import { isUserFacingError, listText } from "@opscrew/core";
import { PIPELINE_FACTS } from "@opscrew/iac-templates";
import { CICD_HOSTS, type DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { followsBranch, workflowBranch } from "../environments/branches";
import {
  type BranchGitHub,
  DEPLOY_SETUP_BRANCH,
  isRecoveryCopyPath,
  type PublishResult,
} from "../provision/publish";
import { pushStartsRun, workflowPushPaths } from "../provision/push-paths";
import { copyPath } from "../secrets/files";
import { appBranchNames } from "../shared/app-branches";

/** One open OpsCrew pull or merge request targeting this environment's deploy branch. */
export interface InspectedPullRequest {
  branch: string;
  url: string;
  number: number;
  base: string;
  /** Changed paths relative to `base`, when readable locally; undefined when unfetched/unreadable. */
  changed?: readonly string[];
  /** True when every changed path is a recovery-copy file ({@link isRecoveryCopyPath}). */
  recoveryCopyOnly: boolean;
  /** Present when the PR's diff could not be read locally (unfetched commit or shallow clone). */
  unreadableReason?: "unfetched";
}

export type RedeployMode = "no-redeploy" | "wait-for-pr" | "deploy-now";

export type RedeployReason =
  | "plan-changed"
  | "open-pr-changes"
  | "open-pr-unfetched"
  | "multiple-open-prs";

/** Result of {@link decideRedeploy}. */
export interface RedeployDecision {
  mode: RedeployMode;
  /** True when `--redeploy-now` forced an immediate deploy despite waiting changes. */
  forced: boolean;
  /**
   * Whether merging the pull/merge request starts a deploy automatically (always `true` when
   * `CICD_HOSTS[provider].filtersPaths === false`; on path-filtered hosts, evaluated against the
   * merge-result workflow's `on.push.paths`).
   */
  willMergeDeploy: boolean;
  /** Open OpsCrew pull/merge requests targeting `workflowBranch` that cause waiting (or all of them when several are open). */
  waitingPrs: readonly InspectedPullRequest[];
  /** All open OpsCrew pull/merge requests targeting `workflowBranch` (including recovery-copy-only). */
  openPrs: readonly InspectedPullRequest[];
  /** Why wait mode applies (or was overridden by `--redeploy-now`). */
  reasons: readonly RedeployReason[];
}

/**
 * Reads `on.push.paths` of the workflow at `plan.cicd.workflowPath` when the Git host filters
 * pushes by path (`CICD_HOSTS[provider].filtersPaths === true`); returns `undefined` otherwise.
 */
export async function readWorkflowPushPaths(
  root: string,
  plan: Pick<DeployPlan, "cicd">,
): Promise<string[] | undefined> {
  if (!CICD_HOSTS[plan.cicd.provider].filtersPaths) return undefined;
  return workflowPushPaths(root, plan.cicd.workflowPath);
}

/**
 * Inspects open OpsCrew pull/merge requests for this app targeting this environment's
 * `workflowBranch` (ignoring other apps' `opscrew/deploy-setup-<key>` branches and ignoring open
 * PRs targeting a different branch).
 */
export async function inspectOpenPullRequests(
  deps: Pick<PhaseDeps, "paths" | "runner"> & { reporter?: PhaseDeps["reporter"] },
  git: Pick<GitClient, "currentBranch" | "remoteBranchSha" | "isAncestor"> & {
    remoteBranchesWithPrefix?: GitClient["remoteBranchesWithPrefix"];
  },
  repo: Pick<BranchGitHub, "owner" | "repo" | "defaultBranch" | "api">,
  plan: Pick<DeployPlan, "app" | "cicd" | "environment">,
): Promise<InspectedPullRequest[]> {
  const base = workflowBranch(plan, repo.defaultBranch);
  const allowedNames = appBranchNames(DEPLOY_SETUP_BRANCH, plan.app.key);
  const allowed = new Set(allowedNames);
  const order = new Map(allowedNames.map((name, index) => [name, index]));
  const prefix = allowedNames[0] as string;
  const current = await git.currentBranch();

  let candidates: Array<{ branch: string; sha: string }>;
  if (typeof git.remoteBranchesWithPrefix === "function") {
    try {
      candidates = (await git.remoteBranchesWithPrefix(prefix))
        .filter((entry) => allowed.has(entry.branch))
        .sort((a, b) => (order.get(a.branch) ?? 0) - (order.get(b.branch) ?? 0));
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      deps.reporter?.warn(
        `Could not check the remote for open OpsCrew pull requests (${error instanceof Error ? error.message : String(error)}).`,
      );
      return [];
    }
  } else {
    candidates = [];
    const probe = [...new Set([prefix, ...(allowed.has(current) ? [current] : [])])];
    for (const branch of probe) {
      try {
        const sha = await git.remoteBranchSha(branch);
        if (sha !== undefined) candidates.push({ branch, sha });
      } catch (error) {
        if (!isUserFacingError(error)) throw error;
        deps.reporter?.warn(
          `Could not check the remote for open OpsCrew pull requests (${error instanceof Error ? error.message : String(error)}).`,
        );
        return [];
      }
    }
  }

  if (candidates.length === 0) return [];

  const copy = copyPath(deps.paths);
  const originBase = `refs/remotes/origin/${base}`;
  const baseRef = (await git.isAncestor(originBase, originBase))
    ? originBase
    : (await git.isAncestor(base, base))
      ? base
      : undefined;

  const results: InspectedPullRequest[] = [];
  for (const { branch, sha } of candidates) {
    const open = await repo.api.findOpenPullRequest(repo.owner, repo.repo, branch);
    if (open === undefined) continue;
    if (open.base !== undefined && open.base !== "" && open.base !== base) continue;

    const onBranch = current === branch && (await git.isAncestor(sha, "HEAD"));
    const tip = onBranch ? "HEAD" : (await git.isAncestor(sha, sha)) ? sha : undefined;
    if (tip === undefined || baseRef === undefined) {
      results.push({
        branch,
        url: open.url,
        number: open.number,
        base,
        recoveryCopyOnly: false,
        unreadableReason: "unfetched",
      });
      continue;
    }

    const diff = await deps.runner.run("git", [
      "-C",
      deps.paths.root,
      "diff",
      "--name-only",
      "--no-renames",
      "--relative",
      `${baseRef}...${tip}`,
    ]);
    if (diff.exitCode !== 0) {
      results.push({
        branch,
        url: open.url,
        number: open.number,
        base,
        recoveryCopyOnly: false,
        unreadableReason: "unfetched",
      });
      continue;
    }
    const changed = diff.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    results.push({
      branch,
      url: open.url,
      number: open.number,
      base,
      changed,
      recoveryCopyOnly: changed.every((path) => isRecoveryCopyPath(path, copy)),
    });
  }
  return results;
}

/**
 * True when merging a pull/merge request changing `changedPaths` will start a deploy automatically
 * under the merge-result workflow's `on.push.paths`.
 *
 * - Hosts without push path filters (`filtersPaths === false`) always deploy on merge.
 * - If `changedPaths` is unknown (for example an unfetched PR), returns `true` rather than
 *   claiming the workflow skips it.
 * - If the PR modifies `plan.cicd.workflowPath` itself, merging always starts a deploy because
 *   OpsCrew deploy workflows list themselves in `on.push.paths` (FR-12105).
 */
export function willMergeTriggerDeploy(input: {
  plan: Pick<DeployPlan, "cicd">;
  workflowPaths: readonly string[] | undefined;
  changedPaths: readonly string[] | undefined;
}): boolean {
  if (!CICD_HOSTS[input.plan.cicd.provider].filtersPaths) return true;
  if (input.changedPaths === undefined) return true;
  if (input.changedPaths.includes(input.plan.cicd.workflowPath)) return true;
  return pushStartsRun(input.workflowPaths, input.changedPaths);
}

/**
 * Pure decision function for `opscrew values set` / `unset` redeploy behaviour (FR-12101–FR-12107).
 */
export function decideRedeploy(input: {
  plan: Pick<DeployPlan, "cicd" | "environment">;
  redeploy: boolean;
  redeployNow: boolean;
  planWillChange: boolean;
  copyWillChange: boolean;
  planPath: string;
  copyPath: string;
  openPrs: readonly InspectedPullRequest[];
  workflowPaths: readonly string[] | undefined;
}): RedeployDecision {
  const reasons: RedeployReason[] = [];
  if (input.planWillChange) reasons.push("plan-changed");

  const hasMultiple = input.openPrs.length > 1;
  if (hasMultiple) reasons.push("multiple-open-prs");

  const unfetched = input.openPrs.filter((pr) => pr.unreadableReason === "unfetched");
  if (unfetched.length > 0) reasons.push("open-pr-unfetched");

  const nonRecovery = input.openPrs.filter(
    (pr) => pr.unreadableReason === undefined && !pr.recoveryCopyOnly,
  );
  if (nonRecovery.length > 0) reasons.push("open-pr-changes");

  const waitingPrs = hasMultiple
    ? [...input.openPrs]
    : input.openPrs.filter((pr) => pr.unreadableReason !== undefined || !pr.recoveryCopyOnly);

  const needsWait = reasons.length > 0;
  let mode: RedeployMode;
  let forced = false;
  if (!input.redeploy && !input.redeployNow) {
    mode = "no-redeploy";
  } else if (needsWait && !input.redeployNow) {
    mode = "wait-for-pr";
  } else {
    mode = "deploy-now";
    forced = needsWait && input.redeployNow;
  }

  let changedPaths: string[] | undefined;
  if (input.planWillChange || input.copyWillChange) {
    const predicted = new Set<string>();
    if (input.planWillChange) predicted.add(input.planPath);
    if (input.copyWillChange) predicted.add(input.copyPath);
    for (const pr of input.openPrs) {
      if (pr.changed !== undefined) {
        for (const path of pr.changed) predicted.add(path);
      }
    }
    changedPaths = [...predicted];
  } else if (waitingPrs.length > 0) {
    changedPaths = waitingPrs.some((pr) => pr.changed === undefined)
      ? undefined
      : [...new Set(waitingPrs.flatMap((pr) => pr.changed ?? []))];
  }

  const willMergeDeploy = willMergeTriggerDeploy({
    plan: input.plan,
    workflowPaths: input.workflowPaths,
    changedPaths,
  });

  return { mode, forced, willMergeDeploy, waitingPrs, openPrs: input.openPrs, reasons };
}

/**
 * Formats the redeploy / wait-mode / early-removal lines included in the `github-secrets`
 * approval dialog (FR-12101, FR-12103, FR-12105, FR-12107, FR-12108).
 */
export function redeployApprovalLines(input: {
  plan: DeployPlan;
  branch: string;
  environment: string;
  noun: string;
  workflowLabel: string;
  deploys: string;
  decision: RedeployDecision;
  unsetNames: readonly string[];
  planPath: string;
  /** What names the app and environment on another command: ` --env staging`. */
  flags: string;
}): string[] {
  const { plan, branch, environment, noun, workflowLabel, deploys, decision, planPath, flags } =
    input;
  const unsetSorted = [...input.unsetNames].sort();
  const lines: string[] = [];
  const manualHint = PIPELINE_FACTS[plan.cicd.provider].manualDeployHint(plan, branch);

  if (decision.mode === "deploy-now") {
    if (decision.forced) {
      lines.push(
        `Then ${workflowLabel} is started on ${branch} right away (--redeploy-now), deploying current ${branch} without the ${noun}, which ${deploys}.`,
      );
      if (decision.waitingPrs.length > 0) {
        lines.push(
          `Open ${noun}${decision.waitingPrs.length === 1 ? "" : "s"} not included in this deploy: ${decision.waitingPrs.map((pr) => pr.url).join(", ")}.`,
        );
      }
      if (unsetSorted.length > 0) {
        const one = unsetSorted.length === 1;
        lines.push(
          `Warning: removing ${listText(unsetSorted)} before the ${noun} is merged can break the running app if ${branch} still reads ${one ? "it" : "them"}.`,
        );
      }
    } else {
      lines.push(`Then ${workflowLabel} is started on ${branch}, which ${deploys}.`);
    }
    return lines;
  }

  if (decision.mode === "wait-for-pr") {
    const unfetched = decision.waitingPrs.filter((pr) => pr.unreadableReason === "unfetched");
    if (decision.reasons.includes("multiple-open-prs")) {
      lines.push(
        `No deploy starts now because several OpsCrew ${noun}s targeting ${branch} are open: ${decision.waitingPrs.map((pr) => pr.url).join(", ")}.`,
      );
    } else if (unfetched.length > 0) {
      const first = unfetched[0] as InspectedPullRequest;
      lines.push(
        `No deploy starts now because OpsCrew could not inspect the files in ${first.url} (${first.branch} is not fetched here). Merge ${first.url}, run \`git fetch origin ${first.branch}\` so OpsCrew can inspect it, or pass \`--redeploy-now\` to deploy current ${branch} anyway.`,
      );
    } else if (
      decision.reasons.includes("open-pr-changes") &&
      !decision.reasons.includes("plan-changed")
    ) {
      lines.push(
        `No deploy starts now because ${decision.waitingPrs.map((pr) => pr.url).join(", ")} targeting ${branch} already has waiting changes.`,
      );
    } else {
      lines.push(
        `No deploy starts now because ${planPath} changes and belongs in a ${noun} into ${branch}.`,
      );
    }
    lines.push(
      `Because the values are stored immediately, the app gets them at the merge or the next deploy of ${branch}, whichever comes first.`,
    );
    if (!decision.willMergeDeploy) {
      lines.push(
        `Merging the ${noun} will not start a deploy on its own (the current workflow on ${branch} skips ${planPath}): after merging, ${manualHint}. Run \`opscrew workflows update${flags}\` so future merges deploy automatically.`,
      );
    }
    if (unsetSorted.length > 0) {
      const one = unsetSorted.length === 1;
      lines.push(
        `Warning: ${listText(unsetSorted)} ${one ? "is" : "are"} removed from the stored secrets now, so any deploy of ${branch} before the ${noun} is merged will run without ${listText(unsetSorted)}, which can break the running app if ${branch} still reads ${one ? "it" : "them"}.`,
      );
    }
    return lines;
  }

  // decision.mode === "no-redeploy"
  if (!followsBranch(plan)) {
    lines.push(`The app gets them at its next promotion to ${environment}.`);
    return lines;
  }
  if (decision.reasons.length > 0) {
    lines.push(
      `No deploy starts now. The app gets them at the merge or the next deploy of ${branch}, whichever comes first.`,
    );
    if (!decision.willMergeDeploy) {
      lines.push(
        `Merging the ${noun} will not start a deploy on its own (the current workflow on ${branch} skips ${planPath}): after merging, ${manualHint}. Run \`opscrew workflows update${flags}\` so future merges deploy automatically.`,
      );
    }
    if (unsetSorted.length > 0) {
      const one = unsetSorted.length === 1;
      lines.push(
        `Warning: ${listText(unsetSorted)} ${one ? "is" : "are"} removed from the stored secrets now, so any deploy of ${branch} before the ${noun} is merged will run without ${listText(unsetSorted)}, which can break the running app if ${branch} still reads ${one ? "it" : "them"}.`,
      );
    }
    return lines;
  }
  lines.push("The app gets them at its next deploy.");
  return lines;
}

/** Input for {@link valuesNextStepNote}. */
export interface NextStepNoteInput {
  plan: DeployPlan;
  branch: string;
  flags: string;
  environment: string;
  /** Host change-request noun (`pull request`, `merge request`). */
  noun: string;
  decision: RedeployDecision;
  published?: PublishResult;
  runUrl?: string;
  workflowPaths?: readonly string[] | undefined;
  planChanged: boolean;
  copyChanged: boolean;
  planPath: string;
  copyPath: string;
}

/** Post-publish plain-English summary of when the app gets its updated values. */
export interface NextStepNote {
  lines: string[];
  prUrl?: string;
  waitingForPr: boolean;
  deployAfterMergeCommand?: string;
}

function promoteCommandFor(plan: Pick<DeployPlan, "app">, environment: string): string {
  const app = plan.app.key === undefined ? "" : ` --app ${plan.app.key}`;
  return `opscrew promote${app} --to ${environment}`;
}

/**
 * Builds the final "when the app gets the values" lines after publishing completes (FR-12101,
 * FR-12102, FR-12105, FR-12107, FR-12108). Evaluates `willMergeTriggerDeploy` against
 * `published.changed` when this run published, or against the inspected waiting PR's `changed`
 * paths when this run published nothing.
 */
export function valuesNextStepNote(input: NextStepNoteInput): NextStepNote {
  const {
    plan,
    branch,
    flags,
    environment,
    noun,
    decision,
    published,
    runUrl,
    workflowPaths,
    planChanged,
    copyChanged,
    planPath,
    copyPath: copy,
  } = input;

  // Promoted environments never follow a branch.
  if (!followsBranch(plan)) {
    const promote = promoteCommandFor(plan, environment);
    if (published?.prUrl !== undefined) {
      return {
        lines: [
          `Merge this ${noun} (${published.prUrl}), then run \`${promote}\` so ${environment} gets the new values.`,
        ],
        prUrl: published.prUrl,
        waitingForPr: false,
      };
    }
    if (published !== undefined && published.published && !published.pushed) {
      return {
        lines: [
          `Push branch ${published.branch}, open and merge a ${noun} into ${branch}, then run \`${promote}\` so ${environment} gets the new values.`,
        ],
        waitingForPr: false,
      };
    }
    if (published !== undefined && published.pushed && published.prUrl === undefined) {
      return {
        lines: [
          `Open and merge a ${noun} from ${published.branch} into ${branch}, then run \`${promote}\` so ${environment} gets the new values.`,
        ],
        waitingForPr: false,
      };
    }
    return {
      lines: [
        `The app gets the new values at its next promotion to ${environment} (\`${promote}\`).`,
      ],
      waitingForPr: false,
    };
  }

  // Immediate deploy mode (`--redeploy` with no waiting changes, or `--redeploy-now`).
  if (decision.mode === "deploy-now") {
    const lines: string[] = [];
    const onlyPlanOrRecovery =
      published?.changed !== undefined
        ? published.changed.every((p) => p === planPath || isRecoveryCopyPath(p, copy))
        : !decision.waitingPrs.some((pr) => !pr.recoveryCopyOnly);
    const onlyRecovery =
      published?.changed !== undefined
        ? published.changed.every((p) => isRecoveryCopyPath(p, copy))
        : !planChanged && copyChanged && !decision.waitingPrs.some((pr) => !pr.recoveryCopyOnly);
    if (published?.prUrl !== undefined) {
      if (decision.forced) {
        lines.push(
          onlyPlanOrRecovery
            ? `The deploy of current ${branch} is running${runUrl ? ` (${runUrl})` : ""} without the ${noun}. Merge ${published.prUrl} to update the repository; put \`[skip ci]\` in the merge commit message if you want to skip a second deploy.`
            : `The deploy of current ${branch} is running${runUrl ? ` (${runUrl})` : ""} without the ${noun}. Merge ${published.prUrl} when ready to deploy the ${noun}'s other changes.`,
        );
      } else {
        lines.push(
          onlyRecovery
            ? `The ${noun} ${published.prUrl} holds only the encrypted recovery copy. Merge it when ready; put \`[skip ci]\` in the merge commit message to skip a second deploy.`
            : `The ${noun} ${published.prUrl} also includes other changes. Merge it when ready to deploy them.`,
        );
      }
      return { lines, prUrl: published.prUrl, waitingForPr: false };
    }
    if (published !== undefined && published.published && !published.pushed) {
      lines.push(
        onlyPlanOrRecovery
          ? `The commit stays on ${published.branch}. Push it and open a ${noun} into ${branch} (put \`[skip ci]\` in the merge commit message to skip a second deploy).`
          : `The commit stays on ${published.branch}. Push it and open a ${noun} into ${branch} to deploy the branch's other changes.`,
      );
      return { lines, waitingForPr: false };
    }
    if (published !== undefined && published.pushed && published.prUrl === undefined) {
      lines.push(
        onlyPlanOrRecovery
          ? `Open and merge a ${noun} from ${published.branch} into ${branch} (put \`[skip ci]\` in the merge commit message to skip a second deploy).`
          : `Open and merge a ${noun} from ${published.branch} into ${branch} to deploy the branch's other changes.`,
      );
      return { lines, waitingForPr: false };
    }
    if (decision.forced && decision.waitingPrs.length > 0) {
      lines.push(
        `The deploy of current ${branch} is running${runUrl ? ` (${runUrl})` : ""} without the open ${noun}${decision.waitingPrs.length === 1 ? "" : "s"} (${decision.waitingPrs.map((pr) => pr.url).join(", ")}).`,
      );
      return { lines, prUrl: decision.waitingPrs[0]?.url, waitingForPr: false };
    }
    return { lines, waitingForPr: false };
  }

  // Compute merge-trigger status from published.changed, or waiting PR diff when nothing published.
  let changedForCheck: readonly string[] | undefined;
  if (published?.pushed === true && published.changed !== undefined) {
    changedForCheck = published.changed;
  } else if (decision.waitingPrs.length > 0) {
    changedForCheck = decision.waitingPrs.some((pr) => pr.changed === undefined)
      ? undefined
      : [...new Set(decision.waitingPrs.flatMap((pr) => pr.changed ?? []))];
  } else if (planChanged || copyChanged) {
    changedForCheck = [...(planChanged ? [planPath] : []), ...(copyChanged ? [copy] : [])];
  }

  const willMerge = willMergeTriggerDeploy({
    plan,
    workflowPaths,
    changedPaths: changedForCheck,
  });
  const hostFacts = PIPELINE_FACTS[plan.cicd.provider];
  const manualHint = hostFacts.manualDeployHint(plan, branch);
  const deployAfterMergeCommand = !willMerge
    ? hostFacts.manualDeployCommand?.(plan, branch)
    : undefined;
  const updateWorkflowHint = CICD_HOSTS[plan.cicd.provider].filtersPaths
    ? ` Run \`opscrew workflows update${flags}\` so future ${noun}s deploy on merge.`
    : "";
  const immediateNote = `The values are already stored, so the app gets them at the merge or the next deploy of ${branch}, whichever comes first.`;

  if (decision.mode === "wait-for-pr") {
    const allUrls = [
      ...new Set([
        ...(published?.prUrl !== undefined ? [published.prUrl] : []),
        ...decision.waitingPrs.map((pr) => pr.url),
      ]),
    ];
    const primaryUrl = published?.prUrl ?? decision.waitingPrs[0]?.url;

    // Declined push or PR creation.
    if (
      published !== undefined &&
      published.published &&
      (!published.pushed || published.prUrl === undefined)
    ) {
      const action = !published.pushed
        ? `No deploy was started now. Push branch ${published.branch} and open a ${noun} into ${branch}.`
        : `No deploy was started now. Open a ${noun} from ${published.branch} into ${branch}.`;
      const afterMerge = willMerge
        ? `Merging that ${noun} will deploy the values.`
        : `Merging it will not start a deploy on its own (the workflow on ${branch} skips ${planPath}): after merging, ${manualHint}.${updateWorkflowHint}`;
      return {
        lines: [action, afterMerge, immediateNote],
        ...(primaryUrl !== undefined ? { prUrl: primaryUrl } : {}),
        waitingForPr: true,
        ...(deployAfterMergeCommand !== undefined ? { deployAfterMergeCommand } : {}),
      };
    }

    // Multiple open OpsCrew PRs targeting workflowBranch.
    if (decision.reasons.includes("multiple-open-prs")) {
      const lines = [
        `No deploy was started now because several OpsCrew ${noun}s targeting ${branch} are open: ${allUrls.join(", ")}.`,
        willMerge
          ? `Merge them to deploy the changes. ${immediateNote}`
          : `Merging them will not start a deploy on its own: after merging, ${manualHint}.${updateWorkflowHint} ${immediateNote}`,
      ];
      return {
        lines,
        ...(primaryUrl !== undefined ? { prUrl: primaryUrl } : {}),
        waitingForPr: true,
        ...(deployAfterMergeCommand !== undefined ? { deployAfterMergeCommand } : {}),
      };
    }

    // Unfetched open PR when nothing was published by this run.
    const unfetched = decision.waitingPrs.filter((pr) => pr.unreadableReason === "unfetched");
    if (unfetched.length > 0 && published === undefined) {
      const first = unfetched[0] as InspectedPullRequest;
      return {
        lines: [
          `No deploy was started now because OpsCrew could not inspect the files in ${first.url} (${first.branch} is not fetched here).`,
          `Merge ${first.url}, run \`git fetch origin ${first.branch}\` so OpsCrew can inspect it, or run again with \`--redeploy-now\` to deploy current ${branch} anyway.`,
          immediateNote,
        ],
        prUrl: first.url,
        waitingForPr: true,
      };
    }

    // Published PR or single waiting PR.
    if (primaryUrl !== undefined) {
      return {
        lines: willMerge
          ? [
              `No deploy was started now. Merge this ${noun} to deploy them: ${primaryUrl}`,
              immediateNote,
            ]
          : [
              `No deploy was started now. Merge ${primaryUrl}, then ${manualHint} (the workflow on ${branch} does not deploy on changes to ${planPath} alone).${updateWorkflowHint}`,
              immediateNote,
            ],
        prUrl: primaryUrl,
        waitingForPr: true,
        ...(deployAfterMergeCommand !== undefined ? { deployAfterMergeCommand } : {}),
      };
    }

    return {
      lines: [
        willMerge
          ? `No deploy was started now. ${immediateNote}`
          : `No deploy was started now. After merging, ${manualHint}.${updateWorkflowHint} ${immediateNote}`,
      ],
      waitingForPr: true,
      ...(deployAfterMergeCommand !== undefined ? { deployAfterMergeCommand } : {}),
    };
  }

  // decision.mode === "no-redeploy"
  if (published?.prUrl !== undefined) {
    return {
      lines: willMerge
        ? [
            `Merge this ${noun} to deploy the new values: ${published.prUrl} (they are already stored, so the app gets them at the merge or the next deploy of ${branch}, whichever comes first).`,
          ]
        : [
            `Merge ${published.prUrl}, then ${manualHint} (the workflow on ${branch} does not deploy on changes to ${planPath} alone).${updateWorkflowHint}`,
            `The values are already stored, so any earlier deploy of ${branch} also picks them up.`,
          ],
      prUrl: published.prUrl,
      waitingForPr: false,
      ...(deployAfterMergeCommand !== undefined ? { deployAfterMergeCommand } : {}),
    };
  }
  if (
    published !== undefined &&
    published.published &&
    (!published.pushed || published.prUrl === undefined)
  ) {
    const action = !published.pushed
      ? `Push branch ${published.branch} and open a ${noun} into ${branch} when you are ready.`
      : `Open a ${noun} from ${published.branch} into ${branch} when you are ready.`;
    const afterMerge = willMerge
      ? `Merging it will deploy the values (they are already stored, so any earlier deploy of ${branch} also picks them up).`
      : `After merging, ${manualHint}.${updateWorkflowHint} The values are already stored, so any earlier deploy of ${branch} also picks them up.`;
    return {
      lines: [action, afterMerge],
      waitingForPr: false,
      ...(deployAfterMergeCommand !== undefined ? { deployAfterMergeCommand } : {}),
    };
  }
  if (decision.waitingPrs.length > 0) {
    const urls = decision.waitingPrs.map((pr) => pr.url).join(", ");
    return {
      lines: [
        `An OpsCrew ${noun} into ${branch} is already open (${urls}). The app gets the new values at its merge or the next deploy of ${branch}, whichever comes first.`,
        ...(!willMerge ? [`After merging, ${manualHint}.${updateWorkflowHint}`] : []),
      ],
      prUrl: decision.waitingPrs[0]?.url,
      waitingForPr: false,
      ...(deployAfterMergeCommand !== undefined ? { deployAfterMergeCommand } : {}),
    };
  }
  return {
    lines: [
      `The app gets the new values at its next deploy: a push to ${branch} that changes the app, or \`opscrew values set${flags} --redeploy\` next time.`,
    ],
    waitingForPr: false,
  };
}
