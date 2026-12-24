import { readdirSync, readFileSync } from "node:fs";
import { expandFakeSecrets } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import type { FieldValue, GameConfigAdapter, GameConfigField } from "./adapter";
import { armacfgAdapter, luaAdapter, siiAdapter, tomlAdapter } from "./assignments";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const utf8 = (text: string) => new TextEncoder().encode(text);

const fixture = (name: string): string =>
  expandFakeSecrets(
    readFileSync(new URL(`./__fixtures__/assignments/${name}`, import.meta.url), "utf8"),
  );

const ADAPTERS = {
  armacfg: armacfgAdapter,
  sii: siiAdapter,
  lua: luaAdapter,
  toml: tomlAdapter,
} as const;
type Id = keyof typeof ADAPTERS;
const adapter = (id: Id) => ADAPTERS[id] as unknown as GameConfigAdapter;

const rw = { access: "read-write" } as const;
const string = (pointer: string): GameConfigField => ({
  pointer,
  ...rw,
  type: "string",
  maxLength: 256,
});
const integer = (pointer: string): GameConfigField => ({
  pointer,
  ...rw,
  type: "integer",
  min: -100000,
  max: 100000,
});
const number = (pointer: string): GameConfigField => ({
  pointer,
  ...rw,
  type: "number",
  min: -100000,
  max: 100000,
});
const flag = (pointer: string, text?: [string, string]): GameConfigField => ({
  pointer,
  ...rw,
  type: "boolean",
  ...(text ? { text } : {}),
});

function parsed(id: Id, text: string) {
  const doc = adapter(id).parse(utf8(text));
  if ("code" in doc) throw new Error(`refused: ${doc.code} at ${doc.line}`);
  return doc;
}

/** What each pointer reads as: its value, or its state. */
const reads = (id: Id, text: string, fields: readonly GameConfigField[]) =>
  adapter(id)
    .read(parsed(id, text), fields)
    .map((read) => (read.state === "set" ? read.value : `<${read.state}>`));

function patch(id: Id, text: string, field: GameConfigField, value: FieldValue) {
  const out = adapter(id).patch(parsed(id, text), new Map([[field.pointer, value]]), [field]);
  return "code" in out ? out : decode(out);
}

const FILES: Record<string, Id> = {
  "arma3.cfg": "armacfg",
  "dayz.cfg": "armacfg",
  "server_config.sii": "sii",
  "pcars.cfg": "sii",
  "jc2.lua": "lua",
  "necesse.cfg": "lua",
  "velocity.toml": "toml",
};

describe("each game's file", () => {
  it.each<[string, GameConfigField, FieldValue, FieldValue, string, string]>([
    [
      "arma3.cfg",
      string("/hostname"),
      "OpsCrew fixture server",
      'Say "hi" #1',
      '"OpsCrew fixture server";',
      '"Say ""hi"" #1";',
    ],
    ["arma3.cfg", integer("/maxPlayers"), 32, 64, "maxPlayers     = 32;", "maxPlayers     = 64;"],
    ["arma3.cfg", number("/voteThreshold"), 0.33, 0.5, "= 0.33;", "= 0.5;"],
    [
      "arma3.cfg",
      flag("/persistent", ["1", "0"]),
      true,
      false,
      "persistent     = 1",
      "persistent     = 0",
    ],
    [
      "arma3.cfg",
      integer("/verifySignatures"),
      2,
      0,
      "verifySignatures = 2;",
      "verifySignatures = 0;",
    ],
    [
      "arma3.cfg",
      string("/Missions/First/template"),
      "MP_Marksmen_01.Altis",
      "Other.Stratis",
      '"MP_Marksmen_01.Altis"',
      '"Other.Stratis"',
    ],
    // Names match without regard to case, and the file's own stay.
    ["dayz.cfg", integer("/MaxPlayers"), 60, 40, "maxPlayers = 60;", "maxPlayers = 40;"],
    ["dayz.cfg", flag("/disable3rdPerson", ["1", "0"]), false, true, "Person=0;", "Person=1;"],
    [
      "dayz.cfg",
      string("/Missions/DayZ/template"),
      "dayzOffline.chernarusplus",
      "dayzOffline.enoch",
      "dayzOffline.chernarusplus",
      "dayzOffline.enoch",
    ],
    [
      "server_config.sii",
      string("/server_config/lobby_name"),
      "OpsCrew fixture server",
      "New name",
      '"OpsCrew fixture server"',
      '"New name"',
    ],
    [
      "server_config.sii",
      string("/server_config/description"),
      "Fixture",
      "Two words",
      "description: Fixture",
      'description: "Two words"',
    ],
    [
      "server_config.sii",
      integer("/server_config/max_players"),
      8,
      4,
      "max_players: 8",
      "max_players: 4",
    ],
    [
      "server_config.sii",
      flag("/server_config/name_tags"),
      true,
      false,
      "name_tags: true //",
      "name_tags: false //",
    ],
    [
      "pcars.cfg",
      string("/name"),
      "OpsCrew fixture server",
      "New",
      '"OpsCrew fixture server"',
      '"New"',
    ],
    ["pcars.cfg", integer("/maxPlayerCount"), 16, 20, "maxPlayerCount : 16", "maxPlayerCount : 20"],
    [
      "pcars.cfg",
      flag("/allowEmptyJoin"),
      true,
      false,
      "allowEmptyJoin : true",
      "allowEmptyJoin : false",
    ],
    ["jc2.lua", integer("/Server/MaxPlayers"), 64, 100, "= 64,", "= 100,"],
    [
      "jc2.lua",
      string("/Server/Description"),
      'It\'s "ours"',
      'It\'s \\ -- "x"',
      "'It\\'s \"ours\"'",
      "'It\\'s \\\\ -- \"x\"'",
    ],
    ["jc2.lua", integer("/Player/Lives"), 3, 5, "= 3\n", "= 5\n"],
    ["jc2.lua", flag("/Server/IKnowWhatImDoing"), false, true, "= false\n", "= true\n"],
    ["jc2.lua", number("/World/TimeStep"), 1, 0.25, "TimeStep = 1;", "TimeStep = 0.25;"],
    ["jc2.lua", integer("/World/Weather"), 0, 2, '["Weather"] = 0', '["Weather"] = 2'],
    ["necesse.cfg", integer("/SERVER/slots"), 10, 12, "slots = 10, //", "slots = 12, //"],
    ["necesse.cfg", integer("/SERVER/worldBorderSize"), -1, 100, "Size = -1, //", "Size = 100, //"],
    ["necesse.cfg", flag("/SERVER/pauseWhenEmpty"), true, false, "= true,", "= false,"],
    [
      "velocity.toml",
      string("/motd"),
      "<#09add3>A Velocity Server",
      'A "b" \\ c # d',
      '"<#09add3>A Velocity Server"',
      '"A \\"b\\" \\\\ c # d"',
    ],
    ["velocity.toml", integer("/show-max-players"), 500, 20, "players = 500", "players = 20"],
    ["velocity.toml", flag("/query/enabled"), false, true, "enabled = false", "enabled = true"],
    ["velocity.toml", string("/advanced/kick/message"), "Bye", "Later", "'Bye'", "'Later'"],
    // A whole number would have another type.
    ["velocity.toml", number("/advanced/ratio"), 1.5, 2, "ratio = 1.5", "ratio = 2.0"],
    ["velocity.toml", number("/advanced/login-ratelimit"), 3000, 2500, "= 3000", "= 2500"],
  ])("in %s, reads and patches only %o's value", (name, field, before, value, from, to) => {
    const id = FILES[name] as Id;
    for (const eol of ["\n", "\r\n"]) {
      const text = fixture(name).replace(/\n/g, eol);
      const [old, next] = [from, to].map((part) => part.replace("\n", eol)) as [string, string];
      expect(reads(id, text, [field])).toEqual([before]);
      const after = patch(id, text, field, value);
      expect(text.split(old)).toHaveLength(2);
      expect(after).toBe(text.replace(old, () => next));
      expect(reads(id, after as string, [field])).toEqual([value]);
    }
  });

  it("parses every fixture, and keeps what a value can't be placed in", () => {
    for (const name of readdirSync(new URL("./__fixtures__/assignments/", import.meta.url))) {
      const doc = adapter(FILES[name] as Id).parse(utf8(fixture(name)));
      expect("code" in doc && doc, name).toBe(false);
    }
    const kept: [string, string[]][] = [
      ["arma3.cfg", ["/Missions", "/Missions/First"]],
      ["server_config.sii", ["/server_config/spawn", "/server_config"]],
      ["pcars.cfg", ["/httpApiAccessLevels", "/sessionAttributes", "/blackList"]],
      ["jc2.lua", ["/Player/SpawnPosition", "/World/Gravity", "/World/Notes", "/World"]],
      ["necesse.cfg", ["/SERVER/password", "/SERVER/language", "/SERVER/MOTD"]],
      ["velocity.toml", ["/servers/try", "/advanced/started", "/query/map", "/advanced/kick"]],
    ];
    for (const [name, pointers] of kept) {
      const id = FILES[name] as Id;
      for (const pointer of pointers) {
        expect(reads(id, fixture(name), [string(pointer), integer(pointer)]), pointer).toEqual([
          "<invalid>",
          "<invalid>",
        ]);
        expect(patch(id, fixture(name), string(pointer), "x"), pointer).toEqual({
          code: "unsupported-content",
        });
      }
    }
  });
});

describe("what a file may hold", () => {
  it.each<[Id, string, number]>([
    ["armacfg", "a = 1;\nb = 2\nc = 3;\n", 2],
    ["armacfg", "a = 1;\nb = 2", 2],
    ["armacfg", 'a = 1;\nb = "x;\n', 2],
    ["armacfg", '#include "x.hpp"\n', 1],
    ["armacfg", "a = 1;\n#define b 2\n", 2],
    ["armacfg", "a = 1;\nclass B { c = 1; }\n", 3],
    ["armacfg", "a = 1;\nclass B {\n", 3],
    ["armacfg", "a = 1;\n};\n", 2],
    ["armacfg", "a = 1;\nb[] = 1;\n", 2],
    ["armacfg", "a = 1;\nb[] = {1;\n", 2],
    ["armacfg", "a = 1;\n/* b = 1;\n", 2],
    ["armacfg", "a = 1;\nb 1;\n", 2],
    ["armacfg", "a = 1;\ndelete B;\n", 2],
    ["sii", "a : 1\nb = 1\n", 2],
    ["sii", 'a : 1\nb : 1 2 "x"\n', 2],
    ["sii", 'a : "x" y\n', 1],
    ["sii", 'a : "x\n', 1],
    ["sii", "a : 1\nb :\n", 2],
    ["sii", "a : 1\nb : [1\n", 2],
    ["sii", "SiiNunit\n{\na: 1\n}\n", 4],
    ["sii", "SiiNunit\n{\nx : y {\n a: 1\n}\n", 6],
    ["sii", "SiiNunit\n{\nx : y {\n a: 1\n}\n}\nb: 1\n", 7],
    ["sii", "SiiNunit\n{\nx : y {\n z : w {\n}\n}\n}\n", 4],
    ["sii", "a : 1\n@include x\n", 2],
    // A quoted name ends surely only without an escape, and a unit's names have no quotes.
    ["sii", 'a : 1\n"b" 1\n', 2],
    ["sii", 'a : 1\n"b : 1\n', 2],
    ["sii", 'a : 1\n"b\nc" : 1\n', 2],
    ["sii", 'a : 1\n"b\\" : 1\n', 2],
    ["sii", 'a : 1\n"b\\n" : 1\n', 2],
    ["sii", 'a : 1\n"" : 1\n', 2],
    ["sii", 'a : 1\n"b"c : 1\n', 2],
    ["sii", 'a : 1\n"b"[0] : 1\n', 2],
    ["sii", 'a : 1\n"b"\n: 1\n', 2],
    ["sii", "a : 1\n'b' : 1\n", 2],
    ["sii", 'a : 1\n"b" :\n', 2],
    ["sii", 'a : 1\n"b" : "x" y\n', 2],
    ["sii", 'SiiNunit\n{\nx : y {\n "a": 1\n}\n}\n', 4],
    ["sii", 'SiiNunit\n{\n"x" : y {\n a: 1\n}\n}\n', 3],
    ["lua", "local x = 1\n", 1],
    ["lua", "A = { b = 1 }\nprint(1)\n", 2],
    ["lua", "A = { b = 1 }\nA.b = 2\n", 2],
    ["lua", "A = { b = 1 }\nreturn A\n", 2],
    // A call is only skipped when it surely ends: on its line, and with plain values in it.
    ...[
      "f(1",
      "f(1) + 2",
      "f(1) .. 'x'",
      "f(1).x",
      "f(1)(2)",
      "f(1)[1]",
      "f(1) // 2",
      "f(1) and 2",
      "-f(1)",
      "f(1 + 2)",
      "f(g(1))",
      "f({1})",
      "f(1,)",
      "f(,)",
      "f(1 2)",
      "f(--[[x]] 1)",
      "f(1 -- 2)",
      "f([[x]])",
      "f('x)",
      "f(function() end)",
      "f:g(1)",
      "f 'x'",
      "f{1}",
      "f.(1)",
      "f..g(1)",
      "1f(1)",
      "if(1)",
      "not(1)",
      "a.end(1)",
      "function(x) end",
    ].flatMap((call): [Id, string, number][] => [
      ["lua", `A = {\n b = ${call},\n c = 1,\n}\n`, 2],
      ["lua", `a = 1\nb = ${call}\n`, 2],
    ]),
    ["lua", "A = {\n b = f(1,\n 2),\n}\n", 2],
    ["lua", "A = {\n b = f('x\\\n'),\n}\n", 2],
    ["lua", "A = {\n b = f\n (1),\n}\n", 2],
    ["lua", "A = {\n b = f(1)\n + 2,\n}\n", 2],
    ["lua", "a = f(1)\n(2)\n", 2],
    ["lua", "a = f(1)\n.b = 2\n", 2],
    ["lua", "a = 1\nf(1)\n", 2],
    ["lua", "A = {\n b = 1 + 2,\n}\n", 2],
    ["lua", 'A = {\n b = "x" .. "y",\n}\n', 2],
    ["lua", "A = {\n b = function() end,\n}\n", 2],
    ["lua", "A = {\n b = 1\n c = 2\n}\n", 2],
    ["lua", "A = {\n b = 1,\n", 3],
    ["lua", 'A = {\n b = "x,\n}\n', 2],
    ["lua", "A = 1\n--[[ x\n", 2],
    ["lua", "A =\n", 1],
    ["lua", "A = {\n [f()] = 1,\n}\n", 2],
    ["lua", "for = 1\n", 1],
    // Lua divides there; only after a blank or a comma is it Necesse's comment.
    ["lua", "a = 1\nb = 5//2\n", 2],
    ["lua", "A = {\n b = 5//2,\n}\n", 2],
    ["lua", "A = {\n b = c//2,\n}\n", 2],
    ["toml", "a = 1\nb\n", 2],
    ["toml", "a = 1\nb = \n", 2],
    ["toml", "a = 1\nb = 1 c = 2\n", 2],
    ["toml", 'a = 1\nb = "x\n', 2],
    ["toml", 'a = 1\nb = "x" y\n', 2],
    ["toml", "a = 1\nb = [1, 2\n", 2],
    ["toml", "a = 1\n[b\n", 2],
    ["toml", "a = 1\n[b] c = 1\n", 2],
    ["toml", "a = 1\n[a]\n", 2],
    ["toml", "a = 1\na.b = 1\n", 2],
    ["toml", 'a = 1\nb = """x\n', 2],
  ])("refuses, in %s, %j at line %i", (id, text, line) => {
    expect(adapter(id).parse(utf8(text))).toEqual({ code: "unsupported-content", line });
  });

  it.each<[Id, string]>([
    ["armacfg", "class a { ".repeat(100000)],
    ["armacfg", `a[] = ${"{".repeat(100000)}`],
    ["sii", `a : ${"[".repeat(100000)}`],
    ["lua", `a = ${"{".repeat(100000)}`],
    ["toml", `a = ${"[".repeat(100000)}`],
    ["toml", `[${"a.".repeat(100000)}a]`],
  ])("refuses, in %s, nesting deeper than any file has", (id, text) => {
    expect(adapter(id).parse(utf8(text))).toMatchObject({ code: "unsupported-content" });
  });
});

describe("a repeated name is ambiguous", () => {
  it.each<[Id, string, string]>([
    ["armacfg", "a = 1;\nA = 2;\n", "/a"],
    ["armacfg", "class M { a = 1; };\nclass m { a = 2; };\n", "/M/a"],
    ["sii", "a : 1\na : 2\n", "/a"],
    ["sii", "SiiNunit {\nx : a {\n b: 1\n}\nx : b {\n b: 1\n}\n}\n", "/x/b"],
    ["lua", 'A = { b = 1, ["b"] = 2 }\n', "/A/b"],
    ["lua", "A = { b = 1 }\nA = { b = 2 }\n", "/A/b"],
    ["toml", "a = 1\n'a' = 2\n", "/a"],
    ["toml", "[a]\nb = 1\n[c]\n[a]\nd = 1\n", "/a/b"],
    ["toml", "[a]\nb.c = 1\n[a.b]\nc = 1\n", "/a/b/c"],
  ])("in %s: %j", (id, text, pointer) => {
    expect(reads(id, text, [integer(pointer)])).toEqual(["<ambiguous>"]);
    expect(patch(id, text, integer(pointer), 3)).toEqual({ code: "ambiguous" });
  });
});

describe("a value the format can't place", () => {
  it.each<[Id, string]>([
    ["armacfg", "a = 1 + 2;\n"],
    ["armacfg", "a = SOME_NAME;\n"],
    ["armacfg", 'a = "x" \\n "y";\n'],
    ["armacfg", 'a = "x\ny";\n'],
    ["armacfg", "a = ;\n"],
    ["sii", "a : (1, 2)\n"],
    ["sii", "a : &3f800000\n"],
    ["sii", "a : 5#x\n"],
    ["lua", "a = [[x]]\n"],
    ["lua", "a = 0x1F\n"],
    ["lua", "a = 1e3\n"],
    ["lua", "a = nil\n"],
    ["lua", "a = other\n"],
    ["lua", "a = Vector3( -6550, 209, -3290 )\n"],
    ["lua", "a = Vector3 (1.5,x.y,nil,true) -- (\nb = 1\n"],
    ["lua", "a = lib.make('it\\'s ) }', \"x, y\");\n"],
    ["lua", "a = f()"],
    ["toml", "a = 0x1F\n"],
    ["toml", "a = 1_000\n"],
    ["toml", "a = +5\n"],
    ["toml", "a = inf\n"],
    ["toml", "a = 2026-01-02\n"],
    ["toml", "a = { b = 1 }\n"],
    ["toml", "a = [[1], [2]]\n"],
    ["toml", 'a = """x"""\n'],
    ["toml", "a = '''\nb = 1\n'''''\n"],
    ["toml", "[[a]]\nb = 1\n[[a]]\nb = 2\n[a.c]\nd = 1\n"],
  ])("in %s stays whole: %j", (id, text) => {
    const fields = [string("/a"), integer("/a"), flag("/a")];
    expect(reads(id, text, fields)).toEqual(Array(3).fill("<invalid>"));
    for (const [field, value] of [
      [string("/a"), "x"],
      [integer("/a"), 1],
    ] as const) {
      expect(patch(id, text, field, value)).toEqual({ code: "unsupported-content" });
    }
  });

  it("reads and patches what is around a call", () => {
    const text = "A = {\n p = V( 1, 2 ), n = 1,\n q = V(3)\n}\nb = V(4)\nc = 2\n";
    expect(reads("lua", text, ["/A/p", "/A/q", "/b"].map(string))).toEqual(
      Array(3).fill("<invalid>"),
    );
    expect(patch("lua", text, integer("/A/n"), 7)).toBe(text.replace("n = 1", "n = 7"));
    expect(patch("lua", text, integer("/c"), 7)).toBe(text.replace("c = 2", "c = 7"));
    expect(patch("lua", text, integer("/A/p/x"), 7)).toEqual({ code: "unsupported-content" });
  });

  it("reads a quoted name as the same setting without its quotes", () => {
    const text = '"//" : "a note"\n"//" : "another"\n"name" : "x" // y\nport: 1\n';
    expect(reads("sii", text, [string("/name"), integer("/port")])).toEqual(["x", 1]);
    expect(patch("sii", text, string("/name"), "z")).toBe(text.replace('"x"', '"z"'));
    // Which of two the game reads isn't known, whatever their quotes.
    const twice = `${text}name : "w"\n`;
    expect(reads("sii", twice, [string("/name")])).toEqual(["<ambiguous>"]);
    expect(patch("sii", twice, string("/name"), "z")).toEqual({ code: "ambiguous" });
  });

  it("reads only the escapes whose meaning is sure", () => {
    expect(reads("sii", 'a : "x\\x41"\n', [string("/a")])).toEqual(["<invalid>"]);
    expect(reads("lua", 'a = "\\65\\n\\\'"\n', [string("/a")])).toEqual(["A\n'"]);
    expect(reads("lua", 'a = "\\195\\169"\n', [string("/a")])).toEqual(["<invalid>"]);
    expect(reads("toml", 'a = "\\u00e9\\U0001F600"\n', [string("/a")])).toEqual([
      "\u00e9\u{1f600}",
    ]);
    expect(reads("toml", 'a = "\\q"\n', [string("/a")])).toEqual(["<invalid>"]);
    expect(reads("toml", "a = 'C:\\x'\n", [string("/a")])).toEqual(["C:\\x"]);
  });

  it("never changes a value's type", () => {
    for (const [id, text] of [
      ["armacfg", 'a = "5";\nb = 5;\n'],
      ["sii", 'a : "5"\nb : 5\n'],
      ["lua", 'a = "5"\nb = 5\n'],
      ["toml", 'a = "5"\nb = 5\n'],
    ] as const) {
      expect(reads(id, text, [integer("/a"), string("/b")]), id).toEqual([
        "<invalid>",
        "<invalid>",
      ]);
      expect(patch(id, text, integer("/a"), 6), id).toEqual({ code: "unsupported-content" });
      expect(patch(id, text, string("/b"), "6"), id).toEqual({ code: "unsupported-content" });
      expect(patch(id, text, number("/b"), 1e-7), id).toEqual({ code: "invalid-value" });
    }
  });
});

describe("a missing setting", () => {
  it.each<[Id, string, string, string]>([
    ["armacfg", "b = 1; // x\n", "/a", "b = 1; // x\na = 5;\n"],
    ["armacfg", "b = 1;", "/a", "b = 1;\na = 5;"],
    ["armacfg", "class M {\n\tb = 1;\n};\n", "/M/a", "class M {\n\tb = 1;\n\ta = 5;\n};\n"],
    ["sii", "b : 1\r\n", "/a", "b : 1\r\na: 5\r\n"],
    [
      "sii",
      "SiiNunit\n{\nx : y {\n b: 1\n}\n}\n",
      "/x/a",
      "SiiNunit\n{\nx : y {\n b: 1\n a: 5\n}\n}\n",
    ],
    [
      "lua",
      "M = {\n  b = 1, -- x\n  c = 2\n}\n",
      "/M/a",
      "M = {\n  b = 1, -- x\n  a = 5,\n  c = 2\n}\n",
    ],
    ["lua", "b = 1\n", "/a", "b = 1\na = 5\n"],
    ["toml", "b = 1\n\n[t]\nc = 1\n", "/a", "b = 1\na = 5\n\n[t]\nc = 1\n"],
    ["toml", "b = 1\n\n[t]\nc = 1\nd.e = 1\n", "/t/a", "b = 1\n\n[t]\nc = 1\na = 5\nd.e = 1\n"],
    ["toml", "b = 1\n", "/x.y", 'b = 1\n"x.y" = 5\n'],
  ])("goes, in %s, after one of its block: %j", (id, text, pointer, after) => {
    expect(reads(id, text, [integer(pointer)])).toEqual(["<missing>"]);
    expect(patch(id, text, integer(pointer), 5)).toBe(after);
  });

  it.each<[Id, string, string]>([
    ["armacfg", "", "/a"],
    ["armacfg", "class M { b = 1; };\n", "/M/a"],
    ["armacfg", "class M {\n b = 1;\n};\n", "/N/a"],
    ["armacfg", "b = 1; c = 2;\n", "/a"],
    ["armacfg", "b = 1; /* x\n */ c = 2;\n", "/a"],
    ["lua", "M = { b = 1 }\n", "/M/a"],
    ["lua", "M = {\n b = 1\n}\n", "/M/a"],
    ["lua", "b = 1 --[[ x\n]]\n", "/a"],
    ["lua", "b = 1\n", "/x y"],
    ["toml", "[t]\nd.e = 1\n", "/t/a"],
    ["toml", "b = 1\n", "/t/a"],
  ])("has no sure place, in %s, in %j", (id, text, pointer) => {
    expect(reads(id, text, [integer(pointer)])).toEqual(["<missing>"]);
    expect(patch(id, text, integer(pointer), 5)).toEqual({ code: "unsupported-content" });
  });
});

describe("breaking out of a value", () => {
  const FILE: Record<Id, readonly string[]> = {
    armacfg: ['a = "x";\nb = 1;\n', "b = 1;\n", 'class M { a = "x"; };\nb = 1;\n'],
    sii: [
      'a : "x"\nb : 1\n',
      "a : x\nb : 1\n",
      "b : 1\n",
      "SiiNunit {\nu : i {\n a: x\n b: 1\n}\n}\n",
    ],
    lua: ['a = "x"\nb = 1\n', "a = 'x'\nb = 1\n", "b = 1\n", 'M = {\n a = "x",\n b = 1,\n}\n'],
    toml: ['a = "x"\nb = 1\n', "a = 'x'\nb = 1\n", "b = 1\n", '[M]\na = "x"\nb = 1\n'],
  };
  const ATTACKS = [
    ...[
      'x"; b = 2; c = "',
      'x"',
      '"',
      '""',
      "'",
      "x' b = 2 '",
      "x\\",
      '\\"',
      "\\'",
      "\\n",
      "\\u0022",
    ],
    ...[
      "x; b = 2",
      "x, b = 2",
      "}",
      "};",
      "]]",
      "//",
      "x // y",
      "/*",
      "*/",
      "--",
      "--[[",
      "#",
      "x # y",
    ],
    ...["$" + "{x}", "%s", "$x", "", " x ", "@include", "[[x]]", "'''", '"""', "\u00e9", "x\u00a0"],
  ];
  it.each(
    (Object.keys(FILE) as Id[]).flatMap((id) => ATTACKS.map((value) => [id, value] as const)),
  )("in %s, %j is written as its text or refused", (id, value) => {
    for (const text of FILE[id]) {
      const block = text.startsWith("SiiNunit") ? "/u" : /M/.test(text) ? "/M" : "";
      const pointer = `${block}/a`;
      const after = patch(id, text, string(pointer), value);
      if (typeof after !== "string") {
        expect(after).toEqual({ code: "invalid-value" });
        expect(["armacfg", "sii"], value).toContain(id);
        expect(value).toMatch(/["\\]|\/\/|\/\*/);
        continue;
      }
      const other = id === "armacfg" && block ? "/b" : `${block}/b`;
      expect(reads(id, after, [string(pointer), integer(other)]), text).toEqual([value, 1]);
      // Nothing but the value changed, or one line was added.
      const [head] = text.split(/(?:"x"|'x'|\bx\b)/);
      if (text.includes("x")) expect(after.startsWith(head as string)).toBe(true);
      else expect(after.startsWith(text)).toBe(true);
    }
  });

  it.each(["x\ny", "x\ry", "x\ty", "\u0000", "x\u0085y", "x\u2028y", "\ud800"])(
    "refuses %j in all of them",
    (value) => {
      for (const id of Object.keys(FILE) as Id[]) {
        for (const text of FILE[id].slice(0, 2)) {
          expect(patch(id, text, string("/a"), value)).toEqual({ code: "invalid-value" });
        }
      }
    },
  );

  it("refuses a boolean's spelling that breaks out", () => {
    for (const [id, text] of [
      ["armacfg", "a = 0;\n"],
      ["sii", "a : 0\n"],
    ] as const) {
      const field = flag("/a", ["1; b = 2", "0"]);
      expect(patch(id, text, field, true)).toEqual({ code: "invalid-value" });
    }
  });
});

it("scans many settings on one long line quickly", () => {
  const long = `1.${"1".repeat(40)}`;
  for (const [id, head, unit, tail] of [
    ["armacfg", "", `a=${long};`, ""],
    ["armacfg", "", "a=1;", ""],
    ["lua", "a={", `b=${long},`, "}"],
    ["lua", "a={", "b=1,", "}"],
    ["armacfg", " ".repeat(500_000), "a=1;", " ".repeat(400_000)],
  ] as const) {
    const count = Math.min(7_900, Math.floor(1_000_000 / unit.length));
    const start = performance.now();
    const doc = adapter(id).parse(utf8(`${head}${unit.repeat(count)}${tail}`));
    expect("code" in doc, unit).toBe(false);
    expect(performance.now() - start, unit).toBeLessThan(1500);
  }
}, 60_000);

it("scans a megabyte of anything quickly", () => {
  const units = [
    "a = 1;\n",
    "a : 1\n",
    "a = 1\n",
    "x",
    " ",
    "\n",
    '"',
    "'",
    "{",
    "[",
    "(",
    "a.",
    "//",
  ];
  for (const id of Object.keys(ADAPTERS) as Id[]) {
    for (const unit of [
      ...units,
      "/*",
      "--",
      "--[[",
      "\\",
      "a = {",
      "{ a = 1 },",
      "a, ",
      "#",
      "a ",
      "a=1;",
      "a=1,",
    ]) {
      for (const head of ["", "a = ", "a = {", "a : ", 'a = "', "a = [", "[a]\n"]) {
        const text = head + unit.repeat(Math.floor(1048000 / unit.length));
        const start = performance.now();
        const doc = adapter(id).parse(utf8(text));
        if (!("code" in doc)) adapter(id).read(doc, [integer("/a"), integer("/zz")]);
        expect(performance.now() - start, `${id} ${JSON.stringify([head, unit])}`).toBeLessThan(
          3000,
        );
      }
    }
  }
}, 120_000);
