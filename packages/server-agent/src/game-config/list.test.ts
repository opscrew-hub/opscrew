import { readdirSync, readFileSync } from "node:fs";
import { expandFakeSecrets } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import type { FieldValue, GameConfigField, GameConfigFormat } from "./adapter";
import { ADAPTERS } from "./edit";
import { type ListedValue, listGameConfig, TEXT_FORMATS } from "./list";
import type { ValueChecks } from "./values";

const NO_CHECKS: ValueChecks = { knownSecrets: [], redact: (text) => text };

function listed(format: GameConfigFormat, text: string, checks = NO_CHECKS): ListedValue[] {
  const adapter = ADAPTERS[format];
  const doc = adapter.parse(new TextEncoder().encode(text));
  if ("code" in doc) throw new Error(`${doc.code} at line ${doc.line}`);
  return listGameConfig(adapter, doc, checks);
}

/** Per pointer: its type, with the spellings of a boolean written as text, or why it isn't listed. */
function types(values: readonly ListedValue[]): Record<string, string> {
  return Object.fromEntries(
    values.map((value) => {
      if (value.state !== "listed") return [value.pointer, value.state];
      const { field, writable } = value;
      const text = field.type === "boolean" && field.text ? ` ${field.text.join("/")}` : "";
      return [value.pointer, `${field.type}${text}${writable ? "" : ", fixed"}`];
    }),
  );
}

describe("a name without a value", () => {
  it.each(["ini", "properties", "keyvalue"] as const)(
    "is found in %s by its padding or alone",
    (format) => {
      const unset = (text: string) =>
        listed(format, text).flatMap((one) =>
          one.state === "listed" && one.unset ? [one.pointer] : [],
        );
      expect(unset("a=\nb==\nc= \n")).toEqual(["/a", "/b", "/c"]);
      expect(unset("a=\nb==\nc=1\nd=x=\n")).toEqual(["/b"]);
      expect(listed(format, "a=\n")).toMatchObject([{ field: { type: "string" }, writable: true }]);
    },
  );

  it("isn't one that holds an empty text", () => {
    expect(listed("cvars", 'motd ""\n')).not.toMatchObject([{ unset: true }]);
    expect(listed("json", '{"motd": ""}')).not.toMatchObject([{ unset: true }]);
  });
});

describe("a text in a number's place", () => {
  it.each<[GameConfigFormat, string, string, string | undefined]>([
    ["ini", "/S/z", "[S]\nz=1234\n", "[S]\nz=word\n"],
    ["properties", "/z", "z=1234\n", "z=word\n"],
    ["keyvalue", "/z", "z=1234\n", "z=word\n"],
    ["cvars", "/z", "z 1234\n", "z word\n"],
    ["xml", "/s/@z", '<s z="1234"/>', '<s z="word"/>'],
    ["unturned", "/z", "z 1234\n", "z word\n"],
    ["miniyaml", "/z", "z: 1234\n", "z: word\n"],
    // Here it would become another type, or the adapter refuses it.
    ["json", "/z", '{"z":1234}', '{"z":"word"}'],
    ["yaml", "/z", "z: 1234\n", "z: word\n"],
    ["armacfg", "/z", "z = 1234;\n", undefined],
    ["sii", "/z", "z: 1234\n", undefined],
    ["toml", "/z", "z = 1234\n", undefined],
    ["lua", "/z", "z = 1234\n", undefined],
  ])(
    "is what an agent reads and writes in a text format only: %s",
    (format, pointer, text, out) => {
      const adapter = ADAPTERS[format];
      const doc = adapter.parse(new TextEncoder().encode(text));
      if ("code" in doc) throw new Error(doc.code);
      const field: GameConfigField = {
        pointer,
        access: "read-write",
        type: "string",
        maxLength: 9,
      };
      expect(adapter.read(doc, [field])[0]?.state).toBe(
        TEXT_FORMATS.has(format) ? "set" : "invalid",
      );
      const after = adapter.patch(doc, new Map([[pointer, "word"]]), [field]);
      expect("code" in after ? undefined : new TextDecoder().decode(after)).toBe(out);
    },
  );
});

describe("listGameConfig", () => {
  it.each<[GameConfigFormat, string, Record<string, string>]>([
    [
      "unturned",
      "Version 1\nServer\n{\n\tPvP true\n\tRate 1.5\n\tName A server\n\tHint\n\tLinks\n\t[\n\t]\n\ta 1\n\tA 2\n}\nTop 1\n{\nb x\n}\n",
      {
        "/Version": "integer",
        "/Server/PvP": "boolean true/false",
        "/Server/Rate": "number",
        "/Server/Name": "string",
        "/Server/Hint": "string",
        "/Server/Links": "unplaced",
        "/Server/a": "unplaced",
        "/Top/b": "string",
      },
    ],
    [
      "miniyaml",
      "Server:\n\tPvP: True\n\tPort: 1234 # x\n\tMotd:\n\ta: 1\n\ta: 2\nTop: x\n\tb: 1.5\n",
      {
        "/Server/PvP": "boolean True/False",
        "/Server/Port": "integer",
        "/Server/Motd": "string",
        "/Server/a": "unplaced",
        "/Top": "string",
        "/Top/b": "number",
      },
    ],
    [
      "json",
      `{"name": "x", "slots": 8, "rate": 1.5, "big": 9007199254740993, "on": true, "none": null,
        "game": {"mods": [1], "1": {"a/b": "", "empty": {}}}, "twice": 1, "twice": 2}`,
      {
        "/name": "string",
        "/slots": "integer",
        "/rate": "number",
        "/big": "unplaced",
        "/on": "boolean",
        "/none": "unplaced",
        "/game/mods": "unplaced",
        "/game/1/a~1b": "string",
        "/twice": "unplaced",
      },
    ],
    [
      "ini",
      [
        "global=1",
        "[/Script/Game.Mode]",
        'Name="A server"',
        "Slots=16",
        "Rate=1.500000",
        "Id=76561198000000000",
        "Code=007",
        "bPvp=True",
        "Voice=off",
        "Empty=",
        "Twice=1",
        "twice=2",
        'Packed=(Mode=Hard,Count=3,Name="x",List=(1,2),Rate=0.5)',
        "Joined=a\\",
        "After=1",
      ].join("\n"),
      {
        "/global": "integer",
        "/~1Script~1Game.Mode/Name": "string",
        "/~1Script~1Game.Mode/Slots": "integer",
        "/~1Script~1Game.Mode/Rate": "number",
        "/~1Script~1Game.Mode/Id": "string",
        "/~1Script~1Game.Mode/Code": "string",
        "/~1Script~1Game.Mode/bPvp": "boolean True/False",
        "/~1Script~1Game.Mode/Voice": "boolean on/off",
        "/~1Script~1Game.Mode/Empty": "string",
        "/~1Script~1Game.Mode/Twice": "unplaced",
        "/~1Script~1Game.Mode/Packed/Mode": "string",
        "/~1Script~1Game.Mode/Packed/Count": "integer",
        "/~1Script~1Game.Mode/Packed/Name": "string",
        "/~1Script~1Game.Mode/Packed/List": "unplaced",
        "/~1Script~1Game.Mode/Packed/Rate": "number",
        "/~1Script~1Game.Mode/Joined": "unplaced",
        "/~1Script~1Game.Mode/After": "unplaced",
      },
    ],
    [
      "properties",
      "motd=Hi\nmax-players: 20\npvp true\nlong=a\\\n  b\ntwice=1\ntwice=2\n",
      {
        "/motd": "string",
        "/max-players": "integer",
        "/pvp": "boolean true/false",
        "/long": "string, fixed",
        "/twice": "unplaced",
      },
    ],
    [
      "keyvalue",
      "// note\nmotd = Hi\nslots = 4\nurl = a // b\n",
      { "/motd": "string", "/slots": "integer", "/url": "unplaced" },
    ],
    [
      "cvars",
      [
        'hostname "A server"',
        "sv_MaxRate 0 // note",
        "sets Tag one",
        "seta sv_fps 30",
        "a 1; b 2",
        "sv_unsure a // b c // d",
        'sv_loose "x" y',
        "twice 1",
        "TWICE 2",
        "exec other.cfg",
        "say hello",
      ].join("\n"),
      {
        "/hostname": "string",
        "/sv_MaxRate": "integer",
        "/Tag": "string",
        "/sv_fps": "integer",
        "": "unplaced",
        "/sv_unsure": "string",
        "/sv_loose": "unplaced",
        "/twice": "unplaced",
      },
    ],
    [
      "xml",
      `<Server name="A server" port="1">
        <property name="Slots" value="8"/><property name="Mode" value="x"/>
        <Limits max="4"><Rate>1.5</Rate><Open>true</Open></Limits>
        <Only name="Slots" value="1"/><Title name="A name" color="red" size="1"/>
        <Level kind="a">5</Level>
        <mod>1</mod><mod>2</mod><Empty/><Raw><![CDATA[x]]></Raw>
      </Server>`,
      {
        "/Server/@name": "string",
        "/Server/@port": "integer",
        "/Server/property[@name=Slots]/@value": "integer",
        "/Server/property[@name=Mode]/@value": "string",
        "/Server/Limits/@max": "integer",
        "/Server/Limits/Rate": "number",
        "/Server/Limits/Open": "boolean true/false",
        "/Server/Only[@name=Slots]/@value": "integer",
        "/Server/Title/@name": "string",
        "/Server/Title/@color": "string",
        "/Server/Title/@size": "integer",
        "/Server/Level": "integer",
        "/Server/Level/@kind": "unplaced",
        "/Server/mod": "unplaced",
        "/Server/Empty": "string",
        "/Server/Raw": "unplaced",
      },
    ],
    [
      "yaml",
      'a: 1\nb:\n  c: yes\n  d: "true"\n  e: 1.5\n  f: [1]\n  g:\n    - 1\nh: x\ni:\nj: True\n',
      {
        "/a": "integer",
        "/b/c": "boolean yes/no",
        "/b/d": "string",
        "/b/e": "number",
        "/b/f": "unplaced",
        "/b/g": "unplaced",
        "/h": "string",
        "/i": "unplaced",
        "/j": "boolean True/False",
      },
    ],
    [
      "armacfg",
      'hostname = "x";\nmaxPlayers = 8;\nmotd[] = {"a"};\nclass Missions { class First { hard = true; }; };\n',
      {
        "/hostname": "string",
        "/maxPlayers": "integer",
        "/motd[]": "unplaced",
        "/Missions/First/hard": "boolean true/false",
      },
    ],
    [
      "sii",
      'SiiNunit {\nserver : a.b {\n name: "x"\n slots: 8\n mode: hard\n list[0]: 1\n}\n}\n',
      {
        "/server/name": "string",
        "/server/slots": "integer",
        "/server/mode": "string",
        "/server/list[]": "unplaced",
      },
    ],
    [
      "toml",
      'motd = "x"\nslots = 8\nrate = 1.0\nwhen = 2020-01-01\n[a.b]\nopen = false\nlist = [1]\n[[c]]\nd = 1\n',
      {
        "/motd": "string",
        "/slots": "integer",
        "/rate": "number",
        "/when": "unplaced",
        "/a/b/open": "boolean",
        "/a/b/list": "unplaced",
        "/c": "unplaced",
      },
    ],
    [
      "lua",
      'Server = { Name = "x", Slots = 8, Open = true, Admins = { "a", "b" }, At = Vector3(1, 2) }\n',
      {
        "/Server/Name": "string",
        "/Server/Slots": "integer",
        "/Server/Open": "boolean",
        "/Server/Admins": "unplaced",
        "/Server/At": "unplaced",
      },
    ],
  ])("lists every value of a %s file with its type", (format, text, expected) => {
    expect(types(listed(format, text))).toEqual(expected);
  });

  it("hides what a read would hold back: secrets in a value, and secrets the file names", () => {
    const checks = { knownSecrets: [], redact: (text: string) => text.replace(/zq\d+/, "") };
    expect(types(listed("ini", "[S]\nA=x;password=1\nB=zq1234\nC=ok\n", checks))).toEqual({
      "/S/A": "hidden",
      "/S/B": "hidden",
      "/S/C": "string",
    });
    const xml = '<s><p name="AdminPassword" value="a"/><p name="Slots" value="1"/></s>';
    expect(types(listed("xml", xml))).toEqual({
      "/s/p[@name=AdminPassword]/@value": "hidden",
      "/s/p[@name=Slots]/@value": "integer",
    });
  });

  it("leaves out a value longer than a grant allows, or with a line break in it", () => {
    const text = JSON.stringify({ long: "a".repeat(257), lines: "a\nb", fits: "a".repeat(256) });
    expect(types(listed("json", text))).toEqual({
      "/long": "unplaced",
      "/lines": "unplaced",
      "/fits": "string",
    });
  });
});

/** Every fixture an adapter reads, with the formats that read it. */
const FIXTURES = readdirSync(new URL("./__fixtures__/", import.meta.url), { recursive: true })
  .map((name) => String(name).replaceAll("\\", "/"))
  .filter((name) => /^[^/]+\/[^/]+$/.test(name))
  .flatMap((name) => {
    const text = expandFakeSecrets(
      readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8"),
    );
    const formats = (Object.keys(ADAPTERS) as GameConfigFormat[]).filter(
      (format) => !("code" in ADAPTERS[format].parse(new TextEncoder().encode(text))),
    );
    return formats.map((format) => [name, format, text] as const);
  });

const OTHER: Record<GameConfigField["type"], (value: FieldValue) => FieldValue> = {
  string: () => "Other",
  integer: (value) => (value === 7 ? 8 : 7),
  number: (value) => (value === 0.5 ? 0.25 : 0.5),
  boolean: (value) => !value,
};

describe("the list and the adapters", () => {
  it("cover every folder of fixtures", () => {
    expect(FIXTURES.length).toBeGreaterThan(30);
    expect(new Set(FIXTURES.map(([, format]) => format)).size).toBe(Object.keys(ADAPTERS).length);
  });

  it.each(FIXTURES)("agree on every value of %s as %s", (_name, format, text) => {
    const adapter = ADAPTERS[format];
    const doc = adapter.parse(new TextEncoder().encode(text));
    if ("code" in doc) throw new Error(doc.code);
    const values = listGameConfig(adapter, doc, NO_CHECKS);
    const pointers = values.map((value) => value.pointer).filter((pointer) => pointer !== "");
    expect(new Set(pointers).size).toBe(pointers.length);
    for (const value of values) {
      if (value.state !== "listed") continue;
      const field = { ...value.field, access: "read-write" as const };
      const [read] = adapter.read(doc, [field]);
      // A name without a value is listed as text.
      const unset = read?.state === "missing" && field.type === "string";
      if (read?.state !== "set" && !unset) {
        throw new Error(`${value.pointer} reads as ${read?.state}`);
      }
      if (!value.writable) continue;
      const next = read?.state === "set" ? OTHER[field.type](read.value) : "Other";
      const out = adapter.patch(doc, new Map([[value.pointer, next]]), [field]);
      if ("code" in out) throw new Error(`${value.pointer}: ${out.code}`);
    }
  });
});
