import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expandFakeSecrets, fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { propertiesAdapter } from "./properties";

const FIXTURES = join(import.meta.dirname, "__fixtures__", "properties");
const RCON_PASSWORD = fakeSecret("generic-password");

/** The fixture with its `{{FAKE:…}}` markers expanded, as text. */
function fixtureText(name = "server.properties"): string {
  return expandFakeSecrets(readFileSync(join(FIXTURES, name), "utf8"));
}

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

type Field = Parameters<typeof propertiesAdapter.read>[1][number];
type Doc = Parameters<typeof propertiesAdapter.read>[0];

const str = (pointer: string, maxLength = 256, extra: Partial<Field> = {}): Field =>
  ({ pointer, type: "string", maxLength, access: "read-write", ...extra }) as Field;
const int = (pointer: string, min = 0, max = 100_000): Field =>
  ({ pointer, type: "integer", min, max, access: "read-write" }) as Field;
const bool = (pointer: string, extra: Partial<Field> = {}): Field =>
  ({ pointer, type: "boolean", access: "read-write", ...extra }) as Field;

function parse(text: string): Doc {
  const doc = propertiesAdapter.parse(encode(text));
  if ("code" in doc) throw new Error(`refused: ${JSON.stringify(doc)}`);
  return doc;
}

function patch(text: string, set: Record<string, string | number | boolean>, fields: Field[]) {
  return propertiesAdapter.patch(parse(text), new Map(Object.entries(set)), fields);
}

function patched(text: string, set: Record<string, string | number | boolean>, fields: Field[]) {
  const out = patch(text, set, fields);
  if (!(out instanceof Uint8Array)) throw new Error(`refused: ${JSON.stringify(out)}`);
  return decode(out);
}

describe("propertiesAdapter", () => {
  it("names its format and version", () => {
    expect(propertiesAdapter.id).toBe("properties");
    expect(propertiesAdapter.version).toBe(1);
  });

  describe("reading", () => {
    it("reads =, : and whitespace separators and keys with dots", () => {
      const doc = parse(fixtureText());
      const reads = propertiesAdapter.read(doc, [
        bool("/enable-rcon"),
        int("/rcon.port", 1, 65535),
        int("/query.port", 1, 65535),
        str("/motd", 64),
        int("/max-players", 1, 100),
        str("/level-seed", 64),
        str("/difficulty", 16, { enum: ["peaceful", "easy", "normal", "hard"] }),
        bool("/pvp"),
        str("/absent", 16),
      ]);
      expect(reads).toEqual([
        { pointer: "/enable-rcon", state: "set", value: true },
        { pointer: "/rcon.port", state: "set", value: 25575 },
        { pointer: "/query.port", state: "set", value: 25565 },
        { pointer: "/motd", state: "set", value: "A Minecraft Server" },
        { pointer: "/max-players", state: "set", value: 20 },
        { pointer: "/level-seed", state: "set", value: "" },
        { pointer: "/difficulty", state: "set", value: "easy" },
        { pointer: "/pvp", state: "set", value: true },
        { pointer: "/absent", state: "missing" },
      ]);
    });

    it("parses a continued line as one logical line", () => {
      const reads = propertiesAdapter.read(parse(fixtureText()), [
        str("/description", 64),
        int("/spawn-protection"),
      ]);
      expect(reads).toEqual([
        { pointer: "/description", state: "set", value: "first part second part" },
        { pointer: "/spawn-protection", state: "set", value: 16 },
      ]);
    });

    it("never reads /rcon.password when the grant list leaves it out", () => {
      const text = fixtureText();
      expect(text).toContain(RCON_PASSWORD);
      const fields = [bool("/enable-rcon"), str("/motd", 64), int("/rcon.port", 1, 65535)];
      const reads = propertiesAdapter.read(parse(text), fields);
      expect(reads.map((read) => read.pointer)).toEqual(fields.map((field) => field.pointer));
      const serialized = JSON.stringify(reads);
      expect(serialized).not.toContain("rcon.password");
      expect(serialized).not.toContain(RCON_PASSWORD);
    });

    it("gives invalid for a wrong type or an unsafe integer, with no value", () => {
      const doc = parse("a=yes\nb=12x\nf=9007199254740993\ng=+5\nh=+1.5\n");
      const num = { pointer: "/h", type: "number", min: 0, max: 9, access: "read-write" } as Field;
      expect(
        propertiesAdapter.read(doc, [bool("/a"), int("/b"), int("/f", -1, 1), int("/g"), num]),
      ).toEqual([
        { pointer: "/a", state: "invalid" },
        { pointer: "/b", state: "invalid" },
        { pointer: "/f", state: "invalid" },
        // A leading + reads as invalid, as in every line adapter.
        { pointer: "/g", state: "invalid" },
        { pointer: "/h", state: "invalid" },
      ]);
    });

    it("leaves a field's limits to the edit core, reading values outside them as set", () => {
      const doc = parse("c=500\nd=toolongvalue\ne=hard\n");
      expect(
        propertiesAdapter.read(doc, [
          int("/c", 0, 100),
          str("/d", 4),
          str("/e", 16, { enum: ["easy"] }),
        ]),
      ).toEqual([
        { pointer: "/c", state: "set", value: 500 },
        { pointer: "/d", state: "set", value: "toolongvalue" },
        { pointer: "/e", state: "set", value: "hard" },
      ]);
    });

    it("reads booleans with their declared spellings", () => {
      const doc = parse("on=1\noff=0\n");
      const text = ["1", "0"] as [string, string];
      expect(propertiesAdapter.read(doc, [bool("/on", { text }), bool("/off", { text })])).toEqual([
        { pointer: "/on", state: "set", value: true },
        { pointer: "/off", state: "set", value: false },
      ]);
    });

    it("gives ambiguous for a key set twice", () => {
      const doc = parse("motd=a\nmotd=b\n");
      expect(propertiesAdapter.read(doc, [str("/motd", 16)])).toEqual([
        { pointer: "/motd", state: "ambiguous" },
      ]);
    });

    it("unescapes \\uXXXX, \\t, \\\\ and an escaped leading space", () => {
      const doc = parse("motd=\\u00e9t\\u00e9\\\\x\nlead=\\ x\n");
      expect(propertiesAdapter.read(doc, [str("/motd", 16), str("/lead", 16)])).toEqual([
        { pointer: "/motd", state: "set", value: "été\\x" },
        { pointer: "/lead", state: "set", value: " x" },
      ]);
    });

    it("treats ! and # lines as comments, even with a trailing backslash", () => {
      const doc = parse("! motd=x \\\n# pvp=x\nmotd=y\n");
      expect(propertiesAdapter.read(doc, [str("/motd", 16), bool("/pvp")])).toEqual([
        { pointer: "/motd", state: "set", value: "y" },
        { pointer: "/pvp", state: "missing" },
      ]);
    });
  });

  describe("parse refusals", () => {
    const refusal = (bytes: Uint8Array) => propertiesAdapter.parse(bytes);

    it("refuses a malformed \\u escape with its line number and no content", () => {
      expect(refusal(encode("a=1\nmotd=\\u12zz\n"))).toEqual({
        code: "unsupported-content",
        line: 2,
      });
    });

    it("refuses bytes that are not UTF-8", () => {
      expect(refusal(new Uint8Array([0x61, 0x3d, 0xff, 0x0a]))).toMatchObject({
        code: "unsupported-content",
      });
    });

    it("refuses a NUL, with its line", () => {
      expect(refusal(encode("a=1\nb=\u0000\n"))).toEqual({ code: "unsupported-content", line: 2 });
    });

    it("refuses a lone CR, with its line", () => {
      expect(refusal(encode("a=1\r\nb=2\rc=3\n"))).toEqual({
        code: "unsupported-content",
        line: 2,
      });
    });

    it("counts a value's escapes towards the most a file may hold", () => {
      expect(refusal(encode(`a=${"\\:".repeat(15_000)}\n`))).not.toHaveProperty("code");
      expect(refusal(encode(`a=${"\\:".repeat(16_000)}\n`))).toEqual({ code: "too-large" });
      const lines = `a=${"\\u0041".repeat(100)}\n`.repeat(160);
      expect(refusal(encode(lines))).toEqual({ code: "too-large" });
    });

    it("refuses more than 1 MiB", () => {
      const big = new Uint8Array(1024 * 1024 + 1).fill(0x61);
      expect(refusal(big)).toEqual({ code: "too-large" });
      const edge = new Uint8Array(1024 * 1024).fill(0x61);
      expect("code" in refusal(edge)).toBe(false);
    });
  });

  describe("patching", () => {
    it("keeps each separator and every other byte", () => {
      const text = fixtureText();
      const out = patched(
        text,
        { "/motd": "Hello", "/query.port": 25566, "/difficulty": "hard", "/max-players": 30 },
        [
          str("/motd", 64),
          int("/query.port", 1, 65535),
          str("/difficulty", 16),
          int("/max-players", 1, 100),
        ],
      );
      expect(out).toBe(
        text
          .replace("motd A Minecraft Server", "motd Hello")
          .replace("query.port : 25565", "query.port : 25566")
          .replace("difficulty = easy", "difficulty = hard")
          .replace("max-players=20", "max-players=30"),
      );
    });

    it("keeps the missing final newline missing, and a present one present", () => {
      const without = patched(fixtureText(), { "/pvp": false }, [bool("/pvp")]);
      expect(without.endsWith("pvp=false")).toBe(true);
      const withNewline = patched("pvp=true\n", { "/pvp": false }, [bool("/pvp")]);
      expect(withNewline).toBe("pvp=false\n");
    });

    it("refuses a patch to a key on a continued line, with its line number", () => {
      expect(patch(fixtureText(), { "/description": "x" }, [str("/description", 64)])).toEqual({
        code: "unsupported-content",
        line: 12,
      });
    });

    it("keeps a continued line byte for byte when patching another key", () => {
      const text = fixtureText();
      const out = patched(text, { "/spawn-protection": 4 }, [int("/spawn-protection")]);
      expect(out).toContain("description=first part \\\n    second part\nspawn-protection=4\n");
      expect(out).toBe(text.replace("spawn-protection=16", "spawn-protection=4"));
    });

    it("writes non-ASCII as \\uXXXX that reads back equal", () => {
      const value = "Café über 🎮";
      const out = patched("motd=x\n", { "/motd": value }, [str("/motd", 64)]);
      expect(out).toBe("motd=Caf\\u00E9 \\u00FCber \\uD83C\\uDFAE\n");
      expect([...out].every((char) => char.charCodeAt(0) < 0x80)).toBe(true);
      expect(propertiesAdapter.read(parse(out), [str("/motd", 64)])).toEqual([
        { pointer: "/motd", state: "set", value },
      ]);
    });

    it("escapes \\ and a leading space, and reads them back equal", () => {
      const value = " a\\b c";
      const out = patched("motd=x\n", { "/motd": value }, [str("/motd", 64)]);
      expect(out).toBe("motd=\\ a\\\\b c\n");
      expect(propertiesAdapter.read(parse(out), [str("/motd", 64)])).toEqual([
        { pointer: "/motd", state: "set", value },
      ]);
    });

    it("keeps CRLF line endings, and adds a missing key with them", () => {
      const text = fixtureText().replace(/\n/g, "\r\n");
      const out = patched(text, { "/motd": "Hi", "/white-list": true }, [
        str("/motd", 64),
        bool("/white-list"),
      ]);
      expect(out).toBe(`${text.replace("motd A Minecraft Server", "motd Hi")}\r\nwhite-list=true`);
    });

    it("adds a missing key at the end, keeping a final newline", () => {
      expect(patched("pvp=true\n", { "/motd": "Hi" }, [str("/motd", 64)])).toBe(
        "pvp=true\nmotd=Hi\n",
      );
    });

    it("writes a value to a key that has none", () => {
      expect(
        patched("motd\nseed=\n", { "/motd": "a", "/seed": "b" }, [str("/motd"), str("/seed")]),
      ).toBe("motd=a\nseed=b\n");
    });

    it("writes booleans with their declared spellings", () => {
      const text = ["1", "0"] as [string, string];
      expect(patched("on=1\n", { "/on": false }, [bool("/on", { text })])).toBe("on=0\n");
    });

    it("keeps the BOM", () => {
      const out = propertiesAdapter.patch(parse("\ufeffmotd=x\n"), new Map([["/motd", "y"]]), [
        str("/motd"),
      ]);
      expect(out).toBeInstanceOf(Uint8Array);
      expect(Array.from((out as Uint8Array).subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(out as Uint8Array)).toBe(
        "\ufeffmotd=y\n",
      );
    });

    it("refuses values it can't write", () => {
      const fields = [str("/motd", 8), int("/port", 1, 10), bool("/pvp")];
      for (const [pointer, value] of [
        ["/motd", "line\nbreak"],
        ["/motd", "tab\there"],
        ["/port", 1.5],
        ["/port", "5"],
        ["/pvp", "true"],
      ] as const) {
        expect(patch("motd=x\nport=1\npvp=true\n", { [pointer]: value }, fields)).toEqual({
          code: "invalid-value",
        });
      }
    });

    it("leaves a field's limits to the edit core when writing", () => {
      const fields = [str("/motd", 8), int("/port", 1, 10)];
      expect(patched("motd=x\nport=1\n", { "/motd": "much too long", "/port": 11 }, fields)).toBe(
        "motd=much too long\nport=11\n",
      );
    });

    it("adds a key to an empty file with a final newline, as the other line adapters do", () => {
      expect(patched("", { "/motd": "Hi" }, [str("/motd")])).toBe("motd=Hi\n");
    });

    it("refuses a pointer that isn't granted, and a read-only field", () => {
      expect(patch("motd=x\n", { "/rcon.password": "x" }, [str("/motd")])).toEqual({
        code: "not-granted",
      });
      expect(
        patch("motd=x\n", { "/motd": "y" }, [
          str("/motd", 16, { access: "read" } as Partial<Field>),
        ]),
      ).toEqual({ code: "read-only" });
    });

    it("refuses a patch to a key set twice", () => {
      expect(patch("motd=a\nmotd=b\n", { "/motd": "c" }, [str("/motd")])).toEqual({
        code: "ambiguous",
        line: 1,
      });
    });

    it("leaves the rcon password line untouched when patching another key", () => {
      const out = patched(fixtureText(), { "/motd": "x" }, [str("/motd", 64)]);
      expect(out).toContain(`rcon.password=${RCON_PASSWORD}`);
    });
  });
});
