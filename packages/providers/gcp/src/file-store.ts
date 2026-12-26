/**
 * The app's bucket in Cloud Storage with its old versions (feature 104, plan.md decision 9), over the
 * JSON API. A version is a generation: the live one, or one that was replaced or deleted, which says
 * when. Nothing here deletes a generation: a delete without one leaves it as an old version.
 * https://docs.cloud.google.com/storage/docs/json_api/v1/objects
 */
import type {
  ManagedCloudConnectorDeps,
  ManagedCloudFileRules,
  ManagedCloudFileStore,
  ManagedCloudFileVersion,
} from "@opscrew/contracts";
import type { GcpTarget } from "@opscrew/plan-schema";
import { GcpProviderError } from "./connector";
import { gcpBucketUsed, UNFINISHED_UPLOAD_DAYS } from "./file-access";
import { gcpFilesBucket, gcpFilesKeptDays } from "./hcl/index";

const API = "https://storage.googleapis.com/storage/v1/b";
const FIELDS = "nextPageToken,items(name,generation,timeCreated,timeDeleted,size,crc32c)";
/** The tries of one call that Google Cloud is too busy for: about a minute in all. */
const TRIES = 7;

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  readonly text: string;
  readonly headers?: Headers;
}
/** `again`: an earlier try of the same call may have done it, and its answer got lost. */
type Told = Answer & { readonly again: boolean };

export const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export interface Tools {
  readonly fetch: (method: "GET" | "POST" | "DELETE", url: string) => Promise<Answer>;
  readonly refused: (what: string, answer: Answer, permission?: string) => Error;
  readonly deps: Pick<ManagedCloudConnectorDeps, "redactor">;
  readonly sleep: (ms: number) => Promise<void>;
}

const succeeded = ({ status }: Answer) => status >= 200 && status < 300;

const BUCKET_NAME = /^[a-z0-9][a-z0-9._-]{1,221}$/;

/** Whether `rule` is OpsCrew's own for uploads that nobody finished, and no other. */
function endsUnfinishedUploads(rule: unknown): boolean {
  const { age, ...more } = recordOf(recordOf(rule).condition);
  return (
    recordOf(recordOf(rule).action).type === "AbortIncompleteMultipartUpload" &&
    age === UNFINISHED_UPLOAD_DAYS &&
    Object.keys(more).length === 0
  );
}

/**
 * The connector's `fileRules`. Google's rules have
 * no name, so OpsCrew's is known by what it does: it deletes the versions that were replaced as many
 * days ago as the last apply or this design says, and has no other condition. Beside a rule of the
 * user's, the output `files_rule_days` goes on saying it.
 */
export async function gcpFileRules(
  tools: Tools,
  input: {
    readonly appName: string;
    readonly environment: string;
    readonly target: unknown;
    readonly outputs: Readonly<Record<string, unknown>>;
  },
): Promise<ManagedCloudFileRules> {
  const { appName, environment, target, outputs } = input;
  const named = recordOf(outputs.files).bucket;
  const bucket =
    typeof named === "string" && BUCKET_NAME.test(named)
      ? named
      : gcpFilesBucket(appName, environment);
  const answer = await tools.fetch("GET", `${API}/${bucket}?fields=lifecycle`);
  // No such bucket any more.
  if (answer.status === 404) return { yours: false };
  if (!succeeded(answer)) {
    throw tools.refused(
      "Google Cloud didn't show the lifecycle rules of the app's file bucket",
      answer,
      "storage.buckets.get",
    );
  }
  const known = [
    outputs.files_kept_days,
    outputs.files_rule_days,
    gcpFilesKeptDays(target as GcpTarget),
  ];
  const { rule: rules } = recordOf(recordOf(answer.json).lifecycle);
  const used = gcpBucketUsed(target as GcpTarget);
  let yours = false;
  let days: number | undefined;
  for (const rule of Array.isArray(rules) ? rules : []) {
    const { daysSinceNoncurrentTime, isLive, ...more } = recordOf(recordOf(rule).condition);
    const own =
      recordOf(recordOf(rule).action).type === "Delete" &&
      typeof daysSinceNoncurrentTime === "number" &&
      known.includes(daysSinceNoncurrentTime) &&
      isLive === false &&
      Object.keys(more).length === 0;
    if (used && endsUnfinishedUploads(rule)) continue;
    if (own) days = daysSinceNoncurrentTime;
    else yours = true;
  }
  return { yours, ...(days === undefined ? {} : { days }) };
}

/** One call, tried again while Google Cloud is busy. */
export function asking(tools: Tools) {
  return async (...call: Parameters<typeof tools.fetch>): Promise<Told> => {
    for (let tries = 1; ; tries++) {
      try {
        const answer = await tools.fetch(...call);
        const busy = answer.status >= 500 || answer.status === 429 || answer.status === 408;
        if (!busy || tries === TRIES) return { ...answer, again: tries > 1 };
      } catch (error) {
        if (error instanceof GcpProviderError) throw error;
        if (tries === TRIES) {
          throw new GcpProviderError(
            "PROVIDER_ERROR",
            `Google Cloud didn't answer: ${tools.deps.redactor.redact(String(error)).slice(0, 200)}`,
          );
        }
      }
      await tools.sleep(1000 * 2 ** (tries - 1));
    }
  };
}

/** The bucket in the older API, the only one that shows an upload in parts. */
const XML_API = "https://storage.googleapis.com";
const xmlTag = (xml: string, name: string) =>
  new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1]?.replaceAll("&amp;", "&");
/** A name as `encoding-type=url` gives it. */
const decoded = (name: string) => decodeURIComponent(name.replaceAll("+", " "));

/** Every upload in parts that nobody finished: Google keeps and bills its parts, and lists no version. */
export async function* unfinishedUploads(
  tools: Tools,
  bucket: string,
): AsyncGenerator<{ name: string; id: string }> {
  const ask = asking(tools);
  let from: Record<string, string> = {};
  for (;;) {
    const query = new URLSearchParams({ uploads: "", "encoding-type": "url", ...from });
    const answer = await ask("GET", `${XML_API}/${bucket}?${query}`);
    if (!succeeded(answer)) {
      throw tools.refused(
        "Cloud Storage didn't list the unfinished uploads",
        answer,
        "storage.multipartUploads.list",
      );
    }
    for (const [, one = ""] of answer.text.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)) {
      yield { name: decoded(xmlTag(one, "Key") ?? ""), id: xmlTag(one, "UploadId") ?? "" };
    }
    const key = xmlTag(answer.text, "NextKeyMarker");
    const id = xmlTag(answer.text, "NextUploadIdMarker");
    const more = xmlTag(answer.text, "IsTruncated") === "true";
    if (!more || key === undefined || id === undefined) return;
    from = { "key-marker": decoded(key), "upload-id-marker": id };
  }
}

/** Ends an upload that nobody finished; its name is one part of the address, slashes too. */
export const unfinishedUploadUrl = (bucket: string, { name, id }: { name: string; id: string }) =>
  `${XML_API}/${bucket}/${encodeURIComponent(name)}?uploadId=${encodeURIComponent(id)}`;

/** The connector's `fileStore`. */
export function gcpFileStore(tools: Tools, files: unknown): ManagedCloudFileStore {
  const { bucket } = recordOf(files);
  if (typeof bucket !== "string" || !BUCKET_NAME.test(bucket)) {
    throw new GcpProviderError(
      "PHASE_PRECONDITION",
      "The app's bucket doesn't keep old versions of its files yet. Nothing was changed.",
      {
        hint: "Run `opscrew provision`: its plan turns that on. Files can go back to a moment after it.",
      },
    );
  }
  const objects = `${API}/${bucket}/o`;
  // One part of the address, slashes too, so any name is only that file.
  const object = (name: string) => `${objects}/${encodeURIComponent(name)}`;

  const ask = asking(tools);
  /** The file as it is now, after a write whose answer got lost. */
  const live = async (name: string) => {
    const { status, json } = await ask("GET", `${object(name)}?fields=size,crc32c`);
    return { status, ...recordOf(json) } as { status: number; size?: unknown; crc32c?: unknown };
  };

  return {
    async unfinished() {
      let count = 0;
      for await (const _ of unfinishedUploads(tools, bucket)) count += 1;
      return count;
    },

    async time() {
      const answer = await ask("GET", `${objects}?maxResults=1&fields=nextPageToken`);
      if (!succeeded(answer)) {
        throw tools.refused("Cloud Storage didn't answer", answer, "storage.objects.list");
      }
      const at = Date.parse(answer.headers?.get("date") ?? "");
      return new Date(Number.isNaN(at) ? Date.now() : at).toISOString();
    },

    async *versions() {
      let page: unknown;
      do {
        const query = new URLSearchParams({ versions: "true", maxResults: "1000", fields: FIELDS });
        if (typeof page === "string") query.set("pageToken", page);
        const answer = await ask("GET", `${objects}?${query}`);
        if (!succeeded(answer)) {
          throw tools.refused(
            "Cloud Storage didn't list the app's files",
            answer,
            "storage.objects.list",
          );
        }
        const { items, nextPageToken } = recordOf(answer.json);
        for (const item of Array.isArray(items) ? items : []) {
          const { name, generation, timeCreated, timeDeleted, size, crc32c } = recordOf(item);
          if (typeof name !== "string" || typeof timeCreated !== "string") {
            throw new GcpProviderError(
              "PROVIDER_ERROR",
              "Cloud Storage's list of the app's files isn't one OpsCrew can read.",
            );
          }
          yield {
            name,
            id: String(generation),
            at: timeCreated,
            ...(typeof timeDeleted === "string" ? { until: timeDeleted } : {}),
            current: timeDeleted === undefined,
            bytes: Number(size),
            checksum: typeof crc32c === "string" ? crc32c : `generation ${String(generation)}`,
          };
        }
        page = nextPageToken;
      } while (typeof page === "string" && page !== "");
    },

    async putBack(version: ManagedCloudFileVersion, current) {
      // 0: only while there is no live one.
      const on = `sourceGeneration=${version.id}&ifGenerationMatch=${current?.id ?? "0"}`;
      const url = `${object(version.name)}/rewriteTo/b/${bucket}/o/${encodeURIComponent(version.name)}?${on}`;
      let token = "";
      // A large file can take several calls.
      for (;;) {
        const answer = await ask(
          "POST",
          token === "" ? url : `${url}&rewriteToken=${encodeURIComponent(token)}`,
        );
        if (answer.status === 412) {
          if (!answer.again) return "changed";
          const { size, crc32c } = await live(version.name);
          return crc32c === version.checksum && Number(size) === version.bytes ? "done" : "changed";
        }
        if (!succeeded(answer)) {
          throw tools.refused(
            "Cloud Storage didn't copy the old version",
            answer,
            "storage.objects.create",
          );
        }
        const { done, rewriteToken } = recordOf(answer.json);
        if (done === true) return "done";
        if (typeof rewriteToken !== "string") {
          throw new GcpProviderError(
            "PROVIDER_ERROR",
            "Cloud Storage didn't say how far the copy of the old version is.",
          );
        }
        token = rewriteToken;
      }
    },

    async remove(current) {
      const answer = await ask(
        "DELETE",
        `${object(current.name)}?ifGenerationMatch=${encodeURIComponent(current.id)}`,
      );
      if (answer.status === 412 || answer.status === 404) {
        return answer.again && (await live(current.name)).status === 404 ? "done" : "changed";
      }
      if (!succeeded(answer)) {
        throw tools.refused(
          "Cloud Storage didn't delete the file",
          answer,
          "storage.objects.delete",
        );
      }
      return "done";
    },
  };
}
