/**
 * Where a lost server's data comes back from (feature 105, plan 2.3): its copies off the server
 * (`snapshots.offsite`), read on this computer with the user's age key.
 * - **The choice** ({@link lostData}), before anything is created: the newest complete copy, or the
 *   one `--restore` names. Each part of the lost server is in that copy or named with `--empty`;
 *   nothing else starts empty.
 * - **What the approval says of it** ({@link dataLines}): what each part comes back as, and what is
 *   lost, with the SHA-256 of the copy's record.
 * - **This computer's record of it** ({@link RestoreRecord}): which copy was approved, and how far
 *   its restore got (`lost-restore.ts`).
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { listText, OpsCrewError, sha256Hex, upperFirst, writeFileAtomic } from "@opscrew/core";
import { offsiteExpires, type SnapshotPart, snapshotParts } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  appCopyServers,
  type DeployPlan,
  snapshotFolders,
  snapshotOffsiteOf,
} from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { z } from "zod";
import { GITEA_ADDON, HEADSCALE_ADDON } from "../addons/with-data";
import type { PhaseDeps } from "../context";
import { readValidJson } from "../shared";
import { serverWords } from "../shared/server-address";
import { snapshotFields } from "../snapshot/folders";
import { type Relogin, reloginLines, restoreRelogins } from "../snapshot/generations";
import { digestOf, type Holder } from "../snapshot/restore-checks";
import {
  type BucketAbout,
  bucketAbout,
  bucketCopies,
  bucketObjects,
  filesOf,
  hideIdentity,
  type OffsiteBucket,
  offsiteBucket,
  offsiteNoun,
  partPath,
} from "../snapshot/restore-offsite";
import type { SnapshotRun } from "../snapshot/run";
import { type About, requireSnapshotId } from "../snapshot/store";
import { balancedCopies } from "./lost-balancer";
import { lostParts, NOTHING, partLoses, partWords, refused } from "./lost-refusals";
import { oldPrimaries } from "./old-primary";
import { type MoveBase, moveOf } from "./session";
import type { RetargetOptions } from "./types";

const DAY_MS = 24 * 60 * 60_000;
/** The days a copy must stay in its bucket from now on, for the move to end in. */
const KEPT_DAYS = 7;
/** The ids of copies a text names at most. */
const NAMED_COPIES = 10;

/** The copy a lost server's data comes back from. */
export interface LostCopy {
  id: string;
  /** When it was taken (ISO). */
  taken: string;
  /** The version that ran then (`sha256:<hex>`), or empty. */
  version: string;
  /** The SHA-256 of its record, which names each of its files. */
  sha256: string;
  record: BucketAbout;
  /** What goes back, by the name `--empty` takes: a service, or `app` for the app's own files. */
  parts: { owner: string; parts: SnapshotPart[] }[];
  /** The services rotated since, which get their current passwords again. */
  relogins: Relogin[];
  /** The size of the files that go back, in bytes. */
  bytes: number;
  /** What the approval says of it besides, line by line. */
  notes: string[];
}

/** What becomes of each part of the lost server's data. */
export interface LostData {
  /** The parts that start empty, each named by the user. */
  empty: string[];
  /** The copy the others come back from. */
  copy?: LostCopy | undefined;
}

/** What the user chose, and how to say the command again. */
export interface LostDataInput
  extends Pick<RetargetOptions, "empty" | "nameEmpty" | "restore" | "identity"> {
  /** Where the app goes. */
  to: string | undefined;
  /** The same command with these parts empty instead, and with `more` flags. */
  again: (chosen: { empty?: readonly string[]; more?: string }) => string;
}

/** The snapshot commands' run on this move's app: its bucket and its records are read with it. */
export function lostRun(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: NonNullable<RetargetOptions["services"]>,
  flags: string,
): SnapshotRun {
  return {
    deps,
    plan,
    environment: deps.paths.environment,
    flags,
    services: services.remote === undefined ? {} : { remote: services.remote },
  };
}

/** The bucket of the app's copies, as this computer reaches it. */
export async function lostBucket(
  run: SnapshotRun,
  services: NonNullable<RetargetOptions["services"]>,
  command: string,
): Promise<OffsiteBucket> {
  const bucket = await offsiteBucket(
    run,
    services.cloudflare === undefined ? {} : { cloudflare: services.cloudflare },
    command,
  );
  if (bucket === undefined) throw new Error("The plan has no copies off the server.");
  return bucket;
}

/** The part of the app's data a snapshot's part belongs to, by the name `--empty` takes. */
export function ownerOf(part: Pick<SnapshotPart, "name" | "kind">): string | undefined {
  if (part.kind === "gitea" || part.kind === "gitea-db") return undefined;
  return part.kind === "sqlite" || part.kind === "files" || part.kind === "volume"
    ? "app"
    : part.name;
}

/** What a copy holds of the plan's data on the app's server, and why it lacks the rest. */
interface Held {
  parts: Map<string, SnapshotPart[]>;
  why: Map<string, string>;
  /** What the approval says of a part that goes back. */
  notes: { owner: string; text: string }[];
}

function heldParts(plan: DeployPlan, about: About): Held {
  const held: Held = { parts: new Map(), why: new Map(), notes: [] };
  const owners = new Map<string, SnapshotPart[]>();
  for (const part of snapshotParts(plan, APP_SERVER)) {
    const owner = ownerOf(part);
    if (owner !== undefined) owners.set(owner, [...(owners.get(owner) ?? []), part]);
  }
  for (const [owner, parts] of owners) {
    const there: SnapshotPart[] = [];
    let why: string | undefined;
    for (const part of parts) {
      const entry = about.services.find((each) => each.name === part.name);
      const name = owner === "app" ? `its part ${part.name}` : "it";
      if (entry === undefined || "skipped" in entry) {
        const lacks = "was empty, or was left out, when the copy was made";
        if (owner !== "app") why = `${name} ${lacks}`;
        else {
          const text = `${part.name}, a part of the app's own files, ${lacks}: it starts empty.`;
          held.notes.push({ owner, text });
        }
      } else if ("failed" in entry) {
        why = `copying ${name} failed then`;
      } else if (entry.kind !== part.kind) {
        why = `${name} was ${entry.kind} then, and is ${part.kind} in opscrew/plan.yaml`;
      } else if (
        !part.online &&
        entry.image !== undefined &&
        part.image !== undefined &&
        digestOf(entry.image) !== digestOf(part.image)
      ) {
        why = `${name} ran ${entry.image} then and gets ${part.image} now, which may not open its files`;
      } else {
        there.push(part);
        if (!part.online && part.image !== undefined && entry.image === undefined) {
          const text = `The copy doesn't record which version of ${part.name} it was made with, and its files may open only in that one.`;
          held.notes.push({ owner, text });
        }
      }
    }
    if (why === undefined && there.length === 0) why = "they were empty, or were left out, then";
    if (why === undefined) held.parts.set(owner, there);
    else held.why.set(owner, why);
  }
  return held;
}

/** The ids of the copies whose record is in the bucket, the newest first. */
function copyIds(objects: readonly string[]): string[] {
  const timed = (id: string): string => (/^\d{8}T\d{6}Z$/.test(id) ? `1${id}` : `0${id}`);
  return [...bucketCopies(objects)]
    .filter(([, servers]) => servers.includes(APP_SERVER))
    .map(([id]) => id)
    .sort((a, b) => (timed(a) < timed(b) ? 1 : -1));
}

/** The files of the copy `about` that the bucket lacks. */
function missingFiles(objects: ReadonlySet<string>, about: About): string[] {
  return filesOf(about)
    .map(({ file }) => file)
    .filter((file) => !objects.has(partPath(about.id, APP_SERVER, file)));
}

/**
 * The copy `id` with what of it goes back: everything it holds of the plan but what starts `empty`.
 * @throws OpsCrewError when a service's passwords since can't be given back
 * ({@link restoreRelogins}).
 */
export async function lostCopy(
  run: SnapshotRun,
  record: BucketAbout,
  empty: readonly string[],
): Promise<{ copy: LostCopy; why: ReadonlyMap<string, string> }> {
  const { about, text } = record;
  const held = heldParts(run.plan, about);
  const parts = [...held.parts]
    .filter(([owner]) => !empty.includes(owner))
    .map(([owner, each]) => ({ owner, parts: each }));
  const flat = parts.flatMap((each) => each.parts);
  const holder: Holder = {
    server: APP_SERVER,
    name: serverWords(APP_SERVER),
    about,
    text,
    images: new Map(),
    planParts: snapshotParts(run.plan, APP_SERVER),
    parts: flat,
  };
  const files = new Set(flat.map((part) => part.file));
  return {
    copy: {
      id: about.id,
      taken: about.taken,
      version: about.version,
      sha256: sha256Hex(text),
      record,
      parts,
      relogins: await restoreRelogins(run, about.id, [holder]),
      bytes: filesOf(about)
        .filter(({ file }) => files.has(file))
        .reduce((sum, { size }) => sum + size, 0),
      notes: held.notes
        .filter(({ owner }) => parts.some((part) => part.owner === owner))
        .map(({ text }) => text),
    },
    why: held.why,
  };
}

/**
 * Stops when the storage would delete the copy before the move ended: the first scheduled snapshot
 * on the new server deletes what is older than `snapshots.offsite.days` where nothing else does.
 */
function requireKept(run: SnapshotRun, copy: LostCopy): string[] {
  const offsite = snapshotOffsiteOf(run.plan);
  if (offsite === undefined) return [];
  const age = (run.deps.clock.now().getTime() - Date.parse(copy.taken)) / DAY_MS;
  if (age + KEPT_DAYS <= offsite.days) return [];
  if (offsiteExpires(offsite.provider)) {
    return [
      `The ${offsiteNoun(run.plan)} deletes copies after ${offsite.days} days, and this one is ${Math.floor(age)} days old: finish the move soon.`,
    ];
  }
  throw refused(
    `The copy ${copy.id} is ${Math.floor(age)} days old, and copies are kept for ${offsite.days} days: the new server's first scheduled snapshot could delete it before the move ends.`,
    `Set \`snapshots.offsite.days\` to ${Math.ceil(age) + 30} in opscrew/plan.yaml, then run the same command again.`,
  );
}

/** The copy that was chosen, and what the others there could do. */
interface ChosenCopy {
  copy: LostCopy;
  /** Why the copy lacks a part. */
  why: ReadonlyMap<string, string>;
  /** The ids of the other copies in the bucket. */
  others: string[];
  /** The newest other copy that has a part which this one lacks, by the part's name. */
  elsewhere: ReadonlyMap<string, { id: string; taken: string }>;
}

/** Stops on the parts that no source brings back and nobody named, with the ways on. */
function requireNamed(
  missing: readonly string[],
  parts: readonly string[],
  input: LostDataInput,
  from: ChosenCopy | undefined,
): void {
  if (missing.length === 0) return;
  const them = missing.length === 1 ? "it" : "them";
  if (from === undefined) {
    throw refused(
      `The lost server held ${listText(missing.map(partWords))}, and OpsCrew has nothing to bring ${them} back from.`,
      [
        "There are three ways on.",
        "1. If your provider has a backup or a snapshot of the whole server, restore it in its console: then this move isn't needed.",
        "2. If you have a dump or a copy on another computer, keep it safe: after the move you can load it into the new server yourself.",
        `3. To start without that data, name each part: \`${input.again({ empty: parts })}\`.`,
      ].join(" "),
    );
  }
  const { copy, why, others, elsewhere } = from;
  const having = missing.flatMap((part) => {
    const other = elsewhere.get(part);
    return other === undefined ? [] : [{ part, other }];
  });
  const named = input.again({ empty: [...(input.empty ?? []), ...missing] });
  const start = `without that data, name it: \`${named}\`.`;
  throw refused(
    `The copy ${copy.id} (${formatUtc(copy.taken)}) can't bring back ${listText(missing.map((part) => `${partWords(part)}${why.has(part) ? ` (${why.get(part)})` : ""}`))}.`,
    having.length === 0
      ? `${others.length === 0 ? "" : "No other copy there has it either. "}To start ${start}`
      : [
          ...having.map(
            ({ part, other }) =>
              `The copy ${other.id} (${formatUtc(other.taken)}) has ${partWords(part)}: to take all of the data from that one, add \`--restore ${other.id}\`.`,
          ),
          `Or, to start ${start}`,
        ].join(" "),
  );
}

/**
 * What becomes of each part the lost server held: named with `--empty` (a terminal asks for the
 * name of a part that no copy has), or brought back from a copy off the server. Reads only.
 * @throws OpsCrewError, with nothing changed: a part nobody named that no source brings back, a
 * wrong key (`SECRETS_KEY_REJECTED`), a copy that is incomplete or not there.
 */
export async function lostData(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: NonNullable<RetargetOptions["services"]>,
  input: LostDataInput,
  flags: string,
): Promise<LostData> {
  const parts = lostParts(plan);
  const named = new Set(input.empty ?? []);
  const unknown = [...named].filter((name) => !parts.includes(name));
  if (unknown.length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--empty ${listText(unknown)}: the lost server held nothing of that name. ${NOTHING}`,
      {
        hint:
          parts.length === 0
            ? "It held no data of the app: run the command without --empty."
            : `It held ${listText(parts)}.`,
      },
    );
  }
  if (input.restore !== undefined) requireSnapshotId(input.restore);
  const offsite = snapshotOffsiteOf(plan) !== undefined;
  if (!offsite && (input.restore !== undefined || input.identity !== undefined)) {
    throw refused(
      `${plan.app.name} had no copies off the server (snapshots.offsite in opscrew/plan.yaml), so ${input.restore === undefined ? "--key-file opens nothing" : "--restore has nothing to bring back"}.`,
      "Leave --restore and --key-file out, then run the command again: it says what the lost server held and which ways there are.",
    );
  }
  const open = () => parts.filter((part) => !named.has(part));
  if (input.restore !== undefined && open().length === 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      parts.length === 0
        ? `--restore ${input.restore}: the lost server held no data of ${plan.app.name}. ${NOTHING}`
        : `--restore ${input.restore} brings nothing back, since every part starts empty (${parts.map((part) => `--empty ${part}`).join(" ")}). ${NOTHING}`,
      { hint: "Use --restore, or name every part with --empty, not both." },
    );
  }
  // The monitoring's figures are never in a copy.
  const from =
    offsite && open().some((part) => part !== "monitoring")
      ? await chooseCopy(deps, plan, services, input, { open: open(), flags })
      : undefined;
  const back = new Set(from?.copy.parts.map(({ owner }) => owner) ?? []);
  const missing = () => open().filter((part) => !back.has(part));
  // A part that another copy has is never asked about: the user would give it up unknowingly.
  requireNamed(
    missing().filter((part) => from?.elsewhere.has(part)),
    parts,
    input,
    from,
  );
  if (deps.interactive && input.nameEmpty !== undefined) {
    for (const owner of missing()) {
      if (await input.nameEmpty({ owner, loses: partLoses(plan, owner) })) named.add(owner);
    }
  }
  requireNamed(missing(), parts, input, from);
  const empty = parts.filter((part) => named.has(part));
  return from === undefined || back.size === 0 ? { empty } : { empty, copy: from.copy };
}

/** The newest of the copies `ids` that has each of `parts`; one that can't be read has none. */
async function copiesWith(
  plan: DeployPlan,
  parts: readonly string[],
  ids: readonly string[],
  read: (id: string) => Promise<About | undefined>,
): Promise<Map<string, { id: string; taken: string }>> {
  const found = new Map<string, { id: string; taken: string }>();
  for (const id of ids) {
    if (parts.every((part) => found.has(part))) break;
    const about = await read(id).catch((error: unknown) => {
      if (error instanceof OpsCrewError && error.code === "ARTIFACT_INVALID") return undefined;
      throw error;
    });
    if (about === undefined) continue;
    const held = heldParts(plan, about).parts;
    for (const part of parts) {
      if (held.has(part) && !found.has(part)) found.set(part, { id, taken: about.taken });
    }
  }
  return found;
}

/** The copy the parts `open` come back from: `--restore`'s, or the newest complete one. */
async function chooseCopy(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: NonNullable<RetargetOptions["services"]>,
  input: LostDataInput,
  { open, flags }: { open: readonly string[]; flags: string },
): Promise<ChosenCopy> {
  const { name } = plan.app;
  const noun = offsiteNoun(plan);
  const parts = listText(open.filter((part) => part !== "monitoring").map(partWords));
  const without = `To start without that data instead, name each part: \`${input.again({ empty: lostParts(plan) })}\`.`;
  if (input.to === "portainer") {
    throw refused(
      `${name} has copies of ${parts} off the server, and OpsCrew can't put them into a Portainer during such a move yet.`,
      `Set the app up on a server first (\`--to own\`, or a cloud provider), with its data. After \`--finish\` you can move it into your Portainer. ${without}`,
    );
  }
  // Servers on demand are deleted before anything is created (`lost-pool.ts`).
  // Behind a provider's load balancer the others can't reach the new server's database before they
  // are deployed again, which the move does once the data is back (126, `lost-balancer-steps.ts`).
  if (appCopyServers(plan).length > balancedCopies(plan).length) {
    throw refused(
      `${name} also runs on other servers, whose copies of the app would write to the database while it is brought back.`,
      `Stop the app on each of them (as deploy, in the app's folder: \`docker compose stop\`), and take app.servers, the workers' servers and scaling out of opscrew/plan.yaml. Then run the same command again. After the move, put them back and run \`opscrew provision${flags}\`.`,
    );
  }
  const { identity } = input;
  if (identity === undefined) {
    throw refused(
      `${name} has copies of ${parts} off the server, and they open only with your age key.`,
      `Add the key's file, the one \`--key-out\` wrote when the copies were turned on: \`${input.again({ more: " --key-file <file>" })}\`. The key stays on this computer. ${without}`,
    );
  }
  const run = lostRun(deps, plan, services, flags);
  hideIdentity(run, identity);
  deps.reporter.step(`Looking for a copy of ${name}'s data in the off-server ${noun}`);
  const bucket = await lostBucket(run, services, input.again({}));
  const objects = await bucketObjects(run, bucket);
  const there = new Set(objects);
  const ids = copyIds(objects);
  const listed = ids.length === 0 ? "none" : listText(ids.slice(0, NAMED_COPIES));
  const wanted = input.restore;
  if (wanted !== undefined && !ids.includes(wanted)) {
    throw refused(
      `The off-server ${noun} has no complete copy ${wanted}.`,
      `It has ${listed}. ${ids.length === 0 ? without : "Name one of these with `--restore`, or leave it out for the newest."}`,
    );
  }
  const skipped: string[] = [];
  for (const id of wanted === undefined ? ids : [wanted]) {
    let why: string;
    try {
      const record = await bucketAbout(run, bucket, identity, id, APP_SERVER);
      const lacks = missingFiles(there, record.about);
      if (lacks.length === 0) {
        const { copy, why: held } = await lostCopy(run, record, input.empty ?? []);
        if (wanted !== undefined || copy.parts.length > 0) {
          copy.notes.push(...requireKept(run, copy), ...skipped);
          const others = ids.filter((each) => each !== id);
          if (others.length > 0) {
            copy.notes.push(
              `Other copies there: ${listText(others.slice(0, NAMED_COPIES))}. To take one of them, stop here and add \`--restore <id>\`.`,
            );
          }
          const lacking = open.filter(
            (part) => part !== "monitoring" && !copy.parts.some(({ owner }) => owner === part),
          );
          const elsewhere = await copiesWith(plan, lacking, others, async (other) => {
            const { about } = await bucketAbout(run, bucket, identity, other, APP_SERVER);
            return missingFiles(there, about).length === 0 ? about : undefined;
          });
          return { copy, why: held, others, elsewhere };
        }
        why = "it holds none of that data";
      } else {
        why = `${listText(lacks)} ${lacks.length === 1 ? "is" : "are"} missing in the ${noun}`;
      }
    } catch (error) {
      if (!(error instanceof OpsCrewError) || error.code !== "ARTIFACT_INVALID") throw error;
      why = "its record can't be read";
    }
    if (wanted !== undefined) {
      const others = ids.filter((each) => each !== wanted).slice(0, NAMED_COPIES);
      throw refused(
        `The copy ${wanted} in the off-server ${noun} can't be used: ${why}.`,
        others.length === 0 ? without : `The others there are ${listText(others)}. ${without}`,
      );
    }
    skipped.push(`OpsCrew can't use the copy ${id}: ${why}.`);
  }
  throw refused(
    `The off-server ${noun} has no copy that brings ${parts} back.${skipped.length === 0 ? "" : ` ${skipped.join(" ")}`}`,
    without,
  );
}

/** What becomes of the lost server's data, line by line, for the approval. */
export function dataLines(plan: DeployPlan, data: LostData, flags: string): string[] {
  const { name } = plan.app;
  const { copy, empty } = data;
  const parts = lostParts(plan);
  const addons = [GITEA_ADDON, HEADSCALE_ADDON]
    .filter((addon) => addon.on(plan))
    .map(
      ({ label }) => `Your ${label} was on that server too, and this move doesn't bring it back.`,
    );
  if (parts.length === 0) return [`Data: ${name} kept none on that server.`, ...addons];
  const uncopiedFolders = snapshotFolders(plan, "none");
  const uncopied = uncopiedFolders.map(({ name }) => name);
  const none =
    uncopied.length === 0
      ? []
      : [
          `In no copy, as the plan says (${snapshotFields(uncopiedFolders)}: "none"), so ${uncopied.length === 1 ? "its files are lost for good and it starts" : "their files are lost for good and they start"} empty: ${listText(uncopied)}.`,
        ];
  const loses = (part: string) => `  - ${upperFirst(partWords(part))}: ${partLoses(plan, part)}`;
  if (copy === undefined) {
    return [
      snapshotOffsiteOf(plan) === undefined
        ? "Data that was on that server. OpsCrew has no copy to bring back, so all of it is lost:"
        : "Data that was on that server. You start each part empty, so all of it is lost here:",
      ...parts.map(loses),
      ...none,
      ...addons,
    ];
  }
  const taken = formatUtc(copy.taken);
  const app = copy.parts.some(({ owner }) => owner === "app");
  return [
    `Data that comes back, from the copy ${copy.id} that was made off the server on ${taken}:`,
    ...copy.parts.map(
      ({ owner }) =>
        `  - ${upperFirst(partWords(owner))}: as at ${taken}. Everything after that is lost.`,
    ),
    ...(empty.length === 0
      ? []
      : ["Data that starts empty, as you named it, so all of it is lost:", ...empty.map(loses)]),
    ...none,
    `The SHA-256 of the copy's record: ${copy.sha256}.`,
    "This computer downloads the copy and opens it with your key, which never leaves this computer.",
    `${name} starts only once all of that is back. If the restore breaks off, the app stays off, and \`opscrew retarget${flags} --key-file <file>\` restores it again from the start.`,
    ...reloginLines(copy.relogins),
    ...(app
      ? oldPrimaries(plan).map(({ name: db }) => {
          const since = plan.deployment.replicas?.[db]?.fencedAt;
          return `The app's own files are older than ${db}: the files are as at ${taken}, and ${db} went on after that${since === undefined ? "" : ` (it was promoted on ${formatUtc(since)})`}. Rows in it may name files that are gone.`;
        })
      : []),
    ...addons,
    ...copy.notes,
  ];
}

const RestoreRecordSchema = z.strictObject({
  /** The move it belongs to (its `startedAt`). */
  startedAt: z.string(),
  /** The copy the user approved; none when every part starts empty after all. */
  copy: z
    .strictObject({
      id: z.string(),
      sha256: z.string(),
      version: z.string(),
      taken: z.string(),
    })
    .optional(),
  /** The snapshot's parts a restore began to write on the new server. */
  begun: z.array(z.string()),
  /** Every part is back, so only the app's start is left. */
  restored: z.boolean(),
  /** The app may have run there on restored data. */
  ran: z.boolean(),
});

/**
 * `.opscrew/retarget-restore.json`: the copy a move off a lost server restores, and how far it got,
 * until its data is back. Machine-local.
 */
export type RestoreRecord = z.infer<typeof RestoreRecordSchema>;

const recordFile = (deps: Pick<PhaseDeps, "paths">): string =>
  join(deps.paths.stateDir, "retarget-restore.json");

/** This computer's {@link RestoreRecord} of the recorded move. */
export async function readRestoreRecord(
  session: Pick<MoveBase, "deps" | "plan">,
): Promise<RestoreRecord | undefined> {
  const record = await readValidJson(recordFile(session.deps), RestoreRecordSchema);
  return record?.startedAt === moveOf(session).startedAt ? record : undefined;
}

export async function writeRestoreRecord(
  deps: Pick<PhaseDeps, "paths">,
  record: RestoreRecord,
): Promise<void> {
  await writeFileAtomic(recordFile(deps), `${JSON.stringify(record)}\n`);
}

export async function forgetRestoreRecord(deps: Pick<PhaseDeps, "paths">): Promise<void> {
  await rm(recordFile(deps), { force: true });
}

/** The record of `copy`, approved now, for the move that started at `startedAt`. */
export const newRestoreRecord = (startedAt: string, copy: LostCopy): RestoreRecord => ({
  startedAt,
  copy: { id: copy.id, sha256: copy.sha256, version: copy.version, taken: copy.taken },
  begun: [],
  restored: false,
  ran: false,
});
