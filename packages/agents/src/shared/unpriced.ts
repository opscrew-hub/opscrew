import type { DesignOption } from "@opscrew/plan-schema";

/**
 * True for a design option without a server price (FR-913, FR-1015): the user's own server, which
 * they already pay for, or their Portainer, which they already run. An ordered VPS (OVHcloud VPS,
 * netcup) uses `provider: "own"` with a positive monthly cost and is priced.
 */
export function isUnpriced(option: Pick<DesignOption, "target" | "cost">): boolean {
  if (option.target.provider === "portainer") return true;
  return option.target.provider === "own" && option.cost.monthly.amount === 0;
}
