/**
 * The reports `advise` and `design` may use (feature 106, FR-10611): of the last year, with
 * figures, and of the same hardware as the server has now.
 */
import type { BenchmarkReport } from "./report";

const YEAR_MS = 365 * 86_400_000;

/** Memory differs a little from boot to boot (the kernel's own part). */
const SAME_MEMORY = 0.05;

/** What the server is now, as far as the caller has read it. */
export interface ServerNow {
  cores: number;
  memoryMb: number;
  cpu?: string;
  serverId?: string;
}

/** The newest of `reports` (oldest first) that still says something about the server `now`. */
export function knownReport(
  reports: readonly BenchmarkReport[],
  now: ServerNow,
  at: Date,
): BenchmarkReport | undefined {
  return reports.findLast(
    ({ figures, startedAt, serverId, hardware }) =>
      figures.length > 0 &&
      at.getTime() - Date.parse(startedAt) < YEAR_MS &&
      hardware.cores === now.cores &&
      Math.abs(hardware.memoryMb - now.memoryMb) <= now.memoryMb * SAME_MEMORY &&
      (now.cpu === undefined || hardware.cpu === now.cpu) &&
      (now.serverId === undefined || serverId === now.serverId),
  );
}

/** The figure `id` (`<test>.<figure>`) of `report`. */
export const figureIn = (report: BenchmarkReport, id: string) =>
  report.figures.find((figure) => figure.id === id);
