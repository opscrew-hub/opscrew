import { posix } from "node:path";
import type { GitClient } from "@opscrew/connector-github";
import type { IacEngine, PhaseName } from "@opscrew/contracts";
import { OpsCrewError, toPosixRelative } from "@opscrew/core";
import { engineLabel } from "@opscrew/iac-engine";
import {
  certificateInState,
  checkEnvironmentKey,
  DEPLOY_PAUSED_VARIABLE,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  isCloudTarget,
  type OneTimeCost,
  releasedByUser,
  secretsOnServer,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { failureReason } from "../destroy/deletion";
import { workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import type { MoveShell } from "../move/shells";
import { type PromotionOnBranch, promotionOnBranch } from "../replica/stay-paused";
import { namedEnvironmentFlag, planFile, secretsKept } from "../runners/words";
import {
  type PlanApproval,
  type ProjectEngine,
  projectEngine,
  startBilling,
  withOneTime,
  writePlanIfChanged,
} from "../shared";
import {
  clearDeployPause,
  type DeployPause,
  pinnedText,
  readableDeployPause,
  rotationWindowText,
} from "../shared/deploy-pause";
import { startWorkflow } from "../shared/start-run";
import type { CloudflareSetup, GitHubSetup } from "./credentials";
import type { DependabotStep } from "./dependabot";
import type { PlanAndApplyResult } from "./plan-apply";
import {
  chooseDeployBranch,
  type DeployBranch,
  localDeployBranch,
  type PublishResult,
  previewsNext,
  publishDeploySetup,
  type RecoveryCopy,
} from "./publish";
import { pushStartsRun } from "./push-paths";
import { withCloudflareZone } from "./render";
import { deploySecretsStoredFor } from "./secrets";
import { withPlacement } from "./servers";
import type { ProvisionOptions } from "./types";

/** The phases that run the provision flow. */
export type ProvisionPhase = Extract<PhaseName, "provision" | "dns">;

/** The saved infrastructure plans the `--approve` hashes name. */
export interface SavedInfrastructureHashes {
  /** The main plan to apply instead of planning again (never a removal plan). */
  apply?: string;
  /** The saved removal plan of an earlier setup (an own server's switch, Portainer's Cloudflare). */
  removal?: string;
  /** The saved plan of the `storage` root (the app's bucket). */
  storage?: string;
  /** The saved plan of the `backups` root (the off-server copies' bucket). */
  backups?: string;
}

/**
 * The branch the deployment files go on, picked (and checked to start from the latest
 * `plan.cicd.branch`) before anything changes; `undefined` when the run commits nothing.
 */
export async function deployBranchFor(
  deps: PhaseDeps,
  input: {
    git: GitClient;
    github: GitHubSetup;
    plan: DeployPlan;
    phase: ProvisionPhase;
    commits: boolean;
    push: boolean;
  },
): Promise<DeployBranch | undefined> {
  const { git, plan, phase } = input;
  if (!input.commits) return undefined;
  return input.push
    ? chooseDeployBranch(deps, git, input.github, plan, phase)
    : {
        branch: await localDeployBranch(
          git,
          workflowBranch(plan, input.github.defaultBranch),
          plan.app.key,
          phase,
        ),
      };
}

/**
 * The plan with the zone Cloudflare named for the domain. Names the schema can only check against
 * the zone (a `www.` alias or a Portainer subdomain beyond Cloudflare's free certificate) stop
 * the run here, before anything is rendered, planned or changed.
 */
export function withLearnedZone(
  deps: Pick<PhaseDeps, "redactor">,
  plan: DeployPlan,
  cloudflare: CloudflareSetup | undefined,
  command: string,
): { plan: DeployPlan; zoneLearned: boolean } {
  if (cloudflare === undefined || plan.dns.zone === cloudflare.zoneName) {
    return { plan, zoneLearned: false };
  }
  const learned = withCloudflareZone(plan, cloudflare);
  const parsed = DeployPlanSchema.safeParse(learned);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.join(".") || "plan";
    throw new OpsCrewError(
      "ARTIFACT_INVALID",
      deps.redactor.redact(
        `opscrew/plan.yaml cannot be provisioned in the Cloudflare zone ${cloudflare.zoneName}: ${field} ${issue?.message ?? "is not valid"}. Nothing was changed.`,
      ),
      { hint: `Fix the field shown above in opscrew/plan.yaml, then run \`${command}\` again.` },
    );
  }
  return { plan: learned, zoneLearned: true };
}

/** The project's engine and environment ({@link projectEngine}), saying which engine is used. */
export async function provisionEngine(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: Pick<ProvisionOptions, "engine" | "services">,
): Promise<ProjectEngine> {
  const setup = await projectEngine(deps, plan, {
    preference: options.engine,
    services: options.services,
  });
  if (certificateInState(plan) && setup.engine.info.name !== "tofu") {
    const { root, environment, app } = deps.paths;
    const command = `opscrew provision${await commandFlags(root, environment, app)}`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The load balancer's certificate comes with its private key, which ${engineLabel(setup.engine.info.name)} would keep unencrypted in its state, so OpsCrew provisions this app only with OpenTofu. Nothing was changed.`,
      {
        hint: `Install OpenTofu (https://opentofu.org/docs/intro/install/) and run \`${command}\` again, without \`--engine terraform\`, or set \`scaling.loadBalancer.kind: edge\`.`,
      },
    );
  }
  deps.reporter.info(`Using ${engineLabel(setup.engine.info.name)} ${setup.engine.info.version}.`);
  if (plan.infra.stateEncryption && setup.engine.info.name !== "tofu") {
    deps.reporter.warn(
      "Terraform cannot encrypt its state; .opscrew/tfstate stays unencrypted on this computer. Keep it private (it is git-ignored).",
    );
  }
  return setup;
}

/**
 * The root module's current outputs: the apply's (or, when it changed nothing, the state's as
 * `planAndApply` read them), else, after `--plan-only`, read from the state (`{}` when that fails).
 */
export async function currentOutputs(
  iac: Pick<PlanAndApplyResult, "outputs">,
  engine: IacEngine,
  dir: string,
  env: Record<string, string | undefined>,
): Promise<Record<string, unknown>> {
  if (Object.keys(iac.outputs).length > 0) return iac.outputs;
  return engine.output(dir, { env }).catch(() => ({}));
}

/** Sensitive root-module outputs (the tunnel and Access tokens): never returned or printed. */
const SENSITIVE_OUTPUTS = new Set([
  "tunnel_token",
  "portainer_tunnel_token",
  "deploy_service_token_client_id",
  "deploy_service_token_client_secret",
]);

/** The outputs without the sensitive ones, for the result (callers print or forward it). */
export function publicOutputs(outputs: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(outputs).filter(([name]) => !SENSITIVE_OUTPUTS.has(name)),
  );
}

/**
 * `opscrew/plan.yaml` after this run, for `record(otherApplied)`: the approvals (`approvals` is
 * read when called, so later ones count), the domain URL, the infrastructure apply (`iac`) and,
 * with `otherApplied`, a change on the server or in Portainer. A new deployment after
 * `opscrew destroy` is no longer destroyed. Once the deployment has an apply, each billed cost item
 * without `since` is billed from now (031 US4), and the `setupFee` creating its server charged is
 * recorded. `current` is the plan as later steps of the run changed it (the input's when absent).
 * `updatedAt` is left to `writePlanIfChanged`.
 */
export function deploymentRecord(
  deps: Pick<PhaseDeps, "clock">,
  input: {
    plan: DeployPlan;
    url: string | undefined;
    iac: Pick<PlanAndApplyResult, "planHash" | "applied">;
    approvals: readonly PlanApproval[];
    /** The one-time fee of the server this apply created, when its provider charged one. */
    setupFee?: OneTimeCost | undefined;
  },
): (otherApplied: boolean, current?: DeployPlan) => DeployPlan {
  const now = deps.clock.now().toISOString();
  const { plan, url, iac, approvals, setupFee } = input;
  const {
    destroyedAt,
    url: _url,
    tuned: _tuned,
    edgeNames: _names,
    webPortsOpenTo,
    ...previous
  } = plan.deployment;
  // As the apply left it (`withAppliedWebPorts`); a server the app left takes it along.
  const web = webPortsOpenTo !== undefined && isCloudTarget(plan.target) ? { webPortsOpenTo } : {};
  const first = previous.lastApplyAt === undefined || destroyedAt !== undefined;
  return (otherApplied, current = plan) => {
    // The servers that hold settings change during a run (tuning/), and so do the names an edge
    // has its certificates for (#599), so `current` has them.
    const { tuned, edgeNames } = current.deployment;
    const deployment = {
      ...previous,
      ...(edgeNames === undefined ? {} : { edgeNames }),
      ...(tuned === undefined ? {} : { tuned }),
      ...web,
      ...(url ? { url } : {}),
      ...(iac.planHash && iac.applied ? { lastPlanHash: iac.planHash } : {}),
      ...(iac.applied || otherApplied ? { lastApplyAt: now } : {}),
    };
    const running = deployment.lastApplyAt === undefined ? plan.cost : startBilling(plan.cost, now);
    const recorded = {
      ...current,
      approvals: [...plan.approvals, ...approvals],
      cost: setupFee === undefined ? running : withOneTime(running, setupFee),
      deployment,
    };
    // The deployment's first apply: nothing runs anywhere yet, so each service's place is the
    // plan's. Recorded now, a run that stops for another approval leaves no service seeming to
    // run on the app's server, which the next run would refuse as an unplanned move.
    return first && deployment.lastApplyAt !== undefined ? withPlacement(recorded) : recorded;
  };
}

/**
 * Whether the deploy secrets are stored after this run: stored now (`store`, its approval
 * asked by `save`), or else stored for `where` by an earlier run from this computer, where the
 * `plan`'s environment keeps them; a warning says when they are not, because a deploy would then
 * fail. `noun` names what they are for.
 */
export async function deploySecretsStep(
  deps: PhaseDeps,
  input: {
    store: boolean;
    save: () => Promise<void>;
    plan: DeployPlan;
    where: { host: string; owner: string; repo: string };
    noun: "server" | "app";
  },
): Promise<boolean> {
  if (input.store) {
    await input.save();
    return true;
  }
  const stored = await deploySecretsStoredFor(deps, input.plan, input.where);
  if (!stored) {
    deps.reporter.warn(
      `The deploy secrets are not stored ${secretsKept(input.plan)}${secretsOnServer(input.plan) ? "" : ` for this ${input.noun}`} yet, so a deploy would fail. Before merging the pull request, run \`opscrew provision\` in a terminal in the project directory to store them.`,
    );
  }
  return stored;
}

/**
 * Writes `opscrew/plan.yaml` (when it changed), then commits `files` and the plan on
 * the deploy branch (with the recovery copy when this computer's files changed), pushes it and
 * opens the pull request (each after its own approval).
 */
export async function publishDeployment(
  deps: PhaseDeps,
  input: {
    git: GitClient;
    github: GitHubSetup;
    plan: DeployPlan;
    files: readonly string[];
    push: boolean;
    secretsStored: boolean;
    phase: ProvisionPhase;
    branch: DeployBranch | undefined;
    /** Dependabot's configuration (`deploySetupDependabot`), for the pull request's body. */
    dependabot: DependabotStep | undefined;
    /** What the recovery copy's first key needs (`ProvisionOptions.recovery`). */
    recovery?: ProvisionOptions["recovery"];
    /** The recovery copy this run already brought up to date (`recoveryCopyFiles`). */
    recoveryCopy?: RecoveryCopy;
    /** The pull request's paragraph on OpsCrew's agent (`agentPullRequestParagraph`). */
    agentNote?: string | undefined;
    /** What the app still needs in its own code, for the pull request. */
    appNote?: string | undefined;
  },
): Promise<{ plan: DeployPlan; published: PublishResult }> {
  await writePlanIfChanged(deps, input.plan);
  const published = await publishDeploySetup(deps, {
    git: input.git,
    github: input.github,
    plan: input.plan,
    paths: [...input.files, toPosixRelative(deps.paths.root, deps.paths.files.plan)],
    push: input.push,
    secretsStored: input.secretsStored,
    phase: input.phase,
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    ...(input.dependabot !== undefined ? { dependabot: input.dependabot } : {}),
    ...(input.recovery !== undefined ? { recovery: input.recovery } : {}),
    ...(input.recoveryCopy !== undefined ? { recoveryCopy: input.recoveryCopy } : {}),
    ...(input.agentNote !== undefined ? { agentNote: input.agentNote } : {}),
    appNote: input.appNote,
  });
  return { plan: input.plan, published };
}

/**
 * What deploys the app once the secrets are stored: merging the deploy pull request (or the
 * branch this run published). When nothing was published and no pull request is open (the files
 * are already on `published.base`) and the secrets were stored again in this run (`storedNow`),
 * how a changed value reaches the running app; else `undefined`.
 */
export function mergeDeploysNote(
  plan: Pick<DeployPlan, "cicd" | "environment">,
  published: PublishResult,
  storedNow: boolean,
  /** The deploy workflow's `on.push.paths` (`workflowPushPaths`), when it has a filter. */
  workflow: { pushPaths?: readonly string[] } = {},
): string | undefined {
  const { base } = published;
  if (releasedByUser(plan)) {
    const release = `\`opscrew release${namedEnvironmentFlag(plan)}\``;
    const merge =
      published.prUrl ||
      (published.published && published.branch !== base ? published.branch : undefined);
    if (merge) {
      return `Merging ${merge} deploys nothing by itself: no pipeline deploys the app any more. Merge it, update your checkout of ${base}, then deploy with ${release}.`;
    }
    if (published.published) return undefined;
    return storedNow
      ? `OpsCrew stored the deploy secrets ${secretsKept(plan)} again. If you changed a value, the running app gets it from ${release.replace(/`$/, " --again`")}.`
      : undefined;
  }
  if (published.prUrl) {
    const { changed } = published;
    // A merge that changes none of the files the deploy reads (only opscrew/plan.yaml) starts no run.
    if (
      workflow.pushPaths !== undefined &&
      changed !== undefined &&
      !pushStartsRun(workflow.pushPaths, changed)
    ) {
      return `Merging ${published.prUrl} records the change but starts no deploy, since it changes none of the files the deploy reads. The app gets it at the next deploy: run ${posix.basename(plan.cicd.workflowPath)} on ${base} in GitHub Actions, or wait for the next push.`;
    }
    return `Merging ${published.prUrl} deploys the app.`;
  }
  if (published.published) {
    return published.branch !== base
      ? `Merging ${published.branch} into ${base} deploys the app.`
      : undefined;
  }
  return storedNow
    ? `OpsCrew stored the deploy secrets ${secretsKept(plan)} again. If you changed a value, the running app gets it on its next deploy: run ${posix.basename(plan.cicd.workflowPath)} on ${base} in GitHub Actions, or push a commit.`
    : undefined;
}

/**
 * {@link mergeDeploysNote} for a preview environment, which never deploys by itself: what the next
 * pull request gets once the preview workflow is merged (or already is, when nothing was
 * published and no pull request is open).
 */
export function previewsMergeNote(plan: DeployPlan, published: PublishResult): string {
  const { base, branch, prUrl } = published;
  if (prUrl) return `Once ${prUrl} is merged, ${previewsNext(plan)}.`;
  if (published.published && branch !== base) {
    return `Once ${branch} is merged into ${base}, ${previewsNext(plan)}.`;
  }
  return `Previews are set up: ${previewsNext(plan)}.`;
}

/**
 * Said beside {@link mergeDeploysNote} while a rollback pins the environment (`pause`, ADR 0023):
 * what this run merges deploys only once its deploys resume, with `--deploy`, or for a promoted
 * environment with `opscrew promote` after resuming; while a credential rotation pauses them, only
 * once it ends; `undefined` otherwise.
 */
export async function pausedMergeNote(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  plan: DeployPlan,
  pause: DeployPause | undefined,
): Promise<string | undefined> {
  if (pause?.reason === "rotation") {
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, plan.app.key);
    return `The deploys of ${checkEnvironmentKey(plan)} are paused since ${pause.since} for ${await rotationWindowText(deps, plan, flags, pause.hash)}. The merged files deploy only once it ends.`;
  }
  if (pause?.reason !== "rollback") return undefined;
  const environment = deps.paths.environment;
  const resume = `opscrew rollback${await commandFlags(deps.paths.root, environment, plan.app.key)} --resume`;
  const deploys =
    plan.environment?.deploySource.from === "promote"
      ? `\`${resume}\`, then \`opscrew promote --to ${environment}\``
      : `\`${resume} --deploy\``;
  return `The deploys of ${checkEnvironmentKey(plan)} are paused since ${pause.since}: ${pinnedText(pause)}. The merged files deploy only after ${deploys}.`;
}

/**
 * Reports {@link pausedMergeNote} for the environment's pause in GitHub, read without asking the
 * token for a new permission ({@link readableDeployPause}); nothing when no rollback or rotation
 * holds it.
 */
export async function reportPausedMerge(
  deps: Pick<PhaseDeps, "paths" | "reporter" | "redactor">,
  plan: DeployPlan,
  github: Parameters<typeof readableDeployPause>[0],
): Promise<void> {
  const note = await pausedMergeNote(deps, plan, await readableDeployPause(github, plan));
  if (note !== undefined) deps.reporter.info(note);
}

/**
 * Resumes the deploys a database's promotion paused (`pause`, read before the run; 057 plan 19.)
 * once the deploys' branch holds the promoted `opscrew/plan.yaml` and no deploy from there can
 * start another promoted database's old primary ({@link promotionOnBranch}, which reaches the
 * standbys through `shell`), then starts the deploy workflow there (as `opscrew rollback --resume
 * --deploy` does), each audited; until then the pause stays, and one line says to merge the pull
 * request and run `again`. A move's, a rotation's or a rollback's pause stays for its own command
 * to end. A failure is a warning saying how to go on by hand. Returns whether it resumed them.
 */
export async function resumePromotedDeploys(
  deps: Pick<PhaseDeps, "audit" | "reporter" | "redactor" | "paths">,
  github: GitHubSetup,
  plan: DeployPlan,
  pause: DeployPause | undefined,
  again: string,
  shell: (server: string) => Promise<MoveShell>,
): Promise<boolean> {
  if (pause?.reason !== "promote") return false;
  const key = checkEnvironmentKey(plan);
  const branch = workflowBranch(plan, github.defaultBranch);
  const file = planFile(plan);
  let on: PromotionOnBranch;
  try {
    on = await promotionOnBranch(github, plan, pause.since, shell);
  } catch (error) {
    deps.reporter.warn(
      deps.redactor.redact(
        `OpsCrew could not read ${file} on ${branch} (${failureReason(error)}), so the deploys of ${key} stay paused. Run \`${again}\` again once GitHub answers: it resumes them when ${branch} holds the promoted plan.`,
      ),
    );
    return false;
  }
  const { merged, why } = on;
  if (!merged) {
    deps.reporter.info(
      `The deploys of ${key} stay paused: the database's promotion paused them on ${pause.since}, and ${branch} does not hold its rewritten ${file} yet. Merge the pull request, then run \`${again}\` again (it resumes the deploys).`,
    );
    return false;
  }
  if (why !== undefined) {
    deps.reporter.warn(
      deps.redactor.redact(
        `The deploys of ${key} stay paused: ${why}, so a deploy from there could point the app at a database's old primary. ${
          why.startsWith(branch)
            ? "Merge the pull request"
            : `Pull the latest ${file} (\`git pull\`), or check that database's servers`
        }, then run \`${again}\` again (it resumes the deploys).${
          why.startsWith(branch)
            ? ""
            : ` If no other computer promoted it, you can also remove ${key} from the repository variable ${DEPLOY_PAUSED_VARIABLE} (Settings → Secrets and variables → Actions → Variables).`
        }`,
      ),
    );
    return false;
  }
  try {
    if (!(await clearDeployPause(deps, github, plan, "promote", pause.since))) return false;
  } catch (error) {
    deps.reporter.warn(
      `OpsCrew could not resume the deploys of ${key} (${failureReason(error)}). Remove ${key} from the repository variable ${DEPLOY_PAUSED_VARIABLE} (Settings → Secrets and variables → Actions → Variables), or the deploys stay paused.`,
    );
    return false;
  }
  deps.reporter.info(
    `The deploys of ${key} resume: the database's promotion paused them on ${pause.since} until ${branch} held its rewritten ${file}, as it does now.`,
  );
  await deployPromotedFiles(deps, github, plan);
  return true;
}

/**
 * Starts the deploy workflow on its branch, which deploys the promoted plan's files (audited once
 * GitHub accepts it); a promoted environment, which has no branch of its own, is told to run
 * `opscrew promote` instead. A failure is a warning saying how to start it by hand.
 */
async function deployPromotedFiles(
  deps: Pick<PhaseDeps, "audit" | "reporter" | "redactor" | "paths">,
  github: GitHubSetup,
  plan: DeployPlan,
): Promise<void> {
  const source = plan.environment?.deploySource;
  if (source?.from === "promote") {
    const name = deps.paths.environment;
    deps.reporter.info(
      `Run \`opscrew promote --to ${name}\` to deploy them: ${name} deploys what ${source.source} runs.`,
    );
    return;
  }
  const workflow = posix.basename(plan.cicd.workflowPath);
  const branch = plan.cicd.branch;
  const { owner, repo } = github;
  try {
    await startWorkflow(deps, plan, github.api, owner, repo, workflow, branch, {}, () =>
      deps.audit.append({
        kind: "provider-call",
        actor: "opscrew",
        action: "dispatch workflow",
        phase: "provision",
        target: `${owner}/${repo}`,
        decision: "approved",
        detail: `${workflow} on ${branch}: the promoted database's files`,
      }),
    );
  } catch (error) {
    deps.reporter.warn(
      deps.redactor.redact(
        `OpsCrew could not start the deploy workflow (${failureReason(error)}). Run ${workflow} on ${branch} in GitHub Actions, or push a commit, to deploy the promoted database's files.`,
      ),
    );
    return;
  }
  deps.reporter.success(
    `Started the deploy workflow (${workflow} on ${branch}), which deploys the promoted database's files.`,
  );
}
