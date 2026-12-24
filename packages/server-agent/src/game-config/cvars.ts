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
import {
  type ConfigRefusal,
  type GameConfigAdapter,
  ItemList,
  MAX_CONFIG_ITEMS,
  patchOfEmpty,
  TooManyItems,
} from "./adapter";
import { valueFromText } from "./lines";
import { parseGameConfigPointer } from "./pointer";
import {
  appendedLine,
  type Mark,
  refuseAt,
  type Scan,
  type SpanDoc,
  type SpanSpot,
  spanAdapter,
  trimmed,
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
  removeowner removemoderator removeallids god give status users stats
  bot_add bot_kick
  add_ace add_principal remove_ace remove_principal
  sm_cvar sm_rcon sm_execcfg sm_kick sm_ban sm_addban sm_unban sm_map
  oxide.grant oxide.revoke oxide.group oxide.usergroup oxide.load oxide.unload oxide.reload
  o.grant o.revoke o.group o.usergroup o.load o.unload o.reload
  c.grant c.revoke c.group c.usergroup c.load c.unload c.reload
  server.writecfg server.readcfg server.stop server.restart server.save
  writeid writeip writecfg readcfg writeconfig host_writeconfig listid listip condump
  log logaddress_add logaddress_add_http logaddress_del logaddress_delall
  tv_record tv_stoprecord record stoprecord play screenshot echo echoln rem heartbeat
  rcon connect reconnect disconnect endpoint_add_tcp endpoint_add_udp
  load_server_icon add_vote clear_votes
  sv_setsteamaccount mysql_connection_string`.split(/\s+/),
);

/** The commands that run another file's commands. */
const RUNS_FILE = /^(?:exec\w*|include|run|sm_execcfg|(?:server\.)?readcfg)$/;
/** A setting's or command's name to look up: in lower case, without Rust's optional `global.`. */
const known = (name: string): string => name.toLowerCase().replace(/^(?:global\.)+/, "");
/** The commands that set the setting named after them. */
const SETS = /^set[asur]?$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
/** What a line may start with: a setting or a command, some with `+` or `-` in front. */
const FIRST_WORD = /^[+-]?[A-Za-z_][A-Za-z0-9_.:-]*$/;
const WORD_END = /[\s;"]/;
/** The most words of a file's settings and commands: several times its most settings. */
const MAX_CONFIG_WORDS = 3 * MAX_CONFIG_ITEMS;
/** What no new value may hold: the end of its quotes, of the command or of the line's code. */
const NOT_WRITABLE = /["\\;%$]|\/\/|\/\*|^#/;

/** A setting's value: the offsets of its text, with its quotes when it has them. */
interface CvarValue extends Mark {
  readonly quoted: boolean;
}

export interface CvarScan extends Scan {
  /** Per setting (its {@link known} name): its values, `undefined` for one that can't be placed. */
  readonly settings: ReadonlyMap<string, readonly (CvarValue | undefined)[]>;
  /** Words, as {@link known} names, of lines with `;` and of commands: a setting among them is ambiguous. */
  readonly loose: ReadonlySet<string>;
  readonly runsOtherFiles: boolean;
  /** The file quotes a value somewhere, so its engine reads quotes, or it has no setting yet. */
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
  const { start, end: last } = trimmed(line, from, end);
  const code = line.slice(start, last);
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
  const marks: Mark[] = new ItemList();
  let split = 0;
  /** Counts the words of a line about to be split, before any of them takes memory. */
  const count = (line: string) => {
    for (let at = 0; at < line.length; at++) {
      if (!WORD_END.test(line[at] ?? "") && WORD_END.test(line[at + 1] ?? " ")) split++;
      if (line[at] === ";" || line[at] === '"') split++;
    }
    if (split > MAX_CONFIG_WORDS) throw new TooManyItems();
  };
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
    const { start: indent, end: lineEnd } = trimmed(line, 0, line.length);
    if (indent === lineEnd) continue;
    const mark = (id: string, from: number, to: number) =>
      marks.push({ id, start: at + from, end: at + to });
    const several = line.includes(";");
    if (several) {
      count(line);
      // Some engines end a command at `;` even in a comment or in quotes, so every word counts.
      for (const word of line.split(/[\s;"]+/)) loose.add(known(word));
    }
    if (line.startsWith("//", indent) || line.startsWith("#", indent)) {
      mark("comment", indent, line.length);
      continue;
    }
    const { end, bad } = codeEnd(line);
    if (bad) return refuseAt(text, at);
    count(line);
    const words = [...line.slice(0, end).matchAll(/"[^"]*"|[^\s"]+/g)].map((match) => ({
      text: match[0].replace(/"/g, ""),
      from: match.index,
      to: match.index + match[0].length,
    }));
    if (several) {
      for (const command of line.slice(0, end).split(";")) {
        const name = /[^\s"]+/.exec(command)?.[0] ?? "";
        if (RUNS_FILE.test(known(name))) runsOtherFiles = true;
      }
      mark("commands", indent, line.length);
      continue;
    }
    const [first, second] = words;
    if (first === undefined || !FIRST_WORD.test(first.text)) return refuseAt(text, at);
    const command = known(first.text);
    const sets = SETS.test(command) && second !== undefined && NAME.test(second.text);
    if (!sets && CVARS_COMMANDS.has(command)) {
      if (RUNS_FILE.test(command)) runsOtherFiles = true;
      for (const { text: word } of words) {
        for (const part of word.split(/\s+/)) loose.add(known(part));
      }
      mark(`command ${command}`, indent, line.length);
      continue;
    }
    const name = sets ? second : first;
    const value = valueIn(line, name.to, end, at);
    const key = known(name.text);
    const values = settings.get(key);
    if (values) values.push(value);
    else settings.set(key, [value]);
    prefixes.add(sets ? command : "");
    const id = `setting ${sets ? `${command} ` : ""}${key}`;
    if (value === undefined) {
      mark(`${id}, unplaced`, indent, line.length);
      continue;
    }
    mark(id, indent, name.to);
    marks.push(value);
    if (value.quoted) quotes = true;
    if (value.end - at < lineEnd) mark("comment", value.end - at, line.length);
  }
  const [prefix = ""] = prefixes;
  return {
    marks,
    settings,
    loose,
    runsOtherFiles,
    quotes: quotes || settings.size === 0,
    prefix: prefixes.size === 1 && (prefix === "set" || prefix === "seta") ? `${prefix} ` : "",
  };
}

/** `/<setting>`: its one value alone on a line, or where a missing one goes, at the file's end. */
function locate(text: string, found: CvarScan, pointer: string): SpanSpot<CvarValue> {
  const [name = "", ...rest] = parseGameConfigPointer(pointer);
  if (rest.length > 0 || !NAME.test(name)) {
    throw new Error(`"${pointer}" is not a cvars pointer: use /<setting>.`);
  }
  const key = known(name);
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
    write(_text, found, value, _field, plain) {
      if (NOT_WRITABLE.test(plain)) return undefined;
      if (value?.quoted) return `"${plain}"`;
      // A bare value stays bare as one word, or where the engine may read quotes as the value's.
      if (standsBare(plain) && (!/\s/.test(plain) || !found.quotes)) return plain;
      return found.quotes ? `"${plain}"` : undefined;
    },
  }),
  create: (set, fields) => patchOfEmpty(cvarsAdapter, set, fields),
  runsOtherFiles: (doc) => doc.scan.runsOtherFiles,
};
