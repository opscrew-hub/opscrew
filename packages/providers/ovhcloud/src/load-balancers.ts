import type { LoadBalancerApi, ProviderRedactor } from "@opscrew/contracts";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { type OvhcloudClient, OvhcloudStatusError } from "./client";

// Answer schemas: the fields OpsCrew reads of eu.api.ovh.com/v2/publicCloud.json
// (`publicCloud.loadbalancer`, `publicCloud.keyManager`).

const loadBalancerSchema = z.looseObject({
  id: z.string(),
  resourceStatus: z.string(),
  currentState: z.looseObject({ provisioningStatus: z.string().nullish() }).nullish(),
});
const poolSchema = z.looseObject({ id: z.string() });
const memberSchema = z.looseObject({
  resourceStatus: z.string(),
  currentState: z
    .looseObject({ address: z.string(), operatingStatus: z.string().nullish() })
    .nullish(),
  targetSpec: z.looseObject({ address: z.string() }).nullish(),
});

/** A secret or a container of the Key Manager; a secret's payload is never in an answer. */
const keptSchema = z.looseObject({
  id: z.string(),
  resourceStatus: z.string(),
  currentState: z
    .looseObject({
      name: z.string().nullish(),
      status: z.string().nullish(),
      metadata: z.record(z.string(), z.string()).nullish(),
      secretRefs: z
        .array(z.looseObject({ name: z.string(), secret: z.looseObject({ id: z.string() }) }))
        .nullish(),
    })
    .nullish(),
});
type Kept = z.infer<typeof keptSchema>;

/** OVHcloud's ids of load balancers, secrets and containers are UUIDs. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The secret's label that says which certificate it belongs to. */
const CERTIFICATE_LABEL = "opscrew-certificate-sha256";
const READY_TRIES = 30;
const READY_INTERVAL_MS = 2_000;
const CONTROL_PANEL_HINT =
  "Check the Key Manager of your Public Cloud project in the control panel, then run `opscrew provision` again.";

/**
 * OVHcloud's Public Cloud load balancers: each member's operating status, and the certificate,
 * which the Key Manager of the servers' region keeps as two secrets in one container.
 */
export function ovhcloudLoadBalancerApi(
  client: OvhcloudClient,
  sleep: (ms: number) => Promise<void>,
  redactor: Pick<ProviderRedactor, "addLiteral">,
): LoadBalancerApi {
  const v2 = client.projectPath("v2");

  /** Waits until OVHcloud has made `kept`; an error says so without what was sent. */
  async function ready(kind: "secret" | "container", name: string, made: Kept): Promise<Kept> {
    let kept = made;
    for (let tries = 1; kept.resourceStatus === "CREATING" && tries < READY_TRIES; tries += 1) {
      await sleep(READY_INTERVAL_MS);
      kept = await client.get(`${v2}/keyManager/${kind}/${kept.id}`, keptSchema);
    }
    if (kept.resourceStatus !== "READY" || kept.currentState?.status === "ERROR") {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `OVHcloud's Key Manager did not take the ${kind} "${name}" (status: ${kept.resourceStatus}).`,
        { hint: CONTROL_PANEL_HINT },
      );
    }
    return kept;
  }

  /** False when it was gone already. */
  async function remove(kind: "secret" | "container", id: string): Promise<boolean> {
    try {
      await client.delete(`${v2}/keyManager/${kind}/${id}`, z.unknown());
      return true;
    } catch (error) {
      if (error instanceof OvhcloudStatusError && error.status === 404) return false;
      throw error;
    }
  }

  return {
    async health(loadBalancerId) {
      const path = `${v2}/loadbalancer/${uuid(loadBalancerId, "load balancer")}` as const;
      const balancer = await client.get(path, loadBalancerSchema);
      const pools = await client.get(`${path}/pool`, z.array(poolSchema));
      const targets = [];
      for (const pool of pools) {
        const members = await client.get(
          `${path}/pool/${encodeURIComponent(pool.id)}/member`,
          z.array(memberSchema),
        );
        for (const { currentState, targetSpec, resourceStatus } of members) {
          const status = currentState?.operatingStatus ?? resourceStatus;
          // `NO_MONITOR` is a server nobody checks, which is no proof that it answers.
          targets.push({
            targetId: currentState?.address ?? targetSpec?.address ?? "",
            healthy: status === "ONLINE",
            status,
          });
        }
      }
      const status = balancer.currentState?.provisioningStatus ?? balancer.resourceStatus;
      return {
        id: loadBalancerId,
        status,
        allHealthy:
          balancer.resourceStatus === "READY" &&
          targets.length > 0 &&
          targets.every((target) => target.healthy),
        targets,
      };
    },

    async uploadCertificate({ name, certificate, privateKey, location }) {
      if (location === undefined) {
        throw new OpsCrewError(
          "INTERNAL",
          "OVHcloud keeps a certificate in one region, and none was named.",
        );
      }
      const region = { region: location };
      // Names aren't unique there: what an earlier run made for this very certificate is known by
      // the label of its first secret.
      const label = sha256Hex(certificate.trim());
      const list = (kind: "secret" | "container") =>
        client.get(`${v2}/keyManager/${kind}`, z.array(keptSchema), region);
      const secrets = (await list("secret")).filter(
        ({ currentState }) => currentState?.metadata?.[CERTIFICATE_LABEL] === label,
      );
      const secret = async (secretType: "CERTIFICATE" | "PRIVATE", payload: string) => {
        const secretName = `${name}-${secretType === "PRIVATE" ? "key" : "certificate"}`;
        const encoded = Buffer.from(`${payload.trim()}\n`).toString("base64");
        // OVHcloud's own form of the key, which nobody has masked yet: an error could repeat it.
        if (secretType === "PRIVATE") redactor.addLiteral(encoded, "load balancer certificate key");
        const made =
          secrets.find(({ currentState }) => currentState?.name === secretName) ??
          (await client.post(`${v2}/keyManager/secret`, keptSchema, {
            targetSpec: {
              location: region,
              name: secretName,
              secretType,
              payload: encoded,
              payloadContentType: "TEXT_PLAIN",
              metadata: { [CERTIFICATE_LABEL]: label },
            },
          }));
        return (await ready("secret", secretName, made)).id;
      };
      const refs = [
        { name: "certificate", secret: { id: await secret("CERTIFICATE", certificate) } },
        { name: "private_key", secret: { id: await secret("PRIVATE", privateKey) } },
      ];
      const found = (await list("container")).find(
        ({ currentState }) =>
          currentState?.name === name &&
          refs.every(({ name: ref, secret: { id } }) =>
            currentState.secretRefs?.some((one) => one.name === ref && one.secret.id === id),
          ),
      );
      const container = await ready(
        "container",
        name,
        found ??
          (await client.post(`${v2}/keyManager/container`, keptSchema, {
            targetSpec: { location: region, name, type: "CERTIFICATE", secretRefs: refs },
          })),
      );
      return { id: container.id, name };
    },

    async deleteCertificate(idOrName) {
      // Without an id it was never uploaded.
      if (!UUID.test(idOrName)) return false;
      const path = `${v2}/keyManager/container/${idOrName}` as const;
      let container: Kept;
      try {
        container = await client.get(path, keptSchema);
      } catch (error) {
        if (error instanceof OvhcloudStatusError && error.status === 404) return false;
        throw error;
      }
      await remove("container", idOrName);
      // The key last of all: with the container gone nothing refers to it.
      const left: string[] = [];
      let cause: unknown;
      for (const { secret } of container.currentState?.secretRefs ?? []) {
        try {
          await remove("secret", encodeURIComponent(secret.id));
        } catch (error) {
          left.push(secret.id);
          cause = error;
        }
      }
      if (left.length > 0) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `The certificate is out of OVHcloud's Key Manager, but not all it was made of: ${reason}`,
          { hint: `Delete these secrets there by hand: ${left.join(", ")}.`, cause },
        );
      }
      return true;
    },
  };
}

/** `value` as an OVHcloud id; anything else is refused before calling the API. */
function uuid(value: string, what: string): string {
  if (!UUID.test(value)) {
    throw new OpsCrewError("INVALID_INPUT", `"${value}" is not an OVHcloud ${what} id.`);
  }
  return value;
}
