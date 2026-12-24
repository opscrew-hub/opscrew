/**
 * Tailscale Policy API v2 client (Feature 056 / Issue #82): exchanges an OAuth client with ONLY
 * the `policy_file` scope for a short-lived access token, reads the current tailnet ACL policy
 * with its `ETag`, validates a merged policy via `/acl/validate`, and writes it atomically with
 * `If-Match: <ETag>`.
 *
 * OAuth client secrets and access tokens are registered with the redactor immediately and never
 * appear in URLs, plans, logs, or audit entries.
 */
import type { FetchLike } from "@opscrew/contracts";
import { OpsCrewError, type Redactor } from "@opscrew/core";
import { z } from "zod";

const TAILSCALE_API_BASE = "https://api.tailscale.com/api/v2";

const OAuthTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_in: z.number().optional(),
});

/** Current tailnet ACL policy plus its ETag for optimistic concurrency (`If-Match`). */
export interface TailscalePolicySnapshot {
  policyText: string;
  etag: string;
}

/** Injectable Tailscale Policy API v2 contract (faked in unit tests). */
export interface TailscalePolicyApi {
  getPolicy(): Promise<TailscalePolicySnapshot>;
  validatePolicy(policyText: string): Promise<void>;
  setPolicy(policyText: string, etag: string): Promise<void>;
}

export interface TailscaleOAuthCredentials {
  clientId: string;
  clientSecret: string;
  /** Tailnet identifier or `"-"` for the OAuth client's own tailnet (default `"-"`). */
  tailnet?: string;
}

export interface TailscalePolicyClientOptions {
  credentials: TailscaleOAuthCredentials;
  fetch: FetchLike;
  redactor: Pick<Redactor, "addLiteral" | "redact">;
  baseUrl?: string;
}

/**
 * Tailscale Policy API v2 client using OAuth client credentials scoped solely to `policy_file`.
 * Registers the client secret and every issued access token with `redactor` immediately.
 */
export class TailscalePolicyClient implements TailscalePolicyApi {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly tailnet: string;
  private readonly fetch: FetchLike;
  private readonly redactor: Pick<Redactor, "addLiteral" | "redact">;
  private readonly baseUrl: string;
  private accessToken: string | undefined;

  constructor(options: TailscalePolicyClientOptions) {
    this.clientId = options.credentials.clientId.trim();
    this.clientSecret = options.credentials.clientSecret.trim();
    this.tailnet = options.credentials.tailnet?.trim() || "-";
    this.fetch = options.fetch;
    this.redactor = options.redactor;
    this.baseUrl = (options.baseUrl ?? TAILSCALE_API_BASE).replace(/\/+$/, "");
    if (this.clientSecret !== "") {
      this.redactor.addLiteral(this.clientSecret, "tailscale-oauth-secret");
    }
  }

  private async token(): Promise<string> {
    if (this.accessToken !== undefined) return this.accessToken;
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: this.clientId,
      client_secret: this.clientSecret,
    }).toString();
    const res = await this.fetch(`${this.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Tailscale OAuth token exchange failed (HTTP ${res.status}): ${this.redactor.redact(text).slice(0, 300)}`,
        {
          hint: "Check OPSCREW_TAILSCALE_OAUTH_CLIENT_ID and OPSCREW_TAILSCALE_OAUTH_CLIENT_SECRET. Create an OAuth client with ONLY the `policy_file` scope in Tailscale Admin Console.",
        },
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        "Tailscale OAuth token endpoint returned non-JSON output.",
        { hint: "Check your network connection and Tailscale OAuth client credentials." },
      );
    }
    const parsed = OAuthTokenResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        "Tailscale OAuth token response did not include an access_token.",
        { hint: "Check your Tailscale OAuth client credentials and scopes." },
      );
    }
    this.redactor.addLiteral(parsed.data.access_token, "tailscale-access-token");
    this.accessToken = parsed.data.access_token;
    return this.accessToken;
  }

  private aclUrl(suffix = ""): string {
    return `${this.baseUrl}/tailnet/${encodeURIComponent(this.tailnet)}/acl${suffix}`;
  }

  async getPolicy(): Promise<TailscalePolicySnapshot> {
    const token = await this.token();
    const res = await this.fetch(this.aclUrl(), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/hujson",
      },
    });
    const text = await res.text();
    if (res.status === 403) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        "Tailscale refused reading the tailnet ACL policy (HTTP 403).",
        {
          hint: "Ensure your Tailscale OAuth client has the `policy_file` scope (and no broader write scopes).",
        },
      );
    }
    if (!res.ok) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Could not read the Tailscale ACL policy (HTTP ${res.status}): ${this.redactor.redact(text).slice(0, 300)}`,
      );
    }
    const etag = res.headers.get("etag") ?? res.headers.get("ETag") ?? "";
    return { policyText: text, etag };
  }

  async validatePolicy(policyText: string): Promise<void> {
    const token = await this.token();
    const res = await this.fetch(this.aclUrl("/validate"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/hujson",
      },
      body: policyText,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Tailscale rejected the merged ACL policy during validation (HTTP ${res.status}): ${this.redactor.redact(text).slice(0, 400)}`,
        {
          hint: "No policy change was written. Check your tailnet's existing policy and tag names.",
        },
      );
    }
    if (text.trim() !== "") {
      try {
        const parsed = JSON.parse(text) as { message?: string; data?: unknown[] };
        if (typeof parsed.message === "string" && parsed.message !== "") {
          throw new OpsCrewError(
            "PROVIDER_ERROR",
            `Tailscale ACL validation failed: ${this.redactor.redact(parsed.message)}`,
            { hint: "No policy change was written." },
          );
        }
      } catch (error) {
        if (error instanceof OpsCrewError) throw error;
      }
    }
  }

  async setPolicy(policyText: string, etag: string): Promise<void> {
    const token = await this.token();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/hujson",
    };
    if (etag !== "") headers["If-Match"] = etag;
    const res = await this.fetch(this.aclUrl(), {
      method: "POST",
      headers,
      body: policyText,
    });
    const text = await res.text();
    if (res.status === 412) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "The Tailscale tailnet ACL policy changed while OpsCrew was waiting for approval, so nothing was overwritten (HTTP 412).",
        {
          hint: "Run `opscrew vpn mesh tailscale` again to fetch the latest policy and approve the updated diff.",
        },
      );
    }
    if (res.status === 403) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        "Tailscale refused writing the tailnet ACL policy (HTTP 403).",
        {
          hint: "Ensure your Tailscale OAuth client has the `policy_file` write scope (not only `policy_file:read`).",
        },
      );
    }
    if (!res.ok) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Could not update the Tailscale ACL policy (HTTP ${res.status}): ${this.redactor.redact(text).slice(0, 300)}`,
      );
    }
  }
}

/** Reads Tailscale OAuth client credentials from `env`, registering the secret with `redactor` immediately. */
export function tailscaleOAuthFromEnv(
  env: Record<string, string | undefined>,
  redactor: Pick<Redactor, "addLiteral">,
): TailscaleOAuthCredentials | undefined {
  const clientId = (env.OPSCREW_TAILSCALE_OAUTH_CLIENT_ID ?? env.TS_API_CLIENT_ID)?.trim();
  const clientSecret = (
    env.OPSCREW_TAILSCALE_OAUTH_CLIENT_SECRET ?? env.TS_API_CLIENT_SECRET
  )?.trim();
  if (!clientId || !clientSecret) return undefined;
  redactor.addLiteral(clientSecret, "tailscale-oauth-secret");
  return { clientId, clientSecret };
}
