/**
 * `opscrew provision` for an app in the user's Kubernetes cluster (feature 111, ADR 0046): the
 * tunnel or record at Cloudflare, the namespace's resources, then what makes the repository deploy
 * there: the pipeline, the secrets it reads and the pull request. The pipeline builds every image,
 * the first one too.
 */
import { join } from "node:path";
import type { GitClient } from "@opscrew/connector-github";
import {
  assertNamespaceRbac,
  assertNoGitOps,
  assertOwnResources,
  checkNamespaceRbac,
  requiredRbacRules,
  type SeenSecrets,
} from "@opscrew/connector-kubernetes";
import { OpsCrewError, readTextIfExists, writeFileAtomic } from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import {
  k8sAppSecretName,
  k8sDatabaseName,
  k8sOffsiteSecretName,
  k8sRegistrySecretName,
  k8sReleaseSecretName,
  k8sTunnelSecretName,
  kubernetesCloudflare,
  kubernetesTarget,
  requireKubernetesSupport,
} from "@opscrew/iac-templates";
import {
  backupsBucketOf,
  type DeployPlan,
  kubernetesDatabases,
  onGitHub,
  type Requirements,
} from "@opscrew/plan-schema";
import { deploySetupCheck, provisionCheck, resumeCheck } from "../check/provision";
import type { UptimeStep } from "../check/uptime";
import type { PhaseDeps } from "../context";
import { renderKubernetesBootstrapFile } from "../design/kubernetes";
import { commandFlags } from "../environments/choice";
import { assertNoLeftRotation } from "../rotate/kubernetes-left";
import { readPendingRotation, unfinishedRotation } from "../rotate/values-pending";
import { approvalEntry, type PlanApproval } from "../shared";
import { approveAndWriteRenderedFiles, requireDashboardPart } from "../shared/files";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import { warnUnavailableServerAgent } from "./agent-source";
import { type GitHubSetup, setupCloudflare, setupGitHub } from "./credentials";
import { deploySetupDependabot } from "./dependabot";
import {
  checkOwnRunner,
  type GitPlatformSetup,
  platformRecoveryCopyFiles,
  prepareFirstRecoveryKey,
  publishPlatformDeployment,
  removeGitHubWorkflow,
  setPlatformDeploySecrets,
  setupGitPlatform,
} from "./git-platform";
import { appSetUp, onlyPlans, requireNewestValues } from "./known-values";
import { type KubernetesOutcome, provisionKubernetes } from "./kubernetes";
import {
  type ResolvedK8sClient,
  readKubernetesRecord,
  resolveK8sClient,
  writeKubernetesRecord,
} from "./kubernetes-client";
import {
  addressHint,
  applyClusterCloudflare,
  type ClusterCloudflare,
  givenIngressAddress,
  ingressAddress,
  recordsToAdd,
  requireOwnRoot,
} from "./kubernetes-dns";
import { type WorkflowLogin, workflowLogin } from "./kubernetes-login";
import { dockerfileUid, renderAppManifests } from "./kubernetes-manifests";
import { type ClusterOffsite, clusterOffsite } from "./kubernetes-offsite";
import { pullSecret } from "./kubernetes-registry";
import { requireClusterValues } from "./kubernetes-values";
import { follows } from "./plan-steps";
import { platformSecretsScope } from "./platform-environment";
import { workflowPushPaths } from "./push-paths";
import { deploymentFiles, deploymentRenderContext } from "./render";
import {
  buildAppEnvironment,
  placeDeploySecrets,
  portainerDeploySecrets,
  setDeploySecrets,
} from "./secrets";
import {
  deployBranchFor,
  deploymentRecord,
  deploySecretsStep,
  mergeDeploysNote,
  publicOutputs,
  publishDeployment,
  reportPausedMerge,
  withLearnedZone,
} from "./steps";
import { offsitePreflight, requireR2Cloudflare } from "./storage";
import type { LaterPlan, ProvisionOptions, ProvisionResult } from "./types";

/** What the deploy secrets' record names instead of a server's address. */
export const KUBERNETES_SECRETS_RECORD = "kubernetes";

/** What `opscrew provision` hands a cluster's flow once its repository checks passed. */
export interface KubernetesProvisionInput {
  plan: DeployPlan;
  requirements: Requirements | undefined;
  git: GitClient;
  /** The Cloudflare uptime Worker's step, planned before anything changes. */
  uptime: UptimeStep | undefined;
}

/** Where the repository is: GitHub, or another host through its own API. */
type Repository =
  | { github: GitHubSetup; platform?: undefined }
  | { github?: undefined; platform: GitPlatformSetup };

const coordinates = ({ github, platform }: Repository) =>
  github ?? { owner: platform.remote.owner, repo: platform.remote.repo };

/**
 * Provisions an app in the user's cluster, in this order:
 *
 * 1. The checks, before any change: the Git host, the app's Dockerfile and user, the repository's,
 *    Cloudflare's and the cluster's access, the pipeline's own login to the namespace, the login
 *    the pods pull the image with, and that this computer has the app's values.
 * 2. With a Cloudflare Tunnel, the tunnel (`iac-apply`): its connector needs the token.
 * 3. With copies of the databases' snapshots, the bucket they go to when OpsCrew plans it (`iac-apply`).
 * 4. The namespace's resources (`k8s-apply`). Before the app's first image exists its pods wait.
 * 5. With the domain's record at the Ingress controller, that record (`iac-apply`), once the
 *    controller gave the app an address. With another DNS provider, the record to add.
 * 6. The pipeline and the committed manifests, the secrets the pipeline reads (each named in the
 *    approval), the scheduled check's, and the pull request that deploys the app when it is merged.
 *
 * With `--plan-only` it shows and saves each plan it can make, and changes nothing.
 */
export async function provisionKubernetesApp(
  deps: PhaseDeps,
  given: ProvisionOptions,
  input: KubernetesProvisionInput,
): Promise<ProvisionResult> {
  const { git, requirements } = input;
  let options = given;
  const services = options.services ?? {};
  const planOnly = options.planOnly === true;
  const stores = options.secrets !== false;
  const { root, environment: envName, app } = deps.paths;
  const flags = await commandFlags(root, envName, app);
  const command = `opscrew provision${flags}`;
  let plan = input.plan;
  const { namespace } = kubernetesTarget(plan);

  // 1. The checks, before any change.
  const replacing =
    "and provision would give the app values the rotation is replacing. Nothing was changed.";
  const rotation = await readPendingRotation(deps);
  if (rotation !== undefined) throw unfinishedRotation(rotation, envName, flags, replacing);
  requireKubernetesSupport(plan);
  await requireOwnRoot(deps, plan);
  await dockerfileUid(deps, plan);
  givenIngressAddress(deps);
  await warnUnavailableServerAgent(deps, plan, git, services);
  deps.reporter.step(
    `Checking your cluster, ${gitPlatformByCicdProvider(plan.cicd.provider).displayName}${kubernetesCloudflare(plan) === undefined ? "" : " and Cloudflare"} access`,
  );
  const repository = await repositoryOf(deps, plan, options, git);
  const { github, platform } = repository;
  const cloudflare =
    kubernetesCloudflare(plan) === undefined && backupsBucketOf(plan)?.provider !== "r2"
      ? undefined
      : await setupCloudflare(deps, plan, services);
  ({ plan } = withLearnedZone(deps, plan, cloudflare, command));
  requireR2Cloudflare(plan, cloudflare);
  const resolved = await resolveK8sClient(deps, plan, services.kubernetes);
  await checkNamespace(deps, plan, options, resolved, command);
  await assertNoLeftRotation(resolved.client, plan, envName, flags, replacing);
  const seen = await requireAppValues(deps, plan, options, { repository, resolved, command });
  const asked = await offsitePreflight(deps, plan, services, {
    command,
    planOnly,
    recovery: options.recovery,
    ...(options.rotateStorageKey === true ? { rotate: true } : {}),
  });
  if (asked.recovery !== undefined) options = { ...options, recovery: asked.recovery };
  const login = stores ? await pipelineLogin(deps, plan, options, resolved) : undefined;
  const pull = await pullSecret(deps, plan, {
    client: resolved.client,
    options: {
      ...(options.publicImage !== undefined && { publicImage: options.publicImage }),
    },
  });
  if (github !== undefined) {
    ({ plan } = await placeDeploySecrets(deps, github, plan, {
      command,
      phase: "provision",
      planOnly,
    }));
  }
  const push = options.push !== false;
  const branch =
    github === undefined
      ? undefined
      : await deployBranchFor(deps, {
          git,
          github,
          plan,
          phase: "provision",
          commits: !planOnly,
          push,
        });
  const firstKey =
    platform === undefined
      ? undefined
      : await prepareFirstRecoveryKey(deps, {
          git,
          setup: platform,
          plan,
          push,
          recovery: options.recovery,
          planOnly,
          phase: "provision",
        });

  const later: LaterPlan[] = [];
  const edge = {
    plan,
    requirements,
    repository: coordinates(repository),
    command,
  };
  // 2. The tunnel, whose token the connector in the namespace needs.
  let dns: ClusterCloudflare | undefined;
  if (cloudflare !== undefined && kubernetesCloudflare(plan) === "tunnel") {
    dns = await applyClusterCloudflare(deps, options, { ...edge, cloudflare });
    if (dns.tunnelToken === undefined) {
      if (!planOnly) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          "The Cloudflare Tunnel's token isn't in the infrastructure's state, so its connector can't run in your cluster. Nothing in the cluster was changed.",
          { hint: `Run \`${command}\` again.` },
        );
      }
      follows(deps, later, {
        plan: "the plan for your cluster",
        why: "The plan for your cluster needs the tunnel's token, so it comes once the tunnel exists: run the command without --plan-only.",
      });
      return { applied: false, outputs: {}, ...planHashOf(dns), later };
    }
  }

  // 3. The bucket the databases' snapshots go to, and the Secret with its login.
  const offsite = await clusterOffsite(deps, options, {
    ...edge,
    cloudflare,
    asked,
    makeCopy:
      github ??
      (async () => ({
        files: await platformRecoveryCopyFiles(
          deps,
          {
            git,
            setup: platform,
            plan,
            push,
            phase: "provision",
            ...(firstKey?.store === undefined ? {} : { firstKey: firstKey.store }),
          },
          options.recovery,
        ),
      })),
  });
  const bucketHash =
    offsite?.backupsPlanHash === undefined ? {} : { backupsPlanHash: offsite.backupsPlanHash };
  if (planOnly && offsite?.waits !== undefined) {
    follows(deps, later, {
      plan: "the plan for your cluster",
      why: `The plan for your cluster needs ${offsite.waits}: run the command without --plan-only.`,
    });
    return { applied: false, outputs: {}, ...planHashOf(dns), ...bucketHash, later };
  }

  // 4. The namespace's resources.
  const cluster = await provisionKubernetes(deps, plan, options, {
    resolved,
    seen,
    pull,
    command,
    ...(offsite !== undefined && { offsite: offsite.values }),
    ...(dns?.tunnelToken !== undefined && { tunnelToken: dns.tunnelToken }),
  });

  // 5. The domain's record, at the address the Ingress controller gave the app.
  if (cloudflare !== undefined && kubernetesCloudflare(plan) === "record") {
    const found = await ingressAddress(
      deps,
      resolved.client,
      plan,
      planOnly ? undefined : (services.kubernetes?.wait ?? true),
    );
    if (found.address !== undefined) {
      dns = await applyClusterCloudflare(deps, options, {
        ...edge,
        cloudflare,
        address: found.address,
      });
      if (!planOnly) await recordAddress(deps, found.address);
    } else {
      const waits = `${plan.dns.domain}'s record at Cloudflare waits: ${found.reason}.`;
      if (planOnly) {
        follows(deps, later, { plan: "the plan for the domain's DNS record", why: waits });
      } else {
        deps.reporter.warn(`${waits} ${addressHint(command)}`);
      }
    }
  } else {
    const found = await ingressAddress(deps, resolved.client, plan).catch(() => undefined);
    const records = recordsToAdd(plan, found?.address);
    if (records !== undefined) {
      deps.reporter.info(
        [
          `Add ${records.length === 1 ? "this record" : "these records"} at your DNS provider, which OpsCrew doesn't manage:`,
          ...records,
        ].join("\n"),
      );
    }
  }
  if (planOnly) {
    deps.reporter.info(
      `Without --plan-only, OpsCrew then stores the pipeline's secrets and opens the ${changeNoun(plan)} with ${plan.cicd.workflowPath}, each after its own approval.`,
    );
    return {
      ...cluster.result,
      ...planHashOf(dns),
      ...bucketHash,
      ...(later.length > 0 && { later }),
    };
  }

  // 6. The pipeline, its secrets and the pull request.
  const approvals = [
    ...(dns?.result.approval === undefined ? [] : [approvalEntry(dns.result.approval)]),
    ...(cluster.approval === undefined ? [] : [cluster.approval]),
  ];
  plan = recorded(deps, plan, { dns, cluster, approvals });
  return {
    ...cluster.result,
    ...planHashOf(dns),
    ...bucketHash,
    applied: cluster.result.applied || dns?.result.applied === true,
    outputs: { ...publicOutputs(dns?.result.outputs ?? {}), ...cluster.result.outputs },
    ...(await publishPipeline(deps, options, {
      ...input,
      plan,
      repository,
      command,
      namespace,
      cluster,
      dns,
      cloudflare,
      login,
      branch,
      firstKey: firstKey?.store,
      offsite,
    })),
  };
}

/** The repository on its host, reached with the user's token. */
async function repositoryOf(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions,
  git: GitClient,
): Promise<Repository> {
  const services = options.services ?? {};
  if (onGitHub(plan.cicd)) return { github: await setupGitHub(deps, git, services) };
  const platform = await setupGitPlatform(deps, plan, {
    ...(services.gitPlatform !== undefined ? { client: services.gitPlatform } : {}),
    mayRefuse: onlyPlans(options),
  });
  await requireDashboardPart(deps.paths.root, plan);
  await checkOwnRunner(deps, platform, plan);
  return { platform };
}

/**
 * Stops before any change when this computer lacks values the app already has, in the cluster or
 * in the build's secrets on GitHub: new or older ones would take their place (#580). Returns what it
 * saw in the cluster.
 */
async function requireAppValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions,
  input: { repository: Repository; resolved: ResolvedK8sClient; command: string },
): Promise<SeenSecrets> {
  const { repository, resolved, command } = input;
  const mayRefuse = onlyPlans(options);
  const look = { again: command, planOnly: options.planOnly, mayRefuse };
  const seen = await requireClusterValues(deps, plan, resolved.client, look);
  const { github } = repository;
  if (github === undefined || options.secrets === false) return seen;
  await requireNewestValues(deps, plan, github, {
    ...look,
    there: () => appSetUp(plan, { github, mayRefuse }),
  });
  return seen;
}

/**
 * What the cluster's plan checks as well, before anything at Cloudflare or on the Git host changes:
 * the login's access to the namespace, no GitOps controller there, and no resource of someone
 * else's under a name the app needs.
 */
async function checkNamespace(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions,
  { client }: ResolvedK8sClient,
  command: string,
): Promise<void> {
  const { namespace, hpa } = kubernetesTarget(plan);
  const databases = kubernetesDatabases(plan).length > 0;
  const bootstrap = renderKubernetesBootstrapFile(plan);
  try {
    await assertNamespaceRbac(
      client,
      namespace,
      requiredRbacRules({ includeMetrics: hpa !== undefined, databases }),
      { bootstrapFile: bootstrap.path },
    );
  } catch (error) {
    const withoutDatabases = requiredRbacRules({ includeMetrics: hpa !== undefined });
    const rest = databases && (await checkNamespaceRbac(client, namespace, withoutDatabases));
    if (rest === false || !rest.ok) throw error;
    // Only the database's rights are missing. The error names this file, which may be older.
    const file = join(deps.paths.root, bootstrap.path);
    if ((await readTextIfExists(file)) === bootstrap.content) throw error;
    if (options.planOnly === true) {
      const { code, message, hint } = error as OpsCrewError;
      throw new OpsCrewError(code, message, {
        hint: `${bootstrap.path} here is from before the plan had a database. Run \`${command}\` without --plan-only: it stops here too, and writes the new one. ${hint}`,
        cause: error,
      });
    }
    await writeFileAtomic(file, bootstrap.content, { mode: 0o644 });
    throw error;
  }
  await assertNoGitOps(client, namespace);
  const { bundle } = await renderAppManifests(deps, plan, {
    client,
    services: options.services?.kubernetes,
    image: options.image,
    user: "dockerfile",
  });
  const secrets = [
    k8sAppSecretName(plan),
    k8sRegistrySecretName(plan),
    ...(kubernetesTarget(plan).tunnel === undefined ? [] : [k8sTunnelSecretName(plan)]),
    ...kubernetesDatabases(plan).map((service) => k8sDatabaseName(plan, service)),
    ...[k8sReleaseSecretName(plan) ?? [], k8sOffsiteSecretName(plan) ?? []].flat(),
  ];
  await assertOwnResources(
    client,
    namespace,
    { app: plan.app.name, environment: deps.paths.environment },
    [
      ...secrets.map((name) => ({ apiVersion: "v1", kind: "Secret", name })),
      ...bundle.manifests.map(({ apiVersion, kind, metadata }) => ({
        apiVersion,
        kind,
        name: metadata.name,
      })),
    ],
  );
}

/** The pipeline's own login to the cluster, checked against the namespace. */
async function pipelineLogin(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: ProvisionOptions,
  { connection }: ResolvedK8sClient,
): Promise<WorkflowLogin> {
  if (connection === undefined) {
    throw new OpsCrewError("INTERNAL", "The cluster's connection has no address to store.");
  }
  return workflowLogin(deps, plan, { connection, services: options.services?.kubernetes });
}

const planHashOf = (dns: ClusterCloudflare | undefined): Pick<ProvisionResult, "planHash"> =>
  dns?.result.planHash === undefined ? {} : { planHash: dns.result.planHash };

/** `pull request`, or the Git host's own word for it. */
const changeNoun = (plan: DeployPlan): string =>
  gitPlatformByCicdProvider(plan.cicd.provider).texts.changeRequestNoun;

/** Remembers the Ingress controller's address on this computer, for status, drift and verify. */
async function recordAddress(deps: PhaseDeps, address: string): Promise<void> {
  const record = await readKubernetesRecord(deps.paths);
  if (record === undefined || record.ingressAddress === address) return;
  await writeKubernetesRecord(deps.paths, { ...record, ingressAddress: address });
}

/** `opscrew/plan.yaml` after this run's changes to the cluster and at Cloudflare. */
function recorded(
  deps: PhaseDeps,
  plan: DeployPlan,
  done: {
    dns: ClusterCloudflare | undefined;
    cluster: KubernetesOutcome;
    approvals: readonly PlanApproval[];
  },
): DeployPlan {
  const { domain } = plan.dns;
  const next = deploymentRecord(deps, {
    plan,
    url: domain === undefined ? undefined : `https://${domain}`,
    iac: done.dns?.result ?? { applied: false },
    approvals: done.approvals,
  })(done.cluster.result.applied);
  return {
    ...next,
    deployment: {
      ...next.deployment,
      provisionedPlanSha256: provisionedPlanSha256(next, deps.version),
      provisionedBy: deps.version,
    },
  };
}

/** Step 6 of {@link provisionKubernetesApp}. */
async function publishPipeline(
  deps: PhaseDeps,
  options: ProvisionOptions,
  input: KubernetesProvisionInput & {
    repository: Repository;
    command: string;
    namespace: string;
    cluster: KubernetesOutcome;
    dns: ClusterCloudflare | undefined;
    cloudflare: Awaited<ReturnType<typeof setupCloudflare>>;
    login: WorkflowLogin | undefined;
    branch: Awaited<ReturnType<typeof deployBranchFor>>;
    firstKey: Awaited<ReturnType<typeof prepareFirstRecoveryKey>>["store"];
    offsite: ClusterOffsite | undefined;
  },
): Promise<Partial<ProvisionResult>> {
  const { plan, git, repository, command, cluster, dns, login } = input;
  const { github, platform } = repository;
  const services = options.services ?? {};
  const phase = "provision" as const;
  const dependabot =
    github === undefined ? undefined : await deploySetupDependabot(deps, plan, { writes: true });
  const ctx = await deploymentRenderContext(deps, {
    plan,
    requirements: input.requirements,
    github: coordinates(repository),
    // The pipeline reaches the cluster's API, no server over SSH.
    deployPublicKey: "",
    cloudflare: input.cloudflare,
    recordsOnly: input.cloudflare === undefined,
  });
  const check = await deploySetupCheck(deps, plan, github);
  const files = [
    ...deploymentFiles(plan, ctx),
    ...check.files,
    ...(dependabot?.action === "write" ? [dependabot.file] : []),
  ];
  const state = `The app's resources are in the namespace ${input.namespace}, but nothing deploys there yet.`;
  await approveAndWriteRenderedFiles(deps, deps.paths.root, files, { refused: state });

  const { owner, repo } = coordinates(repository);
  const environment = await buildAppEnvironment(deps, plan, services);
  const secretsStored = await deploySecretsStep(deps, {
    store: login !== undefined,
    plan,
    where: {
      host: KUBERNETES_SECRETS_RECORD,
      owner,
      repo,
    },
    noun: "app",
    save: async () => {
      if (login === undefined) return;
      const secrets = { ...login.secrets, ...portainerDeploySecrets({ environment }) };
      const build = environment.values.build;
      const about = [
        login.about,
        Object.keys(build).length > 0
          ? `The image's build reads ${Object.keys(build).sort().join(", ")}.`
          : "The image's build reads no value.",
        "The app's other values never go there: OpsCrew puts them into the namespace itself.",
      ].join(" ");
      if (github !== undefined) {
        await setDeploySecrets(deps, github, plan, secrets, [], phase, {
          record: KUBERNETES_SECRETS_RECORD,
          refusedState: state,
          about,
        });
        return;
      }
      await setPlatformDeploySecrets(deps, platform, plan, {
        secrets,
        environment: platformSecretsScope(plan),
        branch: plan.cicd.branch,
        protected: true,
        phase,
        about,
        record: KUBERNETES_SECRETS_RECORD,
        state,
        plain: login.plain,
      });
    },
  });
  await provisionCheck(deps, {
    plan,
    github,
    storeSecrets: options.secrets !== false,
    services,
    uptime: input.uptime,
    command,
    phase,
  });

  const paths = [
    ...cluster.manifests.files.map(({ path }) => path),
    ...(dns?.files ?? []).map(({ path }) => path),
    ...(input.offsite?.files ?? []).map(({ path }) => path),
    ...files.map(({ path }) => path),
    ...check.removed,
    ...(await removeGitHubWorkflow(deps, plan)),
  ];
  const recoveryCopy = input.offsite?.recoveryCopy();
  const publishing = {
    git,
    plan,
    files: [...new Set(paths)],
    push: options.push !== false,
    secretsStored,
    phase,
    ...(options.recovery !== undefined ? { recovery: options.recovery } : {}),
    ...(recoveryCopy !== undefined ? { recoveryCopy } : {}),
  };
  const { published } =
    github !== undefined
      ? await publishDeployment(deps, { ...publishing, github, branch: input.branch, dependabot })
      : await publishPlatformDeployment(deps, {
          ...publishing,
          setup: platform,
          ...(input.firstKey !== undefined ? { firstKey: input.firstKey } : {}),
        });
  const pushPaths = await workflowPushPaths(deps.paths.root, plan.cicd.workflowPath);
  const merge = mergeDeploysNote(
    plan,
    published,
    login !== undefined,
    pushPaths === undefined ? {} : { pushPaths },
  );
  if (secretsStored && merge !== undefined) {
    deps.reporter.info(
      cluster.manifests.awaitingFirstImage && published.prUrl !== undefined
        ? `Merging ${published.prUrl} builds the app's first image${plan.app.releaseCommand === undefined ? "" : ", runs its release command"} and starts its pods in ${input.namespace}.`
        : merge,
    );
  }
  if (github !== undefined) {
    await reportPausedMerge(deps, plan, github);
    await resumeCheck(deps, github, plan, { command, phase });
  }
  return { ...published };
}
