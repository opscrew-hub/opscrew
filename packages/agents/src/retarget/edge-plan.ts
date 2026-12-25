/**
 * What an infrastructure plan may change when it sends visitors elsewhere behind a third-party edge
 * (#607): in the edge's origin server, or with only the records at that provider in the app's
 * records, the address they lead to. Every other setting stays, so the plan does what its approval
 * says.
 */
import type { ResourceChange } from "@opscrew/contracts";
import { changedAttributes, planChange, sameWithout } from "../destroy/checks";
import { EDGE_AAAA_RECORD } from "./texts";

/**
 * Where each resource names the server it leads to: an attribute, or `leaf` within that block. The
 * providers' schemas keep every other value over an update (none is only known after the apply).
 */
const LEADS: Readonly<Record<string, { attribute: string; leaf?: string }>> = {
  bunnynet_pullzone: { attribute: "origin", leaf: "url" },
  gcore_cdn_origingroup: { attribute: "origin", leaf: "source" },
  bunnynet_dns_record: { attribute: "value" },
  gcore_dns_zone_record: { attribute: "resource_record", leaf: "content" },
};

/** The app's own resources in the provider's module, by what changes. */
const OWN = {
  origin: /^module\.edge\.(?:bunnynet_pullzone|gcore_cdn_origingroup)\.this\[0\]$/,
  records: /^module\.(?:edge|dns)\.(?:bunnynet_dns_record|gcore_dns_zone_record)\.(?:a|aaaa)\[0\]$/,
} as const;

/**
 * Lets a change through (`true`) when it only leads visitors to another server: the `kind`'s own
 * resource updated in place in its address alone, or for `records` the AAAA record's `family`
 * action, when one server has no IPv6 address. Otherwise `false`, or which settings are in the way.
 */
export function edgeSwitchChange(
  kind: keyof typeof OWN,
  family: "create" | "delete" | undefined,
): (change: ResourceChange, planJson: unknown) => boolean | string {
  return (change, planJson) => {
    const { address, action, type } = change;
    if (kind === "records" && EDGE_AAAA_RECORD.test(address) && action === family) return true;
    const leads = LEADS[type];
    if (action !== "update" || leads === undefined || !OWN[kind].test(address)) return false;
    const detail = planChange(planJson, address);
    if (detail === undefined) return "OpsCrew could not tell which settings change";
    const { before, after, unknown } = detail;
    const { attribute, leaf } = leads;
    const other = changedAttributes(before, after, unknown).filter(
      (name) =>
        name !== attribute ||
        unknown[name] === true ||
        (leaf !== undefined && !sameWithout(leaf, before[name], after[name], unknown[name])),
    );
    return other.length === 0 || other.join(", ");
  };
}
