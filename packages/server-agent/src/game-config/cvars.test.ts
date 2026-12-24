import { readdirSync, readFileSync } from "node:fs";
import { expandFakeSecrets } from "@opscrew/core/testing";
import { GAME_CONFIG_CVARS_COMMANDS } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { FieldValue, GameConfigField } from "./adapter";
import { CVARS_COMMANDS, cvarsAdapter } from "./cvars";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const utf8 = (text: string) => new TextEncoder().encode(text);

const fixture = (name: string): string =>
  expandFakeSecrets(readFileSync(new URL(`./__fixtures__/cvars/${name}`, import.meta.url), "utf8"));

const string = (pointer: string): GameConfigField => ({
  pointer,
  access: "read-write",
  type: "string",
  maxLength: 128,
});
const integer = (pointer: string): GameConfigField => ({
  pointer,
  access: "read-write",
  type: "integer",
  min: 0,
  max: 1000,
});
const flag = (pointer: string, text?: [string, string]): GameConfigField => ({
  pointer,
  access: "read-write",
  type: "boolean",
  ...(text ? { text } : {}),
});

function parsed(text: string) {
  const doc = cvarsAdapter.parse(utf8(text));
  if ("code" in doc) throw new Error(`refused: ${doc.code} at ${doc.line}`);
  return doc;
}

/** What each pointer reads as: its value, or its state. */
function reads(text: string, fields: readonly GameConfigField[]) {
  return cvarsAdapter
    .read(parsed(text), fields)
    .map((read) => (read.state === "set" ? read.value : `<${read.state}>`));
}

function patch(text: string, field: GameConfigField, value: FieldValue) {
  const out = cvarsAdapter.patch(parsed(text), new Map([[field.pointer, value]]), [field]);
  return "code" in out ? out : decode(out);
}

describe("each engine's file", () => {
  it.each<[string, GameConfigField, FieldValue, FieldValue, string, string]>([
    [
      "source.cfg",
      string("/hostname"),
      "OpsCrew fixture server",
      "New name",
      'hostname "OpsCrew fixture server"',
      'hostname "New name"',
    ],
    ["source.cfg", integer("/sv_region"), 255, 3, "sv_region\t255 // the", "sv_region\t3 // the"],
    ["source.cfg", flag("/sv_lan", ["1", "0"]), false, true, "sv_lan 0", "sv_lan 1"],
    // Letter case doesn't matter, and the file's own stays.
    ["goldsrc.cfg", integer("/MP_TimeLimit"), 35, 20, "mp_timelimit 35", "mp_timelimit 20"],
    [
      "quake.cfg",
      string("/sv_hostname"),
      "OpsCrew fixture server",
      "",
      'seta sv_hostname "OpsCrew fixture server"',
      'seta sv_hostname ""',
    ],
    ["quake.cfg", integer("/timelimit"), 20, 5, "set timelimit 20 //", "set timelimit 5 //"],
    [
      "battlefield.con",
      integer("/game.serverMaxPlayers"),
      32,
      64,
      "game.serverMaxPlayers 32",
      "game.serverMaxPlayers 64",
    ],
    [
      "fivem.cfg",
      string("/sv_projectName"),
      "Fixture",
      "New #1",
      'sets sv_projectName "Fixture"',
      'sets sv_projectName "New #1"',
    ],
    [
      "fivem.cfg",
      flag("/voice_useNativeAudio"),
      true,
      false,
      "setr voice_useNativeAudio true",
      "setr voice_useNativeAudio false",
    ],
    ["fivem.cfg", flag("/onesync", ["on", "off"]), true, false, "onesync on", "onesync off"],
    // No quotes anywhere: the engine may read them as the value's, so none are added.
    [
      "samp.cfg",
      string("/hostname"),
      "OpsCrew fixture server",
      "Two words",
      "hostname OpsCrew fixture server",
      "hostname Two words",
    ],
    ["rust.cfg", integer("/server.maxplayers"), 50, 80, "maxplayers 50", "maxplayers 80"],
    [
      "teeworlds.cfg",
      string("/sv_name"),
      "OpsCrew fixture server",
      "New name",
      "sv_name OpsCrew fixture server",
      "sv_name New name",
    ],
  ])("in %s, reads and patches only %o's value", (name, field, before, value, from, to) => {
    for (const text of [fixture(name), fixture(name).replace(/\n/g, "\r\n")]) {
      expect(reads(text, [field])).toEqual([before]);
      const after = patch(text, field, value);
      expect(text.split(from)).toHaveLength(2);
      expect(after).toBe(text.replace(from, () => to));
      expect(reads(after as string, [field])).toEqual([value]);
    }
  });

  it("parses every fixture", () => {
    for (const name of readdirSync(new URL("./__fixtures__/cvars/", import.meta.url))) {
      expect("code" in cvarsAdapter.parse(utf8(fixture(name))), name).toBe(false);
    }
  });

  it("says when a file runs others", () => {
    const runs = (text: string) => cvarsAdapter.runsOtherFiles?.(parsed(text));
    for (const name of ["source.cfg", "goldsrc.cfg", "battlefield.con"]) {
      expect(runs(fixture(name)), name).toBe(true);
    }
    for (const name of ["quake.cfg", "rust.cfg", "samp.cfg", "fivem.cfg", "teeworlds.cfg"]) {
      expect(runs(fixture(name)), name).toBe(false);
    }
    expect(runs("sv_lan 0; exec other.cfg\n")).toBe(true);
    expect(runs("EXEC other.cfg\n")).toBe(true);
    for (const line of [
      '"exec" foo; x 1',
      'x 1;"exec" foo',
      "global.exec foo",
      '"Global.Exec" foo',
    ]) {
      expect(runs(`${line}\n`), line).toBe(true);
    }
    expect(runs("x 1; global.exec foo\n")).toBe(true);
    expect(runs("x 1; global.name exec\n")).toBe(false);
    expect(runs("// exec other.cfg\n")).toBe(false);
  });
});

describe("what a line holds", () => {
  it.each([
    ["name=value", 1],
    ['sv_lan 0\nhostname "unclosed\n', 2],
    ["sv_lan 0\n/* hostname x\n*/\n", 2],
    ["[Section]\nname 1\n", 1],
    ["<config>\n", 1],
    ["{\n", 1],
    ["sv_lan 0\n0 1\n", 2],
    ["sv_lan 0\u0000\n", 1],
    ["sv_lan 0\rsv_lan 1\n", 1],
  ])("refuses %j at line %i", (text, line) => {
    expect(cvarsAdapter.parse(utf8(text))).toEqual({ code: "unsupported-content", line });
  });

  it("takes a comment that ends in a backslash", () => {
    expect(reads("// maps\\\nsv_lan 1\n# C:\\x\\\n", [integer("/sv_lan")])).toEqual([1]);
  });

  it.each([
    // Twice, with and without a prefix, or in other letter case.
    "hostname a\nhostname b\n",
    'hostname a\nset HostName "b"\n',
    // On a line with several commands, wherever it stands.
    "sv_lan 0; hostname a\n",
    "hostname a; sv_lan 0\n",
    'hostname "a;b"\n',
    "hostname a\nsv_lan 0;hostname b\n",
    "hostname a\n// off; hostname b\n",
    // Changed by a command.
    "hostname a\ntoggle hostname\n",
    'hostname a\nalias x "hostname b"\n',
    "hostname a\nreset hostname\n",
  ])("finds a setting ambiguous in %j", (text) => {
    expect(reads(text, [string("/hostname")])).toEqual(["<ambiguous>"]);
    expect(patch(text, string("/hostname"), "x")).toEqual({ code: "ambiguous" });
  });

  it.each([
    "hostname\n",
    "hostname // none\n",
    'hostname "a" "b"\n',
    'hostname "a" b\n',
    'hostname a "b"\n',
    "hostname a//b\n",
    "hostname http://example.com\n",
    "hostname a #b\n",
    "hostname #a\n",
    "hostname = a\n",
  ])("never guesses where the value ends in %j", (text) => {
    expect(reads(text, [string("/hostname")])).toEqual(["<invalid>"]);
    expect(patch(text, string("/hostname"), "x")).toEqual({ code: "unsupported-content" });
  });

  it("never places a console command, whatever the bounds say", () => {
    const text = "exec other.cfg\nmap de_dust2\n";
    expect(reads(text, [string("/exec"), string("/map")])).toEqual(["<invalid>", "<invalid>"]);
    expect(patch(text, string("/map"), "x")).toEqual({ code: "unsupported-content" });
    expect([...CVARS_COMMANDS].sort()).toEqual([...GAME_CONFIG_CVARS_COMMANDS].sort());
  });

  it("reads a value of another type as invalid, and lets a patch overwrite it", () => {
    expect(reads("sv_lan maybe\n", [flag("/sv_lan")])).toEqual(["<invalid>"]);
    expect(patch("sv_lan maybe\n", flag("/sv_lan"), true)).toBe("sv_lan true\n");
    expect(patch("sv_lan 0\n", integer("/sv_lan"), "1")).toEqual({ code: "invalid-value" });
  });
});

describe("a command with `global.` in front", () => {
  it("is never placed, and its words are ambiguous", () => {
    expect(reads("global.ownerid 1\n", [string("/global.ownerid")])).toEqual(["<invalid>"]);
    expect(patch("sv_lan 0\n", string("/global.ownerid"), "1")).toEqual({
      code: "unsupported-content",
    });
    expect(reads("global.say hostname\nhostname x\n", [string("/hostname")])).toEqual([
      "<ambiguous>",
    ]);
  });
});

it("takes a setting with `global.` in front and one without for the same", () => {
  for (const pointer of ["/hostname", "/global.hostname"]) {
    expect(reads("hostname A\nglobal.hostname B\n", [string(pointer)])).toEqual(["<ambiguous>"]);
    expect(patch("Global.hostname A\nhostname B\n", string(pointer), "C")).toEqual({
      code: "ambiguous",
    });
    expect(reads("global.hostname B\n", [string(pointer)])).toEqual(["B"]);
    expect(reads("say global.hostname\nhostname B\n", [string(pointer)])).toEqual(["<ambiguous>"]);
  }
  expect(patch("global.hostname A\n", string("/hostname"), "C")).toBe("global.hostname C\n");
});

describe("a missing setting", () => {
  it.each([
    ["", "sv_lan 1\n"],
    ["hostname a\n", "sv_lan 1\n"],
    ["hostname a", "\nsv_lan 1"],
    ["hostname a\r\n", "sv_lan 1\r\n"],
    ["hostname", "\nsv_lan 1"],
    // With the prefix every setting of the file has.
    ['set hostname "a"\nset g_gametype 0\n', "set sv_lan 1\n"],
    ['seta hostname "a"\nvstr d1\n', "seta sv_lan 1\n"],
    ["set hostname a\nsv_maxrate 0\n", "sv_lan 1\n"],
    ["sets hostname a\n", "sv_lan 1\n"],
  ])("goes at the end of %j", (text, added) => {
    expect(reads(text, [integer("/sv_lan")])).toEqual(["<missing>"]);
    expect(patch(text, integer("/sv_lan"), 1)).toBe(text + added);
  });

  it("is quoted when it holds a space and the file quotes values", () => {
    expect(patch('a "b"\n', string("/hostname"), "x y")).toBe('a "b"\nhostname "x y"\n');
    expect(patch("a b\n", string("/hostname"), "x y")).toBe("a b\nhostname x y\n");
    expect(patch('a "b"\n', string("/hostname"), "")).toBe('a "b"\nhostname ""\n');
    expect(patch("a b\n", string("/hostname"), "")).toEqual({ code: "invalid-value" });
  });
});

describe("breaking out of a value", () => {
  const ATTACKS = [
    ...['x" ; quit "', 'x"', '"', "x; quit", ";quit", "x // y", "//x", "x//", "x /* y", "x\\"],
    ...['\\"', "$rcon_password", "a$b", "%s", "100%", "x\nquit", "x\rquit", "x\u2028quit"],
    ...["x\u2029quit", "x\u0085quit", "x\u0000", "x\ty", "#x"],
  ];
  it.each(ATTACKS)("refuses %j, quoted, bare and as a new line", (value) => {
    for (const text of ['hostname "a"\n', "hostname a\n", 'hostname a\nb "c"\n', "", 'b "c"\n']) {
      expect(patch(text, string("/hostname"), value), text).toEqual({ code: "invalid-value" });
    }
  });

  it("refuses bare what would read back as something else", () => {
    for (const value of [" x", "x ", "a #b", "= x", ""]) {
      expect(patch("hostname a\n", string("/hostname"), value), value).toEqual({
        code: "invalid-value",
      });
      // Quoted, those are the value's own text.
      expect(patch('hostname "a"\n', string("/hostname"), value)).toBe(`hostname "${value}"\n`);
    }
  });

  it("quotes a bare value that gets a space, when the file quotes values", () => {
    expect(patch('hostname a\nb "c"\n', string("/hostname"), "x y")).toBe(
      'hostname "x y"\nb "c"\n',
    );
  });

  it("refuses a boolean's spelling that breaks out", () => {
    const field = flag("/sv_lan", ["1;quit", "0"]);
    expect(patch("sv_lan 0\n", field, true)).toEqual({ code: "invalid-value" });
  });
});

it("sets several values at once, and refuses the whole patch for one of them", () => {
  const fields = [integer("/a"), string("/b"), { ...integer("/c"), access: "read" as const }];
  const doc = parsed("a 1\nb x\nc 3\n");
  const set = (entries: Record<string, FieldValue>) => {
    const out = cvarsAdapter.patch(doc, new Map(Object.entries(entries)), fields);
    return "code" in out ? out : decode(out);
  };
  expect(set({ "/b": "long value", "/a": 22 })).toBe("a 22\nb long value\nc 3\n");
  expect(set({ "/a": 22, "/c": 4 })).toEqual({ code: "read-only" });
  expect(set({ "/d": 1 })).toEqual({ code: "not-granted" });
});

it("keeps a byte order mark", () => {
  const doc = cvarsAdapter.parse(Uint8Array.of(0xef, 0xbb, 0xbf, ...utf8("sv_lan 0\n")));
  if ("code" in doc) throw new Error("refused");
  const out = cvarsAdapter.patch(doc, new Map([["/sv_lan", 1]]), [integer("/sv_lan")]);
  expect(out).toEqual(Uint8Array.of(0xef, 0xbb, 0xbf, ...utf8("sv_lan 1\n")));
});
