/**
 * The server's runner in a move between two servers (`environment.runner: server`, #774): the label
 * that decides which server takes a deploy follows the move, and never is on two runners. The
 * deploy step takes it off the old server's and installs the new server's; an abort takes it off
 * that one and gives it back; the removed side's registration at GitHub goes with its server.
 */
import { basename } from "node:path";
import {
  ENCRYPTION_TOOLS,
  type EncryptionTool,
  encryptedFile,
  listText,
  OpsCrewError,
} from "@opscrew/core";
import { runnerLabel } from "@opscrew/iac-templates";
import { onOneServer } from "@opscrew/plan-schema";
import { workflowBranch } from "../environments/branches";
import {
  approveLabelMove,
  deleteRegistrations,
  giveLabel,
  isPlatform,
  type LabelSide,
  planLabelMove,
  publicKeyLines,
  readRunnerPublicKey,
  repositoryUrl,
  runnerOfSide,
  runnerRepository,
  serverRunnerName,
  takeLabel,
} from "../runners";
import type { RunnerRepository as GitHubRunners } from "../runners/github";
import { readServerAddresses, updateServerAddresses } from "../shared";
import { deploymentBranchSnapshot } from "../shared/deploy-branch";
import { decryptedFilesOf, toolsByFile } from "../shared/encrypted-files";
import { reasonOf } from "../shared/errors";
import type { MoveServer } from "./removal";
import { type MoveSession, moveOf } from "./session";
import { moveSide, sideTarget, sideWords } from "./sides";
import type { MoveSide } from "./sides/types";
import { ABORT_COMMAND } from "./texts";
import type { RetargetResult } from "./types";

/** Whether the label at GitHub decides where the app's pushes deploy. */
function byLabel({ plan }: Pick<MoveSession, "plan">): boolean {
  return plan.environment?.runner === "server";
}

/** The repository's runners. A move works for GitHub alone, so another platform has none here. */
async function runnersOf(session: MoveSession): Promise<GitHubRunners | undefined> {
  const repository = await runnerRepository(session.deps, session.services);
  return isPlatform(repository) ? undefined : repository;
}

/** A side of the move with its runner's name, from the login's host this computer knows. */
async function labelSide(session: MoveSession, which: MoveServer): Promise<LabelSide> {
  const target = sideTarget(session, which);
  const known: LabelSide = {
    words: sideWords(target, which),
    ...(which === "old" ? { installedEarlier: true } : {}),
  };
  if (!onOneServer(target.provider)) return known;
  try {
    const shell = await moveSide(session, which).shell?.(session);
    return { ...known, name: shell && serverRunnerName(session.plan, shell.host) };
  } catch {
    // The side's address is not known here: its runner is then found by its environment.
    return known;
  }
}

/**
 * The deploy step's part (D10, D11): the new server's runner, installed by its host plan once the
 * old server's lost the label. Before the GitHub secrets are pointed at the new side. Returns a
 * script's stop, or the one for the new runner's key of the encrypted files (D17). A second run changes nothing.
 */
export async function moveRunnerLabel(
  session: MoveSession,
  side: MoveSide,
): Promise<RetargetResult | undefined> {
  if (!byLabel(session) || side.installRunner === undefined) return undefined;
  const repository = await runnersOf(session);
  if (repository === undefined) return undefined;
  const { deps, plan, command } = session;
  const [from, to] = [await labelSide(session, "old"), await labelSide(session, "new")];
  deps.reporter.step(`Moving the deploys to the self-hosted runner on ${to.words}`);
  const label = runnerLabel(plan);
  const first = await planLabelMove(repository, plan, { from, to });
  // Also since an earlier run, which stopped between the two.
  let waiting = !first.listed.some(({ labels }) => labels.includes(label));
  const deploysAgain = moveOf(session).step === "created";
  const firstOnNew = `A push made during the wait may run first on ${to.words}${deploysAgain ? "; the move deploys again after it" : ""}.`;
  // A run that made the new runner's key and then failed told nobody.
  const untold = await keyUntold(session);
  const waits = `No runner takes the deploys of ${plan.app.name} now: a push waits at GitHub for up to 24 hours. \`${command}\` continues the move. ${firstOnNew} \`${ABORT_COMMAND}\` gives the deploys back to ${from.words}, where the app still runs.`;
  try {
    const installed = await side.installRunner(session, async () => {
      const move = await planLabelMove(repository, plan, { from, to });
      await approveLabelMove(deps, plan, move, {
        from,
        to,
        installs: true,
        command,
        after: `The runner on ${to.words} is installed by that server's own plan, which is asked for on its own. ${firstOnNew} \`${ABORT_COMMAND}\` gives the label back.`,
      });
      await takeLabel(deps, repository, plan, move, "retarget");
      // Only now: when GitHub refused that, the old server's runner still takes the deploys.
      waiting = move.to === undefined || move.give !== undefined;
      await giveLabel(deps, repository, plan, move, "retarget");
      // Before the plan that makes the key: whatever ends this run after it, the next one says it.
      if (!untold && decryptedFilesOf(plan).length > 0) await noteKeyUntold(session, true);
    });
    if (installed.stop !== undefined) {
      const { stop } = installed;
      return waiting ? { ...stop, next: [...stop.next, waits] } : stop;
    }
    if (!untold && installed.newKey !== true) await noteKeyUntold(session, false);
    const now = await planLabelMove(repository, plan, { from, to });
    const runners = `${repositoryUrl(repository)}/settings/actions/runners`;
    if (now.to === undefined || now.give !== undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `GitHub does not list the runner of ${to.words} with the app's label, so no push can deploy there.`,
        {
          hint: `Look at it at ${runners}, then run \`${command}\` again. If it is not listed there, \`${ABORT_COMMAND}\` undoes the move, and you can start it again.`,
        },
      );
    }
    waiting = false;
    if (now.take.length > 0) {
      const names = listText(now.take.map(({ name }) => name));
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `GitHub still lists the label ${label} on ${names}, beside the runner of ${to.words}, so a push could deploy to either server.`,
        {
          hint: `Run \`${command}\` again, which asks to take it off there. If it comes back, take the label off ${names} by hand, or remove that runner, under the repository's Settings → Actions → Runners (${runners}).`,
        },
      );
    }
    return await fileKeyStop(session, side, to, installed.newKey === true);
  } catch (error) {
    if (waiting) deps.reporter.warn(waits);
    throw error;
  }
}

/**
 * For a move past its deploy step, before its window: one that OpsCrew 0.2.18 took there left the
 * label on the old server's runner, and a server it created without one. Nothing when the new
 * server's runner alone has the label.
 */
export async function settleRunnerLabel(
  session: MoveSession,
  side: MoveSide,
): Promise<RetargetResult | undefined> {
  if (!byLabel(session) || side.installRunner === undefined) return undefined;
  const repository = await runnersOf(session);
  if (repository === undefined) return undefined;
  const { deps, plan } = session;
  const [from, to] = [await labelSide(session, "old"), await labelSide(session, "new")];
  const now = await planLabelMove(repository, plan, { from, to });
  if (now.to !== undefined && now.give === undefined && now.take.length === 0) {
    return fileKeyStop(session, side, to, false);
  }
  const stop = await moveRunnerLabel(session, side);
  if (stop === undefined) {
    deps.reporter.warn(
      `A push since this move's first deploy may have run on ${from.words}. If you pushed since then, deploy again: \`${deployAgain(session, repository)}\`.`,
    );
  }
  return stop;
}

/** The command that runs the deploy workflow on the deploy branch. */
function deployAgain({ plan, github }: MoveSession, { owner, repo }: GitHubRunners): string {
  const branch = workflowBranch(plan, github.defaultBranch);
  return `gh workflow run ${basename(plan.cicd.workflowPath)} --repo ${owner}/${repo} --ref ${branch}`;
}

/**
 * Before a move starts: GitHub's runners can be read, and the old server's is one of them alone.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming them when several could be it; nothing was changed.
 */
export async function requireOldRunner(session: MoveSession): Promise<void> {
  if (!byLabel(session)) return;
  const repository = await runnersOf(session);
  if (repository === undefined) return;
  const listed = await repository.api.listRunners(repository.owner, repository.repo);
  const sides = [await labelSide(session, "old"), await labelSide(session, "new")] as const;
  runnerOfSide(listed, session.plan, ...sides);
}

/**
 * D17: the new runner can't open the app's encrypted files until they are encrypted to the key it
 * made, for a tool whose readers each have one. A file SOPS encrypted to age keys names them: each
 * run reads it on the deploy branch and stops until the runner's key is there. Another such tool's
 * file doesn't say whose keys open it, so a run stops once for it: the one that made the key
 * (`newKey`), or the next one when that one failed before it could ({@link keyUntold}).
 */
async function fileKeyStop(
  session: MoveSession,
  side: MoveSide,
  to: LabelSide,
  newKey: boolean,
): Promise<RetargetResult | undefined> {
  const { deps, plan, command } = session;
  const files = decryptedFilesOf(plan);
  const shell = files.length === 0 ? undefined : await side.shell?.(session);
  if (shell === undefined) return undefined;
  const branch = workflowBranch(plan, session.github.defaultBranch);
  const { sha, read } = await deploymentBranchSnapshot(deps, branch);
  if (sha === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew couldn't read the branch ${branch} to see whether the runner on ${to.words} can open ${listText(files)}.`,
      { hint: `Check that \`git fetch\` works here, then run \`${command}\` again.` },
    );
  }
  const untold = await keyUntold(session);
  const found = await readRunnerPublicKey(shell, plan.app.name, "SOPS");
  const key = found?.kind === "age" ? found.recipient : undefined;
  const closed: string[] = [];
  const unknown: { file: string; tool: EncryptionTool }[] = [];
  for (const file of files) {
    const text = (await read(file)) ?? "";
    const tool = encryptedFile(file, text)?.tool;
    if (tool === undefined || ENCRYPTION_TOOLS[tool].key !== "own") continue;
    if (ENCRYPTION_TOOLS[tool].opensWith !== "sops") {
      if (untold) unknown.push({ file, tool });
      continue;
    }
    const keys: string[] = text.match(/\bage1[a-z0-9]+/g) ?? [];
    if (key !== undefined && keys.length > 0 && !keys.includes(key)) closed.push(file);
  }
  if (closed.length === 0 && unknown.length === 0) return undefined;
  // The run that makes a key shows it. A later one reads it, and says it again while it can't.
  let shown = true;
  for (const tool of newKey ? [] : new Set(unknown.map((one) => one.tool))) {
    const made = await readRunnerPublicKey(shell, plan.app.name, tool);
    if (made === undefined) shown = false;
    else deps.reporter.info(publicKeyLines(made, []).join("\n").trim());
  }
  if (unknown.length > 0 && shown) await noteKeyUntold(session, false);
  const half = shown
    ? "whose public half is above"
    : "whose public half couldn't be read now (the next run shows it)";
  const keep = "Keep the old server's key there until the move is finished.";
  const fails = `A push before that fails on ${to.words}, and changes nothing for the app's users.`;
  return {
    step: moveOf(session).step,
    done: false,
    next: [
      ...(closed.length === 0
        ? []
        : [
            `Add the public key of the runner on ${to.words} to .sops.yaml: ${key}. ${keep}`,
            `Run ${listText(closed.map((file) => `\`sops updatekeys ${file}\``))}, then commit .sops.yaml and ${listText(closed)} and push them to ${branch}. ${fails}`,
          ]),
      ...(unknown.length === 0
        ? []
        : [
            `The runner on ${to.words} made a key, ${half}, and it has to be one that opens ${listText(unknown.map(({ file }) => file))}. ${keep}`,
            ...unknown.map(({ file, tool }) => `${ENCRYPTION_TOOLS[tool].addKey(file)}.`),
            `Commit what changed and push it to ${branch}. ${fails}`,
          ]),
      `Run \`${command}\` again to continue.`,
    ],
  };
}

/** Whether the new runner got a key whose stop no run of this move came to yet. */
async function keyUntold({ deps }: MoveSession): Promise<boolean> {
  return (await readServerAddresses(deps.paths)).retarget?.runnerKeyUntold === true;
}

/** Records {@link keyUntold} on this computer, with the rest of the move's record. */
async function noteKeyUntold(session: MoveSession, untold: boolean): Promise<void> {
  if (untold === (await keyUntold(session))) return;
  await updateServerAddresses(session.deps.paths, (current) => {
    const { runnerKeyUntold: _was, ...move } = current.retarget ?? {};
    return { ...current, retarget: { ...move, ...(untold ? { runnerKeyUntold: true } : {}) } };
  });
}

/**
 * An abort's part: asks to give the label back to the old server's runner, and returns what does
 * it, for after the GitHub secrets name the old side again. A push that waits at GitHub since then
 * deploys to the old server.
 */
export async function approveRunnerBack(session: MoveSession): Promise<() => Promise<void>> {
  const nothing = async () => undefined;
  if (!byLabel(session)) return nothing;
  const repository = await runnersOf(session);
  if (repository === undefined) return nothing;
  const { deps, plan, command } = session;
  const [from, to] = [await labelSide(session, "new"), await labelSide(session, "old")];
  const move = await planLabelMove(repository, plan, { from, to });
  await approveLabelMove(deps, plan, move, {
    from,
    to,
    installs: false,
    command,
    after: `The move is then undone: ${from.words} deploys nothing more.`,
  });
  const waiting = await waitingRuns(session);
  return async () => {
    await takeLabel(deps, repository, plan, move, "retarget");
    await giveLabel(deps, repository, plan, move, "retarget");
    if (move.to === undefined) {
      deps.reporter.warn(
        `GitHub lists no runner of ${to.words}, so a push waits there for up to 24 hours. \`opscrew provision\` installs the runner again once the move is undone.`,
      );
    }
    const was = runnerOfSide(move.listed, plan, from, to);
    const heldBack = was !== undefined && (was.status === "offline" || was.busy === true);
    // GitHub reads a repository secret when the push is queued, an environment's when its job starts.
    const queuedWith = !["server", "environment"].includes(plan.environment?.secrets ?? "");
    if (heldBack && queuedWith) {
      const runs =
        waiting.length === 0
          ? "A push that waited for it"
          : `The deploy ${listText(waiting)} waited for it: a run like that`;
      deps.reporter.warn(
        `The runner of ${from.words} was ${was.status === "offline" ? "offline" : "running a job"}. ${runs} was queued with the secrets of ${from.words}, and now runs on ${to.words} with them. Once the abort is done, deploy again: \`${deployAgain(session, repository)}\`.`,
      );
    }
  };
}

/** The pages of the deploy workflow's runs that haven't ended, where GitHub says. */
async function waitingRuns({ githubApi, github, plan }: MoveSession): Promise<string[]> {
  try {
    const runs = await githubApi.listWorkflowRuns(github.owner, github.repo, {
      workflowFile: plan.cicd.workflowPath,
      branch: workflowBranch(plan, github.defaultBranch),
      perPage: 20,
    });
    return runs.filter(({ status }) => status !== "completed").map((run) => run.htmlUrl);
  } catch {
    return [];
  }
}

/**
 * The name of a side's runner at GitHub, read before the side is removed: its login may go with it.
 * `undefined` when the label decides nothing, or the runner is the other side's too.
 */
export async function sideRunnerName(
  session: MoveSession,
  which: MoveServer,
): Promise<string | undefined> {
  if (!byLabel(session)) return undefined;
  const side = await labelSide(session, which);
  const other = await labelSide(session, which === "old" ? "new" : "old");
  if (side.name !== undefined && side.name === other.name) return undefined;
  try {
    const repository = await runnersOf(session);
    if (repository === undefined) return undefined;
    const listed = await repository.api.listRunners(repository.owner, repository.repo);
    return runnerOfSide(listed, session.plan, side, other)?.name ?? side.name;
  } catch {
    return side.name;
  }
}

/**
 * D16: the registration of a removed side's runner, deleted at GitHub by its name. A failure stops
 * nothing: the runner is gone. Returns what is left for the user.
 */
export async function forgetRunner(
  session: MoveSession,
  which: MoveServer,
  name: string | undefined,
): Promise<string[]> {
  if (name === undefined) return [];
  const { deps, plan } = session;
  const words = sideWords(sideTarget(session, which), which);
  const left: string[] = [];
  try {
    const repository = await runnersOf(session);
    if (repository === undefined) return [];
    await deleteRegistrations(deps, repository, plan, { phase: "retarget", name });
  } catch (error) {
    const why = deps.redactor.redact(reasonOf(error));
    left.push(
      `The self-hosted runner ${name} of ${words} may still be listed at GitHub (${why}): delete it under the repository's Settings → Actions → Runners. It takes no job.`,
    );
  }
  for (const { file, tool = "SOPS" } of await toolsByFile(deps, plan)) {
    const { key, opensWith, replaceKey } = ENCRYPTION_TOOLS[tool];
    if (key !== "own") continue;
    left.push(
      opensWith === "sops"
        ? `If .sops.yaml names the public key of the runner on ${words}, take it out, then run \`sops updatekeys ${file}\` and \`sops rotate -i ${file}\`, and commit both files.`
        : `If ${file} is open to the key of the runner on ${words}: ${replaceKey(file)}. Then commit what changed.`,
    );
  }
  return left;
}
