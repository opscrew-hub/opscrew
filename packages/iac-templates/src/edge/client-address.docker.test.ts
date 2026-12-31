import { spawnSync } from "node:child_process";

import { randomBytes, randomUUID } from "node:crypto";

import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CLIENT_ADDRESS_HEADERS, UNDERSCORED_ADDRESS_HEADERS } from "@opscrew/contracts";
import {
  formatHtpasswdLine,
  generateP256,
  hashBasicAuthPassword,
  selfSignedClientCertificate,
} from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { type RuntimeContext, renderEdgeSite } from "../runtime";
import { caddyfile, caddySite, originTlsDir } from "../runtime/services";
import {
  renderSwarmOpenLiteSpeedEdge,
  SWARM_EDGE_AUTH_DIR,
  SWARM_EDGE_TLS_DIR,
  SWARM_EDGE_VERSION_DIR,
} from "../swarm/edge";
import { TUNNEL_CONNECTOR_ADDRESSES } from "../tunnel";
import { EDGE_HOST_GATEWAY, EDGE_HOST_NETWORK, EDGE_HOST_SUBNET } from "./host-network";
import {
  appProxyAlias,
  BASIC_AUTH_FILE,
  type EdgeProxy,
  originTokenSnippet,
  renderEdgeCompose,
} from "./index";
import { nginxLoop } from "./nginx";
import {
  OPENLITESPEED_CAPABILITIES,
  OPENLITESPEED_INPUT,
  openlitespeedLoop,
  openlitespeedSite,
} from "./openlitespeed";
import { RELAY_SERVICE, relayPath } from "./openlitespeed-relay";

/*
 * What an app reads about the client's address behind each real edge: the edge's rendered main
 * configuration and site, then the real kamal-proxy, then a small Node server that answers with the
 * headers it got. "Cloudflare's ranges" are the upper half of the test's network, so a client there
 * stands in for Cloudflare and one in the lower half for a direct visitor. The certificates are
 * placeholders made now. kamal-proxy adds the address that connected to it, the edge's own, at the
 * end of `X-Forwarded-For`: the tests require it there and compare the rest. A tunnel's connector
 * is a client on the host's network, which the edge sees at the gateway of a network with Docker's
 * own addresses. Pulls the images, so it runs only with OPSCREW_DOCKER_TESTS=1.
 */

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const version = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], {
    encoding: "utf8",
  });
  return version.status === 0 ? undefined : "Docker is not available";
}

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the client's address (Docker): ${reason}`);

const HOST = "shop.example.com";
const NET = "172.31.249";
/** The test's network with IPv6, on which only an edge is, like the one its ports are published on. */
const NET6 = "fd31:249::";
const CLOUDFLARE = `${NET}.200`;
const DIRECT = `${NET}.20`;
const CLOUDFLARE6 = `${NET6}8020`;
const DIRECT6 = `${NET6}20`;
const VISITOR = "198.51.100.7";
/** What a client writes in the headers it shouldn't decide. */
const WRITTEN = "203.0.113.66";
const TOKEN = "a".repeat(64);
/** HTTP Basic Auth's, made now. */
const PASSWORD = randomUUID();
const TIMEOUT = 300_000;

/** Every header of the kind, as a client sends them. */
const written = (without: readonly string[] = []) =>
  ["X-Forwarded-For", "X-Real-IP", ...CLIENT_ADDRESS_HEADERS, ...UNDERSCORED_ADDRESS_HEADERS]
    .filter((name) => !without.includes(name))
    .map((name) => `${name}: ${name === "Forwarded" ? `for=${WRITTEN}` : WRITTEN}`);

/**
 * The app: the headers it got, as they came, for a request and for a WebSocket, which it answers as
 * an ordinary request at the health path.
 */
const APP = [
  'import { createServer } from "node:http";',
  "const got = (req) => JSON.stringify({ headers: [...req.rawHeaders, 'X-Asked', req.method + ' ' + req.url] });",
  "const server = createServer((req, res) => res.end(got(req)));",
  'server.on("upgrade", (req, socket) => {',
  '  if (req.url === "/api/health") return socket.end("HTTP/1.1 200 OK\\r\\nContent-Length: " + got(req).length + "\\r\\n\\r\\n" + got(req));',
  '  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n" + got(req));',
  "});",
  "server.listen(Number(process.env.PORT ?? 3000));",
].join("\n");

/**
 * One request, written as it is; prints the answer up to the app's JSON, or all of it. With `next`,
 * a second one on the same connection, after the first's answer or `together` with it: prints
 * everything until the connection closes, or 5 seconds of silence.
 */
const CLIENT = [
  'import { connect } from "node:tls";',
  'import { connect as plain } from "node:net";',
  'import { readFileSync } from "node:fs";',
  "const { edge, port, plaintext, path, lines, next, together } = JSON.parse(process.argv[2]);",
  `const ask = (path, lines) => ["GET " + path + " HTTP/1.1", "Host: ${HOST}", ...lines, "", ""].join("\\r\\n");`,
  'const pem = (name) => readFileSync("/client/client." + name);',
  "const open = () => plaintext ? plain(port, edge) : connect({ host: edge, port,",
  `  servername: "${HOST}", rejectUnauthorized: false, cert: pem("pem"), key: pem("key") });`,
  "let tries = 0;",
  "const go = () => {",
  '  let text = "";',
  "  let done = false;",
  "  let asked = together === true;",
  "  const socket = open();",
  "  const end = () => { if (done) return; done = true; socket.destroy();",
  "    if (/^HTTP\\/1\\.1 (101|200|308|400|401|403)/.test(text)) { console.log(text); process.exit(0); }",
  "    if (++tries > 40) { console.log(text); process.exit(1); }",
  "    setTimeout(go, 500); };",
  '  socket.on(plaintext ? "connect" : "secureConnect", () => socket.write(ask(path, lines) + (asked ? ask(next.path, next.lines) : "")));',
  '  socket.on("data", (data) => { text += data;',
  '    if (!/\\{"headers".*\\]\\}/s.test(text)) return;',
  "    if (next === undefined) end();",
  "    else if (!asked) { asked = true; socket.write(ask(next.path, next.lines)); } });",
  '  socket.on("error", end); socket.on("close", end); socket.setTimeout(5000, end);',
  "};",
  "go();",
].join("\n");

const HTTP = ["Connection: close"];
const WEBSOCKET = [
  "Connection: Upgrade",
  "Upgrade: websocket",
  "Sec-WebSocket-Version: 13",
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
];

describe.skipIf(reason !== undefined)("the client's address (OPSCREW_DOCKER_TESTS=1)", () => {
  // Short: clients look containers up by name, and a DNS label ends at 63 characters.
  const id = `opscrew-test-ca-${process.pid}-${Date.now()}`;
  const names = new Set<string>();
  let work = "";
  let origin = { certificate: "", key: "" };

  /**
   * One `docker` command. A container run can find its fixed address still taken for a moment
   * after the container that had it is gone, so it waits and tries again, and says who is on the
   * network if the address stays taken.
   */
  const command = (args: string[]) => {
    for (let tries = 1; ; tries++) {
      const run = spawnSync("docker", args, { encoding: "utf8", timeout: 240_000 });
      if (!`${run.stderr}`.includes("Address already in use")) return run;
      const on = spawnSync(
        "docker",
        ["ps", "-a", "--filter", `network=${id}`, "--format", "{{.Names}} {{.Image}} {{.Status}}"],
        { encoding: "utf8" },
      ).stdout;
      const asked = args[args.findIndex((arg) => arg === "--ip" || arg === "--ip6") + 1];
      appendFileSync(process.env.ADDRESS_LOG ?? "address.log", `${tries} ${asked}\n${on}\n`);
      if (tries === 20) return { ...run, stderr: `${run.stderr}\nOn ${id}:\n${on}` };
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  };
  const docker = (args: string[]) => {
    const run = command(args);
    const said = `${run.stdout}${run.stderr}`;
    expect(run.status, `docker ${args.slice(0, 5).join(" ")}\n${said}`).toBe(0);
    return run.stdout;
  };
  /**
   * The output of one client, whatever answer it got: it exits 1 after one it doesn't wait for.
   * Docker failing to run it fails the test, so that never looks like a wrong answer.
   */
  const client = (args: string[]) => {
    const run = command(args);
    expect([0, 1], `docker ${args.slice(0, 5).join(" ")}\n${run.stderr}`).toContain(run.status);
    return run.stdout;
  };
  const start = (name: string, args: string[]) => {
    expect(`${id}-${name}`.length, `${name} can't be looked up by name`).toBeLessThanOrEqual(63);
    names.add(`${id}-${name}`);
    docker(["run", "-d", "--name", `${id}-${name}`, "--network", id, ...args]);
  };
  const write = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), content);
    }
  };
  const mount = (from: string, to: string) => ["-v", `${join(work, from)}:${to}:ro`];

  /** Docker's arguments for one request to `to` from a client with the `network` options. */
  const request = (
    network: readonly string[],
    to: { edge: string; port: number; plaintext: boolean },
    lines: readonly string[],
    path = "/",
    more: { next?: { path: string; lines: readonly string[] }; together?: boolean } = {},
  ) => [
    ...["run", "--rm", ...network, ...mount("client", "/client")],
    ...[IMAGES.nodeAlpine.ref, "node", "/client/client.mjs"],
    JSON.stringify({ ...to, path, lines, ...more }),
  ];
  /** Sends one request from `ip`: the client's output. */
  const sendText = (
    edge: string,
    port: number,
    ip: string,
    lines: readonly string[],
    path = "/",
  ) => {
    const to = { edge: `${id}-${edge}`, port, plaintext: port === 80 || port === 8080 };
    return docker(request(["--network", id, "--ip", ip], to, lines, path));
  };
  /** The same: the answer's status, and the headers the app got. */
  const send = (...request: Parameters<typeof sendText>) => read(sendText(...request));
  /** `X-Forwarded-For` before the edge's own address, which kamal-proxy added at its end. */
  const beforeTheEdge = (value: string) => {
    const [, rest, last = ""] = /^(.*), ([^, ]+)$/.exec(value) ?? [];
    return rest !== undefined && last.startsWith(`${NET}.`) && ![DIRECT, CLOUDFLARE].includes(last)
      ? rest
      : `${value} (without the edge's own address at its end)`;
  };
  /** The answer's status and the headers the app got, from the client's output. */
  const read = (text: string) => {
    const status = Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1]);
    const json = /\{"headers".*\]\}/s.exec(text)?.[0];
    const raw = json === undefined ? [] : (JSON.parse(json) as { headers: string[] }).headers;
    const headers = raw.flatMap((name, i) =>
      i % 2 === 0 ? [[name.toLowerCase(), raw[i + 1] ?? ""] as const] : [],
    );
    const all = (name: string) =>
      headers.filter(([key]) => key === name.toLowerCase()).map(([, value]) => value);
    return {
      status,
      forwardedFor: all("X-Forwarded-For").map(beforeTheEdge),
      realIp: all("X-Real-IP"),
      /** The other headers of the kind the app got. */
      others: [...CLIENT_ADDRESS_HEADERS, ...UNDERSCORED_ADDRESS_HEADERS].flatMap((name) =>
        all(name).map((value) => `${name}: ${value}`),
      ),
    };
  };
  /** The hostname and the scheme the app got, as `<header>: <value>`, from the client's output. */
  const forwarded = (text: string) =>
    [...text.matchAll(/"X[-_]Forwarded[-_](Host|Proto|Scheme|Ssl|Port)","([^"]*)"/gi)]
      .map(([, name, value]) => `${name}: ${value}`)
      .sort();
  /** The site's own, over HTTPS. */
  const OWN = [`Host: ${HOST}`, "Proto: https"];
  /** What a client writes about them. */
  const OTHER = [
    ["Host", "other.example"],
    ["Proto", "http"],
    ["Scheme", "http"],
    ["Ssl", "off"],
    ["Port", "8081"],
  ].flatMap(([name, value]) => [`X-Forwarded-${name}: ${value}`, `X_Forwarded_${name}: ${value}`]);
  /** The app got `address`, and nothing else about it but `others`. */
  const only = (address: string, others: string[] = []) => ({
    forwardedFor: [address],
    realIp: [address],
    others,
  });

  /** Starts `plan`'s edge from its rendered files as the container `<id>-<name>`. */
  const startEdge = (
    name: string,
    plan: DeployPlan,
    ctx: RuntimeContext,
    ownSites?: Record<string, string>,
  ) => {
    const proxy = (plan.target as { edge: EdgeProxy }).edge;
    const configs = parse(renderEdgeCompose(plan, ctx.cloudflareRanges).content).configs as Record<
      string,
      { content: string }
    >;
    const sites = renderEdgeSite(plan, ctx).filter((file) => !file.path.includes(".http."));
    write({
      ...Object.fromEntries(
        Object.entries(configs).map(([key, { content }]) => [
          `${name}/etc/${key}`,
          content.replaceAll("$$", "$"),
        ]),
      ),
      ...Object.fromEntries(
        sites.map((file) => [`${name}/sites/${file.path.split("/").at(-1)}`, file.content]),
      ),
      ...Object.fromEntries(
        Object.entries(ownSites ?? {}).map(([file, text]) => [`${name}/sites/${file}`, text]),
      ),
      ...Object.fromEntries(
        ["shop", ".dns01-shop", ".self-shop"].flatMap((folder) => [
          [`${name}/tls/${folder}/origin.pem`, origin.certificate],
          [`${name}/tls/${folder}/origin.key`, origin.key],
        ]),
      ),
      [`${name}/tls/shop/pull.pem`]: clientCertificate,
      [`${name}/tls/shop/${proxy === "caddy" ? "origin-token.caddy" : "origin-token.conf"}`]:
        originTokenSnippet(proxy, "X-OpsCrew-Origin-Token", [TOKEN]),
      [`${name}/tls/shop/${BASIC_AUTH_FILE.openlitespeed}`]: formatHtpasswdLine(
        "preview",
        hashBasicAuthPassword(PASSWORD),
      ),
      [`${name}/letsencrypt/live/shop/fullchain.pem`]: origin.certificate,
      [`${name}/letsencrypt/live/shop/privkey.pem`]: origin.key,
    });
    const letsencrypt = mount(`${name}/letsencrypt`, "/etc/letsencrypt");
    if (proxy === "caddy") {
      start(name, [
        ...mount(`${name}/etc/caddyfile`, "/etc/caddy/Caddyfile"),
        ...mount(`${name}/sites`, "/etc/caddy/sites"),
        ...mount(`${name}/tls`, "/etc/caddy/tls"),
        IMAGES.caddy.ref,
      ]);
    } else if (proxy === "nginx") {
      start(name, [
        ...["--user", "1000:1000", "--init", ...letsencrypt],
        ...mount(`${name}/etc/nginx-conf`, "/etc/nginx/nginx.conf"),
        ...mount(`${name}/sites`, "/etc/nginx/sites"),
        ...mount(`${name}/tls`, "/etc/nginx/tls"),
        ...["--entrypoint", "sh", IMAGES.nginx.ref, "-c", nginxLoop(true)],
      ]);
    } else {
      // One for all of them: its configuration is the same on every OpenLiteSpeed edge.
      if (!names.has(`${id}-relay`)) {
        start("relay", [
          ...["--network-alias", RELAY_SERVICE, "--cap-drop", "ALL"],
          ...mount(`${name}/etc/${RELAY_SERVICE}`, "/etc/nginx/nginx.conf"),
          ...["--entrypoint", "nginx", IMAGES.nginx.ref, "-g", "daemon off;"],
        ]);
      }
      start(name, [
        ...["--init", "--cap-drop", "ALL", ...letsencrypt],
        ...OPENLITESPEED_CAPABILITIES.flatMap((capability) => ["--cap-add", capability]),
        ...mount(`${name}/etc/openlitespeed-conf`, OPENLITESPEED_INPUT.conf),
        ...mount(`${name}/etc/openlitespeed-catchall`, OPENLITESPEED_INPUT.catchAll),
        ...mount(`${name}/etc/openlitespeed-error`, OPENLITESPEED_INPUT.errorPage),
        ...mount(`${name}/etc/openlitespeed-check`, OPENLITESPEED_INPUT.check),
        ...mount(`${name}/etc/openlitespeed-reload`, OPENLITESPEED_INPUT.reload),
        ...mount(`${name}/sites`, OPENLITESPEED_INPUT.sites),
        ...mount(`${name}/tls`, OPENLITESPEED_INPUT.tls),
        ...["--entrypoint", "sh", IMAGES.openlitespeed.ref, "-c", openlitespeedLoop(true)],
      ]);
    }
  };

  const plan = (edge: EdgeProxy): DeployPlan => {
    const base = testPlan({ domain: HOST });
    return DeployPlanSchema.parse({ ...base, target: { ...base.target, edge } });
  };
  /** Behind Cloudflare's proxy, on a server that accepts visitors from everywhere. */
  const openToAll = (edge: EdgeProxy): DeployPlan => {
    const base = plan(edge);
    const security = { ...base.security, httpAllowedFrom: "any" };
    return DeployPlanSchema.parse({ ...base, security });
  };
  const behind = (edge: EdgeProxy, provider: "bunny" | "gcore"): DeployPlan =>
    DeployPlanSchema.parse({
      ...plan(edge),
      dns: { provider, domain: HOST, proxied: true, www: false },
      security: { ...plan(edge).security, httpAllowedFrom: "edge" },
    });
  const direct = (edge: EdgeProxy): DeployPlan => {
    const base = plan(edge);
    return DeployPlanSchema.parse({
      ...base,
      dns: { ...base.dns, proxied: false },
      security: { ...base.security, httpAllowedFrom: "any" },
    });
  };
  const ctx = testContext({ cloudflareRanges: [`${NET}.128/25`, `${NET6}8000/113`] });
  const withCertificate: RuntimeContext = { ...ctx, originTls: { hostnames: [HOST] } };
  let clientCertificate = "";

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-client-address-"));
    const key = generateP256().privateKey;
    origin = {
      key,
      certificate: selfSignedClientCertificate({ key, commonName: HOST, days: 1 }),
    };
    const clientKey = generateP256().privateKey;
    clientCertificate = selfSignedClientCertificate({
      key: clientKey,
      commonName: "opscrew-shop",
      days: 1,
      keyCertSign: true,
    });
    write({
      "client/client.pem": clientCertificate,
      "client/client.key": clientKey,
      "client/client.mjs": CLIENT,
      "app/app.mjs": APP,
    });
    names.add(id);
    // The edges get addresses outside the clients' and Cloudflare's.
    docker([...["network", "create", "--subnet", `${NET}.0/24`, "--ip-range", `${NET}.64/26`], id]);
    // As the deploy creates the edge's network.
    docker(["network", "create", `${id}-tunnel`]);
    docker(["network", "create", "--ipv6", "--subnet", `${NET6}/112`, `${id}-v6`]);
    start("app", [
      ...["--network-alias", "app", ...mount("app", "/app")],
      ...[IMAGES.nodeAlpine.ref, "node", "/app/app.mjs"],
    ]);
    start("kamal", [
      ...["--network-alias", appProxyAlias("shop"), "--network-alias", "second-copy"],
      IMAGES.kamalProxy.ref,
    ]);
    let deployed = 1;
    for (let i = 0; deployed !== 0 && i < 20; i++) {
      deployed =
        spawnSync("docker", [
          ...["exec", `${id}-kamal`, "kamal-proxy", "deploy", "shop"],
          ...["--target", "app:3000", "--host", HOST, "--health-check-path", "/"],
          "--forward-headers",
        ]).status ?? 1;
    }
    expect(deployed).toBe(0);
  }, TIMEOUT);

  afterAll(() => {
    for (const name of names) if (name !== id) spawnSync("docker", ["rm", "-f", "-v", name]);
    spawnSync("docker", ["network", "rm", id, `${id}-tunnel`, `${id}-v6`, `${id}-host`]);
    if (work) rmSync(work, { recursive: true, force: true });
  }, 120_000);

  it.each([
    ["caddy", 443],
    ["nginx", 8443],
  ] as const)(
    "on %s is the one it worked out, for a visitor, Cloudflare and a WebSocket",
    (edge, port) => {
      startEdge(edge, openToAll(edge), withCertificate);
      const fromCloudflare = [`CF-Connecting-IP: ${VISITOR}`, ...written(["CF-Connecting-IP"])];
      for (const kind of [HTTP, WEBSOCKET]) {
        const status = kind === HTTP ? 200 : 101;
        expect(send(edge, port, DIRECT, [...kind, ...written()])).toEqual({
          status,
          ...only(DIRECT),
        });
        expect(send(edge, port, CLOUDFLARE, [...kind, ...fromCloudflare])).toEqual({
          status,
          ...only(VISITOR, [`CF-Connecting-IP: ${VISITOR}`]),
        });
      }
      for (const kind of [HTTP, WEBSOCKET]) {
        for (const ip of [DIRECT, CLOUDFLARE]) {
          expect(forwarded(sendText(edge, port, ip, [...kind, ...OTHER])), ip).toEqual(OWN);
        }
      }
      // A header named in `Connection` is dropped on the way; the address still arrives.
      expect(
        send(edge, port, DIRECT, ["Connection: close, X-Real-IP, X-Forwarded-For", ...written()]),
      ).toEqual({ status: 200, ...only(DIRECT) });
      // Where only Cloudflare reaches the server its header stays, also from another address: over
      // IPv6 that can be Docker's.
      startEdge(`${edge}-only`, plan(edge), withCertificate);
      const named = `CF-Connecting-IP: ${VISITOR}`;
      expect(send(`${edge}-only`, port, CLOUDFLARE, [...HTTP, ...fromCloudflare])).toEqual({
        status: 200,
        ...only(VISITOR, [named]),
      });
      expect(send(`${edge}-only`, port, DIRECT, [...HTTP, ...fromCloudflare])).toEqual({
        status: 200,
        ...only(DIRECT, [named]),
      });
    },
    TIMEOUT,
  );

  it.each([
    ["caddy", 443],
    ["nginx", 8443],
  ] as const)(
    "on %s without an edge provider is the connection's, also from Cloudflare's addresses",
    (edge, port) => {
      // The edge trusts Cloudflare for its other apps, whose sites are behind it, and a Cloudflare
      // Worker reaches this one from the same addresses with the headers its author wrote.
      startEdge(`${edge}-direct`, direct(edge), withCertificate);
      for (const ip of [DIRECT, CLOUDFLARE]) {
        for (const kind of [HTTP, WEBSOCKET]) {
          expect(send(`${edge}-direct`, port, ip, [...kind, ...written()]), ip).toEqual({
            status: kind === HTTP ? 200 : 101,
            ...only(ip),
          });
        }
      }
    },
    TIMEOUT,
  );

  it.each([
    ["caddy", 443],
    ["nginx", 8443],
  ] as const)(
    "on %s is the one Bunny.net or Gcore names after the token check",
    (edge, port) => {
      const token = `X-OpsCrew-Origin-Token: ${TOKEN}`;
      startEdge(`${edge}-bunny`, behind(edge, "bunny"), ctx);
      const bunny = [`X-Real-IP: ${VISITOR}`, ...written(["X-Real-IP"])];
      expect(send(`${edge}-bunny`, port, DIRECT, [...HTTP, token, ...bunny])).toEqual({
        status: 200,
        ...only(VISITOR),
      });
      expect(send(`${edge}-bunny`, port, DIRECT, [...HTTP, ...bunny]).status).toBe(403);
      startEdge(`${edge}-gcore`, behind(edge, "gcore"), ctx);
      const gcore = [`X-Forwarded-For: ${WRITTEN}, ${VISITOR}`, ...written(["X-Forwarded-For"])];
      expect(send(`${edge}-gcore`, port, DIRECT, [...HTTP, token, ...gcore])).toEqual({
        status: 200,
        ...only(VISITOR),
        forwardedFor: [`${WRITTEN}, ${VISITOR}`],
      });
    },
    TIMEOUT,
  );

  it.each([
    ["caddy", 80],
    ["nginx", 8080],
  ] as const)(
    "on %s behind a tunnel is the one its connector names",
    (edge, port) => {
      const base = testPlan({ provider: "own", access: "tunnel", domain: HOST });
      const name = `${edge}-tunnel`;
      const container = `${id}-${name}`;
      startEdge(
        name,
        DeployPlanSchema.parse({ ...base, target: { ...base.target, edge } }),
        testContext({ cloudflareRanges: [`${NET}.128/25`] }),
      );
      docker(["network", "connect", `${id}-tunnel`, container]);
      const inspected = (of: string, format: string) =>
        docker(["inspect", "--format", format, of]).trim();
      const gateway = inspected(`${id}-tunnel`, "{{(index .IPAM.Config 0).Gateway}}");
      expect(TUNNEL_CONNECTOR_ADDRESSES).toContain(gateway);
      const address = inspected(
        container,
        `{{(index .NetworkSettings.Networks "${id}-tunnel").IPAddress}}`,
      );
      const to = { edge: address, port, plaintext: true };
      const connector = (lines: readonly string[]) =>
        docker(request(["--network", "host"], to, lines));
      const rest = [...written(["CF-Connecting-IP"]), ...OTHER];
      for (const visitor of [VISITOR, "2001:db8::7"]) {
        const named = `CF-Connecting-IP: ${visitor}`;
        for (const kind of [HTTP, WEBSOCKET]) {
          const text = connector([...kind, named, ...rest]);
          expect(read(text)).toEqual({
            status: kind === HTTP ? 200 : 101,
            ...only(visitor, [named]),
          });
          expect(forwarded(text)).toEqual(OWN);
        }
      }
      // Without an address in the header it stays the connector's.
      expect(read(connector([...HTTP, ...rest]))).toEqual({ status: 200, ...only(gateway) });
      const wrong = "CF-Connecting-IP: not-an-address";
      expect(read(connector([...HTTP, wrong, ...rest]))).toEqual({
        status: 200,
        ...only(gateway, [wrong]),
      });
      // Another container on the edge's network, also one at an address of Cloudflare's.
      for (const ip of [DIRECT, CLOUDFLARE]) {
        for (const kind of [HTTP, WEBSOCKET]) {
          expect(send(name, port, ip, [...kind, ...written()])).toEqual({
            status: kind === HTTP ? 200 : 101,
            ...only(ip),
          });
        }
      }
    },
    TIMEOUT,
  );

  it(
    "on Caddy in a stack behind a tunnel is the one its connector names",
    () => {
      const lines = caddyfile({
        mode: "tunnel",
        hosts: [HOST],
        upstream: `${appProxyAlias("shop")}:80`,
      });
      write({ "stack/Caddyfile": lines.join("\n") });
      start("stack", [...mount("stack/Caddyfile", "/etc/caddy/Caddyfile"), IMAGES.caddy.ref]);
      const named = `CF-Connecting-IP: ${VISITOR}`;
      const rest = written(["CF-Connecting-IP"]);
      expect(forwarded(sendText("stack", 80, DIRECT, [...HTTP, ...OTHER]))).toEqual(OWN);
      expect(send("stack", 80, DIRECT, [...HTTP, named, ...rest])).toEqual({
        status: 200,
        ...only(VISITOR, [named]),
      });
      expect(send("stack", 80, DIRECT, [...HTTP, ...rest])).toEqual({
        status: 200,
        ...only(DIRECT),
      });
    },
    TIMEOUT,
  );

  it(
    "at the loopback port is seen from the network's gateway",
    () => {
      // How the connector really comes in; shown, since Docker Desktop publishes ports its own way.
      const name = "loopback";
      write({
        "loopback/Caddyfile": ":80 {\n\trespond peer={remote_host}.\n}\n",
      });
      names.add(`${id}-${name}`);
      docker([
        ...["run", "-d", "--name", `${id}-${name}`, "--network", `${id}-tunnel`],
        ...["-p", "127.0.0.1::80", ...mount("loopback/Caddyfile", "/etc/caddy/Caddyfile")],
        IMAGES.caddy.ref,
      ]);
      const port = Number(
        docker(["port", `${id}-${name}`, "80/tcp"])
          .trim()
          .split(":")
          .at(-1),
      );
      const to = { edge: "127.0.0.1", port, plaintext: true };
      const run = spawnSync("docker", request(["--network", "host"], to, HTTP), {
        encoding: "utf8",
        timeout: 120_000,
      });
      const peer = /peer=(.*)\./.exec(run.stdout)?.[1];
      console.info(`[client-address] at the loopback port the peer is ${peer ?? "unreachable"}`);
      if (peer !== undefined) expect(TUNNEL_CONNECTOR_ADDRESSES).toContain(peer);
    },
    TIMEOUT,
  );

  it(
    "on Caddy behind the user's own proxy is the last public one",
    () => {
      const lines = caddyfile({
        mode: "proxy",
        hosts: [],
        upstream: `${appProxyAlias("shop")}:80`,
      });
      write({ "own/Caddyfile": lines.join("\n") });
      start("own", [...mount("own/Caddyfile", "/etc/caddy/Caddyfile"), IMAGES.caddy.ref]);
      const chain = `X-Forwarded-For: ${WRITTEN}, ${VISITOR}`;
      const got = send("own", 80, DIRECT, [...HTTP, chain, ...written(["X-Forwarded-For"])]);
      expect(got).toEqual({
        status: 200,
        forwardedFor: [`${WRITTEN}, ${VISITOR}, ${DIRECT}`],
        realIp: [VISITOR],
        others: [],
      });
      // A visitor in the home network: every address is private, so it is the proxy's own.
      const home = send("own", 80, DIRECT, [
        ...HTTP,
        "X-Forwarded-For: 192.168.1.20",
        `X-Real-IP: ${WRITTEN}`,
      ]);
      expect(home).toEqual({
        status: 200,
        forwardedFor: [`192.168.1.20, ${DIRECT}`],
        realIp: [DIRECT],
        others: [],
      });
      // What that proxy says about the site stays.
      const said = ["X-Forwarded-Port: 443", "X-Forwarded-Proto: https", "X-Forwarded-Ssl: on"];
      expect(forwarded(sendText("own", 80, DIRECT, [...HTTP, ...said]))).toEqual(
        expect.arrayContaining(["Port: 443", "Proto: https", "Ssl: on"]),
      );
    },
    TIMEOUT,
  );

  it(
    "on OpenLiteSpeed is in X-Forwarded-For only, whatever order the headers come in",
    () => {
      startEdge("ols", plan("openlitespeed"), ctx);
      const container = `${id}-ols`;
      docker(["network", "connect", `${id}-v6`, container]);
      const address = docker([
        ...["inspect", "--format"],
        ...[`{{(index .NetworkSettings.Networks "${id}-v6").GlobalIPv6Address}}`, container],
      ]).trim();
      /** The same over either family: IPv4 on the edge's network, IPv6 on the other. */
      const from = (ip: string, lines: readonly string[]) =>
        ip.includes(":")
          ? docker(
              request(
                ["--network", `${id}-v6`, "--ip6", ip],
                { edge: address, port: 443, plaintext: false },
                lines,
              ),
            )
          : sendText("ols", 443, ip, lines);
      const others = written(["CF-Connecting-IP", "X-Real-IP"]);
      const named = `CF-Connecting-IP: ${VISITOR}`;
      const clean = { status: 200, realIp: [], others: [] };
      expect(send("ols", 443, DIRECT, HTTP)).toEqual({ ...clean, forwardedFor: [DIRECT] });
      for (const ip of [DIRECT, CLOUDFLARE]) {
        const got = forwarded(sendText("ols", 443, ip, [...HTTP, ...OTHER]));
        expect(got, ip).toEqual(expect.arrayContaining(OWN));
        // Nothing the client wrote.
        expect(got.join("\n"), ip).not.toMatch(/other\.example|8081|: off|: http$/m);
      }
      expect(send("ols", 443, CLOUDFLARE, [...HTTP, ...others, named])).toEqual({
        ...clean,
        forwardedFor: [VISITOR],
        others: [named],
      });
      const six = "CF-Connecting-IP: 2001:db8::7";
      expect(send("ols", 443, CLOUDFLARE, [...HTTP, six])).toEqual({
        ...clean,
        forwardedFor: ["2001:db8::7"],
        others: [six],
      });
      expect(send("ols", 443, CLOUDFLARE, [...WEBSOCKET, named])).toEqual({
        status: 101,
        forwardedFor: [VISITOR],
        realIp: [],
        others: [named],
      });
      // OpenLiteSpeed takes the last of these two headers; the app gets Cloudflare's either way.
      const real = `X-Real-IP: ${WRITTEN}`;
      const chain = `X-Forwarded-For: ${WRITTEN}, ${VISITOR}`;
      for (const peer of [CLOUDFLARE, CLOUDFLARE6]) {
        for (const visitor of [VISITOR, "2001:db8::7"]) {
          const own = `CF-Connecting-IP: ${visitor}`;
          for (const kind of [HTTP, WEBSOCKET]) {
            const status = kind === HTTP ? 200 : 101;
            const asked = `${kind === HTTP ? "HTTP" : "WebSocket"} from ${visitor} through ${peer}`;
            const last = (lines: readonly string[]) => {
              const got = read(from(peer, [...kind, ...lines]));
              return { status: got.status, address: got.forwardedFor.at(-1)?.split(/, */).at(-1) };
            };
            const right = { status, address: visitor };
            expect(last([own]), asked).toEqual(right);
            expect(last([chain, own]), asked).toEqual(right);
            expect(last([real, own]), asked).toEqual(right);
            // Not an address, so OpenLiteSpeed keeps the connection's: refused, but for an empty
            // one, which a rule can't tell from none.
            expect(last([own, "X-Real-IP: not-an-address"]), asked).toEqual({ status: 403 });
            const empty = last([own, "X-Real-IP:"]);
            expect(empty.status, `${asked}: empty`).toBe(status);
            expect([visitor, peer], `${asked}: empty`).toContain(empty.address);
            for (const other of [
              [own, real],
              [own, chain, real],
              [real, own, real],
            ]) {
              // A WebSocket's headers can't be changed there.
              expect(last(other), `${asked}: ${other.join("; ")}`).toEqual(
                kind === HTTP ? right : { status: 403 },
              );
            }
            expect(last([real]), asked).toEqual({ status: 403 });
          }
        }
      }
      // A visitor who isn't behind Cloudflare chooses nothing either.
      for (const ip of [DIRECT, DIRECT6]) {
        expect(read(from(ip, [...HTTP, named])).forwardedFor, ip).toEqual([ip]);
        expect(read(from(ip, [...HTTP, real])).status, ip).toBe(403);
      }
      // The second time around the app gets the same path (but for `%2F` and `%3F`, which
      // OpenLiteSpeed decodes), query, hostname and scheme.
      const path = "/a%20b/c%2Fd%3Fe+f;g?x=1%202&y=%2F+z&z=[a]";
      const again = "/a%20b/c+d;e?x=1%202&y=%2F+z&z=[a]";
      const seen = (lines: readonly string[], kind = HTTP, asked = path) => {
        const got = sendText("ols", 443, CLOUDFLARE, [...kind, ...lines], asked);
        return { asked: /"X-Asked","([^"]*)"/.exec(got)?.[1], forwarded: forwarded(got) };
      };
      expect(seen([named, real], HTTP, again)).toEqual(seen([named], HTTP, again));
      expect(seen([named], HTTP, again).asked).toBe(`GET ${again}`);
      expect(seen([named]).asked).toBe(`GET ${path}`);
      expect(seen([named], WEBSOCKET).asked).toBe(`GET ${path}`);
      // Encoded once more on the way, and decoded once: nothing further.
      for (const asked of ["/p%2523?r=%2523&s=%2F+%20", "//a//b?"]) {
        expect(seen([named], WEBSOCKET, asked).asked, asked).toBe(`GET ${asked}`);
      }
      // Never a second request line or header: refused, or sent as it came.
      for (const broken of ["/p%0d%0aX-Added:%201", "/q?m=%0d%0aX-Added:%201"]) {
        const got = seen([named], WEBSOCKET, broken).asked;
        expect([undefined, `GET ${broken}`], broken).toContain(got);
        const answered = sendText("ols", 443, CLOUDFLARE, [...WEBSOCKET, named], broken);
        expect(answered, broken).not.toContain('"X-Added"');
      }
      // Nobody else gets to the listener it uses.
      for (const ip of [DIRECT, CLOUDFLARE]) {
        const inside = sendText("ols", 443, ip, [...HTTP, named], "/.opscrew-again/");
        expect(read(inside).status, ip).toBe(403);
      }
      // A WebSocket brings nothing the visitor wrote either.
      const socket = sendText("ols", 443, CLOUDFLARE, [...WEBSOCKET, ...others, ...OTHER, named]);
      expect(read(socket)).toEqual({
        status: 101,
        forwardedFor: [VISITOR],
        realIp: [],
        others: [named],
      });
      expect(forwarded(socket)).toEqual(OWN);
      // What OpenLiteSpeed can't take out: shown, not required.
      const got = send("ols", 443, DIRECT, [...HTTP, named]);
      console.info(
        `[client-address] OpenLiteSpeed, from anyone, Cloudflare's header: ${JSON.stringify(got)}`,
      );
      expect(got.status).toBe(200);
    },
    2 * TIMEOUT, // Five minutes on a busy computer: each request is a container of its own.
  );

  it(
    "on OpenLiteSpeed is worked out for every request: a WebSocket the app refused leaves no open tunnel",
    () => {
      const base = plan("openlitespeed");
      const security = { ...base.security, basicAuth: { username: "preview" } };
      startEdge("ols-refused", DeployPlanSchema.parse({ ...base, security }), ctx);
      const to = { edge: `${id}-ols-refused`, port: 443, plaintext: false };
      const next = { path: "/admin", lines: written() };
      for (const ip of [DIRECT, CLOUDFLARE]) {
        const named = ip === CLOUDFLARE ? [`CF-Connecting-IP: ${VISITOR}`] : [];
        for (const together of [false, true]) {
          const text = docker(
            request(["--network", id, "--ip", ip], to, [...WEBSOCKET, ...named], "/api/health", {
              next,
              together,
            }),
          );
          const about = `from ${ip}${together ? ", both at once" : ""}\n${text}`;
          expect(read(text), about).toMatchObject({
            status: 200,
            forwardedFor: [ip === CLOUDFLARE ? VISITOR : ip],
          });
          expect(text.match(/HTTP\/1\.1 \d+/g), about).toHaveLength(1);
          expect(text, about).not.toContain("/admin");
        }
      }
      // Basic Auth holds for a WebSocket too: only the health path is open.
      const login = `Authorization: Basic ${Buffer.from(`preview:${PASSWORD}`).toString("base64")}`;
      expect(send("ols-refused", 443, DIRECT, WEBSOCKET, "/admin").status).toBe(401);
      expect(send("ols-refused", 443, DIRECT, [...WEBSOCKET, login], "/admin").status).toBe(101);
    },
    TIMEOUT,
  );

  it(
    "on OpenLiteSpeed behind a tunnel is the one its connector names",
    () => {
      const base = testPlan({ provider: "own", access: "tunnel", domain: HOST });
      startEdge(
        "ols-tunnel",
        DeployPlanSchema.parse({ ...base, target: { ...base.target, edge: "openlitespeed" } }),
        testContext({ cloudflareRanges: [`${NET}.128/25`] }),
      );
      const container = `${id}-ols-tunnel`;
      docker(["network", "connect", `${id}-tunnel`, container]);
      const address = docker([
        ...["inspect", "--format"],
        ...[`{{(index .NetworkSettings.Networks "${id}-tunnel").IPAddress}}`, container],
      ]).trim();
      const to = { edge: address, port: 80, plaintext: true };
      const connector = (lines: readonly string[]) => {
        const got = read(docker(request(["--network", "host"], to, lines)));
        return { status: got.status, address: got.forwardedFor.at(-1)?.split(/, */).at(-1) };
      };
      const real = `X-Real-IP: ${WRITTEN}`;
      for (const visitor of [VISITOR, "2001:db8::7"]) {
        const own = `CF-Connecting-IP: ${visitor}`;
        for (const kind of [HTTP, WEBSOCKET]) {
          const right = { status: kind === HTTP ? 200 : 101, address: visitor };
          expect(connector([...kind, own])).toEqual(right);
          expect(connector([...kind, real, own])).toEqual(right);
          expect(connector([...kind, own, real])).toEqual(kind === HTTP ? right : { status: 403 });
          expect(connector([...kind, own, "X-Real-IP: not-an-address"])).toEqual({ status: 403 });
        }
      }
      // Another container on the edge's network.
      const named = `CF-Connecting-IP: ${VISITOR}`;
      expect(send("ols-tunnel", 80, DIRECT, [...HTTP, named]).forwardedFor).toEqual([DIRECT]);
    },
    TIMEOUT,
  );

  it(
    "on OpenLiteSpeed is the one Bunny.net or Gcore names after the token check",
    () => {
      const token = `X-OpsCrew-Origin-Token: ${TOKEN}`;
      startEdge("ols-bunny", behind("openlitespeed", "bunny"), ctx);
      const real = `X-Real-IP: ${VISITOR}`;
      const rest = written(["X-Real-IP"]);
      for (const lines of [
        [real, ...rest],
        [...rest, real],
      ]) {
        expect(send("ols-bunny", 443, DIRECT, [...HTTP, token, ...lines])).toEqual({
          status: 200,
          forwardedFor: [DIRECT],
          realIp: [VISITOR],
          others: [],
        });
        for (const kind of [HTTP, WEBSOCKET]) {
          expect(send("ols-bunny", 443, DIRECT, [...kind, ...lines]).status).toBe(403);
        }
        const socket = sendText("ols-bunny", 443, DIRECT, [...WEBSOCKET, token, ...lines]);
        expect(read(socket)).toEqual({
          status: 101,
          forwardedFor: [DIRECT],
          realIp: [VISITOR],
          others: [],
        });
        expect(socket).not.toContain(TOKEN);
      }
      startEdge("ols-gcore", behind("openlitespeed", "gcore"), ctx);
      const others = written(["X-Forwarded-For"]);
      for (const visitor of [VISITOR, "2001:db8::7"]) {
        const chain = `X-Forwarded-For: ${WRITTEN}, ${visitor}`;
        for (const lines of [
          [chain, ...others],
          [...others, chain],
        ]) {
          const got = send("ols-gcore", 443, DIRECT, [...HTTP, token, ...lines]);
          // OpenLiteSpeed may write the client's list twice; the end is what counts.
          const end = got.forwardedFor.at(-1)?.split(/, */).slice(-2);
          expect({ ...got, forwardedFor: end }).toEqual({
            status: 200,
            forwardedFor: [visitor, DIRECT],
            realIp: [],
            others: [],
          });
        }
      }
      const long = `X-Forwarded-For: ${`${WRITTEN}, `.repeat(12)}${VISITOR}`;
      expect(send("ols-gcore", 443, DIRECT, [...HTTP, token, long]).status).toBe(403);
    },
    TIMEOUT,
  );

  it(
    "on OpenLiteSpeed is what the access control in the user's contexts sees, also for a WebSocket",
    () => {
      const context = (path: string, lines: readonly string[]) => [
        `context ${path} {`,
        "  type                    proxy",
        `  handler                 ${appProxyAlias("shop")}`,
        ...lines,
        "}",
      ];
      const rewrite = (rule: string) => [
        ...["  rewrite {", "    enable                1", "    rules                 <<<END_rules"],
        ...[rule, "    END_rules", "  }"],
      ];
      startEdge(
        "ols-contexts",
        openToAll("openlitespeed"),
        { ...ctx, additions: true },
        {
          "shop.additions": [
            ...context("/closed/", [
              "  accessControl {",
              "    allow                 ALL",
              `    deny                  ${DIRECT}`,
              "  }",
            ]),
            ...context("/refuse/", rewrite("RewriteRule ^ - [F]")),
            ...context("/api/", rewrite("RewriteRule ^(.*)$ /$1")),
            "",
          ].join("\n"),
        },
      );
      const from = (ip: string, visitor: string, kind: readonly string[], path: string) =>
        sendText("ols-contexts", 443, ip, [...kind, `CF-Connecting-IP: ${visitor}`], path);
      for (const kind of [HTTP, WEBSOCKET]) {
        const served = kind === HTTP ? 200 : 101;
        const status = (ip: string, visitor: string, path: string) =>
          read(from(ip, visitor, kind, path)).status;
        expect(status(CLOUDFLARE, VISITOR, "/closed/a")).toBe(served);
        expect(status(CLOUDFLARE, DIRECT, "/closed/a")).toBe(403);
        expect(status(DIRECT, WRITTEN, "/closed/a")).toBe(403);
        // OpenLiteSpeed never runs the rewrite rules of a context that sends requests on to an app,
        // as the guide says. So none of them leads to the path only its own listener takes.
        expect(status(DIRECT, WRITTEN, "/refuse/a")).toBe(served);
        const again = from(DIRECT, WRITTEN, kind, "/api/.opscrew-again/x");
        expect(read(again)).toMatchObject({ status: served, forwardedFor: [DIRECT] });
        expect(/"X-Asked","([^"]*)"/.exec(again)?.[1]).toBe("GET /api/.opscrew-again/x");
      }
    },
    TIMEOUT,
  );

  it(
    "on OpenLiteSpeed without an edge provider is in X-Forwarded-For only, also in the user's own contexts",
    () => {
      startEdge(
        "ols-direct",
        direct("openlitespeed"),
        { ...ctx, additions: true },
        {
          "shop.additions": [
            "context /api/ {",
            "  type                    proxy",
            `  handler                 ${appProxyAlias("shop")}`,
            "  extraHeaders            <<<END_extraHeaders",
            "Header set Cache-Control no-store",
            "  END_extraHeaders",
            "}",
            "context /plain/ {",
            "  type                    proxy",
            `  handler                 ${appProxyAlias("shop")}`,
            "}",
            "",
          ].join("\n"),
        },
      );
      const got = (address: string) => ({
        status: 200,
        forwardedFor: [address],
        realIp: [],
        others: [],
      });
      for (const path of ["/", "/api/a", "/plain/a"]) {
        expect(send("ols-direct", 443, DIRECT, [...HTTP, ...written()], path), path).toEqual(
          got(DIRECT),
        );
        // From Cloudflare's addresses, as a Worker's requests come: these contexts would see the
        // address it wrote.
        expect(send("ols-direct", 443, CLOUDFLARE, HTTP, path), path).toEqual(got(CLOUDFLARE));
        for (const kind of [HTTP, WEBSOCKET]) {
          const refused = send("ols-direct", 443, CLOUDFLARE, [...kind, ...written()], path);
          expect(refused.status, path).toBe(403);
        }
      }
      for (const kind of [HTTP, WEBSOCKET]) {
        const health = [...kind, ...written()];
        expect(send("ols-direct", 443, CLOUDFLARE, health, "/api/health")).toEqual(got(CLOUDFLARE));
      }
    },
    TIMEOUT,
  );

  it(
    "on OpenLiteSpeed without an edge provider is the connection's, also from Cloudflare's addresses",
    () => {
      const base = direct("openlitespeed");
      const security = { ...base.security, basicAuth: { username: "preview" } };
      startEdge("ols-worker", DeployPlanSchema.parse({ ...base, security }), ctx);
      const container = `${id}-ols-worker`;
      docker(["network", "connect", `${id}-v6`, container]);
      const six = docker([
        ...["inspect", "--format"],
        ...[`{{(index .NetworkSettings.Networks "${id}-v6").GlobalIPv6Address}}`, container],
      ]).trim();
      const ask = (ip: string, lines: readonly string[], path = "/") =>
        ip.includes(":")
          ? docker(
              request(
                ["--network", `${id}-v6`, "--ip6", ip],
                { edge: six, port: 443, plaintext: false },
                lines,
                path,
              ),
            )
          : sendText("ols-worker", 443, ip, lines, path);
      const login = `Authorization: Basic ${Buffer.from(`preview:${PASSWORD}`).toString("base64")}`;
      const path = "/a%20b/c+d;e?x=1%202&y=%2F+z&z=[a]";
      for (const ip of [DIRECT, CLOUDFLARE, DIRECT6, CLOUDFLARE6]) {
        for (const kind of [HTTP, WEBSOCKET]) {
          const text = ask(ip, [...kind, login, ...written(), ...OTHER], path);
          expect(read(text), ip).toEqual({
            status: kind === HTTP ? 200 : 101,
            forwardedFor: [ip],
            realIp: [],
            others: [],
          });
          expect(/"X-Asked","([^"]*)"/.exec(text)?.[1], ip).toBe(`GET ${path}`);
          // The password is asked for as on every other request, but at the health path.
          expect(read(ask(ip, [...kind, ...written()])).status, ip).toBe(401);
          expect(read(ask(ip, [...kind, ...written()], "/api/health")).status, ip).toBe(200);
        }
      }
      // Nobody asks for the relay's context themselves, however they write its path.
      const inside = `opscrew-relay/https/-/${appProxyAlias("shop")}:80/${VISITOR}/`;
      for (const asked of [`/.${inside}`, `//.${inside}`, `/a/../.${inside}`, `/%2E${inside}`]) {
        expect(read(ask(DIRECT, [...HTTP, login], asked)).status, asked).toBe(403);
      }
    },
    TIMEOUT,
  );

  it(
    "on OpenLiteSpeed reaches a native game's page on the host, which no neighbour gets to through the relay",
    () => {
      const port = 18_473;
      const page = `${EDGE_HOST_GATEWAY}:${port}`;
      names.add(`${id}-page`);
      docker([
        ...["run", "-d", "--name", `${id}-page`, "--network", "host", ...mount("app", "/app")],
        ...["-e", `PORT=${port}`, IMAGES.nodeAlpine.ref, "node", "/app/app.mjs"],
      ]);
      docker([
        ...["network", "create", "--subnet", EDGE_HOST_SUBNET, "--gateway", EDGE_HOST_GATEWAY],
        `${id}-host`,
      ]);
      const files = openlitespeedSite({
        app: "shop",
        mode: "direct",
        hosts: [HOST],
        beforeCertificate: false,
        upstream: { name: "shop_admin_web", address: page },
        allowedCidrs: [`${DIRECT}/32`],
      });
      const serve = (name: string) =>
        startEdge(
          name,
          direct("openlitespeed"),
          ctx,
          Object.fromEntries(
            Object.entries(files).map(([file, lines]) => [
              file,
              lines.join("\n").replaceAll(`.${EDGE_HOST_NETWORK}:`, `.${id}-host:`),
            ]),
          ),
        );
      // The first starts the relay; the page's proxy finds it on the network to the host.
      serve("ols-before");
      docker([
        ...["network", "connect", "--alias", RELAY_SERVICE, "--alias", "relay-to-host"],
        ...[`${id}-host`, `${id}-relay`],
      ]);
      serve("ols-page");
      docker(["network", "connect", `${id}-host`, `${id}-ols-page`]);
      docker(["restart", `${id}-ols-page`]);
      for (const kind of [HTTP, WEBSOCKET]) {
        const text = sendText("ols-page", 443, DIRECT, [...kind, ...written()], "/admin?a=1");
        expect(read(text).status).toBe(kind === HTTP ? 200 : 101);
        expect(text).toContain('"X-Asked","GET /admin?a=1"');
        expect(text).toContain(`"X-Forwarded-For","${DIRECT}"`);
        expect(send("ols-page", 443, CLOUDFLARE, [...kind]).status).toBe(403);
      }

      const through = (upstream: string) =>
        relayPath({ scheme: "https", upstream, client: DIRECT });
      const asked = [
        page,
        `172.030.254.001:${port}`,
        `172.30.254.1.:${port}`,
        `2887712257:${port}`,
        `0xac1efe01:${port}`,
        `[::ffff:172.30.254.1]:${port}`,
        `host.docker.internal:${port}`,
      ].map((upstream) => `${through(upstream)}/`);
      // Through the relay to itself, by each of its names; one is of its address on the network to
      // the host alone, which Docker may give for any of them.
      for (const name of [
        RELAY_SERVICE,
        `${id}-relay`,
        "relay-to-host",
        `${RELAY_SERVICE}.${id}-host`,
      ]) {
        asked.push(`${through(`${name}:8080`)}${through(page)}/`);
      }
      // Three calls: the second arrives at the relay's address on the network to the host, so the
      // third would come from there.
      for (const second of ["relay-to-host", RELAY_SERVICE, `${id}-relay`]) {
        const chain = `${through("relay-to-host:8080")}${through(`${second}:8080`)}`;
        asked.push(`${chain}${through(page)}/`);
      }
      // As any container on the edge's network can ask, each of them twice.
      const ask = [
        'const { request } = require("node:http");',
        "const one = (path) => new Promise((done) => {",
        `  const req = request({ host: "${RELAY_SERVICE}", port: 8080, path, timeout: 20000, headers: { Host: "${HOST}" } }, (res) => { res.resume(); done(res.statusCode); });`,
        '  req.on("timeout", () => { done("timeout"); req.destroy(); }); req.on("error", (e) => done(e.code)); req.end(); });',
        "(async () => { const got = []; for (const path of JSON.parse(process.argv[1])) got.push(await one(path)); console.log(JSON.stringify(got)); })();",
      ].join("\n");
      const paths = [...asked, ...asked, `${through(`${appProxyAlias("shop")}:80`)}/`];
      const got = JSON.parse(
        docker(["exec", `${id}-app`, "node", "-e", ask, JSON.stringify(paths)]),
      ) as unknown[];
      expect(Object.fromEntries(paths.map((path, i) => [path, got[i]]))).toEqual({
        ...Object.fromEntries(asked.map((path) => [path, 404])),
        // What a neighbour reaches without the relay as well.
        [paths.at(-1) as string]: 200,
      });
    },
    TIMEOUT,
  );

  it(
    "on OpenLiteSpeed with several copies ends X-Forwarded-For",
    () => {
      const copies = openlitespeedSite({
        app: "shop",
        mode: "direct",
        hosts: [HOST],
        beforeCertificate: false,
        loadBalance: { upstreams: ["second-copy:80"] },
      });
      startEdge(
        "ols-copies",
        direct("openlitespeed"),
        ctx,
        Object.fromEntries(Object.entries(copies).map(([file, text]) => [file, text.join("\n")])),
      );
      const got = send("ols-copies", 443, DIRECT, [...HTTP, ...written()]);
      // What OpenLiteSpeed can't take out: shown, not required.
      console.info(`[client-address] OpenLiteSpeed, several copies: ${JSON.stringify(got)}`);
      expect(got.status).toBe(200);
      expect(got.forwardedFor.at(-1)?.split(/, */).at(-1)).toBe(DIRECT);
    },
    TIMEOUT,
  );

  it(
    "on OpenLiteSpeed keeps a WebSocket to the page's allow list and its password",
    () => {
      const hash = hashBasicAuthPassword(randomBytes(16).toString("hex"));
      const gates = {
        "ols-listed": { allowedCidrs: [`${DIRECT}/32`, `${DIRECT6}/128`] },
        "ols-password": {
          basicAuth: {
            realm: "shop",
            file: "/usr/local/lsws/conf/sites/shop.htpasswd",
            healthPath: "/healthz",
          },
        },
      };
      for (const [name, gate] of Object.entries(gates)) {
        const files = openlitespeedSite({
          app: "shop",
          mode: "direct",
          hosts: [HOST],
          beforeCertificate: false,
          ...gate,
        });
        startEdge(name, direct("openlitespeed"), ctx, {
          ...Object.fromEntries(
            Object.entries(files).map(([file, text]) => [file, text.join("\n")]),
          ),
          // The password's file, which OpenLiteSpeed wants there before it serves.
          "shop.htpasswd": `ops:${hash}\n`,
        });
      }
      docker(["network", "connect", `${id}-v6`, `${id}-ols-listed`]);
      const address = docker([
        ...["inspect", "--format"],
        `{{(index .NetworkSettings.Networks "${id}-v6").GlobalIPv6Address}}`,
        `${id}-ols-listed`,
      ]).trim();
      const overSix = (ip: string, lines: readonly string[]) => {
        const to = { edge: address, port: 443, plaintext: false };
        const network = ["--network", `${id}-v6`, "--ip6", ip];
        return Number(/HTTP\/1\.1 (\d+)/.exec(client(request(network, to, lines)))?.[1]);
      };
      for (const kind of [HTTP, WEBSOCKET]) {
        const status = kind === HTTP ? 200 : 101;
        expect(send("ols-listed", 443, DIRECT, [...kind]).status, "listed").toBe(status);
        expect(overSix(DIRECT6, kind), "listed, over IPv6").toBe(status);
        expect(overSix(`${NET6}21`, kind), "outside the list, over IPv6").toBe(403);
      }
      // Refused requests end the client with its whole answer, whatever the status.
      const answer = (
        name: string,
        ip: string,
        lines: readonly string[],
        port = 443,
        path = "/",
      ) => {
        const to = { edge: `${id}-${name}`, port, plaintext: port === 80 };
        const got = client(request(["--network", id, "--ip", ip], to, lines, path));
        return Number(/HTTP\/1\.1 (\d+)/.exec(got)?.[1]);
      };
      for (const kind of [HTTP, WEBSOCKET]) {
        expect(answer("ols-listed", `${NET}.21`, kind), "outside the list").toBe(403);
        expect(answer("ols-password", DIRECT, kind), "without the password").toBe(401);
      }
      // Where certbot's challenges are served to everyone, a WebSocket doesn't reach the app.
      const challenge = "/.well-known/acme-challenge/a";
      expect(answer("ols-password", DIRECT, WEBSOCKET, 80, challenge)).not.toBe(101);
    },
    TIMEOUT,
  );

  it(
    "on the Swarm's OpenLiteSpeed keeps a WebSocket to the password and the redirect to HTTPS",
    () => {
      const base = direct("openlitespeed");
      const secured = DeployPlanSchema.parse({
        ...base,
        security: { ...base.security, basicAuth: { username: "ops", realm: "Restricted" } },
      });
      const edge = renderSwarmOpenLiteSpeedEdge(secured, withCertificate, {
        web: { mode: "caddy" },
        appPort: 3000,
        versionVolume: "app_version",
      });
      const password = randomBytes(16).toString("hex");
      // OpenLiteSpeed refuses a login whose hash costs more than 12, as Caddy's own do.
      const hash = hashBasicAuthPassword(password);
      const inputs = { ols_httpd: "httpd_config.conf", ols_vhconf: "app.vhconf" };
      write({
        ...Object.fromEntries(
          Object.entries({ ...inputs, ols_error: "error.html" }).map(([config, file]) => [
            `swarm/etc/${file}`,
            edge.configs.get(config) ?? "",
          ]),
        ),
        [`swarm/etc/${RELAY_SERVICE}`]: edge.configs.get(RELAY_SERVICE) ?? "",
        "swarm/version/version": "1\n",
      });
      if (!names.has(`${id}-relay`)) {
        start("relay", [
          ...["--network-alias", RELAY_SERVICE, "--cap-drop", "ALL"],
          ...mount(`swarm/etc/${RELAY_SERVICE}`, "/etc/nginx/nginx.conf"),
          ...["--entrypoint", "nginx", IMAGES.nginx.ref, "-g", "daemon off;"],
        ]);
      }
      const tls = [origin.certificate, origin.key, clientCertificate].join("\n");
      const [shell = "", flag = "", script = ""] = edge.service.entrypoint as string[];
      start("swarm", [
        ...["--init", "--cap-drop", "ALL"],
        ...OPENLITESPEED_CAPABILITIES.flatMap((capability) => ["--cap-add", capability]),
        ...["--tmpfs", SWARM_EDGE_TLS_DIR, "--tmpfs", SWARM_EDGE_AUTH_DIR],
        ...["-e", `OPSCREW_ORIGIN_TLS=${Buffer.from(tls).toString("base64")}`],
        ...["-e", `OPSCREW_BASIC_AUTH=ops:${hash}`],
        ...mount("swarm/etc", "/etc/opscrew"),
        ...mount("swarm/version", SWARM_EDGE_VERSION_DIR),
        ...["--entrypoint", shell, IMAGES.openlitespeed.ref, flag, script.replaceAll("$$", "$")],
      ]);
      const login = `Authorization: Basic ${Buffer.from(`ops:${password}`).toString("base64")}`;
      // The app gets the login itself, and none of what the client wrote about its address.
      for (const kind of [HTTP, WEBSOCKET]) {
        const text = sendText("swarm", 443, DIRECT, [...kind, login]);
        expect(read(text).status, kind.join()).toBe(kind === HTTP ? 200 : 101);
        // The app is right behind the edge: no proxy adds the edge's own address.
        expect(/"X-Forwarded-For","([^"]*)"/i.exec(text)?.[1]?.split(/, */).at(-1)).toBe(DIRECT);
      }
      for (const kind of [HTTP, WEBSOCKET]) {
        const clean = send("swarm", 443, DIRECT, [...kind, login, ...written()]);
        expect(clean.status, kind.join()).toBe(kind === HTTP ? 200 : 101);
        expect(clean.realIp, kind.join()).toEqual([]);
        expect(clean.others.filter((line) => !line.startsWith("CF-Connecting-IP:"))).toEqual([]);
      }
      // An Upgrade the app answered as an ordinary request leaves no connection to it.
      const to = { edge: `${id}-swarm`, port: 443, plaintext: false };
      const next = { path: "/admin", lines: written() };
      const refused = docker(
        request(["--network", id, "--ip", DIRECT], to, WEBSOCKET, "/api/health", {
          next,
          together: true,
        }),
      );
      expect(refused.match(/HTTP\/1\.1 \d+/g), refused).toHaveLength(1);
      expect(refused, refused).not.toContain("/admin");
      const answer = (port: number, lines: readonly string[], path = "/") => {
        const to = { edge: `${id}-swarm`, port, plaintext: port === 80 };
        const got = client(request(["--network", id, "--ip", DIRECT], to, lines, path));
        return Number(/HTTP\/1\.1 (\d+)/.exec(got)?.[1]);
      };
      const version = "/.well-known/opscrew-version";
      expect({
        httpWithoutPassword: answer(443, HTTP),
        webSocketWithoutPassword: answer(443, WEBSOCKET),
        httpOnPort80: answer(80, [...HTTP, login]),
        webSocketOnPort80: answer(80, [...WEBSOCKET, login]),
        webSocketAtTheVersion: answer(443, WEBSOCKET, version) === 101,
        webSocketAtTheVersionOnPort80: answer(80, WEBSOCKET, version) === 101,
      }).toEqual({
        httpWithoutPassword: 401,
        webSocketWithoutPassword: 401,
        httpOnPort80: 308,
        webSocketOnPort80: 308,
        webSocketAtTheVersion: false,
        webSocketAtTheVersionOnPort80: false,
      });
    },
    TIMEOUT,
  );

  it.each([
    ["caddy", 443],
    ["openlitespeed", 443],
  ] as const)(
    "on %s an admin page's allow list judges the visitor's address, never one a visitor wrote",
    (proxy, port) => {
      const allowed = "198.51.100.99";
      for (const noEdge of [false, true]) {
        const name = `${proxy}-allow${noEdge ? "-direct" : ""}`;
        // Direct, the list names a client's own address; behind Cloudflare, a visitor's.
        const allowedCidrs = [`${noEdge ? DIRECT : allowed}/32`];
        const edgeAddress = noEdge
          ? undefined
          : { name: "CF-Connecting-IP", ranges: ctx.cloudflareRanges };
        const site = { mode: "direct" as const, hosts: [HOST], allowedCidrs, noEdge, edgeAddress };
        const files =
          proxy === "caddy"
            ? {
                "shop.caddy": caddySite({
                  ...site,
                  upstream: `${appProxyAlias("shop")}:80`,
                  origin: { hostnames: [HOST], dir: originTlsDir("shop") },
                  realIp: true,
                }),
              }
            : openlitespeedSite({ ...site, app: "shop", beforeCertificate: false });
        startEdge(
          name,
          noEdge ? direct(proxy) : plan(proxy),
          ctx,
          Object.fromEntries(Object.entries(files).map(([file, text]) => [file, text.join("\n")])),
        );
        const status = (ip: string, lines: readonly string[]) => {
          const to = { edge: `${id}-${name}`, port, plaintext: false };
          const got = client(request(["--network", id, "--ip", ip], to, lines));
          return Number(/HTTP\/1\.1 (\d+)/.exec(got)?.[1]);
        };
        const says = (address: string) => [
          `CF-Connecting-IP: ${address}`,
          `X-Forwarded-For: ${address}`,
          `X-Real-IP: ${address}`,
        ];
        for (const kind of [HTTP, WEBSOCKET]) {
          const ok = kind === HTTP ? 200 : 101;
          if (noEdge) {
            expect(status(DIRECT, kind), "listed").toBe(ok);
            expect(status(CLOUDFLARE, [...kind, ...says(DIRECT)]), "a Worker").toBe(403);
            expect(status(`${NET}.21`, [...kind, ...says(DIRECT)]), "anyone").toBe(403);
          } else {
            const through = (visitor: string, more: string) => [
              ...kind,
              `CF-Connecting-IP: ${visitor}`,
              more,
            ];
            const forged = `X-Forwarded-For: ${allowed}, ${VISITOR}`;
            expect(status(CLOUDFLARE, through(allowed, "Accept: */*")), "listed").toBe(ok);
            expect(status(CLOUDFLARE, through(VISITOR, forged)), "forged list").toBe(403);
            expect(
              status(CLOUDFLARE, [...kind, forged, `CF-Connecting-IP: ${VISITOR}`]),
              "forged list first",
            ).toBe(403);
            expect(status(DIRECT, [...kind, ...says(allowed)]), "anyone").toBe(403);
          }
        }
      }
    },
    TIMEOUT,
  );

  it.each([
    ["caddy", 443, `handle /api/* {\n\treverse_proxy ${appProxyAlias("shop")}:80\n}\n`],
    ["nginx", 8443, "proxy_set_header X-Real-IP $remote_addr;\n"],
  ] as const)(
    "on %s is sent once with the user's additions",
    (edge, port, additions) => {
      const name = `${edge}-additions`;
      startEdge(
        name,
        // Without the origin certificate Caddy would ask Let's Encrypt for one.
        edge === "caddy" ? plan(edge) : direct(edge),
        edge === "caddy"
          ? { ...withCertificate, additions: true }
          : { ...ctx, additions: true, additionsRealIp: true },
        { "shop.additions": additions },
      );
      for (const path of ["/", "/api/a"]) {
        // Behind Cloudflare only its header stays, also from another address.
        const kept = edge === "caddy" ? [`CF-Connecting-IP: ${WRITTEN}`] : [];
        expect(send(name, port, DIRECT, [...HTTP, ...written()], path), path).toEqual({
          status: 200,
          ...only(DIRECT, kept),
        });
        // The edge trusts Cloudflare's addresses on every site.
        expect(
          forwarded(sendText(name, port, CLOUDFLARE, [...HTTP, ...OTHER], path)),
          path,
        ).toEqual(OWN);
      }
    },
    TIMEOUT,
  );
});
