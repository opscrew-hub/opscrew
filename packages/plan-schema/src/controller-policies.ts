/**
 * Policy input schemas for bounded autoscaling and one-time crash-loop rollback (Feature 058)
 * and bounded Docker Swarm autoscaling (Feature 113, ADR 0042 Swarm amendment).
 *
 * `CrashLoopRollbackPolicySchema` (`scaling.crashLoopRollback`), `AutoscalePolicySchema`
 * (`scaling.autoscale`), `WorkerAutoscalePolicySchema` (`scaling.workerAutoscale`), and
 * `SwarmAutoscalePolicySchema` (`scaling.swarmAutoscale`) are attached to `DeployPlanSchema`
 * alongside their installers (ADR 0042 D12).
 */
import { listText } from "@opscrew/core";
import { z } from "zod";
import { hasCompanions } from "./companions";
import { APP_SERVER, ServerNameSchema } from "./components";
import { CommandLineSchema, onOneServer } from "./enums";
import { AppNameSchema, EnvironmentNameSchema } from "./names";
import { replicasOn, servicesOn } from "./placement";
import type { DeployPlan } from "./plan";
import { poolIssues } from "./pool";
import { storageVolumesOf } from "./storage-volumes";

/** Conservative default cooldown (seconds) between scaling actions. */
export const DEFAULT_AUTOSCALE_COOLDOWN_SECONDS = 300;

/** Default duration (seconds) a metric must stay past a threshold before triggering. */
export const DEFAULT_TRIGGER_SUSTAINED_SECONDS = 60;

/** Supported autoscaling trigger metrics. */
export const AUTOSCALE_METRICS = ["cpu_percent", "memory_percent"] as const;
export type AutoscaleMetric = (typeof AUTOSCALE_METRICS)[number];

/** Billing mode set in the hashed autoscaling recipe (ADR 0042 decided point 3). */
export const AUTOSCALE_BILLING_MODES = ["per-copy", "kept"] as const;
export type AutoscaleBillingMode = (typeof AUTOSCALE_BILLING_MODES)[number];

/** Pool lifecycle mode (ADR 0042 D3): `"kept"` (v1 pre-provisioned copies) or `"on-demand"` (v2 cloud pool). */
export const AUTOSCALE_POOL_MODES = ["kept", "on-demand"] as const;
export type AutoscalePoolMode = (typeof AUTOSCALE_POOL_MODES)[number];

/**
 * Immutable OCI image reference pinned by SHA-256 digest (`<repository>@sha256:<64 hex>`).
 * Rejects floating tags such as `repo:latest` and any whitespace or control characters.
 */
export const PinnedReleaseDigestSchema = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9._/-]*[a-z0-9])?@sha256:[0-9a-f]{64}$/,
    "must be a pinned OCI image digest (<repository>@sha256:<64 lowercase hex>)",
  );
export type PinnedReleaseDigest = z.infer<typeof PinnedReleaseDigestSchema>;

/** Extracts the image repository before `@sha256:` from a validated {@link PinnedReleaseDigest}. */
export function imageRepositoryOf(digest: PinnedReleaseDigest): string {
  return digest.slice(0, digest.indexOf("@sha256:"));
}

/** Metric trigger pair (scale out above `scaleOutAbove`, scale in below `scaleInBelow`). */
export const MetricTriggerSchema = z
  .strictObject({
    metric: z.enum(AUTOSCALE_METRICS, {
      error: 'must be "cpu_percent" or "memory_percent": the autoscaler measures nothing else',
    }),
    scaleOutAbove: z.number().finite().positive(),
    scaleInBelow: z.number().finite().nonnegative(),
    /** Minimum consecutive seconds the metric must stay past the threshold (0 = immediate). */
    sustainedSeconds: z.number().int().min(0).max(3600).default(DEFAULT_TRIGGER_SUSTAINED_SECONDS),
  })
  .refine((t) => t.scaleInBelow < t.scaleOutAbove, {
    path: ["scaleInBelow"],
    message: "scaleInBelow must be strictly lower than scaleOutAbove to prevent oscillation",
  });
export type MetricTrigger = z.infer<typeof MetricTriggerSchema>;
export type MetricTriggerInput = z.input<typeof MetricTriggerSchema>;

/**
 * Policy input for the bounded autoscaling evaluator.
 *
 * `statelessCopies` lists the named extra copy servers this policy owns (never `app`, and validated
 * against `plan.app.servers` and non-service servers via {@link checkAutoscalePolicyForPlan}).
 * Total capacity is bounded by `1 + statelessCopies.length` (primary `app` plus the stateless pool).
 * `billing` is set by the hashed recipe (never the run): `"per-copy"` or `"kept"` (ADR 0042 point 3).
 */
export const AutoscalePolicySchema = z
  .strictObject({
    app: AppNameSchema,
    environment: EnvironmentNameSchema,
    poolMode: z.enum(AUTOSCALE_POOL_MODES).default("kept"),
    billing: z.enum(AUTOSCALE_BILLING_MODES).default("per-copy"),
    statelessCopies: z
      .array(ServerNameSchema)
      .min(1, "statelessCopies must name at least one stateless copy server")
      .refine((copies) => !copies.includes(APP_SERVER), {
        message: `statelessCopies must not include the primary "${APP_SERVER}" server`,
      })
      .refine((copies) => new Set(copies).size === copies.length, {
        message: "statelessCopies must not contain duplicate server names",
      }),
    minCopies: z.number().int().min(1).max(50),
    /**
     * At least 2, but 1 with `poolMode: "on-demand"` and `minCopies: 1`: the pool then makes no
     * server for a web copy, and those there go one at a time (with `allowScaleInRemoval`).
     */
    maxCopies: z.number().int().min(1).max(50),
    cooldownSeconds: z
      .number()
      .int()
      .min(60)
      .max(86_400)
      .default(DEFAULT_AUTOSCALE_COOLDOWN_SECONDS),
    triggers: z
      .array(MetricTriggerSchema)
      .min(1)
      .max(5)
      .refine((ts) => new Set(ts.map((t) => t.metric)).size === ts.length, {
        message: "triggers must not repeat the same metric",
      }),
    monthlyBudgetCap: z.strictObject({
      amount: z.number().finite().positive(),
      currency: z.enum(["EUR", "USD"]),
    }),
    allowScaleInRemoval: z.boolean().default(false),
  })
  .refine((r) => r.poolMode !== "on-demand" || r.maxCopies !== 1 || r.minCopies === 1, {
    path: ["maxCopies"],
    message: "maxCopies can be 1 only with minCopies 1, so set minCopies to 1 too",
  })
  .refine((r) => r.maxCopies > r.minCopies || (r.poolMode === "on-demand" && r.maxCopies === 1), {
    path: ["maxCopies"],
    message: "maxCopies must be greater than minCopies",
  })
  .refine((r) => r.maxCopies <= 1 + r.statelessCopies.length, {
    path: ["maxCopies"],
    message:
      "maxCopies cannot exceed 1 + statelessCopies.length (the primary app server plus declared stateless copies)",
  });
export type AutoscalePolicy = z.infer<typeof AutoscalePolicySchema>;
export type AutoscalePolicyInput = z.input<typeof AutoscalePolicySchema>;

/** What a worker's backlog command prints: ready jobs, or the oldest ready job's wait in seconds. */
export const WORKER_BACKLOG_UNITS = ["jobs", "seconds"] as const;
export type WorkerBacklogUnit = (typeof WORKER_BACKLOG_UNITS)[number];

/**
 * The controller's shell reads a threshold as plain digits: a smaller number is written `1e-7`,
 * and finer steps than a millionth mean nothing for a queue.
 */
const BacklogThresholdSchema = z.number().finite().min(0.000001, {
  message:
    "must be at least 0.000001: a backlog is never below 0, so no copy would ever stop; use 1 to scale in on an empty queue",
});

/**
 * How a worker's backlog is read (feature 100): a command in the worker's own image and
 * environment that prints one non-negative number, and the thresholds that number is held against.
 */
export const WorkerBacklogSchema = z
  .strictObject({
    command: CommandLineSchema,
    /** For messages only: the number is compared the same way. */
    unit: z.enum(WORKER_BACKLOG_UNITS),
    scaleOutAbove: BacklogThresholdSchema.max(1_000_000_000),
    scaleInBelow: BacklogThresholdSchema,
    /** Seconds the backlog must stay past a threshold before it counts (0 = at once). */
    sustainedSeconds: z.number().int().min(0).max(3600).default(DEFAULT_TRIGGER_SUSTAINED_SECONDS),
    /** Longest the command may run; a slower one is no reading. */
    timeoutSeconds: z.number().int().min(5).max(30).default(15),
  })
  .refine((b) => b.scaleInBelow < b.scaleOutAbove, {
    path: ["scaleInBelow"],
    message: "must be lower than scaleOutAbove, or copies would start and stop in turn",
  });
export type WorkerBacklog = z.infer<typeof WorkerBacklogSchema>;

const BudgetAmountSchema = z.strictObject({
  amount: z.number().finite().positive(),
  currency: z.enum(["EUR", "USD"]),
});

/** One worker the controller may start and stop copies of (feature 100, plan decisions 1 and 3). */
export const ScaledWorkerSchema = z
  .strictObject({
    /** `processes.workers[].name`; the plan's check says why another process can't scale. */
    worker: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/, { message: "must be the name of one of processes.workers" }),
    /** Servers beside `app` that hold a copy, in the order they start; the last one stops first. */
    copies: z
      .array(ServerNameSchema)
      .min(1, "must name at least one server beside app that runs a copy of the worker")
      .max(49)
      .refine((copies) => !copies.includes(APP_SERVER), {
        message: `must not name "${APP_SERVER}": it always holds the first copy; list only the other servers`,
      })
      .refine((copies) => new Set(copies).size === copies.length, {
        message: "must not name a server twice",
      }),
    /** 0 only when written out: the copy on `app` stops too, and jobs wait for the next reading. */
    minCopies: z.number().int().min(0).max(49).default(1),
    maxCopies: z.number().int().min(1).max(50),
    cooldownSeconds: z
      .number()
      .int()
      .min(60)
      .max(86_400)
      .default(DEFAULT_AUTOSCALE_COOLDOWN_SECONDS),
    backlog: WorkerBacklogSchema,
    /** The most this worker's copies may cost a month, inside the environment's cap. */
    monthlyShare: z.strictObject({
      amount: z.number().finite().nonnegative(),
      currency: z.enum(["EUR", "USD"]),
    }),
    allowScaleInRemoval: z.boolean().default(false),
  })
  .refine((w) => w.maxCopies > w.minCopies, {
    path: ["maxCopies"],
    message: "must be greater than minCopies",
  })
  .refine((w) => w.maxCopies === 1 + w.copies.length, {
    path: ["maxCopies"],
    message:
      "must be 1 + the number of copies (app holds the first copy): change maxCopies, or add or remove a server in copies",
  });
export type ScaledWorker = z.infer<typeof ScaledWorkerSchema>;

/** Policy input for workers that scale on their backlog (`scaling.workerAutoscale`, feature 100). */
export const WorkerAutoscalePolicySchema = z
  .strictObject({
    poolMode: z.enum(AUTOSCALE_POOL_MODES).default("kept"),
    /** The environment's cap, the same as `scaling.autoscale`'s when the web copies scale too. */
    monthlyBudgetCap: BudgetAmountSchema,
    workers: z
      .array(ScaledWorkerSchema)
      .min(1, "must name at least one worker to scale; remove workerAutoscale for none")
      .max(10)
      .refine((ws) => new Set(ws.map((w) => w.worker)).size === ws.length, {
        message: "must not name a worker twice: keep one entry per worker",
      }),
  })
  .superRefine((policy, ctx) => {
    const holder = new Map<string, string>();
    for (const [i, entry] of policy.workers.entries()) {
      if (entry.monthlyShare.currency !== policy.monthlyBudgetCap.currency) {
        ctx.addIssue({
          code: "custom",
          path: ["workers", i, "monthlyShare", "currency"],
          message: `must be ${policy.monthlyBudgetCap.currency}, the currency of monthlyBudgetCap`,
        });
      }
      for (const server of entry.copies) {
        const other = holder.get(server);
        if (other !== undefined && other !== entry.worker) {
          ctx.addIssue({
            code: "custom",
            path: ["workers", i, "copies"],
            message: `"${server}" already holds the copies of worker "${other}": give each scaled worker its own servers`,
          });
        }
        holder.set(server, entry.worker);
      }
    }
  });
export type WorkerAutoscalePolicy = z.infer<typeof WorkerAutoscalePolicySchema>;
export type WorkerAutoscalePolicyInput = z.input<typeof WorkerAutoscalePolicySchema>;

/** A refusal of `scaling.workerAutoscale`, with its path under that field. */
export interface WorkerAutoscaleIssue {
  path: (string | number)[];
  message: string;
}

/** Why a server of the web pool can't hold a worker's copies too. */
const twoPools = (server: string, worker: string) =>
  `"${server}" is one of scaling.autoscale.statelessCopies: a server serves one pool only; give worker "${worker}" its own server`;

/**
 * Checks `scaling.workerAutoscale` against the plan it is in: every worker exists, may run more
 * than once and runs on exactly the servers the recipe names, or on none when the pool creates
 * them; no server serves two pools or holds state; the cap and pool mode are the web autoscaler's
 * when both are set.
 */
export function workerAutoscaleIssues(
  policy: WorkerAutoscalePolicy,
  plan: Pick<DeployPlan, "services" | "servers" | "move"> &
    Partial<Pick<DeployPlan, "processes" | "gameServer" | "scaling" | "companions">> & {
      readonly target: { readonly provider: string };
    },
): WorkerAutoscaleIssue[] {
  const issues: WorkerAutoscaleIssue[] = [];
  const issue = (path: (string | number)[], message: string) => issues.push({ path, message });
  const { target } = plan;
  if ("shares" in target && target.shares !== undefined) {
    issue(
      [],
      "is refused on a shared server (target.shares): Docker access reaches every container on the host; remove scaling.workerAutoscale or use a dedicated server",
    );
  }
  if ("home" in target && target.home !== undefined) {
    issue(
      [],
      "is refused on a home server (target.home): home hosting supports one server only; remove scaling.workerAutoscale",
    );
  }
  if (plan.gameServer !== undefined) {
    issue(
      [],
      "is refused for a game server: its world lives in one process; remove scaling.workerAutoscale",
    );
  }
  if (hasCompanions(plan)) {
    issue(
      [],
      "is refused with companions: they run beside one copy only; remove scaling.workerAutoscale or the companions",
    );
  }
  const web = plan.scaling?.autoscale;
  if (web !== undefined) {
    if (
      web.monthlyBudgetCap.amount !== policy.monthlyBudgetCap.amount ||
      web.monthlyBudgetCap.currency !== policy.monthlyBudgetCap.currency
    ) {
      issue(
        ["monthlyBudgetCap"],
        `must equal scaling.autoscale.monthlyBudgetCap (${web.monthlyBudgetCap.amount} ${web.monthlyBudgetCap.currency}): the environment has one cap`,
      );
    }
    if (web.poolMode !== policy.poolMode) {
      issue(
        ["poolMode"],
        `must equal scaling.autoscale.poolMode ("${web.poolMode}"): change one of them`,
      );
    }
  }
  const webPool = new Set(web?.statelessCopies ?? []);
  const workers = plan.processes?.workers ?? [];
  const cron = plan.processes?.cron ?? [];
  for (const [i, entry] of policy.workers.entries()) {
    const worker = workers.find((w) => w.name === entry.worker);
    if (worker === undefined) {
      if (entry.worker === "release") {
        issue(
          ["workers", i, "worker"],
          'can\'t be "release": the release command runs once per deploy; name one of processes.workers',
        );
      } else if (cron.some((job) => job.name === entry.worker) || entry.worker === "cron") {
        issue(
          ["workers", i, "worker"],
          `can't be cron ("${entry.worker}"): a second copy would run every job twice; name one of processes.workers`,
        );
      } else {
        const names = workers.map((w) => w.name).join(", ");
        issue(
          ["workers", i, "worker"],
          `names no worker of the plan: "${entry.worker}"; ${names === "" ? "add it to processes.workers first" : `use one of ${names}`}`,
        );
      }
      continue;
    }
    if (worker.single) {
      issue(
        ["workers", i, "worker"],
        `can't be "${worker.name}": it is single, a scheduler that must run exactly once; remove this entry`,
      );
      continue;
    }
    if (!worker.enabled) {
      issue(
        ["workers", i, "worker"],
        `can't be "${worker.name}": it is turned off (enabled: false); turn it on or remove this entry`,
      );
      continue;
    }
    const runsOn = new Set(worker.servers ?? []);
    if (policy.poolMode === "on-demand") {
      if (runsOn.size > 0) {
        issue(
          ["workers", i, "copies"],
          `are created on demand, but worker "${worker.name}" also runs on ${listText([...runsOn])}, outside the approved counts: remove servers from the worker, or use poolMode: "kept"`,
        );
      }
      for (const server of entry.copies) {
        if ((plan.servers ?? []).some((s) => s.name === server)) {
          issue(
            ["workers", i, "copies"],
            `"${server}" is already in servers: the pool creates and deletes its own servers; give this copy a name servers doesn't have`,
          );
        }
        if (webPool.has(server)) issue(["workers", i, "copies"], twoPools(server, worker.name));
      }
      continue;
    }
    for (const server of entry.copies) {
      if (!runsOn.has(server)) {
        issue(
          ["workers", i, "copies"],
          `"${server}" is not in the servers of worker "${worker.name}" (${[...runsOn].join(", ") || "none"}): add it there, or remove it from copies`,
        );
        continue;
      }
      if (webPool.has(server)) {
        issue(["workers", i, "copies"], twoPools(server, worker.name));
      }
      const stateful = [
        ...servicesOn(plan, server).map((s) => s.name),
        ...replicasOn(plan, server).map((r) => r.name),
      ];
      if (stateful.length > 0) {
        issue(
          ["workers", i, "copies"],
          `"${server}" holds data (${stateful.join(", ")}): give worker "${worker.name}" a server without a database`,
        );
      }
    }
    for (const server of runsOn) {
      if (!entry.copies.includes(server)) {
        issue(
          ["workers", i, "copies"],
          `must name "${server}" too: worker "${worker.name}" runs there, outside the approved counts; add it to copies, or remove it from the worker's servers`,
        );
      }
    }
  }
  return issues;
}

/** Web replica autoscaling bounds on a Docker Swarm (Feature 113, ADR 0042 Swarm amendment). */
export const SwarmWebAutoscaleSchema = z
  .strictObject({
    minCopies: z.number().int().min(1).max(50),
    maxCopies: z.number().int().min(2).max(50),
    cooldownSeconds: z
      .number()
      .int()
      .min(60)
      .max(86_400)
      .default(DEFAULT_AUTOSCALE_COOLDOWN_SECONDS),
    triggers: z
      .array(MetricTriggerSchema)
      .min(1)
      .max(5)
      .refine((ts) => new Set(ts.map((t) => t.metric)).size === ts.length, {
        message: "triggers must not repeat the same metric",
      }),
    allowScaleInRemoval: z.boolean().default(false),
  })
  .refine((w) => w.maxCopies > w.minCopies, {
    path: ["maxCopies"],
    message: "maxCopies must be greater than minCopies",
  });
export type SwarmWebAutoscale = z.infer<typeof SwarmWebAutoscaleSchema>;
export type SwarmWebAutoscaleInput = z.input<typeof SwarmWebAutoscaleSchema>;

/** Worker replica autoscaling bounds on a Docker Swarm (Feature 113, ADR 0042 Swarm amendment). */
export const SwarmWorkerAutoscaleSchema = z
  .strictObject({
    /** `processes.workers[].name`; single-instance workers, `release`, and `cron` are refused. */
    worker: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/, { message: "must be the name of one of processes.workers" }),
    /** 0..50; 0 allows scaling to zero when the queue is empty. */
    minCopies: z.number().int().min(0).max(50).default(1),
    maxCopies: z.number().int().min(1).max(50),
    cooldownSeconds: z
      .number()
      .int()
      .min(60)
      .max(86_400)
      .default(DEFAULT_AUTOSCALE_COOLDOWN_SECONDS),
    backlog: WorkerBacklogSchema,
    allowScaleInRemoval: z.boolean().default(false),
  })
  .refine((w) => w.maxCopies > w.minCopies, {
    path: ["maxCopies"],
    message: "maxCopies must be greater than minCopies",
  });
export type SwarmWorkerAutoscale = z.infer<typeof SwarmWorkerAutoscaleSchema>;
export type SwarmWorkerAutoscaleInput = z.input<typeof SwarmWorkerAutoscaleSchema>;

/**
 * Policy input for bounded Docker Swarm autoscaling (`scaling.swarmAutoscale`, Feature 113,
 * ADR 0042 Swarm amendment). Scales `deploy.replicas` on `app` and/or named `processes.workers`
 * services on an existing Swarm (`billing: "kept"` only; adding Swarm nodes is out of scope).
 */
export const SwarmAutoscalePolicySchema = z
  .strictObject({
    app: AppNameSchema,
    environment: EnvironmentNameSchema,
    billing: z
      .literal("kept", {
        error:
          'Swarm autoscaling only supports billing: "kept" (containers scale on existing Swarm nodes)',
      })
      .default("kept"),
    monthlyBudgetCap: BudgetAmountSchema,
    web: SwarmWebAutoscaleSchema.optional(),
    workers: z
      .array(SwarmWorkerAutoscaleSchema)
      .min(1, "must name at least one worker to scale; omit workers to scale web only")
      .max(10)
      .refine((ws) => new Set(ws.map((w) => w.worker)).size === ws.length, {
        message: "must not name a worker twice: keep one entry per worker",
      })
      .optional(),
  })
  .refine((p) => p.web !== undefined || (p.workers !== undefined && p.workers.length > 0), {
    path: ["web"],
    message: "must configure at least one of web or workers",
  });
export type SwarmAutoscalePolicy = z.infer<typeof SwarmAutoscalePolicySchema>;
export type SwarmAutoscalePolicyInput = z.input<typeof SwarmAutoscalePolicySchema>;

/** A refusal of `scaling.swarmAutoscale`, with its path under that field. */
export interface SwarmAutoscaleIssue {
  path: (string | number)[];
  message: string;
}

/**
 * Checks `scaling.swarmAutoscale` against the plan it is in (Feature 113, ADR 0042 Swarm
 * amendment): Swarm target required, `app`/`environment` match, and single-instance / `recreate` /
 * local-volume / `mode: host` services refused.
 */
export function swarmAutoscaleIssues(
  policy: SwarmAutoscalePolicy,
  plan: Pick<DeployPlan, "app" | "storage"> &
    Partial<Pick<DeployPlan, "environment" | "processes" | "gameServer">> & {
      readonly deploy: { readonly strategy: string };
      readonly target: { readonly provider: string; readonly swarm?: true | undefined };
    },
): SwarmAutoscaleIssue[] {
  const issues: SwarmAutoscaleIssue[] = [];
  const issue = (path: (string | number)[], message: string) => issues.push({ path, message });
  const isSwarm = plan.target.swarm === true;
  if (!isSwarm) {
    issue(
      [],
      `is only for a Docker Swarm target (target.swarm: true), not "${plan.target.provider}": remove scaling.swarmAutoscale or use scaling.autoscale on servers`,
    );
    return issues;
  }
  const planEnv = plan.environment?.name ?? "prod";
  if (policy.app !== plan.app.name) {
    issue(["app"], `("${policy.app}") does not match the plan's app ("${plan.app.name}")`);
  }
  if (policy.environment !== planEnv) {
    issue(
      ["environment"],
      `("${policy.environment}") does not match the plan's environment ("${planEnv}")`,
    );
  }
  const hasSqlite = plan.storage?.sqlite !== undefined;
  const hasFiles = plan.storage?.files !== undefined;
  const hasLocalVolumes = storageVolumesOf(plan).length > 0;
  const isRecreate = plan.deploy.strategy === "recreate";

  if (policy.web !== undefined) {
    if (hasSqlite) {
      issue(
        ["web"],
        "cannot autoscale web copies with local SQLite storage (storage.sqlite): move data to a database service such as PostgreSQL",
      );
    }
    if (hasFiles) {
      issue(
        ["web"],
        "cannot autoscale web copies with a local kept folder (storage.files): keep files in object storage",
      );
    }
    if (hasLocalVolumes) {
      issue(
        ["web"],
        "cannot autoscale web copies with local persistent volumes (storage.volumes): keep files in object storage",
      );
    }
    if (plan.app.single === true) {
      issue(["web"], "cannot autoscale web copies when app.single is true");
    }
    if (plan.gameServer !== undefined) {
      issue(
        ["web"],
        "cannot autoscale web copies for a game server (gameServer): its world lives in one process",
      );
    }
    if (plan.gameServer === undefined && plan.app.healthCheck !== undefined) {
      issue(
        ["web"],
        "cannot autoscale web copies when the app has no web process (app.healthCheck)",
      );
    }
    if (
      plan.gameServer === undefined &&
      (plan.app.publicPorts ?? []).some((p) => (p.publishMode ?? "host") === "host")
    ) {
      issue(
        ["web"],
        'cannot autoscale web copies when app.publicPorts uses publishMode "host": two copies cannot bind the same host port on one node; set publishMode to "ingress" or remove web autoscaling',
      );
    }
    if (isRecreate) {
      issue(
        ["web"],
        'cannot autoscale web copies with deploy.strategy "recreate": set deploy.strategy to "rolling"',
      );
    }
  }

  if (policy.workers !== undefined) {
    const workers = plan.processes?.workers ?? [];
    const cron = plan.processes?.cron ?? [];
    if (plan.gameServer !== undefined) {
      issue(
        ["workers"],
        "cannot autoscale workers for a game server (gameServer): its world lives in one process",
      );
    }
    if (hasSqlite) {
      issue(
        ["workers"],
        "cannot autoscale workers with local SQLite storage (storage.sqlite): move data to a database service such as PostgreSQL",
      );
    }
    if (hasFiles) {
      issue(
        ["workers"],
        "cannot autoscale workers with a local kept folder (storage.files): keep files in object storage",
      );
    }
    if (hasLocalVolumes) {
      issue(
        ["workers"],
        "cannot autoscale workers with local persistent volumes (storage.volumes): keep files in object storage",
      );
    }
    if (isRecreate) {
      issue(
        ["workers"],
        'cannot autoscale workers with deploy.strategy "recreate": set deploy.strategy to "rolling"',
      );
    }
    for (const [i, entry] of policy.workers.entries()) {
      const worker = workers.find((w) => w.name === entry.worker);
      if (worker === undefined) {
        if (entry.worker === "release") {
          issue(
            ["workers", i, "worker"],
            'can\'t be "release": the release command runs once per deploy; name one of processes.workers',
          );
        } else if (cron.some((job) => job.name === entry.worker) || entry.worker === "cron") {
          issue(
            ["workers", i, "worker"],
            `can't be cron ("${entry.worker}"): a second copy would run every job twice; name one of processes.workers`,
          );
        } else {
          const names = workers.map((w) => w.name).join(", ");
          issue(
            ["workers", i, "worker"],
            `names no worker of the plan: "${entry.worker}"; ${names === "" ? "add it to processes.workers first" : `use one of ${names}`}`,
          );
        }
        continue;
      }
      if (worker.single) {
        issue(
          ["workers", i, "worker"],
          `can't be "${worker.name}": it is single, a scheduler that must run exactly once; remove this entry`,
        );
        continue;
      }
      if (!worker.enabled) {
        issue(
          ["workers", i, "worker"],
          `can't be "${worker.name}": it is turned off (enabled: false); turn it on or remove this entry`,
        );
      }
    }
  }
  return issues;
}

/** Policy input for the one-time crash-loop auto-rollback evaluator (ADR 0042 D7). */
export const CrashLoopRollbackPolicySchema = z.strictObject({
  app: AppNameSchema,
  environment: EnvironmentNameSchema,
  /** Minimum container restarts inside the observation window before triggering rollback. */
  restartThreshold: z.number().int().min(2).max(20).default(3),
  /** Post-deploy observation window in seconds (60s..3600s). */
  observationWindowSeconds: z.number().int().min(60).max(3600).default(300),
  /** Declared source used to resolve the previous known-good release digest (ADR 0042 D7). */
  previousReleaseSource: z.literal("recorded-digest").default("recorded-digest"),
});
export type CrashLoopRollbackPolicy = z.infer<typeof CrashLoopRollbackPolicySchema>;
export type CrashLoopRollbackPolicyInput = z.input<typeof CrashLoopRollbackPolicySchema>;

/** Checks an {@link AutoscalePolicy} against a concrete {@link DeployPlan}. */
export function checkAutoscalePolicyForPlan(
  policy: AutoscalePolicyInput,
  plan: Pick<DeployPlan, "app" | "services" | "servers" | "storage" | "move"> &
    Partial<Pick<DeployPlan, "companions">>,
): { ok: true; policy: AutoscalePolicy } | { ok: false; issues: string[] } {
  const parsed = AutoscalePolicySchema.safeParse(policy);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => `${i.path.join(".") || "policy"}: ${i.message}`),
    };
  }
  const issues: string[] = [];
  if (plan.storage?.sqlite !== undefined) {
    issues.push("statelessCopies: cannot autoscale an app with local SQLite storage");
  }
  if (plan.storage?.files !== undefined) {
    issues.push(
      "statelessCopies: cannot autoscale an app with a local kept folder (storage.files)",
    );
  }
  if (storageVolumesOf(plan).length > 0) {
    issues.push(
      "statelessCopies: cannot autoscale an app with local persistent volumes (storage.volumes)",
    );
  }
  if (hasCompanions(plan)) {
    issues.push("statelessCopies: cannot autoscale an app with companion containers (companions)");
  }
  const webCopies = new Set(plan.app.servers ?? []);
  const persistentServers = new Set((plan.servers ?? []).map((s) => s.name));
  if (parsed.data.poolMode === "on-demand") {
    if (parsed.data.billing !== "per-copy") {
      issues.push('billing: on-demand pools must use billing: "per-copy" (hourly cloud billing)');
    }
    for (const server of parsed.data.statelessCopies) {
      if (persistentServers.has(server)) {
        issues.push(
          `statelessCopies: "${server}" is already in servers: the pool creates and deletes its own servers; give this copy a name servers doesn't have`,
        );
      }
      const hostedServices = servicesOn(plan, server);
      if (hostedServices.length > 0) {
        issues.push(
          `statelessCopies: "${server}" hosts stateful service(s) (${hostedServices.map((s) => s.name).join(", ")}) and cannot be managed as a stateless copy`,
        );
      }
      const hostedReplicas = replicasOn(plan, server);
      if (hostedReplicas.length > 0) {
        issues.push(
          `statelessCopies: "${server}" hosts database replica(s) (${hostedReplicas.map((r) => r.name).join(", ")}) and cannot be managed as a stateless copy`,
        );
      }
    }
  } else {
    for (const server of parsed.data.statelessCopies) {
      if (!webCopies.has(server)) {
        issues.push(
          `statelessCopies: "${server}" is not declared in app.servers (${[...webCopies].join(", ") || "none"})`,
        );
        continue;
      }
      const hostedServices = servicesOn(plan, server);
      if (hostedServices.length > 0) {
        issues.push(
          `statelessCopies: "${server}" hosts stateful service(s) (${hostedServices.map((s) => s.name).join(", ")}) and cannot be managed as a stateless copy`,
        );
      }
      const hostedReplicas = replicasOn(plan, server);
      if (hostedReplicas.length > 0) {
        issues.push(
          `statelessCopies: "${server}" hosts database replica(s) (${hostedReplicas.map((r) => r.name).join(", ")}) and cannot be managed as a stateless copy`,
        );
      }
    }
  }
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return { ok: true, policy: parsed.data };
}

/**
 * Inspected facts required before installing a version 1 scaling controller on a target
 * (ADR 0042 D3, D4, D7, D8, and decided point 4). Isolation facts and alert path are required so
 * missing inspection never counts as clean.
 */
export interface ControllerInstallFacts {
  /** Autoscaling policy being installed (omit when installing crash-loop rollback alone). */
  autoscale?: AutoscalePolicyInput;
  /** Worker scaling being installed with (or without) the web copies' (feature 100). */
  workerAutoscale?: WorkerAutoscalePolicyInput;
  /** Swarm autoscaling policy being installed on a Docker Swarm target (feature 113). */
  swarmAutoscale?: SwarmAutoscalePolicyInput;
  /**
   * Monthly cost of each scaled worker's copy servers in the cap's currency, checked against its
   * `monthlyShare` (0 for own servers already paid for). A worker left out has no known price.
   */
  workerMonthlyCosts?: Readonly<Record<string, number>>;
  /** Crash-loop rollback policy being installed (omit when installing autoscaling alone). */
  crashLoop?: CrashLoopRollbackPolicyInput;
  /** Other apps detected on `app` or any server in `statelessCopies` (D4 isolation check). */
  otherApps: readonly string[];
  /** True when pull-request previews of another environment share `app` or a copy server (D4). */
  sharedWithPreviews: boolean;
  /** True when another app's self-hosted runner runs on `app` or a copy server (D4). */
  otherAppRunner: boolean;
  /** True when the copy-control key's public half appears outside this app's copies or without its forced command (D4). */
  copyKeyMisplaced: boolean;
  /**
   * Whether an alert path is verified active for this environment (D7: 017's check with its key on
   * the server, or 046's server reports).
   */
  hasAlertPath: boolean;
  /**
   * Monthly total of the whole kept pool (every server in the environment, running or not), in the
   * policy's currency (0 for own servers already paid for), checked against `monthlyBudgetCap` (D8).
   * For `poolMode: "on-demand"`, the most it can cost: the environment's fixed cost plus every
   * slot's hourly price for the whole month (`poolMonthlyMost`; amendment of 2026-12-23, point 7).
   */
  fullPoolMonthlyCost?: { amount: number; currency: "EUR" | "USD" };
  /**
   * True only after the provider confirmed that the pool's credential reaches this app's pool and
   * nothing else (`ServerPoolApi.probe`; required with `poolMode: "on-demand"`, ADR 0042 point 13).
   */
  controllerTokenProbed?: boolean;
}

/** Refusals when the kept pool's full monthly cost isn't known to fit the cap (ADR 0042 D8). */
function fullPoolCostIssues(
  cap: AutoscalePolicy["monthlyBudgetCap"],
  cost: ControllerInstallFacts["fullPoolMonthlyCost"],
): string[] {
  if (cost === undefined) {
    return [
      `The kept pool's full monthly cost in ${cap.currency} is required to verify it fits monthlyBudgetCap (${cap.amount} ${cap.currency}).`,
    ];
  }
  if (!Number.isFinite(cost.amount) || cost.amount < 0) {
    return ["The kept pool's full monthly cost must be a finite non-negative amount."];
  }
  if (cost.currency !== cap.currency) {
    return [
      `The kept pool's full monthly cost currency (${cost.currency}) does not match monthlyBudgetCap (${cap.currency}).`,
    ];
  }
  if (cost.amount > cap.amount) {
    return [
      `The kept pool's full monthly cost (${cost.amount.toFixed(2)} ${cost.currency}) exceeds monthlyBudgetCap (${cap.amount} ${cap.currency}).`,
    ];
  }
  return [];
}

/** Refusals of a pool that creates servers: its own rules in the plan, and its token's probe. */
function poolInstallIssues(
  plan: Parameters<typeof controllerInstallIssues>[0],
  facts: ControllerInstallFacts,
): string[] {
  const found = poolIssues({
    ...plan,
    scaling: {
      ...plan.scaling,
      autoscale: AutoscalePolicySchema.optional().safeParse(facts.autoscale).data,
      workerAutoscale: WorkerAutoscalePolicySchema.optional().safeParse(facts.workerAutoscale).data,
    },
  });
  const issues = found.map((i) => `${i.path.join(".")} ${i.message}`);
  if (facts.controllerTokenProbed !== true) {
    issues.push(
      "Installing an on-demand pool requires that its provider confirmed the pool's credential reaches this app's pool and nothing else (Constitution Principle I, ADR 0042).",
    );
  }
  return issues;
}

/**
 * Checks every ADR 0042 version 1 install precondition for a plan and its inspected facts:
 * - target kind (single/multi-server Linux targets only; home server allows crash-loop only);
 * - no preview environment;
 * - D4 isolation: every isolation fact must be inspected (absent values fail closed), no shared
 *   server (`target.shares` or `otherApps`), no shared previews, no other app's runner, no
 *   misplaced copy-control key;
 * - D7 verified alert path required;
 * - policy `app` and `environment` match the plan;
 * - D7 crash-loop policy valid (`recorded-digest` only);
 * - D3/D8/point 4 & 2026-12-27 amendment: autoscaler policy valid against plan,
 *   `plan.scaling.loadBalancer.kind` is `"edge"` (or `"provider"` for kept servers without canary),
 *   and full kept pool monthly cost within `monthlyBudgetCap`.
 *
 * Returns an empty array when installation is allowed, or one plain-English refusal per issue.
 */
export function controllerInstallIssues(
  plan: Pick<
    DeployPlan,
    | "app"
    | "target"
    | "services"
    | "servers"
    | "storage"
    | "move"
    | "environment"
    | "observability"
    | "scaling"
  > &
    Partial<Pick<DeployPlan, "deploy" | "processes" | "gameServer" | "companions" | "network">>,
  facts: ControllerInstallFacts,
): string[] {
  if (
    facts.autoscale === undefined &&
    facts.crashLoop === undefined &&
    facts.workerAutoscale === undefined &&
    facts.swarmAutoscale === undefined
  ) {
    return [
      "Specify at least one controller policy (autoscale, workerAutoscale, swarmAutoscale, or crashLoop) to check.",
    ];
  }

  const issues: string[] = [];
  const isSwarm = "swarm" in plan.target && plan.target.swarm === true;
  const isServer = onOneServer(plan.target.provider);
  const isHomeServer = plan.target.provider === "own" && plan.target.home !== undefined;
  const isSharedServer = plan.target.provider === "own" && plan.target.shares !== undefined;
  const planEnv = plan.environment?.name ?? "prod";
  const hasServerControllers =
    facts.autoscale !== undefined ||
    facts.workerAutoscale !== undefined ||
    facts.crashLoop !== undefined;

  // ADR 0042 Swarm amendment (2026-12-28): Swarm autoscaling on Own Swarm or Portainer Swarm.
  if (facts.swarmAutoscale !== undefined) {
    if (!isSwarm) {
      issues.push(
        `Swarm autoscaling only runs on a Docker Swarm target (target.swarm: true), not ${plan.target.provider}.`,
      );
    }
    if (plan.environment?.previews !== undefined) {
      issues.push("Autonomous controllers cannot be installed in a preview environment.");
    }
    if (
      typeof facts.sharedWithPreviews !== "boolean" ||
      typeof facts.otherAppRunner !== "boolean"
    ) {
      const missing: string[] = [];
      if (typeof facts.sharedWithPreviews !== "boolean") missing.push("sharedWithPreviews");
      if (typeof facts.otherAppRunner !== "boolean") missing.push("otherAppRunner");
      issues.push(
        `Inspect the Swarm manager first: missing isolation facts (${missing.join(", ")}).`,
      );
    } else {
      // Per ADR 0042 Swarm amendment point 7 (founder Option B, 2026-12-28), other stacks on the
      // Swarm (`otherApps`) are allowed with plain disclosure, while PR previews and another app's
      // deploy runner on the manager remain refused.
      if (facts.sharedWithPreviews) {
        issues.push(
          "Cannot install a Swarm autoscaler on a manager shared with pull-request previews.",
        );
      }
      if (facts.otherAppRunner) {
        issues.push(
          "Cannot install a Swarm autoscaler on a manager running another app's deploy runner.",
        );
      }
    }
    if (typeof facts.hasAlertPath !== "boolean") {
      issues.push(
        "Inspect the Swarm manager first: missing alert path verification (hasAlertPath).",
      );
    } else if (!facts.hasAlertPath) {
      issues.push(
        "An alert path (scheduled check or uptime reports) is required before installing a Swarm autoscaler.",
      );
    }
    const parsedSwarm = SwarmAutoscalePolicySchema.safeParse(facts.swarmAutoscale);
    if (!parsedSwarm.success) {
      issues.push(
        ...parsedSwarm.error.issues.map(
          (i) => `scaling.swarmAutoscale.${i.path.join(".") || "policy"}: ${i.message}`,
        ),
      );
    } else {
      const policy = parsedSwarm.data;
      if (isSwarm) {
        issues.push(
          ...swarmAutoscaleIssues(policy, {
            ...plan,
            deploy: plan.deploy ?? { strategy: "rolling" },
          }).map((i) => `${["scaling.swarmAutoscale", ...i.path].join(".")} ${i.message}`),
        );
      }
      issues.push(...fullPoolCostIssues(policy.monthlyBudgetCap, facts.fullPoolMonthlyCost));
    }
    if (!hasServerControllers) {
      return issues;
    }
  }

  // D4: target kind (Compose server controllers)
  if (isSwarm) {
    issues.push(
      "Compose server scaling controllers do not run on a Docker Swarm target; use scaling.swarmAutoscale instead.",
    );
  } else if (!isServer) {
    issues.push(
      `Autonomous scaling controllers only run on a cloud server OpsCrew created or your own Linux server (not ${plan.target.provider}).`,
    );
  } else if (
    isHomeServer &&
    (facts.autoscale !== undefined || facts.workerAutoscale !== undefined)
  ) {
    issues.push(
      "A home server can run crash-loop rollback, but not the autoscaler (home hosting supports one server only).",
    );
  }

  // D4: preview environments
  if (plan.environment?.previews !== undefined) {
    issues.push("Autonomous controllers cannot be installed in a preview environment.");
  }

  // D4: isolation on `app` and copy servers (fail closed when any inspection fact is absent)
  if (isSharedServer) {
    issues.push(
      "Cannot install an autonomous controller on a shared server (target.shares): Docker access reaches every container on the host.",
    );
  }
  const missingIsolation: string[] = [];
  if (!Array.isArray(facts.otherApps)) missingIsolation.push("otherApps");
  if (typeof facts.sharedWithPreviews !== "boolean") missingIsolation.push("sharedWithPreviews");
  if (typeof facts.otherAppRunner !== "boolean") missingIsolation.push("otherAppRunner");
  if (typeof facts.copyKeyMisplaced !== "boolean") missingIsolation.push("copyKeyMisplaced");
  if (missingIsolation.length > 0) {
    issues.push(
      `Inspect the servers first: missing isolation facts (${missingIsolation.join(", ")}).`,
    );
  } else {
    const others = facts.otherApps.filter((name) => name.trim().length > 0);
    if (others.length > 0) {
      issues.push(
        `Cannot install an autonomous controller on a server shared with other app(s) (${others.join(", ")}): Docker access reaches every container on the host.`,
      );
    }
    if (facts.sharedWithPreviews) {
      issues.push(
        "Cannot install an autonomous controller on a server shared with pull-request previews.",
      );
    }
    if (facts.otherAppRunner) {
      issues.push(
        "Cannot install an autonomous controller on a server running another app's deploy runner.",
      );
    }
    if (facts.copyKeyMisplaced) {
      issues.push(
        "The copy-control SSH key is installed outside this app's copy servers or without its forced command.",
      );
    }
  }

  // D7: verified alert path required (never infer from plan config alone)
  if (typeof facts.hasAlertPath !== "boolean") {
    issues.push("Inspect the servers first: missing alert path verification (hasAlertPath).");
  } else if (!facts.hasAlertPath) {
    issues.push(
      "An alert path (scheduled check with its check key on the server, or server uptime reports) is required before installing an autonomous controller.",
    );
  }

  // D7: crash-loop rollback checks
  if (facts.crashLoop !== undefined) {
    const parsedCrashLoop = CrashLoopRollbackPolicySchema.safeParse(facts.crashLoop);
    if (!parsedCrashLoop.success) {
      for (const issue of parsedCrashLoop.error.issues) {
        issues.push(`crashLoop.${issue.path.join(".") || "policy"}: ${issue.message}`);
      }
    } else {
      if (parsedCrashLoop.data.app !== plan.app.name) {
        issues.push(
          `crashLoop.app ("${parsedCrashLoop.data.app}") does not match the plan's app ("${plan.app.name}").`,
        );
      }
      if (parsedCrashLoop.data.environment !== planEnv) {
        issues.push(
          `crashLoop.environment ("${parsedCrashLoop.data.environment}") does not match the plan's environment ("${planEnv}").`,
        );
      }
    }
  }

  // D3, D8 & decided point 4: autoscaler version 1 checks
  if (facts.autoscale !== undefined) {
    const checked = checkAutoscalePolicyForPlan(facts.autoscale, plan);
    if (!checked.ok) {
      issues.push(...checked.issues);
    } else {
      const policy = checked.policy;
      if (policy.app !== plan.app.name) {
        issues.push(
          `autoscale.app ("${policy.app}") does not match the plan's app ("${plan.app.name}").`,
        );
      }
      if (policy.environment !== planEnv) {
        issues.push(
          `autoscale.environment ("${policy.environment}") does not match the plan's environment ("${planEnv}").`,
        );
      }
      const lbKind = plan.scaling?.loadBalancer?.kind as string | undefined;
      if (lbKind !== undefined && lbKind !== "edge") {
        if (lbKind === "provider") {
          if (policy.poolMode === "on-demand") {
            issues.push(
              'Autoscaling with poolMode "on-demand" is refused behind a provider load balancer: created servers live in a project of their own that the balancer can\'t reach; use poolMode "kept" or the edge load balancer.',
            );
          } else if (policy.maxCopies !== 1 + policy.statelessCopies.length) {
            issues.push(
              `Behind a provider load balancer, maxCopies (${policy.maxCopies}) must equal 1 + statelessCopies.length (${1 + policy.statelessCopies.length}): each kept copy's 10-minute fail-open self-start timer acts independently when server "app" is unreachable, so a lower maxCopies could be exceeded.`,
            );
          }
          if (plan.scaling?.canary?.enabled === true) {
            issues.push(
              "Canary releases are refused behind a provider load balancer: the balancer forwards directly to each server's app-proxy and skips the front server's reverse proxy that assigns the sticky kamal-rollout cookie.",
            );
          }
        } else {
          issues.push(
            `Autoscaling only supports the edge or provider load balancer (not ${lbKind}), because ${lbKind} load balancer members are managed in OpenTofu state.`,
          );
        }
      }
      if (policy.poolMode === "on-demand") {
        issues.push(...poolInstallIssues(plan, facts));
      }
      issues.push(...fullPoolCostIssues(policy.monthlyBudgetCap, facts.fullPoolMonthlyCost));
    }
  }

  // Feature 100: workers that scale on their backlog.
  if (facts.workerAutoscale !== undefined) {
    const parsed = WorkerAutoscalePolicySchema.safeParse(facts.workerAutoscale);
    if (!parsed.success) {
      issues.push(
        ...parsed.error.issues.map(
          (i) => `scaling.workerAutoscale.${i.path.join(".") || "policy"}: ${i.message}`,
        ),
      );
    } else {
      const policy = parsed.data;
      const cap = policy.monthlyBudgetCap;
      issues.push(
        ...workerAutoscaleIssues(policy, plan).map(
          (i) => `${["scaling.workerAutoscale", ...i.path].join(".")} ${i.message}`,
        ),
      );
      if (facts.autoscale === undefined) {
        if (policy.poolMode === "on-demand") issues.push(...poolInstallIssues(plan, facts));
        issues.push(...fullPoolCostIssues(cap, facts.fullPoolMonthlyCost));
      }
      for (const entry of policy.workers) {
        const cost = facts.workerMonthlyCosts?.[entry.worker];
        if (cost === undefined || !Number.isFinite(cost) || cost < 0) {
          issues.push(
            `The monthly cost of worker "${entry.worker}"'s copies is not known, so OpsCrew can't check its monthlyShare (${entry.monthlyShare.amount} ${cap.currency}).`,
          );
        } else if (cost > entry.monthlyShare.amount) {
          issues.push(
            `Worker "${entry.worker}"'s copies cost ${cost.toFixed(2)} ${cap.currency} a month, more than its monthlyShare (${entry.monthlyShare.amount} ${cap.currency}): raise the share or name fewer copies.`,
          );
        }
      }
    }
  }

  return issues;
}
