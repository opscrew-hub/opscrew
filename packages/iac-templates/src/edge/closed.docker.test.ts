/**
 * Feature 107 (T10702): each edge proxy closes one app by the file `sites/<app>.closed`, with the
 * user's own page and with OpsCrew's, without a reload and across a restart, while a second app
 * beside it answers every request. And kamal-proxy, the second gate, refuses a closed app's requests
 * across its own restart and a deploy.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingHttpHeaders, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeCommandRunner } from "@opscrew/core";
import { afterAll, describe, expect, it } from "vitest";
import { testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { caddySite } from "../runtime/services";
import { closedPageCaddyfile } from "../workflow/maintenance";
import { CLOSED_PAGE_HTML, CLOSED_RETRY_AFTER_SECONDS, closedPageName } from "./closed";
import { NGINX_CONF, NGINX_PORTS, nginxSite } from "./nginx";
import {
  OPENLITESPEED_CATCH_ALL,
  OPENLITESPEED_CHECK,
  OPENLITESPEED_ERROR_PAGE,
  OPENLITESPEED_LOOP,
  OPENLITESPEED_RELOAD,
  openlitespeedConf,
  openlitespeedSite,
} from "./openlitespeed";

const runDocker = process.env.OPSCREW_DOCKER_TESTS === "1";
const runner = new NodeCommandRunner();

/** A page no template may touch: Caddy's, nginx's and a shell's variables stay as they are. */
const OWN_PAGE =
  '<!doctype html><title>Back at noon</title><p>{{ .Host }} $host {host} "$HOME"</p>\n';

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function ask(
  port: number,
  host: string,
  path = "/",
  o: { method?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: o.method ?? "GET",
        headers: { Host: host, ...o.headers },
        agent: false,
        timeout: 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("timeout", () => req.destroy(new Error("no answer within 10 seconds")));
    req.on("error", reject);
    req.end(o.method === "POST" ? "a=1" : undefined);
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks until `host` answers with `status`: a proxy that starts refuses connections first. */
async function answers(port: number, host: string, status: number): Promise<Reply> {
  const deadline = Date.now() + 60_000;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const reply = await ask(port, host);
      if (reply.status === status) return reply;
      last = reply.status;
    } catch (error) {
      last = error;
    }
    await sleep(250);
  }
  throw new Error(`${host} on ${port} never answered ${status}: ${String(last)}`);
}

async function docker(args: string[]): Promise<string> {
  const result = await runner.run("docker", args);
  expect(result.exitCode, `${args.join(" ")}\n${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

/** Asks `host` until stopped, and keeps every status. */
function visitor(
  port: number,
  host: string,
): { statuses: (number | string)[]; stop(): Promise<void> } {
  const statuses: (number | string)[] = [];
  let on = true;
  const loop = (async () => {
    while (on) {
      const reply = await ask(port, host).catch(() => undefined);
      statuses.push(reply?.status ?? "no connection");
      await sleep(20);
    }
  })();
  return {
    statuses,
    async stop() {
      on = false;
      await loop;
    },
  };
}

interface Proxy {
  image: string;
  port: number;
  /** Writes the app's site below `dir` and returns the container's arguments. */
  sites(app: string, hosts: { site: string; moved: string }): Record<string, string>;
  files: Record<string, string>;
  mounts: readonly (readonly [string, string])[];
  args?: readonly string[];
  run?: readonly string[];
}

const upstream = (app: string) => `${app}-backend:80`;
const lines = (text: readonly string[]) => `${text.join("\n")}\n`;

const PROXIES: Record<string, Proxy> = {
  caddy: {
    image: IMAGES.caddy.ref,
    port: 80,
    files: { Caddyfile: "{\n\tauto_https off\n}\nimport /etc/caddy/sites/*.caddy\n" },
    mounts: [
      ["Caddyfile", "/etc/caddy/Caddyfile"],
      ["sites", "/etc/caddy/sites"],
    ],
    sites: (app, { site, moved }) => ({
      [`${app}.caddy`]: lines(
        caddySite({
          mode: "tunnel",
          hosts: [site, moved],
          redirects: [moved],
          upstream: upstream(app),
          closedApp: app,
        }),
      ),
    }),
  },
  nginx: {
    image: IMAGES.nginx.ref,
    port: NGINX_PORTS.http,
    files: { "nginx.conf": NGINX_CONF },
    mounts: [
      ["nginx.conf", "/etc/nginx/nginx.conf"],
      ["sites", "/etc/nginx/sites"],
    ],
    sites: (app, { site, moved }) => ({
      [`${app}.conf`]: lines(
        nginxSite({
          app,
          mode: "tunnel",
          hosts: [site, moved],
          redirects: [moved],
          upstream: upstream(app),
          maxBodyMb: 20,
          closedApp: app,
        }),
      ),
    }),
  },
  openlitespeed: {
    image: IMAGES.openlitespeed.ref,
    port: 80,
    files: {
      "httpd_config.conf": openlitespeedConf(true),
      "catchall.conf": OPENLITESPEED_CATCH_ALL,
      "error.html": OPENLITESPEED_ERROR_PAGE,
      "check.sh": OPENLITESPEED_CHECK,
      "reload.sh": OPENLITESPEED_RELOAD,
      "loop.sh": OPENLITESPEED_LOOP,
    },
    mounts: [
      ...["httpd_config.conf", "catchall.conf", "error.html", "check.sh", "reload.sh"].map(
        (file) => [file, `/etc/opscrew/${file}`] as const,
      ),
      ["loop.sh", "/loop.sh"],
      ["sites", "/etc/opscrew/sites"],
      ["tls", "/etc/opscrew/tls"],
    ],
    args: ["--init", "--entrypoint", "sh"],
    run: ["/loop.sh"],
    sites: (app, { site, moved }) =>
      Object.fromEntries(
        Object.entries(
          openlitespeedSite({
            app,
            mode: "tunnel",
            hosts: [site, moved],
            redirects: [moved],
            upstream: { name: `${app}-backend`, address: upstream(app) },
            closedApp: app,
          }),
        ).map(([name, text]) => [name, lines(text)]),
      ),
  },
};

describe.skipIf(!runDocker)("a closed app's page in Docker (107)", () => {
  const dirs: string[] = [];
  const containers: string[] = [];
  const networks: string[] = [];
  const id = `${process.pid}-${Date.now()}`;

  afterAll(async () => {
    for (const name of containers) await runner.run("docker", ["rm", "-f", "-v", name]);
    for (const name of networks) await runner.run("docker", ["network", "rm", name]);
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  async function network(name: string): Promise<string> {
    networks.push(name);
    await docker(["network", "create", name]);
    return name;
  }

  async function backend(net: string, app: string, body = `${app} answers`): Promise<string> {
    // Docker's DNS takes names of 63 characters at most.
    const name = `${net}-${body.replaceAll(" ", "-")}`;
    containers.push(name);
    await docker([
      ...["run", "-d", "--name", name, "--network", net, "--network-alias", `${app}-backend`],
      ...[IMAGES.caddy.ref, "caddy", "respond", "--listen", ":80", "--body", body],
    ]);
    return name;
  }

  async function published(name: string, port: number): Promise<number> {
    const line = await docker(["port", name, `${port}/tcp`]);
    return Number(/:(\d+)\s*$/m.exec(line)?.[1]);
  }

  it.each(Object.entries(PROXIES))(
    "%s shows the page to everybody, keeps it over a restart, and serves the other app all the time",
    async (key, proxy) => {
      const dir = mkdtempSync(join(tmpdir(), `opscrew-closed-${key}-`));
      dirs.push(dir);
      chmodSync(dir, 0o755);
      const sites = join(dir, "sites");
      for (const folder of ["sites", "tls"]) mkdirSync(join(dir, folder));
      for (const [name, text] of Object.entries(proxy.files)) writeFileSync(join(dir, name), text);
      const hosts = { site: "shop.example.com", moved: "www.shop.example.com" };
      for (const [app, own] of [
        ["shop", hosts],
        ["blog", { site: "blog.example.com", moved: "www.blog.example.com" }],
      ] as const) {
        for (const [name, text] of Object.entries(proxy.sites(app, own))) {
          writeFileSync(join(sites, name), text);
        }
      }
      const net = await network(`opscrew-closed-${key}-${id}`);
      const shop = await backend(net, "shop");
      await backend(net, "blog");
      const name = `opscrew-closed-${key}-${id}`;
      containers.push(name);
      await docker([
        ...["run", "-d", "--name", name, "--network", net, "-p", `127.0.0.1::${proxy.port}`],
        ...proxy.mounts.flatMap(([from, to]) => ["-v", `${join(dir, from)}:${to}:ro`]),
        ...(proxy.args ?? []),
        proxy.image,
        ...(proxy.run ?? []),
      ]);
      let port = await published(name, proxy.port);

      /** As the app's login writes it on a server: whole at once. */
      const close = (page: string) => {
        const file = join(sites, closedPageName("shop"));
        writeFileSync(`${file}.new`, page, { mode: 0o644 });
        renameSync(`${file}.new`, file);
      };
      const expectClosed = (reply: Reply, page: string, what: string) => {
        expect(reply.status, what).toBe(503);
        expect(reply.headers["retry-after"], what).toBe(String(CLOSED_RETRY_AFTER_SECONDS));
        expect(reply.headers["cache-control"], what).toBe("no-store");
        expect(reply.headers["x-opscrew-maintenance"], what).toBe("on");
        expect(reply.headers["content-type"], what).toBe("text/html; charset=utf-8");
        expect(reply.body, what).toBe(page);
      };

      expect((await answers(port, hosts.site, 200)).body).toBe("shop answers");
      expect((await ask(port, hosts.moved)).status).toBe(308);
      await answers(port, "blog.example.com", 200);
      const other = visitor(port, "blog.example.com");

      for (const page of [OWN_PAGE, CLOSED_PAGE_HTML]) {
        close(page);
        expectClosed(await ask(port, hosts.site), page, "/");
        expectClosed(await ask(port, hosts.site, "/health?a=1"), page, "a path");
        expectClosed(await ask(port, hosts.site, "/form", { method: "POST" }), page, "a POST");
        expectClosed(
          await ask(port, hosts.site, "/", {
            headers: {
              "If-Modified-Since": "Wed, 21 Oct 2099 07:28:00 GMT",
              Range: "bytes=0-3",
            },
          }),
          page,
          "a cached copy's check",
        );
        const head = await ask(port, hosts.site, "/", { method: "HEAD" });
        expect([head.status, head.body]).toEqual([503, ""]);
        expectClosed(await ask(port, hosts.moved, "/a"), page, "the www name");
      }

      // It needs neither the app nor its container.
      await docker(["stop", "-t", "1", shop]);
      expectClosed(await ask(port, hosts.site), CLOSED_PAGE_HTML, "without the app");
      await docker(["start", shop]);
      await other.stop();
      expect(new Set(other.statuses)).toEqual(new Set([200]));

      // From the first answer after a restart on, too.
      await docker(["restart", "-t", "1", name]);
      port = await published(name, proxy.port);
      const back = visitor(port, hosts.site);
      await answers(port, "blog.example.com", 200);
      await sleep(1_000);
      await back.stop();
      expect(new Set(back.statuses.filter((status) => status !== "no connection"))).toEqual(
        new Set([503]),
      );

      rmSync(join(sites, closedPageName("shop")));
      expect((await answers(port, hosts.site, 200)).body).toBe("shop answers");
      expect((await ask(port, hosts.moved)).status).toBe(308);
    },
    240_000,
  );

  it("caddy answers with the page before the user's additions, except where they redirect or ask for a password", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-closed-additions-"));
    dirs.push(dir);
    chmodSync(dir, 0o755);
    const sites = join(dir, "sites");
    mkdirSync(sites);
    const { image, files } = PROXIES.caddy as Proxy;
    writeFileSync(join(dir, "Caddyfile"), files.Caddyfile as string);
    const word = `w${Date.now()}`;
    const hash = await docker([
      ...["run", "--rm", image, "caddy", "hash-password", "--plaintext", word],
    ]);
    writeFileSync(
      join(sites, "shop.additions"),
      lines([
        'header Cache-Control "public, max-age=3600"',
        "redir /old /new 302",
        "basic_auth /admin* {",
        `\tvisitor ${hash}`,
        "}",
        "rewrite /short /long",
        'respond /robots.txt "User-agent: *" 200',
        "handle /handled* {",
        '\trespond "handled" 200',
        "}",
        "route /routed* {",
        "\treverse_proxy shop-backend:80",
        "}",
        "error /broken 500",
        "abort /gone",
        "reverse_proxy /api* shop-backend:80",
      ]),
    );
    writeFileSync(
      join(sites, "shop.caddy"),
      lines(
        caddySite({
          mode: "tunnel",
          hosts: ["shop.example.com"],
          upstream: upstream("shop"),
          closedApp: "shop",
          additions: { file: "/etc/caddy/sites/shop.additions", source: "additions.caddy" },
        }),
      ),
    );
    const net = await network(`opscrew-closed-additions-${id}`);
    await backend(net, "shop");
    const name = `opscrew-closed-additions-${id}`;
    containers.push(name);
    await docker([
      ...["run", "-d", "--name", name, "--network", net, "-p", "127.0.0.1::80"],
      ...["-v", `${join(dir, "Caddyfile")}:/etc/caddy/Caddyfile:ro`],
      ...["-v", `${sites}:/etc/caddy/sites:ro`, image],
    ]);
    const port = await published(name, 80);
    const get = (path: string, headers = {}) => ask(port, "shop.example.com", path, { headers });
    expect((await answers(port, "shop.example.com", 200)).body).toBe("shop answers");
    expect((await get("/handled")).body).toBe("handled");
    expect((await get("/routed")).body).toBe("shop answers");

    writeFileSync(join(sites, closedPageName("shop")), OWN_PAGE, { mode: 0o644 });
    const login = { Authorization: `Basic ${Buffer.from(`visitor:${word}`).toString("base64")}` };
    for (const [path, headers] of [
      ...["/", "/short", "/robots.txt", "/handled", "/routed", "/broken", "/gone", "/api"].map(
        (each) => [each, {}] as const,
      ),
      ["/admin", login] as const,
    ]) {
      const reply = await get(path, headers);
      expect([path, reply.status, reply.body]).toEqual([path, 503, OWN_PAGE]);
      expect(reply.headers["cache-control"], path).toBe("no-store");
    }
    const moved = await get("/old");
    expect([moved.status, moved.headers.location, moved.body]).toEqual([302, "/new", ""]);
    const asked = await get("/admin");
    expect([asked.status, asked.body]).toEqual([401, "401 Unauthorized"]);
  }, 120_000);

  it.each(["/", "/up"])(
    "behind a load balancer whose health check asks for %s, everybody reads the page there too",
    async (healthPath) => {
      const dir = mkdtempSync(join(tmpdir(), "opscrew-closed-page-"));
      dirs.push(dir);
      chmodSync(dir, 0o755);
      const plan = testPlan({ domain: "example.com" });
      writeFileSync(
        join(dir, "Caddyfile"),
        closedPageCaddyfile({ ...plan, app: { ...plan.app, healthPath } }),
      );
      writeFileSync(join(dir, "page.html"), OWN_PAGE);
      const name = `opscrew-closed-page-${id}-${healthPath.length}`;
      containers.push(name);
      await docker([
        ...["run", "-d", "--name", name, "-p", "127.0.0.1::8080", "-v", `${dir}:/etc/caddy:ro`],
        ...[IMAGES.caddy.ref, "caddy", "run", "--config", "/etc/caddy/Caddyfile"],
        ...["--adapter", "caddyfile"],
      ]);
      const port = await published(name, 8080);
      const healthy = await answers(port, "example.com", healthPath === "/" ? 200 : 503);
      expect(healthy.body).toBe(OWN_PAGE);
      for (const [path, status] of [
        [healthPath, 200],
        ["/other", 503],
      ] as const) {
        const reply = await ask(port, "example.com", path);
        expect([reply.status, reply.body]).toEqual([status, OWN_PAGE]);
        expect(reply.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(reply.headers["cache-control"]).toBe("no-store");
        expect(reply.headers["x-opscrew-maintenance"]).toBe("on");
      }
    },
    120_000,
  );

  it("kamal-proxy lets no request through to a closed app after a restart or a deploy", async () => {
    const net = await network(`opscrew-closed-kamal-${id}`);
    const shop = await backend(net, "shop");
    const next = await backend(net, "next", "next answers");
    const name = `opscrew-closed-kamal-${id}`;
    containers.push(name);
    await docker([
      ...["run", "-d", "--name", name, "--network", net, "-p", "127.0.0.1::80"],
      IMAGES.kamalProxy.ref,
    ]);
    const kamal = (words: string) => docker(["exec", name, "kamal-proxy", ...words.split(" ")]);
    let port = await published(name, 80);
    await sleep(1_000);
    await kamal(`deploy shop --target ${shop}:80 --health-check-path /health`);
    expect((await answers(port, "shop.example.com", 200)).body).toBe("shop answers");

    await kamal("stop shop --drain-timeout 5s");
    expect((await ask(port, "shop.example.com")).status).toBe(503);
    await docker(["restart", "-t", "1", name]);
    port = await published(name, 80);
    await answers(port, "shop.example.com", 503);
    await kamal(`deploy shop --target ${next}:80 --health-check-path /health`);
    expect((await ask(port, "shop.example.com")).status).toBe(503);
    await kamal("resume shop");
    expect((await answers(port, "shop.example.com", 200)).body).toBe("next answers");
  }, 120_000);

  it("kamal-proxy sends a health check that names the server by its private address to the page too", async () => {
    const net = await network(`opscrew-closed-check-${id}`);
    const shop = await backend(net, "shop");
    const page = await backend(net, "page", "the page");
    const name = `opscrew-closed-check-${id}`;
    containers.push(name);
    await docker([
      ...["run", "-d", "--name", name, "--network", net, "-p", "127.0.0.1::80"],
      IMAGES.kamalProxy.ref,
    ]);
    const kamal = (words: string) => docker(["exec", name, "kamal-proxy", ...words.split(" ")]);
    const port = await published(name, 80);
    await sleep(1_000);
    // As a deploy and then closing the app leave it ({@link closeFrontLines}).
    await kamal(`deploy shop --target ${shop}:80 --health-check-path /health`);
    await kamal("stop shop --drain-timeout 5s");
    expect((await ask(port, "10.0.0.3")).status).toBe(503);
    await kamal(
      `deploy shop-closed --target ${page}:80 --host shop.example.com --host 10.0.0.3 --health-check-path /health`,
    );
    for (const host of ["shop.example.com", "10.0.0.3", "10.0.0.3:80"]) {
      const reply = await ask(port, host);
      expect([host, reply.status, reply.body]).toEqual([host, 200, "the page"]);
    }
    await kamal("remove shop-closed");
    await kamal("resume shop");
    for (const host of ["shop.example.com", "10.0.0.3"]) {
      expect((await ask(port, host)).body).toBe("shop answers");
    }
  }, 120_000);
});
