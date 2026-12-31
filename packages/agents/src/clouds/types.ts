/**
 * What OpsCrew asks a managed cloud (feature 119): its code for each command, its words and its
 * rules. Each cloud answers in its own folder (`<cloud>/facts.ts`, `<cloud>/cloud.ts`), and shared
 * code reads `cloudFacts(id)` or `cloudOf(id)` instead of comparing ids. Every member is required,
 * also where most clouds answer nothing, so that a new cloud has to answer each question.
 */
import type {
  IacApplyResult,
  IacEngine,
  ManagedCloudConnector,
  ManagedCloudLogLine,
  ManagedCloudProviderDefinition,
  ManagedCloudSnapshotEntry,
  ManagedCloudStatusSummary,
  PlanSummary,
  PolicyResult,
} from "@opscrew/contracts";
import type {
  DeclaredApp,
  DeployPlan,
  DesignOption,
  ManagedCloudProvider,
  ProjectFacts,
  Requirements,
} from "@opscrew/plan-schema";
import type { ManagedCloudVariable } from "../apps/secret-names";
import type { PhaseDeps } from "../context";
import type { DriftReport } from "../drift/types";
import type { ManagedStore } from "../provision/managed-values";
import type { LaterPlan, ProvisionServices } from "../provision/types";
import type { AppEnvironment } from "../shared/app-env";
import type { MovedAway } from "../shared/cloud-bucket-life";
import type { ManagedAppAt, ManagedDatabaseAt } from "../shared/managed-cloud";
import type { ManagedDnsRecord, ManagedDnsZone } from "../shared/managed-dns";
import type { NewEnvironment } from "../shared/managed-environment";
import type { RepoTrust } from "./repo-trust";

/** A plan's target at a managed cloud. */
export type CloudTarget = Extract<DeployPlan["target"], { provider: ManagedCloudProvider }>;

/** The app that a command is about; `engine` reads its infrastructure's outputs, where one does. */
export interface CloudAppInput {
  readonly plan: DeployPlan;
  readonly engine?: IacEngine;
}

export interface CloudDesignInput {
  readonly facts?: ProjectFacts;
  readonly requirements?: Requirements;
  readonly declared?: DeclaredApp;
  readonly optionId?: string;
  readonly choose?: (options: readonly DesignOption[]) => Promise<string>;
  readonly setFlags?: readonly string[];
  readonly branch?: string;
  readonly environment?: NewEnvironment;
  readonly appName?: string;
  /** Prices and plans without writing `opscrew/plan.yaml`. */
  readonly preview?: true;
}

export interface CloudDesign {
  readonly options: DesignOption[];
  readonly chosen: DesignOption;
  readonly plan: DeployPlan;
  readonly priceSource: "live" | "static";
  readonly warnings: string[];
  readonly lines: string[];
}

export interface CloudProvisionInput {
  readonly plan: DeployPlan;
  readonly engine: IacEngine;
  /** The app's GitHub repository (`owner/repo`); absent when it isn't known. */
  readonly githubRepo?: string;
  /** The repository as the cloud's login trusts it (`repoTrust`), from `shared/token-subject`. */
  readonly githubSubjectRepo: string | undefined;
  readonly cloudflare?: ManagedDnsZone;
  readonly planOnly?: boolean;
  readonly approveHashes?: readonly string[];
  readonly valueServices?: Pick<ProvisionServices, "askEnv" | "askEnvBatch">;
  /** A move's new side: the domain keeps leading to the old one. */
  readonly holdAddress?: boolean;
}

export interface CloudProvision {
  readonly renderedFiles: readonly string[];
  readonly planSummary: PlanSummary;
  readonly policyResults: readonly PolicyResult[];
  readonly applied: boolean;
  readonly applyResult?: IacApplyResult;
  readonly dnsRecords: readonly ManagedDnsRecord[];
  readonly heldDnsRecords?: readonly ManagedDnsRecord[];
  readonly dnsPlanHash?: string;
  readonly leftDnsPlanHash?: string;
  /** What a run that only plans leaves for the one that applies. */
  readonly later?: LaterPlan[];
  readonly typedName?: string;
  readonly mergeFirst?: string;
  /** For a server that a deploy reaches over SSH: its address, whether it is new, its settings. */
  readonly serverHost?: string;
  readonly serverCreated?: boolean;
  readonly appEnvironment?: AppEnvironment;
  /** Where the domain is bound to the app in a step of its own: whether it is, or the plan that waits. */
  readonly domainBound?: boolean;
  readonly bindingPlanHash?: string;
}

export interface CloudDestroyInput {
  readonly plan: DeployPlan;
  readonly engine: IacEngine;
  /** Also deletes the app's files, through an approval of their own. */
  readonly deleteData?: boolean;
  /** The place, in words, that the domain leads to again: a move there was undone. */
  readonly backAt?: string;
  /** The end of a move: the app runs elsewhere. */
  readonly moved?: MovedAway;
}

/** A cloud's advice on the plan. */
export interface CloudAdvice {
  readonly id: string;
  readonly severity: "info" | "warn";
  readonly title: string;
  readonly detail: string;
  readonly estimatedMonthlySavingsUsd?: number;
}

export interface CloudLogsInput extends CloudAppInput {
  readonly limit: number;
  readonly since?: Date;
  /** One part of the app, where {@link CloudFacts.logsByPart} says so. */
  readonly service?: string;
}

/** The lines that a cloud's log store keeps, the store in words, and what may be missing (or ""). */
export interface CloudLogs {
  readonly store: string;
  readonly lines: readonly ManagedCloudLogLine[];
  readonly note: string;
}

export interface CloudVerify {
  readonly ok: boolean;
  readonly checks: readonly {
    readonly id: string;
    readonly ok: boolean;
    readonly detail: string;
    /** Cloudflare Access's login page answered instead of the app: nothing is known of it. */
    readonly login?: true;
  }[];
}

/** The client that an app's bucket at a cloud is for. */
export interface CloudBucketClient {
  /**
   * The app's client of the cloud's own, which goes first there as it needs no key; absent for S3's,
   * and with `keyed`, for an app with both whose files go by the S3 one.
   */
  readonly own?: NonNullable<ProjectFacts["googleStorage"]> | undefined;
  /** What the bucket has to allow that client, where the cloud's buckets differ in it. */
  readonly allows?: { readonly signsLinks: boolean; readonly s3Key: boolean };
}

/** The app's bucket in the infrastructure of a cloud: what a command finds it and its parts by. */
export interface CloudBucketParts {
  /** The bucket's resource, and its attribute with the name. */
  readonly type: string;
  readonly name: string;
  readonly attribute: string;
  /** What stays with it, by address: its own settings, and what it is in. */
  readonly with: readonly string[];
  /** Of those, what it is in and goes with, where the cloud has such a thing. */
  readonly container?: string;
  /** The account of the key that the app reaches it with, and that account's right to it. */
  readonly key?: readonly string[];
  /** The right the app has to its files, the narrower one first, and who has it. */
  readonly rights: readonly {
    readonly type: string;
    readonly name: string;
    readonly identity: string;
    readonly right?: string;
  }[];
  /** The outputs that name a bucket the state doesn't hold, for the look at its rules. */
  readonly outputs: (name: string) => Record<string, unknown>;
}

/** The release command's part of a cloud's infrastructure (`app.releaseCommand`). */
export interface CloudReleaseTask {
  /** The kind of resource that runs it; `undefined` where the deploy starts a task of its own. */
  readonly job: string | undefined;
  /** What the deploy may do for it, for an approval. */
  readonly rights: string;
  /** Whether the app had one before `planJson`, without a {@link job}; `undefined`: no change. */
  readonly hadBefore: (planJson: unknown) => boolean | undefined;
  /**
   * What the cloud charges for it beside the price, after a space, or ""; `addsForData` says whether
   * the plan makes a resource of that type for the data task.
   */
  readonly charge: (addsForData: (type: string) => boolean) => string;
}

/**
 * What a managed cloud calls things and how it behaves (`<cloud>/facts.ts`), for any code to read
 * through `cloudFacts(id)`: it runs none of the cloud's code.
 */
export interface CloudFacts {
  /** What it calls the account that holds and pays for the app's resources. */
  readonly account: string;
  /** Its web console, and where that shows log lines and the backups of the databases it runs. */
  readonly console: string;
  readonly logsConsole: string;
  readonly databaseConsole: string;

  /** Whether its autoscaling stops the copies it no longer needs, by the compute's settings. */
  readonly stopsSpareCopies: (config: Readonly<Record<string, unknown>>) => boolean;
  /** How many copies of the web process a start gives back. */
  readonly webCopies: (target: CloudTarget) => number;
  /** Whether `logs` can show one part's lines on `target`: the app's own server is asked for them. */
  readonly logsByPart: (target: CloudTarget) => boolean;

  // The design.
  /**
   * Whether an edge with OpsCrew's probe rule is in front of the app; `undefined` where OpsCrew has
   * no such rule.
   */
  readonly probeRule: (target: CloudTarget) => boolean | undefined;
  /** Whether a design keeps a cache of the deployed app that its compute can't reach. */
  readonly keepsUnusedCache: boolean;
  /** Whether the cloud's own design keeps the server size of a deployed app. */
  readonly keepsOwnSizes: boolean;
  /** Whether an app whose web process never runs twice needs a stop grace on `target`. */
  readonly singleStopGrace: (target: CloudTarget) => boolean;
  /** What visitors see while a recreate replaces the app, where no proxy holds their requests. */
  readonly recreatePause: string | undefined;
  /** Whether an apply can start a part of the app that is stopped. */
  readonly applyStartsStopped: boolean;
  /** The account that the plan names; `undefined` where the credentials alone choose it. */
  readonly plannedAccount: (target: CloudTarget) => string | undefined;
  /** How a deploy's login names the repository; `undefined`: the deploy signs in over SSH. */
  readonly repoTrust: (target: CloudTarget) => RepoTrust | undefined;

  // The app's bucket.
  readonly bucketClient: (facts: ProjectFacts, keyed: boolean) => CloudBucketClient;
  /**
   * How an app with an S3 client signs in to a bucket of its own, to end the interview's sentence on
   * one; `undefined` where OpsCrew offers none.
   */
  readonly bucketSignInText: string | undefined;
  /** How an app that is connected to its bucket signs in to it, by the bucket's settings. */
  readonly bucketSignIn: (
    config: Readonly<Record<string, string | number | boolean>>,
  ) => "role" | "google" | "key";
  /** What it calls such a store (`bucket`), and where the user deletes one by hand. */
  readonly store: string;
  readonly storeConsole: string;
  readonly bucket: CloudBucketParts;
  /** The marks OpsCrew gives the app's bucket, in words. */
  readonly ownMarks: (app: string, environment: string) => string;
  /** Whether a computer outside the app's network can read the files. */
  readonly readsFilesFromOutside: boolean;
  /** What the user has to know to reach a bucket whose app is gone, after a space, or "". */
  readonly leftFilesNote: string;
  /** Whether the files go with their bucket, in the apply that deletes it, and not before it. */
  readonly filesGoWithStore: boolean;
  /** What nobody can bring back once the files are deleted. */
  readonly filesGone: string;
  /** Whether the app uses its bucket without a setting that connects it. */
  readonly alwaysConnected: boolean;
  /** Whether the cloud completed the bucket's name, so that no later deployment comes to it. */
  readonly completedName: (target: CloudTarget) => boolean;
  /**
   * The new name that an earlier OpsCrew's bucket gets, which only a new one can have: whether
   * `name` is such an old one, why the plan deletes it, and how to keep its files.
   */
  readonly renamesStore:
    | {
        readonly isOld: (name: string) => boolean;
        readonly why: string;
        readonly keep: string;
      }
    | undefined;

  // The app's files, put back to a moment.
  /** What the cloud doesn't say about them; `recent`: the moment is one it still keeps. */
  readonly oldFilesNotes: (at: {
    readonly undoes: string | undefined;
    readonly recent: boolean;
  }) => readonly string[];
  /** What undoing it does otherwise with a file that comes back, after a space, or "". */
  readonly undoFilesNote: string;

  readonly releaseTask: CloudReleaseTask;

  // A move there and back.
  /** Where the app answers by the infrastructure's outputs, whatever its domain says. */
  readonly endpoint: (outputs: Readonly<Record<string, unknown>>) => string | undefined;
  /** The address for a domain that is its zone's root, where the cloud has one for it. */
  readonly rootAddress: (outputs: Readonly<Record<string, unknown>>) => string | undefined;
  /** The record that proves the domain to it, and the output that lists them. */
  readonly domainProof: { readonly type: "CNAME" | "TXT"; readonly output: string };
  /** How long it may take to serve a certificate that it just made. */
  readonly certificateMinutes: number;
  /**
   * Whether a deploy leaves a stopped worker or job without the app, so that it needs one more once
   * it runs again. On the others it gets the app and stays stopped.
   */
  readonly deploysLeaveStopped: boolean;
  /**
   * What an app has to change first so that a server can reach its files, where it signs in to its
   * bucket with the cloud's own library; `undefined` where it does so with an S3 client.
   */
  readonly keylessFilesHint: string | undefined;

  // The database's snapshots.
  /** Whether the plan has the cloud's daily backups on. */
  readonly dailyBackups: (target: CloudTarget) => boolean;
  /** Whether the cloud deletes a snapshot taken by hand by itself, as old as its daily ones. */
  readonly expiresSnapshots: boolean;
  /** Whether the database can go back to any time that the cloud still keeps. */
  readonly restoresToATime: boolean;
  /** Whether a specific database `service` on this cloud supports point-in-time restore. */
  readonly restoresServiceToATime: (service: string) => boolean;
  /** Whether the cloud says the name of a snapshot that OpsCrew took. */
  readonly namesSnapshots: boolean;
  /** Whether the cloud takes no snapshot by hand of a server of this size. */
  readonly takesNone: (size: string) => boolean;
  /**
   * How long the snapshot that a restore takes first is kept and what it costs: `kept` is how long
   * the cloud keeps its daily ones, and `until` says that it stays until the user deletes it.
   */
  readonly wayBackKept: (kept: string, until: string) => string;
  /** Whether only OpsCrew's data task reaches a throwaway copy, and only with that copy's password. */
  readonly closesCopies: boolean;
  /** Until when the sign-in lasts, for an approval; `endsAt` where the cloud says it. */
  readonly signInEnds: (endsAt: string | undefined) => string;
  /** How a design on `compute` gets the data task, when a provision alone doesn't bring it. */
  readonly dataTaskHint: (compute: string | undefined, flags: string) => string | undefined;

  /**
   * The managed transactional email service configured on `target`, if any (e.g. Amazon SES
   * `ses-smtp` or `ses-api` on AWS); `undefined` when the app has no managed email on this cloud.
   */
  readonly managedEmail: (target: CloudTarget) =>
    | {
        readonly service: string;
        readonly displayName: string;
        readonly mode: "smtp" | "api";
        readonly envNames: readonly string[];
        readonly autoRotates: boolean;
      }
    | undefined;
}

/**
 * One managed cloud: its facts, and its code for each command (`<cloud>/cloud.ts`). What a cloud
 * needs first (its own project, its store's address) is its entry's to find.
 */
export interface Cloud extends CloudFacts {
  readonly design: (deps: PhaseDeps, input: CloudDesignInput) => Promise<CloudDesign>;
  /** @throws OpsCrewError `PHASE_PRECONDITION` where the cloud needs a known repository. */
  readonly provision: (deps: PhaseDeps, input: CloudProvisionInput) => Promise<CloudProvision>;
  readonly destroy: (
    deps: PhaseDeps,
    input: CloudDestroyInput,
  ) => Promise<{
    readonly destroyed: boolean;
    readonly planSummary: PlanSummary;
    readonly recordsLeft: readonly string[];
  }>;
  readonly drift: (
    deps: PhaseDeps,
    input: {
      readonly plan: DeployPlan;
      readonly engine: IacEngine;
      readonly githubRepo: string;
      readonly githubSubjectRepo: string | undefined;
    },
  ) => Promise<DriftReport>;
  readonly status: (
    deps: PhaseDeps,
    input: CloudAppInput,
  ) => Promise<{
    /** Absent for a compute whose own state isn't read. */
    readonly status?: ManagedCloudStatusSummary;
    readonly lines: string[];
  }>;
  readonly verify: (
    deps: PhaseDeps,
    input: CloudAppInput & { readonly url?: string },
  ) => Promise<CloudVerify>;
  readonly logs: (deps: PhaseDeps, input: CloudLogsInput) => Promise<CloudLogs>;
  readonly advise: (
    deps: PhaseDeps,
    input: { readonly plan: DeployPlan },
  ) => Promise<readonly CloudAdvice[]>;
  /**
   * Stops a rotation while the app reads its values from another store than the plan's.
   * @throws OpsCrewError `PHASE_PRECONDITION` then; nothing was rotated.
   */
  readonly requireStoreInUse: (deps: PhaseDeps, plan: DeployPlan) => Promise<void>;
  /** Writes the app's new secrets, once their plan is approved. */
  readonly rotateSecrets: (
    deps: PhaseDeps,
    input: CloudAppInput & {
      readonly secrets: readonly { readonly name: string; readonly value: string }[];
    },
  ) => Promise<{ readonly planHash: string; readonly written: readonly string[] }>;
  /** The cloud's package, and where the app's values go there: this environment's own store. */
  readonly valueStore: (
    deps: PhaseDeps,
    input: { readonly plan: DeployPlan; readonly engine: IacEngine },
  ) => Promise<{ readonly plugin: ManagedCloudProviderDefinition; readonly store: ManagedStore }>;
  readonly snapshotList: (
    deps: PhaseDeps,
    input: CloudAppInput,
  ) => Promise<readonly ManagedCloudSnapshotEntry[]>;
  readonly snapshotTake: (
    deps: PhaseDeps,
    input: CloudAppInput,
  ) => Promise<ManagedCloudSnapshotEntry>;
  /** The database that the cloud runs for the app. */
  readonly database: (deps: PhaseDeps, input: CloudAppInput) => Promise<ManagedDatabaseAt>;
  /** The app that runs there, for a look at its parts, a start and a stop. */
  readonly running: (deps: PhaseDeps, input: CloudAppInput) => Promise<ManagedAppAt>;
  readonly plugin: (deps: PhaseDeps) => Promise<ManagedCloudProviderDefinition>;
  /**
   * The connector to where the app is.
   * @throws OpsCrewError `PHASE_PRECONDITION` for a `change` where that isn't known.
   */
  readonly connector: (
    deps: PhaseDeps,
    input: CloudAppInput & { readonly change?: boolean },
  ) => Promise<ManagedCloudConnector>;
  /** The connector to where the terminal is signed in: an app that moves there isn't there yet. */
  readonly connectorHere: (
    deps: PhaseDeps,
    plugin: ManagedCloudProviderDefinition,
  ) => ManagedCloudConnector;

  // A move there.
  /** `target` with HTTPS for the app's domain on; `undefined` where it has nothing that serves it. */
  readonly withHttps: (
    target: CloudTarget,
    plugin: ManagedCloudProviderDefinition,
  ) => CloudTarget | undefined;
  /**
   * `target` with the domain bound to the app, for a cloud that makes the certificate only once the
   * domain leads there (`named`: by a CNAME). `undefined` where HTTPS is proved before the switch.
   */
  readonly bindLast: ((target: CloudTarget, named: boolean) => CloudTarget) | undefined;
  /** What the deploy workflow signs in with, by the workflow's input. */
  readonly deploySignIn: (
    outputs: Readonly<Record<string, unknown>>,
  ) => Partial<Record<ManagedCloudVariable["input"], string>>;
}
