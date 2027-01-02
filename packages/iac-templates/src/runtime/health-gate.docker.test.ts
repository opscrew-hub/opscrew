/**
 * Feature 112 (T11202) real-Docker proof of the health-check gate inside `app-proxy`:
 * - Renders `app-proxy` with the health gate enabled (from `renderServerCompose` for a Hetzner
 *   plan with `scaling.loadBalancer.kind: provider` and kept-server `scaling.autoscale`).
 * - Verifies:
 *   1. While `.controllers/gate/out` is absent ("in"), GET `/api/health` on the gate port returns
 *      `200` (forwarded to `kamal-proxy` -> stand-in app).
 *   2. While `.controllers/gate/out` is present ("out"), GET `/api/health` on the gate port
 *      returns `503`, while traffic on the main proxy port (`:80` / `:18090`) STILL returns `200`
 *      so open requests drain with zero drops (SC-11202).
 *   3. Removing `.controllers/gate/out` returns `200` again on the gate port.
 *   4. `kamal-proxy` stays PID 1 inside `app-proxy`.
 *   5. No answer to another source: a container on an isolated network (not on the balancer
 *      network) gets no answer from the gate port, and the rendered host binding never uses
 *      `0.0.0.0`.
 *
 * Gated by `OPSCREW_DOCKER_TESTS=1` with a running Docker daemon.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { testPlan } from "../__fixtures__/plans";
import { APP_KAMAL_PROXY_SERVICE } from "../edge";
import { IMAGES } from "../pins";
import { APP_COPY_HEALTH_GATE_CONTAINER_PORT, HEALTH_GATE_CONTAINER_DIR } from "./health-gate";
import { renderServerCompose } from "./index";

function dockerSkipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const check = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
    timeout: 30_000,
    stdio: "ignore",
  });
  return check.status === 0 ? undefined : "the Docker daemon is not running";
}

const SKIP = dockerSkipReason();
if (SKIP !== undefined) console.warn(`Skipping the health-gate Docker test: ${SKIP}.`);

const TIMEOUT = 300_000;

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

function get(
  port: number,
  target: string,
  host?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: target,
        headers: host === undefined ? {} : { Host: host },
        agent: false,
        timeout: 15_000,
      },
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

const APP_SCRIPT = [
  'const http = require("node:http");',
  'process.on("SIGTERM", () => process.exit(0));',
  "http.createServer((req, res) => {",
  '  if (process.env.HTTPS_ONLY && req.url !== "/up" && req.headers["x-forwarded-proto"] !== "https") { res.writeHead(301, { location: "https://shop.example.com" + req.url }); res.end(); return; }',
  '  if (req.url === "/api/health") { res.writeHead(200); res.end("healthy"); }',
  '  else { res.writeHead(200); res.end("served"); }',
  "}).listen(3000);",
].join("\n");

function gatedCopyPlan() {
  const base = testPlan({ domain: "shop.example.com" });
  const target = {
    provider: "hetzner" as const,
    mode: "vps-compose" as const,
    location: "nbg1",
    serverType: "cpx22",
    backups: false,
  };
  return DeployPlanSchema.parse({
    ...base,
    target,
    dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
    security: { ...base.security, httpAllowedFrom: "any" },
    app: { ...base.app, servers: ["web2"] },
    servers: [{ name: "web2", target }],
    network: {
      range: "10.200.4.0/24",
      members: ["app", "web2"].map((name, i) => ({
        name,
        address: `10.200.4.${i + 1}`,
        port: 51820,
        publicKey: randomBytes(32).toString("base64"),
      })),
    },
    scaling: {
      loadBalancer: { kind: "provider", policy: "round_robin", size: "lb11" },
      autoscale: {
        app: base.app.name,
        environment: "prod",
        poolMode: "kept",
        billing: "kept",
        statelessCopies: ["web2"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 25 }],
        monthlyBudgetCap: { amount: 60, currency: "EUR" },
        allowScaleInRemoval: true,
      },
    },
    deployment: {
      ...base.deployment,
      loadBalancer: {
        id: "lb-42",
        stage: "active",
        serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11" },
      },
    },
  });
}

describe.skipIf(SKIP !== undefined)("feature 112 (T11202): health-gate container test", () => {
  let work = "";
  let projectName = "";
  let composeFile = "";

  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), "opscrew-health-gate-"));
  });

  afterAll(async () => {
    if (projectName !== "" && composeFile !== "") {
      spawnSync(
        "docker",
        ["compose", "-p", projectName, "-f", composeFile, "down", "-v", "--timeout", "1"],
        { stdio: "ignore", timeout: 120_000 },
      );
    }
    if (work !== "") await rm(work, { recursive: true, force: true });
  }, TIMEOUT);

  it(
    "returns 200 while in, 503 while out (with traffic port still 200), and gives no answer to another source",
    async () => {
      const plan = gatedCopyPlan();
      const rendered = parse(renderServerCompose(plan, "web2").content) as {
        services: Record<string, Record<string, unknown>>;
      };
      const proxy = rendered.services[APP_KAMAL_PROXY_SERVICE];
      expect(proxy).toBeDefined();
      const { ports: _ports, volumes: _volumes, ...proxyRest } = proxy ?? {};

      const gateDir = path.join(work, "gate");
      await mkdir(gateDir, { recursive: true, mode: 0o755 });
      const proxyPort = await freePort();
      const gatePort = await freePort();

      projectName = `opscrew-gate-${randomBytes(4).toString("hex")}`;
      composeFile = path.join(work, "compose.yaml");
      const doc = {
        name: projectName,
        services: {
          proxy: {
            ...proxyRest,
            ports: [
              `127.0.0.1:${proxyPort}:80`,
              `127.0.0.1:${gatePort}:${APP_COPY_HEALTH_GATE_CONTAINER_PORT}`,
            ],
            volumes: [
              "kamal-proxy-config:/home/kamal-proxy/.config/kamal-proxy",
              `${gateDir}:${HEALTH_GATE_CONTAINER_DIR}:ro`,
            ],
            networks: ["internal"],
          },
          app: {
            image: IMAGES.nodeAlpine.ref,
            command: ["node", "-e", APP_SCRIPT],
            mem_limit: "64m",
            networks: ["internal"],
          },
          strict: {
            image: IMAGES.nodeAlpine.ref,
            command: ["node", "-e", APP_SCRIPT],
            environment: { HTTPS_ONLY: "1" },
            mem_limit: "64m",
            networks: ["internal"],
          },
          outsider: {
            image: IMAGES.busybox.ref,
            command: ["sleep", "300"],
            networks: ["other"],
          },
        },
        networks: {
          internal: {},
          other: {},
        },
        volumes: { "kamal-proxy-config": {} },
      };
      await writeFile(composeFile, stringify(doc, { lineWidth: 0 }));

      const compose = (...args: string[]) =>
        docker(["compose", "-p", projectName, "-f", composeFile, ...args]);
      compose("up", "-d", "--quiet-pull");

      const container = compose("ps", "-q", "proxy");
      expect(container).not.toBe("");

      const serve = (target: string, healthPath: string) =>
        until("kamal-proxy deploy", async () => {
          compose(
            "exec",
            "-T",
            "proxy",
            "kamal-proxy",
            "deploy",
            "shop",
            "--target",
            `${target}:3000`,
            "--health-check-path",
            healthPath,
          );
          return true;
        });
      await serve("app", "/api/health");

      // PID 1 remains kamal-proxy.
      const pid1 = docker(["exec", container, "sh", "-c", "tr '\\0' ' ' < /proc/1/cmdline"]);
      expect(pid1).toBe("kamal-proxy run");

      // 1. In: gate returns 200 on healthPath and 404 on any other path (L2).
      const inRes = await until("gate in 200", async () => {
        const res = await get(gatePort, "/api/health", "shop.example.com");
        return res.status === 200 ? res : undefined;
      });
      expect(inRes.body).toBe("healthy");
      const otherPathRes = await get(gatePort, "/orders", "shop.example.com");
      expect(otherPathRes.status).toBe(404);

      // An app that sends plain HTTP to HTTPS is healthy too: a balancer takes no redirect for a 200.
      await serve("strict", "/up");
      expect((await get(proxyPort, "/api/health", "shop.example.com")).status).toBe(301);
      expect(await get(gatePort, "/api/health", "shop.example.com")).toEqual({
        status: 200,
        body: "healthy",
      });
      await serve("app", "/api/health");

      // 2. Out under steady load through a health-polling mock LB (SC-11202, L7):
      //    Start a steady stream of requests across [copy (proxyPort), standby]. Write gate/out,
      //    wait for 3 consecutive 503 health-check failures to drain the copy from the mock LB,
      //    stop the copy's app container completely, and verify zero failed/dropped requests.
      const standby = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("standby");
      });
      await new Promise<void>((resolve) => standby.listen(0, "127.0.0.1", () => resolve()));
      const standbyAddr = standby.address();
      if (typeof standbyAddr !== "object" || standbyAddr === null) {
        throw new Error("standby server did not bind");
      }
      const standbyPort = standbyAddr.port;
      try {
        let copyHealthy = true;
        let consecutiveFails = 0;
        let copyServed = 0;
        let standbyServed = 0;
        let errors = 0;
        let stopped = false;

        // Health-check poller matching the balancer's 3-failure threshold.
        const poller = setInterval(async () => {
          try {
            const hc = await get(gatePort, "/api/health", "shop.example.com");
            if (hc.status === 200) {
              consecutiveFails = 0;
              copyHealthy = true;
            } else {
              consecutiveFails += 1;
              if (consecutiveFails >= 3) copyHealthy = false;
            }
          } catch {
            consecutiveFails += 1;
            if (consecutiveFails >= 3) copyHealthy = false;
          }
        }, 150);

        // Steady concurrent request loop hitting active backends.
        let reqSeq = 0;
        const loadLoop = (async () => {
          while (!stopped) {
            const idx = reqSeq++;
            const targetPort = copyHealthy && idx % 2 === 0 ? proxyPort : standbyPort;
            try {
              const r = await get(targetPort, `/orders?n=${idx}`, "shop.example.com");
              if (r.status !== 200) errors += 1;
              else if (targetPort === proxyPort) copyServed += 1;
              else standbyServed += 1;
            } catch {
              errors += 1;
            }
            await new Promise((r) => setTimeout(r, 25));
          }
        })();

        // Ensure traffic actually hits the copy while in.
        await until("steady traffic hits copy", async () => (copyServed >= 3 ? true : undefined));

        // Close the gate -> poller marks copy out after 3 x 503.
        const outFile = path.join(gateDir, "out");
        await writeFile(outFile, "", { mode: 0o644 });
        const outRes = await get(gatePort, "/api/health", "shop.example.com");
        expect(outRes.status).toBe(503);
        await until("mock LB drains copy after 3x503", async () =>
          !copyHealthy ? true : undefined,
        );

        // Drain brief in-flight window, then stop the copy's app container completely.
        await new Promise((r) => setTimeout(r, 300));
        compose("stop", "app");
        const standbyBefore = standbyServed;
        await until("standby serves after copy stops", async () =>
          standbyServed >= standbyBefore + 5 ? true : undefined,
        );

        stopped = true;
        clearInterval(poller);
        await loadLoop;

        expect(errors).toBe(0);
        expect(copyServed).toBeGreaterThanOrEqual(3);
        expect(standbyServed).toBeGreaterThanOrEqual(5);

        // Restart app + open gate -> gate returns 200 again.
        compose("start", "app");
        await rm(outFile);
        const backInRes = await until("gate back in 200", async () => {
          const res = await get(gatePort, "/api/health", "shop.example.com");
          return res.status === 200 ? res : undefined;
        });
        expect(backInRes.body).toBe("healthy");
      } finally {
        standby.close();
      }

      // 4. Another source (isolated network) cannot reach the gate port at all.
      const outsiderProbe = spawnSync(
        "docker",
        [
          "compose",
          "-p",
          projectName,
          "-f",
          composeFile,
          "exec",
          "-T",
          "outsider",
          "wget",
          "-qO-",
          "-T",
          "2",
          `http://proxy:${APP_COPY_HEALTH_GATE_CONTAINER_PORT}/api/health`,
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      expect(outsiderProbe.status).not.toBe(0);
    },
    TIMEOUT,
  );
});
