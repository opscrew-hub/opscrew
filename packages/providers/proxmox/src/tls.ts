import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { fingerprintSha256, OpsCrewError } from "@opscrew/core";

/** Environment variables read by the Proxmox VE client and Terraform provider. */
export const PROXMOX_ENV = {
  endpoint: "PROXMOX_VE_ENDPOINT",
  apiToken: "PROXMOX_VE_API_TOKEN",
  caFile: "PROXMOX_VE_CA_FILE",
  insecure: "PROXMOX_VE_INSECURE",
} as const;

/** Guide section explaining Proxmox VE TLS setup (ACME or trusted cluster CA). */
export const PROXMOX_TLS_GUIDE = "docs/guide/proxmox.md#tls";

/** Which certificate trust policy the Proxmox VE transport enforces. */
export type ProxmoxTlsTrust =
  | { mode: "public-roots" }
  | { mode: "pinned-ca"; caFile: string; caFingerprintSha256: string };

/** One HTTP request sent through a {@link ProxmoxTransport}. */
export interface ProxmoxTransportRequest {
  url: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  /** Aborts the request (core's `requestJson` gives each attempt its own timeout). */
  signal?: AbortSignal;
}

/** One HTTP response returned by a {@link ProxmoxTransport}. */
export interface ProxmoxTransportResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
}

/**
 * Injected HTTP transport for Proxmox VE API calls. Production uses
 * {@link createHttpsProxmoxTransport} (`node:https` with strict certificate verification);
 * tests inject a fake transport so no call touches the network.
 */
export type ProxmoxTransport = (
  request: ProxmoxTransportRequest,
) => Promise<ProxmoxTransportResponse>;

/** Error tagged when a transport attempt exceeded its per-request timeout. */
export class ProxmoxTransportTimeoutError extends Error {
  readonly timedOut = true;
  constructor(timeoutMs: number) {
    super(`Proxmox VE request timed out after ${timeoutMs}ms.`);
    this.name = "ProxmoxTransportTimeoutError";
  }
}

/**
 * Refuses `PROXMOX_VE_INSECURE` when set to anything other than `false` or `0` (or empty/unset).
 * OpenTofu/Terraform inherits the environment and `bpg/proxmox` would skip TLS verification if
 * `PROXMOX_VE_INSECURE` were enabled.
 */
export function assertNotInsecure(env: Record<string, string | undefined>): void {
  const raw = env[PROXMOX_ENV.insecure];
  if (raw === undefined) return;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "" || normalized === "false" || normalized === "0") return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${PROXMOX_ENV.insecure} is set, and OpsCrew refuses to skip TLS verification for Proxmox VE.`,
    {
      hint: `Unset ${PROXMOX_ENV.insecure} (or set it to false) and configure a trusted certificate or ${PROXMOX_ENV.caFile} as described in ${PROXMOX_TLS_GUIDE}.`,
    },
  );
}

/**
 * Validates and normalizes `PROXMOX_VE_ENDPOINT` to an `https://` origin without `/api2/json`
 * or trailing slashes. Refuses non-`https:` schemes, embedded credentials, queries, fragments,
 * and unexpected paths.
 */
export function normalizeProxmoxEndpoint(raw: string): string {
  const trimmed = raw.trim();
  const parsed = URL.parse(trimmed);
  if (parsed === null) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${PROXMOX_ENV.endpoint} is not a valid Proxmox VE URL.`,
      {
        hint: `Set ${PROXMOX_ENV.endpoint} to your node's https:// address, such as https://pve.example.com:8006.`,
      },
    );
  }
  if (parsed.protocol !== "https:") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${PROXMOX_ENV.endpoint} must use https:// (got ${parsed.protocol}).`,
      {
        hint: `Set ${PROXMOX_ENV.endpoint} to an https:// URL such as https://pve.example.com:8006. See ${PROXMOX_TLS_GUIDE}.`,
      },
    );
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${PROXMOX_ENV.endpoint} must be the node's base https:// address without credentials, query parameters, or fragments.`,
      {
        hint: `Set ${PROXMOX_ENV.endpoint} to https://<host>:8006 and put the API token in ${PROXMOX_ENV.apiToken}.`,
      },
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  if (cleanPath !== "" && cleanPath.toLowerCase() !== "/api2/json") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${PROXMOX_ENV.endpoint} has an unexpected path "${parsed.pathname}".`,
      {
        hint: `Set ${PROXMOX_ENV.endpoint} to the base node address (https://<host>:8006) without extra path segments.`,
      },
    );
  }
  return parsed.origin;
}

/**
 * Loads the optional pinned cluster CA PEM from `PROXMOX_VE_CA_FILE`. When unset or blank, returns
 * public-roots trust with `ca: undefined`. Validates that the file exists and holds a valid X.509
 * PEM certificate.
 */
export function loadProxmoxCa(
  env: Record<string, string | undefined>,
  readFile: (path: string, encoding: "utf8") => string = readFileSync,
): { ca?: string; trust: ProxmoxTlsTrust } {
  const rawPath = env[PROXMOX_ENV.caFile];
  if (rawPath === undefined || rawPath.trim() === "") {
    return { trust: { mode: "public-roots" } };
  }
  const caFile = rawPath.trim();
  let pem: string;
  try {
    pem = readFile(caFile, "utf8");
  } catch (cause) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Could not read the Proxmox VE CA certificate at ${PROXMOX_ENV.caFile} (${caFile}).`,
      {
        hint: `Check that ${PROXMOX_ENV.caFile} points to a readable PEM file (for example /etc/pve/pve-root-ca.pem copied from the node). See ${PROXMOX_TLS_GUIDE}.`,
        cause,
      },
    );
  }
  try {
    // Validate X.509 structure and compute SHA-256 fingerprint of the CA certificate.
    new X509Certificate(pem);
    const caFingerprintSha256 = fingerprintSha256(pem);
    return {
      ca: pem,
      trust: { mode: "pinned-ca", caFile, caFingerprintSha256 },
    };
  } catch (cause) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${PROXMOX_ENV.caFile} (${caFile}) does not contain a valid PEM X.509 certificate.`,
      {
        hint: `Point ${PROXMOX_ENV.caFile} to the cluster CA PEM file (-----BEGIN CERTIFICATE-----). See ${PROXMOX_TLS_GUIDE}.`,
        cause,
      },
    );
  }
}

/**
 * Creates the production `node:https` transport for Proxmox VE.
 *
 * - Always verifies certificates and hostnames (`rejectUnauthorized: true`, never false).
 * - When `options.ca` is provided (from `PROXMOX_VE_CA_FILE`), Node uses ONLY that CA
 *   certificate to verify the server (strict CA pinning; public roots cannot stand in).
 * - When `options.ca` is omitted, Node verifies against its default public root store.
 */
export function createHttpsProxmoxTransport(options: { ca?: string } = {}): ProxmoxTransport {
  const pinnedCa = options.ca;
  return (req: ProxmoxTransportRequest) =>
    new Promise<ProxmoxTransportResponse>((resolve, reject) => {
      const target = new URL(req.url);
      if (target.protocol !== "https:") {
        reject(
          new OpsCrewError(
            "INVALID_INPUT",
            `Refused non-https Proxmox VE request URL (${target.protocol}).`,
            { hint: `Use an https:// endpoint. See ${PROXMOX_TLS_GUIDE}.` },
          ),
        );
        return;
      }

      const headers: Record<string, string> = { ...req.headers };
      const bodyBuffer = req.body === undefined ? undefined : Buffer.from(req.body, "utf8");
      if (bodyBuffer !== undefined && headers["Content-Length"] === undefined) {
        headers["Content-Length"] = String(bodyBuffer.byteLength);
      }

      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };

      // The URL itself gives the host, port and path, so an IPv6 literal ([::1]) works too.
      const request = httpsRequest(
        target,
        {
          method: req.method,
          headers,
          rejectUnauthorized: true,
          ...(pinnedCa === undefined ? {} : { ca: pinnedCa }),
          ...(req.signal === undefined ? {} : { signal: req.signal }),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer | string) => {
            chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
          });
          res.on("error", (err) => finish(() => reject(err)));
          res.on("end", () => {
            const responseHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (v === undefined) continue;
              responseHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
            }
            finish(() =>
              resolve({
                status: res.statusCode ?? 0,
                headers: responseHeaders,
                text: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          });
        },
      );

      request.setTimeout(req.timeoutMs, () => {
        request.destroy(new ProxmoxTransportTimeoutError(req.timeoutMs));
      });
      request.on("error", (err) => finish(() => reject(err)));

      if (bodyBuffer !== undefined) {
        request.write(bodyBuffer);
      }
      request.end();
    });
}
