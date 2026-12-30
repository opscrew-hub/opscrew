/**
 * Lightweight, zero-SDK-bloat injectable AWS SigV4 HTTP connector (Feature 034, T3407, ADR 0040).
 *
 * Zero runtime workspace dependencies (ADR 0040 D3: type-only `@opscrew/contracts`). Supports real
 * AWS endpoints AND local `floci` (`AWS_ENDPOINT_URL=http://localhost:4566`), registers every
 * credential read with core's `ProviderRedactor`, and injects `fetch`, `now`, and `sleep` so unit
 * tests never touch the network.
 */
import {
  createECDH,
  createHash,
  createHmac,
  createPrivateKey,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import type {
  ManagedCloudConnector,
  ManagedCloudConnectorDeps,
  ManagedCloudEmailSmtpKey,
  ManagedCloudEmailSmtpKeys,
  ManagedCloudEmailStatus,
  ManagedCloudLogLine,
  ManagedCloudScalingSummary,
  ManagedCloudSecretWrite,
  ManagedCloudSnapshotEntry,
  ManagedCloudStatusSummary,
  ManagedRunningApp,
  ManagedRunningVariable,
} from "@opscrew/contracts";
import {
  type AwsTarget,
  isAwsAuroraDatabaseService,
  isAwsEc2EbsDatabaseService,
  isAwsMongoDbAtlasService,
} from "@opscrew/plan-schema";
import { awsAppParts, type RestCall, startAwsApp, stopAwsApp } from "./app-stop";
import { ATLAS_SNAPSHOT_KEEPS_DAYS, isAtlasInstanceId } from "./atlas";
import { awsAtlasCopies } from "./atlas-copy";
import { isAuroraInstanceId } from "./aurora";
import { awsAuroraCopies } from "./aurora-copy";
import { awsFilesBucket, emptyAwsBucket, readAwsBucket } from "./bucket";
import { runAwsDataTask } from "./data-task";
import { awsDatabaseCopies } from "./database-copy";
import { deleteAwsDump, openAwsDump, startAwsDumpUpload } from "./dump-upload";
import { isEc2DbInstanceId } from "./ec2-db";
import {
  deleteEc2DbCopy,
  deleteEc2DbSnapshot,
  type Ec2DbTools,
  isEc2DbTask,
  listEc2DbCopies,
  listEc2DbSnapshots,
  makeEc2DbCopy,
  prepareEc2DbDestroy,
  readEc2DbFacts,
  runEc2DbDataTask,
  setEc2DbPassword,
  takeEc2DbSnapshot,
} from "./ec2-db-copy";
import { AWS_JOB_FAMILY } from "./ecs-task";
import { awsNamesBucket } from "./file-access";
import { awsFileRules, awsFileStore, type Tools } from "./file-store";
import { deriveSesSmtpPassword } from "./ses-smtp";

/** Standalone user-facing error matching OpsCrew's `{ code, message, hint }` contract without importing `@opscrew/core`. */
export class AwsProviderError extends Error {
  readonly code: string;
  readonly hint?: string;
  readonly status?: number;

  constructor(code: string, message: string, options?: { hint?: string; status?: number }) {
    super(message);
    this.name = "AwsProviderError";
    this.code = code;
    if (options?.hint !== undefined) this.hint = options.hint;
    if (options?.status !== undefined) this.status = options.status;
  }
}

export interface AwsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

/** RFC 3986 URI encoding required by AWS SigV4 (also encodes `!`, `'`, `(`, `)`, `*`). */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The signature of `text` with the key of Signature Version 4 for a day, a region and a service. */
function signatureV4(
  input: { credentials: AwsCredentials; region: string; service: string },
  dateStamp: string,
  text: string,
): string {
  const kDate = hmac(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, input.service);
  return hmac(hmac(kService, "aws4_request"), text).toString("hex");
}

/**
 * An address that does one request without a sign-in until `seconds` have passed: Signature Version
 * 4 in the query, over the host alone.
 */
export function presignAwsV4Url(input: {
  readonly method: "GET" | "PUT";
  /** Its path is already encoded. */
  readonly url: string;
  readonly service: string;
  readonly region: string;
  readonly credentials: AwsCredentials;
  readonly now: Date;
  readonly seconds: number;
}): string {
  const parsed = new URL(input.url);
  const { amzDate, dateStamp } = formatAmzDate(input.now);
  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const query = Object.entries({
    ...Object.fromEntries(parsed.searchParams),
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${input.credentials.accessKeyId}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(input.seconds),
    ...(input.credentials.sessionToken === undefined
      ? {}
      : { "X-Amz-Security-Token": input.credentials.sessionToken }),
    "X-Amz-SignedHeaders": "host",
  })
    .map(([name, value]) => `${encodeRfc3986(name)}=${encodeRfc3986(value)}`)
    // By code point, as AWS sorts them.
    .sort((x, y) => (x < y ? -1 : 1))
    .join("&");
  const request = [
    input.method,
    parsed.pathname,
    query,
    `host:${parsed.host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const text = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(request)].join("\n");
  return `${parsed.origin}${parsed.pathname}?${query}&X-Amz-Signature=${signatureV4(input, dateStamp, text)}`;
}

/** Signs an AWS HTTP request with Signature Version 4 (AWS4-HMAC-SHA256). */
export function signAwsV4Request(input: {
  readonly method: "GET" | "HEAD" | "POST" | "PUT" | "DELETE";
  readonly url: string;
  readonly service: string;
  readonly region: string;
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly credentials: AwsCredentials;
  readonly now: Date;
}): Record<string, string> {
  const parsed = new URL(input.url);
  const { amzDate, dateStamp } = formatAmzDate(input.now);
  const payloadHash = sha256Hex(input.body);

  const lowerHeaders: Record<string, string> = {
    host: parsed.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (input.credentials.sessionToken !== undefined) {
    lowerHeaders["x-amz-security-token"] = input.credentials.sessionToken;
  }
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    lowerHeaders[k.toLowerCase()] = v.trim();
  }

  const sortedKeys = Object.keys(lowerHeaders).sort();
  const canonicalHeaders = `${sortedKeys.map((k) => `${k}:${lowerHeaders[k]}`).join("\n")}\n`;
  const signedHeaders = sortedKeys.join(";");
  const canonicalQuery = [...parsed.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");
  const canonicalPath =
    parsed.pathname
      .split("/")
      .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
      .join("/") || "/";

  const canonicalRequest = [
    input.method,
    canonicalPath,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signature = signatureV4(input, dateStamp, stringToSign);

  return {
    ...lowerHeaders,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** A variable of the running app: its value on the compute itself, or where it is read from. */
interface RunningVariable {
  readonly name: string;
  readonly value?: string;
  readonly from?: string;
}

/** What a variable that the web process and the workers have says: the first of these any has. */
const STATES = ["only-there", "differs", "stored", "former"] as const;

/** One call to an AWS JSON API. */
interface JsonApiCall {
  readonly service: string;
  readonly region: string;
  readonly target: string;
  readonly payload: Record<string, unknown>;
}

/** The error type of an AWS JSON API error body (`__type`, maybe with a namespace before `#`). */
function awsErrorType(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    const type = isPlainObject(parsed) ? parsed.__type : undefined;
    return typeof type === "string" ? type : undefined;
  } catch {
    return undefined;
  }
}

/** Reads AWS credentials from `env` and immediately registers secrets with core's redactor. */
function readAwsCredentials(
  deps: Pick<ManagedCloudConnectorDeps, "env" | "redactor">,
): AwsCredentials {
  const accessKeyId = deps.env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = deps.env.AWS_SECRET_ACCESS_KEY?.trim();
  const sessionToken = deps.env.AWS_SESSION_TOKEN?.trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new AwsProviderError(
      "CREDENTIALS_MISSING",
      "AWS credentials are not set (expected AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY).",
      {
        hint: 'Export short-lived credentials in your terminal (e.g., `eval "$(aws configure export-credentials --format env)"` after `aws sso login`), then try again.',
      },
    );
  }
  deps.redactor.addLiteral(accessKeyId, "AWS_ACCESS_KEY_ID");
  deps.redactor.addLiteral(secretAccessKey, "AWS_SECRET_ACCESS_KEY");
  if (sessionToken) deps.redactor.addLiteral(sessionToken, "AWS_SESSION_TOKEN");
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
  };
}

function endpointFor(deps: ManagedCloudConnectorDeps, service: string, region: string): string {
  const custom = deps.env.AWS_ENDPOINT_URL?.trim();
  if (custom) return custom.replace(/\/+$/, "");
  if (service === "sts") return `https://sts.${region}.amazonaws.com`;
  // IAM and Route 53 are global: one endpoint, signed for us-east-1.
  if (service === "iam") return "https://iam.amazonaws.com";
  if (service === "route53") return "https://route53.amazonaws.com";
  // SESv2 REST API host is `email.<region>.amazonaws.com`, signed under service `ses`.
  if (service === "ses") return `https://email.${region}.amazonaws.com`;
  // ECR's API host (its signing name stays `ecr`).
  if (service === "ecr") return `https://api.ecr.${region}.amazonaws.com`;
  return `https://${service}.${region}.amazonaws.com`;
}

export function xmlTag(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(xml);
  return match?.[1];
}

export function xmlBlocks(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g");
  for (const match of xml.matchAll(re)) {
    if (match[1] !== undefined) out.push(match[1]);
  }
  return out;
}

/** How far back the log lines are looked for without a start: the default retention. */
const LOG_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
/** The most pages one read of the log lines, or of the backups, asks for. */
const MAX_PAGES = 20;
/** How often RDS is asked whether it has a new password: for ten minutes at most. */
const PASSWORD_POLL_MS = 5_000;
/** How long an address of a dump works: a large one over a slow line needs hours. */
const DUMP_SECONDS = 6 * 60 * 60;
/** The most services one `DescribeServices` takes. */
const SERVICES_AT_ONCE = 10;

/** What AWS answered, for an error: redacted whole, then cut, so no part of a secret is left. */
function answered(deps: Pick<ManagedCloudConnectorDeps, "redactor">, text: string): string {
  return deps.redactor.redact(text).slice(0, 200);
}

/** The way out when AWS refused `action` for want of a permission; none for another error. */
function permissionHint(text: string, action: string): { hint: string } | undefined {
  const named = /not authorized to perform: ([\w-]+:\w+)/.exec(text)?.[1];
  if (named === undefined && !/AccessDenied/.test(text)) return undefined;
  return {
    hint: `The credentials in this terminal may not call ${named ?? action}. Add that permission in AWS's IAM console to the IAM user or role they belong to, then run the command again.`,
  };
}

/** The error of a write that stopped halfway, with what was written before it. */
function stoppedAt(
  deps: Pick<ManagedCloudConnectorDeps, "redactor">,
  error: unknown,
  written: readonly string[],
): Error {
  const own =
    error instanceof AwsProviderError
      ? error
      : new AwsProviderError(
          "PROVIDER_ERROR",
          `AWS didn't answer: ${answered(deps, String(error))}`,
        );
  return Object.assign(own, { written });
}

/** Creates an injectable typed AWS connector implementing {@link ManagedCloudConnector}. */
export function createAwsConnector(deps: ManagedCloudConnectorDeps): ManagedCloudConnector & {
  getCloudFrontKvsKey(input: {
    readonly kvsArn: string;
    readonly key: string;
  }): Promise<{ readonly value: string; readonly etag: string } | undefined>;
  putCloudFrontKvsKey(input: {
    readonly kvsArn: string;
    readonly key: string;
    readonly value: string;
  }): Promise<{ etag: string }>;
} {
  const now = () => deps.now?.() ?? new Date();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  /** The secret address of one object in S3, for one `method` alone. */
  const address = (method: "PUT" | "GET", region: string) => (path: string) =>
    presignAwsV4Url({
      method,
      url: `${endpointFor(deps, "s3", region)}${path}`,
      service: "s3",
      region,
      credentials: readAwsCredentials(deps),
      now: now(),
      seconds: DUMP_SECONDS,
    });
  const dumpAddress = (method: "PUT" | "GET", region: string) => (path: string) => {
    const url = address(method, region)(path);
    deps.redactor.addLiteral(url, "upload-address");
    return url;
  };
  /** What the calls to the app's file bucket need. */
  const s3Tools = (region: string): Tools => ({
    async send({ method, path, headers, body }) {
      const url = `${endpointFor(deps, "s3", region)}${path}`;
      const signed = signAwsV4Request({
        method,
        url,
        service: "s3",
        region,
        body,
        headers,
        credentials: readAwsCredentials(deps),
        now: now(),
      });
      const res = await deps.fetch(url, {
        method,
        headers: signed,
        ...(body === "" ? {} : { body }),
      });
      return { status: res.status, headers: res.headers, text: await res.text() };
    },
    permissionHint,
    deps,
    sleep,
  });
  const passwordPolls = deps.maxPollAttempts ?? 120;
  const defaultRegion = deps.env.AWS_REGION?.trim() || "us-east-1";

  /**
   * Calls an AWS JSON API. With `missing` (an AWS error type, such as
   * `ResourceNotFoundException`), that error answers `undefined` instead of failing.
   */
  async function callJsonApi(
    input: JsonApiCall & { missing: string },
  ): Promise<Record<string, unknown> | undefined>;
  async function callJsonApi(input: JsonApiCall): Promise<Record<string, unknown>>;
  async function callJsonApi(
    input: JsonApiCall & { missing?: string },
  ): Promise<Record<string, unknown> | undefined> {
    const credentials = readAwsCredentials(deps);
    const url = `${endpointFor(deps, input.service, input.region)}/`;
    const body = JSON.stringify(input.payload);
    const headers = signAwsV4Request({
      method: "POST",
      url,
      service: input.service,
      region: input.region,
      body,
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": input.target,
      },
      credentials,
      now: now(),
    });
    const res = await deps.fetch(url, { method: "POST", headers, body });
    const text = await res.text();
    if (!res.ok) {
      if (input.missing !== undefined && awsErrorType(text)?.endsWith(input.missing) === true) {
        return undefined;
      }
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `AWS ${input.service} (${input.target}) returned HTTP ${res.status}: ${answered(deps, text)}`,
        permissionHint(text, `${input.service}:${input.target.split(".").at(-1)}`),
      );
    }
    if (text.trim() === "") return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `AWS ${input.service} (${input.target}) returned non-JSON response.`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `AWS ${input.service} (${input.target}) returned unexpected non-object JSON.`,
      );
    }
    return parsed;
  }

  async function callQueryApi(input: {
    service: string;
    region: string;
    params: Record<string, string>;
  }): Promise<string> {
    const credentials = readAwsCredentials(deps);
    const url = `${endpointFor(deps, input.service, input.region)}/`;
    const body = new URLSearchParams(input.params).toString();
    const headers = signAwsV4Request({
      method: "POST",
      url,
      service: input.service,
      region: input.region,
      body,
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      credentials,
      now: now(),
    });
    const res = await deps.fetch(url, { method: "POST", headers, body });
    const text = await res.text();
    if (!res.ok) {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `AWS ${input.service} (${input.params.Action ?? "query"}) returned HTTP ${res.status}: ${answered(deps, text)}`,
        permissionHint(text, `${input.service}:${input.params.Action ?? "query"}`),
      );
    }
    return text;
  }

  /** Calls a REST API of AWS's; `undefined` when AWS doesn't have what it is about. */
  async function callRest(input: RestCall): Promise<Record<string, unknown> | undefined> {
    const { service, action, region, method = "GET" } = input;
    const url = `${endpointFor(deps, service, region)}${input.path}`;
    const body = input.payload === undefined ? "" : JSON.stringify(input.payload);
    const headers = signAwsV4Request({
      method,
      url,
      service,
      region,
      body,
      ...(body === "" ? {} : { headers: { "content-type": "application/json" } }),
      credentials: readAwsCredentials(deps),
      now: now(),
    });
    const res = await deps.fetch(url, { method, headers, ...(body === "" ? {} : { body }) });
    if (res.status === 404) return undefined;
    const text = await res.text();
    if (!res.ok) {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `AWS ${service} (${action}) returned HTTP ${res.status}: ${answered(deps, text)}`,
        permissionHint(text, `${service}:${action}`),
      );
    }
    if (method === "DELETE") return {};
    // Never the answer itself: a function's has its variables.
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (isPlainObject(parsed)) return parsed;
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `AWS ${service} (${action}) returned an answer OpsCrew can't read.`,
    );
  }

  /** The function's settings from Lambda's REST API; `undefined` without the function. */
  const lambdaConfiguration = (region: string, name: string) =>
    callRest({
      service: "lambda",
      action: "GetFunctionConfiguration",
      region,
      path: `/2015-03-31/functions/${name}/configuration`,
    });

  /** The last run of a job of ECS's, which keeps one for about an hour after its end. */
  async function lastRun(
    region: string,
    app: string,
    name: string,
  ): Promise<{ status: string; started?: string; why?: string } | undefined> {
    const ecs = (action: string, payload: Record<string, unknown>) =>
      callJsonApi({
        service: "ecs",
        region,
        target: `AmazonEC2ContainerServiceV20141113.${action}`,
        payload: { cluster: app, ...payload },
      });
    const arns: string[] = [];
    for (const desiredStatus of ["RUNNING", "STOPPED"]) {
      const { taskArns } = await ecs("ListTasks", {
        family: `${app}${AWS_JOB_FAMILY}${name}`,
        desiredStatus,
      });
      arns.push(
        ...(Array.isArray(taskArns) ? taskArns : []).filter((arn) => typeof arn === "string"),
      );
    }
    if (arns.length === 0) return undefined;
    // AWS describes at most 100 at once: those that run come first, and one job has few of them.
    const { tasks } = await ecs("DescribeTasks", { tasks: arns.slice(0, 100) });
    const at = (task: Record<string, unknown>) =>
      typeof task.createdAt === "number" ? task.createdAt : 0;
    const last = (Array.isArray(tasks) ? tasks : [])
      .filter(isPlainObject)
      .sort((a, b) => at(b) - at(a))[0];
    if (last === undefined) return undefined;
    const own = (Array.isArray(last.containers) ? last.containers : [])
      .filter(isPlainObject)
      .find((container) => container.name === name);
    const failed = last.lastStatus === "STOPPED" && own?.exitCode !== 0;
    return {
      status:
        last.lastStatus !== "STOPPED"
          ? "runs now"
          : failed
            ? "last run failed"
            : "last run succeeded",
      ...(at(last) === 0 ? {} : { started: new Date(at(last) * 1000).toISOString() }),
      ...(failed && typeof last.stoppedReason === "string" ? { why: last.stoppedReason } : {}),
    };
  }

  /** The app's scheduled jobs, each with its schedule and, on ECS, its last run. */
  async function jobStates(input: {
    readonly appName: string;
    readonly environment: string;
    readonly region: string;
    readonly computeKind: string;
    readonly jobs?: readonly string[];
  }): Promise<ManagedCloudStatusSummary["services"]> {
    const app = `opscrew-${input.appName}-${input.environment}`;
    const onEcs = input.computeKind.startsWith("ecs-");
    const service = "eventbridge-schedule";
    return Promise.all(
      (input.jobs ?? []).map(async (name) => {
        try {
          const timer = await callRest({
            service: "scheduler",
            action: "GetSchedule",
            region: input.region,
            path: `/schedules/${encodeURIComponent(name)}?groupName=${encodeURIComponent(app)}`,
          });
          if (timer === undefined) return { name, service, status: "has no schedule" };
          const run = onEcs ? await lastRun(input.region, app, name) : undefined;
          const detail = [
            ...(typeof timer.ScheduleExpression === "string"
              ? [`${timer.ScheduleExpression} UTC`]
              : []),
            ...(run?.started === undefined ? [] : [`started ${run.started}`]),
            ...(run?.why === undefined ? [] : [run.why]),
          ].join(", ");
          const status =
            timer.State === "DISABLED"
              ? "is off"
              : (run?.status ?? (onEcs ? "no run in the last hour" : "is on"));
          return { name, service, status, ...(detail === "" ? {} : { detail }) };
        } catch (error) {
          // The app's own state stands without it.
          if (!(error instanceof AwsProviderError)) throw error;
          return { name, service, status: "unknown", detail: error.message };
        }
      }),
    );
  }

  /**
   * The variables of the app's container in the task definition of each of its ECS services;
   * `undefined` without the app's own service.
   */
  async function ecsVariables(input: ManagedRunningApp): Promise<RunningVariable[] | undefined> {
    const cluster = `opscrew-${input.appName}-${input.environment}`;
    const names = [cluster, ...(input.workers ?? []).map((worker) => `${cluster}-${worker}`)];
    const definitions: string[] = [];
    let runs = false;
    for (let at = 0; at < names.length; at += SERVICES_AT_ONCE) {
      const data = await callJsonApi({
        service: "ecs",
        region: input.region,
        target: "AmazonEC2ContainerServiceV20141113.DescribeServices",
        payload: { cluster, services: names.slice(at, at + SERVICES_AT_ONCE) },
        missing: "ClusterNotFoundException",
      });
      for (const one of Array.isArray(data?.services) ? data.services : []) {
        if (!isPlainObject(one) || one.status === "INACTIVE") continue;
        // A service asked for alone needs no name to be told apart.
        if (names.length === 1 || one.serviceName === cluster) runs = true;
        if (typeof one.taskDefinition === "string") definitions.push(one.taskDefinition);
      }
    }
    if (!runs) return undefined;
    const found: RunningVariable[] = [];
    for (const taskDefinition of definitions) {
      const data = await callJsonApi({
        service: "ecs",
        region: input.region,
        target: "AmazonEC2ContainerServiceV20141113.DescribeTaskDefinition",
        payload: { taskDefinition },
      });
      const definition = isPlainObject(data.taskDefinition) ? data.taskDefinition : {};
      const [container] = Array.isArray(definition.containerDefinitions)
        ? definition.containerDefinitions
        : [];
      if (!isPlainObject(container)) continue;
      const { environment, secrets, environmentFiles } = container;
      if (Array.isArray(environmentFiles) && environmentFiles.length > 0) {
        throw new AwsProviderError(
          "PHASE_PRECONDITION",
          "The app's ECS task definition takes variables from a file in S3 (environmentFiles). OpsCrew can't read the names in it, and the next deploy would leave the file out, with every variable it sets.",
          {
            hint: "List each variable of the file that the app needs under app.env in opscrew/plan.yaml (name, secret: true, source: user), and set its value in this terminal. Then register a new revision of the task definition without the file in the ECS console, update the service to it, and run the command again.",
          },
        );
      }
      for (const one of Array.isArray(environment) ? environment : []) {
        if (isPlainObject(one) && typeof one.name === "string") {
          found.push({ name: one.name, value: String(one.value ?? "") });
        }
      }
      for (const one of Array.isArray(secrets) ? secrets : []) {
        if (isPlainObject(one) && typeof one.name === "string") {
          found.push({ name: one.name, from: String(one.valueFrom ?? "") });
        }
      }
    }
    return found;
  }

  /** The running app's variables, by the compute that runs it; `undefined` when AWS has none. */
  async function appVariables(input: ManagedRunningApp): Promise<RunningVariable[] | undefined> {
    const name = `opscrew-${input.appName}-${input.environment}`;
    const settings = (values: unknown): RunningVariable[] =>
      Object.entries(isPlainObject(values) ? values : {}).map(([key, value]) => ({
        name: key,
        value: String(value),
      }));
    if (input.computeKind === "ecs-fargate" || input.computeKind === "ecs-ec2") {
      return ecsVariables(input);
    }
    if (input.computeKind === "lightsail-containers") {
      const data = await callJsonApi({
        service: "lightsail",
        region: input.region,
        target: "Lightsail_20161128.GetContainerServices",
        payload: { serviceName: name },
        missing: "NotFoundException",
      });
      const [service] = Array.isArray(data?.containerServices) ? data.containerServices : [];
      if (!isPlainObject(service)) return undefined;
      const deployment = service.currentDeployment ?? service.nextDeployment;
      const containers = isPlainObject(deployment) ? deployment.containers : undefined;
      return Object.values(isPlainObject(containers) ? containers : {}).flatMap((container) =>
        isPlainObject(container) ? settings(container.environment) : [],
      );
    }
    if (input.computeKind === "lambda-web") {
      const configuration = await lambdaConfiguration(input.region, name);
      if (configuration === undefined) return undefined;
      const environment = configuration.Environment;
      return settings(isPlainObject(environment) ? environment.Variables : undefined).filter(
        // Where the function reads its secrets.
        ({ name: key }) => !/^OPSCREW_(?:SSM_PARAMETER_PATH|SECRETS_MANAGER_SECRET_ID)$/.test(key),
      );
    }
    return [];
  }

  /** What the app's store holds: the bundle's keys, or SSM's parameters below the app's path. */
  async function storedValues(
    input: ManagedRunningApp & { readonly bundle?: string },
  ): Promise<ReadonlyMap<string, string>> {
    const values = new Map<string, string>();
    if (input.bundle !== undefined) {
      const text = await readSecret({ region: input.region, name: input.bundle });
      let parsed: unknown;
      try {
        parsed = JSON.parse(text ?? "{}");
      } catch {
        parsed = undefined;
      }
      if (!isPlainObject(parsed)) {
        throw new AwsProviderError(
          "PROVIDER_ERROR",
          `${input.bundle} in Secrets Manager doesn't hold the app's secrets as a JSON object, so OpsCrew can't compare them with the running app's.`,
        );
      }
      for (const [name, value] of Object.entries(parsed)) values.set(name, String(value));
    } else {
      await eachParameter(input, true, (name, value) => values.set(name, value));
    }
    for (const [name, value] of values) if (value !== "") deps.redactor.addLiteral(value, name);
    return values;
  }

  /** Each parameter of the app's in SSM; its value only when `decrypted`. */
  async function eachParameter(
    input: ManagedRunningApp,
    decrypted: boolean,
    found: (name: string, value: string) => void,
  ): Promise<void> {
    const path = `/opscrew/${input.appName}/${input.environment}`;
    let token: string | undefined;
    do {
      const data = await callJsonApi({
        service: "ssm",
        region: input.region,
        target: "AmazonSSM.GetParametersByPath",
        payload: {
          Path: path,
          WithDecryption: decrypted,
          ...(token === undefined ? {} : { NextToken: token }),
        },
      });
      for (const one of Array.isArray(data.Parameters) ? data.Parameters : []) {
        if (isPlainObject(one) && typeof one.Name === "string") {
          found(one.Name.slice(path.length + 1), decrypted ? String(one.Value ?? "") : "");
        }
      }
      token =
        typeof data.NextToken === "string" && data.NextToken !== "" ? data.NextToken : undefined;
    } while (token !== undefined);
  }

  async function readSecret(input: {
    readonly region: string;
    readonly name: string;
  }): Promise<string | undefined> {
    // A secret that doesn't exist, or has no value yet, is ResourceNotFoundException.
    const data = await callJsonApi({
      service: "secretsmanager",
      region: input.region,
      target: "secretsmanager.GetSecretValue",
      payload: { SecretId: input.name },
      missing: "ResourceNotFoundException",
    });
    if (data === undefined) return undefined;
    if (typeof data.SecretString !== "string") {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `The Secrets Manager secret ${input.name} holds no text value. Set its value with opscrew provision and try again.`,
      );
    }
    deps.redactor.addLiteral(data.SecretString, input.name);
    return data.SecretString;
  }

  async function verifyCredentials(): Promise<{
    readonly ok: boolean;
    readonly accountId?: string;
    readonly principalArn?: string;
    readonly error?: string;
  }> {
    try {
      const xml = await callQueryApi({
        service: "sts",
        region: defaultRegion,
        params: { Action: "GetCallerIdentity", Version: "2011-06-15" },
      });
      const accountId = xmlTag(xml, "Account");
      const principalArn = xmlTag(xml, "Arn");
      return {
        ok: accountId !== undefined,
        ...(accountId ? { accountId } : {}),
        ...(principalArn ? { principalArn } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        error: deps.redactor.redact(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  /** The account the credentials belong to. */
  async function accountId(): Promise<string> {
    const { ok, accountId: account, error } = await verifyCredentials();
    if (ok && account !== undefined) return account;
    throw new AwsProviderError(
      "CREDENTIALS_INVALID",
      error ?? "AWS didn't say whose access this is.",
    );
  }

  const ec2DbTools: Ec2DbTools = {
    query: (service, region, params) => callQueryApi({ service, region, params }),
    callJson: (input) =>
      input.missing !== undefined
        ? callJsonApi({ ...input, missing: input.missing })
        : callJsonApi(input),
    rest: callRest,
    deps,
    sleep,
    now,
  };
  const rdsCopies = awsDatabaseCopies({
    query: (region, params) =>
      callQueryApi({ service: "rds", region, params: { ...params, Version: "2014-10-31" } }),
    deps,
    sleep,
  });
  const auroraCopies = awsAuroraCopies({
    query: (region, params) =>
      callQueryApi({ service: "rds", region, params: { ...params, Version: "2014-10-31" } }),
    deps,
    sleep,
    now,
  });
  const atlasCopies = awsAtlasCopies({ deps, sleep, now });
  const isEc2Db = (service: string | undefined, instance?: string): boolean =>
    (service !== undefined && isAwsEc2EbsDatabaseService(service)) ||
    (instance !== undefined && isEc2DbInstanceId(instance));
  const isAurora = (service: string | undefined, instance?: string): boolean =>
    (service !== undefined && isAwsAuroraDatabaseService(service)) ||
    (instance !== undefined && isAuroraInstanceId(instance));
  const isAtlas = (service: string | undefined, instance?: string): boolean =>
    (service !== undefined && isAwsMongoDbAtlasService(service)) ||
    (instance !== undefined && isAtlasInstanceId(instance));

  return {
    verifyCredentials,

    async githubOidcProviderExists(): Promise<boolean> {
      let xml: string;
      try {
        xml = await callQueryApi({
          service: "iam",
          region: "us-east-1",
          params: { Action: "ListOpenIDConnectProviders", Version: "2010-05-08" },
        });
      } catch (error) {
        const reason = deps.redactor.redact(error instanceof Error ? error.message : String(error));
        // The permission is named only when AWS refused it; another failure says to try again.
        const refused = /HTTP 403\b|AccessDenied|UnauthorizedOperation/i.test(reason);
        throw new AwsProviderError(
          "PROVIDER_ERROR",
          `OpsCrew could not read whether your AWS account already has GitHub's OIDC identity provider (${reason}). ${refused ? "Allow iam:ListOpenIDConnectProviders for the credentials OpsCrew uses, then run the command again." : "Check your connection to AWS and run the command again."}`,
        );
      }
      return xmlBlocks(xml, "Arn").some((arn) =>
        arn.trim().endsWith(":oidc-provider/token.actions.githubusercontent.com"),
      );
    },

    async readStatus(input): Promise<ManagedCloudStatusSummary> {
      const identity = await verifyCredentials();
      const serviceName = `opscrew-${input.appName}-${input.environment}`;
      if (input.computeKind === "ecs-fargate" || input.computeKind === "ecs-ec2") {
        // The web process, then each worker: a service of its own in the app's cluster.
        const workers = input.workers ?? [];
        const names = [serviceName, ...workers.map((worker) => `${serviceName}-${worker}`)];
        const found: Record<string, unknown>[] = [];
        for (let at = 0; at < names.length; at += SERVICES_AT_ONCE) {
          const data = await callJsonApi({
            service: "ecs",
            region: input.region,
            target: "AmazonEC2ContainerServiceV20141113.DescribeServices",
            payload: { cluster: serviceName, services: names.slice(at, at + SERVICES_AT_ONCE) },
          });
          found.push(...(Array.isArray(data.services) ? data.services : []).filter(isPlainObject));
        }
        const read = (name: string) => {
          // A service asked for alone needs no name to be told apart.
          const service =
            names.length === 1 ? found[0] : found.find((one) => one.serviceName === name);
          const status = typeof service?.status === "string" ? service.status : "MISSING";
          const desiredCount = typeof service?.desiredCount === "number" ? service.desiredCount : 0;
          const runningCount = typeof service?.runningCount === "number" ? service.runningCount : 0;
          const runs = status === "ACTIVE" && runningCount >= desiredCount && desiredCount > 0;
          return { runs, state: { status, desiredCount, runningCount } };
        };
        const web = read(serviceName);
        const others = workers.map((name) => ({ name, ...read(`${serviceName}-${name}`) }));
        return {
          healthy: web.runs && others.every((worker) => worker.runs),
          region: input.region,
          ...(identity.accountId ? { accountId: identity.accountId } : {}),
          compute: { kind: input.computeKind, ...web.state },
          services: [
            ...others.map(({ name, state }) => ({
              name,
              service: "ecs-worker",
              status: state.status,
              detail: `${state.runningCount}/${state.desiredCount} running`,
            })),
            // One failed run says nothing about the app: the next one starts in any case.
            ...(await jobStates(input)),
          ],
        };
      }
      return {
        healthy: identity.ok,
        region: input.region,
        ...(identity.accountId ? { accountId: identity.accountId } : {}),
        compute: { kind: input.computeKind, status: identity.ok ? "ACTIVE" : "UNREACHABLE" },
        services: await jobStates(input),
      };
    },

    async readScaling(input): Promise<ManagedCloudScalingSummary | undefined> {
      const serviceName = `opscrew-${input.appName}-${input.environment}`;
      const scaled = {
        ServiceNamespace: "ecs",
        ScalableDimension: "ecs:service:DesiredCount",
      };
      const resource = `service/${serviceName}/${serviceName}`;
      const read = (target: string, payload: Record<string, unknown>) =>
        callJsonApi({
          service: "application-autoscaling",
          region: input.region,
          target: `AnyScaleFrontendService.${target}`,
          payload,
        });
      const found = await read("DescribeScalableTargets", { ...scaled, ResourceIds: [resource] });
      const recipe = Array.isArray(found.ScalableTargets) ? found.ScalableTargets[0] : undefined;
      if (!isPlainObject(recipe)) return undefined;
      const services = await callJsonApi({
        service: "ecs",
        region: input.region,
        target: "AmazonEC2ContainerServiceV20141113.DescribeServices",
        payload: { cluster: serviceName, services: [serviceName] },
      });
      const service = Array.isArray(services.services) ? services.services[0] : undefined;
      const count = (value: unknown) => (typeof value === "number" ? value : 0);
      if (
        !isPlainObject(service) ||
        Math.min(count(service.desiredCount), count(service.runningCount)) < input.most
      ) {
        return {};
      }
      // Its changes of the last six weeks, which is as far back as AWS keeps them.
      const { ScalingActivities: all } = await read("DescribeScalingActivities", {
        ...scaled,
        ResourceId: resource,
      });
      const last = (Array.isArray(all) ? all : [])
        .filter(isPlainObject)
        .filter((a) => a.StatusCode === "Successful" && typeof a.StartTime === "number")
        .sort((a, b) => count(b.StartTime) - count(a.StartTime))[0];
      // Without a change of its own, or once something else raised the count, when is not known.
      if (last === undefined) return {};
      const set = /desired count to (\d+)/i.exec(String(last.Description ?? ""))?.[1];
      if (set === undefined || Number(set) < input.most) return {};
      return { atMostSince: new Date(count(last.EndTime ?? last.StartTime) * 1000).toISOString() };
    },

    async readLogs(input): Promise<readonly ManagedCloudLogLine[]> {
      const limit = input.limit ?? 100;
      const since = input.since?.getTime() ?? now().getTime() - LOG_LOOKBACK_MS;
      const events: Record<string, unknown>[] = [];
      let nextToken: string | undefined;
      // The newest first; a page may hold fewer than asked, or none, with more behind it.
      for (let page = 0; page < MAX_PAGES && events.length < limit; page++) {
        const data = await callJsonApi({
          service: "logs",
          region: input.region,
          target: "Logs_20140328.FilterLogEvents",
          payload: {
            logGroupName: input.logGroup,
            limit: Math.min(limit - events.length, 10_000),
            startTime: since,
            startFromHead: false,
            ...(input.filterPattern !== undefined ? { filterPattern: input.filterPattern } : {}),
            ...(nextToken !== undefined ? { nextToken } : {}),
          },
        });
        events.push(...(Array.isArray(data.events) ? data.events : []).filter(isPlainObject));
        nextToken = typeof data.nextToken === "string" ? data.nextToken : undefined;
        if (nextToken === undefined) break;
      }
      if (nextToken !== undefined && events.length < limit) {
        deps.warn?.(
          `CloudWatch Logs had more lines after the first ${MAX_PAGES} pages, where OpsCrew stops, so older ones may be missing. Read a shorter time with --since, for example --since 1h.`,
        );
      }
      return events.map((item) => ({
        timestamp:
          typeof item.timestamp === "number"
            ? new Date(item.timestamp).toISOString()
            : now().toISOString(),
        stream: typeof item.logStreamName === "string" ? item.logStreamName : "app",
        message: deps.redactor.redact(typeof item.message === "string" ? item.message : ""),
      }));
    },

    async writeSecrets(input: {
      readonly region: string;
      readonly secrets: readonly ManagedCloudSecretWrite[];
    }): Promise<{ readonly written: readonly string[] }> {
      const written: string[] = [];
      try {
        for (const secret of input.secrets) {
          deps.redactor.addLiteral(secret.value, secret.name);
          if (secret.store === "secrets-manager") {
            await callJsonApi({
              service: "secretsmanager",
              region: input.region,
              target: "secretsmanager.PutSecretValue",
              payload: { SecretId: secret.name, SecretString: secret.value },
            });
          } else {
            await callJsonApi({
              service: "ssm",
              region: input.region,
              target: "AmazonSSM.PutParameter",
              payload: {
                Name: secret.name,
                Value: secret.value,
                Type: "SecureString",
                Overwrite: true,
                ...(secret.description ? { Description: secret.description } : {}),
              },
            });
          }
          written.push(secret.name);
        }
      } catch (error) {
        throw stoppedAt(deps, error, written);
      }
      return { written };
    },

    readSecret,

    async latestImage(input: {
      readonly region: string;
      readonly repository: string;
    }): Promise<string | undefined> {
      // The newest tagged image, by when it was pushed; a missing repository has none.
      let newest: { registryId: string; digest: string; pushedAt: number } | undefined;
      let nextToken: string | undefined;
      do {
        const page = await callJsonApi({
          service: "ecr",
          region: input.region,
          target: "AmazonEC2ContainerRegistry_V20150921.DescribeImages",
          payload: {
            repositoryName: input.repository,
            filter: { tagStatus: "TAGGED" },
            maxResults: 1000,
            ...(nextToken === undefined ? {} : { nextToken }),
          },
          missing: "RepositoryNotFoundException",
        });
        if (page === undefined) return undefined;
        const details = Array.isArray(page.imageDetails) ? page.imageDetails : [];
        for (const detail of details) {
          if (!isPlainObject(detail)) continue;
          const { registryId, imageDigest, imagePushedAt } = detail;
          if (
            typeof registryId !== "string" ||
            typeof imageDigest !== "string" ||
            !/^sha256:[0-9a-f]{64}$/.test(imageDigest)
          ) {
            continue;
          }
          const pushedAt = typeof imagePushedAt === "number" ? imagePushedAt : 0;
          if (newest === undefined || pushedAt > newest.pushedAt) {
            newest = { registryId, digest: imageDigest, pushedAt };
          }
        }
        nextToken = typeof page.nextToken === "string" ? page.nextToken : undefined;
      } while (nextToken !== undefined);
      if (newest === undefined) return undefined;
      return `${newest.registryId}.dkr.ecr.${input.region}.amazonaws.com/${input.repository}@${newest.digest}`;
    },

    async listSnapshots(input): Promise<readonly ManagedCloudSnapshotEntry[]> {
      if (isEc2Db(input.service, input.identifierPrefix)) {
        return listEc2DbSnapshots(ec2DbTools, {
          region: input.region,
          instance: input.identifierPrefix,
          ...(input.service === undefined ? {} : { service: input.service }),
        });
      }
      if (isAurora(input.service, input.identifierPrefix)) {
        return auroraCopies.listSnapshots(input);
      }
      if (isAtlas(input.service, input.identifierPrefix)) {
        return atlasCopies.listSnapshots(input);
      }
      const blocks: string[] = [];
      let marker: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const xml = await callQueryApi({
          service: "rds",
          region: input.region,
          params: {
            Action: "DescribeDBSnapshots",
            Version: "2014-10-31",
            DBInstanceIdentifier: input.identifierPrefix,
            ...(marker === undefined ? {} : { Marker: marker }),
          },
        });
        blocks.push(...xmlBlocks(xml, "DBSnapshot"));
        marker = xmlTag(xml, "Marker");
        if (marker === undefined) break;
      }
      if (marker !== undefined) {
        deps.warn?.(
          `AWS has more backups of ${input.identifierPrefix} than the first ${MAX_PAGES} pages, where OpsCrew stops, so some may be missing. The RDS console on AWS shows them all.`,
        );
      }
      const entries: ManagedCloudSnapshotEntry[] = [];
      for (const block of blocks) {
        const id = xmlTag(block, "DBSnapshotIdentifier");
        if (!id) continue;
        const sizeRaw = xmlTag(block, "AllocatedStorage");
        entries.push({
          id,
          service: input.identifierPrefix,
          engine: xmlTag(block, "Engine") ?? "postgres",
          createdAt: xmlTag(block, "SnapshotCreateTime") ?? now().toISOString(),
          status: xmlTag(block, "Status") ?? "available",
          ...(xmlTag(block, "SnapshotType") === "automated" ? { automatic: true } : {}),
          ...(sizeRaw && /^\d+$/.test(sizeRaw) ? { sizeGb: Number(sizeRaw) } : {}),
        });
      }
      // Sort newest snapshot first.
      return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },

    async runningVariables(input) {
      const { settings, former } = input;
      const place = `opscrew/${input.appName}/${input.environment}/`;
      const set = (await appVariables(input))?.filter(
        ({ name, value, from }) =>
          value !== "" &&
          from?.includes(place) !== true &&
          (value === undefined || settings[name] !== value),
      );
      if (set === undefined) return undefined;
      const known = ({ name, value }: RunningVariable) => {
        if (Object.hasOwn(settings, name)) return "differs";
        return value !== undefined && former[name]?.includes(value) ? "former" : undefined;
      };
      const stored = set.every((one) => known(one) !== undefined)
        ? new Map<string, string>()
        : await storedValues(input);
      const states = new Map<string, ManagedRunningVariable["state"][]>();
      for (const one of set) {
        const kept = stored.get(one.name);
        const state =
          known(one) ??
          (kept === undefined ? "only-there" : kept === one.value ? "stored" : "differs");
        states.set(one.name, [...(states.get(one.name) ?? []), state]);
      }
      return [...states].map(([name, all]) => ({
        name,
        state: STATES.find((state) => all.includes(state)) ?? "only-there",
      }));
    },

    async earlierSecrets(input) {
      const values = new Map<string, Set<string>>();
      for (const { name, value } of (await appVariables(input)) ?? []) {
        if (value === undefined || value === "" || !input.names.includes(name)) continue;
        deps.redactor.addLiteral(value, name);
        values.set(name, (values.get(name) ?? new Set()).add(value));
      }
      // Where the web process and a worker disagree, neither value is the app's.
      return [...values].flatMap(([name, [value, other]]) =>
        value === undefined || other !== undefined ? [] : [{ name, value }],
      );
    },

    async storedValues({ region, appName, environment }) {
      const values = await storedValues({ region, appName, environment });
      return [...values].map(([name, value]) => ({ name, value }));
    },

    async storedSecrets(input): Promise<readonly string[]> {
      // Names only: SSM's values stay encrypted. OpsCrew reads the bundle's keys itself.
      const stored = new Set<string>();
      await eachParameter(input, false, (name) => stored.add(name));
      return input.names.filter((name) => stored.has(name));
    },

    async setDatabasePassword(input): Promise<void> {
      if (isEc2DbInstanceId(input.instance)) {
        return setEc2DbPassword(ec2DbTools, input);
      }
      if (isAuroraInstanceId(input.instance)) {
        return auroraCopies.setDatabasePassword(input);
      }
      if (isAtlasInstanceId(input.instance)) {
        return atlasCopies.setDatabasePassword(input);
      }
      deps.redactor.addLiteral(input.password, "database-password");
      const read = async () => {
        const xml = await callQueryApi({
          service: "rds",
          region: input.region,
          params: {
            Action: "DescribeDBInstances",
            Version: "2014-10-31",
            DBInstanceIdentifier: input.instance,
          },
        });
        const pending = xmlBlocks(xml, "PendingModifiedValues").join("");
        return {
          status: xmlTag(xml, "DBInstanceStatus") ?? "unknown",
          managed: xml.includes("<MasterUserSecret>"),
          pending: pending.includes("MasterUserPassword"),
        };
      };
      /** Waits until RDS can take a change, or has made this one. */
      const settled = async (done: (state: Awaited<ReturnType<typeof read>>) => boolean) => {
        for (let attempt = 0; attempt < passwordPolls; attempt++) {
          const state = await read();
          if (state.status === "available" && done(state)) return state;
          await sleep(PASSWORD_POLL_MS);
        }
        throw new AwsProviderError(
          "PROVIDER_ERROR",
          `RDS didn't finish the change of ${input.instance} in time.`,
        );
      };
      const { managed } = await settled(() => true);
      await callQueryApi({
        service: "rds",
        region: input.region,
        params: {
          Action: "ModifyDBInstance",
          Version: "2014-10-31",
          DBInstanceIdentifier: input.instance,
          ...(managed ? { ManageMasterUserPassword: "false" } : {}),
          MasterUserPassword: input.password,
          ApplyImmediately: "true",
        },
      });
      await settled((state) => !state.managed && !state.pending);
    },

    stopApp: (input) => stopAwsApp({ call: callJsonApi, rest: callRest, sleep }, input),
    startApp: (input) => startAwsApp({ call: callJsonApi, rest: callRest, sleep }, input),
    appParts: (input) => awsAppParts({ call: callJsonApi, rest: callRest, sleep }, input),

    runDataTask: (input) =>
      isEc2DbTask(input.task)
        ? runEc2DbDataTask(ec2DbTools, input)
        : runAwsDataTask({ call: callJsonApi, deps, sleep }, input),

    startDumpUpload: (input) =>
      startAwsDumpUpload(s3Tools(input.region), dumpAddress("PUT", input.region), input),

    openDump: async (input) => openAwsDump(dumpAddress("GET", input.region), input),

    deleteDump: (input) => deleteAwsDump(s3Tools(input.region), input),

    fileStore: ({ region, files }) => awsFileStore(s3Tools(region), files, address("GET", region)),

    async bucket({ target, name, ...input }) {
      const own = awsNamesBucket(target as AwsTarget);
      if (name === undefined && !own) return undefined;
      const account = await accountId();
      return readAwsBucket(
        { ...s3Tools(input.region), query: callQueryApi, now },
        { ...input, account, name: name ?? awsFilesBucket(account, input.region, input) },
      );
    },

    async emptyBucket({ region, name, remove }) {
      await emptyAwsBucket(s3Tools(region), { name, remove, account: await accountId() });
    },

    fileRules: ({ region, outputs }) => awsFileRules(s3Tools(region), outputs.uploads_bucket_name),

    databaseDualUsers: (input) => atlasCopies.databaseDualUsers(input),
    copyLogin: (input) =>
      isAtlasInstanceId(input.instance) ? atlasCopies.copyLogin(input) : undefined,

    deleteSnapshot: (input) =>
      isEc2Db(input.service, input.instance)
        ? deleteEc2DbSnapshot(ec2DbTools, { region: input.region, snapshotId: input.snapshotId })
        : isAurora(input.service, input.instance)
          ? auroraCopies.deleteSnapshot(input)
          : isAtlas(input.service, input.instance)
            ? atlasCopies.deleteSnapshot(input)
            : rdsCopies.deleteSnapshot(input),

    readDatabase: (input) =>
      isEc2Db(input.service, input.instance)
        ? readEc2DbFacts(ec2DbTools, input)
        : isAurora(input.service, input.instance)
          ? auroraCopies.readDatabase(input)
          : isAtlas(input.service, input.instance)
            ? atlasCopies.readDatabase(input)
            : rdsCopies.readDatabase(input),

    listDatabaseCopies: (input) =>
      isEc2Db(input.service, input.instance)
        ? listEc2DbCopies(ec2DbTools, input)
        : isAurora(input.service, input.instance)
          ? auroraCopies.listDatabaseCopies(input)
          : isAtlas(input.service, input.instance)
            ? atlasCopies.listDatabaseCopies(input)
            : rdsCopies.listDatabaseCopies(input),

    makeDatabaseCopy: (input) =>
      isEc2Db(input.service, input.instance)
        ? makeEc2DbCopy(ec2DbTools, input)
        : isAurora(input.service, input.instance)
          ? auroraCopies.makeDatabaseCopy(input)
          : isAtlas(input.service, input.instance)
            ? atlasCopies.makeDatabaseCopy(input)
            : rdsCopies.makeDatabaseCopy(input),

    deleteDatabaseCopy: (input) =>
      isEc2Db(input.service, input.instance)
        ? deleteEc2DbCopy(ec2DbTools, input)
        : isAurora(input.service, input.instance)
          ? auroraCopies.deleteDatabaseCopy(input)
          : isAtlas(input.service, input.instance)
            ? atlasCopies.deleteDatabaseCopy(input)
            : rdsCopies.deleteDatabaseCopy(input),

    prepareDatabaseDestroy: (input) =>
      isEc2Db(input.service, input.instance)
        ? prepareEc2DbDestroy(ec2DbTools, input)
        : isAurora(input.service, input.instance)
          ? auroraCopies.prepareDatabaseDestroy(input)
          : isAtlas(input.service, input.instance)
            ? atlasCopies.prepareDatabaseDestroy(input)
            : Promise.resolve({}),

    async readEmailStatus(input: {
      readonly region: string;
      readonly domain: string;
    }): Promise<ManagedCloudEmailStatus> {
      const account = await callRest({
        service: "ses",
        action: "GetAccount",
        region: input.region,
        path: "/v2/email/account",
      });
      const identity = await callRest({
        service: "ses",
        action: "GetEmailIdentity",
        region: input.region,
        path: `/v2/email/identities/${encodeURIComponent(input.domain)}`,
      });
      const quotaRaw = isPlainObject(account?.SendQuota) ? account.SendQuota : undefined;
      const sendQuota =
        quotaRaw !== undefined &&
        typeof quotaRaw.Max24HourSend === "number" &&
        typeof quotaRaw.MaxSendRate === "number"
          ? {
              max24HourSend: quotaRaw.Max24HourSend,
              maxSendRate: quotaRaw.MaxSendRate,
              sentLast24Hours:
                typeof quotaRaw.SentLast24Hours === "number" ? quotaRaw.SentLast24Hours : 0,
            }
          : undefined;
      const dkimRaw = isPlainObject(identity?.DkimAttributes) ? identity.DkimAttributes : undefined;
      const mailFromRaw = isPlainObject(identity?.MailFromAttributes)
        ? identity.MailFromAttributes
        : undefined;
      const tagsList = Array.isArray(identity?.Tags) ? identity.Tags : [];
      const tags: Record<string, string> = {};
      for (const entry of tagsList) {
        if (
          isPlainObject(entry) &&
          typeof entry.Key === "string" &&
          typeof entry.Value === "string"
        ) {
          tags[entry.Key] = entry.Value;
        }
      }
      return {
        domain: input.domain,
        productionAccess: account?.ProductionAccessEnabled === true,
        identityExists: identity !== undefined,
        verifiedForSending: identity?.VerifiedForSendingStatus === true,
        ...(typeof dkimRaw?.Status === "string" ? { dkimStatus: dkimRaw.Status } : {}),
        ...(typeof mailFromRaw?.MailFromDomain === "string"
          ? { mailFromDomain: mailFromRaw.MailFromDomain }
          : {}),
        ...(typeof mailFromRaw?.MailFromDomainStatus === "string"
          ? { mailFromStatus: mailFromRaw.MailFromDomainStatus }
          : {}),
        ...(sendQuota === undefined ? {} : { sendQuota }),
        ...(Object.keys(tags).length === 0 ? {} : { tags }),
      };
    },

    emailSmtpKeys(input: {
      readonly region: string;
      readonly userName: string;
    }): ManagedCloudEmailSmtpKeys {
      const { region, userName } = input;
      return {
        async list(): Promise<readonly ManagedCloudEmailSmtpKey[]> {
          try {
            const xml = await callQueryApi({
              service: "iam",
              region: "us-east-1",
              params: {
                Action: "ListAccessKeys",
                Version: "2010-05-08",
                UserName: userName,
              },
            });
            return xmlBlocks(xml, "member")
              .map((block): ManagedCloudEmailSmtpKey | undefined => {
                const accessKeyId = xmlTag(block, "AccessKeyId");
                if (accessKeyId === undefined) return undefined;
                const status = xmlTag(block, "Status") === "Inactive" ? "Inactive" : "Active";
                const createdAt = xmlTag(block, "CreateDate");
                return {
                  accessKeyId,
                  status,
                  ...(createdAt === undefined ? {} : { createdAt }),
                };
              })
              .filter((k): k is ManagedCloudEmailSmtpKey => k !== undefined);
          } catch (error) {
            if (error instanceof AwsProviderError && /NoSuchEntity/i.test(error.message)) {
              return [];
            }
            throw error;
          }
        },

        async create(): Promise<{ readonly accessKeyId: string; readonly smtpPassword: string }> {
          const xml = await callQueryApi({
            service: "iam",
            region: "us-east-1",
            params: {
              Action: "CreateAccessKey",
              Version: "2010-05-08",
              UserName: userName,
            },
          });
          const accessKeyId = xmlTag(xml, "AccessKeyId");
          const secretAccessKey = xmlTag(xml, "SecretAccessKey");
          if (accessKeyId === undefined || secretAccessKey === undefined) {
            throw new AwsProviderError(
              "PROVIDER_ERROR",
              `AWS IAM CreateAccessKey for ${userName} returned an incomplete key response.`,
            );
          }
          deps.redactor.addLiteral(secretAccessKey, "SES_IAM_SECRET_ACCESS_KEY");
          const smtpPassword = deriveSesSmtpPassword(secretAccessKey, region);
          deps.redactor.addLiteral(smtpPassword, "SMTP_PASS");
          return { accessKeyId, smtpPassword };
        },

        async deactivate(accessKeyId: string): Promise<void> {
          await callQueryApi({
            service: "iam",
            region: "us-east-1",
            params: {
              Action: "UpdateAccessKey",
              Version: "2010-05-08",
              UserName: userName,
              AccessKeyId: accessKeyId,
              Status: "Inactive",
            },
          });
        },

        async remove(accessKeyId: string): Promise<void> {
          try {
            await callQueryApi({
              service: "iam",
              region: "us-east-1",
              params: {
                Action: "DeleteAccessKey",
                Version: "2010-05-08",
                UserName: userName,
                AccessKeyId: accessKeyId,
              },
            });
          } catch (error) {
            if (error instanceof AwsProviderError && /NoSuchEntity/i.test(error.message)) {
              return;
            }
            throw error;
          }
        },
      };
    },

    async listEmailDnsRecords(input: {
      readonly region: string;
      readonly zoneName: string;
      readonly names: readonly string[];
    }): Promise<
      readonly {
        readonly name: string;
        readonly type: string;
        readonly values: readonly string[];
      }[]
    > {
      const normalizedZone = `${input.zoneName.trim().toLowerCase().replace(/\.+$/, "")}.`;
      const callRoute53 = async (path: string, action: string): Promise<string> => {
        const url = `${endpointFor(deps, "route53", "us-east-1")}${path}`;
        const headers = signAwsV4Request({
          method: "GET",
          url,
          service: "route53",
          region: "us-east-1",
          body: "",
          credentials: readAwsCredentials(deps),
          now: now(),
        });
        const res = await deps.fetch(url, { method: "GET", headers });
        const text = await res.text();
        if (!res.ok) {
          throw new AwsProviderError(
            "PROVIDER_ERROR",
            `AWS route53 (${action}) returned HTTP ${res.status}: ${answered(deps, text)}`,
            permissionHint(text, `route53:${action}`),
          );
        }
        return text;
      };

      const zonesXml = await callRoute53(
        `/2013-04-01/hostedzonesbyname?dnsname=${encodeURIComponent(normalizedZone)}&maxitems=10`,
        "ListHostedZonesByName",
      );
      const matchingZone = xmlBlocks(zonesXml, "HostedZone").find((block) => {
        const name = xmlTag(block, "Name")?.trim().toLowerCase();
        const isPrivate = xmlTag(block, "PrivateZone")?.trim().toLowerCase() === "true";
        return name === normalizedZone && !isPrivate;
      });
      const rawZoneId = matchingZone === undefined ? undefined : xmlTag(matchingZone, "Id");
      if (rawZoneId === undefined) return [];
      const zoneId = rawZoneId.replace(/^\/hostedzone\//, "");

      const found: {
        readonly name: string;
        readonly type: string;
        readonly values: readonly string[];
      }[] = [];
      for (const rawName of input.names) {
        const fqdn = `${rawName.trim().toLowerCase().replace(/\.+$/, "")}.`;
        const rrsetXml = await callRoute53(
          `/2013-04-01/hostedzone/${encodeURIComponent(zoneId)}/rrset?name=${encodeURIComponent(fqdn)}&maxitems=20`,
          "ListResourceRecordSets",
        );
        for (const rr of xmlBlocks(rrsetXml, "ResourceRecordSet")) {
          const rrName = xmlTag(rr, "Name")?.trim().toLowerCase();
          const rrType = xmlTag(rr, "Type")?.trim().toUpperCase();
          if (rrName !== fqdn || rrType === undefined) continue;
          const values = xmlBlocks(rr, "ResourceRecord")
            .map((entry) => xmlTag(entry, "Value")?.trim())
            .filter((v): v is string => v !== undefined && v !== "");
          found.push({
            name: rrName.replace(/\.+$/, ""),
            type: rrType,
            values,
          });
        }
      }
      return found;
    },

    snapshotKeepsDays: (service) =>
      isAwsMongoDbAtlasService(service) ? ATLAS_SNAPSHOT_KEEPS_DAYS : undefined,
    async takeSnapshot(input): Promise<ManagedCloudSnapshotEntry> {
      if (isEc2Db(input.service, input.instanceId)) {
        return takeEc2DbSnapshot(ec2DbTools, input);
      }
      if (isAurora(input.service, input.instanceId)) {
        return auroraCopies.takeSnapshot(input);
      }
      if (isAtlas(input.service, input.instanceId)) {
        return atlasCopies.takeSnapshot(input);
      }
      const xml = await callQueryApi({
        service: "rds",
        region: input.region,
        params: {
          Action: "CreateDBSnapshot",
          Version: "2014-10-31",
          DBInstanceIdentifier: input.instanceId,
          DBSnapshotIdentifier: input.snapshotId,
        },
      });
      return {
        id: xmlTag(xml, "DBSnapshotIdentifier") ?? input.snapshotId,
        service: input.service,
        engine: xmlTag(xml, "Engine") ?? "postgres",
        createdAt: xmlTag(xml, "SnapshotCreateTime") ?? now().toISOString(),
        status: xmlTag(xml, "Status") ?? "creating",
      };
    },

    async getCloudFrontKvsKey(input: {
      readonly kvsArn: string;
      readonly key: string;
    }): Promise<{ readonly value: string; readonly etag: string } | undefined> {
      return getCloudFrontKvsKey(deps, input);
    },

    async putCloudFrontKvsKey(input: {
      readonly kvsArn: string;
      readonly key: string;
      readonly value: string;
    }): Promise<{ etag: string }> {
      return putCloudFrontKvsKey(deps, input);
    },
  };
}

/** Order N of the NIST P-256 (secp256r1) elliptic curve for AWS SigV4A key derivation. */
const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/**
 * Deterministically derives the ECDSA P-256 signing key from AWS credentials using the AWS SigV4A
 * NIST SP 800-108 counter-mode KDF (`AWS4-ECDSA-P256-SHA256`).
 */
export function deriveSigV4APrivateKey(credentials: AwsCredentials): KeyObject {
  const inputKey = Buffer.from(`AWS4A${credentials.secretAccessKey}`, "utf8");
  const label = Buffer.from("AWS4-ECDSA-P256-SHA256\x00", "utf8");
  const accessKey = Buffer.from(credentials.accessKeyId, "utf8");
  const bitLen = Buffer.from([0x00, 0x00, 0x01, 0x00]); // 256 bits big-endian
  const blockNum = Buffer.from([0x00, 0x00, 0x00, 0x01]);
  for (let counter = 1; counter <= 254; counter += 1) {
    const fixedInput = Buffer.concat([blockNum, label, accessKey, Buffer.from([counter]), bitLen]);
    const tag = createHmac("sha256", inputKey).update(fixedInput).digest();
    const k0 = BigInt(`0x${tag.toString("hex")}`);
    if (k0 <= P256_ORDER - 2n) {
      const d = k0 + 1n;
      const dBuf = Buffer.from(d.toString(16).padStart(64, "0"), "hex");
      const ecdh = createECDH("prime256v1");
      ecdh.setPrivateKey(dBuf);
      const pub = ecdh.getPublicKey(); // 65 bytes: 0x04 || x(32) || y(32)
      return createPrivateKey({
        key: {
          kty: "EC",
          crv: "P-256",
          d: dBuf.toString("base64url"),
          x: pub.subarray(1, 33).toString("base64url"),
          y: pub.subarray(33, 65).toString("base64url"),
        },
        format: "jwk",
      });
    }
  }
  throw new AwsProviderError("AWS_SIGNING_ERROR", "Failed to derive SigV4A P-256 signing key.");
}

/** Builds the SigV4A canonical request and string-to-sign (double-encoding non-S3 paths per AWS spec). */
export function buildAwsV4AStringToSign(input: {
  readonly method: string;
  readonly url: string;
  readonly service: string;
  readonly regionSet?: string;
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly credentials: AwsCredentials;
  readonly now?: Date;
}): {
  readonly normalized: Record<string, string>;
  readonly signedHeaders: string;
  readonly credentialScope: string;
  readonly canonicalRequest: string;
  readonly stringToSign: string;
} {
  const now = input.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const regionSet = input.regionSet ?? "*";
  const parsed = new URL(input.url);
  const body = input.body ?? "";
  const payloadHash = sha256Hex(body);

  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.headers ?? {})) {
    normalized[key.toLowerCase()] = value.trim().replace(/\s+/g, " ");
  }
  normalized.host = parsed.host;
  normalized["x-amz-date"] = amzDate;
  normalized["x-amz-region-set"] = regionSet;
  normalized["x-amz-content-sha256"] = payloadHash;
  if (input.credentials.sessionToken) {
    normalized["x-amz-security-token"] = input.credentials.sessionToken;
  }

  const sortedHeaderKeys = Object.keys(normalized).sort();
  const canonicalHeaders = `${sortedHeaderKeys.map((k) => `${k}:${normalized[k]}`).join("\n")}\n`;
  const signedHeaders = sortedHeaderKeys.join(";");

  // Non-S3 AWS services double-encode URI path segments (`uriEscapePath: true` in AWS SDK/Smithy):
  // do NOT decode first, so `%3A`/`%2F` in an ARN path segment become `%253A`/`%252F`.
  const canonicalUri =
    parsed.pathname
      .split("/")
      .map((seg) => encodeRfc3986(seg))
      .join("/") || "/";

  const queryPairs: [string, string][] = [];
  parsed.searchParams.forEach((value, key) => {
    queryPairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
  });
  queryPairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join("&");

  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  // SigV4A credential scope omits the region: `<date>/<service>/aws4_request`.
  const credentialScope = `${dateStamp}/${input.service}/aws4_request`;
  const stringToSign = [
    "AWS4-ECDSA-P256-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  return { normalized, signedHeaders, credentialScope, canonicalRequest, stringToSign };
}

/**
 * Signs an AWS HTTP request with Signature Version 4A (`AWS4-ECDSA-P256-SHA256`), required by
 * multi-region global data-plane APIs such as CloudFront KeyValueStore.
 */
export function signAwsV4ARequest(input: {
  readonly method: string;
  readonly url: string;
  readonly service: string;
  readonly regionSet?: string;
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly credentials: AwsCredentials;
  readonly now?: Date;
}): Record<string, string> {
  const { normalized, signedHeaders, credentialScope, stringToSign } =
    buildAwsV4AStringToSign(input);

  const privateKey = deriveSigV4APrivateKey(input.credentials);
  const signature = cryptoSign("sha256", Buffer.from(stringToSign, "utf8"), {
    key: privateKey,
    dsaEncoding: "der",
  }).toString("hex");

  const out: Record<string, string> = {
    ...normalized,
    authorization: `AWS4-ECDSA-P256-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  delete out.host;
  return out;
}

/** Derives the account-scoped CloudFront KeyValueStore data-plane endpoint from its ARN. */
export function cloudFrontKvsEndpoint(
  kvsArn: string,
  env: Record<string, string | undefined>,
): string {
  const custom = env.AWS_ENDPOINT_URL?.trim().replace(/\/+$/, "");
  if (custom) return custom;
  const match = /^arn:aws[^:]*:cloudfront::(\d{12}):key-value-store\//.exec(kvsArn);
  if (!match?.[1]) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `Invalid CloudFront KeyValueStore ARN "${kvsArn}": expected arn:aws:cloudfront::<12-digit-account-id>:key-value-store/<id>.`,
    );
  }
  return `https://${match[1]}.cloudfront-kvs.global.api.aws`;
}

/**
 * Reads a single key from an Amazon CloudFront KeyValueStore using SigV4A (`GetKey`), returning
 * `undefined` when the key does not exist yet (HTTP 404). Registers any returned value with
 * `deps.redactor` immediately.
 */
export async function getCloudFrontKvsKey(
  deps: Pick<ManagedCloudConnectorDeps, "env" | "fetch" | "redactor" | "now">,
  input: {
    readonly kvsArn: string;
    readonly key: string;
  },
): Promise<{ readonly value: string; readonly etag: string } | undefined> {
  const credentials = readAwsCredentials(deps);
  const now = deps.now ? deps.now() : new Date();
  const base = cloudFrontKvsEndpoint(input.kvsArn, deps.env);
  const encodedArn = encodeRfc3986(input.kvsArn);
  const url = `${base}/key-value-stores/${encodedArn}/keys/${encodeRfc3986(input.key)}`;
  const headers = signAwsV4ARequest({
    method: "GET",
    url,
    service: "cloudfront-keyvaluestore",
    regionSet: "*",
    body: "",
    credentials,
    now,
  });
  const resp = await deps.fetch(url, { method: "GET", headers });
  if (resp.status === 404) return undefined;
  if (!resp.ok) {
    throw new AwsProviderError(
      "AWS_API_ERROR",
      `Failed to read key "${input.key}" from CloudFront KeyValueStore (HTTP ${resp.status}).`,
      { hint: "Verify IAM permissions include cloudfront-keyvaluestore:GetKey." },
    );
  }
  const data = (await resp.json()) as { Value?: unknown };
  const value = typeof data.Value === "string" ? data.Value : undefined;
  if (value === undefined) return undefined;
  deps.redactor.addLiteral(value, "cloudfront-kvs-value");
  return { value, etag: resp.headers.get("etag") ?? "" };
}

/**
 * Writes a single key-value pair to an Amazon CloudFront KeyValueStore out-of-band using SigV4A
 * (T3415): fetches the current ETag (`DescribeKeyValueStore`) and performs `PutKey` with `If-Match`.
 * Registers `value` with `deps.redactor` before any network call so it never appears in logs/errors.
 */
export async function putCloudFrontKvsKey(
  deps: Pick<ManagedCloudConnectorDeps, "env" | "fetch" | "redactor" | "now">,
  input: {
    readonly kvsArn: string;
    readonly key: string;
    readonly value: string;
  },
): Promise<{ etag: string }> {
  deps.redactor.addLiteral(input.value, "cloudfront-kvs-value");
  const credentials = readAwsCredentials(deps);
  const now = deps.now ? deps.now() : new Date();
  const base = cloudFrontKvsEndpoint(input.kvsArn, deps.env);
  const encodedArn = encodeRfc3986(input.kvsArn);
  const descUrl = `${base}/key-value-stores/${encodedArn}`;
  const descHeaders = signAwsV4ARequest({
    method: "GET",
    url: descUrl,
    service: "cloudfront-keyvaluestore",
    regionSet: "*",
    body: "",
    credentials,
    now,
  });
  const descResp = await deps.fetch(descUrl, { method: "GET", headers: descHeaders });
  if (!descResp.ok) {
    throw new AwsProviderError(
      "AWS_API_ERROR",
      `Failed to read CloudFront KeyValueStore ETag (HTTP ${descResp.status}).`,
      { hint: "Verify IAM permissions include cloudfront-keyvaluestore:DescribeKeyValueStore." },
    );
  }
  const etag = descResp.headers.get("etag") ?? "";
  if (!etag) {
    throw new AwsProviderError(
      "AWS_API_ERROR",
      "CloudFront KeyValueStore DescribeKeyValueStore returned no ETag header.",
    );
  }

  const putUrl = `${base}/key-value-stores/${encodedArn}/keys/${encodeRfc3986(input.key)}`;
  const putBody = JSON.stringify({ Value: input.value });
  const putHeaders = signAwsV4ARequest({
    method: "PUT",
    url: putUrl,
    service: "cloudfront-keyvaluestore",
    regionSet: "*",
    body: putBody,
    headers: {
      "content-type": "application/json",
      "if-match": etag,
    },
    credentials,
    now,
  });
  const putResp = await deps.fetch(putUrl, { method: "PUT", headers: putHeaders, body: putBody });
  if (!putResp.ok) {
    throw new AwsProviderError(
      "AWS_API_ERROR",
      `Failed to write key "${input.key}" to CloudFront KeyValueStore (HTTP ${putResp.status}).`,
      { hint: "Verify IAM permissions include cloudfront-keyvaluestore:PutKey." },
    );
  }
  return { etag: putResp.headers.get("etag") ?? etag };
}
