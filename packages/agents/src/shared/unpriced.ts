import type { DesignOption } from "@opscrew/plan-schema";

/**
 * Portainer has no server price. For an own-server target, noServerCost supplies an explicit
 * free line for existing servers, shared hosts, Proxmox and unknown custom sizes. An ordered VPS
 * can be billed monthly even at €0. An empty breakdown gives no evidence of free billing.
 */
export function isUnpriced(option: Pick<DesignOption, "target" | "cost">): boolean {
  if (option.target.provider === "portainer") return true;
  if (option.target.provider !== "own") return false;
  const { breakdown } = option.cost;
  return breakdown.length > 0 && breakdown.every((item) => item.billing === "free");
}
