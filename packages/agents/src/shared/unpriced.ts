import type { DesignOption } from "@opscrew/plan-schema";

/**
 * True for a design option without a server price (FR-913, FR-1015): the user's own server, which
 * they already pay for, their Proxmox VM / shared server (all billed `free` via `noServerCost`),
 * or their Portainer, which they already run. An ordered VPS (OVHcloud VPS, netcup) uses
 * `provider: "own"` with non-`free` billing in its cost breakdown and is priced (even at €0 promo).
 */
export function isUnpriced(option: Pick<DesignOption, "target" | "cost">): boolean {
  if (option.target.provider === "portainer") return true;
  if (option.target.provider !== "own") return false;
  const { breakdown, monthly } = option.cost;
  return breakdown.length > 0
    ? breakdown.every((item) => item.billing === "free")
    : monthly.amount === 0;
}
