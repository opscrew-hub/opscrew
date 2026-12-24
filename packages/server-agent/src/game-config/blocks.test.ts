import { readFileSync } from "node:fs";
import { expandFakeSecrets } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import type { FieldValue, GameConfigAdapter, GameConfigField } from "./adapter";
import { miniyamlAdapter, unturnedAdapter } from "./blocks";

const ADAPTERS = { unturned: unturnedAdapter, miniyaml: miniyamlAdapter } as const;
type Id = keyof typeof ADAPTERS;
const adapter = (id: Id) => ADAPTERS[id] as unknown as GameConfigAdapter;

const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
const utf8 = (text: string) => new TextEncoder().encode(text);
const fixture = (name: string): string =>
  expandFakeSecrets(
    readFileSync(new URL(`./__fixtures__/blocks/${name}`, import.meta.url), "utf8"),
  );

const rw = { access: "read-write" } as const;
const string = (pointer: string): GameConfigField => ({
  pointer,
  ...rw,
  type: "string",
  maxLength: 256,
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
const fieldOf = (pointer: string, value: FieldValue): GameConfigField =>
  typeof value === "string"
    ? string(pointer)
    : typeof value === "number"
      ? number(pointer)
      : flag(pointer);

function parsed(id: Id, text: string) {
  const doc = adapter(id).parse(utf8(text));
  if ("code" in doc) throw new Error(`refused: ${doc.code} at ${doc.line}`);
  return doc;
}

/** What a pointer reads as a string: its value, or its state. */
function read(id: Id, text: string, pointer: string, field = string(pointer)) {
  const [found] = adapter(id).read(parsed(id, text), [field]);
  return found?.state === "set" ? found.value : { state: found?.state };
}

/** The file after a patch, or the refusal's code. */
function patch(id: Id, text: string, set: Record<string, FieldValue>, fields?: GameConfigField[]) {
  const out = adapter(id).patch(
    parsed(id, text),
    new Map(Object.entries(set)),
    fields ?? Object.entries(set).map(([pointer, value]) => fieldOf(pointer, value)),
  );
  return "code" in out ? out.code : decode(out);
}

const refusal = (id: Id, text: string) => {
  const doc = adapter(id).parse(utf8(text));
  return "code" in doc ? doc : "read";
};
const missing = { state: "missing" };
const invalid = { state: "invalid" };
const ambiguous = { state: "ambiguous" };

describe("unturned", () => {
  const text = fixture("unturned.txt");

  it("reads the settings of the game's file", () => {
    const fields = [
      number("/Version"),
      string("/Browser/Icon"),
      string("/Browser/Desc_Hint"),
      flag("/Server/VAC_Secure"),
      number("/Server/Timeout_Queue_Seconds"),
      flag("/Gameplay/Crosshair"),
    ];
    expect(adapter("unturned").read(parsed("unturned", text), fields)).toMatchObject([
      { value: 1 },
      { value: "https://example.com/icon.png" },
      { value: "OpsCrew fixture server" },
      { value: true },
      { value: 15.5 },
      { value: true },
    ]);
    expect(read("unturned", text, "/Browser/Desc_Full")).toBe("First line\nSecond line");
    expect(read("unturned", text, "/Browser/Desc_Server_List")).toEqual(missing);
    expect(read("unturned", text, "/Browser/Links")).toEqual(invalid);
    expect(read("unturned", text, "/Browser/Links/Url")).toEqual(invalid);
    expect(read("unturned", text, "/Browser")).toEqual(invalid);
    expect(read("unturned", text, "/Nothing/Here")).toEqual(missing);
  });

  it("changes only the values of a patch, and gives a name without a value its value", () => {
    const set = {
      "/Browser/Desc_Hint": "Friday night",
      "/Browser/Desc_Server_List": "Open to all",
      "/Server/Use_FakeIP": true,
      "/Server/Max_Ping_Milliseconds": 300,
      "/Gameplay/Crosshair": false,
    };
    const expected = text
      .replace("Desc_Hint OpsCrew fixture server", "Desc_Hint Friday night")
      .replace("Desc_Server_List\n", "Desc_Server_List Open to all\n")
      .replace("Use_FakeIP\n", "Use_FakeIP true\n")
      .replace("Milliseconds 750", "Milliseconds 300")
      .replace('Crosshair "true" //', 'Crosshair "false" //');
    expect(patch("unturned", text, set)).toBe(expected);
    const windows = `\ufeff${text.replaceAll("\n", "\r\n")}`;
    expect(patch("unturned", windows, set)).toBe(`\ufeff${expected.replaceAll("\n", "\r\n")}`);
  });

  it("adds a missing name after the last plain setting of its block", () => {
    expect(patch("unturned", text, { "/Zombies/Full_Moon": "x" })).toBe(
      text.replace("\tRespawn_Day_Time\n", "\tRespawn_Day_Time\n\tFull_Moon x\n"),
    );
    expect(patch("unturned", "A\n{\n}\n", { "/A/b": 1 })).toBe("A\n{\n\tb 1\n}\n");
    expect(patch("unturned", "A\n{\n\tB\n\t{\n\t}\n}", { "/A/c": 1, "/d": 2 })).toBe(
      "A\n{\n\tc 1\n\tB\n\t{\n\t}\n}\nd 2",
    );
    expect(patch("unturned", "", { "/a": 1 })).toBe("a 1\n");
    expect(patch("unturned", "a 1", { "/two words": 1 })).toBe('a 1\n"two words" 1');
    // The game's own block is never made.
    expect(patch("unturned", text, { "/Nothing/Here": 1 })).toBe("unsupported-content");
    expect(patch("unturned", text, { "/Version/Here": 1 })).toBe("unsupported-content");
  });

  it("puts a value after the blanks a name already has", () => {
    expect(patch("unturned", "a  \nb\n", { "/a": 1, "/b": 2 })).toBe("a  1\nb 2\n");
  });

  it("reads comments and escapes as the game does", () => {
    expect(read("unturned", "a x // y\n", "/a")).toBe("x // y");
    expect(read("unturned", "a // y\n", "/a")).toBe("// y");
    expect(read("unturned", 'a "x" // y\n', "/a")).toBe("x");
    expect(read("unturned", "a x  \n", "/a")).toBe("x  ");
    expect(read("unturned", "/ a x\n// a y\na z\n", "/a")).toBe("z");
    expect(read("unturned", "a one\\ttwo\\\\n\n", "/a")).toBe("one\ttwo\\n");
    expect(read("unturned", 'a C:\\Games\\"x"\n', "/a")).toBe('C:\\Games\\"x"');
    expect(read("unturned", 'a "say \\"x\\" \\\\ \\q"\n', "/a")).toBe('say "x" \\ \\q');
    expect(read("unturned", 'a ""\n', "/a")).toBe("");
    expect(read("unturned", '"two words" x,\n"b",1\n', "/two words")).toBe("x,");
    expect(read("unturned", '"b",1\n', "/b", number("/b"))).toBe(1);
    expect(read("unturned", 'a "x\ny" // z\nb 1\n', "/a")).toEqual(invalid);
  });

  it("finds names in any letter case, and refuses to choose between two", () => {
    expect(read("unturned", "Browser\n{\nIcon x\n}\n", "/browser/ICON")).toBe("x");
    for (const twice of ["a 1\nA 2\n", "a 1\nA\n{\n}\n", "a 1\na\n"]) {
      expect(read("unturned", twice, "/a")).toEqual(ambiguous);
      expect(patch("unturned", twice, { "/a": 3 })).toBe("ambiguous");
    }
    expect(read("unturned", "a\n{\nb 1\n}\nA\n{\n}\n", "/a/b")).toEqual(ambiguous);
  });

  it("leaves a value a block takes the place of", () => {
    expect(read("unturned", "a 1\n{\nb 2\n}\n", "/a")).toEqual(invalid);
    expect(patch("unturned", "a 1\n{\nb 2\n}\n", { "/a/b": 3 })).toBe("a 1\n{\nb 3\n}\n");
  });

  it.each([
    ["a brace on the name's line", "a 1\nb {\nc 1\n}\n", 2],
    ["a bracket on the name's line", "a 1\nb [\nc\n]\n", 2],
    ["a blank line before the brace", "b\n\n{\nc 1\n}\n", 3],
    ["a comment before the brace", "b\n// x\n{\nc 1\n}\n", 3],
    ["a brace without a name", "{\n}\n", 1],
    ["a name on the brace's line", "a\n{ b 1\n}\n", 2],
    ["a name after a closing brace", "a\n{\n} b 1\n", 3],
    ["a brace that closes nothing", "a 1\n}\n", 2],
    ["a bracket that closes nothing", "a 1\n]\n", 2],
    ["a block that never ends", "a 1\nb\n{\nc 1\n", 3],
    ["a list that never ends", "a 1\nb\n[\nc\n", 3],
    ["a brace that closes a list", "b\n[\n}\n", 3],
    ["a string that never ends", 'a 1\nb "x\n', 2],
    ["more after a string", 'a 1\nb "x" y\n', 2],
    ["a name of two lines", 'a 1\n"b\nc" 1\n', 2],
    ["a line joined to the next", "a 1\nb x\\\ny\n", 2],
    ["a line joined to the end", "a 1\nb x\\", 2],
    ["a space the game takes for a line's end", "a 1\nb\u00a0c 1\n", 2],
    ["blocks without end", "a\n{\n".repeat(70), 130],
  ])("refuses %s, with its line", (_, bad, line) => {
    expect(refusal("unturned", bad)).toEqual({ code: "unsupported-content", line });
  });

  it("keeps lists whole, whatever is in them", () => {
    const list = 'a\n[\n// x ]\nplain } text\n"b ]"\n{\n\tc ]\n\td\n\t[\n\t]\n}\n[\nx\n]\n]\nz 1\n';
    expect(patch("unturned", list, { "/z": 2 })).toBe(list.replace("z 1", "z 2"));
    expect(patch("unturned", list, { "/a": 2 })).toBe("unsupported-content");
    expect(patch("unturned", list, { "/a/c": 2 })).toBe("unsupported-content");
  });

  it("writes any text so that it reads back, in quotes where it needs them", () => {
    const lines: [string, string][] = [
      ["x // y", "a x // y\n"],
      ["// y", "a // y\n"],
      ["", 'a ""\n'],
      [" x", 'a " x"\n'],
      ["x ", 'a "x "\n'],
      ["{", 'a "{"\n'],
      ["[1]", 'a "[1]"\n'],
      ['"x" y', 'a "\\"x\\" y"\n'],
      ["C:\\new", "a C:\\\\new\n"],
      ["x\\", "a x\\\\\n"],
      ["\u00a0x", 'a "\u00a0x"\n'],
      ["}", "a }\n"],
      ["a, b; $c %d", "a a, b; $c %d\n"],
    ];
    for (const [value, line] of lines) {
      expect(patch("unturned", "a 1\n", { "/a": value }), value).toBe(line);
      expect(patch("unturned", "a\n", { "/a": value }), value).toBe(line);
      expect(read("unturned", line, "/a"), value).toBe(value);
      const quoted = patch("unturned", 'a "1" // c\n', { "/a": value });
      expect(quoted, value).toMatch(/^a "(?:[^"\\]|\\.)*" \/\/ c\n$/);
      expect(read("unturned", quoted, "/a"), value).toBe(value);
    }
    for (const value of ["x\ny", "x\ry", "x\u2028y", "x\u0085y", "x\ty", "x\0"]) {
      expect(patch("unturned", "a 1\n", { "/a": value })).toBe("invalid-value");
    }
  });

  it("writes a new file as the game writes one", () => {
    const set = new Map<string, FieldValue>([
      ["/Browser/Desc_Hint", "Hello"],
      ["/Server/Max", 3],
      ["/browser/Icon", ""],
      ["/Mode", "x"],
    ]);
    const fields = [...set].map(([pointer, value]) => fieldOf(pointer, value));
    const out = adapter("unturned").create?.(set, fields);
    if (out === undefined || "code" in out) throw new Error("no file");
    expect(decode(out)).toBe(
      'Mode x\nBrowser\n{\n\tDesc_Hint Hello\n\tIcon ""\n}\nServer\n{\n\tMax 3\n}\n',
    );
  });
});

describe("miniyaml", () => {
  const text = fixture("openra.yaml");

  it("reads the settings of the game's file", () => {
    const fields = [
      string("/Server/Name"),
      number("/Server/ListenPort"),
      flag("/Server/AdvertiseOnline", ["True", "False"]),
      string("/Server/Map"),
      string("/Server/TeamRules"),
      string("/Player/Color"),
      string("/Player/Hotkeys/Produce"),
      number("/Game/UIScale"),
    ];
    expect(adapter("miniyaml").read(parsed("miniyaml", text), fields)).toMatchObject([
      { value: "OpsCrew fixture server" },
      { value: 1234 },
      { value: false },
      { value: "0123456789abcdef" },
      { value: "Room #1" },
      { value: " blue " },
      { value: "Q" },
      { value: 1.25 },
    ]);
    expect(read("miniyaml", text, "/Server/QuitMessage")).toEqual(missing);
    expect(read("miniyaml", text, "/Server")).toEqual(invalid);
    expect(read("miniyaml", text, "/server/Name")).toEqual(missing);
    expect(read("miniyaml", text, "/Server/Name/x")).toEqual(missing);
  });

  it("changes only the values of a patch, and gives a name without a value its value", () => {
    const set = {
      "/Server/Name": "Room #2",
      "/Server/Map": "x",
      "/Server/QuitMessage": "Bye",
      "/Player/Color": "red",
      "/Game/UIScale": 2,
    };
    const expected = text
      .replace("Name: OpsCrew fixture server", "Name: Room \\#2")
      .replace("0123456789abcdef #", "x #")
      .replace("QuitMessage:\n", "QuitMessage: Bye\n")
      .replace("\\ blue \\", "red")
      .replace("UIScale: 1.25", "UIScale: 2");
    expect(patch("miniyaml", text, set)).toBe(expected);
    expect(patch("miniyaml", text.replaceAll("\n", "\r\n"), set)).toBe(
      expected.replaceAll("\n", "\r\n"),
    );
  });

  it("adds a missing name to its block, as deep as the block's own, but no deeper block", () => {
    expect(patch("miniyaml", text, { "/Server/MapPool": "x" })).toBe(
      text.replace("JoinChatDelay: 5000\n", "JoinChatDelay: 5000\n\tMapPool: x\n"),
    );
    expect(patch("miniyaml", text, { "/Game/Other": 1 })).toBe(`${text}    Other: 1\n`);
    expect(patch("miniyaml", "A:\n", { "/A/b": 1 })).toBe("A:\n\tb: 1\n");
    expect(patch("miniyaml", "A:\n    B:\n        c: 1", { "/A/B/d": 1, "/A/e": 2 })).toBe(
      "A:\n\te: 2\n    B:\n        c: 1\n        d: 1",
    );
    expect(patch("miniyaml", "A", { "/A/b": 1 })).toBe("A\n\tb: 1");
    for (const pointer of ["/Server/Name/Here", "/Nothing/Here/Deep", "/Server/New/Here"]) {
      expect(patch("miniyaml", text, { [pointer]: 1 }), pointer).toBe("unsupported-content");
    }
  });

  describe("a missing top-level block (FR-8990)", () => {
    const set = { "/Server/Name": "Room #1", "/Server/ListenPort": 1234 };
    const block = "Server:\n\tName: Room \\#1\n\tListenPort: 1234\n";
    const spaced = block.replaceAll("\t", "    ");

    it.each([
      ["an empty file", "", block],
      ["a file of one blank line", "\n", `\n${block}`],
      ["other blocks", "Game:\n\tScale: 1\n", `Game:\n\tScale: 1\n\n${block}`],
      ["a last blank line", "Game:\n\tScale: 1\n\n", `Game:\n\tScale: 1\n\n${block}`],
      ["no final newline", "Game:\n\tScale: 1", `Game:\n\tScale: 1\n\n${block.slice(0, -1)}`],
      [
        "a last line of blanks",
        "Game:\n\tScale: 1\n\t",
        `Game:\n\tScale: 1\n\t\n${block.slice(0, -1)}`,
      ],
      ["four spaces", "Game:\n    Scale: 1\n", `Game:\n    Scale: 1\n\n${spaced}`],
      ["tabs and spaces", "A:\n\tb: 1\nC:\n    d: 1\n", `A:\n\tb: 1\nC:\n    d: 1\n\n${block}`],
      ["a commented-out block", "#Server:\n#\tName: x\n", `#Server:\n#\tName: x\n\n${block}`],
      ["a last comment", "A:\n\tb: 1\n# end", `A:\n\tb: 1\n# end\n\n${block.slice(0, -1)}`],
      ["a last nested comment", "A:\n\tb: 1\n\t# end\n", `A:\n\tb: 1\n\t# end\n\n${block}`],
      ["the name deeper down", "A:\n\tServer:\n\t\tb: 1\n", `A:\n\tServer:\n\t\tb: 1\n\n${block}`],
      ["the name in other letter case", "server:\n\tName: x\n", `server:\n\tName: x\n\n${block}`],
    ])("goes at the end of %s, once for all its settings", (_, before, after) => {
      expect(patch("miniyaml", before, set)).toBe(after);
      expect(patch("miniyaml", `\ufeff${before}`, set)).toBe(`\ufeff${after}`);
      expect(read("miniyaml", after, "/Server/Name")).toBe("Room #1");
      expect(read("miniyaml", after, "/Server/ListenPort")).toBe("1234");
      if (!before.includes("\n")) return;
      const windows = (one: string) => one.replaceAll("\n", "\r\n");
      expect(patch("miniyaml", windows(before), set)).toBe(windows(after));
    });

    it("goes after what the same patch adds elsewhere, whatever its order", () => {
      const all = { "/Server/Name": "x", "/New/a": 1, "/Game/Other": 2, "/Server/Port": 3 };
      expect(patch("miniyaml", "Game:\n\tScale: 1", all)).toBe(
        "Game:\n\tScale: 1\n\tOther: 2\n\nServer:\n\tName: x\n\tPort: 3\n\nNew:\n\ta: 1",
      );
      expect(patch("miniyaml", "Game:\n\tScale:", { "/Server/Name": "x", "/Game/Scale": 2 })).toBe(
        "Game:\n\tScale: 2\n\nServer:\n\tName: x",
      );
    });

    it("isn't made for a name the file has another way", () => {
      const twice = "Server:\n\tPort: 1\nServer:\n\tName: x\n";
      expect(read("miniyaml", twice, "/Server/Name")).toEqual(ambiguous);
      expect(patch("miniyaml", twice, { "/Server/Name": "y" })).toBe("ambiguous");
      expect(patch("miniyaml", "Server: x\n", { "/Server/Name": "y" })).toBe("unsupported-content");
      // One that is there and empty gets the setting where it stands.
      expect(patch("miniyaml", "Server:\nA: 1\n", { "/Server/Name": "y" })).toBe(
        "Server:\n\tName: y\nA: 1\n",
      );
    });

    it("holds no value that ends its place, and none that may only be read", () => {
      for (const value of ["", "x\ny: 1", "\\ x", "x\ty", "\u2028"]) {
        expect(patch("miniyaml", "", { "/Server/Name": value }), value).toBe("invalid-value");
      }
      for (const value of ["#", "a: b", "\\", "Server:", "{", '"', " x "]) {
        const out = patch("miniyaml", "A: 1\n", { "/Server/Name": value });
        expect(read("miniyaml", out, "/Server/Name"), value).toBe(value);
      }
      const field = { ...string("/Server/Name"), access: "read" } as const;
      expect(patch("miniyaml", "", { "/Server/Name": "x" }, [field])).toBe("read-only");
      expect(patch("miniyaml", "", { "/Server/Name": "x" }, [])).toBe("not-granted");
    });
  });

  it("gives a name its value where it stands", () => {
    expect(patch("miniyaml", "a\nb: # c\nd:  \n", { "/a": 1, "/b": 2, "/d": 3 })).toBe(
      "a: 1\nb: 2 # c\nd: 3  \n",
    );
  });

  it("reads comments, guards and names as the game does", () => {
    expect(read("miniyaml", "a: x#y\n", "/a")).toBe("x");
    expect(read("miniyaml", "a: x\\#y # z\n", "/a")).toBe("x#y");
    expect(read("miniyaml", 'a: "x"\n', "/a")).toBe('"x"');
    expect(read("miniyaml", "a: b: c\n", "/a")).toBe("b: c");
    expect(read("miniyaml", "a:x\n", "/a")).toBe("x");
    expect(read("miniyaml", "a # : x\n", "/a")).toEqual(missing);
    expect(read("miniyaml", "a b : x\u00a0\n", "/a b")).toBe("x");
    expect(read("miniyaml", "a: \\ \\\n", "/a")).toBe(" ");
    expect(read("miniyaml", "a: \\\n", "/a")).toBe("\\");
  });

  it("refuses to choose between two of a name in a block", () => {
    expect(read("miniyaml", "a: 1\na: 2\nb:\n\ta: 3\n", "/a")).toEqual(ambiguous);
    expect(read("miniyaml", "a: 1\na: 2\nb:\n\ta: 3\n", "/b/a")).toBe("3");
    expect(read("miniyaml", "a:\n\tb: 1\na:\n", "/a/b")).toEqual(ambiguous);
    expect(read("miniyaml", "a: 1\nA: 2\n", "/A")).toBe("2");
  });

  it.each([
    ["a jump of two levels", "a:\n\t\tb: 1\n", 2],
    ["a first line that is nested", "\ta: 1\n", 1],
    ["a block cut off by a blank line", "a:\n\tb: 1\n\n\tc: 1\n", 4],
    ["a block cut off by a comment", "a:\n\tb: 1\n# x\n\tc: 1\n", 4],
    ["a comment two levels deeper", "a:\n\t\t# x\n", 2],
    ["spaces that make no level", "a:\n  b: 1\n", 2],
    ["a value without a name", "a: 1\n: x\n", 2],
  ])("refuses %s, with its line", (_, bad, line) => {
    expect(refusal("miniyaml", bad)).toEqual({ code: "unsupported-content", line });
  });

  it("reads blank lines and comments that cut nothing off", () => {
    expect(
      read("miniyaml", "a:\n\t# x\n\tb: 1\n\t\t# y\n\t\n\tc: 2\n  \n# z\nd: 3\n", "/a/c"),
    ).toBe("2");
  });

  it("writes any text so that it reads back, or refuses", () => {
    const lines: [string, string][] = [
      ["x # y", "a: x \\# y\n"],
      ["#", "a: \\#\n"],
      ["x\\#", "a: x\\\\#\n"],
      [" x ", "a: \\ x \\\n"],
      [" ", "a: \\ \\\n"],
      ["b: c", "a: b: c\n"],
      ['"x"', 'a: "x"\n'],
      ["\\", "a: \\\n"],
      ["- x", "a: - x\n"],
    ];
    for (const [value, line] of lines) {
      expect(patch("miniyaml", "a: 1\n", { "/a": value }), value).toBe(line);
      expect(patch("miniyaml", "a:\n", { "/a": value }), value).toBe(line);
      expect(read("miniyaml", line, "/a"), value).toBe(value);
    }
    for (const value of ["", "\u00a0x", "x\u3000", "\\ x", "x \\", "x\ny", "x\u0085", "x\ty"]) {
      expect(patch("miniyaml", "a: 1\n", { "/a": value }), value).toBe("invalid-value");
    }
  });

  it("writes a new file with its blocks", () => {
    const set = new Map<string, FieldValue>([
      ["/Server/Name", "Hello #1"],
      ["/Player/Keys/Pause", "P"],
      ["/Server/Port", 3],
    ]);
    const fields = [...set].map(([pointer, value]) => fieldOf(pointer, value));
    const out = adapter("miniyaml").create?.(set, fields);
    if (out === undefined || "code" in out) throw new Error("no file");
    expect(decode(out)).toBe(
      "Server:\n\tName: Hello \\#1\n\tPort: 3\nPlayer:\n\tKeys:\n\t\tPause: P\n",
    );
  });
});
