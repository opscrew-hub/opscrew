/**
 * `companions` (feature 070): multi-container companion services from digest-pinned OCI images
 * running beside `app` on single-host Compose and Portainer targets (unblocks catalog blocker G6),
 * with Constitution IV env/envFrom secret separation, strict capability allowlisting, acyclic
 * dependency validation, global public-port uniqueness, and target/scaling guards.
 */
import { posix } from "node:path";
import { z } from "zod";
import { APP_SERVER, ComponentNameSchema } from "./components";
import {
  EnvVarNameSchema,
  isHostingProvider,
  isManagedCloudProvider,
  isServerlessProvider,
  MemoryMbSchema,
  onOneServer,
} from "./enums";
import { targetName } from "./placement";
import { MAX_PUBLIC_PORTS, type PublicPort, PublicPortsSchema } from "./public-ports";
import { StorageVolumeNameSchema } from "./storage-volumes";

/** Maximum number of companion services one app may declare (covers mailcow with headroom). */
export const MAX_COMPANIONS = 24;

/** The bounds of a companion's shared memory in MB (`companions[].shmSizeMb`, #617). */
const MIN_SHM_SIZE_MB = 64;
const MAX_SHM_SIZE_MB = 4096;

/**
 * Strictly allowlisted Linux capabilities a companion container may request after `cap_drop: [ALL]`.
 * Privileged capabilities (`SYS_ADMIN`, `NET_ADMIN`, `SYS_PTRACE`, `ALL`, etc.) are never allowed.
 */
export const COMPANION_CAP_ALLOWLIST = [
  "CHOWN",
  "SETUID",
  "SETGID",
  "DAC_OVERRIDE",
  "NET_BIND_SERVICE",
  "FOWNER",
  "FSETID",
  "KILL",
] as const;

export const CompanionCapabilitySchema = z.enum(COMPANION_CAP_ALLOWLIST);
export type CompanionCapability = z.output<typeof CompanionCapabilitySchema>;

/**
 * A container's `capAdd` (a companion's, and the app's own `app.capAdd`): 1 to all of
 * {@link COMPANION_CAP_ALLOWLIST}, each once, added back after `cap_drop: [ALL]`.
 */
export const CapAddSchema = z
  .array(CompanionCapabilitySchema)
  .min(1, { message: "must list at least one capability, or omit capAdd" })
  .max(COMPANION_CAP_ALLOWLIST.length)
  .superRefine((caps, ctx) => {
    for (const [i, cap] of caps.entries()) {
      if (caps.indexOf(cap) !== i) {
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: `duplicate capability "${cap}"; list each capability once`,
        });
      }
    }
  });

/** OCI image repository name (optionally with registry host and port; no tag, digest, or spaces). */
const IMAGE_REPO =
  /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?::[0-9]+)?(?:\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)*$/;

/** OCI image tag (1–128 characters, standard Docker distribution grammar). */
const IMAGE_TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** Required SHA-256 content digest pinning an OCI image. */
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * Digest-pinned OCI image reference (`companions[].image`, FR-7001). Floating tags without a
 * SHA-256 digest are refused at validation time.
 */
export const CompanionImageSchema = z
  .strictObject({
    repository: z
      .string()
      .min(1)
      .max(255)
      .regex(IMAGE_REPO, {
        message:
          "must be a valid lower-case OCI image repository (for example ghcr.io/immich-app/immich-machine-learning or gotenberg/gotenberg) without tag or digest",
      })
      .describe("OCI image repository (without tag or @sha256 digest)."),
    tag: z
      .string()
      .regex(IMAGE_TAG, {
        message: "must be a valid OCI tag (letters, digits, '.', '_' or '-', up to 128 characters)",
      })
      .describe("Human-readable OCI tag pinned alongside the SHA-256 digest."),
    digest: z
      .string()
      .regex(IMAGE_DIGEST, {
        message:
          "must be a SHA-256 digest (sha256:<64 lower-case hex digits>); floating tags without a digest are refused",
      })
      .describe("Immutable SHA-256 content digest (sha256:<64 hex digits>)."),
  })
  .describe("Digest-pinned OCI image reference for a companion service.");
export type CompanionImage = z.output<typeof CompanionImageSchema>;

/** Formats a pinned companion image reference as `<repository>:<tag>@<digest>`. */
export function companionImageRef(image: CompanionImage): string {
  return `${image.repository}:${image.tag}@${image.digest}`;
}

/** Reserved environment variable names a companion's literal `env` may never set. */
const RESERVED_COMPANION_ENV_NAMES: ReadonlySet<string> = new Set([
  "DOCKER_HOST",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "PATH",
]);

/** Environment variable names that denote secrets and must go through `envFrom` + `opscrew values` (Constitution IV). */
const SECRET_ENV_NAME_PATTERN =
  /(?:^|_)(?:SECRET|PASSWORD|PASSWD|TOKEN|API_KEY|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY|CLIENT_SECRET|SIGNING_KEY|ENCRYPTION_KEY|DSN|CREDENTIALS?)(?:_|$)/i;

const SECRET_URL_ENV_NAMES: ReadonlySet<string> = new Set([
  "DATABASE_URL",
  "REDIS_URL",
  "POSTGRES_URL",
  "MYSQL_URL",
  "MONGO_URL",
  "MONGODB_URI",
  "AMQP_URL",
]);

/** Returns a reason string when `name` is reserved or secret-named for literal `companions[].env`. */
export function forbiddenCompanionEnvNameReason(name: string): string | undefined {
  if (name.startsWith("OPSCREW_") || name.startsWith("COMPOSE_")) {
    return `"${name}" is reserved for OpsCrew and Docker Compose; choose another variable name`;
  }
  if (RESERVED_COMPANION_ENV_NAMES.has(name)) {
    return `"${name}" is reserved and cannot be overridden in companions[].env`;
  }
  if (SECRET_ENV_NAME_PATTERN.test(name) || SECRET_URL_ENV_NAMES.has(name)) {
    return `"${name}" looks like a secret or credential and cannot be stored as a literal in companions[].env (Constitution Principle IV); declare it in app.env, store its value with \`opscrew values set\`, and reference "${name}" in companions[].envFrom instead`;
  }
  return undefined;
}

/** Non-secret literal environment variables for a companion service (`companions[].env`). */
export const CompanionEnvSchema = z
  .record(
    EnvVarNameSchema,
    z
      .string()
      .max(1024, { message: "must be at most 1024 characters" })
      .regex(/^[^\r\n\0]*$/, { message: "must be a single line without null bytes" }),
  )
  .superRefine((env, ctx) => {
    for (const key of Object.keys(env)) {
      const reason = forbiddenCompanionEnvNameReason(key);
      if (reason !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: reason,
        });
      }
    }
  })
  .describe(
    "Non-secret literal configuration variables only (never secrets, passwords, tokens, or keys; pass secrets via envFrom).",
  );

/** Exec-form command or entrypoint argv array (never a shell string). */
export const ExecArgvSchema = z
  .array(
    z
      .string()
      .min(1, { message: "arguments must not be empty" })
      .max(512, { message: "each argument must be at most 512 characters" })
      .regex(/^[^\0]*$/, { message: "must not contain null bytes" }),
  )
  .min(1, { message: "must list at least one argument, or omit the field" })
  .max(64, { message: "supports at most 64 arguments" });

/** Sensitive system paths that a companion volume mount or tmpfs target may never overwrite. */
const BLOCKED_EXACT_CONTAINER_PATHS: ReadonlySet<string> = new Set(["/", "/etc"]);
const BLOCKED_PREFIX_CONTAINER_PATHS: readonly string[] = [
  "/proc",
  "/sys",
  "/dev",
  "/var/run",
  "/run/docker.sock",
];

/** Normalizes an absolute container path without a trailing slash (except `/`). */
export function normalizeContainerPath(raw: string): string {
  const normalized = posix.normalize(raw);
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

/**
 * Safe absolute POSIX container mount path for `companions[].volumes[].target` and
 * `companions[].tmpfs[]`: refuses relative paths, `..` / `.` segments, whitespace, colons, `/`,
 * `/etc`, `/proc`, `/sys`, `/dev`, `/var/run`, and `/run/docker.sock`.
 */
export const AbsContainerPathSchema = z
  .string()
  .min(2, { message: "must be an absolute container path (for example /var/vmail or /tmp)" })
  .max(240, { message: "must be at most 240 characters" })
  .regex(/^\/[A-Za-z0-9._/-]+$/, {
    message:
      'must be an absolute POSIX path using only letters, digits, ".", "_", "-" and "/" (no spaces or colons)',
  })
  .superRefine((raw, ctx) => {
    const segments = raw.split("/").filter((segment) => segment.length > 0);
    if (segments.some((segment) => segment === "." || segment === "..")) {
      ctx.addIssue({
        code: "custom",
        message: 'must not contain "." or ".." path traversal segments',
      });
      return;
    }
    const clean = normalizeContainerPath(raw);
    if (BLOCKED_EXACT_CONTAINER_PATHS.has(clean)) {
      ctx.addIssue({
        code: "custom",
        message: `"${clean}" is a protected system path and cannot be mounted directly; mount a specific subdirectory instead`,
      });
      return;
    }
    for (const prefix of BLOCKED_PREFIX_CONTAINER_PATHS) {
      if (clean === prefix || clean.startsWith(`${prefix}/`)) {
        ctx.addIssue({
          code: "custom",
          message: `"${clean}" targets a sensitive system or Docker socket path (${prefix}) and is refused`,
        });
        return;
      }
    }
  });

/** One volume mount on a companion container referencing a declared `storage.volumes` entry. */
export const CompanionVolumeMountSchema = z
  .strictObject({
    volume: StorageVolumeNameSchema.describe(
      "Name of a persistent volume declared in storage.volumes.",
    ),
    target: AbsContainerPathSchema.describe("Absolute container mount path inside the companion."),
    readOnly: z
      .boolean()
      .default(false)
      .describe("Mount the volume read-only inside this companion container."),
  })
  .describe("Mount of a declared storage.volumes entry inside a companion container.");
export type CompanionVolumeMount = z.output<typeof CompanionVolumeMountSchema>;

/** Numeric POSIX container user/group (`uid` or `uid:gid`) for `companions[].user`. */
export const CompanionUserSchema = z
  .string()
  .regex(/^\d+(?::\d+)?$/, {
    message: 'must be a numeric uid or uid:gid (for example "1000" or "1000:1000")',
  })
  .describe("Optional numeric container user or user:group override (for example '1000:1000').");

/** Exec-form health check for a companion container (`companions[].healthCheck`). */
export const CompanionHealthCheckSchema = z
  .strictObject({
    command: ExecArgvSchema.superRefine((argv, ctx) => {
      if (argv[0] === "CMD-SHELL") {
        ctx.addIssue({
          code: "custom",
          path: [0],
          message:
            'must use exec-form (for example ["CMD", "curl", "-f", "http://127.0.0.1:3000/health"] or ["pg_isready"]), never "CMD-SHELL"',
        });
      } else if (argv[0] === "CMD" && argv.length < 2) {
        ctx.addIssue({
          code: "custom",
          message: 'must include an executable after "CMD" (for example ["CMD", "pg_isready"])',
        });
      }
    }).describe(
      "Exec-form probe command argv (for example ['CMD', 'curl', '-f', 'http://127.0.0.1:3000/health'] or ['pg_isready']).",
    ),
    intervalSeconds: z.int().min(5).max(300).default(30),
    timeoutSeconds: z.int().min(2).max(60).default(5),
    retries: z.int().min(1).max(20).default(3),
    startPeriodSeconds: z.int().min(0).max(600).default(15),
  })
  .describe("Container health check for a companion service.");
export type CompanionHealthCheck = z.output<typeof CompanionHealthCheckSchema>;

/** One companion container service declared beside `app` (`companions[]`, FR-7001). */
export const CompanionServiceSchema = z
  .strictObject({
    name: ComponentNameSchema.describe(
      "Unique Compose service slug (unique across app, workers, services, and companions).",
    ),
    image: CompanionImageSchema,
    memoryMb: MemoryMbSchema.describe(
      "Explicit memory limit in MB (summed into host sizing and OOM checks).",
    ),
    enabled: z
      .boolean()
      .default(true)
      .describe("false keeps the entry in the plan without running the container."),
    user: CompanionUserSchema.optional(),
    command: ExecArgvSchema.optional().describe(
      "Optional exec-form command override (argv array).",
    ),
    entrypoint: ExecArgvSchema.optional().describe(
      "Optional exec-form entrypoint override (argv array).",
    ),
    env: CompanionEnvSchema.optional(),
    envFrom: z
      .array(EnvVarNameSchema)
      .min(1, { message: "must list at least one variable name, or omit envFrom" })
      .max(64, { message: "supports at most 64 envFrom variable references per companion" })
      .optional()
      .describe(
        "Names of declared app.env variables whose values (including secrets) are passed from the environment's .env file.",
      ),
    volumes: z
      .array(CompanionVolumeMountSchema)
      .min(1, { message: "must list at least one volume mount, or omit volumes" })
      .max(16, { message: "supports at most 16 volume mounts per companion" })
      .optional()
      .describe("Shared or private mounts referencing storage.volumes entries."),
    dependsOn: z
      .array(ComponentNameSchema)
      .min(1, { message: "must list at least one service or companion name, or omit dependsOn" })
      .max(MAX_COMPANIONS, { message: `supports at most ${MAX_COMPANIONS} dependencies` })
      .optional()
      .describe("Names of backing services or other companions that must start before this one."),
    healthCheck: CompanionHealthCheckSchema.optional(),
    publicPorts: PublicPortsSchema.optional().describe(
      "Optional public TCP/UDP ports exposed directly by this companion outside the web edge.",
    ),
    readOnlyRoot: z
      .boolean()
      .default(false)
      .describe("Run with a read-only root filesystem (Compose read_only: true)."),
    tmpfs: z
      .array(AbsContainerPathSchema)
      .min(1, { message: "must list at least one tmpfs path, or omit tmpfs" })
      .max(8, { message: "supports at most 8 tmpfs mounts per companion" })
      .optional()
      .describe("Optional writable in-memory tmpfs paths (useful with readOnlyRoot: true)."),
    shmSizeMb: z
      .int()
      .min(MIN_SHM_SIZE_MB)
      .max(MAX_SHM_SIZE_MB)
      .optional()
      .describe(
        "Size of the container's shared memory (/dev/shm) in MB, 64 to 4096 and at most memoryMb, whose limit it counts toward (Docker gives 64 when absent; PostgreSQL's parallel queries need more).",
      ),
    capAdd: CapAddSchema.optional().describe(
      "Strictly allowlisted Linux capabilities added back after cap_drop: [ALL] (never SYS_ADMIN, NET_ADMIN, or ALL).",
    ),
  })
  .superRefine((companion, ctx) => {
    if (companion.shmSizeMb !== undefined && companion.shmSizeMb > companion.memoryMb) {
      ctx.addIssue({
        code: "custom",
        path: ["shmSizeMb"],
        message: `must be at most the companion's memoryMb (${companion.memoryMb}): shared memory counts toward the container's memory; lower shmSizeMb or raise memoryMb`,
      });
    }
    if (companion.envFrom !== undefined) {
      const seenEnvFrom = new Set<string>();
      for (const [i, name] of companion.envFrom.entries()) {
        if (seenEnvFrom.has(name)) {
          ctx.addIssue({
            code: "custom",
            path: ["envFrom", i],
            message: `duplicate envFrom variable "${name}"; list each variable name once`,
          });
        } else {
          seenEnvFrom.add(name);
        }
        if (companion.env !== undefined && Object.hasOwn(companion.env, name)) {
          ctx.addIssue({
            code: "custom",
            path: ["envFrom", i],
            message: `"${name}" is already set in env; keep non-secret literals in env or secret references in envFrom, not both`,
          });
        }
      }
    }

    if (companion.volumes !== undefined) {
      const seenTargets: string[] = [];
      for (const [i, mount] of companion.volumes.entries()) {
        const clean = normalizeContainerPath(mount.target);
        for (const prev of seenTargets) {
          if (clean === prev || clean.startsWith(`${prev}/`) || prev.startsWith(`${clean}/`)) {
            ctx.addIssue({
              code: "custom",
              path: ["volumes", i, "target"],
              message:
                clean === prev
                  ? `duplicate mount target "${clean}" in companion "${companion.name}"`
                  : `mount target "${clean}" overlaps with "${prev}" in companion "${companion.name}"; keep mount paths disjoint`,
            });
            break;
          }
        }
        seenTargets.push(clean);
      }
    }

    if (companion.dependsOn !== undefined) {
      const seenDeps = new Set<string>();
      for (const [i, dep] of companion.dependsOn.entries()) {
        if (dep === companion.name) {
          ctx.addIssue({
            code: "custom",
            path: ["dependsOn", i],
            message: `companion "${companion.name}" cannot depend on itself`,
          });
        } else if (seenDeps.has(dep)) {
          ctx.addIssue({
            code: "custom",
            path: ["dependsOn", i],
            message: `duplicate dependency "${dep}"; list each dependency once`,
          });
        } else {
          seenDeps.add(dep);
        }
      }
    }

    if (companion.tmpfs !== undefined) {
      const seenTmpfs = new Set<string>();
      for (const [i, path] of companion.tmpfs.entries()) {
        const clean = normalizeContainerPath(path);
        if (seenTmpfs.has(clean)) {
          ctx.addIssue({
            code: "custom",
            path: ["tmpfs", i],
            message: `duplicate tmpfs path "${clean}"; list each path once`,
          });
        } else {
          seenTmpfs.add(clean);
        }
      }
    }
  });
export type CompanionService = z.output<typeof CompanionServiceSchema>;

/**
 * `app.dependsOn` (#617): the companions that are up and healthy before the release command runs,
 * with what they depend on themselves. {@link checkCompanions} checks the names.
 */
export const AppDependsOnSchema = z
  .array(ComponentNameSchema)
  .min(1, { message: "must name at least one companion, or omit dependsOn" })
  .max(MAX_COMPANIONS, { message: `supports at most ${MAX_COMPANIONS} companions` })
  .superRefine((names, ctx) => {
    for (const [i, name] of names.entries()) {
      if (names.indexOf(name) !== i) {
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: `names "${name}" twice; list each companion once`,
        });
      }
    }
  });

/** Companion services list (`companions`, 1–24 unique entries). */
export const CompanionsSchema = z
  .array(CompanionServiceSchema)
  .min(1, { message: "must list at least one companion service, or leave companions out" })
  .max(MAX_COMPANIONS, {
    message: `supports at most ${MAX_COMPANIONS} companion services per app`,
  })
  .superRefine((companions, ctx) => {
    const seen = new Set<string>();
    for (const [i, companion] of companions.entries()) {
      if (seen.has(companion.name)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "name"],
          message: `duplicate companion name "${companion.name}"; give each companion a name of its own`,
        });
      } else {
        seen.add(companion.name);
      }
    }
  })
  .describe("Additional digest-pinned container services running beside the app (1–24 entries).");

/** Returns all companions declared in `plan` (including disabled), or an empty array. */
export function allCompanionsOf(plan: {
  readonly companions?: readonly CompanionService[] | undefined;
}): readonly CompanionService[] {
  return plan.companions ?? [];
}

/** Returns all enabled companions declared in `plan`, or an empty array. */
export function companionsOf(plan: {
  readonly companions?: readonly CompanionService[] | undefined;
}): readonly CompanionService[] {
  return (plan.companions ?? []).filter((companion) => companion.enabled);
}

/** True when `plan` has at least one enabled companion service. */
export function hasCompanions(plan: {
  readonly companions?: readonly CompanionService[] | undefined;
}): boolean {
  return companionsOf(plan).length > 0;
}

/** Total memory limit (MB) across all enabled companion services in `plan`. */
export function companionMemoryMb(plan: {
  readonly companions?: readonly CompanionService[] | undefined;
}): number {
  return companionsOf(plan).reduce((sum, companion) => sum + companion.memoryMb, 0);
}

/** Detects dependency cycles among companion services via DFS and records an issue on the cycle edge. */
function checkCompanionCycles(
  companions: readonly CompanionService[],
  ctx: z.RefinementCtx,
  basePath: (string | number)[] = ["companions"],
): void {
  const byName = new Map<string, { index: number; companion: CompanionService }>();
  for (const [index, companion] of companions.entries()) {
    byName.set(companion.name, { index, companion });
  }
  const state = new Map<string, "visiting" | "done">();
  const visit = (name: string, trail: string[]): void => {
    state.set(name, "visiting");
    const entry = byName.get(name);
    if (entry !== undefined) {
      for (const [di, dep] of (entry.companion.dependsOn ?? []).entries()) {
        if (!byName.has(dep)) continue;
        const depState = state.get(dep);
        if (depState === "visiting") {
          const cycleStart = trail.indexOf(dep);
          const cycle = [...trail.slice(cycleStart), dep].join(" -> ");
          ctx.addIssue({
            code: "custom",
            path: [...basePath, entry.index, "dependsOn", di],
            message: `circular dependency detected (${cycle}); companion dependsOn must be acyclic`,
          });
        } else if (depState === undefined) {
          visit(dep, [...trail, dep]);
        }
      }
    }
    state.set(name, "done");
  };
  for (const companion of companions) {
    if (state.get(companion.name) === undefined) {
      visit(companion.name, [companion.name]);
    }
  }
}

/** Checks global public port uniqueness across `app.publicPorts` and all companions. */
function checkPortCollisions(
  appPorts: readonly PublicPort[] | undefined,
  companions: readonly CompanionService[],
  ctx: z.RefinementCtx,
): void {
  const claimed = new Map<string, string>();
  for (const entry of appPorts ?? []) {
    claimed.set(`${entry.protocol}:${entry.port}`, "app.publicPorts");
  }
  for (const [ci, companion] of companions.entries()) {
    if (!companion.enabled) continue;
    for (const [pi, entry] of (companion.publicPorts ?? []).entries()) {
      const key = `${entry.protocol}:${entry.port}`;
      const owner = claimed.get(key);
      if (owner !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["companions", ci, "publicPorts", pi, "port"],
          message: `public port ${entry.port}/${entry.protocol} is already claimed by ${owner}; each public port/protocol pair may be bound by only one container`,
        });
      } else {
        claimed.set(key, `companion "${companion.name}"`);
      }
    }
  }
  if (claimed.size > MAX_PUBLIC_PORTS) {
    ctx.addIssue({
      code: "custom",
      path: ["companions"],
      message: `combined app.publicPorts and companions[].publicPorts declare ${claimed.size} public ports, exceeding the limit of ${MAX_PUBLIC_PORTS} per server`,
    });
  }
}

/** Refuses each name of `app.dependsOn` that is not an enabled companion. */
function checkAppDependsOn(
  names: readonly string[] | undefined,
  companions: readonly CompanionService[],
  ctx: z.RefinementCtx,
): void {
  for (const [i, name] of (names ?? []).entries()) {
    const companion = companions.find((each) => each.name === name);
    if (companion?.enabled === true) continue;
    ctx.addIssue({
      code: "custom",
      path: ["app", "dependsOn", i],
      message:
        companion === undefined
          ? `names "${name}", which is not a companion; list only names from companions (OpsCrew's own services are always ready before the release command)`
          : `names the disabled companion "${name}"; enable it, or take it out of app.dependsOn`,
    });
  }
}

/** What {@link checkCompanions} reads of a `DeployPlan`. */
export interface CompanionsPlanFields {
  readonly app: {
    readonly env?: readonly { readonly name: string }[] | undefined;
    readonly dependsOn?: readonly string[] | undefined;
    readonly publicPorts?: readonly PublicPort[] | undefined;
    readonly servers?: readonly string[] | undefined;
  };
  readonly processes: {
    readonly workers: readonly {
      readonly name: string;
      readonly servers?: readonly string[] | undefined;
    }[];
  };
  readonly services: readonly { readonly name: string; readonly enabled: boolean }[];
  readonly storage?: { readonly volumes?: readonly { readonly name: string }[] | undefined };
  readonly companions?: readonly CompanionService[] | undefined;
  readonly target: {
    readonly provider: string;
    readonly access?: string | undefined;
    readonly home?: unknown;
    readonly swarm?: true | undefined;
    readonly web?: { readonly mode: string; readonly port?: number | undefined } | undefined;
  };
  readonly gameServer?: unknown;
  readonly deploy: { readonly strategy: string };
  readonly scaling?: unknown;
  readonly environment?: { readonly previews?: unknown } | undefined;
  readonly network?:
    | { readonly members?: readonly { readonly name: string; readonly port: number }[] | undefined }
    | undefined;
  readonly gitea?:
    | {
        readonly enabled: boolean;
        readonly ssh?: { readonly enabled: boolean; readonly port: number } | undefined;
      }
    | undefined;
}

/**
 * Plan cross-field rules for `companions` (FR-7003, FR-7004, FR-7005).
 * Called from `DeployPlanObjectSchema`.
 */
export function checkCompanions(plan: CompanionsPlanFields, ctx: z.RefinementCtx): void {
  const companions = allCompanionsOf(plan);
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  if (plan.app.dependsOn !== undefined) {
    const { provider } = plan.target;
    const where = isHostingProvider(provider)
      ? "a hosting account"
      : isManagedCloudProvider(provider)
        ? "a managed cloud target"
        : isServerlessProvider(provider)
          ? targetName(provider)
          : undefined;
    if (where === undefined) checkAppDependsOn(plan.app.dependsOn, companions, ctx);
    else {
      issue(
        ["app", "dependsOn"],
        `is refused with ${where}: companions run only on a server, in Portainer or on localhost; take app.dependsOn out, or choose such a target`,
      );
    }
  }
  if (companions.length === 0) return;

  const workerNames = new Set(plan.processes.workers.map((worker) => worker.name));
  const serviceNames = new Map(plan.services.map((service) => [service.name, service.enabled]));
  const companionNames = new Map(
    companions.map((companion) => [companion.name, companion.enabled]),
  );
  const volumeNames = new Set((plan.storage?.volumes ?? []).map((volume) => volume.name));
  const appEnvNames = new Set((plan.app.env ?? []).map((variable) => variable.name));

  for (const [ci, companion] of companions.entries()) {
    if (workerNames.has(companion.name)) {
      issue(
        ["companions", ci, "name"],
        `name "${companion.name}" is already used by a worker in processes.workers; choose a unique service name`,
      );
    }
    if (serviceNames.has(companion.name)) {
      issue(
        ["companions", ci, "name"],
        `name "${companion.name}" is already used by a backing service in services; choose a unique service name`,
      );
    }

    for (const [vi, mount] of (companion.volumes ?? []).entries()) {
      if (!volumeNames.has(mount.volume)) {
        issue(
          ["companions", ci, "volumes", vi, "volume"],
          `references unknown volume "${mount.volume}"; declare it under storage.volumes first`,
        );
      }
    }

    for (const [ei, envName] of (companion.envFrom ?? []).entries()) {
      if (!appEnvNames.has(envName)) {
        issue(
          ["companions", ci, "envFrom", ei],
          `references "${envName}", which is not declared in app.env; add it to app.env so OpsCrew can collect and store its value`,
        );
      }
    }

    for (const [di, dep] of (companion.dependsOn ?? []).entries()) {
      const svcEnabled = serviceNames.get(dep);
      const compEnabled = companionNames.get(dep);
      if (svcEnabled === undefined && compEnabled === undefined) {
        issue(
          ["companions", ci, "dependsOn", di],
          `references unknown service or companion "${dep}"; declare it in services or companions first`,
        );
      } else if (companion.enabled && svcEnabled === false) {
        issue(
          ["companions", ci, "dependsOn", di],
          `depends on disabled service "${dep}"; enable "${dep}" or remove it from dependsOn`,
        );
      } else if (companion.enabled && compEnabled === false) {
        issue(
          ["companions", ci, "dependsOn", di],
          `depends on disabled companion "${dep}"; enable "${dep}" or remove it from dependsOn`,
        );
      }
    }
  }

  checkCompanionCycles(companions, ctx);
  checkPortCollisions(plan.app.publicPorts, companions, ctx);

  const enabled = companionsOf(plan);
  if (enabled.length === 0) return;

  // Target restrictions: single-host Compose / Portainer / localhost only.
  const { provider } = plan.target;
  if (isServerlessProvider(provider)) {
    issue(
      ["companions"],
      `is refused with ${targetName(provider)}: companion containers require Docker on a server, Portainer, or localhost; choose such a target or remove companions`,
    );
  } else if (isHostingProvider(provider)) {
    issue(
      ["companions"],
      "is refused with a hosting account: shared hosting has no Docker containers; choose a server, Portainer, or localhost target, or remove companions",
    );
  } else if (isManagedCloudProvider(provider)) {
    issue(
      ["companions"],
      "is refused with a managed cloud target: companion containers currently run on a single server, Portainer, or localhost; choose such a target or remove companions",
    );
  }

  // Topology & preview restrictions.
  if (plan.app.servers !== undefined && plan.app.servers.length > 0) {
    issue(
      ["app", "servers"],
      "is refused when companions are configured: companion suites run on a single host; remove app.servers or remove companions",
    );
  }
  for (const [wi, worker] of plan.processes.workers.entries()) {
    if (worker.servers !== undefined && worker.servers.length > 0) {
      issue(
        ["processes", "workers", wi, "servers"],
        "is refused when companions are configured: companion suites run on a single host; remove worker servers or remove companions",
      );
    }
  }
  if (plan.scaling !== undefined) {
    issue(
      ["scaling"],
      "is refused when companions are configured: autoscaling, load balancers, and canary rollouts do not support companion suites; remove scaling or remove companions",
    );
  }
  if (plan.environment?.previews !== undefined) {
    issue(
      ["environment", "previews"],
      "is refused when companions are configured: preview environments do not run companion suites; remove environment.previews or remove companions",
    );
  }

  // Public ports declared on any enabled companion follow 067 host-port & recreate rules (and
  // FR-11321 Swarm publishMode rules).
  const onSwarm = plan.target.swarm === true;
  if (!onSwarm) {
    for (const [ci, companion] of companions.entries()) {
      for (const [pi, entry] of (companion.publicPorts ?? []).entries()) {
        if (entry.publishMode !== undefined) {
          issue(
            ["companions", ci, "publicPorts", pi, "publishMode"],
            "is only for a Docker Swarm (target.swarm): choose host or ingress only on a Swarm target, or remove publishMode",
          );
        }
      }
    }
  }
  const hasCompanionPorts = enabled.some((companion) => (companion.publicPorts?.length ?? 0) > 0);
  if (hasCompanionPorts) {
    if (!onOneServer(provider) && !onSwarm) {
      issue(
        ["target", "provider"],
        `is refused with ${isManagedCloudProvider(provider) ? "a managed cloud target" : targetName(provider)}: companion publicPorts run only on a server OpsCrew creates, your own server, or a Docker Swarm; choose such a target or remove companions[].publicPorts`,
      );
    } else if (provider === "own") {
      if (plan.target.access !== "public") {
        issue(
          ["target", "access"],
          'must be "public" when companions[].publicPorts is set: a tunnel forwards only HTTP/HTTPS, not raw TCP/UDP ports; set target.access to "public" or remove companions[].publicPorts',
        );
      }
      if (plan.target.home !== undefined) {
        issue(
          ["target", "home"],
          "is refused when companions[].publicPorts is set: home hosting publishes only the web address; remove target.home or remove companions[].publicPorts",
        );
      }
    }
    if (!onSwarm && plan.deploy.strategy !== "recreate") {
      issue(
        ["deploy", "strategy"],
        'must be "recreate" when companions[].publicPorts is set: two copies cannot bind the same host port at once during a rolling deploy; set deploy.strategy to "recreate"',
      );
    }

    const wgPort = plan.network?.members?.find((member) => member.name === APP_SERVER)?.port;
    const giteaSshPort =
      plan.gitea?.enabled === true && plan.gitea.ssh?.enabled === true
        ? plan.gitea.ssh.port
        : undefined;
    const portainerProxyPort =
      onSwarm &&
      provider === "portainer" &&
      plan.target.web?.mode === "proxy" &&
      plan.target.web.port !== undefined
        ? plan.target.web.port
        : undefined;
    for (const [ci, companion] of companions.entries()) {
      if (!companion.enabled) continue;
      for (const [pi, entry] of (companion.publicPorts ?? []).entries()) {
        if (onSwarm && plan.gameServer !== undefined && entry.publishMode === "ingress") {
          issue(
            ["companions", ci, "publicPorts", pi, "publishMode"],
            'cannot be "ingress" for a game server (gameServer): game traffic needs real client source IPs and UDP session affinity on dataNodeId; set publishMode to "host" or remove publishMode',
          );
        }
        if (wgPort !== undefined && entry.protocol === "udp" && entry.port === wgPort) {
          issue(
            ["companions", ci, "publicPorts", pi, "port"],
            `${entry.port}/udp is already used by this app's WireGuard private network; choose a different UDP port`,
          );
        }
        if (giteaSshPort !== undefined && entry.protocol === "tcp" && entry.port === giteaSshPort) {
          issue(
            ["companions", ci, "publicPorts", pi, "port"],
            `${entry.port}/tcp is already used by self-hosted Gitea SSH (gitea.ssh.port); choose a different TCP port`,
          );
        }
        if (
          portainerProxyPort !== undefined &&
          entry.protocol === "tcp" &&
          entry.port === portainerProxyPort
        ) {
          issue(
            ["companions", ci, "publicPorts", pi, "port"],
            `${entry.port}/tcp is already used by Portainer's reverse-proxy port (target.web.port); choose a different TCP port or change target.web.port`,
          );
        }
      }
    }
  }
}

/** Cross-field checks for `companions` inside `DeclaredAppSchema`. */
export function checkDeclaredCompanions(
  declared: {
    readonly app?:
      | {
          readonly dependsOn?: readonly string[] | undefined;
          readonly publicPorts?: readonly PublicPort[] | undefined;
        }
      | undefined;
    readonly processes?: { readonly workers?: readonly { readonly name: string }[] | undefined };
    readonly services?: readonly { readonly name?: string | undefined }[] | undefined;
    readonly storage?: { readonly volumes?: readonly { readonly name: string }[] | undefined };
    readonly companions?: readonly CompanionService[] | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const companions = allCompanionsOf(declared);
  // Without companions here, the plan's own may have them, and its check follows.
  if (companions.length === 0) return;
  checkAppDependsOn(declared.app?.dependsOn, companions, ctx);

  const workerNames = new Set((declared.processes?.workers ?? []).map((w) => w.name));
  const serviceNames = new Set(
    (declared.services ?? []).map((s) => s.name).filter((n): n is string => n !== undefined),
  );
  const volumeNames = new Set((declared.storage?.volumes ?? []).map((v) => v.name));

  for (const [ci, companion] of companions.entries()) {
    if (workerNames.has(companion.name)) {
      ctx.addIssue({
        code: "custom",
        path: ["companions", ci, "name"],
        message: `name "${companion.name}" is already used by a worker in processes.workers; choose a unique service name`,
      });
    }
    if (serviceNames.has(companion.name)) {
      ctx.addIssue({
        code: "custom",
        path: ["companions", ci, "name"],
        message: `name "${companion.name}" is already used by a service in services; choose a unique service name`,
      });
    }
    for (const [vi, mount] of (companion.volumes ?? []).entries()) {
      if (!volumeNames.has(mount.volume)) {
        ctx.addIssue({
          code: "custom",
          path: ["companions", ci, "volumes", vi, "volume"],
          message: `references unknown volume "${mount.volume}"; declare it under storage.volumes first`,
        });
      }
    }
  }

  checkCompanionCycles(companions, ctx);
  checkPortCollisions(declared.app?.publicPorts, companions, ctx);
}
