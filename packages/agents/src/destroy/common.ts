import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { cloudflareConnector } from "@opscrew/connector-cloudflare";
import { githubConnector } from "@opscrew/connector-github";
import type { ApprovalRecord, PlanSummary, ResourceChange } from "@opscrew/contracts";
import {
  errorMessage,
  isUserFacingError,
  listText,
  OpsCrewError,
  PlantedRepositoryError,
  plural,
  tfstateFile,
  toPosixRelative,
  upperFirst,
} from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { engineLabel } from "@opscrew/iac-engine";
import {
  AGENT_TOKEN_SECRET,
  agentSecret,
  CHECK_PAUSED_VARIABLE,
  checkEnvironmentKey,
  deploySecretName,
  deploySecretNamesFor,
  githubEnvironment,
  previewHostFacts,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  ghcrImageFor,
  onGitHub as isOnGitHub,
  isServerlessTarget,
  secretsOnServer,
} from "@opscrew/plan-schema";
import { appPaths } from "../apps/list";
import { changeCheckPause } from "../check/pause";
import { teardownCheckSecretNames } from "../check/provision";
import { checksInActions } from "../check/settings";
import { applyUptimeTeardown, type UptimeStep, uptimeTeardownNote } from "../check/uptime";
import type { PhaseDeps } from "../context";
import { VPS_PROVIDERS } from "../providers";
import { agentTokenPlaces } from "../provision/agent";
import {
  dataEncryptionSecretNames,
  destroyDataEncryptionLines,
  readDataKey,
} from "../provision/data-encryption";
import {
  atGitHost,
  deployedOverSsh,
  deploySecretNames,
  deploySecretPlaces,
  forgetSecretAt,
  placeText,
  readSecretsRecord,
  type SecretPlace,
  secretsEnvironment,
} from "../provision/secrets";
import { recordedHostCopies } from "../provision/server-secrets";
import {
  composeHasAgent,
  platformScope,
  type SharedSecret,
  secretsOthersRead,
} from "../provision/shared-secrets";
import { applyMarkerFile } from "../provision/takeover";
import { dropPendingRotation } from "../rotate/values-pending";
import { planWhere } from "../runners/words";
import {
  approvalEntry,
  describeChanges,
  existingStateEngine,
  gitClient,
  githubClientFromToken,
  githubCoordinates,
  type ProjectEngine,
  planStop,
  recordServerAddress,
  refusalReason,
  stateCopyPaths,
  stateNotHere,
  stopBilling,
  writePlan,
} from "../shared";
import { hintOf, reasonOf } from "../shared/errors";
import { detectProjectGitPlatform } from "../shared/git-platform";
import { keepStoreVersion } from "../shared/secret-dates";
import {
  requireTunnelClosed,
  tunnelBusyError,
  tunnelChange,
  tunnelSafeEngine,
} from "../shared/tunnel-connections";
import { appImageRepository, originImageRepository } from "../status/resources";
import { removeLoginFiles } from "../vpn/login-file";
import { planHeading } from "./checks";
import {
  applyApprovedPlan,
  assertDeletionPlan,
  type DeletionScope,
  type DeletionSession,
  discardPlan,
  previewDeletion,
  type SavePlanOptions,
  savePlan,
} from "./deletion";
import type { DeletionProvider, DestroyGitHubApi, DestroyOptions, DestroyServices } from "./types";

/** The command every hint of a stopped teardown tells the user to run again. */
export const COMMAND = "opscrew destroy";

/** The next step after the user did not approve a teardown's host or stack plan. */
export const SHOWS_PLAN_AGAIN = `Run \`${COMMAND}\` again when you are ready; it shows the plan again.`;

/** The next step after a teardown's apply failed part of the way. */
export const CONTINUES_WITH_LEFT = `Fix the cause shown above, then run \`${COMMAND}\` again; it continues with what is left.`;

/** The next step after the user did not type the app's name to approve a teardown. */
export function typeNameHint(name: string): string {
  return `Run \`${COMMAND}\` again and type ${name} when you are ready.`;
}

/** The next step when the plan to delete differs from what was confirmed or applied. */
export const DRIFT_THEN_DESTROY =
  "Run `opscrew drift` to see what changed, then run `opscrew destroy` again.";

/** Where the deploy secrets live, and why they cannot be removed when `api` is missing. */
export interface GitHubTarget {
  owner?: string;
  repo?: string;
  api?: DestroyGitHubApi;
  skipReason?: string;
  /** With a `skipReason`: the app's deploy secrets another app or environment also reads. */
  shared?: readonly SharedSecret[];
  /** With a `skipReason`: the deploy secrets to delete by hand ({@link secretsToRemove}). */
  left?: readonly SecretPlace[];
  /** For a repository on another platform: what the teardown leaves there. */
  elsewhere?: PlatformLeft;
}

/** The repository whose previews a server runs, which the plan to remove them names, when known. */
export function previewsRepository(github: GitHubTarget): { repository?: string } {
  const repository =
    github.owner !== undefined && github.repo !== undefined
      ? `${github.owner}/${github.repo}`
      : github.elsewhere?.repository;
  return repository === undefined ? {} : { repository };
}

/** The deploy secrets (names only) and images of a repository that isn't on GitHub. */
export interface PlatformLeft {
  /** The platform's name, e.g. `GitLab`. */
  platform: string;
  /** The repository's full path there, when origin or this computer's record names it. */
  repository?: string;
  secrets: readonly string[];
  /** Those of the app that another app or environment also reads, which must stay. */
  shared?: readonly SharedSecret[];
  /** The platform's deployment environment that holds them. */
  environment?: string;
  image: string;
}

/** The teardown's deletion scope (`opscrew destroy`) where the app runs; `planOnly` as its flag. */
export function teardownScope<P extends DeletionProvider>(
  deps: PhaseDeps,
  plan: DeployPlan,
  provider: P,
  planOnly: boolean | undefined,
): DeletionScope & { provider: P } {
  return {
    deps,
    provider,
    app: plan.app.name,
    command: COMMAND,
    what: "teardown",
    phase: "provision",
    planOnly,
  };
}

export function nothingDeployed(plan: DeployPlan): OpsCrewError {
  const own = plan.target.provider === "own";
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    "Nothing is deployed for this project, so there is nothing to destroy.",
    {
      hint: plan.deployment.destroyedAt
        ? `OpsCrew already tore this deployment down (${plan.deployment.destroyedAt}). Run \`opscrew provision\` to create a new one.${own ? " To also undo OpsCrew's changes to your server, run `opscrew destroy --undo-host`." : ""}`
        : "Run `opscrew provision` to create a deployment.",
    },
  );
}

/** 1. The infrastructure state is not on this computer: nothing can be planned, nothing changes. */
export async function teardownStateNotHere(root: string, plan: DeployPlan): Promise<OpsCrewError> {
  const { flag } = await planWhere(root, plan);
  const { folder, passphrase } = stateCopyPaths(plan);
  return stateNotHere(
    plan,
    "tell what to delete",
    `Run \`opscrew destroy${flag}\` on the computer that ran \`opscrew provision${flag}\`, or copy its ${folder} folder (and, with OpenTofu, its state passphrase from ${passphrase}) here, then try again.`,
  );
}

/**
 * 1. Stops (nothing changed) unless the infrastructure code is in the working tree: without it
 * OpsCrew cannot plan `what` (`the teardown`).
 */
export async function requireInfraCode(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  what: string,
): Promise<void> {
  try {
    await readdir(join(deps.paths.root, plan.infra.dir));
  } catch {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The infrastructure code (${plan.infra.dir}) is missing, so OpsCrew cannot plan ${what}. Nothing was changed.`,
      {
        hint: `Check out the branch that contains ${plan.infra.dir} (OpsCrew added it with the pull request \`opscrew provision\` opened), then run \`opscrew destroy\` again.`,
      },
    );
  }
}

/** 2. Cloudflare token (only when the plan manages DNS there); stops when it is missing or broken. */
export async function checkCloudflare(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: DestroyServices,
): Promise<boolean> {
  if (plan.dns.provider !== "cloudflare" && plan.target.provider !== "cloudflare-workers") {
    return false;
  }
  const connector = cloudflareConnector(deps);
  const requirement = connector.credentials;
  const api = services.cloudflare === undefined ? (connector.client ?? null) : services.cloudflare;
  const help = `It needs: ${requirement.scopes.join(", ")}. Create one at ${requirement.createUrl}`;
  if (api === null) {
    const { target } = plan;
    const domain = plan.dns.domain ?? "the app";
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `No Cloudflare token found: set ${requirement.envVars.join(" or ")}. Nothing was changed.`,
      {
        hint:
          target.provider === "own"
            ? `The app's DNS records${target.access === "tunnel" ? ", its Cloudflare Tunnel and Access" : ""} for ${domain} are on Cloudflare, and OpsCrew removes them as part of the teardown. ${help}`
            : isServerlessTarget(target)
              ? `The site's ${target.provider === "github-pages" ? "DNS records" : "Worker and its custom domains"} for ${domain} are on Cloudflare, and OpsCrew removes them as part of the teardown. ${help}`
              : `The deployment's DNS records for ${domain} are on Cloudflare; deleting the server without them would leave them pointing at a dead address. ${help}`,
      },
    );
  }
  const check = await api.verifyToken();
  if (!check.ok) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `Cloudflare: ${deps.redactor.redact(check.message)}`,
      {
        hint: `The token ${help}`,
      },
    );
  }
  return true;
}

/**
 * True for a repository on GitHub, whose access the teardown checks; not for a mail server, which
 * has no deploy workflow, so GitHub holds nothing of it.
 */
export function onGitHub(plan: Pick<DeployPlan, "cicd" | "mailServer">): boolean {
  return plan.mailServer === undefined && isOnGitHub(plan.cicd);
}

/** {@link PlatformLeft} of `plan`'s repository, from origin and this computer's record. */
async function leftOnPlatform(deps: PhaseDeps, plan: DeployPlan): Promise<PlatformLeft> {
  const { id, displayName } = gitPlatformByCicdProvider(plan.cicd.provider);
  const origin = await detectProjectGitPlatform(deps).catch(() => undefined);
  const fullPath = origin?.platform.id === id ? origin.remote.fullPath : undefined;
  const stored = await readSecretsRecord(deps);
  const record = fullPath === undefined || stored?.repo === fullPath ? stored : undefined;
  const repository = fullPath ?? record?.repo;
  // The owner stored the dashboard's agent's token there; the last deploy's files say it is used.
  const agent = (await composeHasAgent(deps.paths.root, plan))
    ? [deploySecretName(plan, agentSecret(plan))]
    : [];
  const deploy =
    record?.names ??
    deploySecretNamesFor(await atGitHost(deps, plan)).map((name) => deploySecretName(plan, name));
  const secrets =
    record !== undefined && agent.length === 0
      ? record.names
      : [...new Set([...deploy, ...agent])].sort();
  const scope = record === undefined ? platformScope(plan) : record.environment;
  const shared = await secretsOthersRead(
    deps,
    secrets.map((name) => (scope === undefined ? { name } : { name, environment: scope })),
    // Any path but GitHub's: another host keeps the build values with the others.
    { repository: repository ?? displayName, placeOf: platformScope },
  );
  return {
    platform: displayName,
    ...(repository === undefined ? {} : { repository }),
    secrets: secrets.filter((name) => !shared.some((one) => one.name === name)),
    ...(shared.length === 0 ? {} : { shared }),
    ...(record?.environment === undefined ? {} : { environment: record.environment }),
    image: (await originImageRepository(deps, plan)) ?? appImageRepository(plan),
  };
}

/**
 * 2. GitHub repository and token for the secret cleanup; optional, so a problem becomes the reason
 * the teardown cannot remove the deploy secrets, said as a warning. For a repository on another
 * platform GitHub is not looked at: "What remains" names what is left there. Empty for a mail
 * server, of which no platform holds anything.
 */
export async function resolveGitHub(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: DestroyServices,
): Promise<GitHubTarget> {
  if (plan.mailServer !== undefined) return {};
  if (!onGitHub(plan)) {
    return { elsewhere: await leftOnPlatform(deps, plan) };
  }
  const skipped = async (github: GitHubTarget & { skipReason: string }): Promise<GitHubTarget> => {
    const { owner, repo } = github;
    const left = await secretsToRemove(deps, plan);
    const shared = await secretsOthersRead(deps, left, {
      ...(owner !== undefined && repo !== undefined ? { repository: { owner, repo } } : {}),
      placeOf: secretsEnvironment,
    });
    const keep =
      shared.length === 0
        ? ""
        : ` Keep ${listText(shared.map((one) => one.name))}, which another app or environment also reads.`;
    deps.reporter.warn(
      `OpsCrew cannot remove the deploy secrets from GitHub Actions: ${github.skipReason}. The teardown continues; delete them yourself afterwards at ${secretsPage(github)}.${keep}`,
    );
    return { ...github, left, ...(shared.length === 0 ? {} : { shared }) };
  };
  const git = gitClient(deps);
  let coordinates: { owner: string; repo: string };
  try {
    if (!(await git.isRepo())) {
      return skipped({ skipReason: "this project is not a git repository" });
    }
    coordinates = await githubCoordinates(git, deps.env);
  } catch (error) {
    // Not a reason to leave the secrets behind: the user can move those files and go on.
    if (error instanceof PlantedRepositoryError) throw error;
    return skipped({ skipReason: "the repository has no GitHub remote named origin" });
  }
  const api = services.github === undefined ? await githubClientFromToken(deps) : services.github;
  if (!api) {
    const variables = githubConnector({ token: undefined, fetch: deps.fetch }).credentials.envVars;
    return skipped({
      ...coordinates,
      skipReason: `no GitHub token was found (set ${variables.join(" or ")}, or sign in with \`gh auth login\`)`,
    });
  }
  return { ...coordinates, api };
}

/**
 * The lines of the teardown's typed confirmation about the scheduled check: that it also pauses
 * the check in GitHub Actions (the approval {@link pauseCheckForTeardown} then pauses it under),
 * and that it also removes the environment's entry from the Cloudflare uptime Worker (`uptime`,
 * `planUptimeTeardown`'s plan, with its words and hash); none without either.
 */
export function checkPauseNote(plan: DeployPlan, uptime?: UptimeStep): string[] {
  return [
    ...(checksInActions(plan)
      ? [
          `This also pauses the scheduled check for ${checkEnvironmentKey(plan)} (the repository variable ${CHECK_PAUSED_VARIABLE}), so it opens no issue for the app that is gone and closes its open ones.`,
        ]
      : []),
    ...uptimeTeardownNote(uptime),
  ];
}

/**
 * 8. Once the app is deleted, before its secrets go: the environment's entry leaves the
 * Cloudflare uptime Worker (`uptime`, `planUptimeTeardown`'s plan), applied with
 * `allowDestroy` under the teardown's typed confirmation, which grants its `cloudflare-apply`
 * approval (a failure stops the teardown, so a run again continues with it); then the check in
 * GitHub Actions is paused for the environment (`destroyed`), so it opens no issue for the app
 * that is gone and closes its open ones. `approval` is the teardown's typed confirmation whose
 * details carry {@link checkPauseNote}: the pause needs no approval of its own then (still
 * audited); without one (nothing of that kind was approved in this run) it asks its own
 * `github-settings` approval. Declined or failed, a warning says what to do; the teardown goes on.
 * Without GitHub (the reason was said) a warning says the check may open an issue.
 */
export async function pauseCheckForTeardown(
  deps: PhaseDeps,
  github: GitHubTarget,
  plan: DeployPlan,
  approval: ApprovalRecord | undefined,
  uptime?: UptimeStep,
): Promise<void> {
  if (uptime !== undefined) {
    await applyUptimeTeardown(deps, plan, uptime, { command: COMMAND, phase: "provision" });
  }
  if (!checksInActions(plan)) return;
  const left =
    "so it may open an issue for the app that is gone; close it, and the next deploy-setup pull request drops the environment from the check.";
  const { api, owner, repo } = github;
  if (!api || !owner || !repo) {
    deps.reporter.warn(
      `OpsCrew cannot pause the scheduled check for this environment either, ${left}`,
    );
    return;
  }
  try {
    const outcome = await changeCheckPause(
      deps,
      { api, owner, repo },
      plan,
      "destroyed",
      "provision",
      approval,
    );
    if (outcome === "refused") deps.reporter.warn(`The scheduled check was not paused, ${left}`);
  } catch (error) {
    deps.reporter.warn(
      deps.redactor.redact(
        `OpsCrew could not pause the scheduled check (${reasonOf(error)}), ${left}`,
      ),
    );
  }
}

export function secretsPage(github: GitHubTarget): string {
  return github.owner && github.repo
    ? `https://github.com/${github.owner}/${github.repo}/settings/secrets/actions`
    : "your repository's Settings → Secrets and variables → Actions";
}

/** 3. Engine, state encryption and `init` with the same backend path as provisioning. */
export async function setupEngine(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: Pick<DestroyOptions, "engine" | "services">,
): Promise<ProjectEngine> {
  const setup = await existingStateEngine(deps, plan, {
    ...(options.engine !== undefined ? { engine: options.engine } : {}),
    ...(options.services !== undefined ? { services: options.services } : {}),
    command: COMMAND,
  });
  deps.reporter.step(`Initialising ${engineLabel(setup.engine.info.name)} in ${plan.infra.dir}`);
  await setup.engine.init(join(deps.paths.root, plan.infra.dir), {
    env: setup.env,
    backendConfig: { path: tfstateFile(deps.paths) },
  });
  return setup;
}

/**
 * How the Cloudflare part of a teardown on a server the user owns or in their Portainer is worded:
 * what it deletes, where the app runs and why the tunnel goes last there.
 */
export interface CloudflareRemovalWords {
  /** What the plan deletes, e.g. `DNS records on Cloudflare`. */
  what: string;
  /** Where the app runs, as in "removed from your server": `your server` or `your Portainer`. */
  place: string;
  /**
   * Why the tunnel goes last, ending with a comma: `Cloudflare deletes a tunnel only after its
   * connector on your server has stopped,`.
   */
  tunnelAfter: string;
  /** What always stays, said with the approval. */
  stays: string;
  /**
   * The server the plan deletes as well (an own server OpsCrew created), in words; without it, the
   * plan leaves the place where the app runs alone.
   */
  server?: RemovalServerWords;
}

/** How a removal plan that also deletes the server the app runs on is worded. */
export interface RemovalServerWords {
  /**
   * Said in the approval instead of "<place> is not part of this plan", given whether the app is
   * removed from the server first (the next approval).
   */
  deletes: (appChanges: boolean) => string;
  /** Said when the plan has nothing left to delete. */
  nothingLeft: string;
  /** Said when the apply stops: what is still there. */
  left: string;
  /** The apply in the audit and its failure, e.g. `deleting the VM shop`. */
  applying: string;
}

/** The Cloudflare part of the teardown, planned and approved but not applied yet. */
export interface CloudflareRemoval {
  summary: PlanSummary;
  /** The options its plan was made with, for an extra server removed through its connector. */
  planOptions: SavePlanOptions;
  approval: ApprovalRecord;
  /** The plan deletes the app's Cloudflare Tunnel: it is applied after the app is gone. */
  tunnel: boolean;
  words: CloudflareRemovalWords;
}

/**
 * The Cloudflare resources are the only ones in such a root module, besides the modules of the
 * app's extra cloud servers (`servers`, `module.server_<name>.`): anything else stops.
 */
export function cloudflareOnly(
  changes: readonly ResourceChange[],
  note: string,
  servers: readonly string[] = [],
): void {
  const others = changes
    .filter((change) => !change.type.startsWith("cloudflare_"))
    .filter((change) => !servers.some((module) => change.address.startsWith(module)))
    .map((change) => change.address);
  if (others.length === 0) return;
  throw planStop(
    `The teardown plan would delete resources other than the app's Cloudflare DNS records, tunnel and Access, so OpsCrew stopped. ${note}`,
    others,
    "Run `opscrew drift` to see what changed in the infrastructure code, then run `opscrew destroy` again.",
  );
}

/**
 * 4. What the Cloudflare part of the teardown deletes, from a preview plan that is discarded (it
 * may only delete Cloudflare resources, and the app's extra cloud servers' modules `servers`
 * with the `vars` that lift their delete protection): the changes and their addresses to confirm.
 */
export async function previewCloudflareRemoval(
  session: DeletionSession,
  words: Pick<CloudflareRemovalWords, "what">,
  extra: {
    servers?: readonly string[];
    /** Extra cloud server modules discovered in the preview (dropped from `plan.yaml` still in state). */
    extraModules?: (changes: readonly ResourceChange[]) => readonly string[];
    vars?: Readonly<Record<string, string>>;
  } = {},
): Promise<{ resources: ResourceChange[]; confirmed: ReadonlySet<string>; planJson: unknown }> {
  session.deps.reporter.step(
    `Planning the removal of the app's ${words.what} to see what it deletes`,
  );
  const preview = await previewDeletion(session, {
    suffix: "destroy-preview",
    destroy: true,
    ...(extra.vars !== undefined ? { vars: extra.vars } : {}),
  });
  const allowed = [...(extra.servers ?? []), ...(extra.extraModules?.(preview.changes) ?? [])];
  cloudflareOnly(preview.changes, "Nothing was changed.", allowed);
  return { resources: preview.changes, confirmed: preview.addresses, planJson: preview.planJson };
}

/**
 * 4. The teardown in words, shown before the typed confirmation: the Cloudflare resources and what
 * is `removed` where the app runs (step or change titles), in the order they go (the app first
 * when the Cloudflare plan deletes its tunnel), then `notes` and what stays.
 */
export function teardownSummary(input: {
  resources: readonly ResourceChange[];
  removed: readonly string[];
  words: CloudflareRemovalWords;
  notes?: readonly string[];
}): string {
  const { resources, removed, words } = input;
  const appFirst = tunnelChange(resources, "delete") && removed.length > 0;
  const cloudflare =
    resources.length > 0
      ? [
          appFirst
            ? `and then deletes these Cloudflare resources (${words.tunnelAfter} so they go last):`
            : "The teardown deletes these Cloudflare resources:",
          ...describeChanges(resources),
        ]
      : [];
  const app =
    removed.length > 0
      ? [
          appFirst || resources.length === 0
            ? `The teardown removes from ${words.place}:`
            : `and removes from ${words.place}:`,
          ...removed.map((title) => `  - ${title}`),
        ]
      : [];
  return [
    ...(appFirst ? [...app, ...cloudflare] : [...cloudflare, ...app]),
    ...(resources.length === 0 && removed.length === 0
      ? [
          `Nothing of the app is left to remove from Cloudflare or ${words.place}; OpsCrew finishes the cleanup.`,
        ]
      : []),
    ...(input.notes ?? []),
    words.stays,
  ].join("\n");
}

/**
 * 5. The Cloudflare part of the teardown, up to its approval: a destroy plan that may only delete
 * Cloudflare resources the user confirmed, approved with `allowDestroy` and the typed app name.
 * `appChanges` says whether the app is removed from where it runs (the next approval). `undefined`
 * (its plan file deleted) when nothing is left to delete; on any stop the plan file is deleted
 * too. {@link applyCloudflareRemoval} applies it and always deletes the plan file.
 */
export async function approveCloudflareRemoval(
  session: DeletionSession,
  input: {
    confirmed: ReadonlySet<string>;
    appChanges: boolean;
    words: CloudflareRemovalWords;
    notes?: readonly string[];
    /** The app's extra cloud servers' modules the plan may delete too, and their `-var`s. */
    servers?: readonly string[];
    /** Lines worded from the plan's own changes (the servers it cancels), after `notes`. */
    planNotes?: (changes: readonly ResourceChange[]) => readonly string[];
    vars?: Readonly<Record<string, string>>;
  },
): Promise<CloudflareRemoval | undefined> {
  const { deps, app: name } = session;
  const { words } = input;
  deps.reporter.step(`Planning the removal of the app's ${words.what}`);
  const planOptions: SavePlanOptions = {
    destroy: true,
    ...(input.vars !== undefined ? { vars: input.vars } : {}),
  };
  const summary = await savePlan(session, "destroy", planOptions);
  try {
    if (summary.changes.length === 0) {
      deps.reporter.info(words.server?.nothingLeft ?? "Nothing is left to delete on Cloudflare.");
      await discardPlan(summary);
      return undefined;
    }
    assertDeletionPlan(session, summary, { confirmed: input.confirmed }, (problem) =>
      problem === "unconfirmed"
        ? {
            note: "Nothing was deleted.",
            hint: "Run `opscrew destroy` again to see the current list and confirm it.",
          }
        : {
            note: "Nothing was changed.",
            hint: DRIFT_THEN_DESTROY,
          },
    );
    cloudflareOnly(summary.changes, "Nothing was deleted.", input.servers);
    const tunnel = tunnelChange(summary.changes, "delete");
    const count = summary.changes.length;
    const place = upperFirst(words.place);
    const approval = await deps.approvals.request({
      kind: "iac-apply",
      title: `Delete the ${words.what} of ${name} (${plural(count, "resource")} to delete)`,
      details: [
        planHeading(summary, "destroy plan"),
        ...describeChanges(summary.changes),
        words.server !== undefined
          ? words.server.deletes(input.appChanges)
          : !tunnel
            ? input.appChanges
              ? `${place} is not part of this plan; the app is removed from it in the next step.`
              : `${place} is not part of this plan.`
            : input.appChanges
              ? `${place} is not part of this plan. ${words.tunnelAfter} so OpsCrew removes the app from ${words.place} first (the next approval) and applies this plan after that.`
              : `${place} is not part of this plan. ${words.tunnelAfter} so OpsCrew applies this plan once Cloudflare reports no active connections for the tunnel.`,
        ...(input.notes ?? []),
        ...(input.planNotes?.(summary.changes) ?? []),
        words.stays,
        `Plan hash: ${summary.planHash}`,
      ].join("\n"),
      planHash: summary.planHash,
      allowDestroy: true,
      confirmPhrase: name,
    });
    if (!approval.approved) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `The teardown was not approved${refusalReason(approval)}. Nothing was deleted.`,
        { hint: typeNameHint(name) },
      );
    }
    await deps.approvals.assertApprovedPlan(summary.planHash, { allowDestroy: true });
    return { summary, planOptions, approval, tunnel, words };
  } catch (error) {
    await discardPlan(summary);
    throw error;
  }
}

/**
 * 6. Applies the approved Cloudflare part of the teardown and deletes its plan file. A plan that
 * deletes a tunnel runs after the app is gone, and only once Cloudflare reports no active
 * connections for every tunnel it deletes (read-only polls, up to 3 minutes each); if they stay
 * open it stops before the apply, and Cloudflare's error 1022 during the apply becomes the same
 * plain message.
 */
export async function applyCloudflareRemoval(
  session: DeletionSession,
  removal: CloudflareRemoval,
  sleep: ((ms: number) => Promise<void>) | undefined,
  /** The hint of a failed apply instead of the default (the cancelled extra servers'). */
  failedHint?: string,
): Promise<ResourceChange[]> {
  const { deps } = session;
  const { summary, planOptions, words } = removal;
  const left =
    words.server?.left ??
    `The app is removed from ${words.place}; its Cloudflare resources are still there.`;
  try {
    const engine = tunnelSafeEngine(session.engine);
    if (removal.tunnel) {
      await requireTunnelClosed(deps, summary, {
        command: COMMAND,
        already: left,
        ...(sleep !== undefined ? { options: { sleep } } : {}),
      });
    }
    deps.reporter.step(`Deleting the ${words.what}`);
    try {
      await applyApprovedPlan(removal.tunnel ? { ...session, engine } : session, summary, {
        allowDestroy: true,
        planOptions,
        what: words.server?.applying ?? "deleting the Cloudflare resources",
        hint:
          failedHint ??
          (words.server !== undefined
            ? `${left} ${CONTINUES_WITH_LEFT}`
            : removal.tunnel
              ? `${left} Fix the cause shown above, then run \`opscrew destroy\` again to finish; it continues with what is left.`
              : CONTINUES_WITH_LEFT),
      });
    } catch (error) {
      if (!engine.refusedBusyTunnel) throw error;
      throw tunnelBusyError({ command: COMMAND, reason: "refused", already: left, cause: error });
    }
    deps.reporter.success(
      words.server !== undefined
        ? `Deleted the ${words.what} (${plural(summary.changes.length, "resource")}).`
        : `Deleted ${plural(summary.changes.length, "Cloudflare resource")}.`,
    );
    return summary.changes;
  } finally {
    await discardPlan(summary);
  }
}

/**
 * The error when a change on the user's server or in their Portainer stopped part-way: its own
 * words (an unexpected error as `Changing <place> stopped: …`), with `afterFailure` (what already
 * happened, and how to finish) after its hint, all passed through `say` (the redactor, and on a
 * server the user owns the server's names).
 */
export function stoppedPartWay(
  error: unknown,
  input: { place: string; afterFailure: string; say: (text: string) => string },
): OpsCrewError {
  const facing = isUserFacingError(error);
  const message = facing
    ? error.message
    : `Changing ${input.place} stopped: ${errorMessage(error)}`;
  const hint = facing && error.hint ? `${error.hint} ${input.afterFailure}` : input.afterFailure;
  return new OpsCrewError(
    error instanceof OpsCrewError ? error.code : "COMMAND_FAILED",
    input.say(message),
    { hint: input.say(hint), cause: error },
  );
}

/**
 * The GitHub environment destroy deletes with the plan environment's deploy secrets: the one they
 * live in ({@link secretsEnvironment}), never prod's `production` from another environment.
 */
function ownSecretsEnvironment(plan: DeployPlan): string | undefined {
  const environment = secretsEnvironment(plan);
  const prods = plan.environment?.name !== undefined && environment === "production";
  return prods ? undefined : environment;
}

/**
 * Where the Git host holds the deploy secrets of `plan`'s environment. One that keeps them on the app's
 * server (122) has only its build values there, and until its move is finished also those from before:
 * those this computer's record names, or without a record every one its deploy read.
 */
async function secretsToRemove(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<SecretPlace[]> {
  const places = deploySecretPlaces(plan, ownSecretsEnvironment(plan));
  if (!secretsOnServer(plan)) return places;
  const before = await atGitHost(deps, plan);
  const environment = ownSecretsEnvironment(before);
  const old = deploySecretPlaces(deployedOverSsh(before), environment).filter(
    ({ name }) => !places.some((place) => place.name === name),
  );
  const recorded = await recordedHostCopies(deps, plan);
  if (recorded === undefined) return [...places, ...old];
  return [
    ...places,
    ...recorded.map(
      (name) =>
        old.find((place) => place.name === name) ??
        (environment === undefined ? { name } : { name, environment }),
    ),
  ];
}

/** The API tells whether a secret exists, by its name. */
function readsSecrets(
  api: DestroyGitHubApi,
): api is DestroyGitHubApi &
  Required<Pick<DestroyGitHubApi, "actionsSecretExists" | "environmentSecretExists">> {
  return api.actionsSecretExists !== undefined && api.environmentSecretExists !== undefined;
}

/**
 * Where GitHub holds OpsCrew's agent's token of `plan`'s environment (`agentTokenPlaces`), on any
 * target (the dashboard may store one where the agent never ran, FR-4019), when the API tells
 * whether a secret exists; none otherwise. A read GitHub refuses (a token without Environments:
 * Read) stops nothing: a warning names the token to delete.
 */
async function agentTokenOf(
  deps: Pick<PhaseDeps, "reporter">,
  github: { api: DestroyGitHubApi; owner: string; repo: string },
  plan: DeployPlan,
): Promise<SecretPlace[]> {
  const { api, owner, repo } = github;
  if (!readsSecrets(api)) return [];
  try {
    return await agentTokenPlaces({ api, owner, repo }, plan);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    deps.reporter.warn(
      `OpsCrew could not check whether GitHub holds the dashboard's token for OpsCrew's agent (${deploySecretName(plan, AGENT_TOKEN_SECRET)}), so it did not delete it: ${error.message} If the dashboard stored it, delete it in the repository's Settings → Secrets and variables → Actions, or in its environment.`,
    );
    return [];
  }
}

/**
 * 8. Removes the plan environment's deploy secrets ({@link deploySecretPlaces}, its own names only)
 * and the scheduled check's it no longer needs (`teardownCheckSecretNames`) after one
 * `github-secrets` approval, the teardown's typed name confirms: the repository's, and
 * those in its GitHub environment one by one when the user made that environment (it stays, with
 * everything else in it). A GitHub environment OpsCrew created (its record says so) is deleted
 * with its secrets under the same approval. Names only, never values. Returns the names really
 * deleted. `done` says what is already gone when this step stops (for example `The
 * infrastructure is deleted.`).
 */
export async function removeDeploySecrets(
  deps: PhaseDeps,
  github: GitHubTarget,
  input: { plan: DeployPlan; done: string; reach: string },
): Promise<string[]> {
  const { api, owner, repo } = github;
  if (!api || !owner || !repo) return [];
  const where = `${owner}/${repo}`;
  const environment = ownSecretsEnvironment(await atGitHost(deps, input.plan));
  const cryptEnv =
    input.plan.dataEncryption === undefined ? undefined : githubEnvironment(input.plan);
  const cryptNames =
    input.plan.dataEncryption === undefined ? undefined : dataEncryptionSecretNames(input.plan);
  const cryptSecretSet =
    cryptNames === undefined ? undefined : new Set([cryptNames.dataKey, cryptNames.unlockSshKey]);
  const cryptPlaces: SecretPlace[] =
    cryptEnv === undefined || cryptNames === undefined
      ? []
      : [
          { name: cryptNames.dataKey, environment: cryptEnv },
          { name: cryptNames.unlockSshKey, environment: cryptEnv },
        ];
  // The scheduled check's repository secrets go with them (its server's holds the address), and
  // OpsCrew's agent's token where GitHub has it (the dashboard stores it; FR-4019).
  // For encrypted environments, OPSCREW_DATA_KEY and OPSCREW_UNLOCK_SSH_KEY always live in the
  // GitHub environment (ADR 0044 D2/D4).
  const all: SecretPlace[] = [
    ...(await secretsToRemove(deps, input.plan)).filter(
      (place) => !(cryptSecretSet?.has(place.name) ?? false),
    ),
    ...cryptPlaces,
    ...(await teardownCheckSecretNames(deps.paths, input.plan)).map((name) => ({ name })),
    ...(await agentTokenOf(deps, { api, owner, repo }, input.plan)),
  ];
  // One another app or environment of the repository also reads stays (#642).
  const shared = await secretsOthersRead(deps, all, {
    repository: { owner, repo },
    placeOf: secretsEnvironment,
    ...(readsSecrets(api) ? { github: { api, owner, repo } } : {}),
  });
  const places = all.filter(
    (place) =>
      !shared.some((one) => one.name === place.name && one.environment === place.environment),
  );
  const created =
    environment !== undefined &&
    (await readSecretsRecord(deps))?.createdEnvironment === true &&
    !shared.some((one) => one.environment === environment);
  const cryptKeyId =
    input.plan.dataEncryption === undefined ? undefined : (await readDataKey(deps))?.keyId;
  const cryptLines = destroyDataEncryptionLines(input.plan, cryptKeyId);
  const inEnvironment = places.filter((place) => place.environment !== undefined);
  const oneByOne = created ? places.filter((place) => place.environment === undefined) : places;
  const repository = oneByOne.filter((place) => place.environment === undefined);
  const kept = created ? [] : inEnvironment;
  const approval = await deps.approvals.request({
    kind: "github-secrets",
    title: created
      ? `Remove the deploy secrets from ${where}, with the GitHub environment ${environment} OpsCrew created`
      : `Remove the deploy secrets from ${where}`,
    details: [
      ...(repository.length > 0
        ? [
            "GitHub Actions secrets to delete (names only):",
            ...repository.map((place) => `  ${place.name}`),
          ]
        : []),
      ...[...new Set(kept.map((place) => place.environment))].flatMap((name) => [
        `Secrets to delete from the GitHub environment ${name}, which stays as you set it up (names only):`,
        ...kept.filter((place) => place.environment === name).map((place) => `  ${place.name}`),
      ]),
      ...(created
        ? [
            `The GitHub environment ${environment}, which OpsCrew created, to delete with the deploy secrets it holds (names only):`,
            ...inEnvironment.map((place) => `  ${place.name}`),
          ]
        : []),
      ...(shared.length > 0
        ? [
            "Kept, since another app or environment of the repository reads them too (names only):",
            ...shared.map((one) => `  ${placeText(one)}: ${listText(one.readers)}`),
          ]
        : []),
      ...cryptLines,
      `Without them the deploy workflow cannot reach ${input.reach}; \`opscrew provision\` stores new ones.`,
    ].join("\n"),
  });
  if (!approval.approved) {
    // Only a server OpsCrew created has a pinned host key that destroy forgets.
    const vps = (VPS_PROVIDERS as readonly string[]).includes(input.plan.target.provider);
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The deploy secrets were not removed from ${where}. ${input.done}`,
      {
        hint: `Run \`opscrew destroy\` again to remove them and finish the cleanup (${vps ? "the pinned host key and " : ""}opscrew/plan.yaml).`,
      },
    );
  }
  const removed: string[] = [];
  for (const place of oneByOne) {
    try {
      if (place.environment === undefined) {
        await api.deleteActionsSecret(owner, repo, place.name);
      } else {
        await api.deleteEnvironmentSecret(owner, repo, place.environment, place.name);
      }
    } catch (error) {
      throw gitHubFailed(deps, error, {
        done: input.done.replace(/\.$/, ""),
        what: `removing the GitHub secret ${place.name}`,
      });
    }
    await forgetSecretAt(deps, place);
    await deps.audit.append({
      kind: "secret-set",
      actor: "opscrew",
      action: `delete secret ${place.name}${place.environment === undefined ? "" : ` in the environment ${place.environment}`}`,
      phase: "provision",
      target: where,
      decision: "approved",
    });
    removed.push(place.name);
  }
  if (removed.length > 0) {
    deps.reporter.success(
      `Removed ${removed.length} deploy secrets from GitHub Actions in ${where}.`,
    );
  }
  if (shared.length > 0) deps.reporter.info(sharedSecretsText(shared));
  if (created && environment !== undefined) {
    try {
      await api.deleteEnvironment(owner, repo, environment);
    } catch (error) {
      throw gitHubFailed(deps, error, {
        done: `${input.done.replace(/\.$/, "")}, and the deploy secrets outside it are removed`,
        what: `deleting the GitHub environment ${environment}`,
      });
    }
    for (const place of inEnvironment) await forgetSecretAt(deps, place);
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: `delete environment ${environment}`,
      phase: "provision",
      target: where,
      decision: "approved",
    });
    deps.reporter.success(
      `Deleted the GitHub environment ${environment} of ${where}, with its ${inEnvironment.length} deploy secrets.`,
    );
    removed.push(...inEnvironment.map((place) => place.name));
  }
  return removed;
}

/** Which secrets stay at the Git host for which other app or environment, and what to do there. */
function sharedSecretsText(shared: readonly SharedSecret[]): string {
  return `${shared.map((one) => `${placeText(one)} stays, since ${listText(one.readers)} also ${one.readers.length === 1 ? "reads" : "read"} it`).join("; ")}. Run \`opscrew provision\` there next, so that it holds that one's own value; the token of an agent is yours or the dashboard's to store again if it was this app's.`;
}

/**
 * 8. The error when GitHub refused or failed `what` after `done`: GitHub's own reason (the
 * connector's message: the HTTP status or GitHub's message) and its hint, redacted, and how to
 * finish.
 */
function gitHubFailed(
  deps: PhaseDeps,
  error: unknown,
  input: { done: string; what: string },
): OpsCrewError {
  const reason = isUserFacingError(error) ? error.message : "unexpected error";
  return new OpsCrewError(
    error instanceof OpsCrewError ? error.code : "PROVIDER_ERROR",
    deps.redactor.redact(`${input.done}, but ${input.what} failed: ${reason}`),
    {
      hint: deps.redactor.redact(
        `${hintOf(error)}Then run \`opscrew destroy\` again to finish the cleanup.`,
      ),
      cause: error,
    },
  );
}

/**
 * 8. OpsCrew's record of a finished teardown: `opscrew/plan.yaml` without the app's URL,
 * `provisionedPlanSha256` and `provisionedBy`, with
 * `destroyedAt`, the plans this run's `approvals` approved and its billed cost items ended then;
 * the record of the stored deploy secrets goes (with `forgetAddress`, the server's address in
 * `.opscrew/server.json` too), and so does the marker of a provision that stopped mid-apply (its
 * servers are gone) and an unfinished rotation, and the `provision` phase is recorded as skipped with `summary`. Returns the
 * plan as written.
 */
export async function recordTeardown(
  deps: Pick<PhaseDeps, "paths" | "clock" | "state" | "reporter">,
  plan: DeployPlan,
  approvals: readonly (ApprovalRecord | undefined)[],
  opts: { summary: string; forgetAddress: boolean },
): Promise<DeployPlan> {
  const at = deps.clock.now().toISOString();
  // The provisioned plan's record goes too: `opscrew workflows update` has nothing left to follow.
  const {
    url,
    provisionedPlanSha256: _provisioned,
    provisionedBy: _provisionedBy,
    gameRuntime: _gameRuntime,
    publicAdminPages: _publicAdminPages,
    // No firewall is left that opens the web ports to anyone.
    webPortsOpenTo: _web,
    // Nor a server in the provider's private network, nor a load balancer (126).
    privateNetwork: _privateNetwork,
    loadBalancer: _loadBalancer,
    ...kept
  } = plan.deployment;
  const recorded = approvals.flatMap((record) =>
    record?.planHash === undefined ? [] : [approvalEntry(record)],
  );
  const destroyed: DeployPlan = {
    ...plan,
    updatedAt: at,
    approvals: [...plan.approvals, ...recorded],
    // What was billed ends now; the breakdown stays the plan's estimate (031 US4).
    cost: stopBilling(plan.cost, at),
    deployment: { ...kept, destroyedAt: at },
  };
  await writePlan(deps, deps.paths.files.plan, destroyed);
  if (opts.forgetAddress) await recordServerAddress(deps.paths, undefined);
  await rm(deps.paths.files.deploySecrets, { force: true });
  // The app's server had them in the app's folder (122), which is gone.
  await keepStoreVersion(deps.paths, undefined);
  await rm(applyMarkerFile(deps.paths), { force: true });
  // An unfinished rotation's servers and hold are gone too: nothing is left to finish or undo.
  await dropPendingRotation(deps);
  await removeLoginFiles(deps);
  await deps.state.markPhase("provision", "skipped", opts.summary);
  return destroyed;
}

/**
 * 9. "What remains": the plan environment's deploy secrets, and the GitHub environment they live
 * in, when OpsCrew could not remove them (none when it could). On another platform than GitHub
 * OpsCrew removes none: they are named with where they are.
 */
export function deploySecretsLeft(
  github: GitHubTarget,
  input: { plan: DeployPlan; removed: readonly string[] },
): string[] {
  const { elsewhere } = github;
  if (elsewhere !== undefined) {
    const { platform, repository, secrets, environment: scope } = elsewhere;
    const stay = elsewhere.shared === undefined ? "" : ` ${sharedSecretsText(elsewhere.shared)}`;
    if (secrets.length === 0) return stay === "" ? [] : [stay.trim()];
    return [
      `The deploy secrets on ${platform}${repository === undefined ? "" : ` for ${repository}`}${scope === undefined ? "" : `, in the environment ${scope}`} (${secrets.join(", ")}): OpsCrew removes nothing there. Delete them there by hand.${stay}`,
    ];
  }
  if (input.removed.length > 0 || github.skipReason === undefined) return [];
  const environment = ownSecretsEnvironment(input.plan);
  const { shared = [] } = github;
  const names = (github.left?.map(({ name }) => name) ?? deploySecretNames(input.plan))
    .filter((name) => !shared.some((one) => one.name === name))
    .sort();
  return [
    `The deploy secrets in GitHub Actions (${names.join(", ")}): OpsCrew did not remove them because ${github.skipReason}. Delete them at ${secretsPage(github)}${environment === undefined ? "" : `, and those in the GitHub environment ${environment} in the repository's Settings → Environments`}.${shared.length === 0 ? "" : ` ${sharedSecretsText(shared)}`}`,
  ];
}

/**
 * 9. "What remains": the app's container images in GitHub's container registry, a further app's
 * package `<repo>/<key>` (`ghcrImageFor`). A preview environment's are its previews' (`pr-*`),
 * which every deploy workflow's image cleanup deletes once they are 31 days old. For a repository on
 * another platform, the image its pipeline builds, in that registry, whose previews' images
 * (`mr-*` on GitLab) nothing deletes.
 */
export function containerImagesLeft(
  github: GitHubTarget,
  plan: Pick<DeployPlan, "app" | "environment" | "cicd">,
): string {
  const previews = plan.environment?.previews === undefined ? undefined : previewHostFacts(plan);
  if (github.elsewhere !== undefined) {
    if (previews !== undefined) {
      return `The previews' images (${github.elsewhere.image}:${previews.images.tags}): ${previews.images.cleanup}.`;
    }
    return `The app's container images in their registry (${github.elsewhere.image}). Delete them there if you no longer need them.`;
  }
  const image = ghcrImageFor(
    github.owner && github.repo ? `${github.owner}/${github.repo}` : "<owner>/<repo>",
    plan.app.key,
  );
  if (previews !== undefined) {
    return `The images of the previews that were still running (${image}:${previews.images.tags}): ${previews.images.cleanup}.`;
  }
  return `The app's container images in GitHub's container registry (${image}). Delete them in the package settings on GitHub if you no longer need them.`;
}

/** What "What remains" names of the app's deployment files and the command that uses them. */
export interface DeploymentFiles {
  /** The app's artefacts folder (its prod's): `opscrew`, a further app's `opscrew/apps/<key>`. */
  folder: string;
  /** `opscrew provision` with the flags of the plan's app and environment (`planWhere`). */
  provision: string;
}

/** 9. "What remains": {@link DeploymentFiles} of the app `deps.paths` belong to. */
export async function deploymentFiles(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<DeploymentFiles> {
  const { root } = deps.paths;
  return {
    folder: toPosixRelative(root, appPaths(deps.paths, deps.paths.app).artefactsDir),
    provision: `opscrew provision${(await planWhere(root, plan)).flag}`,
  };
}
