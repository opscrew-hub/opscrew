/**
 * What `drift` says of the pool's own project at its provider (ADR 0042 D5; feature 100, T10010):
 * what the pool's token sees there that isn't the pool's, in the provider's words, or that nothing
 * else is there. Read-only.
 */
import type { PoolTokenReprobeResult } from "../provision/autoscale-pool";
import { AREA_TITLES, type HostDifference } from "./host";

/** {@link poolProjectDrift}'s outcome: a difference, or notes when there is none. */
export interface PoolProjectDrift {
  difference?: HostDifference;
  notes: string[];
}

/**
 * The pool's project as `probe` found it, for `drift`; `flag` is the commands' ` --env <name>`.
 * The servers a controller made are the pool's own, so they are no difference: `opscrew status`
 * says how many run.
 */
export function poolProjectDrift(
  probe: PoolTokenReprobeResult | undefined,
  flag: string,
): PoolProjectDrift {
  if (probe === undefined) return { notes: [] };
  if (probe.status === "ok") {
    return {
      notes: [
        `The pool's ${probe.place} holds nothing outside this app's pool. \`opscrew status${flag}\` says how many of its servers run.`,
      ],
    };
  }
  if (probe.status === "skipped") return { notes: [probe.reason] };
  if (probe.status === "error") return { notes: [probe.detail] };
  const next = `Remove the foreign resource(s) from the pool ${probe.place} or rotate the token with \`opscrew rotate${flag} controller-token\`.`;
  return {
    difference: {
      area: "autoscale-pool",
      title: AREA_TITLES["autoscale-pool"],
      detail: `${probe.detail} ${next}`,
      restoredByProvision: false,
    },
    notes: [],
  };
}
