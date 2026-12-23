/**
 * Feature 081 (T8108, Plan design 14 point 9): live Docker verification that BOTH Caddy (`file`
 * matcher) and nginx (`-f`) answer 503 with `Retry-After: 300`, `Cache-Control: no-store` and the
 * locked page when `/run/opscrew/unlocked/<app>` is absent, and proxy to the backend within ONE
 * request when the marker appears (and switch back within one request when removed).
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeCommandRunner } from "@opscrew/core";
import { afterAll, describe, expect, it } from "vitest";
import { IMAGES } from "../pins";
import { caddySite } from "../runtime/services";
import { LOCKED_CACHE_CONTROL, LOCKED_MESSAGE, LOCKED_RETRY_AFTER_SECONDS } from "./locked";
import { NGINX_CONF, NGINX_PORTS, nginxSite } from "./nginx";

const runDocker = process.env.OPSCREW_DOCKER_TESTS === "1";
const runner = new NodeCommandRunner();

interface HttpReply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Sends a plain HTTP GET with an explicit `Host` header (Node `fetch` strips custom `Host`). */
function httpGet(port: number, path: string, hostHeader: string): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: "GET", headers: { Host: hostHeader } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitForHttp(
  port: number,
  path: string,
  hostHeader: string,
  timeoutMs = 15_000,
): Promise<HttpReply> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return await httpGet(port, path, hostHeader);
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error(`Timed out waiting for http://127.0.0.1:${port}${path}: ${String(lastError)}`);
}

async function hostPort(container: string, containerPort: number): Promise<number> {
  const res = await runner.run("docker", ["port", container, `${containerPort}/tcp`]);
  expect(res.exitCode, res.stderr).toBe(0);
  const match = /:(\d+)\s*$/m.exec(res.stdout.trim());
  if (!match?.[1]) throw new Error(`unexpected docker port output: ${res.stdout}`);
  return Number(match[1]);
}

describe.skipIf(!runDocker)("Caddy and nginx locked-page switching in Docker (081, T8108)", () => {
  const dirs: string[] = [];
  const containers: string[] = [];
  const networks: string[] = [];

  afterAll(async () => {
    for (const c of containers) {
      await runner.run("docker", ["rm", "-f", "-v", c]);
    }
    for (const n of networks) {
      await runner.run("docker", ["network", "rm", n]);
    }
    for (const d of dirs) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  async function startBackend(net: string, alias: string): Promise<string> {
    const name = `opscrew-locked-backend-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    containers.push(name);
    const res = await runner.run("docker", [
      "run",
      "-d",
      "--name",
      name,
      "--network",
      net,
      "--network-alias",
      alias,
      IMAGES.caddy.ref,
      "caddy",
      "respond",
      "--listen",
      ":80",
      "--body",
      "unlocked-ok",
      "--status",
      "200",
    ]);
    expect(res.exitCode, res.stderr).toBe(0);
    return name;
  }

  it("Caddy answers 503 without marker and proxies within one request with marker on / and /health", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-locked-caddy-"));
    dirs.push(dir);
    const unlockedDir = join(dir, "unlocked");
    const sitesDir = join(dir, "sites");
    const net = `opscrew-locked-caddy-${Date.now()}`;
    networks.push(net);
    expect((await runner.run("docker", ["network", "create", net])).exitCode).toBe(0);
    await startBackend(net, "shop-kamal-proxy");

    // Mount unlockedDir at /run/opscrew/unlocked:ro; write main Caddyfile importing sites/*.caddy.
    const fs = await import("node:fs");
    fs.mkdirSync(unlockedDir, { recursive: true });
    fs.mkdirSync(sitesDir, { recursive: true });
    fs.writeFileSync(
      join(dir, "Caddyfile"),
      "{\n\tauto_https off\n}\nimport /etc/caddy/sites/*.caddy\n",
    );
    const site = caddySite({
      mode: "tunnel",
      hosts: ["shop.example.com"],
      upstream: "shop-kamal-proxy:80",
      lockedApp: "shop",
    }).join("\n");
    fs.writeFileSync(join(sitesDir, "shop.caddy"), site);

    const cname = `opscrew-locked-caddy-${Date.now()}`;
    containers.push(cname);
    const run = await runner.run("docker", [
      "run",
      "-d",
      "--name",
      cname,
      "--network",
      net,
      "-p",
      "127.0.0.1::80",
      "-v",
      `${join(dir, "Caddyfile")}:/etc/caddy/Caddyfile:ro`,
      "-v",
      `${sitesDir}:/etc/caddy/sites:ro`,
      "-v",
      `${unlockedDir}:/run/opscrew/unlocked:ro`,
      IMAGES.caddy.ref,
    ]);
    expect(run.exitCode, run.stderr).toBe(0);
    const port = await hostPort(cname, 80);

    // 1. Locked: both / and /health return 503 with Retry-After: 300, Cache-Control: no-store, and page.
    for (const path of ["/", "/health"]) {
      const res = await waitForHttp(port, path, "shop.example.com");
      expect(res.status, path).toBe(503);
      expect(res.headers["retry-after"]).toBe(String(LOCKED_RETRY_AFTER_SECONDS));
      expect(res.headers["cache-control"]).toBe(LOCKED_CACHE_CONTROL);
      expect(res.body).toContain(LOCKED_MESSAGE);
    }

    // 2. Unlock: marker created -> very next request proxies 200.
    writeFileSync(join(unlockedDir, "shop"), "2026-12-13T00:00:00Z user\n");
    for (const path of ["/", "/health"]) {
      const res = await httpGet(port, path, "shop.example.com");
      expect(res.status, path).toBe(200);
      expect(res.body).toBe("unlocked-ok");
    }

    // 3. Re-lock: marker removed -> very next request answers 503 again.
    unlinkSync(join(unlockedDir, "shop"));
    const relocked = await httpGet(port, "/", "shop.example.com");
    expect(relocked.status).toBe(503);
  }, 60_000);

  it("nginx answers 503 without marker and proxies within one request with marker on / and /health", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-locked-nginx-"));
    dirs.push(dir);
    const unlockedDir = join(dir, "unlocked");
    const sitesDir = join(dir, "sites");
    const net = `opscrew-locked-nginx-${Date.now()}`;
    networks.push(net);
    expect((await runner.run("docker", ["network", "create", net])).exitCode).toBe(0);
    await startBackend(net, "kamal-proxy");
    await startBackend(net, "shop-kamal-proxy");

    const fs = await import("node:fs");
    fs.mkdirSync(unlockedDir, { recursive: true });
    fs.mkdirSync(sitesDir, { recursive: true });
    fs.writeFileSync(join(dir, "nginx.conf"), NGINX_CONF);
    const site = nginxSite({
      app: "shop",
      mode: "tunnel",
      hosts: ["shop.example.com"],
      maxBodyMb: 10,
      lockedApp: "shop",
    }).join("\n");
    fs.writeFileSync(join(sitesDir, "shop.conf"), site);

    const cname = `opscrew-locked-nginx-${Date.now()}`;
    containers.push(cname);
    const run = await runner.run("docker", [
      "run",
      "-d",
      "--name",
      cname,
      "--network",
      net,
      "-p",
      `127.0.0.1::${NGINX_PORTS.http}`,
      "-v",
      `${join(dir, "nginx.conf")}:/etc/nginx/nginx.conf:ro`,
      "-v",
      `${sitesDir}:/etc/nginx/sites:ro`,
      "-v",
      `${unlockedDir}:/run/opscrew/unlocked:ro`,
      IMAGES.nginx.ref,
    ]);
    expect(run.exitCode, run.stderr).toBe(0);
    const port = await hostPort(cname, NGINX_PORTS.http);

    // 1. Locked: both / and /health return 503 with Retry-After: 300, Cache-Control: no-store, and page.
    for (const path of ["/", "/health"]) {
      const res = await waitForHttp(port, path, "shop.example.com");
      expect(res.status, path).toBe(503);
      expect(res.headers["retry-after"]).toBe(String(LOCKED_RETRY_AFTER_SECONDS));
      expect(res.headers["cache-control"]).toBe(LOCKED_CACHE_CONTROL);
      expect(res.body).toContain(LOCKED_MESSAGE);
    }

    // 2. Unlock: marker created -> very next request proxies 200.
    writeFileSync(join(unlockedDir, "shop"), "2026-12-13T00:00:00Z user\n");
    for (const path of ["/", "/health"]) {
      const res = await httpGet(port, path, "shop.example.com");
      expect(res.status, path).toBe(200);
      expect(res.body).toBe("unlocked-ok");
    }

    // 3. Re-lock: marker removed -> very next request answers 503 again.
    unlinkSync(join(unlockedDir, "shop"));
    const relocked = await httpGet(port, "/", "shop.example.com");
    expect(relocked.status).toBe(503);
  }, 60_000);
});
