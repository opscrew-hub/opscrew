/**
 * A dump on its way from the app's old server into the data task's bucket (feature 104, plan.md
 * decision 10): this computer opens a resumable upload of one file, and the old server, which has no
 * sign-in to Google Cloud, sends the parts to its address. The address takes that one file for a week
 * at most, and nothing else.
 * https://docs.cloud.google.com/storage/docs/performing-resumable-uploads
 */
import type { ManagedCloudDumpPlace, ManagedCloudDumpUpload } from "@opscrew/contracts";
import { GcpProviderError } from "./connector";

const API = "https://storage.googleapis.com";
/** 64 MiB: each part but the last is a multiple of 256 KiB, and a lost one is sent again whole. */
const PART = 64 * 1024 ** 2;
/** Cloud Storage takes at most 5 TiB in one file. */
const MOST = 5 * 1024 ** 4;

interface Answer {
  readonly status: number;
  readonly json?: unknown;
  readonly text: string;
  readonly headers: Headers;
}

interface Tools {
  readonly fetch: (
    method: "GET" | "POST" | "DELETE",
    url: string,
    payload?: unknown,
  ) => Promise<Answer>;
  readonly refused: (what: string, answer: Answer, permission?: string) => Error;
  readonly deps: { readonly redactor: { addLiteral(value: string, label: string): void } };
}

const succeeded = ({ status }: Answer) => status >= 200 && status < 300;

/** The file's bucket and its name there, from the output `data_task`. */
function placeOf({ task, file }: ManagedCloudDumpPlace): { bucket: string; name: string } {
  const its = (typeof task === "object" && task !== null ? task : {}) as Record<string, unknown>;
  const { bucket, prefix } = its;
  if (typeof bucket !== "string" || bucket === "" || typeof prefix !== "string") {
    throw new GcpProviderError(
      "INVALID_INPUT",
      "The app's infrastructure has no data task yet, which copies its database.",
      { hint: "Run `opscrew provision`: its plan adds it. Then run this command again." },
    );
  }
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/.test(file)) {
    throw new GcpProviderError("INVALID_INPUT", "A dump's file has no valid name.");
  }
  return { bucket: encodeURIComponent(bucket), name: prefix === "" ? file : `${prefix}/${file}` };
}

/** The connector's `startDumpUpload`. */
export async function startGcpDumpUpload(
  tools: Tools,
  input: ManagedCloudDumpPlace & { readonly bytes: number },
): Promise<ManagedCloudDumpUpload> {
  const { bucket, name } = placeOf(input);
  const { bytes } = input;
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MOST) {
    throw new GcpProviderError(
      "INVALID_INPUT",
      `A dump of ${bytes} bytes can't go to Cloud Storage.`,
    );
  }
  const object = encodeURIComponent(name);
  const begun = await tools.fetch(
    "POST",
    `${API}/upload/storage/v1/b/${bucket}/o?uploadType=resumable&name=${object}`,
    {},
  );
  const url = begun.headers.get("location") ?? "";
  if (!succeeded(begun) || !url.startsWith(`${API}/`)) {
    throw tools.refused(
      "Cloud Storage didn't take the copy of the database",
      begun,
      "storage.objects.create",
    );
  }
  // Whoever has the address can write the file.
  tools.deps.redactor.addLiteral(url, "upload-address");
  const count = Math.ceil(bytes / PART);
  return {
    parts: Array.from({ length: count }, (_, index) => {
      const offset = index * PART;
      const size = Math.min(PART, bytes - offset);
      const range = `bytes ${offset}-${offset + size - 1}/${bytes}`;
      return { url, headers: { "content-range": range }, offset, bytes: size };
    }),
    async finish() {
      const there = await tools.fetch(
        "GET",
        `${API}/storage/v1/b/${bucket}/o/${object}?fields=size`,
      );
      if (there.status !== 404 && !succeeded(there)) {
        throw tools.refused(
          "Cloud Storage doesn't show the copy of the database",
          there,
          "storage.objects.get",
        );
      }
      const { size } = (there.json ?? {}) as { size?: unknown };
      if (there.status !== 404 && Number(size) === bytes) return;
      throw new GcpProviderError(
        "PROVIDER_ERROR",
        "The copy of the database at Cloud Storage isn't as large as the one on the old server.",
        { hint: "Run this command again: it sends the copy again." },
      );
    },
    async cancel() {
      // 499 is Google's answer to an upload that ends here; 404 and 410 say it was over.
      const gone = await tools.fetch("DELETE", url);
      if (!succeeded(gone) && ![404, 410, 499].includes(gone.status)) {
        throw tools.refused("Cloud Storage didn't end the upload", gone, "storage.objects.create");
      }
      await deleteGcpDump(tools, input);
    },
  };
}

/** The connector's `deleteDump`. */
export async function deleteGcpDump(tools: Tools, input: ManagedCloudDumpPlace): Promise<void> {
  const { bucket, name } = placeOf(input);
  const answer = await tools.fetch(
    "DELETE",
    `${API}/storage/v1/b/${bucket}/o/${encodeURIComponent(name)}`,
  );
  if (succeeded(answer) || answer.status === 404) return;
  throw tools.refused(
    "Cloud Storage didn't delete the copy of the database",
    answer,
    "storage.objects.delete",
  );
}
