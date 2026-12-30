/**
 * The throwaway copy of an app's database at AWS, Azure or Google Cloud (feature 104, plan.md
 * decisions 6 and 7): a new database server that a backup is restored into, which OpsCrew's data
 * task reads. OpsCrew knows its own copies by what it marked them with, never by their name alone, and
 * deletes nothing else.
 */
import type {
  ManagedCloudConnector,
  ManagedCloudDatabaseCopy,
  ManagedCloudMarks,
  ManagedCloudSnapshotEntry,
} from "@opscrew/contracts";
import { errorText, listText, OpsCrewError, realSleep } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import type { DataTaskServer } from "../shared/data-task";
import { type ManagedDatabaseAt, managedCloudName, managedDatabase } from "../shared/managed-cloud";

/** How often the cloud is asked whether a copy is gone: every 15 seconds, for two hours at most. */
const POLL_MS = 15_000;
const POLLS = 480;
/** The looks in a row without an answer after which the wait ends. */
const SILENT_POLLS = 8;
/** The looks in a row that must not find a copy that was there: a list may miss it once. */
const ABSENT_POLLS = 2;
/**
 * The looks in a row, over two minutes, before anything is said of a copy that was asked for and
 * isn't listed, or is listed without OpsCrew's marks: both can come later than the server.
 */
const LATE_POLLS = 9;

/** What a copy is for: one use never deletes another's. */
export type CopyFor = "drill" | "restore";

/** The marks of every copy of `instance` made for `use`. */
const marksOf = (instance: string, use: CopyFor): ManagedCloudMarks => ({
  "opscrew-copy-of": instance,
  "opscrew-copy-for": use,
});
/** A copy is marked with its own name too: another server that took over its marks isn't one. */
const OWN_NAME = "opscrew-copy";

/** All that marks the copy `copyId`, and what was made for it. */
export const copyMarks = (instance: string, use: CopyFor, copyId: string): ManagedCloudMarks => ({
  ...marksOf(instance, use),
  [OWN_NAME]: copyId,
});

/** The connector's methods that a copy needs. */
type CopyConnector = Required<
  Pick<
    ManagedCloudConnector,
    | "readDatabase"
    | "listDatabaseCopies"
    | "makeDatabaseCopy"
    | "deleteDatabaseCopy"
    | "setDatabasePassword"
  >
>;

/** Whether the cloud's installed package can make a copy. */
export function makesCopies(
  connector: ManagedCloudConnector,
): connector is ManagedCloudConnector & CopyConnector {
  return (
    connector.readDatabase !== undefined &&
    connector.listDatabaseCopies !== undefined &&
    connector.makeDatabaseCopy !== undefined &&
    connector.deleteDatabaseCopy !== undefined &&
    connector.setDatabasePassword !== undefined
  );
}

/** The app's database, at a cloud whose package can make a copy. */
export type CopyPlace = ManagedDatabaseAt & { readonly connector: CopyConnector };

/** How the names of the copies of `instance` for `use` start: every cloud takes 63 characters. */
export function copyPrefix(instance: string, use: CopyFor): string {
  return `${instance.slice(0, 48).replace(/-+$/, "")}-${use}-`;
}

/** The servers at the cloud that may be copies of the app's database for one use. */
export interface FoundCopies {
  /** Those with OpsCrew's marks: only these are ever deleted. */
  readonly own: readonly ManagedCloudDatabaseCopy[];
  /** Those with a copy's name and without its marks, which a cloud may have left out. */
  readonly unmarked: readonly ManagedCloudDatabaseCopy[];
}

/** The copies of the app's database for `use` that are there now. */
export async function findCopies(
  {
    connector,
    region,
    service,
    instance,
  }: Omit<CopyPlace, "connector"> & {
    readonly connector: Pick<CopyConnector, "listDatabaseCopies">;
  },
  use: CopyFor,
): Promise<FoundCopies> {
  const marks = marksOf(instance, use);
  const namePrefix = copyPrefix(instance, use);
  const listed = await connector.listDatabaseCopies({
    region,
    service,
    instance,
    marks,
    namePrefix,
  });
  const others = listed.filter(({ id }) => id !== instance);
  // Two long names can start the same: a server marked with its own name is somebody's copy.
  const named = others.filter(({ id, marks: its }) => its[OWN_NAME] === id);
  return {
    own: named.filter(({ marks: its }) =>
      Object.entries(marks).every(([name, value]) => its[name] === value),
    ),
    unmarked: others.filter(
      (one) => !named.includes(one) && (one.namedAsCopy === true || one.id.startsWith(namePrefix)),
    ),
  };
}

/** Those of `copies` that are more than the login of one: they cost money and are in the network. */
export const serversOf = <T extends Pick<ManagedCloudDatabaseCopy, "kind">>(copies: readonly T[]) =>
  copies.filter(({ kind }) => kind !== "login");

/** What a copy is, for the user. */
export const copyKind = (kind: ManagedCloudDatabaseCopy["kind"]) =>
  kind === "login" ? "temporary database login" : "throwaway database server";

/** What OpsCrew couldn't confirm of a copy it had to leave, and why. */
export const goneText = ({
  id,
  kind,
  name = id,
  why,
}: Pick<ManagedCloudDatabaseCopy, "id" | "kind" | "name"> & { readonly why: string }): string =>
  `the ${copyKind(kind)} ${kind === "login" ? name : id} is gone (${why})`;

/** What the user is told of servers with a copy's name and without its marks. */
export function unmarkedText(copies: readonly { readonly id: string }[], provider: string): string {
  const cloud = managedCloudName(provider);
  const names = listText(copies.map(({ id }) => id));
  return copies.length === 1
    ? `${cloud} has the database server ${names}, named like a throwaway one of OpsCrew's but without the marks OpsCrew gives its own, so OpsCrew doesn't delete it. If you didn't make it yourself, delete it in ${cloud}'s console: it costs money until then.`
    : `${cloud} has the database servers ${names}, named like throwaway ones of OpsCrew's but without the marks OpsCrew gives its own, so OpsCrew doesn't delete them. If you didn't make them yourself, delete them in ${cloud}'s console: they cost money until then.`;
}

/**
 * Stops a destroy while a copy that a restore or a drill made is there: it isn't in the
 * infrastructure files, and the cloud keeps the network it is in, so the destroy would end halfway.
 * An app whose `database` can't be looked up, as after a provision that stopped partway, can still be
 * destroyed.
 * @throws OpsCrewError `PHASE_PRECONDITION`, with the command that removes it; nothing was deleted.
 */
export async function requireNoCopies(
  deps: Pick<PhaseDeps, "paths" | "redactor" | "reporter">,
  plan: Pick<DeployPlan, "target">,
  database: () => Promise<ManagedDatabaseAt>,
): Promise<void> {
  if (managedDatabase(plan) === undefined) return;
  const { provider } = plan.target;
  const cloud = managedCloudName(provider);
  let drills: FoundCopies;
  let restores: FoundCopies;
  try {
    const place = await database();
    const { listDatabaseCopies } = place.connector;
    if (listDatabaseCopies === undefined) return;
    const at = { ...place, connector: { listDatabaseCopies } };
    drills = await findCopies(at, "drill");
    restores = await findCopies(at, "restore");
  } catch (error) {
    deps.reporter.warn(
      `OpsCrew couldn't look for throwaway database servers that a restore or a drill left on ${cloud}: ${deps.redactor.redact(errorText(error))} If the destroy ends halfway, look for one in ${cloud}'s console.`,
    );
    return;
  }
  const unmarked = [...drills.unmarked, ...restores.unmarked];
  if (unmarked.length > 0) deps.reporter.warn(unmarkedText(unmarked, provider));
  const restored = serversOf(restores.own);
  const own = [...restored, ...serversOf(drills.own)];
  if (own.length === 0) return;
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `A ${restored.length > 0 ? "restore's" : "restore drill's"} throwaway database server is still on ${cloud}: ${listText(own.map(({ id }) => id))}. It is in the app's network, so the destroy would stop halfway. Nothing was deleted.`,
    {
      hint:
        restored.length > 0
          ? `Run \`opscrew restore --undo${flags}\` first, which ends that restore, then this command again.`
          : `Run \`opscrew restore --drill --remove${flags}\` first, then this command again.`,
    },
  );
}

/**
 * Restores `backup` into the new copy `copyId` and gives it `password`, the only one that opens it;
 * a copy with a login of its own (`./copy-login`) gets that from the caller instead.
 * Called only after an approval that names it; when it throws, the copy may be there.
 */
export async function makeCopy(
  { connector, region, service, instance }: CopyPlace,
  input: {
    readonly use: CopyFor;
    readonly copyId: string;
    readonly backup: ManagedCloudSnapshotEntry;
    /** Optional ISO-8601 timestamp for point-in-time cluster restore (`RestoreDBClusterToPointInTime`). */
    readonly pointInTime?: string;
    /** The infrastructure's output `data_task`. */
    readonly task: unknown;
    /** The app's database user. */
    readonly user: string;
    readonly password: string;
    /** Told what became of the request that makes the server. */
    readonly onRequest: (what: "sent" | "refused") => void;
    /** Once aborted, nothing more is asked for, and it throws after the request under way. */
    readonly stop: AbortSignal | undefined;
  },
): Promise<DataTaskServer & { readonly instance: string }> {
  const { use, copyId, backup, pointInTime, task, user, password, onRequest, stop } = input;
  const marks = copyMarks(instance, use, copyId);
  const copy = await connector.makeDatabaseCopy({
    region,
    service,
    instance,
    snapshotId: backup.id,
    takenAt: backup.createdAt,
    ...(pointInTime === undefined ? {} : { pointInTime }),
    copyId,
    marks,
    task,
    onRequest,
    ...(stop === undefined ? {} : { stop }),
  });
  stop?.throwIfAborted();
  if (connector.copyLogin?.({ region, service, instance, copyId, marks }) === undefined) {
    await connector.setDatabasePassword({ region, instance: copy.instance, user, password });
  }
  stop?.throwIfAborted();
  return { instance: copy.instance, host: copy.host, port: copy.port };
}

/**
 * What became of a copy; `left` says why it is, or may be, still there, and what the cloud listed of
 * it last: its server may be gone and its login not.
 */
export type Removal =
  | { readonly state: "deleted" }
  /** The cloud made none. */
  | { readonly state: "none" }
  | ({ readonly state: "left"; readonly why: string; readonly unmarked?: true } & Pick<
      ManagedCloudDatabaseCopy,
      "kind" | "name"
    >);

/**
 * Deletes the copy `copyId`, if it is one of OpsCrew's, and waits until the cloud no longer lists
 * it. The cloud refuses that while it still makes the server, so OpsCrew asks again. `requested`
 * is what is known of the request that made it: `listed` for a copy that was seen.
 */
export async function removeCopy(
  deps: Pick<PhaseDeps, "redactor">,
  place: CopyPlace,
  use: CopyFor,
  copyId: string,
  requested: () => "listed" | "sent" | "refused",
  sleep: (ms: number) => Promise<void> = realSleep,
): Promise<Removal> {
  const { connector, region, service, instance } = place;
  const cloud = managedCloudName(place.plugin.id);
  const marks = copyMarks(instance, use, copyId);
  let last: ManagedCloudDatabaseCopy | undefined;
  const left = (why: string): Removal => ({
    state: "left",
    why,
    ...(last?.kind === undefined ? {} : { kind: last.kind }),
    ...(last?.name === undefined ? {} : { name: last.name }),
  });
  const said = (error: unknown) => deps.redactor.redact(errorText(error)).replace(/\.$/, "");
  // An answer with a way out, such as a missing right, doesn't change by itself.
  const final = (error: unknown) => typeof (error as { hint?: unknown }).hint === "string";
  let seen = requested() === "listed";
  let absent = 0;
  let unmarked = 0;
  let silent = 0;
  let why = "it was still there after two hours";
  for (let poll = 0; poll < POLLS; poll++) {
    if (poll > 0) await sleep(POLL_MS);
    let found: FoundCopies;
    try {
      found = await findCopies(place, use);
    } catch (error) {
      if (final(error) || ++silent >= SILENT_POLLS) return left(said(error));
      continue;
    }
    silent = 0;
    const own = found.own.find(({ id }) => id === copyId);
    if (own !== undefined) {
      last = own;
      [seen, absent, unmarked] = [true, 0, 0];
      try {
        await connector.deleteDatabaseCopy({ region, service, instance, copyId, marks });
      } catch (error) {
        if (final(error)) return left(said(error));
        why = said(error);
      }
    } else if (found.unmarked.some(({ id }) => id === copyId)) {
      [seen, absent] = [true, 0];
      if (++unmarked >= LATE_POLLS) {
        return {
          state: "left",
          why: `${cloud} made it without the marks OpsCrew knows its own servers by, and OpsCrew deletes no other`,
          unmarked: true,
        };
      }
    } else if (++absent >= (seen ? ABSENT_POLLS : LATE_POLLS)) {
      if (seen) return { state: "deleted" };
      return requested() === "refused"
        ? { state: "none" }
        : left(`${cloud} was asked to make it and still didn't list it two minutes later`);
    }
  }
  return left(why);
}
