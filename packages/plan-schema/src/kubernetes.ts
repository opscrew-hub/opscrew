/**
 * Existing Kubernetes cluster deploy target (`target.provider: "kubernetes"`, ADR 0046, Feature
 * 111) and its cross-field plan validation rules (`FR-11101`).
 */
import { z } from "zod";
import {
  ComponentNameSchema,
  type PlanService,
  postgresLogins,
  postgresPooler,
  postgresReplica,
} from "./components";

/**
 * The databases OpsCrew runs in the app's namespace (feature 125). Each has a row in iac-templates'
 * table of facts, which is keyed by this list, and passed the container tests there.
 */
export const KUBERNETES_DATABASE_KINDS = [
  "postgres",
  "mysql",
  "mariadb",
  "mongodb",
  "valkey",
] as const satisfies PlanService["kind"][];
export type KubernetesDatabaseKind = (typeof KUBERNETES_DATABASE_KINDS)[number];

/** True for a database OpsCrew can run in the app's namespace. */
export const isKubernetesDatabaseKind = (kind: string): kind is KubernetesDatabaseKind =>
  KUBERNETES_DATABASE_KINDS.some((supported) => supported === kind);

/** The longest name of a database in a cluster, whose objects are named after the app and it. */
export const KUBERNETES_DATABASE_NAME_MAX = 20;

/** Supported Kubernetes cluster distributions / managed services. */
export const KUBERNETES_CLUSTER_KINDS = ["eks", "gke", "aks", "doks", "k3s", "other"] as const;
export const KubernetesClusterKindSchema = z.enum(KUBERNETES_CLUSTER_KINDS);
export type KubernetesClusterKind = z.infer<typeof KubernetesClusterKindSchema>;

/** The clusters a pipeline logs in to with its own OIDC token, through the cloud that runs them. */
const CLOUD_LOGIN_CLUSTERS = ["eks", "gke", "aks"] as const satisfies KubernetesClusterKind[];

/** True for a cluster whose cloud gives the pipeline a login for an hour, in place of a token. */
export const isCloudLoginCluster = (
  kind: string | undefined,
): kind is (typeof CLOUD_LOGIN_CLUSTERS)[number] =>
  CLOUD_LOGIN_CLUSTERS.some((cluster) => cluster === kind);

/** DNS-1123 label pattern for Kubernetes Namespace names (1–63 lower-case alphanumeric or `-`). */
export const KUBERNETES_NAMESPACE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** DNS-1123 subdomain pattern for Kubernetes resource names such as IngressClass and Secret names. */
export const KUBERNETES_SUBDOMAIN_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** Maximum HPA replica count allowed by OpsCrew's bounded autoscaling schema. */
export const KUBERNETES_HPA_MAX_REPLICAS = 50;

/** Default CPU utilization target (%) when an HPA specifies neither CPU nor memory target. */
export const DEFAULT_KUBERNETES_HPA_TARGET_CPU_PERCENT = 70;

/** Default HPA scale-down stabilization window in seconds (matches Kubernetes default). */
export const DEFAULT_KUBERNETES_HPA_SCALE_DOWN_STABILIZATION_SECONDS = 300;

/** Validated Kubernetes namespace name (DNS-1123 label). */
export const KubernetesNamespaceSchema = z.string().regex(KUBERNETES_NAMESPACE_PATTERN, {
  message:
    "must be a valid Kubernetes namespace (DNS-1123 label: 1-63 lower-case letters, digits or hyphens, starting and ending with a letter or digit)",
});

/** Validated Kubernetes DNS-1123 subdomain resource name (e.g. IngressClass or TLS Secret name). */
export const KubernetesSubdomainSchema = z.string().regex(KUBERNETES_SUBDOMAIN_PATTERN, {
  message:
    "must be a valid Kubernetes resource name (lower-case letters, digits, hyphens or dots, up to 253 characters)",
});

/**
 * Native Kubernetes `HorizontalPodAutoscaler` (`autoscaling/v2`) bounds on a Kubernetes target
 * (FR-11101, FR-11107).
 */
export const KubernetesHpaSchema = z
  .strictObject({
    /** Minimum pod replicas the HPA keeps running (`1 <= minReplicas <= maxReplicas <= 50`). */
    minReplicas: z
      .int({ error: "must be a whole number from 1 to 50" })
      .min(1, { error: "must be at least 1" })
      .max(KUBERNETES_HPA_MAX_REPLICAS, {
        error: `must be at most ${KUBERNETES_HPA_MAX_REPLICAS}`,
      }),
    /** Maximum pod replicas the HPA may scale up to (`minReplicas <= maxReplicas <= 50`). */
    maxReplicas: z
      .int({ error: "must be a whole number from 1 to 50" })
      .min(1, { error: "must be at least 1" })
      .max(KUBERNETES_HPA_MAX_REPLICAS, {
        error: `must be at most ${KUBERNETES_HPA_MAX_REPLICAS}`,
      }),
    /** Target average CPU utilization percentage (1–100). Defaults to 70% when no metric is set. */
    targetCpuPercent: z
      .int({ error: "must be a whole number from 1 to 100" })
      .min(1, { error: "must be at least 1" })
      .max(100, { error: "must be at most 100" })
      .optional(),
    /** Target average memory utilization percentage (1–100). */
    targetMemoryPercent: z
      .int({ error: "must be a whole number from 1 to 100" })
      .min(1, { error: "must be at least 1" })
      .max(100, { error: "must be at most 100" })
      .optional(),
    /** Scale-down stabilization window in seconds (1–3600; Kubernetes default 300). */
    scaleDownStabilizationSeconds: z
      .int({ error: "must be a positive whole number of seconds (1 to 3600)" })
      .min(1, { error: "must be at least 1 second" })
      .max(3600, { error: "must be at most 3600 seconds" })
      .optional(),
  })
  .superRefine((hpa, ctx) => {
    if (hpa.maxReplicas < hpa.minReplicas) {
      ctx.addIssue({
        code: "custom",
        path: ["maxReplicas"],
        message: `must be greater than or equal to minReplicas (${hpa.minReplicas})`,
      });
    }
  });
export type KubernetesHpa = z.output<typeof KubernetesHpaSchema>;

/** The volume of a database OpsCrew runs in the app's namespace (feature 125). */
export const KubernetesDatabaseVolumeSchema = z.strictObject({
  /** Its size in GiB. It can grow later where the storage class allows it, and never shrinks. */
  sizeGb: z
    .int({ error: "must be a whole number of GiB from 1 to 16384" })
    .min(1, { error: "must be at least 1 GiB" })
    .max(16_384, { error: "must be at most 16384 GiB" }),
  /** The cluster's storage class; absent: the cluster's default. It can't change later. */
  storageClassName: KubernetesSubdomainSchema.optional(),
});
export type KubernetesDatabaseVolume = z.output<typeof KubernetesDatabaseVolumeSchema>;

/**
 * Deploy target for a single namespace in an existing Kubernetes cluster the user already runs
 * (ADR 0046, Feature 111). OpsCrew never creates, upgrades, or sizes cluster nodes.
 */
export const KubernetesTargetSchema = z.strictObject({
  provider: z.literal("kubernetes"),
  mode: z.literal("kubernetes").default("kubernetes"),
  /** Single namespace the app owns in the cluster (DNS-1123 label). */
  namespace: KubernetesNamespaceSchema,
  /** Cluster distribution or managed service (`eks`, `gke`, `aks`, `doks`, `k3s`, or `other`). */
  clusterKind: KubernetesClusterKindSchema,
  /**
   * User-supplied `IngressClass` name; omit to rely on the cluster's default `IngressClass`.
   * OpsCrew never hardcodes `nginx`.
   */
  ingressClassName: KubernetesSubdomainSchema.optional(),
  /** Optional annotations merged onto the generated `Ingress` manifest. */
  ingressAnnotations: z
    .record(z.string().min(1, { message: "annotation key must not be empty" }), z.string())
    .optional(),
  /** Existing or Cloudflare Origin CA `kubernetes.io/tls` Secret name for Ingress TLS. */
  tlsSecretName: KubernetesSubdomainSchema.optional(),
  /**
   * Render a namespace `NetworkPolicy` (default `true`). Enforcement depends on the cluster's CNI
   * plugin.
   */
  networkPolicy: z.boolean().default(true),
  /** Optional in-namespace `cloudflared` tunnel `Deployment` for private/NAT clusters. */
  tunnel: z.literal("cloudflare").optional(),
  /** Native Kubernetes `HorizontalPodAutoscaler` (`autoscaling/v2`) bounds. */
  hpa: KubernetesHpaSchema.optional(),
  /** The volume of each database in `services`, by the service's name (feature 125). */
  databaseVolumes: z.record(ComponentNameSchema, KubernetesDatabaseVolumeSchema).optional(),
});
export type KubernetesTarget = z.output<typeof KubernetesTargetSchema>;

/** Storage classes that keep a volume on one node's own disk. */
const NODE_BOUND_STORAGE_CLASSES: readonly string[] = ["local-path"];

/** The default class of the kinds of cluster whose one is node-bound, unless their owner changed it. */
const NODE_BOUND_DEFAULTS: Partial<Record<KubernetesClusterKind, string>> = { k3s: "local-path" };

/** The class that ties `volume` to one node, when it is known to; else `undefined`. */
export function nodeBoundClass(
  target: Pick<KubernetesTarget, "clusterKind">,
  volume: KubernetesDatabaseVolume,
): string | undefined {
  const name = volume.storageClassName ?? NODE_BOUND_DEFAULTS[target.clusterKind];
  return name !== undefined && NODE_BOUND_STORAGE_CLASSES.includes(name) ? name : undefined;
}

/** The subset of a `DeployPlan` inspected by {@link checkKubernetesTarget}. */
export interface KubernetesPlanFields {
  readonly app: {
    readonly port?: number | undefined;
    readonly memoryMb?: number | undefined;
    readonly replicas?: number | undefined;
    readonly single?: true | undefined;
  };
  readonly dns: {
    readonly provider: string;
    readonly domain?: string | undefined;
  };
  readonly deploy: {
    readonly snapshots?: boolean | undefined;
    readonly keepSnapshots?: number | undefined;
    readonly snapshotStop?: readonly string[] | undefined;
  };
  readonly services: readonly PlanService[];
  readonly dataEncryption?: unknown;
  readonly servers?: readonly unknown[] | undefined;
  readonly network?: unknown;
  readonly snapshots?:
    | {
        readonly schedule?:
          | {
              readonly keep?: number | undefined;
              readonly stop?: readonly string[] | undefined;
            }
          | undefined;
        readonly offsite?: unknown;
        readonly drills?: { readonly schedule?: unknown } | undefined;
      }
    | undefined;
  readonly scaling?:
    | {
        readonly pool?: unknown;
        readonly crashLoopRollback?: unknown;
        readonly loadBalancer?: unknown;
        readonly autoscale?: unknown;
        readonly workerAutoscale?: unknown;
        readonly canary?: unknown;
      }
    | undefined;
  readonly tuning?: unknown;
  readonly adminPorts?: unknown;
  readonly gameServer?: unknown;
  readonly mailServer?: unknown;
  readonly gitea?: unknown;
  readonly headscale?: unknown;
  readonly portainer?: unknown;
  readonly companions?: unknown;
  readonly storage?: unknown;
}

/**
 * The enabled services OpsCrew runs as databases in the app's namespace (feature 125), in the plan's
 * order; none on any other target.
 */
export function kubernetesDatabases(plan: {
  readonly target: { readonly provider: string };
  readonly services: readonly PlanService[];
}): PlanService[] {
  if (plan.target.provider !== "kubernetes") return [];
  return plan.services.filter(
    (service) => service.enabled && isKubernetesDatabaseKind(service.kind),
  );
}

type Refuse = (path: (string | number)[], message: string) => void;

/** What a database in the cluster can't have, and its volume (feature 125). */
function checkKubernetesDatabases(
  target: KubernetesTarget,
  plan: KubernetesPlanFields,
  issue: Refuse,
): void {
  for (const [index, service] of plan.services.entries()) {
    if (!service.enabled) continue;
    const at = ["services", index];
    if (!isKubernetesDatabaseKind(service.kind)) {
      issue(
        at,
        `is refused on a Kubernetes target: inside Kubernetes, OpsCrew runs self-hosted databases of kind ${KUBERNETES_DATABASE_KINDS.join(", ")} only, not ${service.kind}; keep it external (on a managed cloud service or an OpsCrew server), list it in externalServices, and remove it from services`,
      );
      continue;
    }
    if (service.name.length > KUBERNETES_DATABASE_NAME_MAX) {
      issue(
        [...at, "name"],
        `is too long for a database in a cluster, whose objects are named after the app and it; use at most ${KUBERNETES_DATABASE_NAME_MAX} characters`,
      );
    }
    if (postgresPooler(service)) {
      issue(
        [...at, "options", "pooler"],
        "is refused on a Kubernetes target: OpsCrew runs no PgBouncer in a cluster; remove pooler, poolSize and maxClients, and limit the connections in the app's own pool",
      );
    }
    if (postgresReplica(service) !== undefined) {
      issue(
        [...at, "replica"],
        "is refused on a Kubernetes target: a database there is one copy, with no standby and no failover; remove replica, or keep the database outside the cluster if the app can't be down",
      );
    }
    if (service.kind === "postgres" && !postgresLogins(service)) {
      issue(
        [...at, "options", "logins"],
        'must be "separate" on a Kubernetes target, so the app never logs in as the owner of its tables; add logins: separate',
      );
    }
    if (target.databaseVolumes?.[service.name] === undefined) {
      issue(
        ["target", "databaseVolumes", service.name],
        `is missing: the database "${service.name}" needs a volume in the cluster; set its size, for example sizeGb: 10, and a storageClassName if it isn't to be the cluster's default`,
      );
    }
  }
  for (const name of Object.keys(target.databaseVolumes ?? {})) {
    if (plan.services.some((service) => service.name === name)) continue;
    issue(
      ["target", "databaseVolumes", name],
      `names no service of the plan ("${name}"); remove it. A volume that is already in the cluster stays there`,
    );
  }
}

/**
 * The snapshot settings of a cluster with a database of OpsCrew's (feature 125). A cluster keeps no
 * copy of its own, so the settings about copies beside the data mean nothing there.
 */
function checkKubernetesSnapshots(plan: KubernetesPlanFields, issue: Refuse): void {
  const { deploy, snapshots } = plan;
  const counted =
    "no snapshot stays in the cluster, so none is counted there: snapshots.offsite.days says how long copies stay";
  const stopped = "every database OpsCrew runs in a cluster is copied while it runs";
  const settings: [path: string[], value: unknown, why: string][] = [
    [["deploy", "keepSnapshots"], deploy.keepSnapshots, counted],
    [["snapshots", "schedule", "keep"], snapshots?.schedule?.keep, counted],
    [["deploy", "snapshotStop"], deploy.snapshotStop, stopped],
    [["snapshots", "schedule", "stop"], snapshots?.schedule?.stop, stopped],
    [
      ["snapshots", "drills", "schedule"],
      snapshots?.drills?.schedule,
      "OpsCrew runs no restore drill on a schedule in a cluster; run one by hand with `opscrew snapshot drill`",
    ],
  ];
  for (const [path, value, why] of settings) {
    if (value === undefined) continue;
    issue(path, `is refused on a Kubernetes target: ${why}; remove ${path.join(".")}`);
  }
  if (snapshots?.offsite !== undefined) return;
  const taken: [path: string[], on: boolean][] = [
    [["snapshots", "schedule"], snapshots?.schedule !== undefined],
    [["deploy", "snapshots"], deploy.snapshots === true],
  ];
  for (const [path, on] of taken) {
    if (!on) continue;
    issue(
      path,
      `needs snapshots.offsite on a Kubernetes target: no snapshot stays in the cluster, so it must have somewhere to go; turn the copies on with \`opscrew snapshot offsite on\`, or remove ${path.join(".")}`,
    );
  }
}

/**
 * Cross-field plan validation rules for a Kubernetes target (`FR-11101`, ADR 0046):
 * - Refuses every service OpsCrew can't run in the namespace, and asks a volume of each it can.
 * - Refuses VPS/host-only fields.
 * - Enforces HPA resource derivability and mutual exclusion with fixed `app.replicas`.
 * - Requires Cloudflare DNS + domain when `target.tunnel: "cloudflare"` is set.
 */
export function checkKubernetesTarget(
  target: KubernetesTarget,
  plan: KubernetesPlanFields,
  ctx: z.RefinementCtx,
): void {
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });

  // 1. Databases in the namespace (feature 125), and no other service.
  checkKubernetesDatabases(target, plan, issue);

  // 2. Refuse VPS / host-only top-level fields.
  const hostOnlyFields: readonly [key: keyof KubernetesPlanFields, label: string, why: string][] = [
    ["dataEncryption", "dataEncryption", "LUKS2 disk encryption is for Linux server targets only"],
    ["servers", "servers", "extra VPS servers cannot be attached to a Kubernetes target"],
    ["network", "network", "host WireGuard/mesh networks are for server targets only"],
    ["tuning", "tuning", "kernel and host service tuning is for server targets only"],
    ["adminPorts", "adminPorts", "host firewall admin ports are for server targets only"],
    ["gameServer", "gameServer", "game server targets are supported only on Linux servers"],
    ["mailServer", "mailServer", "mailcow mail servers run on dedicated Linux servers only"],
    ["gitea", "gitea", "the Gitea add-on runs on server or Swarm targets only"],
    ["headscale", "headscale", "the Headscale add-on runs on server or Swarm targets only"],
    ["portainer", "portainer", "the Portainer CE add-on runs on server targets only"],
    [
      "companions",
      "companions",
      "Docker Compose companions are not supported on Kubernetes targets",
    ],
    [
      "storage",
      "storage",
      "host/Compose persistent storage is not supported on Kubernetes targets",
    ],
  ];
  for (const [key, label, why] of hostOnlyFields) {
    if (plan[key] !== undefined) {
      issue([label], `is refused on a Kubernetes target: ${why}; remove ${label}`);
    }
  }

  // 3. Snapshots: only of a database in the namespace, and only to a place outside the cluster.
  if (plan.services.some(({ enabled, kind }) => enabled && isKubernetesDatabaseKind(kind))) {
    checkKubernetesSnapshots(plan, issue);
  } else {
    const nothing =
      "is refused on a Kubernetes target without a database of OpsCrew's in the cluster: there is nothing to copy";
    if (plan.snapshots !== undefined) issue(["snapshots"], `${nothing}; remove snapshots`);
    if (plan.deploy.snapshots !== undefined) {
      issue(["deploy", "snapshots"], `${nothing}; remove deploy.snapshots`);
    }
  }

  // 4. Refuse non-HPA scaling fields (VPS/edge load balancer, 058 autoscaler, canary, pool).
  if (plan.scaling !== undefined) {
    const refusedScaling: readonly [
      field: keyof NonNullable<KubernetesPlanFields["scaling"]>,
      why: string,
    ][] = [
      ["pool", "on-demand VPS server pools are for server targets only"],
      ["crashLoopRollback", "the server crash-loop rollback controller is for server targets only"],
      [
        "loadBalancer",
        "VPS/edge load balancers are for server targets only; use Ingress or a Service",
      ],
      [
        "autoscale",
        "OpsCrew's VPS autoscaler is not used on Kubernetes; configure target.hpa instead",
      ],
      ["workerAutoscale", "OpsCrew's VPS worker autoscaler is not used on Kubernetes"],
      ["canary", "Compose/edge canary rollouts are for server targets only"],
    ];
    for (const [field, why] of refusedScaling) {
      if (plan.scaling[field] !== undefined) {
        issue(
          ["scaling", field],
          `is refused on a Kubernetes target: ${why}; remove scaling.${field}`,
        );
      }
    }
  }

  // 5. Tunnel requires a Cloudflare-managed domain.
  if (
    target.tunnel === "cloudflare" &&
    (plan.dns.provider !== "cloudflare" || plan.dns.domain === undefined)
  ) {
    issue(
      ["target", "tunnel"],
      'can be "cloudflare" only with a domain on Cloudflare (dns.provider "cloudflare" with dns.domain): the in-namespace cloudflared tunnel serves the app on that domain',
    );
  }

  // 6. Fixed replicas cannot exceed 1 when app.single is true.
  if (plan.app.single === true && plan.app.replicas !== undefined && plan.app.replicas > 1) {
    issue(
      ["app", "replicas"],
      "can't be more than 1 when app.single is true: app.single forbids running more than one copy of the web process; set app.replicas to 1, remove app.replicas, or remove app.single",
    );
  }

  // 7. HPA rules: omit app.replicas, require derivable container resources and a scalable web Deployment.
  if (target.hpa !== undefined) {
    if (plan.app.replicas !== undefined) {
      issue(
        ["app", "replicas"],
        "is refused when target.hpa is set: Kubernetes HPA owns Deployment.spec.replicas, so setting fixed app.replicas would fight the autoscaler; remove app.replicas or remove target.hpa",
      );
    }
    if (plan.app.port === undefined) {
      issue(
        ["target", "hpa"],
        "requires a web service (app.port) to autoscale; remove target.hpa or set app.port",
      );
    }
    if (plan.app.single === true) {
      issue(
        ["target", "hpa"],
        "is refused when app.single is true: app.single forbids running more than one copy of the web process; remove target.hpa or app.single",
      );
    }
    if (plan.app.memoryMb === undefined || plan.app.memoryMb <= 0) {
      issue(
        ["target", "hpa"],
        "requires positive container resources (app.memoryMb) so OpsCrew can render mandatory resources.requests for HPA; set app.memoryMb to a positive integer",
      );
    }
  }
}
