import type {
  ComputeCatalog,
  CredentialCheck,
  CredentialRequirement,
  ProviderConnectorDeps,
  ServerAdoptionApi,
  VpsConnector,
} from "@opscrew/contracts";
import { errorText, Redactor } from "@opscrew/core";
import { StaticNetcupCatalog } from "./catalog";
import {
  NETCUP_CREDENTIALS_HINT,
  NETCUP_ENV,
  NETCUP_SCP_URL,
  NetcupClient,
  readNetcupCredentials,
} from "./client";
import { netcupFirewallApi } from "./firewalls";
import { adoptServer, listAdoptableServers, netcupServerApi, releaseServer } from "./servers";

/** Credentials OpsCrew needs for netcup: an SCP Keycloak OIDC offline refresh token. */
export const NETCUP_CREDENTIALS: CredentialRequirement = {
  envVars: [NETCUP_ENV.refreshToken],
  description:
    "netcup Server Control Panel (SCP) offline OIDC refresh token (client_id=scp, scope=openid offline_access). SCP tokens reach every server on your netcup account, so keep them only where OpsCrew runs.",
  scopes: ["openid", "offline_access"],
  createUrl: NETCUP_SCP_URL,
};

/** The netcup connector (ADR 0029, D8 + D10 + D14). */
export interface NetcupConnector extends VpsConnector {
  readonly id: "netcup";
}

function netcupAdoptionApi(client: NetcupClient): ServerAdoptionApi {
  return {
    async listAdoptable() {
      const servers = await listAdoptableServers(client);
      return servers.map((server) => ({
        id: server.id,
        name: server.name,
        ...(server.nickname !== undefined && { nickname: server.nickname }),
        status: server.status,
        disabled: server.disabled,
        ...(server.ipv4 !== undefined && { ipv4: server.ipv4 }),
        ...(server.ipv6 !== undefined && { ipv6: server.ipv6 }),
        ...(server.claimedByApp !== undefined && { claimedByApp: server.claimedByApp }),
      }));
    },
    async adopt(request) {
      const result = await adoptServer(client, {
        serverId: request.serverId,
        app: request.app,
        ...(request.serverLabel !== undefined && { serverLabel: request.serverLabel }),
        deployKeyName: request.deployKeyName,
        deployPublicKey: request.deployPublicKey,
        ...(request.reinstall !== undefined && { reinstallUbuntu: request.reinstall }),
        ...(request.customScript !== undefined && { customScript: request.customScript }),
      });
      return {
        serverId: result.serverId,
        ...(result.ipv4 !== undefined && { ipv4: result.ipv4 }),
        ...(result.ipv6 !== undefined && { ipv6: result.ipv6 }),
        reinstalled: result.reinstalled,
      };
    },
    async release(serverId, app) {
      const { manualCancellationNote } = await releaseServer(client, serverId, { app });
      return { warnings: [manualCancellationNote] };
    },
  };
}

/**
 * Creates the netcup connector: credential check, dated static G12.5 catalogue, server/snapshot
 * API, hypervisor firewall API (ADR 0029 D8), and portal-ordered server adoption API (ADR 0029
 * D14). The refresh token is read from `NETCUP_SCP_REFRESH_TOKEN` and registered with the redactor
 * immediately; without it, nothing calls netcup.
 */
export function netcupConnector(deps: ProviderConnectorDeps): NetcupConnector {
  const redactor = deps.redactor ?? new Redactor();
  const { credentials } = readNetcupCredentials(deps.env, redactor);
  const now = deps.now ?? (() => new Date());
  const client =
    credentials === undefined
      ? undefined
      : new NetcupClient({
          credentials,
          redactor,
          ...(deps.fetch && { fetch: deps.fetch }),
          ...(deps.version && { version: deps.version }),
          ...(deps.sleep && { sleep: deps.sleep }),
          now,
        });
  let catalog: ComputeCatalog | undefined;

  return {
    id: "netcup",
    displayName: "netcup",
    credentials: NETCUP_CREDENTIALS,
    configured: client !== undefined,
    servers: client === undefined ? undefined : netcupServerApi(client),
    firewalls: client === undefined ? undefined : netcupFirewallApi(client),
    adoption: client === undefined ? undefined : netcupAdoptionApi(client),
    catalog: () => {
      catalog ??= new StaticNetcupCatalog();
      return catalog;
    },
    async verifyCredentials(): Promise<CredentialCheck> {
      if (client === undefined) {
        return {
          ok: false,
          message: `${NETCUP_ENV.refreshToken} is not set. ${NETCUP_CREDENTIALS_HINT}`,
        };
      }
      try {
        const userId = await client.getUserId();
        await client.listServers();
        const rotationNote = client.didRotateRefreshToken
          ? ` Warning: netcup rotated this OIDC refresh token during sign-in. OpsCrew keeps rotated tokens only in memory for the current run and never prints or writes tokens to disk, so later runs with the old ${NETCUP_ENV.refreshToken} will fail; issue a non-rotating offline refresh token (client_id=scp, scope=openid offline_access) in ${NETCUP_SCP_URL}.`
          : "";
        return {
          ok: true,
          identity: `scp-user:${userId}`,
          message: `The netcup SCP credentials work (userId ${userId}).${rotationNote}`,
        };
      } catch (error) {
        const message = errorText(error, "Could not check the netcup SCP credentials.");
        return { ok: false, message: redactor.redact(message) };
      }
    },
  };
}
