import { listText, OpsCrewError } from "@opscrew/core";
import {
  type K8sClient,
  type K8sResource,
  type K8sResourceRef,
  OPSCREW_APP_LABEL,
  OPSCREW_ENV_LABEL,
  OPSCREW_MANAGED_BY_LABEL,
  OPSCREW_MANAGED_BY_VALUE,
} from "./types";

/** The app and environment whose resources a plan changes. */
export interface K8sResourceOwner {
  readonly app: string;
  readonly environment: string;
}

/** The three labels that say a resource is OpsCrew's, and which app's and environment's. */
export const ownerLabels = ({ app, environment }: K8sResourceOwner): Record<string, string> => ({
  [OPSCREW_MANAGED_BY_LABEL]: OPSCREW_MANAGED_BY_VALUE,
  [OPSCREW_APP_LABEL]: app,
  [OPSCREW_ENV_LABEL]: environment,
});

/** The selector of everything that belongs to `owner`. */
export const ownerSelector = (owner: K8sResourceOwner): string =>
  Object.entries(ownerLabels(owner))
    .map(([label, value]) => `${label}=${value}`)
    .join(",");

/** Whether OpsCrew made `resource` for `owner`: all three labels say so. */
export const isOwnResource = (resource: K8sResource, owner: K8sResourceOwner): boolean =>
  Object.entries(ownerLabels(owner)).every(
    ([label, value]) => resource.metadata.labels?.[label] === value,
  );

/** The refusal to touch `refs`, which someone else made under names OpsCrew's app needs. */
export function notOwnError(
  namespace: string,
  owner: K8sResourceOwner,
  refs: readonly K8sResourceRef[],
): OpsCrewError {
  const names = listText(refs.map(({ kind, name }) => `${kind}/${name}`));
  const [them, those] = refs.length === 1 ? ["it", "that one"] : ["them", "those"];
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${names} in namespace "${namespace}" ${refs.length === 1 ? "is" : "are"} there already, and OpsCrew didn't make ${them} for ${owner.app} (${owner.environment}). OpsCrew would overwrite ${them}, and \`opscrew destroy\` would delete ${them} later. Nothing was changed.`,
    {
      hint: `Rename or remove ${those}, or give the app a namespace of its own. If OpsCrew did make ${them} and someone took the labels off, put them back: ${ownerSelector(owner).replaceAll(",", ", ")}.`,
    },
  );
}

/**
 * Refuses a change to resources that exist without OpsCrew's labels for this app and environment:
 * Server-Side Apply would adopt them and take over their fields.
 */
export async function assertOwnResources(
  client: K8sClient,
  namespace: string,
  owner: K8sResourceOwner,
  refs: readonly K8sResourceRef[],
): Promise<void> {
  const foreign: K8sResourceRef[] = [];
  for (const ref of refs) {
    const live = await client.getResource(namespace, ref);
    if (live !== undefined && !isOwnResource(live, owner)) foreign.push(ref);
  }
  if (foreign.length > 0) throw notOwnError(namespace, owner, foreign);
}
