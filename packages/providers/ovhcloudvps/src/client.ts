import { createHash } from "node:crypto";
import type { FetchLike, ProviderRedactor } from "@opscrew/contracts";
import {
  CONNECTION_HINT,
  changedApiHint,
  type ErrorCode,
  listText,
  OpsCrewError,
  RATE_LIMIT_HINT,
} from "@opscrew/core";
import { z } from "zod";

/** The OVHcloud API zone OpsCrew supports for VPS orders: OVHcloud Europe. */
export const OVHCLOUD_VPS_ENDPOINT = "ovh-eu";

/** OVHcloud Europe v1 API base URL (used for `/me`, `/order/cart`, and `/vps`). */
export const OVHCLOUD_VPS_API_URL = "https://eu.api.ovh.com/1.0";

/** OVHcloud's token creation page for application key, secret, and consumer key. */
export const OVHCLOUD_VPS_TOKEN_URL = "https://eu.api.ovh.com/createToken/";

/** OVHcloud Control Panel URL. */
export const OVHCLOUD_VPS_CONSOLE_URL = "https://manager.eu.ovhcloud.com/";

/** Official OVH Terraform provider guide for consumer key order access rules. */
export const OVHCLOUD_VPS_ACCESS_RULES_URL =
  "https://github.com/ovh/terraform-provider-ovh/blob/master/docs/guides/order_consumer_key_access_rules.md";

/** Environment variables required for OVHcloud VPS (`ovh_vps` order workflow). */
export const OVHCLOUD_VPS_ENV = {
  endpoint: "OVH_ENDPOINT",
  applicationKey: "OVH_APPLICATION_KEY",
  applicationSecret: "OVH_APPLICATION_SECRET",
  consumerKey: "OVH_CONSUMER_KEY",
} as const;

/** Environment variables from OVHcloud Public Cloud that conflict with consumer-key orders. */
export const OVHCLOUD_VPS_CONFLICTING_ENV = [
  "OVH_CLIENT_ID",
  "OVH_CLIENT_SECRET",
  "OVH_ACCESS_TOKEN",
] as const;

/** Access rules required on the OVHcloud consumer key to order, inspect, and terminate a VPS. */
export interface RequiredAccessRule {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly label: string;
}

/**
 * Minimum OVHcloud v1 API routes the consumer key must grant before any plan runs
 * (`order_consumer_key_access_rules.md` plus email-history destroy routes for `ovh_vps`).
 */
export const REQUIRED_CONSUMER_KEY_ROUTES: readonly RequiredAccessRule[] = [
  { method: "GET", path: "/me", label: "GET /me" },
  { method: "GET", path: "/me/payment/method", label: "GET /me/payment/method" },
  { method: "POST", path: "/order/cart", label: "POST /order/cart" },
  { method: "GET", path: "/order/cart/*", label: "GET /order/cart/*" },
  { method: "POST", path: "/order/cart/*", label: "POST /order/cart/*" },
  { method: "GET", path: "/me/order/*", label: "GET /me/order/*" },
  { method: "POST", path: "/me/order/*/pay", label: "POST /me/order/*/pay" },
  {
    method: "POST",
    path: "/me/order/*/payWithRegisteredPaymentMean",
    label: "POST /me/order/*/payWithRegisteredPaymentMean",
  },
  {
    method: "GET",
    path: "/me/notification/email/history",
    label: "GET /me/notification/email/history",
  },
  {
    method: "GET",
    path: "/me/notification/email/history/*",
    label: "GET /me/notification/email/history/*",
  },
  { method: "GET", path: "/vps/*", label: "GET /vps/*" },
  { method: "POST", path: "/vps/*", label: "POST /vps/*" },
  { method: "PUT", path: "/vps/*", label: "PUT /vps/*" },
  { method: "DELETE", path: "/vps/*", label: "DELETE /vps/*" },
];

/** Concise summary of the consumer-key routes required for OVHcloud VPS. */
export const OVHCLOUD_VPS_REQUIRED_ROUTES_SUMMARY =
  "GET /me, GET /me/payment/method, POST /order/cart, GET/POST /order/cart/*, GET /me/order/*, POST /me/order/*/pay, POST /me/order/*/payWithRegisteredPaymentMean, GET /me/notification/email/history, GET /me/notification/email/history/*, and GET/POST/PUT/DELETE /vps/*";

/** Plain-English instructions for creating an OVHcloud API application and consumer key. */
export const OVHCLOUD_VPS_CREDENTIALS_HINT =
  `Create an OVHcloud API application and consumer key at ${OVHCLOUD_VPS_TOKEN_URL} with access to ` +
  `${OVHCLOUD_VPS_REQUIRED_ROUTES_SUMMARY} (see ${OVHCLOUD_VPS_ACCESS_RULES_URL}). ` +
  `Then set ${OVHCLOUD_VPS_ENV.endpoint}=${OVHCLOUD_VPS_ENDPOINT}, ${OVHCLOUD_VPS_ENV.applicationKey}, ` +
  `${OVHCLOUD_VPS_ENV.applicationSecret} and ${OVHCLOUD_VPS_ENV.consumerKey}.`;

const REQUEST_TIMEOUT_MS = 30_000;
const CONNECTOR_VERSION = "0.1.0";

/** OVHcloud v1 API credentials (application key/secret + consumer key). */
export interface OvhcloudVpsCredentials {
  readonly applicationKey: string;
  readonly applicationSecret: string;
  readonly consumerKey: string;
}

/**
 * Reads OVHcloud VPS credentials from `env`, registering every secret immediately with `redactor`.
 * Returns a plain-English `problem` if any variable is missing or `OVH_ENDPOINT` is not `ovh-eu`.
 */
export function readOvhcloudVpsCredentials(
  env: Record<string, string | undefined>,
  redactor: ProviderRedactor,
): { credentials: OvhcloudVpsCredentials } | { problem: string } {
  const values: Partial<Record<keyof typeof OVHCLOUD_VPS_ENV, string>> = {};
  const missing: string[] = [];
  for (const [key, name] of Object.entries(OVHCLOUD_VPS_ENV) as [
    keyof typeof OVHCLOUD_VPS_ENV,
    string,
  ][]) {
    const value = env[name];
    if (value === undefined || value.trim() === "") {
      missing.push(name);
      continue;
    }
    if (key !== "endpoint") redactor.addLiteral(value, name);
    values[key] = value.trim();
  }
  if (missing.length > 0) {
    const verb = missing.length === 1 ? "is" : "are";
    return {
      problem: `${listText(missing)} ${verb} not set: OVHcloud VPS needs all four. ${OVHCLOUD_VPS_CREDENTIALS_HINT}`,
    };
  }
  if (values.endpoint !== OVHCLOUD_VPS_ENDPOINT) {
    return {
      problem: `${OVHCLOUD_VPS_ENV.endpoint} must be ${OVHCLOUD_VPS_ENDPOINT}: OpsCrew works only with OVHcloud Europe accounts. Set ${OVHCLOUD_VPS_ENV.endpoint}=${OVHCLOUD_VPS_ENDPOINT}.`,
    };
  }
  const conflicting: string[] = [];
  for (const name of OVHCLOUD_VPS_CONFLICTING_ENV) {
    const value = env[name];
    if (value !== undefined && value.trim() !== "") {
      redactor.addLiteral(value, name);
      conflicting.push(name);
    }
  }
  if (conflicting.length > 0) {
    const verb = conflicting.length === 1 ? "is" : "are";
    return {
      problem: `${listText(conflicting)} ${verb} also set in your environment. Terraform's OVHcloud provider prefers OAuth2 credentials over consumer-key credentials, and Public Cloud accounts cannot place VPS orders. Unset ${listText(conflicting)} for this app's runs and try again.`,
    };
  }
  return {
    credentials: {
      applicationKey: values.applicationKey as string,
      applicationSecret: values.applicationSecret as string,
      consumerKey: values.consumerKey as string,
    },
  };
}

/** Computes OVHcloud v1 `X-Ovh-Signature` (`$1$` + SHA-1 hex). */
export function signOvhRequest(input: {
  applicationSecret: string;
  consumerKey: string;
  method: string;
  url: string;
  body: string;
  timestamp: number;
}): string {
  const raw = `${input.applicationSecret}+${input.consumerKey}+${input.method}+${input.url}+${input.body}+${input.timestamp}`;
  const digest = createHash("sha1").update(raw, "utf8").digest("hex");
  return `$1$${digest}`;
}

const AccessRuleSchema = z.object({
  method: z.string(),
  path: z.string(),
});
export type OvhAccessRule = z.infer<typeof AccessRuleSchema>;

const CurrentCredentialSchema = z.object({
  status: z.string(),
  rules: z.array(AccessRuleSchema),
});
export type OvhCurrentCredential = z.infer<typeof CurrentCredentialSchema>;

const VpsSchema = z.object({
  name: z.string(),
  displayName: z.string().nullable().optional(),
  state: z.string().optional(),
  zone: z.string().optional(),
});
export type OvhVpsRecord = z.infer<typeof VpsSchema>;

const ServiceInfosSchema = z.object({
  status: z.string().optional(),
  expiration: z.string().nullable().optional(),
  renew: z
    .object({
      deleteAtExpiration: z.boolean().optional(),
    })
    .nullable()
    .optional(),
});
export type OvhVpsServiceInfos = z.infer<typeof ServiceInfosSchema>;

const AvailableImageSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
});
export type OvhVpsImage = z.infer<typeof AvailableImageSchema>;

/** True when an OVH access rule (`GET`, `/vps/*`, `/me/order/*`, `/*`, etc.) grants `required`. */
export function ruleGrantsRoute(rule: OvhAccessRule, required: RequiredAccessRule): boolean {
  if (rule.method.toUpperCase() !== required.method) return false;
  const pattern = rule.path.trim();
  const target = required.path.trim();
  if (pattern === "/*" || pattern === "*" || pattern === target) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(target);
}

/** Returns labels of required OVHcloud v1 routes missing from `rules`. */
export function missingConsumerKeyRoutes(rules: readonly OvhAccessRule[]): string[] {
  const missing: string[] = [];
  for (const required of REQUIRED_CONSUMER_KEY_ROUTES) {
    if (!rules.some((rule) => ruleGrantsRoute(rule, required))) {
      missing.push(required.label);
    }
  }
  return missing;
}

export interface OvhcloudVpsClientOptions {
  readonly credentials: OvhcloudVpsCredentials;
  readonly redactor: ProviderRedactor;
  readonly fetch?: FetchLike;
  readonly version?: string;
  readonly now?: () => Date;
  readonly baseUrl?: string;
}

/** Typed client for OVHcloud Europe v1 VPS & consumer-key endpoints. */
export class OvhcloudVpsClient {
  private readonly credentials: OvhcloudVpsCredentials;
  private readonly redactor: ProviderRedactor;
  private readonly fetchImpl: FetchLike;
  private readonly userAgent: string;
  private readonly now: () => Date;
  private readonly baseUrl: string;

  constructor(options: OvhcloudVpsClientOptions) {
    this.credentials = options.credentials;
    this.redactor = options.redactor;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.userAgent = `opscrew/${options.version ?? CONNECTOR_VERSION}`;
    this.now = options.now ?? (() => new Date());
    this.baseUrl = (options.baseUrl ?? OVHCLOUD_VPS_API_URL).replace(/\/+$/, "");
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
  ): Promise<T> {
    const data = await this.requestCore(method, path, schema, body, false);
    return data as T;
  }

  private async requestOrNotFound<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    schema: z.ZodType<T>,
  ): Promise<T | undefined> {
    return this.requestCore(method, path, schema, undefined, true);
  }

  private async requestCore<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    schema: z.ZodType<T>,
    body: unknown,
    allowNotFound: boolean,
  ): Promise<T | undefined> {
    const url = `${this.baseUrl}${path}`;
    const bodyText = body === undefined ? "" : JSON.stringify(body);
    const timestamp = Math.floor(this.now().getTime() / 1000);
    const signature = signOvhRequest({
      applicationSecret: this.credentials.applicationSecret,
      consumerKey: this.credentials.consumerKey,
      method,
      url,
      body: bodyText,
      timestamp,
    });

    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": this.userAgent,
      "X-Ovh-Application": this.credentials.applicationKey,
      "X-Ovh-Consumer": this.credentials.consumerKey,
      "X-Ovh-Timestamp": String(timestamp),
      "X-Ovh-Signature": signature,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        ...(body !== undefined ? { body: bodyText } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      const text = this.redactor.redact(error instanceof Error ? error.message : String(error));
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Could not reach OVHcloud's API (${method} ${path}): ${text}.`,
        { hint: CONNECTION_HINT },
      );
    }

    if (allowNotFound && response.status === 404) {
      return undefined;
    }

    const rawText = await response.text().catch(() => "");
    if (!response.ok) {
      // Redacted before the cut, so a cut can never split a secret.
      const detail = this.redactor.redact(rawText).slice(0, 300);
      let code: ErrorCode = "PROVIDER_ERROR";
      let hint = OVHCLOUD_VPS_CREDENTIALS_HINT;
      if (response.status === 401 || response.status === 403) {
        code = "CREDENTIALS_INVALID";
      } else if (response.status === 429) {
        code = "PROVIDER_ERROR";
        hint = RATE_LIMIT_HINT;
      }
      throw new OpsCrewError(
        code,
        `OVHcloud API returned HTTP ${response.status} for ${method} ${path}${detail ? `: ${detail}` : ""}.`,
        { hint },
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = rawText.trim() === "" ? null : JSON.parse(rawText);
    } catch {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `OVHcloud API returned invalid JSON for ${method} ${path}.`,
        { hint: changedApiHint("OVHcloud") },
      );
    }

    const result = schema.safeParse(parsedJson);
    if (!result.success) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `OVHcloud API returned an unexpected response for ${method} ${path}.`,
        { hint: changedApiHint("OVHcloud") },
      );
    }
    return result.data;
  }

  /** Reads the active consumer key's validation status and granted API access rules. */
  async getCurrentCredential(): Promise<OvhCurrentCredential> {
    return this.request("GET", "/auth/currentCredential", CurrentCredentialSchema);
  }

  /**
   * Verifies the consumer key is validated and holds every required `/me`, `/order/cart*`, and
   * `/vps*` route before any plan runs.
   */
  async verifyAccessRules(): Promise<void> {
    const credential = await this.getCurrentCredential();
    if (credential.status !== "validated") {
      throw new OpsCrewError(
        "CREDENTIALS_INVALID",
        `Your OVHcloud consumer key has status "${credential.status}" instead of "validated".`,
        { hint: OVHCLOUD_VPS_CREDENTIALS_HINT },
      );
    }
    const missing = missingConsumerKeyRoutes(credential.rules);
    if (missing.length > 0) {
      throw new OpsCrewError(
        "CREDENTIALS_INVALID",
        `Your OVHcloud consumer key is missing required API access rules: ${missing.join(", ")}.`,
        {
          hint: `Create a consumer key at ${OVHCLOUD_VPS_TOKEN_URL} granting ${missing.join(", ")} (see ${OVHCLOUD_VPS_ACCESS_RULES_URL}), then update ${OVHCLOUD_VPS_ENV.consumerKey}.`,
        },
      );
    }
  }

  async listVps(): Promise<string[]> {
    return this.request("GET", "/vps", z.array(z.string()));
  }

  async getVps(serviceName: string): Promise<OvhVpsRecord> {
    return this.request("GET", `/vps/${encodeURIComponent(serviceName)}`, VpsSchema);
  }

  async getVpsIps(serviceName: string): Promise<string[]> {
    return this.request("GET", `/vps/${encodeURIComponent(serviceName)}/ips`, z.array(z.string()));
  }

  async getVpsServiceInfos(serviceName: string): Promise<OvhVpsServiceInfos> {
    return this.request(
      "GET",
      `/vps/${encodeURIComponent(serviceName)}/serviceInfos`,
      ServiceInfosSchema,
    );
  }

  async startVps(serviceName: string): Promise<void> {
    await this.request("POST", `/vps/${encodeURIComponent(serviceName)}/start`, z.unknown());
  }

  async stopVps(serviceName: string): Promise<void> {
    await this.request("POST", `/vps/${encodeURIComponent(serviceName)}/stop`, z.unknown());
  }

  async rebootVps(serviceName: string): Promise<void> {
    await this.request("POST", `/vps/${encodeURIComponent(serviceName)}/reboot`, z.unknown());
  }

  async terminateVps(serviceName: string): Promise<void> {
    await this.request("POST", `/vps/${encodeURIComponent(serviceName)}/terminate`, z.unknown());
  }

  async listAvailableImageIds(serviceName: string): Promise<string[] | undefined> {
    return this.requestOrNotFound(
      "GET",
      `/vps/${encodeURIComponent(serviceName)}/images/available`,
      z.array(z.string()),
    );
  }

  async getAvailableImage(serviceName: string, imageId: string): Promise<OvhVpsImage | undefined> {
    return this.requestOrNotFound(
      "GET",
      `/vps/${encodeURIComponent(serviceName)}/images/available/${encodeURIComponent(imageId)}`,
      AvailableImageSchema,
    );
  }

  /**
   * Resolves a human OS name (e.g. `"Ubuntu 24.04"`) to an OVHcloud VPS image id for an existing
   * VPS (`serviceName`) so the second plan can set `image_id` alongside `public_ssh_key`. Only
   * HTTP 404 is skipped; 401, 403, 429, 5xx, and network errors propagate.
   */
  async resolveImageId(serviceName: string, image: string): Promise<string | undefined> {
    const normalized = image.trim().toLowerCase();
    const ids = await this.listAvailableImageIds(serviceName);
    if (ids === undefined) return undefined;
    let prefixMatch: string | undefined;
    for (const id of ids) {
      const info = await this.getAvailableImage(serviceName, id);
      if (info === undefined) continue;
      const candidate = info.name.trim().toLowerCase();
      if (candidate === normalized) return info.id;
      if (prefixMatch === undefined && candidate.startsWith(`${normalized} `)) {
        prefixMatch = info.id;
      }
    }
    return prefixMatch;
  }
}
