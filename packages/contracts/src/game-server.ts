/**
 * Shared game-server RCON protocols and settings file format tables (ADR 0043, features 089, 091,
 * 094; issues #600, #601, #664).
 *
 * Pure data and types with no runtime dependencies so `@opscrew/plan-schema`,
 * `@opscrew/connector-ssh-host`, `@opscrew/iac-templates` and `@opscrew/server-agent` (including
 * its esbuild IIFE fragments) all read from this one place.
 */

/**
 * The RCON protocols the game-server agent speaks in Docker and bare metal (feature 091, spec
 * FR-9101, FR-9103): `source` is Valve's Source RCON over TCP; `bercon` is BattlEye's RCON framing
 * over UDP.
 */
export const GAME_RCON_PROTOCOLS = ["source", "bercon"] as const;

export type GameRconCoreProtocol = (typeof GAME_RCON_PROTOCOLS)[number];

/**
 * GoldSrc and Quake-family RCON protocols over UDP at the game's own port (#601). `goldsrc`,
 * `quake` and `fivem` send the password readable; `quakeworld` sends a hash with the time, and
 * `darkplaces` sends a hash with a challenge.
 */
export const DATAGRAM_RCON_PROTOCOLS = [
  "goldsrc",
  "quake",
  "fivem",
  "quakeworld",
  "darkplaces",
] as const;

export type DatagramRconProtocol = (typeof DATAGRAM_RCON_PROTOCOLS)[number];

/**
 * The protocols only bare-metal games of `LINUXGSM_RCON_GAMES` speak (#601), beside `source` and
 * `bercon`: the five UDP datagram protocols, `webrcon` (Rust's JSON over a WebSocket), `telnet`
 * (7 Days to Die), and `satisfactory` (that game's HTTPS API).
 */
export const LINUXGSM_RCON_PROTOCOLS = [
  ...DATAGRAM_RCON_PROTOCOLS,
  "webrcon",
  "telnet",
  "satisfactory",
] as const;

/** Every RCON protocol OpsCrew speaks across Docker and bare-metal games. */
export const ALL_GAME_RCON_PROTOCOLS = [
  ...GAME_RCON_PROTOCOLS,
  ...LINUXGSM_RCON_PROTOCOLS,
] as const;

export type GameRconProtocol = (typeof ALL_GAME_RCON_PROTOCOLS)[number];
export type LinuxGsmRconProtocol = GameRconProtocol;

/**
 * The formats of RCON's settings files for bare-metal LinuxGSM games (#600, #601). The first five
 * are the config editor's own; `packed` is one packed INI value `Key=(Name=Value,…)`, `battleye` is
 * BattlEye's `Name value` lines, `linuxgsm` is LinuxGSM's shell-sourced config block, and `xml` is
 * XML attributes.
 */
export const LINUXGSM_RCON_FORMATS = [
  "cvars",
  "ini",
  "properties",
  "keyvalue",
  "json",
  "packed",
  "battleye",
  "linuxgsm",
  "xml",
] as const;

export type LinuxGsmRconFormat = (typeof LINUXGSM_RCON_FORMATS)[number];

/**
 * The file formats a typed `writableConfigs` entry may name (spec FR-8902, FR-8960, FR-8989 and
 * FR-8990; ADR 0043, 2026-12-16 and 2026-12-24 amendments).
 */
export const GAME_CONFIG_FORMATS = [
  "json",
  "ini",
  "properties",
  "keyvalue",
  "cvars",
  "xml",
  "yaml",
  "armacfg",
  "sii",
  "toml",
  "lua",
  "unturned",
  "miniyaml",
] as const;

export type GameConfigFormat = (typeof GAME_CONFIG_FORMATS)[number];

/**
 * The config file formats a native LinuxGSM port target may name (feature 094): stays at the first
 * four of {@link GAME_CONFIG_FORMATS} (`json`, `ini`, `properties`, `keyvalue`). The later formats
 * in {@link GAME_CONFIG_FORMATS} are for `writableConfigs` alone, so adding a new config format
 * does not add it here.
 */
export const LINUXGSM_PORT_FORMATS = [
  "json",
  "ini",
  "properties",
  "keyvalue",
] as const satisfies readonly GameConfigFormat[];

export type LinuxGsmPortFileFormat = (typeof LINUXGSM_PORT_FORMATS)[number];
