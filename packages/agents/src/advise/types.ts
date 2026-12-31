/**
 * Advise's types (feature 021): the proposals it lists, the readings its rules read and the
 * thresholds they apply (data-model.md, contracts/advise.md).
 */
import type { DependabotAlerts, DependabotPull, IssueDates } from "@opscrew/connector-github";
import type { TuningFacts, TuningLook } from "@opscrew/connector-ssh-host";
import type { CheckResult, ComputeOffer, ProviderExtras, ProviderId } from "@opscrew/contracts";
import {
  type DeployPlan,
  type ProjectFacts,
  type Requirements,
  TuningEntrySchema,
} from "@opscrew/plan-schema";
import { z } from "zod";
import type { BenchmarkReport } from "../benchmark/report";
import type { ReplicationState, SlotReading } from "../replica/readings";
import type { Credential } from "../rotate/inventory";
import type { EmailDnsReading } from "../secure/email-dns";
import type { ResourceReading } from "../status";
import type { ControllerStateSummary, ServersOnDemand } from "../status/controllers";

/**
 * The urgencies, most urgent first. `now`: about to break; `soon`: security findings, a filling
 * disk, over budget; the rest later.
 */
export const URGENCIES = ["now", "soon", "when-convenient"] as const;

/**
 * What a proposal is about, in the order proposals of one urgency are listed: a move in progress
 * first, then a server's size, security, upkeep, savings, and the rest (US1-3).
 */
export const CATEGORIES = [
  "moving",
  "size",
  "security",
  "upkeep",
  "cost",
  "reliability",
  "components",
] as const;

const BasisSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("history"), days: z.number().nonnegative() }),
  z.object({ kind: z.literal("one-reading"), at: z.string().min(1) }),
  z.object({ kind: z.literal("plan") }),
  z.object({ kind: z.literal("account") }),
]);

const ReasonSchema = z.object({
  text: z.string().min(1),
  figure: z.string().min(1).optional(),
  basis: BasisSchema,
});

const PriceSchema = z.object({
  before: z.number().nonnegative(),
  after: z.number().nonnegative(),
  currency: z.enum(["EUR", "USD"]),
  source: z.enum(["live", "static"]),
  asOf: z.string().min(1).optional(),
  /**
   * Which side includes VAT (or sales tax), when one does (Contabo's prices); absent when neither
   * does. OpsCrew has no VAT rate to put both on one basis.
   */
  includesVat: z.object({ before: z.boolean(), after: z.boolean() }).optional(),
});

const PlanChangeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("server-type"),
    server: z.string().min(1),
    serverType: z.string().min(1),
  }),
  z.object({
    kind: z.literal("memory-limit"),
    container: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("web") }),
      z.object({ kind: z.enum(["worker", "service"]), name: z.string().min(1) }),
    ]),
    memoryMb: z.number().int().positive(),
  }),
  z.object({ kind: z.literal("backups"), server: z.string().min(1), enabled: z.literal(true) }),
  z.object({ kind: z.literal("check"), enabled: z.literal(true) }),
  z.object({ kind: z.literal("tuning"), entries: z.array(TuningEntrySchema).min(1) }),
]);

/** A proposal as `--json` and the MCP tool give it. */
export const ProposalSchema = z.object({
  /** `<category>.<server or "env">.<what>`, stable across runs. */
  id: z.string().min(1),
  category: z.enum(CATEGORIES),
  urgency: z.enum(URGENCIES),
  /** The plan's name of the server it concerns (`app` or an extra server). */
  server: z.string().min(1).optional(),
  title: z.string().min(1),
  reasons: z.array(ReasonSchema).min(1),
  price: PriceSchema.optional(),
  /** Where the price is found, when it changes and advise can't say by how much. */
  priceNote: z.string().min(1).optional(),
  /** A plan edit, a command to run, or, with nothing to type, what to do by hand. */
  apply: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("plan"), change: PlanChangeSchema }),
    z.object({ kind: z.literal("command"), command: z.string().min(1) }),
    z.object({ kind: z.literal("manual"), text: z.string().min(1) }),
  ]),
});

/** What a proposal is about. */
export type ProposalCategory = (typeof CATEGORIES)[number];
/** How soon a proposal matters. */
export type Urgency = (typeof URGENCIES)[number];
/** Where a reason's figure comes from. */
export type Basis = z.infer<typeof BasisSchema>;
/** One sentence of why, with its figure. */
export type Reason = z.infer<typeof ReasonSchema>;
/** The monthly price before and after the proposal, net unless `includesVat` says otherwise. */
export type ProposalPrice = z.infer<typeof PriceSchema>;
/** A plan edit `opscrew advise --apply` can make. */
export type PlanChange = z.infer<typeof PlanChangeSchema>;
/** One proposal. */
export type Proposal = z.infer<typeof ProposalSchema>;

/** The rules' thresholds (data-model.md "The thresholds"; the guide states them). */
export const THRESHOLDS = Object.freeze({
  /** The history queries' window, in days. */
  historyDays: 14,
  /** Never a smaller server with fewer days of history. */
  minHistoryDaysToShrink: 7,
  /** The percentile of CPU, memory and a container's memory. */
  percentile: 0.95,
  /** Memory p95 above this share of the server: a larger server. */
  memoryHigh: 0.85,
  /** The 15-minute load above the CPUs for this share of the period: a larger server. */
  loadHighShare: 0.25,
  /** A smaller type holds the p95 with this headroom. */
  shrinkHeadroom: 0.4,
  /** A container's maximum at this share of its limit (or any OOM kill): at its limit. */
  containerAtLimit: 0.95,
  /** The proposed limit: this times the current one, rounded up to 64 MB. */
  limitRaise: 1.5,
  /** A disk this full now. */
  diskHigh: 0.85,
  /** A disk full within this many days (`soon`). */
  diskFullDays: 30,
  /** A disk full within this many days (`now`). */
  diskFullDaysNow: 7,
  /** Restarts of one container in the period: a restart loop. */
  restarts: 3,
  /** The check's issues opened in the period: a flapping check. */
  checkFlaps: 3,
  /** A token expiring within this many days (`soon`). */
  tokenDays: 30,
  /** A token expiring within this many days (`now`). */
  tokenDaysNow: 7,
  /** Postgres's share of a short server's memory (p95 of its container): its own server. */
  databaseShare: 0.5,
  /** Never another copy with fewer days of history. */
  minHistoryDaysToGrow: 1,
  /** The share of a busy server's CPUs or memory that what fills it uses. */
  workerShare: 0.5,
  /** The load above the CPUs for less than this share of the period: a copy that can go. */
  quietShare: 0.05,
  /** The share of the days with more than one server's load: it rises through the day. */
  loadedDays: 0.5,
  /** At most this many such hours on one of those days: it falls again. */
  loadedHoursADay: 18,
  /** Autoscaling at its most copies for this many hours. */
  autoscaleAtMostHours: 24,
  /** Autoscaling on for this many days without starting or stopping a copy. */
  autoscaleUnusedDays: 7,
  /** Autoscaling refusing for this many minutes. */
  autoscaleRefusingMinutes: 60,
  /** A canary left running for this many days. */
  canaryDays: 3,
  /** A session waiting for a lock this many seconds (`soon`). */
  dbBlockedSec: 30,
  /** A session waiting for a lock this many seconds (`now`). */
  dbBlockedSecNow: 300,
  /** A transaction left open (idle in it) this many seconds (`soon`). */
  dbIdleSec: 300,
  /** A transaction left open (idle in it) this many seconds (`now`). */
  dbIdleSecNow: 3600,
  /** A query active this many seconds (`soon`). */
  dbQuerySec: 300,
  /** A query active this many seconds (`now`). */
  dbQuerySecNow: 1800,
  /** Client connections at this share of `max_connections` minus the reserved ones (`soon`). */
  dbConnections: 0.8,
  /** Client connections at this share of `max_connections` minus the reserved ones (`now`). */
  dbConnectionsNow: 0.95,
  /** A statement's mean time, in ms, with at least `dbSlowCalls` calls: slow (`soon`). */
  dbSlowMs: 500,
  /** A statement's mean time, in ms, with at least `dbSlowCalls` calls: slow (`now`). */
  dbSlowMsNow: 2000,
  /** The calls a slow statement has at least: fewer is a one-off report. */
  dbSlowCalls: 50,
  /** The database's share of its disk (`soon`; `now` with the disk itself at `diskHigh`). */
  dbDiskShare: 0.5,
  /** A table flagged for an index has at least this many live rows. */
  dbIndexRows: 10_000,
  /** A table flagged for an index was read in full at least this many times. */
  dbIndexSeqScans: 100,
  /** A table flagged for an index gave at least this many rows a full read, on average. */
  dbIndexRowsPerScan: 5000,
  /** A table flagged for an index had index scans under this share of its full reads. */
  dbIndexScanShare: 0.1,
  /** A benchmark's writes that wait for the disk, a second, below which a database waits long. */
  syncedWrites: 100,
  /** What a host may give to others of the CPU time a benchmark's CPU tests ask for, in percent. */
  stealPercent: 2,
  /** One step of a game with 20 steps a second, in ms. */
  gameStepMs: 50,
  /** A kernel limit used above this share: nearly reached. */
  limitNear: 0.75,
  /** The share of the TCP segments sent again above which a network loses packets. */
  resentShare: 0.02,
  /** With fewer TCP segments than this during the look, that share is chance. */
  resentOf: 1000,
  /** Swapping with at least this share of the memory free: the kernel swaps too early. */
  memoryFree: 0.25,
  /** The memory pages (of 4 KB) moved to or from swap during the look: 1 MB. */
  swappedPages: 256,
});

/** A session `pg_stat_activity` shows waiting for a lock (R21's first query). */
export interface BlockedSession {
  pid: number;
  user: string;
  application: string;
  /** Seconds since its state last changed: how long it has waited. */
  waitedSec: number;
  /** The sessions holding the lock it waits for. */
  blockers: number[];
  /** The first blocker's `application_name`, when it has one. */
  blockerApplication?: string;
}

/** A session with a transaction open, not idle (R21's second query). */
export interface OpenSession {
  pid: number;
  user: string;
  application: string;
  /** `active`, `idle in transaction`, `idle in transaction (aborted)`. */
  state: string;
  /** Seconds its transaction has been open. */
  openSec: number;
  /** Seconds its current (or last) query has run. */
  querySec: number;
}

/** A statement of `pg_stat_statements`, by total time: its normalized text, cut and redacted. */
export interface SlowStatement {
  text: string;
  calls: number;
  meanMs: number;
  /** Its share of every statement's time in the database (0–1). */
  share: number;
}

/** A table of `pg_stat_user_tables` (R23). */
export interface TableScans {
  name: string;
  seqScan: number;
  seqRows: number;
  idxScan: number;
  liveRows: number;
}

/**
 * One PostgreSQL service's statistics, read once with fixed read-only queries (research R20–R23).
 * A part absent was not read: the check stopped before it (`timedOut`, a failure) or, for
 * `statements`, `pg_stat_statements` is off or the version is below 13 (then in `notRead`).
 */
export interface DatabaseReading {
  /** The plan's name of the server it runs on. */
  server: string;
  /** Its Compose service. */
  service: string;
  /** When it was read (ISO 8601). */
  at: string;
  blocked?: BlockedSession[];
  sessions?: OpenSession[];
  connections?: { count: number; max: number; reserved: number };
  statements?: SlowStatement[];
  sizeBytes?: number;
  tables?: TableScans[];
  /** Whether every login may create in the schema `public`; read only when a device has a login. */
  publicCreates?: boolean;
  /** A query hit its time limit, which stopped the check. */
  timedOut?: boolean;
}

/**
 * A PostgreSQL service's standby as its primary reports it (057), read once with the fixed
 * `SELECT`s of `replica/readings`, only while the standby is recorded and not fenced.
 */
export interface ReplicaReading {
  /** The plan's name of the primary's server. */
  server: string;
  /** The PostgreSQL service. */
  service: string;
  /** The standby's server (`replica.server`). */
  standby: string;
  /** When it was read (ISO 8601). */
  at: string;
  /** The standby's state at the primary; `notConnected` when none is connected. */
  state: ReplicationState | "notConnected";
  /** OpsCrew's slot for the standby; absent when the primary has none. */
  slot?: SlotReading;
}

/** A server's 14 days from the self-hosted stack (shares 0–1, memory in bytes). */
export interface ServerHistory {
  /** How far back the figures go. */
  days: number;
  cpuP95?: number;
  memoryP95?: number;
  /** The share of the period the 15-minute load passed the CPUs. */
  loadOverCpus?: number;
  /** Absent for a disk that isn't filling. */
  diskFullInDays?: number;
  /**
   * Of `app` only, and only where servers on demand can be proposed: the server hours the web
   * process needed beside one server's CPUs, each started hour of each server counted whole (up
   * to the copies there are, at least one more).
   */
  extraCopyHours?: number;
  /** Of `app` only, as {@link extraCopyHours}: the days with such an hour. */
  extraCopyDays?: number;
  /**
   * Why these days can't show what is safe to take away, in words: they hold another size of this
   * server, or other copies of what runs on it, than today's, or that isn't known. Absent when they
   * do show it.
   */
  unsettled?: string;
  containers: {
    service: string;
    /** How far back its figures go. */
    days?: number;
    /** The CPUs its containers used together at the 95th percentile (1 is one CPU). */
    cpuP95?: number;
    memoryP95?: number;
    memoryMax?: number;
    limit?: number;
    restarts?: number;
    oomKills?: number;
  }[];
  /**
   * What couldn't be read, in plain words for the report: a query that failed (its figure is then
   * absent), or figures that stopped (then no limit and no disk trend).
   */
  notRead?: string[];
}

/** One server's readings: the moment `status` reads, and its history when the stack has one. */
export interface ServerReadings {
  now: ResourceReading;
  history?: ServerHistory;
}

/** One provider's offers and extra costs in one location, from its catalogue. */
export interface PriceList {
  provider: ProviderId;
  location: string;
  offers: ComputeOffer[];
  extras: ProviderExtras;
}

/** What the autoscaler on the app's server left there (feature 100). */
export interface AutoscalerReading {
  /** When it was read (ISO 8601). */
  at: string;
  /** Its state as `status` shows it; absent while it left none. */
  controller?: ControllerStateSummary;
  /** When its recipe was installed (ISO 8601). */
  installedAt?: string;
  /** That it refuses to act up to now: since when, why, and for which worker (none: the web copies). */
  refusing?: { since: string; reason: string; worker?: string };
}

/** A canary release that takes a share of the visitors on the app's server. */
export interface CanaryReading {
  /** When it was read (ISO 8601). */
  at: string;
  /** The share of the visitors it gets, in percent. */
  percent: number;
  /** When its container was created (ISO 8601). */
  startedAt: string;
  /** Why it can't be promoted now, to follow "The canary" (say, Docker keeps restarting it). */
  trouble?: string;
}

/** Everything advise's rules read, gathered once per run. */
export interface Readings {
  /** When the readings were taken (ISO 8601). */
  at: string;
  /** Per server, by the plan's name (`app` or an extra server). */
  servers: Record<string, ServerReadings>;
  plan: DeployPlan;
  /**
   * The memory limits of what runs beside the app on its server, in MB: the previews another
   * environment runs there (spec.md US9), or the apps from other repositories that share it (030).
   */
  besideAppMb?: number;
  requirements?: Requirements;
  /** Detected project facts (`opscrew/architecture.json`), when present; used for scale-out readiness. */
  facts?: ProjectFacts;
  prices: PriceList[];
  upkeep: {
    /** Absent when it couldn't be read (then listed in `notRead`). */
    dependabot?: DependabotAlerts;
    /** Dependabot's open pull requests. */
    pulls: DependabotPull[];
    /** The tokens' expiry, ISO 8601, for the tokens that have one. */
    tokens: { service: "github" | "cloudflare"; expiresAt: string }[];
    /** The environment's credentials with their dates; absent when not read. */
    credentials?: Credential[];
    /** `secure`'s host checks per server, by the plan's name. */
    hostChecks: Record<string, CheckResult[]>;
    /** Read-only SPF/DMARC DNS reading when the app configures a sending domain on its zone. */
    emailDns?: EmailDnsReading;
  };
  /** The scheduled check's issues opened in the period; absent when not read. */
  check?: IssueDates[];
  /** By server, its benchmark of the last year, while its hardware is the same (feature 106). */
  benchmarks?: Record<string, BenchmarkReport>;
  /** The servers on which a benchmark was cut off and left something. */
  benchmarkLeftovers?: string[];
  /**
   * By server, its kernel settings and what its counters did while OpsCrew watched (feature 106);
   * only where OpsCrew can set them.
   */
  tuning?: Record<string, { facts: TuningFacts; look: TuningLook }>;
  /** Each PostgreSQL service read over SSH; absent when there is none to read. */
  databases?: DatabaseReading[];
  /** Each streaming standby as its primary reports it (057); absent when there is none read. */
  replicas?: ReplicaReading[];
  /** The autoscaler's state and log, when the plan scales copies and it was read (feature 100). */
  autoscaler?: AutoscalerReading;
  /** The canary that runs on the app's server; absent without one (or not read). */
  canary?: CanaryReading;
  /** What couldn't be read, each with why. */
  notRead: string[];
  /**
   * What every `opscrew` command a proposal names adds: ` --app …`/` --env …` from commandFlags,
   * empty for the default.
   */
  flags: string;
}

/** What `opscrew advise` reports. */
export interface AdviceReport {
  /** Ordered by urgency, then category. */
  proposals: Proposal[];
  /** Per server: `history` with its days, or `one-reading`. */
  basis: Record<string, Basis>;
  /** What was read. */
  checked: string[];
  /** What couldn't be read, each with why. */
  notRead: string[];
  /** The kernel settings that would help and aren't proposed, each with why (FR-10615). */
  notProposed?: string[];
  /**
   * Monitoring is off and the app's server is one OpsCrew created (Hetzner or DigitalOcean): its
   * 14 days of figures would let advise also propose a smaller server.
   */
  suggestMonitoring: boolean;
  /** The servers autoscaling created that run now, and what they cost; absent without any pool. */
  onDemand?: ServersOnDemand;
}
