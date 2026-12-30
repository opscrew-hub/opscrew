/**
 * Existing Kubernetes cluster deploy target (`target.provider: "kubernetes"`, ADR 0046, Feature
 * 111) and its cross-field plan validation rules (`FR-11101`).
 */
import { z } from "zod";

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
});
export type KubernetesTarget = z.output<typeof KubernetesTargetSchema>;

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
  };
  readonly services: readonly {
    readonly name?: string | undefined;
    readonly kind: string;
    readonly enabled: boolean;
  }[];
  readonly dataEncryption?: unknown;
  readonly servers?: readonly unknown[] | undefined;
  readonly network?: unknown;
  readonly snapshots?: unknown;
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
 * Cross-field plan validation rules for a Kubernetes target (`FR-11101`, ADR 0046):
 * - Refuses in-cluster self-hosted databases (`plan.services`).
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

  // 1. Refuse in-cluster self-hosted databases / backing services.
  for (const [index, service] of plan.services.entries()) {
    if (!service.enabled) continue;
    issue(
      ["services", index],
      `is refused on a Kubernetes target: OpsCrew does not run self-hosted databases or backing services (${service.kind}) inside Kubernetes in this step; keep the database external (on a managed cloud database or an OpsCrew server), list it in externalServices, and remove it from services`,
    );
  }

  // 2. Refuse VPS / host-only top-level fields.
  const hostOnlyFields: readonly [key: keyof KubernetesPlanFields, label: string, why: string][] = [
    ["dataEncryption", "dataEncryption", "LUKS2 disk encryption is for Linux server targets only"],
    ["servers", "servers", "extra VPS servers cannot be attached to a Kubernetes target"],
    ["network", "network", "host WireGuard/mesh networks are for server targets only"],
    ["snapshots", "snapshots", "server snapshot schedules are for server targets only"],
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

  // 3. Refuse deploy.snapshots (host/VPS pre-release database snapshot).
  if (plan.deploy.snapshots !== undefined) {
    issue(
      ["deploy", "snapshots"],
      "is refused on a Kubernetes target: pre-release database snapshots are for server targets with local databases; remove deploy.snapshots",
    );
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
