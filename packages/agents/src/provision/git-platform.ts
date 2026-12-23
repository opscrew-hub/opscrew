import { join } from "node:path";
import type { GitClient } from "@opscrew/connector-github";
import type {
  GitPlatformChangeRequest,
  GitPlatformClient,
  GitPlatformDefinition,
  GitPlatformEnvironmentCapability,
  GitPlatformRemote,
  GitPlatformSetSecretResult,
  PhaseName,
} from "@opscrew/contracts";
import {
  isActionsRun,
  OpsCrewError,
  shortAgeRecipient,
  toPosixRelative,
  writeFileAtomic,
} from "@opscrew/core";
import { gitPlatformByCicdProvider, gitPlatformWording } from "@opscrew/git-platforms";
import {
  bitbucketEnvironmentName,
  DEPLOY_SECRETS,
  deploySecretName,
  deploySecretNamesFor,
  FORGE_REGISTRY_TOKEN_SECRET,
  gitlabEnvironmentName,
  REGISTRY_USER_SECRET,
  type RenderedFile,
} from "@opscrew/iac-templates";

/**
 * The deployment environment name OpsCrew manages on the plan's non-GitHub git platform:
 * Bitbucket uses `opscrew-<env>` so OpsCrew never adopts a user-created environment; other
 * platforms use `gitlabEnvironmentName`.
 */
export function platformEnvironmentName(plan: DeployPlan): string {
  return plan.cicd.provider === "bitbucket-pipelines"
    ? bitbucketEnvironmentName(plan)
    : gitlabEnvironmentName(plan);
}

import { type DeployPlan, linuxGsmOf } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { workflowBranch } from "../environments/branches";
import { type RefreshRecoveryOptions, refreshRecoveryCopy } from "../secrets/copy";
import { keyHandoverNote } from "../secrets/store";
import { consumeApprovedArtifacts, writePlanIfChanged } from "../shared";
import {
  gitPlatformConnectorFor,
  requireGitPlatformRemote,
  requireInstanceHost,
} from "../shared/git-platform";
import { recordStoredValues } from "../values/record";
import {
  DEPLOY_SETUP_BRANCH,
  deploySetupPullRequestBody,
  type PublishResult,
  type RecoveryCopy,
} from "./publish";
import type { ProvisionPhase } from "./steps";

/** Secret name holding the recovery copy's age private key for ephemeral CI/Actions runs (041, #126 C2). */
export const RECOVERY_KEY_SECRET = "OPSCREW_RECOVERY_KEY";

/** Non-GitHub CI/CD providers that write Actions-run secrets and app values directly via API (#126 C2). */
const DIRECT_SECRET_PLATFORMS = new Set(["gitlab-ci", "forgejo-actions", "gitea-actions"]);

/** True when `provider` uses direct API secret delivery in #126 C2 (GitLab, Forgejo, Gitea — not Azure DevOps). */
export function usesDirectPlatformSecrets(provider: string): boolean {
  return DIRECT_SECRET_PLATFORMS.has(provider);
}

/**
 * Warns naming ONLY the variable (never the value) when a platform reports that a single-line
 * secret could not be masked (for example GitLab masking rules: >= 8 chars, no spaces/unsupported chars).
 */
export function warnIfUnmaskedSecret(
  reporter: PhaseDeps["reporter"],
  platformName: string,
  name: string,
  // biome-ignore lint/suspicious/noConfusingVoidType: matches GitPlatformClient.setSecret return type.
  result: void | GitPlatformSetSecretResult,
): void {
  if (result?.masked === false) {
    reporter.warn(
      `${name} was stored in ${platformName}, but it is not masked and will be visible in job logs. Remove spaces or unsupported characters, or make it at least 8 characters, to hide it.`,
    );
  }
}

/**
 * The deployment environment an earlier OpsCrew stored every GitLab environment's prefixed deploy
 * secrets in, before each environment and app had its own ({@link gitlabEnvironmentName}).
 */
const SHARED_ENVIRONMENT = "production";

/** Authenticated git platform context for provisioning on any registered platform. */
export interface GitPlatformSetup {
  platform: GitPlatformDefinition;
  remote: GitPlatformRemote;
  client: GitPlatformClient;
  defaultBranch: string;
  containerImage: string;
}

/**
 * Resolves the repository's git platform, checks that the plan's workflow is for the same Forgejo or
 * Gitea instance (`requireInstanceHost`) and its API token, reads repository metadata, and
 * computes the container image name for `plan`. Before any change it also reads what the deploy
 * needs there: deployment environments (an Azure DevOps Server without their API is refused) and,
 * where OpsCrew registers the pipeline itself (`ensurePipeline`), the environment's resources,
 * so one of OpsCrew's names it didn't create is refused now.
 */
export async function setupGitPlatform(
  deps: Pick<PhaseDeps, "paths" | "runner" | "env" | "redactor" | "fetch" | "version">,
  plan: DeployPlan,
  options: { client?: GitPlatformClient | null } = {},
): Promise<GitPlatformSetup> {
  const expected = gitPlatformByCicdProvider(plan.cicd.provider);
  const { platform, remote } = await requireGitPlatformRemote(deps);
  if (platform.id !== expected.id) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The plan targets ${expected.displayName} (${plan.cicd.provider}), but origin points to ${platform.displayName} (${remote.host}/${remote.fullPath}).`,
      { hint: expected.texts.remoteFixHint },
    );
  }
  requireInstanceHost(plan, remote);
  // Azure DevOps Server has no Microsoft-hosted agents, so its pipeline runs on the user's pool (D14).
  if (
    plan.cicd.provider === "azure-pipelines" &&
    remote.host !== platform.defaultHost &&
    plan.cicd.pool === undefined
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `origin is on an Azure DevOps Server (${remote.host}), which has no Microsoft-hosted agents, and the plan names no agent pool for its pipeline, so nothing was changed.`,
      {
        hint: "Set cicd.pool in opscrew/plan.yaml to an agent pool you already run (Linux, with Docker and an SSH client), then run `opscrew provision` again.",
      },
    );
  }
  const client =
    options.client === null
      ? undefined
      : (options.client ??
        (await gitPlatformConnectorFor(deps, platform, remote.host, remote)).client);
  if (!client) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `No ${platform.displayName} token found: set ${platform.credentials.envVars.join(" or ")}.`,
      { hint: platform.texts.tokenFixHint },
    );
  }
  const repo = await client.getRepo(remote);
  await client.environmentCapability(remote);
  if (client.ensurePipeline !== undefined) {
    await client.secretExists(remote, deploySecretName(plan, DEPLOY_SECRETS.host), {
      environment: platformEnvironmentName(plan),
    });
  }
  return {
    platform,
    remote,
    client,
    defaultBranch: repo.defaultBranch,
    containerImage: platform.containerImage(remote, plan.app.key, plan.cicd.registryHost),
  };
}

/**
 * The registry login stored beside the deploy secrets, read before any change with its token
 * registered with the redactor: Azure Pipelines pushes to the user's registry, so it needs
 * `OPSCREW_REGISTRY_USER` and `OPSCREW_REGISTRY_TOKEN` (plan D4, D19); Forgejo and Gitea take an
 * optional `OPSCREW_REGISTRY_TOKEN`; the other platforms none. A missing Azure login stops the
 * run, or only warns with `planOnly` (a run that changes nothing).
 */
export function registryLoginSecrets(
  deps: Pick<PhaseDeps, "env" | "redactor" | "reporter">,
  plan: Pick<DeployPlan, "cicd" | "gameServer">,
  options: { planOnly?: boolean } = {},
): Record<string, string> {
  if (linuxGsmOf(plan) !== undefined) return {};
  const { provider, registry } = plan.cicd;
  const forge = provider === "forgejo-actions" || provider === "gitea-actions";
  const externalBitbucketRegistry =
    provider === "bitbucket-pipelines" && registry !== "bitbucket-packages";
  if (!forge && provider !== "azure-pipelines" && !externalBitbucketRegistry) return {};
  const token = deps.env[FORGE_REGISTRY_TOKEN_SECRET]?.trim();
  if (token) deps.redactor.addLiteral(token, FORGE_REGISTRY_TOKEN_SECRET);
  if (forge) return token ? { [FORGE_REGISTRY_TOKEN_SECRET]: token } : {};
  const user = deps.env[REGISTRY_USER_SECRET]?.trim();
  const missing = [
    ...(user ? [] : [REGISTRY_USER_SECRET]),
    ...(token ? [] : [FORGE_REGISTRY_TOKEN_SECRET]),
  ];
  if (!user || !token) {
    const unset = `${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not set`;
    const set = `Set ${REGISTRY_USER_SECRET} to the registry's user name and ${FORGE_REGISTRY_TOKEN_SECRET} to a token that can push and pull the app's image (one limited to that repository where the registry allows it)`;
    const platformLabel =
      provider === "bitbucket-pipelines" ? "Bitbucket Pipelines" : "Azure Pipelines";
    const pushes = `${platformLabel} pushes the image to your registry ${plan.cicd.registryHost}`;
    if (options.planOnly === true) {
      deps.reporter.warn(
        `${pushes}, but ${unset}. ${set} before \`opscrew provision\` stores the deploy secrets.`,
      );
      return {};
    }
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `${pushes}, but ${unset}, so nothing was changed.`,
      {
        hint: `${set}, then run \`opscrew provision\` again.`,
      },
    );
  }
  return { [REGISTRY_USER_SECRET]: user, [FORGE_REGISTRY_TOKEN_SECRET]: token };
}

/**
 * Gates secret upload behind a `github-secrets` approval listing only secret names (Constitution I),
 * then turns off pipeline variables, ensures the deployment environment (when supported) and the
 * pipeline (where pushing its file isn't enough), and stores each deploy secret on the git
 * platform, in that order (spec 059 FR-5919). Throws `APPROVAL_REFUSED` without mutating the
 * platform when declined; a refusal of any step before the secrets stores none.
 */
export async function setPlatformDeploySecrets(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "paths" | "reporter">,
  setup: Pick<GitPlatformSetup, "platform" | "remote" | "client">,
  plan: DeployPlan,
  input: {
    secrets: Readonly<Record<string, string>>;
    variableNames?: readonly string[];
    environment?: string;
    branch?: string;
    protected?: boolean;
    phase?: Extract<PhaseName, "provision" | "dns" | "retarget">;
    about?: string;
  },
): Promise<{ capability: GitPlatformEnvironmentCapability; created: string[]; updated: string[] }> {
  const allowed = new Set(deploySecretNamesFor(plan));
  const placed = new Map<string, string>();
  for (const [rawName, value] of Object.entries(input.secrets)) {
    if (!allowed.has(rawName)) continue;
    placed.set(deploySecretName(plan, rawName), value);
  }
  const names = [...placed.keys()].sort();
  const capability = await setup.client.environmentCapability(setup.remote, {
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
  });
  const envScope = capability.available ? input.environment : undefined;
  // Where pushing the file runs nothing (Azure DevOps): the pipeline and what only it may use.
  const pipeline =
    setup.client.ensurePipeline === undefined
      ? undefined
      : {
          workflowFile: plan.cicd.workflowPath,
          environment: envScope ?? gitlabEnvironmentName(plan),
          branch: plan.cicd.branch,
        };
  // Before each environment and app had its own (#126), an earlier OpsCrew stored prefixed
  // secrets in GitLab's shared `production` environment: those copies go once the approval below
  // lists them. Strictly limited to GitLab CI so no other platform's `production` environment is touched.
  const leftovers: string[] = [];
  if (
    plan.cicd.provider === "gitlab-ci" &&
    envScope !== undefined &&
    envScope !== SHARED_ENVIRONMENT &&
    pipeline === undefined
  ) {
    for (const name of names) {
      const there = await setup.client.secretExists(setup.remote, name, {
        environment: SHARED_ENVIRONMENT,
      });
      if (there) leftovers.push(name);
    }
  }
  const variableNames = input.variableNames ?? [];
  const wording = gitPlatformWording(setup.platform);
  const pipelineAccess = wording.pipelineAccess;
  const secretsNotice = wording.secretsNotice?.({
    environment: envScope ?? platformEnvironmentName(plan),
    branch: plan.cicd.branch,
  });
  const registryUser = deploySecretName(plan, REGISTRY_USER_SECRET);
  const approval = await deps.approvals.request({
    kind: "github-secrets",
    title: `Store ${names.length} deploy secrets in ${setup.platform.displayName} ${setup.platform.texts.pipelineNoun} for ${setup.remote.fullPath}`,
    details: [
      `Secrets${envScope ? ` in environment ${envScope}` : ""} (names only; values are never shown):`,
      ...names.map((name) => `  ${name}`),
      input.about ??
        `The app environment contains: ${variableNames.length > 0 ? variableNames.join(", ") : "no variables"}.`,
      ...(placed.has(registryUser)
        ? [
            `The pipeline pushes the image to your registry ${plan.cicd.registry} (${plan.cicd.registryHost}), logging in with ${registryUser} and ${deploySecretName(plan, FORGE_REGISTRY_TOKEN_SECRET)}.`,
          ]
        : []),
      ...(secretsNotice === undefined ? [] : [secretsNotice]),
      ...(pipeline === undefined || pipelineAccess === undefined
        ? []
        : [pipelineAccess({ remote: setup.remote, ...pipeline })]),
      ...(setup.client.restrictPipelineVariables === undefined
        ? []
        : [
            `Turns off pipeline variables in the project holding ${setup.remote.fullPath}: no one can set a variable when starting a pipeline. This applies to every pipeline in that project, your own included. OpsCrew's pipelines take inputs instead, since a pipeline variable would override the deploy's own values.`,
          ]),
      ...(leftovers.length === 0
        ? []
        : [
            `Removes the copies an earlier OpsCrew stored in the environment ${SHARED_ENVIRONMENT}:`,
            ...leftovers.map((name) => `  ${name}`),
          ]),
    ].join("\n"),
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The deploy secrets were not stored, so ${setup.platform.displayName} cannot deploy yet. The server is running.`,
      { hint: "Run `opscrew provision` again when you are ready; it continues from here." },
    );
  }
  // First: no secret is stored on a project that still lets pipeline variables override them.
  if (setup.client.restrictPipelineVariables !== undefined) {
    await setup.client.restrictPipelineVariables(setup.remote);
  }
  // Then the environment; where OpsCrew registers the pipeline, ensurePipeline creates it too,
  // and lets only the pipeline, from the branch, use it and the secrets.
  if (pipeline !== undefined) {
    await setup.client.ensurePipeline?.(setup.remote, pipeline);
  } else if (envScope !== undefined) {
    await setup.client.ensureEnvironment(setup.remote, envScope);
  }
  const created: string[] = [];
  const updated: string[] = [];
  const branchProtected = capability.branchProtected;
  const protect =
    input.protected === true &&
    (branchProtected !== undefined
      ? branchProtected
      : envScope !== undefined && capability.protectedAvailable);
  for (const name of names) {
    const value = placed.get(name) as string;
    const exists = await setup.client.secretExists(setup.remote, name, {
      ...(envScope !== undefined ? { environment: envScope } : {}),
    });
    const setResult = await setup.client.setSecret(setup.remote, name, value, {
      ...(envScope !== undefined ? { environment: envScope } : {}),
      ...(branchProtected !== undefined || protect ? { protected: protect } : {}),
    });
    warnIfUnmaskedSecret(deps.reporter, setup.platform.displayName, name, setResult);
    if (exists) updated.push(name);
    else created.push(name);
  }
  if (input.protected === true && branchProtected === false) {
    const branchLabel = input.branch ?? plan.cicd.branch;
    deps.reporter.info(
      `Branch ${branchLabel} is not protected on ${setup.platform.displayName}, so deploy variables were stored unprotected so pipelines on that branch can read them.`,
    );
  }
  for (const name of leftovers) {
    await setup.client.deleteSecret(setup.remote, name, { environment: SHARED_ENVIRONMENT });
  }
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: `store ${setup.platform.displayName} ${setup.platform.texts.pipelineNoun} secrets`,
    ...(input.phase !== undefined ? { phase: input.phase } : {}),
    target: setup.remote.fullPath,
    decision: "approved",
    detail: `${created.length} created, ${updated.length} updated${envScope ? ` in ${envScope}` : ""}${leftovers.length > 0 ? `, ${leftovers.length} removed from ${SHARED_ENVIRONMENT}` : ""}${setup.client.restrictPipelineVariables === undefined ? "" : ", pipeline variables turned off"}${pipeline === undefined ? "" : `, pipeline ${pipeline.workflowFile} registered for ${pipeline.branch}`}`,
  });
  await writeFileAtomic(
    deps.paths.files.deploySecrets,
    `${JSON.stringify({
      host: input.secrets[DEPLOY_SECRETS.host],
      repo: setup.remote.fullPath,
      names,
      ...(envScope !== undefined ? { environment: envScope } : {}),
    })}\n`,
  );
  const appEnv = placed.get(deploySecretName(plan, DEPLOY_SECRETS.appEnv));
  if (appEnv !== undefined) {
    const buildEnv = placed.get(deploySecretName(plan, DEPLOY_SECRETS.buildEnv));
    const buildSecrets = placed.get(deploySecretName(plan, DEPLOY_SECRETS.buildSecrets));
    await recordStoredValues(deps, plan, {
      appEnv,
      ...(buildEnv !== undefined ? { buildEnv } : {}),
      ...(buildSecrets !== undefined ? { buildSecrets } : {}),
    });
  }
  deps.reporter.success(
    `Stored ${names.length} deploy secrets in ${setup.platform.displayName}${envScope ? ` (${envScope})` : ""}.`,
  );
  if (leftovers.length > 0) {
    deps.reporter.success(
      `Removed ${leftovers.length} earlier ${leftovers.length === 1 ? "copy" : "copies"} of them from the environment ${SHARED_ENVIRONMENT}.`,
    );
  }
  return { capability, created, updated };
}

/**
 * Gates opening or updating a change request (pull/merge request) behind a `pull-request` approval
 * (Constitution I). Returns `approved: false` without mutating the platform when declined.
 */
export async function publishPlatformChangeRequest(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "reporter">,
  setup: Pick<GitPlatformSetup, "platform" | "remote" | "client">,
  input: {
    head: string;
    base: string;
    title: string;
    body: string;
    phase?: PhaseName;
  },
): Promise<{
  changeRequest?: GitPlatformChangeRequest;
  created: boolean;
  approved: boolean;
}> {
  const existing = await setup.client.findOpenChangeRequest(setup.remote, input.head, input.base);
  const noun = setup.platform.texts.changeRequestNoun;
  const approval = await deps.approvals.request({
    kind: "pull-request",
    title: existing
      ? `Update the open ${noun} ${existing.url} to "${input.title}"`
      : `Open the ${noun} "${input.title}" into ${input.base}`,
    details: input.body,
  });
  if (!approval.approved) {
    deps.reporter.warn(
      existing
        ? `Pushed to the open ${noun} ${existing.url}; its title and body stay as they were.`
        : `No ${noun} opened. Open one from ${input.head} into ${input.base} when you are ready.`,
    );
    return {
      ...(existing !== undefined ? { changeRequest: existing } : {}),
      created: false,
      approved: false,
    };
  }
  const changeRequest = existing
    ? await setup.client.updateChangeRequest(setup.remote, existing.number, {
        title: input.title,
        body: input.body,
      })
    : await setup.client.createChangeRequest(setup.remote, input);
  await deps.audit.append({
    kind: "git",
    actor: "opscrew",
    action: existing ? "pull-request-update" : "pull-request",
    ...(input.phase !== undefined ? { phase: input.phase } : {}),
    target: changeRequest.url,
    decision: "approved",
    detail: `#${changeRequest.number}`,
  });
  deps.reporter.success(
    existing ? `Updated ${noun} ${changeRequest.url}` : `Opened ${changeRequest.url}`,
  );
  return { changeRequest, created: existing === undefined, approved: true };
}

/**
 * Stores a newly generated recovery age key (`OPSCREW_RECOVERY_KEY`) directly through the git
 * platform's API during Actions-style runs on non-GitHub hosts (#126 C2) instead of sealing it to
 * GitHub's Actions public key in `report.json`:
 * - GitLab: masked, hidden, raw project CI/CD variable (after turning off pipeline variables),
 *   protected only when the repository's default branch is protected;
 * - Forgejo / Gitea: repository Actions secret via `PUT .../actions/secrets/OPSCREW_RECOVERY_KEY`.
 *
 * Gated behind a `github-secrets` approval listing only the secret name (Constitution I). Never
 * logs, audits, or prints the key value (Constitution IV).
 */
export async function storePlatformRecoveryKey(
  deps: Pick<PhaseDeps, "approvals" | "audit" | "redactor" | "reporter">,
  setup: Pick<GitPlatformSetup, "platform" | "remote" | "client"> & { defaultBranch?: string },
  identity: string,
  phase?: PhaseName,
): Promise<void> {
  deps.redactor.addLiteral(identity, "age-identity");
  const defaultBranch =
    setup.defaultBranch ?? (await setup.client.getRepo(setup.remote)).defaultBranch;
  const capability = await setup.client.environmentCapability(setup.remote, {
    branch: defaultBranch,
  });
  const branchProtected = capability.branchProtected;
  const protect = branchProtected === true;
  const protectionText = protect
    ? "protected"
    : `unprotected (default branch ${defaultBranch} is not protected)`;
  const approval = await deps.approvals.request({
    kind: "github-secrets",
    title: `Store ${RECOVERY_KEY_SECRET} in ${setup.platform.displayName} ${setup.platform.texts.pipelineNoun} for ${setup.remote.fullPath}`,
    details: [
      `Secret (name only; value is never shown):`,
      `  ${RECOVERY_KEY_SECRET}`,
      "Holds the age private key that opens this repository's encrypted recovery copy on ephemeral CI runners.",
      ...(setup.client.restrictPipelineVariables === undefined
        ? []
        : [
            `Turns off pipeline variables in the project holding ${setup.remote.fullPath} before storing ${RECOVERY_KEY_SECRET} as a masked, hidden, ${protectionText}, raw CI/CD variable.`,
          ]),
    ].join("\n"),
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `${RECOVERY_KEY_SECRET} was not stored in ${setup.platform.displayName}, so the recovery copy was not written.`,
      { hint: "Run the command again when you are ready." },
    );
  }
  if (setup.client.restrictPipelineVariables !== undefined) {
    await setup.client.restrictPipelineVariables(setup.remote);
  }
  const setResult = await setup.client.setSecret(
    setup.remote,
    RECOVERY_KEY_SECRET,
    identity,
    branchProtected !== undefined ? { protected: protect } : undefined,
  );
  warnIfUnmaskedSecret(deps.reporter, setup.platform.displayName, RECOVERY_KEY_SECRET, setResult);
  if (branchProtected === false) {
    deps.reporter.info(
      `Default branch ${defaultBranch} is not protected on ${setup.platform.displayName}, so ${RECOVERY_KEY_SECRET} was stored unprotected.`,
    );
  }
  await deps.audit.append({
    kind: "secret-set",
    actor: "opscrew",
    action: "set",
    ...(phase !== undefined ? { phase } : {}),
    target: setup.remote.fullPath,
    decision: "approved",
    detail: RECOVERY_KEY_SECRET,
  });
  deps.reporter.success(`Stored ${RECOVERY_KEY_SECRET} in ${setup.platform.displayName}.`);
}

async function platformRecoveryCopyFiles(
  deps: PhaseDeps,
  setup: Pick<GitPlatformSetup, "platform" | "remote" | "client" | "defaultBranch">,
  plan: DeployPlan,
  phase: PhaseName,
  recovery: Pick<RefreshRecoveryOptions, "recipient" | "keyOut" | "sealFirstKey" | "backup"> = {},
): Promise<RenderedFile[]> {
  const actionsRun =
    (isActionsRun(deps.env) || deps.sealedSecrets !== undefined) &&
    usesDirectPlatformSecrets(plan.cicd.provider);
  const resolved: RefreshRecoveryOptions = {
    repositoryPrivate: async () => (await setup.client.getRepo(setup.remote)).private,
    ...recovery,
    // On GitLab, Forgejo, and Gitea, Actions-style runs write OPSCREW_RECOVERY_KEY directly via
    // the host's API instead of sealing it into GitHub's report.json secrets[] (#126 C2).
    ...(actionsRun && recovery.recipient === undefined && recovery.keyOut === undefined
      ? {
          sealFirstKey: async (identity) => {
            await storePlatformRecoveryKey(deps, setup, identity, phase);
          },
        }
      : {}),
  };
  const result = await refreshRecoveryCopy(deps, plan, resolved);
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
  return result.changed ? result.repositoryFiles : [];
}

/**
 * Writes `opscrew/plan.yaml` (and the encrypted recovery copy when changed on GitLab/Forgejo/Gitea),
 * commits generated deployment files on the deploy branch, requests a `git-push` approval before
 * pushing, and opens/updates the platform's change request (merge request on GitLab) behind a
 * `pull-request` approval.
 */
export async function publishPlatformDeployment(
  deps: PhaseDeps,
  input: {
    git: GitClient;
    setup: GitPlatformSetup;
    plan: DeployPlan;
    files: readonly string[];
    push: boolean;
    secretsStored: boolean;
    phase: ProvisionPhase;
    recovery?: Pick<RefreshRecoveryOptions, "recipient" | "keyOut" | "sealFirstKey" | "backup">;
    recoveryCopy?: RecoveryCopy;
  },
): Promise<{ plan: DeployPlan; published: PublishResult }> {
  const { git, setup, plan } = input;
  await writePlanIfChanged(deps, plan);
  const recoveryFiles = usesDirectPlatformSecrets(plan.cicd.provider)
    ? (input.recoveryCopy?.files ??
      (await platformRecoveryCopyFiles(deps, setup, plan, input.phase, input.recovery)))
    : [];
  for (const file of recoveryFiles) {
    await writeFileAtomic(join(deps.paths.root, file.path), file.content);
  }
  const paths = [
    ...new Set([
      ...input.files,
      toPosixRelative(deps.paths.root, deps.paths.files.plan),
      ...recoveryFiles.map((file) => file.path),
    ]),
  ];
  const base = workflowBranch(plan, setup.defaultBranch);
  const branch =
    plan.app.key === undefined ? DEPLOY_SETUP_BRANCH : `${DEPLOY_SETUP_BRANCH}-${plan.app.key}`;
  const current = await git.currentBranch();
  await git.add(paths);
  const staged = await git.hasStagedChanges(paths);
  if (!staged) {
    return {
      plan,
      published: { branch: current, base, published: false, pushed: false },
    };
  }
  if (current !== branch) {
    if (await git.branchExists(branch)) await git.checkout(branch);
    else await git.createBranch(branch);
  }
  const commitMessage = `chore(opscrew): deployment infrastructure for ${plan.app.name}\n\nGenerated by OpsCrew ${deps.version}.`;
  const commit = await git.commit(commitMessage, paths);
  const recorded = await consumeApprovedArtifacts(deps.approvals, deps.paths.root, paths);
  if (recorded.length === 0) {
    await deps.audit.append({
      kind: "git",
      actor: "opscrew",
      action: "commit",
      phase: input.phase,
      target: branch,
      detail: commit,
    });
  } else {
    for (const group of recorded) {
      await deps.audit.append({
        kind: "git",
        actor: "opscrew",
        action: "commit",
        phase: input.phase,
        target: branch,
        detail: commit,
        artifacts: group.artifacts,
        approvalId: group.approvalId,
      });
    }
  }
  const result: PublishResult = {
    branch,
    base,
    commit,
    published: true,
    pushed: false,
  };
  if (!input.push) return { plan, published: result };

  const pushApproval = await deps.approvals.request({
    kind: "git-push",
    title: `Push branch ${branch} to ${setup.remote.fullPath}`,
    details: `Files:\n${paths.map((p) => `  ${p}`).join("\n")}`,
  });
  if (!pushApproval.approved) {
    deps.reporter.warn(
      `Not pushed. The commit stays on the local branch ${branch}; push it yourself and open a ${setup.platform.texts.changeRequestNoun} into ${base}.`,
    );
    return { plan, published: result };
  }
  await git.push(branch, { setUpstream: true });
  result.pushed = true;
  await deps.audit.append({
    kind: "git",
    actor: "opscrew",
    action: "push",
    phase: input.phase,
    target: `${setup.remote.fullPath}:${branch}`,
    decision: "approved",
  });

  const title = `Add OpsCrew deployment setup for ${plan.app.name}`;
  const body = deploySetupPullRequestBody(plan, deps.version, {
    secretsStored: input.secretsStored,
  });
  const cr = await publishPlatformChangeRequest(deps, setup, {
    head: branch,
    base,
    title,
    body,
    phase: input.phase,
  });
  if (cr.changeRequest !== undefined) {
    result.prUrl = cr.changeRequest.url;
  }
  return { plan, published: result };
}
