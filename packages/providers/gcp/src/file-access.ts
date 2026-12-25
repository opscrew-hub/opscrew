/**
 * The bucket OpsCrew makes for an app's files on Google Cloud, and the app's way into it (feature
 * 109). An app with Google's own client signs in as the account it runs as, so no key exists. An S3
 * client can't: it gets a key of an account that knows this bucket alone, made after the apply, so
 * that its secret is never in a plan or the state (`file-keys.ts`).
 */
import type { ManagedCloudAppBucket } from "@opscrew/contracts";
import type { GcpComponentDecision, GcpTarget } from "@opscrew/plan-schema";
import { GcpProviderError } from "./connector";
import { GCP_UNIT_RATES_USD, regionalUsd, roundUsd } from "./pricing";

export const GCP_BUCKET_SERVICE = "cloud-storage";

/** After how many days an upload in parts that nobody finished is deleted. */
export const UNFINISHED_UPLOAD_DAYS = 7;

/** What the user can set of the bucket: its price's sizes, and which client the app has. */
const SIZES = ["storageGb", "egressGbPerMonth"] as const;
const S3_KEY = "s3Key";
const SIGNS_LINKS = "signsLinks";

/** The bucket the app is let into. */
export interface GcpAppBucket {
  /** Browsers upload to it with addresses the app signs. */
  readonly browserUploads: boolean;
  /** The app signs links as the account it runs as. */
  readonly signsLinks: boolean;
  /** The app's client is one for S3, which signs in with a key. */
  readonly s3Key: boolean;
}

/** The bucket of `target` that the app is let into, if any. */
export function gcpAppBucket(target: Pick<GcpTarget, "components">): GcpAppBucket | undefined {
  const config = target.components.storage?.config;
  if (config?.appAccess !== true) return undefined;
  const s3Key = config[S3_KEY] === true;
  return {
    browserUploads: config.browserUploads === true,
    signsLinks: config.signsLinks === true && !s3Key,
    s3Key,
  };
}

/** Whether OpsCrew's own name for it is one that no other project has, which it keeps. */
export const gcpNamesBucket = (target: Pick<GcpTarget, "components">): boolean =>
  target.components.storage?.config.ownName === true;

/**
 * Whether the app is, or was, let into it: the bucket then has the rule for unfinished uploads. One
 * from before that has none of it.
 */
export const gcpBucketUsed = (target: Pick<GcpTarget, "components">): boolean =>
  target.components.storage?.config?.appAccess !== undefined;

type BucketUse = Pick<ManagedCloudAppBucket, "storageGb" | "egressGbPerMonth">;

/**
 * What the bucket costs a month: the files, a request for each MB written once or sent, and the
 * traffic to the internet.
 */
export function gcpBucketMonthlyUsd(use: BucketUse, region: string): number {
  const rates = GCP_UNIT_RATES_USD;
  const kept = use.storageGb * (rates.storageGbMonthly + rates.storagePerThousandWrites);
  const reads = use.egressGbPerMonth * rates.storagePerThousandReads;
  return roundUsd(regionalUsd(kept + reads, region) + use.egressGbPerMonth * rates.egressPerGb);
}

/** What the bucket is for and costs: only what it holds once the app no longer uses it. */
function priceOf(
  { storageGb, egressGbPerMonth }: BucketUse,
  region: string,
  { connected, s3Key }: { connected: boolean; s3Key: boolean },
): Pick<GcpComponentDecision, "monthlyCostUsd" | "why"> {
  return connected
    ? {
        why: `A private Cloud Storage bucket for the app's files, ${s3Key ? "which the app's S3 client reaches with a key for this bucket alone" : "which only the app's own service account reaches: no key exists"}. Priced for ${storageGb} GB stored and ${egressGbPerMonth} GB sent a month, with their requests (--set storage.storageGb and storage.egressGbPerMonth).`,
        monthlyCostUsd: gcpBucketMonthlyUsd({ storageGb, egressGbPerMonth }, region),
      }
    : {
        why: `The private Cloud Storage bucket the app no longer uses, with the files in it. Priced for ${storageGb} GB stored (--set storage.storageGb).`,
        monthlyCostUsd: gcpBucketMonthlyUsd({ storageGb, egressGbPerMonth: 0 }, region),
      };
}

/** The plan's bucket for `bucket`. */
export function gcpBucketDecision(
  bucket: ManagedCloudAppBucket,
  region: string,
): GcpComponentDecision {
  const { storageGb, egressGbPerMonth } = bucket;
  const connected = bucket.connected !== false;
  const s3Key = connected && bucket.s3Key === true;
  return {
    service: GCP_BUCKET_SERVICE,
    ...priceOf(bucket, region, { connected, s3Key }),
    alternatives: [],
    config: {
      appAccess: connected,
      browserUploads: connected && bucket.browserUploads,
      signsLinks: connected && bucket.signsLinks === true,
      s3Key,
      ownName: bucket.existing !== true,
      storageGb,
      egressGbPerMonth,
    },
  };
}

/** What of `target`'s bucket follows its settings and region: nothing for one of an earlier OpsCrew. */
export function gcpBucketPrice(
  target: Pick<GcpTarget, "components" | "region">,
): Pick<GcpComponentDecision, "monthlyCostUsd" | "why"> | undefined {
  const config = target.components.storage?.config;
  if (config === undefined || typeof config.appAccess !== "boolean") return undefined;
  const [storageGb = 0, egressGbPerMonth = 0] = SIZES.map((name) => {
    const value = config[name] ?? 0;
    if (typeof value === "number" && value >= 0) return value;
    throw new GcpProviderError(
      "INVALID_INPUT",
      `storage.${name} is ${JSON.stringify(value)}, and it can only be a number of GB, 0 or more.`,
    );
  });
  for (const name of [S3_KEY, SIGNS_LINKS]) {
    if (typeof (config[name] ?? false) === "boolean") continue;
    throw new GcpProviderError(
      "INVALID_INPUT",
      `storage.${name} is ${JSON.stringify(config[name])}, and it can only be true or false.`,
    );
  }
  const use = { storageGb, egressGbPerMonth };
  const s3Key = config[S3_KEY] === true;
  return priceOf(use, target.region, { connected: config.appAccess, s3Key });
}

/**
 * Refuses a `--set` of the app's bucket that isn't its size, its traffic, the app's client or its signed links.
 * @throws GcpProviderError `INVALID_INPUT`.
 */
export function checkBucketSetting(field: string, flag: string): void {
  if ([...SIZES, S3_KEY, SIGNS_LINKS].includes(field)) return;
  throw new GcpProviderError(
    "INVALID_INPUT",
    `OpsCrew doesn't take --set ${flag}: of the app's bucket you can set storage.storageGb and storage.egressGbPerMonth, which its price is for, storage.${S3_KEY}, which gives an app with an S3 client a key, and storage.${SIGNS_LINKS}, which lets an app with Google's client sign links to its files.`,
    {
      hint: "To keep the storage the app uses now instead of the bucket, answer keepExternalServices.s3: true in `opscrew interview`.",
    },
  );
}
