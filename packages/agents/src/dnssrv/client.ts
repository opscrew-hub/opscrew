/**
 * OpsCrew Managed DNS (`dns.provider: "dnssrv"`, #187): the typed client of its record API, as
 * locked on #187. It reads the zone and its records and replaces or deletes the records OpsCrew
 * manages at one hostname (A, AAAA and CAA, or CNAME and ALIAS at an edge proxy); every write is
 * made by a records plan approved by its hash ({@link ./records}). The management token comes from
 * `OPSCREW_DNSSRV_TOKEN` only, is added to the redactor before any call, and never reaches a plan, a
 * file, a log or an audit entry.
 */
import type { FetchLike } from "@opscrew/contracts";
import { OpsCrewError, type Redactor } from "@opscrew/core";
import { z } from "zod";

/** The API's base URL when `OPSCREW_DNSSRV_URL` is not set. */
export const DNSSRV_DEFAULT_URL = "https://app.opscrew.dev/m/dnssrv";

/** The TTL of the records OpsCrew writes, in seconds; a retarget's cutover lowers it to 60. */
export const DNSSRV_STANDARD_TTL = 300;

/** The records' TTL while a move switches the app to another server (`opscrew retarget`). */
export const DNSSRV_CUTOVER_TTL = 60;

/** A record type OpsCrew manages in OpsCrew Managed DNS. */
export type DnssrvRecordType = "A" | "AAAA" | "CNAME" | "ALIAS" | "CAA";

/**
 * The types a replace with `types` takes the place of, besides those (#599): what can't stand
 * beside them.
 */
export function replacedTypes(types: readonly DnssrvRecordType[]): DnssrvRecordType[] {
  if (types.includes("CNAME")) return ["A", "AAAA", "ALIAS", "CAA"];
  if (types.includes("ALIAS")) return ["A", "AAAA", "CNAME"];
  return types.includes("A") || types.includes("AAAA") ? ["CNAME", "ALIAS"] : [];
}

/** One record of a hostname's record set, as OpsCrew writes it. */
export interface DnssrvRecordSet {
  type: DnssrvRecordType;
  content: string;
  ttl: number;
}

const RecordSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  fqdn: z.string().min(1),
  // Any type the zone holds (TXT, MX, CNAME, …): OpsCrew manages {@link DnssrvRecordType} only.
  type: z.string().min(1),
  content: z.string(),
  ttl: z.number().int().min(1),
  managedBy: z.string(),
});

/** A record as the API lists it; `managedBy` is `opscrew` for the records OpsCrew may change. */
export type DnssrvRecord = z.infer<typeof RecordSchema>;

/** A refusal from OpsCrew Managed DNS, with its HTTP status and the API's error code. */
export class DnssrvApiError extends OpsCrewError {
  /** The service's own words, redacted. */
  readonly said: string | undefined;
  constructor(
    code: ConstructorParameters<typeof OpsCrewError>[0],
    message: string,
    readonly status: number,
    readonly apiCode: string | undefined,
    options: { hint: string; said?: string | undefined },
  ) {
    super(code, message, { hint: options.hint });
    this.said = options.said;
  }
}

/**
 * The API's base URL from `OPSCREW_DNSSRV_URL`, checked before the token is ever sent: HTTPS (HTTP
 * only to this computer), no user name or password, no query or fragment.
 */
function dnssrvBase(raw: string | undefined): string {
  const value = raw?.trim() || DNSSRV_DEFAULT_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidUrl(value);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    !(url.protocol === "https:" || (url.protocol === "http:" && local)) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw invalidUrl(value);
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

function invalidUrl(value: string): OpsCrewError {
  return new OpsCrewError(
    "INVALID_INPUT",
    `OPSCREW_DNSSRV_URL (${value.replace(/\/\/[^/@]*@/, "//…@")}) is not an HTTPS address OpsCrew sends its token to. Nothing was sent.`,
    {
      hint: "Set OPSCREW_DNSSRV_URL to an https:// address with no user name, query or fragment (http:// only for localhost), or unset it for the default, then run the command again.",
    },
  );
}

const ZoneSchema = z.object({
  zone: z.string().min(1),
  status: z.enum(["pending_verification", "pending_delegation", "active", "suspended"]),
  nameservers: z.array(z.string()),
  // The record types a CLI token may write (#599); an older service doesn't say, and takes only
  // A, AAAA and CAA.
  recordTypes: z.array(z.string()).optional(),
});

/** A zone in OpsCrew Managed DNS. */
export type DnssrvZone = z.infer<typeof ZoneSchema>;

const RecordsSchema = z.object({ zone: z.string(), records: z.array(RecordSchema) });
const ReplacedSchema = z.object({ ok: z.literal(true) });
const DeletedSchema = z.object({ ok: z.literal(true), deleted: z.number().int().min(0) });
const ErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

/** The record API of OpsCrew Managed DNS. */
export interface DnssrvClient {
  /** The zone (its apex name), its status and its name servers. */
  zone(zone: string): Promise<DnssrvZone>;
  /**
   * The zone's records of the types OpsCrew manages, or one hostname's of any type. The answer is
   * never split: the service lists the whole zone at once and has no pages to ask for. One that ever
   * pages has to be read to its last page here, since names an app left are looked for in this list.
   */
  records(zone: string, hostname?: string): Promise<DnssrvRecord[]>;
  /**
   * Replaces the OpsCrew-managed records of the types in `records` at `hostname`, and in the same
   * step those that can't stand beside them: a CNAME (alone in its call) takes the place of every
   * other one, an ALIAS (alone too) that of A, AAAA and CNAME, and A or AAAA that of CNAME and
   * ALIAS. Refused (409): a record in the way that OpsCrew did not create, and beside a CNAME any
   * record of another type, the project's own TXT or MX included. Refused (403): a CNAME at
   * `_acme-challenge.<name>` while another project holds a hostname below that name.
   */
  replace(zone: string, hostname: string, records: readonly DnssrvRecordSet[]): Promise<void>;
  /** Deletes the OpsCrew-managed records of `types` (every type it manages without) at `hostname`. */
  remove(zone: string, hostname: string, types?: readonly DnssrvRecordType[]): Promise<number>;
}

/**
 * The client for the environment's `OPSCREW_DNSSRV_URL` (the default without it) and
 * `OPSCREW_DNSSRV_TOKEN`. A missing token stops with `CREDENTIALS_MISSING` at the first call, before
 * anything is sent.
 */
export function createDnssrvClient(deps: {
  fetch: FetchLike;
  env: Readonly<Record<string, string | undefined>>;
  redactor: Pick<Redactor, "addLiteral" | "redact">;
}): DnssrvClient {
  const token = deps.env.OPSCREW_DNSSRV_TOKEN?.trim() ?? "";
  if (token !== "") deps.redactor.addLiteral(token, "OPSCREW_DNSSRV_TOKEN");

  async function call<T>(
    zone: string,
    method: "GET" | "PUT" | "DELETE",
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
  ): Promise<T> {
    const base = dnssrvBase(deps.env.OPSCREW_DNSSRV_URL);
    if (token === "") {
      throw new OpsCrewError(
        "CREDENTIALS_MISSING",
        `OPSCREW_DNSSRV_TOKEN is not set, so OpsCrew can't reach ${zone} in OpsCrew Managed DNS. Nothing was changed.`,
        {
          hint: "Create a CLI token for the zone in the OpsCrew dashboard, set OPSCREW_DNSSRV_TOKEN to it in your terminal, then run the command again.",
        },
      );
    }
    let response: Response;
    try {
      response = await deps.fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        deps.redactor.redact(
          `OpsCrew could not reach OpsCrew Managed DNS at ${base} (${error instanceof Error ? error.message : String(error)}). Nothing was changed.`,
        ),
        {
          hint: "Check your connection (and OPSCREW_DNSSRV_URL if you set it), then run the command again.",
        },
      );
    }
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text === "" ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (!response.ok) throw refusal(zone, response.status, parsed, deps.redactor);
    const result = schema.safeParse(parsed);
    if (!result.success) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `OpsCrew Managed DNS answered ${method} ${path} in a shape OpsCrew does not know, so OpsCrew did not use it. Nothing was changed.`,
        { hint: "Update OpsCrew (npx opscrew@latest), then run the command again." },
      );
    }
    return result.data;
  }

  const zonePath = (zone: string) => `/cli/zones/${encodeURIComponent(zone)}`;
  return {
    zone: (zone) => call(zone, "GET", zonePath(zone), ZoneSchema),
    records: async (zone, hostname) =>
      (
        await call(
          zone,
          "GET",
          `${zonePath(zone)}/records${hostname === undefined ? "" : `?hostname=${encodeURIComponent(hostname)}`}`,
          RecordsSchema,
        )
      ).records,
    replace: async (zone, hostname, records) => {
      await call(zone, "PUT", `${zonePath(zone)}/records`, ReplacedSchema, { hostname, records });
    },
    remove: async (zone, hostname, types) =>
      (
        await call(zone, "DELETE", `${zonePath(zone)}/records`, DeletedSchema, {
          hostname,
          ...(types === undefined ? {} : { types }),
        })
      ).deleted,
  };
}

/** The plain-English error for a refused call, with what to do next. */
function refusal(
  zone: string,
  status: number,
  body: unknown,
  redactor: Pick<Redactor, "redact">,
): DnssrvApiError {
  const parsed = ErrorSchema.safeParse(body);
  const said = parsed.success ? redactor.redact(parsed.data.error.message) : undefined;
  const code = parsed.success ? parsed.data.error.code : undefined;
  const because = said === undefined ? "" : ` (${said})`;
  const fail = (
    errorCode: ConstructorParameters<typeof OpsCrewError>[0],
    message: string,
    options: { hint: string },
  ) => new DnssrvApiError(errorCode, message, status, code, { ...options, said });
  if (status === 401) {
    return fail(
      "CREDENTIALS_INVALID",
      `OPSCREW_DNSSRV_TOKEN was refused by OpsCrew Managed DNS${because}. Nothing was changed.`,
      {
        hint: "Create a new CLI token for the zone in the OpsCrew dashboard, set OPSCREW_DNSSRV_TOKEN to it, then run the command again.",
      },
    );
  }
  if (status === 403) {
    return fail(
      "PHASE_PRECONDITION",
      code === "project_read_only"
        ? `The OpsCrew project that holds ${zone} is read-only, so OpsCrew Managed DNS refused the change${because}. Nothing was changed.`
        : `OPSCREW_DNSSRV_TOKEN may not change ${zone} in OpsCrew Managed DNS${because}. Nothing was changed.`,
      {
        hint:
          code === "project_read_only"
            ? "Reactivate the project in the OpsCrew dashboard (its plan or billing), then run the command again."
            : `Create a CLI token for ${zone} in the OpsCrew dashboard, set OPSCREW_DNSSRV_TOKEN to it, then run the command again.${code === "hostname_not_allowed" ? " If another project holds the hostname, detach it there first." : ""}`,
      },
    );
  }
  if (status === 404) {
    return fail(
      "PHASE_PRECONDITION",
      `${zone} is not in OpsCrew Managed DNS for this token${because}. Nothing was changed.`,
      {
        hint: `Add ${zone} in the OpsCrew dashboard (Managed DNS), or set dns.zone in opscrew/plan.yaml to the zone's apex, then run the command again.`,
      },
    );
  }
  if (status === 409) {
    return fail(
      "PHASE_PRECONDITION",
      `A record at that name in ${zone} is one OpsCrew did not create, so OpsCrew Managed DNS refused to replace it${because}. Nothing was changed.`,
      {
        hint: "Delete or rename that record in the OpsCrew dashboard if the app should use the name, then run the command again.",
      },
    );
  }
  return fail(
    "PROVIDER_ERROR",
    status === 429
      ? `OpsCrew Managed DNS is limiting requests right now${because}. Nothing was changed. Try again in a minute.`
      : `OpsCrew Managed DNS answered HTTP ${status}${because}. Nothing was changed.`,
    { hint: "Run the command again; if it keeps failing, check the OpsCrew status page." },
  );
}
