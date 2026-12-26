/**
 * The bucket OpsCrew makes for an app at its own cloud, and the settings the app gets of it (feature
 * 109). The app signs in as the identity it runs as, so there is no key among them, but for an S3
 * client on Google Cloud, which gets one that OpsCrew makes after the apply. A bucket of OpsCrew
 * 0.2.17 or before is in the plan without a way in: the app isn't connected to it.
 */
import { isStorageKeyName, isStorageRegionName } from "@opscrew/detect";
import { type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";

/** Stands for the bucket's name until the infrastructure is there. */
export const MANAGED_BUCKET = "app-bucket.opscrew.invalid";

/** The variable the app gets the bucket's name in when its code reads none OpsCrew knows. */
export const DEFAULT_BUCKET_VARIABLE = "S3_BUCKET";
/** The same for an app with Google's own client. */
export const DEFAULT_GOOGLE_VARIABLE = "GCS_BUCKET";

/** Stand for the halves of the bucket's key: neither is on this computer, until the app moves away. */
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

/** Whether the design has no bucket for the app, or only keeps one that it no longer uses. */
export function partsFromBucket({ target }: Pick<DeployPlan, "target">): boolean {
  if (!isManagedCloudTarget(target)) return false;
  const { storage } = target.components;
  return storage === undefined || storage.config.appAccess === false;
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

/** Who else gets at the files of an app that shares its server, by how the app signs in. */
export const sharedServerText = (signIn: "role" | "google" | "key"): string =>
  signIn === "key"
    ? "The app's server may read the key of the bucket from Secret Manager as itself, so every container on it can get the key, and read and write the app's files, not only the app's own."
    : "The app's server signs in to the bucket as one, so every container on it can read and write the app's files, not only the app's own.";

/** The last step of each order: the app may write to its former storage until the deploy. */
export const COPY_AGAIN =
  "after the deploy copy once more what is missing in the bucket, without overwriting what is there";

/** What to do in which order, for an app whose bucket may be there already or not. */
export const COPY_ORDER = `provision when nobody uploads files, copy the files as soon as the bucket is there (before the provision, if it is there already), then deploy, and ${COPY_AGAIN}`;

/**
 * When an app that runs uses the bucket it moves to, and what to do in which order. The new copies
 * that a cloud starts read the settings as they are then.
 */
export const switchText = (there: boolean): string =>
  `The app may look for its files there before the next deploy: new copies of the version that runs now can use the bucket right after \`opscrew provision\`. ${
    there
      ? `So copy the files to the bucket first, then provision, then deploy, and ${COPY_AGAIN}.`
      : `OpsCrew makes the bucket there, and it is empty. So provision when nobody uploads files, copy the files as soon as the bucket is there, then deploy, and ${COPY_AGAIN}.`
  }`;

/** What gives the app back its right to sign links to its files. */
export const SIGN_LINKS_TEXT =
  "If the app does sign links, run `opscrew design --set storage.signsLinks=true`";

/** The region's variables that an AWS client reads by itself. */
export const SDK_REGIONS = ["AWS_REGION", "AWS_DEFAULT_REGION"] as const;
/** Where Google's own client, or the app, reads a key of its own from. */
const GOOGLE_KEY =
  /^(?:GOOGLE_(?:APPLICATION_|CLOUD_)?CREDENTIALS(?:_JSON)?|(?:GOOGLE_CLOUD|GCLOUD)_KEYFILE(?:_JSON)?|(?:GCS|GS|GCLOUD_STORAGE|GOOGLE_CLOUD_STORAGE)_(?:\w+_)?(?:KEY_?FILE(?:NAME)?|CREDENTIALS|PRIVATE_KEY|CLIENT_EMAIL))$/;

export const isRegionVariable = (name: string): boolean =>
  (SDK_REGIONS as readonly string[]).includes(name) || isStorageRegionName(name);

/** The keys an AWS client reads by itself, which the app may use for another service too. */
export const isSdkKeyVariable = (name: string): boolean =>
  /^AWS_(?:ACCESS|SECRET|SESSION)_/.test(name);

/** Of a key's two halves, the one nobody may see. */
const SECRET_HALF = /SECRET|PASSWORD/;

export const isGoogleKeyVariable = (name: string): boolean => GOOGLE_KEY.test(name);

/** One of them that isn't named after the storage: the app may have it for another of Google's services. */
export const isSharedGoogleKey = (name: string): boolean =>
  isGoogleKeyVariable(name) && !/^(?:GCS|GS|GCLOUD_STORAGE|GOOGLE_CLOUD_STORAGE)_/.test(name);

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
    .filter(({ name, source }) => source === "derived" && isStorageKeyName(name))
    .map(({ name }) => name);
  return {
    ids: names.filter((name) => !SECRET_HALF.test(name)),
    secrets: names.filter((name) => SECRET_HALF.test(name)),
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
  if (!isStorageKeyName(name) || name.endsWith("SESSION_TOKEN")) return undefined;
  return SECRET_HALF.test(name) ? MANAGED_KEY_SECRET : MANAGED_KEY_ID;
}
