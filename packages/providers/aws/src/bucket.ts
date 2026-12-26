/**
 * The app's S3 bucket as a whole (feature 109, plan.md decisions 10 and 11): whose it is and what it
 * holds, from calls that change nothing, and its deletion with every version of every file and every
 * upload that nobody finished.
 */
import { createHash } from "node:crypto";
import type { ManagedCloudBucket } from "@opscrew/contracts";
import { AwsProviderError } from "./connector";
import { awsBucketMonthlyUsd } from "./file-access";
import {
  awsFileStore,
  bucketCalls,
  encode,
  escaped,
  type Tools,
  tag,
  unfinishedUploads,
} from "./file-store";

/** `DeleteObjects` takes as many at once. */
const AT_ONCE = 1000;
/** How often files that came in meanwhile are deleted too, before the bucket stays. */
const ROUNDS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The name OpsCrew gives the bucket, as the infrastructure's `local.files_bucket` works it out. */
export const awsFilesBucket = (
  account: string,
  region: string,
  app: { appName: string; environment: string },
): string =>
  `opscrew-files-${createHash("sha256")
    .update(`${account}/${region}/opscrew-${app.appName}-${app.environment}`)
    .digest("hex")
    .slice(0, 40)}`;

/** The calls to `bucket`, each of which S3 refuses when another account has it. */
function ownBucket(tools: Tools, bucket: string, account: string) {
  return bucketCalls(
    {
      ...tools,
      send: (input) =>
        tools.send({
          ...input,
          headers: { ...input.headers, "x-amz-expected-bucket-owner": account },
        }),
    },
    bucket,
  );
}

type Query = (input: {
  service: string;
  region: string;
  params: Record<string, string>;
}) => Promise<string>;

/** What `read` gives, or nothing when the cloud refuses it: a part of a status, not the status. */
const ifRead = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
  try {
    return await read();
  } catch {
    return undefined;
  }
};

/** The connector's `bucket`. */
export async function readAwsBucket(
  tools: Tools & { readonly query: Query; readonly now: () => Date },
  input: {
    readonly region: string;
    readonly appName: string;
    readonly environment: string;
    readonly account: string;
    readonly name: string;
    readonly access?: { readonly identity: string; readonly right?: string };
  },
): Promise<ManagedCloudBucket | undefined> {
  const { region, account, name, access } = input;
  const { ask, refused } = ownBucket(tools, name, account);
  const answer = await ask({ method: "GET", query: { tagging: "" } });
  const code = tag(answer.text, "Code");
  if (answer.status === 404 && code !== "NoSuchTagSet") return undefined;
  if (answer.status === 403 || answer.status === 301) return { name, whose: "closed" };
  if (answer.status !== 200 && code !== "NoSuchTagSet") {
    throw refused("S3 didn't show the app's bucket", answer, "s3:GetBucketTagging");
  }
  const tags = new Map(
    [...answer.text.matchAll(/<Tag>([\s\S]*?)<\/Tag>/g)].map(([, one = ""]) => [
      tag(one, "Key"),
      tag(one, "Value"),
    ]),
  );
  const marks = [
    [tags.get("ManagedBy"), "opscrew"],
    [tags.get("App"), input.appName],
    [tags.get("Environment"), input.environment],
  ] as const;
  // Another app's or environment's mark says whose it is; one that is missing says nothing.
  const whose = marks.some(([has, wants]) => has !== undefined && has !== wants)
    ? "other"
    : marks.some(([has]) => has === undefined)
      ? "unmarked"
      : "app";

  const guard = await ifRead(() => ask({ method: "GET", query: { publicAccessBlock: "" } }));
  const isPrivate =
    guard?.status === 404
      ? false
      : guard?.status === 200
        ? [
            "BlockPublicAcls",
            "IgnorePublicAcls",
            "BlockPublicPolicy",
            "RestrictPublicBuckets",
          ].every((one) => tag(guard.text, one) === "true")
        : undefined;
  const { identity, right } = access ?? {};
  const reachable =
    identity === undefined || right === undefined
      ? undefined
      : await tools
          .query({
            service: "iam",
            region: "us-east-1",
            params: {
              Action: "GetRolePolicy",
              Version: "2010-05-08",
              RoleName: identity,
              PolicyName: right,
            },
          })
          .then(
            () => true,
            (error: unknown) => (/NoSuchEntity/.test(String(error)) ? false : undefined),
          );
  // CloudWatch has both once a day, for nothing.
  const daily = async (metric: string, type: string): Promise<number | undefined> => {
    const end = tools.now();
    const xml = await tools.query({
      service: "monitoring",
      region,
      params: {
        Action: "GetMetricStatistics",
        Version: "2010-08-01",
        Namespace: "AWS/S3",
        MetricName: metric,
        "Dimensions.member.1.Name": "BucketName",
        "Dimensions.member.1.Value": name,
        "Dimensions.member.2.Name": "StorageType",
        "Dimensions.member.2.Value": type,
        StartTime: new Date(end.getTime() - 3 * DAY_MS).toISOString(),
        EndTime: end.toISOString(),
        Period: "86400",
        "Statistics.member.1": "Average",
      },
    });
    const points = [...xml.matchAll(/<member>([\s\S]*?)<\/member>/g)]
      .map(([, one = ""]) => ({ at: tag(one, "Timestamp") ?? "", is: Number(tag(one, "Average")) }))
      .sort((a, b) => a.at.localeCompare(b.at));
    const last = points.at(-1)?.is;
    return last === undefined || Number.isNaN(last) ? undefined : last;
  };
  const bytes = await ifRead(() => daily("BucketSizeBytes", "StandardStorage"));
  const files = await ifRead(() => daily("NumberOfObjects", "AllStorageTypes"));
  return {
    name,
    whose,
    ...(isPrivate === undefined ? {} : { private: isPrivate }),
    ...(reachable === undefined ? {} : { reachable }),
    ...(bytes === undefined
      ? {}
      : {
          bytes,
          monthlyUsd: awsBucketMonthlyUsd(
            { storageGb: bytes / 1024 ** 3, egressGbPerMonth: 0 },
            region,
          ),
        }),
    ...(files === undefined ? {} : { files }),
  };
}

/** Whether XML can have `name`: S3's list of what to delete is one. */
const inXml = (name: string) => ![...name].some((char) => (char.codePointAt(0) ?? 0) < 0x20);

/** The connector's `emptyBucket`. */
export async function emptyAwsBucket(
  tools: Tools,
  input: { readonly name: string; readonly account: string; readonly remove: boolean },
): Promise<void> {
  const { name: bucket, account, remove } = input;
  const calls = ownBucket(tools, bucket, account);
  const { ask, refused, must } = calls;
  const store = awsFileStore(
    {
      ...tools,
      send: (one) =>
        tools.send({
          ...one,
          headers: { ...one.headers, "x-amz-expected-bucket-owner": account },
        }),
    },
    { bucket },
  );

  async function erase(some: readonly { name: string; id: string }[]): Promise<void> {
    const listed = some.filter(({ name }) => inXml(name));
    for (const { name, id } of some.filter((one) => !inXml(one.name))) {
      await must("S3 didn't delete a file", "s3:DeleteObjectVersion", {
        method: "DELETE",
        path: `/${name.split("/").map(encode).join("/")}`,
        query: { versionId: id },
      });
    }
    if (listed.length === 0) return;
    const body = `<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>${listed
      .map(
        ({ name, id }) =>
          `<Object><Key>${escaped(name)}</Key><VersionId>${escaped(id)}</VersionId></Object>`,
      )
      .join("")}</Delete>`;
    const { text } = await must("S3 didn't delete the app's files", "s3:DeleteObjectVersion", {
      method: "POST",
      query: { delete: "" },
      headers: {
        "content-type": "application/xml",
        "content-md5": createHash("md5").update(body, "utf8").digest("base64"),
      },
      body,
    });
    // One that S3 was only too busy for goes in the next round.
    const failed = [...text.matchAll(/<Error>([\s\S]*?)<\/Error>/g)]
      .map(([, one = ""]) => one)
      .find((one) => !/^(?:InternalError|SlowDown)$/.test(tag(one, "Code") ?? ""));
    if (failed !== undefined) {
      const why = tag(failed, "Message") ?? tag(failed, "Code") ?? "it didn't say why";
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `S3 didn't delete some of the files in ${bucket}: ${tools.deps.redactor.redact(why).slice(0, 200)}`,
        tools.permissionHint(failed, "s3:DeleteObjectVersion"),
      );
    }
  }

  /** Ends every upload that nobody finished, and says how many there were. */
  async function endUploads(): Promise<number> {
    let count = 0;
    for await (const { name, id } of unfinishedUploads(calls)) {
      const parts = name.split("/");
      // No address can have such a name: S3 drops the upload with the bucket, or by its rule.
      if (parts.some((part) => part === "." || part === "..")) continue;
      count += 1;
      const answer = await ask({
        method: "DELETE",
        path: `/${parts.map(encode).join("/")}`,
        query: { uploadId: id },
      });
      if ((answer.status < 200 || answer.status >= 300) && answer.status !== 404) {
        throw refused("S3 didn't delete an unfinished upload", answer, "s3:AbortMultipartUpload");
      }
    }
    return count;
  }

  for (let round = 1; ; round++) {
    let some: { name: string; id: string }[] = [];
    let found = 0;
    try {
      for await (const { name, id } of store.versions()) {
        found += 1;
        some.push({ name, id });
        if (some.length === AT_ONCE) {
          await erase(some);
          some = [];
        }
      }
    } catch (error) {
      // An earlier run deleted the bucket itself.
      if ((await ask({ method: "HEAD" })).status === 404) return;
      throw error;
    }
    if (some.length > 0) await erase(some);
    found += await endUploads();
    if (!remove) {
      if (found === 0 || round === ROUNDS) return;
      continue;
    }
    const answer = await ask({ method: "DELETE" });
    if ((answer.status >= 200 && answer.status < 300) || answer.status === 404) return;
    const filled = answer.status === 409 && tag(answer.text, "Code") === "BucketNotEmpty";
    if (!filled || round === ROUNDS) {
      throw refused(`S3 didn't delete the bucket ${bucket}`, answer, "s3:DeleteBucket");
    }
  }
}
