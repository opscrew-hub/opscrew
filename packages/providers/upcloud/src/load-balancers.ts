import type { LoadBalancerApi, ProviderRedactor } from "@opscrew/contracts";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { type UpcloudClient, UpcloudStatusError } from "./client";

// Answer schemas: the fields OpsCrew reads of developers.upcloud.com/api/1.3/upcloud-openapi.json
// (`/load-balancer`).

const serviceSchema = z.looseObject({ uuid: z.string(), operational_state: z.string() });
const metricsSchema = z.looseObject({
  backends: z.array(
    z.looseObject({
      members: z
        .array(
          z.looseObject({
            name: z.string(),
            status: z.string(),
            check_status: z.string().nullish(),
          }),
        )
        .nullish(),
    }),
  ),
});
/** A certificate bundle; its key is never in an answer. */
const bundleSchema = z.looseObject({ uuid: z.string(), operational_state: z.string() });
type Bundle = z.infer<typeof bundleSchema>;

/** UpCloud's ids of load balancers and certificate bundles are UUIDs. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUNDLES = "/load-balancer/certificate-bundles";
/** The bundle's label that says which certificate it holds. */
const CERTIFICATE_LABEL = "opscrew-certificate-sha256";
/** The most characters a bundle's name has. */
const MAX_NAME = 64;
const READY_TRIES = 30;
const READY_INTERVAL_MS = 2_000;

/**
 * UpCloud's Managed Load Balancers: each member's own check as the service's metrics tell it, and
 * the certificate, which the account keeps as a bundle that a load balancer refers to by UUID.
 */
export function upcloudLoadBalancerApi(
  client: UpcloudClient,
  sleep: (ms: number) => Promise<void>,
  redactor: Pick<ProviderRedactor, "addLiteral">,
): LoadBalancerApi {
  return {
    async health(loadBalancerId) {
      const path = `/load-balancer/${balancerUuid(loadBalancerId)}` as const;
      const service = await client.get(path, serviceSchema);
      const { backends } = await client.get(`${path}/metrics`, metricsSchema);
      // The metrics name no address: a member is named after its server.
      const targets = backends.flatMap(({ members }) =>
        (members ?? []).map(({ name, status, check_status: check }) => {
          // A member nobody has checked yet is no proof that it answers, nor that it doesn't.
          const waiting = check === "checking" || check === "unknown" || status === "unknown";
          return {
            targetId: name,
            healthy: status === "up" && check === "passing",
            status: waiting ? "unknown" : status === "up" ? (check ?? "unknown") : status,
          };
        }),
      );
      return {
        id: loadBalancerId,
        status: service.operational_state,
        allHealthy:
          service.operational_state === "running" &&
          targets.length > 0 &&
          targets.every(({ healthy }) => healthy),
        targets,
      };
    },

    async uploadCertificate({ name, certificate, privateKey }) {
      const fingerprint = sha256Hex(certificate.trim());
      const encoded = (pem: string) => Buffer.from(`${pem.trim()}\n`).toString("base64");
      const key = encoded(privateKey);
      // UpCloud's own form of the key, which nobody has masked yet: an error could repeat it.
      redactor.addLiteral(key, "load balancer certificate key");
      // What an earlier run made for this very certificate is known by its label.
      const [found] = await client.get(BUNDLES, z.array(bundleSchema), {
        label: `${CERTIFICATE_LABEL}=${fingerprint}`,
      });
      let bundle: Bundle =
        found ??
        (await client.post(BUNDLES, bundleSchema, {
          name: bundleName(name, fingerprint),
          type: "manual",
          certificate: encoded(certificate),
          private_key: key,
          labels: [{ key: CERTIFICATE_LABEL, value: fingerprint }],
        }));
      for (let tries = 1; bundle.operational_state === "pending" && tries < READY_TRIES; tries++) {
        await sleep(READY_INTERVAL_MS);
        bundle = await client.get(`${BUNDLES}/${bundle.uuid}`, bundleSchema);
      }
      if (bundle.operational_state !== "idle") {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `UpCloud did not take the certificate "${name}" (status: ${bundle.operational_state}).`,
          {
            hint: "Check the certificates of your load balancers in UpCloud's control panel, then run `opscrew provision` again.",
          },
        );
      }
      return { id: bundle.uuid, name };
    },

    async deleteCertificate(idOrName) {
      // Without an id it was never uploaded.
      if (!UUID.test(idOrName)) return false;
      try {
        await client.delete(`${BUNDLES}/${idOrName}`, z.unknown());
        return true;
      } catch (error) {
        if (error instanceof UpcloudStatusError && error.status === 404) return false;
        throw error;
      }
    },
  };
}

/** The bundle's name at UpCloud: `name` and the certificate's first characters, so each has its own. */
function bundleName(name: string, fingerprint: string): string {
  const suffix = `-${fingerprint.slice(0, 8)}`;
  return `${name.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, MAX_NAME - suffix.length)}${suffix}`;
}

/** `value` as a load balancer's UUID; anything else is refused before calling the API. */
function balancerUuid(value: string): string {
  if (!UUID.test(value)) {
    throw new OpsCrewError("INVALID_INPUT", `"${value}" is not an UpCloud load balancer's UUID.`);
  }
  return value;
}
