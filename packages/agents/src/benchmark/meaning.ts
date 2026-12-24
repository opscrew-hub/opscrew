/**
 * What each figure of a benchmark means (feature 106, FR-10609), in one sentence for people who
 * don't run servers for a living. It says "good" or "bad" only where an official source gives a
 * limit ({@link Verdict}). None of the figures has one so far: the services' own documentation
 * gives no limit for a server of any size, so each sentence says what the figure decides instead.
 */
import type { BenchmarkTest } from "@opscrew/connector-ssh-host";
import { serviceSpec } from "@opscrew/iac-templates";
import { SelfHostedServiceKindSchema } from "@opscrew/plan-schema";

/** A judgement an official source backs. */
export interface Verdict {
  good: boolean;
  limit: string;
  source: string;
}

const amount = (value: number): string =>
  value >= 100
    ? Math.round(value).toLocaleString("en-US")
    : value >= 10
      ? value.toFixed(0)
      : value.toFixed(value >= 1 ? 1 : 2);

/** The figures of a run by `<test>.<figure>`. */
export type Values = ReadonlyMap<string, number>;

const ofFirst = (value: number, first: number | undefined, what: string): string =>
  first === undefined || first === 0 ? "" : `${Math.round((value / first) * 100)} % of ${what}`;

const cpu = (test: Extract<BenchmarkTest, { kind: "cpu" }>, value: number, all: Values): string => {
  const one = all.get("cpu-one.rate");
  if (test.id === "cpu-end") {
    const share = ofFirst(value, one, "what it did at the start");
    return share === ""
      ? "The same as the first test, after the server worked for a while: much less than at the start would mean that it slows down under steady load."
      : `After the server worked for a while one core still did ${share}; much less than 100 % means that it slows down under steady load.`;
  }
  if (test.threads === 1) {
    return "One core's speed decides how long a single page, query or game step takes, however many cores there are.";
  }
  const cores = one === undefined || one === 0 ? undefined : value / one;
  return cores === undefined
    ? "All cores together decide how much the server can do at the same time."
    : `All ${test.threads} cores together do the work of ${amount(cores)} times the one, which is how much the server can do at the same time.`;
};

const DISK: Record<string, string> = {
  write: "It decides how long a backup, a restore or a large upload takes to store.",
  "random-read":
    "It decides how fast a database or a large app answers when what it needs isn't in memory yet.",
  "random-read-p99":
    "One read in a hundred waited longer than this, and whoever asked waits with it.",
  "random-write": "It decides how many small changes at once the disk takes in.",
  "synced-write":
    "A database waits like this before it says that a change is saved, so one user's changes can't be saved faster than this.",
  "synced-write-p99":
    "One saved change in a hundred waits longer than this for the disk alone, before the database's own work.",
};

const memory = (figure: string): string =>
  figure.startsWith("seq")
    ? "It decides how fast programs go through large data, such as files, pictures and long lists."
    : "Databases and caches jump around in memory like this, so it decides how fast they find a value they already hold.";

const web = (figure: string): string =>
  ({
    p50: "Half of the calls to the app's own health address on the server were faster; the way through the internet comes on top.",
    p99: "One call in a hundred took longer than this at a load any app should answer with ease.",
  })[figure] ?? "Anything above 0 % means that the app didn't answer some calls at an easy load.";

const game = (figure: string): string => {
  const busy = figure.startsWith("busy");
  if (figure.endsWith("lost")) {
    return "Anything above 0 % means that players would now and then not see the server in the list.";
  }
  return busy
    ? "Much more than without the other work means that the game suffers when something else on the server is busy."
    : "It is what the game itself needs for an answer; a player's way through the internet comes on top.";
};

const INTERNET: Record<string, string> = {
  download: "It decides how fast the server fetches images, updates and backups.",
  upload: "It decides how much the server can send to all visitors, listeners or players together.",
  delay: "Every visitor's own distance to the server comes on top of what the app needs.",
  resent: "Lost data is sent again, which slows downloads and makes games and calls stutter.",
};

function service(test: Extract<BenchmarkTest, { kind: "service" }>, figure: string): string {
  const { title } = serviceSpec(SelfHostedServiceKindSchema.parse(test.service));
  if (figure.endsWith(".rate") || figure.endsWith(".large")) {
    return `It is the most ${title} did here with made-up data in the memory it has; the app's own work is often heavier, so count on a part of it.`;
  }
  return figure.endsWith(".p99")
    ? `One in a hundred took longer than this at full load; a page that asks ${title} many times meets it often.`
    : `The app waits this long for ${title} each time it asks, while the server is at full load.`;
}

/** The sentence for `figure` of `test`, beside the run's other figures. */
export function meaningOf(test: BenchmarkTest, figure: string, value: number, all: Values): string {
  switch (test.kind) {
    case "cpu":
      return cpu(test, value, all);
    case "memory":
      return memory(figure);
    case "disk":
      return DISK[figure] ?? "";
    case "tls":
      return "Each new visitor over HTTPS costs one of these; those who come back shortly after cost much less.";
    case "wake":
      return figure === "mean"
        ? "A game or a stream that waits for its next step starts it this much late, usually."
        : `A game with 20 steps a second has 50,000 µs for each. In the middle one of the runs the latest step came ${amount(value)} µs late.`;
    case "web":
      return web(figure);
    case "game":
      return game(figure);
    case "sqlite":
      return figure.startsWith("read")
        ? "Reads from the app's own database file, mostly from memory: they seldom hold an app up."
        : "SQLite saves one change after another and waits for the disk each time, so this is the most for the whole app.";
    case "service":
      return service(test, figure);
    case "internet":
      return INTERNET[figure] ?? "";
  }
}

/** The judgement of `figure`, where an official source gives a limit: none has one so far. */
export function verdictOf(_test: BenchmarkTest, _figure: string, _value: number): Verdict | null {
  return null;
}
