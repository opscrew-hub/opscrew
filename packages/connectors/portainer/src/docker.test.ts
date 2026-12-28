import { describe, expect, it } from "vitest";
import { dockerFrames } from "./__fixtures__/fake-portainer";
import { containerFigures, logLines, serviceLogLines, sinceAfter, stackServices } from "./docker";

const T1 = "2026-10-28T09:00:01.000000001Z";
const T2 = "2026-10-28T09:00:02.500000000Z";
const T3 = "2026-10-28T09:00:03.999999999Z";

/** `logLines` with a redactor that masks nothing. */
const lines = (body: Uint8Array) => logLines(body, (text) => text);

describe("logLines", () => {
  it("demultiplexes frames of both streams, in order, with each line's timestamp", () => {
    const body = dockerFrames(
      [1, `${T1} listening on :3000\n`],
      [2, `${T2} warning: slow query\n${T3} \n`],
      [1, `${T3} GET / 200\n`],
    );
    expect(lines(body)).toEqual([
      { stream: "stdout", time: T1, line: "listening on :3000" },
      { stream: "stderr", time: T2, line: "warning: slow query" },
      { stream: "stderr", time: T3, line: "" },
      { stream: "stdout", time: T3, line: "GET / 200" },
    ]);
  });

  it("keeps a line cut across two frames whole, a split character included", () => {
    const text = Buffer.from(`${T1} hello wörld\n`, "utf8");
    const cut = text.indexOf(0xc3) + 1; // inside "ö"
    const body = dockerFrames(
      [1, text.subarray(0, cut)],
      [2, `${T2} meanwhile\n`],
      [1, text.subarray(cut)],
    );
    expect(lines(body)).toEqual([
      { stream: "stdout", time: T1, line: "hello wörld" },
      { stream: "stderr", time: T2, line: "meanwhile" },
    ]);
  });

  it("sorts interleaved frames by time, so polling after the last line repeats none", () => {
    const body = dockerFrames(
      [2, `${T2} err two\n`],
      [1, `${T1} out one\n${T3} out three\n`],
      [2, `${T3} err three\n`],
    );
    expect(lines(body)).toEqual([
      { stream: "stdout", time: T1, line: "out one" },
      { stream: "stderr", time: T2, line: "err two" },
      // Equal times keep the order Docker sent them in.
      { stream: "stdout", time: T3, line: "out three" },
      { stream: "stderr", time: T3, line: "err three" },
    ]);
  });

  it("passes a TTY container's raw stream as stdout without carriage returns", () => {
    const body = Buffer.from(`${T1} one\r\n${T2} two\r\n${T3} last`, "utf8");
    expect(lines(body)).toEqual([
      { stream: "stdout", time: T1, line: "one" },
      { stream: "stdout", time: T2, line: "two" },
      { stream: "stdout", time: T3, line: "last" },
    ]);
  });

  it("reads an empty answer as no lines", () => {
    expect(lines(new Uint8Array())).toEqual([]);
  });

  it("refuses a frame cut short, an error frame and a line without a timestamp", () => {
    const whole = dockerFrames([1, `${T1} one\n`]);
    expect(() => lines(whole.subarray(0, whole.length - 2))).toThrow(/ended inside/);
    expect(() => lines(dockerFrames([3, "error from daemon in stream"]))).toThrow(
      /error from daemon in stream/,
    );
    expect(() => lines(dockerFrames([1, "no timestamp\n"]))).toThrow(/timestamp/);
  });

  it("for services only, keeps parsed lines on an incomplete log stream frame and returns a redacted warning", () => {
    const warning =
      "warning: incomplete log stream. some logs could not be retrieved for the following reasons: node n2 is not available";
    const body = dockerFrames([1, `${T1} from node 1\n`], [3, warning]);
    // Container reads still throw on stream-3 frames.
    expect(() => lines(body)).toThrow(/Docker could not read the container's logs/);
    // Service reads keep the lines and surface the warning.
    expect(serviceLogLines(body, (text) => text)).toEqual({
      lines: [{ stream: "stdout", time: T1, line: "from node 1" }],
      warning: "Some lines are missing: node n2 is not available.",
    });
    // Non-incomplete error frames on services still throw, naming the Swarm service.
    expect(() =>
      serviceLogLines(dockerFrames([3, "log driver does not support reading"]), (text) => text),
    ).toThrow(
      /Docker could not read the Swarm service's logs: log driver does not support reading/,
    );
  });
});

describe("sinceAfter", () => {
  const seconds = Date.parse("2026-10-28T09:00:01Z") / 1000;

  it("is the line's time plus one nanosecond, as <seconds>.<nanoseconds>", () => {
    expect(sinceAfter(T1)).toBe(`${seconds}.000000002`);
    expect(sinceAfter("2026-10-28T09:00:01Z")).toBe(`${seconds}.000000001`);
    expect(sinceAfter("2026-10-28T09:00:01.5Z")).toBe(`${seconds}.500000001`);
    expect(sinceAfter("2026-10-28T11:00:01.5+02:00")).toBe(`${seconds}.500000001`);
  });

  it("carries into the next second", () => {
    expect(sinceAfter("2026-10-28T09:00:01.999999999Z")).toBe(`${seconds + 1}.000000000`);
  });

  it("refuses text that is not a Docker timestamp", () => {
    expect(() => sinceAfter("yesterday")).toThrow(/timestamp/);
  });
});

describe("containerFigures", () => {
  const cpu = {
    cpu_stats: {
      cpu_usage: { total_usage: 2_400_000_000 },
      system_cpu_usage: 120_000_000_000,
      online_cpus: 4,
    },
    precpu_stats: {
      cpu_usage: { total_usage: 2_000_000_000 },
      system_cpu_usage: 116_000_000_000,
      online_cpus: 4,
    },
  };

  it("computes CPU % from the two samples and memory without inactive files (cgroup v2)", () => {
    const figures = containerFigures({
      ...cpu,
      memory_stats: {
        usage: 300_000_000,
        stats: { inactive_file: 100_000_000, anon: 150_000_000 },
      },
    });
    // (0.4e9 / 4e9) × 4 × 100
    expect(figures.cpuPercent).toBeCloseTo(40, 10);
    expect(figures).toEqual({ cpuPercent: figures.cpuPercent, memoryUsedBytes: 200_000_000 });
  });

  it("subtracts the page cache on cgroup v1", () => {
    const figures = containerFigures({
      ...cpu,
      memory_stats: {
        usage: 300_000_000,
        stats: { cache: 120_000_000, inactive_file: 50_000_000, total_inactive_file: 50_000_000 },
      },
    });
    expect(figures).toEqual({ cpuPercent: figures.cpuPercent, memoryUsedBytes: 180_000_000 });
  });

  it("gives 0% without a previous sample (a stopped container)", () => {
    expect(containerFigures({ cpu_stats: {}, precpu_stats: {}, memory_stats: {} })).toEqual({
      cpuPercent: 0,
      memoryUsedBytes: 0,
    });
  });
});

describe("stackServices", () => {
  const settings = (value: string, more: object = {}) => ({
    ContainerSpec: { Image: "app@sha256:1", Env: ["PORT=3000", `DB_PASSWORD=${value}`], ...more },
  });
  const service = (ID: string, Name: string, TaskTemplate: object, more: object = {}) => ({
    ID,
    Spec: { Name, TaskTemplate, Mode: { Replicated: { Replicas: 2 } } },
    ...more,
  });
  const task = (ID: string, ServiceID: string, Spec: object, Status: object) => ({
    ID,
    ServiceID,
    Spec,
    Status: { State: "running", ...Status },
  });
  const read = (services: object[], tasks: object[], values: Record<string, string> = {}) =>
    stackServices(services as never, tasks as never, values, (text) => text);

  it("tells the tasks of a service's present settings from those of earlier ones", () => {
    const [app, db] = read(
      [
        service("s1", "opscrew-shop_app", settings("new"), {
          UpdateStatus: { State: "updating" },
        }),
        service("s2", "opscrew-shop_db", settings("new")),
      ],
      [
        task("t1", "s1", settings("old"), {}),
        // Docker's answer may name the settings in another order.
        task(
          "t2",
          "s1",
          {
            ContainerSpec: { Env: ["PORT=3000", "DB_PASSWORD=new"], Image: "app@sha256:1" },
          },
          { State: "starting" },
        ),
        task("t3", "s2", settings("new"), {
          State: "failed",
          Err: "task: non-zero exit (1)",
          ContainerStatus: { ExitCode: 1 },
        }),
      ],
    );
    expect(app).toEqual({
      name: "opscrew-shop_app",
      replicas: 2,
      update: "updating",
      holds: [],
      tasks: [
        { id: "t1", state: "running", current: false },
        { id: "t2", state: "starting", current: true },
      ],
    });
    expect(db?.tasks).toEqual([
      { id: "t3", state: "failed", error: "task: non-zero exit (1)", exitCode: 1, current: true },
    ]);
  });

  it("names the values a service holds, inside an address too, and says if a release runs", () => {
    const url = { ContainerSpec: { Env: ["DATABASE_URL=postgres://app:old1@db:5432/app"] } };
    const release = { ContainerSpec: { Env: ["OPSCREW_RELEASE=run", "OPSCREW_RUN=4"] } };
    const [app, idle, bare] = read(
      [
        service("s1", "opscrew-shop_app", url),
        service("s2", "opscrew-shop_release", release),
        { ID: "s3", Spec: { Name: "opscrew-shop_x", TaskTemplate: {}, Mode: { Global: {} } } },
      ],
      [],
      { "db/password": "old1", "cache/password": "old2", "app:EMPTY": "" },
    );
    expect(app?.holds).toEqual(["db/password"]);
    expect(idle).toMatchObject({ release: "run", holds: [] });
    expect(bare).toEqual({ name: "opscrew-shop_x", replicas: 1, holds: [], tasks: [] });
  });
});
