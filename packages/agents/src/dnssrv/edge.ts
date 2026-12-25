/**
 * The edge proxy in front of a domain in OpsCrew Managed DNS (#599): where the domain's records
 * point and what proves its names to the edge, read from the infrastructure's outputs. The
 * outputs have the same names for every edge (`@opscrew/iac-templates`, `infra`).
 */
import { OpsCrewError } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import type { DeployPlan } from "@opscrew/plan-schema";
import { z } from "zod";

/** Where the records of an app behind an edge point. */
export interface DnssrvEdge {
  displayName: string;
  /** The edge's hostname: the CNAME (below the zone's apex) or ALIAS (at it) target. */
  cname: string;
  /** The edge's anycast addresses for a zone's apex; empty when it publishes none. */
  ipv4: readonly string[];
  ipv6: readonly string[];
  /** The CNAME records that prove the names to the edge's certificate authority. */
  validation: readonly { name: string; target: string }[];
}

const OutputsSchema = z.object({
  edge_cname_target: z.string().min(1).nullish(),
  edge_ipv4_targets: z.array(z.ipv4()).nullish(),
  edge_ipv6_targets: z.array(z.ipv6()).nullish(),
  edge_tls_validation_records: z
    .record(
      z.string(),
      z.object({ type: z.string(), name: z.string().min(1), value: z.string().min(1) }),
    )
    .nullish(),
});

const hostname = (value: string) => value.trim().replace(/\.+$/, "").toLowerCase();

/** The hostnames an edge serves for the plan's domain: the domain, and `www.` with `dns.www`. */
export function edgeHostnames(plan: Pick<DeployPlan, "dns">): string[] {
  const { domain, www } = plan.dns;
  return domain === undefined ? [] : [domain, ...(www ? [`www.${domain}`] : [])];
}

/** The names a certificate authority reads to prove the domain and its `www.`. */
export function validationNames(domain: string): string[] {
  return [
    `_acme-challenge.${domain}`,
    ...(domain.startsWith("www.") ? [] : [`_acme-challenge.www.${domain}`]),
  ];
}

/**
 * True for an edge that gets its certificate by a DNS record, before any visitor reaches it; the
 * others get it only once the name points at them.
 */
export function edgeProvesByDns(plan: Pick<DeployPlan, "dns">): boolean {
  if (plan.dns.edge === undefined) return false;
  const outputs = edgeProvider(plan.dns.edge).terraform.root?.edgeDnsOutputs;
  return outputs?.tlsValidationRecords !== undefined;
}

/**
 * The edge in front of the plan's domain, from the infrastructure's `outputs`; undefined without
 * `dns.edge`, or while the outputs don't have its hostname.
 */
export function dnssrvEdgeOf(
  plan: Pick<DeployPlan, "dns">,
  outputs: Readonly<Record<string, unknown>>,
): DnssrvEdge | undefined {
  const { domain, edge } = plan.dns;
  if (edge === undefined || domain === undefined) return undefined;
  const { displayName } = edgeProvider(edge);
  const parsed = OutputsSchema.safeParse(outputs);
  if (!parsed.success) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `The infrastructure's outputs describe ${displayName} in a shape OpsCrew does not know, so OpsCrew did not write the domain's records.`,
      { hint: "Update OpsCrew (npx opscrew@latest), then run the command again." },
    );
  }
  const found = parsed.data;
  if (found.edge_cname_target === undefined || found.edge_cname_target === null) return undefined;
  const allowed = validationNames(domain);
  const validation = Object.values(found.edge_tls_validation_records ?? {}).map((record) => {
    const name = hostname(record.name);
    if (record.type !== "CNAME" || !allowed.includes(name)) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `${displayName} asks for a ${record.type} record at ${name} to prove the domain, which OpsCrew can't write in OpsCrew Managed DNS.`,
        { hint: "Update OpsCrew (npx opscrew@latest), then run the command again." },
      );
    }
    return { name, target: hostname(record.value) };
  });
  return {
    displayName,
    cname: hostname(found.edge_cname_target),
    ipv4: found.edge_ipv4_targets ?? [],
    ipv6: found.edge_ipv6_targets ?? [],
    validation: validation.sort((a, b) => a.name.localeCompare(b.name)),
  };
}
