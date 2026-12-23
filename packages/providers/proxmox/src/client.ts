import type { ProviderId, ProviderRedactor } from "@opscrew/contracts";
import {
  CONNECTION_HINT,
  changedApiHint,
  durationText,
  type ErrorCode,
  errorText,
  type JsonClient,
  jsonClient,
  maybeDoneHint,
  OpsCrewError,
  pollAction,
  RATE_LIMIT_HINT,
  Redactor,
  type RequestFailure,
  requestJson,
} from "@opscrew/core";
import { z } from "zod";
import {
  assertNotInsecure,
  createHttpsProxmoxTransport,
  loadProxmoxCa,
  normalizeProxmoxEndpoint,
  PROXMOX_ENV,
  PROXMOX_TLS_GUIDE,
  type ProxmoxTlsTrust,
  type ProxmoxTransport,
  type ProxmoxTransportRequest,
  ProxmoxTransportTimeoutError,
} from "./tls";

// T7409 registers "proxmox" in generated CloudProviderId via `pnpm gen:providers`.
export const PROXMOX_PROVIDER_ID = "proxmox" as ProviderId;

/** The guide's section on creating OpsCrew's user, role and API token. */
export const PROXMOX_TOKEN_GUIDE = "docs/guide/proxmox.md#api-token";

/** Minimal privileges required on `/pool/<pool>` (plus `VM.GuestAgent.Unrestricted` for DHCP). */
export const POOL_PRIVILEGES = [
  "VM.Allocate",
  "VM.Audit",
  "VM.Config.CPU",
  "VM.Config.Memory",
  "VM.Config.Disk",
  "VM.Config.Network",
  "VM.Config.Cloudinit",
  "VM.Config.Options",
  "VM.PowerMgmt",
  "VM.Snapshot",
  "VM.Snapshot.Rollback",
  "Pool.Audit",
] as const;

export const DHCP_POOL_PRIVILEGE = "VM.GuestAgent.Unrestricted";
export const TEMPLATE_PRIVILEGES = ["VM.Clone", "VM.Audit"] as const;
export const STORAGE_PRIVILEGES = ["Datastore.AllocateSpace", "Datastore.Audit"] as const;
export const BRIDGE_PRIVILEGES = ["SDN.Use"] as const;
export const NODE_PRIVILEGES = ["Sys.Audit"] as const;

/** All privileges included in the least-privilege `OpsCrew` role (never `Sys.Modify` or `Pool.Allocate`). */
export const OPSCREW_ROLE_PRIVILEGES = [
  ...POOL_PRIVILEGES,
  DHCP_POOL_PRIVILEGE,
  "VM.Clone",
  ...STORAGE_PRIVILEGES,
  ...BRIDGE_PRIVILEGES,
  "SDN.Audit",
  ...NODE_PRIVILEGES,
] as const;

/** The guide's commands that create OpsCrew's own user, role, pool grant and token (FR-7405). */
export const PROXMOX_SETUP_COMMANDS = [
  "pveum user add opscrew@pve",
  `pveum role add OpsCrew -privs "${OPSCREW_ROLE_PRIVILEGES.join(" ")}"`,
  "pveum aclmod /pool/opscrew -user opscrew@pve -role OpsCrew",
  "pveum user token add opscrew@pve opscrew --privsep 0",
] as const;

const CONNECTOR_VERSION = "0.1.0";
const REQUEST_TIMEOUT_MS = 30_000;
const READ_SERVER_ERROR_RETRIES = 2;
const TASK_POLL_INTERVAL_MS = 2_000;
const DEFAULT_TASK_TIMEOUT_MS = 5 * 60_000;

/**
 * Proxmox VE API token syntax: `USER@REALM!TOKENID=SECRET`.
 * The secret part must be at least 8 non-whitespace characters (Proxmox generates a 36-char UUID).
 */
const PROXMOX_TOKEN_RE = /^([A-Za-z0-9._-]+)@([A-Za-z0-9._-]+)!([A-Za-z0-9._-]+)=(\S{8,})$/;

const TLS_ERROR_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "HOSTNAME_MISMATCH",
]);

/** Parsed Proxmox VE API token. Never serialize or log `raw`, `secret`, or `headerValue`. */
export interface ProxmoxApiToken {
  readonly raw: string;
  readonly user: string;
  readonly realm: string;
  readonly tokenId: string;
  readonly secret: string;
  readonly headerValue: string;
}

/** Validated Proxmox VE connection settings read from the environment. */
export interface ProxmoxCredentials {
  readonly endpoint: string;
  readonly token: ProxmoxApiToken;
  readonly ca?: string;
  readonly trust: ProxmoxTlsTrust;
}

/** Response schema for `GET /nodes/{node}/tasks/{upid}/status`. */
export const ProxmoxTaskStatusSchema = z.object({
  status: z.enum(["running", "stopped"]),
  exitstatus: z.string().optional(),
  upid: z.string().optional(),
  type: z.string().optional(),
  node: z.string().optional(),
});
export type ProxmoxTaskStatus = z.infer<typeof ProxmoxTaskStatusSchema>;

/** Registers the full token and its trailing secret portion with `redactor` immediately. */
function registerTokenSecrets(raw: string, redactor?: ProviderRedactor): void {
  if (!redactor) return;
  const trimmed = raw.trim();
  if (trimmed.length >= 6) {
    redactor.addLiteral(trimmed, "proxmox-api-token");
  }
  const eq = trimmed.indexOf("=");
  if (eq >= 0) {
    const secret = trimmed.slice(eq + 1);
    if (secret.length >= 6) {
      redactor.addLiteral(secret, "proxmox-api-token-secret");
    }
  }
}

/**
 * Parses `PROXMOX_VE_API_TOKEN` (`USER@REALM!TOKENID=SECRET`), registering both the whole token
 * and its secret with `redactor` before validation so no secret ever leaks into an error.
 */
export function parseProxmoxApiToken(raw: string, redactor?: ProviderRedactor): ProxmoxApiToken {
  registerTokenSecrets(raw, redactor);
  const trimmed = raw.trim();
  const match = PROXMOX_TOKEN_RE.exec(trimmed);
  if (!match) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `${PROXMOX_ENV.apiToken} is malformed; expected USER@REALM!TOKENID=SECRET.`,
      {
        hint: `Create a token with \`pveum user token add opscrew@pve opscrew --privsep 0\` and set ${PROXMOX_ENV.apiToken} to \`opscrew@pve!opscrew=<secret>\`.`,
      },
    );
  }
  const [, user, realm, tokenId, secret] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (user === "root" && realm === "pam") {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `${PROXMOX_ENV.apiToken} belongs to root@pam, and OpsCrew refuses a token with the whole host's rights.`,
      {
        hint: `Create OpsCrew's own user, role and token (${PROXMOX_TOKEN_GUIDE}): ${PROXMOX_SETUP_COMMANDS.map((c) => `\`${c}\``).join(", then ")}; then set ${PROXMOX_ENV.apiToken} to \`opscrew@pve!opscrew=<secret>\`.`,
      },
    );
  }
  return {
    raw: trimmed,
    user,
    realm,
    tokenId,
    secret,
    headerValue: `PVEAPIToken=${trimmed}`,
  };
}

/**
 * Reads and validates Proxmox VE credentials from `env`.
 *
 * - Registers any token value (and secret) with `redactor` immediately, before any check can throw.
 * - Throws immediately if `PROXMOX_VE_INSECURE` is enabled (other than `false`/`0`), even when
 *   called with partial credentials.
 * - Returns `{ missing }` when required variables are absent, `{ invalid }` for malformed values
 *   (other than `PROXMOX_VE_INSECURE`), or `{ credentials, missing: [] }` when valid.
 */
export function readProxmoxCredentials(
  env: Record<string, string | undefined>,
  redactor?: ProviderRedactor,
  readFile?: (path: string, encoding: "utf8") => string,
): { credentials?: ProxmoxCredentials; missing: string[]; invalid?: string } {
  const rawToken = env[PROXMOX_ENV.apiToken];
  if (rawToken !== undefined) {
    registerTokenSecrets(rawToken, redactor);
  }
  assertNotInsecure(env);

  const rawEndpoint = env[PROXMOX_ENV.endpoint];
  const missing: string[] = [];
  if (rawEndpoint === undefined || rawEndpoint.trim() === "") missing.push(PROXMOX_ENV.endpoint);
  if (rawToken === undefined || rawToken.trim() === "") missing.push(PROXMOX_ENV.apiToken);
  if (missing.length > 0) return { missing };

  try {
    const endpoint = normalizeProxmoxEndpoint(rawEndpoint as string);
    const token = parseProxmoxApiToken(rawToken as string, redactor);
    const { ca, trust } = loadProxmoxCa(env, readFile);
    return {
      credentials: { endpoint, token, ...(ca === undefined ? {} : { ca }), trust },
      missing: [],
    };
  } catch (err) {
    if (err instanceof OpsCrewError) {
      return { missing: [], invalid: errorText(err) };
    }
    throw err;
  }
}

/** Options for {@link ProxmoxClient}. */
export interface ProxmoxClientOptions {
  endpoint: string;
  token: ProxmoxApiToken;
  ca?: string;
  trust?: ProxmoxTlsTrust;
  transport?: ProxmoxTransport;
  redactor?: ProviderRedactor;
  version?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  requestTimeoutMs?: number;
  taskPollIntervalMs?: number;
  taskTimeoutMs?: number;
}

/** Parameters for one Proxmox VE API request. */
export interface ProxmoxRequestOptions<S extends z.ZodType> {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  /** API path under `/api2/json`, starting with `/` (e.g. `/version` or `/nodes/pve/qemu`). */
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: Record<string, unknown>;
  /** Zod schema validating the `data` field of Proxmox's `{ data: ... }` envelope. */
  schema: S;
  /** Short verb phrase describing what the call is doing, used in plain-English errors. */
  action: string;
  /**
   * `false`: a read's 5xx or lost connection is not repeated, for a read whose error is itself the
   * answer (a guest agent that doesn't run). Other reads are repeated.
   */
  retryServerErrors?: false;
}

/**
 * Extracts Proxmox's human-readable error message from a JSON or plain-text error response; plain
 * text is redacted, then cut, so no secret is split.
 */
function extractProxmoxErrorMessage(text: string, redact: (text: string) => string): string {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null) {
      const rec = parsed as Record<string, unknown>;
      if (typeof rec.message === "string" && rec.message.trim() !== "") {
        return rec.message.trim();
      }
      if (typeof rec.errors === "object" && rec.errors !== null) {
        const parts = Object.entries(rec.errors as Record<string, unknown>)
          .map(([k, v]) => `${k}: ${String(v)}`)
          .slice(0, 4);
        if (parts.length > 0) return parts.join("; ");
      }
    }
  } catch {
    // Plain-text error body from pveproxy.
  }
  return redact(trimmed.replace(/\s+/g, " ")).slice(0, 240);
}

/**
 * Extracts `(path, privilege)` from Proxmox's standard 403 message:
 * `Permission check failed (/pool/opscrew, VM.Allocate)`.
 */
function parsePermissionFailure(detail: string): { path?: string; privilege?: string } {
  const match = /Permission check failed\s*\(([^,)]+),\s*([^)]+)\)/i.exec(detail);
  if (match) {
    return { path: match[1]?.trim(), privilege: match[2]?.trim() };
  }
  const privMatch = /\b((?:VM|Datastore|SDN|Sys|Pool|Permissions)\.[A-Za-z.]+)\b/.exec(detail);
  if (privMatch) {
    return { privilege: privMatch[1] };
  }
  return {};
}

function isTlsError(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const code = (cause as { code?: unknown }).code;
  if (typeof code === "string" && TLS_ERROR_CODES.has(code)) return true;
  const message = (cause as { message?: unknown }).message;
  return typeof message === "string" && /certificate|tls|ssl/i.test(message);
}

/** Statuses whose answer has no body, which `Response` refuses to be given one. */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/** Core's `FetchLike` over a {@link ProxmoxTransport}, so the client reuses `requestJson`. */
function transportFetch(transport: ProxmoxTransport, timeoutMs: number) {
  return async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const answer = await transport({
      url: input.toString(),
      method: (init?.method ?? "GET") as ProxmoxTransportRequest["method"],
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
      timeoutMs,
      ...(init?.signal ? { signal: init.signal } : {}),
    });
    return new Response(NULL_BODY_STATUSES.has(answer.status) ? null : answer.text, {
      status: answer.status,
      headers: answer.headers,
    });
  };
}

/**
 * Typed client for the Proxmox VE 8.x / 9.x REST API (`/api2/json`), on core's `requestJson`.
 *
 * - Authenticates with `Authorization: PVEAPIToken=USER@REALM!TOKENID=SECRET`.
 * - Enforces verified TLS via {@link ProxmoxTransport} (never `rejectUnauthorized: false`).
 * - Validates every `{ data: ... }` payload with zod.
 * - Retries 5xx / transient failures for `GET` reads only; never retries writes.
 * - Redacts tokens and secrets from every error message and hint.
 */
export class ProxmoxClient {
  readonly endpoint: string;
  readonly trust: ProxmoxTlsTrust;
  private readonly token: ProxmoxApiToken;
  private readonly redactor: ProviderRedactor;
  private readonly userAgent: string;
  private readonly http: JsonClient;
  private readonly now: () => Date;
  private readonly taskPollIntervalMs: number;
  private readonly taskTimeoutMs: number;

  constructor(options: ProxmoxClientOptions) {
    this.token = options.token;
    this.redactor = options.redactor ?? new Redactor();
    registerTokenSecrets(this.token.raw, this.redactor);
    this.endpoint = normalizeProxmoxEndpoint(options.endpoint);
    this.trust = options.trust ?? { mode: "public-roots" };
    this.userAgent = `opscrew/${options.version ?? CONNECTOR_VERSION}`;
    const now = options.now ?? (() => new Date());
    this.now = now;
    const timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    const transport = options.transport ?? createHttpsProxmoxTransport({ ca: options.ca });
    this.http = jsonClient(
      {
        fetch: transportFetch(transport, timeoutMs),
        ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
        now: () => now().getTime(),
      },
      {
        timeoutMs,
        retry: {
          serverErrors: READ_SERVER_ERROR_RETRIES,
          serverErrorDelayMs: (attempt) => 2 ** attempt * 500,
          rateLimits: 0,
          rateLimitDelayMs: () => 0,
        },
      },
    );
    this.taskPollIntervalMs = options.taskPollIntervalMs ?? TASK_POLL_INTERVAL_MS;
    this.taskTimeoutMs = options.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
  }

  private error(
    code: ErrorCode,
    message: string,
    options?: { hint?: string | undefined; cause?: unknown },
  ): OpsCrewError {
    return new OpsCrewError(code, this.redactor.redact(message), {
      ...(options?.hint === undefined ? {} : { hint: this.redactor.redact(options.hint) }),
      ...(options?.cause === undefined ? {} : { cause: options.cause }),
    });
  }

  private mapStatusError(
    status: number,
    text: string,
    action: string,
    method: string,
  ): OpsCrewError {
    const detail = extractProxmoxErrorMessage(text, (part) => this.redactor.redact(part));
    const suffix = detail === "" ? "" : `: ${detail}`;
    if (status === 401) {
      return this.error(
        "CREDENTIALS_INVALID",
        `Proxmox VE rejected ${PROXMOX_ENV.apiToken} (HTTP 401) while trying to ${action}.`,
        {
          hint: `Check ${PROXMOX_ENV.apiToken} (USER@REALM!TOKENID=SECRET) and confirm the token exists and has not expired.`,
        },
      );
    }
    if (status === 403) {
      const { path, privilege } = parsePermissionFailure(detail);
      const privNote =
        privilege !== undefined
          ? path !== undefined
            ? ` (missing privilege ${privilege} on ${path})`
            : ` (missing privilege ${privilege})`
          : suffix;
      return this.error(
        "CREDENTIALS_INVALID",
        `Proxmox VE denied permission (HTTP 403) while trying to ${action}${privNote}.`,
        {
          hint:
            privilege !== undefined
              ? `Grant ${privilege}${path ? ` on ${path}` : ""} to the OpsCrew role (see docs/guide/proxmox.md) and try again.`
              : "Check the OpsCrew role's privileges and ACL paths in docs/guide/proxmox.md and try again.",
        },
      );
    }
    if (status === 429) {
      return this.error(
        "PROVIDER_ERROR",
        `Proxmox VE rate-limited the request (HTTP 429) while trying to ${action}${suffix}.`,
        { hint: RATE_LIMIT_HINT },
      );
    }
    return this.error(
      "PROVIDER_ERROR",
      `Proxmox VE returned HTTP ${status} while trying to ${action}${suffix}.`,
      { hint: method === "GET" ? undefined : maybeDoneHint("Proxmox VE") },
    );
  }

  /** The plain-English error for a request `requestJson` gave up on. */
  private async fail(
    failure: RequestFailure,
    action: string,
    method: string,
  ): Promise<OpsCrewError> {
    switch (failure.kind) {
      case "unreachable": {
        const { cause, idempotent } = failure;
        if (isTlsError(cause)) {
          return this.error(
            "PROVIDER_ERROR",
            `TLS verification failed when connecting to Proxmox VE to ${action}.`,
            {
              hint: `Configure a publicly trusted certificate (ACME) on your node or set ${PROXMOX_ENV.caFile} to your cluster CA PEM. See ${PROXMOX_TLS_GUIDE}.`,
              cause,
            },
          );
        }
        const timedOut = failure.timedOut || cause instanceof ProxmoxTransportTimeoutError;
        return this.error(
          "PROVIDER_ERROR",
          timedOut
            ? `Proxmox VE did not answer within ${durationText(this.http.timeoutMs)} while trying to ${action}.`
            : `Could not reach Proxmox VE at ${new URL(this.endpoint).host} while trying to ${action}.`,
          { hint: idempotent ? CONNECTION_HINT : maybeDoneHint("Proxmox VE"), cause },
        );
      }
      case "status":
        return this.mapStatusError(
          failure.response.status,
          await failure.response.text(),
          action,
          method,
        );
      case "invalid-json":
        return this.error(
          "PROVIDER_ERROR",
          `Proxmox VE returned invalid JSON while trying to ${action}.`,
          { hint: changedApiHint("Proxmox VE"), cause: failure.cause },
        );
      case "unexpected":
        return this.error(
          "PROVIDER_ERROR",
          `Proxmox VE returned an unexpected response while trying to ${action}: ${failure.issues}.`,
          { hint: changedApiHint("Proxmox VE") },
        );
    }
  }

  /** Sends one typed API request to Proxmox VE and validates its `{ data: ... }` response. */
  async request<S extends z.ZodType>(options: ProxmoxRequestOptions<S>): Promise<z.output<S>> {
    const method = options.method ?? "GET";
    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (v !== undefined) query[k] = String(v);
    }
    const path = options.path.startsWith("/") ? options.path : `/${options.path}`;
    // An empty body (Proxmox always sends an envelope) reads as `{ data: null }`.
    const envelope = z.preprocess((v) => v ?? { data: null }, z.object({ data: options.schema }));
    const http =
      options.retryServerErrors === false
        ? { ...this.http, retry: { ...this.http.retry, serverErrors: 0 } }
        : this.http;
    const answer = await requestJson(http, {
      url: `${this.endpoint}/api2/json${path}`,
      query,
      method,
      headers: { Authorization: this.token.headerValue, "User-Agent": this.userAgent },
      ...(options.body === undefined ? {} : { body: options.body }),
      schema: envelope,
      fail: (failure) => this.fail(failure, options.action, method),
    });
    return (answer as { data: z.output<S> }).data;
  }

  get<S extends z.ZodType>(
    path: string,
    schema: S,
    action: string,
    query?: Record<string, string | number | boolean | undefined>,
  ): Promise<z.output<S>> {
    return this.request({ method: "GET", path, schema, action, query });
  }

  post<S extends z.ZodType>(
    path: string,
    schema: S,
    action: string,
    body?: Record<string, unknown>,
  ): Promise<z.output<S>> {
    return this.request({ method: "POST", path, schema, action, body });
  }

  put<S extends z.ZodType>(
    path: string,
    schema: S,
    action: string,
    body?: Record<string, unknown>,
  ): Promise<z.output<S>> {
    return this.request({ method: "PUT", path, schema, action, body });
  }

  delete<S extends z.ZodType>(
    path: string,
    schema: S,
    action: string,
    query?: Record<string, string | number | boolean | undefined>,
  ): Promise<z.output<S>> {
    return this.request({ method: "DELETE", path, schema, action, query });
  }

  /**
   * Polls a Proxmox VE task UPID (`GET /nodes/{node}/tasks/{upid}/status`) until `status` is
   * `"stopped"`, throwing with Proxmox's `exitstatus` if it is not `"OK"`, or timing out under
   * the injected clock (`now` + `sleep`).
   */
  async waitForTask(
    node: string,
    upid: string,
    action: string,
    options?: { timeoutMs?: number; intervalMs?: number },
  ): Promise<ProxmoxTaskStatus> {
    const timeoutMs = options?.timeoutMs ?? this.taskTimeoutMs;
    const intervalMs = options?.intervalMs ?? this.taskPollIntervalMs;
    const path = `/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/status`;
    return pollAction({
      read: () => this.get(path, ProxmoxTaskStatusSchema, `check status of task to ${action}`),
      finished: (task) => {
        if (task.status !== "stopped") return false;
        if (task.exitstatus !== "OK") {
          const reason = task.exitstatus ?? "unknown exit status";
          throw this.error("PROVIDER_ERROR", `Proxmox VE task to ${action} failed: ${reason}.`, {
            hint: `Check the task log in Proxmox VE for UPID ${upid}.`,
          });
        }
        return true;
      },
      timedOut: () =>
        this.error(
          "PROVIDER_ERROR",
          `Proxmox VE task to ${action} did not finish within ${durationText(timeoutMs)}.`,
          { hint: `Check the task status in Proxmox VE for UPID ${upid}.` },
        ),
      timeoutMs,
      intervalMs,
      sleep: this.http.sleep,
      now: () => this.now().getTime(),
    });
  }
}

/** One VM or template in `GET /cluster/resources?type=vm`. */
export const ClusterVmSchema = z.object({
  vmid: z.number().int().positive(),
  name: z.string().optional(),
  node: z.string().min(1),
  type: z.string(),
  status: z.string().optional(),
  template: z.union([z.number(), z.boolean()]).optional(),
  tags: z.string().optional(),
});
export type ClusterVm = z.infer<typeof ClusterVmSchema>;

/** A VM's configuration (`GET /nodes/{node}/qemu/{vmid}/config`), read key by key. */
export const VmConfigSchema = z.record(z.string(), z.unknown());

/** The API path of VM `vmid` on `node` (`/nodes/{node}/qemu/{vmid}`). */
export function vmPath(node: string, vmid: number): string {
  return `/nodes/${encodeURIComponent(node)}/qemu/${vmid}`;
}

/** True for a template in the cluster's VM list. */
export function isTemplate(vm: ClusterVm): boolean {
  return vm.template === 1 || vm.template === true;
}

/** True when Proxmox's `;`-separated tag list holds `tag` (compared in lower case). */
export function hasTag(vm: ClusterVm, tag: string): boolean {
  const wanted = tag.toLowerCase();
  return (vm.tags ?? "").split(/[;,\s]+/).some((t) => t.trim().toLowerCase() === wanted);
}

/** Every QEMU VM and template in the cluster (`GET /cluster/resources?type=vm`). */
export async function listQemuVms(client: ProxmoxClient, action: string): Promise<ClusterVm[]> {
  const resources = await client.get("/cluster/resources", z.array(ClusterVmSchema), action, {
    type: "vm",
  });
  return resources.filter((r) => r.type === "qemu");
}

/** A Proxmox VMID from `serverId` (Proxmox allows 100 to 999999999). */
export function parseProxmoxVmId(serverId: string): number {
  const trimmed = serverId.trim();
  if (!/^[1-9]\d{0,8}$/.test(trimmed)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid Proxmox VE VM ID "${serverId}": expected a positive integer VMID.`,
    );
  }
  return Number.parseInt(trimmed, 10);
}

/** The node that holds VM `vmid`. */
export async function resolveVmNode(client: ProxmoxClient, vmid: number): Promise<string> {
  const vms = await listQemuVms(client, `locate Proxmox VE VM ${vmid}`);
  const match = vms.find((r) => r.vmid === vmid);
  if (match === undefined) {
    throw new OpsCrewError("PROVIDER_ERROR", `Proxmox VE VM ${vmid} was not found on any node.`, {
      hint: "Verify the VM still exists in Proxmox VE before retrying.",
    });
  }
  return match.node;
}
