/**
 * Grants chosen settings of a game's file by name (feature 089, spec FR-8983 and FR-8984): it adds
 * them, with their types, to the list of config files in the app's declaration, or for a Docker
 * game in its plan, where those grants come from. Nothing on the server changes: the next plan
 * lists each setting, and the user approves it by its hash as before.
 */

import { readFile } from "node:fs/promises";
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
import { type Document, isMap, isSeq, type Node, parseDocument, YAMLSeq } from "yaml";
import type { PhaseDeps } from "../context";
import { settingName, settingPointer } from "./command";
import { type GameSetting, type GameSettingsList, listedGameSettings } from "./list";

/** What a grant changed. */
export interface GameSettingsGrant {
  /** The file it was written to, from the project's folder. */
  readonly file: string;
  /** The settings it added. */
  readonly added: readonly GameSetting[];
  /** Chosen settings the file had already granted, left as they are. */
  readonly kept: readonly string[];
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
  readonly allow: readonly string[] | "all";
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
  fields: readonly GameSetting[],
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
  if (index < 0) list.add(entryNode(doc, entry, fields));
  else {
    const own = doc.getIn([...at, index, "fields"], true);
    if (isSeq(own)) for (const field of fields) own.add(flowNode(doc, field));
  }
}

const parse = {
  declared: (value: unknown) => DeclaredAppSchema.safeParse(value),
  plan: (value: unknown) => DeployPlanSchema.safeParse(value),
} satisfies Partial<Record<ArtifactKind, unknown>>;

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

/** The settings `allow` names in `list`, or why one can't be granted. */
function chosen(
  { path, list, allow, showEmpty = false }: GrantGameSettingsOptions,
  redact: (text: string) => string,
): readonly GameSetting[] | GameSettingsGrantRefusal {
  if (allow === "all") return listedGameSettings(list, showEmpty);
  const wanted = [...new Set(allow.map(settingPointer))];
  const all = [...list.settings, ...list.withoutValue.values()];
  const missing = wanted.filter((one) => !all.some(({ pointer }) => pointer === one));
  if (missing.length > 0) {
    return {
      code: "not-listed",
      message: `${path} has no setting ${listText(missing.map(settingName).map(redact))} that a plan can grant. Run the command without --allow to see the ones it has. Nothing was changed.`,
    };
  }
  return all.filter(({ pointer }) => wanted.includes(pointer));
}

/** Grants settings of one file, as `opscrew game settings <file> --allow` does. */
export async function grantGameSettings(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  options: GrantGameSettingsOptions,
): Promise<GameSettingsGrant | GameSettingsGrantRefusal> {
  const { path, root = "data", list, flag = "" } = options;
  const settings = chosen(options, (text) => deps.redactor.redact(text));
  if ("code" in settings) return settings;
  if (settings.length === 0) {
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
  const has = (pointer: string) => now?.fields.some((field) => field.pointer === pointer) === true;
  const added = settings.filter(({ pointer }) => !has(pointer));
  const kept = settings.map(({ pointer }) => pointer).filter(has);
  const total = (now?.fields.length ?? 0) + added.length;
  if (total > GAME_CONFIG_LIMITS.fieldsPerFile) {
    return notGranted(
      `That makes ${total} settings of ${path}, and a plan grants at most ${GAME_CONFIG_LIMITS.fieldsPerFile} of one file. Choose the ones you need with --allow.`,
    );
  }
  if (added.length === 0) return { file, added, kept, next: [] };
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
  };
  addToDocument(doc, place.at, place.entries, entry, index, added);
  const checked = parse[place.kind](doc.toJS());
  if (!checked.success) {
    const [first] = checked.error.issues;
    return notGranted(
      deps.redactor.redact(
        `The plan's checks refuse that grant: ${first?.message ?? "it isn't valid"}.`,
      ),
    );
  }
  await writeFileAtomic(place.file, doc.toString({ lineWidth: 0 }), { mode: 0o666 });
  return { file, added, kept, next: place.next };
}
