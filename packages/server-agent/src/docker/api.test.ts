import { readFileSync } from "node:fs";
import { expandFakeSecrets, fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { ContainerGoneError, DockerUnavailableError, dockerApi, type LogLine } from "./api";
import { type FakeEngine, FakeLogFeed, fakeEngine, muxFrame } from "./fake";

const SERVICES = ["app", "worker"];

/** Every fake this file creates, so the last test can check what each one was sent. */
const engines: FakeEngine[] = [];

function setup(options: { timeoutMs?: number } = {}) {
  const engine = fakeEngine();
  engines.push(engine);
  const docker = dockerApi({ transport: engine, project: "shop", services: SERVICES, ...options });
  return { engine, docker };
}

function fixture(name: string): unknown {
  const text = readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8");
  return JSON.parse(expandFakeSecrets(text));
}

async function collect(lines: AsyncIterable<LogLine>): Promise<LogLine[]> {
  const out: LogLine[] = [];
  for await (const line of lines) out.push(line);
  return out;
}

function labels(project: string, service: string): Record<string, string> {
  return { "com.docker.compose.project": project, "com.docker.compose.service": service };
}

function query(path: string): URLSearchParams {
  return new URL(path, "http://docker").searchParams;
}

describe("containers", () => {
  it("sends the project's label filter and keeps only that project's containers", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/json", { json: fixture("containers-shop-and-shop-admin.json") });

    const containers = await docker.containers("shop");

    const sent = query(engine.calls[0]?.path ?? "");
    expect(engine.calls[0]?.path.split("?")[0]).toBe("/containers/json");
    expect(sent.get("all")).toBe("1");
    expect(JSON.parse(sent.get("filters") ?? "")).toEqual({
      label: ["com.docker.compose.project=shop"],
    });
    expect(containers).toEqual([
      {
        name: "shop-app-1",
        service: "app",
        state: "running",
        image: "ghcr.io/example/shop:1.4.0",
        created: 1764150000,
      },
      {
        name: "shop-worker-2",
        service: "worker",
        state: "exited",
        image: "ghcr.io/example/shop:1.4.0",
        created: 1764150100,
      },
    ]);
  });

  it("drops shop's containers when the listing is for shop-admin", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/json", { json: fixture("containers-shop-and-shop-admin.json") });

    const containers = await docker.containers("shop-admin");

    expect(containers.map((c) => c.name)).toEqual(["shop-admin-app-1"]);
  });

  it("drops a container whose project label differs, whatever its name", async () => {
    const { engine, docker } = setup();
    const entry = { Image: "busybox", Created: 1, State: "running" };
    engine.route("/containers/json", {
      json: [
        { ...entry, Names: ["/shop-app-3"], Labels: labels("shop-admin", "app") },
        { ...entry, Names: ["/shop-app-4"], Labels: { "com.docker.compose.service": "app" } },
        { ...entry, Names: ["/shop-app-5"], Labels: null },
        { ...entry, Names: ["/shop-app-6"], Labels: labels("shop", "app") },
      ],
    });

    expect((await docker.containers("shop")).map((c) => c.name)).toEqual(["shop-app-6"]);
  });

  it("answers an empty list when the project has no containers", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/json", { json: [] });
    expect(await docker.containers("shop")).toEqual([]);
  });
});

describe("inspect", () => {
  it("keeps only the restarts, the OOM kill, whether it's up, the start, the health and the memory limit", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/shop-app-1/json", { json: fixture("inspect-shop-app-1.json") });

    const inspected = await docker.inspect("shop-app-1");

    expect(engine.calls.map((c) => c.path)).toEqual(["/containers/shop-app-1/json"]);
    expect(inspected).toEqual({
      restarts: 3,
      oomKilled: false,
      up: true,
      startedAt: "2026-11-26T09:00:01.123456789Z",
      health: "healthy",
      memoryLimitMb: 256,
    });
    const text = JSON.stringify(inspected);
    expect(text).not.toContain(fakeSecret("generic-password"));
    expect(text).not.toContain(fakeSecret("generic-password", "session"));
  });

  it("leaves out the start, the health and the limit when Docker has none", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/shop-worker-1/json", {
      json: {
        RestartCount: 0,
        State: { Status: "created", StartedAt: "0001-01-01T00:00:00Z" },
        HostConfig: { Memory: 0 },
        Config: { Env: [`TOKEN=${fakeSecret("github-token")}`] },
      },
    });

    expect(await docker.inspect("shop-worker-1")).toEqual({ restarts: 0, oomKilled: false });
  });
});

describe("stats", () => {
  it("asks for one sample and answers the memory without the page cache, in MB", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/shop-app-1/stats", {
      json: {
        memory_stats: {
          usage: 120 * 1024 * 1024,
          stats: { inactive_file: 20 * 1024 * 1024 },
          limit: 256 * 1024 * 1024,
        },
      },
    });

    expect(await docker.stats("shop-app-1")).toEqual({ memoryMb: 100 });
    const sent = query(engine.calls[0]?.path ?? "");
    expect(sent.get("stream")).toBe("false");
    expect(sent.get("one-shot")).toBe("true");
  });

  it("reads cgroup v1's total_inactive_file, and answers 0 for a stopped container", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/shop-app-1/stats", {
      json: {
        memory_stats: {
          usage: 50 * 1024 * 1024,
          stats: { total_inactive_file: 10 * 1024 * 1024, inactive_file: 1 },
        },
      },
    });
    engine.route("/containers/shop-worker-2/stats", { json: { memory_stats: {} } });

    expect(await docker.stats("shop-app-1")).toEqual({ memoryMb: 40 });
    expect(await docker.stats("shop-worker-2")).toEqual({ memoryMb: 0 });
  });

  it("adds up the network bytes of every interface, and keeps nothing else of them", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/shop-app-1/stats", {
      json: {
        memory_stats: {},
        networks: {
          eth0: { rx_bytes: 1000, rx_packets: 8, rx_dropped: 1, tx_bytes: 90_000, tx_packets: 70 },
          eth1: { rx_bytes: 24, rx_packets: 1, rx_dropped: 0, tx_bytes: 0, tx_packets: 0 },
        },
      },
    });

    expect(await docker.stats("shop-app-1")).toEqual({
      memoryMb: 0,
      network: { rxBytes: 1024, txBytes: 90_000 },
    });
  });

  it.each([
    ["no networks", {}],
    ["null", { networks: null }],
    ["no interface, as on the server's own network", { networks: {} }],
    [
      "an interface without its figure, whose sum would be too low",
      { networks: { eth0: { rx_bytes: 5, tx_bytes: 5 }, eth1: { rx_bytes: 5 } } },
    ],
    ["a figure that isn't a count", { networks: { eth0: { rx_bytes: "5", tx_bytes: -1 } } }],
  ])("leaves the network bytes out, and still answers the memory, with %s", async (_, extra) => {
    const { engine, docker } = setup();
    engine.route("/containers/shop-app-1/stats", {
      json: { memory_stats: { usage: 1024 * 1024 }, ...extra },
    });

    expect(await docker.stats("shop-app-1")).toEqual({ memoryMb: 1 });
  });
});

describe("logs", () => {
  const TS1 = "2026-11-26T10:00:00.000000001Z";
  const TS2 = "2026-11-26T10:00:00.500000000Z";
  const TS3 = "2026-11-26T10:00:01.000000000Z";

  const tail = [
    muxFrame(1, `${TS1} listening on :3000\n`),
    muxFrame(2, `${TS2} warning: slow query\n`),
    muxFrame(1, `${TS3} first\n${TS3} second\n`),
    muxFrame(1, `${TS3} \n`),
  ];
  const expected: LogLine[] = [
    { stream: "stdout", ts: TS1, text: "listening on :3000" },
    { stream: "stderr", ts: TS2, text: "warning: slow query" },
    { stream: "stdout", ts: TS3, text: "first" },
    { stream: "stdout", ts: TS3, text: "second" },
    { stream: "stdout", ts: TS3, text: "" },
  ];

  it("decodes the frames, tells stdout from stderr and splits each line's timestamp", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/shop-app-1/logs", { chunks: tail });

    const lines = await collect(
      docker.logs("shop-app-1", { tail: 200 }, new AbortController().signal),
    );

    expect(lines).toEqual(expected);
    const sent = query(engine.calls[0]?.path ?? "");
    expect(Object.fromEntries(sent)).toEqual({
      stdout: "1",
      stderr: "1",
      timestamps: "1",
      follow: "0",
      tail: "200",
    });
  });

  it("decodes a frame split across chunks the same", async () => {
    const { engine, docker } = setup();
    const bytes = Buffer.concat(tail);
    const oneByteChunks = [...bytes].map((byte) => Uint8Array.of(byte));
    engine.route("/containers/shop-app-1/logs", { chunks: oneByteChunks });

    const lines = await collect(docker.logs("shop-app-1", {}, new AbortController().signal));

    expect(lines).toEqual(expected);
  });

  it("decodes a character split between chunks", async () => {
    const { engine, docker } = setup();
    const frame = muxFrame(1, `${TS1} prix: 12 €\n`);
    engine.route("/containers/shop-app-1/logs", {
      chunks: [frame.slice(0, frame.length - 3), frame.slice(frame.length - 3)],
    });

    const lines = await collect(docker.logs("shop-app-1", {}, new AbortController().signal));

    expect(lines).toEqual([{ stream: "stdout", ts: TS1, text: "prix: 12 €" }]);
  });

  it("sends since and follow", async () => {
    const { engine, docker } = setup();
    const feed = new FakeLogFeed();
    engine.route("/containers/shop-app-1/logs", feed);
    feed.end();

    await collect(
      docker.logs("shop-app-1", { since: 1764151200, follow: true }, new AbortController().signal),
    );

    const sent = query(engine.calls[0]?.path ?? "");
    expect(sent.get("since")).toBe("1764151200");
    expect(sent.get("follow")).toBe("1");
    expect(sent.has("tail")).toBe(false);
  });

  it("follows until the signal aborts", async () => {
    const { engine, docker } = setup();
    const feed = new FakeLogFeed();
    engine.route("/containers/shop-app-1/logs", feed);
    const controller = new AbortController();
    const seen: LogLine[] = [];

    feed.line("stdout", TS1, "one");
    const reading = (async () => {
      for await (const line of docker.logs("shop-app-1", { follow: true }, controller.signal)) {
        seen.push(line);
        if (seen.length === 1) feed.line("stderr", TS2, "two");
        if (seen.length === 2) controller.abort();
      }
    })();

    await expect(reading).resolves.toBeUndefined();
    expect(seen.map((l) => l.text)).toEqual(["one", "two"]);
  });

  it("follows until Docker closes the stream", async () => {
    const { engine, docker } = setup();
    const feed = new FakeLogFeed();
    engine.route("/containers/shop-worker-2/logs", feed);
    feed.line("stdout", TS1, "stopping");
    setTimeout(() => feed.end(), 5);

    const lines = await collect(
      docker.logs("shop-worker-2", { follow: true }, new AbortController().signal),
    );

    expect(lines.map((l) => l.text)).toEqual(["stopping"]);
  });

  it("ends at once when the signal is already aborted", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/shop-app-1/logs", new FakeLogFeed());
    const controller = new AbortController();
    controller.abort();

    expect(await collect(docker.logs("shop-app-1", { follow: true }, controller.signal))).toEqual(
      [],
    );
  });

  it("gives unavailable for Docker's error frame", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/shop-app-1/logs", {
      chunks: [muxFrame(1, `${TS1} ok\n`), muxFrame(3, "error from daemon in stream")],
    });

    await expect(
      collect(docker.logs("shop-app-1", {}, new AbortController().signal)),
    ).rejects.toBeInstanceOf(DockerUnavailableError);
  });
});

describe("a line Docker split into parts", () => {
  const TS1 = "2026-11-26T10:00:00.000000001Z";
  const TS2 = "2026-11-26T10:00:00.000000002Z";
  const TS3 = "2026-11-26T10:00:00.000000003Z";

  async function linesOf(chunks: Uint8Array[]): Promise<LogLine[]> {
    const { engine, docker } = setup();
    engine.route("/containers/shop-app-1/logs", { chunks });
    return collect(docker.logs("shop-app-1", {}, new AbortController().signal));
  }

  it("joins each part's text to the line, with its first part's timestamp, per stream", async () => {
    const lines = await linesOf([
      muxFrame(1, `${TS1} first part, `),
      muxFrame(2, `${TS2} an error between\n`),
      muxFrame(1, `${TS2} second part, `),
      muxFrame(1, `${TS3} last part\n${TS3} next line\n`),
    ]);

    expect(lines).toEqual([
      { stream: "stderr", ts: TS2, text: "an error between" },
      { stream: "stdout", ts: TS1, text: "first part, second part, last part" },
      { stream: "stdout", ts: TS3, text: "next line" },
    ]);
  });

  it("joins a character split between two parts", async () => {
    const text = Buffer.from("prix: 12 €", "utf8");
    const cut = text.length - 1;
    const lines = await linesOf([
      muxFrame(1, Buffer.concat([Buffer.from(`${TS1} `), text.subarray(0, cut)])),
      muxFrame(1, Buffer.concat([Buffer.from(`${TS2} `), text.subarray(cut), Buffer.from("\n")])),
    ]);

    expect(lines).toEqual([{ stream: "stdout", ts: TS1, text: "prix: 12 €" }]);
  });

  it("holds at most 2 × 64 KiB of a line, and leaves out the rest of it", async () => {
    const part = "x".repeat(16 * 1024);
    const lines = await linesOf([
      ...Array.from({ length: 10 }, (_, i) => muxFrame(1, `${i === 0 ? TS1 : TS2} ${part}`)),
      muxFrame(1, `${TS3} end\n`),
      muxFrame(1, `${TS3} next\n`),
    ]);

    expect(lines.map((line) => [line.ts, line.text.length, line.capped])).toEqual([
      [TS1, 2 * 64 * 1024, true],
      [TS3, 4, undefined],
    ]);
    expect(lines[0]?.text).not.toContain("end");
  });

  it("caps a line at a character's start, and a line still held when Docker ends", async () => {
    // 1 + 2 × 8,191 bytes, then parts of 8,192 two-byte characters: the cap falls inside one.
    const lines = await linesOf([
      muxFrame(1, `${TS1} x${"é".repeat(8191)}`),
      ...Array.from({ length: 8 }, () => muxFrame(1, `${TS2} ${"é".repeat(8192)}`)),
    ]);

    expect(lines).toEqual([
      { stream: "stdout", ts: TS1, text: `x${"é".repeat(65_535)}`, capped: true },
    ]);
  });

  it("gives a part still held when Docker ends the stream", async () => {
    const lines = await linesOf([muxFrame(1, `${TS1} written\n`), muxFrame(2, `${TS2} cut short`)]);

    expect(lines).toEqual([
      { stream: "stdout", ts: TS1, text: "written" },
      { stream: "stderr", ts: TS2, text: "cut short" },
    ]);
  });
});

describe("names", () => {
  const refused = [
    "shop-admin-app-1",
    "shop-edge-1",
    "shop-opscrew-agent-1",
    "shop-app",
    "shop-app-x",
    "shop-app-1/../../images",
    "other-app-1",
    "/shop-app-1",
    "shop-app-run-3f2a9c1b7d4e",
  ];

  it.each(refused)("refuses %s before building a path", async (name) => {
    const { engine, docker } = setup();

    await expect(docker.inspect(name)).rejects.toThrow(/isn't one of this app's containers/);
    await expect(docker.stats(name)).rejects.toThrow(/isn't one of this app's containers/);
    expect(() => docker.logs(name, {}, new AbortController().signal)).toThrow(
      /isn't one of this app's containers/,
    );
    expect(engine.calls).toEqual([]);
  });

  it("escapes the project and the services in the name check", async () => {
    const engine = fakeEngine();
    engines.push(engine);
    const docker = dockerApi({ transport: engine, project: "shop.v2", services: ["a+"] });

    await expect(docker.inspect("shopxv2-a+-1")).rejects.toThrow(/isn't one/);
    await expect(docker.inspect("shop.v2-aa-1")).rejects.toThrow(/isn't one/);
    expect(engine.calls).toEqual([]);
  });
});

describe("Docker failing", () => {
  const calls = {
    containers: (docker: ReturnType<typeof setup>["docker"]) => docker.containers("shop"),
    inspect: (docker: ReturnType<typeof setup>["docker"]) => docker.inspect("shop-app-1"),
    stats: (docker: ReturnType<typeof setup>["docker"]) => docker.stats("shop-app-1"),
    logs: (docker: ReturnType<typeof setup>["docker"]) =>
      collect(docker.logs("shop-app-1", { follow: true }, new AbortController().signal)),
  };

  for (const [name, call] of Object.entries(calls)) {
    it(`${name}: a failed connection gives unavailable, naming no path`, async () => {
      const { engine, docker } = setup();
      engine.fail = "error";

      const error = await call(docker).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(DockerUnavailableError);
      expect((error as DockerUnavailableError).code).toBe("unavailable");
      expect((error as Error).message).not.toMatch(/\/run|sock|containers|ECONN/);
    });

    it(`${name}: no answer gives unavailable`, async () => {
      const { engine, docker } = setup({ timeoutMs: 20 });
      engine.fail = "no-answer";

      await expect(call(docker)).rejects.toBeInstanceOf(DockerUnavailableError);
    });

    it(`${name}: an error status gives unavailable`, async () => {
      const { engine, docker } = setup();
      for (const path of [
        "/containers/json",
        "/containers/shop-app-1/json",
        "/containers/shop-app-1/stats",
        "/containers/shop-app-1/logs",
      ]) {
        engine.route(path, { status: 500, json: { message: "Internal Server Error" } });
      }

      await expect(call(docker)).rejects.toBeInstanceOf(DockerUnavailableError);
    });

    it(`${name}: an answer that isn't Docker's shape gives unavailable`, async () => {
      const { engine, docker } = setup();
      for (const path of [
        "/containers/json",
        "/containers/shop-app-1/json",
        "/containers/shop-app-1/stats",
      ]) {
        engine.route(path, { chunks: [new TextEncoder().encode("<html>not json")] });
      }
      // A frame of a stream type Docker never sends.
      engine.route("/containers/shop-app-1/logs", {
        chunks: [Uint8Array.of(9, 0, 0, 0, 0, 0, 0, 1, 65)],
      });

      await expect(call(docker)).rejects.toBeInstanceOf(DockerUnavailableError);
    });
  }
});

describe("a container gone since the listing", () => {
  it("inspect and stats: Docker's 404 gives ContainerGoneError, not unavailable", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/shop-app-1/json", {
      status: 404,
      json: { message: "No such container: shop-app-1" },
    });

    const inspected = await docker.inspect("shop-app-1").catch((e: unknown) => e);
    // The fake answers 404 on a path it has no route for, as Docker does.
    const stats = await docker.stats("shop-app-1").catch((e: unknown) => e);

    for (const error of [inspected, stats]) {
      expect(error).toBeInstanceOf(ContainerGoneError);
      expect(error).not.toBeInstanceOf(DockerUnavailableError);
    }
  });

  it("logs: Docker's 404 ends the lines at once, with none, for a tail and a follow", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/shop-app-1/logs", {
      status: 404,
      json: { message: "No such container: shop-app-1" },
    });
    const signal = new AbortController().signal;

    expect(await collect(docker.logs("shop-app-1", { tail: 200 }, signal))).toEqual([]);
    expect(await collect(docker.logs("shop-app-1", { follow: true }, signal))).toEqual([]);
  });
});

describe("events", () => {
  /** One line of Docker's event stream. */
  function event(action: string, name: string, extra: Record<string, string> = {}): string {
    const [project = "", service = ""] = name.split("-");
    return `${JSON.stringify({
      Type: "container",
      Action: action,
      Actor: {
        ID: `id-${name}`,
        Attributes: {
          ...labels(project, service),
          name,
          image: "ghcr.io/example/shop:1.4.0",
          ...extra,
        },
      },
      scope: "local",
      time: 1764151200,
      timeNano: 1764151200123 * 1_000_000,
    })}\n`;
  }

  async function events(chunks: string[]) {
    const { engine, docker } = setup();
    engine.route("/events", { chunks: chunks.map((chunk) => new TextEncoder().encode(chunk)) });
    const out = [];
    for await (const e of docker.events(new AbortController().signal)) out.push(e);
    return { engine, out };
  }

  it("asks Docker to filter to the project's container deaths, OOM kills, kills and restarts", async () => {
    const { engine } = await events([]);
    expect(engine.calls[0]?.path.split("?")[0]).toBe("/events");
    const sent = query(engine.calls[0]?.path ?? "");
    expect([...sent.keys()]).toEqual(["filters"]);
    expect(JSON.parse(sent.get("filters") ?? "")).toEqual({
      type: ["container"],
      event: ["die", "oom", "restart", "kill"],
      label: ["com.docker.compose.project=shop"],
    });
  });

  it("keeps the offered services' events, with the exit code of a death, across chunks", async () => {
    const die = event("die", "shop-app-1", { exitCode: "137", SECRET_LABEL: "kept out" });
    const { out } = await events([
      event("oom", "shop-worker-2"),
      die.slice(0, 40),
      die.slice(40),
      event("kill", "shop-app-1", { signal: "15" }),
      event("restart", "shop-app-1"),
    ]);
    expect(out).toEqual([
      {
        action: "oom",
        id: "id-shop-worker-2",
        name: "shop-worker-2",
        service: "worker",
        image: "ghcr.io/example/shop:1.4.0",
        at: 1764151200123,
      },
      {
        action: "die",
        id: "id-shop-app-1",
        name: "shop-app-1",
        service: "app",
        image: "ghcr.io/example/shop:1.4.0",
        exitCode: 137,
        at: 1764151200123,
      },
      expect.objectContaining({ action: "kill", name: "shop-app-1" }),
      expect.objectContaining({ action: "restart", name: "shop-app-1" }),
    ]);
    expect(JSON.stringify(out)).not.toContain("kept out");
  });

  it("drops another project's, a service not offered, the agent's own, other actions and bad lines", async () => {
    const { out } = await events([
      event("die", "shopadmin-app-1"),
      event("die", "shop-db-1"),
      event("die", "shop-opscrew-agent-1", { "com.docker.compose.service": "opscrew-agent" }),
      event("die", "shop-app-1", { "com.docker.compose.project": "other" }),
      event("start", "shop-app-1"),
      "not json\n",
      `${JSON.stringify({ Type: "network", Action: "die" })}\n`,
    ]);
    expect(out).toEqual([]);
  });

  it("answers unavailable when Docker fails the stream", async () => {
    const { engine, docker } = setup();
    engine.route("/events", { status: 500, json: { message: "boom" } });
    const read = async () => {
      for await (const _ of docker.events(new AbortController().signal)) {
        // nothing
      }
    };
    await expect(read()).rejects.toBeInstanceOf(DockerUnavailableError);
  });
});

describe("logs of stderr only", () => {
  it("asks Docker for stderr alone", async () => {
    const { engine, docker } = setup();
    engine.route("/containers/shop-app-1/logs", { chunks: [] });
    await collect(
      docker.logs("shop-app-1", { tail: 50, stderrOnly: true }, new AbortController().signal),
    );
    const sent = query(engine.calls[0]?.path ?? "");
    expect(sent.get("stdout")).toBe("0");
    expect(sent.get("stderr")).toBe("1");
  });
});

describe("read-only", () => {
  it("sent only GET across this file", () => {
    const sent = engines.flatMap((engine) => engine.calls);
    expect(sent.length).toBeGreaterThan(20);
    expect(new Set(sent.map((call) => call.method))).toEqual(new Set(["GET"]));
  });
});
