import { readFileSync } from "node:fs";
import { expandFakeSecrets, fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import type { FieldValue, GameConfigField } from "./adapter";
import { type IniDoc, iniAdapter } from "./ini";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const utf8 = (text: string) => new TextEncoder().encode(text);

function fixtureText(name: string): string {
  const raw = readFileSync(new URL(`./__fixtures__/ini/${name}`, import.meta.url), "utf8");
  return expandFakeSecrets(raw);
}

function parsed(text: string): IniDoc {
  const doc = iniAdapter.parse(utf8(text));
  if ("code" in doc) throw new Error(`refused: ${doc.code}`);
  return doc;
}

const ark = () => fixtureText("ark-game-user-settings.ini");
const SECTION_SLASHES = "/~1Script~1ShooterGame.ShooterGameMode";

const MAX_PLAYERS: GameConfigField = {
  pointer: "/ServerSettings/MaxPlayers",
  access: "read-write",
  type: "integer",
  min: 1,
  max: 255,
};

const fields: GameConfigField[] = [
  MAX_PLAYERS,
  { pointer: "/ServerSettings/SessionName", access: "read-write", type: "string", maxLength: 64 },
  {
    pointer: "/ServerSettings/DifficultyOffset",
    access: "read-write",
    type: "number",
    min: 0,
    max: 10,
  },
  {
    pointer: "/ServerSettings/ServerPVE",
    access: "read-write",
    type: "boolean",
    text: ["True", "False"],
  },
  {
    pointer: "/ServerSettings/XPMultiplier",
    access: "read-write",
    type: "number",
    min: 0,
    max: 10,
  },
  { pointer: "/ServerSettings/NewSetting", access: "read-write", type: "integer", min: 0, max: 9 },
  {
    pointer: `${SECTION_SLASHES}/bUseCorpseLocator`,
    access: "read-write",
    type: "boolean",
    text: ["True", "False"],
  },
  { pointer: "/GameSession/MaxPlayers", access: "read-write", type: "integer", min: 1, max: 255 },
  {
    pointer: "/ServerSettings/AllowThirdPersonPlayer",
    access: "read-write",
    type: "integer",
    min: 0,
    max: 1,
  },
  { pointer: "/ServerSettings/RCONEnabled", type: "boolean", access: "read" },
];

function patch(text: string, set: Record<string, FieldValue>, granted = fields) {
  return iniAdapter.patch(parsed(text), new Map(Object.entries(set)), granted);
}

function patched(text: string, set: Record<string, FieldValue>, granted = fields): string {
  const out = patch(text, set, granted);
  if ("code" in out) throw new Error(`refused: ${out.code}`);
  return decode(out);
}

describe("iniAdapter reading", () => {
  it("identifies itself", () => {
    expect(iniAdapter.id).toBe("ini");
    expect(iniAdapter.version).toBe(2);
  });

  it("reads globals and sections", () => {
    const doc = parsed("Global=1\n[A]\nKey=x\n");
    const read = iniAdapter.read(doc, [
      { pointer: "/Global", access: "read-write", type: "integer", min: 0, max: 9 },
      { pointer: "/A/Key", access: "read-write", type: "string", maxLength: 8 },
      { pointer: "/Key", access: "read-write", type: "string", maxLength: 8 },
      { pointer: "/A/Global", access: "read-write", type: "integer", min: 0, max: 9 },
    ]);
    expect(read).toEqual([
      { pointer: "/Global", state: "set", value: 1 },
      { pointer: "/A/Key", state: "set", value: "x" },
      { pointer: "/Key", state: "missing" },
      { pointer: "/A/Global", state: "missing" },
    ]);
  });

  it("matches section names without regard to case, and a repeated section counts as one", () => {
    const read = iniAdapter.read(parsed(ark()), fields);
    expect(read).toEqual([
      { pointer: "/ServerSettings/MaxPlayers", state: "set", value: 70 },
      { pointer: "/ServerSettings/SessionName", state: "set", value: "My ARK Server" },
      { pointer: "/ServerSettings/DifficultyOffset", state: "set", value: 0.2 },
      { pointer: "/ServerSettings/ServerPVE", state: "set", value: false },
      // Found in the second `[serversettings]` block.
      { pointer: "/ServerSettings/XPMultiplier", state: "set", value: 1.5 },
      { pointer: "/ServerSettings/NewSetting", state: "missing" },
      { pointer: `${SECTION_SLASHES}/bUseCorpseLocator`, state: "set", value: true },
      { pointer: "/GameSession/MaxPlayers", state: "missing" },
      // `True` isn't an integer.
      { pointer: "/ServerSettings/AllowThirdPersonPlayer", state: "invalid" },
      { pointer: "/ServerSettings/RCONEnabled", state: "invalid" },
    ]);
    expect(
      iniAdapter.read(parsed(ark()), [{ ...MAX_PLAYERS, pointer: "/SERVERSETTINGS/MaxPlayers" }]),
    ).toEqual([{ pointer: "/SERVERSETTINGS/MaxPlayers", state: "set", value: 70 }]);
  });

  it("returns only the fields it was asked for, never the admin password", () => {
    const read = iniAdapter.read(parsed(ark()), [MAX_PLAYERS]);
    expect(read).toHaveLength(1);
    expect(JSON.stringify(read)).not.toContain(fakeSecret("generic-password"));
  });

  it("refuses mixed.ini as unsupported-content with the line number and no content", () => {
    const refusal = iniAdapter.parse(utf8(fixtureText("mixed.ini")));
    expect(refusal).toEqual({ code: "unsupported-content", line: 3 });
  });

  it("refuses an empty section name and a header with more on its line", () => {
    expect(iniAdapter.parse(utf8("a=1\n[]\n"))).toEqual({ code: "unsupported-content", line: 2 });
    expect(iniAdapter.parse(utf8("[A] x\n"))).toEqual({ code: "unsupported-content", line: 1 });
    expect(iniAdapter.parse(utf8("=1\n"))).toEqual({ code: "unsupported-content", line: 1 });
  });

  it("gives ambiguous for a key found again with other letter case; other fields still work", () => {
    const doc = parsed(fixtureText("case-duplicate.ini"));
    const granted: GameConfigField[] = [
      {
        pointer: "/ServerSettings/MaxPlayers",
        access: "read-write",
        type: "integer",
        min: 1,
        max: 99,
      },
      {
        pointer: "/ServerSettings/ServerPVE",
        access: "read-write",
        type: "boolean",
        text: ["True", "False"],
      },
    ];
    expect(iniAdapter.read(doc, granted)).toEqual([
      { pointer: "/ServerSettings/MaxPlayers", state: "ambiguous" },
      { pointer: "/ServerSettings/ServerPVE", state: "set", value: true },
    ]);
    expect(iniAdapter.patch(doc, new Map([["/ServerSettings/MaxPlayers", 5]]), granted)).toEqual({
      code: "ambiguous",
    });
  });

  it("gives ambiguous for a key repeated in its section, across repeated blocks", () => {
    const doc = parsed("[A]\nk=1\n[B]\nk=2\n[a]\nk=3\n");
    expect(
      iniAdapter.read(doc, [
        { pointer: "/A/k", access: "read-write", type: "integer", min: 0, max: 9 },
      ]),
    ).toEqual([{ pointer: "/A/k", state: "ambiguous" }]);
  });

  it("gives ambiguous for a single key spelled with other letter case", () => {
    const doc = parsed("[A]\nmaxplayers=1\n");
    const read = iniAdapter.read(doc, [
      { pointer: "/A/MaxPlayers", access: "read-write", type: "integer", min: 0, max: 9 },
    ]);
    expect(read).toEqual([{ pointer: "/A/MaxPlayers", state: "ambiguous" }]);
  });
});

describe("iniAdapter patching", () => {
  it("changes only MaxPlayers' value, keeping CRLF, spacing, comments and +Key= lines", () => {
    const before = ark();
    expect(before).toContain("\r\n");
    expect(before).toContain("+ConfigOverrideItemMaxQuantity=");
    const after = patched(before, { "/ServerSettings/MaxPlayers": 80 });
    expect(after).toBe(before.replace("MaxPlayers = 70\r\n", "MaxPlayers = 80\r\n"));
  });

  it("patches several fields at once, in sections with slashes in their names", () => {
    const before = ark();
    const after = patched(before, {
      "/ServerSettings/ServerPVE": true,
      [`${SECTION_SLASHES}/bUseCorpseLocator`]: false,
      "/ServerSettings/XPMultiplier": 2.5,
    });
    expect(after).toBe(
      before
        .replace("ServerPVE=False", "ServerPVE=True")
        .replace("bUseCorpseLocator=True", "bUseCorpseLocator=False")
        .replace("XPMultiplier=1.5", "XPMultiplier=2.5"),
    );
  });

  it("keeps a quoted old value quoted", () => {
    const before = ark();
    const after = patched(before, { "/ServerSettings/SessionName": "New Name" });
    expect(after).toBe(before.replace('SessionName="My ARK Server"', 'SessionName="New Name"'));
  });

  it("overwrites a stored value of the wrong type", () => {
    const before = ark();
    const after = patched(before, { "/ServerSettings/AllowThirdPersonPlayer": 1 });
    expect(after).toBe(before.replace("AllowThirdPersonPlayer=True", "AllowThirdPersonPlayer=1"));
  });

  it.each([
    ['a "quote"', "a double quote"],
    ["a;b", "a semicolon"],
    ["a#b", "a hash"],
    [" lead", "leading whitespace"],
    ["trail ", "trailing whitespace"],
    ["two\nlines", "a line break"],
    ["tab\there", "a control character"],
  ])("refuses %j in a new value (%s)", (value) => {
    expect(patch(ark(), { "/ServerSettings/SessionName": value })).toEqual({
      code: "invalid-value",
    });
  });

  it("refuses a value of the wrong type", () => {
    expect(patch(ark(), { "/ServerSettings/MaxPlayers": "80" })).toEqual({ code: "invalid-value" });
    expect(patch(ark(), { "/ServerSettings/ServerPVE": 1 })).toEqual({ code: "invalid-value" });
  });

  it("refuses an ungranted field and a read-only one", () => {
    expect(patch(ark(), { "/ServerSettings/ServerAdminPassword": "x" })).toEqual({
      code: "not-granted",
    });
    expect(patch(ark(), { "/ServerSettings/RCONEnabled": false })).toEqual({ code: "read-only" });
  });

  it("adds a missing key at the end of its section's last block", () => {
    const before = ark();
    const after = patched(before, { "/ServerSettings/NewSetting": 5 });
    expect(after).toBe(
      before.replace("XPMultiplier=1.5\r\n", "XPMultiplier=1.5\r\nNewSetting=5\r\n"),
    );
  });

  it("adds a missing global key after the last global line, before the first section", () => {
    const granted: GameConfigField[] = [
      { pointer: "/G", access: "read-write", type: "integer", min: 0, max: 9 },
    ];
    expect(patched("a=1\n\n[S]\nb=2\n", { "/G": 3 }, granted)).toBe("a=1\nG=3\n\n[S]\nb=2\n");
    expect(patched("[S]\nb=2\n", { "/G": 3 }, granted)).toBe("G=3\n[S]\nb=2\n");
  });

  it("keeps a missing final newline missing when the key goes at the end", () => {
    const granted: GameConfigField[] = [
      { pointer: "/S/n", access: "read-write", type: "integer", min: 0, max: 9 },
    ];
    expect(patched("[S]\r\nb=2", { "/S/n": 1 }, granted)).toBe("[S]\r\nb=2\r\nn=1");
  });

  it("refuses its own output when a set field doesn't read back as set (the self-check)", () => {
    // Both keys are missing, so each gets a line; read back, each finds the other with other case.
    const granted: GameConfigField[] = [
      { pointer: "/S/n", access: "read-write", type: "integer", min: 0, max: 9 },
      { pointer: "/S/N", access: "read-write", type: "integer", min: 0, max: 9 },
    ];
    expect(patch("[S]\nb=2\n", { "/S/n": 1, "/S/N": 2 }, granted)).toEqual({
      code: "unsupported-content",
    });
  });

  describe("a missing section (FR-8987)", () => {
    const int = (pointer: string): GameConfigField => ({
      pointer,
      access: "read-write",
      type: "integer",
      min: 0,
      max: 99,
    });
    const GAME = "/~1Script~1Insurgency.INSGameMode";
    const granted = [int(`${GAME}/A`), int(`${GAME}/B`), int("/Other/C"), int("/S/d"), int("/g")];

    it.each([
      ["", "[/Script/Insurgency.INSGameMode]\nA=1\nB=2\n"],
      ["[S]\na=1\n", "[S]\na=1\n\n[/Script/Insurgency.INSGameMode]\nA=1\nB=2\n"],
      ["[S]\na=1", "[S]\na=1\n\n[/Script/Insurgency.INSGameMode]\nA=1\nB=2"],
      ["[S]\r\na=1\r\n", "[S]\r\na=1\r\n\r\n[/Script/Insurgency.INSGameMode]\r\nA=1\r\nB=2\r\n"],
      ["; note\n\n", "; note\n\n[/Script/Insurgency.INSGameMode]\nA=1\nB=2\n"],
    ])("goes at the end of %j with the patch's keys", (before, after) => {
      const doc = parsed(before);
      expect(iniAdapter.read(doc, granted.slice(0, 1))).toMatchObject([{ state: "missing" }]);
      expect(patched(before, { [`${GAME}/A`]: 1, [`${GAME}/B`]: 2 }, granted)).toBe(after);
    });

    it("goes after the keys the same patch adds, one section after the other", () => {
      const set = { "/Other/C": 3, "/S/d": 4, [`${GAME}/A`]: 1 };
      expect(patched("[S]\na=1\n", set, granted)).toBe(
        "[S]\na=1\nd=4\n\n[Other]\nC=3\n\n[/Script/Insurgency.INSGameMode]\nA=1\n",
      );
    });

    it("is one section for names that differ only in letter case", () => {
      const both = [int("/Other/C"), int("/OTHER/D")];
      expect(patched("", { "/Other/C": 1, "/OTHER/D": 2 }, both)).toBe("[Other]\nC=1\nD=2\n");
      expect(patched("[other]\n", { "/Other/C": 1 }, both)).toBe("[other]\nC=1\n");
    });

    it.each(["[S]\na=1\\", "[S]\na={\n", "; note \\\n", "a=1|[Other]\n", "a=1 | [other] b=2\n"])(
      "is refused where the end of %j may not start one",
      (before) => {
        expect(patch(before, { "/Other/C": 1 }, granted)).toEqual({ code: "unsupported-content" });
      },
    );

    it.each([
      "[ Other ]\nC=1\n",
      "[Other ]\n",
      "\t[\tOTHER ]\n",
      "[Other] ; note=1\nC=1\n",
      "[S]\na=1\n[Other]# note=1\n",
      "[ other ] // note=1\n",
    ])("is not added beside a header that names it another way: %j", (before) => {
      const field = int("/Other/D");
      expect(iniAdapter.read(parsed(before), [field])).toMatchObject([{ state: "missing" }]);
      expect(patch(before, { "/Other/D": 1 }, [field])).toEqual({ code: "unsupported-content" });
      // Another section still has its place.
      expect(patched(before, { "/New/D": 1 }, [int("/New/D")])).toBe(`${before}\n[New]\nD=1\n`);
    });

    it("goes to the header that names it exactly, when there is one", () => {
      const field = int("/Other/D");
      expect(patched("[Other]\n[ Other ]\n", { "/Other/D": 1 }, [field])).toBe(
        "[Other]\nD=1\n[ Other ]\n",
      );
    });

    it("leaves alone the keys after a header with a note, which may be in either section", () => {
      const before = "[S]\na=1\n[Other] ; note=1\nC=1\n[T]\nt=1\n";
      const both = [int("/S/a"), int("/S/C"), int("/Other/C"), int("/S/d"), int("/T/t")];
      expect(iniAdapter.read(parsed(before), both).map(({ state }) => state)).toEqual([
        ...["set", "invalid", "invalid", "missing", "set"],
      ]);
      for (const pointer of ["/S/C", "/Other/C", "/S/d"]) {
        expect(patch(before, { [pointer]: 2 }, both), pointer).toEqual({
          code: "unsupported-content",
        });
      }
      expect(patched(before, { "/S/a": 2, "/T/t": 3 }, both)).toBe(
        "[S]\na=2\n[Other] ; note=1\nC=1\n[T]\nt=3\n",
      );
    });

    it("leaves a file alone whose header has a note and no =", () => {
      for (const header of ["[Other] ; note", "[Other] # note", "[Other];note"]) {
        expect(iniAdapter.parse(utf8(`${header}\nC=1\n`)), header).toMatchObject({ line: 1 });
      }
    });

    it.each(["a[b", "a{b", 'a"b', " a", "a ", "a|[b", "a\\", "x".repeat(257)])(
      "is refused for the name %j, or reads back as granted",
      (name) => {
        const field = int(`/${name}/C`);
        const out = patch("[S]\na=1\n", { [field.pointer]: 1 }, [field]);
        if ("code" in out) expect(out).toEqual({ code: "unsupported-content" });
        else {
          expect(decode(out)).toBe(`[S]\na=1\n\n[${name}]\nC=1\n`);
          expect(iniAdapter.read(parsed(decode(out)), [field])).toMatchObject([
            { state: "set", value: 1 },
          ]);
        }
      },
    );

    it("isn't added for one member of a packed value", () => {
      const member = int("/Other/Options/C");
      expect(patch("", { "/Other/Options/C": 1 }, [member])).toEqual({
        code: "unsupported-content",
      });
    });
  });

  it("keeps a BOM", () => {
    const granted: GameConfigField[] = [
      { pointer: "/S/b", access: "read-write", type: "integer", min: 0, max: 9 },
    ];
    const bom = Uint8Array.of(0xef, 0xbb, 0xbf);
    const bytes = new Uint8Array([...bom, ...utf8("[S]\nb=2\n")]);
    const doc = iniAdapter.parse(bytes);
    if ("code" in doc) throw new Error("refused");
    const out = iniAdapter.patch(doc, new Map([["/S/b", 3]]), granted);
    expect(out).toEqual(new Uint8Array([...bom, ...utf8("[S]\nb=3\n")]));
  });

  it("writes the same bytes for a patch that changes nothing", () => {
    const before = ark();
    expect(patched(before, { "/ServerSettings/MaxPlayers": 70 })).toBe(before);
  });

  it.each(["{", "}", "x{", "{x}", "x\\", "\\", "a|[S]", "a | [2x] b", "a|b=c"])(
    "refuses %j as a new value, in quotes or not",
    (value) => {
      const text = `[SessionSettings]
SessionName=My server
Quoted="My server"

[ServerSettings]
MaxPlayers=70
`;
      for (const key of ["SessionName", "Quoted", "New"]) {
        const field = { ...fields[1], pointer: `/SessionSettings/${key}` } as GameConfigField;
        const out = iniAdapter.patch(parsed(text), new Map([[field.pointer, value]]), [field]);
        expect(out, key).toEqual({ code: "invalid-value" });
      }
    },
  );

  it("still sets a name with a backslash or a bar inside it", () => {
    const field = { ...fields[1], pointer: "/S/Name" } as GameConfigField;
    for (const value of ["a\\b", "[EU] A | B | C", "a|b"]) {
      const out = iniAdapter.patch(parsed("[S]\nName=x\n"), new Map([["/S/Name", value]]), [field]);
      if ("code" in out) throw new Error(out.code);
      expect(decode(out)).toBe(`[S]\nName=${value}\n`);
    }
  });

  it.each([
    ["a line that ends in a backslash", "[S]\nA=x\\\nB=2\nC=3\n", ["A", "B"], ["C"]],
    ["a comment that ends in a backslash", "[S]\nA=1\n; note \\\nB=2\nC=3\n", ["B"], ["A", "C"]],
    ["two such lines", "[S]\n# a\\\nA=1\\\nB=2\nC=3\n", ["A", "B"], ["C"]],
    ["an open brace", "[S]\nA={\nB=2\nC=}\nD=4\n", ["A", "B", "C"], ["D"]],
    ["an open brace in a comment", "[S]\nA=1\n; {\nB=2\n; }\nC=3\n", ["B"], ["A", "C"]],
    ["a brace that never closes", "[S]\nA=1\nB=(x={)\nC=3\n", ["B", "C"], ["A"]],
    ["braces that close on their line", "[S]\nA={1}\nB={{}}\n", [], ["A", "B"]],
    ["a brace in quotes", '[S]\nA="{"\nB="\\"{"\nC=3\n', [], ["A", "B", "C"]],
    ["a `//` in open braces", "[S]\nX={ // }\nB=2\nC=}\n", ["X", "B", "C"], []],
    ["a `//` before an open brace", "[S]\nA=1\nX=1 // {\nB=2\n", ["X", "B"], ["A"]],
    ["a `//` in braces on one line", "[S]\nA=1\nX={//}\nB=}\nC=1\n", ["X", "B", "C"], ["A"]],
    ["a `//` outside braces", '[S]\nA=http://x\nB={1} // x\nC="{//"\n', [], ["A", "B", "C"]],
    ["a bar before a section", "[S]\nZ=1\nA=x|[T]\nB=2\n[U]\nC=3\n", ["A", "B"], ["Z"]],
    ["a bar before `[` with spaces", "[S]\nA=x | [T\nB=2\n", ["A", "B"], []],
    ["a comment with a bar", "[S]\n; x|[T]\nB=2\n# y|C=2\nC=3\n", [], ["B", "C"]],
    ["a bar before a key", "[S]\nA=x|D=3\nB=2\n", ["A", "D"], ["B"]],
    ["a bar in quotes or before a word", '[S]\nA="x|[T]"\nB=x | y\nC=2\n', [], ["A", "B", "C"]],
    ["a backslash before a blank line", "[S]\nA=1\n; x\\\n\nB=2\n", [], ["A", "B"]],
  ])("reads each key around %s only where its line stands alone", (_what, text, joined, alone) => {
    for (const eol of ["\n", "\r\n"]) {
      const doc = parsed(text.replaceAll("\n", eol));
      const at = (key: string) => ({ ...fields[1], pointer: `/S/${key}` }) as GameConfigField;
      for (const key of joined) {
        expect(iniAdapter.read(doc, [at(key)]), key).toMatchObject([{ state: "invalid" }]);
        const out = iniAdapter.patch(doc, new Map([[`/S/${key}`, "y"]]), [at(key)]);
        expect(out, key).toEqual({ code: "unsupported-content" });
      }
      for (const key of alone) {
        expect(iniAdapter.read(doc, [at(key)]), key).toMatchObject([{ state: "set" }]);
        const out = iniAdapter.patch(doc, new Map([[`/S/${key}`, "y"]]), [at(key)]);
        expect("code" in out, key).toBe(false);
      }
    }
  });

  it("refuses a section name of more than 1,024 characters, with its line", () => {
    for (const text of ["A=1\n[?]\nB=2\n", "A=1\nB=x|[?]\n", "A=1\nB=x|[?\n"]) {
      const named = (length: number) =>
        iniAdapter.parse(utf8(text.replace("?", "s".repeat(length))));
      expect(named(1_025), text).toEqual({ code: "unsupported-content", line: 2 });
      expect("code" in named(1_024), text).toBe(false);
    }
  });

  it("reads a key that is also behind a bar as ambiguous", () => {
    const at = (pointer: string) => ({ ...fields[1], pointer }) as GameConfigField;
    for (const text of ["[S]\nB=2\nA=x|B=3\n", "[S]\nA=x|b=3\nB=2\n"]) {
      expect(iniAdapter.read(parsed(text), [at("/S/B")])).toMatchObject([{ state: "ambiguous" }]);
    }
    const text = "[S]\nA=x|[T]\nB=2\n[T]\nB=3\nC=4\n";
    expect(iniAdapter.read(parsed(text), [at("/T/B"), at("/T/C")])).toMatchObject([
      { state: "ambiguous" },
      { state: "set", value: "4" },
    ]);
  });

  it("refuses a section header on a line that may continue the one before", () => {
    for (const text of [
      "[A]\nx=1\\\n[B]\n",
      "[A]\n;\\\n[B]\n",
      "[A]\nx={\n[B]\ny=}\n",
      "[A]\nx={//}\n[B]\n",
    ]) {
      expect(iniAdapter.parse(utf8(text))).toEqual({ code: "unsupported-content", line: 3 });
    }
  });

  it("adds no key right after a line that may go on", () => {
    const field = { ...fields[1], pointer: "/S/New" } as GameConfigField;
    for (const text of ["[S]\nA=x\\\n", "[S]\nA={\n", "[S]\nA=x|[T]\n", "[S]\nA=x|b=1\n"]) {
      const out = iniAdapter.patch(parsed(text), new Map([["/S/New", "y"]]), [field]);
      expect(out).toEqual({ code: "unsupported-content" });
    }
  });

  it("sets the player limit in a section with a game's own GameSession name", () => {
    const text =
      "[/Script/Mordhau.MordhauGameSession]\r\nMaxSlots=64\r\n\r\n[TIGameSession]\r\nMaxSlots=8\r\n";
    for (const [section, slots] of [
      ["~1Script~1Mordhau.MordhauGameSession", 64],
      ["TIGameSession", 8],
    ] as const) {
      const field = { ...MAX_PLAYERS, pointer: `/${section}/MaxSlots` };
      const doc = parsed(text);
      expect(iniAdapter.read(doc, [field])).toMatchObject([{ state: "set", value: slots }]);
      const out = iniAdapter.patch(doc, new Map([[field.pointer, 20]]), [field]);
      if ("code" in out) throw new Error(out.code);
      expect(decode(out)).toBe(text.replace(`=${slots}\r`, "=20\r"));
    }
  });

  it("sets the server name and player limit where ARK keeps them", () => {
    const text = `[SessionSettings]
SessionName=My ARK Server
Port=7777

[/Script/Engine.GameSession]
MaxPlayers=70
`;
    const granted: GameConfigField[] = [
      {
        pointer: "/SessionSettings/SessionName",
        access: "read-write",
        type: "string",
        maxLength: 64,
      },
      { ...MAX_PLAYERS, pointer: "/~1Script~1Engine.GameSession/MaxPlayers" },
    ];
    const set = new Map<string, FieldValue>([
      ["/SessionSettings/SessionName", "New name"],
      ["/~1Script~1Engine.GameSession/MaxPlayers", 30],
    ]);
    const out = iniAdapter.patch(parsed(text), set, granted);
    if ("code" in out) throw new Error(out.code);
    expect(decode(out)).toBe(text.replace("My ARK Server", "New name").replace("=70", "=30"));
  });
});

describe("one member of a packed value", () => {
  const PACKED = "/~1Script~1Pal.PalGameWorldSettings/OptionSettings";
  const member = (name: string, field: Record<string, unknown>) =>
    ({ pointer: `${PACKED}/${name}`, access: "read-write", ...field }) as GameConfigField;
  const text = (name: string) => member(name, { type: "string", maxLength: 128 });
  const granted = [
    text("ServerName"),
    text("ServerDescription"),
    text("DeathPenalty"),
    member("ServerPlayerMaxNum", { type: "integer", min: 1, max: 32 }),
    member("ExpRate", { type: "number", min: 0, max: 20 }),
    member("RCONEnabled", { type: "boolean", text: ["True", "False"] }),
  ];
  const palworld = () => fixtureText("PalWorldSettings.ini");
  const set = (before: string, values: Record<string, FieldValue>, fields = granted) => {
    const named = Object.entries(values).map(([name, value]) => [`${PACKED}/${name}`, value]);
    const out = iniAdapter.patch(parsed(before), new Map(named as [string, FieldValue][]), fields);
    return "code" in out ? out : decode(out);
  };
  const read = (before: string, fields: GameConfigField[]) =>
    iniAdapter
      .read(parsed(before), fields)
      .map((one) => (one.state === "set" ? one.value : `<${one.state}>`));

  it("reads only what is granted", () => {
    expect(read(palworld(), granted)).toEqual(["OpsCrew fixture server", "", "All", 32, 1, false]);
  });

  it("changes only the granted members, each other byte kept", () => {
    const after = set(palworld(), {
      RCONEnabled: true,
      ServerName: "A, (longer)=name",
      ServerPlayerMaxNum: 8,
      DeathPenalty: "Item",
      ServerDescription: "Hi",
    });
    expect(after).toBe(
      palworld()
        .replace("RCONEnabled=False", "RCONEnabled=True")
        .replace("OpsCrew fixture server", "A, (longer)=name")
        .replace("MaxNum=32", "MaxNum=8")
        .replace("DeathPenalty=All", "DeathPenalty=Item")
        .replace('ServerDescription=""', 'ServerDescription="Hi"'),
    );
    expect(after).toContain(fakeSecret("generic-password", "palworld-admin"));
  });

  it.each([
    "{",
    "}x",
    "a|b=c",
    'x"',
    '",AdminPassword="x',
    "x\\",
    '\\"',
    "x;y",
    "x#y",
    "x\ny",
    " x",
  ])("refuses %j, quoted or bare", (value) => {
    for (const name of ["ServerName", "DeathPenalty"]) {
      expect(set(palworld(), { [name]: value })).toEqual({ code: "invalid-value" });
    }
  });

  it.each(["x)", "x,RCONEnabled=True", "(x)", "x y", "", "x=y"])(
    "refuses %j as a bare word",
    (value) => {
      expect(set(palworld(), { DeathPenalty: value })).toEqual({ code: "invalid-value" });
    },
  );

  it("never returns or changes a member with a secret-shaped name", () => {
    const secrets = [text("AdminPassword"), text("ServerPassword")];
    expect(read(palworld(), secrets)).toEqual(["<sensitive>", "<sensitive>"]);
    expect(set(palworld(), { AdminPassword: "x" }, secrets)).toEqual({ code: "sensitive" });
  });

  it("places nothing in a nested, repeated or missing member, or a value that isn't packed", () => {
    const at = (value: string) => `[/Script/Pal.PalGameWorldSettings]\nOptionSettings=${value}\n`;
    const names = ["CrossplayPlatforms", "Missing"].map(text);
    expect(read(palworld(), names)).toEqual(["<invalid>", "<missing>"]);
    for (const name of ["CrossplayPlatforms", "Missing"]) {
      expect(set(palworld(), { [name]: "x" }, names)).toEqual({ code: "unsupported-content" });
    }
    const one = [text("A")];
    expect(read(at("(A=1,A=2)"), one)).toEqual(["<ambiguous>"]);
    expect(read(at("(a=1)"), one)).toEqual(["<ambiguous>"]);
    for (const value of ["x", '"(A=x)"', "(A=x", '(A="x\\",B="y")', "(A=x) ; y"]) {
      expect(read(at(value), one), value).toEqual(["<invalid>"]);
      expect(set(at(value), { A: "y" }, one)).toEqual({ code: "unsupported-content" });
    }
    expect(read(`${at("(A=1)")}OptionSettings=(A=2)\n`, one)).toEqual(["<ambiguous>"]);
    expect(read("[/Script/Pal.PalGameWorldSettings]\nB=1\n", one)).toEqual(["<missing>"]);
    expect(set("[/Script/Pal.PalGameWorldSettings]\nB=1\n", { A: "y" }, one)).toEqual({
      code: "unsupported-content",
    });
  });
});
