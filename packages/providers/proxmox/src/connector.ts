import type {
  ComputeCatalog,
  CredentialCheck,
  CredentialRequirement,
  ProviderConnectorDeps,
  ProviderId,
  VpsConnector,
} from "@opscrew/contracts";
import { errorText, OpsCrewError, Redactor } from "@opscrew/core";
import {
  OPSCREW_ROLE_PRIVILEGES,
  type ProxmoxPreflightOptions,
  type ProxmoxPreflightResult,
  runProxmoxPreflight,
} from "./checks";
import { ProxmoxClient, type ProxmoxCredentials, readProxmoxCredentials } from "./client";
import { createProxmoxFirewallApi } from "./firewalls";
import { createProxmoxServerApi } from "./servers";
import { StaticProxmoxCatalog } from "./sizes";
import { PROXMOX_ENV, PROXMOX_TLS_GUIDE, type ProxmoxTlsTrust, type ProxmoxTransport } from "./tls";

// T7409 registers "proxmox" in generated CloudProviderId via `pnpm gen:providers`.
const PROXMOX_PROVIDER_ID = "proxmox" as ProviderId;

/** Credentials OpsCrew needs for Proxmox VE (both endpoint and API token). */
export const PROXMOX_CREDENTIALS: CredentialRequirement = {
  envVars: [PROXMOX_ENV.endpoint, PROXMOX_ENV.apiToken],
  description:
    "Proxmox VE node https:// URL and least-privilege API token (opscrew@pve!opscrew=<secret>) scoped to the opscrew pool, template, storage, and bridge.",
  scopes: [...OPSCREW_ROLE_PRIVILEGES],
  createUrl: PROXMOX_TLS_GUIDE,
};

/** Options accepted by {@link proxmoxConnector} (extending standard {@link ProviderConnectorDeps}). */
export interface ProxmoxConnectorDeps extends ProviderConnectorDeps {
  /** Injected HTTPS transport for tests; defaults to strict `node:https` verification. */
  transport?: ProxmoxTransport;
  /** Injected file reader for loading `PROXMOX_VE_CA_FILE` in tests. */
  readFile?: (path: string, encoding: "utf8") => string;
}

/** Proxmox VE connector exposing static sizing, preflight, VM snapshots, and VM firewall sync. */
export interface ProxmoxConnector extends VpsConnector {
  readonly trust: ProxmoxTlsTrust;
  preflight(options?: ProxmoxPreflightOptions): Promise<ProxmoxPreflightResult>;
}

/**
 * Creates the Proxmox VE connector (074 design 1–3, 6–7, 9–10).
 *
 * - Registers any token in `deps.env` with `redactor` immediately.
 * - `catalog().listOffers()` works offline with an empty environment.
 * - `servers` and `firewalls` are `undefined` unless both `PROXMOX_VE_ENDPOINT` and
 *   `PROXMOX_VE_API_TOKEN` are validly configured (and `PROXMOX_VE_INSECURE` is not enabled).
 * - `verifyCredentials()` refuses `PROXMOX_VE_INSECURE` and runs the read-only preflight.
 */
export function proxmoxConnector(deps: ProxmoxConnectorDeps): ProxmoxConnector {
  const redactor = deps.redactor ?? new Redactor();
  const now = deps.now ?? (() => new Date());

  let credentials: ProxmoxCredentials | undefined;
  let missing: string[] = [];
  let credentialError: string | undefined;

  try {
    const read = readProxmoxCredentials(deps.env, redactor, deps.readFile);
    credentials = read.credentials;
    missing = read.missing;
    credentialError = read.invalid;
  } catch (err) {
    credentialError = errorText(err, "Proxmox VE credentials are invalid.");
  }

  const client =
    credentials === undefined
      ? undefined
      : new ProxmoxClient({
          endpoint: credentials.endpoint,
          token: credentials.token,
          ...(credentials.ca === undefined ? {} : { ca: credentials.ca }),
          trust: credentials.trust,
          ...(deps.transport === undefined ? {} : { transport: deps.transport }),
          redactor,
          ...(deps.version === undefined ? {} : { version: deps.version }),
          ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
          now,
        });

  let catalog: ComputeCatalog | undefined;

  return {
    id: PROXMOX_PROVIDER_ID,
    displayName: "Proxmox VE",
    credentials: PROXMOX_CREDENTIALS,
    configured: client !== undefined,
    trust: credentials?.trust ?? { mode: "public-roots" },
    servers: client === undefined ? undefined : createProxmoxServerApi(client, { now }),
    firewalls: client === undefined ? undefined : createProxmoxFirewallApi(client),
    catalog: () => {
      catalog ??= new StaticProxmoxCatalog();
      return catalog;
    },
    async preflight(options?: ProxmoxPreflightOptions): Promise<ProxmoxPreflightResult> {
      if (client === undefined) {
        throw new OpsCrewError(
          "CREDENTIALS_INVALID",
          redactor.redact(
            credentialError ??
              `Missing required Proxmox VE environment variable(s): ${missing.join(", ")}.`,
          ),
        );
      }
      return runProxmoxPreflight(client, options);
    },
    async verifyCredentials(): Promise<CredentialCheck> {
      if (credentialError !== undefined) {
        return { ok: false, message: redactor.redact(credentialError) };
      }
      if (client === undefined || credentials === undefined) {
        return {
          ok: false,
          message: `Missing required Proxmox VE environment variable(s): ${missing.join(", ")}. Set ${PROXMOX_ENV.endpoint} and ${PROXMOX_ENV.apiToken} (see ${PROXMOX_TLS_GUIDE}).`,
        };
      }
      try {
        const result = await runProxmoxPreflight(client);
        const identity = `${credentials.token.user}@${credentials.token.realm}!${credentials.token.tokenId}`;
        if (!result.ok) {
          const summary = result.issues.map((i) => `${i.message} Next: ${i.nextStep}`).join(" ");
          return { ok: false, identity, message: redactor.redact(summary) };
        }
        const trustNote =
          credentials.trust.mode === "pinned-ca"
            ? `pinned CA (${credentials.trust.caFingerprintSha256.slice(0, 16)}…)`
            : "public roots";
        const fwNote =
          result.datacenterFirewallEnabled === true
            ? "datacenter firewall on"
            : result.datacenterFirewallEnabled === false
              ? "datacenter firewall off"
              : "datacenter firewall state unknown";
        return {
          ok: true,
          identity,
          message: redactor.redact(
            `Proxmox VE ${result.version} ready on node "${result.node}" (template VM ${result.templateVmId}, TLS via ${trustNote}, ${fwNote}).`,
          ),
        };
      } catch (err) {
        return {
          ok: false,
          message: redactor.redact(errorText(err, "Could not verify Proxmox VE credentials.")),
        };
      }
    },
  };
}
