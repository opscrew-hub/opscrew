import { join } from "node:path";
import {
  assertNoGitOps,
  checkNamespaceRbac,
  renderBootstrapRbac,
  requiredRbacRules,
} from "@opscrew/connector-kubernetes";
import { isUserFacingError, listText, OpsCrewError, writeFileAtomic } from "@opscrew/core";
import {
  isOidcClusterKind,
  k8sManifestDir,
  kubernetesTarget,
  NETWORK_POLICY_CNI_WARNING,
  type RenderedFile,
  serviceSpec,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  type DesignOption,
  DesignOptionSchema,
  isKubernetesDatabaseKind,
  type KubernetesDatabaseVolume,
  type KubernetesTarget,
  kubernetesDatabases,
  nodeBoundClass,
  type PlanService,
  type ProjectFacts,
  type Requirements,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { type KubernetesConnection, readKubernetesConnection } from "../kubernetes/record";
import { type KubernetesServices, resolveK8sClient } from "../provision/kubernetes-client";
import { type Components, clusterDatabase, selfHostedServices } from "./components";
import { noServerCost, OWN_SERVER_LOCATION } from "./own";

/** Id of the single design option for an existing Kubernetes cluster. */
export const KUBERNETES_OPTION_ID = "kubernetes";

/** Minimum supported Kubernetes version (ADR 0046, FR-11101). */
export const KUBERNETES_MIN_VERSION = "1.27";

/** Human-readable server-type placeholder for Kubernetes design options (never reaches the plan). */
export const KUBERNETES_SERVER_TYPE = "your Kubernetes cluster (single namespace)";

/** Why a Kubernetes option has no server price. */
export const KUBERNETES_PRICE_NOTE = "No cluster price: you already run this Kubernetes cluster.";

/** Plain-English disclosure of etcd encryption responsibility (FR-11108, ADR 0046). */
export const KUBERNETES_ETCD_ENCRYPTION_NOTE =
  "Encryption of Kubernetes Secrets at rest in etcd is the cluster operator's responsibility: OpsCrew sends secret values only in memory over TLS and never writes plaintext secrets to Git or .opscrew/.";

/** Plain-English disclosure of single-namespace RBAC scope (FR-11102, Constitution X). */
export function kubernetesRbacScopeNote(namespace: string): string {
  return `OpsCrew operates strictly inside namespace "${namespace}" using the least-privilege ServiceAccount "opscrew-deployer" (namespace-scoped Role and RoleBinding). Cluster-wide credentials (cluster-admin, system:masters) are refused in every mode.`;
}

/** Plain-English disclosure of credential handover, token expiry, and rotation (FR-11102). */
export function kubernetesTokenExpiryNote(
  target: Pick<KubernetesTarget, "namespace" | "clusterKind">,
): string {
  if (isOidcClusterKind(target.clusterKind)) {
    return `On ${target.clusterKind.toUpperCase()} your own login uses the cloud's credential plugin from your kubeconfig, and the deploy workflow a short-lived OIDC token of an identity bound to the namespace's "opscrew-deployer" Role (never a cluster-admin kubeconfig).`;
  }
  return `The deploy workflow logs in with a token of the namespace's "opscrew-deployer" account that ends: \`kubectl create token opscrew-deployer -n ${target.namespace} --duration=2160h\` (without a duration it lasts about an hour). It is the token you give OpsCrew in OPSCREW_K8S_TOKEN, or another one in OPSCREW_K8S_CI_TOKEN; it is stored as a secret of the repository, never in a file. OpsCrew warns before it ends: make a new one and run \`opscrew provision\` again.`;
}

/** Plain-English disclosure for native HPA and metrics-server (FR-11107). */
export const KUBERNETES_HPA_METRICS_NOTE =
  "HorizontalPodAutoscaler (autoscaling/v2) requires metrics-server (metrics.k8s.io/v1beta1) in the cluster and mandatory container resources.requests. OpsCrew omits Deployment.spec.replicas when HPA is enabled so deploys never fight the autoscaler.";

/** What an app without a web process has in the cluster, and how its health is judged. */
export const KUBERNETES_NO_WEB_NOTE =
  "The app has no web process: it gets no Service, no Ingress and no incoming traffic. OpsCrew judges its health by its ready pods and the last run of its CronJobs.";

/** Plain-English disclosure for Ingress class and Ingress NGINX retirement (FR-11106). */
export function kubernetesIngressNote(
  target: Pick<KubernetesTarget, "ingressClassName" | "tunnel" | "tlsSecretName">,
  noWeb = false,
): string {
  if (noWeb) return KUBERNETES_NO_WEB_NOTE;
  if (target.tunnel === "cloudflare") {
    return "Visitors reach the app through an in-namespace cloudflared tunnel Deployment (no Ingress resource or cluster load balancer port is required).";
  }
  const cls =
    target.ingressClassName !== undefined
      ? `Ingress uses ingressClassName "${target.ingressClassName}".`
      : "Ingress omits ingressClassName so your cluster's default IngressClass handles routing (OpsCrew never hardcodes nginx, as Ingress NGINX is retired).";
  const tls =
    target.tlsSecretName !== undefined
      ? ` TLS uses Secret "${target.tlsSecretName}".`
      : " Configure target.tlsSecretName (or a Cloudflare Origin CA kubernetes.io/tls Secret) for HTTPS.";
  return `${cls}${tls}`;
}

/** Who builds the app's image and deploys it, the first one included. */
export const KUBERNETES_IMAGE_NOTE =
  "OpsCrew's deploy workflow builds the app's image and rolls it out on each push. `opscrew provision` creates the app in the namespace first and opens the pull request with the workflow: until you merge it no image exists, so the app's pods wait.";

/** How visitors reach the app, and which part of that the user sets up. */
export function kubernetesDnsNote(
  target: Pick<KubernetesTarget, "tunnel">,
  { domain, dnsProvider }: Pick<Requirements, "domain" | "dnsProvider">,
): string {
  if (target.tunnel === "cloudflare") {
    return `OpsCrew creates the Cloudflare tunnel and ${domain ?? "your domain"}'s record for it in your Cloudflare account, and runs the tunnel's connector in the namespace.`;
  }
  if (domain === undefined) {
    return "Without a domain OpsCrew creates no Ingress: the app answers only inside the cluster until you answer `opscrew interview` with one.";
  }
  const address =
    "OpsCrew reads the Ingress controller's address from the cluster; set OPSCREW_INGRESS_ADDRESS when the controller doesn't report it.";
  return dnsProvider === "cloudflare"
    ? `OpsCrew creates ${domain}'s record in Cloudflare, pointing at your Ingress controller. It is DNS only: OpsCrew doesn't manage your cluster's firewall, so visitors could go around Cloudflare's proxy. ${address}`
    : `\`opscrew provision\` shows the record that points ${domain} at your Ingress controller, for you to add at your DNS provider. ${address}`;
}

/** What OpsCrew backs up in the user's cluster: nothing without a database of its own there. */
export const KUBERNETES_BACKUP_NOTE =
  "OpsCrew takes no backups or snapshots in your cluster: the app keeps nothing on a disk there, and its databases are backed up where they are hosted.";

/** What a database in the cluster is, for the choice between it and one outside (FR-12501). */
export const KUBERNETES_DATABASE_NATURE =
  "one copy on a volume of your cluster, down for a short time at every restart and node drain, with no automatic failover";

/** The size of a database's volume when the plan has none yet, in GiB. */
export const DEFAULT_DATABASE_VOLUME_GB = 10;

/** What the plan says of each database OpsCrew runs in the cluster, and of its volume (FR-12505). */
export function kubernetesDatabaseLines(
  target: KubernetesTarget,
  databases: readonly PlanService[],
  snapshots?: DeployPlan["snapshots"],
): string[] {
  if (databases.length === 0) return [];
  const copies =
    snapshots?.offsite === undefined
      ? "Nothing backs the database up until you say where its copies go: turn them on with `opscrew snapshot offsite on`. None stays in the cluster."
      : snapshots.schedule === undefined
        ? "Nothing backs the database up by itself: `opscrew snapshot` takes one snapshot, and `opscrew snapshot schedule` turns on scheduled ones."
        : undefined;
  const lines = databases.flatMap((service) => {
    const volume = target.databaseVolumes?.[service.name];
    if (volume === undefined) return [];
    const { storageClassName } = volume;
    const on =
      storageClassName === undefined
        ? "on your cluster's default storage class"
        : `on the storage class "${storageClassName}"`;
    const bound = nodeBoundClass(target, volume);
    return [
      `OpsCrew runs ${serviceSpec(service.kind).title} (${service.name}) in the namespace "${target.namespace}": ${KUBERNETES_DATABASE_NATURE}. Its volume has ${volume.sizeGb} GiB, ${on}.`,
      ...(bound === undefined
        ? []
        : [
            `${storageClassName === undefined ? `A ${target.clusterKind} cluster's default class is usually "${bound}", which` : `The class "${bound}"`} keeps the volume of ${service.name} on one node's own disk: the database can't move to another node, and the data is gone when that node is.`,
          ]),
    ];
  });
  return [
    ...lines,
    `OpsCrew deletes no volume, except with \`opscrew destroy --delete-data\`. What the class does with the disk of a deleted volume OpsCrew can't read: \`kubectl get storageclass\` shows it (RECLAIMPOLICY Delete: the disk goes too).`,
    ...(copies === undefined ? [] : [copies]),
    `The size and the class are target.databaseVolumes in plan.yaml. Set the class before the first \`opscrew provision\`: it can't change later, and a volume never shrinks.`,
  ];
}

/** The target with a volume for each database of `services`: the earlier plan's, else a new one. */
export function withDatabaseVolumes(
  target: KubernetesTarget,
  services: readonly PlanService[],
  earlier: readonly (DeployPlan | undefined)[],
): KubernetesTarget {
  const kept = (name: string): KubernetesDatabaseVolume | undefined => {
    for (const plan of earlier) {
      if (plan?.target.provider !== "kubernetes") continue;
      const volume = plan.target.databaseVolumes?.[name];
      if (volume !== undefined) return volume;
    }
    return undefined;
  };
  const volumes = services
    .filter(({ kind }) => isKubernetesDatabaseKind(kind))
    .map(({ name }) => [name, kept(name) ?? { sizeGb: DEFAULT_DATABASE_VOLUME_GB }] as const);
  return volumes.length === 0
    ? target
    : { ...target, databaseVolumes: Object.fromEntries(volumes) };
}

/** The interview's answers about the user's cluster, as design uses them. */
export interface KubernetesDesignChoice {
  /** The plan's target. */
  target: KubernetesTarget;
  /**
   * What the login can do across the whole cluster, when it is more than OpsCrew accepts: design
   * writes the file that creates a restricted login, and no plan.
   */
  overPrivileged?: readonly string[];
}

/** The plan's target from the interview's record; the plan's own edits come back in later. */
function kubernetesTargetFrom(connection: KubernetesConnection, noWeb: boolean): KubernetesTarget {
  const { namespace, clusterKind } = connection;
  const { ingressClassName, tlsSecretName, tunnel } = noWeb
    ? ({} as Partial<KubernetesConnection>)
    : connection;
  return {
    provider: "kubernetes",
    mode: "kubernetes",
    namespace,
    clusterKind,
    ...(ingressClassName === undefined ? {} : { ingressClassName }),
    ...(tlsSecretName === undefined ? {} : { tlsSecretName }),
    ...(tunnel === undefined ? {} : { tunnel }),
    networkPolicy: true,
  };
}

/** Stops design with why the app can't run in the cluster, before anything is written. */
function misfit(reason: string, hint: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The app can't run in your Kubernetes cluster with OpsCrew: ${reason}. Nothing was written.`,
    { hint },
  );
}

/**
 * The requirements as they apply in the user's cluster, where OpsCrew runs the app and the
 * databases it can run there: every service the app uses is one it reaches elsewhere, unless the
 * user answered that OpsCrew runs it.
 * @throws OpsCrewError `PHASE_PRECONDITION` for such an answer about what OpsCrew can't run there.
 */
export function onKubernetes(facts: ProjectFacts, requirements: Requirements): Requirements {
  const answers = requirements.keepExternalServices;
  const services = selfHostedServices(facts, answers);
  const refused =
    services.find(({ kind }) => answers[kind] === false && !clusterDatabase(kind, facts))?.kind ??
    (facts.objectStorage !== undefined && answers.s3 === false ? "s3" : undefined);
  if (refused !== undefined) {
    throw misfit(
      refused === "s3"
        ? "OpsCrew creates no bucket for an app there"
        : `OpsCrew runs no ${refused} there`,
      `Use a hosted one: answer keepExternalServices.${refused}: true in \`opscrew interview\`, then run \`opscrew design\` again. Or choose a server in the interview, where OpsCrew runs it.`,
    );
  }
  return {
    ...requirements,
    keepExternalServices: {
      ...answers,
      ...Object.fromEntries(services.map(({ kind }) => [kind, answers[kind] ?? true])),
    },
  };
}

/** What the user provides for the services the app uses that no hosting provider was found for. */
export function kubernetesServiceLines(
  facts: ProjectFacts,
  answered: Pick<Requirements, "keepExternalServices">,
): string[] {
  const outside = selfHostedServices(facts, answered.keepExternalServices).filter(
    ({ kind }) => answered.keepExternalServices[kind] !== false,
  );
  if (outside.length === 0) return [];
  const offered = outside.flatMap(({ kind, title }) => {
    const runs = clusterDatabase(kind, facts);
    if (runs === undefined) return [];
    const name = serviceSpec(runs).title;
    return [{ kind, title: name === title ? title : `${name} for the app's ${title}` }];
  });
  return [
    `The app uses ${listText(outside.map(({ title }) => title))}, which OpsCrew doesn't run in your cluster with this plan: use a hosted one, or one you already run, and set its address in the app's production environment before \`opscrew provision\`.`,
    ...offered.map(
      ({ kind, title }) =>
        `OpsCrew can run ${title} in the namespace instead: ${KUBERNETES_DATABASE_NATURE}. An app that can't be down should keep it outside. To have it inside, answer keepExternalServices.${kind}: false in \`opscrew interview\` and run \`opscrew design\` again.`,
    ),
  ];
}

/**
 * The earlier plan as a cluster's design starts from it: the services and data folders OpsCrew ran
 * on a server that is gone don't come along.
 */
export function withoutServerParts(previous: DeployPlan | undefined): DeployPlan | undefined {
  if (previous === undefined || isKubernetesPlan(previous)) return previous;
  const { storage: _storage, ...rest } = previous;
  return { ...rest, services: [] };
}

/**
 * The new target with what the user set in plan.yaml for the same kind of target: autoscaling, the
 * network policy and the Ingress's annotations; and its class and certificate, unless the
 * interview was answered after the plan was written (`answeredLater`). An app without a web
 * process (`noWeb`) keeps only the network policy.
 */
export function keptKubernetesTarget(
  fresh: KubernetesTarget,
  previous: KubernetesTarget,
  answeredLater: boolean,
  noWeb = false,
): KubernetesTarget {
  const { hpa, networkPolicy, ingressAnnotations, ingressClassName, tlsSecretName } = previous;
  if (noWeb) return { ...fresh, networkPolicy };
  const ingress =
    fresh.tunnel === undefined && previous.tunnel === undefined && !answeredLater
      ? {
          ...(ingressClassName === undefined ? {} : { ingressClassName }),
          ...(tlsSecretName === undefined ? {} : { tlsSecretName }),
        }
      : {};
  return {
    ...fresh,
    ...ingress,
    networkPolicy,
    ...(hpa === undefined ? {} : { hpa }),
    ...(ingressAnnotations === undefined ? {} : { ingressAnnotations }),
  };
}

/**
 * Refuses what the app keeps on a server's disk: SQLite, uploaded files and volumes.
 * @throws OpsCrewError `PHASE_PRECONDITION`, before anything is written.
 */
export function requireNoKubernetesData(
  components: Pick<Components, "services" | "storage">,
): void {
  const { sqlite, files, volumes, objectStorage } = components.storage ?? {};
  const elsewhere = "Or choose a server in `opscrew interview`, which keeps them on its disk.";
  if (sqlite !== undefined) {
    throw misfit(
      "it keeps its data in SQLite, and OpsCrew gives an app there no disk",
      `Move the app to a hosted PostgreSQL or MySQL first. ${elsewhere}`,
    );
  }
  if (files !== undefined || (volumes?.length ?? 0) > 0) {
    throw misfit(
      "it keeps files in its own folder, and OpsCrew gives an app there no disk",
      `Store the files in object storage (S3) first. ${elsewhere}`,
    );
  }
  const service = components.services.find(
    ({ enabled, kind }) => enabled && !isKubernetesDatabaseKind(kind),
  );
  if (service !== undefined || objectStorage !== undefined) {
    throw misfit(
      service === undefined
        ? "OpsCrew creates no bucket for an app there"
        : `OpsCrew runs no ${service.kind} there, and opscrew/declared.yaml or the plan asks for ${service.name}`,
      "Use a hosted one and remove it from the file, or choose a server in `opscrew interview`.",
    );
  }
}

/**
 * Looks at the cluster with the login and namespace the user named, reading only: a namespace
 * Argo CD or Flux manages stops design, and a login that can change the whole cluster is reported
 * in the choice. What can't be read is a warning, since `opscrew provision` checks all of it again.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a namespace GitOps manages, without answers, or
 * for another cluster than the one the app is deployed to.
 */
export async function kubernetesDesignChoice(
  deps: PhaseDeps,
  requirements: Requirements,
  warn: (text: string) => void,
  services?: KubernetesServices,
  noWeb = false,
): Promise<KubernetesDesignChoice> {
  const connection = await readKubernetesConnection(deps.paths);
  if (connection === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew has no answers about your Kubernetes cluster on this computer. Nothing was written.",
      {
        hint: "Run `opscrew interview` and choose the Kubernetes cluster you already run: it asks for the kubeconfig context and the namespace.",
      },
    );
  }
  if (
    !noWeb &&
    connection.tunnel !== undefined &&
    (requirements.dnsProvider !== "cloudflare" || requirements.domain === undefined)
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "A Cloudflare tunnel needs a domain whose DNS is on Cloudflare, and your answers have none. Nothing was written.",
      {
        hint: "Run `opscrew interview` again: give the domain, or answer ingress for the cluster.",
      },
    );
  }
  const target = kubernetesTargetFrom(connection, noWeb);
  const { namespace } = target;
  let client: Awaited<ReturnType<typeof resolveK8sClient>>["client"];
  let access: Awaited<ReturnType<typeof checkNamespaceRbac>>;
  try {
    ({ client } = await resolveK8sClient(deps, { target }, services));
    access = await checkNamespaceRbac(client, namespace, requiredRbacRules({ readOnly: true }));
  } catch (error) {
    if (isUserFacingError(error) && error.code === "PHASE_PRECONDITION") throw error;
    warn(notChecked(error));
    return { target };
  }
  try {
    await assertNoGitOps(client, namespace);
  } catch (error) {
    if (isUserFacingError(error) && error.code === "PHASE_PRECONDITION") throw error;
    warn(notChecked(error));
  }
  if (access.overPrivileged) {
    return { target, overPrivileged: access.overPrivilegeFindings.map(({ label }) => label) };
  }
  if (access.missingRules.length > 0) {
    warn(
      `The login OpsCrew uses can't read everything it needs in the namespace "${namespace}" yet. Apply the \`bootstrap-rbac.yaml\` file \`opscrew design\` writes with your administrator login before \`opscrew provision\`.`,
    );
  }
  return { target };
}

/** Why the cluster could not be looked at, and what that means. */
function notChecked(error: unknown): string {
  const reason = isUserFacingError(error) ? error.message : "it did not answer";
  return `OpsCrew couldn't check your Kubernetes cluster (${reason.replace(/\.$/, "")}). It plans without the check; \`opscrew provision\` checks the login, the namespace and GitOps again before it changes anything.`;
}

/** What design says of a login that can change the whole cluster. */
export function overPrivilegedText(namespace: string, findings: readonly string[]): string {
  return `The login OpsCrew was given for your Kubernetes cluster can change the whole cluster (${findings.join("; ")}). OpsCrew deploys only with a login limited to the namespace "${namespace}"`;
}

/** How to create the restricted login from `file` and give it to OpsCrew. */
export function restrictedLoginSteps(
  target: Pick<KubernetesTarget, "namespace" | "clusterKind">,
  file: string,
): string {
  const cloud = { eks: "an IAM role", gke: "a service account", aks: "an Entra ID identity" }[
    target.clusterKind as string
  ];
  const login =
    cloud === undefined
      ? `create its token with \`kubectl create token opscrew-deployer -n ${target.namespace} --duration=2160h\``
      : `create its token with \`kubectl create token opscrew-deployer -n ${target.namespace} --duration=2160h\` (or bind ${cloud} to the role in that file)`;
  return `Apply the file once with your administrator login: \`kubectl apply -f ${file}\`. Then ${login}, and give it to OpsCrew: set OPSCREW_K8S_SERVER, OPSCREW_K8S_CA_DATA and OPSCREW_K8S_TOKEN, or add it to your kubeconfig as a context and name that in \`opscrew interview\`.`;
}

/**
 * Writes the file that creates OpsCrew's restricted login, then stops: with the login it was given
 * no command of OpsCrew's works in the cluster, so no plan is written.
 */
export async function refuseOverPrivileged(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  findings: readonly string[],
): Promise<never> {
  const target = kubernetesTarget(plan);
  const file = renderKubernetesBootstrapFile(plan);
  await writeFileAtomic(join(deps.paths.root, file.path), file.content, { mode: 0o644 });
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${overPrivilegedText(target.namespace, findings)}. It wrote ${file.path}, which creates that login, and no plan.`,
    { hint: `${restrictedLoginSteps(target, file.path)} Then run \`opscrew design\` again.` },
  );
}

/** True when `plan` deploys to an existing Kubernetes cluster. */
export function isKubernetesPlan(plan: Pick<DeployPlan, "target">): boolean {
  return plan.target.provider === "kubernetes";
}

/**
 * Returns every plain-English operational & security disclosure line for a Kubernetes target:
 * - etcd encryption responsibility
 * - single-namespace RBAC scope
 * - credential / token expiry & rotation
 * - HPA `metrics-server` requirement (when HPA is enabled)
 * - Ingress class / Cloudflare tunnel routing
 * - NetworkPolicy CNI enforcement caveat (when NetworkPolicy is enabled)
 */
export function kubernetesDisclosureLines(target: KubernetesTarget, noWeb = false): string[] {
  const lines = [
    KUBERNETES_ETCD_ENCRYPTION_NOTE,
    kubernetesRbacScopeNote(target.namespace),
    kubernetesTokenExpiryNote(target),
    kubernetesIngressNote(target, noWeb),
  ];
  if (target.hpa !== undefined) {
    lines.push(KUBERNETES_HPA_METRICS_NOTE);
  }
  if (target.networkPolicy !== false) {
    lines.push(NETWORK_POLICY_CNI_WARNING);
  }
  return lines;
}

/** Repo-relative POSIX path of the one-time RBAC bootstrap YAML (`opscrew/k8s/bootstrap-rbac.yaml`). */
export function kubernetesBootstrapRbacPath(plan: DeployPlan): string {
  return `${k8sManifestDir(plan)}/bootstrap-rbac.yaml`;
}

/**
 * Renders the deterministic one-time `bootstrap-rbac.yaml` file for `plan`'s Kubernetes target.
 * The operator applies this file once with their own admin context before running `provision`.
 */
export function renderKubernetesBootstrapFile(
  plan: DeployPlan,
  options: { createNamespace?: boolean } = {},
): RenderedFile {
  const target = kubernetesTarget(plan);
  const content = renderBootstrapRbac({
    namespace: target.namespace,
    createNamespace: options.createNamespace ?? true,
    path: kubernetesBootstrapRbacPath(plan),
    databases: kubernetesDatabases(plan).length > 0,
  });
  return {
    path: kubernetesBootstrapRbacPath(plan),
    kind: "runtime",
    content,
  };
}

/**
 * Renders and atomically writes `opscrew/k8s/bootstrap-rbac.yaml` during `design`, reporting
 * every applicable disclosure line to the user.
 */
export async function writeKubernetesBootstrapRbac(
  deps: Pick<PhaseDeps, "paths" | "reporter">,
  plan: DeployPlan,
  options: { createNamespace?: boolean } = {},
): Promise<{ file: RenderedFile; disclosures: string[] }> {
  const target = kubernetesTarget(plan);
  const file = renderKubernetesBootstrapFile(plan, options);
  const absPath = join(deps.paths.root, file.path);
  await writeFileAtomic(absPath, file.content, { mode: 0o644 });
  const disclosures = [
    ...kubernetesDisclosureLines(target, plan.app.healthCheck !== undefined),
    ...kubernetesDatabaseLines(target, kubernetesDatabases(plan), plan.snapshots),
  ];
  for (const line of disclosures) {
    deps.reporter.info(line);
  }
  return { file, disclosures };
}

export interface KubernetesOptionInput {
  facts: ProjectFacts;
  requirements: Requirements;
  target: KubernetesTarget;
  /** The databases OpsCrew runs in the namespace, with their volumes in `target`. */
  databases?: readonly PlanService[];
  /** External services kept outside the cluster. */
  externalServices?: DesignOption["externalServices"];
  /** The app has no web process. */
  noWeb?: boolean;
  now: Date;
}

/**
 * Builds the single validated `DesignOption` for an existing Kubernetes cluster target, including
 * all disclosure lines in `tradeoffs` and zero cluster price.
 */
export function buildKubernetesOption(input: KubernetesOptionInput): DesignOption {
  const { target, requirements, noWeb = false, databases = [] } = input;
  const disclosures = kubernetesDisclosureLines(target, noWeb);
  const cost = noServerCost(
    `Your Kubernetes cluster (${target.clusterKind}, namespace ${target.namespace})`,
    requirements.budgetMonthly.currency,
    input.now.toISOString(),
  );
  const summary = [
    `Your existing Kubernetes cluster (${target.clusterKind}, Kubernetes >= ${KUBERNETES_MIN_VERSION}), deploying into single namespace "${target.namespace}".`,
    KUBERNETES_PRICE_NOTE,
    KUBERNETES_ETCD_ENCRYPTION_NOTE,
  ].join(" ");

  return DesignOptionSchema.parse({
    id: KUBERNETES_OPTION_ID,
    title: `Your Kubernetes cluster (${target.namespace})`,
    summary,
    target: {
      provider: "kubernetes",
      location: OWN_SERVER_LOCATION,
      serverType: KUBERNETES_SERVER_TYPE,
      vcpus: 1,
      memoryGb: 0.01,
      diskGb: 0.01,
      cpuType: "shared",
      architecture: "x86",
    },
    services: [...databases],
    externalServices: [...(input.externalServices ?? [])],
    backups: false,
    cost,
    fitsBudget: true,
    recommended: true,
    tradeoffs: [
      `Requires Kubernetes >= ${KUBERNETES_MIN_VERSION}; OpsCrew never creates, upgrades, or sizes cluster nodes.`,
      ...(databases.length === 0
        ? [
            "Databases remain outside the cluster (managed cloud database or an OpsCrew server).",
            KUBERNETES_BACKUP_NOTE,
          ]
        : kubernetesDatabaseLines(target, databases)),
      KUBERNETES_IMAGE_NOTE,
      ...(noWeb ? [] : [kubernetesDnsNote(target, requirements)]),
      ...disclosures,
    ],
  });
}
