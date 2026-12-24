/**
 * One granted file of each format #565 added to the config editor (feature 089, spec FR-8960), from
 * server-agent's fixtures: the grant, the file's bytes, a patch, and the bytes it must leave. The
 * native agent's tests and the containers test use them, 7 files beside each test's own (a plan
 * grants at most 8).
 */
import { readFileSync } from "node:fs";
import { expandFakeSecrets, fakeSecret } from "@opscrew/core/testing";

export interface FormatFile {
  /** The typed `writableConfigs` entry. */
  readonly grant: {
    readonly path: string;
    readonly format: string;
    readonly fields: readonly Record<string, unknown>[];
  };
  readonly text: string;
  readonly set: Readonly<Record<string, string | number | boolean>>;
  /** `text` once `set` is written: nothing but those values' bytes differs. */
  readonly patched: string;
  /** True when a line of the file runs another file. */
  readonly runsOtherFiles: boolean;
}

const string = (pointer: string) => ({ pointer, type: "string", maxLength: 64 });
const integer = (pointer: string, min = 1, max = 1000) => ({ pointer, type: "integer", min, max });

function formatFile(
  fixture: string,
  format: string,
  fields: readonly Record<string, unknown>[],
  /** Each pointer's new value, and the line's text before and after. */
  changes: Readonly<Record<string, readonly [string | number | boolean, string, string]>>,
): FormatFile {
  const url = new URL(
    `../../../../server-agent/src/game-config/__fixtures__/${fixture}`,
    import.meta.url,
  );
  const text = expandFakeSecrets(readFileSync(url, "utf8"));
  let patched = text;
  for (const [, from, to] of Object.values(changes)) {
    if (patched.split(from).length !== 2) throw new Error(`${fixture} must hold ${from} once.`);
    patched = patched.replace(from, () => to);
  }
  return {
    grant: { path: `formats/${fixture.slice(fixture.lastIndexOf("/") + 1)}`, format, fields },
    text,
    set: Object.fromEntries(Object.entries(changes).map(([pointer, [value]]) => [pointer, value])),
    patched,
    runsOtherFiles: /^exec /m.test(text),
  };
}

export const FORMAT_FILES: readonly FormatFile[] = [
  formatFile("cvars/source.cfg", "cvars", [string("/hostname"), integer("/mp_timelimit")], {
    "/hostname": ["Friday night", '"OpsCrew fixture server"', '"Friday night"'],
    "/mp_timelimit": [45, "mp_timelimit 30", "mp_timelimit 45"],
  }),
  formatFile(
    "xml/sdtdserver.xml",
    "xml",
    [
      string("/ServerSettings/property[@name='ServerName']/@value"),
      integer("/ServerSettings/property[@name='ServerMaxPlayerCount']/@value"),
    ],
    {
      "/ServerSettings/property[@name='ServerName']/@value": [
        "Fast & easy",
        'value="OpsCrew fixture server"',
        'value="Fast &amp; easy"',
      ],
      "/ServerSettings/property[@name='ServerMaxPlayerCount']/@value": [
        16,
        'value="8"',
        'value="16"',
      ],
    },
  ),
  formatFile(
    "yaml/spigot.yml",
    "yaml",
    [
      string("/messages/server-full"),
      integer("/world-settings/default/mob-spawn-range"),
      { pointer: "/players/disable-saving", type: "boolean" },
    ],
    {
      "/world-settings/default/mob-spawn-range": [6, "mob-spawn-range: 8", "mob-spawn-range: 6"],
      "/players/disable-saving": [true, "disable-saving: false", "disable-saving: true"],
    },
  ),
  formatFile(
    "assignments/arma3.cfg",
    "armacfg",
    [string("/hostname"), integer("/maxPlayers"), string("/Missions/First/difficulty")],
    {
      "/maxPlayers": [48, "maxPlayers     = 32;", "maxPlayers     = 48;"],
      "/Missions/First/difficulty": ["Veteran", '"Regular"', '"Veteran"'],
    },
  ),
  formatFile(
    "assignments/server_config.sii",
    "sii",
    [string("/server_config/lobby_name"), integer("/server_config/max_players")],
    {
      "/server_config/lobby_name": [
        "Convoy",
        'lobby_name: "OpsCrew fixture server"',
        'lobby_name: "Convoy"',
      ],
      "/server_config/max_players": [32, "max_players: 8", "max_players: 32"],
    },
  ),
  formatFile(
    "assignments/velocity.toml",
    "toml",
    [
      integer("/show-max-players"),
      { pointer: "/announce-forge", type: "boolean" },
      integer("/advanced/compression-threshold"),
    ],
    {
      "/show-max-players": [100, "show-max-players = 500", "show-max-players = 100"],
      "/announce-forge": [true, "announce-forge = false", "announce-forge = true"],
    },
  ),
  formatFile("assignments/jc2.lua", "lua", [string("/Server/Name"), integer("/Server/MaxPlayers")], {
    "/Server/Name": ["Panau", '"OpsCrew fixture server"', '"Panau"'],
    "/Server/MaxPlayers": [32, "= 64,", "= 32,"],
  }),
];

/** Every fake secret {@link FORMAT_FILES} hold: none may come out of an agent. */
export const FORMAT_SECRETS: readonly string[] = ["source", "sdtd", "arma3", "ets2", "jc2"].map(
  (seed) => fakeSecret("generic-password", seed),
);
