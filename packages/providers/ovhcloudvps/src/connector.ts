import type {
  ComputeCatalog,
  CredentialCheck,
  CredentialRequirement,
  ProviderConnectorDeps,
  VpsConnector,
} from "@opscrew/contracts";
import { errorText, OpsCrewError, Redactor } from "@opscrew/core";
import { StaticOvhcloudVpsCatalog } from "./catalog";
import {
  OVHCLOUD_VPS_CREDENTIALS_HINT,
  OVHCLOUD_VPS_ENV,
  OVHCLOUD_VPS_REQUIRED_ROUTES_SUMMARY,
  OVHCLOUD_VPS_TOKEN_URL,
  OvhcloudVpsClient,
  REQUIRED_CONSUMER_KEY_ROUTES,
  readOvhcloudVpsCredentials,
} from "./client";
import { ovhcloudVpsServerApi } from "./servers";

/** Credentials OpsCrew needs for OVHcloud VPS: OVH v1 application key/secret + consumer key. */
export const OVHCLOUD_VPS_CREDENTIALS: CredentialRequirement = {
  envVars: [
    OVHCLOUD_VPS_ENV.endpoint,
    OVHCLOUD_VPS_ENV.applicationKey,
    OVHCLOUD_VPS_ENV.applicationSecret,
    OVHCLOUD_VPS_ENV.consumerKey,
  ],
  description: `OVHcloud Europe v1 API application key, application secret, and consumer key with ${OVHCLOUD_VPS_REQUIRED_ROUTES_SUMMARY}.`,
  scopes: REQUIRED_CONSUMER_KEY_ROUTES.map((route) => route.label),
  createUrl: OVHCLOUD_VPS_TOKEN_URL,
};

/** The OVHcloud VPS connector (feature 080, design 6). */
export interface OvhcloudVpsConnector extends VpsConnector {
  readonly id: "ovhcloudvps";
  resolveServerImageId(serverId: string, image: string): Promise<string>;
}

/**
 * Creates the OVHcloud VPS connector: credential + consumer-key route check, dated static VPS 2027
 * catalogue, server lifecycle/status API, and post-order `image_id` resolution. Without all four
 * environment variables, nothing calls OVHcloud.
 */
export function ovhcloudVpsConnector(deps: ProviderConnectorDeps): OvhcloudVpsConnector {
  const redactor = deps.redactor ?? new Redactor();
  const read = readOvhcloudVpsCredentials(deps.env, redactor);
  const credentials = "credentials" in read ? read.credentials : undefined;
  const problem = "problem" in read ? read.problem : undefined;
  const client =
    credentials === undefined
      ? undefined
      : new OvhcloudVpsClient({
          credentials,
          redactor,
          ...(deps.fetch && { fetch: deps.fetch }),
          ...(deps.version && { version: deps.version }),
          ...(deps.now && { now: deps.now }),
        });
  let catalog: ComputeCatalog | undefined;

  return {
    id: "ovhcloudvps",
    displayName: "OVHcloud VPS",
    credentials: OVHCLOUD_VPS_CREDENTIALS,
    configured: client !== undefined,
    servers: client === undefined ? undefined : ovhcloudVpsServerApi(client),
    catalog: () => {
      catalog ??= new StaticOvhcloudVpsCatalog();
      return catalog;
    },
    async verifyCredentials(): Promise<CredentialCheck> {
      if (client === undefined) {
        return {
          ok: false,
          message: problem ?? OVHCLOUD_VPS_CREDENTIALS_HINT,
        };
      }
      try {
        await client.verifyAccessRules();
        return {
          ok: true,
          message: `OVHcloud VPS credentials verified (consumer key grants ${OVHCLOUD_VPS_REQUIRED_ROUTES_SUMMARY}).`,
        };
      } catch (error) {
        const message = redactor.redact(errorText(error));
        return { ok: false, message };
      }
    },
    async resolveServerImageId(serverId: string, image: string): Promise<string> {
      if (client === undefined) {
        throw new OpsCrewError(
          "CREDENTIALS_MISSING",
          problem ?? `OVHcloud VPS credentials are not set. ${OVHCLOUD_VPS_CREDENTIALS_HINT}`,
        );
      }
      const resolved = await client.resolveImageId(serverId, image);
      if (resolved !== undefined) return resolved;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew could not find an OVHcloud VPS image id for "${image}" on ${serverId} (/vps/${serverId}/images/available).`,
        {
          hint: "Check the VPS's available images in OVHcloud's Control Panel or change `target.created.image` in opscrew/plan.yaml, then run `opscrew provision` again.",
        },
      );
    },
  };
}
