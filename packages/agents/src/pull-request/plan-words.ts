/** Two plans' differences ({@link PlanChange}) in words for a pull request, in Markdown. */
import { isIP } from "node:net";
import { upperFirst } from "@opscrew/core";
import { capped, code } from "./markdown";
import { type ItemStep, isTree, leavesOf, type PlanChange } from "./plan-changes";
import {
  ACCESS_FIELDS,
  FIELD_ORDER,
  ITEM_LABELS,
  ITEM_SETTING_LABELS,
  MOVE_LABELS,
  RECORD_FIELDS,
  RECORD_NAMES,
  SETTING_LABELS,
} from "./plan-labels";

/** What the words need from outside. */
export interface WordsOptions {
  /** Masks what looks like a secret; a value it changes isn't shown at all. */
  redact: (text: string) => string;
  /** A service's name by its kind (`PostgreSQL`); `undefined` for one nobody knows. */
  serviceTitle: (kind: string) => string | undefined;
  /** The most values listed in one line. */
  most: number;
  /** The most environment variables listed in one line; {@link most} when absent. */
  names?: number;
}

/** A plan's changes in words, each a line without its `- `. */
export interface PlanWords {
  /** The environment variables added, removed and changed, in that order. */
  variables: string[];
  settings: string[];
  /** Whether OpsCrew's own records in the plan changed. */
  records: boolean;
  /** The names of the variables added and removed, and how many changed otherwise. */
  added: string[];
  removed: string[];
  changed: string[];
}

/** The fields compared as a whole: one line says each, whatever differs inside. */
export const WHOLE_FIELDS: readonly string[] = [...Object.keys(MOVE_LABELS), "cost.monthly"];

const VARIABLES = "app.env[]";

/** The last word of fields whose value is somebody's, or opens something: never shown. */
const PRIVATE_WORD =
  /(?:^|[a-z])(?:address|addresses|ip|ips|cidr|cidrs|email|emails|user|users|username|key|token|secret|password|url|endpoint|host)$/i;
/** The names of accounts and of things in them, which no reader of a repository needs. */
const PRIVATE_ID = /(?:account|zone|project|vpc|vnet|certificate|tenant|subscription)Id$/i;
/** Fields {@link PRIVATE_WORD} would hide although their value is a name the repository has. */
const PUBLIC_FIELDS = /^(?:app\.key|cicd\.(?:host|registryHost)|services\[\]\.variables\..*)$/;
/** Names with values of the user's own behind them: only the name is shown. */
const FREE_VALUES = /^companions\[\]\.env\.|^target\.ingressAnnotations\./;

const under = (field: string, prefix: string) =>
  field === prefix || field.startsWith(`${prefix}.`) || field.startsWith(`${prefix}[`);

const lastPart = (field: string) => field.replace(/\[\]$/, "").split(".").at(-1) ?? field;

/** Whether the value of `field` is never shown, whatever it is. */
function isPrivateField(field: string): boolean {
  if (PUBLIC_FIELDS.test(field)) return false;
  if (FREE_VALUES.test(field) || field === "target.pins.existingDb") return true;
  const name = lastPart(field);
  return PRIVATE_WORD.test(name) || PRIVATE_ID.test(name);
}

/** Whether `text` holds an IP address, an email address, a login or a user's folder, wherever. */
function looksPrivate(text: string): boolean {
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(text)) return true;
  // A hosting account's or server's folder has its user's name in it.
  if (/(?:^|[^\w.-])\/(?:home\d*|Users)\/[^\s/]/.test(text)) return true;
  if ((text.match(/(?<![\d.])\d+(?:\.\d+){3}(?![\d.])/g) ?? []).some((ip) => isIP(ip) !== 0)) {
    return true;
  }
  // An IPv6 address, also with a name before it, a port or a path after it.
  return text
    .split(/[\s,;"'()[\]{}=/|]+/)
    .some((part) =>
      [part, part.replace(/:$/, ""), part.replace(/^[^:]*:/, ""), part.replace(/:\d+$/, "")].some(
        (each) => isIP(each) !== 0,
      ),
    );
}

function isPrivateValue(value: unknown, redact: (text: string) => string): boolean {
  if (Array.isArray(value)) return value.some((each) => isPrivateValue(each, redact));
  if (isTree(value)) return Object.values(value).some((each) => isPrivateValue(each, redact));
  return typeof value === "string" && (looksPrivate(value) || redact(value) !== value);
}

const UNITS: readonly (readonly [RegExp, string, string])[] = [
  [/Seconds$/, "second", "seconds"],
  [/Minutes$/, "minute", "minutes"],
  [/Hours$/, "hour", "hours"],
  [/Days$/, "day", "days"],
];

function numberText(value: number, name: string): string {
  if (/Mb$/.test(name) || name === "memoryMb") {
    return value >= 1024 && value % 1024 === 0 ? `${value / 1024} GB` : `${value} MB`;
  }
  if (/Gb$/.test(name)) return `${value} GB`;
  if (/Percent$/.test(name)) return `${value}%`;
  const unit = UNITS.find(([pattern]) => pattern.test(name));
  return unit === undefined ? `${value}` : `${value} ${value === 1 ? unit[1] : unit[2]}`;
}

/** A value of `field` that may be shown. */
function valueText(value: unknown, field: string, most: number): string {
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value === "number") {
    // `observability.beszel.memoryMb.hub` has its unit in the name before.
    const names = field.split(".");
    const named = names.at(-2)?.endsWith("Mb") === true ? (names.at(-2) as string) : names.at(-1);
    return numberText(value, named ?? field);
  }
  if (Array.isArray(value)) {
    return capped(
      value.map((each) => valueText(each, field, most)),
      most,
    );
  }
  return code(typeof value === "string" ? value : JSON.stringify(value));
}

/** The variable's name in `companions[bot].env.NAME`. */
const afterEnv = (path: string) => path.slice(path.indexOf("].env.") + "].env.".length);

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Who a list of address ranges lets in. */
function accessText(value: unknown): string {
  const ranges = Array.isArray(value) ? value : [];
  if (ranges.length === 0) return "closed to every address";
  if (ranges.some((range) => /\/0$/.test(String(range)))) return "open to every address";
  return `limited to ${count(ranges.length, "address range")}`;
}

function accessChange({ was, is }: PlanChange): string {
  const before = accessText(was);
  const now = accessText(is);
  return before === now ? `${now}, which changed` : `${now} (before: ${before})`;
}

const money = (value: unknown): string => {
  const { amount, currency } = (value ?? {}) as { amount?: unknown; currency?: unknown };
  return typeof amount === "number" ? `${amount.toFixed(2)} ${currency}` : "unknown";
};

/** Whether `field` is OpsCrew's own record. */
export function isRecordField(field: string): boolean {
  if (under(field, "cost.monthly")) return false;
  return (
    RECORD_FIELDS.some((prefix) => under(field, prefix)) || RECORD_NAMES.includes(lastPart(field))
  );
}

/** What an added or removed object has in it: `` `keep` 7, `every` `daily` ``. */
function insideText(
  value: unknown,
  place: { field: string; path: string },
  skip: readonly string[],
  options: WordsOptions,
): string {
  const variables: string[] = [];
  const parts: string[] = [];
  for (const leaf of leavesOf(value, place)) {
    const name = leaf.path.slice(place.path.length).replace(/^\./, "");
    if (skip.includes(name) || isRecordField(leaf.field)) continue;
    if (name === "enabled") {
      if (leaf.value === false) parts.push("turned off");
      continue;
    }
    if (leaf.field.startsWith("companions[].env.")) {
      variables.push(code(afterEnv(leaf.path)));
      continue;
    }
    const label = ITEM_SETTING_LABELS[leaf.field] ?? code(name);
    const hidden =
      typeof leaf.value !== "boolean" &&
      (isPrivateField(leaf.field) || isPrivateValue(leaf.value, options.redact));
    parts.push(hidden ? label : `${label} ${valueText(leaf.value, leaf.field, options.most)}`);
  }
  if (variables.length > 0) parts.push(`variables ${capped(variables, options.most)}`);
  return capped(parts, Math.min(options.most, 6));
}

/** What `change` did to its field: `512 MB → 1 GB`, `turned on`, `changed` for a private one. */
function changeText(change: PlanChange, options: WordsOptions): string {
  const { field, was, is, list } = change;
  if (ACCESS_FIELDS.has(field)) return accessChange(change);
  if (field === "cost.monthly") return `${money(was)} → ${money(is)}`;
  if (typeof (is ?? was) === "boolean") return is === true ? "turned on" : "turned off";
  const hidden =
    isPrivateField(field) ||
    isPrivateValue(was, options.redact) ||
    isPrivateValue(is, options.redact);
  const text = (value: unknown) => valueText(value, field, options.most);
  if (list !== undefined) {
    const { added, removed } = list;
    // A command's words mean something only in their order.
    if (!hidden && /\.(?:command|entrypoint)$/.test(field)) {
      const line = (value: unknown) => (Array.isArray(value) ? value.join(" ") : undefined);
      return valueChange(line(was), line(is), (value) => code(String(value)));
    }
    if (added.length + removed.length === 0) return "order changed";
    const part = (word: string, values: readonly unknown[]) =>
      values.length === 0 ? [] : [hidden ? `${values.length} ${word}` : `${word} ${text(values)}`];
    return [...part("added", added), ...part("removed", removed)].join(", ");
  }
  if (isTree(is ?? was)) {
    const inner = insideText(is ?? was, change, [], options);
    return `${is === undefined ? "removed" : "added"}${inner === "" ? "" : ` (${inner})`}`;
  }
  if (!hidden) return valueChange(was, is, text);
  return was === undefined ? "set" : is === undefined ? "removed" : "changed";
}

function valueChange(was: unknown, is: unknown, text: (value: unknown) => string): string {
  if (was === undefined) return text(is);
  return is === undefined ? `removed (was ${text(was)})` : `${text(was)} → ${text(is)}`;
}

/** What a move that OpsCrew makes in steps did: started, went on, was ended. */
function moveText({ was, is }: PlanChange): string {
  const step = (value: unknown) =>
    isTree(value) && typeof value.step === "string" ? code(value.step) : undefined;
  if (is === undefined) return "finished or ended";
  const now = step(is);
  if (was === undefined) return now === undefined ? "started" : `started (step ${now})`;
  const before = step(was);
  return now === undefined || before === now ? "goes on" : `step ${before} → ${now}`;
}

/** `PostgreSQL` `17` (`db`): a service by what it is; another item by what names it. */
function itemName(step: ItemStep, options: WordsOptions): string {
  const item = (step.is ?? step.was) as Record<string, unknown>;
  if (step.key === undefined) return "";
  const title =
    step.field === "services[]" && typeof item.kind === "string"
      ? options.serviceTitle(item.kind)
      : undefined;
  if (title === undefined) {
    return isPrivateValue(step.key, options.redact) ? "" : code(step.key);
  }
  const version = typeof item.version === "string" ? ` ${code(item.version)}` : "";
  return `${title}${version} (${code(step.key)})`;
}

/** The line of a whole added or removed item. */
function itemLine(change: PlanChange, step: ItemStep, options: WordsOptions): string {
  const label = ITEM_LABELS[step.field] ?? code(step.field.replace(/\[\]$/, ""));
  const verb = change.is === undefined ? "removed" : "added";
  const name = itemName(step, options);
  const item = change.is ?? change.was;
  // What is gone needs no more than its name.
  const inner =
    change.is === undefined && name !== ""
      ? ""
      : insideText(item, change, keyFields(item, step), options);
  const said = [name, inner].filter((part) => part !== "").join(", ");
  return `**${upperFirst(label)} ${verb}:** ${said === "" ? "one without a name" : said}`;
}

/** The fields an item's name already says. */
function keyFields(item: unknown, step: ItemStep): string[] {
  const parts = step.key?.split("/") ?? [];
  const said = Object.entries(isTree(item) ? item : {})
    .filter(([, value]) => parts.includes(String(value)))
    .map(([name]) => name);
  return step.field === "services[]" ? [...said, "kind", "version"] : said;
}

const SOURCES: Readonly<Record<string, string>> = {
  generated: "made by OpsCrew",
  derived: "filled in by OpsCrew",
};

/** `` `NAME` (secret, needed for the build) ``: a variable and what kind it is, never its value. */
function variableText(item: unknown, key: string | undefined): string {
  const variable = (isTree(item) ? item : {}) as Record<string, unknown>;
  const source = SOURCES[String(variable.source)];
  const kinds = [
    variable.secret === false ? "plain" : "secret",
    ...(source === undefined ? [] : [source]),
    ...(variable.buildArg === true || variable.buildSecret === true
      ? ["needed for the build"]
      : []),
    ...(variable.optional === true ? ["optional"] : []),
  ];
  return `${code(key ?? "")} (${kinds.join(", ")})`;
}

/** What changed about a variable the app keeps. */
function attributeText({ field, is }: PlanChange): string {
  switch (lastPart(field)) {
    case "secret":
      return is === false ? "no longer secret" : "now secret";
    case "source":
      return `now ${SOURCES[String(is)] ?? "set by you"}`;
    case "optional":
      return is === true ? "now optional" : "now needed";
    case "buildArg":
    case "buildSecret":
      return is === true ? "now needed for the build" : "no longer needed for the build";
    default:
      return `${code(lastPart(field))} changed`;
  }
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), item]);
  return groups;
}

const orderOf = (field: string): number => {
  if (field in MOVE_LABELS) return -1;
  const at = FIELD_ORDER.findIndex((prefix) => under(field, prefix));
  return at === -1 ? FIELD_ORDER.length : at;
};

/** `changes` in words: every one is in a line, by its label or else its path, or is a record. */
export function planWords(changes: readonly PlanChange[], options: WordsOptions): PlanWords {
  const variables = changes.filter(({ field }) => under(field, VARIABLES));
  const rest = changes.filter(({ field }) => !under(field, VARIABLES));
  const settings = rest.filter(({ field }) => !isRecordField(field));

  const whole = variables.filter(({ field }) => field === VARIABLES);
  const added = whole.filter(({ is }) => is !== undefined);
  const removed = whole.filter(({ is }) => is === undefined);
  const edited = groupBy(
    variables.filter(({ field }) => field !== VARIABLES),
    ({ items }) => items[0]?.key ?? "",
  );
  const line = (verb: string, parts: readonly string[]) =>
    parts.length === 0
      ? []
      : [`**Environment variables ${verb}:** ${capped(parts, options.names ?? options.most)}`];
  const keyOf = ({ items }: PlanChange) => items[0]?.key ?? "";

  // What changed inside one item of a list is one line; an item of its own that came or went, too.
  const lineOf = (change: PlanChange) =>
    change.items.length === 0 || change.field === change.items[0]?.field
      ? `${settings.indexOf(change)}`
      : (change.items[0]?.path ?? "");
  const lines = [...groupBy(settings, lineOf).values()]
    .sort(([a], [b]) => orderOf(a?.field ?? "") - orderOf(b?.field ?? ""))
    .map((group) => settingLine(group, options));
  return {
    variables: [
      ...line(
        "added",
        added.map((change) => variableText(change.is, keyOf(change))),
      ),
      ...line(
        "removed",
        removed.map((change) => code(keyOf(change))),
      ),
      ...line(
        "changed",
        [...edited].map(([name, group]) => {
          const how = [...new Set(group.map(attributeText))];
          return `${code(name)} (${how.join(", ")})`;
        }),
      ),
    ],
    settings: lines,
    records: rest.length > settings.length,
    added: added.map(keyOf),
    removed: removed.map(keyOf),
    changed: [...edited.keys()],
  };
}

/** The line of one setting, or of all that changed about one item of a list. */
function settingLine(group: readonly PlanChange[], options: WordsOptions): string {
  const [first] = group as [PlanChange, ...PlanChange[]];
  const [step] = first.items;
  if (step === undefined) {
    const move = MOVE_LABELS[first.field];
    if (move !== undefined) return `**${move}:** ${moveText(first)}`;
    return `**${SETTING_LABELS[first.field] ?? code(first.path)}:** ${changeText(first, options)}`;
  }
  if (first.field === step.field) return itemLine(first, step, options);
  const label = ITEM_LABELS[step.field] ?? code(step.field.replace(/\[\]$/, ""));
  const name =
    step.key === undefined || isPrivateValue(step.key, options.redact) ? "" : ` ${code(step.key)}`;
  const parts = group.map((change) => {
    const inner = change.path.slice(step.path.length).replace(/^\./, "");
    const what = change.field.startsWith("companions[].env.")
      ? `variable ${code(afterEnv(change.path))}`
      : (ITEM_SETTING_LABELS[change.field] ??
        code(isPrivateValue(inner, options.redact) ? change.field : inner));
    return `${what} ${changeText(change, options)}`;
  });
  return `**${label}${name}:** ${capped(parts, options.most)}`;
}
