import type { DesignOption } from "@opscrew/plan-schema";

/**
 * Portainer and the user's Kubernetes cluster have no server price. For an own-server target, noServerCost supplies an explicit
 * free line for existing servers, shared hosts, Proxmox and unknown custom sizes. An ordered VPS
 * can be billed monthly even at €0. An empty breakdown gives no evidence of free billing.
 */
export function isUnpriced(option: Pick<DesignOption, "target" | "cost">): boolean {
  const { provider } = option.target;
  if (provider === "portainer" || provider === "kubernetes") return true;
  if (provider !== "own") return false;
  const { breakdown } = option.cost;
  return breakdown.length > 0 && breakdown.every((item) => item.billing === "free");
}
