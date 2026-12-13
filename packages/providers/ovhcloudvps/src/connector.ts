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
  OVHCLOUD_VPS_IMAGE_ID_ENV,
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
  description:
    "OVHcloud Europe v1 API application key, application secret, and consumer key with order (/order/cart*, /me, /me/payment/method) and /vps* access rules.",
  scopes: REQUIRED_CONSUMER_KEY_ROUTES.map((route) => route.label),
  createUrl: OVHCLOUD_VPS_TOKEN_URL,
};

/** The OVHcloud VPS connector (feature 080, design 6). */
export interface OvhcloudVpsConnector extends VpsConnector {
  readonly id: "ovhcloudvps";
  /**
   * Resolves a human OS image name (for example `"Ubuntu 24.04"`) to an OVHcloud VPS `image_id`
   * before a Terraform plan runs, so `ovh_vps` receives `image_id` alongside `public_ssh_key` and
   * the plan hash holds it.
   */
  resolveImageId(image: string, location: string): Promise<string>;
}

/**
 * Creates the OVHcloud VPS connector: credential + consumer-key route check, dated static VPS 2027
 * catalogue, server lifecycle/status API, and pre-plan `image_id` resolution. Without all four
 * environment variables, nothing calls OVHcloud.
 */
export function ovhcloudVpsConnector(deps: ProviderConnectorDeps): OvhcloudVpsConnector {
  const redactor = deps.redactor ?? new Redactor();
  const read = readOvhcloudVpsCredentials(deps.env, redactor);
  const credentials = "credentials" in read ? read.credentials : undefined;
  const problem = "problem" in read ? read.problem : undefined;
  const imageOverride = deps.env[OVHCLOUD_VPS_IMAGE_ID_ENV]?.trim();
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
          message:
            "OVHcloud VPS credentials verified (consumer key grants /me, /me/payment/method, /order/cart* and /vps*).",
        };
      } catch (error) {
        const message = redactor.redact(errorText(error));
        return { ok: false, message };
      }
    },
    async resolveImageId(image: string, location: string): Promise<string> {
      if (imageOverride !== undefined && imageOverride !== "") {
        return imageOverride;
      }
      if (client === undefined) {
        throw new OpsCrewError(
          "CREDENTIALS_MISSING",
          problem ?? `OVHcloud VPS credentials are not set. ${OVHCLOUD_VPS_CREDENTIALS_HINT}`,
        );
      }
      const resolved = await client.resolveImageId(image);
      if (resolved !== undefined) return resolved;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew could not find an OVHcloud VPS image id for "${image}" in ${location} from your account's API.`,
        {
          hint: `OVHcloud's ovh_vps resource requires image_id alongside public_ssh_key and the pinned provider has no VPS image data source. Set ${OVHCLOUD_VPS_IMAGE_ID_ENV} to the image UUID for "${image}" and run \`opscrew provision\` again.`,
        },
      );
    },
  };
}
