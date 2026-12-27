/**
 * The schedules of the plan's jobs (`processes.cron[].schedule`): when supercronic runs one on a
 * server, and the same times in a cloud's own syntax, or why that cloud can't say them (feature
 * 110). A schedule is never rounded: a cloud either runs a job when a server would, or refuses it.
 */
import type { ManagedCloudProviderId } from "@opscrew/contracts";

/** A schedule as supercronic reads it (its `cronexpr` package): the values each field allows. */
export interface Schedule {
  seconds: number[];
  minutes: number[];
  hours: number[];
  /** Days of the month; absent when the field allows every day. */
  monthDays?: number[];
  /** Days of the week, 0 (Sunday) to 6; absent when the field allows every day. */
  weekDays?: number[];
  months: number[];
  /** Days a list can't say: `L`, `LW`, `15W`, `5L` and `2#1`, in lower case. */
  special: { monthDays: string[]; weekDays: string[] };
  /** Whether the schedule names years. */
  years: boolean;
}

/** Clouds whose own scheduler starts a job: every managed cloud. */
export type ScheduleTarget = ManagedCloudProviderId;

/** supercronic's `@` words, spelled out with their seconds and years. */
const WORDS: Readonly<Record<string, string>> = {
  "@yearly": "0 0 0 1 1 * *",
  "@annually": "0 0 0 1 1 * *",
  "@monthly": "0 0 0 1 * * *",
  "@weekly": "0 0 0 * * 0 *",
  "@daily": "0 0 0 * * * *",
  "@hourly": "0 0 * * * * *",
};

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const WEEK_DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

interface Field {
  name: string;
  min: number;
  max: number;
  /** Names a value may have, in full or by their first three letters. */
  names?: { list: string[]; first: number };
}

const FIELDS = {
  second: { name: "seconds", min: 0, max: 59 },
  minute: { name: "minutes", min: 0, max: 59 },
  hour: { name: "hours", min: 0, max: 23 },
  monthDay: { name: "day of the month", min: 1, max: 31 },
  month: { name: "month", min: 1, max: 12, names: { list: MONTHS, first: 1 } },
  weekDay: { name: "day of the week", min: 0, max: 6, names: { list: WEEK_DAYS, first: 0 } },
  year: { name: "year", min: 1970, max: 2099 },
} as const satisfies Record<string, Field>;

const range = (from: number, to: number, step = 1): number[] => {
  const values: number[] = [];
  for (let value = from; value <= to; value += step) values.push(value);
  return values;
};

/** One value of a field, or undefined when it isn't one. */
function readValue(text: string, field: Field): number | undefined {
  if (field.names) {
    const { list, first } = field.names;
    const at = list.findIndex((name) => name === text || name.slice(0, 3) === text);
    if (at !== -1) return at + first;
  }
  if (!/^\d+$/.test(text) || text.length > Math.max(2, String(field.max).length)) return undefined;
  const value = Number(text);
  if (field === FIELDS.weekDay) {
    // supercronic runs `01` to `07` on Sundays; nobody means that, so they are no value here.
    if (text.length > 1) return undefined;
    return value === 7 ? 0 : value <= 6 ? value : undefined;
  }
  return value >= field.min && value <= field.max ? value : undefined;
}

interface Parsed {
  /** Absent when an entry is `*` or `?`. */
  values?: number[];
  special: string[];
}

function parseField(text: string, field: Field, special?: RegExp): Parsed {
  const refuse = (entry: string): never => {
    throw new Error(`\`${entry}\` is not something its ${field.name} field can say`);
  };
  const values = new Set<number>();
  const specials: string[] = [];
  let every = false;
  const entries = text
    .toLowerCase()
    .split(",")
    .filter((entry) => entry !== "");
  if (entries.length === 0) refuse(text);
  for (const entry of entries) {
    if (entry === "*" || entry === "?") {
      every = true;
      continue;
    }
    if (special?.test(entry)) {
      specials.push(entry);
      continue;
    }
    const [span = "", stepText, more] = entry.split("/");
    const [from = "", to, extra] = span.split("-");
    if (more !== undefined || extra !== undefined) refuse(entry);
    const step = stepText === undefined ? 1 : /^\d{1,2}$/.test(stepText) ? Number(stepText) : 0;
    if (step < 1 || step > field.max) refuse(entry);
    if (from === "*" && to === undefined) {
      for (const value of range(field.min, field.max, step)) values.add(value);
      continue;
    }
    const first = readValue(from, field) ?? refuse(entry);
    // `5/10` means from 5 to the field's end.
    const last =
      to !== undefined
        ? (readValue(to, field) ?? refuse(entry))
        : stepText === undefined
          ? first
          : field.max;
    if (last < first) refuse(entry);
    for (const value of range(first, last, step)) values.add(value);
  }
  return {
    ...(every ? {} : { values: [...values].sort((a, b) => a - b) }),
    special: every ? [] : specials,
  };
}

/** A name or number of a week day, as {@link readValue} reads it. */
const WEEK_DAY = `(?:[0-7]|${WEEK_DAYS.map((day) => `${day}|${day.slice(0, 3)}`).join("|")})`;

/**
 * Reads a schedule as supercronic does: five fields, six with a year, seven with seconds first and
 * a year last, or an `@` word.
 *
 * @throws in plain English, when supercronic would not run it.
 */
function parseSchedule(text: string): Schedule {
  const spelled = WORDS[text] ?? text;
  const fields = spelled.trim().split(/ +/);
  if (fields.length < 5 || fields.length > 7) {
    throw new Error(
      `it is neither five fields nor one of ${Object.keys(WORDS)
        .map((word) => `\`${word}\``)
        .join(", ")}`,
    );
  }
  const second = fields.length === 7 ? (fields.shift() as string) : "0";
  const [minute = "", hour = "", monthDay = "", month = "", weekDay = "", year = "*"] = fields;
  const every = (field: Field) => range(field.min, field.max);
  const monthDays = parseField(monthDay, FIELDS.monthDay, /^(?:l|lw|(?:0?[1-9]|[12]\d|3[01])w)$/);
  const weekDays = parseField(weekDay, FIELDS.weekDay, new RegExp(`^${WEEK_DAY}(?:l|#[1-5])$`));
  // A field that says every day in other words (`*/1`) sets the days of a schedule whose other day
  // field names some: the server then runs it every day.
  const allDays = monthDays.values?.length === 31 || weekDays.values?.length === 7;
  const days = (parsed: Parsed) =>
    allDays || (parsed.values === undefined && parsed.special.length === 0)
      ? undefined
      : (parsed.values ?? []);
  const inMonth = days(monthDays);
  const inWeek = days(weekDays);
  return {
    seconds: parseField(second, FIELDS.second).values ?? every(FIELDS.second),
    minutes: parseField(minute, FIELDS.minute).values ?? every(FIELDS.minute),
    hours: parseField(hour, FIELDS.hour).values ?? every(FIELDS.hour),
    ...(inMonth ? { monthDays: inMonth } : {}),
    ...(inWeek ? { weekDays: inWeek } : {}),
    months: parseField(month, FIELDS.month).values ?? every(FIELDS.month),
    special: allDays
      ? { monthDays: [], weekDays: [] }
      : { monthDays: monthDays.special, weekDays: weekDays.special },
    years: parseField(year, FIELDS.year).values !== undefined,
  };
}

const DAY_SECONDS = 86_400;

/** The day of the month closest to `day` that is a working day of the same month. */
function workingDay(day: number, weekDay: number, last: number): number {
  if (weekDay === 6) return day > 1 ? day - 1 : day + 2;
  if (weekDay === 0) return day < last ? day + 1 : day - 2;
  return day;
}

/** The days of a month (1 to 12) on which a server runs the schedule, its years left out. */
export function scheduleDays(schedule: Schedule, year: number, month: number): number[] {
  if (!schedule.months.includes(month)) return [];
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const all = range(1, last);
  if (!schedule.monthDays && !schedule.weekDays) return all;
  const weekDayOf = (day: number) => new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const named = (text: string) => readValue(text, FIELDS.weekDay);
  // With both day fields set, a day that either names is one.
  return all.filter(
    (day) =>
      schedule.monthDays?.includes(day) ||
      schedule.weekDays?.includes(weekDayOf(day)) ||
      schedule.special.monthDays.some((entry) => {
        if (entry === "l") return day === last;
        const wanted = entry === "lw" ? last : Number(entry.slice(0, -1));
        return wanted <= last && day === workingDay(wanted, weekDayOf(wanted), last);
      }) ||
      schedule.special.weekDays.some((entry) => {
        const [name = "", nth] = entry.split("#");
        return nth === undefined
          ? weekDayOf(day) === named(name.slice(0, -1)) && day > last - 7
          : weekDayOf(day) === named(name) && Math.ceil(day / 7) === Number(nth);
      }),
  );
}

/** The calendar repeats after 28 years, leap days included, for as long as a plan can live. */
const CYCLE = { from: 2024, years: 28 } as const;

/** Every day of the cycle the schedule runs on, as days since 1970. */
function cycleDays(schedule: Schedule): number[] {
  return range(CYCLE.from, CYCLE.from + CYCLE.years - 1).flatMap((year) =>
    range(1, 12).flatMap((month) =>
      scheduleDays(schedule, year, month).map(
        (day) => Date.UTC(year, month - 1, day) / 1000 / DAY_SECONDS,
      ),
    ),
  );
}

/** The seconds of a day at which it runs. */
const timesOf = ({ hours, minutes, seconds }: Schedule): number[] =>
  hours.flatMap((hour) =>
    minutes.flatMap((minute) => seconds.map((second) => (hour * 60 + minute) * 60 + second)),
  );

/** How often it runs in a month, on average: for the price of a job. */
export function runsPerMonth(schedule: Schedule): number {
  return (cycleDays(schedule).length * timesOf(schedule).length) / (CYCLE.years * 12);
}

/**
 * The shortest time between two runs, in seconds and at most a day: how long a run may take before
 * the next is due.
 */
export function shortestGapSeconds(schedule: Schedule): number {
  const times = timesOf(schedule);
  const gaps = times.slice(1).map((time, at) => time - (times[at] as number));
  const days = cycleDays(schedule);
  if (days.some((day, at) => at > 0 && day - (days[at - 1] as number) === 1)) {
    gaps.push(DAY_SECONDS - (times.at(-1) as number) + (times[0] as number));
  }
  return Math.min(DAY_SECONDS, ...gaps);
}

/** A field for a cloud: `*`, a step from the field's start, or its values with ranges. */
function fieldText(values: number[], field: Field, every: (step: number) => string): string {
  const [first = 0, second] = values;
  if (values.length === field.max - field.min + 1) return "*";
  const step = (second ?? first) - first;
  if (
    first === field.min &&
    values.length > 2 &&
    values.join() === range(field.min, field.max, step).join()
  ) {
    return every(step);
  }
  return listText(values);
}

/** `1-5,15`: a list with its ranges of three values or more written as ranges. */
function listText(values: number[]): string {
  const parts: string[] = [];
  for (let at = 0; at < values.length; ) {
    let end = at;
    while (values[end + 1] === (values[end] as number) + 1) end++;
    if (end - at >= 2) parts.push(`${values[at]}-${values[end]}`);
    else parts.push(...values.slice(at, end + 1).map(String));
    at = end + 1;
  }
  return parts.join(",");
}

/** How one cloud's scheduler takes a schedule. */
interface CloudCron {
  /** The scheduler in a sentence. */
  readonly name: string;
  /** Whether days of the month beside days of the week mean either of them, as on a server. */
  readonly eitherDay: boolean;
  /** Its fields for the days of the month and of the week; undefined when it can't say them. */
  readonly days: (schedule: Schedule) => [string, string] | undefined;
  /** Every `step`th value of a field, from its lowest one on. */
  readonly every: (step: number, field: Field) => string;
  /** What follows the five fields. */
  readonly end: string;
}

const CLOUD_CRON: Readonly<Record<ScheduleTarget, CloudCron>> = {
  aws: {
    name: "AWS's scheduler",
    eitherDay: false,
    days: awsDays,
    // AWS documents steps with their start (`0/15`), the others with `*/15`.
    every: (step, { min }) => `${min}/${step}`,
    end: " *",
  },
  azure: {
    name: "Azure's job scheduler",
    eitherDay: false,
    days: listedDays,
    every: (step) => `*/${step}`,
    end: "",
  },
  gcp: {
    name: "Google's Cloud Scheduler",
    eitherDay: true,
    days: listedDays,
    every: (step) => `*/${step}`,
    end: "",
  },
};

/** What a cloud can't say about a schedule, and what to write instead. */
function objection(schedule: Schedule, target: ScheduleTarget): string | undefined {
  const { seconds, monthDays, weekDays, special } = schedule;
  const { name: cloud, eitherDay, days } = CLOUD_CRON[target];
  if (cycleDays(schedule).length === 0) {
    return "it names a day that no month in it has, so it would never run. Write a day the month has";
  }
  if (seconds.length > 1) {
    return `it runs several times a minute, and ${cloud} starts a job at most once a minute. Write five fields, such as \`* * * * *\` for once a minute, or make it a worker that waits between its runs`;
  }
  if (seconds[0] !== 0) {
    return `it starts at second ${seconds[0]}, and ${cloud} starts jobs on the minute. Write 0 for the seconds, or leave that field out`;
  }
  if (schedule.years) {
    return "it names years, which OpsCrew leaves out on a cloud. Write it without the last field, and turn the job off when its time is over";
  }
  const specials = [...special.monthDays, ...special.weekDays];
  if (monthDays && weekDays && !eitherDay) {
    return `it names days of the month and days of the week. A server runs it on a day that matches either, which ${cloud} can't be told in one schedule. Write \`*\` for one of the two, or two jobs with one of them each (a day that matches both then gets both)`;
  }
  if (specials.length > 0 && days(schedule) === undefined) {
    return `${cloud} can't be told \`${specials.join(",").toUpperCase()}\`. Write the days as numbers; for the last day of the month, \`28-31\` and a command that ends at once when tomorrow is in the same month`;
  }
  return undefined;
}

/** The day fields as lists; undefined when a list can't say them. */
function listedDays({ monthDays, weekDays, special }: Schedule): [string, string] | undefined {
  if (special.monthDays.length + special.weekDays.length > 0) return undefined;
  // A cron that reads `*/2` as "every day" would join the two differently.
  return [monthDays ? listText(monthDays) : "*", weekDays ? listText(weekDays) : "*"];
}

/** The day fields of an AWS schedule, one of which must be `?`; undefined when AWS can't say them. */
function awsDays({ monthDays, weekDays, special }: Schedule): [string, string] | undefined {
  // AWS documents `L` and `n#m` only as the whole field.
  if (special.monthDays.length > 0) {
    const alone = monthDays?.length === 0 && special.monthDays.join() === "l";
    return alone ? ["L", "?"] : undefined;
  }
  if (special.weekDays.length > 0) {
    const [day = "", nth] = (special.weekDays[0] as string).split("#");
    const alone = weekDays?.length === 0 && special.weekDays.length === 1 && nth !== undefined;
    return alone ? ["?", `${(readValue(day, FIELDS.weekDay) as number) + 1}#${nth}`] : undefined;
  }
  // AWS counts the week's days from 1, a Sunday.
  if (weekDays) return ["?", listText(weekDays.map((day) => day + 1))];
  return [monthDays ? listText(monthDays) : "*", "?"];
}

/**
 * A job's schedule in the cloud's own syntax, in UTC: AWS's six fields (without `cron(…)`), or the
 * others' five fields.
 *
 * @throws naming the job and what to write instead, when the cloud can't run it at the same times
 *   as a server.
 */
export function cloudSchedule(
  job: { name: string; schedule: string },
  target: ScheduleTarget,
): string {
  const schedule = readSchedule(job);
  const why = objection(schedule, target);
  if (why !== undefined) throw refusal(job, why);
  const { days, every, end } = CLOUD_CRON[target];
  const text = (values: number[], field: Field) =>
    fieldText(values, field, (step) => every(step, field));
  const time = `${text(schedule.minutes, FIELDS.minute)} ${text(schedule.hours, FIELDS.hour)}`;
  const months = text(schedule.months, FIELDS.month);
  const [inMonth, inWeek] = days(schedule) as [string, string];
  return `${time} ${inMonth} ${months} ${inWeek}${end}`;
}

const refusal = (job: { name: string; schedule: string }, why: string): Error =>
  new Error(
    `The scheduled job "${job.name}" has the schedule \`${job.schedule}\`, which can't be used: ${why}.`,
  );

/**
 * A job's schedule as a server reads it. supercronic starts no job at all while one line of its
 * crontab is wrong, so `design` reads every schedule before a plan gets it.
 *
 * @throws naming the job and what to write instead, when a server can't run it.
 */
export function readSchedule(job: { name: string; schedule: string }): Schedule {
  try {
    return parseSchedule(job.schedule);
  } catch (error) {
    throw refusal(
      job,
      `${(error as Error).message}. Write minutes, hours, day of the month, month and day of the week, such as \`0 3 * * 1\` for Mondays at 03:00 UTC`,
    );
  }
}
