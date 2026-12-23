import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { filesUnder } from "./fakes";
import { stoppedByAutoscaling } from "./scaling";

/** What the agent says of `worker` with `content` as its list, or without one. */
async function read(content?: string): Promise<boolean | undefined> {
  const root = await tempDir("agent-scaling-");
  await mkdir(join(root, "active-workers"));
  if (content !== undefined) await writeFile(join(root, "active-workers", "worker"), content);
  return stoppedByAutoscaling(filesUnder(root), "worker");
}

describe("stoppedByAutoscaling", () => {
  it("is true only for a list that leaves this server out, as the deploys read it", async () => {
    expect(await read("")).toBe(true);
    expect(await read("w-2\n")).toBe(true);
    expect(await read("app-2\n")).toBe(true);
    expect(await read("app\n")).toBe(false);
    expect(await read("app\nw-2\n")).toBe(false);
  });

  it("claims nothing for a missing, half-written, odd or oversized list", async () => {
    expect(await read()).toBeUndefined();
    for (const odd of ["ap", "w-2\nap", "\n", "App\n", "w-2\r\n", '{"armed":true}\n', "\u0000\n"]) {
      expect(await read(odd), JSON.stringify(odd)).toBeUndefined();
    }
    expect(await read("w-2\n".repeat(2000))).toBeUndefined();
  });

  it("claims nothing without the mount, or for a folder in a list's place", async () => {
    const root = await tempDir("agent-scaling-");
    expect(await stoppedByAutoscaling(filesUnder(root), "worker")).toBeUndefined();
    await mkdir(join(root, "active-workers", "worker"), { recursive: true });
    expect(await stoppedByAutoscaling(filesUnder(root), "worker")).toBeUndefined();
  });
});
