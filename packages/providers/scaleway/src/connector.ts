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
import { ScalewayCatalog, StaticScalewayCatalog } from "./catalog";
import {
  readScalewayCredentials,
  SCALEWAY_CREDENTIALS_HINT,
  SCALEWAY_ENV,
  SCALEWAY_KEYS_URL,
  ScalewayClient,
} from "./client";
import { scalewayLoadBalancerApi } from "./load-balancers";
import { scalewayServerApi } from "./servers";

export const SCALEWAY_CREDENTIALS: CredentialRequirement = {
  envVars: [SCALEWAY_ENV.accessKey, SCALEWAY_ENV.secretKey, SCALEWAY_ENV.projectId],
  description:
    "Scaleway API key (access key, secret key and project ID) with InstancesFullAccess and BlockStorageFullAccess on the target project.",
  scopes: ["InstancesFullAccess", "BlockStorageFullAccess"],
  createUrl: SCALEWAY_KEYS_URL,
};

export interface ScalewayConnector extends VpsConnector {
  readonly id: "scaleway";
  readonly configured: boolean;
  readonly servers: ServerSnapshotApi | undefined;
  readonly loadBalancers: LoadBalancerApi | undefined;
  catalog(): ComputeCatalog;
  staticCatalog(): ComputeCatalog;
}

/** Creates the typed Scaleway connector for OpsCrew. */
export function scalewayConnector(deps: ProviderConnectorDeps): ScalewayConnector {
  const credentials = readScalewayCredentials(deps.env);
  const client = new ScalewayClient({
    ...(credentials !== undefined ? { credentials } : {}),
    ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
    ...(deps.redactor !== undefined ? { redactor: deps.redactor } : {}),
    ...(deps.version !== undefined ? { userAgent: `opscrew/${deps.version}` } : {}),
  });
  const staticCatalog = new StaticScalewayCatalog();
  const liveCatalog = new ScalewayCatalog(client);

  return {
    id: "scaleway",
    displayName: "Scaleway",
    credentials: SCALEWAY_CREDENTIALS,
    configured: credentials !== undefined,
    catalog: () => (credentials === undefined ? staticCatalog : liveCatalog),
    staticCatalog: () => staticCatalog,
    servers: credentials === undefined ? undefined : scalewayServerApi(client),
    loadBalancers: credentials === undefined ? undefined : scalewayLoadBalancerApi(client),

    async verifyCredentials(): Promise<CredentialCheck> {
      if (!credentials) {
        const missing = SCALEWAY_CREDENTIALS.envVars.filter((k) => !deps.env[k]?.trim());
        return {
          ok: false,
          message: `Missing ${missing.join(", ")}. ${SCALEWAY_CREDENTIALS_HINT}`,
        };
      }
      try {
        await client.checkInstancesAccess();
        await client.checkSecurityGroupsAccess();
        return {
          ok: true,
          identity: `project ${credentials.projectId}`,
          message: `Authenticated with Scaleway for project ${credentials.projectId}.`,
        };
      } catch (err) {
        if (err instanceof OpsCrewError) {
          return { ok: false, message: err.hint ? `${err.message} ${err.hint}` : err.message };
        }
        return {
          ok: false,
          message: `Could not verify Scaleway credentials: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  };
}
