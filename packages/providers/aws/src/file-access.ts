/**
 * The bucket OpsCrew makes for an app's files, and the app's way into it (feature 109): the app
 * signs in as the role its compute runs with, so no key exists. A bucket of OpsCrew 0.2.17 or before
 * has no such way in: the app keeps the storage it uses, until the user chooses the bucket.
 */
import type { ManagedCloudAppBucket } from "@opscrew/contracts";
import type { AwsComponentDecision, AwsTarget } from "@opscrew/plan-schema";
import { AwsProviderError } from "./connector";
import { AWS_UNIT_RATES_USD, regionalUsd, roundUsd } from "./pricing";

export const AWS_BUCKET_SERVICE = "s3";

/** The end of the ECS app role's name, after the app's resource name. */
export const ECS_APP_ROLE_SUFFIX = "-ecs-app";

/** What the user can set of the bucket: both only change its price. */
const SIZES = ["storageGb", "egressGbPerMonth"] as const;

/** The computes that give an app no role of its own, or that OpsCrew renders none for. */
const NO_SIGN_IN: readonly string[] = ["lightsail-containers", "lambda-event"];

/** The bucket the app signs in to. */
export interface AwsAppBucket {
  /** Browsers upload to it with addresses the app signs. */
  readonly browserUploads: boolean;
  /**
   * OpsCrew computed its name, so it is known before the apply; else S3 completed a prefix with
   * one of its own, and only the state says which.
   */
  readonly ownName: boolean;
}

/** The bucket of `target` that the app signs in to, if any. */
export function awsAppBucket(target: Pick<AwsTarget, "components">): AwsAppBucket | undefined {
  const config = target.components.storage?.config;
  if (config?.appAccess !== true) return undefined;
  return { browserUploads: config.browserUploads === true, ownName: config.ownName === true };
}

/** Whether OpsCrew computed the name of `target`'s bucket, which it keeps without the app's access. */
export const awsNamesBucket = (target: Pick<AwsTarget, "components">): boolean =>
  target.components.storage?.config.ownName === true;

type BucketUse = Pick<ManagedCloudAppBucket, "storageGb" | "egressGbPerMonth">;

/**
 * What the bucket costs a month: the files, a request for each MB written once or sent, and the
 * traffic to the internet after AWS's 100 GB for nothing.
 */
export function awsBucketMonthlyUsd(use: BucketUse, region: string): number {
  const rates = AWS_UNIT_RATES_USD;
  const kept = use.storageGb * (rates.s3GbMonthly + rates.s3PerThousandWrites);
  const reads = use.egressGbPerMonth * rates.s3PerThousandReads;
  const perGb = rates.egressPerGb[region] ?? rates.egressPerGb.default ?? 0;
  const out = Math.max(0, use.egressGbPerMonth - rates.freeEgressGb) * perGb;
  return roundUsd(regionalUsd(kept + reads, region) + out);
}

/** What the bucket is for and costs: only what it holds once the app no longer uses it. */
function priceOf(
  { storageGb, egressGbPerMonth }: BucketUse,
  region: string,
  connected: boolean,
): Pick<AwsComponentDecision, "monthlyCostUsd" | "why"> {
  return connected
    ? {
        why: `A private S3 bucket for the app's files, which only the app's own role reaches: no key exists. Priced for ${storageGb} GB stored and ${egressGbPerMonth} GB sent a month, with their requests (--set storage.storageGb and storage.egressGbPerMonth).`,
        monthlyCostUsd: awsBucketMonthlyUsd({ storageGb, egressGbPerMonth }, region),
      }
    : {
        why: `The private S3 bucket the app no longer uses, with the files in it. Priced for ${storageGb} GB stored (--set storage.storageGb).`,
        monthlyCostUsd: awsBucketMonthlyUsd({ storageGb, egressGbPerMonth: 0 }, region),
      };
}

/** The plan's bucket for `bucket`. */
export function awsBucketDecision(
  bucket: ManagedCloudAppBucket,
  region: string,
): AwsComponentDecision {
  const { storageGb, egressGbPerMonth } = bucket;
  const connected = bucket.connected !== false;
  return {
    service: AWS_BUCKET_SERVICE,
    ...priceOf(bucket, region, connected),
    alternatives: [],
    config: {
      appAccess: connected,
      browserUploads: connected && bucket.browserUploads,
      ownName: bucket.existing !== true,
      storageGb,
      egressGbPerMonth,
      blockPublicAccess: true,
      versioning: true,
    },
  };
}

/** The use `config` is priced for. */
function useOf(config: AwsComponentDecision["config"]): BucketUse {
  const [storageGb, egressGbPerMonth] = SIZES.map((name) => {
    const value = config[name] ?? 0;
    if (typeof value === "number" && value >= 0) return value;
    throw new AwsProviderError(
      "INVALID_INPUT",
      `storage.${name} is ${JSON.stringify(value)}, and it can only be a number of GB, 0 or more.`,
    );
  });
  return { storageGb: storageGb ?? 0, egressGbPerMonth: egressGbPerMonth ?? 0 };
}

/** What of `target`'s bucket follows its size and region: nothing for one of an earlier OpsCrew. */
export function awsBucketPrice(
  target: Pick<AwsTarget, "components" | "region">,
): Pick<AwsComponentDecision, "monthlyCostUsd" | "why"> | undefined {
  const { storage } = target.components;
  if (storage === undefined || typeof storage.config.appAccess !== "boolean") return undefined;
  return priceOf(useOf(storage.config), target.region, storage.config.appAccess);
}

/**
 * Refuses a `--set` of the app's bucket that isn't its size or traffic.
 * @throws AwsProviderError `INVALID_INPUT`.
 */
export function checkBucketSetting(field: string, flag: string): void {
  if ((SIZES as readonly string[]).includes(field)) return;
  throw new AwsProviderError(
    "INVALID_INPUT",
    `OpsCrew doesn't take --set ${flag}: of the app's bucket you can set storage.storageGb and storage.egressGbPerMonth, which its price is for.`,
    {
      hint: "To keep the storage the app uses now instead of the bucket, answer keepExternalServices.s3: true in `opscrew interview`.",
    },
  );
}

/**
 * Stops a target whose compute can't sign the app in to its bucket.
 * @throws AwsProviderError `INVALID_INPUT`.
 */
export function requireBucketSignIn(target: Pick<AwsTarget, "components" | "compute">): void {
  if (awsAppBucket(target) === undefined || !NO_SIGN_IN.includes(target.compute)) return;
  throw new AwsProviderError(
    "INVALID_INPUT",
    `An app on ${target.compute} can't use the bucket OpsCrew makes: it has no sign-in of its own there, and OpsCrew gives an app no long-lived key.`,
    {
      hint: "Run `opscrew design --set compute.service=ec2-compose` (one server) or `--set compute.service=ecs-fargate`. Or keep the storage the app uses now: answer keepExternalServices.s3: true in `opscrew interview`.",
    },
  );
}
