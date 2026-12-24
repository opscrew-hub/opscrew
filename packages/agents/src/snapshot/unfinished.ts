/**
 * What an unfinished `opscrew restore` left for the next ones (feature 093): the app's hold names
 * each service whose data may be partly changed, with the snapshot taken just before. Until every
 * one of them was put back, no restore starts the app or a native game or lets the deploys through:
 * not one that fails, not one of other services, and not one that puts back a copy taken since,
 * which may hold partly changed data itself.
 */
import {
  HOLD_FILE,
  listText,
  parseHold,
  restoreHoldText,
  type UnfinishedService,
  unfinishedCommands,
} from "@opscrew/core";
import { type SnapshotPart, snapshotParts } from "@opscrew/iac-templates";
import { linuxGsmOf } from "@opscrew/plan-schema";
import { serverWords } from "../shared";
import type { ScriptHost } from "./hosts";
import type { Holder } from "./restore-checks";
import type { SnapshotRun } from "./run";
import type { About } from "./store";

/** What a restore puts back on one machine. */
export type Restored = Pick<Holder, "server" | "about" | "parts">;

/** What a machine listed before the approval: its snapshots, and its own time then. */
export interface Listed {
  abouts: readonly About[];
  /** `20261107T120000Z`: the snapshots' times are this clock's too. */
  now: string;
}

/** An ISO time as the snapshots' ids write it: `20261107T120000Z`. */
export function compactTime(iso: string): string {
  return iso.replace(/\.\d+/, "").replace(/[-:]/g, "");
}

/** True when `about` holds a copy of `service`. */
const copied = (about: About, service: string): boolean =>
  about.services.some((entry) => entry.name === service && "file" in entry);

/**
 * The services that an earlier restore left unfinished, from what its hold says (`text`, `undefined`
 * without one). A hold that names
 * none (an earlier version's) may mean any part that a snapshot in `listed` or this restore holds a
 * copy of. Where that restore's own copy isn't known, it is the first snapshot by hand taken since
 * it began, as nothing changed before that one was complete.
 */
export function earlierUnfinished(
  run: SnapshotRun,
  text: string | undefined,
  listed: ReadonlyMap<string, Listed>,
  holders: readonly Restored[],
): UnfinishedService[] {
  if (text === undefined) return [];
  const hold = parseHold(text);
  const named = hold.by === "restore" ? hold.unfinished : undefined;
  if (named === undefined) {
    return [...listed].flatMap(([server, { abouts, now }]) => {
      const going = holders.find((holder) => holder.server === server)?.parts ?? [];
      return snapshotParts(run.plan, server)
        .filter(
          (part: SnapshotPart) =>
            going.some((each) => each.name === part.name) ||
            abouts.some((about) => copied(about, part.name)),
        )
        .map((part) => ({ server, service: part.name, mark: "found" as const, at: now }));
    });
  }
  return named.map((each) => {
    if (each.mark !== "began") return each;
    const [own] = (listed.get(each.server)?.abouts ?? [])
      .filter(
        (about) =>
          about.kind === "manual" &&
          compactTime(about.taken) >= each.at &&
          copied(about, each.service),
      )
      .sort((a, b) => a.taken.localeCompare(b.taken));
    return own === undefined ? each : { ...each, mark: "copy", at: own.id };
  });
}

/**
 * True when putting back `restored` makes the data of `each` whole: from that restore's own copy,
 * or from a snapshot taken before it.
 */
function finishes(each: UnfinishedService, restored: readonly Restored[]): boolean {
  return restored.some(
    ({ server, about, parts }) =>
      server === each.server &&
      parts.some((part) => part.name === each.service) &&
      (about.id === each.at || compactTime(about.taken) <= each.at),
  );
}

/** Those of `earlier` that stay unfinished once `restored` is back. */
export function stillUnfinished(
  earlier: readonly UnfinishedService[],
  restored: readonly Restored[],
): UnfinishedService[] {
  return earlier.filter((each) => !finishes(each, restored));
}

/**
 * `earlier` with every part that `holders` put back and `at` names a time or a copy for, by server:
 * a service of `earlier` keeps what it says, as a copy taken since may be partly changed itself.
 */
export function withUnfinished(
  earlier: readonly UnfinishedService[],
  holders: readonly Restored[],
  at: (server: string) => Pick<UnfinishedService, "mark" | "at">,
): UnfinishedService[] {
  const has = (server: string, service: string) =>
    earlier.some((each) => each.server === server && each.service === service);
  return [
    ...earlier,
    ...holders.flatMap(({ server, parts }) =>
      parts
        .filter((part) => !has(server, part.name))
        .map((part) => ({ server, service: part.name, ...at(server) })),
    ),
  ];
}

/**
 * The sh lines that write what a restore's hold says, in one step: never over another's hold. The
 * first line stays `restore`, which every script reads.
 */
export function writeHoldLines(
  unfinished: readonly UnfinishedService[],
  o: { game: boolean },
): string {
  const words = restoreHoldText(unfinished, o).trim().split("\n").join(" ");
  return [
    `case "$(head -n 1 ${HOLD_FILE} 2> /dev/null || true)" in "" | restore) ;; *) echo "Something else holds the app." >&2; exit 1 ;; esac`,
    `(umask 077 && mkdir -p .snapshots && printf '%s\\n' ${words} > ${HOLD_FILE}.new && mv -f ${HOLD_FILE}.new ${HOLD_FILE})`,
  ].join("\n");
}

/** The names of `unfinished`'s services with their servers: `db on server data`. */
export function unfinishedWords(run: SnapshotRun, unfinished: readonly UnfinishedService[]) {
  const one = (run.plan.servers ?? []).length === 0;
  return listText(
    unfinished.map(({ server, service }) =>
      one ? service : `${service} on ${serverWords(server)}`,
    ),
  );
}

/**
 * How `unfinished` goes back, with the way out for a hold of which nothing says what it left.
 * `since` says that no other restore ran since the services whose copy isn't known began theirs.
 */
export function unfinishedWay(
  run: SnapshotRun,
  app: ScriptHost,
  unfinished: readonly UnfinishedService[],
  o: { resume: string; since?: readonly UnfinishedService[] },
): string {
  // No version of a native game is known, so its copies go back only with this flag (093).
  const extra = linuxGsmOf(run.plan) === undefined ? "" : " --allow-other-version";
  const { flags } = run;
  const where = (server: string) => (app.local ? app.where : `on ${serverWords(server)}`);
  const newest = unfinished.filter((each) => each.mark === "began" && o.since?.includes(each));
  const commands = listText([
    ...unfinishedCommands(
      unfinished.filter((each) => !newest.includes(each)),
      { flags, extra, where },
    ),
    ...[...new Set(newest.map((each) => each.server))].map(
      (server) =>
        `${where(server)}, the newest snapshot by hand there (\`opscrew snapshot list${flags}\` shows it, then \`opscrew restore <id>${flags}${extra}\`)`,
    ),
  ]);
  const unknown = unfinished.some((each) => each.mark === "found")
    ? ` The hold doesn't say which services that restore left unfinished. If you know that their data is whole, end the hold instead: \`${o.resume}\` as the deploy user in the app's folder ${app.where}.`
    : "";
  return `${commands}.${unknown}`;
}
