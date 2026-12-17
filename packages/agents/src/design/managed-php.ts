/**
 * Feature 083's capability matrix for PHP runtimes on managed clouds (T8304g): which managed
 * compute runs a PHP runtime OpsCrew configures, what backs its writable `/tmp`, how long it lets a
 * container drain after SIGTERM, how long it lets a request run, and where it keeps files. Design
 * refuses, before it writes anything, a PHP runtime on a compute without a row (fail closed), an
 * app whose data or files the compute would lose, and a `phpRequestTimeoutSeconds` longer than the
 * compute lets a request run.
 */
import { listText, OpsCrewError } from "@opscrew/core";
import {
  type AwsComputeKind,
  type AzureComputeKind,
  type GcpComputeKind,
  PHP_BUILD_FIELD_KINDS,
  type PhpBuildField,
  type ProjectFacts,
} from "@opscrew/plan-schema";

/** What one managed compute gives a PHP runtime. */
export interface ManagedPhpCapability {
  /** The compute's name in a sentence. */
  readonly title: string;
  /** What backs the writable `/tmp` the runtimes write their caches and sockets to. */
  readonly tmp: "ephemeral bind mount" | "in-memory filesystem" | "EmptyDir volume";
  /** The longest the compute lets a container run after SIGTERM before it kills it. */
  readonly stopGraceSeconds: number;
  /**
   * The service's request timeout, on a compute that lets requests already being processed finish
   * before it sends SIGTERM: it bounds a request there instead of {@link stopGraceSeconds}.
   */
  readonly requestTimeoutSeconds?: number;
  /** The cloud's file share that would keep an app's files; absent when the compute has none. */
  readonly fileShare?: string;
  /** The `opscrew design --set` that moves a design to this compute. */
  readonly setFlag: string;
}

/**
 * The managed computes a PHP runtime runs on, by cloud and `target.compute`; any other is refused.
 * Sources (checked 2026-12-16):
 * - ECS Fargate: `stopTimeout` defaults to 30 seconds and is at most 120 ("Amazon ECS task
 *   definition parameters for Fargate", docs.aws.amazon.com/AmazonECS/latest/developerguide/
 *   task_definition_parameters.html). The row uses 30, the default the web task gets today
 *   (`@opscrew/provider-aws` sets `stopTimeout` only on workers); it rises to 120 once the web
 *   task's `stopTimeout` is set from the bounded request timeout. A bind mount lives as long as
 *   the task's containers and is removed when the task stops ("Use bind mounts with Amazon ECS",
 *   bind-mounts.html); Amazon EFS volumes keep files (same page, "Storage options").
 * - Cloud Run: on shutdown "requests already being processed are given time to complete", then
 *   SIGTERM starts "a 10 second period" before SIGKILL; the writable filesystem is in memory and
 *   "Data written to the file system doesn't persist when the instance stops" ("Container runtime
 *   contract", docs.cloud.google.com/run/docs/container-contract). So a request is bounded by the
 *   service's request timeout, "5 minutes (300 seconds)" by default ("Set request timeout for
 *   services", docs.cloud.google.com/run/docs/configuring/request-timeout), which
 *   `@opscrew/provider-gcp` leaves as is (its `google_cloud_run_v2_service` and `gcloud run deploy`
 *   set no `timeout`).
 * - Container Apps: SIGKILL follows SIGTERM after 30 seconds ("Application lifecycle management",
 *   learn.microsoft.com/azure/container-apps/application-lifecycle-management; the template's
 *   `terminationGracePeriodSeconds` defaults to 30, which OpsCrew leaves as is). Replica-scoped
 *   `EmptyDir` storage lasts as long as the replica; Azure Files keeps files ("Use storage mounts
 *   in Azure Container Apps", learn.microsoft.com/azure/container-apps/storage-mounts).
 */
export const MANAGED_PHP_TARGETS = {
  aws: {
    "ecs-fargate": {
      title: "ECS Fargate",
      tmp: "ephemeral bind mount",
      stopGraceSeconds: 30,
      fileShare: "Amazon EFS",
      setFlag: "compute.service=ecs-fargate",
    },
  },
  gcp: {
    "cloud-run": {
      title: "Cloud Run",
      tmp: "in-memory filesystem",
      stopGraceSeconds: 10,
      requestTimeoutSeconds: 300,
      setFlag: "compute=cloud-run",
    },
  },
  azure: {
    "container-apps": {
      title: "Container Apps",
      tmp: "EmptyDir volume",
      stopGraceSeconds: 30,
      fileShare: "Azure Files",
      setFlag: "compute=container-apps",
    },
  },
} as const satisfies {
  aws: Partial<Record<AwsComputeKind, ManagedPhpCapability>>;
  gcp: Partial<Record<GcpComputeKind, ManagedPhpCapability>>;
  azure: Partial<Record<AzureComputeKind, ManagedPhpCapability>>;
};

/** A managed cloud of {@link MANAGED_PHP_TARGETS}. */
export type ManagedPhpCloud = keyof typeof MANAGED_PHP_TARGETS;

const CLOUD_TITLES: Record<ManagedPhpCloud, string> = {
  aws: "AWS",
  gcp: "Google Cloud",
  azure: "Azure",
};

/** `phpRequestTimeoutSeconds` when the build leaves it out (the spec's default). */
const DEFAULT_REQUEST_TIMEOUT_SECONDS = 60;

const CHOOSE_SERVER = "choose a server target in `opscrew interview`";

export interface ManagedPhpInput {
  readonly cloud: ManagedPhpCloud;
  /** The chosen design's `target.compute`. */
  readonly compute: string;
  /** The app's build as declared (`app.build` of `opscrew/declared.yaml`). */
  readonly build: Partial<Record<PhpBuildField, unknown>> | undefined;
  readonly facts: Pick<ProjectFacts, "frameworks"> &
    Partial<Pick<ProjectFacts, "files" | "sqlite" | "objectStorage" | "statelessIssues">>;
  /** The declared fragment's path, where the notes say to set a PHP setting for good. */
  readonly file: string;
  /** The PHP settings of `opscrew design --set build.*`, which `build` includes, named as such. */
  readonly set?: Partial<Record<PhpBuildField, unknown>>;
}

/** Where `field` was set, in a sentence: `--set build.<field>`, else `app.build.<field> in <file>`. */
const whereOf =
  (input: ManagedPhpInput) =>
  (field: PhpBuildField): string =>
    input.set?.[field] !== undefined
      ? `--set build.${field}`
      : `app.build.${field} in ${input.file}`;

/** `fields` in a sentence: those --set gives, then the declared file's, named once. */
function fieldsText(input: ManagedPhpInput, fields: readonly PhpBuildField[]): string {
  const set = fields.filter((f) => input.set?.[f] !== undefined).map((f) => `--set build.${f}`);
  const declared = fields.filter((f) => input.set?.[f] === undefined).map((f) => `app.build.${f}`);
  const parts = [
    ...set,
    ...(declared.length === 0 ? [] : [`${listText(declared)} in ${input.file}`]),
  ];
  return set.length > 0 && declared.length > 1 ? parts.join(", and ") : listText(parts);
}

/** PHP-FPM's supervisor's kill margin: it kills what still runs 2 seconds before the grace ends. */
const SUPERVISOR_MARGIN_SECONDS = 2;

/**
 * The longest OpsCrew's default lets a request run on `row`: its request timeout, else its stop
 * grace, less PHP-FPM's supervisor's margin for PHP-FPM.
 */
function defaultBound(row: ManagedPhpCapability, build: ManagedPhpInput["build"]): number {
  if (row.requestTimeoutSeconds !== undefined) return row.requestTimeoutSeconds;
  return build?.phpRuntime === "php-fpm"
    ? row.stopGraceSeconds - SUPERVISOR_MARGIN_SECONDS
    : row.stopGraceSeconds;
}

/** The longest a PHP request may run on a managed compute. */
export interface ManagedPhpRequestTimeout {
  /** `phpRequestTimeoutSeconds`, or the 60-second default bounded by the compute. */
  readonly timeoutSeconds: number;
  /** True when the compute lowered the 60-second default, for design to say so. */
  readonly lowered: boolean;
}

/**
 * Checks a PHP runtime's build against the managed compute it would run on and returns the longest
 * a request may run there: `phpRequestTimeoutSeconds`, or 60 seconds bounded by the compute (its
 * request timeout when it has one in {@link MANAGED_PHP_TARGETS}, else its stop grace, less
 * PHP-FPM's supervisor's 2-second margin for PHP-FPM). Undefined
 * when the build sets no PHP field, or only `phpRuntime: "frankenphp"` (the same as leaving it
 * out).
 * @throws OpsCrewError `PHASE_PRECONDITION` (nothing written) when the compute has no row in
 * {@link MANAGED_PHP_TARGETS}, when the app keeps SQLite or, without object storage, files the
 * compute would lose, or when `phpRequestTimeoutSeconds` is longer than that bound.
 */
export function requireManagedPhpTarget(
  input: ManagedPhpInput,
): ManagedPhpRequestTimeout | undefined {
  const fields = phpFieldsOf(input.build);
  if (fields.length === 0) return undefined;
  const cloud = CLOUD_TITLES[input.cloud];
  const row: ManagedPhpCapability | undefined = (
    MANAGED_PHP_TARGETS[input.cloud] as Partial<Record<string, ManagedPhpCapability>>
  )[input.compute];
  const where = whereOf(input);
  const setting = fieldsText(input, fields);
  if (row === undefined) {
    const only = Object.values(MANAGED_PHP_TARGETS[input.cloud])[0] as ManagedPhpCapability;
    throw refuse(
      `${input.compute} on ${cloud}`,
      `OpsCrew applies PHP runtime settings (${setting}) on ${cloud} only on ${only.title}`,
      `Move the app to ${only.title} (--set ${only.setFlag}), remove ${setting}, or ${CHOOSE_SERVER}, then run \`opscrew design\` again.`,
    );
  }
  const lost =
    row.fileShare === undefined
      ? `${row.title} has no volume that keeps them: what a container writes is gone when it stops`
      : `${row.title} keeps them only on ${row.fileShare}, which OpsCrew doesn't mount yet`;
  if (input.facts.sqlite !== undefined) {
    throw refuse(
      `${row.title} on ${cloud}`,
      `the app keeps its data in SQLite on local disk, and ${lost}`,
      `Move the app's data to a managed MySQL or PostgreSQL database (set DB_CONNECTION to mysql or pgsql), then run \`opscrew analyze\` again, or ${CHOOSE_SERVER}, then run \`opscrew design\` again.`,
    );
  }
  const kept = keptFiles(input.facts);
  if (kept !== undefined) {
    throw refuse(
      `${row.title} on ${cloud}`,
      `${kept}, and ${lost}`,
      `Move the app's files to object storage (an S3-compatible bucket), then run \`opscrew analyze\` again, or ${CHOOSE_SERVER}, then run \`opscrew design\` again.`,
    );
  }
  const bound = row.requestTimeoutSeconds ?? row.stopGraceSeconds;
  const timeout = input.build?.phpRequestTimeoutSeconds;
  if (typeof timeout === "number" && timeout > bound) {
    const limit =
      row.requestTimeoutSeconds === undefined
        ? `${row.title} gives a stopping container at most ${bound} seconds to finish its requests, so a longer one is cut off whenever the app is replaced or scaled in`
        : `${row.title} ends a request after ${bound} seconds, the service's request timeout`;
    throw refuse(
      `${row.title} on ${cloud}`,
      `${where("phpRequestTimeoutSeconds")} is ${timeout} seconds, but ${limit}`,
      `Lower ${where("phpRequestTimeoutSeconds")} to ${bound} or less, or ${CHOOSE_SERVER}, then run \`opscrew design\` again.`,
    );
  }
  if (typeof timeout === "number") return { timeoutSeconds: timeout, lowered: false };
  const most = defaultBound(row, input.build);
  return {
    timeoutSeconds: Math.min(DEFAULT_REQUEST_TIMEOUT_SECONDS, most),
    lowered: most < DEFAULT_REQUEST_TIMEOUT_SECONDS,
  };
}

/** What {@link managedPhpNotes} reads: {@link ManagedPhpInput} and the design's domain. */
export interface ManagedPhpNotesInput extends ManagedPhpInput {
  /** The domain the interview answered, when there is one. */
  readonly domain?: string;
}

/**
 * A managed design's PHP checks (T8309): {@link requireManagedPhpTarget}, then design's notes on
 * them: the request timeout the compute lowered the 60-second default to, with the figures; for
 * PHP-FPM a stop grace shorter than the user's request timeout plus its supervisor's 2-second
 * margin (a request in flight is then cut off when the app is replaced); and for Symfony without a domain,
 * that `DEFAULT_URI` waits for the service's URL.
 * @throws OpsCrewError as {@link requireManagedPhpTarget} does.
 */
export function managedPhpNotes(input: ManagedPhpNotesInput): {
  lines: string[];
  warnings: string[];
} {
  const lines: string[] = [];
  const warnings: string[] = [];
  const timeout = requireManagedPhpTarget(input);
  const row: ManagedPhpCapability | undefined = (
    MANAGED_PHP_TARGETS[input.cloud] as Partial<Record<string, ManagedPhpCapability>>
  )[input.compute];
  if (timeout !== undefined && row !== undefined) {
    const where = whereOf(input);
    const bound = row.requestTimeoutSeconds ?? row.stopGraceSeconds;
    if (timeout.lowered) {
      const fpm =
        defaultBound(row, input.build) < bound
          ? `, and PHP-FPM's supervisor stops its workers ${SUPERVISOR_MARGIN_SECONDS} seconds before that`
          : "";
      const why =
        row.requestTimeoutSeconds === undefined
          ? `${row.title} gives a stopping container at most ${bound} seconds to finish its requests${fpm}`
          : `${row.title} ends a request after ${bound} seconds, the service's request timeout`;
      lines.push(
        `PHP requests may run at most ${timeout.timeoutSeconds} seconds here, not the 60-second default: ${why}. To choose another limit, set app.build.phpRequestTimeoutSeconds in ${input.file}, or --set build.phpRequestTimeoutSeconds=<seconds> (${timeout.timeoutSeconds} or less).`,
      );
    }
    const wanted = timeout.timeoutSeconds + SUPERVISOR_MARGIN_SECONDS;
    if (
      input.build?.phpRuntime === "php-fpm" &&
      row.requestTimeoutSeconds === undefined &&
      wanted > row.stopGraceSeconds
    ) {
      const most = row.stopGraceSeconds - SUPERVISOR_MARGIN_SECONDS;
      warnings.push(
        `${row.title} stops a container at most ${row.stopGraceSeconds} seconds after SIGTERM, less than the ${wanted} seconds PHP-FPM's supervisor needs (the ${timeout.timeoutSeconds}-second request timeout of ${where("phpRequestTimeoutSeconds")} and its ${SUPERVISOR_MARGIN_SECONDS}-second margin): a request still running ${most} seconds after the app is replaced or scaled in is cut off. To avoid it, lower ${where("phpRequestTimeoutSeconds")} to ${most}.`,
      );
    }
  }
  const domain = input.domain?.trim();
  if (
    input.facts.frameworks.some((framework) => framework.name === "symfony") &&
    (domain === undefined || domain === "")
  ) {
    const title = row?.title ?? CLOUD_TITLES[input.cloud];
    warnings.push(
      `Symfony's router reads DEFAULT_URI, the app's address, and without a domain OpsCrew can't fill it on ${title}: the service's URL is known only once it runs. After the first deploy, set DEFAULT_URI to that URL in the app's production values, or give the app a domain in \`opscrew interview\`.`,
    );
  }
  return { lines, warnings };
}

/** The PHP fields `build` sets, in {@link PHP_BUILD_FIELD_KINDS}'s order. */
function phpFieldsOf(build: ManagedPhpInput["build"]): PhpBuildField[] {
  if (build === undefined) return [];
  return (Object.keys(PHP_BUILD_FIELD_KINDS) as PhpBuildField[]).filter(
    (field) =>
      build[field] !== undefined && !(field === "phpRuntime" && build[field] === "frankenphp"),
  );
}

/**
 * Why the app keeps files on local disk, in a sentence; undefined when it keeps none, or when it
 * uses object storage (`facts.objectStorage`, e.g. Laravel's S3 disk): detection reports
 * `storage/app` for every Laravel app, and a `local-uploads` issue only without an S3 disk.
 */
function keptFiles(facts: ManagedPhpInput["facts"]): string | undefined {
  if (facts.objectStorage !== undefined) return undefined;
  const uploads = facts.statelessIssues?.find((issue) => issue.kind === "local-uploads");
  if (uploads !== undefined) return `the app stores uploads on local disk (${uploads.evidence})`;
  if (facts.files !== undefined) return `the app keeps files in ${facts.files.dir}/`;
  if (facts.frameworks.some((framework) => framework.name === "wordpress")) {
    return "WordPress keeps uploads in wp-content/uploads on local disk";
  }
  return undefined;
}

function refuse(target: string, reason: string, hint: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${target} is not offered for this app: ${reason}. Nothing was written.`,
    { hint },
  );
}
