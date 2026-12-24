/**
 * What `opscrew benchmark` keeps on the user's computer (feature 106, FR-10610), in the app's
 * private state folder: the run it still has to fetch, the times of the internet tests, and the
 * last reports. It holds no secret and no address, and a file that can't be read counts as none.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { BenchmarkRunIdSchema } from "@opscrew/connector-ssh-host";
import { ensureStateDir, type ProjectPaths, writeFileAtomic } from "@opscrew/core";
import { z } from "zod";
import { type BenchmarkReport, BenchmarkReportSchema } from "./report";

/** The reports kept, for comparing and for `advise`. */
const KEPT_REPORTS = 10;

const StoreSchema = z.object({
  schemaVersion: z.literal(1),
  /** A run this computer started and has no report of yet. */
  pending: z.object({ runId: BenchmarkRunIdSchema, server: z.string() }).optional(),
  /** When this computer started an internet test, in the last day (M-Lab's limit). */
  internet: z.array(z.iso.datetime()).default([]),
  /** The newest last. One of a later version is left out. */
  reports: z.array(z.unknown()).default([]),
});

export interface BenchmarkStore {
  pending?: { runId: string; server: string } | undefined;
  internet: string[];
  reports: BenchmarkReport[];
}

const fileOf = (paths: ProjectPaths): string => path.join(paths.stateDir, "benchmark.json");

export async function readBenchmarkStore(paths: ProjectPaths): Promise<BenchmarkStore> {
  const none: BenchmarkStore = { internet: [], reports: [] };
  let value: unknown;
  try {
    value = JSON.parse(await readFile(fileOf(paths), "utf8"));
  } catch {
    return none;
  }
  const parsed = StoreSchema.safeParse(value);
  if (!parsed.success) return none;
  const { pending, internet, reports } = parsed.data;
  return {
    ...(pending === undefined ? {} : { pending }),
    internet,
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
  const { pending, internet, reports } = store;
  return {
    ...(pending === undefined || pending.runId === report.runId ? {} : { pending }),
    internet,
    reports: [...reports.filter((one) => one.runId !== report.runId), report],
  };
}
