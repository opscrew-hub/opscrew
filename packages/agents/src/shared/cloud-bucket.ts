/**
 * The bucket OpsCrew makes for an app at its own cloud, and the settings the app gets of it (feature
 * 109). The app signs in as the identity it runs as, so there is no key among them, but for an S3
 * client on Google Cloud, which gets one that OpsCrew makes after the apply. A bucket of OpsCrew
 * 0.2.17 or before is in the plan without a way in: the app isn't connected to it.
 */
import { type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";

/** Stands for the bucket's name until the infrastructure is there. */
export const MANAGED_BUCKET = "app-bucket.opscrew.invalid";

/** The variable the app gets the bucket's name in when its code reads none OpsCrew knows. */
export const DEFAULT_BUCKET_VARIABLE = "S3_BUCKET";
/** The same for an app with Google's own client. */
export const DEFAULT_GOOGLE_VARIABLE = "GCS_BUCKET";

/** Stand for the halves of the bucket's key: neither is on this computer at any time. */
export const MANAGED_KEY_ID = "storage-key-id.opscrew.invalid";
export const MANAGED_KEY_SECRET = "storage-key.opscrew.invalid";

/** The key's variables that every S3 client reads. The first says which key the app has. */
export const KEY_ID_VARIABLE = "AWS_ACCESS_KEY_ID";
export const KEY_SECRET_VARIABLE = "AWS_SECRET_ACCESS_KEY";
/** Where every S3 client reads the address from, and Google's. */
export const ENDPOINT_VARIABLE = "AWS_ENDPOINT_URL_S3";
const GOOGLE_ENDPOINT = "https://storage.googleapis.com";
/** AWS's clients send checksums that other storage may refuse, unless these say otherwise. */
export const CHECKSUM_VARIABLES = [
  "AWS_REQUEST_CHECKSUM_CALCULATION",
  "AWS_RESPONSE_CHECKSUM_VALIDATION",
] as const;

/** The settings of the bucket of `plan` the app is connected to, if there is one. */
export function connectedBucket(
  plan: Pick<DeployPlan, "target">,
): Readonly<Record<string, string | number | boolean>> | undefined {
  const { target } = plan;
  if (!isManagedCloudTarget(target)) return undefined;
  const config = target.components.storage?.config;
  return config?.appAccess === true ? config : undefined;
}

/**
 * How the app signs in to its bucket: with the `role` it runs as on AWS, as its account with
 * Google's own client (`google`), or with a `key`, as an S3 client on Google Cloud.
 */
export function bucketSignIn(
  plan: Pick<DeployPlan, "target">,
): "role" | "google" | "key" | undefined {
  const config = connectedBucket(plan);
  if (config === undefined) return undefined;
  if (plan.target.provider !== "gcp") return "role";
  return config.s3Key === true ? "key" : "google";
}

/** The region's variables that an AWS client reads by itself. */
export const SDK_REGIONS = ["AWS_REGION", "AWS_DEFAULT_REGION"] as const;
/** The app's own names for it: `S3_REGION`, django-storages' `AWS_S3_REGION_NAME`. */
const REGION_VARIABLE = /^(?:AWS_)?(?:S3|STORAGE|BUCKET)_(?:\w+_)?REGION(?:_NAME)?$/;
/** The app's own names for its storage's keys, and the ones an AWS client reads. */
const KEY_VARIABLE =
  /^(?:AWS_)?(?:S3|STORAGE|OBJECT_STORAGE|BUCKET)_(?:\w+_)?(?:ACCESS_KEY(?:_ID)?|SECRET(?:_ACCESS)?(?:_KEY)?|SESSION_TOKEN)$/;
const SDK_KEYS = [KEY_ID_VARIABLE, KEY_SECRET_VARIABLE, "AWS_SESSION_TOKEN"];
/** Where Google's own client, or the app, reads a key of its own from. */
const GOOGLE_KEY =
  /^(?:GOOGLE_APPLICATION_CREDENTIALS|(?:GCS|GS|GCLOUD_STORAGE|GOOGLE_CLOUD_STORAGE)_(?:\w+_)?(?:KEY_?FILE(?:NAME)?|CREDENTIALS|PRIVATE_KEY|CLIENT_EMAIL))$/;

export const isRegionVariable = (name: string): boolean =>
  (SDK_REGIONS as readonly string[]).includes(name) || REGION_VARIABLE.test(name);

export const isStorageKeyVariable = (name: string): boolean =>
  SDK_KEYS.includes(name) || KEY_VARIABLE.test(name);

export const isGoogleKeyVariable = (name: string): boolean => GOOGLE_KEY.test(name);

export const isChecksumVariable = (name: string): boolean =>
  (CHECKSUM_VARIABLES as readonly string[]).includes(name);

/** Google's own client takes the bucket's name from any variable of this form. */
const BUCKET_NAME = /(?:^|_)BUCKET(?:_NAME)?$/;

/**
 * The app's variables with the halves of its bucket's key, which OpsCrew writes to the cloud's
 * store itself; undefined for an app that signs in without one.
 */
export function storageKeyVariables(
  plan: Pick<DeployPlan, "target" | "app">,
): { ids: string[]; secrets: string[] } | undefined {
  if (bucketSignIn(plan) !== "key") return undefined;
  const names = plan.app.env
    .filter(({ name, source }) => source === "derived" && isStorageKeyVariable(name))
    .map(({ name }) => name);
  return {
    ids: names.filter((name) => !name.includes("SECRET")),
    secrets: names.filter((name) => name.includes("SECRET")),
  };
}

/** The value of the derived setting `name` of the app's connected bucket; undefined for another. */
export function connectedBucketValue(
  name: string,
  kind: string | undefined,
  plan: Pick<DeployPlan, "target">,
): string | undefined {
  const { target } = plan;
  const signIn = bucketSignIn(plan);
  if (signIn === undefined || !isManagedCloudTarget(target)) return undefined;
  if (kind === "bucket" || (signIn === "google" && BUCKET_NAME.test(name))) return MANAGED_BUCKET;
  if (signIn === "google") return undefined;
  if (signIn === "role") return isRegionVariable(name) ? target.region : undefined;
  if (isRegionVariable(name)) return "auto";
  if (isChecksumVariable(name)) return "when_required";
  if (kind === "endpoint") return GOOGLE_ENDPOINT;
  if (kind === "path-style") return "true";
  if (!isStorageKeyVariable(name) || name.endsWith("SESSION_TOKEN")) return undefined;
  return name.includes("SECRET") ? MANAGED_KEY_SECRET : MANAGED_KEY_ID;
}
