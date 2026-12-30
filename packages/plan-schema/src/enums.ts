/**
 * Shared enumerations and primitive schemas used by every OpsCrew artefact.
 * The enum values are exhaustive for schema v1 (see data-model.md).
 */
import { posix } from "node:path";
import {
  CLOUD_PROVIDER_DECLARATIONS,
  CLOUD_PROVIDER_IDS,
  type CloudProviderDeclaration,
  PHASES,
} from "@opscrew/contracts";
import { z } from "zod";

/** Programming languages detected in a repository. */
export const LanguageSchema = z.enum([
  "javascript",
  "typescript",
  "python",
  "go",
  "ruby",
  "php",
  "java",
  "rust",
  "elixir",
  "other",
]);
export type Language = z.infer<typeof LanguageSchema>;

/** The runtime an image builder is given, one per app. */
export const RuntimeLanguageSchema = z.enum([
  "node",
  "python",
  "ruby",
  "go",
  "java",
  "dotnet",
  "php",
  "rust",
  "elixir",
  "other",
]);
export type RuntimeLanguage = z.infer<typeof RuntimeLanguageSchema>;

/** Who builds the app's image. */
export const ImageBuilderSchema = z.enum([
  "generated-dockerfile",
  "own-dockerfile",
  "buildpacks",
  "railpack",
]);
export type ImageBuilder = z.infer<typeof ImageBuilderSchema>;

/** Package managers detected in a repository. */
export const PackageManagerSchema = z.enum([
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "pip",
  "poetry",
  "uv",
  "pipenv",
  "none",
]);
export type PackageManager = z.infer<typeof PackageManagerSchema>;

/** Broad shape of the application. */
export const AppKindSchema = z.enum(["static-spa", "ssr", "api", "fullstack", "worker", "unknown"]);
export type AppKind = z.infer<typeof AppKindSchema>;

/** Hosted builder the code was exported from, if any. */
export const PlatformExportSchema = z.enum(["lovable", "bolt", "replit", "v0", "base44", "none"]);
export type PlatformExport = z.infer<typeof PlatformExportSchema>;

/**
 * Backing services an application uses, as detection names them: by what the app talks to (`redis`
 * for a Redis client, `amqp` for an AMQP client), not by what OpsCrew runs for it
 * ({@link SelfHostedServiceKindSchema}).
 */
export const ServiceKindSchema = z.enum([
  "postgres",
  "mysql",
  "mongodb",
  "redis",
  "sqlite",
  "supabase",
  "firebase",
  "s3",
  "stripe",
  "email",
  "queue",
  "websocket",
  "cron",
  "mariadb",
  "amqp",
  "nats",
  "kafka",
  "opensearch",
  "elasticsearch",
  "meilisearch",
  "typesense",
  "clickhouse",
  "neo4j",
  "cassandra",
]);
export type ServiceKind = z.infer<typeof ServiceKindSchema>;

/**
 * Backing services OpsCrew runs as containers next to the app (`plan.services[].kind`), one entry
 * per kind in the service catalog: Valkey for an app on Redis (or Redis 8 or Dragonfly), RabbitMQ
 * for AMQP, Garage for object storage.
 */
export const SelfHostedServiceKindSchema = z.enum([
  "postgres",
  "mysql",
  "mariadb",
  "mongodb",
  "valkey",
  "redis",
  "dragonfly",
  "rabbitmq",
  "nats",
  "kafka",
  "redpanda",
  "garage",
  "opensearch",
  "elasticsearch",
  "meilisearch",
  "typesense",
  "clickhouse",
  "neo4j",
]);
export type SelfHostedServiceKind = z.infer<typeof SelfHostedServiceKindSchema>;

/** Provider-neutral deployment regions. */
export const RegionSchema = z.enum([
  "eu-central",
  "eu-north",
  "us-east",
  "us-west",
  "ap-southeast",
]);
export type Region = z.infer<typeof RegionSchema>;

/**
 * Where OpsCrew deploys a single server (`vps-compose` mode): a server it creates at a built-in
 * cloud server provider (`CLOUD_PROVIDER_IDS`, generated from each provider package's
 * declaration, ADR 0041), or a server the user already owns (`own`), which OpsCrew prepares over
 * SSH but never creates or deletes.
 */
export const VpsProviderSchema = z.enum([...CLOUD_PROVIDER_IDS, "own"]);
export type VpsProvider = z.infer<typeof VpsProviderSchema>;

/** Cloud providers on which OpsCrew creates the server itself. */
export const CloudProviderSchema = VpsProviderSchema.exclude(["own"]);
export type CloudProvider = z.infer<typeof CloudProviderSchema>;

/**
 * The ids of the cloud server providers among `declarations` whose servers are set up by host
 * plans (ADR 0029, D15): the one place OpsCrew tells them apart.
 */
export function hostPlanProviderIds(
  declarations: readonly Pick<
    CloudProviderDeclaration,
    "id" | "serverSetup"
  >[] = CLOUD_PROVIDER_DECLARATIONS,
): ReadonlySet<string> {
  return new Set(
    declarations.filter(({ serverSetup }) => serverSetup === "host-plan").map(({ id }) => id),
  );
}

/**
 * The cloud server providers a plan may name as a cloud target, in order: every declared one but
 * those whose servers are set up by host plans (ADR 0029, D15), which only `target.created` names.
 */
export const CLOUD_TARGET_PROVIDER_IDS: readonly CloudProvider[] = (() => {
  const hostPlan = hostPlanProviderIds();
  return CLOUD_PROVIDER_DECLARATIONS.map(({ id }) => id).filter((id) => !hostPlan.has(id));
})();

/**
 * The server-less targets, which have no server at all: Cloudflare's hosting (`cloudflare-workers`,
 * Workers with static assets) and GitHub Pages (`github-pages`).
 */
export const ServerlessProviderSchema = z.enum(["cloudflare-workers", "github-pages"]);
export type ServerlessProvider = z.infer<typeof ServerlessProviderSchema>;

/**
 * Separately installed managed-cloud targets (ADR 0040: AWS 034, Azure 038, Google Cloud 039).
 */
export const ManagedCloudProviderSchema = z.enum(["aws", "azure", "gcp"]);
export type ManagedCloudProvider = z.infer<typeof ManagedCloudProviderSchema>;

/**
 * Every place OpsCrew can deploy to, as `opscrew/requirements.yaml` and design options name it: a
 * single server ({@link VpsProviderSchema}), a Portainer the user already runs (`portainer`), the
 * user's own computer (`localhost`, its Docker), a server-less target
 * ({@link ServerlessProviderSchema}), a shared hosting account the user already pays for
 * (`hosting`), or a managed cloud target ({@link ManagedCloudProviderSchema}). Only the single
 * servers have a server for OpsCrew to create, size or price.
 */
export const DeployProviderSchema = z.enum([
  ...VpsProviderSchema.options,
  "portainer",
  "localhost",
  ...ServerlessProviderSchema.options,
  "hosting",
  ...ManagedCloudProviderSchema.options,
  "kubernetes",
]);
export type DeployProvider = z.infer<typeof DeployProviderSchema>;

/** True for a target on one server: one OpsCrew creates at a cloud server provider or the user's. */
export function onOneServer(provider: string): provider is VpsProvider {
  return VpsProviderSchema.safeParse(provider).success;
}

/**
 * True for a target the add-ons run on (monitoring, Beszel, Grafana Cloud, Gitea and Headscale):
 * one server, the user's Docker Swarm included, or a Docker Swarm in the user's Portainer.
 */
export function runsAddons(target: { provider: string; swarm?: boolean | undefined }): boolean {
  return onOneServer(target.provider) || (target.provider === "portainer" && target.swarm === true);
}

/** True for a cloud provider on which OpsCrew creates the server itself. */
export function isCloudProvider(provider: string | undefined): provider is CloudProvider {
  return CloudProviderSchema.safeParse(provider).success;
}

/** True for a server-less target's provider: Cloudflare's hosting or GitHub Pages. */
export function isServerlessProvider(provider: string | undefined): provider is ServerlessProvider {
  return ServerlessProviderSchema.safeParse(provider).success;
}

/** True for a shared hosting account's provider (`hosting`, ADR 0030). */
export function isHostingProvider(provider: string | undefined): provider is "hosting" {
  return provider === "hosting";
}

/**
 * True where OpsCrew runs an app without a web process (`app.healthCheck`) besides a Docker Swarm:
 * one server, or the user's Kubernetes cluster.
 */
export function runsWithoutWeb(provider: string): boolean {
  return onOneServer(provider) || isKubernetesProvider(provider);
}

/** True for an existing Kubernetes cluster target (`kubernetes`, ADR 0046). */
export function isKubernetesProvider(provider: string | undefined): provider is "kubernetes" {
  return provider === "kubernetes";
}

/** True for a managed-cloud target's provider (`aws`, ADR 0040). */
export function isManagedCloudProvider(
  provider: string | undefined,
): provider is ManagedCloudProvider {
  return ManagedCloudProviderSchema.safeParse(provider).success;
}

/** Registrars OpsCrew can buy domains with. */
export const RegistrarSchema = z.enum(["cloudflare", "namecheap", "porkbun", "godaddy"]);
export type Registrar = z.infer<typeof RegistrarSchema>;

/** Expected monthly active users. */
export const UserScaleSchema = z.enum(["<1k", "1k-10k", "10k-100k", ">100k"]);
export type UserScale = z.infer<typeof UserScaleSchema>;

/** Uptime expectation. */
export const UptimeSchema = z.enum(["best-effort", "standard", "high"]);
export type Uptime = z.infer<typeof UptimeSchema>;

/** How bad losing the application's data would be. */
export const DataCriticalitySchema = z.enum(["none", "important", "critical"]);
export type DataCriticality = z.infer<typeof DataCriticalitySchema>;

/** Kinds of changes the Code-change agent proposes to the user's repository. */
export const CodeChangeKindSchema = z.enum([
  "dockerfile",
  "dockerignore",
  "health-endpoint",
  "port-config",
  "env-example",
  "build-config",
  "trusted-proxy",
  "secret-removal",
  "other",
]);
export type CodeChangeKind = z.infer<typeof CodeChangeKindSchema>;

/** Lifecycle of a proposed code change. */
export const CodeChangeStatusSchema = z.enum(["pending", "applied", "skipped"]);
export type CodeChangeStatus = z.infer<typeof CodeChangeStatusSchema>;

/** OpsCrew phase names (`PHASES` from `@opscrew/contracts`). Type: `PhaseName` from contracts. */
export const PhaseNameSchema = z.enum(PHASES);

/** Supported currencies. Type: `Currency` from contracts. */
export const CurrencySchema = z.enum(["EUR", "USD"]);

/** An amount of money (`amount` >= 0, finite). Type: `Money` from contracts. */
export const MoneySchema = z.strictObject({
  amount: z.number().nonnegative(),
  currency: CurrencySchema,
});

/** ISO-8601 UTC timestamp, for example `2026-10-11T14:03:00.000Z`. */
export const IsoDateTimeSchema = z.iso.datetime();

/** Repo-relative POSIX path (`apps/web/Dockerfile`, `.` for the root); never absolute. */
export const RepoPathSchema = z
  .string()
  .regex(/^(?!\/)(?![A-Za-z]:)(?!.*\\)(?!(?:.*\/)?\.\.(?:\/|$)).+$/, {
    message:
      "must be a repo-relative path with forward slashes such as `apps/web/Dockerfile` (no leading `/`, drive letter, backslash or `..`)",
  });

/**
 * An absolute POSIX folder in a container image for a persistent volume, such as
 * `/var/lib/app/sqlite`: must start with `/`, not be `/` itself, contain no `.` or `..`
 * segments, and use only characters the image build, seal and Compose mount accept
 * (`A–Z a–z 0–9 . _ - /`).
 */
export const AbsoluteStorageDirSchema = z
  .string()
  .regex(/^\/[A-Za-z0-9._/-]*$/, {
    message:
      'must be an absolute folder in the image such as `/var/lib/app/data`, using only letters, digits, ".", "_", "-" and "/"',
  })
  .refine(
    (value) => {
      const parts = value.split("/").filter(Boolean);
      return parts.length > 0 && parts.every((part) => part !== "." && part !== "..");
    },
    { message: "must be a folder of its own, not `/` and without `.` or `..` segments" },
  );

/**
 * A persistent storage folder (`storage.sqlite.dir`, `storage.files.dir`): either a repo-relative
 * folder (`data`, `storage/app`) or, with the user's own Dockerfile, an absolute folder in the
 * image (`/var/lib/app/sqlite`). A folder that fails both says the message of the schema its leading
 * `/` picks, not the union's generic "Invalid input"; the union keeps both patterns in the JSON
 * Schema.
 */
export const StorageDirSchema = z.union([RepoPathSchema, AbsoluteStorageDirSchema], {
  error: (issue) => {
    if (issue.code !== "invalid_union") return undefined;
    const branch = typeof issue.input === "string" && issue.input.startsWith("/") ? 1 : 0;
    return issue.errors[branch]?.[0]?.message;
  },
});

/** True when a storage folder is an absolute POSIX path in the container image. */
export function isAbsoluteStorageDir(dir: string): boolean {
  return dir.startsWith("/");
}

/** A repository path without `./` or a trailing `/`: `.` for the folder itself. */
export function cleanRepoPath(path: string): string {
  return posix.normalize(path).replace(/\/+$/, "") || ".";
}

/** A storage folder normalized without trailing `/`: preserves leading `/` for absolute paths. */
export function cleanStorageDir(path: string): string {
  if (!path.startsWith("/")) return cleanRepoPath(path);
  return posix.normalize(path).replace(/\/+$/, "") || "/";
}

/**
 * One shell command on a single line, for example `python manage.py migrate --noinput`: not
 * blank, no line breaks or NUL characters.
 */
export const CommandLineSchema = z.string().regex(/^[^\r\n\0]*\S[^\r\n\0]*$/, {
  message: "must be one shell command on a single line",
});

/** Lower-case fully qualified domain name, for example `app.example.com`. */
export const FqdnSchema = z
  .string()
  .regex(
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/,
    { message: "must be a lower-case domain name such as `app.example.com`" },
  );

/** URL path starting with `/`, for example `/health`. */
export const UrlPathSchema = z
  .string()
  .regex(/^\/\S*$/, { message: "must start with `/`, for example `/health`" });

/** Environment variable name (names only, never values). */
export const EnvVarNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, {
  message: "must be an environment variable name such as `DATABASE_URL` (never a value)",
});

/** The engines on Redis's protocol, which take the same modes (`options.mode`). */
export const REDIS_PROTOCOL_KINDS = ["valkey", "redis", "dragonfly"] as const;

/** Prefixes of environment variables that frameworks bake into the frontend at build time. */
export const CLIENT_ENV_PREFIXES = [
  "VITE_",
  "NEXT_PUBLIC_",
  "REACT_APP_",
  "PUBLIC_",
  "NUXT_PUBLIC_",
  "EXPO_PUBLIC_",
  "GATSBY_",
] as const;

/** True when a variable is read at build time and shipped to browsers (never put secrets there). */
export function isClientExposedEnvName(name: string): boolean {
  return CLIENT_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Prefixes the app's variables may not use in a stack: OpsCrew's own values, and the settings
 * Docker Compose reads from the environment it runs in (`COMPOSE_PROJECT_NAME`, `COMPOSE_FILE`, …).
 */
export const RESERVED_PREFIXES = [
  { prefix: "OPSCREW_", reason: "OpsCrew keeps for its own values in the stack's environment" },
  { prefix: "COMPOSE_", reason: "Docker Compose reads as its own settings" },
] as const;

/** What a host-list variable holds: host names or origins (`https://<host>`). */
export type HostListKind = "hosts" | "origins";

/**
 * The host list a variable holds, from its name: `ALLOWED_HOSTS` and `*_ALLOWED_HOSTS` hold host
 * names, `CSRF_TRUSTED_ORIGINS` and `*_CSRF_TRUSTED_ORIGINS` origins. Undefined for any other name.
 * `design` plans these as `derived`, and agents fill them from the deployment; they hold no secret.
 */
export function hostListKind(name: string): HostListKind | undefined {
  if (/^(?:\w+_)?ALLOWED_HOSTS$/.test(name)) return "hosts";
  if (/^(?:\w+_)?CSRF_TRUSTED_ORIGINS$/.test(name)) return "origins";
  return undefined;
}

/** SHA-256 hash of a plan file: 64 hex characters. */
export const PlanHashSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, { message: "must be a SHA-256 hash (64 hex characters)" });

/** TCP port number. */
export const PortSchema = z.int().min(1).max(65535);

/** A container's memory limit in MB (Compose `mem_limit`). */
export const MemoryMbSchema = z.int().positive();
