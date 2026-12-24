/**
 * What `opscrew benchmark` keeps on the user's computer (feature 106, FR-10610), in the app's
 * private state folder: the runs it still has to fetch and the last reports. The times of the
 * internet tests are in the user's own folder, as M-Lab's limit is for a server, whichever app the
 * test was asked for. Neither file holds a secret or an address, and one that can't be read counts
 * as none.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { BenchmarkRunIdSchema } from "@opscrew/connector-ssh-host";
import { ensureStateDir, type ProjectPaths, writeFileAtomic } from "@opscrew/core";
import { z } from "zod";
import { readValidJson } from "../shared/files";
import { type BenchmarkReport, BenchmarkReportSchema } from "./report";

/** The reports kept, for comparing and for `advise`. */
const KEPT_REPORTS = 10;
const DAY_MS = 86_400_000;

const RootImageSchema = z.object({
  /** The server's name in the app's plan. */
  server: z.string(),
  /** Which machine that was ({@link hostKey}): the name stays when the app moves to another. */
  host: z.string(),
  image: z.string(),
});
/** An image a benchmark brought to a server, to be removed there. */
export type RootImageNote = z.infer<typeof RootImageSchema>;

const StoreSchema = z.object({
  schemaVersion: z.literal(1),
  /** The runs this computer started and has no report of yet, one for each server. */
  pending: z.array(z.object({ runId: BenchmarkRunIdSchema, server: z.string() })).default([]),
  /**
   * The images a login becomes root in that a benchmark of this computer's brought to a server, until
   * they are removed again.
   */
  rootImages: z.array(RootImageSchema).default([]),
  /** The newest last. One of a later version is left out. */
  reports: z.array(z.unknown()).default([]),
});

export interface BenchmarkStore {
  pending: { runId: string; server: string }[];
  rootImages: RootImageNote[];
  reports: BenchmarkReport[];
}

const fileOf = (paths: ProjectPaths): string => path.join(paths.stateDir, "benchmark.json");

export async function readBenchmarkStore(paths: ProjectPaths): Promise<BenchmarkStore> {
  const none: BenchmarkStore = { pending: [], rootImages: [], reports: [] };
  let value: unknown;
  try {
    value = JSON.parse(await readFile(fileOf(paths), "utf8"));
  } catch {
    return none;
  }
  const parsed = StoreSchema.safeParse(value);
  if (!parsed.success) return none;
  const { pending, rootImages, reports } = parsed.data;
  return {
    pending,
    rootImages,
    reports: reports.flatMap((report) => {
      const known = BenchmarkReportSchema.safeParse(report);
      return known.success ? [known.data] : [];
    }),
  };
}

export async function writeBenchmarkStore(
  paths: ProjectPaths,
  store: BenchmarkStore,
): Promise<void> {
  await ensureStateDir(paths);
  const kept = { schemaVersion: 1, ...store, reports: store.reports.slice(-KEPT_REPORTS) };
  await writeFileAtomic(fileOf(paths), `${JSON.stringify(kept, null, 2)}\n`);
}

/** The store with `report` as its newest one. */
export function withReport(store: BenchmarkStore, report: BenchmarkReport): BenchmarkStore {
  return {
    ...withoutPending(store, report.runId),
    reports: [...store.reports.filter((one) => one.runId !== report.runId), report],
  };
}

/** The store once there is nothing more to fetch of `runId`. */
export function withoutPending(store: BenchmarkStore, runId: string): BenchmarkStore {
  return { ...store, pending: store.pending.filter((run) => run.runId !== runId) };
}

/** Tells one server from another without keeping its address. */
export const hostKey = (host: string): string =>
  createHash("sha256").update(host).digest("hex").slice(0, 16);

/** Keeps whether the root image of `note` is to be removed. */
export async function keepRootImage(
  paths: ProjectPaths,
  note: RootImageNote,
  there: boolean,
): Promise<void> {
  const store = await readBenchmarkStore(paths);
  const same = (one: RootImageNote) =>
    one.server === note.server && one.host === note.host && one.image === note.image;
  if (store.rootImages.some(same) === there) return;
  const others = store.rootImages.filter((one) => !same(one));
  await writeBenchmarkStore(paths, { ...store, rootImages: there ? [...others, note] : others });
}

/** When an internet test was started, by the server's id. */
const InternetTestsSchema = z.record(z.string(), z.array(z.iso.datetime()));

/** The file of {@link internetTests}, for every app of this computer's user. */
const internetFile = (paths: ProjectPaths): string =>
  path.join(paths.homeDir, "benchmark-internet.json");

/** The internet tests this computer started on `server` in the last day, for any app there. */
export async function internetTests(
  paths: ProjectPaths,
  server: string,
  now: Date,
): Promise<string[]> {
  const tests = await readValidJson(internetFile(paths), InternetTestsSchema);
  return (tests?.[server] ?? []).filter((at) => now.getTime() - Date.parse(at) < DAY_MS);
}

/** Keeps `times` as the internet tests of `server`, and lets go of what is older than a day. */
export async function writeInternetTests(
  paths: ProjectPaths,
  server: string,
  times: readonly string[],
  now: Date,
): Promise<void> {
  const tests = (await readValidJson(internetFile(paths), InternetTestsSchema)) ?? {};
  const kept = Object.entries({ ...tests, [server]: times }).flatMap(([id, all]) => {
    const recent = all.filter((at) => now.getTime() - Date.parse(at) < DAY_MS);
    return recent.length === 0 ? [] : [[id, recent] as const];
  });
  await mkdir(paths.homeDir, { recursive: true });
  await writeFileAtomic(
    internetFile(paths),
    `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`,
  );
}
