import type { FetchLike, ProviderRedactor } from "@opscrew/contracts";
import { OpsCrewError, Redactor } from "@opscrew/core";
import { z } from "zod";

export const SCALEWAY_API_URL = "https://api.scaleway.com";
export const SCALEWAY_KEYS_URL = "https://console.scaleway.com/iam/api-keys";

export const SCALEWAY_ENV = {
  accessKey: "SCW_ACCESS_KEY",
  secretKey: "SCW_SECRET_KEY",
  projectId: "SCW_DEFAULT_PROJECT_ID",
} as const;

export const SCALEWAY_CREDENTIALS_HINT = `Create a Scaleway API key with InstancesFullAccess and BlockStorageFullAccess on your project at ${SCALEWAY_KEYS_URL}, then export ${SCALEWAY_ENV.accessKey}, ${SCALEWAY_ENV.secretKey} and ${SCALEWAY_ENV.projectId}.`;

const ScalewayErrorSchema = z.object({
  message: z.string().optional(),
  type: z.string().optional(),
});

export const ScalewayVolumeSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  size: z.number().optional(),
  volume_type: z.string(),
  state: z.string().optional(),
});
export type ScalewayVolume = z.infer<typeof ScalewayVolumeSchema>;

export const ScalewayServerSchema = z.object({
  id: z.string(),
  name: z.string(),
  state: z.string(),
  commercial_type: z.string().optional(),
  zone: z.string().optional(),
  tags: z.array(z.string()).optional(),
  volumes: z.record(z.string(), ScalewayVolumeSchema).optional(),
});
export type ScalewayServer = z.infer<typeof ScalewayServerSchema>;

export const ScalewaySnapshotSchema = z.object({
  id: z.string(),
  name: z.string(),
  state: z.string(),
  size: z.number().optional(),
  volume_type: z.string().optional(),
  creation_date: z.string().optional(),
  tags: z.array(z.string()).optional(),
});
export type ScalewaySnapshot = z.infer<typeof ScalewaySnapshotSchema>;

export const ScalewayProductServerSpecSchema = z.object({
  arch: z.string(),
  ncpus: z.number(),
  ram: z.number(),
  gpu: z.number().nullable().optional(),
  end_of_service: z.boolean().optional(),
  volumes_constraint: z
    .object({
      min_size: z.number().optional(),
      max_size: z.number().optional(),
    })
    .nullable()
    .optional(),
  per_volume_constraint: z
    .object({
      l_ssd: z
        .object({
          min_size: z.number().optional(),
          max_size: z.number().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});
export type ScalewayProductServerSpec = z.infer<typeof ScalewayProductServerSpecSchema>;

const ScalewayProductsServersResponseSchema = z.object({
  servers: z.record(z.string(), ScalewayProductServerSpecSchema),
});

const ScalewayAvailabilityResponseSchema = z.object({
  servers: z.record(
    z.string(),
    z.object({
      availability: z.string(),
    }),
  ),
});

/** A load balancer's state (`ready` once it works). */
const ScalewayLoadBalancerSchema = z.object({ id: z.string(), status: z.string() });

/** One backend server's last health check (`unknown` until the first one). */
const ScalewayBackendStatsSchema = z.object({
  ip: z.string(),
  last_health_check_status: z.string(),
});
export type ScalewayBackendStats = z.infer<typeof ScalewayBackendStatsSchema>;

/** A load balancer's certificate; its key is never in an answer. */
const ScalewayLbCertificateSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  /** SHA-1. */
  fingerprint: z.string().optional(),
  /** Why a certificate was refused. */
  status_details: z.string().nullish(),
});
export type ScalewayLbCertificate = z.infer<typeof ScalewayLbCertificateSchema>;

const ScalewayRetailPriceSchema = z.object({
  currency_code: z.string(),
  units: z.number(),
  nanos: z.number(),
});

export const ScalewayCatalogProductSchema = z.object({
  sku: z.string(),
  product: z.string().optional(),
  status: z.string().optional(),
  locality: z.object({ zone: z.string().optional() }).nullable().optional(),
  unit_of_measure: z
    .object({
      unit: z.string().optional(),
      size: z.number().optional(),
    })
    .nullable()
    .optional(),
  price: z
    .object({
      retail_price: ScalewayRetailPriceSchema.nullable().optional(),
    })
    .nullable()
    .optional(),
  properties: z
    .object({
      instance: z
        .object({
          offer_id: z.string().optional(),
          range: z.string().optional(),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});
export type ScalewayCatalogProduct = z.infer<typeof ScalewayCatalogProductSchema>;

const ScalewayCatalogPageSchema = z.object({
  products: z.array(ScalewayCatalogProductSchema),
  total_count: z.number().optional(),
});

export interface ScalewayCredentials {
  accessKey: string;
  secretKey: string;
  projectId: string;
}

/** Reads all three required Scaleway env vars (`SCW_ACCESS_KEY`, `SCW_SECRET_KEY`, `SCW_DEFAULT_PROJECT_ID`). */
export function readScalewayCredentials(
  env: Record<string, string | undefined> = process.env,
): ScalewayCredentials | undefined {
  const accessKey = env[SCALEWAY_ENV.accessKey]?.trim();
  const secretKey = env[SCALEWAY_ENV.secretKey]?.trim();
  const projectId = env[SCALEWAY_ENV.projectId]?.trim();
  if (!accessKey || !secretKey || !projectId) return undefined;
  return { accessKey, secretKey, projectId };
}

export interface ScalewayClientOptions {
  /** Scaleway credentials; omitted for unauthenticated public catalog endpoints. */
  credentials?: ScalewayCredentials;
  baseUrl?: string;
  fetch?: FetchLike;
  redactor?: ProviderRedactor;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxRetries?: number;
  maxPages?: number;
  userAgent?: string;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_PAGES = 50;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function backoffMs(attempt: number): number {
  return 500 * 2 ** attempt;
}

/** A resource of the Load Balancer API in `zone`. */
function lbPath(zone: string, kind: "lbs" | "certificates", id: string): string {
  return `/lb/v1/zones/${encodeURIComponent(zone)}/${kind}/${encodeURIComponent(id)}`;
}

/** Typed HTTP client for Scaleway Instance API v1, Load Balancer API v1 and Product Catalog API v2alpha1. */
export class ScalewayClient {
  readonly projectId: string | undefined;
  private readonly secretKey: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly redactor: ProviderRedactor;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxPages: number;
  private readonly userAgent: string;

  constructor(options: ScalewayClientOptions = {}) {
    this.secretKey = options.credentials?.secretKey?.trim() || undefined;
    this.projectId = options.credentials?.projectId?.trim() || undefined;
    this.baseUrl = (options.baseUrl ?? SCALEWAY_API_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    const redactor = options.redactor ?? new Redactor();
    if (this.secretKey !== undefined) redactor.addLiteral(this.secretKey, SCALEWAY_ENV.secretKey);
    if (options.credentials?.accessKey) {
      redactor.addLiteral(options.credentials.accessKey, SCALEWAY_ENV.accessKey);
    }
    this.redactor = redactor;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    this.userAgent = options.userAgent ?? "opscrew";
  }

  /** Probes instance read access for the configured project in `zone` (requires InstancesFullAccess). */
  async checkInstancesAccess(zone = "fr-par-1"): Promise<void> {
    const query = this.projectId
      ? `?project=${encodeURIComponent(this.projectId)}&per_page=1`
      : "?per_page=1";
    await this.requestJson(
      "GET",
      `/instance/v1/zones/${encodeURIComponent(zone)}/servers${query}`,
      z.object({ servers: z.array(z.unknown()) }),
    );
  }

  /** Probes security group read access for the configured project in `zone`. */
  async checkSecurityGroupsAccess(zone = "fr-par-1"): Promise<void> {
    const query = this.projectId
      ? `?project=${encodeURIComponent(this.projectId)}&per_page=1`
      : "?per_page=1";
    await this.requestJson(
      "GET",
      `/instance/v1/zones/${encodeURIComponent(zone)}/security_groups${query}`,
      z.object({ security_groups: z.array(z.unknown()) }),
    );
  }

  /** Public server hardware specs in `zone`; returns undefined for an unknown zone (HTTP 400/404). */
  async listProductServers(
    zone: string,
  ): Promise<Record<string, ScalewayProductServerSpec> | undefined> {
    return this.productPages(
      `/instance/v1/zones/${encodeURIComponent(zone)}/products/servers`,
      ScalewayProductsServersResponseSchema,
    );
  }

  /** Public server availability in `zone`; returns undefined for an unknown zone (HTTP 400/404). */
  async listProductAvailability(zone: string): Promise<Record<string, string> | undefined> {
    const servers = await this.productPages(
      `/instance/v1/zones/${encodeURIComponent(zone)}/products/servers/availability`,
      ScalewayAvailabilityResponseSchema,
    );
    return (
      servers &&
      Object.fromEntries(Object.entries(servers).map(([type, entry]) => [type, entry.availability]))
    );
  }

  /** Every page of a public list by server type; undefined for an unknown zone (HTTP 400/404). */
  private async productPages<T>(
    path: string,
    schema: z.ZodType<{ servers: Record<string, T> }>,
  ): Promise<Record<string, T> | undefined> {
    const out: Record<string, T> = {};
    const perPage = 100;
    for (let page = 1; page <= this.maxPages; page += 1) {
      const pagePath = `${path}?per_page=${perPage}&page=${page}`;
      const response = await this.send("GET", pagePath, undefined, {
        ignoreNotFoundOrBadZone: true,
      });
      if (response.status === 400 || response.status === 404) return undefined;
      const { servers } = await this.parseResponseJson("GET", pagePath, response, schema);
      Object.assign(out, servers);
      const count = Object.keys(servers).length;
      const total = response.headers.get("x-total-count");
      const done =
        count === 0 ||
        (total === null ? count < perPage : Object.keys(out).length >= Number(total));
      if (done) return out;
    }
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Scaleway pagination reached the limit of ${this.maxPages} pages for GET ${path}; refusing to return an incomplete list of server types.`,
    );
  }

  /** Public EUR retail pricing from Scaleway Product Catalog API v2alpha1 for `zone`. */
  async listPublicCatalogProducts(
    zone: string,
    productTypes?: string,
  ): Promise<ScalewayCatalogProduct[]> {
    const out: ScalewayCatalogProduct[] = [];
    const pageSize = 100;
    const baseQuery =
      `zone=${encodeURIComponent(zone)}&page_size=${pageSize}` +
      (productTypes ? `&product_types=${encodeURIComponent(productTypes)}` : "");
    for (let page = 1; ; page += 1) {
      const path = `/product-catalog/v2alpha1/public-catalog/products?${baseQuery}&page=${page}`;
      const result = await this.requestJson("GET", path, ScalewayCatalogPageSchema);
      out.push(...result.products);
      const total = result.total_count;
      const done =
        result.products.length === 0 ||
        result.products.length < pageSize ||
        (total !== undefined && out.length >= total);
      if (done) return out;
      if (page >= this.maxPages) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Scaleway catalog pagination reached the limit of ${this.maxPages} pages for zone ${zone}; refusing to return an incomplete catalog.`,
        );
      }
    }
  }

  async listServers(zone: string, tags?: string): Promise<ScalewayServer[]> {
    const params = new URLSearchParams();
    if (this.projectId) params.set("project", this.projectId);
    if (tags) params.set("tags", tags);
    return this.paginateInstance(
      `/instance/v1/zones/${encodeURIComponent(zone)}/servers`,
      params,
      "servers",
      ScalewayServerSchema,
    );
  }

  async getServer(zone: string, id: string): Promise<ScalewayServer> {
    const data = await this.requestJson(
      "GET",
      `/instance/v1/zones/${encodeURIComponent(zone)}/servers/${encodeURIComponent(id)}`,
      z.object({ server: ScalewayServerSchema }),
    );
    return data.server;
  }

  async serverAction(
    zone: string,
    id: string,
    action: "poweron" | "poweroff" | "reboot",
  ): Promise<void> {
    await this.requestVoid(
      "POST",
      `/instance/v1/zones/${encodeURIComponent(zone)}/servers/${encodeURIComponent(id)}/action`,
      { action },
    );
  }

  async updateServerVolumes(
    zone: string,
    id: string,
    volumes: Record<string, { id: string; boot?: boolean }>,
  ): Promise<ScalewayServer> {
    const data = await this.requestJson(
      "PATCH",
      `/instance/v1/zones/${encodeURIComponent(zone)}/servers/${encodeURIComponent(id)}`,
      z.object({ server: ScalewayServerSchema }),
      { volumes },
    );
    return data.server;
  }

  async createSnapshot(
    zone: string,
    input: {
      name: string;
      volume_id: string;
      volume_type: string;
      tags?: string[];
    },
  ): Promise<ScalewaySnapshot> {
    const data = await this.requestJson(
      "POST",
      `/instance/v1/zones/${encodeURIComponent(zone)}/snapshots`,
      z.object({ snapshot: ScalewaySnapshotSchema }),
      {
        ...input,
        ...(this.projectId ? { project: this.projectId } : {}),
      },
    );
    return data.snapshot;
  }

  async getSnapshot(zone: string, id: string): Promise<ScalewaySnapshot> {
    const data = await this.requestJson(
      "GET",
      `/instance/v1/zones/${encodeURIComponent(zone)}/snapshots/${encodeURIComponent(id)}`,
      z.object({ snapshot: ScalewaySnapshotSchema }),
    );
    return data.snapshot;
  }

  async listSnapshots(zone: string, tags?: string): Promise<ScalewaySnapshot[]> {
    const params = new URLSearchParams();
    if (this.projectId) params.set("project", this.projectId);
    if (tags) params.set("tags", tags);
    return this.paginateInstance(
      `/instance/v1/zones/${encodeURIComponent(zone)}/snapshots`,
      params,
      "snapshots",
      ScalewaySnapshotSchema,
    );
  }

  async deleteSnapshot(zone: string, id: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/instance/v1/zones/${encodeURIComponent(zone)}/snapshots/${encodeURIComponent(id)}`,
      undefined,
      { ignoreNotFound: true },
    );
  }

  async getLoadBalancer(zone: string, id: string): Promise<{ id: string; status: string }> {
    return this.requestJson("GET", lbPath(zone, "lbs", id), ScalewayLoadBalancerSchema);
  }

  /** Each backend server's last health check, as the load balancer's own machines report it. */
  async listBackendStats(zone: string, id: string): Promise<ScalewayBackendStats[]> {
    return this.paginateLb(
      `${lbPath(zone, "lbs", id)}/backend-stats`,
      "backend_servers_stats",
      ScalewayBackendStatsSchema,
    );
  }

  async listLoadBalancerCertificates(zone: string, id: string): Promise<ScalewayLbCertificate[]> {
    return this.paginateLb(
      `${lbPath(zone, "lbs", id)}/certificates`,
      "certificates",
      ScalewayLbCertificateSchema,
    );
  }

  async getLoadBalancerCertificate(zone: string, id: string): Promise<ScalewayLbCertificate> {
    return this.requestJson("GET", lbPath(zone, "certificates", id), ScalewayLbCertificateSchema);
  }

  /** Uploads a custom certificate to one load balancer; `certificate_chain` holds its key too. */
  async createLoadBalancerCertificate(
    zone: string,
    id: string,
    input: { name: string; certificate_chain: string },
  ): Promise<ScalewayLbCertificate> {
    this.redactor.addLiteral(input.certificate_chain, "load balancer certificate");
    return this.requestJson(
      "POST",
      `${lbPath(zone, "lbs", id)}/certificates`,
      ScalewayLbCertificateSchema,
      { name: input.name, custom_certificate: { certificate_chain: input.certificate_chain } },
    );
  }

  /** False when it was gone already. */
  async deleteLoadBalancerCertificate(zone: string, id: string): Promise<boolean> {
    const response = await this.send("DELETE", lbPath(zone, "certificates", id), undefined, {
      ignoreNotFound: true,
    });
    return response.status !== 404;
  }

  private async paginateLb<T extends z.ZodTypeAny>(
    path: string,
    listKey: string,
    itemSchema: T,
  ): Promise<z.infer<T>[]> {
    const out: z.infer<T>[] = [];
    const envelope = z.object({ [listKey]: z.array(itemSchema), total_count: z.number() });
    for (let page = 1; page <= this.maxPages; page += 1) {
      const result = await this.requestJson("GET", `${path}?page=${page}&page_size=100`, envelope);
      const items = (result[listKey] ?? []) as z.infer<T>[];
      out.push(...items);
      if (items.length === 0 || out.length >= Number(result.total_count)) return out;
    }
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Scaleway pagination reached the limit of ${this.maxPages} pages for GET ${path}.`,
    );
  }

  async createVolumeFromSnapshot(
    zone: string,
    input: { name: string; volume_type: string; base_snapshot: string },
  ): Promise<ScalewayVolume> {
    const data = await this.requestJson(
      "POST",
      `/instance/v1/zones/${encodeURIComponent(zone)}/volumes`,
      z.object({ volume: ScalewayVolumeSchema }),
      {
        ...input,
        ...(this.projectId ? { project: this.projectId } : {}),
      },
    );
    return data.volume;
  }

  async getVolume(zone: string, id: string): Promise<ScalewayVolume> {
    const data = await this.requestJson(
      "GET",
      `/instance/v1/zones/${encodeURIComponent(zone)}/volumes/${encodeURIComponent(id)}`,
      z.object({ volume: ScalewayVolumeSchema }),
    );
    return data.volume;
  }

  async deleteVolume(zone: string, id: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/instance/v1/zones/${encodeURIComponent(zone)}/volumes/${encodeURIComponent(id)}`,
      undefined,
      { ignoreNotFound: true },
    );
  }

  private async paginateInstance<T extends z.ZodTypeAny>(
    path: string,
    baseParams: URLSearchParams,
    listKey: string,
    itemSchema: T,
  ): Promise<z.infer<T>[]> {
    const out: z.infer<T>[] = [];
    const perPage = 100;
    const envelope = z.object({
      [listKey]: z.array(itemSchema),
      total_count: z.number().optional(),
    });
    for (let page = 1; ; page += 1) {
      const params = new URLSearchParams(baseParams);
      params.set("page", String(page));
      params.set("per_page", String(perPage));
      const fullPath = `${path}?${params.toString()}`;
      const result = await this.requestJson("GET", fullPath, envelope);
      const items = (result[listKey] ?? []) as z.infer<T>[];
      out.push(...items);
      const total = result.total_count as number | undefined;
      const done =
        items.length === 0 ||
        items.length < perPage ||
        (total !== undefined && out.length >= total);
      if (done) return out;
      if (page >= this.maxPages) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Scaleway pagination reached the limit of ${this.maxPages} pages for GET ${path}; refusing to return an incomplete inventory.`,
          { hint: "Check your Scaleway project inventory or narrow the query." },
        );
      }
    }
  }

  private async requestJson<T extends z.ZodTypeAny>(
    method: string,
    path: string,
    schema: T,
    body?: unknown,
  ): Promise<z.infer<T>> {
    const response = await this.send(method, path, body);
    return this.parseResponseJson(method, path, response, schema);
  }

  private async parseResponseJson<T extends z.ZodTypeAny>(
    method: string,
    path: string,
    response: Response,
    schema: T,
  ): Promise<z.infer<T>> {
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Scaleway API returned invalid JSON for ${method} ${path}.`,
      );
    }
    const checked = schema.safeParse(parsed);
    if (!checked.success) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Unexpected Scaleway API response for ${method} ${path}: ${checked.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    return checked.data;
  }

  private async requestVoid(
    method: string,
    path: string,
    body?: unknown,
    options?: { ignoreNotFound?: boolean },
  ): Promise<void> {
    await this.send(method, path, body, options);
  }

  private async send(
    method: string,
    path: string,
    body?: unknown,
    options?: { ignoreNotFound?: boolean; ignoreNotFoundOrBadZone?: boolean },
  ): Promise<Response> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": this.userAgent,
    };
    if (this.secretKey) headers["X-Auth-Token"] = this.secretKey;
    if (body !== undefined) headers["Content-Type"] = "application/json";

    // Only idempotent reads may be retried; mutations never replay on ambiguous outcomes.
    const safeToRetry = method === "GET" || method === "HEAD";
    const maxRetries = safeToRetry ? this.maxRetries : 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (safeToRetry && attempt < maxRetries) {
          await this.sleep(backoffMs(attempt));
          continue;
        }
        if (!safeToRetry) {
          throw new OpsCrewError(
            "PROVIDER_ERROR",
            `Scaleway ${method} ${path} failed before a response was received; the outcome on Scaleway is unknown and the request was not retried.`,
            {
              hint: "Check existing resources in the Scaleway Console before retrying to avoid duplicate billable resources or repeated actions.",
              cause: err,
            },
          );
        }
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Could not reach the Scaleway API (${method} ${path}).`,
          { cause: err },
        );
      }

      if (response.ok) return response;
      if (response.status === 404 && options?.ignoreNotFound) return response;
      if (
        (response.status === 400 || response.status === 404) &&
        options?.ignoreNotFoundOrBadZone
      ) {
        return response;
      }

      if (safeToRetry && RETRYABLE_STATUSES.has(response.status) && attempt < maxRetries) {
        const retryAfterSec = Number(response.headers.get("retry-after"));
        const delayMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 10_000)
            : backoffMs(attempt);
        await this.sleep(delayMs);
        continue;
      }

      if (!safeToRetry && response.status >= 500) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Scaleway returned HTTP ${response.status} for ${method} ${path}; the outcome on Scaleway is unknown and the request was not retried.`,
          {
            hint: "Check existing resources in the Scaleway Console before retrying to avoid duplicate billable resources or repeated actions.",
          },
        );
      }

      const raw = await response.text().catch(() => "");
      const redact = (text: string) =>
        this.secretKey
          ? this.redactor.redact(text).replaceAll(this.secretKey, "[REDACTED]")
          : this.redactor.redact(text);
      let detail = `HTTP ${response.status}`;
      try {
        const parsed = ScalewayErrorSchema.safeParse(JSON.parse(raw));
        if (parsed.success && parsed.data.message) detail = parsed.data.message;
      } catch {
        // Redacted before the cut, so a cut can never split a secret.
        if (raw.trim().length > 0) detail = redact(raw.trim()).slice(0, 200);
      }
      const safeDetail = redact(detail);

      if (response.status === 401) {
        throw new OpsCrewError(
          "CREDENTIALS_INVALID",
          `Scaleway rejected ${SCALEWAY_ENV.secretKey}: ${safeDetail}`,
          { hint: SCALEWAY_CREDENTIALS_HINT },
        );
      }
      if (response.status === 403) {
        throw new OpsCrewError(
          "CREDENTIALS_INVALID",
          `Scaleway denied access (${method} ${path}): ${safeDetail}`,
          {
            hint: `Ensure the Scaleway API key has InstancesFullAccess on project ${this.projectId ?? SCALEWAY_ENV.projectId} at ${SCALEWAY_KEYS_URL}.`,
          },
        );
      }
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Scaleway API error (${method} ${path}, HTTP ${response.status}): ${safeDetail}`,
      );
    }

    throw new OpsCrewError("PROVIDER_ERROR", `Scaleway API request failed (${method} ${path}).`);
  }
}
