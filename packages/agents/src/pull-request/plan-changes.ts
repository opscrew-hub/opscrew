/**
 * What differs between two plans, as typed changes: no wording, no labels, no secrets rule (see
 * `plan-words.ts`). It knows nothing of the plan's fields beyond how an item of a list is told from
 * the others, so a field the plan gets later is compared as well.
 */

type Tree = Readonly<Record<string, unknown>>;

/** A list item on the way to a change, by what tells it from the list's others. */
export interface ItemStep {
  /** The list's field, as the schema names it: `services[]`. */
  field: string;
  /** Where the item is: `services[db]`. */
  path: string;
  /** What tells the item from the others: `db`; `undefined` when only its whole content does. */
  key: string | undefined;
  /** The item in the base and in the branch, when it is there. */
  was: unknown;
  is: unknown;
}

/** One difference between two plans. */
export interface PlanChange {
  /** The field as the schema names it, with `[]` for a list's item: `services[].memoryMb`. */
  field: string;
  /** Where it is: `services[db].memoryMb`. */
  path: string;
  /** The list items it is in, the outermost first; a whole added or removed item is the last one. */
  items: readonly ItemStep[];
  /** The value in the base; `undefined` when it is new. */
  was: unknown;
  /** The value in the branch; `undefined` when it is gone. */
  is: unknown;
  /** What a list of plain values gained and lost; both are empty when only its order changed. */
  list?: { added: readonly unknown[]; removed: readonly unknown[] };
}

/** The fields that tell an item of a list from the others, tried in this order. */
const KEYS: readonly (readonly string[])[] = [
  ["name"],
  ["id"],
  ["setting", "server", "service"],
  ["device", "service"],
  ["app", "port", "protocol"],
  ["port", "protocol"],
  ["worker"],
  ["target"],
  ["file"],
  ["path"],
  ["pointer"],
  ["lgsm"],
  ["guardrail"],
  ["metric"],
  ["runs"],
  ["item"],
  ["service"],
  ["kind"],
  ["command"],
];

export const isTree = (value: unknown): value is Tree =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `value` as text that two equal values share, whatever order their keys have. */
function textOf(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    isTree(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)))
      : inner,
  );
}

const same = (a: unknown, b: unknown): boolean => a === b || textOf(a) === textOf(b);

/** An item's key by `fields`, its parts as text; `undefined` when it has none of them. */
function keyOf(item: Tree, fields: readonly string[]): string | undefined {
  const parts = fields.map((field) => item[field]).filter((part) => part !== undefined);
  const first = item[fields[0] as string];
  if (first === undefined || parts.some((part) => typeof part === "object")) return undefined;
  return parts.join("/");
}

/** The items of `lists` by the first of {@link KEYS} that tells every list's items apart. */
function byKey(lists: readonly (readonly Tree[])[]): Map<string, Tree>[] | undefined {
  for (const fields of KEYS) {
    const maps = lists.map((items) => {
      const map = new Map<string, Tree>();
      for (const item of items) {
        const key = keyOf(item, fields);
        if (key === undefined || map.has(key)) return undefined;
        map.set(key, item);
      }
      return map;
    });
    if (maps.every((map) => map !== undefined)) return maps as Map<string, Tree>[];
  }
  return undefined;
}

/** What is in `a` and not in `b`, each as often as `a` has it more. */
function without(a: readonly unknown[], b: readonly unknown[]): unknown[] {
  const left = b.map(textOf);
  return a.filter((value) => {
    const at = left.indexOf(textOf(value));
    if (at === -1) return true;
    left.splice(at, 1);
    return false;
  });
}

interface Place {
  field: string;
  path: string;
  items: readonly ItemStep[];
}

/** The place of `name` in the object at `place`. */
const inside = ({ field, path, items }: Place, name: string): Place => ({
  field: field === "" ? name : `${field}.${name}`,
  path: path === "" ? name : `${path}.${name}`,
  items,
});

function compareLists(
  was: readonly unknown[],
  is: readonly unknown[],
  place: Place,
  whole: ReadonlySet<string>,
): PlanChange[] {
  if (was.length + is.length === 0) return [];
  if (![...was, ...is].every(isTree)) {
    return [{ ...place, was, is, list: { added: without(is, was), removed: without(was, is) } }];
  }
  const at = (key: string | undefined, old: unknown, now: unknown): Place => {
    const field = `${place.field}[]`;
    const path = `${place.path}[${key ?? ""}]`;
    return { field, path, items: [...place.items, { field, path, key, was: old, is: now }] };
  };
  const [old, now] = byKey([was as Tree[], is as Tree[]]) ?? [];
  if (old === undefined || now === undefined) {
    return [
      ...without(is, was).map((item) => ({
        ...at(undefined, undefined, item),
        was: undefined,
        is: item,
      })),
      ...without(was, is).map((item) => ({
        ...at(undefined, item, undefined),
        was: item,
        is: undefined,
      })),
    ];
  }
  return [...new Set([...now.keys(), ...old.keys()])].flatMap((key) =>
    compareAt(old.get(key), now.get(key), at(key, old.get(key), now.get(key)), whole),
  );
}

function compareAt(
  was: unknown,
  is: unknown,
  place: Place,
  whole: ReadonlySet<string>,
): PlanChange[] {
  if (same(was, is)) return [];
  if (!whole.has(place.field)) {
    if (Array.isArray(was) && Array.isArray(is)) return compareLists(was, is, place, whole);
    // A list that wasn't there, or is gone, is the same as an empty one.
    if (Array.isArray(is) && was === undefined) return compareLists([], is, place, whole);
    if (Array.isArray(was) && is === undefined) return compareLists(was, [], place, whole);
    if (isTree(was) && isTree(is)) {
      return [...new Set([...Object.keys(is), ...Object.keys(was)])].flatMap((name) =>
        compareAt(was[name], is[name], inside(place, name), whole),
      );
    }
  }
  return [{ ...place, was, is }];
}

/**
 * What the plan `is` changes from `was`, each in the order `is` has its fields. A list of objects is
 * compared by what names each item, never by position; an object or an item that is there on one side
 * only is one change; so is a field of `whole`, whatever differs inside it.
 */
export function comparePlans(
  was: Readonly<object>,
  is: Readonly<object>,
  whole: readonly string[] = [],
): PlanChange[] {
  return compareAt(was, is, { field: "", path: "", items: [] }, new Set(whole));
}

/** A plain value inside an added or removed object, and its field and path from the plan's root. */
export interface PlanLeaf {
  field: string;
  path: string;
  value: unknown;
}

/** Every plain value, or list of them, in `value`, which is at `place`. */
export function leavesOf(value: unknown, place: { field: string; path: string }): PlanLeaf[] {
  if (Array.isArray(value)) {
    if (!value.some(isTree)) return value.length === 0 ? [] : [{ ...place, value }];
    const keyed = value.every(isTree) ? byKey([value])?.[0] : undefined;
    const named: [string, unknown][] =
      keyed === undefined ? value.map((item) => ["", item]) : [...keyed];
    return named.flatMap(([key, item]) =>
      leavesOf(item, { field: `${place.field}[]`, path: `${place.path}[${key}]` }),
    );
  }
  if (isTree(value)) {
    return Object.entries(value).flatMap(([name, inner]) =>
      leavesOf(inner, { field: `${place.field}.${name}`, path: `${place.path}.${name}` }),
    );
  }
  return value === undefined ? [] : [{ ...place, value }];
}
