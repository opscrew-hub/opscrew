import { describe, expect, it } from "vitest";
import {
  cloudSchedule,
  readSchedule,
  runsPerMonth,
  type ScheduleTarget,
  scheduleDays,
  shortestGapSeconds,
} from "./schedule";

const TARGETS = ["aws", "azure", "gcp"] as const;
const MINUTES = 24 * 60;

const read = (schedule: string) => readSchedule({ name: "job", schedule });
const translate = (schedule: string, target: ScheduleTarget) =>
  cloudSchedule({ name: "nightly", schedule }, target);

/** Every time of a month a server runs the schedule at, as `day hh:mm`. */
function serverTimes(schedule: string, year: number, month: number): string[] {
  const { hours, minutes } = read(schedule);
  return scheduleDays(read(schedule), year, month).flatMap((day) =>
    hours.flatMap((hour) => minutes.map((minute) => `${day} ${hour}:${minute}`)),
  );
}

/** A field of numbers as every cloud's documentation reads it. */
function allows(field: string, value: number, min: number): boolean {
  return field.split(",").some((part) => {
    const [span = "", step] = part.split("/");
    if (span === "*" || step !== undefined) {
      const from = span === "*" ? min : Number(span);
      return value >= from && (value - from) % Number(step ?? 1) === 0;
    }
    const [from = Number.NaN, to = from] = span.split("-").map(Number);
    return value >= from && value <= to;
  });
}

/** The same, by the rules the cloud documents for its own schedule. */
function cloudTimes(text: string, target: ScheduleTarget, year: number, month: number): string[] {
  const [minute = "", hour = "", monthDay = "", months = "", weekDay = "", years] = text.split(" ");
  expect(years).toBe(target === "aws" ? "*" : undefined);
  if (target === "aws")
    expect([monthDay, weekDay].filter((field) => field === "?")).toHaveLength(1);
  if (!allows(months, month, 1)) return [];
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const runsOn = (day: number): boolean => {
    const date = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    const inMonth = monthDay === "L" ? day === last : monthDay !== "?" && allows(monthDay, day, 1);
    if (target === "aws") {
      if (weekDay === "?") return inMonth;
      const [of = "", nth] = weekDay.split("#");
      return nth === undefined
        ? allows(of, date + 1, 1)
        : date + 1 === Number(of) && Math.ceil(day / 7) === Number(nth);
    }
    const inWeek = allows(weekDay, date, 0);
    return monthDay !== "*" && weekDay !== "*" ? inMonth || inWeek : inMonth && inWeek;
  };
  const times: string[] = [];
  for (let day = 1; day <= last; day++) {
    if (!runsOn(day)) continue;
    for (let at = 0; at < MINUTES; at++) {
      const [h, m] = [Math.floor(at / 60), at % 60];
      if (allows(hour, h, 0) && allows(minute, m, 0)) times.push(`${day} ${h}:${m}`);
    }
  }
  return times;
}

/** One table for every target; a cloud without an entry refuses the schedule. */
const TABLE: { schedule: string; aws?: string; five?: string; azure?: false }[] = [
  { schedule: "* * * * *", aws: "* * * * ? *", five: "* * * * *" },
  { schedule: "*/15 * * * *", aws: "0/15 * * * ? *", five: "*/15 * * * *" },
  { schedule: "5/20 * * * *", aws: "5,25,45 * * * ? *", five: "5,25,45 * * * *" },
  { schedule: "*/7 * * * *", aws: "0/7 * * * ? *", five: "*/7 * * * *" },
  { schedule: "10-20/5 9-17 * * *", aws: "10,15,20 9-17 * * ? *", five: "10,15,20 9-17 * * *" },
  { schedule: "0,30 08 * * *", aws: "0,30 8 * * ? *", five: "0,30 8 * * *" },
  { schedule: "0 3 * * 1-5", aws: "0 3 ? * 2-6 *", five: "0 3 * * 1-5" },
  { schedule: "0 3 * * 0", aws: "0 3 ? * 1 *", five: "0 3 * * 0" },
  { schedule: "0 3 * * 7", aws: "0 3 ? * 1 *", five: "0 3 * * 0" },
  { schedule: "0 3 ? * MON,Friday", aws: "0 3 ? * 2,6 *", five: "0 3 * * 1,5" },
  { schedule: "0 3 * * 6,7", aws: "0 3 ? * 1,7 *", five: "0 3 * * 0,6" },
  { schedule: "0 0 31 * *", aws: "0 0 31 * ? *", five: "0 0 31 * *" },
  { schedule: "0 0 28-31 * *", aws: "0 0 28-31 * ? *", five: "0 0 28-31 * *" },
  { schedule: "0 0 29 2 *", aws: "0 0 29 2 ? *", five: "0 0 29 2 *" },
  { schedule: "0 0 29 feb ?", aws: "0 0 29 2 ? *", five: "0 0 29 2 *" },
  { schedule: "0 0 1 jan-mar,july *", aws: "0 0 1 1-3,7 ? *", five: "0 0 1 1-3,7 *" },
  { schedule: "0 0 1 */3 *", aws: "0 0 1 1/3 ? *", five: "0 0 1 */3 *" },
  { schedule: "0 0 */10 * *", aws: "0 0 1,11,21,31 * ? *", five: "0 0 1,11,21,31 * *" },
  { schedule: "0 0 */1 * 1", aws: "0 0 * * ? *", five: "0 0 * * *" },
  { schedule: "0 0 1 * 0-6", aws: "0 0 * * ? *", five: "0 0 * * *" },
  { schedule: "0 0 13 * 5", five: "0 0 13 * 5", azure: false },
  { schedule: "0 0 1,15 * sun", five: "0 0 1,15 * 0", azure: false },
  { schedule: "@hourly", aws: "0 * * * ? *", five: "0 * * * *" },
  { schedule: "@daily", aws: "0 0 * * ? *", five: "0 0 * * *" },
  { schedule: "@weekly", aws: "0 0 ? * 1 *", five: "0 0 * * 0" },
  { schedule: "@monthly", aws: "0 0 1 * ? *", five: "0 0 1 * *" },
  { schedule: "@yearly", aws: "0 0 1 1 ? *", five: "0 0 1 1 *" },
  { schedule: "@annually", aws: "0 0 1 1 ? *", five: "0 0 1 1 *" },
  { schedule: "0 30 4 * * * *", aws: "30 4 * * ? *", five: "30 4 * * *" },
  { schedule: "0 0 L * *", aws: "0 0 L * ? *" },
  { schedule: "0 0 * * mon#2", aws: "0 0 ? * 2#2 *" },
  { schedule: "0 0 15W * *" },
  { schedule: "0 0 LW * *" },
  { schedule: "0 0 1,L * *" },
  { schedule: "0 0 * * 5L" },
  { schedule: "*/10 * * * * * *" },
  { schedule: "30 0 4 * * * *" },
  { schedule: "0 0 1 1 * 2030" },
  { schedule: "0 0 30 2 *" },
];

describe("a job's schedule on every target", () => {
  // Two years of every minute, for three clouds: a busy machine takes more than Vitest's five seconds.
  it.each(TABLE)("$schedule", { timeout: 60_000 }, ({ schedule, aws, five, azure }) => {
    const wanted = { aws, azure: azure === false ? undefined : five, gcp: five };
    for (const target of TARGETS) {
      const expected = wanted[target];
      if (expected === undefined) {
        expect(() => translate(schedule, target)).toThrow(
          `The scheduled job "nightly" has the schedule \`${schedule}\`, which can't be used: `,
        );
        continue;
      }
      expect(translate(schedule, target)).toBe(expected);
      // A common year and a leap year, with every length of month.
      for (const year of [2027, 2028]) {
        for (let month = 1; month <= 12; month++) {
          expect(cloudTimes(expected, target, year, month)).toEqual(
            serverTimes(schedule, year, month),
          );
        }
      }
    }
  });

  it("says what to write instead", () => {
    expect(() => translate("0 0 13 * 5", "aws")).toThrow(
      "Write `*` for one of the two, or two jobs with one of them each",
    );
    expect(() => translate("*/10 * * * * * *", "gcp")).toThrow("such as `* * * * *`");
    expect(() => translate("0 0 L * *", "azure")).toThrow("for the last day of the month, `28-31`");
    expect(() => translate("0 0 1 1 * 2030", "azure")).toThrow("Write it without the last field");
  });
});

describe("what a cloud can't be told", () => {
  /** The texts before each cloud had a row of its own (feature 119). */
  const NAMES = {
    aws: "AWS's scheduler",
    azure: "Azure's job scheduler",
    gcp: "Google's Cloud Scheduler",
  } as const;

  it.each(TARGETS)("is said with %s's own scheduler", (target) => {
    const cloud = NAMES[target];
    const said = (schedule: string) => {
      try {
        return translate(schedule, target);
      } catch (error) {
        return (error as Error).message.replace(/^.*?which can't be used: /, "");
      }
    };
    expect(said("*/10 * * * * * *")).toBe(
      `it runs several times a minute, and ${cloud} starts a job at most once a minute. Write five fields, such as \`* * * * *\` for once a minute, or make it a worker that waits between its runs.`,
    );
    expect(said("30 0 4 * * * *")).toBe(
      `it starts at second 30, and ${cloud} starts jobs on the minute. Write 0 for the seconds, or leave that field out.`,
    );
    expect(said("0 0 13 * 5")).toBe(
      target === "gcp"
        ? "0 0 13 * 5"
        : `it names days of the month and days of the week. A server runs it on a day that matches either, which ${cloud} can't be told in one schedule. Write \`*\` for one of the two, or two jobs with one of them each (a day that matches both then gets both).`,
    );
    expect(said("0 0 LW * *")).toBe(
      `${cloud} can't be told \`LW\`. Write the days as numbers; for the last day of the month, \`28-31\` and a command that ends at once when tomorrow is in the same month.`,
    );
    expect(said("0 0 L * *")).toBe(
      target === "aws" ? "0 0 L * ? *" : said("0 0 LW * *").replace("LW", "L"),
    );
  });
});

describe("the days a server runs a schedule on", () => {
  it.each<[string, number, number, number[]]>([
    // Both day fields set: a day that matches either.
    ["0 0 13 * 5", 2026, 2, [6, 13, 20, 27]],
    ["0 0 1 * 1", 2026, 9, [1, 7, 14, 21, 28]],
    ["0 0 31 * *", 2026, 4, []],
    ["0 0 29 2 *", 2026, 2, []],
    ["0 0 29 2 *", 2028, 2, [29]],
    ["0 0 */15 * *", 2026, 2, [1, 16]],
    ["0 0 L * *", 2028, 2, [29]],
    // 2026-08-01 is a Saturday, 2026-05-31 a Sunday: a month's edge is never crossed.
    ["0 0 1W * *", 2026, 8, [3]],
    ["0 0 LW * *", 2026, 5, [29]],
    ["0 0 * * 5L", 2026, 7, [31]],
    ["0 0 * * 1#1", 2026, 6, [1]],
    ["0 0 * * 1#5", 2026, 2, []],
  ])("%s in %i-%i", (schedule, year, month, days) => {
    expect(scheduleDays(read(schedule), year, month)).toEqual(days);
  });
});

describe("a schedule no server runs", () => {
  it.each([
    "60 * * * *",
    "0 24 * * *",
    "0 0 0 * *",
    "0 0 * 13 *",
    "0 0 * * 8",
    "0 0 * * fri-sun",
    "0 0 * * 5-7",
    "20-10 * * * *",
    "0 22-5/3 * * *",
    "*/0 * * * *",
    "*/60 * * * *",
    "0 0 * * 01",
    "a b c d e",
    "@reboot",
    "@midnight",
  ])("%s names the job", (schedule) => {
    expect(() => read(schedule)).toThrow(
      `The scheduled job "job" has the schedule \`${schedule}\`, which can't be used: `,
    );
  });
});

describe("the time between two runs", () => {
  const DAY = 24 * 60 * 60;
  it.each<[string, number]>([
    ["* * * * *", 60],
    ["*/10 * * * * * *", 10],
    // From minute 56 to the next hour.
    ["*/7 * * * *", 4 * 60],
    ["0 9-17 * * *", 60 * 60],
    ["0 23,1 * * *", 2 * 60 * 60],
    // Twice on a day, with days between: never closer than on that day.
    ["0 1,23 1 * *", 22 * 60 * 60],
    ["0 23,1 1,2 * *", 2 * 60 * 60],
    // The 31st and the 1st are neighbours.
    ["0 1,20 1,31 * *", 5 * 60 * 60],
    ["0 0 1 * *", DAY],
    ["@yearly", DAY],
  ])("%s", (schedule, seconds) => {
    expect(shortestGapSeconds(read(schedule))).toBe(seconds);
  });

  it("counts the runs of an average month", () => {
    expect(runsPerMonth(read("0 0 1 * *"))).toBe(1);
    expect(runsPerMonth(read("@daily"))).toBeCloseTo(30.4375, 4);
    expect(runsPerMonth(read("*/15 * * * *"))).toBeCloseTo(30.4375 * 96, 4);
    expect(runsPerMonth(read("0 0 29 2 *"))).toBeCloseTo(1 / 48, 5);
  });
});
