/**
 * `opscrew rollback --resume [--deploy]` (plan.md 4., ADR 0023 D3): ends the pause a rollback set
 * on the environment's deploys, after a `github-settings` approval, which `--yes` grants; with
 * `--deploy` it also deploys its branch's latest commit now.
 */
import { posix } from "node:path";
import {
  applyHostPlan,
  type CrashLoopFacts,
  inspectCrashLoop,
  planCrashLoopRearm,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import {
  checkEnvironmentKey,
  DEPLOY_PAUSED_VARIABLE,
  IMAGES,
  shellQuote,
} from "@opscrew/iac-templates";
import { isCloudTarget, onOneServer } from "@opscrew/plan-schema";
import { NOTHING_CHANGED } from "../promote/shared";
import { approveAndApplyHostPlan, PlanRefusedError } from "../shared";
import {
  clearDeployPause,
  deployPauseOf,
  pinnedText,
  promoteWindowText,
  rotationPauseRefusal,
} from "../shared/deploy-pause";
import { dispatchAndFollow } from "../shared/deploy-run";
import { deployShell } from "../status/certificates";
import { deploysOnTheirOwn } from "../status/deploys";
import type { RollbackResult } from "./index";
import { readPendingRollback } from "./record";
import { type RollbackRun, rollbackRepository } from "./run";
import { commitWords, messageOf } from "./versions";

/**
 * Lightweight read-only probe as the deploy user checking whether `.controllers/paused` exists or
 * `.controllers/crash-loop.state.json` is disarmed, so `rollback --resume` still clears a pause
 * marker even after `scaling.crashLoopRollback` was removed from `plan.yaml`.
 */
async function probeServerPauseOrDisarm(
  remote: RemoteExec,
  app: string,
): Promise<{ paused: boolean; disarmed: boolean } | undefined> {
  const appDir = shellQuote(`/srv/apps/${app}`);
  const cmd = `d=${appDir}; p=no; dis=no; [ -f "$d/.controllers/paused" ] && [ ! -L "$d/.controllers/paused" ] && p=yes; if [ -f "$d/.controllers/crash-loop.state.json" ] && [ ! -L "$d/.controllers/crash-loop.state.json" ] && grep -qE '"disarmed"[[:space:]]*:[[:space:]]*true|"armed"[[:space:]]*:[[:space:]]*false' "$d/.controllers/crash-loop.state.json" 2>/dev/null; then dis=yes; fi; echo "paused:$p disarmed:$dis"`;
  const res = await remote.run(cmd, { timeoutMs: 15_000 });
  if (res.exitCode !== 0) return undefined;
  return {
    paused: /\bpaused:yes\b/.test(res.stdout),
    disarmed: /\bdisarmed:yes\b/.test(res.stdout),
  };
}

/**
 * Checks whether the server holds `.controllers/paused` or a disarmed crash-loop controller and,
 * if so, clears `.controllers/paused` and re-arms the controller via a hash-approved host plan
 * (NO typed phrase and NO `allowDestroy` per ADR 0042 D7).
 */
async function rearmServerCrashLoop(run: RollbackRun): Promise<boolean> {
  const { deps, plan, command, services } = run;
  if (!onOneServer(plan.target.provider)) return false;
  const configured =
    plan.scaling?.crashLoopRollback !== undefined || services.crashLoopHost !== undefined;
  const remote = await deployShell(deps, plan, services);
  if (remote === undefined) {
    if (!configured) return false;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew could not connect to the server over SSH to clear \`.controllers/paused\` and re-arm the crash-loop controller. ${NOTHING_CHANGED}`,
      { hint: `Check SSH access to the server, then run \`${command} --resume\` again.` },
    );
  }
  const rootImage = IMAGES.caddy.ref;
  const privilege = isCloudTarget(plan.target) ? "docker" : "sudo";
  let facts: CrashLoopFacts | undefined;
  if (services.crashLoopHost?.inspect !== undefined) {
    facts = await services.crashLoopHost.inspect(remote, plan.app.name);
    const instance = facts.instances.find((item) => item.app === plan.app.name);
    if (instance === undefined || (!instance.paused && !instance.disarmed)) {
      return false;
    }
  } else {
    const probed = await probeServerPauseOrDisarm(remote, plan.app.name);
    if (probed === undefined) {
      if (!configured) return false;
      facts = await inspectCrashLoop(remote, privilege, rootImage);
      const instance = facts.instances.find((item) => item.app === plan.app.name);
      if (instance === undefined || (!instance.paused && !instance.disarmed)) {
        return false;
      }
    } else if (!probed.paused && !probed.disarmed) {
      return false;
    }
  }
  const rearmPlan = planCrashLoopRearm({ app: plan.app.name, facts });
  const baseApply = services.crashLoopHost?.apply ?? applyHostPlan;
  const outcome = await approveAndApplyHostPlan(deps, {
    plan: rearmPlan,
    remote,
    apply: (r, p, opts) => baseApply(r, p, { ...opts, rootImage }),
    verifyLogin: async () => true,
    title: `Clear deploy pause and re-arm crash-loop controller for "${plan.app.name}"`,
    server: "the server",
    planOf: "re-arming the crash-loop controller",
    upToDate: `The crash-loop controller for "${plan.app.name}" is already armed and not paused.`,
    command: `${command} --resume`,
    phase: "provision",
    // ADR 0042 D7: re-arming changes no bound, so it requires hash approval only (no typed phrase, no allowDestroy).
    secrets: async () => ({}),
    applying: `Clearing deploy pause and re-arming crash-loop controller for "${plan.app.name}"`,
  });
  if (outcome.applied) {
    deps.reporter.success(
      `Cleared .controllers/paused and re-armed the crash-loop controller for "${plan.app.name}".`,
    );
  }
  return outcome.applied;
}

/** How the environment deploys while its deploys are on. */
function deploysOn(run: RollbackRun): string {
  const { plan } = run;
  if (plan.environment?.deploySource?.from === "promote") {
    return `\`opscrew promote --to ${run.environment}\` deploys it`;
  }
  return deploysOnTheirOwn(plan)
    ? `each push to ${plan.cicd.branch} deploys it`
    : `\`opscrew provision${run.flags}\` deploys it`;
}

/**
 * Removes the environment's `rollback` entry from `OPSCREW_DEPLOY_PAUSED` (audited), after a
 * `github-settings` approval; other environments' entries stay. With `deploy`, the approval also
 * names the commit the newest run of its workflow on its branch built, and the workflow is then
 * started there with no inputs (it builds and deploys, with its release command) and followed;
 * that works whether or not the deploys were paused. Refusals, before any change: a rollback
 * run left waiting for a reviewer (the next `opscrew rollback` records it first), a move's window
 * pausing the deploys (`opscrew provision` ends it), and `deploy` for a promoted environment,
 * which has no branch of its own, or on this computer without the local runner, where no
 * workflow deploys. Not paused and no `deploy`: it says so.
 * @throws OpsCrewError `APPROVAL_REFUSED` when the user does not approve, and
 * `dispatchAndFollow`'s errors for the deploy.
 */
export async function resumeDeploys(run: RollbackRun): Promise<RollbackResult> {
  const { deps, options, plan, environment, command, flags, services } = run;
  const deploy = options.deploy === true;
  const github = await rollbackRepository(deps, services);
  const { owner, repo } = github;
  const pending = await readPendingRollback(deps.paths);
  if (pending !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A rollback of ${environment} was left waiting for a required reviewer in GitHub: https://github.com/${owner}/${repo}/actions/runs/${pending.runId}. OpsCrew resumes the deploys only once that rollback is recorded. ${NOTHING_CHANGED}`,
      {
        hint: `Approve or reject that run in GitHub, then run \`${command}\` again to record it; after that, \`${command} --resume${deploy ? " --deploy" : ""}\` resumes the deploys.`,
      },
    );
  }
  const key = checkEnvironmentKey(plan);
  const pause = await deployPauseOf(github, plan);
  if (pause?.reason === "move") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment}'s deploys are paused since ${pause.since} for a move's maintenance window, which \`opscrew provision\` ends, not \`${command} --resume\`. ${NOTHING_CHANGED}`,
      { hint: `Run \`opscrew provision${flags}\` to go on with the move.` },
    );
  }
  if (pause?.reason === "promote") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment}'s deploys are paused since ${pause.since} for ${promoteWindowText(flags)}, not \`${command} --resume\`. ${NOTHING_CHANGED}`,
      { hint: `Run \`opscrew provision${flags}\` to publish them.` },
    );
  }
  if (pause?.reason === "rotation") {
    throw await rotationPauseRefusal(deps, {
      environment,
      pause,
      flags,
      why: `not \`${command} --resume\`. ${NOTHING_CHANGED}`,
    });
  }
  const deploySource = plan.environment?.deploySource;
  if (pause?.reason === "postgres-rebuild") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A PostgreSQL rebuild holds the deploys of ${environment}. Finish or recover it with opscrew provision before resuming deploys.`,
    );
  }
  if (deploy && deploySource?.from === "promote") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment} is promoted from ${deploySource.source}, so it has no branch of its own for --deploy to deploy. ${NOTHING_CHANGED}`,
      {
        hint: `Run \`${command} --resume\`, then \`opscrew promote --to ${environment}\` to deploy what ${deploySource.source} runs.`,
      },
    );
  }
  if (deploy && !deploysOnTheirOwn(plan)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment} runs on this computer without the local runner, so no workflow deploys it and --deploy has nothing to start. ${NOTHING_CHANGED}`,
      {
        hint: `Run \`${command} --resume\` without --deploy if its deploys are paused, then \`opscrew provision${flags}\` to deploy the checked-out commit.`,
      },
    );
  }
  const rearmedController = await rearmServerCrashLoop(run);
  if (pause === undefined && !deploy) {
    if (rearmedController) {
      return { kind: "resumed", wasPaused: true, rearmedController: true };
    }
    deps.reporter.info(
      `${environment}'s deploys are not paused: ${deploysOn(run)}. ${NOTHING_CHANGED}`,
    );
    return { kind: "resumed", wasPaused: false };
  }

  // The approval: the pause removed, and with --deploy the run started.
  const branch = plan.cicd.branch;
  const workflowFile = posix.basename(plan.cicd.workflowPath);
  const lines: string[] = [];
  if (pause !== undefined) {
    lines.push(
      `OpsCrew removes ${key} from the repository variable ${DEPLOY_PAUSED_VARIABLE} (paused since ${pause.since}: ${pinnedText(pause)}), so ${deploysOn(run)} again.`,
    );
  }
  if (deploy) {
    const [newest] = await github.api.listWorkflowRuns(owner, repo, {
      workflowFile,
      branch,
      perPage: 1,
    });
    const built =
      newest === undefined
        ? `${branch}'s latest commit`
        : commitWords(newest.headSha, messageOf(deps, newest.headCommit));
    lines.push(
      `It also starts ${workflowFile} on ${branch} now: it builds ${built} and deploys it${plan.app.releaseCommand !== undefined ? ", with its release command" : ""}.`,
    );
  }
  lines.push("Other environments' entries stay as they are.");
  const approval = await deps.approvals.request({
    kind: "github-settings",
    title:
      pause !== undefined
        ? `Resume the deploys of ${key}`
        : `Deploy ${branch} to ${environment} now`,
    details: lines.join("\n"),
  });
  const again = `${command} --resume${deploy ? " --deploy" : ""}`;
  if (!approval.approved) {
    throw new PlanRefusedError({
      plan: pause !== undefined ? `resume of ${key}'s deploys` : `deploy of ${branch}`,
      ...(approval.reason ? { reason: approval.reason } : {}),
      unchanged: NOTHING_CHANGED,
      hint: `Run \`${again}\` again when you want it; in a script, add --yes.`,
    });
  }
  if (pause !== undefined) {
    await clearDeployPause(deps, github, plan, "rollback");
    deps.reporter.success(`${environment}'s deploys are on: ${deploysOn(run)} again.`);
  }
  if (!deploy) {
    return {
      kind: "resumed",
      wasPaused: true,
      ...(rearmedController ? { rearmedController: true } : {}),
    };
  }

  deps.reporter.step(`Starting ${workflowFile} on ${branch}`);
  const { status, runUrl, headSha } = await dispatchAndFollow(deps, github, {
    workflowFile,
    ref: branch,
    inputs: {},
    target: environment,
    command: again,
    detail: `${workflowFile} on ${branch}, deploying its latest commit (resume of ${key})`,
  });
  if (status === "waiting") {
    deps.reporter.warn(
      `${environment}'s deploy run waits in GitHub for a required reviewer: ${runUrl}. Once they approve it, it deploys ${headSha.slice(0, 7)}.`,
    );
  } else {
    deps.reporter.success(`${environment} runs ${headSha.slice(0, 7)} (${runUrl}).`);
  }
  return {
    kind: "resumed",
    wasPaused: pause !== undefined || rearmedController,
    ...(rearmedController ? { rearmedController: true } : {}),
    deployed: { status, runUrl, commit: headSha },
  };
}
