import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agePostQuantumAvailable, generateAgeIdentity } from "../../crypto/age";
import { OpsCrewError } from "../../errors";
import { ageEncrypt } from "../../testing/age";
import {
  ageArmor,
  dotenvxFile,
  dotenvxKeyPair,
  dotenvxValue,
  gitCryptBlob,
  gitCryptKey,
  openPgpMessage,
  sealDotenvx,
  sealGitCrypt,
  sopsDotenv,
  sopsValue,
} from "../fixtures";
import { ENCRYPTION_TOOLS } from "../tools";
import {
  isReaderTool,
  isSharedKeyTool,
  namedKeyIds,
  type ReaderTool,
  readEncryptedFile,
  sharedKeyFor,
} from "./index";
import { READER_EXIT, runEncryptedReader } from "./script";

const FILE = "config/prod.env";
const SECRET = "the-plain-text-of-the-test";

async function problem(tool: ReaderTool, content: Buffer | string, key: Buffer | string) {
  const input = { file: FILE, content: Buffer.from(content), key: Buffer.from(key) };
  const error = await readEncryptedFile(tool, input).then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  const { code, message, hint = "" } = error as OpsCrewError;
  const text = `${message} ${hint}`;
  expect(text).not.toContain(SECRET);
  for (const part of Buffer.from(key)
    .toString("latin1")
    .match(/\w{20,}/g) ?? []) {
    if (part !== "DOTENV_PRIVATE_KEY") expect(text).not.toContain(part);
  }
  return { code, text };
}

describe("the reader's tools", () => {
  it("are those the table says the reader opens", () => {
    for (const [tool, row] of Object.entries(ENCRYPTION_TOOLS)) {
      expect(isReaderTool(tool), tool).toBe(row.opensWith === "reader");
      expect(isSharedKeyTool(tool), tool).toBe(row.key === "shared");
    }
    expect(isReaderTool("constructor")).toBe(false);
  });
});

describe("dotenvx", () => {
  const pair = dotenvxKeyPair();
  const seal = (value: string) => sealDotenvx(pair.privateKey, value);
  const fileOf = (...lines: string[]) =>
    [
      "#/-------------------[DOTENV_PUBLIC_KEY]--------------------/",
      `DOTENV_PUBLIC_KEY_PROD="${pair.publicKey}"`,
      "",
      "# it's a comment with a quote",
      ...lines,
      "",
    ].join("\n");
  const read = async (content: string, key: string = pair.privateKey) =>
    (
      await readEncryptedFile("dotenvx", {
        file: FILE,
        content: Buffer.from(content),
        key: Buffer.from(key),
      })
    ).toString("utf8");

  it("opens values of every kind, one line for each", async () => {
    const values: [string, string][] = [
      ["UNICODE", "žluťoučký kůň 🐎"],
      ["LINES", "-----BEGIN TEST-----\nabc\n-----END TEST-----\n"],
      ["RETURNS", "one\r\ntwo"],
      ["QUOTES", `it's "quoted" \\ and \\n`],
      ["HASH", "a # b"],
      ["PRICE", "costs $5 or 5$"],
      ["NOTHING", ""],
      ["LONG", "x".repeat(20_000)],
    ];
    const text = await read(fileOf(...values.map(([name, value]) => `${name}="${seal(value)}"`)));
    expect(text).not.toContain("DOTENV_PUBLIC_KEY");
    const lines = text.split("\n");
    expect(lines.pop()).toBe("");
    expect(lines).toHaveLength(values.length);
    const found = lines.map((line) => {
      const [, name = "", value = ""] = /^(\w+)="(.*)"$/.exec(line) ?? [];
      const escapes: Record<string, string> = { n: "\n", r: "\r" };
      return [name, value.replace(/\\(.)/g, (_, one: string) => escapes[one] ?? one)];
    });
    expect(found).toEqual(values);
  });

  it("opens every form a line can have", async () => {
    const text = [
      `export A='${seal("a")}'`,
      `  B = ${seal("b")} # note`,
      `C=\`${seal("c")}\``,
      "D=",
      "E='' # nothing",
      `A="${seal("last")}"`,
    ];
    const expected = 'A="last"\nB="b"\nC="c"\nD=""\nE=""\n';
    expect(await read(fileOf(...text))).toBe(expected);
    expect(await read(`\ufeff${fileOf(...text).replaceAll("\n", "\r\n")}`)).toBe(expected);
  });

  it("finds the shared point whichever of its two halves it is", async () => {
    // Half of the points have an odd y. The last one's x starts with a zero byte.
    const values = Array.from(
      { length: 20 },
      (_, i) => `V${i}=${sealDotenvx(pair.privateKey, `v${i}`, { zeroFirst: i === 19 })}`,
    );
    const text = await read(fileOf(...values));
    expect(text).toBe(values.map((_, i) => `V${i}="v${i}"\n`).join(""));
  });

  it("takes the key alone, as .env.keys has it, and among others", async () => {
    const other = dotenvxKeyPair().privateKey;
    const file = fileOf(`A=${seal("a")}`);
    for (const key of [
      `${pair.privateKey}\n`,
      `#/---[DOTENV_PRIVATE_KEYS]---/\n\n# .env.prod\nDOTENV_PRIVATE_KEY_PROD="${pair.privateKey}"\n`,
      `DOTENV_PRIVATE_KEY=${other}\r\nDOTENV_PRIVATE_KEY_PROD=${pair.privateKey}\r\n`,
      `${other},${pair.privateKey}`,
    ]) {
      expect(await read(file, key)).toBe('A="a"\n');
    }
  });

  it("opens a file whose public key is kept elsewhere, and says what it can't tell of one", async () => {
    expect(await read(`A=${seal("a")}\n`)).toBe('A="a"\n');
    expect(
      await problem("dotenvx", `A=${seal(SECRET)}\n`, dotenvxKeyPair().privateKey),
    ).toMatchObject({ code: "SECRETS_KEY_REJECTED", text: expect.stringContaining("value of A") });
  });

  it.each([
    ["$(touch x)", "a command"],
    ["before \\$(touch x)", "a command"],
    ["a$(b", "a command"],
    ["$HOME", "would replace"],
    ["postgres://${USER}@db", "would replace"],
    ["${A:-b}", "would replace"],
    ["op://vault/item/field", "1Password"],
    ["bw://item/password", "Bitwarden"],
    ["a\0b", "zero byte"],
  ])("stops for %j, which dotenvx would change, and names the variable", async (value, why) => {
    for (const quote of ['"', "", "`"]) {
      const file = fileOf(
        `FIRST=${seal(SECRET)}`,
        `THE_ONE=${quote}${seal(`${value}${SECRET}`)}${quote}`,
      );
      const { code, text } = await problem("dotenvx", file, pair.privateKey);
      expect(code).toBe("ARTIFACT_INVALID");
      expect(text).toContain("THE_ONE");
      expect(text).toContain(why);
      expect(text).not.toContain("touch");
    }
  });

  it("takes a value in single quotes as it is, as dotenvx does", async () => {
    const value = "$(touch x) $HOME ${A} \\$B";
    expect(await read(fileOf(`A='${seal(value)}'`))).toBe(`A="${value.replace("\\", "\\\\")}"\n`);
    const { text } = await problem(
      "dotenvx",
      fileOf(`A='${seal("op://vault/item")}'`),
      pair.privateKey,
    );
    expect(text).toContain("1Password");
  });

  it("gives an escaped $ as dotenvx gives it", async () => {
    expect(await read(fileOf(`A="${seal("\\$5 and \\$HOME")}"`))).toBe('A="$5 and $HOME"\n');
  });

  it("names plain values, and refuses a plain file", async () => {
    const mixed = fileOf(`A=${seal("a")}`, `B=${SECRET}`, `C_PLAIN=${SECRET}`, "D='$(x)'");
    const { code, text } = await problem("dotenvx", mixed, pair.privateKey);
    expect(code).toBe("ARTIFACT_INVALID");
    expect(text).toContain("plain text for B, C_PLAIN, D.");
    expect((await problem("dotenvx", `A=${SECRET}\n`, pair.privateKey)).text).toContain(
      "not encrypted with dotenvx",
    );
    const sops = sopsDotenv({ A: sopsValue("a") });
    expect((await problem("dotenvx", sops, pair.privateKey)).text).toContain("not encrypted");
    expect((await problem("dotenvx", "", pair.privateKey)).text).toContain("not encrypted");
  });

  it("stops for a changed byte, a cut-off value and a line that isn't one", async () => {
    const good = fileOf(`A=${seal(SECRET)}`, `LAST="${seal(SECRET)}"`);
    const bytes = Buffer.from(seal(SECRET).slice("encrypted:".length), "base64");
    for (const at of [0, 1, 64, 65, 80, 81, 96, 97, bytes.length - 1]) {
      const changed = Buffer.from(bytes);
      changed[at] = (changed[at] as number) ^ 1;
      const file = fileOf(`A=encrypted:${changed.toString("base64")}`);
      const found = await problem("dotenvx", file, pair.privateKey);
      expect(found.code, String(at)).toBe("ARTIFACT_INVALID");
      expect(found.text).toContain("the value of A is cut off or was changed");
    }
    for (const [file, why] of [
      [good.trimEnd().slice(0, -40), "the value of LAST"],
      [fileOf(`A=encrypted:${bytes.subarray(0, 90).toString("base64")}`), "the value of A"],
      [fileOf(`A=encrypted:${bytes.toString("base64")} and more`), "the value of A"],
      [fileOf(`A=${seal("a")}`, SECRET), "line 6"],
      [fileOf(`A=${seal(seal("a"))}`), "the value of A"],
      [good.replace(pair.publicKey, pair.publicKey.slice(0, 30)), "DOTENV_PUBLIC_KEY_PROD"],
      [fileOf(`A.B=${seal("a")}`), "can't be the name"],
      [fileOf(`1A=${seal("a")}`), "can't be the name"],
    ] as const) {
      const found = await problem("dotenvx", file, pair.privateKey);
      expect(found.code).toBe("ARTIFACT_INVALID");
      expect(found.text).toContain(why);
    }
  });

  it("says when the key is another's, or none", async () => {
    const file = fileOf(`A=${seal(SECRET)}`);
    expect(await problem("dotenvx", file, dotenvxKeyPair().privateKey)).toMatchObject({
      code: "SECRETS_KEY_REJECTED",
      text: expect.stringContaining("another public key"),
    });
    for (const key of ["", "# nothing\n", "hunter-two", "0".repeat(64), pair.privateKey.slice(1)]) {
      expect((await problem("dotenvx", file, key)).code, key.slice(0, 3)).toBe(
        "CREDENTIALS_INVALID",
      );
    }
  });
});

describe("git-crypt", () => {
  const key = gitCryptKey();
  const read = (content: Buffer, file = key.file) =>
    readEncryptedFile("git-crypt", { file: FILE, content, key: file });

  it("opens any content byte for byte", async () => {
    for (const plain of [
      Buffer.alloc(0),
      Buffer.from(`A="ž"\r\nB='x'\n`),
      Buffer.from([0, 255, 254, 10, 13, 0]),
      Buffer.alloc(100_001, "0123456789"),
    ]) {
      expect((await read(sealGitCrypt(key, plain))).equals(plain)).toBe(true);
    }
  });

  it("reads a key file with a name, a field it may pass over, and several versions", async () => {
    const at = 16;
    const named = Buffer.concat([
      key.file.subarray(0, at),
      Buffer.from([0, 0, 0, 1, 0, 0, 0, 3]),
      Buffer.from("ops"),
      Buffer.from([0, 0, 0, 8, 0, 0, 0, 1, 7]),
      key.file.subarray(at),
    ]);
    const second = Buffer.from(gitCryptKey().file.subarray(at + 4));
    second[11] = 1;
    const sealed = sealGitCrypt(key, Buffer.from("x"));
    for (const file of [named, Buffer.concat([named, second]), Buffer.concat([key.file, second])]) {
      expect((await read(sealed, file)).toString()).toBe("x");
    }
    const unknown = Buffer.concat([
      key.file.subarray(0, at),
      Buffer.from([0, 0, 0, 9, 0, 0, 0, 1, 7]),
      key.file.subarray(at),
    ]);
    expect((await problem("git-crypt", sealed, unknown)).code).toBe("CREDENTIALS_INVALID");
  });

  it("gives nothing of a file that was changed or cut off, or for another key", async () => {
    const sealed = sealGitCrypt(key, Buffer.from(`A=${SECRET}\n`));
    const changed = (at: number) => {
      const copy = Buffer.from(sealed);
      copy[at] = (copy[at] as number) ^ 1;
      return copy;
    };
    for (const content of [changed(10), changed(21), changed(22), changed(sealed.length - 1)]) {
      expect((await problem("git-crypt", content, key.file)).code).toBe("SECRETS_KEY_REJECTED");
    }
    expect((await problem("git-crypt", sealed.subarray(0, -1), key.file)).code).toBe(
      "SECRETS_KEY_REJECTED",
    );
    expect((await problem("git-crypt", sealed.subarray(0, 21), key.file)).code).toBe(
      "ARTIFACT_INVALID",
    );
    expect((await problem("git-crypt", sealed, gitCryptKey().file)).code).toBe(
      "SECRETS_KEY_REJECTED",
    );
  });

  it("refuses a plain file, which git-crypt itself would copy through", async () => {
    for (const content of [`A=${SECRET}\n`, "", "\0GITCRYP"]) {
      const found = await problem("git-crypt", content, key.file);
      expect(found).toMatchObject({
        code: "ARTIFACT_INVALID",
        text: expect.stringContaining("not encrypted with git-crypt"),
      });
    }
  });

  it("refuses what isn't a key file", async () => {
    const sealed = sealGitCrypt(key, Buffer.from(SECRET));
    for (const file of [Buffer.alloc(0), key.file.subarray(0, 60), Buffer.from("x".repeat(96))]) {
      expect((await problem("git-crypt", sealed, file)).code).toBe("CREDENTIALS_INVALID");
    }
  });
});

describe("age", () => {
  const kinds = agePostQuantumAvailable() ? [false, true] : [false];
  const { identity, recipient } = generateAgeIdentity(undefined, { postQuantum: false });
  const armor = (bytes: Buffer) =>
    `-----BEGIN AGE ENCRYPTED FILE-----\n${(bytes.toString("base64").match(/.{1,64}/g) ?? []).join("\n")}\n-----END AGE ENCRYPTED FILE-----\n`;
  const read = (content: Buffer | string, key = identity) =>
    readEncryptedFile("age", { file: FILE, content: Buffer.from(content), key: Buffer.from(key) });

  it.each(kinds)("opens both forms of a file (post-quantum key: %s)", async (postQuantum) => {
    const pair = generateAgeIdentity(undefined, { postQuantum });
    for (const length of [0, 1, 48, 65_536, 65_537, 200_000]) {
      const plain = Buffer.alloc(length, "ž\r\n");
      const sealed = ageEncrypt(plain, [recipient, pair.recipient]);
      const key = `# created: today\n# public key: x\n${pair.identity}\n`;
      expect((await read(sealed, key)).equals(plain)).toBe(true);
      expect((await read(armor(sealed), key)).equals(plain)).toBe(true);
      expect((await read(armor(sealed).replaceAll("\n", "\r\n"), key)).equals(plain)).toBe(true);
    }
  });

  it("gives nothing of a file that was changed or cut off anywhere", async () => {
    // Its first part of 64 KiB is whole: that one must not come out either.
    const sealed = ageEncrypt(Buffer.alloc(150_000, SECRET), [recipient]);
    const last = Buffer.from(sealed);
    last[last.length - 1] = (last.at(-1) as number) ^ 1;
    for (const content of [last, sealed.subarray(0, -1), sealed.subarray(0, 66_000)]) {
      expect((await problem("age", content, identity)).code).toBe("ARTIFACT_INVALID");
    }
    const text = armor(sealed);
    for (const content of [text.slice(0, -50), text.replace(/^(-.*\n.{9})./, "$1!")]) {
      expect((await problem("age", content, identity)).code).toBe("ARTIFACT_INVALID");
    }
  });

  it("says when the key is another's or none, and refuses a plain file", async () => {
    const sealed = ageEncrypt(Buffer.from(SECRET), [recipient]);
    const other = generateAgeIdentity(undefined, { postQuantum: false }).identity;
    expect((await problem("age", sealed, other)).code).toBe("SECRETS_KEY_REJECTED");
    expect((await problem("age", sealed, "hunter-two")).code).toBe("CREDENTIALS_INVALID");
    expect((await problem("age", sealed, "")).code).toBe("CREDENTIALS_INVALID");
    expect((await problem("age", `A=${SECRET}\n`, identity)).text).toContain(
      "not encrypted with age",
    );
    expect((await problem("age", "", identity)).text).toContain("not encrypted with age");
  });
});

describe("the program", () => {
  const key = gitCryptKey();
  let folder: string;
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "opscrew-reader-"));
    writeFileSync(join(folder, "key"), key.file);
    writeFileSync(join(folder, "other"), gitCryptKey().file);
    writeFileSync(join(folder, "none"), "nothing");
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  async function run(args: string[], content: Buffer) {
    const out: Buffer[] = [];
    const errors: string[] = [];
    const code = await runEncryptedReader(args, {
      stdin: (async function* () {
        yield content.subarray(0, 5);
        yield content.subarray(5);
      })(),
      stdout: { write: (data, done) => (out.push(data), done()) },
      stderr: { write: (text) => errors.push(text) },
    });
    return { code, out: Buffer.concat(out), errors: errors.join("") };
  }

  it("writes the plain content, or only one line about the file with its exit code", async () => {
    const plain = Buffer.from(`A=${SECRET}\n`);
    const sealed = sealGitCrypt(key, plain);
    const good = await run(["git-crypt", join(folder, "key"), FILE], sealed);
    expect(good).toMatchObject({ code: 0, errors: "" });
    expect(good.out.equals(plain)).toBe(true);

    for (const [args, content, code] of [
      [["git-crypt", join(folder, "key"), FILE], plain, READER_EXIT.file],
      [["git-crypt", join(folder, "missing"), FILE], sealed, READER_EXIT.noKey],
      [["git-crypt", join(folder, "none"), FILE], sealed, READER_EXIT.noKey],
      [["git-crypt", join(folder, "other"), FILE], sealed, READER_EXIT.wrongKey],
      [["SOPS", join(folder, "key"), FILE], sealed, READER_EXIT.failed],
      [["git-crypt", join(folder, "key")], sealed, READER_EXIT.failed],
    ] as const) {
      const found = await run([...args], content);
      expect(found.code).toBe(code);
      expect(found.out).toHaveLength(0);
      expect(found.errors).toMatch(/^[^\n]+\n$/);
      expect(found.errors).not.toContain(SECRET);
    }
  });

  it("takes a folder of keys: the one that opens the file counts", async () => {
    const plain = Buffer.from(`A=${SECRET}\n`);
    const sealed = sealGitCrypt(key, plain);
    const keys = mkdtempSync(join(folder, "keys-"));
    const args = ["git-crypt", keys, FILE];
    expect((await run(args, sealed)).code).toBe(READER_EXIT.noKey);
    // One that is being written doesn't count, and neither does a file that is no key.
    writeFileSync(join(keys, ".new"), key.file);
    writeFileSync(join(keys, "1.key"), "nothing");
    expect((await run(args, sealed)).code).toBe(READER_EXIT.noKey);
    writeFileSync(join(keys, "2.key"), gitCryptKey().file);
    expect((await run(args, sealed)).code).toBe(READER_EXIT.wrongKey);
    writeFileSync(join(keys, "3.key"), key.file);
    expect(await run(args, sealed)).toMatchObject({ code: 0, errors: "", out: plain });
    expect((await run(args, plain)).code).toBe(READER_EXIT.file);
  });

  it("writes the variables of a file that was encrypted as a whole (T12704)", async () => {
    const args = ["git-crypt", join(folder, "key"), FILE, "--dotenv"];
    const sealed = sealGitCrypt(key, Buffer.from(`export A='${SECRET}' # it\nB=\n`));
    const good = await run(args, sealed);
    expect(good).toMatchObject({ code: 0, errors: "" });
    expect(good.out.toString()).toBe(`A="${SECRET}"\nB=""\n`);
    const bad = await run(args, sealGitCrypt(key, Buffer.from(SECRET)));
    expect(bad.code).toBe(READER_EXIT.file);
    expect(bad.out).toHaveLength(0);
    expect(bad.errors).toMatch(/^[^\n]*line 1[^\n]*\n$/);
    expect(bad.errors).not.toContain(SECRET);

    const open = await run(["--plain", FILE], Buffer.from(`A=${SECRET}\n`));
    expect(open.out.toString()).toBe(`A="${SECRET}"\n`);
    expect((await run(["--plain", FILE], Buffer.from(""))).code).toBe(READER_EXIT.file);
    expect((await run([...args.slice(0, 3), "--other"], sealed)).code).toBe(READER_EXIT.failed);
  });

  it("says which tool encrypted a file, without a key (T12704)", async () => {
    const pgp = openPgpMessage();
    const files: [string, Buffer | string, string][] = [
      [FILE, sopsDotenv({ A: sopsValue("a") }), "SOPS"],
      [FILE, `A=${sopsValue("a")}\n`, "SOPS"],
      [FILE, dotenvxFile([`A=${dotenvxValue("a")}`]), "dotenvx"],
      [FILE, `export A="${dotenvxValue("a")}"\n`, "dotenvx"],
      [FILE, gitCryptBlob(), "git-crypt"],
      [FILE, ageArmor("a"), "age"],
      [FILE, "age-encryption.org/v1\n-> X25519", "age"],
      [`${FILE}.secret`, pgp, "git-secret"],
      [FILE, pgp, ""],
      [FILE, `A=${SECRET}\n`, ""],
      [FILE, "", ""],
    ];
    for (const [name, content, tool] of files) {
      const found = await run(["--tool", name], Buffer.from(content));
      expect(found).toMatchObject({ code: 0, errors: "" });
      expect(found.out.toString(), tool).toBe(`${tool}\n`);
    }
  });
});

describe("sharedKeyFor (T12703, FR-12703)", () => {
  it("gives the one dotenvx key that opens the file, by its public half", async () => {
    const pair = dotenvxKeyPair();
    const other = dotenvxKeyPair();
    const file = [
      `DOTENV_PUBLIC_KEY_PRODUCTION="${pair.publicKey}"`,
      `A=${sealDotenvx(pair.privateKey, SECRET)}`,
      "",
    ].join("\n");
    const content = Buffer.from(file);
    expect(namedKeyIds("dotenvx", FILE, content)).toEqual([pair.publicKey]);
    const key = Buffer.from(
      `DOTENV_PRIVATE_KEY="${other.privateKey}"\nDOTENV_PRIVATE_KEY_PRODUCTION="${pair.privateKey.toUpperCase()}"\n`,
    );
    const found = await sharedKeyFor("dotenvx", { file: FILE, content, key });
    expect(found.id).toBe(pair.publicKey);
    expect(found.key.toString()).toBe(`${pair.privateKey}\n`);
    await expect(
      sharedKeyFor("dotenvx", { file: FILE, content, key: Buffer.from(other.privateKey) }),
    ).rejects.toMatchObject({ code: "SECRETS_KEY_REJECTED" });
  });

  it("refuses a dotenvx file whose values need different keys", async () => {
    const [a, b] = [dotenvxKeyPair(), dotenvxKeyPair()];
    const content = Buffer.from(
      `A=${sealDotenvx(a.privateKey, SECRET)}\nB=${sealDotenvx(b.privateKey, SECRET)}\n`,
    );
    expect(namedKeyIds("dotenvx", FILE, content)).toBeUndefined();
    const key = Buffer.from(`${a.privateKey}\n${b.privateKey}\n`);
    await expect(sharedKeyFor("dotenvx", { file: FILE, content, key })).rejects.toMatchObject({
      code: "ARTIFACT_INVALID",
      message: expect.stringContaining("different keys"),
    });
  });

  it("gives a git-crypt key as the same file whatever its name, by that file's SHA-256", async () => {
    const key = gitCryptKey();
    const content = sealGitCrypt(key, Buffer.from(`A=${SECRET}\n`));
    const found = await sharedKeyFor("git-crypt", { file: FILE, content, key: key.file });
    expect(found.id).toBe(createHash("sha256").update(found.key).digest("hex"));
    // `git-crypt export-key -k team` puts the key's name after the header.
    const name = Buffer.from("team");
    const field = Buffer.alloc(8);
    field.writeUInt32BE(1, 0);
    field.writeUInt32BE(name.length, 4);
    const named = Buffer.concat([key.file.subarray(0, 16), field, name, key.file.subarray(16)]);
    const again = await sharedKeyFor("git-crypt", { file: FILE, content, key: named });
    expect(again.id).toBe(found.id);
    const opened = await readEncryptedFile("git-crypt", { file: FILE, content, key: found.key });
    expect(opened.toString()).toBe(`A=${SECRET}\n`);
    await expect(
      sharedKeyFor("git-crypt", { file: FILE, content, key: gitCryptKey().file }),
    ).rejects.toMatchObject({ code: "SECRETS_KEY_REJECTED" });
  });
});
