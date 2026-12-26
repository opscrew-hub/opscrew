/**
 * The app's Cloud Storage bucket as a whole (feature 109, plan.md decisions 10 and 11): whose it is
 * and what it holds, from calls that change nothing, and its deletion with every version of every file
 * and every upload that nobody finished.
 */
import { createHash } from "node:crypto";
import type { ManagedCloudBucket } from "@opscrew/contracts";
import type { GcpTarget } from "@opscrew/plan-schema";
import { gcpBucketMonthlyUsd, gcpNamesBucket } from "./file-access";
import {
  asking,
  gcpFileStore,
  recordOf,
  type Tools,
  unfinishedUploads,
  unfinishedUploadUrl,
} from "./file-store";
import { gcpFilesBucket, gcpLabel } from "./hcl/index";

const API = "https://storage.googleapis.com/storage/v1/b";
const DAY_MS = 24 * 60 * 60 * 1000;
/** Google deletes one version a call. */
const AT_ONCE = 32;
/** How often files that came in meanwhile are deleted too, before the bucket stays. */
const ROUNDS = 5;

interface App {
  readonly appName: string;
  readonly environment: string;
}

/** The name OpsCrew gives the bucket, as the infrastructure files work it out. */
export function gcpBucketName(target: GcpTarget, project: string, region: string, app: App) {
  if (!gcpNamesBucket(target)) return gcpFilesBucket(app.appName, app.environment);
  const of = `${project}/${region}/${app.appName}-${app.environment}`;
  return `opscrew-files-${createHash("sha256").update(of).digest("hex").slice(0, 40)}`;
}

/** What `read` gives, or nothing when the cloud refuses it: a part of a status, not the status. */
const ifRead = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
  try {
    return await read();
  } catch {
    return undefined;
  }
};

/** The connector's `bucket`. */
export async function readGcpBucket(
  tools: Tools & { readonly now: () => Date },
  input: App & {
    readonly region: string;
    readonly name: string;
    readonly access?: { readonly identity: string; readonly right?: string };
  },
): Promise<ManagedCloudBucket | undefined> {
  const { name, region, access } = input;
  // The project's own list: a bucket by its name alone could be of anybody's project.
  const query = new URLSearchParams({
    prefix: name,
    fields: "items(name,labels,iamConfiguration)",
  });
  const listed = await tools.fetch("GET", `${API}?project={projectId}&${query}`);
  if (listed.status !== 200) {
    throw tools.refused("Cloud Storage didn't list the buckets", listed, "storage.buckets.list");
  }
  const { items } = recordOf(listed.json);
  const its = (Array.isArray(items) ? items : []).map(recordOf).find((one) => one.name === name);
  if (its === undefined) {
    const { status } = await tools.fetch("GET", `${API}/${encodeURIComponent(name)}?fields=name`);
    return status === 404 ? undefined : { name, whose: "closed" };
  }
  const labels = recordOf(its.labels);
  const marks = [
    [labels["managed-by"], "opscrew"],
    [labels.app, gcpLabel(input.appName)],
    [labels.environment, gcpLabel(input.environment)],
  ] as const;
  // Another app's or environment's mark says whose it is; one that is missing says nothing.
  const whose = marks.some(([has, wants]) => has !== undefined && has !== wants)
    ? "other"
    : marks.some(([has]) => has === undefined)
      ? "unmarked"
      : "app";
  const guard = recordOf(its.iamConfiguration);

  const { identity, right } = access ?? {};
  const reachable =
    identity === undefined || right === undefined
      ? undefined
      : await ifRead(async () => {
          const policy = await tools.fetch("GET", `${API}/${encodeURIComponent(name)}/iam`);
          if (policy.status !== 200) return undefined;
          const { bindings } = recordOf(policy.json);
          return (Array.isArray(bindings) ? bindings : [])
            .map(recordOf)
            .some(
              ({ role, members }) =>
                role === right && Array.isArray(members) && members.includes(identity),
            );
        });
  // Cloud Monitoring has both once a day, for each storage class.
  const daily = async (metric: string): Promise<number | undefined> => {
    const end = tools.now();
    const asked = new URLSearchParams({
      filter: `metric.type="storage.googleapis.com/storage/${metric}" AND resource.type="gcs_bucket" AND resource.labels.bucket_name=${JSON.stringify(name)}`,
      "interval.startTime": new Date(end.getTime() - 2 * DAY_MS).toISOString(),
      "interval.endTime": end.toISOString(),
      "aggregation.alignmentPeriod": "86400s",
      "aggregation.perSeriesAligner": "ALIGN_MEAN",
      "aggregation.crossSeriesReducer": "REDUCE_SUM",
    });
    const answer = await tools.fetch(
      "GET",
      `https://monitoring.googleapis.com/v3/projects/{projectId}/timeSeries?${asked}`,
    );
    const { timeSeries } = recordOf(answer.json);
    const [series] = Array.isArray(timeSeries) ? timeSeries : [];
    const { points } = recordOf(series);
    // The newest point is the first.
    const { value } = recordOf(Array.isArray(points) ? points[0] : undefined);
    const { doubleValue, int64Value } = recordOf(value);
    const count = Number(doubleValue ?? int64Value);
    return Number.isNaN(count) ? undefined : count;
  };
  const bytes = await ifRead(() => daily("total_bytes"));
  const files = await ifRead(() => daily("object_count"));
  return {
    name,
    whose,
    private:
      guard.publicAccessPrevention === "enforced" &&
      recordOf(guard.uniformBucketLevelAccess).enabled === true,
    ...(reachable === undefined ? {} : { reachable }),
    ...(bytes === undefined
      ? {}
      : {
          bytes,
          monthlyUsd: gcpBucketMonthlyUsd(
            { storageGb: bytes / 1024 ** 3, egressGbPerMonth: 0 },
            region,
          ),
        }),
    ...(files === undefined ? {} : { files }),
  };
}

/** The connector's `emptyBucket`. */
export async function emptyGcpBucket(
  tools: Tools,
  { name: bucket, remove }: { readonly name: string; readonly remove: boolean },
): Promise<void> {
  const ask = asking(tools);
  const { versions } = gcpFileStore(tools, { bucket });
  const url = `${API}/${encodeURIComponent(bucket)}`;
  const gone = ({ status }: { status: number }) =>
    (status >= 200 && status < 300) || status === 404;
  async function erase(some: readonly { name: string; id: string }[]): Promise<void> {
    const answers = await Promise.all(
      some.map(({ name, id }) =>
        ask("DELETE", `${url}/o/${encodeURIComponent(name)}?generation=${encodeURIComponent(id)}`),
      ),
    );
    const failed = answers.find((one) => !gone(one));
    if (failed !== undefined) {
      throw tools.refused(
        `Cloud Storage didn't delete some of the files in ${bucket}`,
        failed,
        "storage.objects.delete",
      );
    }
  }
  for (let round = 1; ; round++) {
    // An earlier run deleted the bucket itself.
    if ((await ask("GET", `${url}?fields=name`)).status === 404) return;
    let some: { name: string; id: string }[] = [];
    let found = 0;
    for await (const { name, id } of versions()) {
      found += 1;
      some.push({ name, id });
      if (some.length === AT_ONCE) {
        await erase(some);
        some = [];
      }
    }
    await erase(some);
    for await (const upload of unfinishedUploads(tools, bucket)) {
      found += 1;
      const answer = await ask("DELETE", unfinishedUploadUrl(bucket, upload));
      if (!gone(answer)) {
        throw tools.refused(
          "Cloud Storage didn't delete an unfinished upload",
          answer,
          "storage.multipartUploads.abort",
        );
      }
    }
    if (!remove) {
      if (found === 0 || round === ROUNDS) return;
      continue;
    }
    const answer = await ask("DELETE", url);
    if (gone(answer)) return;
    if (answer.status !== 409 || round === ROUNDS) {
      throw tools.refused(
        `Cloud Storage didn't delete the bucket ${bucket}`,
        answer,
        "storage.buckets.delete",
      );
    }
  }
}
