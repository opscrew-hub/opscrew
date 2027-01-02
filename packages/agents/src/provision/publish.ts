import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import type { GitClient, PullRequest } from "@opscrew/connector-github";
import type { PhaseName } from "@opscrew/contracts";
import {
  exists,
  isUserFacingError,
  listText,
  OpsCrewError,
  officialPluginSpec,
  shortAgeRecipient,
  upperFirst,
  writeFileAtomic,
} from "@opscrew/core";
import {
  CHECK_WORKFLOW_FILE,
  deploySecretName,
  hasPreviewGate,
  homeMode,
  isOwnSwarmPlan,
  k8sManifestDir,
  kubernetesCloudflare,
  kubernetesTarget,
  OUTSIDE_CHECK_WORKFLOW_FILE,
  PIPELINES,
  type PreviewGatePlan,
  pagesVerificationRootDir,
  portainerDeployBranch,
  portainerStackTemplatePath,
  portainerTarget,
  previewGateHostname,
  previewRecipeDir,
  previewWorkflowPath,
  type RenderedFile,
  releaseScriptPath,
  renderWranglerConfig,
  runnerLabel,
  runtimeDir,
  serviceImageChanges,
  serviceImagesOf,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  isCloudHostTarget,
  isHostingTarget,
  isKubernetesTarget,
  isManagedCloudTarget,
  isServerlessProvider,
  type ManagedCloudProvider,
  onGitHub,
  releasedByUser,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import {
  MANAGED_CLOUD_VARIABLES,
  type ManagedCloudVariable,
  type ManagedCloudVariableInput,
} from "../apps/secret-names";
import type { PhaseDeps } from "../context";
import { OWN_SERVER_BACKUPS_NOTE } from "../design/own";
import { PORTAINER_HOST_NOTE, portainerBackupsNote, portainerHasData } from "../design/portainer";
import { followsBranch, workflowBranch } from "../environments/branches";
import { requireNoUnmigratedRuntimeSwitch } from "../game-migrate/guard";
import { homeForwards } from "../home/forwards";
import { hostingPullRequestBody } from "../hosting/provision-pr";
import { planProvider, providerProfile } from "../providers";
import {
  imageRegistry,
  pipelinePlace,
  planFile,
  planWhere,
  secretsKept,
  secretsPlace,
} from "../runners/words";
import {
  copyPath,
  keyHandoverNote,
  type RefreshRecoveryOptions,
  refreshRecoveryCopy,
  SOPS_CONFIG_PATH,
} from "../secrets";
import { appBranchNames, numberedBranches } from "../shared/app-branches";
import { consumeApprovedArtifacts, type MovedImage, movedImageLines } from "../shared/files";
import { commitPaths, requireRunnablePipelines } from "../shared/pipeline-commit";
import { onlyRecordsDiffer } from "../shared/provisioned-plan";
import { planStopsText } from "../snapshot/folders";
import {
  checkWorkflowFiles,
  deployReviewLines,
  type ReviewChecks,
  reviewListLines,
  scanSecrets,
  workflowItems,
} from "./checklist";
import { createdTarget } from "./created";
import { type GitHubSetup, portainerCloudflare } from "./credentials";
import { type DependabotStep, dependabotPullRequestLines } from "./dependabot";

/**
 * Branch holding the generated deployment files of the repository's first app, then `-2`, `-3`,
 * …; a further app's is `opscrew/deploy-setup-<key>`, then `_2`, … (`appBranchNames`).
 */
export const DEPLOY_SETUP_BRANCH = "opscrew/deploy-setup";

/** The outside check's workflow: one per repository, which every app of it at home shares. */
const OUTSIDE_CHECK_WORKFLOW_PATH = `.github/workflows/${OUTSIDE_CHECK_WORKFLOW_FILE}`;

/**
 * True when the pipeline file holds the server's address and SSH host key, so that nobody who starts
 * a run can lead a deploy elsewhere with a variable.
 */
export function pinsServerAddress(plan: Pick<DeployPlan, "cicd" | "environment">): boolean {
  return !releasedByUser(plan) && PIPELINES[plan.cicd.provider].pinsServerAddress;
}

/** What the approval to write `plan`'s files says when the pipeline file holds the address. */
export function pinnedAddressNote(plan: DeployPlan): string | undefined {
  if (!pinsServerAddress(plan)) return undefined;
  const address = homeMode(plan) ? "address on your home network" : "address";
  return `${plan.cicd.workflowPath} holds your server's ${address} and its SSH host key, once OpsCrew knows them: everyone who can read the repository sees them.`;
}

/** The pull request's line about the outside check's workflow (`flag`: ` --env <name>`, or ""). */
function outsideCheckLine(flag: string): string {
  return `- \`${OUTSIDE_CHECK_WORKFLOW_PATH}\`: the outside check, which \`opscrew verify${flag}\` starts. From GitHub's network, outside your home, it requests the site on ports 80 and 443 and logs only each try's status code. It has no permissions, secrets or actions, changes nothing and never gets your home's address. Every app of this repository at home uses this one file.`;
}

/**
 * What a server at home needs on the router before its pull request is merged, from the plan
 * alone: the server's address on the home network, which `opscrew provision` named, and SSH's
 * sources are never written into this text. With DNS only, the first deploy fetches the
 * site's certificate through the forwards; behind the proxy, Cloudflare reaches the server
 * through them.
 */
function homeRouterLines(plan: DeployPlan, flag: string): string[] {
  const ipv4 = plan.target.provider === "own" && plan.target.home?.ipv4 === true;
  const updater = plan.dns.provider === "cloudflare";
  const proxied = updater && plan.dns.proxied;
  const ipv6Rule = "allow inbound TCP 80 and 443 to this server in your router's IPv6 firewall.";
  const lines = [
    // An AAAA record without IPv4; with DNS only, also beside the A while there is IPv6.
    ...homeForwards({ ipv4, noNat: false, aaaa: !ipv4 }),
    ...(ipv4 && !proxied
      ? [
          updater
            ? `While your connection has IPv6, the site also has an AAAA record: ${ipv6Rule}`
            : `If you add an AAAA record for the site, ${ipv6Rule}`,
        ]
      : []),
    ...(ipv4 ? ["When the server has its public IPv4 address itself, it needs no forwards."] : []),
  ];
  const when = proxied
    ? "so Cloudflare reaches your server"
    : "the first deploy fetches the site's certificate through them";
  const written = pinsServerAddress(plan)
    ? `which this pull request writes only in \`${plan.cicd.workflowPath}\``
    : "which is never written here";
  return [
    `**Before merging, set your router** (${when}). \`opscrew provision${flag}\` named the server's address on your home network, ${written}:`,
    ...lines.map((line) => `- ${line}`),
  ];
}

/** The pull request's line about the recovery copy at `path`, when it is in the pull request. */
const recoveryCopyLine = (path: string) =>
  `- \`${path}\`: the encrypted recovery copy of what OpsCrew keeps on your computer for this app (its generated secrets, the deploy key, the infrastructure state and its records). Only the age keys \`${SOPS_CONFIG_PATH}\` names open it; the names of the files in it are readable. \`opscrew secrets restore\` rebuilds them on another computer.`;

export interface PublishResult {
  /** The branch holding the files: the current one when nothing was committed. */
  branch: string;
  /** The branch the pull request goes into (`workflowBranch`). */
  base: string;
  /** This run's commit, when it committed anything. */
  commit?: string;
  prUrl?: string;
  /**
   * False when there was nothing to publish: the files did not change and GitHub has them as this
   * clone does. True when this run committed them or the branch holds them unpushed; `pushed`
   * then says whether they reached GitHub.
   */
  published: boolean;
  pushed: boolean;
  /**
   * Every file the pushed branch changes since it left `base`, OpsCrew's earlier runs' too (what
   * its pull request merges); absent when nothing was pushed or git could not tell.
   */
  changed?: string[];
}

/**
 * The pull request's next step: merging it deploys the app to `where` once the deploy secrets are
 * stored; while OpsCrew has no record of them (`secretsStored` false), first `opscrew provision` in
 * a terminal. `ready` says what is set up already; `flag` is the environment's ` --env <name>`.
 */
function nextStepLines(
  plan: DeployPlan,
  secretsStored: boolean | undefined,
  ready: string,
  where: string,
  flag: string,
): string[] {
  if (releasedByUser(plan)) {
    return [
      secretsStored === false
        ? `${ready}, but OpsCrew has no record of storing the deploy secrets ${secretsKept(plan)}. **Run \`opscrew provision${flag}\` in a terminal in the project directory**, which stores them.`
        : `${ready} and the deploy secrets are stored ${secretsKept(plan)}.`,
      `**Merging this pull request deploys nothing: you release the app yourself.** Once it is merged, update your checkout of \`${plan.cicd.branch}\`, look at what changed and run \`opscrew release${flag}\` to deploy it to ${where}. After that, run \`opscrew verify${flag}\`.`,
    ];
  }
  return secretsStored === false
    ? [
        `${ready}, but OpsCrew has no record of storing the deploy secrets ${secretsKept(plan)}, so a deploy would fail.`,
        `**Before merging, run \`opscrew provision${flag}\` in a terminal in the project directory.** It finds nothing to change, asks for the production environment values and stores the secrets. After that, merging this pull request deploys the app to ${where}. When the first deploy finishes, run \`opscrew verify${flag}\`.`,
      ]
    : [
        `${ready} and the deploy secrets are stored ${secretsKept(plan)}. **Merging this pull request deploys the app to ${where}.** After the first deploy finishes, run \`opscrew verify${flag}\`.`,
      ];
}

/** What the deploy-setup pull request's body says beyond the plan. */
interface DeploySetupBodyOptions {
  /** ` --env <name>` for the commands it names (`planWhere`); "" by default. */
  flag?: string;
  /** Whether the deploy secrets are known to be stored (default true). */
  secretsStored?: boolean;
  /** Dependabot's configuration: added in this pull request, or the user's and what it lacks. */
  dependabot?: DependabotStep;
  /** The recovery copy's path (`copyPath`) when it is in the pull request. */
  recoveryCopy?: string;
  /** What the run checked for the review lists (absent: left to the reviewer). */
  checks?: ReviewChecks;
  /** The paragraph on adding or removing OpsCrew's agent, when this run does. */
  agentNote?: string;
  /** What the app still needs in its own code before its first deploy, on a managed cloud. */
  appNote?: string | undefined;
  /** The files this run changes: an old pipeline among them goes (`runner: none`). */
  files?: readonly string[];
}

/**
 * How the workflow gets the image it deploys, for the pull request body: for a promoted
 * environment, from its source by `opscrew promote` (its workflow never builds); else built on
 * each push to the branch the environment follows.
 */
function imageArrives(plan: DeployPlan): { promoted: boolean; text: string } {
  const source = plan.environment?.deploySource;
  return source?.from === "promote"
    ? {
        promoted: true,
        text: `an image promoted from \`${source.source}\` with \`opscrew promote --to ${plan.environment?.name ?? "prod"}\` (it never builds)`,
      }
    : { promoted: false, text: `every push to \`${plan.cicd.branch}\`` };
}

/**
 * Describes the deploy workflow or pipeline file in the pull request body, naming the registry
 * ({@link imageRegistry}) and how a failed deploy rolls back on that CI host.
 */
function deployWorkflowLine(
  plan: DeployPlan,
  arrives: { promoted: boolean; text: string },
): string {
  if (releasedByUser(plan)) {
    return `- \`${releaseScriptPath(plan)}\`: what \`opscrew release\` runs on the server, which starts a version and rolls back when its health check fails. No pipeline deploys the app.`;
  }
  const path = `\`${plan.cicd.workflowPath}\``;
  if (arrives.promoted) {
    return `- ${path}: deploys ${arrives.text}, rolling back when the health check fails.`;
  }
  const registry = imageRegistry(plan.cicd);
  const { rollsBack } = PIPELINES[plan.cicd.provider];
  return `- ${path}: builds the image, pushes it to ${registry} and deploys it on ${arrives.text}, ${rollsBack}.`;
}

/** The line on the old pipeline of an app its user releases now. */
const removedPipelineLine = (plan: DeployPlan, flag: string): string =>
  `- \`${plan.cicd.workflowPath}\`: removed, so a push no longer starts a deploy. From now on you deploy the app with \`opscrew release${flag}\` (environment.runner "none").`;

/**
 * Pull request body for the generated deployment files. `secretsStored` (default true) says
 * whether the deploy secrets are known to be stored for this server; when they are
 * not, the body tells the user to run `opscrew provision` in a terminal before merging. It names
 * the domain or "the server", never the server's IP address (pull requests are often public).
 */
export function deploySetupPullRequestBody(
  plan: DeployPlan,
  version: string,
  options: DeploySetupBodyOptions = {},
): string {
  if (plan.environment?.previews !== undefined) {
    return previewsPullRequestBody(plan, version, options);
  }
  if (plan.target.provider === "portainer") return portainerPullRequestBody(plan, version, options);
  if (isOwnSwarmPlan(plan)) return ownSwarmPullRequestBody(plan, version, options);
  if (plan.target.provider === "localhost") return localPullRequestBody(plan, version, options);
  if (isServerlessProvider(plan.target.provider)) {
    return sitePullRequestBody(plan, version, options);
  }
  if (isKubernetesTarget(plan.target)) return kubernetesPullRequestBody(plan, version, options);
  if (isHostingTarget(plan.target)) return hostingPullRequestBody(plan, version, options);
  // A cloud's server that a deploy reaches over SSH (#87) needs no OIDC variables, only the deploy
  // secrets.
  if (isCloudHostTarget(plan.target)) return ec2ComposePullRequestBody(plan, version, options);
  if (isManagedCloudTarget(plan.target)) {
    return managedCloudPullRequestBody(plan, plan.target.provider, version, options);
  }
  const profile = providerProfile(planProvider(plan));
  const own = plan.target.provider === "own";
  const tunnel = plan.target.provider === "own" && plan.target.access === "tunnel";
  const home = homeMode(plan);
  const host = plan.dns.domain ?? (own ? "your server" : `the ${profile.serverNoun}`);
  const ready = own ? "Your server is prepared" : "The server is already running";
  const file = planFile(plan);
  const flag = options.flag ?? "";
  const runtime = runtimeDir(plan);
  const arrives = imageArrives(plan);
  const records =
    plan.dns.provider !== "cloudflare"
      ? "the outputs that describe your server"
      : home
        ? `the site's CAA records${plan.dns.www ? " and its www record" : ""} at Cloudflare; the address updater on your server keeps its A/AAAA records at your home's address`
        : "the Cloudflare DNS records that point the domain at your server";
  const created = createdTarget(plan);
  const creator = created === undefined ? undefined : cloudProvider(created.provider);
  // A server OpsCrew creates is in the root too, and `opscrew destroy` deletes it (ADR 0029, D15);
  // one the user ordered is only recorded there, and destroy releases it (D14).
  const serverItself =
    creator === undefined
      ? "OpsCrew never creates, reinstalls or deletes your server itself."
      : creator.terraform.connectorServerAdoption === true
        ? `It also records the ${creator.serverNoun} you ordered at ${creator.displayName}, which OpsCrew adopted for the app: \`opscrew destroy\` releases it and never deletes it.`
        : `It also creates the ${creator.serverNoun} the app runs on, on ${creator.displayName}, which \`opscrew destroy\` deletes with everything on it.`;
  const infra = own
    ? tunnel
      ? `the Cloudflare Tunnel that serves the app, its DNS records and the Cloudflare Access application GitHub Actions deploys through (works with OpenTofu and Terraform). ${serverItself}`
      : `${records} (works with OpenTofu and Terraform). ${serverItself}`
    : `infrastructure code for the ${profile.displayName} ${profile.serverNoun}${plan.dns.provider === "cloudflare" ? " and the Cloudflare DNS records" : ""} (works with OpenTofu and Terraform).`;
  return [
    `This pull request adds the deployment setup that OpsCrew generated from \`${file}\` for **${plan.app.name}**:`,
    "",
    `- \`${plan.infra.dir}/\` and \`opscrew/infra/modules/\`: ${infra}`,
    tunnel
      ? `- \`${runtime}/\`: Docker Compose and Caddy configuration for the server, and the Cloudflare Tunnel connector (\`cloudflared/compose.yaml\`; its token is only on the server).`
      : `- \`${runtime}/\`: Docker Compose and Caddy configuration for the server.`,
    deployWorkflowLine(plan, arrives),
    ...(releasedByUser(plan) && options.files?.includes(plan.cicd.workflowPath)
      ? [removedPipelineLine(plan, flag)]
      : []),
    ...(home && onGitHub(plan.cicd) ? [outsideCheckLine(flag)] : []),
    pinsServerAddress(plan)
      ? `- \`${file}\`: the deployment plan. The server's address${home ? " on your home network" : ""} and its SSH host key are in \`${plan.cicd.workflowPath}\`, so everyone who can read the repository sees them.`
      : `- \`${file}\`: the deployment plan. The server's IP address is not in the repository; \`opscrew status${flag}\` shows it on the computer that ran \`opscrew provision${flag}\`.`,
    ...(options.recoveryCopy === undefined ? [] : [recoveryCopyLine(options.recoveryCopy)]),
    ...dependabotPullRequestLines(options.dependabot),
    "",
    ...(home ? [...homeRouterLines(plan, flag), ""] : []),
    ...nextStepLines(plan, options.secretsStored, ready, host, flag),
    ...(own ? ["", OWN_SERVER_BACKUPS_NOTE] : []),
    ...appStopLines(plan),
    ...(options.agentNote !== undefined ? ["", options.agentNote] : []),
    ...deployReviewLines(
      options.checks,
      own
        ? "The host changes OpsCrew showed before applying them (Docker, the deploy user, SSH settings, the ufw firewall) match what you expect."
        : "The firewall rules in the infrastructure code match what you expect.",
    ),
    "",
    `Opened by OpsCrew ${version}.`,
  ].join("\n");
}

/** That the plan's own snapshots stop the app for a folder's copy (#617), after an empty line. */
function appStopLines(plan: DeployPlan): string[] {
  const stops = planStopsText(plan);
  return stops === undefined ? [] : ["", `**${stops}**`];
}

/**
 * The variables `plan`'s deploy workflow signs in with: under their usual names for the first
 * app's prod, and named as the deploy secrets are ({@link deploySecretName}) for every other
 * environment and app, so none of them reads or overwrites another's.
 */
export function managedCloudVariables(plan: DeployPlan): readonly ManagedCloudVariable[] {
  if (!isManagedCloudTarget(plan.target)) return [];
  return MANAGED_CLOUD_VARIABLES[plan.target.provider].map((variable) => {
    const own = deploySecretName(plan, variable.name);
    const first = own === `OPSCREW_${variable.name.replace(/^OPSCREW_/, "")}`;
    return first ? variable : { ...variable, name: own };
  });
}

/** {@link managedCloudVariables}' names, as a managed cloud's `renderWorkflow` takes them. */
export function managedCloudVariableInputs(
  plan: DeployPlan,
): Partial<Record<ManagedCloudVariableInput, string>> {
  return Object.fromEntries(managedCloudVariables(plan).map(({ input, name }) => [input, name]));
}

/** The variables with their sources; for any but the first app's prod, also whose the usual are. */
function managedCloudVariableLines(plan: DeployPlan, provider: ManagedCloudProvider): string[] {
  const variables = managedCloudVariables(plan);
  const usual = MANAGED_CLOUD_VARIABLES[provider]
    .filter(({ name }) => !variables.some((variable) => variable.name === name))
    .map(({ name }) => `\`${name}\``);
  const one = usual.length === 1;
  return [
    "**Before merging, add these GitHub Actions repository variables** (Settings → Secrets and variables → Actions → Variables) so the deploy workflow can sign in with OIDC (skip any that is there already):",
    ...variables.map((v) => `- \`${v.name}\`: from ${v.source}.`),
    ...(usual.length === 0
      ? []
      : [
          "",
          `Leave ${listText(usual)} as ${one ? "it is: that name is" : "they are: those names are"} for the first app's prod. If you once set ${one ? "it" : "them"} for this environment, set ${one ? "it" : "them"} to prod's ${one ? "value" : "values"} again.`,
        ]),
  ];
}

/**
 * What a later pull request says of the variables: the first app's prod has them already, and any
 * other environment deployed by an older OpsCrew reads new ones from this pull request on.
 */
function managedCloudVariableCheck(plan: DeployPlan, provider: ManagedCloudProvider): string[] {
  const variables = managedCloudVariables(plan);
  const usual = MANAGED_CLOUD_VARIABLES[provider].map(({ name }) => name);
  if (variables.some(({ name }) => !usual.includes(name))) {
    return managedCloudVariableLines(plan, provider);
  }
  return [
    `Before merging, confirm that the GitHub Actions OIDC repository variables (${usual.map((name) => `\`${name}\``).join(", ")}) are set in this repository (Settings → Secrets and variables → Actions → Variables).`,
  ];
}

/**
 * The pull request body for an ec2-compose host: the infrastructure code, the server's runtime
 * files, the SSH deploy workflow and the plan, then what is left before merging (the deploy
 * secrets, when OpsCrew has no record of them). Names the domain or "the EC2 instance", never its
 * address.
 */
function ec2ComposePullRequestBody(
  plan: DeployPlan,
  version: string,
  options: DeploySetupBodyOptions,
): string {
  const file = planFile(plan);
  const flag = options.flag ?? "";
  return [
    `This pull request adds the deployment setup that OpsCrew generated from \`${file}\` for **${plan.app.name}** on AWS:`,
    "",
    `- \`${plan.infra.dir}/\`: infrastructure code for the EC2 instance${plan.dns.provider === "cloudflare" ? " and the Cloudflare DNS records" : ""} (works with OpenTofu and Terraform).`,
    `- \`${runtimeDir(plan)}/\`: Docker Compose and Caddy configuration for the EC2 instance.`,
    `- \`${plan.cicd.workflowPath}\`: builds the image, pushes it to ${imageRegistry(plan.cicd)} and deploys it over SSH on every push to \`${plan.cicd.branch}\`, rolling back when the health check fails.`,
    `- \`${file}\`: the deployment plan. The instance's IP address is not in the repository; \`opscrew status${flag}\` shows it on the computer that ran \`opscrew provision${flag}\`.`,
    ...(options.recoveryCopy === undefined ? [] : [recoveryCopyLine(options.recoveryCopy)]),
    ...dependabotPullRequestLines(options.dependabot),
    "",
    ...appNoteLines(options.appNote),
    ...nextStepLines(
      plan,
      options.secretsStored,
      "The EC2 instance is already running",
      plan.dns.domain ?? "the EC2 instance",
      flag,
    ),
    ...deployReviewLines(
      options.checks,
      "The security group rules in the infrastructure code match what you expect.",
    ),
    "",
    `Opened by OpsCrew ${version}.`,
  ].join("\n");
}

/** {@link DeploySetupBodyOptions.appNote} as a paragraph of its own. */
const appNoteLines = (note: string | undefined): string[] =>
  note === undefined ? [] : [`**Before merging:** ${note}`, ""];

/**
 * The pull request body for a managed cloud (AWS, Azure, Google Cloud): the infrastructure code,
 * the keyless OIDC deploy workflow, the plan, and the repository variables required before the
 * first deploy can authenticate. Never includes secrets or private endpoints.
 */
function managedCloudPullRequestBody(
  plan: DeployPlan,
  provider: ManagedCloudProvider,
  version: string,
  options: DeploySetupBodyOptions,
): string {
  const providerName = officialPluginSpec(provider).displayName;
  const file = planFile(plan);
  const flag = options.flag ?? "";
  return [
    `This pull request adds the deployment setup that OpsCrew generated from \`${file}\` for **${plan.app.name}** on ${providerName}:`,
    "",
    `- \`${plan.infra.dir}/\`: infrastructure code for ${providerName} (works with OpenTofu and Terraform).`,
    `- \`${plan.cicd.workflowPath}\`: builds the container image and deploys on every push to \`${plan.cicd.branch}\` using keyless GitHub Actions OIDC (no long-lived cloud keys stored in GitHub Secrets).`,
    `- \`${file}\`: the deployment plan.`,
    ...(options.recoveryCopy === undefined ? [] : [recoveryCopyLine(options.recoveryCopy)]),
    "",
    `The ${providerName} infrastructure is set up.`,
    "",
    ...appNoteLines(options.appNote),
    ...managedCloudVariableLines(plan, provider),
    "",
    `Once those repository variables are set, merging this pull request deploys the app on every push to \`${plan.cicd.branch}\`. After the first deploy finishes, run \`opscrew verify${flag}\`.`,
    ...deployReviewLines(
      options.checks,
      `The ${providerName} infrastructure resources and OIDC trust conditions match what you expect.`,
    ),
    "",
    `Opened by OpsCrew ${version}.`,
  ].join("\n");
}

/**
 * What happens once a preview environment's workflow is on the repository's default branch: each
 * pull request from a branch of the repository that changes the app gets its preview.
 */
export function previewsNext(plan: DeployPlan): string {
  return `each pull request from a branch of this repository that changes the app gets its own preview at pr-<number>-<random>.${plan.environment?.previews?.domain}, an address nobody can guess, with a comment holding it; it is updated on each push and removed with its data when the pull request is closed or merged`;
}

/**
 * The pull request body for a preview environment (ADR 0026): its root (the server and the
 * wildcard record), the preview workflow, the recipe as the preview server has it without its
 * values, and the plan; no deploy workflow, runtime or Dependabot entry. Never the server's
 * address.
 */
function previewsPullRequestBody(
  plan: DeployPlan,
  version: string,
  options: DeploySetupBodyOptions,
): string {
  const base = plan.environment?.previews?.domain;
  const own = plan.target.provider === "own";
  const flag = options.flag ?? "";
  if (hasPreviewGate(plan)) return gatePullRequestBody(plan, version, options);
  const server = own
    ? "the proxied wildcard record"
    : `the ${providerProfile(planProvider(plan)).displayName} server previews run on and the proxied wildcard record`;
  // On the user's own Docker Swarm they may keep the record themselves, and the command that enforces
  // the bounds isn't a file of the recipe.
  const swarm = isOwnSwarmPlan(plan);
  const recipe = swarm
    ? "as your Docker Swarm's manager has it without its values: its bounds (`settings.env`), each preview's files (`template/`) and their checksums, which OpsCrew's command there checks before each start (`recipe.sha256`)."
    : "as the preview server has it without its values: its bounds (`settings.env`), each preview's files (`template/`) and the command that enforces them (`bin/opscrew-preview`).";
  return [
    `This pull request sets up previews of pull requests for **${plan.app.name}**, generated by OpsCrew from \`${planFile(plan)}\`:`,
    "",
    `- \`${plan.infra.dir}/\` and \`opscrew/infra/modules/\`: ${server} *.${base}${own ? ", which points at your server" : ""} (works with OpenTofu and Terraform).${swarm ? " They are not in this pull request when you set that record yourself." : ""}`,
    `- \`${previewWorkflowPath(plan)}\`: builds each pull request from a branch of this repository on ${pipelinePlace(plan.cicd)} and asks the preview server to start, update or remove its preview; pull requests from forks and Dependabot get none.`,
    `- \`${previewRecipeDir(plan)}/\`: the preview recipe you approved, ${recipe}`,
    `- \`${planFile(plan)}\`: the deployment plan. The server's IP address is not in the repository.`,
    ...(options.recoveryCopy === undefined ? [] : [recoveryCopyLine(options.recoveryCopy)]),
    "",
    options.secretsStored === false
      ? `The preview server is set up, but OpsCrew has no record of storing its secrets in ${secretsPlace(plan.cicd)}, so previews would fail. **Before merging, run \`opscrew provision${flag}\` in a terminal in the project directory.**`
      : `The preview server is set up and its secrets are stored in ${secretsPlace(plan.cicd)}. **Once this pull request is merged, ${previewsNext(plan)}.**`,
    ...deployReviewLines(
      options.checks,
      "The bounds in `settings.env` and the files in `template/` are the ones you approved.",
    ),
    "",
    `Opened by OpsCrew ${version}.`,
  ].join("\n");
}

/** {@link previewsPullRequestBody} for previews on a Docker Swarm in the user's Portainer. */
function gatePullRequestBody(
  plan: PreviewGatePlan,
  version: string,
  options: DeploySetupBodyOptions,
): string {
  const recipe = previewRecipeDir(plan);
  const flag = options.flag ?? "";
  return [
    `This pull request sets up previews of pull requests for **${plan.app.name}** on a Docker Swarm in your Portainer, generated by OpsCrew from \`${planFile(plan)}\`:`,
    "",
    `- \`${plan.infra.dir}/\` and \`opscrew/infra/modules/\`: the Cloudflare Tunnel of the previews (*.${plan.environment?.previews?.domain}) and of their gate (${previewGateHostname(plan)}), with their DNS records (works with OpenTofu and Terraform).`,
    `- \`${previewWorkflowPath(plan)}\`: builds each pull request from a branch of this repository on ${pipelinePlace(plan.cicd)} and asks the preview gate to start, update or remove its preview; pull requests from forks and Dependabot get none.`,
    `- \`${recipe}/\`: the previews' recipe you approved: its bounds (\`settings.env\`), each preview's files (\`template/\`) and the gate's own stack (\`gate/swarm-stack.yaml\`). They hold no value, and of the gate's token only its SHA-256.`,
    `- \`${planFile(plan)}\`: the deployment plan. Portainer's address is not in the repository.`,
    ...(options.recoveryCopy === undefined ? [] : [recoveryCopyLine(options.recoveryCopy)]),
    "",
    options.secretsStored === false
      ? `The preview gate runs in your Portainer, but OpsCrew has no record of storing its token in ${secretsPlace(plan.cicd)}, so previews would fail. **Before merging, run \`opscrew provision${flag}\` in a terminal in the project directory.**`
      : `The preview gate runs in your Portainer and its token is stored in ${secretsPlace(plan.cicd)}, which gets no key of Portainer or Docker. **Once this pull request is merged, ${previewsNext(plan)}.**`,
    ...deployReviewLines(
      options.checks,
      "The bounds in `settings.env`, the files in `template/` and the gate's stack are the ones you approved.",
    ),
    "",
    `Opened by OpsCrew ${version}.`,
  ].join("\n");
}

/**
 * The pull request body on this computer (the localhost target), whose deploy job runs on the
 * local runner: the stack's files, the workflow and the plan; never a path of this computer.
 */
function localPullRequestBody(
  plan: DeployPlan,
  version: string,
  options: DeploySetupBodyOptions,
): string {
  const start = `opscrew runner start --env ${plan.environment?.name ?? "prod"}`;
  const file = planFile(plan);
  const flag = options.flag ?? "";
  const arrives = imageArrives(plan);
  return [
    `This pull request adds the deployment setup that OpsCrew generated from \`${file}\` for **${plan.app.name}**, which runs on your own computer:`,
    "",
    `- \`${runtimeDir(plan)}/\`: Docker Compose and the edge's configuration for your computer (on 127.0.0.1 only, with OpsCrew's local certificate authority).`,
    arrives.promoted
      ? `- \`${plan.cicd.workflowPath}\`: deploys ${arrives.text} with the runner on your computer, rolling back when the health check fails.`
      : `- \`${plan.cicd.workflowPath}\`: builds the image on ${pipelinePlace(plan.cicd)}, pushes it to ${imageRegistry(plan.cicd)} and, on ${arrives.text}, deploys it with the runner on your computer, rolling back when the health check fails.`,
    `- \`${file}\`: the deployment plan.`,
    ...(options.recoveryCopy === undefined ? [] : [recoveryCopyLine(options.recoveryCopy)]),
    ...dependabotPullRequestLines(options.dependabot),
    "",
    ...(options.secretsStored === false
      ? nextStepLines(plan, false, "The app runs on your computer", "your computer", flag)
      : [
          `The app runs on your computer and the deploy secrets are stored in GitHub Actions. **After merging, ${arrives.promoted ? `each \`opscrew promote --to ${plan.environment?.name ?? "prod"}\`` : `each push to \`${plan.cicd.branch}\``} deploys it there while \`${start}\` runs.**`,
        ]),
    ...appStopLines(plan),
    ...deployReviewLines(
      options.checks,
      `The deploy job runs only on your computer's runner (\`runs-on: [self-hosted, ${runnerLabel(plan)}]\`).`,
    ),
    "",
    `Opened by OpsCrew ${version}.`,
  ].join("\n");
}

/**
 * The pull request body for a site with no server (Cloudflare's hosting, GitHub Pages): the
 * infrastructure code (the Worker's shell and custom domains, or the site's DNS records), on
 * Cloudflare the Worker's settings, on GitHub Pages the verification record's root, the workflow
 * and the plan; on GitHub Pages also the manual Verify step and when HTTPS follows. The site's
 * secrets are in GitHub Actions only.
 */
function sitePullRequestBody(
  plan: DeployPlan,
  version: string,
  options: DeploySetupBodyOptions,
): string {
  const workers = plan.target.provider === "cloudflare-workers" ? plan.target : undefined;
  const file = planFile(plan);
  const flag = options.flag ?? "";
  const where = workers !== undefined ? "Cloudflare" : "GitHub Pages";
  const source = plan.environment?.deploySource;
  const app = plan.app.key === undefined ? "" : ` --app ${plan.app.key}`;
  const workflow =
    source?.from === "promote"
      ? `deploys the build the \`${source.source}\` environment runs, started with \`opscrew promote${app} --to ${plan.environment?.name ?? "prod"}\` (it never builds), as a new version of the Worker, and activates the version that ran before again when the new one does not answer.`
      : workers !== undefined
        ? `builds the site on every push to \`${plan.cicd.branch}\` and uploads it to Cloudflare as a new version of the Worker with OpsCrew's security headers, and activates the version that ran before again when the new one does not answer.`
        : `builds the site on every push to \`${plan.cicd.branch}\` and publishes it to GitHub Pages.`;
  return [
    `This pull request adds the deployment setup that OpsCrew generated from \`${file}\` for **${plan.app.name}**, which ${where} serves with no server:`,
    "",
    workers !== undefined
      ? `- \`${plan.infra.dir}/\` and \`opscrew/infra/modules/\`: the Worker ${workers.worker}'s shell and a custom domain for each hostname, which bring their own DNS records and certificates (works with OpenTofu and Terraform). The Worker's code, files and secrets come only from the deploy workflow.`
      : `- \`${plan.infra.dir}/\` and \`opscrew/infra/modules/\`: the site's DNS records at Cloudflare, all DNS only, since Cloudflare's proxy would stop GitHub from issuing and renewing the site's certificate (works with OpenTofu and Terraform). The GitHub Pages site claimed the domain before they existed, so no record points at GitHub while no site claims it.`,
    ...(workers !== undefined
      ? [
          // The Worker's settings live in its Wrangler config, never in Terraform (spike result 1).
          `- \`${posix.dirname(renderWranglerConfig(plan).path)}/\`: the Worker's settings for Wrangler (the site's files, how a missing page is answered, the workers.dev address and preview URLs)${workers.render === "ssr" ? ", and the module that adds OpsCrew's security headers to the pages the Worker renders" : ""}.`,
        ]
      : [
          `- \`${pagesVerificationRootDir(plan)}/\`: GitHub's domain verification record, a TXT record in a root of its own, so that destroying the site keeps the domain verified.`,
        ]),
    `- \`${plan.cicd.workflowPath}\`: ${workflow}`,
    `- \`${file}\`: the deployment plan.`,
    ...(options.recoveryCopy === undefined ? [] : [recoveryCopyLine(options.recoveryCopy)]),
    ...dependabotPullRequestLines(options.dependabot),
    "",
    ...nextStepLines(
      plan,
      options.secretsStored,
      workers !== undefined
        ? "The Worker and its custom domains are set up"
        : "The GitHub Pages site and its DNS records are set up",
      plan.dns.domain ?? where,
      flag,
    ),
    ...(workers !== undefined
      ? []
      : [
          "",
          `One step is yours, because GitHub has no API for it: once the verification record resolves, click Verify next to ${plan.dns.domain ?? "the domain"} in your GitHub account's (or organization's) Settings → Pages; \`opscrew provision${flag}\` named the exact page. A verified domain can be used only by your account's GitHub Pages sites.`,
          `GitHub issues the site's certificate once it has checked the DNS records, which can take up to 24 hours. Until then the site answers over HTTP; run \`opscrew provision${flag}\` again then to enforce HTTPS (\`opscrew verify${flag}\` shows when the certificate is there).`,
        ]),
    ...deployReviewLines(
      options.checks,
      workers !== undefined
        ? `The Worker's settings in \`${renderWranglerConfig(plan).path}\` match what you expect.`
        : "The DNS records in the infrastructure code match what you expect.",
    ),
    "",
    `Opened by OpsCrew ${version}.`,
  ].join("\n");
}

/**
 * What the user does so visitors reach an app in their Portainer in web mode `proxy` or `caddy`,
 * where OpsCrew creates no DNS record (a home address changes, and OpsCrew never knows it): the
 * record to create, and for `proxy` the port the user's reverse proxy forwards to. `undefined` in
 * web mode `tunnel` (the tunnel's records are OpsCrew's). Never Portainer's address.
 */
export function portainerDnsRecordNote(plan: DeployPlan): string | undefined {
  const target = plan.target;
  if (target.provider !== "portainer" || target.web.mode === "tunnel") return undefined;
  const domain = plan.dns.domain;
  const web = target.web;
  if (domain === undefined) {
    return web.mode === "proxy"
      ? `Route your reverse proxy to port ${web.port} of your Portainer host; it manages the address and the certificate.`
      : undefined;
  }
  const hosts = plan.dns.www ? [domain, `www.${domain}`] : [domain];
  const where =
    "(an A record, and AAAA for IPv6, to its public address, or a CNAME to its dynamic-DNS name)";
  const records =
    hosts.length === 1
      ? `OpsCrew creates no DNS record for ${domain}: create one yourself that points it at your Portainer host ${where}`
      : `OpsCrew creates no DNS record for ${hosts.join(" and ")}: create them yourself so they point at your Portainer host ${where}`;
  return web.mode === "proxy"
    ? `${records}, and let your reverse proxy forward ${hosts.join(" and ")} to port ${web.port} of that host; your proxy manages the certificate.`
    : `${records}. Caddy gets their certificates once ports 80 and 443 of the host are reachable from the internet.`;
}

/**
 * The pull request body for the user's Portainer: the Cloudflare root only when the plan has one
 * (the app's tunnel, or the tunnel and Access in front of Portainer's webhook), the app's stack
 * template and the environment's deploy branch it is written to, how new versions reach Portainer, the
 * DNS record the user creates for `proxy` and `caddy`, and that OpsCrew does not change the host and
 * backups are the user's. Never Portainer's address.
 */
function portainerPullRequestBody(
  plan: DeployPlan,
  version: string,
  options: DeploySetupBodyOptions,
): string {
  const target = portainerTarget(plan.target);
  const { appTunnel, webhook } = portainerCloudflare(plan) ?? { appTunnel: false, webhook: false };
  const where = plan.dns.domain ?? "your Portainer";
  const roots = [
    ...(appTunnel ? ["the Cloudflare Tunnel that serves the app and its DNS records"] : []),
    ...(webhook
      ? [
          "the Cloudflare Tunnel and Cloudflare Access application through which GitHub Actions reaches Portainer's webhook (and nothing else of Portainer)",
        ]
      : []),
  ];
  const redeploy =
    target.redeploy === "updater"
      ? "the updater stack in your Portainer asks Portainer to redeploy it within about a minute"
      : "it asks Portainer to redeploy at once, through Cloudflare Access";
  const dns = portainerDnsRecordNote(plan);
  const file = planFile(plan);
  const flag = options.flag ?? "";
  const branch = portainerDeployBranch(plan);
  const arrives = imageArrives(plan);
  return [
    `This pull request adds the deployment setup that OpsCrew generated from \`${file}\` for **${plan.app.name}**, which runs as stacks in your Portainer:`,
    "",
    ...(roots.length > 0
      ? [
          `- \`${plan.infra.dir}/\` and \`opscrew/infra/modules/\`: ${roots.join(", and ")} (works with OpenTofu and Terraform).`,
        ]
      : []),
    `- \`${portainerStackTemplatePath(plan)}\`: the app's stack in your Portainer (the app, its release command and the services it needs). The deploy workflow fills in each new image and writes the file to the \`${branch}\` branch, which Portainer deploys. The values of its variables live only in the stack's environment in Portainer.`,
    arrives.promoted
      ? `- \`${plan.cicd.workflowPath}\`: writes ${arrives.text} to the \`${branch}\` branch; ${redeploy}. It checks the site and writes the previous version back when the health check fails.`
      : `- \`${plan.cicd.workflowPath}\`: builds the image, pushes it to ${imageRegistry(plan.cicd)} and writes it to the \`${branch}\` branch on ${arrives.text}; ${redeploy}. It checks the site and writes the previous version back when the health check fails.`,
    `- \`${file}\`: the deployment plan. Portainer's address is not in the repository; it stays on the computer that ran \`opscrew provision${flag}\`.`,
    ...(options.recoveryCopy === undefined ? [] : [recoveryCopyLine(options.recoveryCopy)]),
    ...dependabotPullRequestLines(options.dependabot),
    "",
    ...nextStepLines(
      plan,
      options.secretsStored,
      "The app's stacks are set up in your Portainer",
      where,
      flag,
    ),
    ...(dns !== undefined ? ["", dns] : []),
    "",
    PORTAINER_HOST_NOTE,
    portainerBackupsNote(portainerHasData(plan)),
    ...deployReviewLines(
      options.checks,
      "The stacks and the registry entry OpsCrew showed before creating them in Portainer match what you expect.",
    ),
    "",
    `Opened by OpsCrew ${version}.`,
  ].join("\n");
}

/**
 * The pull request body for the user's own Docker Swarm (ADR 0045): the workflow only builds the
 * image, and `opscrew provision` puts each version live, so merging deploys nothing. Never the
 * manager's address.
 */
function ownSwarmPullRequestBody(
  plan: DeployPlan,
  version: string,
  options: DeploySetupBodyOptions,
): string {
  const file = planFile(plan);
  const provision = `opscrew provision${options.flag ?? ""}`;
  return [
    `This pull request adds the deployment setup that OpsCrew generated from \`${file}\` for **${plan.app.name}**, which runs on your own Docker Swarm:`,
    "",
    `- \`${plan.cicd.workflowPath}\`: builds the app's image on ${imageArrives(plan).text} and pushes it to GitHub Container Registry. It deploys nothing: GitHub gets no login to your Swarm.`,
    `- \`${file}\`: the deployment plan. The manager's address is not in the repository; it stays on the computer that ran \`${provision}\`.`,
    ...(options.recoveryCopy === undefined ? [] : [recoveryCopyLine(options.recoveryCopy)]),
    ...dependabotPullRequestLines(options.dependabot),
    "",
    ...(options.secretsStored === false
      ? [
          `OpsCrew has no record of storing the build's values in GitHub Actions, so the image would be built without them. **Before merging, run \`${provision}\` in a terminal in the project directory** to store them.`,
          "",
        ]
      : []),
    `**Merging this pull request does not deploy the app; it builds the image.** A new version goes live with \`${provision}\`: when the workflow has finished, check out the updated ${plan.cicd.branch} and run it on the computer you deploy from. It shows the plan with the new image and deploys it to your Swarm once you approve it. Do the same for every later version.`,
    "",
    "If the image is private, Docker on the Swarm manager needs its own login to ghcr.io (`docker login ghcr.io`, with a classic token with only `read:packages`), which it hands to the nodes that pull the image. OpsCrew checks that before it asks for the approval and never stores that login.",
    ...deployReviewLines(
      options.checks,
      "The workflow only builds and pushes the image; no step of it reaches your Swarm.",
    ),
    "",
    `Opened by OpsCrew ${version}.`,
  ].join("\n");
}

/** {@link deploySetupPullRequestBody} for an app in the user's Kubernetes cluster (ADR 0046). */
function kubernetesPullRequestBody(
  plan: DeployPlan,
  version: string,
  options: DeploySetupBodyOptions,
): string {
  const file = planFile(plan);
  const flag = options.flag ?? "";
  const { namespace } = kubernetesTarget(plan);
  const place = `the namespace \`${namespace}\` of your Kubernetes cluster`;
  const cloudflare = kubernetesCloudflare(plan);
  const release = plan.app.releaseCommand !== undefined;
  return [
    `This pull request adds the deployment setup that OpsCrew generated from \`${file}\` for **${plan.app.name}**, which runs in ${place}:`,
    "",
    `- \`${k8sManifestDir(plan)}/\`: the app's Kubernetes manifests, without any secret, and \`bootstrap-rbac.yaml\`, the namespace's own deploy account. \`opscrew provision${flag}\` applies a change to them once you approve it; the workflow never does.`,
    `- \`${plan.cicd.workflowPath}\`: builds the image on ${imageArrives(plan).text} and pushes it to ${imageRegistry(plan.cicd)}${release ? ", runs the release command as a Job" : ""}, then changes the image of the app's workloads in that namespace and nothing else. When the new pods don't become ready, it puts the previous image back.`,
    ...(cloudflare === undefined
      ? []
      : [
          `- \`${plan.infra.dir}/\` and \`opscrew/infra/modules/\`: ${cloudflare === "tunnel" ? "the Cloudflare Tunnel visitors reach the app through and its DNS records; the tunnel's token is only in the namespace" : "the domain's DNS record at Cloudflare; your Ingress controller's address is not in the repository"} (works with OpenTofu and Terraform).`,
        ]),
    `- \`${file}\`: the deployment plan.`,
    ...(options.recoveryCopy === undefined ? [] : [recoveryCopyLine(options.recoveryCopy)]),
    ...dependabotPullRequestLines(options.dependabot),
    "",
    ...nextStepLines(
      plan,
      options.secretsStored,
      "The namespace is set up",
      `\`${namespace}\``,
      flag,
    ),
    "",
    `The first deploy builds the app's first image: until then its pods wait for it, and Kubernetes shows them as ErrImagePull or ImagePullBackOff.`,
    ...appStopLines(plan),
    ...deployReviewLines(
      options.checks,
      `The workflow's login reaches only the namespace \`${namespace}\`: \`bootstrap-rbac.yaml\` has no ClusterRole.`,
    ),
    "",
    `Opened by OpsCrew ${version}.`,
  ].join("\n");
}

/** The branch the deployment files go on, and the open pull request from it that a run adds to. */
export interface DeployBranch {
  branch: string;
  pullRequest?: PullRequest;
}

/**
 * Commands that publish the deployment files: the phases; destroy, which removes the outside
 * check's workflow with the repository's last app at home (audited as `provision`, as the rest of
 * a teardown); and `workflows` (`opscrew workflows update`), which writes provision's pipeline
 * files again (audited as `provision`, which wrote them first).
 */
export type PublishPhase =
  | Extract<PhaseName, "provision" | "dns" | "retarget">
  | "destroy"
  | "workflows";

/** The phase a publishing command's audit entries name. */
const auditPhase = (phase: PublishPhase): PhaseName =>
  phase === "destroy" || phase === "workflows" ? "provision" : phase;

/** The command a stop tells the user to run again. */
const rerunCommand = (phase: PublishPhase): string =>
  phase === "workflows" ? "opscrew workflows update" : `opscrew ${phase}`;

/** How messages name the repository's host and its change requests. */
export interface HostWords {
  name: string;
  /** `pull request`, or GitLab's `merge request`. */
  noun: string;
}

const GITHUB_WORDS: HostWords = { name: "GitHub", noun: "pull request" };

/** The GitHub calls the choice of the deploy branch makes, and the repository. */
export type BranchGitHub = Omit<GitHubSetup, "api"> & {
  /** Another host behind the same calls (`platformRepository`); GitHub when absent. */
  words?: HostWords;
  api: Pick<GitHubSetup["api"], "findOpenPullRequest">;
};

/** The GitHub calls a pull request of OpsCrew's makes, and the repository. */
export type PullRequestGitHub = Omit<BranchGitHub, "api"> & {
  api: Pick<GitHubSetup["api"], "findOpenPullRequest" | "createPullRequest" | "updatePullRequest">;
};

/** What to do when destroy opened no pull request: the app is gone already, so no rerun helps. */
const PROPOSE_BY_HAND = "make the change on a new branch and open a pull request yourself.";

/** What to do when the final files of a finished move were not published. */
const PUBLISH_BY_HAND =
  "commit the changed files under opscrew/ on a new branch and open a pull request yourself, so the repository describes the deployment.";

/**
 * A branch-check stop. Before a provision (or dns) run nothing has changed yet, and the user runs
 * the command again; at the end of a finished retarget only the final files were not published,
 * and the user publishes them by hand; at the end of a destroy only its pull request was not
 * opened, and the user opens one by hand.
 */
function branchStop(
  phase: PublishPhase,
  reason: string,
  hints: { rerun: string; retarget: string; destroy: string },
): OpsCrewError {
  if (phase === "destroy") {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `${upperFirst(reason)}, so OpsCrew opened no pull request.`,
      { hint: hints.destroy },
    );
  }
  if (phase === "retarget") {
    return new OpsCrewError(
      "PHASE_PRECONDITION",
      `The final files were not published; ${reason}.`,
      {
        hint: hints.retarget,
      },
    );
  }
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${upperFirst(reason)}, so OpsCrew did not change anything.`,
    { hint: hints.rerun },
  );
}

/** Where the deployment files must start from, and how a stop is worded. */
interface BaseCheck {
  phase: PublishPhase;
  /** The branch the pull request goes into (`workflowBranch`, usually `main`). */
  base: string;
  /** The branch this clone is on (`HEAD` when detached). */
  current: string;
  /** The host the messages name; GitHub when absent. */
  words?: HostWords;
  /** Command to suggest running again in stop hints (defaults to `rerunCommand(phase)`). */
  again?: string;
}

/** The stop when the deployment files would not start from the latest {@link BaseCheck.base}. */
function baseStop(check: BaseCheck, reason: string, rerun: string): OpsCrewError {
  const { phase, base } = check;
  const command = check.again ?? rerunCommand(phase);
  return branchStop(phase, reason, {
    rerun: `${rerun}, then run \`${command}\` again.`,
    retarget: `Switch to the latest ${base} (\`git checkout ${base} && git pull\`), then ${PUBLISH_BY_HAND}`,
    destroy: `${rerun}, then ${PROPOSE_BY_HAND}`,
  });
}

/**
 * Stops (before anything changes) unless the deployment files start from the latest
 * `check.base`, so the pull request never carries old or already-merged changes again: a new
 * deploy branch is only created from that branch itself, and only when it has every commit GitHub
 * has (`baseTip`); the deploy branch this clone is on is only reused when it has them too (a
 * branch GitHub deleted after squash-merging its pull request does not). `baseTip` undefined: the
 * tip is not known (no such branch on GitHub, or nothing fetched), so only the branch is checked.
 */
async function requireLatestBase(
  git: GitClient,
  check: BaseCheck,
  target: { branch: string; baseTip: string | undefined },
): Promise<void> {
  const { base, current } = check;
  const { name, noun } = check.words ?? GITHUB_WORDS;
  const hasTip = target.baseTip === undefined || (await git.isAncestor(target.baseTip, "HEAD"));
  const checkout = `Run \`git checkout ${base} && git pull\``;
  if (target.branch === current) {
    if (hasTip) return;
    throw baseStop(
      check,
      `this clone is on ${current}, an earlier OpsCrew branch without the latest ${base} from ${name} (its ${noun} was probably merged)`,
      checkout,
    );
  }
  if (current !== base) {
    const where =
      current === "HEAD" ? "this clone is not on a branch" : `this clone is on ${current}`;
    throw baseStop(
      check,
      `${where}, but the deployment files go on a new branch from the latest ${base}`,
      checkout,
    );
  }
  if (!hasTip) {
    throw baseStop(
      check,
      `this clone's ${base} is behind ${name}, and the deployment files go on a new branch from the latest ${base}`,
      "Run `git pull`",
    );
  }
}

/**
 * Stops before any work (nothing reached, nothing changed) unless this clone is on the branch the
 * plan's files live on (`cicd.branch`, as `deploy/demo` for a demo environment) or on one of the
 * app's deploy branches: {@link chooseDeployBranch} and {@link localDeployBranch} stop on any other
 * branch too, but only after the run reached the servers, Cloudflare and GitHub. A promoted
 * environment's files live on GitHub's default branch, which only GitHub names: it is left to them.
 */
export async function requireDeployCheckout(
  git: GitClient,
  plan: Pick<DeployPlan, "app" | "cicd" | "environment">,
  phase: PublishPhase,
): Promise<void> {
  if (!followsBranch(plan)) return;
  const base = plan.cicd.branch;
  const current = await git.currentBranch();
  if (current === base || appBranchNames(DEPLOY_SETUP_BRANCH, plan.app.key).includes(current)) {
    return;
  }
  const where =
    current === "HEAD" ? "this clone is not on a branch" : `this clone is on ${current}`;
  throw baseStop(
    { phase, base, current },
    `${where}, but the deployment files go on a new branch from the latest ${base}`,
    `Run \`git checkout ${base} && git pull\``,
  );
}

/**
 * `origin/<base>` as this clone last fetched it, when it has that remote-tracking branch (no
 * network: for runs that do not reach GitHub).
 */
async function lastFetchedTip(git: GitClient, base: string): Promise<string | undefined> {
  const ref = `refs/remotes/origin/${base}`;
  // A ref is its own ancestor exactly when it names a commit in this clone.
  return (await git.isAncestor(ref, ref)) ? ref : undefined;
}

/**
 * The branch for the deployment files of the app `key` (a further app's; `undefined`: the first
 * app) chosen without reaching GitHub: the first of its {@link DEPLOY_SETUP_BRANCH} names
 * (`appBranchNames`) that is the current branch or does not exist in this clone, so a stale local
 * branch (its pull request merged long ago) is never committed on. Like {@link chooseDeployBranch}
 * it stops with `PHASE_PRECONDITION` unless the files start from `base` (`workflowBranch`), here
 * judged by what this clone last fetched (`origin/<branch>`).
 */
export async function localDeployBranch(
  git: GitClient,
  base: string,
  key: string | undefined,
  phase: PublishPhase = "provision",
  words?: HostWords,
  again?: string,
): Promise<string> {
  const current = await git.currentBranch();
  const check: BaseCheck = {
    phase,
    base,
    current,
    ...(words ? { words } : {}),
    ...(again !== undefined ? { again } : {}),
  };
  const names = appBranchNames(DEPLOY_SETUP_BRANCH, key);
  for (const branch of names) {
    if (branch === current || !(await git.branchExists(branch))) {
      const baseTip = await lastFetchedTip(git, check.base);
      await requireLatestBase(git, check, { branch, baseTip });
      return branch;
    }
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `There are already 100 ${names[0]} branches in this clone, so OpsCrew did not create another one.`,
    {
      hint: `Delete the old ones with \`git branch -D ${numberedBranches(DEPLOY_SETUP_BRANCH, key)}\`, then try again.`,
    },
  );
}

/**
 * Picks the branch for the deployment files of the plan's app before anything changes, so the
 * push never collides with a branch an earlier run left on GitHub: its {@link DEPLOY_SETUP_BRANCH}
 * (`opscrew/deploy-setup-<key>` for a further app), or the next free `-2`, `-3`, … (a further
 * app's `_2`, `_3`, …: `appBranchNames`). A branch on GitHub whose pull request is merged or
 * closed is skipped (never pushed to), and so is a branch only this clone has unless it is the
 * current branch (a stale local branch is never committed on). One with an open pull request is
 * added to when this clone is on that branch and the push is a fast-forward (its head is in this
 * clone's branch, so OpsCrew pushed it from here); otherwise this throws `PHASE_PRECONDITION`
 * naming the pull request, and
 * nothing is force-pushed. Any other branch must start from the latest branch the plan's files
 * live on (`workflowBranch`: `cicd.branch`, or the default branch for a promoted environment) as
 * GitHub has it (read with `git ls-remote`, nothing is fetched): a new branch is created only from
 * that branch with every commit GitHub has, and the deploy branch this clone is on only when it
 * has them too; otherwise this throws `PHASE_PRECONDITION` telling the user to check it out and
 * pull (after `opscrew adapt` the clone is on the adapt branch, and after a squash merge neither
 * that branch nor a merged deploy branch has `main`'s new commit, so a pull request from them
 * would carry the merged changes again). When GitHub cannot be reached through git, it warns and
 * picks the branch from this clone alone ({@link localDeployBranch}). `phase` (default
 * `provision`) words a stop for the command that publishes: a finished retarget says the final
 * files were not published.
 */
/** Options for {@link chooseDeployBranch}. */
export interface ChooseDeployBranchOptions {
  /** Command to suggest running again in stop hints (defaults to `rerunCommand(phase)`). */
  again?: string;
}

export async function chooseDeployBranch(
  deps: PhaseDeps,
  git: GitClient,
  github: BranchGitHub,
  plan: Pick<DeployPlan, "app" | "cicd" | "environment">,
  phase: PublishPhase = "provision",
  options?: ChooseDeployBranchOptions,
): Promise<DeployBranch> {
  const again = options?.again;
  const command = again ?? rerunCommand(phase);
  const key = plan.app.key;
  const names = appBranchNames(DEPLOY_SETUP_BRANCH, key);
  const current = await git.currentBranch();
  const words = github.words ?? GITHUB_WORDS;
  const { name: host, noun } = words;
  const base = workflowBranch(plan, github.defaultBranch);
  const check: BaseCheck = {
    phase,
    base,
    current,
    words,
    ...(again !== undefined ? { again } : {}),
  };
  const staleLocal: string[] = [];
  const flushStaleLocal = () => {
    if (staleLocal.length === 0) return;
    if (staleLocal.length === 1) {
      deps.reporter.info(
        `${staleLocal[0]} is only in this clone, from an earlier run, and you are not on it, so OpsCrew leaves it alone.`,
      );
    } else {
      const shown =
        staleLocal.length <= 3
          ? listText(staleLocal)
          : `${staleLocal[0]}, ${staleLocal[1]}, and ${staleLocal.length - 2} more`;
      deps.reporter.info(
        `Leaving ${staleLocal.length} local branches from earlier runs alone (${shown}), since you are not on them.`,
      );
    }
    staleLocal.length = 0;
  };
  /** A branch's sha on GitHub; `null` when GitHub cannot be reached (this clone decides then). */
  const remoteSha = async (branch: string): Promise<string | undefined | null> => {
    try {
      return await git.remoteBranchSha(branch);
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      flushStaleLocal();
      deps.reporter.warn(
        deps.redactor.redact(
          `OpsCrew could not check ${host} for the latest ${check.base} or a branch left by an earlier run (${error.message}). It continues with what this clone knows.`,
        ),
      );
      return null;
    }
  };
  const baseTip = await remoteSha(check.base);
  if (baseTip === null)
    return { branch: await localDeployBranch(git, check.base, key, phase, words, again) };
  try {
    for (const branch of names) {
      const sha = await remoteSha(branch);
      if (sha === null) {
        return { branch: await localDeployBranch(git, check.base, key, phase, words, again) };
      }
      if (sha === undefined) {
        if (branch !== current && (await git.branchExists(branch))) {
          staleLocal.push(branch);
          continue;
        }
        await requireLatestBase(git, check, { branch, baseTip });
        return { branch };
      }
      flushStaleLocal();
      const open = await github.api.findOpenPullRequest(github.owner, github.repo, branch);
      if (open === undefined) {
        deps.reporter.info(
          `${branch} is already on ${host} from an earlier run, and no ${noun} from it is open, so OpsCrew leaves it alone.`,
        );
        continue;
      }
      if (open.base !== undefined && open.base !== "" && open.base !== base) {
        deps.reporter.info(
          `${branch} has an open ${noun} into ${open.base} (${open.url}), not ${base}, so OpsCrew leaves it alone.`,
        );
        continue;
      }
      if ((await git.branchExists(branch)) && (await git.isAncestor(sha, branch))) {
        if (current === branch) {
          deps.reporter.info(`Adding to the open ${noun} ${open.url} (branch ${branch}).`);
          return { branch, pullRequest: open };
        }
        throw branchStop(
          phase,
          `the ${noun} ${open.url} from an earlier OpsCrew run is still open and the files belong on its branch ${branch}, but this clone is on ${current}`,
          {
            rerun: `Run \`git checkout ${branch}\`, then run \`${command}\` again. To start a new ${noun} instead, merge or close ${open.url} first.`,
            retarget: `Add them to ${open.url} by committing the changed files under opscrew/ on ${branch} and pushing it, or merge or close that ${noun}, then ${PUBLISH_BY_HAND}`,
            destroy: `Merge or close ${open.url} on ${host}, then ${PROPOSE_BY_HAND}`,
          },
        );
      }
      throw branchStop(
        phase,
        `the ${noun} ${open.url} from an earlier OpsCrew run is still open, and its branch ${branch} has commits this clone does not have`,
        {
          rerun: `Merge or close it on ${host}, then run \`${command}\` again. To add to it instead, bring its commits here first (\`git fetch origin ${branch}\`, \`git checkout ${branch}\`, \`git pull\`).`,
          retarget: `Merge or close it on ${host}, then ${PUBLISH_BY_HAND}`,
          destroy: `Merge or close it on ${host}, then ${PROPOSE_BY_HAND}`,
        },
      );
    }
    throw branchStop(phase, `there are already 100 ${names[0]} branches on ${host}`, {
      rerun: `Delete the old ones on ${host}, then try again.`,
      retarget: `Delete the old ones on ${host}, then ${PUBLISH_BY_HAND}`,
      destroy: `Delete the old ones on ${host}, then ${PROPOSE_BY_HAND}`,
    });
  } finally {
    flushStaleLocal();
  }
}

/**
 * The recovery copy as {@link recoveryCopyFiles} brought it up to date: the files for the pull
 * request and, when it made a new copy, the age recipients (`age1…`) it encrypted it to, the main
 * key's first. No private key is ever in it.
 */
export interface RecoveryCopy {
  files: RenderedFile[];
  recipients?: string[];
}

/**
 * The recovery copy's files for the pull request when this computer's files changed since the
 * last copy ({@link refreshRecoveryCopy}, which asks GitHub whether the repository is private only
 * before the copy's first commit), saying where the first key and the folder copy were written, or
 * why there is no copy; and its recipients ({@link RecoveryCopy}). Provision brings it up to date
 * before the deploy secrets when the off-server copy needs its recipient (024 D11), and gives the
 * result to {@link publishDeploySetup}, which then does not do it again.
 */
export async function recoveryCopyFiles(
  deps: PhaseDeps,
  input: {
    github: GitHubSetup;
    plan: DeployPlan;
    recovery?: Pick<
      RefreshRecoveryOptions,
      "recipient" | "keyOut" | "sealFirstKey" | "backup" | "earlier"
    >;
  },
): Promise<RecoveryCopy> {
  const { github } = input;
  const result = await refreshRecoveryCopy(deps, input.plan, {
    repositoryPrivate: async () => (await github.api.getRepo(github.owner, github.repo)).private,
    ...input.recovery,
  });
  if (result.changed && result.firstKey !== undefined) {
    deps.reporter.warn(keyHandoverNote(result.firstKey));
  }
  if (result.changed && result.recipient !== undefined) {
    deps.reporter.info(
      `The recovery copy of this app's secrets is encrypted to your own age key ${shortAgeRecipient(result.recipient)}; only that key (or your backup key) opens it.`,
    );
  }
  if (result.changed && result.folderCopy !== undefined) {
    deps.reporter.info(`Wrote the encrypted recovery copy to ${result.folderCopy}.`);
  }
  if (result.warning !== undefined) deps.reporter.warn(deps.redactor.redact(result.warning));
  return result.changed
    ? { files: result.repositoryFiles, recipients: result.recipients }
    : { files: [] };
}

/**
 * `copy`, made before the deploy secrets were stored, brought up to date after them: another
 * computer needs GitHub's dates of the secrets with the values (#580).
 */
async function copyAgain(
  deps: PhaseDeps,
  github: GitHubSetup,
  plan: DeployPlan,
  copy: RecoveryCopy,
): Promise<RecoveryCopy> {
  const earlier = copy.files.find((file) => file.path === copyPath(deps.paths))?.content;
  const recovery = earlier === undefined ? {} : { earlier };
  const { files } = await recoveryCopyFiles(deps, { github, plan, recovery });
  const renewed = new Set(files.map((file) => file.path));
  return { ...copy, files: [...copy.files.filter((file) => !renewed.has(file.path)), ...files] };
}

/** A path a commit or pull request changes; `added` when the file is new there. */
export interface PathChange {
  path: string;
  added: boolean;
}

/** A pull request's title and body, and the commit message, whose subject follows the title. */
export interface Proposal {
  title: string;
  body: string;
  commitMessage: string;
}

/** Runs `git -C <root> <args>` and returns its output; a failure is an error. */
async function gitOutput(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  args: readonly string[],
): Promise<string> {
  const result = await deps.runner.run("git", ["-C", deps.paths.root, ...args]);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

/**
 * The files (of `paths`, by default all) that `git diff <range>` names, each with whether it was
 * added.
 */
async function changesOf(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  range: readonly string[],
  paths: readonly string[] = [],
): Promise<PathChange[]> {
  const out = await gitOutput(deps, [
    "diff",
    "--name-status",
    "--no-renames",
    "--relative",
    ...range,
    "--",
    ...paths,
  ]);
  return out
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [status, path] = line.split("\t");
      return { path: path ?? "", added: status === "A" };
    });
}

/**
 * The services whose image the Compose files and stack templates of `changes` move between the
 * commits `from` and HEAD.
 */
async function movedImages(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  changes: readonly PathChange[],
  from: string,
): Promise<MovedImage[]> {
  /** The images in the file at `rev`; none for a file that commit doesn't have. */
  const imagesAt = async (rev: string, path: string) => {
    const shown = await deps.runner.run("git", ["-C", deps.paths.root, "show", `${rev}:./${path}`]);
    return shown.exitCode === 0 ? serviceImagesOf(shown.stdout) : {};
  };
  const moved: MovedImage[] = [];
  for (const { path, added } of changes) {
    if (added || !/^opscrew\/.*\.ya?ml$/.test(path)) continue;
    const images = serviceImageChanges(await imagesAt(from, path), await imagesAt("HEAD", path));
    moved.push(...images.moved.map((image) => ({ ...image, path })));
  }
  return moved;
}

/**
 * True when, of `paths`, only the plan file `planPath` differs from HEAD (staged, unstaged or
 * untracked files count), and only in its records ({@link onlyRecordsDiffer}).
 */
async function onlyPlanRecords(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  git: GitClient,
  paths: readonly string[],
  planPath: string,
): Promise<boolean> {
  const wanted = new Set(paths);
  const changed = (await git.status()).filter((entry) => wanted.has(entry.path));
  const [only] = changed;
  if (changed.length !== 1 || only?.path !== planPath) return false;
  if (![...only.code].every((c) => c === " " || c === "M")) return false;
  const committed = await gitOutput(deps, ["show", `HEAD:${planPath}`]);
  const current = await readFile(join(deps.paths.root, planPath), "utf8");
  return onlyRecordsDiffer(committed, current);
}

/** A group of a deployment's files, as a pull request names and lists it. */
interface ChangeGroup {
  /** Whether the changed file `path` is in the group (the first group that has it). */
  has: (path: string) => boolean;
  /** The title's phrase when the run changes this group alone; `undefined`: the general title. */
  phrase: (paths: readonly string[]) => string | undefined;
  /** The body's lines for the group's changed files. */
  lines: (paths: readonly string[]) => string[];
}

/** The most files a pull request lists for one group of {@link changeGroups}. */
const LISTED_FILES = 20;

/** The scheduled check's workflow, one per repository. */
const CHECK_WORKFLOW_PATH = `.github/workflows/${CHECK_WORKFLOW_FILE}`;

/** OpsCrew's own workflows of `plan`: the deploy (or preview) workflow and the scheduled check. */
const ownWorkflows = (plan: DeployPlan): string[] => [
  plan.cicd.workflowPath,
  previewWorkflowPath(plan),
  CHECK_WORKFLOW_PATH,
];

/** Those OpsCrew writes: no deploy workflow for an app its user releases, whose old one only goes. */
const writtenWorkflows = (plan: DeployPlan): string[] =>
  ownWorkflows(plan).filter((path) => !releasedByUser(plan) || path !== plan.cicd.workflowPath);

/**
 * True when `path` is one of the repository files written for the encrypted recovery copy
 * (`copy`, `opscrew/.sops.yaml`, or `.gitattributes`). Reused by {@link changeGroups} and
 * `values/redeploy.ts` so both agree on what counts as a recovery-copy-only change.
 */
export function isRecoveryCopyPath(path: string, copy: string): boolean {
  return path === copy || path === SOPS_CONFIG_PATH || path === ".gitattributes";
}

/**
 * The groups of `plan`'s deployment files, in the order a pull request lists them (`flag`: the
 * environment's ` --env <name>` in the commands they name).
 */
function changeGroups(plan: DeployPlan, copy: string, flag: string): ChangeGroup[] {
  const file = planFile(plan);
  // At most LISTED_FILES files a group, so the body stays far below GitHub's size limit.
  const listed = (label: string) => (paths: readonly string[]) => {
    const shown = paths.slice(0, LISTED_FILES).map((path) => `\`${path}\``);
    const more = paths.length - shown.length;
    return [`- ${label}: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`];
  };
  const named = (phrase: string) => () => phrase;
  return [
    {
      has: (path) =>
        path.startsWith("opscrew/infra/") || path.startsWith(`${posix.dirname(plan.infra.dir)}/`),
      phrase: named("the infrastructure code"),
      lines: listed("The infrastructure code (works with OpenTofu and Terraform)"),
    },
    {
      has: (path) => path === CHECK_WORKFLOW_PATH,
      phrase: named("the scheduled check"),
      lines: listed("The scheduled check"),
    },
    {
      has: (path) => path === OUTSIDE_CHECK_WORKFLOW_PATH,
      phrase: named("the outside check"),
      // It changes for a plan away from home only when the repository's last app left home.
      lines: () => [
        homeMode(plan)
          ? outsideCheckLine(flag)
          : `- \`${OUTSIDE_CHECK_WORKFLOW_PATH}\`: removed, since no app of this repository is at home any more.`,
      ],
    },
    {
      // An app its user releases has none, so this is the old one going.
      has: (path) => releasedByUser(plan) && path === plan.cicd.workflowPath,
      phrase: named("no deploy pipeline any more"),
      lines: () => [removedPipelineLine(plan, flag)],
    },
    {
      // The scheduled check matched above.
      has: (path) => ownWorkflows(plan).includes(path),
      phrase: named("the deploy workflow"),
      lines: listed("The deploy workflow"),
    },
    {
      has: (path) => isKubernetesTarget(plan.target) && path.startsWith(`${k8sManifestDir(plan)}/`),
      phrase: named("the Kubernetes manifests"),
      lines: listed(
        `The app's Kubernetes manifests, which \`opscrew provision${flag}\` applies, never the workflow`,
      ),
    },
    {
      has: (path) => isRecoveryCopyPath(path, copy),
      phrase: (paths) => (paths.includes(copy) ? "the recovery copy" : "the recovery copy's keys"),
      lines: (paths) =>
        paths.map((path) =>
          path === copy
            ? recoveryCopyLine(copy)
            : path === SOPS_CONFIG_PATH
              ? `- \`${SOPS_CONFIG_PATH}\`: the keys that open the recovery copy (its recipients).`
              : "- `.gitattributes`: keeps the recovery copy's line endings as they are on every computer.",
        ),
    },
    {
      has: (path) => path === file,
      phrase: named("the deployment plan"),
      lines: () => [
        `- \`${file}\`: the deployment plan, with OpsCrew's records of the deployment.`,
      ],
    },
    {
      has: (path) => path.startsWith("opscrew/") && path.endsWith(".md"),
      phrase: named("the runbook and reports"),
      lines: listed("The runbook and reports"),
    },
    {
      has: (path) => path.startsWith(`${posix.dirname(file)}/`),
      phrase: named("the runtime"),
      lines: listed("The runtime the app runs with"),
    },
    { has: () => true, phrase: () => undefined, lines: listed("Other files") },
  ];
}

/**
 * The pull request of a run that is not the first setup: its title names the one group of files
 * it changes ("OpsCrew: the recovery copy's keys for shop"), or else "OpsCrew: update the
 * deployment of shop"; its body lists the changed files by group, whether the deploy secrets are
 * stored (`flag` names the environment in the command that stores them), and the pinned-actions
 * check when a workflow changed. The commit message follows the title.
 */
function deploymentUpdate(
  plan: DeployPlan,
  version: string,
  changes: readonly PathChange[],
  options: {
    copy: string;
    flag: string;
    secretsStored: boolean;
    checks?: ReviewChecks;
    agentNote?: string;
    appNote?: string | undefined;
    /** The services whose image the changes move. */
    moved: readonly MovedImage[];
  },
): Proposal {
  const app = plan.app.name;
  const file = planFile(plan);
  const all = changeGroups(plan, options.copy, options.flag);
  const byGroup = new Map<ChangeGroup, string[]>();
  for (const { path } of changes) {
    const group = all.find((candidate) => candidate.has(path)) as ChangeGroup;
    byGroup.set(group, [...(byGroup.get(group) ?? []), path]);
  }
  const groups = all.filter((group) => byGroup.has(group));
  const [only] = groups;
  const phrase =
    groups.length === 1 && only !== undefined ? only.phrase(byGroup.get(only) ?? []) : undefined;
  const subject = phrase !== undefined ? `${phrase} for ${app}` : `update the deployment of ${app}`;
  const workflowChanged = changes.some(({ path }) => writtenWorkflows(plan).includes(path));
  // A server at home whose outside check arrives now: the router's settings come before the merge.
  const router =
    homeMode(plan) && changes.some(({ path }) => path === OUTSIDE_CHECK_WORKFLOW_PATH)
      ? [...homeRouterLines(plan, options.flag), ""]
      : [];
  const moved = movedImageLines(
    options.moved,
    releasedByUser(plan) ? "at your next release after the merge" : "at the deploy after the merge",
    "markdown",
  );
  const body = [
    `This pull request updates the deployment of **${app}** that OpsCrew generated from \`${file}\`:`,
    "",
    ...groups.flatMap((group) => group.lines(byGroup.get(group) ?? [])),
    "",
    ...(moved.length === 0 ? [] : [...moved, ""]),
    ...router,
    ...(options.agentNote !== undefined ? [options.agentNote, ""] : []),
    ...appNoteLines(options.appNote),
    ...(isManagedCloudTarget(plan.target) && !isCloudHostTarget(plan.target)
      ? managedCloudVariableCheck(plan, plan.target.provider)
      : isOwnSwarmPlan(plan)
        ? [
            ...(options.secretsStored
              ? []
              : [
                  `OpsCrew has no record of storing the build's values in GitHub Actions, so the image would be built without them. **Before merging, run \`opscrew provision${options.flag}\` in a terminal in the project directory** to store them.`,
                  "",
                ]),
            `Merging it deploys nothing by itself: a new version goes live with \`opscrew provision${options.flag}\`, once the workflow has built its image.`,
          ]
        : [
            ...(releasedByUser(plan)
              ? [
                  `Merging it deploys nothing by itself: once it is merged, update your checkout of \`${plan.cicd.branch}\` and run \`opscrew release${options.flag}\`.`,
                  "",
                ]
              : []),
            options.secretsStored
              ? `Nothing else is needed before merging: the deploy secrets are stored ${secretsKept(plan)}.`
              : `OpsCrew has no record of storing the deploy secrets ${secretsKept(plan)}, so a deploy would fail. **Before merging, run \`opscrew provision${options.flag}\` in a terminal in the project directory.**`,
          ]),
    ...appStopLines(plan),
    ...(workflowChanged ? reviewListLines(workflowItems(options.checks?.workflow), "label") : []),
    "",
    `Opened by OpsCrew ${version}.`,
  ].join("\n");
  return {
    title: `OpsCrew: ${subject}`,
    body,
    commitMessage: `chore(opscrew): ${subject}\n\nGenerated by OpsCrew ${version} from ${file}.`,
  };
}

/**
 * Commits the generated files and the plan on the deploy branch (`input.branch`, chosen with
 * {@link chooseDeployBranch} before anything changed; when absent it is chosen here, or with
 * {@link localDeployBranch} without a push), with the recovery copy's files when this computer's
 * files changed since the last copy, then (when `push`) pushes it and opens a pull request into the
 * deploy branch, each after its own approval. A refused push or pull request is not an error: the
 * commit stays local and the user is told how to continue. When nothing changed and nothing waits
 * to be pushed, it commits, pushes and opens nothing ({@link commitAndPropose}); so too when only
 * the plan's records changed (`deployment.firstDeployAt` and the like), which then stay on this
 * computer and go with the next change. The first setup's pull request is
 * {@link deploySetupPullRequestBody}'s; a later one says what it changes.
 */
export async function publishDeploySetup(
  deps: PhaseDeps,
  input: {
    git: GitClient;
    github: GitHubSetup;
    plan: DeployPlan;
    paths: readonly string[];
    push: boolean;
    /** Whether the deploy secrets are known to be stored for this server (default true). */
    secretsStored?: boolean;
    /** Phase recorded in the audit log and named in branch-check stops (default `provision`). */
    phase?: PublishPhase;
    /** The branch from {@link chooseDeployBranch}, when the caller chose it up front. */
    branch?: DeployBranch;
    /** Dependabot's configuration, for the pull request's file list. */
    dependabot?: DependabotStep;
    /**
     * What the recovery copy's first key needs: the user's own recipient, or the file to write a
     * new key to; a backup recipient.
     */
    recovery?: Pick<RefreshRecoveryOptions, "recipient" | "keyOut" | "sealFirstKey" | "backup">;
    /** The recovery copy this run already brought up to date ({@link recoveryCopyFiles}). */
    recoveryCopy?: RecoveryCopy;
    /** The paragraph on adding or removing OpsCrew's agent, when this run does. */
    agentNote?: string;
    /** What the app still needs in its own code (`DeploySetupBodyOptions.appNote`). */
    appNote?: string | undefined;
    /**
     * Skip the unmigrated Docker-to-native runtime-switch guard when `opscrew game migrate`
     * itself publishes a migration or abort-restore pull request (issue #632).
     */
    allowGameRuntimeSwitch?: boolean;
  },
): Promise<PublishResult> {
  const { git, github, plan } = input;
  const phase = input.phase ?? "provision";
  if (input.allowGameRuntimeSwitch !== true) {
    await requireNoUnmigratedRuntimeSwitch(deps, plan, `publishing a ${phase} pull request`);
  }
  const chosen =
    input.branch ??
    (input.push
      ? await chooseDeployBranch(deps, git, github, plan, phase)
      : {
          branch: await localDeployBranch(
            git,
            workflowBranch(plan, github.defaultBranch),
            plan.app.key,
            phase,
          ),
        });
  const { files: recovery } =
    input.recoveryCopy === undefined
      ? await recoveryCopyFiles(deps, input)
      : await copyAgain(deps, input.github, input.plan, input.recoveryCopy);
  const paths = await commitPaths(deps, git, [
    ...input.paths,
    ...(await providerLockFiles(deps.paths.root, input.paths)),
    ...recovery.map((file) => file.path),
  ]);
  const file = planFile(plan);
  const base = workflowBranch(plan, github.defaultBranch);
  const current = await git.currentBranch();
  if (paths.length === 0) {
    const open = chosen.branch === current ? chosen.pullRequest?.url : undefined;
    return {
      branch: current,
      base,
      published: false,
      pushed: false,
      ...(open !== undefined ? { prUrl: open } : {}),
    };
  }
  if (
    recovery.length === 0 &&
    (await onlyPlanRecords(deps, git, paths, file)) &&
    // An earlier commit that waits to be pushed still goes out.
    !(
      input.push &&
      current === chosen.branch &&
      (await hasUnpublishedFiles(deps, git, { branch: chosen.branch, base, paths }))
    )
  ) {
    deps.reporter.info(
      `Only the plan's records changed (such as when the app was first deployed), so OpsCrew opened no pull request: ${file} goes with the next change.`,
    );
    const open = chosen.branch === current ? chosen.pullRequest?.url : undefined;
    return {
      branch: current,
      base,
      published: false,
      pushed: false,
      ...(open !== undefined ? { prUrl: open } : {}),
    };
  }
  const copy = copyPath(deps.paths);
  const flag = (await planWhere(deps.paths.root, plan)).flag;
  const secretsStored = input.secretsStored !== false;
  // The first setup adds the workflow that deploys (or, for previews, the preview workflow); the
  // plan file may be on the base branch already, as `opscrew adapt` commits it.
  const workflow =
    plan.environment?.previews !== undefined ? previewWorkflowPath(plan) : plan.cicd.workflowPath;
  /** Nothing of a pipeline came before: an app its user releases from the start has its script alone. */
  const first = (changes: readonly PathChange[]) =>
    releasedByUser(plan)
      ? changes.some(({ added, path }) => added && path === releaseScriptPath(plan)) &&
        !changes.some(({ path }) => path === workflow)
      : changes.some((change) => change.added && change.path === workflow);
  // The review lists' checks, over the files as this run wrote them (the recovery copy is encrypted).
  const written = paths.filter((path) => !recovery.some((file) => file.path === path));
  const workflowCheck = await checkWorkflowFiles(
    deps.paths.root,
    writtenWorkflows(plan).filter((path) => written.includes(path)),
  );
  const checks: ReviewChecks = {
    secrets: await scanSecrets(deps, deps.paths.root, written),
    ...(workflowCheck === undefined ? {} : { workflow: workflowCheck }),
  };
  const firstSetup = (changes: readonly PathChange[]): Proposal => ({
    title: `OpsCrew: deployment infrastructure for ${plan.app.name}`,
    body: deploySetupPullRequestBody(plan, deps.version, {
      flag,
      secretsStored,
      checks,
      ...(input.dependabot !== undefined ? { dependabot: input.dependabot } : {}),
      ...(changes.some((change) => change.path === copy) ? { recoveryCopy: copy } : {}),
      ...(input.agentNote !== undefined ? { agentNote: input.agentNote } : {}),
      appNote: input.appNote,
    }),
    commitMessage: `chore(opscrew): deployment infrastructure for ${plan.app.name}\n\nGenerated by OpsCrew ${deps.version} from ${file}.`,
  });
  return commitAndPropose(deps, {
    git,
    github,
    plan,
    chosen,
    files: recovery,
    paths,
    what: "the deployment files",
    describe: (changes, moved) =>
      first(changes)
        ? firstSetup(changes)
        : deploymentUpdate(plan, deps.version, changes, {
            copy,
            flag,
            secretsStored,
            checks,
            ...(input.agentNote !== undefined ? { agentNote: input.agentNote } : {}),
            appNote: input.appNote,
            moved,
          }),
    push: input.push,
    phase,
  });
}

/**
 * The `.terraform.lock.hcl` files that `tofu init` / `terraform init` wrote beside the IaC in
 * `paths` (one per folder with a `.tf` or `.tofu` file, once initialised). They pin the providers'
 * checksums and belong in git, so they are committed with the IaC they lock.
 */
async function providerLockFiles(root: string, paths: readonly string[]): Promise<string[]> {
  const dirs = new Set(
    paths.filter((p) => /\.(?:tf|tofu)(?:\.json)?$/.test(p)).map((p) => posix.dirname(p)),
  );
  const locks = [...dirs].map((dir) => posix.join(dir, ".terraform.lock.hcl"));
  const found = await Promise.all(locks.map((lock) => exists(join(root, lock))));
  return locks.filter((_, i) => found[i]);
}

/**
 * True when GitHub lacks `paths` as HEAD has them (an earlier run's commit whose push was
 * refused): they differ from `branch` on GitHub or, when GitHub has no such branch (before its
 * first push, or deleted after its pull request was merged, squashed or rebased), from `base`
 * there. Only `paths` are compared, since `base` may have moved on with other commits. A commit
 * this clone does not have counts as different.
 */
export async function hasUnpublishedFiles(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  git: GitClient,
  input: { branch: string; base: string; paths: readonly string[] },
): Promise<boolean> {
  const published =
    (await git.remoteBranchSha(input.branch)) ?? (await git.remoteBranchSha(input.base));
  if (published === undefined) return true;
  const diff = await deps.runner.run("git", [
    "-C",
    deps.paths.root,
    "diff",
    "--quiet",
    published,
    "HEAD",
    "--",
    ...input.paths,
  ]);
  return diff.exitCode !== 0;
}

/**
 * The commit, push and pull request every OpsCrew pull request shares: writes `files` and stages
 * `paths`; when none of `paths` is staged, and GitHub has `paths` as the deploy branch this clone is on
 * has them, it stops there (no branch, push or pull request; the current branch's open pull
 * request is named, or else, on a deploy branch whose files are already on the base branch, how
 * to switch back). Otherwise it switches to `chosen.branch` and commits `paths` alone (changes the
 * user staged themselves stay staged, uncommitted; {@link commitPaths} leaves out the files whose
 * copy the user kept), unless a pipeline couldn't run there ({@link requireRunnablePipelines}), then (when
 * `push`) pushes and opens the pull request `title` with `body`, or adds to the open one, each
 * after its own approval. A refused push or pull request is not an error: the commit stays local
 * and the user is told how to continue. The checkout stays on the deploy branch; after opening the
 * pull request it says how to get back to the user's branch. `what` names the files in the
 * messages. The commit message, title and body are fixed, or come from `describe`: given this
 * commit's changed files for the commit message, and the pull request's (what the branch changes
 * since it left the base branch as this clone last fetched it, and the services whose image that
 * moves) for its title and body. With
 * `describe`, an open pull request gets the new title and body after its own approval; when git
 * cannot tell what the branch changes, an open one keeps its text and a new one describes this
 * commit.
 */
export async function commitAndPropose(
  deps: PhaseDeps,
  input: {
    git: GitClient;
    github: PullRequestGitHub;
    plan: Pick<DeployPlan, "cicd" | "environment">;
    chosen: DeployBranch;
    files: readonly RenderedFile[];
    paths: readonly string[];
    what: string;
    push: boolean;
    phase?: PublishPhase;
  } & (
    | Proposal
    | { describe: (changes: readonly PathChange[], moved: readonly MovedImage[]) => Proposal }
  ),
): Promise<PublishResult> {
  const { git, github, plan, chosen } = input;
  const paths = await commitPaths(deps, git, input.paths);
  const { name: host, noun } = github.words ?? GITHUB_WORDS;
  const branch = chosen.branch;
  const base = workflowBranch(plan, github.defaultBranch);
  /** This commit's staged changes, for the commit message (and when the branch's diff fails). */
  let committed: PathChange[] = [];
  /** The text for `changes`: fixed, or from `describe`. */
  const textFor = (changes: readonly PathChange[], moved: readonly MovedImage[] = []): Proposal =>
    "describe" in input ? input.describe(changes, moved) : input;
  /**
   * The text for what the branch changes since it left the base branch (as this clone last
   * fetched it from GitHub, else this clone's own); `undefined`, with a warning, when git cannot
   * tell (no merge base, a shallow clone).
   */
  const branchText = async (): Promise<Proposal | undefined> => {
    if (!("describe" in input)) return input;
    const from = (await lastFetchedTip(git, base)) ?? base;
    let changes: PathChange[];
    let left: string;
    try {
      // Every file of the branch, OpsCrew's earlier runs' too, not only this run's paths.
      changes = await changesOf(deps, [`${from}...HEAD`]);
      left = (await gitOutput(deps, ["merge-base", from, "HEAD"])).trim();
    } catch (error) {
      deps.reporter.warn(
        deps.redactor.redact(
          `OpsCrew could not tell what ${branch} changes since it left ${base} (${(error as Error).message}).`,
        ),
      );
      return undefined;
    }
    return textFor(changes, await movedImages(deps, changes, left));
  };
  const phase = input.phase !== undefined ? { phase: auditPhase(input.phase) } : {};
  const current = await git.currentBranch();
  for (const file of input.files) {
    await writeFileAtomic(join(deps.paths.root, file.path), file.content, {
      mode: file.mode ?? 0o644,
    });
  }
  await requireRunnablePipelines(deps, git, { plan, branch, paths });
  await git.add(paths);
  const staged = await git.hasStagedChanges(paths);
  const unpushed =
    !staged &&
    input.push &&
    current === branch &&
    (await hasUnpublishedFiles(deps, git, { branch, base, paths }));
  if (!staged && !unpushed) {
    const open = branch === current ? chosen.pullRequest?.url : undefined;
    deps.reporter.info(
      open !== undefined
        ? `${upperFirst(input.what)} did not change, so OpsCrew committed nothing. The ${noun} from earlier is still open: ${open}`
        : input.push && current !== base
          ? `${upperFirst(input.what)} did not change and are already on ${base} on ${host}, so OpsCrew committed nothing and opened no ${noun}. Your deploy ${noun} is merged: switch to ${base} and pull (\`git switch ${base} && git pull\`).`
          : `${upperFirst(input.what)} did not change, so OpsCrew committed nothing and opened no ${noun}.`,
    );
    return {
      branch: current,
      base,
      published: false,
      pushed: false,
      ...(open !== undefined ? { prUrl: open } : {}),
    };
  }
  if (current !== branch) {
    if (await git.branchExists(branch)) await git.checkout(branch);
    else await git.createBranch(branch);
  }
  let commit: string | undefined;
  if (staged) {
    if ("describe" in input) committed = await changesOf(deps, ["--cached"], paths);
    commit = await git.commit(textFor(committed).commitMessage, paths);
    const recorded = await consumeApprovedArtifacts(
      deps.approvals,
      deps.paths.root,
      committed.length > 0 ? committed.map((change) => change.path) : paths,
    );
    if (recorded.length === 0) {
      await deps.audit.append({
        kind: "git",
        actor: "opscrew",
        action: "commit",
        ...phase,
        target: branch,
        detail: commit,
      });
    } else {
      for (const group of recorded) {
        await deps.audit.append({
          kind: "git",
          actor: "opscrew",
          action: "commit",
          ...phase,
          target: branch,
          detail: commit,
          artifacts: group.artifacts,
          approvalId: group.approvalId,
        });
      }
    }
    deps.reporter.success(`Committed ${input.what} on branch ${branch}.`);
  }
  const result: PublishResult = {
    branch,
    base,
    published: true,
    pushed: false,
    ...(commit ? { commit } : {}),
  };
  if (!input.push) {
    deps.reporter.info(
      `The files are committed on ${branch}. Push it and open a ${noun} into ${base} when you are ready.`,
    );
    return result;
  }

  const repo = `${github.owner}/${github.repo}`;
  const push = await deps.approvals.request({
    kind: "git-push",
    title: `Push branch ${branch} to ${repo}`,
    details: `Files:\n${paths.map((p) => `  ${p}`).join("\n")}`,
  });
  if (!push.approved) {
    deps.reporter.warn(
      `Not pushed. The commit stays on the local branch ${branch}; push it yourself and open a ${noun} into ${base}.`,
    );
    return result;
  }
  await git.push(branch, { setUpstream: true });
  result.pushed = true;
  try {
    // What the pull request merges, for whether its merge starts a deploy (`mergeDeploysNote`).
    const from = (await lastFetchedTip(git, base)) ?? base;
    result.changed = (await changesOf(deps, [`${from}...HEAD`])).map((change) => change.path);
  } catch {
    // Unknown (no merge base, a shallow clone): the note then says what it always did.
  }
  await deps.audit.append({
    kind: "git",
    actor: "opscrew",
    action: "push",
    ...phase,
    target: `${repo}:${branch}`,
    decision: "approved",
  });

  const existing =
    chosen.pullRequest ?? (await github.api.findOpenPullRequest(github.owner, github.repo, branch));
  if (existing) {
    result.prUrl = existing.url;
    // Fixed text describes only this run's files, so only text built from the branch's whole
    // change replaces what the open pull request says.
    if (!("describe" in input)) {
      deps.reporter.info(`The ${noun} is already open: ${existing.url}`);
      return result;
    }
    const unchanged = `Pushed to the open ${noun} ${existing.url}; its title and body stay as they were.`;
    const text = await branchText();
    if (text === undefined) {
      deps.reporter.warn(unchanged);
      return result;
    }
    const { title, body } = text;
    const update = await deps.approvals.request({
      kind: "pull-request",
      title: `Update the open ${noun} ${existing.url} to "${title}"`,
      details: body,
    });
    if (!update.approved) {
      deps.reporter.warn(unchanged);
      return result;
    }
    await github.api.updatePullRequest({
      owner: github.owner,
      repo: github.repo,
      number: existing.number,
      title,
      body,
    });
    await deps.audit.append({
      kind: "git",
      actor: "opscrew",
      action: "pull-request-update",
      ...phase,
      target: existing.url,
      decision: "approved",
    });
    deps.reporter.success(
      `Pushed to the open ${noun} ${existing.url} and updated its title and body.`,
    );
    return result;
  }
  // When git cannot tell what the branch changes, the text says what this commit changes.
  const { title, body } =
    (await branchText()) ?? textFor(committed, await movedImages(deps, committed, "HEAD^"));
  const pr = await deps.approvals.request({
    kind: "pull-request",
    title: `Open the ${noun} "${title}" into ${base}`,
    details: body,
  });
  if (!pr.approved) {
    deps.reporter.warn(
      `No ${noun} opened. Open one from ${branch} into ${base} when you are ready.`,
    );
    return result;
  }
  const opened = await github.api.createPullRequest({
    owner: github.owner,
    repo: github.repo,
    head: branch,
    base,
    title,
    body,
  });
  await deps.audit.append({
    kind: "git",
    actor: "opscrew",
    action: "pull-request",
    ...phase,
    target: opened.url,
    decision: "approved",
  });
  deps.reporter.success(`Opened ${opened.url}`);
  if (current !== branch) {
    deps.reporter.info(
      `Your checkout is on ${branch}, where these files are. After the ${noun} is merged, run \`git switch ${current} && git pull\` before you commit anything else.`,
    );
  }
  result.prUrl = opened.url;
  return result;
}
