/**
 * `opscrew rollback --resume [--deploy]` (plan.md 4., ADR 0023 D3): ends the pause a rollback set
 * on the environment's deploys, by hand or by the server's crash-loop controller; with `--deploy` it
 * also deploys its branch's latest commit now. One approval covers all of it by one hash: a
 * `github-settings` one, which `--yes` grants too, or a `host-apply` one when the server changes.
 */
import { posix } from "node:path";
import {
  applyHostPlan,
  type CrashLoopFacts,
  hostPlanHash,
  inspectCrashLoop,
  planCrashLoopRearm,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import {
  errorText,
  isPlanHash,
  isUserFacingError,
  OpsCrewError,
  writeFileAtomic,
} from "@opscrew/core";
import {
  checkEnvironmentKey,
  DEPLOY_PAUSED_VARIABLE,
  IMAGES,
  shellQuote,
} from "@opscrew/iac-templates";
import { APP_SERVER, isCloudTarget, onOneServer } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { clearPendingPromotion } from "../promote/record";
import { NOTHING_CHANGED } from "../promote/shared";
import { hasDeployment, PlanRefusedError } from "../shared";
import {
  clearDeployPause,
  deployPauseOf,
  pinnedText,
  promoteWindowText,
  rotationPauseRefusal,
} from "../shared/deploy-pause";
import { deployRunFailure, followDeploy } from "../shared/deploy-run";
import {
  applyApprovedHostPlan,
  describeHostPlan,
  type HostPlanStep,
  hostPlanFile,
} from "../shared/host-plan";
import { readServerRelease } from "../shared/running-release";
import { deployShell } from "../status/certificates";
import { deploysOnTheirOwn } from "../status/deploys";
import { serverShell } from "../status/servers";
import type { RollbackResult } from "./index";
import {
  isRestOfResume,
  PENDING_RESUME_FILE,
  type ResumeParts,
  readPendingRollback,
  resumeHash,
  writePendingResume,
} from "./record";
import { type RollbackRun, rollbackRepository } from "./run";
import { commitWords, messageOf, shortImage } from "./versions";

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
  if (res.exitCode !== 0 || !/\bpaused:(yes|no)\b/.test(res.stdout)) return undefined;
  return {
    paused: /\bpaused:yes\b/.test(res.stdout),
    disarmed: /\bdisarmed:yes\b/.test(res.stdout),
  };
}

/** The re-arming of the server's crash-loop controller: its host plan, and what paused it. */
interface Rearm {
  step: HostPlanStep;
  part: NonNullable<ResumeParts["server"]>;
}

/** What the server says of its controller's pause (read-only), `null` when it can't be read. */
async function readPauseRecord(
  run: RollbackRun,
  remote: RemoteExec,
): Promise<Rearm["part"]["record"]> {
  const read = await readServerRelease(run.plan, remote);
  const found = read?.crashLoop;
  if (found === undefined || (found.paused && found.pause?.pausedAt === undefined)) return null;
  const { pause } = found;
  const record = {
    pausedAt: pause?.pausedAt,
    from: pause?.fromDigest,
    to: pause?.toDigest,
    reason: pause?.reason,
    disarmedReason: found.disarmedReason,
    lastRollbackAt: found.lastRollbackAt,
    rolledBack: found.rolledBackReleases,
    recipe: found.installedRecipeHash,
    image: read?.image,
  };
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

/** What the app's server says: what re-arms its controller, or why it couldn't be read. */
interface ServerLook {
  rearm?: Rearm;
  /** The plan has no crash-loop rollback, and whether the server still has a pause is unknown. */
  unread?: string;
}

/**
 * {@link planServerRearm}, where a server that can't be read is `unread` when the plan has no
 * crash-loop rollback: a controller installed before may still pause the deploys there, so it is
 * never "not paused" (#668). With the rollback in the plan, that stops the command.
 */
async function lookAtServer(run: RollbackRun): Promise<ServerLook> {
  const { plan, services } = run;
  if (!onOneServer(plan.target.provider)) return {};
  const configured =
    plan.scaling?.crashLoopRollback !== undefined || services.crashLoopHost !== undefined;
  // Without a deployment there is no server yet.
  const unread = (why: string): ServerLook => (hasDeployment(plan) ? { unread: why } : {});
  try {
    const look = await planServerRearm(run, configured);
    if (look === "no-login") return unread("this computer has no address or key for it");
    if (look === "no-answer") return unread("it didn't answer");
    return look === undefined ? {} : { rearm: look };
  } catch (error) {
    if (configured || !isUserFacingError(error)) throw error;
    return unread(run.deps.redactor.redact(errorText(error)).replace(/\.$/, ""));
  }
}

/** The app's server over SSH: as `deploy`, or by the login of a server of the user's. */
async function appShell(run: RollbackRun) {
  const { deps, plan, services } = run;
  const deploy = await deployShell(deps, plan, services);
  if (deploy !== undefined) return { remote: deploy, look: deploy, admin: false };
  // Behind a tunnel the deploy user can't log in from here; the user's own login can.
  if (plan.target.provider !== "own") return undefined;
  const { remote, docker } = await serverShell(deps, plan, APP_SERVER, services);
  return { remote, look: docker, admin: true };
}

/**
 * The host plan that clears `.controllers/paused` and re-arms the crash-loop controller, when the
 * server holds the pause or a disarmed controller (read-only; NO typed phrase and NO
 * `allowDestroy` per ADR 0042 D7).
 */
async function planServerRearm(
  run: RollbackRun,
  configured: boolean,
): Promise<Rearm | "no-login" | "no-answer" | undefined> {
  const { plan, command, services } = run;
  const shell = await appShell(run);
  if (shell === undefined) {
    if (!configured) return "no-login";
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew could not connect to the server over SSH to clear \`.controllers/paused\` and re-arm the crash-loop controller. ${NOTHING_CHANGED}`,
      { hint: `Check SSH access to the server, then run \`${command} --resume\` again.` },
    );
  }
  const { remote, look, admin } = shell;
  const rootImage = IMAGES.caddy.ref;
  const privilege = isCloudTarget(plan.target) ? "docker" : "sudo";
  let facts: CrashLoopFacts | undefined;
  if (services.crashLoopHost?.inspect !== undefined) {
    facts = await services.crashLoopHost.inspect(remote, plan.app.name);
    const instance = facts.instances.find((item) => item.app === plan.app.name);
    if (instance === undefined || (!instance.paused && !instance.disarmed)) {
      return undefined;
    }
  } else {
    const probed = await probeServerPauseOrDisarm(look, plan.app.name);
    if (probed === undefined) {
      if (!configured) return "no-answer";
      facts = await inspectCrashLoop(remote, privilege, rootImage);
      const instance = facts.instances.find((item) => item.app === plan.app.name);
      if (instance === undefined || (!instance.paused && !instance.disarmed)) {
        return undefined;
      }
    } else if (!probed.paused && !probed.disarmed) {
      return undefined;
    }
  }
  const rearmPlan = planCrashLoopRearm({ app: plan.app.name, facts });
  const baseApply = services.crashLoopHost?.apply ?? applyHostPlan;
  return {
    step: {
      plan: rearmPlan,
      remote,
      apply: (r, p, opts) => baseApply(r, p, { ...opts, ...(admin ? {} : { rootImage }) }),
      verifyLogin: async () => true,
      title: `Clear deploy pause and re-arm crash-loop controller for "${plan.app.name}"`,
      server: "the server",
      planOf: "re-arming the crash-loop controller",
      upToDate: `The crash-loop controller for "${plan.app.name}" is already armed and not paused.`,
      command: `${command} --resume`,
      phase: "provision",
      secrets: async () => ({}),
      applying: `Clearing deploy pause and re-arming crash-loop controller for "${plan.app.name}"`,
    },
    part: { hostPlan: hostPlanHash(rearmPlan), record: await readPauseRecord(run, remote) },
  };
}

/** What the server's controller did, as the approval shows it. */
function pauseRecordText(record: Rearm["part"]["record"]): string {
  if (record === null) {
    return "The crash-loop controller on the server is paused or disarmed. OpsCrew couldn't read when and why, so only a terminal can approve this.";
  }
  const { pausedAt, from, to, reason, disarmedReason, recipe, image } = record;
  const release = (ref: string | undefined) =>
    ref ? shortImage(ref).replace(/[^!-~]/g, "") : "an unknown release";
  return [
    pausedAt === undefined
      ? "The crash-loop controller on the server is disarmed"
      : `The crash-loop controller on the server paused the deploys at ${formatUtc(pausedAt)}, going back from ${release(from)} to ${release(to)}`,
    ...[reason, disarmedReason].filter((text) => text !== undefined).map((text) => ` (${text})`),
    `. The server runs ${release(image)}`,
    recipe === undefined ? "." : `; the controller's recipe is sha256:${recipe.slice(0, 12)}.`,
  ].join("");
}

const HASH_TAIL = /\nResume hash: ([0-9a-f]{64})$/;

/**
 * True for the approval of a `--resume` that changes only the Git host's setting or starts a
 * deploy: a hash-bound `github-settings` request that ends with its own hash. `--approve <hash>`
 * grants it, as `--yes` does. One with a host plan is a `host-apply`, which `--yes` never grants.
 */
export function isResumeRequest(request: ApprovalRequest): boolean {
  return (
    request.kind === "github-settings" &&
    isPlanHash(request.planHash) &&
    HASH_TAIL.exec(request.details)?.[1] === request.planHash &&
    request.allowDestroy !== true &&
    request.confirmPhrase === undefined
  );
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
 * Clears the pause of the server's crash-loop controller and re-arms it, then removes the
 * environment's `rollback` entry from `OPSCREW_DEPLOY_PAUSED` (both audited), after one approval of
 * all of it by its hash; other environments' entries stay. With `deploy`, the approval also
 * names the commit at its branch's head (read again once approved: a push meanwhile refuses), and
 * the workflow is then
 * started there with no inputs (it builds and deploys, with its release command) and followed;
 * that works whether or not the deploys were paused. Refusals, before any change: a rollback
 * run left waiting for a reviewer (the next `opscrew rollback` records it first), a move's window
 * pausing the deploys (`opscrew provision` ends it), and `deploy` for a promoted environment,
 * which has no branch of its own, or on this computer without the local runner, where no
 * workflow deploys; and, with nothing else paused or with `deploy`, a server that can't be read.
 * Not paused and no `deploy`: it says so, once the server answered. Another pause is still lifted
 * beside a server that can't be read, and then the command ends with an error that says so.
 * One that stopped halfway goes on with the rest: by the same hash on the same computer
 * ({@link isRestOfResume}), or by a new approval of what is left.
 * @throws OpsCrewError `PLAN_NOT_APPROVED` when `approveHash` names another resume,
 * `APPROVAL_REFUSED` when the user does not approve, both before any change, and
 * `followDeploy`'s errors for the deploy.
 */
export async function resumeDeploys(run: RollbackRun): Promise<RollbackResult> {
  const { deps, options, plan, environment, command, flags, services } = run;
  const deploy = options.deploy === true;
  const github = await rollbackRepository(deps, services);
  const { owner, repo } = github;
  const pending = await readPendingRollback(deps.paths);
  if (pending !== undefined) {
    const lost = pending.lost === true;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${lost ? `OpsCrew lost track of a rollback of ${environment} in GitHub` : `A rollback of ${environment} was left waiting for a required reviewer in GitHub`}: https://github.com/${owner}/${repo}/actions/runs/${pending.runId}. OpsCrew resumes the deploys only once that rollback is recorded. ${NOTHING_CHANGED}`,
      {
        hint: `${lost ? "Let that run end" : "Approve or reject that run in GitHub"}, then run \`${command}\` again to record it; after that, \`${command} --resume${deploy ? " --deploy" : ""}\` resumes the deploys.`,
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
      plan,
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
  const { rearm, unread } = await lookAtServer(run);
  const unreadText = `OpsCrew couldn't read the server (${unread}), so it doesn't know whether a crash-loop rollback, which the plan doesn't have any more, still pauses ${environment}'s deploys there.`;
  if (unread !== undefined && (pause === undefined || deploy)) {
    throw new OpsCrewError("PHASE_PRECONDITION", `${unreadText} ${NOTHING_CHANGED}`, {
      hint: `Check SSH access to the server, then run \`${command} --resume${deploy ? " --deploy" : ""}\` again.${pause !== undefined ? ` Without --deploy, it lifts the pause in ${DEPLOY_PAUSED_VARIABLE} meanwhile.` : ""}`,
    });
  }
  if (pause === undefined && rearm === undefined && !deploy) {
    deps.reporter.info(
      `${environment}'s deploys are not paused: ${deploysOn(run)}. ${NOTHING_CHANGED}`,
    );
    return { kind: "resumed", wasPaused: false };
  }

  // The approval, one for all of it: the server's controller, the pause removed, the run started.
  const branch = plan.cicd.branch;
  const workflowFile = posix.basename(plan.cicd.workflowPath);
  const parts: ResumeParts = { environment: key, repository: `${owner}/${repo}` };
  const lines: string[] = [];
  if (rearm !== undefined) {
    parts.server = rearm.part;
    lines.push(
      pauseRecordText(rearm.part.record),
      describeHostPlan(rearm.step.plan, rearm.part.hostPlan, rearm.step.planOf),
    );
  }
  if (pause !== undefined) {
    parts.setting = pause;
    lines.push(
      `OpsCrew removes ${key} from the repository variable ${DEPLOY_PAUSED_VARIABLE} (paused since ${pause.since}: ${pinnedText(pause)}), ${unread === undefined ? `so ${deploysOn(run)} again` : "which lifts that pause alone"}.`,
      "Other environments' entries stay as they are.",
      ...(unread === undefined ? [] : [unreadText]),
    );
  }
  let head: string | undefined;
  if (deploy) {
    // The branch itself: a push can start no run (`[skip ci]`), or its run isn't listed yet.
    head = await github.api.branchHead(owner, repo, branch);
    if (head === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `GitHub has no branch ${branch} in ${owner}/${repo}, so --deploy has nothing to build. ${NOTHING_CHANGED}`,
        {
          hint: `Push ${branch}, or run \`${command} --resume\` without --deploy.`,
        },
      );
    }
    const [newest] = await github.api.listWorkflowRuns(owner, repo, {
      workflowFile,
      branch,
      perPage: 1,
    });
    const { releaseCommand } = plan.app;
    parts.deploy = {
      workflow: workflowFile,
      branch,
      ...(releaseCommand !== undefined ? { releaseCommand } : {}),
      ...(newest !== undefined ? { newestRun: newest.id } : {}),
      commit: head,
    };
    const built = commitWords(
      head,
      newest?.headSha === head ? messageOf(deps, newest.headCommit) : undefined,
    );
    lines.push(
      `It also starts ${workflowFile} on ${branch} now: it builds ${built} and deploys it${releaseCommand !== undefined ? ", with its release command" : ""}.`,
    );
  }
  const again = `${command} --resume${deploy ? " --deploy" : ""}`;
  const current = resumeHash(parts);
  const given = options.approveHash?.toLowerCase();
  const hash =
    given !== undefined && (await isRestOfResume(deps.paths, given, parts)) ? given : current;
  lines.push(`Resume hash: ${hash}`);
  const details = lines.join("\n");
  // Before the hash is checked, as `promote` does: a script asks nobody, so nothing else shows it.
  deps.reporter.info(details);
  if (given !== undefined && (given !== hash || rearm?.part.record === null)) {
    throw new OpsCrewError(
      "PLAN_NOT_APPROVED",
      given === hash
        ? `OpsCrew couldn't read what paused the deploys on the server, so it can't tell whether this is the pause you approved. ${NOTHING_CHANGED}`
        : `The resume you approved (${given}) is not this one: the pause, what runs or what --deploy deploys changed since you reviewed it. ${NOTHING_CHANGED}`,
      {
        hint:
          rearm?.part.record === null
            ? `Run \`${again}\` in a terminal to approve it there.`
            : `Review the resume above; to apply it, run: \`${again} --approve ${hash}\``,
      },
    );
  }
  const approval = await deps.approvals.request({
    // `--yes` grants a change of the setting, never one on a server.
    kind: rearm !== undefined ? "host-apply" : "github-settings",
    title:
      pause !== undefined
        ? `Resume the deploys of ${key}`
        : rearm !== undefined
          ? rearm.step.title
          : `Deploy ${branch} to ${environment} now`,
    details,
    planHash: hash,
  });
  if (!approval.approved) {
    throw new PlanRefusedError({
      plan:
        pause !== undefined || rearm !== undefined
          ? `resume of ${key}'s deploys`
          : `deploy of ${branch}`,
      ...(approval.reason ? { reason: approval.reason } : {}),
      unchanged: NOTHING_CHANGED,
      hint:
        rearm?.part.record === null
          ? `Run \`${again}\` in a terminal to approve it there.`
          : `Run \`${again}\` again when you want it; in a script, run \`${again} --approve ${hash}\`${rearm === undefined ? ", or add --yes" : ""}.`,
    });
  }

  // Somebody may have pushed while the user decided: that commit has no approval.
  if (head !== undefined) {
    const now = await github.api.branchHead(owner, repo, branch);
    if (now !== head) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Somebody pushed to ${branch} while you decided: --deploy would deploy ${now?.slice(0, 7) ?? "nothing"}, not the commit you approved (${head.slice(0, 7)}). ${NOTHING_CHANGED}`,
        { hint: `Run \`${again}\` again to see what it deploys now.` },
      );
    }
  }

  // Until it is done, the same hash finishes it, whatever step it stopped at.
  if (hash === current) await writePendingResume(deps.paths, parts);
  const done = () => clearPendingPromotion(deps.paths, PENDING_RESUME_FILE);
  let rearmedController = false;
  if (rearm !== undefined) {
    const { plan: hostPlan } = rearm.step;
    await writeFileAtomic(
      hostPlanFile(deps.paths, rearm.part.hostPlan),
      `${JSON.stringify(hostPlan, null, 2)}\n`,
    );
    const outcome = await applyApprovedHostPlan(deps, rearm.step, {
      hash: rearm.part.hostPlan,
      changes: hostPlan.steps.filter((step) => step.state === "change"),
      approval,
      approvedAs: hash,
    });
    rearmedController = outcome.applied;
    if (rearmedController) {
      deps.reporter.success(
        `Cleared .controllers/paused and re-armed the crash-loop controller for "${plan.app.name}".`,
      );
    }
  }
  if (pause !== undefined) {
    if (!(await clearDeployPause(deps, github, plan, "rollback", pause.since))) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The pause of ${key} in ${DEPLOY_PAUSED_VARIABLE} changed while OpsCrew resumed the deploys, so OpsCrew left it as it is.`,
        { hint: `Run \`${again}\` again to see what pauses them now.` },
      );
    }
    if (unread !== undefined) {
      await done();
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The pause of ${key} in ${DEPLOY_PAUSED_VARIABLE} is lifted. ${unreadText} If it does, the server goes on refusing deploys.`,
        {
          hint: `Check SSH access to the server, then run \`${command} --resume\` again to look there.`,
        },
      );
    }
    deps.reporter.success(`${environment}'s deploys are on: ${deploysOn(run)} again.`);
  }
  if (!deploy) {
    await done();
    return {
      kind: "resumed",
      wasPaused: true,
      ...(rearmedController ? { rearmedController: true } : {}),
    };
  }

  // A push in the seconds between that read and the run's start.
  const sayOther = (built: string) => {
    if (head === undefined || built === head) return;
    deps.reporter.warn(
      `The run builds ${built.slice(0, 7)}, not the commit you approved (${head.slice(0, 7)}): somebody pushed to ${branch} before it started.`,
    );
  };
  deps.reporter.step(`Starting ${workflowFile} on ${branch}`);
  const { status, runUrl, headSha } = await followDeploy(deps, plan, github, {
    workflowFile,
    ref: branch,
    inputs: {},
    target: environment,
    command: again,
    detail: `${workflowFile} on ${branch}, deploying its latest commit (resume of ${key})`,
    waits: `${environment} still runs what it ran`,
    unknown: "OpsCrew doesn't count it as deployed",
    next: `Then run \`${again}\` again.`,
    sleep: services.sleep,
  }).catch(async (error: unknown) => {
    // Only a start GitHub refused surely deployed nothing: any other needs a new approval.
    const failure = deployRunFailure(error);
    if (failure.kind === "refused") throw error;
    await done();
    if (failure.runId !== undefined) {
      const ran = await github.api
        .getWorkflowRun(owner, repo, failure.runId)
        .catch(() => undefined);
      if (ran !== undefined) sayOther(ran.headSha);
    }
    throw error;
  });
  await done();
  sayOther(headSha);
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
