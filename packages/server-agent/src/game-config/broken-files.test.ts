import { readdirSync, readFileSync } from "node:fs";
import { expandFakeSecrets } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import type { FieldValue, GameConfigAdapter, GameConfigField } from "./adapter";
import { armacfgAdapter, luaAdapter, siiAdapter, tomlAdapter } from "./assignments";
import { miniyamlAdapter, unturnedAdapter } from "./blocks";
import { cvarsAdapter } from "./cvars";
import { iniAdapter } from "./ini";
import { keyValueAdapter } from "./keyvalue";
import { xmlAdapter } from "./xml";
import { yamlAdapter } from "./yaml";

// Every fixture, with a few characters changed at random: an adapter must refuse the file or change
// nothing in it but the one value, and never fail in another way.

/** Per fixture: its adapter, and pointers to set, some of them missing. */
const FILES: [string, unknown, string[]][] = [
  ["cvars/source.cfg", cvarsAdapter, ["/hostname", "/sv_region", "/exec", "/new"]],
  ["cvars/quake.cfg", cvarsAdapter, ["/sv_hostname", "/timelimit", "/d1", "/new"]],
  ["cvars/fivem.cfg", cvarsAdapter, ["/sv_hostname", "/onesync", "/new"]],
  ["keyvalue/plain.txt", keyValueAdapter, ["/motd", "/difficulty", "/new"]],
  [
    "ini/PalWorldSettings.ini",
    iniAdapter,
    ["ServerName", "DeathPenalty", "ServerPlayerMaxNum", "New"].map(
      (name) => `/~1Script~1Pal.PalGameWorldSettings/OptionSettings/${name}`,
    ),
  ],
  ["xml/sdtdserver.xml", xmlAdapter, ["/ServerSettings/property[@name=ServerName]/@value"]],
  ["xml/barotrauma.xml", xmlAdapter, ["/serversettings/@name", "/serversettings/PublicOwner"]],
  [
    "xml/mtaserver.conf",
    xmlAdapter,
    ["/config/servername", "/config/resource[@src=play]/@startup"],
  ],
  ["yaml/spigot.yml", yamlAdapter, ["/messages/restart", "/settings/debug", "/messages/new"]],
  ["yaml/waterfall.yml", yamlAdapter, ["/servers/lobby/motd", "/groups/new", "/new"]],
  [
    "yaml/scpsl.txt",
    yamlAdapter,
    ["/server_name", "/max_players", "/ipv6_bind_ip", "/ban_message", "/new"],
  ],
  ["assignments/arma3.cfg", armacfgAdapter, ["/hostname", "/Missions/First/template", "/new"]],
  ["assignments/dayz.cfg", armacfgAdapter, ["/hostname", "/maxPlayers", "/Missions/DayZ/new"]],
  [
    "assignments/server_config.sii",
    siiAdapter,
    ["/server_config/lobby_name", "/server_config/description", "/server_config/new"],
  ],
  ["assignments/pcars.cfg", siiAdapter, ["/name", "/logLevel", "/note", "/new"]],
  [
    "assignments/jc2.lua",
    luaAdapter,
    ["/Server/Name", "/Player/SpawnPosition", "/Player/Lives", "/Player/new", "/World/new"],
  ],
  ["assignments/necesse.cfg", luaAdapter, ["/SERVER/slots", "/SERVER/language", "/SERVER/new"]],
  ["assignments/velocity.toml", tomlAdapter, ["/motd", "/advanced/kick/message", "/query/new"]],
  [
    "blocks/unturned.txt",
    unturnedAdapter,
    ["/Browser/Desc_Hint", "/Server/Use_FakeIP", "/Gameplay/Crosshair", "/Zombies/new", "/new"],
  ],
  [
    "blocks/openra.yaml",
    miniyamlAdapter,
    ["/Server/Name", "/Server/QuitMessage", "/Player/Color", "/Player/Hotkeys/new", "/Game/new"],
  ],
];

const PARTS = [
  ..."\"'\\{}[]()<>&;:,=#/-!*|%$@. \t\n\r",
  ...["//", "/*", "*/", "--", "--[[", "]]", "<!--", "-->", "]]>", '"""', "'''", "\r\n", "\u0085"],
  ...[
    "\u00a0",
    "f(1)",
    "Vector3( 1, 2 )",
    "::",
    "%nick ",
    '"q" : 1\n',
    "class ",
    "set ",
    "x = 1",
    "x: 1\n",
    "@include ",
  ],
];
const VALUES: FieldValue[] = [
  ...[
    "x",
    "",
    "a b",
    '"',
    "'",
    '";x = 1;//',
    "</a>",
    "]]>",
    "x: y # z",
    "\\",
    "//",
    "}",
    "$" + "{x}",
    7,
  ],
  ...[0.25, true],
];

/** A seeded generator of numbers from 0 to 1 (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function fieldFor(pointer: string, value: FieldValue): GameConfigField {
  const base = { pointer, access: "read-write" } as const;
  if (typeof value === "string") return { ...base, type: "string", maxLength: 256 };
  if (typeof value === "boolean") return { ...base, type: "boolean" };
  return { ...base, type: "number", min: 0, max: 100 };
}

describe("files with a few characters changed", () => {
  it.each(FILES)("of %s are refused, or only one value in them changes", (name, only, pointers) => {
    const adapter = only as GameConfigAdapter;
    const whole = expandFakeSecrets(
      readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8"),
    );
    const random = seeded(name.length);
    const int = (below: number) => Math.floor(random() * below);
    let changed = 0;
    let blocks = 0;
    for (let round = 0; round < 1500; round++) {
      let text = whole;
      for (let left = int(4); left > 0; left--) {
        const at = int(text.length + 1);
        text = text.slice(0, at) + (PARTS[int(PARTS.length)] ?? "") + text.slice(at + int(4));
      }
      const pointer = pointers[int(pointers.length)] ?? "";
      const value = VALUES[int(VALUES.length)] ?? "";
      const field = fieldFor(pointer, value);
      const doc = adapter.parse(new TextEncoder().encode(text));
      if ("code" in doc) {
        expect(["unsupported-content"]).toContain(doc.code);
        continue;
      }
      const [read] = adapter.read(doc, [field]);
      const out = adapter.patch(doc, new Map([[pointer, value]]), [field]);
      if ("code" in out) continue;
      changed++;
      const after = new TextDecoder("utf-8", { ignoreBOM: true }).decode(out);
      const where = `${pointer} = ${JSON.stringify(value)} in ${JSON.stringify(text)}`;
      // One place changed: what is before and after it is the same.
      let head = 0;
      while (head < text.length && text[head] === after[head]) head++;
      let tail = 0;
      while (
        tail < Math.min(text.length, after.length) - head &&
        text[text.length - 1 - tail] === after[after.length - 1 - tail]
      ) {
        tail++;
      }
      const gone = text.slice(head, text.length - tail);
      if (read?.state === "missing") expect(gone, where).toBe("");
      else expect(gone, where).not.toMatch(/\n/);
      const lines = after.split("\n").length - text.split("\n").length;
      // Unturned's and OpenRA's files have names without a value, which get one where they stand.
      const inPlace = name.startsWith("blocks/") && lines === 0;
      // OpenRA's file gets a missing top-level block with the setting, at its end (FR-8990).
      const added = after.startsWith(text) ? after.slice(text.length) : "";
      const [block, setting] =
        /^(?:\r?\n){0,2}([^\s:]+):\r?\n(?:\t| {4})([^\s:]+): [^\r\n]+(?:\r?\n)?$/
          .exec(added)
          ?.slice(1) ?? [];
      const newBlock = name === "blocks/openra.yaml" && pointer === `/${block}/${setting}`;
      if (newBlock) {
        expect(read?.state, where).toBe("missing");
        blocks++;
      } else if (!inPlace) expect(lines, where).toBe(read?.state === "missing" ? 1 : 0);
      const again = adapter.parse(out);
      if ("code" in again) throw new Error(`refuses its own output: ${where}`);
      expect(adapter.read(again, [field]), where).toEqual([{ pointer, state: "set", value }]);
    }
    expect(changed).toBeGreaterThan(50);
    expect(blocks > 0).toBe(name === "blocks/openra.yaml");
  });

  it("covers every fixture folder", () => {
    const folders = readdirSync(new URL("./__fixtures__/", import.meta.url), {
      withFileTypes: true,
    }).filter((entry) => entry.isDirectory());
    const covered = new Set(FILES.map(([name]) => name.split("/")[0]));
    // json and properties have their own parsers, and tests of their own.
    expect(folders.map((entry) => entry.name).filter((one) => !covered.has(one))).toEqual([
      "json",
      "properties",
    ]);
  });
});
