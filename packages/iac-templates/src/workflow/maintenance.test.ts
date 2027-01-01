// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * What `opscrew maintenance on` and `off` run on a server (feature 107), run for real under `sh` with a
 * fake Docker, whole and killed before and after each of its calls: once the app is closed nobody
 * reaches it before `off` ends, and the same command run again always finishes.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closedMarkerLines, renderMaintenanceStep } from "@opscrew/connector-ssh-host";
import { sha256Hex } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { testPlan } from "../__fixtures__/plans";
import { splitPlan, withProcesses } from "./__fixtures__/plans";
import {
  closedPageCaddyfile,
  closeFrontLines,
  type MaintenanceServer,
  maintenanceServers,
  openLines,
  PLAIN_PAGE,
  startWebLines,
  startWorkerLines,
  stopLines,
} from "./maintenance";
import { unlessClosedPage } from "./pipeline-shell";
import { wakeStoppedLines } from "./switch";

const PAGE = "<!doctype html><title>Back soon</title><p>It's $5 \\ 100% `ok`</p>\n";
const MARKER = closedMarkerLines({
  closedAt: "2026-12-24T10:00:00Z",
  runId: "local-0123456789ab",
  reason: 'it\'s the "big" move; $(true)',
});

const plan = withProcesses(testPlan({ domain: "example.com", www: true }), {
  workers: [{ name: "mailer", command: "node mail.js" }],
  cron: [{ name: "night", schedule: "0 3 * * *", command: "node night.js" }],
});
const balanced = {
  ...plan,
  scaling: { ...plan.scaling, loadBalancer: { kind: "provider" } },
} as unknown as DeployPlan;

const onlyServer = (of: DeployPlan): MaintenanceServer => {
  const [server] = maintenanceServers(of);
  if (server === undefined) throw new Error("no server");
  return server;
};

/** Each step `on` runs on `of`'s only server, as the agents run them. */
const closing = (of: DeployPlan, page = PAGE) => {
  const server = onlyServer(of);
  return [
    { lines: closeFrontLines(of, server, { page: sha256Hex(PAGE), marker: MARKER }), input: page },
    { lines: stopLines(["app"]), closed: true as const },
    { lines: stopLines(server.workers), closed: true as const },
  ];
};
const opening = (of: DeployPlan) => {
  const server = onlyServer(of);
  return [
    { lines: startWebLines(of) },
    { lines: startWorkerLines(of, server.name) },
    { lines: openLines(of, server) },
  ];
};

/**
 * A Docker that keeps each container's state in a file, and kills the script with all it runs (its
 * process group, `$TOP`) at its call number `$CUT`, before or after it did what it was asked. `seen`
 * gets `open` or `closed` after each call: whether a visitor's request reaches the app then.
 */
const DOCKER = [
  "#!/bin/sh",
  'n=$(($(cat "$STATE/calls") + 1))',
  'echo "$n" > "$STATE/calls"',
  'echo "$*" >> "$STATE/log"',
  'cut() { if [ "$n $1" = "${CUT:-} $CUT_AT" ]; then kill -9 "-$TOP"; exit 1; fi; }',
  "cut before",
  "code=0",
  "compose() {",
  "  verb=$1; shift",
  '  case "$verb" in',
  '    ps) for s; do :; done; if [ "$1" = -aq ] && [ -f "$STATE/c.$s" ] || [ "$(cat "$STATE/c.$s")" = running ]; then echo "id-$s"; fi ;;',
  "    start | up | stop)",
  '      to=running; if [ "$verb" = stop ]; then to=exited; fi',
  '      for s; do case "$s" in -*) ;; *) echo "$to" > "$STATE/c.$s" ;; esac; done ;;',
  '    exec) shift 3; proxy "$@" ;;',
  "  esac",
  "}",
  "proxy() {",
  '  if [ "$(cat "$STATE/c.app-proxy")" != running ]; then code=1; return; fi',
  '  case "$1" in',
  '    list) for r in "$STATE"/r.*; do if [ -f "$r" ]; then echo "${r##*/r.}  *  /  $(cat "$r")"; fi; done ;;',
  '    stop) echo stopped > "$STATE/r.$2" ;;',
  '    resume) echo running > "$STATE/r.$2" ;;',
  '    remove) rm -f "$STATE/r.$2" ;;',
  "    deploy)",
  '      case "$2" in *-closed) other=c.page ;; *) other=c.app ;; esac',
  '      if [ -f "$STATE/unhealthy" ] || [ "$(cat "$STATE/$other" 2> /dev/null)" != running ]; then code=1',
  '      elif [ ! -f "$STATE/r.$2" ]; then echo running > "$STATE/r.$2"; fi ;;',
  "  esac",
  "}",
  'case "$1" in',
  '  compose) shift; compose "$@" ;;',
  '  ps) if [ -f "$STATE/c.page" ]; then echo page; fi ;;',
  '  rm) rm -f "$STATE/c.page" ;;',
  '  run) if [ -f "$STATE/no-image" ]; then code=125; else echo running > "$STATE/c.page"; fi ;;',
  "  inspect)",
  '    case "$3" in *Name*) echo /shop-app-1 ;; *Status*) echo running:0 ;; *) echo 0 ;; esac ;;',
  "esac",
  'if [ ! -f "$SITES/shop.closed" ] && [ "$(cat "$STATE/r.shop")" = running ] && [ "$(cat "$STATE/c.app")" = running ]; then',
  '  echo open >> "$STATE/seen"; else echo closed >> "$STATE/seen"; fi',
  "cut after",
  "exit $code",
].join("\n");

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** One server with the app running and open. */
class Server {
  readonly root = mkdtempSync(join(tmpdir(), "opscrew-maintenance-"));
  readonly state = join(this.root, "state");
  readonly sites = join(this.root, "edge", "sites");
  readonly app = join(this.root, "apps", "shop");

  constructor() {
    roots.push(this.root);
    const bin = join(this.root, "bin");
    for (const dir of [bin, this.state, this.sites, this.app]) mkdirSync(dir, { recursive: true });
    const tools = { docker: DOCKER, flock: "#!/bin/sh\nexit 0", sleep: "#!/bin/sh\nexit 0" };
    for (const [name, content] of Object.entries(tools)) {
      writeFileSync(join(bin, name), `${content}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    for (const name of ["app", "mailer", "cron", "app-proxy", "db"])
      this.set(`c.${name}`, "running");
    this.set("r.shop", "running");
    this.set("calls", "0");
  }

  set(file: string, text: string): void {
    writeFileSync(join(this.state, file), `${text}\n`);
  }

  get(file: string): string | undefined {
    const path = join(this.state, file);
    return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined;
  }

  lines(file: string): string[] {
    return this.get(file)?.split("\n") ?? [];
  }

  /** Runs the steps in turn, up to the first that fails; `cut` kills one at that call of Docker's. */
  run(
    steps: readonly {
      lines: readonly string[];
      input?: string;
      closed?: true;
      marker?: string | null;
      wakes?: true;
    }[],
    cut?: { call: number; at: "before" | "after" },
  ): { status: number | null; stdout: string } {
    this.set("calls", "0");
    let stdout = "";
    for (const { input, ...step } of steps) {
      const script = join(this.root, "step.sh");
      writeFileSync(script, renderMaintenanceStep({ app: "shop", what: "do it", ...step }));
      const options = {
        encoding: "utf8" as const,
        // A process group of its own, which a cut ends as a whole.
        detached: true,
        input: input ?? "",
        env: {
          ...process.env,
          PATH: `${join(this.root, "bin")}:${process.env.PATH}`,
          OPSCREW_APPS_DIR: join(this.root, "apps"),
          OPSCREW_EDGE_DIR: join(this.root, "edge"),
          STATE: this.state,
          SITES: this.sites,
          CUT: String(cut?.call ?? ""),
          CUT_AT: cut?.at ?? "",
        },
      };
      const result = spawnSync("sh", ["-c", 'TOP=$$; export TOP; exec sh "$0"', script], options);
      stdout += result.stdout;
      if (result.status !== 0) return { status: result.status, stdout: stdout + result.stderr };
    }
    return { status: 0, stdout };
  }

  get page(): string | undefined {
    const path = join(this.sites, "shop.closed");
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  }

  get marker(): boolean {
    return existsSync(join(this.app, ".maintenance"));
  }

  states(): Record<string, string | undefined> {
    return Object.fromEntries(
      ["c.app", "c.mailer", "c.cron", "c.db", "r.shop", "c.page", "r.shop-closed"].map((file) => [
        file,
        this.get(file),
      ]),
    );
  }

  expectClosed(): void {
    expect(this.page).toBe(PAGE);
    expect(JSON.parse(readFileSync(join(this.app, ".maintenance"), "utf8"))).toEqual({
      closedAt: "2026-12-24T10:00:00Z",
      runId: "local-0123456789ab",
      reason: 'it\'s the "big" move; $(true)',
    });
    expect(this.states()).toMatchObject({
      "c.app": "exited",
      "c.mailer": "exited",
      "c.cron": "exited",
      "c.db": "running",
      "r.shop": "stopped",
    });
  }

  expectOpen(): void {
    expect([this.page, this.marker]).toEqual([undefined, false]);
    expect(this.states()).toEqual({
      "c.app": "running",
      "c.mailer": "running",
      "c.cron": "running",
      "c.db": "running",
      "r.shop": "running",
      "c.page": undefined,
      "r.shop-closed": undefined,
    });
  }
}

describe.skipIf(process.platform === "win32")("a pipeline's check from outside (107)", () => {
  const url = "https://shop.example.com/up";
  const check = (of: DeployPlan, answer: string) => {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-closed-check-"));
    roots.push(dir);
    writeFileSync(join(dir, "curl"), `#!/bin/sh\nprintf '%b' '${answer}'\n`);
    chmodSync(join(dir, "curl"), 0o755);
    const script = unlessClosedPage(of, url, "echo checked; false", " --resolve a:443:127.0.0.1");
    return spawnSync("sh", ["-ec", script], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
  };

  it("takes the page of a closed app for no failure, and checks any other answer", () => {
    const closed = check(
      plan,
      "HTTP/2 503\\r\\nretry-after: 300\\r\\nx-opscrew-maintenance: on\\r\\n",
    );
    expect([closed.status, closed.stdout]).toEqual([0, expect.stringContaining("stays closed")]);
    const down = check(plan, "HTTP/2 503\\r\\nserver: x\\r\\n");
    expect([down.status, down.stdout]).toEqual([1, "checked\n"]);
  });

  it("is as it was for an app that can't close", () => {
    const local = { ...plan, target: { provider: "localhost" } } as unknown as DeployPlan;
    expect(unlessClosedPage(local, url, "curl it")).toBe("curl it");
  });
});

describe("the servers opscrew maintenance closes (107)", () => {
  it("are the app's own first, where its proxy is, then those with copies and workers", () => {
    expect(maintenanceServers(plan)).toEqual([
      { name: "app", web: true, front: "edge", workers: ["mailer", "cron"] },
    ]);
    const base = splitPlan();
    const extra = base.servers?.[0]?.name ?? "";
    const copies = DeployPlanSchema.parse({ ...base, app: { ...base.app, servers: [extra] } });
    expect(maintenanceServers(copies)[1]).toEqual({ name: extra, web: true, workers: [] });
    expect(
      maintenanceServers({ ...copies, scaling: balanced.scaling } as DeployPlan).map(
        ({ name, front }) => [name, front],
      ),
    ).toEqual([
      ["app", "balancer"],
      [extra, "balancer"],
    ]);
  });
});

describe.skipIf(process.platform === "win32").each([
  ["behind the edge's proxy", plan],
  ["behind a provider's load balancer", balanced],
])("closing and opening an app %s (107)", (_where, of) => {
  it("closes it with the page, and opens it once each copy is healthy", () => {
    const server = new Server();
    expect(server.run(closing(of))).toMatchObject({ status: 0 });
    server.expectClosed();
    expect(server.lines("log").filter((line) => line.includes(" stop "))).toEqual([
      expect.stringMatching(/kamal-proxy stop shop --drain-timeout \d+s$/),
      "compose stop app",
      "compose stop mailer cron",
    ]);
    // Again, with a page of the same content: it stays closed, and nothing starts.
    expect(server.run(closing(of))).toMatchObject({ status: 0 });
    server.expectClosed();

    server.set("seen", "");
    expect(server.run(opening(of))).toMatchObject({ status: 0 });
    server.expectOpen();
    const opened = server.lines("seen").indexOf("open");
    expect(server.lines("seen").slice(0, opened)).not.toContain("open");
    if (of === plan) expect(opened).toBe(-1);
  });

  it("stays closed when a copy fails its check, and names it", () => {
    const server = new Server();
    server.run(closing(of));
    server.set("unhealthy", "");
    server.set("seen", "");
    const failed = server.run(opening(of));
    expect(failed.status).toBe(78);
    expect(failed.stdout).toMatch(/^failed app$/m);
    server.expectClosed();
    expect(server.lines("seen")).not.toContain("open");
  });

  it.each(["before", "after"] as const)(
    "can be cut %s any call: nobody gets in, and the same command finishes",
    (at) => {
      const whole = new Server();
      whole.run(closing(of));
      const closes = Number(whole.get("calls"));
      whole.run(opening(of));
      const opens = Number(whole.get("calls"));
      expect(Math.min(closes, opens)).toBeGreaterThan(3);

      for (let call = 1; call <= closes; call++) {
        const server = new Server();
        expect(server.run(closing(of), { call, at }).status, `closing, call ${call}`).not.toBe(0);
        server.set("seen", "");
        expect(server.run(closing(of)).status).toBe(0);
        server.expectClosed();
        if (of === plan) expect(server.lines("seen"), `call ${call}`).not.toContain("open");
      }
      for (let call = 1; call <= opens; call++) {
        const server = new Server();
        server.run(closing(of));
        server.set("seen", "");
        expect(server.run(opening(of), { call, at }).status, `opening, call ${call}`).not.toBe(0);
        // The page goes last, so whatever ran, visitors still get it.
        expect(server.page).toBe(PAGE);
        if (of === plan) expect(server.lines("seen"), `call ${call}`).not.toContain("open");
        expect(server.run(opening(of)).status).toBe(0);
        server.expectOpen();
      }
    },
    120_000,
  );
});

describe.skipIf(process.platform === "win32")("one step of opscrew maintenance (107)", () => {
  it("takes no page that arrived cut short, and leaves the app open", () => {
    const server = new Server();
    const cut = server.run(closing(plan, PAGE.slice(0, 20)));
    expect(cut.status).toBe(78);
    expect(cut.stdout).toMatch(/^failed page$/m);
    server.expectOpen();
  });

  it("shows a plain answer when the load balancer's page server can't start", () => {
    const server = new Server();
    server.set("no-image", "");
    const result = server.run(closing(balanced));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(PLAIN_PAGE);
    server.expectClosed();
  });

  it("stops nothing on a server where something opened the app meanwhile", () => {
    const server = new Server();
    server.run(closing(plan).slice(0, 1));
    rmSync(join(server.app, ".maintenance"));
    expect(server.run(closing(plan).slice(1)).status).toBe(81);
    expect(server.get("c.app")).toBe("running");
  });

  it("does nothing once another run closed or opened the app", () => {
    const server = new Server();
    const own = opening(plan).map((step) => ({ ...step, marker: "local-0123456789ab" }));
    const closes = closing(plan).slice(0, 1);
    // Nothing closed it: its marker is not there.
    expect(server.run(own).status).toBe(82);
    server.expectOpen();
    server.run(closing(plan));
    expect(server.run(closes.map((step) => ({ ...step, marker: null }))).status).toBe(82);
    expect(server.run(own.map((step) => ({ ...step, marker: "local-0123456789" }))).status).toBe(
      82,
    );
    server.expectClosed();
    expect(server.run(own).status).toBe(0);
    server.expectOpen();
  });

  it("opens nothing when the web copy stopped again, unless the autoscaler keeps it so", () => {
    const server = new Server();
    server.run(closing(plan));
    const [app] = maintenanceServers(plan);
    if (app === undefined) throw new Error("no server");
    const failed = server.run([{ lines: openLines(plan, app) }]);
    expect([failed.status, failed.stdout]).toEqual([78, expect.stringMatching(/^failed app$/m)]);
    server.expectClosed();
    expect(server.run([{ lines: openLines(plan, app, { idle: true }) }]).status).toBe(0);
    expect([server.page, server.marker]).toEqual([undefined, false]);
  });

  it("starts what `opscrew stop` left stopped on a closed app's server", () => {
    const server = new Server();
    server.run(closing(plan));
    writeFileSync(join(server.app, ".stopped"), "{}\n");
    expect(server.run(opening(plan)).status).toBe(80);
    const wake = {
      lines: wakeStoppedLines(plan, undefined, { required: true }),
      wakes: true as const,
    };
    expect(server.run([wake, ...opening(plan)]).status).toBe(0);
    server.expectOpen();
    expect(existsSync(join(server.app, ".stopped"))).toBe(false);
  });

  it("changes nothing while the app is held or stopped", () => {
    for (const [file, status] of [
      [".snapshots/.held", 76],
      [".stopped", 80],
    ] as const) {
      const server = new Server();
      mkdirSync(join(server.app, ".snapshots"));
      writeFileSync(join(server.app, file), "");
      expect(server.run(closing(plan)).status).toBe(status);
      server.expectOpen();
    }
  });
});

describe("the load balancer's page server (107)", () => {
  it("answers its health check with 200 and the header, and everything else with the page", () => {
    const text = closedPageCaddyfile(balanced);
    expect(text).toContain('header X-OpsCrew-Maintenance "on"');
    const health = /\thandle (\/\S*) \{\n([\s\S]*?)\n\t\}\n/.exec(text);
    expect(health?.[2]).toContain("rewrite * /page.html");
    expect(health?.[2]).not.toMatch(/respond|503/);
    expect(text).toContain("status 503");
  });
});
