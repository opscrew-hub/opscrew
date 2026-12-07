import type { ProviderConnectorDeps, ProviderRedactor } from "@opscrew/contracts";
import {
  CONNECTION_HINT,
  changedApiHint,
  durationText,
  type ErrorCode,
  maybeDoneHint,
  OpsCrewError,
  pollAction,
  RATE_LIMIT_HINT,
  realSleep,
  zodIssues,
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
  type ProxmoxTransportResponse,
  ProxmoxTransportTimeoutError,
} from "./tls";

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
      return { missing: [], invalid: err.message };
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
}

/** Extracts Proxmox's human-readable error message from a JSON or plain-text error response. */
function extractProxmoxErrorMessage(text: string): string {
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
  return trimmed.replace(/\s+/g, " ").slice(0, 240);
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

/**
 * Typed client for the Proxmox VE 8.x / 9.x REST API (`/api2/json`).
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
  private readonly transport: ProxmoxTransport;
  private readonly redactor?: ProviderRedactor;
  private readonly userAgent: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly requestTimeoutMs: number;
  private readonly taskPollIntervalMs: number;
  private readonly taskTimeoutMs: number;

  constructor(options: ProxmoxClientOptions) {
    this.token = options.token;
    this.redactor = options.redactor;
    registerTokenSecrets(this.token.raw, this.redactor);
    this.endpoint = normalizeProxmoxEndpoint(options.endpoint);
    this.trust = options.trust ?? { mode: "public-roots" };
    this.transport = options.transport ?? createHttpsProxmoxTransport({ ca: options.ca });
    this.userAgent = `opscrew/${options.version ?? CONNECTOR_VERSION}`;
    this.sleep = options.sleep ?? realSleep;
    this.now = options.now ?? (() => new Date());
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.taskPollIntervalMs = options.taskPollIntervalMs ?? TASK_POLL_INTERVAL_MS;
    this.taskTimeoutMs = options.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
  }

  /** Strips both registered redactor literals and this client's token/secret from any string. */
  private scrub(text: string): string {
    let out = this.redactor ? this.redactor.redact(text) : text;
    if (this.token.raw.length > 0)
      out = out.replaceAll(this.token.raw, "[REDACTED:proxmox-api-token]");
    if (this.token.secret.length > 0) {
      out = out.replaceAll(this.token.secret, "[REDACTED:proxmox-api-token-secret]");
    }
    return out;
  }

  private error(
    code: ErrorCode,
    message: string,
    options?: { hint?: string; cause?: unknown },
  ): OpsCrewError {
    return new OpsCrewError(code, this.scrub(message), {
      ...(options?.hint === undefined ? {} : { hint: this.scrub(options.hint) }),
      ...(options?.cause === undefined ? {} : { cause: options.cause }),
    });
  }

  private buildUrl(
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
  ): string {
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    const url = new URL(`${this.endpoint}/api2/json${cleanPath}`);
    if (query !== undefined) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }
    return url.toString();
  }

  private mapStatusError(
    response: ProxmoxTransportResponse,
    action: string,
    method: string,
  ): OpsCrewError {
    const detail = extractProxmoxErrorMessage(response.text);
    const suffix = detail === "" ? "" : `: ${detail}`;
    if (response.status === 401) {
      return this.error(
        "CREDENTIALS_INVALID",
        `Proxmox VE rejected ${PROXMOX_ENV.apiToken} (HTTP 401) while trying to ${action}.`,
        {
          hint: `Check ${PROXMOX_ENV.apiToken} (USER@REALM!TOKENID=SECRET) and confirm the token exists and has not expired.`,
        },
      );
    }
    if (response.status === 403) {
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
    if (response.status === 429) {
      return this.error(
        "PROVIDER_ERROR",
        `Proxmox VE rate-limited the request (HTTP 429) while trying to ${action}${suffix}.`,
        { hint: RATE_LIMIT_HINT },
      );
    }
    return this.error(
      "PROVIDER_ERROR",
      `Proxmox VE returned HTTP ${response.status} while trying to ${action}${suffix}.`,
      {
        hint: method === "GET" ? undefined : maybeDoneHint("Proxmox VE"),
      },
    );
  }

  /** Sends one typed API request to Proxmox VE and validates its `{ data: ... }` response. */
  async request<S extends z.ZodType>(options: ProxmoxRequestOptions<S>): Promise<z.output<S>> {
    const method = options.method ?? "GET";
    const idempotent = method === "GET";
    const url = this.buildUrl(options.path, options.query);
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: this.token.headerValue,
      "User-Agent": this.userAgent,
    };
    let bodyText: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyText = JSON.stringify(options.body);
    }

    let attempt = 0;
    for (;;) {
      let response: ProxmoxTransportResponse;
      try {
        response = await this.transport({
          url,
          method,
          headers,
          ...(bodyText === undefined ? {} : { body: bodyText }),
          timeoutMs: this.requestTimeoutMs,
        });
      } catch (cause) {
        if (isTlsError(cause)) {
          throw this.error(
            "PROVIDER_ERROR",
            `TLS verification failed when connecting to Proxmox VE to ${options.action}.`,
            {
              hint: `Configure a publicly trusted certificate (ACME) on your node or set ${PROXMOX_ENV.caFile} to your cluster CA PEM. See ${PROXMOX_TLS_GUIDE}.`,
              cause,
            },
          );
        }
        if (idempotent && attempt < READ_SERVER_ERROR_RETRIES) {
          await this.sleep(2 ** attempt * 500);
          attempt += 1;
          continue;
        }
        const timedOut = cause instanceof ProxmoxTransportTimeoutError;
        throw this.error(
          "PROVIDER_ERROR",
          timedOut
            ? `Proxmox VE did not answer within ${durationText(this.requestTimeoutMs)} while trying to ${options.action}.`
            : `Could not reach Proxmox VE at ${new URL(this.endpoint).host} while trying to ${options.action}.`,
          {
            hint: idempotent ? CONNECTION_HINT : maybeDoneHint("Proxmox VE"),
            cause,
          },
        );
      }

      if (idempotent && response.status >= 500 && attempt < READ_SERVER_ERROR_RETRIES) {
        await this.sleep(2 ** attempt * 500);
        attempt += 1;
        continue;
      }

      if (response.status < 200 || response.status >= 300) {
        throw this.mapStatusError(response, options.action, method);
      }

      let rawJson: unknown;
      try {
        rawJson = response.text.trim() === "" ? { data: null } : JSON.parse(response.text);
      } catch (cause) {
        throw this.error(
          "PROVIDER_ERROR",
          `Proxmox VE returned invalid JSON while trying to ${options.action}.`,
          { hint: changedApiHint("Proxmox VE"), cause },
        );
      }

      const outer = z.object({ data: z.unknown() }).safeParse(rawJson);
      if (!outer.success) {
        throw this.error(
          "PROVIDER_ERROR",
          `Proxmox VE returned an unexpected response while trying to ${options.action}: ${zodIssues(outer.error)}.`,
          { hint: changedApiHint("Proxmox VE") },
        );
      }
      const parsed = options.schema.safeParse(outer.data.data);
      if (!parsed.success) {
        throw this.error(
          "PROVIDER_ERROR",
          `Proxmox VE returned an unexpected response while trying to ${options.action}: ${zodIssues(parsed.error)}.`,
          { hint: changedApiHint("Proxmox VE") },
        );
      }
      return parsed.data;
    }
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
      sleep: this.sleep,
      now: () => this.now().getTime(),
    });
  }
}

/**
 * Builds a {@link ProxmoxClient} from {@link ProviderConnectorDeps} (`deps.env`, `deps.redactor`,
 * `deps.version`, `deps.sleep`, `deps.now`), or returns `undefined` if required credentials are
 * missing. Throws if `PROXMOX_VE_INSECURE` is enabled or credentials are invalid.
 */
export function createProxmoxClientFromDeps(
  deps: ProviderConnectorDeps & {
    transport?: ProxmoxTransport;
    readFile?: (path: string, encoding: "utf8") => string;
  },
): ProxmoxClient | undefined {
  const read = readProxmoxCredentials(deps.env, deps.redactor, deps.readFile);
  if (read.missing.length > 0) return undefined;
  if (read.invalid !== undefined || read.credentials === undefined) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      read.invalid ?? "Proxmox VE credentials are invalid.",
    );
  }
  return new ProxmoxClient({
    endpoint: read.credentials.endpoint,
    token: read.credentials.token,
    ca: read.credentials.ca,
    trust: read.credentials.trust,
    transport: deps.transport,
    redactor: deps.redactor,
    version: deps.version,
    sleep: deps.sleep,
    now: deps.now,
  });
}
