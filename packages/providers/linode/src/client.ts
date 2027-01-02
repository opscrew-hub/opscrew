import type { FetchLike, ProviderRedactor } from "@opscrew/contracts";
import { OpsCrewError, Redactor } from "@opscrew/core";
import { z } from "zod";

export const LINODE_API_URL = "https://api.linode.com/v4";
export const LINODE_TOKEN_ENV = "LINODE_TOKEN";
export const LINODE_TOKEN_URL = "https://cloud.linode.com/profile/tokens";

export const LINODE_TOKEN_HINT = `Create a Personal Access Token at ${LINODE_TOKEN_URL} with Linodes (Read/Write), Firewalls (Read/Write), Images (Read/Write) and Account (Read Only), and with NodeBalancers (Read/Write) for an app with a load balancer, then export ${LINODE_TOKEN_ENV}.`;

const LinodeErrorEnvelopeSchema = z.object({
  errors: z.array(z.object({ reason: z.string(), field: z.string().optional() })).optional(),
});

export const LinodeProfileSchema = z.object({
  username: z.string(),
  email: z.string().optional(),
});
export type LinodeProfile = z.infer<typeof LinodeProfileSchema>;

const NullablePricePairSchema = z.object({
  hourly: z.number().nullable().optional(),
  monthly: z.number().nullable().optional(),
});

export const LinodeTypeSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  class: z.string(),
  vcpus: z.number(),
  memory: z.number(),
  disk: z.number(),
  price: NullablePricePairSchema,
  region_prices: z
    .array(
      z.object({
        id: z.string(),
        hourly: z.number().nullable().optional(),
        monthly: z.number().nullable().optional(),
      }),
    )
    .optional(),
  addons: z
    .object({
      backups: z
        .object({
          price: NullablePricePairSchema.optional(),
          region_prices: z.array(NullablePricePairSchema.extend({ id: z.string() })).optional(),
        })
        .optional(),
    })
    .optional(),
});
export type LinodeType = z.infer<typeof LinodeTypeSchema>;

export const LinodeRegionSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  country: z.string().optional(),
  status: z.string().optional(),
  site_type: z.string().optional(),
  capabilities: z.array(z.string()).optional(),
});
export type LinodeRegion = z.infer<typeof LinodeRegionSchema>;

export const LinodeRegionAvailabilitySchema = z.object({
  region: z.string(),
  plan: z.string(),
  available: z.boolean(),
});
export type LinodeRegionAvailability = z.infer<typeof LinodeRegionAvailabilitySchema>;

export const LinodeInstanceSchema = z.object({
  id: z.number(),
  label: z.string(),
  status: z.string(),
  region: z.string().optional(),
  type: z.string().optional(),
  tags: z.array(z.string()).optional(),
  /** `legacy_config` or `linode`; only the first can have a private IPv4 address. */
  interface_generation: z.string().nullable().optional(),
});
export type LinodeInstance = z.infer<typeof LinodeInstanceSchema>;

export const LinodeDiskSchema = z.object({
  id: z.number(),
  label: z.string(),
  status: z.string(),
  size: z.number(),
  filesystem: z.string(),
});
export type LinodeDisk = z.infer<typeof LinodeDiskSchema>;

const LinodeDeviceSlotSchema = z
  .object({
    disk_id: z.number().nullable().optional(),
    volume_id: z.number().nullable().optional(),
  })
  .nullable()
  .optional();

export const LinodeConfigSchema = z.object({
  id: z.number(),
  label: z.string().optional(),
  root_device: z.string().nullable().optional(),
  devices: z.record(z.string(), LinodeDeviceSlotSchema).nullable().optional(),
  /** `network`: Network Helper, which sets the Linode's addresses up at each boot. */
  helpers: z.object({ network: z.boolean().optional() }).nullable().optional(),
});
export type LinodeConfig = z.infer<typeof LinodeConfigSchema>;

export const LinodeImageSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().nullable().optional(),
  status: z.string(),
  size: z.number(),
  created: z.string().optional(),
  is_public: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
});
export type LinodeImage = z.infer<typeof LinodeImageSchema>;

const NodeBalancerConfigSchema = z.object({ id: z.number(), port: z.number().optional() });
export type NodeBalancerConfig = z.infer<typeof NodeBalancerConfigSchema>;

const NodeBalancerNodeSchema = z.object({
  /** `<private IPv4>:<port>`. */
  address: z.string(),
  /** `UP`, `DOWN`, or `unknown` before the first check. */
  status: z.string(),
});
export type NodeBalancerNode = z.infer<typeof NodeBalancerNodeSchema>;

function pagedSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    data: z.array(item),
    page: z.number().optional(),
    pages: z.number().optional(),
    results: z.number().optional(),
  });
}

export interface LinodeClientOptions {
  /** Personal Access Token (`LINODE_TOKEN`); omitted for unauthenticated public endpoints. */
  token?: string;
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

/** Reads `LINODE_TOKEN` from `env`, trimming whitespace; returns undefined when unset. */
export function readLinodeToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[LINODE_TOKEN_ENV]?.trim();
  return value && value.length > 0 ? value : undefined;
}

/** Typed HTTP client for the Akamai Cloud (Linode) API v4 (`https://api.linode.com/v4`). */
export class LinodeClient {
  private readonly token: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly redactor: ProviderRedactor;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxPages: number;
  private readonly userAgent: string;

  constructor(options: LinodeClientOptions = {}) {
    this.token = options.token?.trim() || undefined;
    this.baseUrl = (options.baseUrl ?? LINODE_API_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    const redactor = options.redactor ?? new Redactor();
    if (this.token !== undefined) redactor.addLiteral(this.token, LINODE_TOKEN_ENV);
    this.redactor = redactor;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    this.userAgent = options.userAgent ?? "opscrew";
  }

  async getProfile(): Promise<LinodeProfile> {
    return this.requestJson("GET", "/profile", LinodeProfileSchema);
  }

  async checkFirewallsAccess(): Promise<void> {
    await this.requestJson("GET", "/networking/firewalls?page_size=25", pagedSchema(z.unknown()));
  }

  async checkInstancesAccess(): Promise<void> {
    await this.requestJson("GET", "/linode/instances?page_size=25", pagedSchema(z.unknown()));
  }

  async listTypes(): Promise<LinodeType[]> {
    return this.paginate("/linode/types", LinodeTypeSchema);
  }

  async listRegions(): Promise<LinodeRegion[]> {
    return this.paginate("/regions", LinodeRegionSchema);
  }

  async listRegionAvailability(region?: string): Promise<LinodeRegionAvailability[]> {
    if (region !== undefined) {
      const path = `/regions/${encodeURIComponent(region)}/availability`;
      const response = await this.send("GET", path, undefined, undefined, { ignoreNotFound: true });
      if (response.status === 404) return [];
      return this.parseResponseJson("GET", path, response, z.array(LinodeRegionAvailabilitySchema));
    }
    return this.paginate("/regions/availability", LinodeRegionAvailabilitySchema);
  }

  async listInstances(filter?: Record<string, unknown>): Promise<LinodeInstance[]> {
    return this.paginate("/linode/instances", LinodeInstanceSchema, filter);
  }

  async getInstance(id: string | number): Promise<LinodeInstance> {
    return this.requestJson(
      "GET",
      `/linode/instances/${encodeURIComponent(String(id))}`,
      LinodeInstanceSchema,
    );
  }

  async listInstanceDisks(id: string | number): Promise<LinodeDisk[]> {
    return this.paginate(
      `/linode/instances/${encodeURIComponent(String(id))}/disks`,
      LinodeDiskSchema,
    );
  }

  async listInstanceConfigs(id: string | number): Promise<LinodeConfig[]> {
    return this.paginate(
      `/linode/instances/${encodeURIComponent(String(id))}/configs`,
      LinodeConfigSchema,
    );
  }

  async listNodeBalancerConfigs(id: string | number): Promise<NodeBalancerConfig[]> {
    return this.paginate(
      `/nodebalancers/${encodeURIComponent(String(id))}/configs`,
      NodeBalancerConfigSchema,
    );
  }

  async listNodeBalancerNodes(
    id: string | number,
    configId: string | number,
  ): Promise<NodeBalancerNode[]> {
    return this.paginate(
      `/nodebalancers/${encodeURIComponent(String(id))}/configs/${encodeURIComponent(String(configId))}/nodes`,
      NodeBalancerNodeSchema,
    );
  }

  async shutdownInstance(id: string | number): Promise<void> {
    await this.requestVoid("POST", `/linode/instances/${encodeURIComponent(String(id))}/shutdown`);
  }

  async bootInstance(id: string | number): Promise<void> {
    await this.requestVoid("POST", `/linode/instances/${encodeURIComponent(String(id))}/boot`);
  }

  async rebootInstance(id: string | number): Promise<void> {
    await this.requestVoid("POST", `/linode/instances/${encodeURIComponent(String(id))}/reboot`);
  }

  async rebuildInstance(
    id: string | number,
    input: { image: string; root_pass: string },
  ): Promise<LinodeInstance> {
    return this.requestJson(
      "POST",
      `/linode/instances/${encodeURIComponent(String(id))}/rebuild`,
      LinodeInstanceSchema,
      input,
    );
  }

  async createImage(input: {
    disk_id: number;
    label: string;
    description?: string;
    cloud_init?: boolean;
    tags?: string[];
  }): Promise<LinodeImage> {
    return this.requestJson("POST", "/images", LinodeImageSchema, input);
  }

  async getImage(id: string): Promise<LinodeImage> {
    return this.requestJson("GET", `/images/${encodeURIComponent(id)}`, LinodeImageSchema);
  }

  async listPrivateImages(): Promise<LinodeImage[]> {
    return this.paginate("/images", LinodeImageSchema, { is_public: false });
  }

  async deleteImage(id: string): Promise<void> {
    await this.requestVoid("DELETE", `/images/${encodeURIComponent(id)}`, undefined, {
      ignoreNotFound: true,
    });
  }

  private async paginate<T extends z.ZodTypeAny>(
    path: string,
    itemSchema: T,
    filter?: Record<string, unknown>,
  ): Promise<z.infer<T>[]> {
    const out: z.infer<T>[] = [];
    const schema = pagedSchema(itemSchema);
    let page = 1;
    let totalPages = 1;
    for (;;) {
      const separator = path.includes("?") ? "&" : "?";
      const pagePath = `${path}${separator}page=${page}&page_size=100`;
      const result = await this.requestJson("GET", pagePath, schema, undefined, filter);
      out.push(...result.data);
      totalPages = result.pages ?? 1;
      if (page >= totalPages) return out;
      if (page >= this.maxPages) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Linode pagination reached the limit of ${this.maxPages} pages (of ${totalPages}) for GET ${path}; refusing to return an incomplete inventory.`,
          { hint: "Check your Linode account inventory or narrow the query." },
        );
      }
      page += 1;
    }
  }

  private async requestJson<T extends z.ZodTypeAny>(
    method: string,
    path: string,
    schema: T,
    body?: unknown,
    filter?: Record<string, unknown>,
  ): Promise<z.infer<T>> {
    const response = await this.send(method, path, body, filter);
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
        `Linode API returned invalid JSON for ${method} ${path}.`,
      );
    }
    const checked = schema.safeParse(parsed);
    if (!checked.success) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Unexpected Linode API response for ${method} ${path}: ${checked.error.issues.map((i) => i.message).join("; ")}`,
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
    await this.send(method, path, body, undefined, options);
  }

  private async send(
    method: string,
    path: string,
    body?: unknown,
    filter?: Record<string, unknown>,
    options?: { ignoreNotFound?: boolean },
  ): Promise<Response> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": this.userAgent,
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (filter !== undefined) headers["X-Filter"] = JSON.stringify(filter);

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
            `Linode ${method} ${path} failed before a response was received; the outcome on Linode is unknown and the request was not retried.`,
            {
              hint: "Check existing resources in Akamai Cloud Manager before retrying to avoid duplicate billable resources or repeated actions.",
              cause: err,
            },
          );
        }
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Could not reach the Linode API (${method} ${path}).`,
          {
            cause: err,
          },
        );
      }

      if (response.ok) return response;
      if (response.status === 404 && options?.ignoreNotFound) return response;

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
          `Linode returned HTTP ${response.status} for ${method} ${path}; the outcome on Linode is unknown and the request was not retried.`,
          {
            hint: "Check existing resources in Akamai Cloud Manager before retrying to avoid duplicate billable resources or repeated actions.",
          },
        );
      }

      const raw = await response.text().catch(() => "");
      const redact = (text: string) =>
        this.token
          ? this.redactor.redact(text).replaceAll(this.token, "[REDACTED]")
          : this.redactor.redact(text);
      let detail = `HTTP ${response.status}`;
      try {
        const parsed = LinodeErrorEnvelopeSchema.safeParse(JSON.parse(raw));
        if (parsed.success && parsed.data.errors && parsed.data.errors.length > 0) {
          detail = parsed.data.errors.map((e) => e.reason).join("; ");
        }
      } catch {
        // Redacted before the cut, so a cut can never split a secret.
        if (raw.trim().length > 0) detail = redact(raw.trim()).slice(0, 200);
      }
      const safeDetail = redact(detail);

      if (response.status === 401) {
        throw new OpsCrewError(
          "CREDENTIALS_INVALID",
          `Linode rejected ${LINODE_TOKEN_ENV}: ${safeDetail}`,
          { hint: LINODE_TOKEN_HINT },
        );
      }
      if (response.status === 403) {
        throw new OpsCrewError(
          "CREDENTIALS_INVALID",
          `Linode denied access (${method} ${path}): ${safeDetail}`,
          {
            hint: `Ensure ${LINODE_TOKEN_ENV} has Linodes (Read/Write), Firewalls (Read/Write), Images (Read/Write) and Account (Read Only) scopes, and NodeBalancers (Read/Write) for a load balancer, at ${LINODE_TOKEN_URL}.`,
          },
        );
      }
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `Linode API error (${method} ${path}, HTTP ${response.status}): ${safeDetail}`,
      );
    }

    throw new OpsCrewError("PROVIDER_ERROR", `Linode API request failed (${method} ${path}).`);
  }
}
