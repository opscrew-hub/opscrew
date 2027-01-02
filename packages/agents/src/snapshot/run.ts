/**
 * What `opscrew snapshot`, `snapshot list` and `snapshot delete` share (024 plan.md 3.–4.): the
 * environment its deps belong to with the command its hints name, where its data lives, and the
 * refusals while a deploy or a move runs.
 */
import { githubConnector } from "@opscrew/connector-github";
import { errorText, listText, OpsCrewError } from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { isOwnSwarmPlan, kubernetesTarget } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  isManagedCloudProvider,
  kubernetesDatabases,
  onGitHub,
  onOneServer,
  readArtifact,
} from "@opscrew/plan-schema";
import { refuseBesideBenchmark } from "../benchmark/refusal";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { hostingFolder } from "../hosting/provision-plans";
import { FINISH_COMMAND, MOVE_COMMAND } from "../move/window";
import { NOTHING_CHANGED } from "../promote/shared";
import { missing } from "../provision/credentials";
import { moveInProgress } from "../provision/guard";
import { gitClient, githubClientFromToken, githubCoordinates } from "../shared";
import { runningDeploy } from "../shared/deploy-pause";
import type { GitPlatformTarget } from "../shared/git-platform";
import { hostDeploy } from "../shared/host-deploy";
import { notOnManagedCloud } from "../shared/managed-cloud";
import { serverWords } from "../shared/server-address";
import { deploysOnTheirOwn } from "../status/deploys";
import type { SnapshotServices } from "./types";

/** What `opscrew snapshot` and `opscrew snapshot --server` refuse with, after what. */
export const NOTHING_TAKEN = "No snapshot was taken.";

/** One run of a snapshot command, on the environment its deps belong to. */
export interface SnapshotRun {
  deps: PhaseDeps;
  plan: DeployPlan;
  /** The environment's name. */
  environment: string;
  /** ` [--app <key>] [--env <env>]`: the flags of the commands the hints name. */
  flags: string;
  services: SnapshotServices;
  /** The repository's host when it isn't GitHub and the caller has its client already. */
  gitPlatform?: GitPlatformTarget;
  /** At a cloud: the snapshot whose restore puts the app's files back too. */
  withFiles?: string;
  /**
   * Set by {@link requireNoDeployOrMove} when the repository's host, which isn't GitHub, can't say
   * whether a deploy runs: the sentence each approval shows ({@link unseenDeployLines}).
   */
  unseenDeploy?: string;
  /**
   * The servers that didn't say whether a deploy is at work on them, once `requireNoDeployAtWork`
   * looked: the approval names them too.
   */
  unsureServers?: Set<string>;
}

/**
 * Where an environment's data lives: the app's servers (one OpsCrew created or the user's own,
 * and its extra servers), this computer, the user's Portainer, or their Kubernetes cluster.
 */
export type SnapshotTarget = "servers" | "computer" | "portainer" | "cluster";

/**
 * What a command needs of the place an app's data is at: to take, list, delete and set up its
 * `snapshots`, to `restore` one, to `drill` one, or the `host` the app runs on.
 */
export type SnapshotNeed = "snapshots" | "restore" | "drill" | "host";

/** Why a cluster can't give `need`; undefined when it can. */
function clusterRefusal(
  plan: DeployPlan,
  environment: string,
  flags: string,
  need: SnapshotNeed,
): OpsCrewError | undefined {
  const refuse = (why: string, hint: string) =>
    new OpsCrewError("PHASE_PRECONDITION", `${why} ${NOTHING_CHANGED}`, { hint });
  const where = `${environment} runs in your Kubernetes cluster`;
  if (need === "host") {
    return refuse(
      `${where}, whose nodes OpsCrew never manages, so there is no server of the app's for this.`,
      `\`opscrew status${flags}\` shows how the app is doing there.`,
    );
  }
  if (kubernetesDatabases(plan).length === 0) {
    return refuse(
      `${where}, and OpsCrew runs no database there, so it has no data to snapshot.`,
      "Back up and restore the app's external database where its provider keeps it.",
    );
  }
  if (need === "snapshots") return undefined;
  return refuse(
    `${where}, where OpsCrew ${need === "restore" ? "can't put a snapshot back" : "can't drill a restore"} yet.`,
    `Each copy is the database's own dump, encrypted to the recovery copy's age key. \`opscrew snapshot list${flags}\` shows them; \`age --decrypt\` opens one.`,
  );
}

/**
 * The run of a snapshot command on the environment `deps` belong to. `need` is what it does there:
 * a target that can't refuses here, before anything else.
 */
export async function snapshotRun(
  deps: PhaseDeps,
  services: SnapshotServices = {},
  need: SnapshotNeed = "host",
): Promise<SnapshotRun> {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const environment = deps.paths.environment;
  const flags = await commandFlags(deps.paths.root, environment, deps.paths.app);
  if (plan.target.provider === "kubernetes") {
    const refused = clusterRefusal(plan, environment, flags, need);
    if (refused !== undefined) throw refused;
  }
  return { deps, plan, environment, flags, services };
}

/**
 * Where `run`'s data lives ({@link SnapshotTarget}).
 * @throws OpsCrewError `PHASE_PRECONDITION` for a site on Cloudflare's hosting or GitHub Pages,
 * which keeps no data OpsCrew snapshots, for AWS, Azure and Google Cloud, whose backups
 * the commands reach on their own (`./cloud`, `./cloud-drill`, `./cloud-restore`), and for a hosting account, whose snapshots
 * `opscrew snapshot` and `opscrew restore` reach through its agent (`takeHostingSnapshot`).
 */
export function snapshotTarget(run: SnapshotRun): SnapshotTarget {
  const { provider } = run.plan.target;
  if (provider === "localhost") return "computer";
  if (provider === "portainer") return "portainer";
  if (onOneServer(provider)) return "servers";
  if (provider === "kubernetes") return "cluster";
  if (provider === "hosting") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${run.environment} runs on a hosting account, whose snapshots stay there in ~/${hostingFolder(run.plan)}/dumps/, which \`opscrew snapshot list\` and \`opscrew snapshot delete\` don't reach. ${NOTHING_CHANGED}`,
      {
        hint: "The panel's File Manager lists, downloads and deletes them; `opscrew snapshot` takes one, and `opscrew restore <id>` puts one back.",
      },
    );
  }
  if (isManagedCloudProvider(provider)) {
    throw notOnManagedCloud(
      run.plan,
      "copy the snapshots of an app elsewhere",
      `\`opscrew snapshot list${run.flags}\` lists the backups that the cloud keeps of the app's database, \`opscrew restore --drill${run.flags}\` proves that one restores, and \`opscrew restore <id>${run.flags}\` puts one back.`,
    );
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${run.environment} is a site on ${provider === "github-pages" ? "GitHub Pages" : "Cloudflare's hosting"}: it keeps no data on a server, so there is nothing to snapshot. ${NOTHING_CHANGED}`,
  );
}

/**
 * Stops `opscrew snapshot list` and `delete` on the user's own Docker Swarm, which has none of the
 * scripts they use on a server: what the user does there instead.
 */
export function requireNotOwnSwarm({ plan, flags }: SnapshotRun, command: "list" | "delete"): void {
  if (!isOwnSwarmPlan(plan)) return;
  const folder = `/srv/apps/${plan.app.name}/.snapshots`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `\`opscrew snapshot ${command}\` doesn't reach the snapshots on your own Docker Swarm yet. They are on its data node, each a folder in ${folder}. ${NOTHING_CHANGED}`,
    {
      hint: `${command === "list" ? `Run \`ls ${folder}\` there; each folder's name is a snapshot's id` : `Delete its folder there, once you know that you no longer need it`}. \`opscrew status${flags}\` shows the last one, and \`opscrew restore <id>${flags}\` puts one back.`,
    },
  );
}

/**
 * Stops before `what` while the app moves to another target. Asked before anything about where its
 * data is: during a move to a cloud, or from one, the plan names a side that may have none of it.
 */
export function requireNoRetarget({ plan }: Pick<SnapshotRun, "plan">, what: string): void {
  const retarget = moveInProgress(plan);
  if (retarget === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${retarget.message} OpsCrew does not ${what} while the app moves. ${NOTHING_CHANGED}`,
    { hint: retarget.hint },
  );
}

/**
 * Stops (`PHASE_PRECONDITION`, nothing changed) before `what` (`take a snapshot`) while a move runs
 * (to another target, `opscrew retarget`, or of a service between the app's servers) or a run of
 * the environment's deploy workflow is queued or in progress, naming it, or a benchmark is at work
 * on one of the app's servers. This computer without the local runner deploys only through
 * `opscrew provision`, whose lock the script waits for.
 * `opens`: `opscrew maintenance off`, the only way out of a closed app, so a service's move doesn't
 * stop it, nor GitHub when it can't say whether a deploy runs: `opens` is then called with the reason,
 * and the lock on each server keeps the two apart only while a step of either runs there.
 * A repository that isn't on GitHub is asked about at its own host ({@link hostDeploy}). Where that
 * can't be asked, `what` goes on, and `run.unseenDeploy` says so for its approval.
 */
export async function requireNoDeployOrMove(
  run: SnapshotRun,
  what: string,
  o: { opens?: (why: string) => void } = {},
): Promise<void> {
  const { deps, plan, flags, services } = run;
  requireNoRetarget(run, what);
  if (plan.move !== undefined && o.opens === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${plan.move.service} moves between the app's servers, so OpsCrew does not ${what} until the move is finished. ${NOTHING_CHANGED}`,
      {
        hint: `Finish the move first: \`${MOVE_COMMAND}${flags}\` takes it on, and \`${FINISH_COMMAND}${flags}\` ends it once the app runs on the new copy. Then try again.`,
      },
    );
  }
  if (deploysOnTheirOwn(plan)) await requireNoDeploy(run, what, o);
  await refuseBesideBenchmark(deps, plan, what, { services });
}

/**
 * The approval's lines that OpsCrew can't see whether a deploy runs, at the repository's host and on
 * the servers it looked at: none when it can.
 */
export function unseenDeployLines(
  run: Pick<SnapshotRun, "unseenDeploy" | "unsureServers">,
): string[] {
  const servers = [...(run.unsureServers ?? [])];
  return [
    ...(run.unseenDeploy === undefined ? [] : [run.unseenDeploy]),
    ...(servers.length === 0 ? [] : [unsureServersText(run, servers)]),
  ];
}

/** That `servers` didn't say whether a deploy is at work there, and what going on risks. */
export function unsureServersText(
  run: Pick<SnapshotRun, "unseenDeploy">,
  servers: readonly string[],
): string {
  const either = run.unseenDeploy === undefined ? "" : " either";
  return `OpsCrew could not see on ${listText(servers.map(serverWords))} whether a deploy is at work there${either}. If one is, going on could leave the app or its data half changed: make sure that none runs first.`;
}

/** The part of {@link requireNoDeployOrMove} that asks the repository's host. */
async function requireNoDeploy(
  run: SnapshotRun,
  what: string,
  o: { opens?: (why: string) => void },
): Promise<void> {
  const { deps, plan, environment, services } = run;
  if (!onGitHub(plan.cicd)) {
    const { running, unseen } = await hostDeploy(deps, plan, run.gitPlatform);
    if (unseen !== undefined) run.unseenDeploy = unseen;
    if (running === undefined) return;
    const { displayName, texts } = gitPlatformByCicdProvider(plan.cicd.provider);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A deploy ${texts.pipelineNoun} of ${environment} on ${displayName} is queued or in progress: ${running}. OpsCrew does not ${what} during a deploy, so the two never race. ${NOTHING_CHANGED}`,
      { hint: "Let it end, or cancel it there if it only waits for a person, then try again." },
    );
  }
  const { owner, repo } = await githubCoordinates(gitClient(deps), deps.env);
  const api = services.github === undefined ? await githubClientFromToken(deps) : services.github;
  if (!api) {
    throw missing("GitHub", githubConnector({ token: undefined, fetch: deps.fetch }).credentials);
  }
  const running = await runningDeploy({ api, owner, repo }, plan).catch((error: unknown) => {
    if (o.opens === undefined) throw error;
    o.opens(deps.redactor.redact(errorText(error).replace(/\.$/, "")));
    return undefined;
  });
  if (running === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `A run of ${environment}'s deploy workflow is queued or in progress: ${running.url}. OpsCrew does not ${what} during a deploy, so the two never race. ${NOTHING_CHANGED}`,
    { hint: "Let it end, then try again." },
  );
}
