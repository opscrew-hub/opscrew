/**
 * The text of a pull request of OpsCrew's, from what its branch changes ({@link BranchFacts}): the
 * variables first, then the settings, then what merging it does. Long forms come first and shorter
 * ones after them, for a host or a pull request with less room.
 */
import { serviceSpec } from "@opscrew/iac-templates";
import { type DeployPlan, SelfHostedServiceKindSchema } from "@opscrew/plan-schema";
import { type MovedImage, movedImageLines } from "../shared/files";
import type { BranchFacts, PathChange, PlanFacts } from "./facts";
import { FILE_PHRASES, type FileKind, fileKind } from "./files";
import { capped, code } from "./markdown";
import { comparePlans } from "./plan-changes";
import { type PlanWords, planWords, WHOLE_FIELDS } from "./plan-words";

/** What a pull request's text says beyond what the branch changes. */
export interface DescribeInput {
  plan: DeployPlan;
  facts: BranchFacts;
  /** The path of the recovery copy of the plan's environment. */
  copy: string;
  /** The environment, as {@link PlanFacts.place} names it. */
  place: string;
  /** Masks what looks like a secret. */
  redact: (text: string) => string;
  /** Whether the host folds a long part (`<details>`). */
  folds: boolean;
  /** The paragraphs before the changes: why the pull request is there. */
  intro?: readonly string[];
  /** The paragraphs to read before merging. */
  before?: readonly string[];
  /** What merging does. */
  merge: readonly string[];
  /** The lines after it, which the shortest text leaves out: notes and review lists. */
  after?: readonly string[];
}

/** How much a text lists: names in a line, values in one, settings. */
interface Room {
  names: number;
  values: number;
  settings: number;
}

const FULL: Room = { names: 60, values: 12, settings: 60 };
const SHORTER: Room = { names: 15, values: 4, settings: 12 };
const SHORTEST: Room = { names: 10, values: 0, settings: 0 };
/** From this many settings on, the rest is folded where the host can. */
const UNFOLDED = 12;

/** A service's name by its kind (`PostgreSQL`). */
function serviceTitle(kind: string): string | undefined {
  const known = SelfHostedServiceKindSchema.safeParse(kind);
  return known.success ? serviceSpec(known.data).title : undefined;
}

/** One plan's changes in words, or why there are none to show. */
function wordsOf(
  facts: PlanFacts,
  room: Room,
  redact: (text: string) => string,
): { words?: PlanWords; why?: string } {
  const { was, is } = facts;
  const file = code(facts.file);
  const words = (before: object, after: object) =>
    planWords(comparePlans(before, after, WHOLE_FIELDS), {
      redact,
      serviceTitle,
      most: Math.max(room.values, 1),
      names: room.names,
    });
  if (was.state === "unreadable") {
    return {
      why: `**Deployment plan:** this OpsCrew can't read ${file} as it was before this pull request, so what changes in it isn't listed here`,
    };
  }
  if (is.state === "unreadable") {
    return {
      why: `**Deployment plan:** this OpsCrew can't read ${file} as it is in this pull request, so what changes in it isn't listed here`,
    };
  }
  if (is.state === "missing") return { why: `**Deployment plan:** ${file} is removed` };
  if (was.state === "missing") {
    const { app } = is.plan;
    return {
      words: { ...words({ app: { env: [] } }, { app: { env: app.env } }), settings: [] },
      why: `**Deployment plan:** ${file} is new`,
    };
  }
  return { words: words(was.plan, is.plan) };
}

/** What the files OpsCrew writes are called in a text, in its order. */
const GENERATED: readonly (readonly [FileKind, string])[] = [
  ["pipeline", "the deploy pipeline"],
  ["infrastructure", "the infrastructure code"],
  ["manifests", "the Kubernetes manifests"],
  ["runtime", "the files the app runs with"],
  ["scheduled-check", "the scheduled check"],
  ["outside-check", "the outside check"],
  ["reports", "the runbook and reports"],
];

const and = (items: readonly string[]): string =>
  items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** The line on the files OpsCrew writes: which kinds change, and why. */
function generatedLine(
  kinds: ReadonlySet<FileKind>,
  { version }: BranchFacts,
  settings: "changed" | "same" | "unknown",
): string[] {
  const names = GENERATED.filter(([kind]) => kinds.has(kind)).map(([, name]) => name);
  if (names.length === 0) return [];
  const newer =
    version === undefined
      ? undefined
      : `OpsCrew ${code(version.is)} (before: ${code(version.was)})`;
  const why =
    settings === "changed"
      ? newer === undefined
        ? " to match"
        : ` to match, and as ${newer} writes them`
      : `${newer === undefined ? "" : ` because ${newer} writes them now`}${settings === "same" ? "; no setting changes" : ""}`;
  const applied = kinds.has("manifests")
    ? ". Only `opscrew provision` applies the manifests, never the merge"
    : "";
  const verb = names.length === 1 && !/s$/.test(names[0] as string) ? "changes" : "change";
  return [`**Files OpsCrew writes:** ${and(names)} ${verb}${why}${applied}`];
}

/** The line on the recovery copy, which nobody can look into. */
function copyLine(
  changes: BranchFacts["changes"],
  kindOf: (path: string) => FileKind,
  o: { matches: boolean; unnamed: boolean; newKey: boolean },
): string[] {
  const copies = changes.filter(({ path }) => kindOf(path) === "recovery-copy");
  if (copies.length === 0) {
    const keys = changes.some(({ path }) => path.endsWith(".sops.yaml"));
    return changes.some(({ path }) => kindOf(path) === "recovery-keys")
      ? [
          keys
            ? "**Recovery copy:** the keys that open it change"
            : "**Recovery copy:** its line endings stay the same on every computer",
        ]
      : [];
  }
  const what = copies.every(({ added }) => added)
    ? "added"
    : o.matches
      ? "updated to match"
      : "updated";
  return [
    `**Recovery copy:** ${what}${o.newKey ? ". Until the merge its old key opens it, then only the new one does" : ""}${o.unnamed ? ". It may hold new values that its commits don't name" : ""}`,
  ];
}

/** The line on a home's outside check when its workflow comes or goes; one that stays is a file. */
function outsideCheckLine(check: PathChange | undefined): string[] {
  if (check?.removed) {
    return ["**Outside check:** removed, since no app of this repository is at home any more"];
  }
  return check?.added
    ? [
        "**Outside check:** added. `opscrew verify` starts it: from GitHub's network, outside your home, it requests the site on ports 80 and 443 and logs only each try's status code. It has no permissions or secrets, changes nothing and never gets your home's address",
      ]
    : [];
}

interface Changes {
  lines: string[];
  /** More settings than the text has room for, one folded or counted. */
  more: string[];
}

/** The list of what changes, the variables first. */
function changeLines(input: DescribeInput, room: Room): Changes {
  const { facts, plan, copy, place, redact } = input;
  const plans = [...facts.plans].sort(
    (a, b) => Number(b.place === place) - Number(a.place === place),
  );
  const several = plans.length > 1 || (plans[0] !== undefined && plans[0].place !== place);
  const lines: string[] = [];
  const settings: string[] = [];
  const whys: string[] = [];
  let records = false;
  let unknown = false;
  // The variables the plan adds or removes are named above, whatever became of their values.
  const saidAt = new Map<string, readonly string[]>();
  for (const one of plans) {
    const { words, why } = wordsOf(one, room, redact);
    const where = (line: string) =>
      several ? line.replace(/:\*\* /, ` (${code(one.place)}):** `) : line;
    if (why !== undefined) whys.push(where(why));
    unknown ||= why !== undefined;
    if (words === undefined) continue;
    saidAt.set(one.place, [...words.added, ...words.removed]);
    lines.push(...words.variables.map(where));
    settings.push(...words.settings.map(where));
    records ||= words.records;
  }
  const at = (environment: string) => (environment === place ? "" : ` in ${code(environment)}`);
  const names = (list: readonly string[]) => capped(list.map(code), room.names);
  for (const [environment, all] of facts.newValues.named) {
    const known = all.filter((name) => !saidAt.get(environment)?.includes(name));
    if (known.length > 0) lines.push(`**New values${at(environment)} for:** ${names(known)}`);
  }
  for (const [environment, all] of facts.rotated) {
    lines.push(`**Rotated${at(environment)}:** ${names(all)}`);
  }

  const kindOf = (path: string) => fileKind(plan, copy, path);
  const kinds = new Set(facts.changes.map(({ path }) => kindOf(path)));
  const matches = lines.length + settings.length > 0;
  const outside = outsideCheckLine(
    facts.changes.find(({ path }) => kindOf(path) === "outside-check"),
  );
  if (outside.length > 0) kinds.delete("outside-check");
  const own = [
    ...whys,
    ...copyLine(facts.changes, kindOf, {
      matches,
      unnamed: facts.newValues.unnamed,
      newKey: facts.rotated.get(place)?.includes("recovery-key") === true,
    }),
    ...outside,
    ...generatedLine(kinds, facts, unknown ? "unknown" : matches ? "changed" : "same"),
    ...(!matches && (records || kinds.has("records"))
      ? ["**OpsCrew's records:** brought up to date"]
      : []),
  ];
  const others = facts.changes.filter(({ path }) => kindOf(path) === "other").length;
  if (others > 0) {
    own.push(
      `**Other files:** ${others} that OpsCrew doesn't write ${others === 1 ? "changes" : "change"} too`,
    );
  }
  const folded = input.folds && room.settings > UNFOLDED && settings.length > UNFOLDED + 1;
  const open = folded ? UNFOLDED : room.settings;
  const shown = open > 0 && settings.length <= open + 1 ? settings.length : open;
  const rest = settings.slice(shown);
  const item = (line: string) => `- ${line}`;
  const counted = `- ${rest.length} ${shown === 0 ? "" : "more "}${rest.length === 1 ? "setting changes" : "settings change"} in the plan`;
  return {
    lines: [
      ...lines.map(item),
      ...settings.slice(0, shown).map(item),
      ...(rest.length > 0 && !folded ? [counted] : []),
      ...own.map(item),
    ],
    more:
      rest.length > 0 && folded
        ? [
            "<details>",
            `<summary>${rest.length} more settings</summary>`,
            "",
            ...rest.map(item),
            "",
            "</details>",
          ]
        : [],
  };
}

/** Lines as paragraphs: each part after an empty line, the empty parts left out. */
export function paragraphs(...parts: readonly (readonly string[])[]): string {
  return parts
    .map((part) => part.join("\n").trim())
    .filter((part) => part !== "")
    .join("\n\n");
}

const movedLines = (moved: readonly MovedImage[]) =>
  movedImageLines(moved, "at the deploy after the merge", "markdown");

/** The text of a pull request that changes a deployment, the longest first. */
export function describeChanges(input: DescribeInput): [string, ...string[]] {
  const text = (room: Room) => {
    const { lines, more } = changeLines(input, room);
    const shortest = room === SHORTEST;
    return input.redact(
      paragraphs(
        shortest ? [] : (input.intro ?? []),
        lines.length === 0 ? [] : ["**What changes**", ...lines],
        more,
        movedLines(input.facts.moved),
        input.before ?? [],
        input.merge,
        shortest ? [] : (input.after ?? []),
      ),
    );
  };
  return [text(FULL), text(SHORTER), text(SHORTEST)];
}

/** `2 environment variables`. */
const variables = (n: number) => `${n} environment variable${n === 1 ? "" : "s"}`;

/**
 * What a title says the branch does, when it does one kind of thing (`add 2 environment variables
 * for shop`, `the recovery copy for shop`), or else `update the deployment of shop`.
 */
export function changeSubject(
  input: Pick<DescribeInput, "plan" | "facts" | "copy" | "place">,
): string {
  const { plan, facts, copy, place } = input;
  const app = plan.app.name;
  const kinds = new Set(facts.changes.map(({ path }) => fileKind(plan, copy, path)));
  const [one, ...more] = facts.plans;
  const words = one === undefined ? undefined : wordsOf(one, FULL, (text) => text).words;
  const added = words?.added ?? [];
  const said = [...added, ...(words?.removed ?? [])];
  const values = [...facts.newValues.named].flatMap(([at, names]) =>
    at === place ? names.filter((name) => !said.includes(name)) : names,
  );
  const plain =
    more.length === 0 &&
    (one === undefined || (one.was.state === "read" && one.place === place)) &&
    (words?.settings.length ?? 0) === 0 &&
    facts.rotated.size === 0 &&
    facts.version === undefined &&
    !facts.newValues.unnamed &&
    !kinds.has("other");
  const does = [
    ...(added.length > 0 ? [`add ${variables(added.length)}`] : []),
    ...(words !== undefined && words.removed.length > 0
      ? [`remove ${variables(words.removed.length)}`]
      : []),
    ...(words !== undefined && words.changed.length > 0
      ? [`change ${variables(words.changed.length)}`]
      : []),
  ];
  if (plain && does.length === 1 && values.length === 0) return `${does[0]} for ${app}`;
  if (plain && does.length === 0 && values.length > 0) {
    return `new values for ${variables(values.length)} of ${app}`;
  }
  const [kind] = kinds;
  const phrase = kinds.size === 1 && kind !== undefined ? FILE_PHRASES[kind] : undefined;
  return phrase === undefined ? `update the deployment of ${app}` : `${phrase} for ${app}`;
}
