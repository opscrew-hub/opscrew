/**
 * Feature 083's capability matrix for PHP runtimes on managed clouds (T8304g): which managed
 * compute runs a PHP runtime OpsCrew configures, how long it lets a container drain after SIGTERM,
 * how long it lets a request run, and where it keeps files. Design refuses, before it writes
 * anything, a PHP runtime on a compute without a row (fail closed), an app whose data or files the
 * compute would lose, and a `phpRequestTimeoutSeconds` longer than the compute lets a request run.
 */
import { listText, OpsCrewError } from "@opscrew/core";
import { detectPhpNeeds } from "@opscrew/detect";
import { phpRuntimeEnvironment, phpRuntimeOf } from "@opscrew/iac-templates";
import {
  type AppBuild,
  type AwsComputeKind,
  type AzureComputeKind,
  type DeployPlan,
  type GcpComputeKind,
  PHP_BUILD_FIELD_KINDS,
  type PhpBuildField,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { phpRuntimeSignals } from "../analyze/php";
import { fixedProductionValue } from "../shared/app-env";
import { appBuildOf, chooseBuilder } from "./builder";
import {
  designPhpBuild,
  PHP_SET_FIELDS,
  type PhpSettings,
  phpFrameworkOf,
  phpSettingsOf,
} from "./php-runtime";

/** What one managed compute gives a PHP runtime. */
export interface ManagedPhpCapability {
  /** The compute's name in a sentence. */
  readonly title: string;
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
 *   task_definition_parameters.html). The row uses 120: a PHP runtime's web task gets it as its
 *   `stopTimeout` ({@link managedStopGraceSeconds}, which `@opscrew/provider-aws` renders, T8311).
 *   A bind mount lives as long as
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
      stopGraceSeconds: 120,
      fileShare: "Amazon EFS",
      setFlag: "compute.service=ecs-fargate",
    },
  },
  gcp: {
    "cloud-run": {
      title: "Cloud Run",
      stopGraceSeconds: 10,
      requestTimeoutSeconds: 300,
      setFlag: "compute=cloud-run",
    },
  },
  azure: {
    "container-apps": {
      title: "Container Apps",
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

/**
 * The seconds of the stop grace a runtime needs besides the requests in flight: PHP-FPM's
 * supervisor kills what still runs 2 seconds before the grace ends, and Swoole's and RoadRunner's
 * servers take up to as long to stop once their workers are done (T8303b, T8307 and T8308's
 * container tests).
 */
const STOP_MARGIN_SECONDS = 2;

/** The runtimes that need {@link STOP_MARGIN_SECONDS}, by name in a sentence. */
const STOP_MARGIN_TITLES: Partial<Record<string, string>> = {
  "php-fpm": "PHP-FPM's supervisor",
  swoole: "Swoole",
  roadrunner: "RoadRunner",
};

/** `build`'s runtime in a sentence, when it needs {@link STOP_MARGIN_SECONDS}. */
const stopMarginTitle = (build: ManagedPhpInput["build"]): string | undefined =>
  STOP_MARGIN_TITLES[String(build?.phpRuntime)];

/**
 * The longest OpsCrew's default lets a request run on `row`: its request timeout, else its stop
 * grace, less the runtime's own margin ({@link STOP_MARGIN_SECONDS}).
 */
function defaultBound(row: ManagedPhpCapability, build: ManagedPhpInput["build"]): number {
  if (row.requestTimeoutSeconds !== undefined) return row.requestTimeoutSeconds;
  return stopMarginTitle(build) === undefined
    ? row.stopGraceSeconds
    : row.stopGraceSeconds - STOP_MARGIN_SECONDS;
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
 * request timeout when it has one in {@link MANAGED_PHP_TARGETS}, else its stop grace, less the 2
 * seconds PHP-FPM, Swoole and RoadRunner need). Undefined when the build sets no PHP field, or only
 * `phpRuntime: "frankenphp"` (the same as leaving it out).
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
 * PHP-FPM, Swoole and RoadRunner a stop grace shorter than the user's request timeout plus the 2
 * seconds they need (a request in flight is then cut off when the app is replaced); and for Symfony
 * without a domain, that the user supplies `DEFAULT_URI`.
 * @throws OpsCrewError as {@link requireManagedPhpTarget} does.
 */
export function managedPhpNotes(input: ManagedPhpNotesInput): {
  lines: string[];
  warnings: string[];
  /** {@link requireManagedPhpTarget}'s result: undefined when the build sets no PHP field. */
  timeout?: ManagedPhpRequestTimeout;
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
      const title = stopMarginTitle(input.build);
      const margin =
        title === undefined
          ? ""
          : input.build?.phpRuntime === "php-fpm"
            ? `, and ${title} stops its workers ${STOP_MARGIN_SECONDS} seconds before that`
            : `, and ${title} takes up to ${STOP_MARGIN_SECONDS} seconds of that to stop`;
      const why =
        row.requestTimeoutSeconds === undefined
          ? `${row.title} gives a stopping container at most ${bound} seconds to finish its requests${margin}`
          : `${row.title} ends a request after ${bound} seconds, the service's request timeout`;
      lines.push(
        `PHP requests may run at most ${timeout.timeoutSeconds} seconds here, not the 60-second default: ${why}. To choose another limit, set app.build.phpRequestTimeoutSeconds in ${input.file}, or --set build.phpRequestTimeoutSeconds=<seconds> (${timeout.timeoutSeconds} or less).`,
      );
    }
    const wanted = timeout.timeoutSeconds + STOP_MARGIN_SECONDS;
    const title = stopMarginTitle(input.build);
    if (
      title !== undefined &&
      row.requestTimeoutSeconds === undefined &&
      wanted > row.stopGraceSeconds
    ) {
      const most = row.stopGraceSeconds - STOP_MARGIN_SECONDS;
      const margin =
        input.build?.phpRuntime === "php-fpm"
          ? `its ${STOP_MARGIN_SECONDS}-second margin`
          : `up to ${STOP_MARGIN_SECONDS} seconds to stop`;
      warnings.push(
        `${row.title} stops a container at most ${row.stopGraceSeconds} seconds after SIGTERM, less than the ${wanted} seconds ${title} needs (the ${timeout.timeoutSeconds}-second request timeout of ${where("phpRequestTimeoutSeconds")} and ${margin}): a request still running ${most} seconds after the app is replaced or scaled in is cut off. To avoid it, lower ${where("phpRequestTimeoutSeconds")} to ${most}.`,
      );
    }
  }
  const domain = input.domain?.trim();
  if (
    input.facts.frameworks.some((framework) => framework.name === "symfony") &&
    (domain === undefined || domain === "")
  ) {
    const title = row?.title ?? CLOUD_TITLES[input.cloud];
    // On AWS and Google Cloud a value reaches the app only as a secret; on Azure none does.
    const yours =
      input.cloud === "azure"
        ? "OpsCrew passes no value of yours to an app on Azure, so the domain is the way to set it there."
        : "Or, after the first deploy, give DEFAULT_URI that URL as one of the app's secrets: set secret: true on DEFAULT_URI in app.env of opscrew/plan.yaml, set DEFAULT_URI to the URL in the environment you run `npx opscrew provision` from, and run it again.";
    warnings.push(
      `You supply DEFAULT_URI, the app's address Symfony's router reads: OpsCrew fills it only from a domain, and on ${title} the service's URL is known only once it runs. Give the app a domain in \`opscrew interview\` and run \`opscrew design\` again, and OpsCrew fills DEFAULT_URI and APP_ENV=prod. ${yours}`,
    );
  }
  return { lines, warnings, ...(timeout === undefined ? {} : { timeout }) };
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

/**
 * The managed computes whose containers take the app's plain environment variables (the
 * renderers' `appEnv`): those of {@link MANAGED_PHP_TARGETS}, and ECS on EC2. Design derives
 * Symfony's `DEFAULT_URI` and `APP_ENV` only there.
 */
export const MANAGED_ENV_COMPUTES: Readonly<Record<ManagedPhpCloud, readonly string[]>> = {
  aws: ["ecs-fargate", "ecs-ec2"],
  gcp: ["cloud-run"],
  azure: ["container-apps"],
};

/**
 * The plan's variables `env` with Symfony's `APP_ENV` and `DEFAULT_URI` as a managed design plans
 * them (T8311): derived from the domain, on a compute of {@link MANAGED_ENV_COMPUTES}, so
 * {@link managedAppEnv} gives `prod` and `https://<domain>`, as the server path does. The domain
 * gives the value, so it replaces the user's own entry of either (a secret `DEFAULT_URI` set
 * before there was a domain), and `APP_ENV` is never Laravel's `production`. For another app,
 * without a domain, or on another compute, an earlier plan's derived entries go (the compute
 * can't take them, or nothing fills them) and the user's own stay: then the note of
 * {@link managedPhpNotes} says the user supplies `DEFAULT_URI`.
 */
export function managedSymfonyEnv(input: {
  readonly cloud: ManagedPhpCloud;
  readonly compute: string;
  readonly facts: Pick<ProjectFacts, "frameworks">;
  readonly domain: string | undefined;
  readonly env: DeployPlan["app"]["env"];
}): DeployPlan["app"]["env"] {
  const names = ["APP_ENV", "DEFAULT_URI"];
  const applies =
    phpFrameworkOf(input.facts) === "symfony" &&
    input.domain !== undefined &&
    input.domain.trim() !== "" &&
    MANAGED_ENV_COMPUTES[input.cloud].includes(input.compute);
  if (!applies) {
    return input.env.filter((v) => !(names.includes(v.name) && v.source === "derived"));
  }
  return [
    ...input.env.filter((v) => !names.includes(v.name)),
    ...names.map((name) => ({ name, secret: false, source: "derived" as const })),
  ];
}

/** What {@link managedPhpBuild} reads. */
export interface ManagedPhpBuildInput {
  /** The repository's root, which detection's PHP signals read. */
  readonly root: string;
  readonly facts: ProjectFacts;
  /** The app's build as `opscrew/declared.yaml` declares it, whose PHP fields design reads. */
  readonly declared: Partial<Record<PhpBuildField, unknown>> | undefined;
  /** The declared fragment's path. */
  readonly file: string;
  /** The PHP fields of `opscrew design --set build.*`. */
  readonly set: PhpSettings;
  /** {@link requireManagedPhpTarget}'s bound, which the plan records. */
  readonly timeout: ManagedPhpRequestTimeout;
  /** `opscrew design`, for the proposals' commands. */
  readonly command: string;
}

/**
 * The plan's `app.build` for a PHP runtime on a managed cloud (T8311), as the server path designs
 * it (`chooseBuilder`, then `designPhpBuild`), so `adapt` writes the same Dockerfile and the cloud
 * builds the same image: with the request timeout {@link requireManagedPhpTarget} bounded, which
 * OpsCrew's Dockerfile applies. The managed design reads no earlier plan.yaml's build: the
 * settings come from `--set` and `opscrew/declared.yaml`, which the compute's checks read too.
 * @throws OpsCrewError `INVALID_INPUT` for an app that isn't PHP, a builder `chooseBuilder`
 * refuses, and every refusal of `designPhpBuild`.
 */
export async function managedPhpBuild(
  input: ManagedPhpBuildInput,
): Promise<{ build: AppBuild; lines: string[]; warnings: string[] }> {
  const { facts } = input;
  const declared = phpSettingsOf(input.declared);
  // chooseBuilder ignores the architecture today; the image's own comes from targetArch() at adapt.
  const choice = chooseBuilder(facts, undefined, "amd64");
  if ("refused" in choice) {
    throw new OpsCrewError("INVALID_INPUT", choice.refused, {
      hint: "Then run `opscrew design` again.",
    });
  }
  if (choice.runtime.language !== "php") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `PHP runtime settings (app.build.php*) are only for a PHP app, and analyze found ${choice.runtime.language}.`,
      {
        hint: "Remove them from opscrew/declared.yaml and --set, then run `opscrew design` again.",
      },
    );
  }
  const php = designPhpBuild({
    facts,
    signals: await phpRuntimeSignals(input.root, facts.appDir),
    needs: await detectPhpNeeds(input.root, facts.appDir),
    builder: choice.builder,
    chosen: choice.chosen,
    ...(Object.keys(declared).length === 0
      ? {}
      : { declared: { settings: declared, file: input.file } }),
    set: input.set,
    command: input.command,
  });
  const generated = php.builder === "generated-dockerfile";
  const settings: PhpSettings = generated
    ? { ...php.settings, phpRequestTimeoutSeconds: input.timeout.timeoutSeconds }
    : php.settings;
  const build = appBuildOf(
    {
      ...choice,
      builder: php.builder,
      ...(php.reason === undefined ? {} : { reason: php.reason }),
      ...(generated ? { probe: "php" as const } : {}),
      php: settings,
    },
    facts,
  );
  return { build, lines: php.lines, warnings: [...choice.warnings, ...php.warnings] };
}

/** The row of {@link MANAGED_PHP_TARGETS} of a managed plan's compute, if any. */
function rowOf(target: DeployPlan["target"]): ManagedPhpCapability | undefined {
  if (target.provider !== "aws" && target.provider !== "gcp" && target.provider !== "azure") {
    return undefined;
  }
  return (MANAGED_PHP_TARGETS[target.provider] as Partial<Record<string, ManagedPhpCapability>>)[
    target.compute
  ];
}

/**
 * The stop grace of a PHP runtime's web container on a managed cloud (T8311): its compute's in
 * {@link MANAGED_PHP_TARGETS} (ECS Fargate's 120 seconds, which the web task's `stopTimeout`
 * gets; Container Apps' 30; Cloud Run's fixed 10). PHP-FPM's supervisor times its ordered
 * shutdown to it. Undefined for any other plan, which keeps the platform's default.
 */
export function managedStopGraceSeconds(plan: DeployPlan): number | undefined {
  if (phpRuntimeOf(plan) === undefined) return undefined;
  return rowOf(plan.target)?.stopGraceSeconds;
}

/**
 * The app's plain, non-secret environment variables on a managed cloud, for the renderers'
 * `appEnv` (T8311): a PHP runtime's sizer and Octane settings (`phpRuntimeEnvironment`, as on a
 * server), and each derived variable OpsCrew fills: Symfony's `APP_ENV` (`prod`) and
 * `DEFAULT_URI` (`https://<domain>`). A derived variable the user marked secret is left out (it
 * goes in as a secret).
 * @throws OpsCrewError `INVALID_INPUT` when one of them is a planned secret's name: a secret never
 * goes in as a plain value.
 */
export function managedAppEnv(plan: DeployPlan): Record<string, string> {
  const env: Record<string, string> = { ...phpRuntimeEnvironment(plan) };
  for (const variable of plan.app.env) {
    if (variable.source !== "derived" || variable.secret) continue;
    const value =
      variable.name === "DEFAULT_URI"
        ? plan.dns.domain === undefined
          ? undefined
          : `https://${plan.dns.domain}`
        : fixedProductionValue(variable.name, plan);
    if (value !== undefined) env[variable.name] = value;
  }
  const secret = plan.app.env.filter((v) => v.secret && Object.hasOwn(env, v.name));
  if (secret.length > 0) {
    const names = listText(secret.map((v) => v.name));
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${names} ${secret.length === 1 ? "is" : "are"} marked secret in app.env of opscrew/plan.yaml, and OpsCrew sets ${secret.length === 1 ? "it" : "them"} as a plain value the cloud shows in the app's settings, so nothing was rendered.`,
      {
        hint: `Remove secret: true from ${names} in app.env of opscrew/plan.yaml (OpsCrew sets ${secret.length === 1 ? "it" : "them"}, never you), then run the command again.`,
      },
    );
  }
  return env;
}

/**
 * What a managed plan gives its renderers beside the rest (T8311): the app's plain environment
 * ({@link managedAppEnv}) as `appEnv` when there is any, and a PHP runtime's stop grace
 * ({@link managedStopGraceSeconds}). Empty for any other plan, so its files stay as they were.
 * @throws OpsCrewError as {@link managedAppEnv} does.
 */
export function managedRenderInputs(plan: DeployPlan): {
  appEnv?: Record<string, string>;
  stopGraceSeconds?: number;
} {
  const appEnv = managedAppEnv(plan);
  const stopGraceSeconds = managedStopGraceSeconds(plan);
  return {
    ...(Object.keys(appEnv).length === 0 ? {} : { appEnv }),
    ...(stopGraceSeconds === undefined ? {} : { stopGraceSeconds }),
  };
}

/**
 * One note per PHP field of an earlier plan.yaml's `app.build` (`recorded`, the same cloud's)
 * that the new build doesn't keep (T8311 review L1): a managed design reads its PHP settings only
 * from `opscrew/declared.yaml` and `--set`, so a hand edit of plan.yaml would otherwise go
 * unsaid. Empty without an earlier build.
 */
export function planPhpFieldsNotUsed(
  cloudTitle: string,
  recorded: Partial<Record<PhpBuildField, unknown>> | undefined,
  build: Partial<Record<PhpBuildField, unknown>> | undefined,
): string[] {
  const before = phpSettingsOf(recorded) as Record<string, unknown>;
  const now = phpSettingsOf(build) as Record<string, unknown>;
  const settable: readonly string[] = PHP_SET_FIELDS;
  return Object.keys(before)
    .filter((field) => JSON.stringify(before[field]) !== JSON.stringify(now[field]))
    .map(
      (field) =>
        `app.build.${field} from the earlier opscrew/plan.yaml (a hand edit or an earlier --set) isn't kept on ${cloudTitle}; set it in opscrew/declared.yaml${settable.includes(field) ? ` or with --set build.${field}=<value>` : ""}.`,
    );
}
