import { readFileSync } from "node:fs";
import { expandFakeSecrets, fakeSecret } from "@opscrew/core/testing";
import { applyEdits } from "jsonc-parser";
import { describe, expect, it } from "vitest";
import { SHARED_FIXTURES } from "./__fixtures__/shared";
import {
  type ConfigRefusal,
  type FieldValue,
  type GameConfigField,
  isConfigRefusal,
} from "./adapter";
import { createJsonAdapter, type JsonConfig, jsonAdapter } from "./json";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** A JSON fixture's bytes, its fake-secret markers filled in. */
function fixture(name: string): Uint8Array {
  const path = new URL(`./__fixtures__/json/${name}`, import.meta.url);
  return encode(expandFakeSecrets(readFileSync(path, "utf8")));
}

/** The fake secrets `armar-server.json` holds. */
const ARMA_SECRETS = ["rcon", "game", "admin"].map((seed) => fakeSecret("generic-password", seed));

/** Parses bytes, failing the test on a refusal. */
function parsed(bytes: Uint8Array): JsonConfig {
  const doc = jsonAdapter.parse(bytes);
  if (isConfigRefusal(doc)) throw new Error(`expected a document, got ${doc.code}`);
  return doc;
}

const str = (pointer: string, maxLength = 64): GameConfigField => ({
  pointer,
  type: "string",
  maxLength,
  access: "read-write",
});
const int = (pointer: string): GameConfigField => ({
  pointer,
  type: "integer",
  min: 0,
  max: 1000,
  access: "read-write",
});
const num = (pointer: string): GameConfigField => ({
  pointer,
  type: "number",
  min: 0,
  max: 1000,
  access: "read-write",
});
const bool = (pointer: string): GameConfigField => ({
  pointer,
  type: "boolean",
  access: "read-write",
});

/** The grant plan.md D5 gives Arma Reforger's config. */
const ARMA_FIELDS: GameConfigField[] = [
  str("/game/name"),
  int("/game/maxPlayers"),
  bool("/game/visible"),
  bool("/game/gameProperties/disableThirdPerson"),
];

/** Patches bytes, failing the test on a refusal. */
function patched(
  bytes: Uint8Array,
  set: Record<string, FieldValue>,
  fields: readonly GameConfigField[],
): Uint8Array {
  const out = jsonAdapter.patch(parsed(bytes), new Map(Object.entries(set)), fields);
  if (isConfigRefusal(out)) throw new Error(`expected bytes, got ${out.code}`);
  return out;
}

/** The refusal a patch gives, failing the test when it writes. */
function refusal(
  bytes: Uint8Array,
  set: Record<string, FieldValue>,
  fields: readonly GameConfigField[],
  adapter = jsonAdapter,
): ConfigRefusal {
  const doc = adapter.parse(bytes);
  if (isConfigRefusal(doc)) throw new Error(`expected a document, got ${doc.code}`);
  const out = adapter.patch(doc, new Map(Object.entries(set)), fields);
  if (!isConfigRefusal(out)) throw new Error(`expected a refusal, got:\n${decode(out)}`);
  return out;
}

/** `text` with each `[from, to]` replaced once, failing the test when `from` isn't found once. */
function replacedOnce(text: string, ...pairs: readonly (readonly [string, string])[]): string {
  let out = text;
  for (const [from, to] of pairs) {
    expect(out.split(from)).toHaveLength(2);
    out = out.replace(from, to);
  }
  return out;
}

describe("the JSON adapter", () => {
  it("is json@1", () => {
    expect(jsonAdapter.id).toBe("json");
    expect(jsonAdapter.version).toBe(1);
  });

  describe("parse", () => {
    it("parses strict JSON", () => {
      expect(parsed(fixture("armar-server.json")).format).toBe("json");
    });

    it.each([
      ["comments.jsonc", 2],
      ["trailing-comma.json", 4],
    ])("refuses %s as unsupported-content on line %i, with no content", (name, line) => {
      expect(jsonAdapter.parse(fixture(name))).toEqual({ code: "unsupported-content", line });
    });

    it.each([
      ["a missing value", '{\n  "maxPlayers": \n}\n', 3],
      ["a block comment", '{\n  "maxPlayers": 16 /* players */\n}\n', 2],
      ["a single-quoted string", "{\n  'motd': 'hi'\n}\n", 2],
      ["two values", '{"a": 1}\n{"b": 2}\n', 2],
      ["an empty file", "", 1],
      ["a NUL", '{\n  "motd": "a\u0000b"\n}\n', 2],
    ])("refuses %s as unsupported-content with its line", (_, text, line) => {
      expect(jsonAdapter.parse(encode(text))).toEqual({ code: "unsupported-content", line });
    });

    it("refuses nesting too deep for the parser as unsupported-content, line 1", () => {
      for (const text of [
        `${"[".repeat(200_000)}${"]".repeat(200_000)}`,
        `${'{"a":'.repeat(100_000)}1${"}".repeat(100_000)}`,
      ]) {
        expect(jsonAdapter.parse(encode(text))).toEqual({ code: "unsupported-content", line: 1 });
      }
    });

    it("takes 200 levels, and refuses one more with its line", () => {
      for (const [open, close] of [
        ["[", "]"],
        ['{"a":', "}"],
      ] as const) {
        const nested = (depth: number) =>
          encode(`{"x": 1,\n"d": ${open.repeat(depth)}1${close.repeat(depth)}}`);
        const out = jsonAdapter.patch(parsed(nested(199)), new Map([["/x", 2]]), [int("/x")]);
        expect(out instanceof Uint8Array).toBe(true);
        expect(jsonAdapter.parse(nested(200))).toEqual({ code: "unsupported-content", line: 2 });
      }
    });

    it("refuses very long runs of spaces and very many escapes as too-large", () => {
      for (const text of [
        `{"a": 1${" ".repeat(16_001)}}`,
        `{"a":${"\t ".repeat(8_001)}1}`,
        `{"a": "${"\\n".repeat(65_537)}"}`,
      ]) {
        expect(jsonAdapter.parse(encode(text))).toEqual({ code: "too-large" });
      }
      const fine = `{"a": 1,${" ".repeat(15_000)}\n${" ".repeat(15_000)}"b": "${"\\n".repeat(65_536)}"}`;
      expect("code" in jsonAdapter.parse(encode(fine))).toBe(false);
    });

    it("reads a file whose texts are in \\u escapes throughout", () => {
      const message = "\\u041f\\u0440\\u0438\\u0432\\u0435\\u0442".repeat(25);
      const members = Array.from({ length: 117 }, (_, at) => `"m${at}": "${message}"`);
      const text = `{"slots": 10, ${members.join(", ")}}`;
      expect(text.length).toBeGreaterThan(105_000);
      const slots = {
        pointer: "/slots",
        access: "read",
        type: "integer",
        min: 0,
        max: 99,
      } as const;
      const doc = jsonAdapter.parse(encode(text));
      if ("code" in doc) throw new Error(doc.code);
      expect(jsonAdapter.read(doc, [slots])).toEqual([
        { pointer: "/slots", state: "set", value: 10 },
      ]);
    });

    it("refuses bytes that aren't UTF-8 and a file over 1 MiB", () => {
      expect(jsonAdapter.parse(Uint8Array.of(0x7b, 0xff, 0x7d))).toEqual({
        code: "unsupported-content",
        line: 1,
      });
      expect(jsonAdapter.parse(SHARED_FIXTURES["too-large.json"]())).toEqual({
        code: "too-large",
      });
    });
  });

  describe("read", () => {
    it("reads the granted fields of armar-server.json, and only those", () => {
      const doc = parsed(fixture("armar-server.json"));
      const reads = jsonAdapter.read(doc, ARMA_FIELDS);
      expect(reads).toEqual([
        { pointer: "/game/name", state: "set", value: "OpsCrew fixture server" },
        { pointer: "/game/maxPlayers", state: "set", value: 64 },
        { pointer: "/game/visible", state: "set", value: true },
        { pointer: "/game/gameProperties/disableThirdPerson", state: "set", value: false },
      ]);
      const text = JSON.stringify(reads);
      for (const secret of ARMA_SECRETS) expect(text).not.toContain(secret);
      for (const port of ["2001", "17777", "19999"]) expect(text).not.toContain(port);
    });

    it("gives missing, invalid and ambiguous per field", () => {
      const doc = parsed(fixture("armar-server.json"));
      expect(
        jsonAdapter.read(doc, [
          str("/game/motd"),
          int("/game/gameProperties/serverMaxPlayers"),
          int("/game/name"),
          str("/game/maxPlayers"),
          bool("/game/admins"),
          str("/game/gameProperties"),
          str("/game/supportedPlatforms/name"),
          str("/game/name/first"),
          { ...int("/bindPort"), access: "read" },
        ]),
      ).toEqual([
        { pointer: "/game/motd", state: "missing" },
        { pointer: "/game/gameProperties/serverMaxPlayers", state: "missing" },
        { pointer: "/game/name", state: "invalid" },
        { pointer: "/game/maxPlayers", state: "invalid" },
        { pointer: "/game/admins", state: "invalid" },
        { pointer: "/game/gameProperties", state: "invalid" },
        { pointer: "/game/supportedPlatforms/name", state: "invalid" },
        { pointer: "/game/name/first", state: "invalid" },
        { pointer: "/bindPort", state: "set", value: 2001 },
      ]);
    });

    it("gives invalid for an unsafe integer, and for an integer field holding a fraction", () => {
      const doc = parsed(fixture("big-number.json"));
      expect(jsonAdapter.read(doc, [int("/ownerSteamId"), num("/ownerSteamId")])).toEqual([
        { pointer: "/ownerSteamId", state: "invalid" },
        { pointer: "/ownerSteamId", state: "invalid" },
      ]);
      const fractions = parsed(encode('{"a": 1.5, "b": 2.0, "c": 1e2, "d": -3}'));
      expect(
        jsonAdapter.read(fractions, [int("/a"), num("/a"), int("/b"), num("/c"), int("/d")]),
      ).toEqual([
        { pointer: "/a", state: "invalid" },
        { pointer: "/a", state: "set", value: 1.5 },
        { pointer: "/b", state: "invalid" },
        { pointer: "/c", state: "set", value: 100 },
        { pointer: "/d", state: "set", value: -3 },
      ]);
    });

    it("gives ambiguous for a key repeated in the last object or along the pointer", () => {
      expect(
        jsonAdapter.read(parsed(fixture("duplicate-key.json")), [
          int("/game/maxPlayers"),
          str("/game/name"),
        ]),
      ).toEqual([
        { pointer: "/game/maxPlayers", state: "ambiguous" },
        { pointer: "/game/name", state: "set", value: "First" },
      ]);
      expect(
        jsonAdapter.read(parsed(fixture("duplicate-parent.json")), [
          int("/game/maxPlayers"),
          str("/motd"),
        ]),
      ).toEqual([
        { pointer: "/game/maxPlayers", state: "ambiguous" },
        { pointer: "/motd", state: "set", value: "Welcome" },
      ]);
    });

    it("reads escaped member names and string escapes", () => {
      const doc = parsed(encode('{"a/b": {"c~d": "line\\none \\u00e9"}}'));
      expect(jsonAdapter.read(doc, [str("/a~1b/c~0d")])).toEqual([
        { pointer: "/a~1b/c~0d", state: "set", value: "line\none é" },
      ]);
    });
  });

  describe("patch", () => {
    it("changes only the two values' bytes in armar-server.json", () => {
      const bytes = fixture("armar-server.json");
      const out = patched(
        bytes,
        { "/game/maxPlayers": 32, "/game/gameProperties/disableThirdPerson": true },
        ARMA_FIELDS,
      );
      const expected = replacedOnce(
        decode(bytes),
        ['"maxPlayers": 64,', '"maxPlayers": 32,'],
        ['"disableThirdPerson": false,', '"disableThirdPerson": true,'],
      );
      expect(Buffer.from(out).equals(Buffer.from(encode(expected)))).toBe(true);
      expect(decode(out)).toContain('\n        "admins" : [],\n');
      expect(jsonAdapter.read(parsed(out), ARMA_FIELDS)).toEqual([
        { pointer: "/game/name", state: "set", value: "OpsCrew fixture server" },
        { pointer: "/game/maxPlayers", state: "set", value: 32 },
        { pointer: "/game/visible", state: "set", value: true },
        { pointer: "/game/gameProperties/disableThirdPerson", state: "set", value: true },
      ]);
    });

    it("writes strings with JSON escapes", () => {
      const bytes = fixture("armar-server.json");
      const out = patched(bytes, { "/game/name": 'The "Best" Server é\\' }, ARMA_FIELDS);
      const expected = replacedOnce(decode(bytes), [
        '"OpsCrew fixture server"',
        '"The \\"Best\\" Server é\\\\"',
      ]);
      expect(decode(out)).toBe(expected);
    });

    it("writes nothing new for a value that is already set", () => {
      const bytes = encode('{"maxPlayers": 64.0, "visible": true}');
      const out = patched(bytes, { "/maxPlayers": 64, "/visible": true }, [
        num("/maxPlayers"),
        bool("/visible"),
      ]);
      expect(decode(out)).toBe(decode(bytes));
    });

    it("overwrites a scalar of the wrong type", () => {
      const out = patched(encode('{"maxPlayers": "64"}'), { "/maxPlayers": 32 }, [
        int("/maxPlayers"),
      ]);
      expect(decode(out)).toBe('{"maxPlayers": 32}');
    });

    it("adds a missing leaf to its object in the object's indent style", () => {
      const bytes = fixture("armar-server.json");
      const out = patched(bytes, { "/operating/joinQueueMaxSize": 10, "/operating/motd": "Hi" }, [
        int("/operating/joinQueueMaxSize"),
        str("/operating/motd"),
      ]);
      const expected = replacedOnce(decode(bytes), [
        '"lobbyPlayerSynchronise": true\n',
        '"lobbyPlayerSynchronise": true,\n        "joinQueueMaxSize": 10,\n        "motd": "Hi"\n',
      ]);
      expect(decode(out)).toBe(expected);
    });

    it("changes the last member and adds one after it in one patch", () => {
      const out = patched(encode('{\n  "a": 1\n}\n'), { "/a": 2, "/b": true }, [
        int("/a"),
        bool("/b"),
      ]);
      expect(decode(out)).toBe('{\n  "a": 2,\n  "b": true\n}\n');
    });

    it("adds a missing leaf on one line, with CRLF, and to an empty object", () => {
      expect(decode(patched(encode('{ "a" : 1 }'), { "/b": true }, [bool("/b")]))).toBe(
        '{ "a" : 1, "b" : true }',
      );
      expect(decode(patched(encode('{\r\n\t"a": 1\r\n}\r\n'), { "/b": 2 }, [int("/b")]))).toBe(
        '{\r\n\t"a": 1,\r\n\t"b": 2\r\n}\r\n',
      );
      expect(
        decode(
          patched(encode('{\n  "header": {},\n  "a": 1\n}\n'), { "/header/title": "x" }, [
            str("/header/title"),
          ]),
        ),
      ).toBe('{\n  "header": {"title": "x"},\n  "a": 1\n}\n');
    });

    it("refuses a missing parent", () => {
      expect(
        refusal(fixture("armar-server.json"), { "/game/missing/x": 1 }, [int("/game/missing/x")]),
      ).toEqual({ code: "unsupported-content" });
    });

    it("keeps big-number.json's 20-digit integer byte for byte", () => {
      const bytes = fixture("big-number.json");
      const out = patched(bytes, { "/maxPlayers": 20 }, [int("/maxPlayers")]);
      expect(decode(out)).toBe(
        replacedOnce(decode(bytes), ['"maxPlayers": 16', '"maxPlayers": 20']),
      );
      expect(decode(out)).toContain("76561198000000000001");
    });

    it("refuses a path through an array, and a leaf that is an object or an array", () => {
      const bytes = fixture("armar-server.json");
      expect(
        refusal(bytes, { "/game/supportedPlatforms/name": "x" }, [
          str("/game/supportedPlatforms/name"),
        ]),
      ).toEqual({ code: "unsupported-content" });
      expect(refusal(bytes, { "/game/admins": "x" }, [str("/game/admins")])).toEqual({
        code: "unsupported-content",
      });
      expect(
        refusal(bytes, { "/game/gameProperties": true }, [bool("/game/gameProperties")]),
      ).toEqual({ code: "unsupported-content" });
    });

    it("keeps the byte order mark", () => {
      const bytes = SHARED_FIXTURES["bom.json"]();
      const out = patched(bytes, { "/maxPlayers": 20 }, [int("/maxPlayers")]);
      expect([...out.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      expect(decode(out.subarray(3))).toBe(
        replacedOnce(decode(bytes.subarray(3)), ['"maxPlayers": 16', '"maxPlayers": 20']),
      );
    });

    it("refuses an ambiguous, ungranted or read-only field, and a value of the wrong type", () => {
      expect(
        refusal(fixture("duplicate-key.json"), { "/game/maxPlayers": 8 }, [
          int("/game/maxPlayers"),
        ]),
      ).toEqual({ code: "ambiguous" });
      expect(
        refusal(fixture("duplicate-parent.json"), { "/game/maxPlayers": 8 }, [
          int("/game/maxPlayers"),
        ]),
      ).toEqual({ code: "ambiguous" });
      const bytes = fixture("armar-server.json");
      expect(refusal(bytes, { "/game/password": "x" }, ARMA_FIELDS)).toEqual({
        code: "not-granted",
      });
      expect(
        refusal(bytes, { "/bindPort": 2002 }, [{ ...int("/bindPort"), access: "read" }]),
      ).toEqual({ code: "read-only" });
      for (const value of ["32", 1.5, Number.MAX_SAFE_INTEGER + 1, true]) {
        expect(refusal(bytes, { "/game/maxPlayers": value }, ARMA_FIELDS)).toEqual({
          code: "invalid-value",
        });
      }
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
        expect(
          refusal(bytes, { "/game/gameProperties/serverMaxViewDistance": value }, [
            num("/game/gameProperties/serverMaxViewDistance"),
          ]),
        ).toEqual({ code: "invalid-value" });
      }
      expect(refusal(bytes, { "/game/visible": "true" }, ARMA_FIELDS)).toEqual({
        code: "invalid-value",
      });
      expect(refusal(bytes, { "/game/name": 1 }, ARMA_FIELDS)).toEqual({
        code: "invalid-value",
      });
    });

    it("refuses rather than writes when its self-check fails", () => {
      const bytes = fixture("armar-server.json");
      const set = { "/game/maxPlayers": 32 };
      const touchesAnotherValue = createJsonAdapter({
        applyEdits: (text, edits) =>
          applyEdits(text, edits).replace('"visible": true', '"visible": false'),
      });
      expect(refusal(bytes, set, ARMA_FIELDS, touchesAnotherValue)).toEqual({
        code: "unsupported-content",
      });
      const dropsTheEdit = createJsonAdapter({ applyEdits: (text) => text });
      expect(refusal(bytes, set, ARMA_FIELDS, dropsTheEdit)).toEqual({
        code: "unsupported-content",
      });
      const addsAMember = createJsonAdapter({
        applyEdits: (text, edits) =>
          applyEdits(text, edits).replace('"mods": []', '"mods": [],\n        "extra": 1'),
      });
      expect(refusal(bytes, set, ARMA_FIELDS, addsAMember)).toEqual({
        code: "unsupported-content",
      });
      const breaksTheFile = createJsonAdapter({
        applyEdits: (text, edits) => `${applyEdits(text, edits)},`,
      });
      expect(refusal(bytes, set, ARMA_FIELDS, breaksTheFile)).toEqual({
        code: "unsupported-content",
      });
    });
  });
});
