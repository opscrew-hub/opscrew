import { X509Certificate } from "node:crypto";
import type { LoadBalancerApi } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { ScalewayClient } from "./client";

/** `<zone>/<uuid>`, as the Terraform provider and OpsCrew's records name a zonal resource. */
function zonal(id: string, what: string): { zone: string; id: string } {
  const [zone, uuid, ...rest] = id.split("/");
  if (!zone || !uuid || rest.length > 0) {
    throw new OpsCrewError("INVALID_INPUT", `"${id}" is not a Scaleway ${what} id (<zone>/<id>).`);
  }
  return { zone, id: uuid };
}

/** The SHA-1 fingerprint of a PEM certificate, in lower case without colons. */
const sha1 = (pem: string) =>
  new X509Certificate(pem).fingerprint.replaceAll(":", "").toLowerCase();

const READY_TRIES = 30;
const READY_INTERVAL_MS = 2_000;

/**
 * Scaleway's managed load balancers: each target's last health check as Scaleway reports it, and
 * the certificate, which belongs to one load balancer and goes with it.
 */
export function scalewayLoadBalancerApi(
  client: ScalewayClient,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): LoadBalancerApi {
  return {
    async health(loadBalancerId) {
      const { zone, id } = zonal(loadBalancerId, "load balancer");
      const { status } = await client.getLoadBalancer(zone, id);
      // Each of the load balancer's own machines reports every server: a server is healthy once all
      // of them say so. `condpass` is HAProxy's conditional pass: it asks for no new load.
      const checks = new Map<string, string>();
      for (const server of await client.listBackendStats(zone, id)) {
        if ((checks.get(server.ip) ?? "passed") === "passed") {
          checks.set(server.ip, server.last_health_check_status);
        }
      }
      const targets = [...checks].map(([targetId, check]) => ({
        targetId,
        healthy: check === "passed",
        status: check,
      }));
      return {
        id: loadBalancerId,
        status,
        allHealthy: status === "ready" && targets.length > 0 && targets.every((t) => t.healthy),
        targets,
      };
    },

    async uploadCertificate({ name, certificate, privateKey, loadBalancerId }) {
      if (loadBalancerId === undefined) {
        throw new OpsCrewError(
          "INTERNAL",
          "A Scaleway certificate belongs to a load balancer, and none was named.",
        );
      }
      const { zone, id } = zonal(loadBalancerId, "load balancer");
      let found = (await client.listLoadBalancerCertificates(zone, id)).find(
        (one) => one.name === name,
      );
      if (
        found !== undefined &&
        found.fingerprint?.replaceAll(":", "").toLowerCase() !== sha1(certificate)
      ) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `The Scaleway load balancer already has a certificate named "${name}", and it isn't this app's. OpsCrew refused to reuse it.`,
          {
            hint: "Delete it from the load balancer in the Scaleway console, then run `opscrew provision` again.",
          },
        );
      }
      // The chain holds the certificate and then its key, as Scaleway's API takes them.
      found ??= await client.createLoadBalancerCertificate(zone, id, {
        name,
        certificate_chain: `${certificate.trim()}\n${privateKey.trim()}\n`,
      });
      for (let tries = 1; found.status === "pending" && tries < READY_TRIES; tries += 1) {
        await sleep(READY_INTERVAL_MS);
        found = await client.getLoadBalancerCertificate(zone, found.id);
      }
      if (found.status !== "ready") {
        const why = found.status_details ? `, ${found.status_details}` : "";
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Scaleway did not accept the certificate "${name}" (status: ${found.status}${why}).`,
          {
            hint: "Delete it from the load balancer in the Scaleway console, then run `opscrew provision` again.",
          },
        );
      }
      return { id: `${zone}/${found.id}`, name: found.name };
    },

    async deleteCertificate(idOrName) {
      // Without an id it was never uploaded; with the load balancer gone, so is its certificate.
      if (!idOrName.includes("/")) return false;
      const { zone, id } = zonal(idOrName, "certificate");
      return client.deleteLoadBalancerCertificate(zone, id);
    },
  };
}
