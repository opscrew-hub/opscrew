/**
 * A database OpsCrew runs in the app's namespace (feature 125, ADR 0046): one Pod of a StatefulSet
 * on a volume of its own. What the catalog doesn't say of a database because only a cluster asks
 * for it is a row of {@link KUBERNETES_DATABASES}.
 */
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  type DeployPlan,
  isKubernetesDatabaseKind,
  type KubernetesDatabaseKind,
  kubernetesDatabases,
  type PlanService,
  postgresImageVariant,
} from "@opscrew/plan-schema";
import {
  checkServiceVersion,
  dataDirs,
  networkPasswords,
  renderContext,
  secretVariables,
  serviceImageRef,
  serviceSecrets,
  serviceSpec,
} from "../catalog";
import { loginsLoadLeft } from "../catalog/postgres-logins";
import { scramVerifier } from "../catalog/scram";
import { shellQuote } from "../runtime/services";
import { environmentName } from "../workflow/shared";
import type { ServiceInitStep } from "../workflow/switch";
import { k8sDatabaseName } from "./names";
import {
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

/** Which database of the plan (the service's name) an object belongs to. */
export const K8S_DATABASE_LABEL = "opscrew.dev/database";

/** What a cluster needs to know of a database besides its entry in the catalog. */
interface KubernetesDatabase {
  /** What its image starts by itself, for a server beside the one of the app. */
  start: readonly string[];
  /** The user and group it runs as. They own its files, so a later image must keep them. */
  user: { runAsUser: number; runAsGroup: number };
  /** The folder of its data in the volume, which it makes itself and so owns. */
  dataFolder: string;
  /** Tells the image where `dataFolder` is. */
  environment: (dataFolder: string) => Record<string, string>;
  /** The folders it writes to besides its data. The rest of its disk is read-only. */
  writable: readonly string[];
  /** Exits 0 once it answers, asked over the Pod's own network, as the setup does. */
  ready: readonly string[];
  /** How long a clean stop may take before Kubernetes kills it. */
  stopGraceSeconds: number;
  /** The only processor its image is built for, when it isn't built for both. */
  onlyOn?: (service: PlanService) => "amd64" | undefined;
  /**
   * What the Job of `opscrew rotate` runs (sh in this image): the passwords of `variables` changed in
   * the database at `host`, from `FROM_<variable>` to `TO_<variable>` of its environment. All of them
   * or none, and nothing when the new ones already work. The Pods' network isn't encrypted, so what
   * it sends is `SET_<variable>`, the {@link stored} form, and never a password as it is.
   */
  passwords: (host: string, variables: readonly string[]) => string;
  /** What the database keeps of a password and takes in its place, made on the user's computer. */
  stored: (password: string) => string;
  /** Prints, with the login of {@link DATABASES} set, how many KiB the app's data at `host` takes. */
  size: (host: string) => string;
  /** How a restore swaps its data. */
  restore: DatabaseSwap;
}

/**
 * How a restore keeps a database's data from before until the snapshot's is whole. Each is sh with
 * the login of {@link DATABASES} set, against the server at `host`.
 */
export interface DatabaseSwap {
  /** Passes once the server takes logins. */
  answers: (host: string) => string;
  /** Prints, in KiB, what its volume has free and what the app's data takes: `<free> <used>`. */
  room: (host: string) => string;
  /** Prints the name of any data a restore set aside, one on a line. */
  left: (host: string) => string;
  /** Sets the app's data aside as `name`, with an empty database in its place. */
  aside: (host: string, name: string) => string;
  /** Puts the data that is aside as `name` back over whatever is in its place; nothing when none is. */
  back: (host: string, name: string) => string;
  /** Deletes the data that is aside as `name`; nothing when none is. */
  done: (host: string, name: string) => string;
  /** What the user runs in the database's own container to save data that is aside, and to delete it. */
  byHand: (name: string) => { save: string; drop: string };
}

const SET_ASIDE = "opscrew_before_";

/**
 * What the app's data is called while the restore `run` loads another in its place. Each restore has a
 * name of its own, so it never puts back or deletes what an earlier one left.
 */
export const setAsideName = (run: string): string =>
  `${SET_ASIDE}${run.toLowerCase().replace(/[^a-z0-9]/g, "")}`;

/** psql as the superuser on the server's own database `postgres`, each of `sql` by itself. */
const psqlEach = (host: string, sql: readonly string[], flags = "") =>
  `psql -X -q${flags} -h ${host} -U app -d postgres -v ON_ERROR_STOP=1 ${sql.map((one) => `-c ${shellQuote(one)}`).join(" ")}`;

const POSTGRES_SWAP: DatabaseSwap = {
  answers: (host) => psqlEach(host, ["SELECT 1"]),
  // The server asks for its own disk: no other Pod has the volume.
  room: (host) =>
    psqlEach(
      host,
      [
        "CREATE TEMP TABLE room (line text)",
        `COPY room FROM PROGRAM 'df -Pk "$PGDATA" | tail -n 1'`,
        "SELECT split_part(regexp_replace(line, ' +', ' ', 'g'), ' ', 4) || ' ' || pg_database_size('app') / 1024 FROM room",
      ],
      " -At",
    ),
  left: (host) =>
    psqlEach(
      host,
      [`SELECT datname FROM pg_database WHERE starts_with(datname, '${SET_ASIDE}') ORDER BY 1`],
      " -At",
    ),
  aside: (host, name) =>
    psqlEach(
      host,
      [
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'app'",
        `ALTER DATABASE app RENAME TO ${name}`,
        "CREATE DATABASE app TEMPLATE template0",
      ],
      " -o /dev/null",
    ),
  back: (host, name) =>
    `there="$(${psqlEach(host, [`SELECT count(*) FROM pg_database WHERE datname = '${name}'`], " -At")})" && { [ "$there" = 0 ] || ${psqlEach(host, ["DROP DATABASE IF EXISTS app WITH (FORCE)", `ALTER DATABASE ${name} RENAME TO app`])}; } && ${loginsLoadLeft(host)}`,
  done: (host, name) =>
    // Only with the app's own there: a swap cut between its two steps has all of the data aside.
    `there="$(${psqlEach(host, ["SELECT count(*) FROM pg_database WHERE datname = 'app'"], " -At")})" && [ "$there" = 1 ] && ${psqlEach(
      host,
      ["SET client_min_messages = warning", `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`],
    )}`,
  byHand: (name) => ({
    save: `pg_dump -U app -Fc ${name}`,
    drop: `dropdb -U app ${name}`,
  }),
};

/** The databases OpsCrew runs in a cluster, each proven there by a container test. */
export const KUBERNETES_DATABASES: Readonly<Record<KubernetesDatabaseKind, KubernetesDatabase>> = {
  postgres: {
    start: ["docker-entrypoint.sh", "postgres"],
    // `postgres` in the Alpine images. The Debian one (pgvector) calls 999 that, and runs as any
    // user: with 70 for all three, an extension that changes the image finds the files its own.
    user: { runAsUser: 70, runAsGroup: 70 },
    // The volume's own folder belongs to root and may hold `lost+found`: initdb refuses both.
    dataFolder: "pgdata",
    environment: (dataFolder) => ({ PGDATA: dataFolder }),
    writable: ["/var/run/postgresql", "/tmp"],
    // During the image's first start, the server it sets the data up with has only a socket.
    ready: ["pg_isready", "-q", "-h", "127.0.0.1", "-U", "app", "-d", "app"],
    // A stop writes what is in memory to the disk first.
    stopGraceSeconds: 120,
    onlyOn: (service) => (postgresImageVariant(service) === "postgis" ? "amd64" : undefined),
    passwords: networkPasswords,
    stored: scramVerifier,
    size: (host) => psqlEach(host, ["SELECT pg_database_size('app') / 1024"], " -At"),
    restore: POSTGRES_SWAP,
  },
};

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
/** The setup's memory limit: a shell and one client of the database at a time. */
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
  if (volume === undefined || data === undefined || more.length > 0) {
    throw new OpsCrewError("INTERNAL", `The plan has no volume for ${service.name}.`);
  }
  checkServiceVersion(plan, service, serviceSpec(service.kind));
  const facts = kubernetesDatabaseFacts(service);
  const { port } = serviceSpec(service.kind);
  const name = k8sDatabaseName(plan, service);
  const labels = databaseLabels(plan, service);
  const metadata = { name, namespace: target.namespace, labels };
  const selector = databaseSelector(plan, service);
  const steps = serviceSpec(service.kind).init?.(renderContext(plan, service)) ?? [];
  const setup = steps.length === 0 ? undefined : setupScript(facts.ready, steps);

  const [, mountPath] = data;
  const nodeArch = facts.onlyOn?.(service);
  const shared = {
    image: databaseImageOf(service, images),
    env: databaseEnvironment(plan, service, `${mountPath}/${facts.dataFolder}`),
    envFrom: [{ secretRef: { name } }],
    // The end of its log then says in the Pod's status why it stopped.
    terminationMessagePolicy: "FallbackToLogsOnError",
    securityContext: { ...containerSecurityContext(), readOnlyRootFilesystem: true },
  };
  const mayReach: K8sComponent[] = [
    ...APP_COMPONENTS,
    ...(plan.snapshots?.drills?.schedule === undefined ? [] : ["drill-dump" as const]),
  ];
  const scratch = (folder: string) => ({
    name: `scratch-${facts.writable.indexOf(folder)}`,
    mountPath: folder,
  });
  const containers: Record<string, unknown>[] = [
    {
      name: "database",
      ...shared,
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
        limits: { cpu: "500m", memory: `${SETUP_MEMORY_MB}Mi` },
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
            ...(nodeArch === undefined ? {} : { nodeSelector: { "kubernetes.io/arch": nodeArch } }),
            containers,
            volumes: [
              { name: "data", persistentVolumeClaim: { claimName: name } },
              ...facts.writable.map((folder) => ({ name: scratch(folder).name, emptyDir: {} })),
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
