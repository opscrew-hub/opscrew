import type { FetchLike, ProviderRedactor } from "@opscrew/contracts";
import {
  CONNECTION_HINT,
  changedApiHint,
  durationText,
  type ErrorCode,
  type JsonClient,
  jsonClient,
  OpsCrewError,
  pollAction,
  RATE_LIMIT_HINT,
  type RequestFailure,
  requestJson,
} from "@opscrew/core";
import { z } from "zod";

/** netcup Server Control Panel (SCP) REST API base (OpenAPI `servers: [{ url: "/scp-core" }]`). */
export const NETCUP_API_URL = "https://www.servercontrolpanel.de/scp-core";
/** netcup SCP Keycloak OIDC token endpoint. */
export const NETCUP_TOKEN_URL =
  "https://www.servercontrolpanel.de/realms/scp/protocol/openid-connect/token";
/** netcup SCP Keycloak OIDC userinfo endpoint. */
export const NETCUP_USERINFO_URL =
  "https://www.servercontrolpanel.de/realms/scp/protocol/openid-connect/userinfo";
/** netcup Server Control Panel URL. */
export const NETCUP_SCP_URL = "https://www.servercontrolpanel.de/";
/** netcup Customer Control Panel URL (server ordering and contract cancellation). */
export const NETCUP_CCP_URL = "https://www.customercontrolpanel.de/";
/** Public OIDC client identifier for SCP offline tokens. */
export const NETCUP_OIDC_CLIENT_ID = "scp";

const CONNECTOR_VERSION = "0.1.0";
const REQUEST_TIMEOUT_MS = 30_000;
/** Renew access tokens 60s before expiry so none expire in flight. */
const TOKEN_MARGIN_MS = 60_000;
const TASK_POLL_INTERVAL_MS = 3_000;
const DEFAULT_TASK_TIMEOUT_MS = 10 * 60_000;

/** Environment variables for netcup SCP REST API v1 authentication. */
export const NETCUP_ENV = {
  refreshToken: "NETCUP_SCP_REFRESH_TOKEN",
  /** Optional integer SCP userId override when the OIDC token does not carry a numeric userId. */
  userId: "NETCUP_SCP_USER_ID",
} as const;

export const NETCUP_CREDENTIALS_HINT = `Create an offline OIDC refresh token for netcup's Server Control Panel (${NETCUP_SCP_URL}, client_id=${NETCUP_OIDC_CLIENT_ID}, scope=openid offline_access) and set ${NETCUP_ENV.refreshToken} (optionally ${NETCUP_ENV.userId} if your token does not include the numeric SCP userId).`;

const SNAPSHOT_LIMIT = /limit|maximum|quota|not allowed|snapshotAllowed/i;
const SNAPSHOT_LIMIT_HINT =
  "netcup limits how many snapshots a server can keep at once: delete an older snapshot first (`opscrew snapshot list` / `opscrew snapshot delete <id>`, or in the Server Control Panel under Media → Snapshots), then try again.";

export interface NetcupCredentials {
  refreshToken: string;
  userId?: number;
}

/**
 * Reads netcup credentials from `env`, registering every secret with `redactor` immediately.
 * Returns missing variable names when `NETCUP_SCP_REFRESH_TOKEN` is absent or invalid.
 */
export function readNetcupCredentials(
  env: Record<string, string | undefined>,
  redactor?: ProviderRedactor,
): { credentials?: NetcupCredentials; missing: string[]; invalid?: string } {
  const rawToken = env[NETCUP_ENV.refreshToken];
  if (rawToken === undefined || rawToken.trim() === "") {
    return { missing: [NETCUP_ENV.refreshToken] };
  }
  const refreshToken = rawToken.trim();
  redactor?.addLiteral(refreshToken, "netcup-scp-refresh-token");

  const rawUserId = env[NETCUP_ENV.userId];
  let userId: number | undefined;
  if (rawUserId !== undefined && rawUserId.trim() !== "") {
    if (!/^\d+$/.test(rawUserId.trim())) {
      return {
        missing: [],
        invalid: `${NETCUP_ENV.userId} must be a positive integer (the numeric SCP userId, not your CCP customer number).`,
      };
    }
    userId = Number.parseInt(rawUserId.trim(), 10);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return {
        missing: [],
        invalid: `${NETCUP_ENV.userId} must be a positive integer.`,
      };
    }
  }
  return { credentials: { refreshToken, userId }, missing: [] };
}

// ---------------------------------------------------------------------------
// Zod schemas matching SCP REST API v1 OpenAPI (2026.1204.104211)
// ---------------------------------------------------------------------------

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  refresh_token: z.string().min(1).optional(),
  token_type: z.string().optional(),
});

const UserInfoSchema = z.looseObject({
  sub: z.string().optional(),
  id: z.union([z.number().int().positive(), z.string()]).optional(),
  userId: z.union([z.number().int().positive(), z.string()]).optional(),
  user_id: z.union([z.number().int().positive(), z.string()]).optional(),
  preferred_username: z.string().optional(),
});

export const NetcupServerListItemSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  hostname: z.string().nullable().optional(),
  nickname: z.string().nullable().optional(),
  disabled: z.boolean().optional(),
  template: z
    .object({
      id: z.number().int().optional(),
      name: z.string(),
    })
    .nullable()
    .optional(),
});
export type NetcupServerListItem = z.infer<typeof NetcupServerListItemSchema>;

export const NetcupServerInterfaceSchema = z.object({
  mac: z.string().min(1),
  driver: z.string().optional(),
  ipv4Addresses: z.array(z.string()).optional(),
  ipv6LinkLocalAddresses: z.array(z.string()).optional(),
  ipv6NetworkPrefixes: z.array(z.string()).optional(),
  vlanInterface: z.boolean().optional(),
  vlanId: z.number().int().nullable().optional(),
});
export type NetcupServerInterface = z.infer<typeof NetcupServerInterfaceSchema>;

export const NetcupServerDiskSchema = z.object({
  name: z.string(),
  capacityInMiB: z.number().optional(),
  allocationInMiB: z.number().optional(),
  driver: z.string().optional(),
});
export type NetcupServerDisk = z.infer<typeof NetcupServerDiskSchema>;

export const NetcupServerSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  hostname: z.string().nullable().optional(),
  nickname: z.string().nullable().optional(),
  disabled: z.boolean().optional(),
  architecture: z.string().nullable().optional(),
  snapshotAllowed: z.boolean().optional(),
  snapshotCount: z.number().int().optional(),
  maxCpuCount: z.number().int().optional(),
  site: z
    .object({
      id: z.number().int().optional(),
      city: z.string(),
    })
    .nullable()
    .optional(),
  ipv4Addresses: z.array(z.union([z.string(), z.looseObject({ ip: z.string() })])).optional(),
  ipv6Addresses: z
    .array(
      z.union([
        z.string(),
        z.looseObject({ networkPrefix: z.string().optional(), ip: z.string().optional() }),
      ]),
    )
    .optional(),
  serverLiveInfo: z
    .object({
      state: z.string(),
      uptimeInSeconds: z.number().optional(),
      cpuCount: z.number().int().optional(),
      maxServerMemoryInMiB: z.number().optional(),
      interfaces: z.array(NetcupServerInterfaceSchema).optional(),
      disks: z.array(NetcupServerDiskSchema).optional(),
    })
    .nullable()
    .optional(),
});
export type NetcupServer = z.infer<typeof NetcupServerSchema>;

export const NetcupSshKeySchema = z.object({
  id: z.number().int(),
  name: z.string(),
  key: z.string(),
  createdAt: z.string().nullable().optional(),
});
export type NetcupSshKey = z.infer<typeof NetcupSshKeySchema>;

export const NetcupFirewallRuleSchema = z.object({
  direction: z.enum(["INGRESS", "EGRESS"]),
  protocol: z.enum(["TCP", "UDP", "ICMP", "ICMPv6"]),
  action: z.enum(["ACCEPT", "DROP"]),
  description: z.string().nullable().optional(),
  sources: z.array(z.string()).nullable().optional(),
  sourcePorts: z.string().nullable().optional(),
  destinations: z.array(z.string()).nullable().optional(),
  destinationPorts: z.string().nullable().optional(),
});
export type NetcupFirewallRule = z.infer<typeof NetcupFirewallRuleSchema>;

export const NetcupFirewallPolicySchema = z.object({
  id: z.number().int(),
  name: z.string(),
  description: z.string().nullable().optional(),
  rules: z.array(NetcupFirewallRuleSchema).default([]),
});
export type NetcupFirewallPolicy = z.infer<typeof NetcupFirewallPolicySchema>;

export const NetcupServerFirewallSchema = z.object({
  copiedPolicies: z.array(NetcupFirewallPolicySchema).default([]),
  userPolicies: z.array(NetcupFirewallPolicySchema).default([]),
  ingressImplicitRule: z.enum(["ACCEPT_ALL", "DROP_ALL"]).optional(),
  egressImplicitRule: z.enum(["ACCEPT_ALL", "DROP_ALL"]).optional(),
  consistent: z.boolean().optional(),
  active: z.boolean().optional(),
});
export type NetcupServerFirewall = z.infer<typeof NetcupServerFirewallSchema>;

export const NetcupSnapshotSchema = z.object({
  uuid: z.string().optional(),
  name: z.string(),
  description: z.string().nullable().optional(),
  creationTime: z.string(),
  online: z.boolean().optional(),
  exported: z.boolean().optional(),
  exportedSizeInKiB: z.number().nullable().optional(),
});
export type NetcupSnapshot = z.infer<typeof NetcupSnapshotSchema>;

export const NetcupImageFlavourSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  alias: z.string(),
  text: z.string().optional(),
});
export type NetcupImageFlavour = z.infer<typeof NetcupImageFlavourSchema>;

export const NetcupTaskStateSchema = z.enum([
  "PENDING",
  "RUNNING",
  "FINISHED",
  "ERROR",
  "WAITING_FOR_CANCEL",
  "CANCELED",
  "ROLLBACK",
]);

export const NetcupTaskInfoSchema = z.object({
  uuid: z.string().min(1),
  name: z.string().optional(),
  state: NetcupTaskStateSchema,
  message: z.string().nullable().optional(),
  responseError: z
    .looseObject({
      message: z.string().optional(),
      status: z.number().optional(),
    })
    .nullable()
    .optional(),
});
export type NetcupTaskInfo = z.infer<typeof NetcupTaskInfoSchema>;

export interface FirewallPolicyInput {
  name: string;
  description?: string;
  rules: NetcupFirewallRule[];
}

export interface ServerFirewallInput {
  userPolicies: { id: number }[];
  copiedPolicies: { id: number }[];
  active: boolean;
}

export interface ServerImageSetupInput {
  imageFlavourId: number;
  diskName?: string;
  rootPartitionFullDiskSize?: boolean;
  hostname?: string;
  sshKeyIds?: number[];
  sshPasswordAuthentication: boolean;
  customScript?: string;
  emailToExecutingUser?: boolean;
}

export interface NetcupClientOptions {
  credentials: NetcupCredentials;
  fetch?: FetchLike;
  redactor?: ProviderRedactor;
  version?: string;
  apiUrl?: string;
  tokenUrl?: string;
  userinfoUrl?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  requestTimeoutMs?: number;
}

const acknowledgedSchema = z.unknown();

/** Extracts a positive integer SCP `userId` from an OIDC claims object (JWT payload or `/userinfo`). */
function parseUserIdClaim(claims: Record<string, unknown>): number | undefined {
  for (const key of ["userId", "user_id", "scp_user_id", "id"]) {
    const raw = claims[key];
    if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return raw;
    if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
      const parsed = Number.parseInt(raw.trim(), 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

/** Best-effort base64url decode of a JWT payload section to read non-secret `userId` claims. */
function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const parsed: unknown = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonSafe(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The error text of an answer; a plain-text one is redacted, then cut, so no secret is split. */
function extractErrorDetail(body: unknown, redact: (text: string) => string): string {
  if (typeof body === "object" && body !== null) {
    const rec = body as Record<string, unknown>;
    for (const key of ["message", "error_description", "detail", "title", "error"]) {
      if (typeof rec[key] === "string" && rec[key].trim() !== "") return rec[key].trim();
    }
  }
  return typeof body === "string" && body.trim() !== "" ? redact(body.trim()).slice(0, 240) : "";
}

/**
 * Typed client for netcup's Server Control Panel (SCP) REST API v1 and Keycloak OIDC token exchange.
 * Keeps short-lived access tokens in memory only and registers all tokens with `redactor`.
 */
export class NetcupClient {
  private readonly redactor?: ProviderRedactor;
  private readonly userAgent: string;
  private readonly apiUrl: string;
  private readonly tokenUrl: string;
  private readonly userinfoUrl: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly nowDate: () => Date;
  private readonly http: JsonClient;

  private currentRefreshToken: string;
  private accessToken?: { value: string; expiresAtMs: number };
  private resolvedUserId?: number;
  private refreshTokenRotated = false;

  constructor(options: NetcupClientOptions) {
    this.redactor = options.redactor;
    this.userAgent = `opscrew/${options.version ?? CONNECTOR_VERSION}`;
    this.apiUrl = (options.apiUrl ?? NETCUP_API_URL).replace(/\/$/, "");
    this.tokenUrl = options.tokenUrl ?? NETCUP_TOKEN_URL;
    this.userinfoUrl = options.userinfoUrl ?? NETCUP_USERINFO_URL;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.nowDate = options.now ?? (() => new Date());

    this.currentRefreshToken = options.credentials.refreshToken;
    this.resolvedUserId = options.credentials.userId;
    this.redactor?.addLiteral(this.currentRefreshToken, "netcup-scp-refresh-token");

    this.http = jsonClient(
      {
        fetch: options.fetch,
        sleep: this.sleep,
        now: () => this.nowDate().getTime(),
        timeoutMs: options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
      },
      {
        timeoutMs: options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
        retry: {
          serverErrors: 2,
          serverErrorDelayMs: (attempt) => 2 ** attempt * 1000,
          rateLimits: 3,
          rateLimitDelayMs: (attempt) => 2 ** attempt * 1000,
        },
      },
    );
  }

  /** True if Keycloak rotated the offline refresh token during this client's session (FR-6307). */
  get didRotateRefreshToken(): boolean {
    return this.refreshTokenRotated;
  }

  private redact(text: string): string {
    return this.redactor ? this.redactor.redact(text) : text;
  }

  private makeError(
    code: ErrorCode,
    message: string,
    options?: { hint?: string; cause?: unknown },
  ): OpsCrewError {
    return new OpsCrewError(code, this.redact(message), {
      ...(options?.hint ? { hint: this.redact(options.hint) } : {}),
      ...(options?.cause !== undefined ? { cause: options.cause } : {}),
    });
  }

  private async mapFailure(failure: RequestFailure, action: string): Promise<OpsCrewError> {
    if (failure.kind === "unreachable") {
      const msg = failure.timedOut
        ? `netcup did not answer in time while ${action}.`
        : `Could not reach netcup while ${action}.`;
      return this.makeError("PROVIDER_ERROR", msg, {
        hint: CONNECTION_HINT,
        cause: failure.cause,
      });
    }
    if (failure.kind === "invalid-json") {
      return this.makeError("PROVIDER_ERROR", `netcup returned invalid JSON while ${action}.`, {
        hint: changedApiHint("netcup"),
        cause: failure.cause,
      });
    }
    if (failure.kind === "unexpected") {
      return this.makeError(
        "PROVIDER_ERROR",
        `netcup returned an unexpected response while ${action}: ${failure.issues}`,
        { hint: changedApiHint("netcup") },
      );
    }
    const { status } = failure.response;
    const text = await failure.response.text().catch(() => "");
    const detail = extractErrorDetail(parseJsonSafe(text), (part) => this.redact(part));
    let code: ErrorCode = "PROVIDER_ERROR";
    let hint: string | undefined;
    if (status === 401 || status === 403) {
      code = "CREDENTIALS_INVALID";
      hint = NETCUP_CREDENTIALS_HINT;
    } else if (status === 429) {
      hint = RATE_LIMIT_HINT;
    } else if (SNAPSHOT_LIMIT.test(detail)) {
      hint = SNAPSHOT_LIMIT_HINT;
    }
    const suffix = detail ? `: ${detail}` : "";
    return this.makeError(code, `netcup returned HTTP ${status} while ${action}${suffix}.`, {
      hint,
    });
  }

  /** Exchanges `NETCUP_SCP_REFRESH_TOKEN` for an in-memory Bearer access token. */
  async getAccessToken(forceRefresh = false): Promise<string> {
    const nowMs = this.nowDate().getTime();
    if (
      !forceRefresh &&
      this.accessToken &&
      this.accessToken.expiresAtMs - TOKEN_MARGIN_MS > nowMs
    ) {
      return this.accessToken.value;
    }

    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: NETCUP_OIDC_CLIENT_ID,
      refresh_token: this.currentRefreshToken,
    }).toString();

    let response: Response;
    let text: string;
    try {
      response = await this.http.fetch(this.tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          "User-Agent": this.userAgent,
        },
        body,
        signal: AbortSignal.timeout(this.http.timeoutMs),
      });
      text = await response.text();
    } catch (cause) {
      throw this.makeError("PROVIDER_ERROR", "Could not reach netcup's OIDC login endpoint.", {
        hint: CONNECTION_HINT,
        cause,
      });
    }

    const json = parseJsonSafe(text);
    if (!response.ok) {
      const detail = extractErrorDetail(json, (part) => this.redact(part));
      if (response.status === 400 || response.status === 401) {
        throw this.makeError(
          "CREDENTIALS_INVALID",
          `netcup rejected the SCP refresh token${detail ? `: ${detail}` : ""}.`,
          { hint: NETCUP_CREDENTIALS_HINT },
        );
      }
      throw this.makeError(
        "PROVIDER_ERROR",
        `netcup's login endpoint returned HTTP ${response.status}${detail ? `: ${detail}` : ""}.`,
        { hint: response.status === 429 ? RATE_LIMIT_HINT : CONNECTION_HINT },
      );
    }

    const parsed = TokenResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw this.makeError(
        "PROVIDER_ERROR",
        "netcup's login endpoint returned an unexpected token payload.",
        { hint: changedApiHint("netcup") },
      );
    }

    const token = parsed.data.access_token;
    this.redactor?.addLiteral(token, "netcup-scp-access-token");
    if (parsed.data.refresh_token && parsed.data.refresh_token !== this.currentRefreshToken) {
      this.currentRefreshToken = parsed.data.refresh_token;
      this.redactor?.addLiteral(this.currentRefreshToken, "netcup-scp-refresh-token");
      this.refreshTokenRotated = true;
    }
    this.accessToken = {
      value: token,
      expiresAtMs: nowMs + parsed.data.expires_in * 1000,
    };

    if (this.resolvedUserId === undefined) {
      const jwtClaims = decodeJwtPayload(token);
      if (jwtClaims) {
        this.resolvedUserId = parseUserIdClaim(jwtClaims);
      }
    }

    return token;
  }

  /** Resolves the numeric SCP `userId` from env, JWT claims, or OIDC `/userinfo`. */
  async getUserId(): Promise<number> {
    if (this.resolvedUserId !== undefined) return this.resolvedUserId;

    const token = await this.getAccessToken();
    if (this.resolvedUserId !== undefined) return this.resolvedUserId;

    try {
      const response = await this.http.fetch(this.userinfoUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "User-Agent": this.userAgent,
        },
        signal: AbortSignal.timeout(this.http.timeoutMs),
      });
      if (response.ok) {
        const json = parseJsonSafe(await response.text());
        const parsed = UserInfoSchema.safeParse(json);
        if (parsed.success) {
          const found = parseUserIdClaim(parsed.data);
          if (found !== undefined) {
            this.resolvedUserId = found;
            return found;
          }
        }
      }
    } catch {
      // Fall through to the explicit PHASE_PRECONDITION guidance below.
    }

    throw this.makeError(
      "PHASE_PRECONDITION",
      "Could not determine your numeric netcup SCP userId from the OIDC token.",
      {
        hint: `Set ${NETCUP_ENV.userId} to your numeric SCP userId (shown in SCP API/user profile; distinct from your CCP customer number) and retry.`,
      },
    );
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    schema: z.ZodType<T> | null,
    action: string,
    body?: unknown,
  ): Promise<T> {
    const token = await this.getAccessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "User-Agent": this.userAgent,
    };
    const result = await requestJson(this.http, {
      method,
      url: `${this.apiUrl}${path}`,
      headers,
      body,
      schema: schema ?? acknowledgedSchema,
      fail: (failure) => this.mapFailure(failure, action),
    });
    return (schema === null ? undefined : result) as T;
  }

  // ---- Servers ----

  async listServers(params?: { name?: string; q?: string }): Promise<NetcupServerListItem[]> {
    const qs = new URLSearchParams();
    if (params?.name) qs.set("name", params.name);
    if (params?.q) qs.set("q", params.q);
    const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
    return this.request(
      "GET",
      `/api/v1/servers${suffix}`,
      z.array(NetcupServerListItemSchema),
      "listing netcup servers",
    );
  }

  async getServer(serverId: number, loadLiveInfo = true): Promise<NetcupServer> {
    const qs = loadLiveInfo ? "?loadServerLiveInfo=true" : "";
    return this.request(
      "GET",
      `/api/v1/servers/${serverId}${qs}`,
      NetcupServerSchema,
      `reading netcup server ${serverId}`,
    );
  }

  async setServerState(
    serverId: number,
    state: "ON" | "OFF" | "SUSPENDED",
    stateOption?: "POWEROFF" | "RESET",
  ): Promise<NetcupTaskInfo> {
    const qs = stateOption ? `?stateOption=${stateOption}` : "";
    return this.request(
      "PATCH",
      `/api/v1/servers/${serverId}${qs}`,
      NetcupTaskInfoSchema,
      `setting netcup server ${serverId} state to ${state}`,
      { state },
    );
  }

  async setServerNickname(serverId: number, nickname: string | null): Promise<void> {
    await this.request(
      "PATCH",
      `/api/v1/servers/${serverId}`,
      null,
      `updating nickname of netcup server ${serverId}`,
      { nickname },
    );
  }

  async listImageFlavours(serverId: number): Promise<NetcupImageFlavour[]> {
    return this.request(
      "GET",
      `/api/v1/servers/${serverId}/imageflavours`,
      z.array(NetcupImageFlavourSchema),
      `listing OS images for netcup server ${serverId}`,
    );
  }

  /** Destructive: formats the disk and installs a fresh OS image. Requires explicit user opt-in. */
  async setupServerImage(serverId: number, input: ServerImageSetupInput): Promise<NetcupTaskInfo> {
    return this.request(
      "POST",
      `/api/v1/servers/${serverId}/image`,
      NetcupTaskInfoSchema,
      `installing OS image on netcup server ${serverId}`,
      input,
    );
  }

  // ---- SSH Keys ----

  async listSshKeys(): Promise<NetcupSshKey[]> {
    const userId = await this.getUserId();
    return this.request(
      "GET",
      `/api/v1/users/${userId}/ssh-keys`,
      z.array(NetcupSshKeySchema),
      "listing netcup SSH keys",
    );
  }

  async createSshKey(name: string, key: string): Promise<NetcupSshKey> {
    const userId = await this.getUserId();
    return this.request(
      "POST",
      `/api/v1/users/${userId}/ssh-keys`,
      NetcupSshKeySchema,
      `creating netcup SSH key ${name}`,
      { name, key },
    );
  }

  async deleteSshKey(keyId: number): Promise<void> {
    const userId = await this.getUserId();
    await this.request(
      "DELETE",
      `/api/v1/users/${userId}/ssh-keys/${keyId}`,
      null,
      `deleting netcup SSH key ${keyId}`,
    );
  }

  // ---- Firewall Policies & Interface Firewalls ----

  async listFirewallPolicies(): Promise<NetcupFirewallPolicy[]> {
    const userId = await this.getUserId();
    return this.request(
      "GET",
      `/api/v1/users/${userId}/firewall-policies`,
      z.array(NetcupFirewallPolicySchema),
      "listing netcup firewall policies",
    );
  }

  async createFirewallPolicy(input: FirewallPolicyInput): Promise<NetcupFirewallPolicy> {
    const userId = await this.getUserId();
    return this.request(
      "POST",
      `/api/v1/users/${userId}/firewall-policies`,
      NetcupFirewallPolicySchema,
      `creating netcup firewall policy ${input.name}`,
      input,
    );
  }

  async updateFirewallPolicy(
    policyId: number,
    input: FirewallPolicyInput,
  ): Promise<NetcupFirewallPolicy> {
    const userId = await this.getUserId();
    return this.request(
      "PUT",
      `/api/v1/users/${userId}/firewall-policies/${policyId}`,
      NetcupFirewallPolicySchema,
      `updating netcup firewall policy ${policyId}`,
      input,
    );
  }

  async deleteFirewallPolicy(policyId: number): Promise<void> {
    const userId = await this.getUserId();
    await this.request(
      "DELETE",
      `/api/v1/users/${userId}/firewall-policies/${policyId}`,
      null,
      `deleting netcup firewall policy ${policyId}`,
    );
  }

  async getInterfaceFirewall(serverId: number, mac: string): Promise<NetcupServerFirewall> {
    return this.request(
      "GET",
      `/api/v1/servers/${serverId}/interfaces/${encodeURIComponent(mac)}/firewall?consistencyCheck=true`,
      NetcupServerFirewallSchema,
      `reading firewall for netcup server ${serverId} interface ${mac}`,
    );
  }

  async setInterfaceFirewall(
    serverId: number,
    mac: string,
    input: ServerFirewallInput,
  ): Promise<NetcupTaskInfo | undefined> {
    const raw = await this.request(
      "PUT",
      `/api/v1/servers/${serverId}/interfaces/${encodeURIComponent(mac)}/firewall`,
      acknowledgedSchema,
      `configuring firewall for netcup server ${serverId}`,
      input,
    );
    const parsed = NetcupTaskInfoSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  }

  async reapplyInterfaceFirewall(
    serverId: number,
    mac: string,
  ): Promise<NetcupTaskInfo | undefined> {
    const raw = await this.request(
      "POST",
      `/api/v1/servers/${serverId}/interfaces/${encodeURIComponent(mac)}/firewall:reapply`,
      acknowledgedSchema,
      `reapplying firewall for netcup server ${serverId}`,
    );
    const parsed = NetcupTaskInfoSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  }

  // ---- Snapshots ----

  async listSnapshots(serverId: number): Promise<NetcupSnapshot[]> {
    return this.request(
      "GET",
      `/api/v1/servers/${serverId}/snapshots`,
      z.array(NetcupSnapshotSchema),
      `listing snapshots of netcup server ${serverId}`,
    );
  }

  async createSnapshot(
    serverId: number,
    input: { name: string; description?: string; diskName?: string; onlineSnapshot: boolean },
  ): Promise<NetcupTaskInfo> {
    return this.request(
      "POST",
      `/api/v1/servers/${serverId}/snapshots`,
      NetcupTaskInfoSchema,
      `creating snapshot ${input.name} of netcup server ${serverId}`,
      input,
    );
  }

  async deleteSnapshot(serverId: number, name: string): Promise<NetcupTaskInfo> {
    return this.request(
      "DELETE",
      `/api/v1/servers/${serverId}/snapshots/${encodeURIComponent(name)}`,
      NetcupTaskInfoSchema,
      `deleting snapshot ${name} of netcup server ${serverId}`,
    );
  }

  async revertSnapshot(serverId: number, name: string): Promise<NetcupTaskInfo> {
    return this.request(
      "POST",
      `/api/v1/servers/${serverId}/snapshots/${encodeURIComponent(name)}/revert`,
      NetcupTaskInfoSchema,
      `reverting netcup server ${serverId} to snapshot ${name}`,
    );
  }

  // ---- Tasks ----

  async getTask(uuid: string): Promise<NetcupTaskInfo> {
    return this.request(
      "GET",
      `/api/v1/tasks/${encodeURIComponent(uuid)}`,
      NetcupTaskInfoSchema,
      `reading netcup task ${uuid}`,
    );
  }

  /** Polls an SCP async task until `FINISHED`, failing plainly on `ERROR`/`CANCELED`/`ROLLBACK` or timeout. */
  async waitForTask(
    uuid: string,
    action: string,
    options?: { timeoutMs?: number; intervalMs?: number },
  ): Promise<NetcupTaskInfo> {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
    const intervalMs = options?.intervalMs ?? TASK_POLL_INTERVAL_MS;
    return pollAction<NetcupTaskInfo>({
      timeoutMs,
      intervalMs,
      sleep: this.sleep,
      now: () => this.nowDate().getTime(),
      read: () => this.getTask(uuid),
      finished: (current) => {
        if (current.state === "FINISHED") return true;
        if (
          current.state === "ERROR" ||
          current.state === "CANCELED" ||
          current.state === "ROLLBACK"
        ) {
          const detail = current.responseError?.message ?? current.message ?? current.state;
          throw this.makeError("PROVIDER_ERROR", `netcup failed while ${action}: ${detail}.`);
        }
        return false;
      },
      timedOut: () =>
        this.makeError(
          "PROVIDER_ERROR",
          `netcup did not finish ${action} within ${durationText(timeoutMs)} (task ${uuid}).`,
          { hint: `Check the task in netcup's Server Control Panel (${NETCUP_SCP_URL}).` },
        ),
    });
  }
}
