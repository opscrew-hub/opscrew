/**
 * The app's S3 bucket with its old versions (feature 104, plan.md decision 9). Nothing here deletes
 * a version: a delete without a version's id leaves a delete marker on top of them.
 * https://docs.aws.amazon.com/AmazonS3/latest/userguide/RestoringPreviousVersions.html
 */
import type {
  ManagedCloudConnectorDeps,
  ManagedCloudFileRules,
  ManagedCloudFileStore,
  ManagedCloudFileVersion,
} from "@opscrew/contracts";
import { AwsProviderError } from "./connector";

const GIB = 1024 ** 3;
/** S3 copies a larger file only in parts, of which it takes 10,000. */
const ONE_COPY = 5 * GIB;
export const PART = GIB / 2;
const PARTS = 10_000;
/** The tries of one call that S3 is too busy for: about a minute in all. */
const TRIES = 7;
/** The parts of one copy that S3 makes at once. */
const PARTS_AT_ONCE = 8;
/** How often a copy in parts begins again after another write got in its way. */
const COPIES = 4;
/** OpsCrew's own lifecycle rule, by its id in the bucket. */
export const OLD_VERSIONS_RULE = "old-versions";
/** What a copy in parts doesn't take from the old version by itself. */
const PROPERTIES =
  /^(?:content-(?:type|disposition|encoding|language)|cache-control|expires|x-amz-meta-.+|x-amz-website-redirect-location)$/;

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  /** An earlier try of the same call may have done it, and its answer got lost. */
  readonly again?: boolean;
}
interface Asked {
  readonly method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE";
  /** Encoded, without the bucket. */
  readonly path?: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Not tried again after a 409: what it ends has to begin anew. */
  readonly conflictEnds?: true;
}

export const encode = (text: string) =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
/** A name as S3 writes it with `encoding-type=url`: a space is a plus. */
const decode = (text: string) => decodeURIComponent(text.replaceAll("+", " "));
const plain = (xml: string) =>
  xml
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replace(/&#x?22;|&#34;/g, '"')
    .replaceAll("&amp;", "&");
export const escaped = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export const tag = (xml: string, name: string) => {
  const value = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
  return value === undefined ? undefined : plain(value);
};
export const errorCode = ({ text }: Answer) =>
  /<Error>/.test(text) ? (tag(text, "Code") ?? "unknown") : undefined;

export interface Tools {
  /** Signs and sends one call to S3. */
  readonly send: (input: {
    readonly method: Asked["method"];
    /** The path and the query, encoded. */
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  }) => Promise<Omit<Answer, "again">>;
  readonly permissionHint: (text: string, action: string) => { hint: string } | undefined;
  readonly deps: Pick<ManagedCloudConnectorDeps, "redactor">;
  readonly sleep: (ms: number) => Promise<void>;
}

export const succeeded = ({ status }: Answer) => status >= 200 && status < 300;

/** The calls to one bucket. */
export function bucketCalls(tools: Tools, bucket: string) {
  /** One call, tried again while S3 is busy. */
  async function ask(input: Asked): Promise<Answer> {
    const { method, headers = {}, body = "" } = input;
    const query = Object.entries(input.query ?? {})
      .map(([name, value]) => `${encode(name)}=${encode(value)}`)
      .join("&");
    const path = `/${bucket}${input.path ?? ""}${query === "" ? "" : `?${query}`}`;
    for (let tries = 1; ; tries++) {
      try {
        const answer = { ...(await tools.send({ method, path, headers, body })), again: tries > 1 };
        const code = errorCode(answer);
        // S3 can find out that a copy fails after it said 200.
        const late =
          answer.status === 200 &&
          code !== undefined &&
          method !== "GET" &&
          // What it says of single files, in a list of them, is the caller's to read.
          !/<DeleteResult[\s>]/.test(answer.text);
        if (late && code === "PreconditionFailed") return { ...answer, status: 412 };
        const busy =
          late ||
          answer.status >= 500 ||
          answer.status === 429 ||
          answer.status === 408 ||
          (answer.status === 409 &&
            code === "ConditionalRequestConflict" &&
            input.conflictEnds !== true);
        if (!busy) return answer;
        if (tries === TRIES) return late ? { ...answer, status: 500 } : answer;
      } catch (error) {
        if (error instanceof AwsProviderError) throw error;
        if (tries === TRIES) {
          throw new AwsProviderError(
            "PROVIDER_ERROR",
            `S3 didn't answer: ${tools.deps.redactor.redact(String(error)).slice(0, 200)}`,
          );
        }
      }
      await tools.sleep(1000 * 2 ** (tries - 1));
    }
  }
  function refused(what: string, answer: Answer, action: string): Error {
    const why = tag(answer.text, "Message") ?? answer.text;
    return new AwsProviderError(
      "PROVIDER_ERROR",
      `${what} (HTTP ${answer.status}): ${tools.deps.redactor.redact(why).slice(0, 200)}`,
      tools.permissionHint(answer.text, action),
    );
  }
  async function must(what: string, action: string, input: Asked): Promise<Answer> {
    const answer = await ask(input);
    if (!succeeded(answer)) throw refused(what, answer, action);
    return answer;
  }
  return { ask, refused, must };
}

/** Every upload in parts that nobody finished: S3 keeps and bills its parts, and lists no version. */
export async function* unfinishedUploads({
  must,
}: Pick<ReturnType<typeof bucketCalls>, "must">): AsyncGenerator<{ name: string; id: string }> {
  let from: Record<string, string> = {};
  for (;;) {
    const { text } = await must(
      "S3 didn't list the unfinished uploads",
      "s3:ListBucketMultipartUploads",
      { method: "GET", query: { uploads: "", "encoding-type": "url", ...from } },
    );
    for (const [, one = ""] of text.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)) {
      yield { name: decode(tag(one, "Key") ?? ""), id: tag(one, "UploadId") ?? "" };
    }
    const key = tag(text, "NextKeyMarker");
    const id = tag(text, "NextUploadIdMarker");
    if (tag(text, "IsTruncated") !== "true" || key === undefined || id === undefined) return;
    from = { "key-marker": decode(key), "upload-id-marker": id };
  }
}

/** The connector's `fileRules`. */
export async function awsFileRules(tools: Tools, bucket: unknown): Promise<ManagedCloudFileRules> {
  if (typeof bucket !== "string" || bucket === "") return { yours: false };
  const { ask, refused } = bucketCalls(tools, bucket);
  const answer = await ask({ method: "GET", query: { lifecycle: "" } });
  // No rule at all, or no such bucket any more.
  if (answer.status === 404) return { yours: false };
  if (!succeeded(answer)) {
    throw refused(
      "S3 didn't show the lifecycle rules of the app's file bucket",
      answer,
      "s3:GetLifecycleConfiguration",
    );
  }
  const yours = [...answer.text.matchAll(/<Rule>([\s\S]*?)<\/Rule>/g)].some(
    ([, rule = ""]) => tag(rule, "ID") !== OLD_VERSIONS_RULE,
  );
  return { yours };
}

/** Every version of every file in the bucket, deletions too. */
export async function* fileVersions({
  must,
}: Pick<ReturnType<typeof bucketCalls>, "must">): AsyncGenerator<ManagedCloudFileVersion> {
  let next: Record<string, string> = {};
  for (;;) {
    const { text } = await must("S3 didn't list the app's files", "s3:ListBucketVersions", {
      method: "GET",
      query: { "encoding-type": "url", "max-keys": "1000", versions: "", ...next },
    });
    for (const [, kind, one = ""] of text.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g)) {
      const [name, id, at] = ["Key", "VersionId", "LastModified"].map((its) => tag(one, its));
      if (name === undefined || id === undefined || at === undefined) {
        throw new AwsProviderError(
          "PROVIDER_ERROR",
          "S3's list of the app's files isn't one OpsCrew can read.",
        );
      }
      const storageClass = tag(one, "StorageClass");
      yield {
        name: decode(name),
        id,
        at,
        current: tag(one, "IsLatest") === "true",
        ...(kind === "DeleteMarker" ? { deletion: true as const } : {}),
        bytes: Number(tag(one, "Size") ?? 0),
        checksum: tag(one, "ETag") ?? "",
        ...(storageClass === undefined ? {} : { storageClass }),
      };
    }
    if (tag(text, "IsTruncated") !== "true") return;
    const key = tag(text, "NextKeyMarker");
    const id = tag(text, "NextVersionIdMarker");
    if (key === undefined || key === "") {
      throw new AwsProviderError("PROVIDER_ERROR", "S3's list of the app's files broke off.");
    }
    next = { "key-marker": decode(key), ...(id ? { "version-id-marker": id } : {}) };
  }
}

/** The connector's `fileStore`. `sign` makes the address that gives one version of a file. */
export function awsFileStore(
  tools: Tools,
  files: unknown,
  sign: (path: string) => string,
): ManagedCloudFileStore {
  const bucket =
    typeof files === "object" && files !== null && "bucket" in files ? files.bucket : undefined;
  if (typeof bucket !== "string" || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      "The app's infrastructure doesn't say which bucket keeps its files. Nothing was changed.",
      { hint: "Run `opscrew provision`: its plan adds that. Then run this command again." },
    );
  }
  const { ask, refused, must } = bucketCalls(tools, bucket);

  function object(name: string): string {
    if (name.split("/").some((part) => part === "." || part === "..")) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        'OpsCrew can\'t address a file with "." or ".." as a part of its path. Copy its old version in S3\'s console.',
      );
    }
    return `/${name.split("/").map(encode).join("/")}`;
  }
  /** Only while the file is what the plan saw. */
  const only = (current: ManagedCloudFileVersion | undefined): Record<string, string> =>
    current === undefined ? { "if-none-match": "*" } : { "if-match": current.checksum };
  const overtaken = (answer: Answer) =>
    answer.status === 412 || (answer.status === 404 && errorCode(answer) === "NoSuchKey");

  /** Whether the file now has the content of `version`, after a write whose answer got lost. */
  async function hasContent({ name, checksum, bytes }: ManagedCloudFileVersion): Promise<boolean> {
    const { status, headers } = await ask({ method: "HEAD", path: object(name) });
    return (
      status === 200 &&
      headers.get("etag") === checksum &&
      Number(headers.get("content-length")) === bytes
    );
  }

  /**
   * How to copy `version` in parts, for one that S3 doesn't copy at once or that was uploaded in
   * parts: S3 makes the ETag of such a file from its parts, so only the same parts give the copy the
   * same one, by which a next run knows that the file has its content. S3 doesn't document how;
   * with another ETag the file is only copied again.
   */
  async function partsOf(
    version: ManagedCloudFileVersion,
  ): Promise<{ headers: Headers; size: number } | undefined> {
    const count = /-(\d+)"?$/.exec(version.checksum)?.[1];
    if (count === undefined && version.bytes <= ONE_COPY) return undefined;
    const { headers } = await must("S3 didn't show the old version", "s3:GetObjectVersion", {
      method: "HEAD",
      path: object(version.name),
      query: {
        versionId: version.id,
        // Its answer has the size of that part.
        ...(count === undefined ? {} : { partNumber: "1" }),
      },
    });
    const size = Number(headers.get("content-length"));
    if (count !== undefined && Math.ceil(version.bytes / size) === Number(count)) {
      return { headers, size };
    }
    return version.bytes > ONE_COPY
      ? { headers, size: Math.max(PART, Math.ceil(version.bytes / PARTS)) }
      : undefined;
  }

  /** A copy of `version` in parts of `size` bytes, as `current` is still the file. */
  async function copyInParts(
    version: ManagedCloudFileVersion,
    source: string,
    current: ManagedCloudFileVersion | undefined,
    { headers: its, size }: { headers: Headers; size: number },
  ): Promise<Answer> {
    const path = object(version.name);
    const headers: Record<string, string> = {};
    its.forEach((value, name) => {
      if (PROPERTIES.test(name)) headers[name] = value;
    });
    if (version.storageClass !== undefined) headers["x-amz-storage-class"] = version.storageClass;
    if (Number(its.get("x-amz-tagging-count") ?? 0) > 0) {
      const { text } = await must("S3 didn't show the tags", "s3:GetObjectVersionTagging", {
        method: "GET",
        path,
        query: { tagging: "", versionId: version.id },
      });
      headers["x-amz-tagging"] = [...text.matchAll(/<Tag>([\s\S]*?)<\/Tag>/g)]
        .map(
          ([, one = ""]) => `${encode(tag(one, "Key") ?? "")}=${encode(tag(one, "Value") ?? "")}`,
        )
        .join("&");
    }
    const begun = await must("S3 didn't start the copy", "s3:PutObject", {
      method: "POST",
      path,
      query: { uploads: "" },
      headers,
    });
    const uploadId = tag(begun.text, "UploadId");
    if (uploadId === undefined) {
      throw new AwsProviderError("PROVIDER_ERROR", "S3 started a copy without saying which.");
    }
    /** Gives up what was copied so far. S3 keeps it, and bills it, until someone does. */
    const giveUp = async (why: string) => {
      const said = await ask({ method: "DELETE", path, query: { uploadId } }).catch(
        () => undefined,
      );
      if (said !== undefined && (succeeded(said) || said.status === 404)) return;
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `${why.replace(/\.$/, "")}. S3 also didn't delete the parts of the copy that were done, which cost storage until a lifecycle rule ends the upload: OpsCrew's does after 7 days, and a bucket with rules of yours needs one that deletes incomplete multipart uploads`,
      );
    };
    let ended: Answer;
    try {
      const copyPart = async (index: number): Promise<string> => {
        const partNumber = String(index + 1);
        const from = index * size;
        const part = await must("S3 didn't copy a part of the old version", "s3:PutObject", {
          method: "PUT",
          path,
          query: { partNumber, uploadId },
          headers: {
            "x-amz-copy-source": source,
            "x-amz-copy-source-range": `bytes=${from}-${Math.min(from + size, version.bytes) - 1}`,
          },
        });
        const etag = escaped(tag(part.text, "ETag") ?? "");
        return `<Part><PartNumber>${partNumber}</PartNumber><ETag>${etag}</ETag></Part>`;
      };
      const count = Math.ceil(version.bytes / size);
      const parts: string[] = [];
      while (parts.length < count) {
        const next = Math.min(PARTS_AT_ONCE, count - parts.length);
        const some = await Promise.allSettled(
          Array.from({ length: next }, (_, index) => copyPart(parts.length + index)),
        );
        for (const one of some) {
          if (one.status === "rejected") throw one.reason;
          parts.push(one.value);
        }
      }
      ended = await ask({
        method: "POST",
        path,
        query: { uploadId },
        headers: { "content-type": "application/xml", ...only(current) },
        conflictEnds: true,
        body: `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${parts.join("")}</CompleteMultipartUpload>`,
      });
    } catch (error) {
      await giveUp(error instanceof Error ? error.message : String(error));
      throw error;
    }
    if (!succeeded(ended)) {
      await giveUp(
        overtaken(ended)
          ? "The file changed while S3 copied its old version, and stays as it is"
          : refused("S3 didn't copy the old version", ended, "s3:PutObject").message,
      );
    }
    return ended;
  }

  return {
    open: ({ name, id }) => ({
      url: sign(`/${bucket}${object(name)}?versionId=${encode(id)}`),
      headers: {},
    }),

    async unfinished() {
      let count = 0;
      for await (const _ of unfinishedUploads({ must })) count += 1;
      return count;
    },

    async time() {
      const { headers } = await must("S3 didn't answer", "s3:ListBucketVersions", {
        method: "GET",
        query: { "max-keys": "1", versions: "" },
      });
      const at = Date.parse(headers.get("date") ?? "");
      return new Date(Number.isNaN(at) ? Date.now() : at).toISOString();
    },

    versions: () => fileVersions({ must }),

    async putBack(version, current) {
      const path = object(version.name);
      const source = `/${bucket}${path}?versionId=${encode(version.id)}`;
      const parts = await partsOf(version);
      const copy = () =>
        parts !== undefined
          ? copyInParts(version, source, current, parts)
          : ask({
              method: "PUT",
              path,
              headers: {
                "x-amz-copy-source": source,
                ...(version.storageClass === undefined
                  ? {}
                  : { "x-amz-storage-class": version.storageClass }),
                ...only(current),
              },
            });
      let answer = await copy();
      // S3 ends an upload that another write got in the way of: its parts have to be copied anew.
      // A copy at once was asked again by itself.
      const most = parts === undefined ? 1 : COPIES;
      for (let copies = 1; answer.status === 409 && copies < most; copies++) {
        await tools.sleep(1000 * 2 ** (copies - 1));
        answer = await copy();
      }
      const ended = answer.status === 404 && errorCode(answer) === "NoSuchUpload";
      if (overtaken(answer) || (ended && answer.again === true)) {
        return answer.again === true && (await hasContent(version)) ? "done" : "changed";
      }
      if (!succeeded(answer)) {
        throw refused("S3 didn't copy the old version", answer, "s3:PutObject");
      }
      return "done";
    },

    async remove(current) {
      const answer = await ask({
        method: "DELETE",
        path: object(current.name),
        headers: only(current),
      });
      if (overtaken(answer)) {
        const gone = async () =>
          (await ask({ method: "HEAD", path: object(current.name) })).status === 404;
        return answer.again === true && (await gone()) ? "done" : "changed";
      }
      if (!succeeded(answer)) {
        throw refused("S3 didn't delete the file", answer, "s3:DeleteObject");
      }
      return "done";
    },
  };
}
