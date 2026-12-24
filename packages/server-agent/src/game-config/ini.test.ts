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
    expect(iniAdapter.version).toBe(1);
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

  it("refuses a missing section", () => {
    expect(patch(ark(), { "/GameSession/MaxPlayers": 10 })).toEqual({
      code: "unsupported-content",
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
