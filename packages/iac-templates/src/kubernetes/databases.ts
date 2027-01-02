/**
 * A database OpsCrew runs in the app's namespace (feature 125, ADR 0046): one Pod of a StatefulSet
 * on a volume of its own. What the catalog doesn't say of a database because only a cluster asks
 * for it is a row of {@link KUBERNETES_DATABASES}.
 */
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  type DeployPlan,
  isKubernetesDatabaseKind,
  kubernetesDatabases,
  type PlanService,
} from "@opscrew/plan-schema";
import {
  checkServiceVersion,
  dataDirs,
  renderContext,
  secretVariables,
  serviceImageRef,
  serviceSecrets,
  serviceSpec,
} from "../catalog";
import { shellQuote } from "../runtime/services";
import { environmentName } from "../workflow/shared";
import type { ServiceInitStep } from "../workflow/switch";
import { KUBERNETES_DATABASES, type KubernetesDatabase } from "./facts";
import { k8sDatabaseName } from "./names";

import {
  asWritten,
  commonLabels,
  containerResources,
  containerSecurityContext,
  K8S_LABELS,
  type K8sComponent,
  type K8sObject,
  k8sManifestDir,
  kubernetesTarget,
  podSecurityContext,
  sanitizeK8sName,
  selectorLabels,
} from "./workloads";

export { KUBERNETES_DATABASES, setAsideName } from "./facts";

/** Which database of the plan (the service's name) an object belongs to. */
export const K8S_DATABASE_LABEL = "opscrew.dev/database";

/** The app's own pods, which alone reach a database. */
const APP_COMPONENTS: readonly K8sComponent[] = [
  "web",
  "worker",
  "cron",
  "release",
  "snapshot",
  "restore",
  "passwords",
];

const SETUP_FOLDER = "/opscrew";
const SETUP_SCRIPT = "setup.sh";
const SETUP_DONE = "/tmp/opscrew-setup-done";
/** What the setup asks the node for: a shell that waits. Its limit has room for the database's client. */
const SETUP_MEMORY_MB = 64;

/** What the cluster needs to know of `service`, a database it can run. */
export function kubernetesDatabaseFacts(service: PlanService): KubernetesDatabase {
  if (!isKubernetesDatabaseKind(service.kind)) {
    throw new OpsCrewError("INTERNAL", `${service.name} (${service.kind}) can't run in a cluster.`);
  }
  return KUBERNETES_DATABASES[service.kind];
}

/** The environment of a database's containers that is no secret; the rest is in its Secret. */
export function databaseEnvironment(plan: DeployPlan, service: PlanService, data: string) {
  const secret = new Set(secretVariables(plan, service).map(({ variable }) => variable));
  const all = {
    ...serviceSpec(service.kind).environment(renderContext(plan, service, () => "")),
    ...kubernetesDatabaseFacts(service).environment(data),
  };
  return Object.entries(all)
    .filter(([name]) => !secret.has(name))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => ({ name, value }));
}

/**
 * The Secret of a database in the namespace: its passwords by the variables its image and the setup
 * read, with the service's generated secrets `secrets` by name. It is the database's own, so it
 * stays with the volume when the plan drops the database.
 */
export function k8sDatabaseSecret(
  plan: DeployPlan,
  service: PlanService,
  secrets: Readonly<Record<string, string>>,
): { name: string; labels: Record<string, string>; values: Record<string, string> } {
  const missing = serviceSecrets(service).find(({ name }) => !secrets[name]);
  if (missing !== undefined) {
    throw new OpsCrewError("INTERNAL", `The ${missing.name} of ${service.name} wasn't generated.`);
  }
  return {
    name: k8sDatabaseName(plan, service),
    labels: databaseLabels(plan, service),
    values: Object.fromEntries(
      secretVariables(plan, service).map(({ secret, variable, before }) => [
        variable,
        `${before}${secrets[secret]}`,
      ]),
    ),
  };
}

const databaseLabels = (plan: DeployPlan, service: PlanService): Record<string, string> => ({
  ...commonLabels(plan, "database"),
  [K8S_DATABASE_LABEL]: service.name,
});

const databaseSelector = (plan: DeployPlan, service: PlanService): Record<string, string> => ({
  ...selectorLabels(plan, "database"),
  [K8S_DATABASE_LABEL]: service.name,
});

/**
 * What the `setup` container runs: the catalog's one-time steps once the database answers, each only
 * when its check fails, then nothing until the Pod stops. A failed step ends it, and the Pod isn't
 * ready until Kubernetes' next try passes.
 */
function setupScript(ready: readonly string[], steps: readonly ServiceInitStep[]): string {
  const words = (list: readonly string[]) => list.map(shellQuote).join(" ");
  return [
    "set -e",
    "trap 'exit 0' TERM INT",
    `rm -f ${SETUP_DONE}`,
    `until ${words(ready)}; do sleep 2 & wait $!; done`,
    ...steps.map(
      ({ check, run }) => `if ! ${words(check)} > /dev/null 2>&1; then ${words(run)}; fi`,
    ),
    `touch ${SETUP_DONE}`,
    "while :; do sleep 3600 & wait $!; done",
    "",
  ].join("\n");
}

/** The image each database runs, by its name; a database it lacks gets the one OpsCrew pins. */
export type KubernetesDatabaseImages = Readonly<Record<string, string>>;

/** The image of a database in the namespace, and of every job beside it. */
export const databaseImageOf = (service: PlanService, images: KubernetesDatabaseImages): string =>
  images[service.name] ?? serviceImageRef(service);

/** The objects of one database, in no particular order. */
function renderDatabase(
  plan: DeployPlan,
  service: PlanService,
  images: KubernetesDatabaseImages,
): K8sObject[] {
  const target = kubernetesTarget(plan);
  const volume = target.databaseVolumes?.[service.name];
  const [data, ...more] = dataDirs(serviceSpec(service.kind));
  const facts = kubernetesDatabaseFacts(service);
  if (
    volume === undefined ||
    data === undefined ||
    more.some(([, folder]) => !facts.writable.includes(folder))
  ) {
    throw new OpsCrewError("INTERNAL", `The plan has no volume for ${service.name}.`);
  }
  checkServiceVersion(plan, service, serviceSpec(service.kind));
  const { port } = serviceSpec(service.kind);
  const name = k8sDatabaseName(plan, service);
  const labels = databaseLabels(plan, service);
  const metadata = { name, namespace: target.namespace, labels };
  const selector = databaseSelector(plan, service);
  const steps = serviceSpec(service.kind).init?.(renderContext(plan, service)) ?? [];
  const setup = steps.length === 0 ? undefined : setupScript(facts.ready, steps);

  const [, mountPath] = data;
  const folder = `${mountPath}/${facts.dataFolder}`;
  const nodeArch = facts.onlyOn?.(service);
  const shared = {
    image: databaseImageOf(service, images),
    env: databaseEnvironment(plan, service, folder),
    envFrom: [{ secretRef: { name } }],
    // The end of its log then says in the Pod's status why it stopped.
    terminationMessagePolicy: "FallbackToLogsOnError",
    securityContext: { ...containerSecurityContext(), readOnlyRootFilesystem: true },
  };
  const mayReach: K8sComponent[] = [
    ...APP_COMPONENTS,
    ...(plan.snapshots?.drills?.schedule === undefined ? [] : ["drill-dump" as const]),
  ];
  const scratch = (path: string) => ({
    name: `scratch-${facts.writable.indexOf(path)}`,
    mountPath: path,
  });
  const containers: Record<string, unknown>[] = [
    {
      name: "database",
      ...shared,
      command: asWritten(facts.command({ plan, service, folder })),
      ports: [{ name: "database", containerPort: port, protocol: "TCP" }],
      // No liveness probe: a database that stops ends its container, and one that reads its log
      // after a crash isn't ready for a while, which a restart would only begin again.
      readinessProbe: {
        exec: { command: [...facts.ready] },
        periodSeconds: 5,
        timeoutSeconds: 5,
        failureThreshold: 3,
      },
      resources: containerResources(service.memoryMb),
      volumeMounts: [{ name: "data", mountPath }, ...facts.writable.map(scratch)],
    },
  ];
  if (setup !== undefined) {
    containers.push({
      name: "setup",
      ...shared,
      command: ["sh", `${SETUP_FOLDER}/${SETUP_SCRIPT}`],
      readinessProbe: {
        exec: { command: ["test", "-f", SETUP_DONE] },
        periodSeconds: 10,
        timeoutSeconds: 5,
      },
      resources: {
        requests: { cpu: "10m", memory: `${SETUP_MEMORY_MB}Mi` },
        limits: { cpu: "500m", memory: `${facts.clientMemoryMb}Mi` },
      },
      volumeMounts: [
        { name: "setup", mountPath: SETUP_FOLDER, readOnly: true },
        { name: "setup-tmp", mountPath: "/tmp" },
      ],
    });
  }

  const objects: K8sObject[] = [
    {
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata,
      spec: {
        accessModes: ["ReadWriteOnce"],
        ...(volume.storageClassName === undefined
          ? {}
          : { storageClassName: volume.storageClassName }),
        resources: { requests: { storage: `${volume.sizeGb}Gi` } },
      },
    },
    {
      apiVersion: "apps/v1",
      kind: "StatefulSet",
      metadata,
      spec: {
        serviceName: name,
        replicas: 1,
        // With `OrderedReady`, a Pod that never became ready stays when the plan that broke it is
        // taken back. The field can't change later.
        podManagementPolicy: "Parallel",
        revisionHistoryLimit: 5,
        updateStrategy: { type: "RollingUpdate" },
        selector: { matchLabels: selector },
        template: {
          metadata: {
            labels: { ...labels, ...selector },
            // A Pod reads the steps only when it starts.
            ...(setup === undefined
              ? {}
              : { annotations: { "opscrew.dev/setup-hash": sha256Hex(setup).slice(0, 16) } }),
          },
          spec: {
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            securityContext: {
              ...podSecurityContext(facts.user),
              fsGroup: facts.user.runAsGroup,
              fsGroupChangePolicy: "OnRootMismatch",
            },
            terminationGracePeriodSeconds: facts.stopGraceSeconds,
            // It looks itself up before its Service leads to it, and may ask no DNS.
            ...(facts.callsItself?.(service) === true
              ? { hostAliases: [{ ip: "127.0.0.1", hostnames: [name] }] }
              : {}),
            ...(nodeArch === undefined ? {} : { nodeSelector: { "kubernetes.io/arch": nodeArch } }),
            containers,
            volumes: [
              { name: "data", persistentVolumeClaim: { claimName: name } },
              ...facts.writable.map((path) => ({ name: scratch(path).name, emptyDir: {} })),
              ...(setup === undefined
                ? []
                : [
                    { name: "setup", configMap: { name } },
                    { name: "setup-tmp", emptyDir: {} },
                  ]),
            ],
          },
        },
      },
    },
    {
      apiVersion: "v1",
      kind: "Service",
      metadata,
      spec: {
        // An address that stays when the Pod is replaced: many clients look a name up only once.
        type: "ClusterIP",
        selector,
        ports: [{ name: "database", port, targetPort: "database", protocol: "TCP" }],
      },
    },
    {
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata,
      spec: {
        podSelector: { matchLabels: selector },
        policyTypes: ["Ingress", "Egress"],
        ingress: [
          {
            from: [
              {
                podSelector: {
                  matchLabels: {
                    [K8S_LABELS.app]: plan.app.name,
                    [K8S_LABELS.env]: environmentName(plan),
                  },
                  matchExpressions: [
                    { key: K8S_LABELS.component, operator: "In", values: mayReach },
                  ],
                },
              },
            ],
            ports: [{ protocol: "TCP", port }],
          },
        ],
        // It answers the app and calls nobody.
        egress: [],
      },
    },
  ];
  if (setup !== undefined) {
    objects.push({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata,
      data: { [SETUP_SCRIPT]: setup },
    });
  }
  return objects;
}

/** Where the repository keeps an object of a database. */
export const k8sDatabaseFile = (
  plan: DeployPlan,
  service: Pick<PlanService, "name">,
  kind: K8sObject["kind"],
): string =>
  `${k8sManifestDir(plan)}/db-${sanitizeK8sName(service.name)}-${kind.toLowerCase()}.yaml`;

/** The objects of each database the plan runs in the namespace; none without one. */
export function renderKubernetesDatabases(
  plan: DeployPlan,
  images: KubernetesDatabaseImages = {},
): { service: PlanService; objects: K8sObject[] }[] {
  return kubernetesDatabases(plan).map((service) => ({
    service,
    objects: renderDatabase(plan, service, images),
  }));
}
