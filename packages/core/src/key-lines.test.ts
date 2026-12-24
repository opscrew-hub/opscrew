import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redactKeyLines, redactKeyLinesIn, redactOutput } from "./key-lines";
import { fakeSecret } from "./testing";

const PRIVATE_KEY = ["PRIVATE", "KEY"].join(" ");

describe("redactKeyLines", () => {
  const body = fakeSecret("private-key-pem", "fragment").split("\n").slice(1, -1);
  const MARK = "[REDACTED:private-key-line]";
  const short = `${(body[0] as string).slice(1, 22)}Q==`;
  const end = `-----END ${PRIVATE_KEY}-----`;

  it("masks the lines of a key whose first line is not in the text, its short last one too", () => {
    expect(redactKeyLines([...body.slice(3, 6), short, end, "after"].join("\n"))).toBe(
      [MARK, MARK, MARK, MARK, end, "after"].join("\n"),
    );
    expect(redactKeyLines(`${short}\r\n${end}`)).toBe(`${MARK}\r\n${end}`);
    expect(redactKeyLines(`${body[2]}\n${short}\nafter it`)).toBe(`${MARK}\n${MARK}\nafter it`);
  });

  it.each([
    ["a search result", "certs/server.pem:12:"],
    ["a search result's context", "certs/server.pem-12-"],
    ["a numbered line", "    12\t"],
    ["an added line", "+"],
    ["a removed line", "-"],
    ["an unchanged line", " "],
    ["a merge's added line", "++"],
    ["git blame", "1f2e3d4c (Ann 2026-01-02 10:00:00 +0000 12) "],
    ["an indented value", "    "],
    ["a quoted string", 'const k = "'],
  ])("masks a key's line in %s and keeps what is before it", (_name, prefix) => {
    const out = redactKeyLines(`${prefix}${body[4]}`);
    expect(out).toBe(`${prefix}${MARK}`);
  });

  it("masks the lines of a key written on one line with \\n between them", () => {
    const out = redactKeyLines(`${body[1]}\\n${body[2]}\\n${body[3]}`);
    expect(out).toBe(`${MARK}\\n${MARK}\\n${MARK}`);
  });

  it("masks lines of 70 and 76 characters, as OpenSSH and older tools write them", () => {
    const long = `${body[0]}${body[1]}`;
    expect(redactKeyLines(long.slice(0, 70))).toBe(MARK);
    expect(redactKeyLines(long.slice(0, 76))).toBe(MARK);
  });

  it("leaves hashes, paths, code and prose as they are", () => {
    const text = [
      "3b".repeat(32),
      "1f2e3d4c".repeat(5),
      `sha256-${"Ab1+".repeat(11).slice(0, 43)}=`,
      `integrity sha512-${"Ab1/".repeat(22)}`,
      "packages/agents/src/provision/DeployTarget2/__fixtures__",
      "done",
      "const x = 1;",
      end,
    ].join("\n");
    expect(redactKeyLines(text)).toBe(text);
  });

  it("reads several texts as lines that follow each other, and keeps them apart", () => {
    const texts = [`+${body[0]}`, `+${short}`, "+after it", `one\n${body[3]}`];
    expect(redactKeyLinesIn(texts)).toEqual([`+${MARK}`, `+${MARK}`, "+after it", `one\n${MARK}`]);
    const plain = ["a", "b"];
    expect(redactKeyLinesIn(plain)).toEqual(plain);
  });

  /** 32 random-looking bytes in Base64, as a WireGuard key or a SHA-256 is written. */
  const b64 = (seed: string) => createHash("sha256").update(seed).digest("base64");

  it.each([
    [
      "an npm integrity value",
      `"integrity": "sha384-${createHash("sha384").update("a").digest("base64")}"`,
    ],
    ["a go.sum line", `github.com/a/b v1.2.3 h1:${b64("go")}`],
    ["a provider lock file's hash", `    "h1:${b64("lock")}",`],
    ["a WireGuard public key", `PublicKey = ${b64("public")}`],
    [
      "an SSH public key",
      `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${body[0]?.slice(0, 43)} me@example`,
    ],
    ["an SSH public key alone on its line", `AAAAC3NzaC1lZDI1NTE5AAAAI${body[0]?.slice(0, 43)}`],
    [
      "the fingerprint after a certificate's type",
      `ssh-ed25519-cert-v01@openssh.com ${b64("certificate")}`,
    ],
    ["a path of 64 characters", "packages/agents/src/provision2/DeployTarget/fixtures/ServersAbcd"],
    ["a path of 44 characters", "src/components/UserProfile2/settings/options"],
  ])("leaves %s as it is", (_name, line) => {
    expect(redactKeyLines(line)).toBe(line);
  });

  it("masks a key's line after the name of a program of SSH's", () => {
    for (const name of ["ssh-agent", "ssh-add", "sk-helper", "ecdsa-tool"]) {
      expect(redactKeyLines(`${name} ${body[0]}`)).toBe(`${name} ${MARK}`);
    }
  });

  it("masks a WireGuard private or preshared key, with or without a digit in it", () => {
    const letters = `${"aBcDeFgHiJkLmNoPqRsTuVwXyZ".repeat(2).slice(0, 43)}=`;
    for (const key of [b64("private"), letters]) {
      expect(redactKeyLines(`PrivateKey = ${key}`)).toBe(`PrivateKey = ${MARK}`);
      expect(redactKeyLines(`PresharedKey=${key}`)).toBe(`PresharedKey=${MARK}`);
      expect(redactKeyLines(key)).toBe(MARK);
    }
  });

  it("masks a key's lines in terminal colours, in JSON and in a URL", () => {
    const slashed = `${(body[1] as string).slice(0, 62)}/+`;
    expect(redactKeyLines(`\u001b[32m+${body[0]}\u001b[m\n\u001b[32m+${short}\u001b[m`)).toBe(
      `\u001b[32m+${MARK}\u001b[m\n\u001b[32m+${MARK}\u001b[m`,
    );
    const json = `{"key":"${slashed.replaceAll("/", "\\/")}\\n${short}\\n${end}\\n"}`;
    expect(redactKeyLines(json)).toBe(`{"key":"${MARK}\\n${MARK}\\n${end}\\n"}`);
    expect(redactKeyLines(encodeURIComponent(`${slashed}\n${short}\n${end}`))).toBe(
      `${MARK}%0A${MARK}%0A${encodeURIComponent(end)}`,
    );
  });

  it.each([
    ["quoted", "> "],
    ["after a timestamp", "2026-01-02T10:00:00Z "],
    ["after a part's name", "app-1  | "],
  ])("masks a key's short last line %s", (_name, prefix) => {
    const lines = [body[3], short, end].map((line) => `${prefix}${line}`);
    expect(redactKeyLines(lines.join("\n"))).toBe(
      [MARK, MARK, end].map((line) => `${prefix}${line}`).join("\n"),
    );
  });

  it("masks a key's short last line inside a line of a JSON log", () => {
    const json = (text: string) => [
      `{"time":"2026-01-02T10:00:00Z","msg":"${text}"}`,
      `{"id":7,"lines":["${text}"]}`,
    ];
    for (const form of [0, 1]) {
      const log = (texts: (string | undefined)[]) =>
        texts.map((text) => json(text ?? "")[form]).join("\n");
      expect(redactKeyLines(log([body[3], short, "ready"]))).toBe(log([MARK, MARK, "ready"]));
      expect(redactKeyLines(log([short, end]))).toBe(log([MARK, end]));
    }
    const digest = `{"digest":"${createHash("sha256").update("x").digest("base64")}"}`;
    expect(redactKeyLines(digest)).toBe(digest);
  });

  it("masks a key's short last line between other lines of a log", () => {
    expect(redactKeyLines([body[3], "GET / 200", short, "GET /a 200", end].join("\n"))).toBe(
      [MARK, "GET / 200", MARK, "GET /a 200", end].join("\n"),
    );
    const log = [body[3], "done", "GET /b 200", end].join("\n");
    expect(redactKeyLines(log)).toBe(log.replace(body[3] as string, MARK));
  });

  it("takes well under a second on unusual long lines", () => {
    const lines = [
      `${"\t".repeat(1_000)}${"+".repeat(990)}!`,
      `${" ".repeat(200_000)}!`,
      `${"%2F".repeat(50_000)}!`,
      "\\".repeat(100_000),
      "\\n".repeat(100_000),
      `${body[0]}\n`.repeat(5_000),
      `ab/cd/${"1".repeat(40)}A/efg`,
      `ab/cd/${"1".repeat(200_000)}A/efg`,
      `com/example/service/C${"a".repeat(60)}V2a`,
      `ab/cd/${"Ab1".repeat(70_000)}A/x9Z`,
      `${`${"\t".repeat(1_000)}${"aB3/".repeat(247)}!`}\n`.repeat(500),
    ];
    for (const line of lines) {
      const start = performance.now();
      redactKeyLines(line);
      expect(performance.now() - start).toBeLessThan(1_000);
    }
  });
});

describe("redactOutput", () => {
  it("masks what the redactor and the key lines know, before a line of it is taken", () => {
    const lines = fakeSecret("private-key-pem", "output").split("\n").slice(1, 4);
    const out = redactOutput(`token x1\n${lines.join("\n")}`, (text) => text.replace("x1", "[x]"));
    expect(out.split("\n")[0]).toBe("token [x]");
    expect(out.split("\n").at(-1)).toBe("[REDACTED:private-key-line]");
  });
});
