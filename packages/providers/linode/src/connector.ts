import type {
  ComputeCatalog,
  CredentialCheck,
  CredentialRequirement,
  LoadBalancerApi,
  ProviderConnectorDeps,
  ServerSnapshotApi,
  VpsConnector,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { LinodeCatalog, StaticLinodeCatalog } from "./catalog";
import {
  LINODE_TOKEN_ENV,
  LINODE_TOKEN_HINT,
  LINODE_TOKEN_URL,
  LinodeClient,
  readLinodeToken,
} from "./client";
import { linodeLoadBalancerApi } from "./load-balancers";
import { linodeServerApi } from "./servers";

export const LINODE_CREDENTIALS: CredentialRequirement = {
  envVars: [LINODE_TOKEN_ENV],
  description:
    "Akamai Cloud (Linode) Personal Access Token with Linodes, Firewalls, Images, and Volumes Read/Write access, and NodeBalancers Read/Write access for a load balancer.",
  scopes: [
    "linodes:read_write",
    "firewall:read_write",
    "images:read_write",
    "volumes:read_write",
    "nodebalancers:read_write",
    "account:read_only",
  ],
  createUrl: LINODE_TOKEN_URL,
};

export interface LinodeConnector extends VpsConnector {
  readonly id: "linode";
  readonly configured: boolean;
  readonly servers: ServerSnapshotApi | undefined;
  readonly loadBalancers: LoadBalancerApi | undefined;
  catalog(): ComputeCatalog;
  staticCatalog(): ComputeCatalog;
}

/** Creates the typed Akamai Cloud (Linode) connector for OpsCrew. */
export function linodeConnector(deps: ProviderConnectorDeps): LinodeConnector {
  const token = readLinodeToken(deps.env);
  const clientOptions = {
    ...(token !== undefined ? { token } : {}),
    ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
    ...(deps.redactor !== undefined ? { redactor: deps.redactor } : {}),
    ...(deps.version !== undefined ? { userAgent: `opscrew/${deps.version}` } : {}),
  };
  const client = new LinodeClient(clientOptions);
  const staticCatalog = new StaticLinodeCatalog();
  const liveCatalog = new LinodeCatalog(client);

  return {
    id: "linode",
    displayName: "Akamai Cloud (Linode)",
    credentials: LINODE_CREDENTIALS,
    configured: token !== undefined,
    catalog: () => (token === undefined ? staticCatalog : liveCatalog),
    staticCatalog: () => staticCatalog,
    servers: token === undefined ? undefined : linodeServerApi(client),
    loadBalancers: token === undefined ? undefined : linodeLoadBalancerApi(client),

    async verifyCredentials(): Promise<CredentialCheck> {
      if (!token) {
        return {
          ok: false,
          message: `${LINODE_TOKEN_ENV} is not set. ${LINODE_TOKEN_HINT}`,
        };
      }
      try {
        const profile = await client.getProfile();
        await client.checkInstancesAccess();
        await client.checkFirewallsAccess();
        return {
          ok: true,
          identity: profile.username,
          message: `Authenticated with Akamai Cloud (Linode) as ${profile.username}.`,
        };
      } catch (err) {
        if (err instanceof OpsCrewError) {
          return { ok: false, message: err.hint ? `${err.message} ${err.hint}` : err.message };
        }
        return {
          ok: false,
          message: `Could not verify ${LINODE_TOKEN_ENV}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  };
}
