/**
 * The adapter of Source and Quake style `server.cfg` files (spec FR-8963, plan.md D11): one setting
 * per line, as `name value` or `name "value"`, with an optional `set`, `seta`, `sets`, `setu` or
 * `setr` (FiveM's) before it. The game runs the file as console commands, so this reads it as data
 * only where that is exact: a setting alone on its line. Names match without regard to case.
 *
 * What it refuses, with the line: a line that starts with no name (`name=value`, a tag, a bracket),
 * a double quote that isn't closed on its line, and a block comment. What it keeps but never places
 * a value in: a line with `;`, a command's arguments, and a value whose end isn't sure (`a // b`
 * is a value and a comment; `http://x` could be either).
 */
import type { ConfigRefusal, GameConfigAdapter } from "./adapter";
import { textFromValue, valueFromText } from "./lines";
import { parseGameConfigPointer } from "./pointer";
import {
  appendedLine,
  CONTROL_CHARACTERS,
  type Mark,
  refuseAt,
  type Scan,
  type SpanDoc,
  type SpanSpot,
  spanAdapter,
} from "./spans";

// The same names as `@opscrew/plan-schema`'s `GAME_CONFIG_CVARS_COMMANDS`, which the plan's schema
// refuses; a test compares the two. Here they are never placed, whatever the bounds say.
/** Console commands, and two settings that hold a credential, in lower case. */
export const CVARS_COMMANDS: ReadonlySet<string> = new Set(
  `exec execifexists exec_async execwithwhitelist include run vstr
  alias unalias bind unbind unbindall bindtoggle cmd wait defer
  script script_execute script_reload_code lua_run lua_openscript ent_fire
  plugin plugin_load plugin_unload meta sm loadfs reloadfs unloadfs
  ensure start stop refresh restart quit exit killserver shutdown
  set seta sets setu setr setinfo serverinfo localinfo toggle
  incrementvar multvar cycle reset unset cvar_reset cvar_restart
  map devmap gamemap spmap spdevmap changelevel changelevel2 changemap
  map_restart map_rotate fast_restart nextmap maps load save loadgame
  say say_team tell kick kickid kickall clientkick onlykick tempban
  tempbanuser tempbanclient ban banid banuser banclient banip banaddr
  unban unbanid unbanuser addip removeip removeid ownerid moderatorid
  removeowner removemoderator god give status users stats
  add_ace add_principal remove_ace remove_principal
  writeid writeip writeconfig host_writeconfig listid listip condump
  log logaddress_add logaddress_add_http logaddress_del logaddress_delall
  record stoprecord play screenshot echo echoln rem heartbeat
  rcon connect reconnect disconnect endpoint_add_tcp endpoint_add_udp
  load_server_icon add_vote clear_votes
  sv_setsteamaccount mysql_connection_string`.split(/\s+/),
);

/** The commands that run another file's commands. */
const RUNS_FILE = /^(?:exec\w*|include|run)$/;
/** The commands that set the setting named after them. */
const SETS = /^set[asur]?$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
/** What a line may start with: a setting or a command, some with `+` or `-` in front. */
const FIRST_WORD = /^[+-]?[A-Za-z_][A-Za-z0-9_.:-]*$/;
/** What no new value may hold: the end of its quotes, of the command or of the line's code. */
const NOT_WRITABLE = /["\\;%$]|\/\/|\/\*|^#/;

/** A setting's value: the offsets of its text, with its quotes when it has them. */
interface CvarValue extends Mark {
  readonly quoted: boolean;
}

interface CvarScan extends Scan {
  /** Per setting (its name in lower case): its values, `undefined` for one that can't be placed. */
  readonly settings: ReadonlyMap<string, readonly (CvarValue | undefined)[]>;
  /** Words, in lower case, of lines with `;` and of commands: a setting among them is ambiguous. */
  readonly loose: ReadonlySet<string>;
  readonly runsOtherFiles: boolean;
  /** The file quotes a value somewhere, so its engine reads quotes. */
  readonly quotes: boolean;
  /** The `set` or `seta` every setting of the file has in front, or `""`. */
  readonly prefix: string;
}

/** Where a line's trailing comment starts, its closing quote missing, or a block comment. */
function codeEnd(line: string): { end: number; bad: boolean } {
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') quoted = !quoted;
    if (quoted || char !== "/") continue;
    const starts = index === 0 || /[\s"]/.test(line[index - 1] ?? "");
    if (starts && line[index + 1] === "*") return { end: index, bad: true };
    if (starts && line[index + 1] === "/") return { end: index, bad: false };
  }
  return { end: line.length, bad: quoted };
}

/** The value in `line` from `from` to `end`, at `offset` in the file, when its extent is sure. */
function valueIn(line: string, from: number, end: number, offset: number): CvarValue | undefined {
  const rest = line.slice(from, end);
  const start = from + (rest.length - rest.trimStart().length);
  const code = rest.trim();
  if (code.startsWith('"')) {
    const close = code.indexOf('"', 1);
    const tail = code.slice(close + 1).trim();
    if (tail !== "" && !tail.startsWith("#")) return undefined;
    return { id: "value", start: offset + start, end: offset + start + close + 1, quoted: true };
  }
  if (code === "" || /"|\/\/|\/\*|^[=#]|\s#/.test(code)) return undefined;
  return { id: "value", start: offset + start, end: offset + start + code.length, quoted: false };
}

function scan(text: string): CvarScan | ConfigRefusal {
  const marks: Mark[] = [];
  const settings = new Map<string, (CvarValue | undefined)[]>();
  const loose = new Set<string>();
  const prefixes = new Set<string>();
  let runsOtherFiles = false;
  let quotes = false;
  for (let offset = 0; offset < text.length; ) {
    const lf = text.indexOf("\n", offset);
    const next = lf === -1 ? text.length : lf + 1;
    const line = text.slice(offset, next).replace(/\r?\n$/, "");
    const at = offset;
    offset = next;
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const indent = line.length - line.trimStart().length;
    const mark = (id: string, from: number, to: number) =>
      marks.push({ id, start: at + from, end: at + to });
    const several = line.includes(";");
    if (several) {
      // Some engines end a command at `;` even in a comment or in quotes, so every word counts.
      for (const word of line.split(/[\s;"]+/)) loose.add(word.toLowerCase());
    }
    if (trimmed.startsWith("//") || trimmed.startsWith("#")) {
      mark("comment", indent, line.length);
      continue;
    }
    const { end, bad } = codeEnd(line);
    if (bad) return refuseAt(text, at);
    const words = [...line.slice(0, end).matchAll(/"[^"]*"|[^\s"]+/g)].map((match) => ({
      text: match[0].replace(/"/g, ""),
      from: match.index,
      to: match.index + match[0].length,
    }));
    if (several) {
      for (const command of line.slice(0, end).split(";")) {
        const name = command.trim().split(/[\s"]+/)[0] ?? "";
        if (RUNS_FILE.test(name.toLowerCase())) runsOtherFiles = true;
      }
      mark("commands", indent, line.length);
      continue;
    }
    const [first, second] = words;
    if (first === undefined || !FIRST_WORD.test(first.text)) return refuseAt(text, at);
    const command = first.text.toLowerCase();
    const sets = SETS.test(command) && second !== undefined && NAME.test(second.text);
    if (!sets && CVARS_COMMANDS.has(command)) {
      if (RUNS_FILE.test(command)) runsOtherFiles = true;
      for (const { text: word } of words) {
        for (const part of word.split(/\s+/)) loose.add(part.toLowerCase());
      }
      mark(`command ${command}`, indent, line.length);
      continue;
    }
    const name = sets ? second : first;
    const value = valueIn(line, name.to, end, at);
    const key = name.text.toLowerCase();
    settings.set(key, [...(settings.get(key) ?? []), value]);
    prefixes.add(sets ? command : "");
    const id = `setting ${sets ? `${command} ` : ""}${key}`;
    if (value === undefined) {
      mark(`${id}, unplaced`, indent, line.length);
      continue;
    }
    mark(id, indent, name.to);
    marks.push(value);
    if (value.quoted) quotes = true;
    if (value.end - at < line.trimEnd().length) mark("comment", value.end - at, line.length);
  }
  const [prefix = ""] = prefixes;
  return {
    marks,
    settings,
    loose,
    runsOtherFiles,
    quotes,
    prefix: prefixes.size === 1 && (prefix === "set" || prefix === "seta") ? `${prefix} ` : "",
  };
}

/** `/<setting>`: its one value alone on a line, or where a missing one goes, at the file's end. */
function locate(text: string, found: CvarScan, pointer: string): SpanSpot<CvarValue> {
  const [name = "", ...rest] = parseGameConfigPointer(pointer);
  if (rest.length > 0 || !NAME.test(name)) {
    throw new Error(`"${pointer}" is not a cvars pointer: use /<setting>.`);
  }
  const key = name.toLowerCase();
  if (CVARS_COMMANDS.has(key)) return { kind: "opaque" };
  const values = found.settings.get(key) ?? [];
  if (found.loose.has(key) || values.length > 1) return { kind: "ambiguous" };
  if (values.length === 0) {
    return {
      kind: "missing",
      add: (encoded) => appendedLine(text, `${found.prefix}${name} ${encoded}`),
    };
  }
  const [value] = values;
  return value === undefined ? { kind: "opaque" } : { kind: "found", value };
}

/** True when `value` can stand without quotes and read back whole. */
const standsBare = (value: string): boolean =>
  value !== "" && value === value.trim() && !/^=|\s#/.test(value);

/** The adapter of `server.cfg` files, `cvars@1`. */
export const cvarsAdapter: GameConfigAdapter<SpanDoc<CvarScan>> = {
  ...spanAdapter<CvarScan, CvarValue>({
    id: "cvars",
    version: 1,
    scan,
    locate,
    read: (text, value, field) =>
      valueFromText(
        field,
        value.quoted
          ? text.slice(value.start + 1, value.end - 1)
          : text.slice(value.start, value.end),
      ),
    write(_text, found, value, field, next) {
      const plain = textFromValue(field, next);
      if (plain === undefined || NOT_WRITABLE.test(plain) || CONTROL_CHARACTERS.test(plain)) {
        return undefined;
      }
      if (value?.quoted) return `"${plain}"`;
      // A bare value stays bare as one word, or where the engine may read quotes as the value's.
      if (standsBare(plain) && (!/\s/.test(plain) || !found.quotes)) return plain;
      return found.quotes ? `"${plain}"` : undefined;
    },
  }),
  runsOtherFiles: (doc) => doc.scan.runsOtherFiles,
};
