/**
 * For tests only. The rules by which files go back to a moment exist twice: in `@opscrew/agents`
 * (`walkFiles`, for AWS and Google Cloud) and in the program of Azure's files task, which can't
 * import it. Both run this one table of cases, so that they can't drift apart (feature 104).
 */
import type { ManagedCloudFilesResult } from "./managed-provider";

/** The time in the cloud `days` after 1 June 2026, noon, and `ms` more. */
export const fileTime = (days: number, ms = 0) =>
  new Date(Date.UTC(2026, 5, days, 12) + ms).toISOString();

/** Something that happened to a case's one file. */
export type FileEvent =
  | {
      readonly at: string;
      /** Its new content. */
      readonly put: string;
      /** The earlier date S3 gives a file that was uploaded in parts: when the upload began. */
      readonly began?: string;
    }
  | { readonly at: string; readonly deleted: true }
  /** OpsCrew copied what the event with this index had put. */
  | { readonly at: string; readonly copyOf: number };

/** What putting files back does with one: how it is counted, and its content afterwards. */
export interface FileOutcome {
  readonly is: "change" | "back" | "remove" | "same" | "newer" | "unknown" | "nothing";
  readonly has?: string;
}

export interface FileCase extends FileOutcome {
  readonly name: string;
  /** In the order they happened. */
  readonly events: readonly FileEvent[];
  /** Absent: {@link FILE_CASE_MOMENT}. */
  readonly moment?: string;
  /** When the run ended that `moment` was just before, and that this undoes (the ask's `undoes`). */
  readonly undoes?: string;
  /** False: an old version from then may be gone. */
  readonly complete?: false;
  /** The run has taken longer than old versions are surely kept. */
  readonly late?: true;
  /** What Azure does instead, because it doesn't say when a file was deleted. */
  readonly azure?: FileOutcome;
}

/** The moment that a case's file goes back to, and when the plan looked. */
export const FILE_CASE_MOMENT = fileTime(10);
export const FILE_CASE_THROUGH = fileTime(20);

export const FILE_CASES: readonly FileCase[] = [
  {
    name: "changed after the moment",
    events: [
      { at: fileTime(1), put: "older" },
      { at: fileTime(8), put: "then" },
      { at: fileTime(12), put: "bad" },
    ],
    is: "change",
    has: "then",
  },
  {
    name: "deleted after the moment",
    events: [
      { at: fileTime(2), put: "then" },
      { at: fileTime(11), deleted: true },
    ],
    is: "back",
    has: "then",
  },
  { name: "new since the moment", events: [{ at: fileTime(15), put: "new" }], is: "remove" },
  {
    name: "untouched",
    events: [{ at: fileTime(1), put: "then" }],
    is: "same",
    has: "then",
  },
  {
    name: "written at the moment itself",
    events: [
      { at: fileTime(10), put: "then" },
      { at: fileTime(10, 1000), put: "after" },
    ],
    is: "change",
    has: "then",
  },
  {
    name: "changed and written back since",
    events: [
      { at: fileTime(1), put: "then" },
      { at: fileTime(12), put: "else" },
      { at: fileTime(14), put: "then" },
    ],
    is: "same",
    has: "then",
  },
  {
    name: "written twice at the same time: the later one counts",
    events: [
      { at: fileTime(8), put: "first" },
      { at: fileTime(8), put: "second" },
      { at: fileTime(12), put: "bad" },
    ],
    is: "change",
    has: "second",
  },
  {
    name: "written since the plan",
    events: [
      { at: fileTime(1), put: "then" },
      { at: fileTime(21), put: "just now" },
    ],
    is: "newer",
    has: "just now",
  },
  {
    name: "written and deleted since the plan",
    events: [
      { at: fileTime(1), put: "then" },
      { at: fileTime(21), put: "just now" },
      { at: fileTime(22), deleted: true },
    ],
    is: "newer",
  },
  {
    name: "deleted since the plan",
    events: [
      { at: fileTime(1), put: "then" },
      { at: fileTime(21), deleted: true },
    ],
    is: "newer",
    azure: { is: "back", has: "then" },
  },
  {
    name: "deleted before the moment",
    events: [
      { at: fileTime(2), put: "gone" },
      { at: fileTime(9), deleted: true },
    ],
    is: "nothing",
    azure: { is: "back", has: "gone" },
  },
  {
    name: "deleted before the moment and made again after it",
    events: [
      { at: fileTime(2), put: "gone" },
      { at: fileTime(9), deleted: true },
      { at: fileTime(13), put: "new" },
    ],
    is: "remove",
    azure: { is: "change", has: "gone" },
  },
  {
    name: "without a version from then, which may be gone",
    events: [{ at: fileTime(15), put: "new?" }],
    complete: false,
    is: "unknown",
    has: "new?",
  },
  {
    name: "without a version from then, in a run that outlasts what is kept",
    events: [{ at: fileTime(15), put: "new?" }],
    late: true,
    is: "unknown",
    has: "new?",
  },
  {
    name: "with a version from then, in a run that outlasts what is kept",
    events: [
      { at: fileTime(1), put: "then" },
      { at: fileTime(12), put: "bad" },
    ],
    late: true,
    is: "change",
    has: "then",
  },
  {
    name: "uploaded in parts, so dated earlier than the version before it",
    events: [
      { at: fileTime(8), put: "before" },
      { at: fileTime(9), put: "then", began: fileTime(7) },
    ],
    is: "same",
    has: "then",
  },
  {
    name: "brought back by a run, which is undone",
    events: [
      { at: fileTime(2), put: "old" },
      { at: fileTime(11), deleted: true },
      { at: fileTime(12), copyOf: 0 },
    ],
    moment: fileTime(12, -1),
    undoes: fileTime(12, 60_000),
    is: "remove",
  },
  {
    name: "brought back by a run, which is repeated",
    events: [
      { at: fileTime(2), put: "then" },
      { at: fileTime(11), deleted: true },
      { at: fileTime(12), copyOf: 0 },
    ],
    is: "same",
    has: "then",
  },
  {
    name: "brought back by a run and deleted since, and the run is undone",
    events: [
      { at: fileTime(2), put: "old" },
      { at: fileTime(11), deleted: true },
      { at: fileTime(12), copyOf: 0 },
      { at: fileTime(13), deleted: true },
    ],
    moment: fileTime(12, -1),
    undoes: fileTime(12, 60_000),
    is: "nothing",
  },
  {
    name: "changed back by a run, which is undone",
    events: [
      { at: fileTime(2), put: "old" },
      { at: fileTime(11), put: "newer" },
      { at: fileTime(12), copyOf: 0 },
    ],
    moment: fileTime(12, -1),
    undoes: fileTime(12, 60_000),
    is: "change",
    has: "newer",
  },
  {
    name: "brought back with a content from before its last one by a run, which is undone",
    events: [
      { at: fileTime(2), put: "old" },
      { at: fileTime(5), put: "last" },
      { at: fileTime(11), deleted: true },
      { at: fileTime(12), copyOf: 0 },
    ],
    moment: fileTime(12, -1),
    undoes: fileTime(12, 60_000),
    is: "remove",
    azure: { is: "change", has: "last" },
  },
  {
    name: "brought back hours into a long run, which is undone",
    events: [
      { at: fileTime(2), put: "old" },
      { at: fileTime(11), deleted: true },
      { at: fileTime(12, 5 * 3_600_000), copyOf: 0 },
    ],
    moment: fileTime(12, -1),
    undoes: fileTime(12, 6 * 3_600_000),
    is: "remove",
  },
  {
    name: "removed by a run and brought back by its undo, which is repeated",
    events: [
      { at: fileTime(2), put: "old" },
      { at: fileTime(12), deleted: true },
      { at: fileTime(12, 120_000), copyOf: 0 },
    ],
    moment: fileTime(12, -1),
    undoes: fileTime(12, 60_000),
    is: "same",
    has: "old",
  },
  {
    name: "deleted since a run and brought back by a second one, and the first is undone",
    events: [
      { at: fileTime(2), put: "old" },
      { at: fileTime(12, 90_000), deleted: true },
      { at: fileTime(12, 120_000), copyOf: 0 },
    ],
    moment: fileTime(12, -1),
    undoes: fileTime(12, 60_000),
    is: "same",
    has: "old",
  },
  {
    name: "brought back by a run and again by a second one, and the first is undone",
    events: [
      { at: fileTime(2), put: "old" },
      { at: fileTime(11), deleted: true },
      { at: fileTime(12), copyOf: 0 },
      { at: fileTime(12, 90_000), deleted: true },
      { at: fileTime(12, 120_000), copyOf: 0 },
    ],
    moment: fileTime(12, -1),
    undoes: fileTime(12, 60_000),
    is: "remove",
  },
  {
    name: "removed again by an undo, which is undone",
    events: [
      { at: fileTime(2), put: "old" },
      { at: fileTime(11), deleted: true },
      { at: fileTime(12), copyOf: 0 },
      { at: fileTime(13), deleted: true },
    ],
    moment: fileTime(13, -1),
    undoes: fileTime(13, 60_000),
    is: "back",
    has: "old",
  },
  {
    name: "brought back by an undo, which is undone",
    events: [
      { at: fileTime(2), put: "old" },
      { at: fileTime(12), deleted: true },
      { at: fileTime(13), copyOf: 0 },
    ],
    moment: fileTime(13, -1),
    undoes: fileTime(13, 60_000),
    is: "remove",
  },
  {
    name: "brought back by a run of which there is no record",
    events: [
      { at: fileTime(2), put: "old" },
      { at: fileTime(11), deleted: true },
      { at: fileTime(12), copyOf: 0 },
    ],
    moment: fileTime(12, -1),
    is: "remove",
    azure: { is: "same", has: "old" },
  },
  {
    name: "written again by the app with the same content, and the moment is just before that",
    events: [
      { at: fileTime(2), put: "old" },
      { at: fileTime(11), deleted: true },
      { at: fileTime(12), put: "old" },
    ],
    moment: fileTime(12, -1),
    undoes: fileTime(12, 60_000),
    is: "remove",
    azure: { is: "same", has: "old" },
  },
  {
    name: "brought back by a run, and the moment is between its deletion and that run",
    events: [
      { at: fileTime(2), put: "old" },
      { at: fileTime(11), deleted: true },
      { at: fileTime(12), copyOf: 0 },
    ],
    moment: fileTime(12, -60_000),
    is: "remove",
    azure: { is: "same", has: "old" },
  },
];

/** How a count or a run of one file ended, as a case says it. */
export function outcomeOf(result: ManagedCloudFilesResult): FileOutcome["is"] {
  const { found, same, newer, unknown } = result;
  const [is = "nothing", ...more] = (
    Object.entries({ ...found, same, newer, unknown }) as [FileOutcome["is"], number][]
  ).flatMap(([what, count]) => Array.from({ length: count }, () => what));
  if (more.length > 0) throw new Error(`one file, counted as ${[is, ...more].join(", ")}`);
  return is;
}
