import type { CloudDeployTarget, CloudProvider } from "@opscrew/plan-schema";
import { CLOUD_TARGET_PROVIDERS } from "@opscrew/providers";
import { cloudTarget } from "../providers";
import { testPlan } from "./plans";

/** Every move direction between two cloud targets: `[from, to]`. */
export const DIRECTIONS: readonly (readonly [CloudProvider, CloudProvider])[] =
  CLOUD_TARGET_PROVIDERS.flatMap(({ id: from }) =>
    CLOUD_TARGET_PROVIDERS.filter(({ id }) => id !== from).map(
      ({ id: to }) => [from as CloudProvider, to as CloudProvider] as const,
    ),
  );

/**
 * The two cloud providers whose moves' rendered files the snapshots hold (SC-2602): the first two
 * in the registry's order. The other providers are checked by the tests that iterate
 * `CLOUD_TARGET_PROVIDERS` or {@link DIRECTIONS}.
 */
export const SNAPSHOT_PROVIDERS: readonly CloudProvider[] = CLOUD_TARGET_PROVIDERS.slice(0, 2).map(
  ({ id }) => id as CloudProvider,
);

/** The move directions between the {@link SNAPSHOT_PROVIDERS}. */
export const SNAPSHOT_DIRECTIONS = DIRECTIONS.filter(([from, to]) =>
  [from, to].every((provider) => SNAPSHOT_PROVIDERS.includes(provider)),
);

/** The fixture target of a provider (the same values `testPlan` uses). */
export function testTarget(provider: CloudProvider): CloudDeployTarget {
  return cloudTarget(testPlan({ provider }).target);
}
