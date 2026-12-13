// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell parameter expansions in a container command, not JavaScript templates.
/**
 * Runs each rendered kamal-proxy service (the edge's, an app's and a copy's) in Docker, as Compose
 * starts it, in front of a stand-in app, and checks its log filter for real:
 * - no request's query reaches `docker logs`, whatever it holds (quotes, backslashes, `%22`, `&`,
 *   about 1 MB), and every line is JSON; request lines keep `status` and `duration`, their `query`
 *   is `<opscrew:query>` (or `""` without one);
 * - kamal-proxy is PID 1, so `docker stop` still drains a slow request in flight (200);
 * - when sed dies, kamal-proxy ends on its next line, Docker restarts it, and it serves again.
 *
 * Pulls the pinned images, so it runs only with OPSCREW_DOCKER_TESTS=1. Every Compose project it
 * starts is removed with its volumes afterwards.
 */
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { renderCompose, renderServerCompose } from "../runtime";
import { APP_KAMAL_PROXY_SERVICE, renderEdgeCompose } from "./index";

function dockerSkipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const check = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
    timeout: 30_000,
    stdio: "ignore",
  });
  return check.status === 0 ? undefined : "the Docker daemon is not running";
}

const SKIP = dockerSkipReason();
if (SKIP !== undefined) console.warn(`Skipping the kamal-proxy log filter in Docker: ${SKIP}.`);

const TIMEOUT = 300_000;
const execFileAsync = promisify(execFile);

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", timeout: 240_000 }).trim();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      server.close(() =>
        typeof addr === "object" && addr !== null
          ? resolve(addr.port)
          : reject(new Error("no free port")),
      );
    });
  });
}

/** GET `target` (path and query, sent as they are) from the proxy on `port`. */
function get(port: number, target: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: target, agent: false, timeout: 30_000 },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
}

async function until<T>(label: string, fn: () => Promise<T | undefined>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`${label} timed out (${String(last)})`);
}

/** The stand-in app: 200 at once, or after 3 seconds on `/slow`; it takes request lines of 2 MB. */
const APP_SCRIPT = [
  'const http = require("node:http");',
  'process.on("SIGTERM", () => process.exit(0));',
  "http.createServer((req, res) => {",
  '  if (req.url.startsWith("/slow")) setTimeout(() => res.end("slow"), 3000);',
  '  else res.end("ok");',
  "}).listen(3000);",
].join("\n");

/** A plan whose web process also runs on the extra server `web-2`. */
function copyPlan() {
  const base = testPlan({ domain: "shop.example.com" });
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, servers: ["web-2"] },
    servers: [{ name: "web-2", target: { provider: "own", mode: "vps-compose", arch: "amd64" } }],
    scaling: { loadBalancer: { kind: "edge", policy: "round_robin" } },
    network: {
      range: "10.200.4.0/24",
      members: ["app", "web-2"].map((name, i) => ({
        name,
        address: `10.200.4.${i + 1}`,
        port: 51820,
        publicKey: randomBytes(32).toString("base64"),
      })),
    },
  });
}

type Service = Record<string, unknown>;
const serviceOf = (content: string, name: string): Service =>
  (parse(content) as { services: Record<string, Service> }).services[name] ?? {};

const VARIANTS: [string, () => Service][] = [
  ["the edge's", () => serviceOf(renderEdgeCompose(copyPlan()).content, "kamal-proxy")],
  ["an app's", () => serviceOf(renderCompose(copyPlan()).content, APP_KAMAL_PROXY_SERVICE)],
  [
    "a copy's",
    () => serviceOf(renderServerCompose(copyPlan(), "web-2").content, APP_KAMAL_PROXY_SERVICE),
  ],
];

describe.skipIf(SKIP !== undefined)("kamal-proxy's request log in Docker", () => {
  let work = "";
  const projects: { name: string; file: string }[] = [];

  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), "opscrew-kamal-proxy-log-"));
  });

  afterAll(async () => {
    for (const { name, file } of projects) {
      spawnSync("docker", ["compose", "-p", name, "-f", file, "down", "-v", "--timeout", "1"], {
        stdio: "ignore",
        timeout: 120_000,
      });
    }
    if (work !== "") await rm(work, { recursive: true, force: true });
  }, TIMEOUT);

  it.each(VARIANTS)(
    "%s proxy masks every query, drains on stop and restarts when its filter dies",
    async (label, render) => {
      // The rendered service as it is, but on the project's own network, published on loopback.
      const { ports: _ports, networks: _networks, ...proxy } = render();
      const port = await freePort();
      const name = `opscrew-kplog-${label.replace(/\W/g, "")}-${randomBytes(4).toString("hex")}`;
      const file = path.join(work, `${name}.yaml`);
      const document = {
        name,
        services: {
          proxy: { ...proxy, ports: [`127.0.0.1:${port}:80`] },
          app: {
            image: IMAGES.nodeAlpine.ref,
            command: ["node", "--max-http-header-size=2000000", "-e", APP_SCRIPT],
            mem_limit: "128m",
          },
        },
        volumes: { "kamal-proxy-config": {} },
      };
      await writeFile(file, stringify(document, { lineWidth: 0 }));
      projects.push({ name, file });
      const compose = (...args: string[]) => docker(["compose", "-p", name, "-f", file, ...args]);
      compose("up", "-d", "--quiet-pull");
      const since = Math.floor(Date.now() / 1000) - 5;
      const container = compose("ps", "-q", "proxy");
      expect(container).not.toBe("");

      await until("kamal-proxy deploy", async () => {
        compose(
          "exec",
          "-T",
          "proxy",
          "kamal-proxy",
          "deploy",
          "app",
          "--target",
          "app:3000",
          "--health-check-path",
          "/",
        );
        return true;
      });

      // Docker's published port can take a moment to forward.
      await until("the proxy on its published port", async () => {
        const res = await get(port, "/ready");
        return res.status === 200 ? res : undefined;
      });

      // PID 1 is kamal-proxy itself, not the shell that started it.
      const pid1 = docker(["exec", container, "sh", "-c", "tr '\\0' ' ' < /proc/1/cmdline"]);
      expect(pid1).toBe("kamal-proxy run");

      const secrets: string[] = [];
      const secret = (seed: string) => {
        const value = fakeSecret("generic-password", `${label}-${seed}`);
        secrets.push(value);
        return value;
      };
      const queries = [
        `token=${secret("plain")}`,
        `a="${secret("quote")}"&b="x"`,
        `c=${secret("backslash")}\\\\&d=\\${secret("backslash-2")}`,
        `e=%22${secret("encoded")}%22&f=%5C`,
        `g=1&h=2&i=${secret("amp")}&j=4`,
        `k=${secret("long")}&pad=${"x".repeat(1_000_000)}`,
        // About 1 MB that JSON doubles in the line sed reads: within the proxy's 32 MiB.
        `l=${secret("backslashes")}&pad=${"\\".repeat(1_000_000)}`,
        `m=${secret("quotes")}&pad=${'"'.repeat(1_000_000)}`,
      ];
      for (const query of queries) {
        expect((await get(port, `/reset?${query}`)).status, query.slice(0, 40)).toBe(200);
      }
      expect((await get(port, "/no-query")).status).toBe(200);

      const logs = () => {
        const run = spawnSync("docker", ["logs", container], {
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
        });
        return `${run.stdout}${run.stderr}`;
      };
      const requests = (text: string) =>
        text
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => {
            // Every line kamal-proxy writes is JSON, through the filter as well.
            expect(() => JSON.parse(line), line.slice(0, 200)).not.toThrow();
            return { line, entry: JSON.parse(line) as Record<string, unknown> };
          })
          .filter(({ entry }) => entry.msg === "Request");
      const restarts = () => Number(docker(["inspect", "-f", "{{.RestartCount}}", container]));
      const lines = await until("the request lines", async () => {
        const found = requests(logs());
        return found.length >= queries.length + 1 ? found : undefined;
      });
      const text = logs();
      for (const value of secrets) expect(text).not.toContain(value);
      // No large query ran the proxy out of memory.
      expect(restarts()).toBe(0);
      const ooms = docker([
        "events",
        "--since",
        String(since),
        "--until",
        String(Math.ceil(Date.now() / 1000)),
        "--filter",
        "event=oom",
        "--filter",
        `container=${container}`,
        "--format",
        "{{.Action}} {{.Actor.ID}}",
      ]);
      expect(ooms).toBe("");
      // The filter masks to the line's end: kamal-proxy writes `query` last, every other field
      // before it, as the request line without a query shows.
      const plain = lines.find(({ entry }) => entry.query === "");
      expect(plain).toBeDefined();
      for (const { line, entry } of lines) {
        expect(Object.keys(entry)).toEqual(Object.keys(plain?.entry ?? {}));
        expect(Object.keys(entry).at(-1)).toBe("query");
        expect(entry).toHaveProperty("status");
        expect(entry).toHaveProperty("duration");
        expect(["<opscrew:query>", ""]).toContain(entry.query);
        // The server agent masks request lines cut short: the request id comes before the query.
        expect(line.indexOf('"request_id":')).toBeLessThan(line.indexOf('"query":'));
      }
      expect(lines.filter(({ entry }) => entry.query === "<opscrew:query>")).toHaveLength(
        queries.length,
      );

      // sed dies: kamal-proxy's next line ends it, Docker restarts it, and it serves again.
      docker([
        "exec",
        container,
        "sh",
        "-c",
        'for p in /proc/[0-9]*; do [ "$(cat "$p/comm" 2> /dev/null)" = sed ] && kill "${p#/proc/}"; done; true',
      ]);
      await until("the restart after sed died", async () => {
        await get(port, "/after-sed").catch(() => undefined);
        return restarts() >= 1 ? true : undefined;
      });
      const after = secret("after-restart");
      await until("serving again", async () => {
        const res = await get(port, `/again?t=${after}`);
        return res.status === 200 ? res : undefined;
      });
      await until("the masked line after the restart", async () =>
        logs().includes('"path":"/again"') ? true : undefined,
      );
      expect(logs()).not.toContain(after);

      // docker stop: kamal-proxy, PID 1, gets SIGTERM and lets the request in flight finish, and
      // its line still goes through sed before both stop.
      const slow = get(port, "/slow");
      await new Promise((r) => setTimeout(r, 1000));
      const stopped = execFileAsync("docker", ["stop", "-t", "30", container]);
      expect((await slow).status).toBe(200);
      await stopped;
      expect(logs()).toContain('"path":"/slow"');
    },
    TIMEOUT,
  );
});
