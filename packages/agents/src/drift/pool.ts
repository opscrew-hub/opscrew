/**
 * What `drift` says of the pool's own project at its provider (ADR 0042 D5; feature 100, T10010):
 * everything the pool's token sees there that isn't the pool's, each by its kind and name, or that
 * nothing else is there. Read-only.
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
        `The pool's project holds nothing outside this app's pool. \`opscrew status${flag}\` says how many of its servers run.`,
      ],
    };
  }
  if (probe.status === "skipped") return { notes: [probe.reason] };
  if (probe.status === "error") return { notes: [probe.detail] };
  const others = probe.probe.foreignResources.map((r) => `${r.kind} "${r.name}" (id ${r.id})`);
  const next = `Remove the foreign resource(s) from the pool project or rotate the token with \`opscrew rotate${flag} controller-token\`.`;
  // The provider's own words name the first ones; with more, the whole list follows.
  const listed = others.every((other) => probe.detail.includes(other));
  return {
    difference: {
      area: "autoscale-pool",
      title: AREA_TITLES["autoscale-pool"],
      detail: `${probe.detail} ${listed ? "" : `In the pool's project but not the pool's: ${others.join(", ")}. `}${next}`,
      restoredByProvision: false,
    },
    notes: [],
  };
}
