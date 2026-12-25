/**
 * `opscrew game settings` (feature 089, spec FR-8979 to FR-8986): its answer as data, in one
 * versioned shape for the command's `--json`, the MCP tool and the hosted dashboard
 * (`specs/089-game-config-editor/contracts/game-settings.md`), and as text for people.
 */
import { errorText, isUserFacingError, listText, orText, plural } from "@opscrew/core";
import {
  GAME_CONFIG_LIMITS,
  type GameConfigFormat,
  type GameConfigRoot,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandWord, settingName } from "./command";
import {
  type GameSettingsGrant,
  type GameSettingsGrantRefusal,
  grantGameSettings,
  type RetypedSetting,
} from "./grant";
import { type GameSetting, gameConfigFormatsOf, listedGameSettings } from "./list";
import {
  type GameSettingsFile,
  type GameSettingsRefusal,
  type GameSettingsServices,
  listGameSettingsFiles,
  readGameSettings,
} from "./server";

/** The shape's version: raised when a field changes its meaning or goes, not for a new one. */
export const GAME_SETTINGS_REPORT_VERSION = 1;

export interface GameSettingsFilesReport {
  readonly version: typeof GAME_SETTINGS_REPORT_VERSION;
  readonly files: readonly GameSettingsFile[];
  readonly more: boolean;
  readonly hidden: number;
}

/** A setting of the report. `empty` marks a name without a value and is no part of the field. */
export type ReportedGameSetting = GameSetting & { readonly empty?: true };

export interface GameSettingsFileReport {
  readonly version: typeof GAME_SETTINGS_REPORT_VERSION;
  readonly file: { readonly root: GameConfigRoot; readonly path: string };
  readonly format: GameConfigFormat;
  readonly settings: readonly ReportedGameSetting[];
  readonly hidden: number;
  /** How many names have no value. Any word in the file looks like one, so only `showEmpty` lists them. */
  readonly withoutValue: number;
  readonly unplaced: number;
  readonly granted?: {
    readonly file: string;
    readonly added: readonly string[];
    readonly kept: readonly string[];
    /** Settings that were granted with another type and are text now. */
    readonly retyped: readonly RetypedSetting[];
    /** Whether the agent changes this file only while the game is stopped, and whether this run changed that. */
    readonly requireStopped: boolean;
    readonly requireStoppedChanged: boolean;
    readonly next: readonly string[];
  };
}

export interface GameSettingsErrorReport {
  readonly version: typeof GAME_SETTINGS_REPORT_VERSION;
  readonly error: {
    readonly code: GameSettingsRefusal["code"] | GameSettingsGrantRefusal["code"] | "failed";
    readonly message: string;
    readonly line?: number;
    readonly formats?: readonly GameConfigFormat[];
  };
}

export type GameSettingsReport =
  | GameSettingsFilesReport
  | GameSettingsFileReport
  | GameSettingsErrorReport;

export interface GameSettingsOptions {
  /** The file; without one, the files that could hold settings are listed. */
  readonly path?: string;
  readonly root?: GameConfigRoot;
  readonly format?: GameConfigFormat;
  /** The settings to grant, or every listed one. */
  readonly allow?: readonly string[] | "all";
  /** Settings to grant as text whatever their value looks like, also ones already granted. */
  readonly asText?: readonly string[];
  /** Whether the agent may change the file only while the game is stopped; left as it is without one. */
  readonly requireStopped?: boolean;
  /**
   * List the names without a value too, when the file's format is certain. Only for a person in the
   * terminal: a model gets their number.
   */
  readonly showEmpty?: boolean;
  /** ` --app …` and ` --env …` for the commands to run next. */
  readonly flag?: string;
  readonly services?: GameSettingsServices;
}

const version = GAME_SETTINGS_REPORT_VERSION;

/** An error the run stopped with, as this report's refusal. */
export function gameSettingsError(error: unknown): GameSettingsErrorReport | undefined {
  if (!isUserFacingError(error)) return undefined;
  return { version, error: { code: "failed", message: errorText(error) } };
}

/** Lists the game's settings files, or one file's settings, and grants the chosen ones. */
export async function gameSettings(
  deps: PhaseDeps,
  options: GameSettingsOptions = {},
): Promise<GameSettingsReport> {
  const { path, root = "data", format, showEmpty = false, flag, services } = options;
  const { allow, asText, requireStopped } = options;
  const shared = services === undefined ? {} : { services };
  if (path === undefined) {
    const files = await listGameSettingsFiles(deps, shared);
    return "code" in files ? { version, error: files } : { version, ...files };
  }
  const list = await readGameSettings(deps, {
    path,
    root,
    ...(format === undefined ? {} : { format }),
    ...shared,
  });
  if ("code" in list) return { version, error: list };
  let granted: GameSettingsGrant | undefined;
  if (allow !== undefined || asText !== undefined || requireStopped !== undefined) {
    const result = await grantGameSettings(deps, {
      path,
      root,
      list,
      ...(allow === undefined ? {} : { allow }),
      ...(asText === undefined ? {} : { asText }),
      ...(requireStopped === undefined ? {} : { requireStopped }),
      showEmpty,
      ...(flag === undefined ? {} : { flag }),
    });
    if ("code" in result) return { version, error: result };
    granted = result;
  }
  return {
    version,
    file: { root, path },
    format: list.format,
    settings: listedGameSettings(list, showEmpty).map((one) =>
      list.withoutValue.has(one.pointer) ? { ...one, empty: true as const } : one,
    ),
    hidden: list.hidden,
    withoutValue: list.withoutValue.size,
    unplaced: list.unplaced,
    ...(granted === undefined
      ? {}
      : { granted: { ...granted, added: granted.added.map(({ pointer }) => pointer) } }),
  };
}

function typeText(setting: ReportedGameSetting): string {
  const read = `${setting.access === "read" ? ", read only" : ""}${setting.empty ? ", no value" : ""}`;
  switch (setting.type) {
    case "string":
      return `text${read}`;
    case "integer":
      return `whole number${read}`;
    case "number":
      return `number${read}`;
    default:
      return `${orText(setting.text ?? ["true", "false"])}${read}`;
  }
}

const TYPE_WORDS = {
  string: "text",
  integer: "a whole number",
  number: "a number",
  boolean: "a switch",
} as const;

/** What a grant did, one line for each kind of change. */
function grantedText(path: string, granted: NonNullable<GameSettingsFileReport["granted"]>) {
  const { file, added, kept, retyped, requireStopped, requireStoppedChanged } = granted;
  const lines = [
    ...(added.length === 0
      ? []
      : [
          `Added ${plural(added.length, "setting")} to ${file}${kept.length > 0 ? `; ${kept.length} were already there` : ""}.`,
        ]),
    ...retyped.map(
      ({ pointer, from, dropped }) =>
        `${settingName(pointer)} is text of up to ${GAME_CONFIG_LIMITS.stringBytes} bytes in ${file} now, no longer ${TYPE_WORDS[from]}.${dropped.length === 0 ? "" : ` Its ${listText([...dropped])} went with that.`}`,
    ),
    ...(requireStoppedChanged
      ? [
          requireStopped
            ? `${file} now lets the dashboard change ${path} only while the game is stopped (requireStopped).`
            : `${file} now lets the dashboard change ${path} while the game runs too (no requireStopped).`,
        ]
      : []),
  ];
  if (lines.length > 0) return lines;
  const what = kept.length === 0 ? "says so" : `grants ${kept.length === 1 ? "it" : "them"}`;
  return [`${file} already ${what}. Nothing was changed.`];
}

const sizeText = (bytes: number): string =>
  bytes < 1024 ? plural(bytes, "byte") : `${Math.ceil(bytes / 1024)} KiB`;

/** Two columns, the first as wide as its longest text up to 60 characters. */
function table(rows: readonly (readonly [string, string])[]): string[] {
  const width = Math.min(60, Math.max(0, ...rows.map(([first]) => first.length)));
  return rows.map(([first, second]) => `  ${first.padEnd(width)}  ${second}`);
}

const BY_HAND =
  "write it under `writableConfigs` in opscrew/declared.yaml, or in opscrew/plan.yaml for a game in Docker";

/** The command for `file`, or `undefined` when its name isn't safe in one. */
function fileCommand(
  { root, path }: Pick<GameSettingsFile, "root" | "path">,
  flag: string,
): string | undefined {
  const word = commandWord(path);
  if (word === undefined) return undefined;
  return `opscrew game settings${flag} ${word}${root === "home" ? " --root home" : ""}`;
}

const listsEmpty = ({ settings }: GameSettingsFileReport): boolean =>
  settings.some(({ empty }) => empty === true);

/** What to run to grant some of a file's settings, or how to do it without a command. */
function grantText(report: GameSettingsFileReport, flag: string): string[] {
  const { file, format, settings, withoutValue } = report;
  const base = fileCommand(file, flag);
  if (base === undefined) {
    return [
      `OpsCrew prints no command for this file, because its name isn't safe in one. To let the dashboard edit a setting, ${BY_HAND}.`,
    ];
  }
  const withEmpty = listsEmpty(report);
  // Read again without it, the file could be another format's.
  const named = withEmpty || gameConfigFormatsOf(file.path).length > 1;
  const command = named ? `${base} --format ${format}` : base;
  const all =
    settings.length <= GAME_CONFIG_LIMITS.fieldsPerFile
      ? `\`${command}${withEmpty ? " --show-empty" : ""} --allow-all\``
      : undefined;
  const lines: string[] = [];
  if (withoutValue > 0 && !withEmpty) {
    lines.push(
      "To grant a name without a value, add --allow with the name you know, written as block/name.",
    );
  }
  if (settings.length === 0) return lines;
  const words = settings.flatMap(({ pointer, access }) => {
    const word = commandWord(settingName(pointer));
    return word === undefined ? [] : [{ word, access }];
  });
  const example = words.find(({ access }) => access === "read-write") ?? words[0];
  if (example !== undefined) {
    lines.push(
      `Let the dashboard edit one of them with \`${command} --allow ${example.word}\` (repeat --allow for more)${all === undefined ? "" : `, or all with ${all}`}.`,
    );
  } else if (all !== undefined) lines.push(`Let the dashboard edit all of them with ${all}.`);
  const unsafe = settings.length - words.length;
  if (unsafe > 0) {
    lines.push(
      `${plural(unsafe, "setting")} ${unsafe === 1 ? "has" : "have"} a name that isn't safe in a command. Never paste it into a terminal. To grant only such a setting, ${BY_HAND}.`,
    );
  }
  return lines;
}

/** The report for people; an error is its message. `flag` is for the commands it names. */
export function renderGameSettings(report: GameSettingsReport, flag = ""): string {
  if ("error" in report) return report.error.message;
  if ("files" in report) {
    const { files, more, hidden } = report;
    if (files.length === 0) {
      return "OpsCrew found no file that could hold settings. Start the game once so it writes its config, then run this again.";
    }
    const [command] = files.flatMap((file) => fileCommand(file, flag) ?? []);
    return [
      `Files that could hold settings (${files.length}):`,
      ...table(
        files.map((file) => [
          file.path,
          `${sizeText(file.size)}${file.root === "home" ? ", --root home" : ""}`,
        ]),
      ),
      ...(more ? ["There are more: OpsCrew stopped looking at its limit."] : []),
      ...(hidden > 0 ? [`${plural(hidden, "file")} with an unsafe name left out.`] : []),
      "",
      command === undefined
        ? `OpsCrew prints no command for these files, because their names aren't safe in one. To let the dashboard edit a setting, ${BY_HAND}.`
        : `See a file's settings by naming it, such as \`${command}\`.`,
    ].join("\n");
  }
  const { file, format, settings, hidden, withoutValue, unplaced, granted } = report;
  const lines = [
    settings.length === 0
      ? `${file.path} (${format}) has no setting ${withoutValue > 0 ? "with a value " : ""}that a plan can grant.`
      : `Settings in ${file.path} (${format}), ${settings.length}:`,
    ...table(settings.map((one) => [settingName(one.pointer), typeText(one)])),
    ...(hidden > 0
      ? [`${plural(hidden, "setting")} hidden: a secret, or named or shaped like one.`]
      : []),
    ...(withoutValue > 0
      ? [
          `${plural(withoutValue, "name")} without a value ${listsEmpty(report) ? "listed too" : `not shown (in the terminal, --show-empty --format ${format} lists ${withoutValue === 1 ? "it" : "them"})`}. Such a word can be part of a text that isn't a setting.`,
        ]
      : []),
    ...(unplaced > 0
      ? [`${unplaced} left out: lists, blocks, and values that no grant can name.`]
      : []),
  ];
  if (granted !== undefined) {
    lines.push("", ...grantedText(file.path, granted));
  } else {
    const how = grantText(report, flag);
    if (how.length > 0 && settings.length + withoutValue > 0) lines.push("", ...how);
  }
  return lines.join("\n");
}
