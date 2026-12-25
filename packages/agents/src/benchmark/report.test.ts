/** A run's log as a report (feature 106, FR-10609, FR-10610, FR-10620, SC-10604). */
import { parseBenchmarkEvent } from "@opscrew/connector-ssh-host";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { BENCHMARK_START, benchmarkLog, testPlan } from "../testing";
import { containersOf, factsOf } from "./__fixtures__/facts";
import {
  BenchmarkPlanFileSchema,
  type BenchmarkReport,
  BenchmarkReportSchema,
  noteOf,
  parseReport,
  planFileOf,
  reportOf,
} from "./report";
import { type ChooseOptions, chooseTests, INTERNET_TERMS } from "./tests";
import { planText, reportText } from "./text";

const RUN = "0123456789ab";
const NOW = new Date("2026-12-24T12:30:00.000Z");
const facts = factsOf({ containers: containersOf("shop"), apps: ["shop"], games: [] });
const choose = (options: Partial<ChooseOptions> = {}) =>
  chooseTests({ facts, server: "app", environment: "prod", plan: testPlan(), ...options });
const fileOf = (choice = choose()) =>
  planFileOf(choice, {
    runId: RUN,
    cliVersion: "1.2.3",
    createdAt: NOW,
    leftovers: false,
    reportWaitsSeconds: 86_400,
  });
const reportFrom = (
  change: (log: string[]) => string[] = (log) => log,
  o: Partial<Parameters<typeof reportOf>[1]> = {},
  choice = choose(),
) =>
  reportOf(
    change(benchmarkLog(choice.plan, noteOf(choice))).flatMap(
      (line) => parseBenchmarkEvent(line) ?? [],
    ),
    {
      runId: RUN,
      cliVersion: "1.2.3",
      plan: choice.plan,
      skipped: [],
      removal: { clean: true, left: [] },
      now: NOW,
      ...o,
    },
  );
const upTo = (log: string[], pattern: RegExp) =>
  log.slice(0, log.findIndex((line) => pattern.test(line)) + 1);
const text64 = (text: string) => Buffer.from(text).toString("base64");

describe("the plan's file", () => {
  it("names the tests, what gets slower and what the hash is, and nothing of the server's address", () => {
    const file = fileOf(
      choose({ facts: { ...facts, containers: [...facts.containers, ...containersOf("blog")] } }),
    );
    expect(BenchmarkPlanFileSchema.parse(JSON.parse(JSON.stringify(file)))).toEqual(file);
    expect(file).toMatchObject({
      schemaVersion: 1,
      kind: "opscrew-benchmark-plan",
      cliVersion: "1.2.3",
      runId: RUN,
      createdAt: "2026-12-24T12:30:00.000Z",
      app: "shop",
      environment: "prod",
      serverId: facts.serverId,
      reportWaitsSeconds: 86_400,
    });
    expect(file.affectedApps).toContainEqual({ app: "blog", environment: null });
    expect(file.internet).toBeUndefined();
    expect(file.tests.find((test) => test.id === "disk")).toMatchObject({
      title: "Disk",
      writesBytes: expect.any(Number),
    });
    expect(JSON.stringify(file)).not.toMatch(/127\.0\.0\.1|\/srv\/|\/var\/|@sha256/);
  });

  it("has M-Lab's terms word for word only when the internet test was asked for", () => {
    const file = fileOf(choose({ internet: true }));
    expect(file.internet).toEqual({
      provider: INTERNET_TERMS.provider,
      privacyPolicy: INTERNET_TERMS.privacyPolicy,
      consent: INTERNET_TERMS.consent,
    });
    expect(file.tests.at(-1)).toMatchObject({ id: "internet", trafficBytes: 3_300_000_000 });
    expect(planText(file, choose({ internet: true }).plan)).toContain(INTERNET_TERMS.consent);
  });

  it("says that nothing holds the first deploy of an app without a folder there", () => {
    const words = /OpsCrew has no folder for shop on this server yet.*don't merge its first deploy/;
    expect(planText(fileOf(), choose().plan)).not.toMatch(words);
    const bare = choose({ facts: factsOf() });
    expect(planText(fileOf(bare), bare.plan)).toMatch(words);
  });

  it("says what gets slower beside no app too, and what else pauses", () => {
    const bare = choose({ facts: factsOf({ containers: [] }), jobs: ["web"] });
    const text = planText(fileOf(bare), { ...bare.plan, app: null });
    expect(text).not.toContain("nothing gets slower");
    expect(text).toContain("Whatever else runs on the server answers more slowly meanwhile.");
    expect(text).not.toContain("automatic scaling");
    expect(planText(fileOf(), choose().plan)).toContain(
      "automatic scaling, the rollback after a crash loop and scheduled restore drills pause",
    );
    // What isn't OpsCrew's runs beside its apps too.
    expect(planText(fileOf(), choose().plan)).toMatch(
      /more slowly meanwhile, and so does whatever else runs on the server\./,
    );
  });

  it("reads as a plan a person can approve", () => {
    expect(planText(fileOf(), choose().plan)).toMatchSnapshot();
  });
});

describe("the report", () => {
  it("gives every figure with its spread, its meaning and no judgement of OpsCrew's own", () => {
    const { report, details } = reportFrom();
    expect(BenchmarkReportSchema.parse(JSON.parse(JSON.stringify(report)))).toEqual(report);
    expect(details).toEqual([]);
    expect(report).toMatchObject({
      outcome: "completed",
      reason: null,
      startedAt: "2026-12-24T12:00:00.000Z",
      udpErrors: 3,
      cleanup: { complete: true, left: [] },
      internet: { measured: false },
    });
    expect(report.stealPercent).toBe(2);
    expect(new Set(report.figures.map((figure) => figure.test))).toEqual(
      new Set(choose().plan.tests.map((test) => test.id)),
    );
    for (const figure of report.figures) {
      expect(figure.runs, figure.id).toBe(3);
      expect(figure.meaning, figure.id).toMatch(/^[A-Z].*\.$/s);
      expect(figure.verdict).toBeNull();
      expect(figure.low <= figure.value && figure.value <= figure.high).toBe(true);
    }
    expect(reportText(report, "")).toMatchSnapshot();
  });

  it("takes the host's share only from around the CPU tests, and says nothing it doesn't know", () => {
    const { report } = reportFrom((log) => [
      // Outside a CPU test it is another figure: the server was idle.
      `${BENCHMARK_START} steal cpu  0 0 0 0 0 0 0 0`,
      ...log.filter(
        (line, n) => !(/ steal /.test(line) && / begin cpu-all$/.test(log[n - 1] ?? "")),
      ),
      `${BENCHMARK_START + 900} steal cpu  1 0 0 0 0 0 0 9000`,
    ]);
    expect(report.stealPercent).toBe(2);
    expect(reportText(report, "")).toContain(
      "While the CPU tests were at work, the host gave 2.0 % of the CPU time they asked for to others",
    );
    const without = reportFrom((log) => log.filter((line) => !/ steal /.test(line))).report;
    expect(without.stealPercent).toBeNull();
    expect(reportText(without, "")).toContain("isn't known");
  });

  it("says when a test's own container reached its memory limit, and blames no server", () => {
    const { report } = reportFrom((log) =>
      log.flatMap((line) => {
        if (!/ result service-db /.test(line)) return [line];
        return / read 1 /.test(line)
          ? [`${BENCHMARK_START + 30} failed service-db read 1 137 ${text64("Killed")}`]
          : [];
      }),
    );
    expect(report.outcome).toBe("completed");
    expect(report.skipped.find((test) => test.id === "service-db")).toMatchObject({
      code: "failed",
      message: "Its throwaway container reached its own memory limit.",
    });
    const killed = reportFrom((log) => [
      ...upTo(log, / end cpu-all$/),
      `${BENCHMARK_START + 90} stopped killed`,
      `${BENCHMARK_START + 92} done`,
    ]).report;
    expect(killed.reason?.message).toBe(
      "The kernel ended a program on the server for lack of memory, so OpsCrew stopped the benchmark.",
    );
  });

  it("names the app that stopped answering", () => {
    const stopped = (what: string) =>
      reportFrom((log) => [
        ...upTo(log, / end cpu-all$/),
        `${BENCHMARK_START + 90} stopped app${what}`,
        `${BENCHMARK_START + 92} done`,
      ]).report.reason?.message;
    expect(stopped(" blog")).toBe(
      "The app blog on the server was healthy and stopped answering, so OpsCrew stopped the benchmark.",
    );
    expect(stopped("")).toMatch(/^A container on the server that was healthy stopped answering/);
  });

  it("calls the middle run's latest wake-up what it is", () => {
    const choice = choose({ jobs: ["game"] });
    const wake = reportFrom(undefined, {}, choice).report.figures.find(
      (figure) => figure.id === "wake.worst",
    );
    expect(wake?.runs).toBe(3);
    expect(wake?.meaning).not.toContain("at worst");
    expect(wake?.meaning).toMatch(
      /In the middle one of the runs the latest step came \S+ µs late\.$/,
    );
  });

  it("takes the middle one of the runs", () => {
    const rate = (value: number) => text64(`events per second:  ${value}`);
    let n = 0;
    const { report } = reportFrom((log) =>
      log.map((line) =>
        / result cpu-one /.test(line)
          ? line.replace(/\S+$/, rate([1200, 900, 1000][n++] ?? 0))
          : line,
      ),
    );
    expect(report.figures.find((figure) => figure.id === "cpu-one.rate")).toMatchObject({
      value: 1000,
      low: 900,
      high: 1200,
      runs: 3,
    });
  });

  it("compares with the last report of the same server, and only with the same test", () => {
    const before: BenchmarkReport = { ...reportFrom().report, runId: "ba9876543210" };
    const older: BenchmarkReport = {
      ...before,
      runId: "aaaaaaaaaaaa",
      endedAt: "2026-01-01T00:00:00.000Z",
    };
    const [first] = before.figures;
    const { report } = reportFrom(undefined, { previous: [before, older] });
    expect(report.figures[0]?.previous).toEqual({ value: first?.value, at: before.endedAt });
    const elsewhere = { ...before, serverId: "f".repeat(32) };
    expect(
      reportFrom(undefined, { previous: [elsewhere] }).report.figures[0]?.previous,
    ).toBeUndefined();
    const other = {
      ...before,
      figures: before.figures.map((figure) => ({ ...figure, comparableWith: "0000" })),
    };
    expect(
      reportFrom(undefined, { previous: [other] }).report.figures[0]?.previous,
    ).toBeUndefined();
  });

  it("keeps a figure comparable over a new build of the same image, not over a new version", () => {
    const keyWith = (image: string) => {
      const choice = choose({
        facts: factsOf({
          apps: ["shop"],
          containers: containersOf("shop").map((container) =>
            container.service === "db" ? { ...container, project: "shop", image } : container,
          ),
        }),
      });
      return reportFrom(undefined, {}, choice).report.figures.find(
        (figure) => figure.test === "service-db",
      )?.comparableWith;
    };
    const digest = (letter: string) => `@sha256:${letter.repeat(64)}`;
    const key = keyWith(`postgres:17-alpine${digest("a")}`);
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(keyWith(`postgres:17-alpine${digest("b")}`)).toBe(key);
    expect(keyWith(`postgres:18-alpine${digest("b")}`)).not.toBe(key);
  });

  it.each([
    ["asked", "stopped"],
    ["memory", "stopped"],
    ["pressure", "stopped"],
    ["killed", "stopped"],
    ["disk", "stopped"],
    ["app shop", "stopped"],
    ["time", "stopped"],
    ["interrupted", "failed"],
    ["folder", "failed"],
    ["ids", "failed"],
  ])("ends in a report when the run stops early: %s", (why, outcome) => {
    const { report } = reportFrom((log) => [
      ...upTo(log, / end cpu-all$/),
      `${BENCHMARK_START + 90} stopped ${why}`,
      `${BENCHMARK_START + 92} cleaned`,
      `${BENCHMARK_START + 92} done`,
    ]);
    expect(report).toMatchObject({ outcome, reason: { code: why.split(" ")[0] } });
    expect(report.figures.map((figure) => figure.id)).toEqual(["cpu-one.rate", "cpu-all.rate"]);
    expect(report.skipped).toContainEqual({
      id: "disk",
      title: "Disk",
      code: "not-reached",
      message: "The benchmark ended before its turn.",
    });
    expect(reportText(report, "")).toContain("What was measured until then follows.");
  });

  it("says so when the log is gone, breaks off, or has no figure", () => {
    const early = (log: string[]) => upTo(log, / end cpu-one$/);
    expect(reportFrom(early, { lost: true }).report.reason?.code).toBe("log-lost");
    expect(reportFrom(early).report).toMatchObject({
      outcome: "failed",
      reason: { code: "interrupted" },
    });
    expect(
      reportFrom((log) => log.filter((line) => !line.includes(" result "))).report,
    ).toMatchObject({ outcome: "failed", reason: { code: "nothing-measured" }, figures: [] });
  });

  it("names what was left out at its turn, and keeps a tool's own words out of the file", () => {
    const secret = fakeSecret("cloudflare-token");
    const { report, details } = reportFrom((log) =>
      log.flatMap((line) => {
        if (/ (begin|result) memory/.test(line)) return [];
        if (/ (result) service-db write /.test(line)) return [];
        if (/ end memory$/.test(line))
          return [`${BENCHMARK_START + 20} skipped memory memory`, line];
        if (/ result disk /.test(line)) {
          return / 1 /.test(line)
            ? [`${BENCHMARK_START + 30} failed disk read 1 1 ${text64(`/srv/data/x: ${secret}`)}`]
            : [];
        }
        return [line];
      }),
    );
    expect(report.outcome).toBe("completed");
    const code = (id: string) => report.skipped.find((test) => test.id === id)?.code;
    expect([code("memory"), code("disk")]).toEqual(["memory", "failed"]);
    expect(details.join("\n")).toContain("/srv/data/x");
    expect(JSON.stringify(report)).not.toContain("/srv/data");
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it("says what is left when the removal didn't work", () => {
    const { report } = reportFrom(undefined, { removal: { clean: false, left: ["containers"] } });
    expect(report.cleanup).toEqual({ complete: false, left: ["containers"] });
    expect(reportText(report, " --app blog --env staging")).toContain(
      "Still on the server: containers. `opscrew benchmark --stop --app blog --env staging` tries again to remove it.",
    );
    const data = { ...report, server: "data", environment: "staging" };
    expect(reportText(data, "")).toContain("`opscrew benchmark --stop --server-name data` tries");
  });

  it("says which internet speed was measured", () => {
    const choice = choose({ internet: true });
    const { report } = reportFrom(undefined, {}, choice);
    expect(report.internet.measured).toBe(true);
    expect(report.figures.filter((figure) => figure.test === "internet")).toHaveLength(4);
    const without = reportFrom(
      (log) => log.filter((line) => !/ result internet /.test(line)),
      {},
      choice,
    );
    expect(without.report.internet).toEqual({
      measured: false,
      message: "The internet speed was asked for, but it could not be measured.",
    });
  });
});

describe("a report file", () => {
  it("is read back, and anything else refused", () => {
    const { report } = reportFrom();
    expect(parseReport(JSON.stringify(report))).toEqual(report);
    for (const text of ["", "[]", JSON.stringify({ ...report, schemaVersion: 2 })]) {
      expect(() => parseReport(text)).toThrow(/no benchmark report/);
    }
  });
});
