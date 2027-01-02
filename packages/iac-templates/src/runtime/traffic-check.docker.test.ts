/**
 * Feature 126 (T12603, D2, SC-12602) on the real pinned kamal-proxy: the answer to a load balancer
 * that can check only the port its visitors use. The container, the words that register the path and
 * the gate are the rendered ones.
 *
 * Gated by `OPSCREW_DOCKER_TESTS=1` with a running Docker daemon.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { BALANCER_CHECK_PATH } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { IMAGES } from "../pins";
import {
  BALANCER_CHECK_DEPLOY,
  HEALTH_GATE_CONTAINER_DIR,
  kamalProxyWithGateBase,
  LB_HEALTH_CHECK_RETRIES,
  trafficCheckPerlScript,
} from "./health-gate";

function dockerSkipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const check = spawnSync("docker", ["info"], { timeout: 30_000, stdio: "ignore" });
  return check.status === 0 ? undefined : "the Docker daemon is not running";
}

const SKIP = dockerSkipReason();
if (SKIP !== undefined) console.warn(`Skipping the traffic-port check's Docker test: ${SKIP}.`);

const TIMEOUT = 300_000;
const DOMAIN = "shop.example.com";
const ADMIN = "admin.example.com";

function docker(args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", timeout: 240_000 }).trim();
}

interface Answer {
  status: number;
  body: string;
}

function get(port: number, target: string, headers: http.OutgoingHttpHeaders, method = "GET") {
  return new Promise<Answer>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: target, headers, method, agent: false, timeout: 15_000 },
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

async function until(label: string, done: () => Promise<boolean>, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try {
      if (await done()) return;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${label} timed out (${String(last)})`);
}

/**
 * Answers its name, and its health by a file in it; counts what it was asked. With `HTTPS_ONLY` it
 * sends whoever came over plain HTTP to HTTPS, its health check too.
 */
const APP = [
  'const http = require("node:http");',
  'const fs = require("node:fs");',
  'process.on("SIGTERM", () => process.exit(0));',
  "const asked = [];",
  "http.createServer((req, res) => {",
  '  if (req.url === "/asked") { res.end(JSON.stringify(asked)); return; }',
  "  asked.push(req.url);",
  '  if (process.env.HTTPS_ONLY && req.headers["x-forwarded-proto"] !== "https") { res.writeHead(301, { location: "https://shop.example.com" + req.url }); res.end(); return; }',
  '  if (req.url === "/api/health") { res.writeHead(fs.existsSync("/tmp/ill") ? 500 : 200); res.end("healthy"); return; }',
  "  setTimeout(() => res.end(process.env.NAME), 20);",
  "}).listen(3000);",
].join("\n");

describe.skipIf(SKIP !== undefined)("the check on the visitors' port, in a container (126)", () => {
  const project = `opscrew-traffic-${randomBytes(4).toString("hex")}`;
  let work = "";
  let file = "";
  let gateDir = "";

  const compose = (...args: string[]) => docker(["compose", "-p", project, "-f", file, ...args]);
  const kamalProxy = (words: string) =>
    compose("exec", "-T", "proxy", "kamal-proxy", ...words.split(" "));
  const portOf = () => Number(compose("port", "proxy", "80").split(":").at(-1));

  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), "opscrew-traffic-check-"));
    file = path.join(work, "compose.yaml");
    gateDir = path.join(work, "gate");
    await mkdir(gateDir, { mode: 0o755 });
    const proxy = kamalProxyWithGateBase(
      trafficCheckPerlScript({ healthPath: "/api/health", host: DOMAIN }),
    );
    const app = (name: string, environment: Record<string, string> = {}) => ({
      image: IMAGES.nodeAlpine.ref,
      command: ["node", "-e", APP.replaceAll("$", () => "$$")],
      environment: { NAME: name, ...environment },
      mem_limit: "64m",
    });
    await writeFile(
      file,
      stringify(
        {
          name: project,
          services: {
            proxy: {
              ...proxy,
              ports: ["127.0.0.1::80"],
              volumes: [
                "config:/home/kamal-proxy/.config/kamal-proxy",
                `${gateDir}:${HEALTH_GATE_CONTAINER_DIR}:ro`,
              ],
            },
            app: app("shop"),
            admin: app("admin"),
            strict: app("strict", { HTTPS_ONLY: "1" }),
          },
          volumes: { config: {} },
        },
        { lineWidth: 0 },
      ),
    );
    compose("up", "-d", "--quiet-pull");
    await until("kamal-proxy", async () => kamalProxy("list") !== undefined);
  }, TIMEOUT);

  afterAll(async () => {
    if (file !== "") {
      spawnSync("docker", ["compose", "-p", project, "-f", file, "down", "-v", "--timeout", "1"], {
        stdio: "ignore",
        timeout: 120_000,
      });
    }
    if (work !== "") await rm(work, { recursive: true, force: true });
  }, TIMEOUT);

  it(
    "says 503 before the first release, then whether the server may take requests",
    async () => {
      const port = portOf();
      const host = `127.0.0.1:${port}`;
      const check = (headers: http.OutgoingHttpHeaders = { Host: "10.20.0.11" }) =>
        get(port, BALANCER_CHECK_PATH, headers);
      const asked = async () =>
        JSON.parse((await get(port, "/asked", { Host: DOMAIN })).body) as string[];

      kamalProxy(BALANCER_CHECK_DEPLOY);
      await until("the path", async () => (await check()).status === 503);
      const closed = await check();
      expect(closed).toEqual({ status: 503, body: "no\n" });

      // The app as OpsCrew deploys it behind a load balancer, without a hostname, and a page of its
      // own host beside it.
      kamalProxy("deploy shop --target app:3000 --health-check-path /api/health");
      kamalProxy(`deploy shop-admin --target admin:3000 --host ${ADMIN} --health-check-path /x`);
      expect(await check()).toEqual({ status: 200, body: "ok\n" });
      expect(await check({ Host: host })).toEqual({ status: 200, body: "ok\n" });
      expect((await get(port, BALANCER_CHECK_PATH, { Host: "10.20.0.11" }, "HEAD")).status).toBe(
        200,
      );
      // Registering it again, as each deploy does, changes nothing.
      kamalProxy(BALANCER_CHECK_DEPLOY);
      expect((await check()).status).toBe(200);

      // Every other path, and every host, stays the app's.
      for (const [name, target, answer] of [
        [DOMAIN, "/", "shop"],
        [DOMAIN, "/orders", "shop"],
        [`www.${DOMAIN}`, "/", "shop"],
        ["10.20.0.11", "/", "shop"],
        [DOMAIN, "/.opscrew", "shop"],
        [DOMAIN, `${BALANCER_CHECK_PATH}s`, "shop"],
        [ADMIN, "/", "admin"],
        [ADMIN, BALANCER_CHECK_PATH, "admin"],
      ] as const) {
        expect(await get(port, target, { Host: name }), `${name}${target}`).toEqual({
          status: 200,
          body: answer,
        });
      }

      // A visitor comes through the balancer, which names their address: always the same answer, and
      // the app is asked nothing. So is every path below it and every other method.
      const before = await asked();
      const visitor = { Host: DOMAIN, "X-Forwarded-For": "203.0.113.9" };
      for (const answer of [
        await check(visitor),
        await check({ ...visitor, "X-Forwarded-For": "203.0.113.9, 198.51.100.7" }),
        await get(port, `${BALANCER_CHECK_PATH}/up`, { Host: DOMAIN }),
        await get(port, `${BALANCER_CHECK_PATH}?a=1`, { Host: DOMAIN }),
        await get(port, `/orders/..${BALANCER_CHECK_PATH}`, { Host: DOMAIN }),
        await get(port, BALANCER_CHECK_PATH, { Host: DOMAIN }, "POST"),
      ]) {
        expect(answer).toEqual(closed);
      }
      expect(await asked()).toEqual(before);

      // A path that leaves it again is the app's, as it is without the check.
      expect((await get(port, `${BALANCER_CHECK_PATH}/../../up`, { Host: DOMAIN })).body).toBe(
        "shop",
      );

      // An app that isn't healthy.
      compose("exec", "-T", "app", "touch", "/tmp/ill");
      expect(await check()).toEqual(closed);
      compose("exec", "-T", "app", "rm", "/tmp/ill");
      expect((await check()).status).toBe(200);

      // The proxy's container made again keeps the path, and the app, from its volume.
      compose("up", "-d", "--force-recreate", "--no-deps", "proxy");
      const again = portOf();
      await until(
        "the path after a restart",
        async () => (await get(again, BALANCER_CHECK_PATH, { Host: "10.20.0.11" })).status === 200,
      );
      expect((await get(again, "/", { Host: DOMAIN })).body).toBe("shop");

      // Back on the edge, the path is the app's again.
      kamalProxy(`remove ${BALANCER_CHECK_DEPLOY.split(" ")[1]}`);
      expect((await get(again, BALANCER_CHECK_PATH, { Host: DOMAIN })).body).toBe("shop");
      kamalProxy(BALANCER_CHECK_DEPLOY);
    },
    TIMEOUT,
  );

  it(
    "counts an app healthy that sends plain HTTP to HTTPS",
    async () => {
      const port = portOf();
      const strict = (path: string, headers: http.OutgoingHttpHeaders = {}) =>
        get(port, path, { Host: DOMAIN, ...headers });
      kamalProxy("deploy shop --target strict:3000 --health-check-path /asked --forward-headers");
      try {
        expect((await strict("/api/health")).status).toBe(301);
        expect((await strict("/api/health", { "X-Forwarded-Proto": "https" })).status).toBe(200);
        expect(await get(port, BALANCER_CHECK_PATH, { Host: "10.20.0.11" })).toEqual({
          status: 200,
          body: "ok\n",
        });
      } finally {
        kamalProxy("deploy shop --target app:3000 --health-check-path /api/health");
      }
    },
    TIMEOUT,
  );

  it(
    "loses no request while a server leaves (SC-12602)",
    async () => {
      const port = portOf();
      const healthy = async () =>
        (await get(port, BALANCER_CHECK_PATH, { Host: "10.20.0.11" })).status === 200;
      await until("the check", healthy);
      const standby = http.createServer((_req, res) => res.end("standby"));
      await new Promise<void>((resolve) => standby.listen(0, "127.0.0.1", resolve));
      const address = standby.address();
      if (typeof address !== "object" || address === null) throw new Error("no standby port");

      // A balancer that takes a server out after the modules' count of failed checks.
      let failures = 0;
      let running = true;
      const isOut = () => failures >= LB_HEALTH_CHECK_RETRIES;
      const checks = (async () => {
        while (running) {
          failures = (await healthy().catch(() => false)) ? 0 : failures + 1;
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      })();
      const served: Record<string, number> = {};
      const lost: string[] = [];
      const visitors = Array.from({ length: 4 }, async (_, visitor) => {
        for (let n = visitor; running; n++) {
          const to = isOut() || n % 2 === 1 ? address.port : port;
          try {
            const { status, body } = await get(to, "/orders", {
              Host: DOMAIN,
              "X-Forwarded-For": "203.0.113.9",
            });
            if (status === 200) served[body] = (served[body] ?? 0) + 1;
            else lost.push(`${status} ${body}`);
          } catch (error) {
            lost.push(String(error));
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      });
      try {
        await until("requests at the server", async () => (served.shop ?? 0) > 20);
        const atClose = served.shop ?? 0;
        await writeFile(path.join(gateDir, "out"), "", { mode: 0o644 });
        expect(await healthy()).toBe(false);
        // The closed gate still serves what the balancer sends.
        expect((await get(port, "/", { Host: DOMAIN })).body).toBe("shop");
        await until("the balancer to take it out", async () => isOut());
        expect(served.shop ?? 0).toBeGreaterThan(atClose);
        await new Promise((resolve) => setTimeout(resolve, 300));
        compose("stop", "app");
        const standbyServed = served.standby ?? 0;
        await until("requests elsewhere", async () => (served.standby ?? 0) > standbyServed + 20);
        expect(lost).toEqual([]);

        compose("start", "app");
        await rm(path.join(gateDir, "out"));
        await until("the server to come back", async () => !isOut());
        const back = served.shop ?? 0;
        await until("requests at it again", async () => (served.shop ?? 0) > back + 5);
        expect(lost).toEqual([]);
      } finally {
        running = false;
        await Promise.all([checks, ...visitors]);
        standby.close();
      }
    },
    TIMEOUT,
  );
});
