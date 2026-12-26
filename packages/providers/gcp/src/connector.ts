/**
 * Lightweight, injectable Google Cloud REST connector (Feature 039, T3905, ADR 0040 D3).
 *
 * Zero `@google-cloud/*` SDK dependencies and zero runtime `@opscrew/*` imports.
 * Uses `GOOGLE_OAUTH_ACCESS_TOKEN` / `GCP_ACCESS_TOKEN` + `GOOGLE_CLOUD_PROJECT` / `GCP_PROJECT_ID`
 * through injected `deps.fetch` with per-request timeouts, redacts every error/log line via
 * `deps.redactor.redact()`, and writes Secret Manager versions out-of-band (never `.tfstate`).
 */
import { createHash } from "node:crypto";
import type {
  ManagedCloudConnector,
  ManagedCloudConnectorDeps,
  ManagedCloudLogLine,
  ManagedCloudLogsBeside,
  ManagedCloudScalingSummary,
  ManagedCloudSnapshotEntry,
  ManagedCloudStatusSummary,
  ManagedRunningVariable,
} from "@opscrew/contracts";
import type { GcpTarget } from "@opscrew/plan-schema";
import { z } from "zod";
import { gcpAppParts, startGcpApp, stopGcpApp } from "./app-stop";
import { emptyGcpBucket, gcpBucketName, readGcpBucket } from "./bucket";
import { runGcpDataTask } from "./data-task";
import { gcpDatabaseCopies } from "./database-copy";
import { deleteGcpDump, openGcpDump, startGcpDumpUpload } from "./dump-upload";
import { gcpFileKeys } from "./file-keys";
import { gcpFileRules, gcpFileStore } from "./file-store";
import { gcpJobName, gcpWorkerPoolName } from "./processes";
import { SERVER_LOG, SERVER_NAME_LABEL, SERVER_PART_LABEL, SERVER_STATUS_LOG } from "./server-logs";

export class GcpProviderError extends Error {
  readonly code: string;
  readonly hint?: string;

  constructor(code: string, message: string, options?: { readonly hint?: string }) {
    super(message);
    this.name = "GcpProviderError";
    this.code = code;
    if (options?.hint !== undefined) {
      this.hint = options.hint;
    }
  }
}

export interface GcpCredentials {
  readonly projectId: string;
  readonly accessToken: string;
}

/** Canonical Cloud Run / Compute Engine name clamped to GCP's 49-char service limit. */
export function gcpServiceName(appName: string, environment: string): string {
  const raw = `opscrew-${appName}-${environment}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (raw.length <= 49) return raw;
  const suffix = createHash("sha256").update(raw).digest("hex").slice(0, 6);
  return `${raw.slice(0, 42).replace(/-+$/g, "")}-${suffix}`;
}

/** Canonical Cloud SQL instance identifier matching `database.tf`. */
export function gcpDbInstanceName(appName: string, environment: string): string {
  return `${gcpServiceName(appName, environment)}-db`.slice(0, 63);
}

/** The id of an app variable's secret: its app and environment, as a project may hold several. */
export function gcpSecretId(appName: string, environment: string, name: string): string {
  return `opscrew_${appName}_${environment}_${name}`.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** The id of the secret with the database's login while the data task runs. */
export function gcpDataLoginId(appName: string, environment: string): string {
  return `opscrew-data_${appName}_${environment}_password`.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function readCredentials(env: Readonly<Record<string, string | undefined>>): GcpCredentials {
  const projectId = (env.GOOGLE_CLOUD_PROJECT ?? env.GCP_PROJECT_ID ?? "").trim();
  const accessToken = (env.GOOGLE_OAUTH_ACCESS_TOKEN ?? env.GCP_ACCESS_TOKEN ?? "").trim();
  if (!projectId) {
    throw new GcpProviderError(
      "CREDENTIALS_MISSING",
      "GOOGLE_CLOUD_PROJECT (or GCP_PROJECT_ID) is not set.",
      {
        hint: "Export GOOGLE_CLOUD_PROJECT and GOOGLE_OAUTH_ACCESS_TOKEN (`gcloud auth print-access-token`).",
      },
    );
  }
  if (!accessToken) {
    throw new GcpProviderError(
      "CREDENTIALS_MISSING",
      "GOOGLE_OAUTH_ACCESS_TOKEN (or GCP_ACCESS_TOKEN) is not set.",
      {
        hint: "Run `export GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token)`; GitHub Actions deploys use keyless Workload Identity Federation.",
      },
    );
  }
  return { projectId, accessToken };
}

/** Compute Engine's answer about a server: the public addresses it has now, none while stopped. */
const ServerSchema = z.looseObject({
  networkInterfaces: z.array(
    z.looseObject({
      accessConfigs: z.array(z.looseObject({ natIP: z.ipv4().optional() })).optional(),
    }),
  ),
});

/** Compute Engine's answer about the reserved addresses that a filter finds. */
const ReservedSchema = z.looseObject({
  items: z
    .array(z.looseObject({ name: z.string().regex(/^[a-z][-a-z0-9]*$/), address: z.string() }))
    .optional(),
});

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function authExpiryHint(status: number): string {
  return status === 401
    ? " Access token may have expired (1h TTL); re-run `export GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token)`."
    : "";
}

const HOUR_MS = 3_600_000;
/** How many days back the copies' counts are read. */
const SCALING_DAYS = 7;
const DEFAULT_SLEEP = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const REQUEST_TIMEOUT_MS = 30_000;
/** The most pages one read of the backups asks for. */
const MAX_PAGES = 20;
/** Default 180 polls x 15s = 45 minutes. */
const DEFAULT_MAX_POLLS = 180;
/** A change of a database's user: seconds, or as long as another change of the instance takes. */
const USER_POLL_INTERVAL_MS = 5_000;

/**
 * Since when every hour up to now had at least `most` copies, from each hour's lowest count (any
 * order); `undefined` when the last hours didn't, or have no figures.
 */
function atMostSince(
  hours: readonly { start: number; lowest: number }[],
  most: number,
  at: number,
): string | undefined {
  let since: number | undefined;
  for (const { start, lowest } of [...hours].sort((a, b) => b.start - a.start)) {
    // The newest hour may be the one before this one: a figure shows minutes late.
    if ((since ?? at) - start > (since === undefined ? 2 : 1) * HOUR_MS || lowest < most) break;
    since = start;
  }
  return since === undefined ? undefined : new Date(since).toISOString();
}

/** What a deploy gives a worker by itself. */
const DEPLOYS_OWN: readonly string[] = ["OPSCREW_DEPLOY"];

/**
 * Cloud Logging's filter for the app's service on Cloud Run, its workers and its jobs. Google's
 * documentation has two names for a worker pool there, and for the label with its name.
 */
function cloudRunLogs(service: string, beside: ReadonlyMap<string, string>): string {
  const main = `resource.type="cloud_run_revision" AND resource.labels.service_name=${JSON.stringify(service)}`;
  if (beside.size === 0) return main;
  const names = [...beside.keys()].map((name) => JSON.stringify(name)).join(" OR ");
  return `((${main}) OR (resource.type=("cloud_run_worker_pool" OR "cloud_run_workerpool") AND (resource.labels.worker_pool_name=(${names}) OR resource.labels.workerpool_name=(${names}))) OR (resource.type="cloud_run_job" AND resource.labels.job_name=(${names})))`;
}

/** Cloud Logging's filter for one of the logs that the app's own server writes. */
const serverLogs = (log: string, server: string) =>
  `log_id("${log}") AND resource.type="gce_instance" AND labels."${SERVER_NAME_LABEL}"=${JSON.stringify(server)}`;

/** What the server says of its containers each minute (`server-logs.ts`). */
const ServerReportSchema = z.object({
  timestamp: z.string(),
  jsonPayload: z.object({
    containers: z.array(
      z.object({
        part: z.string(),
        running: z.boolean(),
        restarting: z.boolean(),
        restarts: z.number(),
        since: z.string(),
      }),
    ),
  }),
});
/** An older report says nothing of now: the server sends one a minute. */
const REPORT_MS = 5 * 60_000;

/** The names in the plan of the app's workers and jobs, by those they have at Google Cloud. */
function namesBeside(beside: ManagedCloudLogsBeside | undefined): Map<string, string> {
  if (beside === undefined) return new Map();
  return new Map([
    ...(beside.workers ?? []).map((name) => [gcpWorkerPoolName(beside, name), name] as const),
    ...(beside.jobs ?? []).map((name) => [gcpJobName(beside, name), name] as const),
  ]);
}

export function createGcpConnector(deps: ManagedCloudConnectorDeps): ManagedCloudConnector {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? DEFAULT_SLEEP;
  const maxPolls = deps.maxPollAttempts ?? DEFAULT_MAX_POLLS;
  /** What Google Cloud answered, for an error: redacted whole, then cut, so no part of a secret is left. */
  const answered = (text: string) => deps.redactor.redact(text).slice(0, 200);

  async function gcpFetch(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: unknown,
  ): Promise<{
    status: number;
    json?: unknown;
    text: string;
    headers: Headers;
    projectId: string;
  }> {
    const creds = readCredentials(deps.env);
    const resolvedUrl = url.replace("{projectId}", encodeURIComponent(creds.projectId));
    const res = await deps.fetch(resolvedUrl, {
      method,
      headers: {
        authorization: `Bearer ${creds.accessToken}`,
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text.length > 0 ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text, headers: res.headers, projectId: creds.projectId };
  }

  /** The error for an answer of Google Cloud's that isn't what `what` needs. */
  const refused = (
    what: string,
    res: { status: number; text: string; projectId?: string },
    permission?: string,
  ) =>
    new GcpProviderError(
      "COMMAND_FAILED",
      deps.redactor.redact(
        `${what} (HTTP ${res.status}): ${answered(res.text)}${authExpiryHint(res.status)}`,
      ),
      // An API that is turned off is a 403, too.
      permission === undefined ||
        res.status !== 403 ||
        /SERVICE_DISABLED|has not been used/.test(res.text)
        ? undefined
        : {
            hint: `The account you signed in with in this terminal may not do that: it needs the permission ${permission}. Give it a role that has it, on the IAM page of the project ${res.projectId ?? "the app is in"} in the Google Cloud console, then run the command again.`,
          },
    );
  const succeeded = (res: { status: number }) => res.status >= 200 && res.status < 300;
  const secretUrl = (id: string) =>
    `https://secretmanager.googleapis.com/v1/projects/{projectId}/secrets/${encodeURIComponent(id)}`;
  type AppPlace = { appName: string; environment: string; region: string };
  const runUrl = ({ region }: AppPlace, kind: string, name: string) =>
    `https://run.googleapis.com/v2/projects/{projectId}/locations/${encodeURIComponent(region)}/${kind}/${encodeURIComponent(name)}`;
  const serviceUrl = (input: AppPlace) =>
    runUrl(input, "services", gcpServiceName(input.appName, input.environment));

  /** What Cloud Scheduler says of a schedule that may not start its job. */
  const SCHEDULE_STATES: Readonly<Record<string, string>> = {
    PAUSED: "paused",
    DISABLED: "Google Cloud turned its schedule off after an error",
    UPDATE_FAILED: "the last change of its schedule failed: run opscrew provision again",
  };

  const objectOf = (value: unknown) => (isObject(value) ? value : {});

  /**
   * The app's workers and the program that starts its scheduled jobs on its own server, as the
   * server's last report has them. One from before its last start says nothing of now.
   */
  async function readOnServer(
    input: Parameters<ManagedCloudConnector["readStatus"]>[0],
    server: string,
    startedAt: unknown,
  ) {
    const parts = [
      ...(input.workers ?? []).map((name) => ({ name, service: "worker" })),
      ...((input.jobs ?? []).length === 0 ? [] : [{ name: "cron", service: "scheduled jobs" }]),
    ];
    if (parts.length === 0) return { runs: true, services: [] };
    const started = typeof startedAt === "string" ? Date.parse(startedAt) : Number.NaN;
    const oldest = now().getTime() - REPORT_MS;
    const since = new Date(Number.isNaN(started) ? oldest : Math.max(oldest, started));
    const res = await gcpFetch("POST", "https://logging.googleapis.com/v2/entries:list", {
      resourceNames: [`projects/${readCredentials(deps.env).projectId}`],
      filter: `${serverLogs(SERVER_STATUS_LOG, server)} AND timestamp>=${JSON.stringify(since.toISOString())}`,
      orderBy: "timestamp desc",
      pageSize: 1,
    });
    const entries = objectOf(res.json).entries;
    const report = ServerReportSchema.safeParse(Array.isArray(entries) ? entries[0] : undefined);
    if (!succeeded(res) || !report.success) {
      const detail = succeeded(res)
        ? "the server sent no report in the last 5 minutes: it sends one a minute, once opscrew provision and a deploy have set that up"
        : `Cloud Logging answered HTTP ${res.status}`;
      return {
        runs: false,
        services: parts.map((part) => ({ ...part, status: "not known", detail })),
      };
    }
    const { containers } = report.data.jsonPayload;
    let runs = true;
    const services = parts.map((part) => {
      const own = containers.filter((one) => one.part === part.name);
      const up = own.filter(({ running, restarting }) => running && !restarting).length;
      const restarts = own.reduce((sum, one) => sum + one.restarts, 0);
      if (own.length === 0 || up < own.length) runs = false;
      return {
        ...part,
        status: own.length === 0 ? "MISSING" : up === own.length ? "Running" : "Not running",
        detail: [
          `${up} of ${own.length} ${own.length === 1 ? "copy runs" : "copies run"}`,
          ...(restarts === 0 ? [] : [`restarted ${restarts} times since its deploy`]),
          `at ${report.data.timestamp}`,
        ].join(", "),
      };
    });
    return { runs, services };
  }

  /**
   * The app's workers and scheduled jobs on Cloud Run, by their names in the plan, and whether every
   * worker has copies of a version that Google Cloud calls ready. A failed run of a job is said, and doesn't make the app unhealthy.
   */
  async function readBeside(input: Parameters<ManagedCloudConnector["readStatus"]>[0]) {
    const services: ManagedCloudStatusSummary["services"][number][] = [];
    let runs = true;
    const missing = ({ status }: { status: number }) =>
      status === 404 ? "MISSING" : `HTTP ${status}`;
    for (const name of input.workers ?? []) {
      const res = await gcpFetch(
        "GET",
        runUrl(input, "workerPools", gcpWorkerPoolName(input, name)),
      );
      const pool = objectOf(res.json);
      const copies = objectOf(pool.scaling).manualInstanceCount ?? 0;
      const state = String(objectOf(pool.terminalCondition).state ?? "UNKNOWN");
      // Until the first deploy, and after one that stopped halfway, it has none.
      const works = succeeded(res) && state === "CONDITION_SUCCEEDED" && copies !== 0;
      if (!works) runs = false;
      services.push({
        name,
        service: "cloud-run-worker-pool",
        status: !succeeded(res) ? missing(res) : works ? "Ready" : copies === 0 ? "Stopped" : state,
        // Google Cloud says that the version is ready, not whether a copy of it ends again and again.
        ...(succeeded(res)
          ? {
              detail: `${copies} ${copies === 1 ? "copy" : "copies"}${works ? `; opscrew logs shows whether ${copies === 1 ? "it keeps" : "they keep"} running` : ""}`,
            }
          : {}),
      });
    }
    for (const name of input.jobs ?? []) {
      const id = gcpJobName(input, name);
      const job = await gcpFetch("GET", runUrl(input, "jobs", id));
      const timer = await gcpFetch(
        "GET",
        `https://cloudscheduler.googleapis.com/v1/projects/{projectId}/locations/${encodeURIComponent(input.region)}/jobs/${encodeURIComponent(id)}`,
      );
      if (!succeeded(job) || timer.status === 404) {
        const status = succeeded(job) ? "has no schedule" : missing(job);
        services.push({ name, service: "cloud-run-job", status });
        continue;
      }
      const { schedule, state } = objectOf(timer.json);
      const last = objectOf(objectOf(job.json).latestCreatedExecution);
      const ended = String(last.completionStatus ?? "EXECUTION_RUNNING").replace("EXECUTION_", "");
      const detail = [
        ...(typeof schedule === "string" ? [`${schedule} UTC`] : []),
        ...(succeeded(timer)
          ? [SCHEDULE_STATES[String(state)] ?? []].flat()
          : [`its schedule couldn't be read (HTTP ${timer.status})`]),
        ...(typeof last.createTime === "string" ? [`started ${last.createTime}`] : []),
      ].join(", ");
      services.push({
        name,
        service: "cloud-run-job",
        status:
          last.createTime === undefined
            ? "not run yet"
            : `last run ${ended.charAt(0)}${ended.slice(1).toLowerCase()}`,
        ...(detail === "" ? {} : { detail }),
      });
    }
    return { runs, services };
  }

  /** A variable of the Cloud Run service or a worker: its own value, or the secret it reads. */
  type ServiceVariable = { name: string; value?: string; secret?: string };
  const serviceVariables = async (
    input: AppPlace,
    url = serviceUrl(input),
    permission = "run.services.get",
  ): Promise<ServiceVariable[] | undefined> => {
    const service = await gcpFetch("GET", url);
    if (service.status === 404) return undefined;
    if (!succeeded(service)) {
      throw refused("Cloud Run didn't show the app's settings", service, permission);
    }
    const template = isObject(service.json) ? service.json.template : undefined;
    const [container] =
      isObject(template) && Array.isArray(template.containers) ? template.containers : [];
    const env = isObject(container) && Array.isArray(container.env) ? container.env : [];
    return env.filter(isObject).flatMap(({ name, value, valueSource }): ServiceVariable[] => {
      if (typeof name !== "string") return [];
      const ref = isObject(valueSource) ? valueSource.secretKeyRef : undefined;
      const secret = isObject(ref)
        ? String(ref.secret ?? "")
            .split("/")
            .at(-1)
        : undefined;
      if (secret) return [{ name, secret }];
      return typeof value === "string" && value !== "" ? [{ name, value }] : [];
    });
  };

  /** Whether the secret `id` has a value. */
  const hasValue = async (id: string): Promise<boolean> => {
    const res = await gcpFetch("GET", `${secretUrl(id)}/versions/latest`);
    if (res.status === 404) return false;
    if (!succeeded(res)) {
      throw refused(
        `Secret Manager didn't say whether it has ${id}`,
        res,
        "secretmanager.versions.get",
      );
    }
    return isObject(res.json) && res.json.state === "ENABLED";
  };
  /** The value of the secret `id`, which the variable `name` is for; `undefined` without one. */
  const secretValue = async (
    id: string,
    name: string,
    secret = true,
  ): Promise<string | undefined> => {
    const res = await gcpFetch("GET", `${secretUrl(id)}/versions/latest:access`);
    if (res.status === 404) return undefined;
    const payload = isObject(res.json) ? res.json.payload : undefined;
    if (!succeeded(res) || !isObject(payload) || typeof payload.data !== "string") {
      // Never the answer itself: it may hold the value.
      const told =
        res.status === 403
          ? res
          : { ...res, text: "its answer isn't shown, as it may hold the value" };
      throw refused(
        `Secret Manager didn't give the value of ${id}, for the app's ${name}`,
        told,
        "secretmanager.versions.access",
      );
    }
    const value = Buffer.from(payload.data, "base64").toString("utf8");
    if (secret && value !== "") deps.redactor.addLiteral(value, name);
    return value;
  };

  /** The name of the region's reservation that `is`; false without one, undefined unanswered. */
  async function reservationOf(
    is: { readonly address: string } | { readonly name: string },
    { region }: { readonly region: string },
  ): Promise<string | false | undefined> {
    const [field, value] =
      "name" in is ? (["name", is.name] as const) : (["address", is.address] as const);
    const filter = encodeURIComponent(`${field}="${value}"`);
    const url = `https://compute.googleapis.com/compute/v1/projects/{projectId}/regions/${encodeURIComponent(region)}/addresses?filter=${filter}`;
    const res = await gcpFetch("GET", url).catch(() => undefined);
    if (res === undefined || res.status < 200 || res.status >= 300) return undefined;
    const found = ReservedSchema.safeParse(res.json);
    if (!found.success) return undefined;
    return found.data.items?.find((one) => one[field] === value)?.name ?? false;
  }

  return {
    async signInEndsAt() {
      const { accessToken } = readCredentials(deps.env);
      try {
        const res = await deps.fetch(
          `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`,
          { method: "GET", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
        );
        const its: unknown = res.ok ? await res.json() : undefined;
        // Google writes the seconds as a string.
        const seconds = isObject(its) ? Number(its.expires_in) : Number.NaN;
        return seconds > 0 ? new Date(now().getTime() + seconds * 1000).toISOString() : undefined;
      } catch {
        // Never the error itself: it may hold the address, which has the token.
        return undefined;
      }
    },

    async verifyCredentials() {
      try {
        const res = await gcpFetch(
          "GET",
          "https://cloudresourcemanager.googleapis.com/v3/projects/{projectId}",
        );
        if (res.status < 200 || res.status >= 300) {
          return {
            ok: false,
            error: deps.redactor.redact(
              `GCP project verification failed (HTTP ${res.status}): ${answered(res.text)}${authExpiryHint(res.status)}`,
            ),
          };
        }
        const projectId =
          isObject(res.json) && typeof res.json.projectId === "string"
            ? res.json.projectId
            : res.projectId;
        const displayName =
          isObject(res.json) && typeof res.json.displayName === "string"
            ? res.json.displayName
            : projectId;
        return {
          ok: true,
          accountId: projectId,
          principalArn: `gcp:project:${displayName}`,
        };
      } catch (error) {
        return {
          ok: false,
          error: deps.redactor.redact(error instanceof Error ? error.message : String(error)),
        };
      }
    },

    async readStatus(input): Promise<ManagedCloudStatusSummary> {
      const name = gcpServiceName(input.appName, input.environment);
      if (input.computeKind === "compute-engine") {
        const zone = `${input.region}-a`;
        const res = await gcpFetch(
          "GET",
          `https://compute.googleapis.com/compute/v1/projects/{projectId}/zones/${encodeURIComponent(zone)}/instances/${encodeURIComponent(name)}`,
        );
        const state =
          isObject(res.json) && typeof res.json.status === "string"
            ? res.json.status
            : `HTTP ${res.status}`;
        const address = ServerSchema.safeParse(res.json)
          .data?.networkInterfaces[0]?.accessConfigs?.map(({ natIP }) => natIP)
          .find((one) => one !== undefined);
        const reservedAs =
          address !== undefined
            ? await reservationOf({ address }, input)
            : succeeded(res) || input.reservedAs === undefined
              ? undefined
              : await reservationOf({ name: input.reservedAs }, input);
        const on = succeeded(res) && state === "RUNNING";
        const beside = on
          ? await readOnServer(input, name, objectOf(res.json).lastStartTimestamp)
          : { runs: true, services: [] };
        return {
          healthy: on && beside.runs,
          region: input.region,
          accountId: res.projectId,
          compute: {
            kind: "compute-engine",
            status: state,
            ...(address === undefined ? {} : { address }),
            ...(reservedAs === undefined ? {} : { addressReservedAs: reservedAs }),
          },
          services: beside.services,
          alarms: [],
        };
      }

      const res = await gcpFetch("GET", serviceUrl(input));
      const uri = isObject(res.json) && typeof res.json.uri === "string" ? res.json.uri : undefined;
      const terminal =
        isObject(res.json) && isObject(res.json.terminalCondition)
          ? res.json.terminalCondition
          : undefined;
      const status =
        typeof terminal?.state === "string"
          ? terminal.state
          : res.status >= 200 && res.status < 300
            ? "UNKNOWN"
            : `HTTP ${res.status}`;
      const beside = await readBeside(input);
      return {
        healthy: succeeded(res) && status === "CONDITION_SUCCEEDED" && beside.runs,
        region: input.region,
        accountId: res.projectId,
        compute: {
          kind: "cloud-run",
          status,
          ...(uri ? { endpoint: uri } : {}),
        },
        services: beside.services,
        alarms: [],
      };
    },

    async readScaling(input): Promise<ManagedCloudScalingSummary | undefined> {
      if (input.computeKind !== "cloud-run") return undefined;
      const end = now();
      const query = new URLSearchParams({
        filter: `metric.type="run.googleapis.com/container/instance_count" AND resource.type="cloud_run_revision" AND resource.labels.service_name=${JSON.stringify(gcpServiceName(input.appName, input.environment))} AND resource.labels.location=${JSON.stringify(input.region)}`,
        "interval.startTime": new Date(end.getTime() - SCALING_DAYS * 24 * HOUR_MS).toISOString(),
        "interval.endTime": end.toISOString(),
        // The active and the idle instances of each revision together, then each hour's lowest.
        "aggregation.alignmentPeriod": "60s",
        "aggregation.perSeriesAligner": "ALIGN_MEAN",
        "aggregation.crossSeriesReducer": "REDUCE_SUM",
        "aggregation.groupByFields": "resource.labels.revision_name",
        "secondaryAggregation.alignmentPeriod": "3600s",
        "secondaryAggregation.perSeriesAligner": "ALIGN_MIN",
      });
      const res = await gcpFetch(
        "GET",
        `https://monitoring.googleapis.com/v3/projects/{projectId}/timeSeries?${query}`,
      );
      if (res.status < 200 || res.status >= 300) {
        throw new GcpProviderError(
          "PROVIDER_ERROR",
          deps.redactor.redact(
            `Cloud Monitoring didn't give the app's instance counts (HTTP ${res.status}): ${answered(res.text)}${authExpiryHint(res.status)}`,
          ),
        );
      }
      const series =
        isObject(res.json) && Array.isArray(res.json.timeSeries) ? res.json.timeSeries : [];
      const since = series
        .filter(isObject)
        .flatMap(({ points }) => {
          const hours = (Array.isArray(points) ? points : []).filter(isObject).flatMap((point) => {
            const ended = isObject(point.interval)
              ? Date.parse(String(point.interval.endTime))
              : Number.NaN;
            const value = isObject(point.value)
              ? Number(point.value.doubleValue ?? point.value.int64Value)
              : Number.NaN;
            return Number.isNaN(ended) || Number.isNaN(value)
              ? []
              : [{ start: ended - HOUR_MS, lowest: value }];
          });
          return atMostSince(hours, input.most, end.getTime()) ?? [];
        })
        .sort()[0];
      return since === undefined ? {} : { atMostSince: since };
    },

    async readLogs(input): Promise<readonly ManagedCloudLogLine[]> {
      const creds = readCredentials(deps.env);
      const limit = Math.max(1, Math.min(input.limit ?? 100, 1000));
      const beside = namesBeside(input.beside);
      const resourceFilter =
        input.computeKind === "compute-engine"
          ? serverLogs(SERVER_LOG, input.logGroup)
          : cloudRunLogs(input.logGroup, beside);
      const parts = [
        resourceFilter,
        ...(input.since ? [`timestamp>=${JSON.stringify(input.since.toISOString())}`] : []),
        ...(input.filterPattern ? [input.filterPattern] : []),
      ];
      const res = await gcpFetch("POST", "https://logging.googleapis.com/v2/entries:list", {
        resourceNames: [`projects/${creds.projectId}`],
        filter: parts.join(" AND "),
        orderBy: "timestamp desc",
        pageSize: limit,
      });
      if (res.status < 200 || res.status >= 300) {
        throw new GcpProviderError(
          "COMMAND_FAILED",
          deps.redactor.redact(
            `Cloud Logging query failed (HTTP ${res.status}): ${answered(res.text)}${authExpiryHint(res.status)}`,
          ),
        );
      }
      const entries = isObject(res.json) && Array.isArray(res.json.entries) ? res.json.entries : [];
      return entries.filter(isObject).map((entry) => {
        const textPayload =
          typeof entry.textPayload === "string"
            ? entry.textPayload
            : isObject(entry.jsonPayload)
              ? JSON.stringify(entry.jsonPayload)
              : "";
        const part = isObject(entry.labels) ? entry.labels[SERVER_PART_LABEL] : undefined;
        const labels =
          isObject(entry.resource) && isObject(entry.resource.labels) ? entry.resource.labels : {};
        const own = beside.get(
          String(labels.worker_pool_name ?? labels.workerpool_name ?? labels.job_name),
        );
        return {
          timestamp: typeof entry.timestamp === "string" ? entry.timestamp : now().toISOString(),
          stream:
            own !== undefined
              ? own
              : typeof part === "string"
                ? part
                : typeof entry.logName === "string"
                  ? entry.logName
                  : input.logGroup,
          message: deps.redactor.redact(textPayload),
        };
      });
    },

    async writeSecrets(input): Promise<{ readonly written: readonly string[] }> {
      const sanitizedToRaw = new Map<string, string>();
      const prepared: Array<{ secretId: string; value: string }> = [];
      for (const secret of input.secrets) {
        const secretId = secret.name.replace(/[^a-zA-Z0-9_-]/g, "_");
        const existing = sanitizedToRaw.get(secretId);
        if (existing !== undefined && existing !== secret.name) {
          throw new GcpProviderError(
            "INVALID_INPUT",
            `GCP Secret Manager name collision: "${existing}" and "${secret.name}" both map to "${secretId}".`,
          );
        }
        sanitizedToRaw.set(secretId, secret.name);
        prepared.push({ secretId, value: secret.value });
      }

      const written: string[] = [];
      try {
        for (const item of prepared) {
          const url = `${secretUrl(item.secretId)}:addVersion`;
          const res = await gcpFetch("POST", url, {
            payload: { data: Buffer.from(item.value, "utf8").toString("base64") },
          });
          if (res.status < 200 || res.status >= 300) {
            throw new GcpProviderError(
              "COMMAND_FAILED",
              deps.redactor.redact(
                `Failed to add Secret Manager version for "${item.secretId}" (HTTP ${res.status}): ${answered(res.text)}${authExpiryHint(res.status)}`,
              ),
            );
          }
          written.push(item.secretId);
        }
      } catch (error) {
        const own =
          error instanceof GcpProviderError
            ? error
            : new GcpProviderError(
                "COMMAND_FAILED",
                `Secret Manager didn't answer: ${answered(String(error))}`,
              );
        // What was written before it goes with the error.
        throw Object.assign(own, { written });
      }
      return { written };
    },

    readSecret: ({ name }) => secretValue(name, "secret"),

    async storedSecrets({ appName, environment, names }): Promise<readonly string[]> {
      const stored: string[] = [];
      for (const name of names) {
        if (await hasValue(gcpSecretId(appName, environment, name))) stored.push(name);
      }
      return stored;
    },

    async runningVariables(input) {
      const { appName, environment, settings, former } = input;
      const variables = await serviceVariables(input);
      if (variables === undefined) return undefined;
      // Then those that only one of its workers has.
      for (const worker of input.workers ?? []) {
        const url = runUrl(input, "workerPools", gcpWorkerPoolName(input, worker));
        for (const one of (await serviceVariables(input, url, "run.workerpools.get")) ?? []) {
          if (!DEPLOYS_OWN.includes(one.name) && !variables.some(({ name }) => name === one.name)) {
            variables.push(one);
          }
        }
      }
      const found: ManagedRunningVariable[] = [];
      for (const { name, value, secret } of variables) {
        const id = gcpSecretId(appName, environment, name);
        if (secret === id) continue;
        if (Object.hasOwn(settings, name)) {
          if (value !== settings[name]) found.push({ name, state: "differs" });
        } else if (value !== undefined && former[name]?.includes(value)) {
          found.push({ name, state: "former" });
        } else if (!(await hasValue(id))) {
          found.push({ name, state: "only-there" });
        } else {
          if (value !== undefined) deps.redactor.addLiteral(value, name);
          const there = secret === undefined ? value : await secretValue(secret, name);
          const same = there === (await secretValue(id, name));
          found.push({ name, state: same ? "stored" : "differs" });
        }
      }
      return found;
    },

    async earlierSecrets(input) {
      const found: { name: string; value: string }[] = [];
      for (const { name, value: own, secret: id } of (await serviceVariables(input)) ?? []) {
        if (!input.names.includes(name)) continue;
        if (own !== undefined) deps.redactor.addLiteral(own, name);
        if (id === gcpSecretId(input.appName, input.environment, name)) continue;
        const value = id === undefined ? own : await secretValue(id, name);
        if (value !== undefined) found.push({ name, value });
      }
      return found;
    },

    async setDatabasePassword(input): Promise<void> {
      deps.redactor.addLiteral(input.password, "database-password");
      const base = `https://sqladmin.googleapis.com/v1/projects/{projectId}`;
      const users = `${base}/instances/${encodeURIComponent(input.instance)}/users`;
      const listed = await gcpFetch("GET", users);
      if (!succeeded(listed)) {
        throw refused(`Cloud SQL didn't list the users of ${input.instance}`, listed);
      }
      const items =
        isObject(listed.json) && Array.isArray(listed.json.items) ? listed.json.items : [];
      const user = items.filter(isObject).find(({ name }) => name === input.user);
      const body = { name: input.user, password: input.password };
      const change = () => {
        if (user === undefined) return gcpFetch("POST", users, body);
        const query = new URLSearchParams({ name: input.user });
        // MySQL's users have a host each; PostgreSQL's have none.
        if (typeof user.host === "string" && user.host !== "") query.set("host", user.host);
        return gcpFetch("PUT", `${users}?${query}`, body);
      };
      const late = () =>
        new GcpProviderError(
          "PROVIDER_ERROR",
          `Cloud SQL didn't finish the change of ${input.instance} in time.`,
        );
      let res = await change();
      // 409: the instance is busy with another change.
      for (let attempt = 0; res.status === 409; attempt++) {
        if (attempt >= maxPolls) throw late();
        await sleep(USER_POLL_INTERVAL_MS);
        res = await change();
      }
      if (!succeeded(res)) throw refused(`Cloud SQL didn't set the password of ${input.user}`, res);
      const operation = isObject(res.json) ? String(res.json.name ?? "") : "";
      for (let attempt = 0; attempt < maxPolls; attempt++) {
        const poll = await gcpFetch("GET", `${base}/operations/${encodeURIComponent(operation)}`);
        if (!succeeded(poll)) {
          throw refused(`Cloud SQL didn't say whether it set the password of ${input.user}`, poll);
        }
        if (isObject(poll.json) && poll.json.status === "DONE") {
          if (poll.json.error === undefined) return;
          throw refused(`Cloud SQL didn't set the password of ${input.user}`, {
            status: poll.status,
            text: JSON.stringify(poll.json.error),
          });
        }
        await sleep(USER_POLL_INTERVAL_MS);
      }
      throw late();
    },

    runDataTask: (input) =>
      runGcpDataTask({ fetch: gcpFetch, refused, secretUrl, deps, sleep }, input),

    stopApp: (input) => stopGcpApp({ fetch: gcpFetch, refused, sleep }, input),
    startApp: (input) => startGcpApp({ fetch: gcpFetch, refused, sleep }, input),
    appParts: (input) => gcpAppParts({ fetch: gcpFetch, refused, sleep }, input),

    startDumpUpload: (input) => startGcpDumpUpload({ fetch: gcpFetch, refused, deps }, input),
    openDump: (input) => {
      const { accessToken } = readCredentials(deps.env);
      return openGcpDump({ fetch: deps.fetch, refused, deps, accessToken }, input);
    },
    deleteDump: (input) => deleteGcpDump({ fetch: gcpFetch, refused, deps }, input),

    fileStore: ({ files }) => gcpFileStore({ fetch: gcpFetch, refused, deps, sleep }, files),

    fileKeys: ({ appName, environment, account, idVariable }) =>
      gcpFileKeys(
        { fetch: gcpFetch, refused, deps, sleep },
        {
          account,
          secret: secretUrl(gcpSecretId(appName, environment, idVariable)),
          now,
          // The key's public half, which the approval and the audit log name.
          stored: () =>
            secretValue(gcpSecretId(appName, environment, idVariable), idVariable, false),
        },
      ),

    bucket: async ({ target, name, ...input }) =>
      readGcpBucket(
        { fetch: gcpFetch, refused, deps, sleep, now },
        {
          ...input,
          name:
            name ??
            gcpBucketName(
              target as GcpTarget,
              readCredentials(deps.env).projectId,
              input.region,
              input,
            ),
        },
      ),

    emptyBucket: (input) => emptyGcpBucket({ fetch: gcpFetch, refused, deps, sleep }, input),

    fileRules: (input) => gcpFileRules({ fetch: gcpFetch, refused, deps, sleep }, input),
    ...gcpDatabaseCopies({ fetch: gcpFetch, refused, deps, sleep }),

    async listSnapshots(input): Promise<readonly ManagedCloudSnapshotEntry[]> {
      const items: unknown[] = [];
      let token: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await gcpFetch(
          "GET",
          `https://sqladmin.googleapis.com/v1/projects/{projectId}/instances/${encodeURIComponent(input.identifierPrefix)}/backupRuns${token === undefined ? "" : `?pageToken=${encodeURIComponent(token)}`}`,
        );
        if (res.status < 200 || res.status >= 300) {
          throw new GcpProviderError(
            "COMMAND_FAILED",
            deps.redactor.redact(
              `Failed to list Cloud SQL backup runs (HTTP ${res.status}): ${answered(res.text)}${authExpiryHint(res.status)}`,
            ),
          );
        }
        const body = isObject(res.json) ? res.json : {};
        items.push(...(Array.isArray(body.items) ? body.items : []));
        token =
          typeof body.nextPageToken === "string" && body.nextPageToken !== ""
            ? body.nextPageToken
            : undefined;
        if (token === undefined) break;
      }
      if (token !== undefined) {
        deps.warn?.(
          `Google Cloud has more backups of ${input.identifierPrefix} than the first ${MAX_PAGES} pages, where OpsCrew stops, so some may be missing. The instance's Backups page in the Google Cloud console shows them all.`,
        );
      }
      const dbService = input.service ?? "cloud-sql-postgres";
      const engine = dbService.includes("mysql") ? "mysql" : "postgres";
      const snapshots: ManagedCloudSnapshotEntry[] = items.filter(isObject).map((item) => ({
        id: String(item.id ?? "unknown"),
        ...(typeof item.description === "string" && item.description !== ""
          ? { name: item.description }
          : {}),
        service: dbService,
        engine,
        createdAt:
          // The window of a daily one opens up to four hours before it is taken.
          [item.startTime, item.windowStartTime, item.enqueuedTime].find(
            (time): time is string => typeof time === "string",
          ) ?? now().toISOString(),
        status: typeof item.status === "string" ? item.status : "SUCCESSFUL",
        ...(item.type === "AUTOMATED" ? { automatic: true } : {}),
      }));
      return snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },

    async takeSnapshot(input): Promise<ManagedCloudSnapshotEntry> {
      const res = await gcpFetch(
        "POST",
        `https://sqladmin.googleapis.com/v1/projects/{projectId}/instances/${encodeURIComponent(input.instanceId)}/backupRuns`,
        { description: input.snapshotId },
      );
      if (res.status < 200 || res.status >= 300) {
        throw new GcpProviderError(
          "COMMAND_FAILED",
          deps.redactor.redact(
            `Failed to trigger Cloud SQL backup "${input.snapshotId}" (HTTP ${res.status}): ${answered(res.text)}${authExpiryHint(res.status)}`,
          ),
        );
      }
      const run = isObject(res.json) ? res.json.backupContext : undefined;
      return {
        // The backup's own id, which the list shows; ours is its description.
        id: isObject(run) && run.backupId !== undefined ? String(run.backupId) : input.snapshotId,
        name: input.snapshotId,
        service: input.service,
        engine: input.service.includes("mysql") ? "mysql" : "postgres",
        createdAt: now().toISOString(),
        status: "ENQUEUED",
      };
    },
  };
}
