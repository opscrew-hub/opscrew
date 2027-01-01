/**
 * Container test of OpsCrew's reader with files the real tools made (feature 127, T12702, SC-12701,
 * SC-12703). dotenvx 2.38.2, git-crypt 0.8.0 and age, each checked against its SHA-256, encrypt
 * files in a container without a network; the command a deploy runs reads them. What the tool itself
 * gives for the same file is compared with what the reader gives.
 *
 * It runs only with OPSCREW_DOCKER_TESTS=1, and only on x86-64: git-crypt publishes no other binary.
 */
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  generateAgeIdentity,
  READER_EXIT,
  type ReaderTool,
  type SharedKeyTool,
  sharedKeyFor,
} from "@opscrew/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { IMAGES, TOOL_RELEASES, TOOLS } from "../pins";
import { skipReason } from "../workflow/__fixtures__/sh";
import {
  ENCRYPTED_READER_FILE,
  encryptedReaderFunction,
  READ_ENCRYPTED,
  renderEncryptedReader,
} from "./encrypted-reader";

const reason =
  skipReason() ?? (process.arch === "x64" ? undefined : "git-crypt has a binary only for x86-64");
if (reason) console.warn(`[iac-templates] skipping the encrypted-file reader's test: ${reason}`);

const DOTENVX = {
  url: "https://github.com/dotenvx/dotenvx/releases/download/v2.38.2/dotenvx-2.38.2-linux-amd64.tar.gz",
  sha256: "37d8e26600b707e4ec450b1ab57571159f6ac39be736b04886a0fcc66527a1bb",
};
const GIT_CRYPT = {
  url: "https://github.com/AGWA/git-crypt/releases/download/0.8.0/git-crypt-0.8.0-linux-x86_64",
  sha256: "522683f89693ad2da1f3fa7e1076f5e8934619a55ff2e1246866eeb2ad587b0c",
};
const AGE = {
  url: `https://github.com/${TOOL_RELEASES.age.repo}/releases/download/v${TOOLS.age.version}/age-v${TOOLS.age.version}-linux-amd64.tar.gz`,
  sha256: TOOLS.age.sha256.amd64,
};

const IMAGE = `opscrew-encrypted-reader-${randomBytes(3).toString("hex")}:test`;
let work = "";

/** Runs the tools on the folder `name`, as this user and without a network. */
function tools(name: string, script: string): string {
  const folder = join(work, name);
  mkdirSync(folder, { recursive: true });
  const user = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
  return docker(
    ["run", "--rm", "-i", "--network", "none", "--user", user, "-e", "HOME=/tmp"].concat([
      "-v",
      `${folder}:/work`,
      "-w",
      "/work",
      IMAGE,
      "bash",
      "-euo",
      "pipefail",
      "-s",
    ]),
    { input: `exec 2>&1\n${script}\n` },
  );
}

const at = (...path: string[]) => join(work, ...path);

/** Runs the deploy's own command on `content`. */
function read(tool: ReaderTool, keyFile: string, content: Buffer): SpawnSyncReturns<Buffer> {
  const script = [
    ...encryptedReaderFunction(at(ENCRYPTED_READER_FILE)),
    `${READ_ENCRYPTED} "$1" "$2" /key "$3"`,
  ].join("\n");
  return spawnSync("bash", ["-c", script, "read", keyFile, tool, "config/it's.env"], {
    input: content,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** A folder of keys as a runner has it: the key for `content`, and an earlier one. */
async function runnerKeys(
  tool: SharedKeyTool,
  content: Buffer,
  keyFile: string,
  earlier: string,
): Promise<string> {
  const folder = mkdtempSync(at("runner-keys-"));
  const shared = await sharedKeyFor(tool, { file: "app.env", content, key: readFileSync(keyFile) });
  writeFileSync(join(folder, `${shared.id}.key`), shared.key, { mode: 0o600 });
  writeFileSync(join(folder, "0-earlier.key"), readFileSync(earlier), { mode: 0o600 });
  return folder;
}

function opened(tool: ReaderTool, keyFile: string, content: Buffer): Buffer {
  const result = read(tool, keyFile, content);
  expect(result.stderr.toString()).toBe("");
  expect(result.status).toBe(0);
  return result.stdout;
}

/** The reader stops with `status` and a message that names the file, and prints none of `secrets`. */
function refused(
  result: SpawnSyncReturns<Buffer>,
  status: number,
  secrets: readonly string[] = [],
): string {
  const message = result.stderr.toString();
  expect(result.stdout).toHaveLength(0);
  expect(result.status, message).toBe(status);
  expect(message).toContain("config/it's.env");
  for (const secret of secrets) expect(message).not.toContain(secret);
  return message;
}

/** `content` with the byte at `index` changed. */
function changed(content: Buffer, index: number): Buffer {
  const copy = Buffer.from(content);
  copy[index] = (copy[index] ?? 0) ^ 1;
  return copy;
}

/** The values in what the reader wrote for dotenvx: one line each, with its four escapes. */
function valuesOf(output: Buffer): Record<string, string> {
  return Object.fromEntries(
    output
      .toString("utf8")
      .split("\n")
      .slice(0, -1)
      .map((line) => {
        const [, name = "", value = ""] = /^(\w+)="(.*)"$/.exec(line) ?? [];
        expect(name, line).not.toBe("");
        const plain = value.replace(/\\(.)/g, (_, char: string) =>
          char === "n" ? "\n" : char === "r" ? "\r" : char,
        );
        return [name, plain];
      }),
  );
}

/** What `dotenvx get` gives for the same file, without the file's own public key. */
function dotenvxGives(folder: string, file: string): Record<string, string> {
  const script = `dotenvx get -q -f ${file} > given.json 2> given.err || { cat given.err; exit 1; }`;
  tools(folder, script);
  const given = JSON.parse(readFileSync(at(folder, "given.json"), "utf8")) as Record<
    string,
    string
  >;
  return Object.fromEntries(
    Object.entries(given).filter(([name]) => !name.startsWith("DOTENV_PUBLIC_KEY")),
  );
}

describe.skipIf(Boolean(reason))("the reader of encrypted files, with the real tools", () => {
  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-encrypted-reader-"));
    writeFileSync(at(ENCRYPTED_READER_FILE), renderEncryptedReader());
    const fetched = ({ url, sha256 }: { url: string; sha256: string }, file: string) =>
      `RUN curl -fsSL --retry 3 "${url}" -o /tmp/${file} && echo "${sha256}  /tmp/${file}" | sha256sum -c -`;
    const dockerfile = [
      `FROM ${IMAGES.nodeDebian.ref}`,
      "RUN apt-get update -q && apt-get install -qy --no-install-recommends ca-certificates curl git libssl3t64 libstdc++6",
      fetched(DOTENVX, "dotenvx.tgz"),
      fetched(GIT_CRYPT, "git-crypt"),
      fetched(AGE, "age.tgz"),
      "RUN tar -xzf /tmp/dotenvx.tgz -C /usr/local/bin && install -m 0755 /tmp/git-crypt /usr/local/bin/git-crypt",
      "RUN tar -xzf /tmp/age.tgz -C /opt && install -m 0755 /opt/age/age /opt/age/age-keygen /usr/local/bin/",
      "RUN dotenvx --version && git-crypt --version && age --version",
    ].join("\n");
    docker(["build", "-q", "-t", IMAGE, "-"], { input: `${dockerfile}\n` });
    docker(["pull", "-q", IMAGES.nodeAlpine.ref]);
  }, 600_000);

  afterAll(() => {
    spawnSync("docker", ["rmi", "-f", IMAGE], { stdio: "ignore" });
    if (work !== "") rmSync(work, { recursive: true, force: true });
  }, 60_000);

  describe("dotenvx", () => {
    const secret = randomBytes(12).toString("hex");
    const pem = `-----BEGIN TEST-----\n${randomBytes(12).toString("hex")}\n-----END TEST-----`;
    const expected: Record<string, string> = {
      UNQUOTED: secret,
      INLINE: `${secret}-inline`,
      SINGLE: "as it is: $HOME ${HOME} $(echo ran) \\n",
      DOUBLE: "a tab\tand\na line",
      MULTI: pem,
      EMPTY: "",
      EMPTY_QUOTES: "",
      UNICODE: "žćš 日本語 🙂",
      HASH: "before # after",
      QUOTES: 'say "hi" \\ bye',
      PRICE: "it costs $5",
      EXPORTED: "exported",
    };
    const plain = [
      "# The app's values",
      `UNQUOTED=${secret}`,
      `INLINE=${secret}-inline # a comment`,
      "SINGLE='as it is: $HOME ${HOME} $(echo ran) \\n'",
      'DOUBLE="a tab\\tand\\na line"',
      `MULTI="${pem}"`,
      "EMPTY=",
      'EMPTY_QUOTES=""',
      'UNICODE="žćš 日本語 🙂"',
      'HASH="before # after"',
      `QUOTES='say "hi" \\ bye'`,
      'PRICE="it costs \\$5"',
      "export EXPORTED=exported",
      "",
    ].join("\n");
    const encrypt = (folder: string, content: string): Buffer => {
      mkdirSync(at(folder), { recursive: true });
      writeFileSync(at(folder, ".env.production"), content);
      tools(folder, "dotenvx encrypt -f .env.production");
      const sealed = readFileSync(at(folder, ".env.production"));
      expect(sealed.toString()).toContain("DOTENV_PUBLIC_KEY_PRODUCTION=");
      expect(sealed.toString()).toContain("encrypted:");
      return sealed;
    };
    const keys = (folder: string) => at(folder, ".env.keys");
    let sealed: Buffer;

    beforeAll(() => {
      sealed = encrypt("dotenvx", plain);
      encrypt("dotenvx-other", "OTHER=value\n");
    }, 120_000);

    it("opens every kind of value as dotenvx does", () => {
      expect(sealed.toString()).not.toContain(secret);
      const values = valuesOf(opened("dotenvx", keys("dotenvx"), sealed));
      expect(values).toEqual(expected);
      expect(values).toEqual(dotenvxGives("dotenvx", ".env.production"));
    }, 120_000);

    it("opens a file with CRLF line ends", () => {
      const crlf = encrypt("dotenvx-crlf", `ONE=${secret}\r\nTWO="two words"\r\nTHREE='3'\r\n`);
      const values = valuesOf(opened("dotenvx", keys("dotenvx-crlf"), crlf));
      expect(values).toEqual({ ONE: secret, TWO: "two words", THREE: "3" });
      expect(values).toEqual(dotenvxGives("dotenvx-crlf", ".env.production"));
    }, 120_000);

    it("takes the private key alone, without its name", () => {
      const key = /DOTENV_PRIVATE_KEY_PRODUCTION="?([0-9a-f]{64})/.exec(
        readFileSync(keys("dotenvx"), "utf8"),
      )?.[1];
      writeFileSync(at("dotenvx-key"), `${key}\n`, { mode: 0o600 });
      expect(valuesOf(opened("dotenvx", at("dotenvx-key"), sealed))).toEqual(expected);
    }, 60_000);

    it("opens a file with the one of a runner's keys that fits", async () => {
      const folder = await runnerKeys("dotenvx", sealed, keys("dotenvx"), keys("dotenvx-other"));
      expect(valuesOf(opened("dotenvx", folder, sealed))).toEqual(expected);
      const other = readFileSync(at("dotenvx-other", ".env.production"));
      expect(valuesOf(opened("dotenvx", folder, other))).toEqual({ OTHER: "value" });
    }, 60_000);

    it.each([
      ["a command", 'RUNS="$(echo ran)"', "ran"],
      ["a command in no quotes", "RUNS=$(echo ran)", "ran"],
      ["a variable", 'RUNS="$HOME"', "/tmp"],
      ["a variable in braces", 'RUNS="${HOME}"', "/tmp"],
    ])(
      "stops at %s, which dotenvx itself runs or replaces",
      (_what, line, given) => {
        const folder = `dotenvx-runs-${randomBytes(3).toString("hex")}`;
        const unsafe = encrypt(folder, `FINE=${secret}\n${line}\n`);
        expect(dotenvxGives(folder, ".env.production").RUNS).toBe(given);
        const message = refused(read("dotenvx", keys(folder), unsafe), READER_EXIT.file, [
          secret,
          "echo ran",
          "HOME",
        ]);
        expect(message).toContain("RUNS");
      },
      120_000,
    );

    it("stops for another file's key, and for a file that is plain, cut off or changed", () => {
      refused(read("dotenvx", keys("dotenvx-other"), sealed), READER_EXIT.wrongKey, [secret]);
      refused(read("dotenvx", keys("dotenvx"), Buffer.from(plain)), READER_EXIT.file, [secret]);
      const first = sealed.indexOf("encrypted:");
      refused(read("dotenvx", keys("dotenvx"), sealed.subarray(0, first + 60)), READER_EXIT.file);
      // In the ciphertext of the first value, past the key, the nonce and the tag.
      const message = refused(
        read("dotenvx", keys("dotenvx"), changed(sealed, first + 10 + 136)),
        READER_EXIT.file,
        [secret],
      );
      expect(message).toContain("UNQUOTED");
      const added = Buffer.concat([sealed, Buffer.from(`\nLATER=${secret}\n`)]);
      expect(
        refused(read("dotenvx", keys("dotenvx"), added), READER_EXIT.file, [secret]),
      ).toContain("LATER");
      writeFileSync(at("no-key"), "not a key\n", { mode: 0o600 });
      refused(read("dotenvx", at("no-key"), sealed), READER_EXIT.noKey, ["not a key"]);
    }, 120_000);
  });

  describe("git-crypt", () => {
    const secret = randomBytes(12).toString("hex");
    const text = Buffer.from(`# žćš\r\nTOKEN="${secret}"\r\nEMPTY=\nMULTI='a\nb'\n`);
    const binary = randomBytes(200_001);

    beforeAll(() => {
      for (const [folder, name] of [
        ["git-crypt", ""],
        ["git-crypt-named", "-k team"],
      ] as const) {
        mkdirSync(at(folder), { recursive: true });
        writeFileSync(at(folder, "app.env"), text);
        writeFileSync(at(folder, "app.bin"), binary);
        const filter = name === "" ? "git-crypt" : "git-crypt-team";
        tools(
          folder,
          [
            "git init -q",
            "git config core.autocrlf false",
            `git-crypt init ${name}`,
            `git-crypt export-key ${name} key`,
            `printf 'app.* filter=${filter} diff=${filter}\\n' > .gitattributes`,
            "git add .gitattributes app.env app.bin",
            "git -c user.name=t -c user.email=t@example.com commit -qm test",
            "git cat-file blob HEAD:app.env > env.sealed",
            "git cat-file blob HEAD:app.bin > bin.sealed",
          ].join("\n"),
        );
      }
    }, 120_000);

    it.each(["git-crypt", "git-crypt-named"])(
      "opens what Git stores, byte for byte (%s)",
      (folder) => {
        const sealed = readFileSync(at(folder, "env.sealed"));
        expect(sealed.includes(secret)).toBe(false);
        expect(opened("git-crypt", at(folder, "key"), sealed)).toEqual(text);
        const big = opened("git-crypt", at(folder, "key"), readFileSync(at(folder, "bin.sealed")));
        expect(big.equals(binary)).toBe(true);
      },
      60_000,
    );

    it("opens a file with the key as the runner gets it, which git-crypt itself takes too", async () => {
      const sealed = readFileSync(at("git-crypt", "env.sealed"));
      const [own, named] = [at("git-crypt", "key"), at("git-crypt-named", "key")];
      const folder = await runnerKeys("git-crypt", sealed, own, named);
      expect(opened("git-crypt", folder, sealed)).toEqual(text);
      const shared = await sharedKeyFor("git-crypt", {
        file: "app.env",
        content: sealed,
        key: readFileSync(own),
      });
      writeFileSync(at("git-crypt", "runner.key"), shared.key, { mode: 0o600 });
      tools(
        "git-crypt",
        "git clone -q . /tmp/clone\ncd /tmp/clone\ngit-crypt unlock /work/runner.key\ncmp app.env /work/app.env",
      );
    }, 120_000);

    it("stops for another repository's key, and for a file that is plain, cut off or changed", () => {
      const key = at("git-crypt", "key");
      const sealed = readFileSync(at("git-crypt", "env.sealed"));
      const other = at("git-crypt-named", "key");
      refused(read("git-crypt", other, sealed), READER_EXIT.wrongKey, [secret]);
      refused(read("git-crypt", key, text), READER_EXIT.file, [secret]);
      refused(read("git-crypt", key, sealed.subarray(0, -1)), READER_EXIT.wrongKey, [secret]);
      refused(read("git-crypt", key, sealed.subarray(0, 15)), READER_EXIT.file, [secret]);
      refused(read("git-crypt", key, changed(sealed, 40)), READER_EXIT.wrongKey, [secret]);
      // A key file of another tool.
      const age = at("age-key");
      writeFileSync(age, `${generateAgeIdentity().identity}\n`, { mode: 0o600 });
      refused(read("git-crypt", age, sealed), READER_EXIT.noKey, ["AGE-SECRET-KEY"]);
    }, 120_000);
  });

  describe("age", () => {
    const secret = randomBytes(12).toString("hex");
    const text = Buffer.from(`TOKEN="${secret}"\r\nUNICODE=žćš 🙂\nMULTI='a\nb'\n`);
    // More than one of the parts age checks by themselves.
    const binary = randomBytes(200_001);

    beforeAll(() => {
      mkdirSync(at("age"), { recursive: true });
      writeFileSync(at("age", "app.env"), text);
      writeFileSync(at("age", "app.bin"), binary);
      tools(
        "age",
        [
          "age-keygen -o own 2> own.log; age-keygen -o other 2> other.log",
          "age-keygen -pq -o pq 2> pq.log",
          "own=$(age-keygen -y own); other=$(age-keygen -y other); pq=$(age-keygen -y pq)",
          'age -r "$other" -r "$own" -o env.age app.env',
          'age -a -r "$own" -o env.asc app.env',
          'age -r "$own" -o bin.age app.bin',
          'age -r "$pq" -o pq.age app.env',
          'age -r "$other" -o other.age app.env',
        ].join("\n"),
      );
    }, 120_000);

    it("opens a file for several keys, in text form, and for a post-quantum key", () => {
      const file = (name: string) => readFileSync(at("age", name));
      const own = at("age", "own");
      expect(opened("age", own, file("env.age"))).toEqual(text);
      expect(opened("age", own, file("env.asc"))).toEqual(text);
      expect(opened("age", own, file("bin.age")).equals(binary)).toBe(true);
      expect(opened("age", at("age", "pq"), file("pq.age"))).toEqual(text);
    }, 60_000);

    it("stops for another key, and prints nothing of a file that is cut off or changed late", () => {
      const own = at("age", "own");
      const sealed = readFileSync(at("age", "env.age"));
      const big = readFileSync(at("age", "bin.age"));
      refused(read("age", own, readFileSync(at("age", "other.age"))), READER_EXIT.wrongKey, [
        secret,
      ]);
      refused(read("age", own, text), READER_EXIT.file, [secret]);
      refused(read("age", own, sealed.subarray(0, -1)), READER_EXIT.file, [secret]);
      refused(read("age", own, big.subarray(0, -10)), READER_EXIT.file);
      refused(read("age", own, changed(big, big.length - 5)), READER_EXIT.file);
      refused(read("age", own, changed(sealed, sealed.length - 5)), READER_EXIT.file, [secret]);
    }, 120_000);
  });
});
