import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createAwsConnector, presignAwsV4Url } from "./connector";

const TASK = { bucket: "opscrew-data-1", prefix: "dumps" };
const HALF_GIB = 1024 ** 3 / 2;
const KEYS = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: ["not", "a", "key"].join("-"),
};

/** S3 as `answer` says, with the calls it got. */
function s3(answer: (method: string, url: URL, body: string) => Response) {
  const calls: { method: string; url: string; body: string }[] = [];
  const hidden: string[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const call = { method: init?.method ?? "GET", url: url.href, body: String(init?.body ?? "") };
    calls.push(call);
    return answer(call.method, url, call.body);
  };
  const connector = createAwsConnector({
    fetch,
    env: {
      AWS_ACCESS_KEY_ID: KEYS.accessKeyId,
      AWS_SECRET_ACCESS_KEY: KEYS.secretAccessKey,
      AWS_SESSION_TOKEN: "session/+token",
    },
    redactor: {
      addLiteral: (value) => void hidden.push(value),
      redact: (text) => text,
      redactDeep: (value) => value,
    },
    now: () => new Date("2026-12-25T10:00:00Z"),
    sleep: async () => undefined,
  });
  const start = (bytes: number, file = "move-1.dump", task: unknown = TASK) => {
    if (connector.startDumpUpload === undefined) throw new Error("no upload");
    return connector.startDumpUpload({ region: "eu-central-1", task, file, bytes });
  };
  return { calls, hidden, connector, start };
}
const head = (bytes: number) => new Response(null, { headers: { "content-length": `${bytes}` } });

describe("the upload of a dump into the data task's bucket (feature 104)", () => {
  it("signs an address as AWS's own example does", () => {
    // https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html, with a PUT.
    const url = new URL(
      presignAwsV4Url({
        method: "PUT",
        url: "https://s3.eu-central-1.amazonaws.com/b/dumps/a.dump?uploadId=x%2Fy&partNumber=2",
        service: "s3",
        region: "eu-central-1",
        credentials: KEYS,
        now: new Date("2026-12-25T10:00:00Z"),
        seconds: 60,
      }),
    );
    expect(url.searchParams.get("X-Amz-Credential")).toBe(
      `${KEYS.accessKeyId}/20261225/eu-central-1/s3/aws4_request`,
    );
    expect(url.searchParams.get("uploadId")).toBe("x/y");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    // The names are signed in the order of their bytes, so capitals come first.
    const names = [...url.searchParams.keys()].slice(0, -1);
    expect(names).toEqual([...names].sort());
  });

  it("gives one address for a small dump, asks S3 nothing before it, and checks its size", async () => {
    const { calls, hidden, start } = s3(() => head(500));
    const upload = await start(500);
    expect(calls).toEqual([]);
    expect(upload.parts).toHaveLength(1);
    const [part] = upload.parts;
    const url = new URL(part?.url ?? "");
    expect(url.pathname).toBe("/opscrew-data-1/dumps/move-1.dump");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("21600");
    expect(url.searchParams.get("X-Amz-Security-Token")).toBe("session/+token");
    expect(part).toMatchObject({ offset: 0, bytes: 500, headers: {} });
    // Whoever has the address can write the file.
    expect(hidden).toContain(part?.url);
    await upload.finish([undefined]);
    expect(calls.map(({ method }) => method)).toEqual(["HEAD"]);
  });

  it("refuses a file that arrived cut off", async () => {
    const upload = await s3(() => head(499)).start(500);
    await expect(upload.finish([undefined])).rejects.toThrow("isn't as large");
  });

  it("splits a large dump and puts it together from the parts' answers", async () => {
    const bytes = HALF_GIB * 2 + 7;
    const { calls, start } = s3((method, url) =>
      method === "HEAD"
        ? head(bytes)
        : url.searchParams.has("uploads")
          ? new Response("<R><UploadId>u/1</UploadId></R>")
          : new Response("<CompleteMultipartUploadResult/>"),
    );
    const upload = await start(bytes);
    expect(upload.parts.map(({ offset, bytes: size }) => [offset, size])).toEqual([
      [0, HALF_GIB],
      [HALF_GIB, HALF_GIB],
      [HALF_GIB * 2, 7],
    ]);
    expect(new URL(upload.parts[2]?.url ?? "").searchParams.get("partNumber")).toBe("3");
    await expect(upload.finish(['"a"', undefined, '"c"'])).rejects.toThrow("no answer");
    await upload.finish(['"a"', '"b"', '"c"']);
    const done = calls.find(({ body }) => body !== "");
    expect(new URL(done?.url ?? "").searchParams.get("uploadId")).toBe("u/1");
    expect(done?.body).toContain('<Part><PartNumber>2</PartNumber><ETag>"b"</ETag></Part>');
  });

  it("leaves nothing of an upload that is given up, and deletes a file that may be gone", async () => {
    const gone = () => new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    const { calls, connector, start } = s3((method) =>
      method === "POST" ? new Response("<R><UploadId>u1</UploadId></R>") : gone(),
    );
    await (await start(HALF_GIB + 1)).cancel();
    expect(calls.slice(1).map(({ method, url }) => [method, new URL(url).search])).toEqual([
      ["DELETE", "?uploadId=u1"],
      ["DELETE", ""],
    ]);
    await connector.deleteDump?.({ region: "eu-central-1", task: TASK, file: "move-1.dump" });
  });

  it("gives an address that reads the one file, and asks S3 nothing", async () => {
    const { calls, hidden, connector } = s3(() => head(1));
    const read = await connector.openDump?.({
      region: "eu-central-1",
      task: TASK,
      file: "move-1.dump",
    });
    const url = new URL(read?.url ?? "");
    expect(url.pathname).toBe("/opscrew-data-1/dumps/move-1.dump");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("21600");
    expect(read?.headers).toEqual({});
    // Whoever has the address can read the app's data.
    expect(hidden).toContain(read?.url);
    expect(calls).toEqual([]);
    // It is no address that writes the file.
    const upload = await connector.startDumpUpload?.({
      region: "eu-central-1",
      task: TASK,
      file: "move-1.dump",
      bytes: 5,
    });
    expect(upload?.parts[0]?.url).not.toBe(read?.url);
  });

  it("takes no other name than a plain one, and no infrastructure without the task", async () => {
    const { calls, start } = s3(() => head(1));
    for (const file of ["", "../x", ".hidden", "a b"]) {
      await expect(start(5, file)).rejects.toThrow("no valid name");
    }
    await expect(start(5, "a", {})).rejects.toThrow("no data task yet");
    await expect(start(0)).rejects.toThrow("can't go to S3");
    expect(calls).toEqual([]);
  });
});
