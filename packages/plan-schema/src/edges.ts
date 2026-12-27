/**
 * Edge proxy providers supported by `opscrew/plan.yaml` (feature 119): the one place in
 * `@opscrew/plan-schema` that lists them and records which authenticate to the origin with
 * OpsCrew's shared header. `@opscrew/edge-providers` holds each provider's full definition and
 * imports this package, so it can't be read here; a test in `@opscrew/agents` keeps both in step.
 */

/** Edge proxy provider ids supported by `opscrew/plan.yaml`. */
export type EdgeProviderId = "cloudflare" | "bunny" | "gcore" | "fastly";

/** What `opscrew/plan.yaml` needs to know about an edge proxy provider. */
export interface EdgePlanFacts {
  /** Whether the edge authenticates to the origin with OpsCrew's shared origin header. */
  readonly sharedHeader: boolean;
}

/**
 * Every edge proxy provider `opscrew/plan.yaml` knows, in schema order. Adding an id to
 * {@link EdgeProviderId} without a row here fails the type check.
 */
export const EDGES: Readonly<Record<EdgeProviderId, EdgePlanFacts>> = {
  cloudflare: { sharedHeader: false },
  bunny: { sharedHeader: true },
  gcore: { sharedHeader: true },
  fastly: { sharedHeader: false },
};

/** Edge proxy provider ids in schema order (`WebPortsOpenToSchema` and plan rules). */
export const EDGE_PROVIDER_IDS = Object.keys(EDGES) as [EdgeProviderId, ...EdgeProviderId[]];

/** Edge proxy providers that may sit in front of another DNS host (`dns.edge`, `deployment.edgeNames`). */
export type SeparateEdgeProviderId = Exclude<EdgeProviderId, "cloudflare">;

/** Separate edge proxy provider ids in schema order. */
export const SEPARATE_EDGE_PROVIDER_IDS = EDGE_PROVIDER_IDS.filter(
  (id): id is SeparateEdgeProviderId => id !== "cloudflare",
) as [SeparateEdgeProviderId, ...SeparateEdgeProviderId[]];

/** Edge proxy providers that authenticate to the origin with OpsCrew's shared origin header. */
export const SHARED_HEADER_EDGE_IDS: readonly EdgeProviderId[] = EDGE_PROVIDER_IDS.filter(
  (id) => EDGES[id].sharedHeader,
);
