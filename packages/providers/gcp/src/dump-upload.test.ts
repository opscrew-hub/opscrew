import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createGcpConnector } from "./connector";

const TASK = { job: "opscrew-data-1", secret: "s", bucket: "opscrew-data-2", prefix: "" };
const ADDRESS =
  "https://storage.googleapis.com/upload/storage/v1/b/opscrew-data-2/o?uploadType=resumable&upload_id=A1";
const PART = 64 * 1024 ** 2;

/** Cloud Storage as `answer` says, with the calls it got. */
function storage(answer: (method: string, url: string) => Response | undefined = () => undefined) {
  const calls: string[] = [];
  const hidden: string[] = [];
  const fetch: FetchLike = async (input, init) => {
    const method = init?.method ?? "GET";
    calls.push(`${method} ${String(input)}`);
    return (
      answer(method, String(input)) ??
      (method === "POST"
        ? new Response(null, { headers: { location: ADDRESS } })
        : new Response(null, { status: 404 }))
    );
  };
  const connector = createGcpConnector({
    fetch,
    env: { GOOGLE_OAUTH_ACCESS_TOKEN: "not-a-token", GOOGLE_CLOUD_PROJECT: "shop" },
    redactor: {
      addLiteral: (value) => void hidden.push(value),
      redact: (text) => text,
      redactDeep: (value) => value,
    },
    sleep: async () => undefined,
  });
  const start = (bytes: number, file = "move-1.dump", task: unknown = TASK) => {
    if (connector.startDumpUpload === undefined) throw new Error("no upload");
    return connector.startDumpUpload({ region: "europe-west1", task, file, bytes });
  };
  return { calls, hidden, connector, start };
}
const holds = (size: number) => (method: string) =>
  method === "GET" ? Response.json({ size: String(size) }) : undefined;

describe("the upload of a dump into the data task's bucket (feature 104)", () => {
  it("opens one upload whose address takes the parts in order, and checks the size", async () => {
    const bytes = PART + 7;
    const { calls, hidden, start } = storage(holds(bytes));
    const upload = await start(bytes);
    expect(calls).toEqual([
      "POST https://storage.googleapis.com/upload/storage/v1/b/opscrew-data-2/o?uploadType=resumable&name=move-1.dump",
    ]);
    expect(upload.parts).toEqual([
      {
        url: ADDRESS,
        headers: { "content-range": `bytes 0-${PART - 1}/${bytes}` },
        offset: 0,
        bytes: PART,
      },
      {
        url: ADDRESS,
        headers: { "content-range": `bytes ${PART}-${PART + 6}/${bytes}` },
        offset: PART,
        bytes: 7,
      },
    ]);
    expect(hidden).toContain(ADDRESS);
    await upload.finish([undefined, undefined]);
  });

  it("refuses a file that arrived cut off, or not at all", async () => {
    await expect((await storage(holds(4)).start(5)).finish([])).rejects.toThrow("isn't as large");
    await expect((await storage().start(5)).finish([])).rejects.toThrow("isn't as large");
  });

  it("leaves nothing of an upload that is given up", async () => {
    const { calls, connector, start } = storage((method, url) =>
      method === "DELETE" && url === ADDRESS ? new Response(null, { status: 499 }) : undefined,
    );
    await (await start(5)).cancel();
    await connector.deleteDump?.({ region: "europe-west1", task: TASK, file: "move-1.dump" });
    const file = "DELETE https://storage.googleapis.com/storage/v1/b/opscrew-data-2/o/move-1.dump";
    expect(calls.slice(1)).toEqual([`DELETE ${ADDRESS}`, file, file]);
  });

  it("sends nothing to an address that isn't Google's, and nothing without the task", async () => {
    const other = storage((method) =>
      method === "POST"
        ? new Response(null, { headers: { location: "https://elsewhere.example/up" } })
        : undefined,
    );
    await expect(other.start(5)).rejects.toThrow("didn't take the copy");
    const { calls, start } = storage();
    for (const file of ["", "../x", ".hidden", "a b"]) {
      await expect(start(5, file)).rejects.toThrow("no valid name");
    }
    await expect(start(5, "a", {})).rejects.toThrow("no data task yet");
    await expect(start(0)).rejects.toThrow("can't go to Cloud Storage");
    expect(calls).toEqual([]);
  });
});
