/**
 * The bucket OpsCrew makes for an app at its own cloud, and the settings the app gets of it (feature
 * 109). The app signs in as the identity it runs as, so there is no key among them. A bucket of
 * OpsCrew 0.2.17 or before is in the plan without that way in: the app isn't connected to it.
 */
import { type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";

/** Stands for the bucket's name until the infrastructure is there. */
export const MANAGED_BUCKET = "app-bucket.opscrew.invalid";

/** The variable the app gets the bucket's name in when its code reads none OpsCrew knows. */
export const DEFAULT_BUCKET_VARIABLE = "S3_BUCKET";

/** The settings of the bucket of `plan` the app is connected to, if there is one. */
export function connectedBucket(
  plan: Pick<DeployPlan, "target">,
): Readonly<Record<string, string | number | boolean>> | undefined {
  const { target } = plan;
  if (!isManagedCloudTarget(target)) return undefined;
  const config = target.components.storage?.config;
  return config?.appAccess === true ? config : undefined;
}

/** The region's variables that an AWS client reads by itself. */
export const SDK_REGIONS = ["AWS_REGION", "AWS_DEFAULT_REGION"] as const;
/** The app's own names for it: `S3_REGION`, django-storages' `AWS_S3_REGION_NAME`. */
const REGION_VARIABLE = /^(?:AWS_)?(?:S3|STORAGE|BUCKET)_(?:\w+_)?REGION(?:_NAME)?$/;
/** The app's own names for its storage's keys, and the ones an AWS client reads. */
const KEY_VARIABLE =
  /^(?:AWS_)?(?:S3|STORAGE|OBJECT_STORAGE|BUCKET)_(?:\w+_)?(?:ACCESS_KEY(?:_ID)?|SECRET(?:_ACCESS)?(?:_KEY)?|SESSION_TOKEN)$/;
const SDK_KEYS = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];

export const isRegionVariable = (name: string): boolean =>
  (SDK_REGIONS as readonly string[]).includes(name) || REGION_VARIABLE.test(name);

export const isStorageKeyVariable = (name: string): boolean =>
  SDK_KEYS.includes(name) || KEY_VARIABLE.test(name);

/** The value of the derived setting `name` of the app's connected bucket; undefined for another. */
export function connectedBucketValue(
  name: string,
  kind: string | undefined,
  plan: Pick<DeployPlan, "target">,
): string | undefined {
  if (connectedBucket(plan) === undefined || !isManagedCloudTarget(plan.target)) return undefined;
  if (isRegionVariable(name)) return plan.target.region;
  return kind === "bucket" ? MANAGED_BUCKET : undefined;
}
