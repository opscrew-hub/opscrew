/**
 * RCON's settings in the files of a bare-metal LinuxGSM game (#600, #601, ADR 0043's 2026-12-25
 * amendments): which files and settings comes from the game's entry in `@opscrew/plan-schema`'s
 * `LINUXGSM_RCON_GAMES`, through the root-owned bounds. Only those settings change; everything else
 * keeps its bytes. The config editor's adapters read and write the formats they know; the packed
 * value, XML's attributes, BattlEye's lines and LinuxGSM's shell variables are written here.
 */
import {
  type ConfigRefusal,
  encodeConfigText,
  type FieldValue,
  type GameConfigAdapter,
  type GameConfigField,
  isConfigRefusal,
  type ParsedConfig,
} from "../game-config/adapter";
import { cvarsAdapter } from "../game-config/cvars";
import { iniAdapter } from "../game-config/ini";
import { jsonAdapter } from "../game-config/json";
import { keyValueAdapter } from "../game-config/keyvalue";
import { type LineFile, rewriteLines, scanLines } from "../game-config/lines";
import { parsePacked } from "../game-config/packed";
import { parseGameConfigPointer } from "../game-config/pointer";
import { propertiesAdapter } from "../game-config/properties";
import { parseXmlTokens, plainText, type XmlElement, xmlAdapter } from "../game-config/xml";

/** One file with RCON's settings; the same shape as plan-schema's `LinuxGsmRconWrite`. */
export interface RconWrite {
  readonly root: "data" | "home";
  readonly file: string;
  readonly format:
    | "cvars"
    | "ini"
    | "properties"
    | "keyvalue"
    | "json"
    | "packed"
    | "battleye"
    | "linuxgsm"
    | "xml";
  readonly password?: string;
  readonly port?: string;
  readonly defaultPort?: number;
  readonly enabled?: { readonly pointer: string; readonly text: readonly [string, string] };
  readonly address?: string;
  readonly create?: true;
}

/** What the bounds carry of a game's entry for its files. */
export interface RconGame {
  readonly writes: readonly RconWrite[];
  readonly emptyIsOff?: true;
  readonly adminPassword?: true;
  readonly keepPassword?: true;
}

export interface RconSettings {
  readonly port: number;
  readonly password: string;
}

/**
 * Why nothing is written. `password-in-use` is a password OpsCrew didn't write and leaves.
 */
export type RconFileRefusal = ConfigRefusal["code"] | "password-in-use";

export type RconFilesResult =
  | { readonly files: readonly { readonly bytes: Uint8Array; readonly changed: boolean }[] }
  | { readonly refused: RconFileRefusal };

/** The address a game that can bind RCON gets. */
const LOOPBACK = "127.0.0.1";
/** The only shape of password OpsCrew generates, safe in every format here. */
const PASSWORD = /^[A-Za-z0-9]{24,128}$/;
/** LinuxGSM's placeholder, and what its install writes in its place. */
const PLACEHOLDER = /^(?:ADMINPASSWORD|admin[A-Za-z0-9_]{8})?$/;

const ADAPTERS = {
  cvars: cvarsAdapter,
  ini: iniAdapter,
  properties: propertiesAdapter,
  keyvalue: keyValueAdapter,
  json: jsonAdapter,
} as unknown as Readonly<Record<string, GameConfigAdapter<ParsedConfig>>>;

/** Text in quotes, or a comment, which the game ends at a semicolon too. */
const QUOTED_OR_COMMENT = /("[^"\n]*"?)|(^|[\s;])\/\/[^;\n]*/gm;
/** A GoldSrc command that sends the game's log to another server, also inside an alias. */
const LOG_AWAY = /(?:^|[\s;"])logaddress(?:_add)?(?:" *| +)"?[^\s;"]/im;
/** A GoldSrc command or setting that names a config to run. */
const RUNS =
  /(?:^|[\s;"])(?:exec|servercfgfile|mapchangecfgfile)(?:" *| +)(?:"([^"\n]*)|([^\s;"]+))/gim;

/**
 * What a GoldSrc config does with the game's log, which holds RCON's password: whether it sends the
 * log to another server, and the other configs it runs, which may do so too. As the game does, it
 * takes every control character as a space, a value right behind a quoted command, and a quote that
 * the line leaves open. A byte order mark in front hides nothing.
 */
export function gameLog(bytes: Uint8Array): { readonly away: boolean; readonly runs: string[] } {
  const marked = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const spaced = bytes.slice(marked ? 3 : 0).map((byte) => (byte < 32 && byte !== 10 ? 32 : byte));
  const text = new TextDecoder("latin1")
    .decode(spaced)
    .replace(QUOTED_OR_COMMENT, (_, quoted?: string, before?: string) => quoted ?? before ?? "");
  return {
    away: LOG_AWAY.test(text),
    runs: [...text.matchAll(RUNS)]
      .map(([, quoted, plain]) => (quoted ?? plain ?? "").trim())
      .filter((name) => name !== ""),
  };
}

/** A setting to write: its pointer, its value, and whether the old value already means the same. */
interface Wanted {
  readonly pointer: string;
  readonly kind: "text" | "port" | "switch";
  readonly value: string;
  /** What a missing setting means, when the game leaves its own default out. */
  readonly missing?: string;
}

/**
 * The files with RCON on (`settings`) or off (a random password the caller keeps nowhere), or why
 * none of them may be written. `files` are the current contents in the entry's order, `undefined`
 * for a missing one. `previous` tells an earlier password of OpsCrew's own from the user's.
 */
export function setRconFiles(
  game: RconGame,
  files: readonly (Uint8Array | undefined)[],
  settings: RconSettings | { readonly off: string },
  previous?: string | ((password: string) => boolean),
): RconFilesResult {
  const password = "off" in settings ? settings.off : settings.password;
  if (!PASSWORD.test(password)) throw new Error("RCON's password isn't a generated one.");
  if (
    !("off" in settings) &&
    !(Number.isInteger(settings.port) && settings.port >= 1 && settings.port <= 65535)
  ) {
    throw new Error("RCON's port isn't 1 to 65535.");
  }
  const written: { bytes: Uint8Array; changed: boolean }[] = [];
  for (const [index, entry] of game.writes.entries()) {
    const current = files[index];
    let write = entry;
    if (current === undefined && !write.create) return { refused: "missing-file" };
    if ((game.adminPassword || game.keepPassword) && current !== undefined) {
      const there = passwordIn(current, write);
      if (typeof there === "object") return { refused: there.code };
      const ours =
        there === password ||
        (typeof previous === "function" ? previous(there) : there === previous);
      if (!ours && !("off" in settings) && !PLACEHOLDER.test(there)) {
        return { refused: "password-in-use" };
      }
      // Turning RCON off leaves a password that isn't OpsCrew's as it is.
      if (!ours && "off" in settings) {
        const { password: _password, ...rest } = entry;
        write = rest;
      }
    }
    let next = setFile(write, current, settings, "off" in settings && game.emptyIsOff === true);
    // A file that can't hold an empty value takes the random password instead.
    if (isRefusal(next) && "off" in settings && game.emptyIsOff) {
      next = setFile(write, current, settings, false);
    }
    if (isRefusal(next)) return { refused: next.code };
    written.push({ bytes: next, changed: current === undefined || !sameBytes(current, next) });
  }
  return { files: written };
}

const isRefusal = (value: Uint8Array | ConfigRefusal): value is ConfigRefusal =>
  !(value instanceof Uint8Array);

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

function wantedIn(
  write: RconWrite,
  settings: RconSettings | { readonly off: string },
  empty: boolean,
): Wanted[] {
  const off = "off" in settings;
  const wanted: Wanted[] = [];
  if (write.enabled !== undefined) {
    const { pointer, text } = write.enabled;
    wanted.push({ pointer, kind: "switch", value: off ? text[1] : text[0] });
  }
  if (write.port !== undefined && !off) {
    wanted.push({
      pointer: write.port,
      kind: "port",
      value: String(settings.port),
      ...(write.defaultPort === undefined ? {} : { missing: String(write.defaultPort) }),
    });
  }
  if (write.address !== undefined && !off) {
    wanted.push({ pointer: write.address, kind: "text", value: LOOPBACK });
  }
  if (write.password !== undefined) {
    const value = off ? (empty ? "" : settings.off) : settings.password;
    wanted.push({ pointer: write.password, kind: "text", value });
  }
  return wanted;
}

/** True when the file's own `there` already means `wanted`, as a game may write it back. */
function same(wanted: Wanted, there: string): boolean {
  if (wanted.kind !== "switch") return there === wanted.value;
  const plain = (text: string) => text.toLowerCase().replace(/^1$/, "true").replace(/^0$/, "false");
  return plain(there) === plain(wanted.value);
}

function setFile(
  write: RconWrite,
  current: Uint8Array | undefined,
  settings: RconSettings | { readonly off: string },
  empty: boolean,
): Uint8Array | ConfigRefusal {
  const wanted = wantedIn(write, settings, empty);
  const bytes = current ?? new Uint8Array();
  if (write.format === "packed") return setPacked(bytes, wanted);
  if (write.format === "xml") return setXml(bytes, wanted);
  if (write.format === "battleye") return setBattleye(bytes, "off" in settings ? [] : wanted);
  if (write.format === "linuxgsm") return setLinuxGsm(bytes, wanted, "off" in settings);
  return setFields(write.format, bytes, wanted);
}

function fieldOf(format: string, { pointer, kind }: Wanted): GameConfigField {
  if (format === "json" && kind === "switch") {
    return { pointer, type: "boolean", access: "read-write" };
  }
  if (format === "json" && kind === "port") {
    return { pointer, type: "integer", min: 1, max: 65535, access: "read-write" };
  }
  return { pointer, type: "string", maxLength: 256, access: "read-write" };
}

/** One of the config editor's formats, through its adapter. */
function setFields(
  format: string,
  bytes: Uint8Array,
  wanted: readonly Wanted[],
): Uint8Array | ConfigRefusal {
  const adapter = ADAPTERS[format];
  if (adapter === undefined) return { code: "unsupported-format" };
  const doc = adapter.parse(bytes);
  if (isConfigRefusal(doc)) return doc;
  const fields = wanted.map((one) => fieldOf(format, one));
  const set = new Map<string, FieldValue>();
  for (const [index, read] of adapter.read(doc, fields).entries()) {
    const one = wanted[index];
    if (one === undefined) continue;
    if (read.state === "ambiguous") return { code: "ambiguous" };
    if (read.state === "set" && same(one, String(read.value))) continue;
    if (read.state === "missing" && one.missing === one.value) continue;
    const type = fields[index]?.type;
    set.set(
      one.pointer,
      type === "boolean"
        ? one.value === "true"
        : type === "integer"
          ? Number(one.value)
          : one.value,
    );
  }
  return set.size === 0 ? bytes : adapter.patch(doc, set, fields);
}

/** The one line `section`'s `key` is on, with the packed value's place and members. */
function packedAt(bytes: Uint8Array, section: string, key: string) {
  const doc = iniAdapter.parse(bytes);
  if (isConfigRefusal(doc)) return doc;
  const { file, entries } = doc as unknown as {
    file: LineFile;
    entries: {
      scope: string;
      key: string;
      line: number;
      valueStart: number;
      valueEnd: number;
      joined?: boolean;
    }[];
  };
  const found = entries.filter(
    (entry) =>
      entry.scope === section.toLowerCase() && entry.key.toLowerCase() === key.toLowerCase(),
  );
  const [entry] = found;
  if (found.length > 1) return { code: "ambiguous" } as const;
  if (entry === undefined || entry.joined) return { code: "unsupported-content" } as const;
  const line = file.lines[entry.line]?.text ?? "";
  const raw = line.slice(entry.valueStart, entry.valueEnd);
  const members = parsePacked(raw);
  if (members === undefined) return { code: "unsupported-content" } as const;
  return { file, entry, line, raw, members };
}

/** Members of one packed INI value; each must be there once, as the game's own file has them. */
function setPacked(bytes: Uint8Array, wanted: readonly Wanted[]): Uint8Array | ConfigRefusal {
  let out = bytes;
  for (const one of wanted) {
    const [section = "", key = "", name = ""] = parseGameConfigPointer(one.pointer);
    const at = packedAt(out, section, key);
    if ("code" in at) return at;
    const member = memberOf(at.members, name);
    if ("code" in member) return member;
    const old = at.raw.slice(member.start, member.end);
    if (same(one, member.form === "quoted" ? old.slice(1, -1) : old)) continue;
    const value = one.kind === "text" ? `"${one.value}"` : one.value;
    const from = at.entry.valueStart;
    const line = at.line.slice(0, from + member.start) + value + at.line.slice(from + member.end);
    out = rewriteLines(at.file, new Map([[at.entry.line, line]]), new Map());
    // It reads back as the same members with only this one changed.
    const after = packedAt(out, section, key);
    if (
      "code" in after ||
      after.members.length !== at.members.length ||
      after.members.some((next, index) => {
        const before = at.members[index];
        const text = after.raw.slice(next.start, next.end);
        return (
          next.name !== before?.name ||
          text !== (before === member ? value : at.raw.slice(before.start, before.end))
        );
      })
    ) {
      return { code: "unsupported-content" };
    }
  }
  return out;
}

function memberOf(members: NonNullable<ReturnType<typeof parsePacked>>, name: string) {
  const found = members.filter((one) => one.name.toLowerCase() === name.toLowerCase());
  const [member] = found;
  if (found.length > 1) return { code: "ambiguous" } as const;
  if (member === undefined || member.form === false) {
    return { code: "unsupported-content" } as const;
  }
  return member;
}

/**
 * XML attributes that are there once, as the game's own file has them. The config editor's adapter
 * reads the document, but writes no value the file itself names as a secret.
 */
function setXml(bytes: Uint8Array, wanted: readonly Wanted[]): Uint8Array | ConfigRefusal {
  const doc = xmlAdapter.parse(bytes);
  if (isConfigRefusal(doc)) return doc;
  const changes: { start: number; end: number; value: string }[] = [];
  for (const one of wanted) {
    const path = parseXmlTokens(parseGameConfigPointer(one.pointer));
    let at: readonly XmlElement[] = [doc.scan.root];
    let last: XmlElement | undefined;
    for (const { element, where } of path?.steps ?? []) {
      const found = at.filter(
        ({ name, attributes }) =>
          name === element &&
          (where === undefined ||
            plainText(doc.text, attributes.get(where.attribute)) === where.value),
      );
      if (found.length > 1) return { code: "ambiguous" };
      last = found[0];
      at = last?.children ?? [];
    }
    const value = last?.attributes.get(path?.attribute ?? "");
    if (value?.inner === undefined) return { code: "unsupported-content" };
    if (same(one, plainText(doc.text, value) ?? "")) continue;
    // The value is letters and digits alone, so nothing in it needs an escape.
    changes.push({ start: value.inner.start, end: value.inner.end, value: one.value });
  }
  if (changes.length === 0) return bytes;
  let { text } = doc;
  for (const { start, end, value } of changes.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, start) + value + text.slice(end);
  }
  return encodeConfigText({ text, bom: doc.bom });
}

/** The password `write`'s file has now, `""` for none, or why it can't be read. */
function passwordIn(bytes: Uint8Array, write: RconWrite): string | ConfigRefusal {
  if (write.password === undefined) return "";
  if (write.format === "packed") {
    const [section = "", key = "", name = ""] = parseGameConfigPointer(write.password);
    const at = packedAt(bytes, section, key);
    if ("code" in at) return at;
    const member = memberOf(at.members, name);
    if ("code" in member) return member;
    const raw = at.raw.slice(member.start, member.end);
    return member.form === "quoted" ? raw.slice(1, -1) : raw;
  }
  const adapter = ADAPTERS[write.format];
  if (adapter === undefined) return "";
  const doc = adapter.parse(bytes);
  if (isConfigRefusal(doc)) return doc;
  const [read] = adapter.read(doc, [
    { pointer: write.password, type: "string", maxLength: 256, access: "read" },
  ]);
  if (read?.state === "missing") return "";
  return read?.state === "set" ? String(read.value) : { code: "ambiguous" };
}

const nameOf = (pointer: string): string => parseGameConfigPointer(pointer)[0] ?? "";

/** BattlEye's `Name value` lines: each setting's one line, or a new one at the end. */
function setBattleye(bytes: Uint8Array, wanted: readonly Wanted[]): Uint8Array | ConfigRefusal {
  const file = scanLines(bytes);
  if (isConfigRefusal(file)) return file;
  const lines = file.lines.map((line) => ({ ...line }));
  const last = lines[lines.length - 1];
  const own = ["RConPassword", "RConPort", "RConIP"];
  const place = (name: string) =>
    lines.flatMap(({ text }, index) =>
      (/^\s*(\S+)/.exec(text)?.[1] ?? "").toLowerCase() === name.toLowerCase() ? [index] : [],
    );
  if (own.some((name) => place(name).length > 1)) return { code: "ambiguous" };
  for (const one of wanted) {
    const text = `${nameOf(one.pointer)} ${one.value}`;
    const [index] = place(nameOf(one.pointer));
    const line = index === undefined ? undefined : lines[index];
    if (line !== undefined) {
      if (line.text.trim().replace(/\s+/, " ") !== text) line.text = text;
      continue;
    }
    if (last !== undefined && last.eol === "") last.eol = file.eol;
    lines.push({ text, eol: file.eol });
  }
  // Off: BattlEye has no RCON without its password and port.
  const kept =
    wanted.length > 0
      ? lines
      : lines.filter((_, index) => !own.some((name) => place(name)[0] === index));
  return encodeConfigText({
    text: kept.map(({ text, eol }) => text + eol).join(""),
    bom: file.bom,
  });
}

const BLOCK_START = "# OpsCrew writes these for the game's RCON. Don't change them.";
const BLOCK_END = "# End of OpsCrew's RCON settings.";
/** A line that can't keep the ones after it from being read: a comment or one whole assignment. */
const SHELL_LINE =
  /^\s*(?:#.*|[A-Za-z_]\w*=(?:"[^"\\`$]*(?:\$\{\w+\}[^"\\`$]*)*"|'[^']*'|[^\s"'`\\$;&|<>()]*)(?:\s+#.*|\s*))?$/;

/**
 * LinuxGSM's shell-sourced config: a block of its own at the end, where the last assignment wins.
 * The values are a port and letters and digits alone.
 */
function setLinuxGsm(
  bytes: Uint8Array,
  wanted: readonly Wanted[],
  off: boolean,
): Uint8Array | ConfigRefusal {
  const file = scanLines(bytes);
  if (isConfigRefusal(file)) return file;
  if (file.bom || file.lines.some((line) => line.eol === "\r\n")) {
    return { code: "unsupported-content" };
  }
  const lines = file.lines.map((line) => line.text);
  const starts = lines.flatMap((line, index) => (line === BLOCK_START ? [index] : []));
  const ends = lines.flatMap((line, index) => (line === BLOCK_END ? [index] : []));
  const [start = -1] = starts;
  const [end = -1] = ends;
  if (starts.length > 1 || starts.length !== ends.length || end < start) {
    return { code: "unsupported-content" };
  }
  const block = start === -1 ? [] : lines.slice(start + 1, end);
  const rest = start === -1 ? lines : [...lines.slice(0, start), ...lines.slice(end + 1)];
  if (!rest.every((line) => SHELL_LINE.test(line))) return { code: "unsupported-content" };
  const own = wanted.map((one) => `${nameOf(one.pointer)}="${one.value}"`);
  if (off && own.length > 0) {
    // LinuxGSM still starts the game with RCON, so it keeps its private port.
    const written = new Set(wanted.map((one) => nameOf(one.pointer)));
    own.unshift(
      ...block.filter(
        (line) => /^[a-z]+="[0-9]{1,5}"$/.test(line) && !written.has(line.split("=")[0] ?? ""),
      ),
    );
  }
  const all = own.length === 0 ? rest : [...rest, BLOCK_START, ...own, BLOCK_END];
  return encodeConfigText({ text: all.map((line) => `${line}\n`).join(""), bom: false });
}
