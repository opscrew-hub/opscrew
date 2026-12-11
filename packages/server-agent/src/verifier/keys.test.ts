import { createHash } from "node:crypto";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { type KeysFs, keyStore, parseKeys } from "./keys";

/** A 64-hex secret made at run time, so no secret-shaped literal is committed. */
function hexKey(seed: string): string {
  return createHash("sha256").update(fakeSecret("generic-password", seed)).digest("hex");
}

const one = hexKey("keys-one");
const two = hexKey("keys-two");

describe("parseKeys (FR-7622)", () => {
  it("reads one line", () => {
    expect(parseKeys(`k1 ${one}\n`)).toEqual(
      new Map([["k1", { secret: Buffer.from(one, "hex") }]]),
    );
  });

  it("reads two lines, the second with until", () => {
    expect(parseKeys(`k2 ${two}\nk1 ${one} 1767225600`)).toEqual(
      new Map([
        ["k2", { secret: Buffer.from(two, "hex") }],
        ["k1", { secret: Buffer.from(one, "hex"), until: 1_767_225_600 }],
      ]),
    );
  });

  it.each([
    ["an empty file", ""],
    ["a blank line", "\n"],
    ["three lines", `k1 ${one}\nk2 ${two}\nk3 ${one}`],
    ["a repeated key id", `k1 ${one}\nk1 ${two}`],
    ["a short secret", `k1 ${one.slice(1)}`],
    ["an upper-case secret", `k1 ${one.toUpperCase()}`],
    ["an upper-case key id", `K1 ${one}`],
    ["a key id of 9 characters", `abcd01234 ${one}`],
    ["two spaces", `k1  ${one}`],
    ["a tab", `k1\t${one}`],
    ["a CRLF line end", `k1 ${one}\r\n`],
    ["an until with a sign", `k1 ${one} -1`],
    ["an until of 13 digits", `k1 ${one} 1234567890123`],
    ["a fourth field", `k1 ${one} 1 2`],
    ["a blank line between keys", `k1 ${one}\n\nk2 ${two}`],
  ])("refuses %s", (_name, text) => {
    expect(parseKeys(text)).toBeUndefined();
  });
});

/**
 * A fake keys file and clock: `write` changes the file's content and mtime; `swap` replaces the
 * file by a rename that keeps its mtime and size, so only the inode changes.
 */
function fakeFile(initial: string | undefined) {
  let content = initial;
  let mtimeMs = 1000;
  let ino = 1;
  let reads = 0;
  let clock = 0;
  const fs: KeysFs = {
    stat: async () => {
      if (content === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return { mtimeMs, size: Buffer.byteLength(content), ino };
    },
    readFile: async () => {
      reads += 1;
      if (content === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return content;
    },
  };
  return {
    fs,
    now: () => clock,
    tick: (ms: number) => {
      clock += ms;
    },
    write: (next: string | undefined) => {
      content = next;
      mtimeMs += 1;
    },
    swap: (next: string) => {
      content = next;
      ino += 1;
    },
    reads: () => reads,
  };
}

describe("keyStore", () => {
  it("picks up a changed file within 2 seconds, without a restart", async () => {
    const file = fakeFile(`k1 ${one}`);
    const keys = keyStore({ path: "/keys/links.keys", fs: file.fs, now: file.now });
    expect([...((await keys()) ?? new Map()).keys()]).toEqual(["k1"]);
    file.write(`k2 ${two}\nk1 ${one} 1767225600`);
    file.tick(500);
    expect([...((await keys()) ?? new Map()).keys()]).toEqual(["k1"]);
    file.tick(1500);
    expect([...((await keys()) ?? new Map()).keys()]).toEqual(["k2", "k1"]);
  });

  it("reads the file again when only its inode changed", async () => {
    const file = fakeFile(`k1 ${one}`);
    const keys = keyStore({ path: "/keys/links.keys", fs: file.fs, now: file.now });
    expect([...((await keys()) ?? new Map()).keys()]).toEqual(["k1"]);
    file.swap(`k2 ${two}`);
    file.tick(1000);
    expect([...((await keys()) ?? new Map()).keys()]).toEqual(["k2"]);
    expect(file.reads()).toBe(2);
  });

  it("checks the file at most once a second and reads it only when it changed", async () => {
    const file = fakeFile(`k1 ${one}`);
    const keys = keyStore({ path: "/keys/links.keys", fs: file.fs, now: file.now });
    for (let i = 0; i < 10; i += 1) {
      await keys();
      file.tick(300);
    }
    expect(file.reads()).toBe(1);
  });

  it("refuses every link while the file is missing, and reads it again once it is back", async () => {
    const file = fakeFile(undefined);
    const keys = keyStore({ path: "/keys/links.keys", fs: file.fs, now: file.now });
    expect(await keys()).toBeUndefined();
    file.write(`k1 ${one}`);
    file.tick(1000);
    expect(await keys()).toBeDefined();
    file.write(undefined);
    file.tick(1000);
    expect(await keys()).toBeUndefined();
  });

  it("refuses every link while the file is malformed", async () => {
    const file = fakeFile(`k1 ${one}`);
    const keys = keyStore({ path: "/keys/links.keys", fs: file.fs, now: file.now });
    expect(await keys()).toBeDefined();
    file.write(`k1 ${one} soon`);
    file.tick(1000);
    expect(await keys()).toBeUndefined();
  });
});
