/** What a Compute Engine server sends to Cloud Logging, and what is read of it (feature 110). */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FetchLike } from "@opscrew/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGcpConnector } from "./index";
import { sendProgram, serverLogFiles } from "./server-logs";

const python = ["python3", "python"].find((name) => {
  try {
    execFileSync(name, ["-c", "import sys; sys.exit(sys.version_info < (3, 8))"]);
    return true;
  } catch {
    return false;
  }
});

interface Container {
  readonly part: string;
  readonly lines?: readonly string[];
  readonly running?: boolean;
  readonly restarts?: number;
}
interface Entry {
  readonly logName: string;
  readonly labels: Record<string, string>;
  readonly timestamp?: string;
  readonly insertId?: string;
  readonly severity?: string;
  readonly textPayload?: string;
  readonly jsonPayload?: { containers: Record<string, unknown>[] };
}

const at = (second: number) =>
  `2026-12-26T10:${String(Math.floor(second / 60)).padStart(2, "0")}:${String(second % 60).padStart(2, "0")}.000000001Z`;

describe.skipIf(python === undefined)("the program that sends the server's log lines", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(path.join(process.env.OPSCREW_TEST_TMP ?? os.tmpdir(), "gce-logs-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs it once on a server with these containers; Cloud Logging answers `status`. */
  function send(containers: readonly Container[], status = 200) {
    const file = (name: string) => path.join(dir, name).replaceAll("\\", "/");
    const program = sendProgram(["app", "mailer", "cron"]);
    writeFileSync(
      file("run.py"),
      `
import io, json, os, subprocess, sys, urllib.error, urllib.request
os.environ["STATE_DIRECTORY"] = ${JSON.stringify(file("."))}
CONTAINERS = json.loads(${JSON.stringify(JSON.stringify(containers))})
out = {"sent": None, "size": 0, "docker": []}
def urlopen(asked, *_, timeout):
    url = asked.full_url
    if url.startswith("http://metadata"):
        assert asked.get_header("Metadata-flavor") == "Google"
        name = url.split("/v1/")[1]
        known = {"project/project-id": "acme-1", "instance/name": "opscrew-shop-prod", "instance/zone": "projects/7/zones/us-east1-a", "instance/id": "42"}
        return io.BytesIO((known.get(name) or json.dumps({"access_token": "synthetic"})).encode())
    assert url == "https://logging.googleapis.com/v2/entries:write"
    assert asked.get_header("Authorization") == "Bearer synthetic"
    out.update(sent=json.loads(asked.data), size=len(asked.data))
    if ${status} == 0: raise OSError("no way there")
    if ${status} != 200: raise urllib.error.HTTPError(url, ${status}, "no", {}, None)
    return io.BytesIO(b"{}")
urllib.request.urlopen = urlopen
def run(command, **_):
    out["docker"].append(command)
    if command[1] == "ps": text = "\\n".join(f"id-{index}" for index in range(len(CONTAINERS)))
    else:
        assert "Env" not in " ".join(command)
        text = "\\n".join(json.dumps({"id": f"id-{index}", "part": one["part"], "running": one.get("running", True), "restarting": False, "restarts": one.get("restarts", 0), "since": "s"}) for index, one in enumerate(CONTAINERS))
    return subprocess.CompletedProcess(command, 0, text, "")
subprocess.run = run
class Popen:
    def __init__(self, command, **_):
        out["docker"].append(command)
        self.stdout = [line + "\\n" for line in CONTAINERS[int(command[-1][3:])].get("lines", [])[-int(command[command.index("--tail") + 1]):]]
    def __enter__(self): return self
    def __exit__(self, *_): pass
subprocess.Popen = Popen
try: exec(compile(open(${JSON.stringify(file("send.py"))}, encoding="utf-8").read(), "send.py", "exec"))
finally: json.dump(out, open(${JSON.stringify(file("out.json"))}, "w"))
`,
    );
    writeFileSync(file("send.py"), program);
    execFileSync(python ?? "", [file("run.py")], { stdio: ["ignore", "ignore", "pipe"] });
    const { sent, size, docker } = JSON.parse(readFileSync(file("out.json"), "utf8")) as {
      sent: { entries: Entry[]; partialSuccess: boolean } | null;
      size: number;
      docker: string[][];
    };
    const entries = sent?.entries ?? [];
    return {
      size,
      docker: docker.map((command) => command.join(" ")),
      status: entries.filter(({ logName }) => logName.endsWith("/opscrew-status")),
      lines: entries.filter(({ logName }) => logName === "projects/acme-1/logs/opscrew-app"),
    };
  }

  it("sends the app's own lines once each, with the part of the app, and no other's", () => {
    const app = { part: "app", lines: [`${at(1)} one`, "Error from Docker", `${at(2)} two`] };
    const others = [
      { part: "mailer", lines: [`${at(3)} mail`], restarts: 4, running: false },
      { part: "db", lines: [`${at(3)} a row`] },
      { part: "caddy", lines: [`${at(3)} GET /`] },
    ];
    const first = send([app, ...others]);
    const label = "opscrew-part";
    expect(first.lines.map(({ labels, textPayload }) => [labels[label], textPayload])).toEqual([
      ["app", "one"],
      ["app", "two"],
      ["mailer", "mail"],
    ]);
    expect(first.lines[0]).toMatchObject({
      timestamp: at(1),
      labels: { "compute.googleapis.com/resource_name": "opscrew-shop-prod" },
    });
    expect(first.docker.join("\n")).not.toMatch(/logs .*id-[23]/);
    expect(first.status).toHaveLength(1);
    expect(first.status[0]?.jsonPayload?.containers).toEqual([
      { part: "app", running: true, restarting: false, restarts: 0, since: "s" },
      { part: "mailer", running: false, restarting: false, restarts: 4, since: "s" },
    ]);
    const second = send([{ ...app, lines: [...app.lines, `${at(4)} three`] }, ...others]);
    expect(second.lines.map(({ textPayload }) => textPayload)).toEqual(["three"]);
    expect(second.docker.join("\n")).toContain(`--since ${at(2)} id-0`);
  });

  it("leaves out the oldest lines when the tail may have started inside them", () => {
    // 2,003 entries, as many as are asked for: the last line is 2,001 of them.
    const long = `${at(3)} a${` ${at(3)} b`.repeat(2_000)}`;
    const lines = [`${at(1)} the end of a long line`, `${at(2)} two`, long];
    const run = send([{ part: "app", lines }]);
    expect(run.docker.join("\n")).toContain("--tail 2003");
    expect(
      run.lines.map(({ severity, textPayload }) => severity ?? textPayload?.slice(0, 1)),
    ).toEqual(["WARNING", "a"]);
  });

  it.each([0, 403, 503])("sends a minute's lines again that got the answer %s", (status) => {
    const app = [{ part: "app", lines: [`${at(1)} one`] }];
    const failed = send(app, status);
    const again = send(app);
    // With the same id, so Cloud Logging shows one that it had taken once.
    expect(again.lines).toEqual(failed.lines);
    expect(again.lines).toHaveLength(1);
    expect(send(app).lines).toEqual([]);
  });

  it("doesn't send lines again and again that Cloud Logging finds wrong", () => {
    const app = [{ part: "app", lines: [`${at(1)} one`] }];
    send(app, 400);
    expect(send(app).lines).toEqual([]);
  });

  it("cuts long lines and sends the newest of too many, and says so", () => {
    const long = send([{ part: "app", lines: [`${at(1)} ${"x".repeat(9_000)}`] }]);
    expect(long.lines[0]?.textPayload).toBe(`${"x".repeat(4_000)} [cut by OpsCrew]`);
    rmSync(path.join(dir, "sent.json"));
    const many = Array.from({ length: 3_000 }, (_, i) => `${at(i)} ${i} ${"é".repeat(3_000)}`);
    const { lines, size } = send([
      { part: "app", lines: many },
      { part: "mailer", lines: [`${at(1)} mail`] },
    ]);
    expect(size).toBeLessThanOrEqual(1_000_000);
    expect(size).toBeGreaterThan(300_000);
    expect(lines[0]).toMatchObject({
      severity: "WARNING",
      textPayload: expect.stringContaining("OpsCrew left out older lines of app"),
    });
    expect(lines.at(-2)?.textPayload).toMatch(/^2999 /);
    // One that logs a lot leaves the others their share.
    expect(lines.at(-1)?.textPayload).toBe("mail");
  });
});

describe("the timer on the server", () => {
  it("runs the program with a user of its own, away from the app's folder", () => {
    const files = serverLogFiles(["app"]);
    const service = files["/etc/systemd/system/opscrew-logs.service"] ?? "";
    for (const line of [
      "DynamicUser=yes",
      "CapabilityBoundingSet=",
      "ProtectSystem=strict",
      "InaccessiblePaths=-/opt/opscrew",
      "MemoryMax=192M",
      "TimeoutStartSec=50",
    ]) {
      expect(service.split("\n")).toContain(line);
    }
    expect(Object.keys(files)).not.toContainEqual(expect.stringMatching(/^\/opt\/opscrew\//));
  });
});

describe("the status of the workers and jobs on the server", () => {
  const NOW = new Date("2026-12-26T12:00:00Z");
  /** Google Cloud with the server, and what it reported last. */
  function cloud(
    report: object | undefined,
    { started = "2026-12-01T00:00:00Z", code = 200 } = {},
  ) {
    const filters: string[] = [];
    const fetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes("/instances/")) {
        return Response.json({ status: "RUNNING", lastStartTimestamp: started });
      }
      expect(url).toBe("https://logging.googleapis.com/v2/entries:list");
      filters.push((JSON.parse(String(init?.body)) as { filter: string }).filter);
      return Response.json({ entries: report === undefined ? [] : [report] }, { status: code });
    };
    const connector = createGcpConnector({
      fetch,
      env: { GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic", GOOGLE_CLOUD_PROJECT: "acme-1" },
      redactor: { addLiteral: () => undefined, redact: (t) => t, redactDeep: (v) => v },
      now: () => NOW,
    });
    const read = (more: object = { workers: ["mailer"], jobs: ["report"] }) =>
      connector.readStatus({
        appName: "shop",
        environment: "prod",
        region: "us-east1",
        computeKind: "compute-engine",
        ...more,
      });
    return { read, filters };
  }
  const one = (part: string, more: object = {}) => ({
    part,
    running: true,
    restarting: false,
    restarts: 0,
    since: "s",
    ...more,
  });
  const report = (...containers: object[]) => ({
    timestamp: "2026-12-26T11:59:30Z",
    jsonPayload: { containers },
  });

  it("is what the server reported last", async () => {
    const good = cloud(report(one("app"), one("mailer"), one("mailer"), one("cron")));
    expect(await good.read()).toMatchObject({
      healthy: true,
      services: [
        { name: "mailer", status: "Running", detail: "2 of 2 copies run, at 2026-12-26T11:59:30Z" },
        { name: "cron", service: "scheduled jobs", status: "Running" },
      ],
    });
    expect(good.filters[0]).toContain('timestamp>="2026-12-26T11:55:00.000Z"');
    const bad = await cloud(report(one("mailer", { restarting: true, restarts: 9 }))).read();
    expect(bad).toMatchObject({
      healthy: false,
      services: [
        { status: "Not running", detail: expect.stringContaining("restarted 9 times") },
        { status: "MISSING" },
      ],
    });
  });

  it("isn't healthy without a report, or with one from before the server's last start", async () => {
    for (const none of [
      cloud(undefined),
      cloud({ timestamp: "x" }),
      cloud(report(), { code: 403 }),
    ]) {
      expect(await none.read()).toMatchObject({
        healthy: false,
        services: [{ status: "not known" }, { status: "not known" }],
      });
    }
    const restarted = cloud(undefined, { started: "2026-12-26T11:58:00Z" });
    await restarted.read();
    expect(restarted.filters[0]).toContain('timestamp>="2026-12-26T11:58:00.000Z"');
  });

  it("asks for none without a worker or job", async () => {
    const alone = cloud(undefined);
    expect(await alone.read({})).toMatchObject({ healthy: true, services: [] });
    expect(alone.filters).toEqual([]);
  });
});
