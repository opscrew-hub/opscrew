/**
 * Feature 083's capability matrix for PHP runtimes on managed clouds (T8304g): which managed
 * compute runs a PHP runtime OpsCrew configures, what backs its writable `/tmp`, how long it lets a
 * container drain after SIGTERM, and where it keeps files. Design refuses, before it writes
 * anything, a PHP runtime on a compute without a row (fail closed), an app whose files the compute
 * would lose, and a `phpRequestTimeoutSeconds` longer than the compute's stop grace.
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
 *   task's `stopTimeout` is set from the bounded request timeout. A bind mount lives as long as the task's containers and is
 *   removed when the task stops ("Use bind mounts with Amazon ECS", bind-mounts.html); Amazon EFS
 *   volumes keep files (same page, "Storage options").
 * - Cloud Run: SIGTERM starts "a 10 second period" before SIGKILL; the writable filesystem is in
 *   memory and "Data written to the file system doesn't persist when the instance stops"
 *   ("Container runtime contract", docs.cloud.google.com/run/docs/container-contract).
 * - Container Apps: SIGKILL follows SIGTERM after 30 seconds ("Application lifecycle management",
 *   learn.microsoft.com/azure/container-apps/application-lifecycle-management; the template's
 *   `terminationGracePeriodSeconds` defaults to 30, which OpsCrew leaves as is). Replica-scoped
 *   `EmptyDir` storage lasts as long as the replica; Azure Files keeps files ("Use storage mounts in
 *   Azure Container Apps", learn.microsoft.com/azure/container-apps/storage-mounts).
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
  /** The declared fragment's path, named in the refusals. */
  readonly file: string;
}

/**
 * Checks a PHP runtime's build against the managed compute it would run on and returns the longest
 * a request may run there: `phpRequestTimeoutSeconds`, or 60 seconds bounded by the compute's stop
 * grace. Undefined when the build sets no PHP field, or only `phpRuntime: "frankenphp"` (the same
 * as leaving it out).
 * @throws OpsCrewError `PHASE_PRECONDITION` (nothing written) when the compute has no row in
 * {@link MANAGED_PHP_TARGETS}, when the app keeps files the compute would lose, or when
 * `phpRequestTimeoutSeconds` is longer than the compute's stop grace.
 */
export function requireManagedPhpTarget(input: ManagedPhpInput): number | undefined {
  const fields = phpFieldsOf(input.build);
  if (fields.length === 0) return undefined;
  const cloud = CLOUD_TITLES[input.cloud];
  const row: ManagedPhpCapability | undefined = (
    MANAGED_PHP_TARGETS[input.cloud] as Partial<Record<string, ManagedPhpCapability>>
  )[input.compute];
  const names = listText(fields.map((field) => `app.build.${field}`));
  const setting = `${names} in ${input.file}`;
  if (row === undefined) {
    const only = Object.values(MANAGED_PHP_TARGETS[input.cloud])[0] as ManagedPhpCapability;
    throw refuse(
      `${input.compute} on ${cloud}`,
      `OpsCrew applies PHP runtime settings (${setting}) on ${cloud} only on ${only.title}`,
      `Move the app to ${only.title} (--set ${only.setFlag}), remove ${names} from ${input.file}, or ${CHOOSE_SERVER}, then run \`opscrew design\` again.`,
    );
  }
  const kept = keptFiles(input.facts);
  if (kept !== undefined) {
    const lost =
      row.fileShare === undefined
        ? `${row.title} has no volume that keeps them: what a container writes is gone when it stops`
        : `${row.title} keeps them only on ${row.fileShare}, which OpsCrew doesn't mount yet`;
    throw refuse(
      `${row.title} on ${cloud}`,
      `${kept}, and ${lost}`,
      `Move the app's files to object storage (an S3-compatible bucket), then run \`opscrew analyze\` again, or ${CHOOSE_SERVER}, then run \`opscrew design\` again.`,
    );
  }
  const timeout = input.build?.phpRequestTimeoutSeconds;
  if (typeof timeout === "number" && timeout > row.stopGraceSeconds) {
    throw refuse(
      `${row.title} on ${cloud}`,
      `app.build.phpRequestTimeoutSeconds in ${input.file} is ${timeout} seconds, but ${row.title} gives a stopping container at most ${row.stopGraceSeconds} seconds to finish its requests, so a longer one is cut off whenever the app is replaced or scaled in`,
      `Set app.build.phpRequestTimeoutSeconds to ${row.stopGraceSeconds} or less in ${input.file}, or ${CHOOSE_SERVER}, then run \`opscrew design\` again.`,
    );
  }
  return typeof timeout === "number"
    ? timeout
    : Math.min(DEFAULT_REQUEST_TIMEOUT_SECONDS, row.stopGraceSeconds);
}

/** The PHP fields `build` sets, in {@link PHP_BUILD_FIELD_KINDS}'s order. */
function phpFieldsOf(build: ManagedPhpInput["build"]): PhpBuildField[] {
  if (build === undefined) return [];
  return (Object.keys(PHP_BUILD_FIELD_KINDS) as PhpBuildField[]).filter(
    (field) =>
      build[field] !== undefined && !(field === "phpRuntime" && build[field] === "frankenphp"),
  );
}

/** Why the app keeps files on local disk, in a sentence; undefined when it keeps none. */
function keptFiles(facts: ManagedPhpInput["facts"]): string | undefined {
  if (facts.sqlite !== undefined) return "the app keeps its data in SQLite on local disk";
  if (facts.files !== undefined) return `the app keeps files in ${facts.files.dir}/`;
  const uploads = facts.statelessIssues?.find((issue) => issue.kind === "local-uploads");
  if (uploads !== undefined) return `the app stores uploads on local disk (${uploads.evidence})`;
  if (
    facts.objectStorage === undefined &&
    facts.frameworks.some((framework) => framework.name === "wordpress")
  ) {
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
