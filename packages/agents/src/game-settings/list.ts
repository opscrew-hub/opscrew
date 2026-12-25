/**
 * The settings of one game config file (feature 089, spec FR-8981 and FR-8982, plan.md D17), taken
 * apart on the user's computer with the adapters the game agents have. The plan's own checks say
 * what a grant may name, so what this lists, the plan accepts. No value leaves this file.
 */
import { listText, orText } from "@opscrew/core";
import {
  comparedGameConfigTokens,
  GAME_CONFIG_FORMAT_EXTENSIONS,
  GAME_CONFIG_FORMATS,
  GAME_CONFIG_LIMITS,
  type GameConfigField,
  type GameConfigFormat,
  type GameConfigRoot,
  gameConfigPointerIssue,
  gameServerWritableConfigPathIssue,
  secretGameConfigName,
} from "@opscrew/plan-schema";
import { findSecrets } from "@opscrew/secops";
import {
  GAME_CONFIG_ADAPTERS,
  type GameConfigRefusal,
  isGameConfigRefusal,
  type ListedValue,
  listGameConfig,
} from "@opscrew/server-agent";

/** One setting: the field a grant for it has, with the most access the plan allows. */
export type GameSetting = GameConfigField;

/** A file's settings, and how many of its values aren't among them. */
export interface GameSettingsList {
  readonly format: GameConfigFormat;
  readonly settings: readonly GameSetting[];
  /** Values that are, hold or look like a secret. */
  readonly hidden: number;
  /**
   * Names without a value, by pointer. Any stray word in the file looks like one, a password too, so
   * an output holds only their number, unless the user asks for them in the terminal
   * ({@link listedGameSettings}); a grant takes one the user names.
   */
  readonly withoutValue: ReadonlyMap<string, GameSetting>;
  /** True when the user gave the format, or something in the file is in a block. */
  readonly certain: boolean;
  /** Lists, blocks and values no grant can name or the format can't place. */
  readonly unplaced: number;
}

/**
 * The settings a command shows, and grants with `--allow-all`: those with a value, then with
 * `showEmpty` the names without one, when the file's format is certain.
 */
export const listedGameSettings = (
  { settings, withoutValue, certain }: GameSettingsList,
  showEmpty: boolean,
): readonly GameSetting[] =>
  showEmpty && certain ? [...settings, ...withoutValue.values()] : settings;

/** `setting` as a text of any length a grant may give, with none of the limits of its own type. */
export const asTextSetting = ({ pointer, access }: GameSetting): GameSetting => ({
  pointer,
  access,
  type: "string",
  maxLength: GAME_CONFIG_LIMITS.stringBytes,
});

/** Why a file has no list. */
export type GameSettingsIssue =
  | { readonly code: "path-refused"; readonly message: string }
  | { readonly code: "no-format"; readonly message: string; readonly line?: number }
  | {
      readonly code: "several-formats";
      readonly message: string;
      readonly formats: readonly GameConfigFormat[];
    };

export const isGameSettingsIssue = (
  result: GameSettingsList | GameSettingsIssue,
): result is GameSettingsIssue => "code" in result;

/**
 * The formats of one game each. They read almost any text (a list of words, say), so without
 * `--format` one counts only when no other format reads the file, its names look like a game's and
 * something in it is in a block, as the settings of both games are.
 */
const OWN_FORMATS: ReadonlySet<GameConfigFormat> = new Set(["unturned", "miniyaml"]);
const OWN_POINTER = /^(?:\/[A-Za-z0-9_]+)+$/;
const IN_BLOCK = /^\/.+\//;

/** The formats whose extensions fit `path`. */
export function gameConfigFormatsOf(path: string): GameConfigFormat[] {
  const lower = path.toLowerCase();
  return GAME_CONFIG_FORMATS.filter((format) =>
    GAME_CONFIG_FORMAT_EXTENSIONS[format].some((extension) => lower.endsWith(extension)),
  );
}

/**
 * Why no plan could grant a setting of `path`, by the plan's own path checks, or `undefined`. The
 * command asks before it reads anything on the server.
 */
export function gameSettingsPathIssue(
  path: string,
  root: GameConfigRoot,
  format?: GameConfigFormat,
): GameSettingsIssue | undefined {
  const formats = gameConfigFormatsOf(path);
  const known = format ?? formats[0];
  // Without a format, the extension isn't checked by the plan's rule for typed files.
  const issue = gameServerWritableConfigPathIssue(path, known ?? "json", root);
  if (issue === undefined) return undefined;
  if (known === undefined && issue.startsWith("must end in ")) {
    const every = [...new Set(Object.values(GAME_CONFIG_FORMAT_EXTENSIONS).flat())].sort();
    return {
      code: "path-refused",
      message: `OpsCrew knows no format for this file's extension. It reads files that end in ${listText(every)}.`,
    };
  }
  return {
    code: "path-refused",
    message: `The file ${issue.replace("; remove this writableConfigs entry", "")}.`,
  };
}

/**
 * True for a text that looks like a random token, by the same rules that find secrets in a
 * repository, which look at what is assigned to a secret's name.
 */
function looksLikeToken(text: string): boolean {
  if (text.length < 12 || /["\\\r\n]/.test(text)) return false;
  return findSecrets("settings.ini", `api_secret = "${text}"`).length > 0;
}

/** A name that is itself a token: a list of players by their keys, say. */
const nameIsToken = (name: string): boolean =>
  name.length >= 20 && /[0-9]/.test(name) && looksLikeToken(name.replace(/^.*[@=]/, ""));

/** Values of a read that are held back: here a token, as the agents hold back what they know. */
const CHECKS = {
  knownSecrets: [],
  redact: (text: string) => (looksLikeToken(text) ? "" : text),
};

/** The setting a listed value is under the plan's checks, or why it isn't one. */
function settingOf(
  value: ListedValue,
  format: GameConfigFormat,
): GameSetting | "hidden" | "unplaced" {
  const { pointer, tokens } = value;
  if (secretGameConfigName(tokens, format) !== undefined || tokens.some(nameIsToken)) {
    return "hidden";
  }
  if (value.state !== "listed") return value.state;
  if (gameConfigPointerIssue(pointer, format, "read") !== undefined) return "unplaced";
  const writable =
    value.writable && gameConfigPointerIssue(pointer, format, "read-write") === undefined;
  const { field } = value;
  const access = writable ? "read-write" : "read";
  return field.type === "boolean"
    ? {
        pointer,
        access,
        type: "boolean",
        ...(field.text === undefined ? {} : { text: [...field.text] as [string, string] }),
      }
    : field.type === "string"
      ? { pointer, access, type: "string", maxLength: field.maxLength }
      : { pointer, access, type: field.type, min: field.min, max: field.max };
}

/** The list of `values`. Of two pointers where one starts the other, a plan takes only one. */
function settingsOf(
  values: readonly ListedValue[],
  format: GameConfigFormat,
  given: boolean,
): GameSettingsList {
  const found: {
    readonly setting: GameSetting;
    readonly compared: readonly string[];
    readonly unset: boolean;
  }[] = [];
  let hidden = 0;
  let unplaced = 0;
  for (const value of values) {
    const setting = settingOf(value, format);
    if (setting === "hidden") hidden++;
    else if (setting === "unplaced") unplaced++;
    else {
      const compared = comparedGameConfigTokens(value.tokens, format);
      found.push({ setting, compared, unset: value.state === "listed" && value.unset === true });
    }
  }
  const keyOf = (tokens: readonly string[]) => JSON.stringify(tokens);
  const starts = new Set(
    found.flatMap(({ compared }) =>
      compared.slice(1).map((_, at) => keyOf(compared.slice(0, at + 1))),
    ),
  );
  const seen = new Set<string>();
  const kept = found.filter(({ compared }) => {
    const key = keyOf(compared);
    if (starts.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    format,
    settings: kept.filter(({ unset }) => !unset).map(({ setting }) => setting),
    withoutValue: new Map(
      kept.filter(({ unset }) => unset).map(({ setting }) => [setting.pointer, setting]),
    ),
    certain: given || kept.some(({ setting }) => IN_BLOCK.test(setting.pointer)),
    hidden,
    unplaced: unplaced + found.length - kept.length,
  };
}

function refusalText(format: GameConfigFormat, { code, line }: GameConfigRefusal): string {
  if (code === "too-large") return `it is too large for the ${format} format`;
  return `line ${line ?? 1} isn't something the ${format} format reads`;
}

/**
 * The settings of a file with these `bytes`: in the given `format`, or in the one its extension and
 * content fit. A format that places no setting doesn't count when another does, and of formats that
 * read every setting alike the first is as good as any.
 */
export function listGameSettings(options: {
  readonly path: string;
  readonly root?: GameConfigRoot;
  readonly bytes: Uint8Array;
  readonly format?: GameConfigFormat;
}): GameSettingsList | GameSettingsIssue {
  const { path, root = "data", bytes, format } = options;
  const issue = gameSettingsPathIssue(path, root, format);
  if (issue !== undefined) return issue;
  const refusals: { readonly format: GameConfigFormat; readonly refusal: GameConfigRefusal }[] = [];
  const lists: { readonly list: GameSettingsList; readonly reading: () => string }[] = [];
  for (const id of format === undefined ? gameConfigFormatsOf(path) : [format]) {
    const adapter = GAME_CONFIG_ADAPTERS[id];
    const doc = adapter.parse(bytes);
    if (isGameConfigRefusal(doc)) refusals.push({ format: id, refusal: doc });
    else {
      const list = settingsOf(listGameConfig(adapter, doc, CHECKS), id, format !== undefined);
      // What the format reads, only to compare it with another's.
      const { settings, withoutValue } = list;
      const reading = () =>
        JSON.stringify([settings, adapter.read(doc, settings), [...withoutValue.keys()]]);
      lists.push({ list, reading });
    }
  }
  const places = ({ list }: (typeof lists)[number]) =>
    list.settings.length + list.withoutValue.size > 0;
  const isOwn = ({ list }: (typeof lists)[number]) => OWN_FORMATS.has(list.format);
  const looksOwn = ({ settings, withoutValue }: GameSettingsList) => {
    const pointers = [...settings.map(({ pointer }) => pointer), ...withoutValue.keys()];
    return (
      pointers.some((one) => IN_BLOCK.test(one)) && pointers.every((one) => OWN_POINTER.test(one))
    );
  };
  const general = lists.some((one) => !isOwn(one) && places(one));
  const counted = lists.filter(
    (one) => format !== undefined || !isOwn(one) || (!general && looksOwn(one.list)),
  );
  const some = counted.filter(places);
  const [first, ...others] = some.length > 0 ? some : counted;
  if (first === undefined) {
    // The format that read furthest is the likeliest one.
    const [closest] = refusals.sort((a, b) => (b.refusal.line ?? 0) - (a.refusal.line ?? 0));
    const why = closest === undefined ? "" : refusalText(closest.format, closest.refusal);
    const line = closest?.refusal.line;
    return {
      code: "no-format",
      message:
        refusals.length === 1
          ? `OpsCrew can't read this file: ${why}.`
          : `No format reads this whole file (tried ${listText(refusals.map((one) => one.format))}). The closest is ${closest?.format}: ${why}.`,
      ...(line === undefined ? {} : { line }),
    };
  }
  // Two formats can find the same names and read other values: `"x";` is x in one of them.
  if (others.length > 0 && others.some(({ reading }) => reading() !== first.reading())) {
    const formats = [first, ...others].map(({ list }) => list.format);
    return {
      code: "several-formats",
      formats,
      message: `This file can be read as ${orText(formats)}, and they read its settings differently. Say which one the game uses with --format.`,
    };
  }
  return first.list;
}
