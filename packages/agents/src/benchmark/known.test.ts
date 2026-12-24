import { describe, expect, it } from "vitest";
import { BENCHMARK_START, benchmarkReport } from "../testing";
import { figureIn, knownReport } from "./known";

const DAY = 86_400;
const after = (days: number) => new Date((BENCHMARK_START + days * DAY) * 1000);
const report = benchmarkReport({ "cpu-one.rate": 1000 });
const now = { cores: 2, memoryMb: 3819, cpu: report.hardware.cpu, serverId: report.serverId ?? "" };

describe("knownReport (FR-10611)", () => {
  it("uses a report for a year", () => {
    expect(knownReport([report], now, after(364))).toBe(report);
    expect(knownReport([report], now, after(365))).toBeUndefined();
  });

  it("uses none once the server changed", () => {
    for (const change of [
      { cores: 4 },
      { memoryMb: 7800 },
      { cpu: "Another CPU" },
      { serverId: "f".repeat(32) },
    ]) {
      expect(knownReport([report], { ...now, ...change }, after(1)), JSON.stringify(change)).toBe(
        undefined,
      );
    }
    // The kernel's own part differs from boot to boot.
    expect(knownReport([report], { ...now, memoryMb: 3900 }, after(1))).toBe(report);
  });

  it("takes the newest one that measured something", () => {
    const newer = benchmarkReport({ "cpu-one.rate": 900 }, { runId: "aaaaaaaaaaaa" });
    const empty = benchmarkReport({}, { runId: "bbbbbbbbbbbb", outcome: "failed" });
    const found = knownReport([report, newer, empty], now, after(1));
    expect(found?.runId).toBe("aaaaaaaaaaaa");
    expect(found && figureIn(found, "cpu-one.rate")?.value).toBe(900);
  });
});
