/**
 * The scratch volume of an app's scheduled restore drills (feature 125, D9), the one volume an `apply`
 * may delete. Several things must say that it is one, so that no label on a database's volume is enough.
 */
import { OpsCrewError } from "@opscrew/core";
import { K8S_VOLUME_CLAIM, OPSCREW_DATABASE_LABEL } from "./database";
import { SCRATCH_NAME } from "./hash";
import { isOwnResource, type K8sResourceOwner, ownerSelector } from "./ownership";
import { K8sApiError, type K8sClient, type K8sResource, OPSCREW_COMPONENT_LABEL } from "./types";

/** The `opscrew.dev/component` of what a schedule of restore drills keeps in the namespace. */
export const OPSCREW_DRILL_SCHEDULE_COMPONENT = "drill-schedule";

/** The volumes a StatefulSet's Pods use, by name. */
function volumesOf({ spec }: K8sResource): string[] {
  const { template } = (spec ?? {}) as {
    template?: {
      spec?: { volumes?: { persistentVolumeClaim?: { claimName?: string } }[] };
    };
  };
  return (template?.spec?.volumes ?? []).flatMap(
    ({ persistentVolumeClaim }) => persistentVolumeClaim?.claimName ?? [],
  );
}

/** The scratch volumes of `owner`'s drills; none where OpsCrew's login may not list volumes. */
export async function scratchVolumes(
  client: K8sClient,
  namespace: string,
  owner: K8sResourceOwner,
): Promise<K8sResource[]> {
  const labelSelector = `${ownerSelector(owner)},${OPSCREW_COMPONENT_LABEL}=${OPSCREW_DRILL_SCHEDULE_COMPONENT}`;
  const { apiVersion, kind } = K8S_VOLUME_CLAIM;
  try {
    const found = await client.listResources(namespace, apiVersion, kind, { labelSelector });
    if (found.length === 0) return [];
    const sets = await client.listResources(namespace, "apps/v1", "StatefulSet");
    const used = new Set(sets.flatMap(volumesOf));
    return found.filter(
      (volume) =>
        isOwnResource(volume, owner) &&
        SCRATCH_NAME.test(volume.metadata.name) &&
        volume.metadata.labels?.[OPSCREW_COMPONENT_LABEL] === OPSCREW_DRILL_SCHEDULE_COMPONENT &&
        volume.metadata.labels[OPSCREW_DATABASE_LABEL] === undefined &&
        !used.has(volume.metadata.name),
    );
  } catch (error) {
    if (error instanceof K8sApiError && [403, 404].includes(error.status)) return [];
    throw error;
  }
}

/** Stops before a volume that isn't the scratch volume the approved plan names. */
export async function assertScratchVolumes(
  client: K8sClient,
  namespace: string,
  owner: K8sResourceOwner,
  volumes: readonly { readonly name: string; readonly uid: string }[],
): Promise<void> {
  if (volumes.length === 0) return;
  const now = await scratchVolumes(client, namespace, owner);
  for (const { name, uid } of volumes) {
    if (now.some(({ metadata }) => metadata.name === name && metadata.uid === uid)) continue;
    const live = await client.getResource(namespace, { ...K8S_VOLUME_CLAIM, name });
    if (live === undefined) continue;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The volume "${name}" in namespace "${namespace}" isn't the drills' scratch volume this plan was made for. Nothing was changed.`,
      { hint: "Run the command again and look at the new plan before you approve it." },
    );
  }
}
