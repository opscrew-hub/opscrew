/**
 * The app's components besides the web process (FR-1301–FR-1304): workers and cron jobs, the
 * services OpsCrew runs from its catalog, and storage, each only when the app already uses it
 * (FR-1302), with the user's edits to an earlier plan kept (FR-1304).
 */
import { canonicalJson, formatMoney, isUserFacingError, listText } from "@opscrew/core";
import {
  callsHttpsWith,
  callsRoutesWith,
  cloudProcesses,
  DRAGONFLY_MIN_VCPUS,
  jobStart,
  portainerHostSettingProblem,
  providerStorage,
  renderPortainerStack,
  renderRuntimeFiles,
  STORAGE_NAMES,
  serviceSpec,
  splitDatabase,
  sqlDatabases,
} from "@opscrew/iac-templates";
import {
  ComponentNameSchema,
  type DeployPlan,
  type ImageBuilder,
  isCloudHostTarget,
  isHostingProvider,
  isManagedCloudTarget,
  isServerlessProvider,
  type Money,
  type PlanService,
  PlanServiceSchema,
  type ProjectFacts,
  postgresPooler,
  REDIS_PROTOCOL_KINDS,
  type Requirements,
  type SelfHostedServiceKind,
  type ServiceKind,
  ServiceKindSchema,
  serviceVariableEntries,
} from "@opscrew/plan-schema";
import { localhostHostSettingProblem } from "../localhost/preflight";
import { appMemoryLimits, type MemoryLimit, SYSTEM_RESERVE_MB } from "../shared/memory";
import { backgroundJobLibraries } from "./background-jobs";
import { runtimeLanguageOf } from "./builder";
import { convertMoney } from "./cost";
import { computeRuns, schedulerOf } from "./idle-processes";
import { mailServerMemoryText } from "./mail-server";
import {
  loginsUpgradeNotice,
  loginsVersion,
  newPostgresOptions,
  poolerLine,
} from "./postgres-logins";
import {
  defaultStorageOffer,
  expectedStorageUse,
  type ObjectStorage,
  type StorageOffer,
  sqliteMove,
  storageNotOffered,
  storageOffers,
  storageOfferText,
  storagePrice,
} from "./storage";

type Worker = DeployPlan["processes"]["workers"][number];
type CronJob = DeployPlan["processes"]["cron"][number];

/** What design plans next to the web process, as `opscrew/plan.yaml` holds it. */
export interface Components {
  /** The web process's memory limit. */
  app: { memoryMb: number };
  processes: { workers: Worker[]; cron: CronJob[] };
  services: PlanService[];
  storage?: NonNullable<DeployPlan["storage"]>;
  /** Services the app keeps using where they are hosted now. */
  externalServices: ServiceKind[];
  /** The app is a mail server (feature 103), whose containers are mailcow's own. */
  mailServer?: true;
}

/** {@link designComponents}'s result. */
export interface DesignedComponents {
  components: Components;
  /** One plain sentence per component, choice and kept edit, for design's output. */
  lines: string[];
  /** What the user must act on, such as a worker without a command. */
  warnings: string[];
  /** The line among `lines` about the planned bucket, which a preview environment replaces. */
  bucketLine?: string;
  /**
   * The edits kept that the line among `lines` lists ({@link keptChangesLine}); design adds the
   * variables it keeps in plan.yaml to it.
   */
  keptChanges: string[];
  /** `"Left out ..."` lines for absolute Dockerfile storage folders unsupported on the target/builder. */
  droppedStorageLines?: string[];
}

/**
 * Drops unsupported storage folders (`storage.sqlite.dir`, `storage.files.dir`, and
 * `storage.volumes`) when the target or builder cannot mount them, returning the remaining
 * storage, which kinds were dropped, and one `"Left out ... because ..."` line per dropped entry.
 */
export function dropUnsupportedAbsoluteStorage(
  storage: Components["storage"],
  reason: "hosting" | "builder",
): {
  storage: Components["storage"];
  dropped: ("sqlite" | "files" | "volumes")[];
  lines: string[];
} {
  if (storage === undefined) return { storage: undefined, dropped: [], lines: [] };
  const next: NonNullable<Components["storage"]> = {
    ...(storage.objectStorage === undefined ? {} : { objectStorage: storage.objectStorage }),
  };
  const dropped: ("sqlite" | "files" | "volumes")[] = [];
  const lines: string[] = [];
  const why =
    reason === "hosting"
      ? "a hosting account has no container image or volumes, so an absolute folder does not apply"
      : 'an absolute folder in the image applies only with your own Dockerfile (app.build.builder "own-dockerfile")';
  for (const kind of ["sqlite", "files"] as const) {
    const entry = storage[kind];
    if (entry === undefined) continue;
    if (entry.dir.startsWith("/")) {
      dropped.push(kind);
      lines.push(`Left out storage.${kind}.dir ${entry.dir} because ${why}.`);
    } else {
      next[kind] = entry;
    }
  }
  if (storage.volumes !== undefined && storage.volumes.length > 0) {
    const keptVolumes = [];
    let droppedAnyVolume = false;
    for (const volume of storage.volumes) {
      if (reason === "hosting") {
        droppedAnyVolume = true;
        lines.push(
          volume.dir.startsWith("/")
            ? `Left out storage.volumes.${volume.name} (${volume.dir}) because ${why}.`
            : `Left out storage.volumes.${volume.name} (${volume.dir}) because a hosting account has no container volumes.`,
        );
      } else if (volume.dir.startsWith("/")) {
        droppedAnyVolume = true;
        lines.push(`Left out storage.volumes.${volume.name} (${volume.dir}) because ${why}.`);
      } else {
        keptVolumes.push(volume);
      }
    }
    if (droppedAnyVolume) dropped.push("volumes");
    if (keptVolumes.length > 0) next.volumes = keptVolumes;
  }
  return {
    storage: Object.keys(next).length > 0 ? next : undefined,
    dropped,
    lines,
  };
}

/** The line that lists the user's edits of opscrew/plan.yaml that design kept. */
export function keptChangesLine(kept: readonly string[]): string {
  return `Kept your changes in opscrew/plan.yaml: ${listText(kept)}.`;
}

/** The web process's memory limit unless the plan sets another. */
const APP_MEMORY_MB = 512;

/** The service OpsCrew runs for each kind of service an app uses, in the plan's order. */
const RUNS: Readonly<Partial<Record<ServiceKind, SelfHostedServiceKind>>> = {
  postgres: "postgres",
  mysql: "mysql",
  mariadb: "mariadb",
  mongodb: "mongodb",
  redis: "valkey",
  amqp: "rabbitmq",
  nats: "nats",
  kafka: "kafka",
  opensearch: "opensearch",
  elasticsearch: "elasticsearch",
  meilisearch: "meilisearch",
  typesense: "typesense",
  clickhouse: "clickhouse",
  neo4j: "neo4j",
};

/** Engines for the same clients (FR-1320: Kafka and Redpanda; FR-1321a: Redis's protocol). */
const ENGINE_FAMILIES: readonly (readonly SelfHostedServiceKind[])[] = [
  ["kafka", "redpanda"],
  REDIS_PROTOCOL_KINDS,
];

/**
 * True when a previous plan's service of kind `previous` is kept where design plans `fresh`: the
 * same kind, or another engine of its family the user switched to in plan.yaml (Redpanda, Redis 8,
 * Dragonfly). A previous Valkey never is: it is design's default, so design's engine replaces it
 * once the app needs Redis 8 or its Compose file runs Dragonfly.
 */
function keptKind(previous: SelfHostedServiceKind, fresh: SelfHostedServiceKind): boolean {
  if (previous === fresh) return true;
  if (previous === "valkey") return false;
  return ENGINE_FAMILIES.some((family) => family.includes(previous) && family.includes(fresh));
}

/** Kinds the app may reach where they are hosted now (`externalServices`). */
const EXTERNAL_KINDS: ReadonlySet<ServiceKind> = new Set([
  ...(Object.keys(RUNS) as ServiceKind[]),
  "supabase",
  "firebase",
  "s3",
  "stripe",
  "email",
  "cassandra",
]);

/** MongoDB Atlas gives out its SRV form, which an app keeps without being asked (FR-1315). */
const ATLAS = "MongoDB Atlas";

/** A hosted service the interview asks about (FR-1315): keep it, or let OpsCrew run one. */
export interface HostedChoice {
  /** The kind in `keepExternalServices`. */
  kind: ServiceKind;
  /** The hosting providers, for example `Neon`. */
  providers: string[];
  /** The variables the app reaches it with. */
  variables: string[];
  /** The service OpsCrew would run instead. */
  runs: SelfHostedServiceKind;
}

/**
 * The hosted services the interview asks about, by kind: Supabase, and each hosted service OpsCrew
 * could run instead (Neon, PlanetScale, Upstash, CloudAMQP …). MongoDB Atlas and services OpsCrew
 * cannot run are kept without asking.
 */
export function hostedChoices(facts: ProjectFacts): HostedChoice[] {
  const choices = new Map<ServiceKind, HostedChoice>();
  if (facts.services.some((service) => service.kind === "supabase")) {
    choices.set("supabase", {
      kind: "supabase",
      providers: ["Supabase"],
      variables: [],
      runs: "postgres",
    });
  }
  for (const hosted of facts.hostedServices ?? []) {
    const runs = hosted.kind === "redis" ? redisEngine(facts).kind : RUNS[hosted.kind];
    if (runs === undefined || hosted.provider === ATLAS) continue;
    const choice = choices.get(hosted.kind) ?? {
      kind: hosted.kind,
      providers: [],
      variables: [],
      runs,
    };
    if (!choice.providers.includes(hosted.provider)) choice.providers.push(hosted.provider);
    choice.variables.push(hosted.variable);
    choices.set(hosted.kind, choice);
  }
  return ServiceKindSchema.options.flatMap((kind) => choices.get(kind) ?? []);
}

/**
 * The kinds the app keeps where they are hosted unless the interview says otherwise: every hosted
 * service (and Supabase), in schema order.
 */
export function hostedKinds(facts: ProjectFacts): ServiceKind[] {
  const kinds = new Set<ServiceKind>((facts.hostedServices ?? []).map((hosted) => hosted.kind));
  if (facts.services.some((service) => service.kind === "supabase")) kinds.add("supabase");
  return ServiceKindSchema.options.filter((kind) => kinds.has(kind));
}

/**
 * Whether the app keeps a kind where it is hosted now, by the interview's answers (FR-1315): its
 * answer, else `true` for a hosted service the app uses (`hostedKinds`) and `false` for any other
 * kind. Postgres stays where it is with a kept Supabase.
 */
function keepsExternal(
  facts: ProjectFacts,
  answers: Requirements["keepExternalServices"],
): (kind: ServiceKind) => boolean {
  const hosted = new Set(hostedKinds(facts));
  const keeps = (kind: ServiceKind) => answers[kind] ?? hosted.has(kind);
  return (kind) =>
    keeps(kind) || (kind === "postgres" && hosted.has("supabase") && keeps("supabase"));
}

/**
 * The app's services OpsCrew would run next to it on a server, by kind with their names: each kind
 * OpsCrew can run (Redis as Valkey) that the app does not keep where it is hosted
 * ({@link keepsExternal}), in schema order. A server-less target has no server for them.
 */
export function selfHostedServices(
  facts: ProjectFacts,
  answers: Requirements["keepExternalServices"],
): { kind: ServiceKind; title: string }[] {
  const keeps = keepsExternal(facts, answers);
  const used = new Set(facts.services.map((service) => service.kind));
  return ServiceKindSchema.options.flatMap((kind) => {
    const runs = RUNS[kind];
    if (runs === undefined || !used.has(kind) || keeps(kind)) return [];
    return [{ kind, title: kind === "redis" ? "Redis" : serviceSpec(runs).title }];
  });
}

/** `text` in the plan's name form (`[a-z][a-z0-9-]*`), or empty: `celery_beat` → `celery-beat`. */
function nameOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .replace(/-+/g, "-")
    .replace(/-$/, "");
}

/**
 * A worker's name in the plan (`[a-z][a-z0-9-]*`, never one of OpsCrew's own): `celery_beat`
 * becomes `celery-beat`, `cron` becomes `cron-worker`. The interview keys worker commands by it.
 */
export function workerName(name: string): string {
  const valid = nameOf(name) || "worker";
  return ComponentNameSchema.safeParse(valid).success ? valid : `${valid}-worker`;
}

/** The detected workers no convention gives a command, by their plan name (BullMQ, asynq, river). */
export function workersWithoutCommand(facts: ProjectFacts): string[] {
  return (facts.workers ?? [])
    .filter((worker) => worker.command === undefined)
    .map((worker) => workerName(worker.name));
}

/** The library a detected service comes from (`dependency:mysql2` → `mysql2`), when one does. */
function library(facts: ProjectFacts, kind: ServiceKind): string | undefined {
  const evidence = facts.services
    .find((service) => service.kind === kind)
    ?.evidence.find((item) => item.startsWith("dependency:"));
  return evidence?.slice("dependency:".length).replace(/\[[^\]]*\]$/, "");
}

/** The variable detection found the app reading `kind`'s address from. */
function detectedVariable(facts: ProjectFacts, kind: ServiceKind): string | undefined {
  return facts.services.find((service) => service.kind === kind)?.variable;
}

/**
 * For a kind the app reaches at a hosting provider that OpsCrew runs anyway (the interview did
 * not keep it): ` It runs on your server instead of Neon, as the interview answered: …`.
 */
function insteadText(facts: ProjectFacts, kind: ServiceKind): string {
  const hosts = new Set(
    (facts.hostedServices ?? []).filter((h) => h.kind === kind).map((h) => h.provider),
  );
  if (kind === "postgres" && facts.services.some((s) => s.kind === "supabase")) {
    hosts.add("Supabase");
  }
  if (hosts.size === 0) return "";
  return ` It runs on your server instead of ${listText([...hosts])}, as the interview answered: move the data yourself.`;
}

/** `The app uses MySQL through mysql2.` */
function usesText(facts: ProjectFacts, kind: ServiceKind, title: string): string {
  const lib = library(facts, kind);
  return `The app uses ${title}${lib === undefined ? "" : ` through ${lib}`}.${insteadText(facts, kind)}`;
}

/**
 * True when the app's job library keeps its jobs in Redis (FR-1321): Redis comes from the same
 * evidence as the queue (BullMQ, RQ, Sidekiq, Laravel's `QUEUE_CONNECTION=redis`, `celery[redis]`),
 * or Celery's broker URL is Redis's.
 */
function queueOnRedis(facts: ProjectFacts): boolean {
  const strip = (evidence: string) => evidence.replace(/\[[^\]]*\]$/, "");
  const of = (kind: ServiceKind) => facts.services.find((s) => s.kind === kind)?.evidence ?? [];
  const queue = new Set(of("queue").map(strip));
  return of("redis").some((e) => e === "config:redis-broker" || queue.has(strip(e)));
}

/** A cache address the app reads besides the queue's (`REDIS_CACHE_URL`, `CACHE_URL`). */
const CACHE_VARIABLE = /^(?:\w+_)?(?:REDIS_CACHE|CACHE_REDIS|CACHE)_UR[LI]$/;

function separateCacheVariable(facts: ProjectFacts, queue: string | undefined): string | undefined {
  return facts.envVars.find(
    (v) =>
      v.name !== queue &&
      !v.clientExposed &&
      CACHE_VARIABLE.test(v.name) &&
      (v.urlScheme === "redis" || (v.urlScheme === undefined && v.name.includes("REDIS"))),
  )?.name;
}

/** A service entry with the catalog's defaults (FR-1311, FR-1326) and its reason. */
function entry(
  kind: SelfHostedServiceKind,
  reason: string,
  extra: { name?: string; options?: object; variable?: string | undefined } = {},
): PlanService {
  const spec = serviceSpec(kind);
  return PlanServiceSchema.parse({
    ...(extra.name === undefined ? {} : { name: extra.name }),
    kind,
    version: spec.defaultVersion,
    memoryMb: spec.memory.defaultMb,
    enabled: true,
    ...(extra.options === undefined ? {} : { options: extra.options }),
    ...(extra.variable === undefined ? {} : { variable: extra.variable }),
    reason,
    licence: spec.licence.id,
  });
}

/** The services for what the app uses, unless it keeps them where they are hosted. */
function freshServices(
  facts: ProjectFacts,
  kept: (kind: ServiceKind) => boolean,
  dragonflyOffered: boolean,
): PlanService[] {
  const used = new Set(facts.services.map((service) => service.kind));
  const services: PlanService[] = [];
  for (const kind of Object.keys(RUNS) as ServiceKind[]) {
    const runs = RUNS[kind];
    if (!used.has(kind) || runs === undefined || kept(kind)) continue;
    // MariaDB only when the app declares it, and then instead of MySQL (FR-1311).
    if (kind === "mysql" && used.has("mariadb")) continue;
    const spec = serviceSpec(runs);
    const variable = detectedVariable(facts, kind);
    if (kind === "redis") {
      services.push(...redisServices(facts, variable, dragonflyOffered));
    } else if (runs === "mongodb") {
      // Prisma needs transactions, which MongoDB has only in a replica set.
      const replicaSet = facts.services.some(
        (s) => s.kind === "mongodb" && s.evidence.includes("prisma:mongodb"),
      );
      const why = replicaSet ? " It runs as a one-node replica set, because Prisma needs one." : "";
      services.push(
        entry(runs, `${usesText(facts, kind, spec.title)}${why}`, {
          options: { replicaSet },
          variable,
        }),
      );
    } else if (runs === "rabbitmq") {
      services.push(
        entry(runs, `${usesText(facts, kind, "AMQP")} RabbitMQ is the broker that speaks it.`, {
          variable,
        }),
      );
    } else if (runs === "kafka") {
      services.push(
        entry(
          runs,
          `${usesText(facts, kind, "Kafka")} Apache Kafka runs it; Redpanda is the other choice (set this service's kind to redpanda in opscrew/plan.yaml).`,
          { options: { login: readsBrokerLogin(facts) }, variable },
        ),
      );
    } else if (runs === "postgres") {
      // Its own logins for the app and its migrations, from PostgreSQL 15 on (047), and for a
      // PHP app the pooler (050).
      services.push(
        entry(runs, usesText(facts, kind, spec.title), {
          options: newPostgresOptions(spec.defaultVersion, runtimeLanguageOf(facts)),
          variable,
        }),
      );
    } else {
      services.push(entry(runs, usesText(facts, kind, spec.title), { variable }));
    }
  }
  return services;
}

/** The variables the app's Kafka client reads its login from, once a broker asks for one. */
const BROKER_LOGIN_VARIABLES = ["KAFKA_SASL_USERNAME", "KAFKA_SASL_PASSWORD"];

/** Whether the app reads its Kafka login: then a new broker asks for one (FR-1919). */
function readsBrokerLogin(facts: ProjectFacts): boolean {
  return BROKER_LOGIN_VARIABLES.every((name) => facts.envVars.some((v) => v.name === name));
}

/**
 * Whether a Kafka or Redpanda asks for a login (FR-1919), and without one how to turn it on and
 * what the app's client must then send; nothing for the other kinds. Redpanda keeps its login in
 * its own data, so OpsCrew never turns it off: its line says so.
 */
function brokerLoginLine(service: PlanService): string[] {
  if (service.kind !== "kafka" && service.kind !== "redpanda") return [];
  const who = `${serviceSpec(service.kind).title} (${service.name})`;
  const stays =
    service.kind === "redpanda"
      ? " Once on, it stays on: Redpanda keeps it in its own data, so setting login: false would leave it asking for a login the app no longer sends (the guide gives the rpk commands to turn it off by hand)."
      : "";
  return [
    service.options.login
      ? `${who} asks for a login: the app's Kafka client must send SCRAM-SHA-512 with KAFKA_SASL_USERNAME and KAFKA_SASL_PASSWORD, which OpsCrew sets (with KAFKA_SASL_MECHANISM and KAFKA_SECURITY_PROTOCOL).${stays}`
      : `${who} has no login: only the app reaches it. To turn one on, set login: true in its options in opscrew/plan.yaml; the app's Kafka client must then send SCRAM-SHA-512 with KAFKA_SASL_USERNAME and KAFKA_SASL_PASSWORD (KAFKA_SASL_MECHANISM and KAFKA_SECURITY_PROTOCOL hold the mechanism and the protocol).`,
  ];
}

/** An engine on Redis's protocol for the app, and the sentence that says why (FR-1321a). */
interface RedisEngine {
  kind: "valkey" | "redis" | "dragonfly";
  why: string;
}

/** The values of Redis's evidence that start with `prefix` (`redis-modules:`), without it. */
function redisEvidence(facts: ProjectFacts, prefix: string): string[] {
  const evidence = facts.services.find((s) => s.kind === "redis")?.evidence ?? [];
  return evidence.filter((e) => e.startsWith(prefix)).map((e) => e.slice(prefix.length));
}

/**
 * The engine an app on Redis gets (FR-1321a): Redis 8 for a client that needs Redis's own data
 * types (`redis-modules:` evidence), else the engine its own Compose file runs (`compose-image:`):
 * Dragonfly or Redis 8, and Valkey for KeyDB; else Valkey.
 */
function redisEngine(facts: ProjectFacts): RedisEngine {
  const modules = redisEvidence(facts, "redis-modules:");
  const compose = new Set(redisEvidence(facts, "compose-image:"));
  if (modules.length > 0) {
    return {
      kind: "redis",
      why: `${listText(modules)} ${modules.length === 1 ? "needs" : "need"} Redis's own data types (Search, JSON, Time Series or probabilistic structures), which only Redis 8 has together, so Redis 8 runs it.`,
    };
  }
  if (compose.has("dragonfly")) {
    return {
      kind: "dragonfly",
      why: "The app's Compose file runs Dragonfly, so Dragonfly runs it here too.",
    };
  }
  if (compose.has("redis")) {
    return {
      kind: "redis",
      why: "The app's Compose file runs Redis, so Redis 8 runs it here too.",
    };
  }
  if (compose.has("keydb")) {
    return {
      kind: "valkey",
      why: "The app's Compose file runs KeyDB, which has had no release since 2023, so Valkey, which speaks the same protocol, runs instead.",
    };
  }
  return { kind: "valkey", why: "Valkey, Redis's open-source fork, runs it." };
}

/** True when an app on Redis uses BullMQ, whose scripts need Dragonfly's hashtag locks. */
function usesBullmq(facts: ProjectFacts): boolean {
  return facts.services.some((s) => s.evidence.includes("dependency:bullmq"));
}

/**
 * The Redis-protocol services for an app on Redis (FR-1321, FR-1321a), on {@link redisEngine}'s
 * engine: a queue that never evicts and keeps its data on disk when a job library keeps its jobs
 * there, with a separate cache only when the app reads a separate cache address; else a cache.
 * Valkey's reason names Dragonfly as the other choice where it is offered.
 */
function redisServices(
  facts: ProjectFacts,
  variable: string | undefined,
  dragonflyOffered: boolean,
): PlanService[] {
  const engine = redisEngine(facts);
  const { title } = serviceSpec(engine.kind);
  const offer =
    engine.kind === "valkey" && dragonflyOffered
      ? " Dragonfly is the other choice: set this service's kind to dragonfly in opscrew/plan.yaml."
      : "";
  if (!queueOnRedis(facts)) {
    return [
      entry(engine.kind, `${usesText(facts, "redis", "Redis")} ${engine.why}${offer}`, {
        options: { mode: "cache" },
        variable,
      }),
    ];
  }
  const libraries = backgroundJobLibraries(facts);
  const jobs = libraries.length > 0 ? listText(libraries) : "The app's job library";
  const cache = separateCacheVariable(facts, variable);
  return [
    entry(
      engine.kind,
      `${jobs} keeps its jobs in Redis, so it runs as a queue: it never evicts a job and keeps them on disk. ${engine.why}${offer}${insteadText(facts, "redis")}`,
      { options: { mode: "queue" }, variable },
    ),
    ...(cache === undefined
      ? []
      : [
          entry(
            engine.kind,
            `The app reads a separate cache address (${cache}), so the cache gets a ${title} of its own, which drops the least used keys when it is full.`,
            { options: { mode: "cache" }, variable: cache },
          ),
        ]),
  ];
}

/** What a kept edit and a change say, collected for design's output. */
interface Notes {
  /** `the service mysql: memory 768 MB`, for one sentence. */
  kept: string[];
  /** Whole sentences on what design added, removed or changed. */
  changed: string[];
}

/**
 * The options of a kept service: the previous plan's, but of a Dragonfly the user chose over the
 * fresh engine only its mode, its threads and hashtag locks coming from its server and the app's
 * libraries.
 */
function keptOptions(before: PlanService, fresh: PlanService): object {
  return before.kind === "dragonfly" && fresh.kind !== "dragonfly"
    ? { mode: before.options.mode }
    : before.options;
}

/**
 * `memory 768 MB, turned off` for the fields of `after` that differ from `before`; options only
 * between services of one kind (a switched kind is its own edit), without Dragonfly's threads
 * and hashtag locks, which the plan gets from its server (`optionToPlan`) and the app's libraries,
 * and without PostgreSQL's `logins` and `pooler`, which design gives a new database only (a database
 * from before 047 keeps its single login until the user switches it, one from before 050 its direct
 * connections).
 */
function serviceEdits(before: PlanService, after: PlanService): string[] {
  const settings = (service: PlanService) => {
    const {
      threads: _server,
      lockOnHashtags: _libraries,
      logins: _logins,
      pooler: _pooler,
      ...rest
    } = service.options as {
      threads?: number;
      lockOnHashtags?: boolean;
      logins?: string;
      pooler?: string;
    };
    return canonicalJson(rest);
  };
  const options = before.kind === after.kind && settings(before) !== settings(after);
  return [
    ...(before.version !== after.version ? [`version ${after.version}`] : []),
    ...(before.memoryMb !== after.memoryMb ? [`memory ${after.memoryMb} MB`] : []),
    ...(before.enabled !== after.enabled ? [after.enabled ? "turned on" : "turned off"] : []),
    ...(options ? ["its options"] : []),
    ...(before.variable !== after.variable && after.variable !== undefined
      ? [`variable ${after.variable}`]
      : []),
  ];
}

/**
 * The fresh services with the user's edits of the previous plan's (same name, and the same kind or
 * its alternative): version, memory (at least the catalog's minimum), turned off, options and
 * variable. A previous service detection no longer finds stays, with a line saying so: plan.yaml
 * may hold data in it, or the user added it.
 */
function keepServices(
  fresh: PlanService[],
  previous: readonly PlanService[] | undefined,
  notes: Notes,
): PlanService[] {
  if (previous === undefined) return fresh;
  const services = fresh.map((service) => {
    const before = previous.find((p) => p.name === service.name && keptKind(p.kind, service.kind));
    if (before === undefined) {
      notes.changed.push(
        `Added the service ${service.name} (${serviceSpec(service.kind).title}). ${service.reason}`,
      );
      return service;
    }
    const spec = serviceSpec(before.kind);
    const kept = PlanServiceSchema.parse({
      ...service,
      kind: before.kind,
      version: before.version,
      memoryMb: Math.max(before.memoryMb, spec.memory.minimumMb),
      enabled: before.enabled,
      options: keptOptions(before, service),
      ...(before.variable === undefined ? {} : { variable: before.variable }),
      ...(before.variables === undefined ? {} : { variables: before.variables }),
      ...(before.kind === service.kind
        ? {}
        : {
            reason: `${service.reason.split(". ")[0]}. You chose ${spec.title} in opscrew/plan.yaml.`,
            licence: spec.licence.id,
          }),
    });
    const raised = before.memoryMb < spec.memory.minimumMb;
    if (raised) {
      notes.changed.push(
        `Raised the service ${kept.name}'s memory from ${before.memoryMb} MB to ${kept.memoryMb} MB, the least ${spec.title} runs with.`,
      );
    }
    const edits = [
      ...(before.kind === service.kind ? [] : [spec.title]),
      ...serviceEdits(service, raised ? { ...kept, memoryMb: service.memoryMb } : kept),
    ];
    if (edits.length > 0) notes.kept.push(`the service ${kept.name} (${listText(edits)})`);
    return kept;
  });
  for (const before of previous) {
    if (services.some((service) => service.name === before.name)) continue;
    notes.changed.push(
      `${before.name} stays because plan.yaml lists it, though the app no longer seems to use it. Delete it there to remove it.`,
    );
    services.push(before);
  }
  return services;
}

/**
 * The previous plan's services with a Dragonfly the user chose (where design plans another engine
 * of Redis's protocol) replaced by design's engine, on a server with fewer vCPUs than Dragonfly
 * is offered on (FR-1321a), each with a line saying so.
 */
function withoutChosenDragonfly(
  fresh: readonly PlanService[],
  previous: readonly PlanService[] | undefined,
  vcpus: number,
  notes: Notes,
): PlanService[] | undefined {
  return previous?.map((before) => {
    const planned = fresh.find((service) => service.name === before.name);
    const chosen =
      before.kind === "dragonfly" &&
      planned !== undefined &&
      planned.kind !== "dragonfly" &&
      "mode" in planned.options;
    if (!chosen) return before;
    notes.changed.push(
      `The service ${before.name} runs ${serviceSpec(planned.kind).title}, not the Dragonfly opscrew/plan.yaml chose: Dragonfly runs only on a server with ${DRAGONFLY_MIN_VCPUS} or more vCPUs, and yours has ${vcpus}.`,
    );
    return planned;
  });
}

/**
 * Dragonfly's hashtag locks on its queue for an app on BullMQ (FR-1321a), on a Dragonfly the user
 * chose too.
 */
function withBullmqLocks(services: readonly PlanService[], bullmq: boolean): PlanService[] {
  return services.map((service) =>
    service.kind === "dragonfly"
      ? {
          ...service,
          options: {
            ...service.options,
            lockOnHashtags: bullmq && service.options.mode === "queue",
          },
        }
      : service,
  );
}

/** The warning that each BullMQ queue needs a hashtag of its own, per Dragonfly that locks by them. */
function hashtagWarnings(services: readonly PlanService[]): string[] {
  return services.flatMap((service) =>
    service.kind === "dragonfly" && service.enabled && service.options.lockOnHashtags
      ? [
          `Dragonfly (${service.name}) runs with --cluster_mode=emulated --lock_on_hashtags, as BullMQ needs: give each queue's name or prefix its own hashtag, such as {myqueue} (new Queue("{myqueue}") or prefix: "{myqueue}"), or BullMQ's scripts fail. See https://www.dragonflydb.io/docs/integrations/bullmq.`,
        ]
      : [],
  );
}

/**
 * For each Dragonfly the app's Compose file runs on the user's server with fewer vCPUs than it is
 * offered on (FR-1321a: it still runs): it runs one thread there, as Valkey would.
 */
function oneThreadWarnings(services: readonly PlanService[], vcpus: number): string[] {
  return services.flatMap((service) =>
    service.kind === "dragonfly" && service.enabled
      ? [
          `Dragonfly (${service.name}) runs with one thread, because your server has ${vcpus} vCPU and Dragonfly uses one thread per vCPU, so Valkey would do the same job here. It runs because the app's Compose file runs it.`,
        ]
      : [],
  );
}

/** `name`, or `name-2`, `name-3` … when `taken` has it. */
function unique(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  let i = 2;
  while (taken.has(`${name}-${i}`)) i++;
  return `${name}-${i}`;
}

/** The workers and cron jobs of a plan, whose edits a design keeps, and when it was written. */
export type PlannedProcesses = Pick<DeployPlan, "processes" | "updatedAt">;

interface WorkersInput {
  facts: ProjectFacts;
  requirements: Requirements;
  previous: PlannedProcesses | undefined;
  /** True when the interview was answered after the previous plan was written. */
  answeredLater: boolean;
  /** Service names, which a worker's name must not take. */
  serviceNames: ReadonlySet<string>;
}

/** A worker's memory limit in MB unless the plan gives its own. */
const WORKER_MEMORY_MB = 256;

/**
 * Laravel Horizon's: it is a process manager, a master, a supervisor per entry of
 * `config/horizon.php` and their workers, each a full PHP process (about 70 MB booted). A live
 * deploy measured 594 MB at rest with two supervisors and their workers.
 */
const HORIZON_MEMORY_MB = 768;

/** True for a worker that runs Laravel Horizon (`php artisan horizon`). */
function runsHorizon(command: string): boolean {
  return /(^|\s)php\s+artisan\s+horizon(\s|$)/.test(command);
}

/**
 * The workers from the Procfile and the job libraries (FR-1305): their command from detection,
 * else from the plan or the interview (the newer of the two), else none, which the warnings say;
 * each with {@link WORKER_MEMORY_MB}, Horizon with {@link HORIZON_MEMORY_MB}.
 * A previous worker keeps its count, memory, stop grace and whether it runs; a worker the user
 * added stays; a detected one the app no longer has goes.
 */
function workersFor(input: WorkersInput, notes: Notes, warnings: string[]): Worker[] {
  const { facts, requirements, previous } = input;
  const before = new Map((previous?.processes.workers ?? []).map((w) => [w.name, w]));
  const taken = new Set(input.serviceNames);
  const workers: Worker[] = [];
  for (const found of facts.workers ?? []) {
    const base = workerName(found.name);
    const name = unique(base, taken);
    taken.add(name);
    const old = before.get(name);
    const answered = requirements.workerCommands?.[base];
    const command =
      found.command ??
      (input.answeredLater ? (answered ?? old?.command) : (old?.command ?? answered));
    if (command === undefined) {
      warnings.push(
        `OpsCrew found the worker ${name} (${found.evidence.join(", ")}) but no command that starts it, so it is not in the plan. Give its command with \`opscrew interview\`, or add the worker to processes.workers in opscrew/plan.yaml, then run \`opscrew design\` again.`,
      );
      continue;
    }
    const fresh: Worker = {
      name,
      command,
      source: found.source,
      count: 1,
      single: found.single,
      stopGraceSeconds: 30,
      memoryMb: runsHorizon(command) ? HORIZON_MEMORY_MB : WORKER_MEMORY_MB,
      enabled: true,
    };
    if (old === undefined) {
      if (previous !== undefined) notes.changed.push(`Added the worker ${name}: ${command}`);
      workers.push(fresh);
      continue;
    }
    const kept: Worker = {
      ...fresh,
      count: found.single ? 1 : old.count,
      stopGraceSeconds: old.stopGraceSeconds,
      memoryMb: old.memoryMb,
      enabled: old.enabled,
    };
    const edits = [
      ...(kept.count !== fresh.count ? [`${kept.count} copies`] : []),
      ...(kept.memoryMb !== fresh.memoryMb ? [`memory ${kept.memoryMb} MB`] : []),
      ...(kept.stopGraceSeconds !== fresh.stopGraceSeconds
        ? [`stop grace ${kept.stopGraceSeconds} seconds`]
        : []),
      ...(kept.enabled ? [] : ["turned off"]),
    ];
    if (edits.length > 0) notes.kept.push(`the worker ${name} (${listText(edits)})`);
    workers.push(kept);
  }
  for (const old of previous?.processes.workers ?? []) {
    if (workers.some((worker) => worker.name === old.name)) continue;
    if (old.source === "user") {
      workers.push(old);
    } else {
      notes.changed.push(
        `Removed the worker ${old.name}: OpsCrew no longer finds it in the app's Procfile or job libraries.`,
      );
    }
  }
  return workers;
}

/**
 * The plan's workers for a target whose design runs no other components (a managed cloud's, #87):
 * {@link workersFor} with no services beside them, and the warnings on the workers it leaves out.
 */
export function designWorkers(input: {
  facts: ProjectFacts;
  requirements: Requirements;
  /** The plan being replaced, whose worker edits and user-added workers are kept. */
  previous: DeployPlan | undefined;
}): { workers: Worker[]; warnings: string[] } {
  const { previous, requirements } = input;
  const warnings: string[] = [];
  const workers = workersFor(
    {
      ...input,
      answeredLater:
        previous !== undefined &&
        Date.parse(requirements.answeredAt) > Date.parse(previous.updatedAt),
      serviceNames: new Set(),
    },
    { kept: [], changed: [] },
    warnings,
  );
  return { workers, warnings };
}

/** A cron job's name from its route: `/api/cron/cleanup` → `cleanup`. */
export function cronName(route: string): string {
  return nameOf(route.split("?")[0]?.split("/").filter(Boolean).at(-1) ?? "") || "job";
}

/**
 * The cron jobs of `vercel.json` (FR-1308, FR-1309), each calling its route, and a plain PHP
 * app's `cron.php` run as a command (FR-1342); a previous job for the same route keeps its name
 * and whether it runs, and the previous command jobs stay as plan.yaml has them, the `cron.php`
 * job among them once planned (a previous job that runs the same file, whatever its arguments). A
 * new job takes a name no previous command job has.
 */
function cronFor(
  facts: ProjectFacts,
  previous: PlannedProcesses | undefined,
  notes: Notes,
): CronJob[] {
  const before = previous?.processes.cron ?? [];
  const taken = new Set(before.flatMap((job) => (job.command === undefined ? [] : [job.name])));
  const jobs: CronJob[] = [];
  for (const found of facts.cronJobs ?? []) {
    if (found.source === "cron.php") {
      // A previous job that runs the same file (with the user's arguments, say) is that job.
      const file = found.command.split(/\s+/)[1];
      if (before.some((job) => job.command?.split(/\s+/).includes(file ?? found.command))) continue;
      const name = unique("cron", taken);
      taken.add(name);
      jobs.push({ name, schedule: found.schedule, command: found.command, enabled: true });
      if (previous !== undefined) {
        notes.changed.push(`Added the cron job ${name}: ${found.command} on ${found.schedule}.`);
      }
      continue;
    }
    const old = before.find((job) => job.route === found.route);
    const name = old?.name ?? unique(cronName(found.route), taken);
    taken.add(name);
    jobs.push({
      name,
      schedule: found.schedule,
      route: found.route,
      enabled: old?.enabled ?? true,
    });
    if (old?.enabled === false) notes.kept.push(`the cron job ${name} (turned off)`);
    if (old === undefined && previous !== undefined) {
      notes.changed.push(`Added the cron job ${name}: GET ${found.route} on ${found.schedule}.`);
    }
  }
  for (const old of before) {
    if (old.command !== undefined) {
      jobs.push(old);
    } else if (!jobs.some((job) => job.route === old.route)) {
      notes.changed.push(
        `Removed the cron job ${old.name}: vercel.json no longer calls ${old.route}.`,
      );
    }
  }
  return jobs;
}

/**
 * The plan's cron jobs for a target whose design runs no other components (a managed cloud's, 110):
 * {@link cronFor}, with the previous plan's edits kept.
 */
export const designCron = (facts: ProjectFacts, previous: DeployPlan | undefined): CronJob[] =>
  cronFor(facts, previous, { kept: [], changed: [] });

/** What rendering a Portainer stack needs here: nothing of it reaches a file. */
const STACK_CONTEXT = {
  opscrewVersion: "",
  github: { owner: "", repo: "" },
  deploySshPublicKey: "",
};

/**
 * True when the plan's image can call the app's routes with a cron job's secret, by the target's
 * renderer's own rule (the server's runtime files or the Portainer stack; each refuses a route job
 * otherwise): rendering one route job tells. On a cloud's server that no deploy reaches over SSH, the
 * renderer is the one of a cloud's processes; where the cloud starts the jobs, a job calls the app's
 * HTTPS address.
 */
function callsRoutes(plan: DeployPlan): boolean {
  // A function of OpsCrew's calls them there, whatever the image has.
  if (isManagedCloudTarget(plan.target) && computeRuns(plan.target.compute).routes) return true;
  const job = { name: "route", schedule: "@daily", route: "/", enabled: true };
  const probe = {
    ...plan,
    storage: {},
    companions: undefined,
    services: [],
    processes: { workers: [], cron: [job] },
  };
  try {
    if (plan.target.provider === "portainer") renderPortainerStack(probe, STACK_CONTEXT);
    else if (isManagedCloudTarget(plan.target) && schedulerOf(plan.target.compute) !== undefined) {
      jobStart(probe, job);
    } else if (isManagedCloudTarget(plan.target) && !isCloudHostTarget(plan.target)) {
      cloudProcesses(probe);
    } else renderRuntimeFiles(probe);
    return true;
  } catch (error) {
    if (isUserFacingError(error) && error.code === "INVALID_INPUT") return false;
    throw error;
  }
}

/**
 * The names of the plan's new cron jobs on routes its image cannot call (FR-1309), which design
 * plans turned off: jobs the previous plan did not have. A job the user turned on stays on, and
 * the renderer refuses it at provision while it still cannot run.
 */
export function uncallableRouteJobs(plan: DeployPlan, previous: DeployPlan | undefined): string[] {
  const added = newRouteJobs(plan.processes.cron, previous);
  return added.length === 0 || callsRoutes(plan) ? [] : added;
}

/** The names of the enabled jobs of `cron` on routes that no job of the previous plan calls. */
export function newRouteJobs(
  cron: DeployPlan["processes"]["cron"],
  previous: DeployPlan | undefined,
): string[] {
  const before = new Set(previous?.processes.cron.map(({ route }) => route));
  return cron.flatMap(({ name, enabled, route }) =>
    enabled && route !== undefined && !before.has(route) ? [name] : [],
  );
}

/** `The cron job tick calls the app's routes, but` why an image of `builder` can't do that. */
export function routeJobsWhy(names: readonly string[], builder: ImageBuilder | undefined): string {
  const why =
    builder === "own-dockerfile"
      ? "your own Dockerfile builds the image, so OpsCrew knows no tool in it that can call a route with the job's secret"
      : "the image is a static site served by Caddy, whose busybox wget cannot send the job's secret, and a static site answers no route";
  return `${routeJobsAre(names)} the app's routes, but ${why}`;
}

const routeJobsAre = (names: readonly string[]) =>
  names.length === 1
    ? `The cron job ${names[0]} calls`
    : `The cron jobs ${listText([...names])} call`;

/** Why the route jobs `names` are turned off, and what makes them run, for the plan's builder. */
export function routeJobsOffText(names: readonly string[], plan: DeployPlan): string {
  const command =
    "give each job a command that runs its code in the image instead of the route; then set enabled: true.";
  const bash = callsRoutesWith(plan.app.build?.probe) && !callsHttpsWith(plan.app.build?.probe);
  const why = bash
    ? `${routeJobsAre(names)} the app's routes, which on this compute have an HTTPS address, and the image has only bash, which can't call one`
    : routeJobsWhy(names, plan.app.build?.builder);
  const off = `${why}, so OpsCrew turned ${names.length === 1 ? "it" : "them"} off in opscrew/plan.yaml (processes.cron). To run ${names.length === 1 ? "it" : "them"}, `;
  // A cloud's workflow builds the image from a Dockerfile in any case.
  if (isManagedCloudTarget(plan.target)) return `${off}${command}`;
  const fix =
    plan.app.build?.builder === "own-dockerfile"
      ? "let OpsCrew build the image (app.build.builder: railpack with app.build.chosen: user)"
      : "deploy the app with a server that answers the routes (app.build.builder: railpack with app.build.chosen: user)";
  return `${off}${fix}, or ${command}`;
}

interface StorageInput {
  facts: ProjectFacts;
  requirements: Requirements;
  previous: DeployPlan | undefined;
  answeredLater: boolean;
  /** The bucket's name when the plan has none: `<app>-uploads`. */
  appName: string;
  /** The storage server of kind `s3` (076), whose Garage holds the app's bucket. */
  storageServer?: string | undefined;
}

/**
 * The app's bucket in the Garage of the storage server `server` of kind `s3` (076, plan design 8):
 * the plan's Garage bucket kept, else `<app>-uploads`, whatever the interview answered; with a
 * warning for a bucket at a provider it no longer plans.
 */
function storageServerBucket(
  input: StorageInput,
  server: string,
): { storage: ObjectStorage; offers: StorageOffer[]; warning?: string } {
  const old = input.previous?.storage?.objectStorage;
  const expected =
    old !== undefined && !input.answeredLater
      ? old.expected
      : expectedStorageUse(input.requirements.expectedMonthlyUsers);
  const price = storagePrice("garage", expected);
  return {
    offers: [],
    ...(old === undefined || old.provider === "garage"
      ? {}
      : {
          warning: `opscrew/plan.yaml had the bucket ${old.bucket} at ${STORAGE_NAMES[old.provider]}; OpsCrew no longer plans it because the storage server ${server} has kind "s3", whose Garage holds the app's bucket. Its files stay there (destroy never deletes them); copy them to the new bucket yourself.`,
        }),
    storage: {
      provider: "garage",
      bucket: old?.provider === "garage" ? old.bucket : `${input.appName}-uploads`,
      region: "garage",
      cors: input.facts.objectStorage?.presignedUploads ?? false,
      expected,
      price: {
        monthly: price.amount,
        currency: price.currency,
        source: price.source,
        checkedOn: price.checkedOn,
      },
    },
  };
}

/**
 * Object storage for an app with an S3 client, never replacing the app's storage unasked
 * (FR-1316a): none when the interview keeps the app's own storage, or has not answered and the
 * plan has no bucket yet. Otherwise the plan's bucket when it still works there (a bucket at a
 * provider stays where it is, whatever a newer interview answered: moving it is a plan.yaml edit),
 * else the interview's choice when it is offered here, else the cheapest option that is not
 * opt-in, priced for the expected use (FR-1316). Undefined with the options when nothing fits;
 * with a line or a warning for a bucket that stays elsewhere than answered or is no longer planned.
 */
function objectStorageFor(input: StorageInput): {
  storage?: ObjectStorage;
  offers: StorageOffer[];
  line?: string;
  warning?: string;
} {
  const { facts, requirements } = input;
  if (input.storageServer !== undefined) return storageServerBucket(input, input.storageServer);
  const found = facts.objectStorage;
  const old = input.previous?.storage?.objectStorage;
  const s3 = requirements.keepExternalServices.s3;
  if (found === undefined || s3 === true || (s3 === undefined && old === undefined)) {
    return {
      offers: [],
      ...(found !== undefined && s3 === true && old !== undefined
        ? {
            warning: `opscrew/plan.yaml had the bucket ${old.bucket} at ${STORAGE_NAMES[old.provider]}; OpsCrew no longer plans it because the interview keeps the app's own storage. Its files stay there (destroy never deletes them). To keep using it, answer keepExternalServices.s3: false.`,
          }
        : {}),
    };
  }
  const expected =
    old !== undefined && !input.answeredLater
      ? old.expected
      : expectedStorageUse(requirements.expectedMonthlyUsers);
  const offers = storageOffers(requirements, expected);
  const asked = offers.find((offer) => offer.provider === requirements.objectStorage);
  // The plan's choice stays when it is offered here, and a provider's bucket wherever the app runs
  // (after a retarget it stays where it is).
  const keepsOld =
    old !== undefined &&
    (offers.some((offer) => offer.provider === old.provider) ||
      providerStorage(old.provider) !== undefined);
  const chosen = keepsOld
    ? { provider: old.provider, region: old.provider === "garage" ? "garage" : old.region }
    : (asked ?? defaultStorageOffer(offers));
  if (chosen === undefined) return { offers };
  const price = storagePrice(chosen.provider, expected);
  return {
    offers,
    ...(keepsOld && asked !== undefined && asked.provider !== old.provider
      ? {
          line: `The bucket ${old.bucket} stays at ${STORAGE_NAMES[old.provider]}, where the app's files are; to move it, set storage.objectStorage.provider in opscrew/plan.yaml and move the files yourself.`,
        }
      : {}),
    storage: {
      provider: chosen.provider,
      bucket: keepsOld ? old.bucket : `${input.appName}-uploads`,
      region: chosen.region,
      cors: found.presignedUploads,
      expected,
      price: {
        monthly: price.amount,
        currency: price.currency,
        source: price.source,
        checkedOn: price.checkedOn,
      },
    },
  };
}

/** The databases whose catalog entries give the app `DATABASE_URL`, and the name each has otherwise. */
const OWN_DATABASE_VARIABLE: Readonly<Partial<Record<SelfHostedServiceKind, string>>> = {
  postgres: "POSTGRES_URL",
  mysql: "MYSQL_URL",
  mariadb: "MARIADB_URL",
  mongodb: "MONGODB_URI",
};

/**
 * Two databases that both give the app `DATABASE_URL`: the one whose variable the app reads it
 * for keeps it (else the first), and each other one gets a name of its own, which design says.
 * A variable two services would both fill stays with the first. A database whose `variables` map
 * `DATABASE_URL` has it instead ({@link withoutMappedVariables}).
 */
function resolveVariables(services: PlanService[], lines: string[]): PlanService[] {
  const databases = services.filter(
    (s) => s.enabled && OWN_DATABASE_VARIABLE[s.kind] !== undefined,
  );
  const owner = databases.find((s) => s.variable === "DATABASE_URL") ?? databases[0];
  const mapped = databases.some((s) =>
    serviceVariableEntries(s).some(([, name]) => name === "DATABASE_URL"),
  );
  const resolved = services.map((service) => {
    if (mapped || databases.length < 2 || !databases.includes(service)) return service;
    if (service === owner) return { ...service, variable: "DATABASE_URL" };
    const own =
      service.variable !== undefined && service.variable !== "DATABASE_URL"
        ? service.variable
        : (OWN_DATABASE_VARIABLE[service.kind] as string);
    const title = (s: PlanService) => serviceSpec(s.kind).title;
    lines.push(
      `The app has two databases that both use DATABASE_URL: ${title(owner as PlanService)} keeps it, and ${title(service)}'s address goes to ${own}. Make sure the app reads ${title(service)}'s address from ${own}.`,
    );
    return { ...service, variable: own };
  });
  const seen = new Set<string>();
  return resolved.map((service) => {
    if (!service.enabled || service.variable === undefined) return service;
    if (!seen.has(service.variable)) {
      seen.add(service.variable);
      return service;
    }
    const { variable: _taken, ...rest } = service;
    return rest;
  });
}

/**
 * `services` without a detected `variable` (the name the app reads a service's address by) that a
 * mapping (`variables`) gives another value: another service's, or the service's own other than its
 * `url`. The mapping owns the name (#803).
 */
function withoutMappedVariables(services: readonly PlanService[]): PlanService[] {
  const taken = (service: PlanService) =>
    services.some(
      (other) =>
        other.enabled &&
        serviceVariableEntries(other).some(
          ([field, name]) =>
            name === service.variable && !(other.name === service.name && field === "url"),
        ),
    );
  return services.map((service) => {
    if (!service.enabled || service.variable === undefined || !taken(service)) return service;
    const { variable: _taken, ...rest } = service;
    return rest;
  });
}

/**
 * The kinds the running services stand for when not their own: Valkey for Redis. The kind
 * detection reports for the service comes first.
 */
export const STANDS_FOR: Readonly<Partial<Record<SelfHostedServiceKind, readonly ServiceKind[]>>> =
  {
    postgres: ["postgres", "supabase"],
    mariadb: ["mariadb", "mysql"],
    valkey: ["redis"],
    dragonfly: ["redis"],
    rabbitmq: ["amqp"],
    redpanda: ["kafka"],
  };

/**
 * The app's components from its facts, the interview's answers and the plan being replaced
 * (FR-1301–FR-1304, FR-1308, FR-1309, FR-1311–FR-1321):
 * - services by kind with the catalog's version and memory and one reason each; a kind is kept
 *   external when the interview keeps it, a hosted one unless it answered no
 *   (`keepExternalServices`), or when OpsCrew cannot run it (Cassandra);
 * - workers and cron jobs, `storage.sqlite` for an app on SQLite and `storage.files` for the
 *   folder an app writes to and keeps (`facts.files`);
 * - object storage for an app with an S3 client only when the interview lets OpsCrew create a
 *   bucket (FR-1316a): the interview's choice, else the cheapest option for where it runs that is
 *   not opt-in, with Garage as a service on the server when it is the choice;
 * - the previous plan's edits kept: counts, memory, versions, options, a component turned off,
 *   the web process's memory, the object storage choice;
 * - with two databases on `DATABASE_URL`, the one the app reads it for keeps it.
 */
export function designComponents(input: {
  facts: ProjectFacts;
  requirements: Requirements;
  /** The plan being replaced, whose component edits are kept. */
  previous?: DeployPlan | undefined;
  /** Without a `previous`: the workers and cron jobs that the app runs elsewhere. */
  running?: PlannedProcesses | undefined;
  /** The inspected vCPUs of the user's own server, which decide whether Dragonfly is offered. */
  vcpus?: number | undefined;
  /** Optional merge applied to the designed components before component lines are generated. */
  merge?: ((components: Components) => Components) | undefined;
  /** The chosen image builder, when known: builders other than `own-dockerfile` drop absolute image folders. */
  builder?: ImageBuilder | undefined;
  /** The storage server of kind `s3` (076): the bucket is its Garage's. */
  storageServer?: string | undefined;
}): DesignedComponents {
  const { facts, requirements, previous } = input;
  const lines: string[] = [];
  const warnings: string[] = [];
  const notes: Notes = { kept: [], changed: [] };
  const answeredAfter = (plan: PlannedProcesses | undefined) =>
    plan !== undefined && Date.parse(requirements.answeredAt) > Date.parse(plan.updatedAt);
  const answeredLater = answeredAfter(previous);
  const running = previous ?? input.running;
  const keeps = keepsExternal(facts, requirements.keepExternalServices);
  // A Portainer target and this computer cannot run the engines that need a setting of the Docker
  // host: they stay where the app reaches them, with the line that says why.
  const portainer = requirements.provider === "portainer";
  const local = requirements.provider === "localhost";
  const settingProblem = portainer
    ? portainerHostSettingProblem
    : local
      ? localhostHostSettingProblem
      : undefined;
  const kept = (kind: ServiceKind) => {
    const runs = RUNS[kind];
    return (
      keeps(kind) ||
      (settingProblem !== undefined && runs !== undefined && settingProblem(runs) !== undefined)
    );
  };

  const storage = objectStorageFor({
    facts,
    requirements,
    previous,
    answeredLater,
    appName: appNameFor(facts),
    storageServer: input.storageServer,
  });
  const garage =
    storage.storage?.provider === "garage"
      ? [
          entry(
            "garage",
            input.storageServer === undefined
              ? `The app stores files through S3 (${facts.objectStorage?.client}), and Garage keeps them on this server only, with no copy elsewhere.`
              : `The app's bucket is Garage on the storage server ${input.storageServer} (servers[].storage.kind "s3"), which keeps the files on that server's volume.`,
            {
              variable: facts.objectStorage?.variables.find((name) => name.includes("ENDPOINT")),
            },
          ),
        ]
      : [];
  // Whether the server has the vCPUs Dragonfly needs: OpsCrew sizes a server it creates for it,
  // the user's own server has its inspected count, and a Portainer host or this computer is not
  // known. A server-less target has no server at all.
  const dragonflyFits =
    portainer || local || isServerlessProvider(requirements.provider)
      ? undefined
      : requirements.provider !== "own"
        ? true
        : input.vcpus === undefined
          ? undefined
          : input.vcpus >= DRAGONFLY_MIN_VCPUS;
  const fresh = [...freshServices(facts, kept, dragonflyFits === true), ...garage];
  const before =
    dragonflyFits === false
      ? withoutChosenDragonfly(fresh, previous?.services, input.vcpus ?? 0, notes)
      : previous?.services;
  const services = resolveVariables(
    withBullmqLocks(keepServices(fresh, before, notes), usesBullmq(facts)),
    lines,
  );
  warnings.push(...hashtagWarnings(services));
  if (dragonflyFits === false) warnings.push(...oneThreadWarnings(services, input.vcpus ?? 0));
  const workers = workersFor(
    {
      facts,
      requirements,
      previous: running,
      answeredLater: answeredAfter(running),
      serviceNames: new Set(services.map((s) => s.name)),
    },
    notes,
    warnings,
  );
  const cron = cronFor(facts, running, notes);
  const memoryMb = previous?.app.memoryMb ?? APP_MEMORY_MB;
  if (memoryMb !== APP_MEMORY_MB) notes.kept.unshift(`the app's memory (${memoryMb} MB)`);

  const runs = new Set(
    services
      .filter((service) => service.enabled)
      .flatMap((service) => STANDS_FOR[service.kind] ?? (service.kind as ServiceKind)),
  );
  if (storage.storage !== undefined) runs.add("s3");
  const answered = Object.entries(requirements.keepExternalServices).flatMap(([kind, keep]) =>
    keep ? [kind as ServiceKind] : [],
  );
  const used = new Set([...facts.services.map((s) => s.kind), ...answered]);
  const externalServices = ServiceKindSchema.options.filter(
    (kind) => used.has(kind) && EXTERNAL_KINDS.has(kind) && !runs.has(kind),
  );
  const sqlite =
    facts.sqlite === undefined ? undefined : { dir: sqliteMove(facts)?.dir ?? facts.sqlite.dir };
  const keptStorage = {
    ...(sqlite === undefined ? {} : { sqlite }),
    ...(facts.files === undefined ? {} : { files: { dir: facts.files.dir } }),
    ...(storage.storage === undefined ? {} : { objectStorage: storage.storage }),
  };
  const plannedComponents: Components = {
    app: { memoryMb },
    processes: { workers, cron },
    services,
    ...(Object.keys(keptStorage).length > 0 ? { storage: keptStorage } : {}),
    externalServices,
  };
  const unmapped = input.merge === undefined ? plannedComponents : input.merge(plannedComponents);
  const merged = { ...unmapped, services: withoutMappedVariables(unmapped.services) };
  const dropReason = isHostingProvider(requirements.provider)
    ? "hosting"
    : input.builder !== undefined && input.builder !== "own-dockerfile"
      ? "builder"
      : undefined;
  const filtered =
    dropReason === undefined
      ? {
          storage: merged.storage,
          dropped: [] as ("sqlite" | "files" | "volumes")[],
          lines: [] as string[],
        }
      : dropUnsupportedAbsoluteStorage(merged.storage, dropReason);
  const { storage: _oldStorage, ...mergedWithoutStorage } = merged;
  const components: Components = {
    ...mergedWithoutStorage,
    ...(filtered.storage === undefined ? {} : { storage: filtered.storage }),
  };

  lines.push(...componentLines(components, facts));
  lines.push(...filtered.lines);
  lines.push(...externalLines(facts, externalServices, settingProblem));
  const bucketLine =
    facts.objectStorage === undefined
      ? undefined
      : storageText(components, storage.offers, requirements);
  if (facts.objectStorage !== undefined) {
    const { client } = facts.objectStorage;
    if (storage.line !== undefined) lines.push(storage.line);
    if (storage.warning !== undefined) warnings.push(storage.warning);
    if (bucketLine !== undefined) lines.push(bucketLine);
    else if (requirements.keepExternalServices.s3 !== false) {
      // OpsCrew creates no bucket for an app in the user's cluster, so none is offered.
      const other =
        requirements.provider === "kubernetes"
          ? ""
          : " To let OpsCrew create one, answer keepExternalServices.s3: false in `opscrew interview`, which lists the options and their prices.";
      lines.push(
        `The app keeps its files where it stores them now (S3 through ${client}), so OpsCrew plans no bucket.${other}`,
      );
    } else {
      warnings.push(
        `The app stores files through S3 (${client}), but OpsCrew offers no bucket by default where it runs. Choose Garage on the server (objectStorage: garage in \`opscrew interview\`; the files then live on that server only), put the domain on Cloudflare to use Cloudflare R2, or keep the storage the app uses now (keepExternalServices.s3: true).`,
      );
    }
  }
  if (notes.kept.length > 0) lines.push(keptChangesLine(notes.kept));
  lines.push(...notes.changed);
  return {
    components,
    lines,
    warnings,
    ...(bucketLine === undefined ? {} : { bucketLine }),
    keptChanges: notes.kept,
    ...(filtered.lines.length > 0 ? { droppedStorageLines: filtered.lines } : {}),
  };
}

/** The components, one plain sentence each, with each licence that is not permissive (FR-1327). */
function componentLines(components: Components, facts: ProjectFacts): string[] {
  const lines: string[] = [];
  for (const service of components.services) {
    const spec = serviceSpec(service.kind);
    if (!service.enabled) {
      lines.push(`${spec.title} (${service.name}) is turned off in opscrew/plan.yaml.`);
      continue;
    }
    lines.push(
      `${spec.title} ${service.version} (${service.name}, ${service.memoryMb} MB): ${service.reason}`,
      ...brokerLoginLine(service),
      ...(service.kind !== "postgres"
        ? []
        : !loginsVersion(service.version)
          ? [loginsUpgradeNotice(service)]
          : []),
      ...(postgresPooler(service) ? [poolerLine(service)] : []),
    );
  }
  for (const worker of components.processes.workers.filter((w) => w.enabled)) {
    const copies = worker.single
      ? ", one copy only: it schedules jobs"
      : worker.count > 1
        ? `, ${worker.count} copies`
        : "";
    const horizon = runsHorizon(worker.command)
      ? `. Horizon runs several PHP processes (a master, a supervisor per entry of config/horizon.php and their workers), so it gets ${HORIZON_MEMORY_MB} MB by default.`
      : "";
    lines.push(
      `Worker ${worker.name} (${worker.memoryMb} MB${copies}): ${worker.command}${horizon}`,
    );
  }
  for (const job of components.processes.cron.filter((j) => j.enabled)) {
    lines.push(
      job.route === undefined
        ? `Cron job ${job.name} (${job.schedule}, UTC): ${job.command}`
        : `Cron job ${job.name} (${job.schedule}, UTC): GET ${job.route}, with the generated CRON_SECRET as its bearer token, as Vercel sends it.`,
    );
  }
  const sqlite = components.storage?.sqlite;
  if (sqlite !== undefined) {
    const files = facts.sqlite?.paths ?? [];
    const move = sqliteMove(facts);
    const dirLabel = sqlite.dir.startsWith("/") ? sqlite.dir : `${sqlite.dir}/`;
    lines.push(
      `The app keeps its SQLite database${files.length > 1 ? "s" : ""} in ${dirLabel} on a persistent volume, so each deploy stops the old version before the new one starts: two copies never write to it at once.${
        move === undefined
          ? ""
          : ` The database moves there from ${move.from}/, which also holds the app's own files, and ${move.variable} points ${move.reader} at it.`
      }`,
    );
    if (facts.sqlite?.extraDirs !== undefined && facts.sqlite.extraDirs.length > 0) {
      lines.push(
        `Your Dockerfile also names ${listText(facts.sqlite.extraDirs)} for SQLite, which is not kept: OpsCrew keeps one SQLite folder per app.`,
      );
    }
  }
  const files = components.storage?.files;
  if (files !== undefined) {
    const dirLabel = files.dir.startsWith("/") ? files.dir : `${files.dir}/`;
    // What a snapshot copies depends on the plan and on where the app runs: design's snapshot lines say it.
    lines.push(
      `The app keeps the files it writes in ${dirLabel} on a persistent volume: every deploy keeps them.`,
    );
    if (facts.files?.extraDirs !== undefined && facts.files.extraDirs.length > 0) {
      lines.push(
        `Your Dockerfile also names ${listText(facts.files.extraDirs)} as a data folder, which is not kept: OpsCrew keeps one data folder per app.`,
      );
    }
  }
  const volumes = components.storage?.volumes;
  if (volumes !== undefined && volumes.length > 0) {
    const list = volumes.map((volume) => {
      const dirLabel = volume.dir.startsWith("/") ? volume.dir : `${volume.dir}/`;
      return volume.purpose === undefined
        ? `${volume.name} (${dirLabel})`
        : `${volume.name} (${dirLabel} — ${volume.purpose})`;
    });
    lines.push(
      `The app keeps ${volumes.length === 1 ? "the persistent volume" : "persistent volumes"} ${listText(list)}: every deploy keeps them.`,
    );
  }
  // With two SQL databases, the one whose settings an app reading DB_HOST gets, and why.
  const database = splitDatabase(components);
  if (
    database !== undefined &&
    sqlDatabases(components).length > 1 &&
    facts.envVars.some((v) => v.name === "DB_HOST")
  ) {
    const why =
      database.variable === "DATABASE_URL"
        ? "the database that has DATABASE_URL"
        : "the first of them";
    lines.push(
      `The app reads its database's settings one by one (DB_HOST and the others): they come from ${serviceSpec(database.kind).title} (${database.name}), ${why}.`,
    );
  }
  const licences = new Set<string>();
  for (const service of components.services.filter((s) => s.enabled)) {
    const note = serviceSpec(service.kind).licence;
    if (!note.permissive && note.note !== undefined) licences.add(note.note);
  }
  lines.push(...licences);
  return lines;
}

/**
 * What the app keeps using where it is hosted, and why OpsCrew does not run it (with
 * `settingProblem`, a Portainer's or this computer's, also for the engines the target cannot run).
 */
function externalLines(
  facts: ProjectFacts,
  external: readonly ServiceKind[],
  settingProblem: ((kind: SelfHostedServiceKind) => string | undefined) | undefined,
): string[] {
  const lines: string[] = [];
  for (const kind of external) {
    const hosted = (facts.hostedServices ?? []).filter((h) => h.kind === kind);
    const runs = RUNS[kind];
    const problem = runs === undefined ? undefined : settingProblem?.(runs);
    if (hosted.length > 0) {
      const providers = [...new Set(hosted.map((h) => h.provider))];
      lines.push(
        `The app keeps using ${listText(providers)} for ${kind} (${listText(hosted.map((h) => h.variable))}); set its address in the app's production environment.`,
      );
    } else if (problem !== undefined) {
      lines.push(problem);
    } else if (kind === "cassandra") {
      lines.push(
        "Cassandra stays where the app reaches it now: OpsCrew does not run it next to the app, because it needs several nodes and more memory than a small server has. A hosted Cassandra such as DataStax Astra DB works with the app's Cassandra driver.",
      );
    }
  }
  return lines;
}

/**
 * The object storage choice with the other options and their prices, and why Contabo's is not
 * offered when the app is expected to store more than it holds; undefined without a bucket.
 */
function storageText(
  components: Components,
  offers: readonly StorageOffer[],
  requirements: Pick<Requirements, "provider">,
): string | undefined {
  const storage = components.storage?.objectStorage;
  if (storage === undefined) return undefined;
  const { storageGb, egressGbPerMonth } = storage.expected;
  const chosen = {
    provider: storage.provider,
    price: storagePrice(storage.provider, storage.expected),
  };
  const others = offers.filter((offer) => offer.provider !== storage.provider);
  // Offers are cheapest first; a tie with the first counts.
  const inEur = (price: Money) => convertMoney(price, "EUR").amount;
  const cheapest = offers[0] !== undefined && inEur(chosen.price) <= inEur(offers[0].price);
  // What each price leaves out, such as a base price charged once per account.
  const notes = [...new Set([chosen, ...others].flatMap((offer) => offer.price.note ?? []))];
  return [
    `Object storage for the app's files, in the private bucket ${storage.bucket}, priced for ${storageGb} GB stored and ${egressGbPerMonth} GB sent a month (storage.objectStorage.expected): ${storageOfferText(chosen)}${cheapest ? ", the cheapest" : ""}.`,
    ...(others.length > 0
      ? [
          `Also offered here: ${others.map(storageOfferText).join("; ")}. To use another, set storage.objectStorage.provider in opscrew/plan.yaml.`,
        ]
      : []),
    ...notes,
    ...[storageNotOffered(requirements, storage.expected)].filter((line) => line !== undefined),
    ...(storage.cors ? ["It accepts browser uploads from the app's own domain only."] : []),
  ].join(" ");
}

/** DNS-label-safe app name (`^[a-z0-9][a-z0-9-]{0,40}$`) from the project name. */
export function appNameFor(facts: ProjectFacts): string {
  const name = facts.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 41)
    .replace(/-+$/, "");
  return name === "" ? "app" : name;
}

/**
 * The containers' memory on a server of `serverMb`, next to the edge's `edgeMb`, each with its
 * share of the server's monthly price when there is one (SC-1308): `Memory limits: the app 512 MB
 * (€1.37/month), mysql 512 MB (€1.37/month); OpsCrew's edge and the system 512 MB; 1.0 GB of 2 GB
 * free.` A plan's enabled add-ons (Beszel, Grafana Alloy) count as containers too, and so do
 * `others` (the previews another environment runs there). With `server`, the line names the server
 * (`Memory limits on server app: …`). A mail server's says what mailcow needs instead: OpsCrew sets
 * no limits on its containers.
 */
export function memoryText(
  components: Pick<Components, "app" | "processes" | "services"> &
    Partial<Pick<DeployPlan, "observability">> & { mailServer?: unknown },
  serverMb: number,
  edgeMb: number,
  monthly?: Money,
  server?: string,
  others: readonly MemoryLimit[] = [],
): string {
  if (components.mailServer !== undefined) return mailServerMemoryText(serverMb);
  const shared = { label: "OpsCrew's edge and the system", mb: edgeMb + SYSTEM_RESERVE_MB };
  return limitsText([...appMemoryLimits(components), ...others], shared, serverMb, monthly, server);
}

/**
 * The memory of the extra server `server` (feature 018): its (enabled) services' limits, each with
 * its share of the server's monthly price when there is one, the system's share and what stays
 * free: `Memory limits on server db: db 512 MB (€0.78/month); the system 384 MB; 3.1 GB of 4.0 GB
 * free.` The add-ons' containers on it (`addons`, such as monitoring's) follow its services.
 */
export function serverMemoryText(
  server: string,
  services: readonly PlanService[],
  serverMb: number,
  monthly?: Money,
  addons: readonly { name: string; memoryMb: number }[] = [],
): string {
  const limits = [
    ...services.map((service) => ({ name: service.name, memoryMb: service.memoryMb })),
    ...addons,
  ];
  return limitsText(
    limits,
    { label: "the system", mb: SYSTEM_RESERVE_MB },
    serverMb,
    monthly,
    server,
  );
}

/** The memory line of a server: each limit with its share of `monthly`, `shared`, and what stays free. */
function limitsText(
  limits: readonly { name: string; memoryMb: number }[],
  shared: { label: string; mb: number },
  serverMb: number,
  monthly: Money | undefined,
  server: string | undefined,
): string {
  const share = (mb: number) =>
    monthly === undefined
      ? ""
      : ` (${formatMoney({ amount: (monthly.amount * mb) / serverMb, currency: monthly.currency })}/month)`;
  const used = limits.reduce((sum, limit) => sum + limit.memoryMb, 0);
  const free = Math.max(0, serverMb - used - shared.mb);
  const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;
  const where = server === undefined ? "" : ` on server ${server}`;
  return `Memory limits${where}: ${limits.map((l) => `${l.name} ${l.memoryMb} MB${share(l.memoryMb)}`).join(", ")}; ${shared.label} ${shared.mb} MB; ${gb(free)} of ${gb(serverMb)} free.`;
}
