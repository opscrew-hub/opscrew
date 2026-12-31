/**
 * Contract for separately installed managed-cloud provider plugins (ADR 0040, feature 034: AWS,
 * later Azure 038 and Google Cloud 039).
 *
 * Only plain data, regular expressions and pure/injected functions cross this boundary — never zod
 * schemas or class instances — so a plugin installed into `~/.opscrew/plugins/<id>` can carry its
 * own dependencies while core validates every output with core's own schemas and retains all
 * approval gates, policy enforcement, IaC apply, and secret redaction (Constitution I and IV).
 */

import type { CommandResult, FetchLike } from "./io";
import type { ProviderRedactor } from "./provider";

/** Current version of {@link ManagedCloudProviderDefinition}. Checked before dynamic `import()`. */
export const MANAGED_CLOUD_CONTRACT_VERSION = 1 as const;

/**
 * How many days a cloud's bucket keeps a file's old version at the least, whatever the design says:
 * bringing the files back to a moment counts on it. A provider's package imports only types from
 * here, so its own copy has this constant's type and another number there doesn't compile.
 */
export const MIN_FILE_VERSION_DAYS = 7 as const;

/** Official managed-cloud provider ids supported by the installable plugin system. */
export type ManagedCloudProviderId = "aws" | "azure" | "gcp";

/** Credential requirements for a managed-cloud provider (names only — never values). */
export interface ManagedCloudCredentialSpec {
  /** Environment variables checked for API/CLI authentication. */
  readonly envVars: readonly string[];
  /** Optional profile/config hints (e.g., `AWS_PROFILE`, `~/.aws/credentials`). */
  readonly profileEnvVars?: readonly string[];
  /** Regex patterns used by core's redactor and secret scanner to detect leaked tokens/keys. */
  readonly secretPatterns: readonly {
    readonly id: string;
    readonly title: string;
    readonly pattern: RegExp;
  }[];
  /** Console URL where the user manages credentials or OIDC roles. */
  readonly consoleUrl: string;
  /** Plain-English instructions for obtaining least-privilege credentials. */
  readonly instructions: string;
}

/** A cloud region offered by a managed-cloud provider. */
export interface ManagedCloudRegion {
  readonly id: string;
  readonly label: string;
  readonly geography: "eu-central" | "eu-north" | "us-east" | "us-west" | "ap-southeast";
  /** Relative pricing multiplier against the reference region (e.g., `1.0` for `us-east-1`). */
  readonly priceMultiplier: number;
  /** True when the region supports newer compute primitives (e.g., AWS Lambda Web Functions). */
  readonly supportsLambdaWeb?: boolean;
}

/** An itemized monthly cost line returned by a managed-cloud provider's pricer. */
export interface ManagedCloudCostLine {
  readonly component: string;
  readonly label: string;
  readonly monthlyUsd: number;
  readonly notes?: string;
}

/** A rendered infrastructure, workflow, or documentation file produced by a plugin. */
export interface ManagedCloudRenderedFile {
  readonly path: string;
  readonly content: string;
  readonly kind: "iac" | "workflow" | "runtime" | "docs";
}

/**
 * One of the app's enabled workers (the plan's `processes.workers`), for a renderer that runs each
 * from the app's image beside the web process.
 */
export interface ManagedCloudWorker {
  /** The worker's name (`ComponentNameSchema`: lower-case letters, digits and hyphens). */
  readonly name: string;
  /** Its start command: one shell command line. */
  readonly command: string;
  /** Copies that run. */
  readonly count: number;
  /** A scheduler that must never run twice, not even for a moment during a deploy. */
  readonly single: boolean;
  /** Its memory in MB; absent: the web process's. */
  readonly memoryMb?: number;
  /** Seconds a stopping copy gets to finish its job; absent: the platform's default. */
  readonly stopGraceSeconds?: number;
  /**
   * How the app's image starts it: the arguments its container gets, as they are. A renderer that
   * doesn't take them starts `command` itself.
   */
  readonly start?: readonly string[];
}

/**
 * One of the app's enabled scheduled jobs (the plan's `processes.cron`), for a cloud that starts a
 * container of the app's image at the job's times (feature 110).
 */
export interface ManagedCloudJob {
  /** The job's name: lower-case letters, digits and hyphens. */
  readonly name: string;
  /** Its times in UTC, in the cloud's own syntax. */
  readonly schedule: string;
  /** How the app's image starts it, as {@link ManagedCloudWorker.start}. */
  readonly start: readonly string[];
  readonly memoryMb: number;
  /** Seconds after which the cloud stops a run: the next one is due then. */
  readonly timeoutSeconds: number;
  /** Whether it calls the app, at the address its deploy gives it in `OPSCREW_APP_URL`. */
  readonly callsApp: boolean;
  /**
   * The route it calls, for a compute that runs no container for a job: a small function of
   * OpsCrew's calls it there, and `start` is empty.
   */
  readonly route?: string;
}

/**
 * The app's workers and cron service for a compute that is a server with Docker Compose (feature
 * 110), rendered once for every such server: plain Compose, `$` already escaped for it.
 */
export interface ManagedCloudProcesses {
  /**
   * The Compose services by name (`cron` runs the scheduled jobs), without their `image` and
   * `environment`: the server's deploy gives each the app's own.
   */
  readonly services: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** The project's `configs`: the crontab. */
  readonly configs: Readonly<Record<string, { readonly content: string }>>;
  /** Dockerfile lines that go on top of the app's image: the program that runs the jobs. */
  readonly imageLines: readonly string[];
}

/** The sizes of a compute that is one server, each with the `--set` value that chooses it. */
export interface ManagedCloudServerSizes {
  /** What `--set` calls the size, such as `compute.vmSize`. */
  readonly setting: string;
  /** The target's size, and its memory when OpsCrew knows it. */
  readonly current: string;
  readonly currentMemoryMb?: number;
  /** What a new server can have, from the cheapest. */
  readonly sizes: readonly { readonly name: string; readonly memoryMb: number }[];
}

/** Out-of-band secret write performed after plan-hash approval (never embedded in Terraform state). */
export interface ManagedCloudSecretWrite {
  readonly store: "secrets-manager" | "ssm-parameter" | "key-vault" | "secret-manager";
  readonly name: string;
  readonly value: string;
  readonly description?: string;
}

/**
 * The managed database and cache OpsCrew connects the app to (issue #540): it sets the database
 * user's password itself after the apply and writes the addresses to the cloud's secret store. The
 * rendered infrastructure then has these outputs, none of them secret: `database_host`,
 * `database_port`, `database_name`, `database_user`, `database_instance` (what
 * `setDatabasePassword` takes), `cache_host`, `cache_port`, and `opscrew_after_apply`, the sentence
 * that says OpsCrew sets the password, so the approved plan's hash covers it.
 */
export interface ManagedCloudAppServices {
  readonly database?: {
    readonly engine: "postgres" | "mysql" | "mongodb";
    readonly kind?: "managed" | "ec2-ebs" | "aurora-serverless-v2" | "mongodb-atlas";
    readonly placement?: "colocated" | "dedicated";
    readonly minAcu?: number;
    readonly maxAcu?: number;
    readonly storageType?: "standard" | "aurora-iopt1";
    /** MongoDB Atlas dedicated cluster tier (e.g. `M10`, `M20`, `M30`). */
    readonly tier?: string;
    /** MongoDB Atlas private networking mode: `true` for AWS PrivateLink, `false` for AWS VPC Peering. */
    readonly privateLink?: boolean;
    /** MongoDB Atlas authentication mode: `true` for `MONGODB-AWS` IAM role auth (no static password). */
    readonly iamAuth?: boolean;
  };
  readonly cache?: {
    /** Whether the cache is reached over TLS, with a certificate the app's image trusts. */
    readonly tls: boolean;
  };
  /** Outbound transactional email service managed by the cloud (Feature 114, Wave 2: Amazon SES). */
  readonly email?: {
    readonly mode: "smtp" | "api";
    readonly mailFromSubdomain?: string;
  };
  /** Why this compute can't run the app's release command, and what to do; absent: it can. */
  readonly releaseCommand?: { readonly refused: string; readonly hint: string };
}

/** Live read-only transactional email status (e.g., Amazon SES account & domain identity). */
export interface ManagedCloudEmailStatus {
  /** Sending domain identity checked (e.g., `example.com` or `staging.example.com`). */
  readonly domain: string;
  /** Whether the account×region has production sending access (`ProductionAccessEnabled`). */
  readonly productionAccess: boolean;
  /** Whether the domain identity exists in the account and region. */
  readonly identityExists: boolean;
  /** Whether the domain identity is verified for sending (`VerifiedForSendingStatus`). */
  readonly verifiedForSending: boolean;
  /** Easy DKIM verification status (e.g., `SUCCESS`, `PENDING`, `FAILED`, `NOT_STARTED`). */
  readonly dkimStatus?: string;
  /** Custom MAIL FROM domain configured on the identity, when present. */
  readonly mailFromDomain?: string;
  /** Custom MAIL FROM MX verification status (e.g., `SUCCESS`, `PENDING`, `FAILED`). */
  readonly mailFromStatus?: string;
  /** 24-hour send quota, send rate, and messages sent in the last 24 hours. */
  readonly sendQuota?: {
    readonly max24HourSend: number;
    readonly maxSendRate: number;
    readonly sentLast24Hours: number;
  };
  /** Tags on the SES domain identity, when present (for shared-domain ownership checks). */
  readonly tags?: Readonly<Record<string, string>>;
}

/** One IAM access key belonging to an out-of-band SES SMTP IAM user. */
export interface ManagedCloudEmailSmtpKey {
  readonly accessKeyId: string;
  readonly status: "Active" | "Inactive";
  readonly createdAt?: string;
}

/** Out-of-band IAM access key manager for SES SMTP credentials (never in Terraform state). */
export interface ManagedCloudEmailSmtpKeys {
  /** Lists existing access keys on the SES SMTP IAM user. */
  list(): Promise<readonly ManagedCloudEmailSmtpKey[]>;
  /**
   * Creates a new IAM access key and derives the region-specific SigV4 SMTP password in memory,
   * registering both raw secret and derived password with core's redactor.
   */
  create(): Promise<{
    readonly accessKeyId: string;
    readonly smtpPassword: string;
  }>;
  /** Deactivates (`Inactive`) an IAM access key. */
  deactivate?(accessKeyId: string): Promise<void>;
  /** Deletes an IAM access key; one that is already gone is no error. */
  remove(accessKeyId: string): Promise<void>;
}

/** Live status summary returned by a managed-cloud connector (read-only). */
export interface ManagedCloudStatusSummary {
  readonly healthy: boolean;
  readonly region: string;
  readonly accountId?: string;
  readonly compute: {
    readonly kind: string;
    readonly status: string;
    readonly desiredCount?: number;
    readonly runningCount?: number;
    readonly endpoint?: string;
    /** The app's server's public IPv4 address, on a compute with one, while the cloud gives it one. */
    readonly address?: string;
    /**
     * The name of the reservation that keeps `address`; false when the cloud only lends it. Absent:
     * nobody could tell. Without an answer about the server: whether the reservation that the
     * question names is still there.
     */
    readonly addressReservedAs?: string | false;
  };
  readonly services: readonly {
    readonly name: string;
    readonly service: string;
    readonly status: string;
    readonly detail?: string;
  }[];
  readonly alarms?: readonly {
    readonly name: string;
    readonly state: "OK" | "ALARM" | "INSUFFICIENT_DATA";
    readonly reason?: string;
  }[];
}

/** What the cloud's own autoscaling did with the app's copies lately (read-only). */
export interface ManagedCloudScalingSummary {
  /** Since when it has run at least the `most` copies asked about, up to now (ISO 8601). */
  readonly atMostSince?: string;
}

/** A single redacted log line fetched from managed cloud logging (e.g., CloudWatch Logs). */
export interface ManagedCloudLogLine {
  readonly timestamp: string;
  readonly stream: string;
  readonly message: string;
}

/** A managed database/storage snapshot metadata record. */
export interface ManagedCloudSnapshotEntry {
  readonly id: string;
  /** The name OpsCrew gave it, where the cloud gives it an id of its own. */
  readonly name?: string;
  readonly service: string;
  readonly engine: string;
  readonly createdAt: string;
  readonly status: string;
  readonly sizeGb?: number;
  /** True for a backup the cloud took on its own schedule. */
  readonly automatic?: boolean;
  /** When the cloud deletes it by itself, where it says so. */
  readonly expiresAt?: string;
}

/** A database that the cloud runs, by the plan's `service` (`rds-postgres`) and the cloud's name. */
export interface ManagedCloudDatabase {
  readonly region: string;
  readonly service: string;
  readonly instance: string;
}

/** What the cloud says of a database it runs. */
export interface ManagedCloudDatabaseFacts {
  /** Its size as the cloud names it (`db.t4g.micro`). */
  readonly size: string;
  readonly storageGb: number;
  /**
   * How many days the cloud keeps its automatic backups; 0 without any. Absent: it couldn't be read,
   * and `backupsUnread` says why.
   */
  readonly keepsDays?: number;
  /** Why the cloud's backup schedule couldn't be read, for a user. */
  readonly backupsUnread?: string;
  /** The schedule is off, failed or gone at the cloud: it takes no backup, and deletes none. */
  readonly backupsStopped?: true;
  /** What one server of this size and disk costs a month. Absent: OpsCrew has no price for it. */
  readonly monthlyUsd?: number;
  /** The version it runs, as the cloud writes it (`17.5`, `POSTGRES_16`). Absent: not said. */
  readonly version?: string;
  /** For EC2+EBS container databases: whether the DB disk is co-located on the app host or on a dedicated DB host. */
  readonly placement?: "colocated" | "dedicated";
  /** EBS volume id backing an EC2+EBS database. */
  readonly volumeId?: string;
  /** EC2 instance id running an EC2+EBS database. */
  readonly instanceId?: string;
  /** DLM lifecycle policy id scheduling daily EBS snapshots, when present. */
  readonly dlmPolicyId?: string;
  /** Available memory on the DB host in MiB (checked before starting an on-host restore or drill copy). */
  readonly freeMemoryMb?: number;
  /** Minimum free memory in MiB required to run a restore/drill copy container on the DB host. */
  readonly requiredCopyMemoryMb?: number;
  /** Aurora Serverless v2 minimum ACU capacity (`0` enables auto-pause; `0.5+` stays always-on). */
  readonly minAcu?: number;
  /** Aurora Serverless v2 maximum ACU capacity. */
  readonly maxAcu?: number;
  /** Aurora Serverless v2 idle auto-pause timeout in seconds (`300..86400`), when `minAcu === 0`. */
  readonly secondsUntilAutoPause?: number;
  /** Aurora storage mode: Standard (`"standard"`) vs I/O-Optimized (`"aurora-iopt1"`). */
  readonly storageType?: "standard" | "aurora-iopt1";
  /** Current cluster status reported by AWS or Atlas (e.g., `available`, `paused`, `IDLE`, `modifying`). */
  readonly clusterStatus?: string;
  /** Whether cluster/instance deletion or termination protection is currently enabled. */
  readonly deletionProtection?: boolean;
  /**
   * Nothing can close this database to the app, so a restore that empties it first runs while the app
   * uses it (MongoDB Atlas).
   */
  readonly staysOpen?: true;
  /** MongoDB Atlas project id (group id) owning the cluster, when using `mongodb-atlas-aws`. */
  readonly atlasProjectId?: string;
  /** MongoDB Atlas cluster name, when using `mongodb-atlas-aws`. */
  readonly atlasClusterName?: string;
  /** MongoDB Atlas dedicated tier (e.g., `M10`, `M20`, `M30`). */
  readonly atlasTier?: string;
  /** True when the Atlas cluster uses AWS PrivateLink instead of AWS VPC Peering. */
  readonly atlasPrivateLink?: boolean;
  /** True when the Atlas cluster uses `MONGODB-AWS` IAM role authentication (auto-rotating, no static password). */
  readonly atlasIamAuth?: boolean;
  /**
   * How many days back the cloud can restore to any time, where those are not all the days it keeps its
   * automatic backups (`keepsDays`).
   */
  readonly restoreWindowDays?: number;
  /** The next larger size its server can have, where a copy runs beside it and needs the memory. */
  readonly nextSize?: string;
  /** How many days the cloud keeps a snapshot taken by hand, where it deletes those by itself too. */
  readonly snapshotKeepsDays?: number;
  /** The throwaway copy of it, where that isn't a server of its own size at its own price. */
  readonly copy?: {
    readonly size: string;
    readonly storageGb: number;
    readonly hourlyUsd: number;
    /** The disk that the price has in it: a larger one costs more. */
    readonly includedGb: number;
  };
}

/** The login that OpsCrew makes for one restore or drill, where a server's own can't be changed. */
export interface ManagedCloudCopyLogin {
  readonly username: string;
  /** The copy's name in the cloud's own console, where that isn't its `copyId`. */
  readonly serverName: string;
  /** After how many hours the cloud deletes the login by itself. */
  readonly hours: number;
  /**
   * Makes the login with `password` or gives it that one, for exactly the servers `opens`: the
   * restored `copy`, the `app`'s own, or both; and waits until it can sign in. Called only after an
   * approval that names it. `deleteDatabaseCopy` removes it with the copy.
   */
  open(input: {
    readonly password: string;
    readonly opens: readonly ("copy" | "app")[];
  }): Promise<void>;
  /** Deletes the login, if it is there. */
  close(): Promise<void>;
}

/** The database that an app has already, before its infrastructure files are rendered again. */
export interface ManagedCloudDeployedDatabase {
  readonly engine: "postgres" | "mysql" | "mongodb";
  /** The version it runs, as the cloud writes it (`17.5`, `POSTGRES_16`, `8.0`). */
  readonly version: string;
}

/**
 * Out-of-band dual-user database credential manager (e.g., MongoDB Atlas `opscrew_a`/`opscrew_b`
 * zero-downtime SCRAM-SHA-256 rotation, never stored in Terraform state).
 */
export interface ManagedCloudDatabaseDualUsers {
  /** The two logins that the app takes turns with; the first is the one it starts with. */
  readonly names: readonly [string, string];
  /** Lists existing database users belonging to this managed database (usernames only, never passwords). */
  list(): Promise<readonly { readonly username: string; readonly awsIamType?: string }[]>;
  /** Creates or updates a SCRAM-SHA-256 user with `password` (never in `.tfstate`). */
  upsert(input: { readonly username: string; readonly password: string }): Promise<void>;
  /** Deletes a database user; one that is already gone is no error. */
  remove(username: string): Promise<void>;
}

/** What a throwaway copy of a database is marked with (tags, or labels), by name. */
export type ManagedCloudMarks = Readonly<Record<string, string>>;

/** A throwaway copy of a database, as the cloud lists it. */
export interface ManagedCloudDatabaseCopy {
  readonly id: string;
  readonly marks: ManagedCloudMarks;
  /** When it was made, where the cloud says. */
  readonly createdAt?: string;
  /**
   * Kind of copy artifact (managed DB server, EBS copy volume, on-host copy container, or only the
   * login made for a copy, whose server isn't there).
   */
  readonly kind?: "server" | "volume" | "container" | "login";
  /** Its name in the cloud's own console, where that isn't its `id`. */
  readonly name?: string;
  /** It is named as OpsCrew names its copies, whatever its `id`, and may lack OpsCrew's marks. */
  readonly namedAsCopy?: true;
  /** Attached or detached EBS volume id for an EC2+EBS copy. */
  readonly volumeId?: string;
  /** Current state reported by the cloud (e.g. `available`, `in-use`, `running`). */
  readonly state?: string;
}

/** Result of preparing a cloud database (such as EC2+EBS) before `opscrew destroy`. */
export interface ManagedCloudDatabaseDestroyResult {
  /** Final snapshot taken before destroy (omitted when `--delete-data` skips it). */
  readonly finalSnapshotId?: string;
  /** Estimated monthly USD cost of keeping the final snapshot. */
  readonly finalSnapshotMonthlyUsd?: number;
  /** DB EC2 instance stopped before volume detachment to avoid stuck `in-use` detaches. */
  readonly stoppedInstanceId?: string;
  /** Whether deletion protection was turned off on the cluster (Aurora, Atlas) before destroy. */
  readonly disabledDeletionProtection?: boolean;
  /** Turns that back on, for a destroy that then failed; nothing for a cluster that is gone. */
  readonly restoreProtection?: () => Promise<void>;
  /** Tagged DLM/manual EBS snapshots deleted when `--delete-data` was approved. */
  readonly deletedSnapshots?: readonly string[];
  /** Tagged DLM/manual snapshots still present outside Terraform state (billed at $0.05/GB-mo). */
  readonly remainingSnapshots?: readonly ManagedCloudSnapshotEntry[];
  /** Plain-English teardown warnings shown to the user. */
  readonly warnings?: readonly string[];
}

/** Dependencies injected by core into a managed-cloud connector (never global network/env). */
export interface ManagedCloudConnectorDeps {
  readonly fetch: FetchLike;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly redactor: ProviderRedactor;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxPollAttempts?: number;
  /**
   * Tells the user what a read left out, in one plain sentence (it stopped at its page limit).
   * Optional.
   */
  readonly warn?: (message: string) => void;
}

/** Where an app runs at its cloud now, which may be another compute than its plan's. */
export interface ManagedRunningApp {
  readonly region: string;
  readonly appName: string;
  readonly environment: string;
  /** The compute that runs it, as the provider's design names it (`cloud-run`). */
  readonly computeKind?: string;
  /** Its workers, where each is a service of its own. */
  readonly workers?: readonly string[];
  /** Its scheduled jobs, where the cloud starts them. */
  readonly jobs?: readonly string[];
}

/**
 * What one part of an app had before it was stopped, in the provider's own words; JSON as it is. A
 * caller that has no note of it gives `copies`, how many the plan has, which every provider reads.
 */
export type ManagedStoppedPart = Readonly<Record<string, string | number | boolean>>;

/** What {@link ManagedCloudConnector.stopApp} stopped, which the way back takes. */
export interface ManagedStoppedApp {
  /** The web process. */
  readonly web?: ManagedStoppedPart;
  /** The workers, by name. */
  readonly workers?: Readonly<Record<string, ManagedStoppedPart>>;
  /** The scheduled jobs whose times count, by name. */
  readonly jobs?: Readonly<Record<string, ManagedStoppedPart>>;
}

/** Whether a part of an app runs, or, for a scheduled job, whether its times count. */
export interface ManagedAppPart {
  readonly kind: "web" | "worker" | "job";
  /** Its name in the plan; `app` for the web process. */
  readonly name: string;
  /** `off`: stopped, as `stopApp` leaves it. `missing`: the cloud doesn't have it. */
  readonly state: "on" | "off" | "missing";
  /** What the cloud says of it that changes with a deploy, a stop or a start. */
  readonly detail: string;
  /**
   * Of a part that is off: what `stopApp` would still end, in words that follow "off, but", such as
   * a run that a stop which was cut off left under way.
   */
  readonly left?: string;
}

/**
 * An app's workers and scheduled jobs whose lines a log query also reads, by their names in the plan.
 * Each such line has that name as its `stream`.
 */
export interface ManagedCloudLogsBeside {
  readonly appName: string;
  readonly environment: string;
  readonly workers?: readonly string[];
  readonly jobs?: readonly string[];
}

/** One variable the running app has on its compute, compared with what OpsCrew has for it. */
export interface ManagedRunningVariable {
  readonly name: string;
  /**
   * `only-there`: OpsCrew neither sets nor stores one. `differs`: OpsCrew sets or stores another
   * value. `stored`: the store has the same value. `former`: a value OpsCrew set for an earlier plan.
   */
  readonly state: "only-there" | "differs" | "stored" | "former";
}

/**
 * Typed cloud API adapter created by a managed-cloud plugin.
 * Read-only methods run freely; mutating methods are called ONLY by core after plan-hash approval.
 */
export interface ManagedCloudConnector {
  verifyCredentials(): Promise<{
    readonly ok: boolean;
    readonly accountId?: string;
    readonly principalArn?: string;
    readonly error?: string;
  }>;
  /**
   * When the sign-in in use ends, as an ISO time; `undefined` when the cloud doesn't say. Only for a
   * cloud whose sign-in can't be renewed while a command runs. Read-only. Optional.
   */
  signInEndsAt?(): Promise<string | undefined>;
  /**
   * Whether the account already has GitHub Actions' OIDC identity provider
   * (`token.actions.githubusercontent.com`). Read-only. Throws, naming the missing permission,
   * when the cloud refuses the read: an unreadable answer is never taken as "missing".
   */
  githubOidcProviderExists?(): Promise<boolean>;
  readStatus(input: {
    readonly appName: string;
    readonly environment: string;
    readonly region: string;
    readonly computeKind: string;
    /** The app's enabled workers, by name, for a compute that runs each as a service of its own. */
    readonly workers?: readonly string[];
    /** Its enabled scheduled jobs, by name, for a compute whose cloud starts them. */
    readonly jobs?: readonly string[];
    /** The user's reservation that the server's files name, asked about when the server isn't found. */
    readonly reservedAs?: string;
  }): Promise<ManagedCloudStatusSummary>;
  /**
   * How long the cloud's autoscaling has kept the app at `most` copies. Read-only. `undefined`
   * when nothing scales there. Optional.
   */
  readScaling?(input: {
    readonly appName: string;
    readonly environment: string;
    readonly region: string;
    readonly computeKind: string;
    readonly most: number;
  }): Promise<ManagedCloudScalingSummary | undefined>;
  readLogs(input: {
    readonly logGroup: string;
    readonly region: string;
    readonly computeKind?: string;
    readonly since?: Date;
    readonly limit?: number;
    readonly filterPattern?: string;
    /** What runs beside the web process, for a compute whose log service keeps each one's apart. */
    readonly beside?: ManagedCloudLogsBeside;
    /** On a server that is asked itself: this one of its Compose services, not all of the app's. */
    readonly service?: string;
  }): Promise<readonly ManagedCloudLogLine[]>;
  /**
   * Writes the secrets one after another, in their order. A failure's error carries `written`: the
   * names written before it.
   */
  writeSecrets(input: {
    readonly region: string;
    readonly secrets: readonly ManagedCloudSecretWrite[];
  }): Promise<{ readonly written: readonly string[] }>;
  /**
   * The current value of one secret (registered with the redactor), for a provider that keeps an
   * app's secrets together in one, to change some of them, and for a value that only the store has
   * and that the app takes along when it moves; `undefined` when it has no value yet. Optional.
   */
  readSecret?(input: {
    readonly region: string;
    readonly name: string;
  }): Promise<string | undefined>;
  /**
   * Which of the app's variables `names` have a value in the store, never a value. Read-only.
   * Without it OpsCrew can't tell, and says which values it was not given. Optional.
   */
  storedSecrets?(input: {
    readonly region: string;
    readonly appName: string;
    readonly environment: string;
    readonly names: readonly string[];
  }): Promise<readonly string[]>;
  /**
   * Stops the app's web process, its `workers` and its scheduled `jobs`, without a change of its
   * infrastructure, and returns once none of them runs: the jobs' times first, and a run of one
   * that is under way ends. `note` gets what ran, before anything stops: a part that was
   * stopped already isn't in it, so a caller keeps what it noted earlier. Asked again it changes
   * nothing. An app that isn't there runs nothing. Throws where the compute can't be stopped, or
   * when something still runs. Optional.
   */
  stopApp?(
    input: ManagedRunningApp & {
      /** Stops the workers and jobs alone. */
      readonly keepWeb?: boolean;
      /**
       * The caller's last call returned a moment ago, and it started nothing since: where a compute
       * doesn't say what still runs, only what this call stops is waited for.
       */
      readonly again?: boolean;
      readonly note: (ran: ManagedStoppedApp) => Promise<void>;
    },
  ): Promise<void>;
  /**
   * Starts the parts that `stopped` names, each as it was; the version is the last one deployed.
   * What a part leaves out is as the infrastructure's files have it. Returns once the cloud took
   * it, which may be before they answer. With {@link stopApp}. Optional.
   */
  startApp?(input: ManagedRunningApp & { readonly stopped: ManagedStoppedApp }): Promise<void>;
  /**
   * Each part of the app, the web process first, and whether it runs. Read-only. Throws when the
   * cloud doesn't say: an unanswered question is never "off". With {@link stopApp}. Optional.
   */
  appParts?(input: ManagedRunningApp): Promise<readonly ManagedAppPart[]>;
  /**
   * The app's values in the store that keeps each by itself, whoever wrote them, each registered with
   * the redactor: for an app whose values move from there. Read-only. Optional.
   */
  storedValues?(
    input: ManagedRunningApp,
  ): Promise<readonly { readonly name: string; readonly value: string }[]>;
  /**
   * The values of `names` that the running app has on its compute itself, or still reads from where
   * an earlier OpsCrew kept them, each registered with the redactor: the store has none of them.
   * Read-only. Optional.
   */
  earlierSecrets?(
    input: ManagedRunningApp & { readonly names: readonly string[] },
  ): Promise<readonly { readonly name: string; readonly value: string }[]>;
  /**
   * The variables the running app has on its compute, whoever set them, compared here with what
   * OpsCrew sets and stores: names, never a value. Without an empty one, one with the value of
   * `settings`, and one that reads its value from where OpsCrew keeps it. `undefined` when the
   * cloud has no such app there, which is never "nothing set". Read-only. Optional.
   */
  runningVariables?(
    input: ManagedRunningApp & {
      /** What OpsCrew sets itself now, as plain values. */
      readonly settings: Readonly<Record<string, string>>;
      /** The values OpsCrew sets for other plans, by name. */
      readonly former: Readonly<Record<string, readonly string[]>>;
      /** The one secret with all of the app's values (a JSON object), where the design has one. */
      readonly bundle?: string;
    },
  ): Promise<readonly ManagedRunningVariable[] | undefined>;
  /**
   * Sets the password of the database's user and waits until the cloud has it; the same call again
   * changes nothing. A cloud that changes this password on its own stops doing so. Called only
   * after an approval that names it. Optional.
   */
  setDatabasePassword?(input: {
    readonly region: string;
    /** The outputs `database_instance` and `database_user`. */
    readonly instance: string;
    readonly user: string;
    readonly password: string;
  }): Promise<void>;
  /**
   * Out-of-band dual-user manager for zero-downtime database password rotation (e.g., MongoDB Atlas
   * `opscrew_a` / `opscrew_b` swap, Feature 114 Wave 4). Called only after an approval that names it.
   * `undefined` for a database whose one login gets the new password. Optional.
   */
  databaseDualUsers?(input: {
    readonly region: string;
    readonly instance: string;
    readonly databaseName?: string;
  }): ManagedCloudDatabaseDualUsers | undefined;
  /**
   * The password of a cache that has one of its own, registered with the redactor. Read-only.
   * Optional: without it the app signs in to the cache with none.
   */
  readCachePassword?(input: {
    readonly region: string;
    readonly instance: string;
  }): Promise<string | undefined>;
  /**
   * The newest image in one of the app's container repositories, as `repository@sha256:…`, for a
   * compute that takes its first image only from there; `undefined` when the repository is empty
   * or missing. Read-only. Optional.
   */
  latestImage?(input: {
    readonly region: string;
    readonly repository: string;
  }): Promise<string | undefined>;
  /**
   * Runs the data task once and waits until it ends, for as long as two hours (feature 104). The
   * same run again waits for the one that still runs instead of starting another; while a different
   * one runs, it throws and starts nothing. The task takes the password from the cloud's own store,
   * where it is only for the run. Called only after an approval that names what the job does, or for
   * a job that changes nothing (`check`, `dump`). Optional.
   */
  runDataTask?(input: ManagedCloudDataTaskRun): Promise<ManagedCloudDataTaskEnd>;
  /**
   * Opens the way for one dump from the app's old server into the data task's bucket (for Azure the
   * app's container registry, see `ManagedCloudDumpUpload.sealed`), where a `load`
   * finds it as `file`: addresses that take the file and give nothing, for a few hours. Whoever has
   * one can write that file, so they are secret. Called only after an approval that names the move
   * (feature 104). Optional.
   */
  startDumpUpload?(
    input: ManagedCloudDumpPlace & { readonly bytes: number },
  ): Promise<ManagedCloudDumpUpload>;
  /**
   * Where the app's new server reads a file that a `dump` left in the data task's bucket (or in the
   * app's container registry, see `ManagedCloudDumpRead.sealed`): an address that gives that one file
   * and nothing else, for a few hours. Whoever has it can read the app's data, so it is secret.
   * Called only after an approval that names the move (feature 104). Optional.
   */
  openDump?(input: ManagedCloudDumpPlace): Promise<ManagedCloudDumpRead>;
  /** Deletes such a file; one that isn't there is no error. Optional. */
  deleteDump?(input: ManagedCloudDumpPlace): Promise<void>;
  /**
   * The app's file bucket with its old versions, for a cloud whose bucket this computer reaches
   * (feature 104). `files` is the infrastructure's output `files`, as the provider wrote it. Its
   * two writes are called only after an approval. Optional: see `putFilesBack`.
   */
  fileStore?(input: { readonly region: string; readonly files: unknown }): ManagedCloudFileStore;
  /**
   * What core does with a `fileStore`, done in one run inside the app's network, for a cloud whose
   * storage only that network reaches (feature 104). With `write: false` it only counts; with true it
   * is called only after an approval that names the counts. Optional.
   */
  putFilesBack?(
    input: ManagedCloudFilesAsk & { readonly region: string; readonly files: unknown },
  ): Promise<ManagedCloudFilesResult>;
  /**
   * The lifecycle rules on the app's file bucket (feature 104). It only reads. `outputs` are the
   * infrastructure's from its last apply, also from before the bucket kept old versions. A bucket
   * that is no longer there has none. Optional.
   */
  fileRules?(input: {
    readonly region: string;
    readonly appName: string;
    readonly environment: string;
    readonly target: unknown;
    readonly outputs: Readonly<Record<string, unknown>>;
  }): Promise<ManagedCloudFileRules>;
  /**
   * The keys of the identity `account` (the output `files_key_account`), for an app whose S3 client
   * reads one. `idVariable` is the app's variable with the key's id. Optional.
   */
  fileKeys?(input: {
    readonly appName: string;
    readonly environment: string;
    readonly account: string;
    readonly idVariable: string;
  }): ManagedCloudFileKeys;
  /**
   * The app's file bucket as the cloud shows it, from calls that only read and cost nothing;
   * `undefined` when there is none (feature 109). Without `name` it is the one that `target`'s
   * infrastructure would make, for a bucket that outlived the infrastructure: `undefined` too where
   * only the cloud knows that name. Optional.
   */
  bucket?(input: {
    readonly region: string;
    readonly appName: string;
    readonly environment: string;
    readonly target: unknown;
    readonly name?: string;
    /** Who the app signs in to it as, and the right it has there, as the infrastructure's state says. */
    readonly access?: { readonly identity: string; readonly right?: string };
  }): Promise<ManagedCloudBucket | undefined>;
  /**
   * Deletes every version of every file in the bucket, for good, and with `remove` the bucket too. Run
   * again, it goes on with what is left. Called only after an approval that names the bucket. Optional.
   */
  emptyBucket?(input: {
    readonly region: string;
    readonly appName: string;
    readonly environment: string;
    readonly name: string;
    readonly remove: boolean;
  }): Promise<void>;
  listSnapshots(input: {
    readonly region: string;
    readonly identifierPrefix: string;
    readonly service?: string;
  }): Promise<readonly ManagedCloudSnapshotEntry[]>;
  /**
   * After how many days the cloud deletes a snapshot of `service` that `takeSnapshot` takes;
   * `undefined` when it keeps it until somebody deletes it. Optional.
   */
  snapshotKeepsDays?(service: string): number | undefined;
  takeSnapshot(input: {
    readonly region: string;
    readonly service: string;
    readonly instanceId: string;
    readonly snapshotId: string;
  }): Promise<ManagedCloudSnapshotEntry>;
  /**
   * Deletes a backup of `instance` that was taken by hand. Called only after an approval that names
   * it. Optional.
   */
  deleteSnapshot?(
    input: ManagedCloudDatabase & { readonly snapshotId: string },
  ): Promise<"deleted" | "already gone">;
  /** What the cloud says of `instance`. Read-only. Optional, as the three below. */
  readDatabase?(input: ManagedCloudDatabase): Promise<ManagedCloudDatabaseFacts>;
  /**
   * The database servers in the place of `instance` that have all of `marks`, or whose name starts
   * with `namePrefix`, whatever their state; never `instance` itself. It throws when the cloud may
   * have left one out. Read-only.
   */
  listDatabaseCopies?(
    input: ManagedCloudDatabase & {
      readonly marks: ManagedCloudMarks;
      readonly namePrefix?: string;
    },
  ): Promise<readonly ManagedCloudDatabaseCopy[]>;
  /**
   * Restores a backup of `instance` into a new server `copyId`, marked with `marks` from its first
   * moment, and waits until it answers, for as long as two hours. The server has the size of
   * `instance`, no standby and no public address, and is in the network that the data task reaches.
   * Called only after an approval that names it. When it throws, the server may be there.
   */
  makeDatabaseCopy?(
    input: ManagedCloudDatabase & {
      readonly snapshotId: string;
      /** When the backup was taken, as `listSnapshots` says. */
      readonly takenAt: string;
      /**
       * Optional ISO-8601 point-in-time timestamp for PITR restores (e.g. Aurora
       * `RestoreDBClusterToPointInTime`) instead of restoring from `snapshotId`.
       */
      readonly pointInTime?: string;
      readonly copyId: string;
      readonly marks: ManagedCloudMarks;
      /** The infrastructure's output `data_task`, as the provider wrote it. */
      readonly task: unknown;
      /**
       * Told `sent` right before the one request that makes the server, and `refused` when the
       * cloud answered that it makes none. After `sent` alone, the server may be there.
       */
      readonly onRequest?: (what: "sent" | "refused") => void;
      /** Once aborted, it asks for nothing more and throws after the request under way. */
      readonly stop?: AbortSignal;
    },
  ): Promise<{
    /** What `setDatabasePassword` takes. */
    readonly instance: string;
    readonly host: string;
    readonly port: string;
  }>;
  /**
   * The login of the copy `copyId`, for a database whose users belong to no single server, so that a
   * password set for the copy would be the app's too; `undefined` for any other. Making this object
   * changes nothing. Optional.
   */
  copyLogin?(
    input: ManagedCloudDatabase & { readonly copyId: string; readonly marks: ManagedCloudMarks },
  ): ManagedCloudCopyLogin | undefined;
  /**
   * Asks the cloud once to delete the server `copyId` with its data, its backups and its `copyLogin`,
   * only if it has all of `marks`; `listDatabaseCopies` shows when all of it is gone. The cloud
   * refuses it while it still makes the server.
   */
  deleteDatabaseCopy?(
    input: ManagedCloudDatabase & { readonly copyId: string; readonly marks: ManagedCloudMarks },
  ): Promise<void>;
  /**
   * Prepares an EC2+EBS (or similar) database for `opscrew destroy`: takes a final snapshot by
   * default (or deletes tagged DLM snapshots when `deleteData` is true after approval), stops the
   * DB instance before volume detachment, and reports any remaining out-of-state snapshots.
   * Called only after an approval that names the destroy. Optional.
   */
  prepareDatabaseDestroy?(
    input: ManagedCloudDatabase & {
      readonly deleteData?: boolean;
      readonly finalSnapshotId?: string;
    },
  ): Promise<ManagedCloudDatabaseDestroyResult>;
  /**
   * Reads transactional email account status (Sandbox vs Production access, send quota) and domain
   * identity verification (Easy DKIM and custom MAIL FROM status). Read-only. Optional.
   */
  readEmailStatus?(input: {
    readonly region: string;
    readonly domain: string;
  }): Promise<ManagedCloudEmailStatus>;
  /**
   * Out-of-band IAM access key operations for an SES SMTP user (`ses-smtp`), keeping raw secret
   * keys and derived SigV4 SMTP passwords out of Terraform state. Optional.
   */
  emailSmtpKeys?(input: {
    readonly region: string;
    readonly userName: string;
  }): ManagedCloudEmailSmtpKeys;
  /**
   * Lists existing DNS resource records in the cloud's own DNS zone (such as Amazon Route 53) for
   * pre-flight email DNS conflict checks (MAIL FROM and `_dmarc`). Read-only. Optional.
   */
  listEmailDnsRecords?(input: {
    readonly region: string;
    readonly zoneName: string;
    readonly names: readonly string[];
  }): Promise<
    readonly {
      readonly name: string;
      readonly type: string;
      readonly values: readonly string[];
    }[]
  >;
}

/** An app's file bucket as its cloud shows it. What the cloud didn't say is absent. */
export interface ManagedCloudBucket {
  readonly name: string;
  /**
   * `app`: in the app's account, with the marks OpsCrew gives this app's bucket. `unmarked`: in that
   * account, with some or all of them missing. `other`: in that account, with the marks of another
   * app or environment. `closed`: of another account, or not for these credentials to read.
   */
  readonly whose: "app" | "unmarked" | "other" | "closed";
  /** Where it is, on a cloud where an app in another region would need another one. */
  readonly region?: string;
  /** Nobody on the internet can be let into it. */
  readonly private?: boolean;
  /** Whether the app has its right to the files. */
  readonly reachable?: boolean;
  /** What it holds by the cloud's own count, old versions included, which can be a day old. */
  readonly bytes?: number;
  readonly files?: number;
  /** What holding that costs a month. */
  readonly monthlyUsd?: number;
}

/** What the data task runs, from core: the images by digest, and the programs `sh -c` runs in them. */
export interface ManagedCloudDataTask {
  /** The database's own programs, and the job (its settings are variables). */
  readonly image: string;
  readonly script: string;
  /**
   * What takes a dump's file to the task's bucket (`store`), or brings a load's from it (`fetch`,
   * its first argument), for a cloud that can't mount the bucket.
   */
  readonly transferImage: string;
  readonly transferScript: string;
}

/**
 * The app's release command (`app.releaseCommand`, feature 104), which a deploy runs once in the new
 * image before the new version goes live.
 */
export interface ManagedCloudRelease {
  /** The words the image's own entrypoint gets. */
  readonly command: readonly string[];
  /**
   * What core gives every cloud's deploy for it, in Python: the container's words with its output
   * clean of the app's secrets, and how to wait for it and show its last lines. The cloud's own
   * program goes after it.
   */
  readonly program: string;
}

/** One run of the data task. */
export interface ManagedCloudDataTaskRun {
  readonly region: string;
  readonly appName: string;
  readonly environment: string;
  /** The infrastructure's output `data_task`, as the provider wrote it. */
  readonly task: unknown;
  /** Names this run: at most 60 letters, digits and hyphens. */
  readonly run: string;
  /** The job's settings; none is secret. */
  readonly variables: Readonly<Record<string, string>>;
  /** The login of the database's user, for `DATA_PASSWORD`. */
  readonly password: string;
  /** The data task's program, for a `task` with an `engine`: a machine that runs it itself. */
  readonly program?: string;
  /** Starts nothing: only throws when another run is under way, which a run would refuse too. */
  readonly lookOnly?: boolean;
  /** Once aborted, it waits no longer, takes the login back and throws. */
  readonly stop?: AbortSignal;
}

/** A dump's file in the data task's bucket. */
export interface ManagedCloudDumpPlace {
  readonly region: string;
  /** The infrastructure's output `data_task`, as the provider wrote it. */
  readonly task: unknown;
  /** The run's `DATA_FILE`: letters, digits, dots, hyphens and underscores. */
  readonly file: string;
}

/** An upload of a dump that was opened: the old server sends the parts, one after another. */
export interface ManagedCloudDumpUpload {
  /** Empty with `sealed`. */
  readonly parts: readonly ManagedCloudDumpPart[];
  /** Set where the file goes encrypted to the app's container registry instead. */
  readonly sealed?: ManagedCloudSealedDump;
  /**
   * Once every part is there: `etags` is each answer's `ETag` header, in the order of the parts. With
   * `sealed` it is the one digest (`sha256:…`) of what was sent.
   */
  finish(etags: readonly (string | undefined)[]): Promise<void>;
  /** Leaves nothing of an upload that wasn't finished. */
  cancel(): Promise<void>;
}

/**
 * How a dump travels as one blob of a container registry (feature 104), where others than the data
 * task may read: 12 random bytes, the file encrypted with AES-256-GCM under `key` and those bytes,
 * with `name` as its additional data, and the 16 bytes of its tag.
 */
export interface ManagedCloudSealedDump {
  /** The registry's address, as `https://<host>`. */
  readonly registry: string;
  /** The one repository that `token` is for. */
  readonly repository: string;
  readonly name: string;
  /** 32 random bytes in Base64, made for this one file. Secret. */
  readonly key: string;
  /** A new sign-in for the repository, for about an hour; asked again while the upload runs. Secret. */
  token(): Promise<string>;
}

/** A piece of the file, which one `PUT` to `url` sends. */
export interface ManagedCloudDumpPart {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly offset: number;
  readonly bytes: number;
}

/** Where one `GET` reads a dump's file. A `range` header may ask for the rest of it. */
export interface ManagedCloudDumpRead {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /**
   * Set where the file is encrypted, as `ManagedCloudSealedDump` says: the name it is bound to and
   * its key in Base64, which is secret. The address then redirects once, to one that takes none of
   * `headers`.
   */
  readonly sealed?: { readonly name: string; readonly key: string };
}

/** How a run of the data task ended. */
export interface ManagedCloudDataTaskEnd {
  /** The lines the task printed, in their order, redacted. */
  readonly lines: readonly string[];
  /** What the cloud says of a task that didn't start or was stopped, redacted. */
  readonly stopped?: string;
}

/** One version of a file in the app's bucket, or the mark a cloud leaves where one was deleted. */
export interface ManagedCloudFileVersion {
  readonly name: string;
  /** The cloud's own id of the version. */
  readonly id: string;
  /** Since when the file was this version (ISO 8601). */
  readonly at: string;
  /** Until when, for a cloud that says so of an old version. */
  readonly until?: string;
  /** Whether it is what the file is now. */
  readonly current: boolean;
  /** Set for a deletion's mark, which has no content. */
  readonly deletion?: true;
  readonly bytes: number;
  /** Two versions with the same one and as many bytes have the same content. */
  readonly checksum: string;
  /** Where the cloud keeps the version (S3's storage class), for a copy to go there too. */
  readonly storageClass?: string;
}

/** `changed`: something else wrote the file since the caller looked, so it was left as it is. */
export type ManagedCloudFileWrite = "done" | "changed";

/** What the lifecycle rules on an app's file bucket are. */
export interface ManagedCloudFileRules {
  /** One of them isn't OpsCrew's own. */
  readonly yours: boolean;
  /**
   * There is a policy without a rule of the user's, which a new one can't be made beside (Azure): the
   * infrastructure takes it over when its state doesn't hold it. The name of the storage account.
   */
  readonly left?: string;
  /** After how many days OpsCrew's own rule deletes an old version, where only that tells it (Google). */
  readonly days?: number;
}

/** The app's file bucket. Every write keeps what was there as an old version. */
export interface ManagedCloudFileStore {
  /** The time now by the cloud's own clock, which dates the versions (ISO 8601). */
  time(): Promise<string>;
  /** Every version, those of one file together and the newest of them first or last. */
  versions(): AsyncIterable<ManagedCloudFileVersion>;
  /** Copies `version` on top of the file while that is `current` (absent: while there is none). */
  putBack(
    version: ManagedCloudFileVersion,
    current?: ManagedCloudFileVersion,
  ): Promise<ManagedCloudFileWrite>;
  /** Deletes the file while it is `current`, which stays as an old version. */
  remove(current: ManagedCloudFileVersion): Promise<ManagedCloudFileWrite>;
  /**
   * Where one `GET` reads `version`, for a few hours: the app's new server copies its files from
   * there without a sign-in to the cloud. Secret, as {@link ManagedCloudConnector.openDump}'s is, and
   * called only after an approval that names the move (feature 104). Optional.
   */
  open?(version: ManagedCloudFileVersion): ManagedCloudDumpRead;
  /**
   * How many uploads in parts nobody finished: the cloud keeps and bills their parts, and no version
   * shows them (feature 109). Optional.
   */
  unfinished?(): Promise<number>;
}

/** The moment files go back to, and what is known of it. */
export interface ManagedCloudFilesAsk {
  /** ISO 8601. */
  readonly moment: string;
  /**
   * When the plan looked, by the cloud's clock: a file written after it is left as it is. Absent for
   * the count that makes the plan, which looks now.
   */
  readonly through?: string;
  /**
   * Whether the bucket still has every version that was there at the moment, and keeps it for two
   * hours more. Without it, or after those, a file with no version from then is left as it is: it
   * may be new, or have lost its old version.
   */
  readonly complete: boolean;
  /**
   * When the run ended that `moment` was just before, so that this undoes it: the count's `undoes`.
   * Azure needs it to tell which files that run brought back.
   */
  readonly undoes?: string;
  /** Puts the files back; false only counts. */
  readonly write: boolean;
}

/** Files by what putting them back does with each. */
export interface ManagedCloudFileCounts {
  /** Gets its earlier content. */
  readonly change: number;
  /** Is gone now and comes back. */
  readonly back: number;
  /** Wasn't there and is removed. */
  readonly remove: number;
}

/** What a count or a run found and did. */
export interface ManagedCloudFilesResult {
  readonly found: ManagedCloudFileCounts;
  /** Has the same content now as then. */
  readonly same: number;
  /** Without a version from then, where `complete` is false or the run took over two hours. */
  readonly unknown: number;
  /** What the copies add up to. */
  readonly bytes: number;
  /** The first of the files found, in the bucket's order. */
  readonly first: readonly {
    readonly name: string;
    readonly what: keyof ManagedCloudFileCounts;
  }[];
  readonly done: ManagedCloudFileCounts;
  /** Written since the plan looked, and left as they are. */
  readonly newer: number;
  readonly failed: number;
  readonly firstFailed: readonly { readonly name: string; readonly why: string }[];
  /** When it looked by the cloud's clock, or the ask's own `through`. */
  readonly through: string;
  /** The moment to put the files back to that undoes this run. Absent when it wrote nothing. */
  readonly undo?: string;
  /** When the run that `undo` undoes had made its last write, by the cloud's clock (Azure). */
  readonly ended?: string;
  /** The `ended` of the run that this undoes; absent for none that is known (Azure). */
  readonly undoes?: string;
  /** Why it ended before the last file, redacted. */
  readonly stopped?: string;
}

/** A bucket for an app's files, as the design asks a provider for it. */
export interface ManagedCloudAppBucket {
  /** Browsers upload to it with addresses the app signs: it then takes them from the app's pages. */
  readonly browserUploads: boolean;
  /** What it is priced for, in GB: the files, and what is sent to the internet a month. */
  readonly storageGb: number;
  readonly egressGbPerMonth: number;
  /** The app's infrastructure has one already whose name the cloud completed: it keeps its name. */
  readonly existing?: true;
  /** The app no longer uses it: it stays with its files, without the app's way in. */
  readonly connected?: false;
  /** The app signs links to its files, for a cloud where that takes a right of its own. */
  readonly signsLinks?: boolean;
  /** The app's client is one for S3, for a cloud whose own sign-in only its own client knows. */
  readonly s3Key?: boolean;
}

/** One key of an app's bucket at a cloud where an S3 client needs one. */
export interface ManagedCloudFileKey {
  /** Its public half. */
  readonly id: string;
  /** ISO 8601. */
  readonly createdAt: string;
  readonly active: boolean;
}

/** The keys of the identity that only an app's bucket knows. */
export interface ManagedCloudFileKeys {
  /** The id of the key among the app's values in the cloud's store; undefined without one. */
  stored(): Promise<string | undefined>;
  list(): Promise<readonly ManagedCloudFileKey[]>;
  /** Makes one. The cloud shows its secret this once, so no error may hold the answer. */
  make(): Promise<{ readonly id: string; readonly secret: string }>;
  /** Deletes one; one that is gone already is fine. */
  remove(id: string): Promise<void>;
  /** Until when at most another run changes them (ISO 8601), whichever computer it is on. */
  busyUntil(): Promise<string | undefined>;
  /**
   * Has them for this run alone, on every computer, until `release` or for some minutes at most.
   * With `busyUntil`, another run has them.
   */
  lock(): Promise<{ release(): Promise<void> } | { readonly busyUntil: string }>;
}

/** Plain-data definition exported as default / named export by `@opscrew/provider-<id>`. */
export interface ManagedCloudProviderDefinition {
  readonly contractVersion: typeof MANAGED_CLOUD_CONTRACT_VERSION;
  readonly id: ManagedCloudProviderId;
  readonly displayName: string;
  readonly packageName: string;
  readonly credentials: ManagedCloudCredentialSpec;
  readonly regions: readonly ManagedCloudRegion[];
  readonly presets: readonly ("lean" | "balanced" | "production-ha")[];
  /**
   * The version of a database that the infrastructure files make new, as `17` or `8.4`. A dump only
   * loads into its own version or a newer one, so a move compares the app's with it. Optional.
   */
  readonly newDatabaseVersions?: Readonly<Record<"postgres" | "mysql", string>>;
  /** The most bytes of a dump that the data task takes; absent: no limit of its own. */
  readonly mostDumpBytes?: number;
  readonly createConnector: (deps: ManagedCloudConnectorDeps) => ManagedCloudConnector;
  /** Pure target designer; core validates the returned `target` with its own zod schema. */
  readonly designTarget?: (input: {
    readonly facts: unknown;
    readonly requirements: unknown;
    readonly preset?: "lean" | "balanced" | "production-ha";
    readonly pins?: unknown;
    /**
     * Whether the plan runs workers (its enabled `processes.workers`, the user's own included):
     * the design then picks a compute that runs them.
     */
    readonly runsWorkers?: boolean;
    /**
     * The plan's `security.wafCustomRules`. False: a probe rule the provider would put in front
     * of the app is not there, so its price is left out of the estimate. Ignored by a provider
     * without such a rule. Absent: true.
     */
    readonly wafCustomRules?: boolean;
    /**
     * The bucket to make for the app's files, and let the app into with the identity it runs as.
     * Absent: the design has none. A provider that makes none ignores it.
     */
    readonly appBucket?: ManagedCloudAppBucket;
    /**
     * True when the user has already configured an external outbound email provider value (for
     * example a non-AWS `SMTP_HOST` value in the environment or recorded values), so design skips
     * adding managed transactional email. Optional.
     */
    readonly externalEmailConfigured?: boolean;
    /**
     * Explicit database service requested via `--set database.service=<id>` (e.g. `mongodb-atlas-aws`
     * on a preset without an automatic MongoDB placement). Optional.
     */
    readonly databaseService?: string;
  }) => {
    readonly target: unknown;
    readonly estimatedMonthlyUsd: number;
    readonly costLines: readonly ManagedCloudCostLine[];
    readonly costTrapWarnings: readonly string[];
    readonly notes: readonly string[];
  };
  /** Pure `--set` override applier; core validates the returned `target` with its own zod schema. */
  readonly applyOverrides?: (input: {
    readonly target: unknown;
    readonly setFlags: readonly string[];
    /** The plan's `security.wafCustomRules`, as `designTarget` takes it. Absent: true. */
    readonly wafCustomRules?: boolean;
  }) => {
    readonly target: unknown;
    readonly beforeMonthlyUsd: number;
    readonly afterMonthlyUsd: number;
    readonly deltaMonthlyUsd: number;
    readonly applied: readonly {
      readonly component: string;
      readonly field: string;
      readonly value: string;
    }[];
    readonly warnings: readonly string[];
  };
  /**
   * The managed database and cache of `target` that OpsCrew connects the app to. Pure. Absent, or
   * without one of them: the user gives the app its address. Optional.
   */
  readonly appServices?: (input: { readonly target: unknown }) => ManagedCloudAppServices;
  /** The sizes of the target's server; absent, or undefined, when it runs on none (feature 110). */
  readonly serverSizes?: (input: {
    readonly target: unknown;
  }) => ManagedCloudServerSizes | undefined;
  /**
   * What the infrastructure files of `target` have for each setting, by the path that `--set` takes:
   * the provider's own value where the target gives none, and the one it needs where the cloud can't
   * have the target's. Pure. Optional.
   */
  readonly madeWith?: (input: {
    readonly target: unknown;
  }) => Readonly<Record<string, string | number | boolean>>;
  /** Pure vendored OpenTofu/Terraform HCL renderer. */
  readonly renderHcl?: (input: {
    readonly appName: string;
    readonly environment: string;
    readonly target: unknown;
    readonly domain?: string;
    /** Also serve `www.<domain>` (the plan's `dns.www`). Absent or false: the domain alone. */
    readonly wwwAlias?: boolean;
    readonly dnsProvider?: string;
    readonly githubRepo: string;
    /**
     * The repository as GitHub names it in the subject of its workflows' OIDC tokens, for a cloud
     * whose login is bound to that subject: `acme/shop`, or `acme@12/shop@34` with the immutable
     * numeric ids. Absent: `githubRepo`.
     */
    readonly githubSubjectRepo?: string;
    /**
     * The repository's own numeric id on GitHub, for a cloud whose login checks it beside the name.
     * Absent: it isn't known, and the login checks the name alone.
     */
    readonly githubRepoId?: string;
    readonly branch?: string;
    /** The app's container port (the plan's `app.port`). */
    readonly containerPort?: number;
    /** The app's health route (the plan's `app.healthPath`). */
    readonly healthPath?: string;
    readonly endpointUrl?: string;
    readonly secretNames?: readonly string[];
    /** The app's enabled workers (the plan's `processes.workers`). */
    readonly workers?: readonly ManagedCloudWorker[];
    /** The app's enabled scheduled jobs, for a compute whose cloud starts them. */
    readonly jobs?: readonly ManagedCloudJob[];
    /**
     * The app's newest image in its own registry (`repository@sha256:…`, from the connector's
     * `latestImage`), for a compute that can't start without it: until it is set, that compute is
     * left out of the plan.
     */
    readonly appImage?: string;
    /**
     * The networks (IPv4 or IPv6 CIDR blocks) that may reach a host's SSH port, for a compute
     * deployed over SSH (the plan's `security.sshAllowedCidrs`). Absent or empty: no SSH rule.
     */
    readonly sshAllowedCidrs?: readonly string[];
    /**
     * The networks (IPv4 or IPv6 CIDR blocks) that may reach a host's web ports, for a compute
     * deployed over SSH behind a proxy that publishes its ranges (Cloudflare's, with the plan's
     * `security.httpAllowedFrom: edge`). Absent or empty: the web ports are open to everyone.
     * Ignored by every other compute.
     */
    readonly webAllowedCidrs?: readonly string[];
    /**
     * The app's plain, non-secret environment variables (name to value), which the web container
     * and each worker's get beside the secrets of `secretNames`: a PHP runtime's sizer and Octane
     * settings, Symfony's `APP_ENV` and `DEFAULT_URI`. Never a secret: a name that `secretNames`
     * also lists is refused. A compute that can't take them refuses a non-empty map. Absent or
     * empty: none.
     */
    readonly appEnv?: Readonly<Record<string, string>>;
    /**
     * The seconds the web container gets to finish after SIGTERM before it is killed (ECS's
     * `stopTimeout`, Container Apps' `terminationGracePeriodSeconds`). Ignored by a compute whose
     * grace is fixed (Cloud Run). Absent: the platform's default.
     */
    readonly stopGraceSeconds?: number;
    /**
     * True when the app is a WordPress site (detection's `wordpress` framework): a probe rule the
     * provider puts in front of the app leaves `/wp-admin` and `/wp-login.php` open, so its owner
     * can sign in, and still blocks every other probe path, `/xmlrpc.php` included. Ignored by a
     * provider without such a rule. Absent or false: the rule blocks them all.
     */
    readonly wordpress?: boolean;
    /**
     * True when a WordPress site's `/xmlrpc.php` stays open behind that probe rule as well (the
     * plan's `security.wordpressXmlrpc`, for Jetpack and the WordPress mobile apps). Read only
     * with `wordpress`. Absent or false: the rule blocks it.
     */
    readonly wordpressXmlrpc?: boolean;
    /**
     * `root` when that probe rule blocks its paths only at the start of the request's path (the
     * plan's `security.probeRule`). Never set with `wordpress`. Ignored by a provider without such
     * a rule. Absent: the rule blocks them anywhere in the path.
     */
    readonly probeRule?: "root";
    /**
     * The plan's `security.wafCustomRules`. False: a probe rule the provider puts in front of the
     * app blocks no path. Ignored by a provider without such a rule. Absent: true.
     */
    readonly wafCustomRules?: boolean;
    /**
     * Create GitHub Actions' OIDC identity provider with the app's infrastructure, for an account
     * that has none yet. Absent or false: the deploy role uses the account's existing one.
     */
    readonly createOidcProvider?: boolean;
    /**
     * The addresses the infrastructure's state holds, so that the files let go of what this version
     * no longer makes without deleting it. Absent: not known, or no state yet.
     */
    readonly stateResources?: readonly string[];
    /**
     * The server in the state has an address that isn't reserved, and nobody could read it: the
     * files leave it as it is. Ignored by a provider whose servers have one of their own.
     */
    readonly serverAddressUnknown?: boolean;
    /**
     * What a managed database of the app gets beside it (feature 104): a task that runs only when
     * the connector's `runDataTask` starts it, with the output `data_task` that says where. Ignored
     * for an app whose database OpsCrew doesn't make. Absent: no such task.
     */
    readonly dataTask?: ManagedCloudDataTask;
    /**
     * The app's release command: what its deploys run it in, or the rights they need for it. A
     * compute that `appServices` says can't run one refuses it. Absent: the app has none.
     */
    readonly release?: ManagedCloudRelease;
    /** The name of the user's own reservation that the server's address has: the files only read it. */
    readonly serverAddressReservedAs?: string;
    /**
     * Node's image by its digest, for a cloud whose `putFilesBack` runs in the app's network
     * (feature 104). Ignored by every other, and for an app without a file bucket.
     */
    readonly filesImage?: string;
    /**
     * What `fileRules` found, when there is something to do about it. With a rule of the user's
     * (`yours`), the files leave every rule as it is and add none, and let go of the one
     * `stateResources` holds. Absent: OpsCrew's own rule ends the old versions.
     */
    readonly fileRules?: ManagedCloudFileRules;
    /**
     * The name of the app's file bucket that is there and that the state doesn't hold, which the
     * files take over with what is in it (feature 109). Absent: they make a new one.
     */
    readonly keptBucket?: string;
    /**
     * The database that the app has already: the files keep its version. Absent: it has none, and a
     * new one gets the version that OpsCrew runs on a server.
     */
    readonly deployedDatabase?: ManagedCloudDeployedDatabase;
    /**
     * When true, the SES domain identity already exists in this AWS account and region, so HCL
     * reads it via a `data` source instead of managing or destroying it (Feature 114, D2.7).
     */
    readonly existingEmailIdentity?: boolean;
    /**
     * When true, `_dmarc.<domain>` already exists in Route 53 outside this state, so HCL omits
     * `aws_route53_record.ses_dmarc` instead of failing `tofu apply` on conflict.
     */
    readonly skipDmarcRecord?: boolean;
  }) => readonly ManagedCloudRenderedFile[];
  /** Pure keyless OIDC GitHub Actions deploy workflow renderer. */
  readonly renderWorkflow?: (input: {
    readonly appName: string;
    readonly environment: string;
    readonly target: unknown;
    readonly branch?: string;
    /** The app's domain, as `renderHcl`'s, for a deploy that sets up the web server itself. */
    readonly domain?: string;
    /** The app's container port (the plan's `app.port`). */
    readonly containerPort?: number;
    /** The app's health route (the plan's `app.healthPath`). */
    readonly healthPath?: string;
    /** The Dockerfile's path from the repository's root. Absent: `Dockerfile`. */
    readonly dockerfile?: string;
    /** Values the image's build reads and a browser gets anyway (`NEXT_PUBLIC_…`), by name. */
    readonly buildArgs?: Readonly<Record<string, string>>;
    /** The app's secret environment variables (names only), as `renderHcl`'s `secretNames`. */
    readonly secretNames?: readonly string[];
    /** The app's enabled workers, as `renderHcl`'s `workers`. */
    readonly workers?: readonly ManagedCloudWorker[];
    /** The app's enabled scheduled jobs, as `renderHcl`'s `jobs`. */
    readonly jobs?: readonly ManagedCloudJob[];
    /** What runs beside the app's web process on a server with Docker Compose. */
    readonly processes?: ManagedCloudProcesses;
    /**
     * The app's plain, non-secret environment variables, as `renderHcl`'s `appEnv`, for a
     * deploy that registers the container's settings itself (ECS's task definition revision).
     */
    readonly appEnv?: Readonly<Record<string, string>>;
    /** The web container's stop grace, as `renderHcl`'s `stopGraceSeconds`. */
    readonly stopGraceSeconds?: number;
    /**
     * The app's release command, as `renderHcl`'s `release`. The deploy runs it once, with the
     * app's identity, network and settings, and stops when it fails. Absent: the app has none.
     */
    readonly release?: ManagedCloudRelease;
    readonly imageRegistry?: "ghcr" | "ecr" | "acr" | "artifact-registry";
    /**
     * The GitHub variables the workflow signs in with, by name, where they aren't the usual ones:
     * every environment but the first app's prod has names of its own.
     */
    readonly roleArnVar?: string;
    readonly clientIdVar?: string;
    readonly tenantIdVar?: string;
    readonly subscriptionIdVar?: string;
    readonly wifProviderVar?: string;
    readonly deployServiceAccountVar?: string;
    readonly projectIdVar?: string;
  }) => ManagedCloudRenderedFile;
  /**
   * The deploy workflow's template id and revision, written into its OpsCrew marker line
   * (feature 061). Bump `revision` whenever `renderWorkflow`'s output changes.
   */
  readonly workflowTemplate?: { readonly id: string; readonly revision: number };
  /**
   * Summarizes any managed-cloud autoscaling recipe on `target` for design output and
   * `iac-apply` approval details (ADR 0042 D11); returns `undefined` when autoscaling is off.
   */
  readonly describeAutoscale?: (input: {
    readonly target: unknown;
    readonly serviceName: string;
  }) =>
    | {
        readonly summary: string;
        readonly allowScaleInRemoval: boolean;
      }
    | undefined;
}

/** Provenance policy enforced by core when verifying an official plugin package from npm. */
export interface PluginProvenancePolicy {
  readonly repository: string;
  readonly workflowPath: string;
  readonly refPrefix: string;
}

/** Entry in core's allowlist of official installable provider packages. */
export interface OfficialPluginSpec {
  readonly id: ManagedCloudProviderId;
  readonly packageName: string;
  readonly version: string;
  readonly contractVersion: typeof MANAGED_CLOUD_CONTRACT_VERSION;
  readonly displayName: string;
  readonly companionClaudePlugin?: string;
  readonly provenance: PluginProvenancePolicy;
}

/** Metadata recorded on disk under `~/.opscrew/plugins/<id>/opscrew-plugin.json`. */
export interface InstalledPluginRecord {
  readonly id: ManagedCloudProviderId;
  readonly packageName: string;
  readonly version: string;
  readonly contractVersion: number;
  readonly installedAt: string;
  readonly verifiedProvenance: boolean;
  readonly installDir: string;
}

/** Verifier hook used by core's plugin installer (injectable for deterministic tests). */
export type PluginSignatureVerifier = (input: {
  readonly installDir: string;
  readonly spec: OfficialPluginSpec;
  readonly runNpm: (args: readonly string[]) => Promise<CommandResult>;
}) => Promise<{ readonly verified: boolean; readonly detail: string }>;
