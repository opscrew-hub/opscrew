/**
 * The move off a pipeline (`environment.runner: none`, feature 123, FR-12302, plan D10), as steps of
 * `opscrew provision`. The app can be deployed at every point, and each step is approved on its own:
 *
 * 1. Its deploy secrets are on the app's server, and the server can take a release. Only then
 * 2. its runner goes, from the server or from its runner machine; then
 * 3. the Git host's deploy secrets; then
 * 4. the deploy key is replaced, since the host had it or could open it; and last
 * 5. the pipeline itself goes, by pull request: its file, or its jobs from the file that a Git host runs
 *    for the whole repository ({@link removePipelineFile}).
 *
 * A run that stops in between is run again: what is done is found done. Until all five are, a push may
 * still deploy the app, or whoever takes over the Git host may still reach its server, and
 * {@link stillReachable} says what is left.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { inspectRunners, type RunnerFacts } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import {
  errorText,
  listText,
  OpsCrewError,
  orText,
  readTextIfExists,
  upperFirst,
} from "@opscrew/core";
import {
  noteDeployedScript,
  releaseScriptPath,
  snapshotParts,
  splitDashboardBlock,
} from "@opscrew/iac-templates";
import { type DeployPlan, releasedByUser, snapshotsOn } from "@opscrew/plan-schema";
import { appFlag } from "../apps/choice";
import type { PhaseDeps } from "../context";
import { notAlone } from "../design/no-runner";
import { commandFlags } from "../environments/choice";
import { requireNoDependents } from "../environments/no-runner";
import { releaseFacts, requireReleaseServer } from "../release/server";
import { shortCommit } from "../release/show";
import { rotateSshKey } from "../rotate/keys";
import type { DeployPause } from "../shared/deploy-pause";
import { trackedFiles } from "../shared/github";
import { inRootFile, onlyOthersPipelines } from "../shared/own-pipeline";
import { deployShell } from "../status/certificates";
import { removePipelineScripts } from "./git-platform";
import {
  forgetPipelineKey,
  notePipelineKey,
  type PipelineKey,
  pipelineKey,
} from "./off-pipeline-key";
import { builtFrom, runningPipeline } from "./off-pipeline-runs";
import type { RecoveryCopy } from "./publish";
import { placeText } from "./secrets";
import { branchHasPipeline, lookAtServerSecrets } from "./server-secrets";
import {
  type HostCopies,
  ownRecordedCopies,
  ownSecretsAtHost,
  removeHostCopies,
  type SecretHost,
} from "./server-secrets-move";
import type { PlanToCome, ProvisionServices } from "./types";

const flagsOf = ({ paths: { root, environment, app } }: Pick<PhaseDeps, "paths">) =>
  commandFlags(root, environment, app);

/** What is left of an environment's pipeline. */
interface Left {
  /** The app's runner on its server. */
  runner: boolean;
  /** The Git host's deploy secrets, without those another app or environment also reads. */
  copies: HostCopies;
  /** The deploy key the pipeline had or could open has to be replaced, or its replacement isn't over. */
  key: boolean;
  /** The server has no note of that key yet, or one of an earlier pipeline. */
  noteKey: boolean;
  /** The pipeline itself, on the deploy branch or in this checkout. */
  file: boolean;
}

/** What the move's steps get from the run of provision. */
export interface OffPipelineInput {
  host: SecretHost;
  services: ProvisionServices;
  phase: "provision" | "dns";
  command: string;
}

/** The runners on the app's server, as the deploy user sees them. */
const runnersOn = (services: ProvisionServices | undefined, shell: RemoteExec) =>
  (services?.runnerHost?.inspect ?? inspectRunners)(shell) as Promise<Pick<RunnerFacts, "runners">>;

/**
 * Whether the app's runner is on its server; `undefined` without a server this computer knows.
 * @throws OpsCrewError `PHASE_PRECONDITION` while another app, or its runner, is there: with the same
 * login, its pipeline could change what this one runs.
 */
async function aloneWithRunner(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ProvisionServices,
): Promise<boolean | undefined> {
  const shell = await deployShell(deps, plan, services);
  if (shell === undefined) return undefined;
  const { others } = await releaseFacts({ shell }, plan);
  const names = (await runnersOn(services, shell)).runners.map(({ app }) => app);
  const beside = [...new Set([...others, ...names])].filter((app) => app !== plan.app.name);
  if (beside.length > 0) {
    const { environment, root, app } = deps.paths;
    throw new OpsCrewError("PHASE_PRECONDITION", `${notAlone(beside)} Nothing was changed.`, {
      hint: `Give one of them a server of its own, or let a pipeline deploy this app again: \`opscrew env set ${environment}${await appFlag(root, app)} --runner server\`.`,
    });
  }
  return names.includes(plan.app.name);
}

/** What the app's server says of the pipeline's key; `undefined` without a server this computer knows. */
async function serverKey(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ProvisionServices | undefined,
): Promise<PipelineKey | undefined> {
  const shell = await deployShell(deps, plan, services);
  return shell === undefined ? undefined : pipelineKey(deps, plan, shell);
}

/**
 * Whether the server's note of the pipeline's key is still to be made. A pipeline with a runner or
 * secrets has the key in use, whatever an earlier move noted; one whose file alone is left had its key
 * noted before the rest went.
 */
const keyNotNoted = (
  left: { runner: boolean; secrets: boolean; file: boolean },
  key: PipelineKey | undefined,
): boolean => left.runner || left.secrets || (left.file && key?.noted !== true);

/** `path` as Git has it for this checkout's next commit, whatever a run changed on the disk since. */
const indexText = async ({ runner, paths }: Pick<PhaseDeps, "paths" | "runner">, path: string) =>
  (await runner.run("git", ["-C", paths.root, "show", `:${path}`])).stdout;

/** @throws the Git host's own error when it doesn't say what it has. */
async function whatIsLeft(
  deps: PhaseDeps,
  plan: DeployPlan,
  host: SecretHost,
  onServer: { runner: boolean; key: PipelineKey | undefined },
): Promise<Left> {
  const { workflowPath } = plan.cicd;
  const { runner, key } = onServer;
  const copies = await ownSecretsAtHost(deps, plan, host);
  const tracked = (await trackedFiles(deps, [workflowPath])).length > 0;
  const file =
    (tracked && !onlyOthersPipelines(plan, await indexText(deps, workflowPath))) ||
    (await branchHasPipeline(deps, plan, host.defaultBranch)) === true;
  const noteKey = keyNotNoted({ runner, secrets: copies.places.length > 0, file }, key);
  return { runner, copies, key: noteKey || key?.held === true, noteKey, file };
}

/**
 * The checks of an environment without a pipeline before this run changes anything; nothing for one
 * that has one.
 * @throws OpsCrewError `PHASE_PRECONDITION` while another app or its runner is on the server, another
 * environment needs this one's pipeline, the pipeline's deploys are paused, or its file also holds the
 * dashboard's pipelines.
 */
export async function checkOffPipeline(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: { pause: DeployPause | undefined; services: ProvisionServices },
): Promise<void> {
  if (!releasedByUser(plan)) return;
  const { environment, root } = deps.paths;
  const { pause, services } = input;
  await requireNoDependents(deps.paths, plan, "Nothing was changed.");
  if (pause !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The pipeline's deploys of ${environment} are paused since ${pause.since} (${pause.reason}). OpsCrew takes a pipeline away only while its deploys run, so that what paused them is over first. Nothing was changed.`,
      {
        hint: `Put environment.runner back as it was, ${pause.reason === "rollback" ? `run \`opscrew rollback${await flagsOf(deps)} --resume\`` : "let the command that paused them finish"}, then set it to "none" again.`,
      },
    );
  }
  const { workflowPath } = plan.cicd;
  const text = await readTextIfExists(join(root, workflowPath));
  const split = text === undefined ? undefined : splitDashboardBlock(text);
  if (split !== undefined && (split.problem !== undefined || split.block !== undefined)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${workflowPath} also holds pipelines of the OpsCrew dashboard, and OpsCrew can't take only the app's deploys out of that file yet. Nothing was changed.`,
      {
        hint: "Turn the dashboard's pipelines off for this repository first, so that the file holds only the app's. Then run the command again.",
      },
    );
  }
  try {
    await aloneWithRunner(deps, plan, services);
  } catch (error) {
    if (error instanceof OpsCrewError && error.code === "PHASE_PRECONDITION") throw error;
    // A server that is gone: this run may make another. The move looks again before its first step.
    deps.reporter.warn(
      deps.redactor.redact(
        `OpsCrew couldn't look at the app's server for other apps and runners yet (${errorText(error).replace(/\.$/, "")}). It looks again before it takes anything of the pipeline away.`,
      ),
    );
  }
}

/** What `--plan-only` says of the steps, whose approvals only the run that applies asks for. */
export async function offPipelineFollows(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: OffPipelineInput,
): Promise<PlanToCome | undefined> {
  if (!releasedByUser(plan)) return undefined;
  const runner = await aloneWithRunner(deps, plan, input.services).catch(() => undefined);
  const key = await serverKey(deps, plan, input.services).catch(() => undefined);
  const left = await whatIsLeft(deps, plan, input.host, { runner: runner === true, key });
  const steps = [
    ...(left.runner ? ["the host plan that removes the app's runner from its server"] : []),
    ...(left.copies.places.length > 0 ? ["the deletion of the Git host's deploy secrets"] : []),
    ...(left.key ? ["the plan that replaces the deploy key"] : []),
  ];
  if (steps.length === 0 && !left.file) return undefined;
  return {
    plan: "the steps that take the old pipeline away",
    why: `The pipeline goes once the server has the deploy secrets and can take a release.${steps.length === 0 ? "" : ` The run that applies this asks for ${listText(steps)}, one after the other.`}${left.file ? " Its pull request then removes the pipeline itself." : ""}`,
  };
}

/**
 * Steps 1 to 4: the server must be able to take a release; then the runner, the Git host's secrets and
 * the deploy key go, each after its own approval. Nothing for an environment with nothing left.
 * @returns the recovery copy with the new deploy key, for the pull request, when it was replaced.
 * @throws OpsCrewError at the step that stopped, which says how the app is deployed now and that the
 * command goes on from there.
 */
export async function takePipelineAway(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: OffPipelineInput & {
    /** Takes the app's runner off its server (`there`) and off the runner machine it was on. */
    removeRunners: (there: boolean) => Promise<void>;
  },
): Promise<RecoveryCopy | undefined> {
  if (!releasedByUser(plan)) return undefined;
  const { command, services, phase, host } = input;
  const flags = await flagsOf(deps);
  const release = `\`opscrew release${flags}\``;
  /** Runs one step; a stop says how things stand and how to go on. */
  const at = async <T>(stands: string, step: () => Promise<T>): Promise<T> => {
    try {
      return await step();
    } catch (error) {
      if (!(error instanceof OpsCrewError)) throw error;
      const hint = error.hint === undefined ? "" : `${error.hint} `;
      throw new OpsCrewError(
        error.code,
        `${error.message.replace(/ Nothing was changed\.$/, "")} ${stands}`,
        { hint: `${hint}\`${command}${flags}\` goes on from there.`, cause: error },
      );
    }
  };
  const before =
    "The move off the pipeline stopped before its first step: a push still deploys the app.";
  const left = await at(before, async () =>
    whatIsLeft(deps, plan, host, {
      runner: (await aloneWithRunner(deps, plan, services)) === true,
      key: await serverKey(deps, plan, services),
    }),
  );
  const unread = left.copies.unread !== undefined;
  // A runner machine's part is asked for every time: it finds by itself that nothing is left.
  if (!left.runner && left.copies.places.length === 0 && !unread && !left.key && !left.file) {
    await input.removeRunners(false);
    return undefined;
  }
  if (left.runner || left.copies.places.length > 0 || left.key || unread) {
    await at(before, async () => {
      const image = await requireReleases(deps, plan, services, flags);
      await noteRunningCommit(deps, plan, input, image);
      const shell = left.noteKey ? await deployShell(deps, plan, services) : undefined;
      if (shell !== undefined) await notePipelineKey(deps, plan, shell);
    });
    deps.reporter.step(
      `The app's server can take a release with ${release} now, so its old pipeline goes`,
    );
  }
  await at(
    `The app can be released with ${release}, and a push still deploys it too until its runner is gone.`,
    () => input.removeRunners(left.runner),
  );
  await at(
    `The app can be released with ${release}. ${upperFirst(hostNameOf(host))} still has deploy secrets, so a push may still deploy it too.`,
    () => removeHostCopies(deps, plan, host, { command, phase, services }),
  );
  if (!left.key) return undefined;
  deps.reporter.step("Replacing the deploy key, which the pipeline had or could open");
  const { copy } = await at(
    `The app can be released with ${release}, and no pipeline deploys it any more. Whoever had the deploy key from the Git host can still log in to the server with it.`,
    async () => {
      const replace = () =>
        rotateSshKey(deps, plan, "deploy-key", {
          provision: services,
          ...(services.sleep === undefined ? {} : { sleep: services.sleep }),
          ...(services.engine === undefined ? {} : { engine: services.engine }),
          ...(services.remote === undefined ? {} : { remote: services.remote }),
        });
      const replaced = await replace();
      const held = async () => (await serverKey(deps, plan, services))?.held === true;
      if (!(await held())) return replaced;
      // That ended a replacement from before the move, which took an older key away.
      const again = await replace();
      if (!(await held())) return again;
      throw new OpsCrewError(
        "COMMAND_FAILED",
        "The app's server still takes the deploy key its pipeline had.",
        { hint: "Look at the deploy user's ~/.ssh/authorized_keys on the server." },
      );
    },
  );
  if (!copy.changed) {
    if (copy.warning !== undefined) deps.reporter.warn(deps.redactor.redact(copy.warning));
    return undefined;
  }
  return { files: copy.repositoryFiles, recipients: copy.recipients };
}

const hostNameOf = (host: SecretHost): string =>
  "client" in host ? host.platform.displayName : "GitHub";

/**
 * Step 1: the server has all its deploy secrets and what a release needs. The image it runs, as its
 * folder names it, when nobody knows its commit yet.
 */
async function requireReleases(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ProvisionServices,
  flags: string,
): Promise<string | undefined> {
  const { environment, root, app } = deps.paths;
  const { look } = await lookAtServerSecrets(deps, plan, services);
  if (look.state !== "whole") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The app's server doesn't have all its deploy secrets, so it can't take a release yet.",
      { hint: "Run `opscrew provision` in a terminal and approve the plan that writes them." },
    );
  }
  const shell = await deployShell(deps, plan, services);
  if (shell === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "This computer doesn't know the server's address or has no deploy key, so it can't release the app.",
      {
        hint: "Run this on the computer that set the server up, or `opscrew secrets restore` here first.",
      },
    );
  }
  const facts = await releaseFacts({ shell }, plan);
  const envSet = `opscrew env set ${environment}${await appFlag(root, app)}`;
  requireReleaseServer(facts, plan, flags, envSet);
  return facts.image !== "" && facts.running === "" ? facts.image : undefined;
}

/**
 * Stops the move while a deploy still runs, which needs what the next steps take away. Then notes on the
 * server which commit the running `image` was built from, so that the first release can list what changed
 * since; nothing without an `image`, whose commit is known.
 */
async function noteRunningCommit(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: OffPipelineInput,
  image: string | undefined,
): Promise<void> {
  const why = (error: unknown) => errorText(error).replace(/\.$/, "");
  let running: string | undefined;
  try {
    running = await runningPipeline(deps, plan, input.host);
  } catch (error) {
    deps.reporter.warn(
      deps.redactor.redact(
        `OpsCrew couldn't ask ${hostNameOf(input.host)} for the pipeline's runs (${why(error)}). Make sure that no deploy runs before you approve the next step.`,
      ),
    );
  }
  if (running !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A run of the app's pipeline isn't over yet (${running}).`,
      { hint: "Let it end first." },
    );
  }
  if (image === undefined) return;
  const commit = await builtFrom(deps, plan, input.host, image).catch((error: unknown) => {
    deps.reporter.warn(
      deps.redactor.redact(
        `OpsCrew couldn't ask ${hostNameOf(input.host)} which commit the running version is (${why(error)}).`,
      ),
    );
    return undefined;
  });
  const shell = commit === undefined ? undefined : await deployShell(deps, plan, input.services);
  const noted =
    commit === undefined ? undefined : await shell?.run(noteDeployedScript(plan, image, commit));
  if (commit === undefined || noted?.exitCode !== 0) {
    deps.reporter.info(
      "Nothing on the server says which commit its version is, so your first release can't list what changed since.",
    );
    return;
  }
  await deps.audit.append({
    kind: "remote-exec",
    actor: "opscrew",
    action: "note the commit the pipeline last deployed",
    phase: input.phase,
    target: "server",
    decision: "allow",
    detail: commit,
  });
  deps.reporter.info(
    `The server runs ${shortCommit(commit)}, so your first release lists what changed since.`,
  );
}

/**
 * Step 5: deletes the pipeline's file in this checkout, with the scripts only it ran, and answers their
 * paths for the pull request. An edited one goes too, since it deploys as well, and the pull request
 * shows it; where the Git host runs no other file, the user agreed to that before any change
 * (`requireRunnablePipeline`). A file with nothing of OpsCrew's stays there, and so does the one file
 * that includes the others', written again without this deploy (`renderRootPipeline`). Nothing for an
 * environment with a pipeline.
 */
export async function removePipelineFile(
  deps: PhaseDeps,
  plan: DeployPlan,
  kept: readonly string[],
): Promise<string[]> {
  if (!releasedByUser(plan)) return [];
  const { workflowPath } = plan.cicd;
  if (inRootFile(plan) || (await trackedFiles(deps, [workflowPath])).length === 0) return [];
  const file = join(deps.paths.root, workflowPath);
  // Already deleted here by a run that stopped before its commit: as Git has it.
  const text = (await readTextIfExists(file)) ?? (await indexText(deps, workflowPath));
  if (onlyOthersPipelines(plan, text)) return [];
  await rm(file, { force: true });
  return [workflowPath, ...(await removePipelineScripts(deps, text, kept))];
}

/**
 * The way back: deletes the release script of an environment that has a pipeline again, and the server's
 * note of the key that an earlier pipeline had.
 */
export async function removeReleaseScript(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ProvisionServices,
): Promise<string[]> {
  if (releasedByUser(plan)) return [];
  const path = releaseScriptPath(plan);
  if ((await trackedFiles(deps, [path])).length === 0) return [];
  const shell = await deployShell(deps, plan, services);
  // A note that stays is made anew by the next move, as long as the pipeline's runner is there.
  if (shell !== undefined) await forgetPipelineKey(plan, shell).catch(() => undefined);
  await rm(join(deps.paths.root, path), { force: true });
  return [path];
}

/**
 * After {@link removeReleaseScript}: what the pipeline's first deploy can't do for a version the user
 * released, whose image only the server has and no registry. Its script, like every pipeline's, reads
 * a version by its digest in one.
 */
export function wayBackText(plan: DeployPlan, flags: string): string {
  const snapshot =
    snapshotsOn(plan) && snapshotParts(plan).length > 0
      ? ` That deploy takes no snapshot of the data before it starts: run \`opscrew snapshot${flags}\` before you merge.`
      : "";
  return `The pipeline deploys ${plan.environment?.name ?? "prod"} again once its pull request is merged. If your own release runs until then:${snapshot} \`opscrew rollback\` can't go back to it after that deploy, but a deploy that fails still returns to it by itself.`;
}

/** Where {@link stillReachable} may ask; what it can't ask, it says. */
export interface ReachInput {
  services?: ProvisionServices;
  /** Without it, what this computer recorded of the Git host's secrets is said. */
  host?: SecretHost;
}

/**
 * What still lets a push deploy the app, or whoever takes over the Git host reach its server, each a
 * sentence without its period; empty once the protection is on. Read-only.
 */
export async function stillReachable(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: ReachInput,
): Promise<string[]> {
  const { left, unseen } = await reachLeft(deps, plan, input);
  return unseen === undefined ? left : [...left, unseen];
}

/** {@link stillReachable}, with what OpsCrew couldn't see apart. */
export async function reachLeft(
  deps: PhaseDeps,
  plan: DeployPlan,
  { services, host }: ReachInput,
): Promise<{ left: string[]; unseen?: string }> {
  if (!releasedByUser(plan)) return { left: [] };
  const unknown: string[] = [];
  /** What `read` says; a read that fails or says nothing is one thing OpsCrew couldn't see. */
  const ask = async <T>(what: string, read: () => Promise<T | undefined>) => {
    const value = await read().catch(() => undefined);
    if (value === undefined) unknown.push(what);
    return value;
  };
  const { workflowPath, branch } = plan.cicd;
  const runners = await ask("whether a runner is on the server", async () => {
    const shell = await deployShell(deps, plan, services);
    return shell === undefined ? undefined : (await runnersOn(services, shell)).runners;
  });
  const key = await ask("which keys log in to the server", () => serverKey(deps, plan, services));
  const places = await ask("whether the Git host has deploy secrets", async () => {
    if (host === undefined) return ownRecordedCopies(deps, plan);
    const found = await ownSecretsAtHost(deps, plan, host);
    if (found.unread !== undefined) {
      unknown.push(`which secrets the GitHub environment ${found.unread} has`);
    }
    return found.places.map(placeText);
  });
  const file = await ask(`whether ${workflowPath} is still on ${branch}`, () =>
    branchHasPipeline(deps, plan, host?.defaultBranch ?? branch),
  );
  const names = (runners ?? []).map(({ app }) => `"${app}"`);
  // Before the move's first step nothing is recorded yet: the pipeline's key is the one in use.
  const held =
    key !== undefined &&
    (key.held || (!key.noted && (names.length > 0 || (places ?? []).length > 0 || file === true)));
  if (key !== undefined && key.others.length > 0) {
    unknown.push(
      `whose ${key.others.length === 1 ? "key" : "keys"} ${listText(key.others)} ${key.others.length === 1 ? "is, which logs" : "are, which log"} in to the server too`,
    );
  }
  const left = [
    ...(names.length === 0
      ? []
      : [
          `its server still has the runner of ${listText(names)}, which runs what the Git host says`,
        ]),
    ...((places ?? []).length === 0
      ? []
      : [`the Git host still has deploy secrets: ${listText(places ?? [])}`]),
    ...(held
      ? ["the deploy key the old pipeline had or could open isn't replaced on the server yet"]
      : []),
    ...(file === true ? [`${workflowPath} is still on ${branch}, so a push still starts it`] : []),
  ];
  return {
    left,
    ...(unknown.length === 0 ? {} : { unseen: `OpsCrew couldn't see ${orText(unknown)}` }),
  };
}

/** What {@link stillReachable} answers, as a text: whether the Git host's protection is on. */
export async function protectionText(
  deps: PhaseDeps,
  plan: DeployPlan,
  left: readonly string[],
): Promise<string> {
  const name = deps.paths.environment;
  if (left.length === 0) {
    return `No pipeline deploys ${name}: whoever takes over the Git host can't change what runs on its server. They can still change the code you release, so look at each commit first.`;
  }
  return [
    `Whoever takes over the Git host may still change what runs on ${name}'s server:`,
    // A line that starts with a file's path keeps it as it is.
    ...left.map((line) => `  - ${/^\S*[./]/.test(line) ? line : upperFirst(line)}.`),
    `\`opscrew provision${await flagsOf(deps)}\` takes away what is left, and merging its pull request the pipeline itself.`,
  ].join("\n");
}
