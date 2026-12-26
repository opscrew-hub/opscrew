/**
 * A dump on its way from the app's old server into the data task's bucket (feature 104, plan.md
 * decision 10): this computer signs one address for each part, and the old server, which has no
 * sign-in to AWS, sends the parts to them. Each address takes one `PUT` of one part for a few hours.
 * On the way back to a server, one address gives the file to one `GET` the same way.
 * https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
 */
import type {
  ManagedCloudDumpPlace,
  ManagedCloudDumpRead,
  ManagedCloudDumpUpload,
} from "@opscrew/contracts";
import { AwsProviderError } from "./connector";
import { bucketCalls, errorCode, escaped, PART, succeeded, type Tools, tag } from "./file-store";

/** S3 takes at most 10,000 parts of one file. */
const MAX_PARTS = 10_000;

/** The file's path in the bucket, and its bucket, from the output `data_task`. */
function placeOf({ task, file }: ManagedCloudDumpPlace): { bucket: string; path: string } {
  const its = (typeof task === "object" && task !== null ? task : {}) as Record<string, unknown>;
  const { bucket, prefix } = its;
  if (typeof bucket !== "string" || bucket === "" || typeof prefix !== "string") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      "The app's infrastructure has no data task yet, which copies its database.",
      { hint: "Run `opscrew provision`: its plan adds it. Then run this command again." },
    );
  }
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/.test(file)) {
    throw new AwsProviderError("INVALID_INPUT", "A dump's file has no valid name.");
  }
  return { bucket, path: `/${prefix}/${file}` };
}

/** The connector's `startDumpUpload`. `sign` makes the address that takes one `PUT`. */
export async function startAwsDumpUpload(
  tools: Tools,
  sign: (path: string) => string,
  input: ManagedCloudDumpPlace & { readonly bytes: number },
): Promise<ManagedCloudDumpUpload> {
  const { bucket, path } = placeOf(input);
  const { bytes } = input;
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > PART * MAX_PARTS) {
    throw new AwsProviderError("INVALID_INPUT", `A dump of ${bytes} bytes can't go to S3.`);
  }
  const { ask, must, refused } = bucketCalls(tools, bucket);
  const what = "S3 didn't take the copy of the database";
  const checked = async () => {
    const head = await must("S3 doesn't have the copy of the database", "s3:GetObject", {
      method: "HEAD",
      path,
    });
    if (Number(head.headers.get("content-length")) !== bytes) {
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        "The copy of the database at S3 isn't as large as the one on the old server.",
        { hint: "Run this command again: it sends the copy again." },
      );
    }
  };
  if (bytes <= PART) {
    return {
      parts: [{ url: sign(`/${bucket}${path}`), headers: {}, offset: 0, bytes }],
      finish: checked,
      cancel: () => deleteAwsDump(tools, input),
    };
  }
  const begun = await must(what, "s3:PutObject", { method: "POST", path, query: { uploads: "" } });
  const uploadId = tag(begun.text, "UploadId");
  if (uploadId === undefined) throw refused(what, begun, "s3:PutObject");
  const count = Math.ceil(bytes / PART);
  const parts = Array.from({ length: count }, (_, index) => ({
    url: sign(`/${bucket}${path}?partNumber=${index + 1}&uploadId=${encodeURIComponent(uploadId)}`),
    headers: {},
    offset: index * PART,
    bytes: Math.min(PART, bytes - index * PART),
  }));
  return {
    parts,
    async finish(etags) {
      if (etags.length !== count || etags.some((etag) => etag === undefined || etag === "")) {
        throw new AwsProviderError("PROVIDER_ERROR", `${what}: a part of it has no answer.`);
      }
      const list = etags
        .map(
          (etag, index) =>
            `<Part><PartNumber>${index + 1}</PartNumber><ETag>${escaped(etag ?? "")}</ETag></Part>`,
        )
        .join("");
      const done = await ask({
        method: "POST",
        path,
        query: { uploadId },
        headers: { "content-type": "application/xml" },
        body: `<CompleteMultipartUpload>${list}</CompleteMultipartUpload>`,
      });
      // An earlier try of the same call may have put it together, with its answer lost.
      const before = done.again === true && errorCode(done) === "NoSuchUpload";
      if (!succeeded(done) && !before) throw refused(what, done, "s3:PutObject");
      await checked();
    },
    async cancel() {
      const gone = await ask({ method: "DELETE", path, query: { uploadId } });
      if (!succeeded(gone) && gone.status !== 404) {
        throw refused("S3 didn't end the upload", gone, "s3:AbortMultipartUpload");
      }
      await deleteAwsDump(tools, input);
    },
  };
}

/** The connector's `openDump`. `sign` makes the address that gives one file. */
export function openAwsDump(
  sign: (path: string) => string,
  input: ManagedCloudDumpPlace,
): ManagedCloudDumpRead {
  const { bucket, path } = placeOf(input);
  return { url: sign(`/${bucket}${path}`), headers: {} };
}

/** The connector's `deleteDump`. */
export async function deleteAwsDump(tools: Tools, input: ManagedCloudDumpPlace): Promise<void> {
  const { bucket, path } = placeOf(input);
  const { ask, refused } = bucketCalls(tools, bucket);
  const answer = await ask({ method: "DELETE", path });
  if (!succeeded(answer) && answer.status !== 404) {
    throw refused("S3 didn't delete the copy of the database", answer, "s3:DeleteObject");
  }
}
