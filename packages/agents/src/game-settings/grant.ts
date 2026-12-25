/**
 * Grants chosen settings of a game's file by name (feature 089, spec FR-8983 and FR-8984): it adds
 * them, with their types, to the list of config files in the app's declaration, or for a Docker
 * game in its plan, where those grants come from. Nothing on the server changes: the next plan
 * lists each setting, and the user approves it by its hash as before.
 */

import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { listText, toPosixRelative, writeFileAtomic } from "@opscrew/core";
import {
  type ArtifactKind,
  DeclaredAppSchema,
  type DeployPlan,
  DeployPlanSchema,
  GAME_CONFIG_LIMITS,
  type GameConfigRoot,
  type GameServerWritableConfig,
  gameConfigRoot,
  gameServerAgentOf,
  linuxGsmOf,
  readArtifact,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import { GAME_CONFIG_TEXT_FORMATS } from "@opscrew/server-agent";
import { type Document, isMap, isSeq, type Node, parseDocument, YAMLSeq } from "yaml";
import type { PhaseDeps } from "../context";
import { settingName, settingPointer } from "./command";
import { asTextSetting, type GameSetting, type GameSettingsList, listedGameSettings } from "./list";

/** A setting whose grant became one for text. */
export interface RetypedSetting {
  readonly pointer: string;
  /** The type it was granted as. */
  readonly from: GameSetting["type"];
  /** The limits of that type, which went with it: `min` and `max`, or a switch's `text`. */
  readonly dropped: readonly string[];
}

/** What a grant changed. */
export interface GameSettingsGrant {
  /** The file it was written to, from the project's folder. */
  readonly file: string;
  /** The settings it added. */
  readonly added: readonly GameSetting[];
  /** Chosen settings the file had already granted, left as they are. */
  readonly kept: readonly string[];
  /** The settings that were granted with another type and are text now. */
  readonly retyped: readonly RetypedSetting[];
  /** Whether the file's entry now says to change it only while the game is stopped. */
  readonly requireStopped: boolean;
  /** Whether this run changed that. */
  readonly requireStoppedChanged: boolean;
  /** What to run so that the grant takes effect. */
  readonly next: readonly string[];
}

export interface GameSettingsGrantRefusal {
  readonly code: "not-listed" | "not-granted";
  readonly message: string;
}

export const isGameSettingsGrantRefusal = (
  result: GameSettingsGrant | GameSettingsGrantRefusal,
): result is GameSettingsGrantRefusal => "code" in result;

export interface GrantGameSettingsOptions {
  readonly path: string;
  readonly root?: GameConfigRoot;
  /** The file's settings, as `readGameSettings` listed them. */
  readonly list: GameSettingsList;
  /** The pointers to grant, with or without their leading `/`, a name without a value among them, or every listed setting. */
  readonly allow?: readonly string[] | "all";
  /** Pointers to grant as text whatever their value looks like, also ones already granted. */
  readonly asText?: readonly string[];
  /** Whether the agent may change the file only while the game is stopped; left as it is without one. */
  readonly requireStopped?: boolean;
  /** With `all`: the names without a value too, when the list may show them. */
  readonly showEmpty?: boolean;
  /** ` --app …` and ` --env …` for the commands to run next. */
  readonly flag?: string;
}

const notGranted = (message: string): GameSettingsGrantRefusal => ({
  code: "not-granted",
  message: `${message} Nothing was changed.`,
});

/** `fields` as YAML shows them best: one line per field. */
function flowNode(doc: Document, value: unknown): Node {
  const node: Node = doc.createNode(value);
  if (isMap(node)) node.flow = true;
  return node;
}

/** The entry for a file, its fields one to a line. */
function entryNode(
  doc: Document,
  entry: Record<string, unknown>,
  fields: readonly GameSetting[],
): Node {
  const node: Node = doc.createNode(entry);
  const list = new YAMLSeq<Node>();
  for (const field of fields) list.add(flowNode(doc, field));
  if (isMap(node)) node.set("fields", list);
  return node;
}

/** Adds to the list at `at` in `doc`, which keeps its comments and everything else. */
function addToDocument(
  doc: Document,
  at: readonly string[],
  before: readonly GameServerWritableConfig[],
  entry: Record<string, unknown>,
  index: number,
  change: {
    readonly added: readonly GameSetting[];
    readonly retyped: ReadonlyMap<string, GameSetting>;
    readonly requireStopped: boolean | undefined;
  },
): void {
  if (!isSeq(doc.getIn(at, true))) {
    // The grants the plan has go in too: the declared list takes the place of the plan's.
    const list = new YAMLSeq<Node>();
    for (const one of before) {
      const { fields: own, ...rest } = one as { fields?: readonly GameSetting[] };
      list.add(own === undefined ? doc.createNode(one) : entryNode(doc, rest, own));
    }
    doc.setIn(at, list);
  }
  const list = doc.getIn(at, true);
  if (!isSeq(list)) return;
  if (index < 0) {
    list.add(entryNode(doc, entry, change.added));
    return;
  }
  const own = list.get(index, true);
  if (!isMap(own)) return;
  if (change.requireStopped === true) own.set("requireStopped", true);
  if (change.requireStopped === false) own.delete("requireStopped");
  const fields = own.get("fields", true);
  if (!isSeq(fields)) return;
  for (const field of fields.items) {
    const text = isMap(field) ? change.retyped.get(String(field.get("pointer"))) : undefined;
    if (!isMap(field) || text === undefined) continue;
    for (const limit of LIMITS) field.delete(limit);
    field.set("type", text.type);
    field.set("maxLength", GAME_CONFIG_LIMITS.stringBytes);
  }
  for (const field of change.added) fields.add(flowNode(doc, field));
}

/** The limits only a number or a switch has. */
const LIMITS = ["min", "max", "text"] as const;

const parse = {
  declared: (value: unknown) => DeclaredAppSchema.safeParse(value),
  plan: (value: unknown) => DeployPlanSchema.safeParse(value),
} satisfies Partial<Record<ArtifactKind, unknown>>;

/** The value at `at` in a parsed file. */
const readConfigs = (data: unknown, at: readonly string[]): unknown =>
  at.reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], data);

/** Where the app's grants are written, the ones there now, and what must be there beside them. */
interface GrantPlace {
  readonly kind: "declared" | "plan";
  readonly file: string;
  readonly at: readonly string[];
  readonly entries: readonly GameServerWritableConfig[];
  /** Values to set first, where the file has none. */
  readonly needs: readonly { readonly at: readonly string[]; readonly value: unknown }[];
  readonly next: readonly string[];
}

async function placeOf(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  flag: string,
): Promise<GrantPlace | GameSettingsGrantRefusal> {
  const { files } = deps.paths;
  const planned = plan.gameServer?.agent?.writableConfigs ?? [];
  const provision = `Run \`opscrew provision${flag}\`: it shows the plan with each setting, and changes the server only after you approve it.`;
  const linuxgsm = linuxGsmOf(plan);
  if (linuxgsm === undefined) {
    const actions = gameServerAgentOf(plan)?.allowedActions ?? [];
    return {
      kind: "plan",
      file: files.plan,
      at: ["gameServer", "agent", "writableConfigs"],
      entries: planned,
      needs: actions.includes("config-edit")
        ? []
        : [{ at: ["gameServer", "agent", "allowedActions"], value: [...actions, "config-edit"] }],
      next: [provision],
    };
  }
  const declared = await readOptionalArtifact("declared", files.declared);
  const next = [`Run \`opscrew design${flag}\` to take the grant into the plan.`, provision];
  const agent = declared?.game?.agent;
  if (agent !== undefined) {
    if (!("allowedActions" in agent)) {
      return notGranted(
        `${toPosixRelative(deps.paths.root, files.declared)} turns the game agent off (game.agent: { enabled: false }), and the agent is what edits the settings. Remove that, then try again.`,
      );
    }
    return {
      kind: "declared",
      file: files.declared,
      at: ["game", "agent", "writableConfigs"],
      entries: agent.writableConfigs ?? [],
      needs: agent.allowedActions.includes("config-edit")
        ? []
        : [
            {
              at: ["game", "agent", "allowedActions"],
              value: [...agent.allowedActions, "config-edit"],
            },
          ],
      next,
    };
  }
  const { portOffset: _portOffset, ...own } = linuxgsm;
  return {
    kind: "declared",
    file: files.declared,
    at: ["game", "writableConfigs"],
    entries: declared?.game?.writableConfigs ?? planned,
    needs: [
      ...(declared === undefined ? [{ at: ["schemaVersion"], value: 1 }] : []),
      ...(declared?.game?.runtime === undefined
        ? [{ at: ["game", "runtime"], value: "linuxgsm" }]
        : []),
      ...(declared?.game?.linuxgsm === undefined ? [{ at: ["game", "linuxgsm"], value: own }] : []),
    ],
    next,
  };
}

/** The settings `allow` and `asText` name in `list`, or why one can't be granted. */
function chosen(
  { path, list, allow = [], asText = [], showEmpty = false }: GrantGameSettingsOptions,
  redact: (text: string) => string,
): readonly GameSetting[] | GameSettingsGrantRefusal {
  const texts = new Set(asText.map(settingPointer));
  const listed = allow === "all" ? listedGameSettings(list, showEmpty) : [];
  const wanted = new Set([
    ...(allow === "all" ? listed.map(({ pointer }) => pointer) : allow.map(settingPointer)),
    ...texts,
  ]);
  const all = [...list.settings, ...list.withoutValue.values()];
  const missing = [...wanted].filter((one) => !all.some(({ pointer }) => pointer === one));
  if (missing.length > 0) {
    return {
      code: "not-listed",
      message: `${path} has no setting ${listText(missing.map(settingName).map(redact))} that a plan can grant. Run the command with only the file to see the ones it has. Nothing was changed.`,
    };
  }
  const found = all.filter(({ pointer }) => wanted.has(pointer));
  const typed = found.filter(({ pointer, type }) => texts.has(pointer) && type !== "string");
  if (typed.length > 0 && !GAME_CONFIG_TEXT_FORMATS.has(list.format)) {
    const names = listText(typed.map(({ pointer }) => redact(settingName(pointer))));
    return notGranted(
      `--as-text can't make a text of ${names}: in a ${list.format} file a value has a type of its own, and a text in place of a number or a switch can change what the game reads. Use --allow, which grants ${typed.length === 1 ? "it" : "them"} with the type in the file.`,
    );
  }
  return found.map((one) => (texts.has(one.pointer) ? asTextSetting(one) : one));
}

/** What refuses a file nothing is granted of yet, when only its own option was given. */
const nothingGranted = (file: string, path: string): GameSettingsGrantRefusal =>
  notGranted(
    `${file} grants no setting of ${path} yet. Add --allow with the settings to grant, or --allow-all, then try again.`,
  );

/** Grants settings of one file, and changes their entry, as `opscrew game settings <file>` does. */
export async function grantGameSettings(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  options: GrantGameSettingsOptions,
): Promise<GameSettingsGrant | GameSettingsGrantRefusal> {
  const { path, root = "data", list, flag = "" } = options;
  const settings = chosen(options, (text) => deps.redactor.redact(text));
  if ("code" in settings) return settings;
  const onlyEntry = options.allow === undefined && options.asText === undefined;
  if (settings.length === 0 && !onlyEntry) {
    return notGranted(`${path} has no setting that a plan can grant.`);
  }
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const place = await placeOf(deps, plan, flag);
  if ("code" in place) return place;
  const file = toPosixRelative(deps.paths.root, place.file);
  const index = place.entries.findIndex(
    (entry) => entry.path === path && gameConfigRoot(entry) === root,
  );
  const now = place.entries[index];
  if (now !== undefined && !("fields" in now)) {
    return notGranted(
      `${file} already grants keys of ${path} with allowedKeys, and a file is granted in one way. Remove that entry, then try again.`,
    );
  }
  if (now !== undefined && now.format !== list.format) {
    return notGranted(
      `${file} already grants settings of ${path} as ${now.format}, not ${list.format}. Pass --format ${now.format}, or remove that entry, then try again.`,
    );
  }
  if (now === undefined && onlyEntry) return nothingGranted(file, path);
  const has = (pointer: string) => now?.fields.some((field) => field.pointer === pointer) === true;
  const added = settings.filter(({ pointer }) => !has(pointer));
  const texts = new Set((options.asText ?? []).map(settingPointer));
  const retype = (now?.fields ?? []).filter(
    ({ pointer, type }) => texts.has(pointer) && type !== "string",
  );
  const retyped = retype.map((field) => ({
    pointer: field.pointer,
    from: field.type,
    dropped: LIMITS.filter((limit) => limit in field),
  }));
  const kept = settings
    .map(({ pointer }) => pointer)
    .filter((pointer) => has(pointer) && !retype.some((field) => field.pointer === pointer));
  const before = now?.requireStopped === true;
  const requireStopped = options.requireStopped ?? before;
  const result = {
    file,
    added,
    kept,
    retyped,
    requireStopped,
    requireStoppedChanged: requireStopped !== before,
  };
  const total = (now?.fields.length ?? 0) + added.length;
  if (total > GAME_CONFIG_LIMITS.fieldsPerFile) {
    return notGranted(
      `That makes ${total} settings of ${path}, and a plan grants at most ${GAME_CONFIG_LIMITS.fieldsPerFile} of one file. Choose the ones you need with --allow.`,
    );
  }
  if (added.length + retyped.length === 0 && !result.requireStoppedChanged) {
    return { ...result, next: [] };
  }
  const text = await readFile(place.file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const doc = parseDocument(text);
  for (const need of place.needs) doc.setIn(need.at, doc.createNode(need.value));
  const entry = {
    ...(root === "home" ? { root } : {}),
    path,
    format: list.format,
    ...(requireStopped ? { requireStopped } : {}),
  };
  const texted = new Map(retype.map((field) => [field.pointer, asTextSetting(field)]));
  addToDocument(doc, place.at, place.entries, entry, index, {
    added,
    retyped: texted,
    requireStopped: result.requireStoppedChanged ? requireStopped : undefined,
  });
  const byHand = notGranted(
    `${file} holds the entry of ${path} in a form this command can't change by itself, such as with a YAML anchor (&name and *name). Change it by hand.`,
  );
  let changed: unknown;
  try {
    changed = doc.toJS();
  } catch {
    // The change took away an anchor (&name) that something else in the file still names.
    return byHand;
  }
  const checked = parse[place.kind](changed);
  if (!checked.success) {
    const [first] = checked.error.issues;
    return notGranted(
      deps.redactor.redact(
        `The plan's checks refuse that grant: ${first?.message ?? "it isn't valid"}.`,
      ),
    );
  }
  // An entry written with YAML's anchors can stand in more places than one, or can't be changed here.
  const fields = [...(now?.fields ?? []).map((one) => texted.get(one.pointer) ?? one), ...added];
  const { requireStopped: stopped, ...own } = { ...entry, ...now };
  const keeps = result.requireStoppedChanged ? requireStopped || undefined : stopped;
  const wanted = { ...own, ...(keeps === undefined ? {} : { requireStopped: keeps }), fields };
  const entries = place.entries.map((one, at) => (at === index ? wanted : one));
  if (index < 0) entries.push(wanted);
  if (!isDeepStrictEqual(readConfigs(checked.data, place.at), entries)) {
    return byHand;
  }
  const written = doc.toString({ lineWidth: 0 });
  await writeFileAtomic(
    place.file,
    text.includes("\r\n") ? written.replace(/\r?\n/g, "\r\n") : written,
    { mode: 0o666 },
  );
  return { ...result, next: place.next };
}
