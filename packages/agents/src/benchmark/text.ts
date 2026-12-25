/** A benchmark's plan and report as the terminal shows them (feature 106, FR-10604, FR-10609). */
import { BENCHMARK_IDS_KEPT, type BenchmarkPlan } from "@opscrew/connector-ssh-host";
import { listText, plural } from "@opscrew/core";
import { formatUtc } from "@opscrew/secops";
import type { BenchmarkFigure, BenchmarkPlanFile, BenchmarkReport, SkippedTest } from "./report";
import { MIN_AVAILABLE_MB, MIN_FREE_DISK_MB } from "./tests";

const MB = 1024 ** 2;

const size = (bytes: number): string =>
  bytes >= 1024 * MB ? `${(bytes / 1024 / MB).toFixed(1)} GB` : `${Math.ceil(bytes / MB)} MB`;

/** `45 s`, `6 minutes`. */
export const duration = (seconds: number): string =>
  seconds < 100 ? `${seconds} s` : plural(Math.round(seconds / 60), "minute");

const hardware = ({
  hardware: { cpu, cores, memoryMb, virtualization },
}: BenchmarkPlanFile): string =>
  `${cpu}, ${plural(cores, "core")}, ${size(memoryMb * MB)} of memory, ${virtualization === "none" ? "a machine of its own" : `a virtual server (${virtualization})`}`;

const skippedLines = (skipped: readonly SkippedTest[]): string[] =>
  skipped.map(({ title, message }) => `- ${title}: ${message}`);

/** What the user approves: every line of it follows from the plan the hash covers, or says "now". */
export function planText(file: BenchmarkPlanFile, plan: BenchmarkPlan): string {
  const others = file.affectedApps.map(({ app }) => app);
  const brings = [
    ...plan.tools.packages,
    ...plan.tools.downloads.map(({ name }) => name),
    ...(file.internet === undefined ? [] : ["M-Lab's own client"]),
  ];
  const copies = plan.tests.some((test) => test.kind === "service");
  const calls = [
    ...(plan.tests.some((test) => test.kind === "web") ? ["an app's own health address"] : []),
    ...(plan.tests.some((test) => test.kind === "game") ? ["the game's own status query"] : []),
  ];
  return [
    `Server: ${file.server === "app" ? "the app's server" : file.server} (${hardware(file)}).`,
    `It takes about ${duration(file.totalSeconds)}, ${duration(file.maxSeconds)} at most, and writes up to ${size(file.writesBytes)} to the disk.`,
    "",
    "The tests, one at a time:",
    ...file.tests.map((test) => {
      const more = [
        `${test.seconds} s`,
        `${size(test.memoryBytes)} of memory`,
        ...(test.writesBytes === 0 ? [] : [`writes up to ${size(test.writesBytes)}`]),
        ...(test.trafficBytes === undefined
          ? []
          : [`up to about ${(test.trafficBytes / 1e9).toFixed(1)} GB of traffic at 1 Gbit/s`]),
      ];
      return `- ${test.title}: ${more.join(", ")}`;
    }),
    ...(file.skipped.length === 0
      ? []
      : ["", "Not tested on this server:", ...skippedLines(file.skipped)]),
    ...(file.skippedNow.length === 0
      ? []
      : [
          "",
          "Left out as well, unless more is free when their turn comes:",
          ...skippedLines(file.skippedNow),
        ]),
    "",
    others.length === 0
      ? "No app of OpsCrew's runs there. Whatever else runs on the server answers more slowly meanwhile."
      : `${listText(others)} ${others.length === 1 ? "stays" : "stay"} online, but ${others.length === 1 ? "answers" : "answer"} more slowly meanwhile, and so does whatever else runs on the server. A deploy waits until the benchmark ends; a restore, a rotation or a move refuses to start. Until then automatic scaling, the rollback after a crash loop and scheduled restore drills pause.`,
    ...(plan.app === null || plan.apps.includes(plan.app) || plan.slower.includes(plan.app)
      ? []
      : [
          `OpsCrew has no folder for ${plan.app} on this server yet, so nothing there holds it: don't merge its first deploy before the benchmark ends.`,
        ]),
    `No test touches an app's database, cache, files or volumes.${copies ? " Each service is measured in a throwaway copy of the same image, with made-up data and the same memory limit." : ""}${calls.length === 0 ? "" : ` Of what runs there it calls only ${listText(calls)}.`}`,
    `It stops by itself when less than ${MIN_AVAILABLE_MB} MB of memory or ${MIN_FREE_DISK_MB / 1024} GB of disk is free, when programs wait for memory, when the kernel ends another program for lack of memory, or when an app that was healthy stops answering. Ctrl+C stops it too.`,
    `It brings ${listText(brings)}${copies || file.internet !== undefined ? ", and images the server doesn't have yet" : ""}. Nothing is installed, and everything it brought is removed at the end, also after a failure or a stop. Only the ids of the last ${BENCHMARK_IDS_KEPT} benchmarks stay, in the server's memory until it restarts, so that none runs twice by mistake.`,
    `When the connection drops it goes on. Its report, without any address or secret, then waits in the server's memory until OpsCrew fetches it, for ${plural(Math.round(file.reportWaitsSeconds / 3600), "hour")} at most.`,
    ...(file.leftovers
      ? ["An earlier benchmark was cut off there: this one first removes what it left."]
      : []),
    ...(file.internet === undefined ? [] : ["", file.internet.consent]),
  ].join("\n");
}

const number = (value: number): string =>
  value >= 100
    ? Math.round(value).toLocaleString("en-US")
    : value >= 10
      ? value.toFixed(1)
      : String(Number(value.toPrecision(2)));

const unitText = (unit: BenchmarkFigure["unit"]): string => ` ${unit}`;

/** `1,280 per second (1,277 to 1,281 in 3 runs; 1,310 on 2026-12-20)`. */
function figureText(figure: BenchmarkFigure): string {
  const { value, unit, low, high, runs, previous } = figure;
  const more = [
    ...(runs === 1 ? [] : [`${number(low)} to ${number(high)} in ${runs} runs`]),
    ...(previous === undefined ? [] : [`${number(previous.value)} on ${previous.at.slice(0, 10)}`]),
  ];
  return `${number(value)}${unitText(unit)}${more.length === 0 ? "" : ` (${more.join("; ")})`}`;
}

/** The share of CPU time the host took, in a sentence (FR-10609, decision 8). */
export function stealText(percent: number | null): string {
  if (percent === null) return "How much CPU time the host gave to others isn't known.";
  if (percent < 0.05) return "The host took no CPU time away while the CPU tests were at work.";
  return `While the CPU tests were at work, the host gave ${percent.toFixed(1)} % of the CPU time they asked for to others; without that their figures would have been higher by about as much. A share that stays high is the provider's to explain.`;
}

/** The report for the terminal. */
export function reportText(report: BenchmarkReport, flags: string): string {
  const { outcome, reason, figures, skipped, cleanup } = report;
  const lines = [
    `Benchmark of ${report.server === "app" ? "the app's server" : report.server}, ${formatUtc(report.startedAt)} (run ${report.runId})`,
    `${report.hardware.cpu}, ${plural(report.hardware.cores, "core")}, ${size(report.hardware.memoryMb * MB)} of memory`,
    ...(reason === null
      ? []
      : [
          "",
          `${outcome === "failed" ? "It failed" : "It ended early"}: ${reason.message}${figures.length === 0 ? "" : " What was measured until then follows."}`,
        ]),
  ];
  for (const [n, figure] of figures.entries()) {
    const [group = "", ...name] = figure.title.split(": ");
    if (figure.test !== figures[n - 1]?.test) lines.push("", group);
    lines.push(`  ${name.join(": ")}: ${figureText(figure)}`);
    const { verdict, meaning } = figure;
    if (verdict !== null) {
      lines.push(`    ${verdict.good ? "Good" : "Bad"}: ${verdict.limit} (${verdict.source}).`);
    }
    // Figures that mean the same get their sentence once, below the last of them.
    const next = figures[n + 1];
    if (next?.test !== figure.test || next.meaning !== meaning) lines.push(`    ${meaning}`);
  }
  if (figures.some((figure) => figure.id === "tls.handshakes" || figure.test.startsWith("cpu"))) {
    lines.push("", stealText(report.stealPercent));
  }
  if (report.udpErrors !== null && report.udpErrors > 0) {
    lines.push(
      `The server dropped ${plural(report.udpErrors, "UDP packet")} during the run; a game, a call or a stream would have missed them.`,
    );
  }
  if (skipped.length > 0) lines.push("", "Not measured:", ...skippedLines(skipped));
  if (!report.internet.measured) lines.push("", report.internet.message);
  lines.push(
    "",
    cleanup.complete
      ? "Everything the benchmark brought to the server is removed."
      : `Still on the server: ${listText(cleanup.left)}. \`opscrew benchmark --stop${report.server === "app" ? "" : ` --server-name ${report.server}`}${flags}\` tries again to remove it.`,
  );
  return lines.join("\n");
}
