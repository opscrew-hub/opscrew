// biome-ignore-all lint/suspicious/noTemplateCurlyInString: stack variables and shell, not JS templates.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import type { DeployPlan } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  PREVIEW_GATE_TEST_DOMAIN as DOMAIN,
  previewGateTestPlan,
} from "../portainer-target/__fixtures__/plans";
import type { PreviewEnvTemplates } from "../previews";
import {
  hasPreviewGate,
  PREVIEW_GATE_LABEL,
  PREVIEW_GATE_MANAGED_MARKER,
  PREVIEW_GATE_RUNNER_NETWORK,
  PREVIEW_GATE_VARIABLES,
  type PreviewGatePlan,
  previewGateDisclosure,
  previewGateHostname,
  previewGateStackName,
  previewGateUrl,
  previewGateValues,
  renderPreviewGate,
} from "./preview-gate";
import {
  PREVIEW_GATE_CLOSE,
  PREVIEW_GATE_LIMITS,
  PREVIEW_GATE_PATHS,
  PREVIEW_GATE_RUNNER_PATH,
  renderPreviewGateFront,
  renderPreviewGateRunner,
} from "./preview-gate-scripts";
import { SWARM_PREVIEW_HELPER_PATH } from "./previews";

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const APP = "shop-preview";
/** Shaped like the token OpsCrew makes: 32 bytes as base64url. */
const TOKEN = Buffer.from(sha256Hex("the test's gate"), "hex").toString("base64url");
const DIGEST = `sha256:${"a".repeat(64)}`;
const ENV: PreviewEnvTemplates = {
  app: "DATABASE_URL=postgres://app:@SECRET:db-password:hex32@@db:5432/app\n",
  services: {},
  stack:
    "OPSCREW_DB_USER=app\nOPSCREW_DB_NAME=app\nOPSCREW_DB_PASSWORD=@SECRET:db-password:hex32@\n",
};

const gatePlan = (previews?: Record<string, unknown>) =>
  previewGateTestPlan(previews === undefined ? {} : { previews });

const render = (plan: DeployPlan) =>
  renderPreviewGate(plan, {
    repository: "acme/shop",
    imageName: "ghcr.io/acme/shop",
    clusterId: "cluster1234567890",
    dataNodeId: NODE,
    env: ENV,
    tokenSha256: sha256Hex(TOKEN),
  });

interface Service {
  image: string;
  read_only?: boolean;
  cap_drop?: string[];
  cap_add?: string[];
  user?: string;
  ports?: unknown;
  networks: string[];
  environment?: Record<string, string>;
  configs?: { source: string; target: string }[];
  volumes?: { type: string; source?: string; target: string; read_only?: boolean }[];
  deploy: { labels: unknown; placement: { constraints: string[] }; resources: unknown };
}
interface StackDoc {
  services: Record<"cloudflared" | "caddy" | "gate" | "runner", Service>;
  networks: Record<string, Record<string, unknown>>;
  volumes: Record<string, { labels: unknown }>;
  configs: Record<string, unknown>;
}

describe("the preview gate's stack", () => {
  const gate = render(gatePlan());
  const doc = parse(gate.stackYaml) as StackDoc;
  const { cloudflared, caddy, gate: front, runner } = doc.services;

  it("is OpsCrew's own static stack on the Swarm's manager, read-only and without capabilities", () => {
    expect(gate.stackName).toBe("opscrew-shop-preview-preview-gate");
    expect(gate.stackName).toBe(previewGateStackName(APP));
    expect(gate.stackYaml.startsWith(`${PREVIEW_GATE_MANAGED_MARKER}\n`)).toBe(true);
    expect(gate.stackSha256).toBe(sha256Hex(gate.stackYaml));
    expect(Object.keys(doc.services)).toEqual(["cloudflared", "caddy", "gate", "runner"]);
    for (const [name, service] of Object.entries(doc.services)) {
      expect(service.read_only, name).toBe(true);
      expect(service.cap_drop, name).toEqual(["ALL"]);
      expect(service.cap_add, name).toEqual(name === "caddy" ? ["NET_BIND_SERVICE"] : undefined);
      expect(service.ports, name).toBeUndefined();
      expect(service.image, name).toMatch(/@sha256:[0-9a-f]{64}$/);
      expect(service.deploy.placement.constraints, name).toEqual([
        `node.id == ${NODE}`,
        "node.role == manager",
      ]);
      expect(service.deploy.labels, name).toEqual({ [PREVIEW_GATE_LABEL]: APP });
      expect(service.deploy.resources, name).toMatchObject({
        limits: { memory: expect.stringMatching(/^\d+M$/) },
      });
    }
    for (const volume of Object.values(doc.volumes)) {
      expect(volume.labels).toEqual({ [PREVIEW_GATE_LABEL]: APP });
    }
  });

  it("gives Docker only to the half that no network leads to or from", () => {
    const withSocket = Object.entries(doc.services).filter(([, { volumes = [] }]) =>
      volumes.some(({ source, type }) => type === "bind" || source?.includes("docker.sock")),
    );
    expect(withSocket.map(([name]) => name)).toEqual(["runner"]);
    expect(runner.networks).toEqual([PREVIEW_GATE_RUNNER_NETWORK]);
    expect(doc.networks[PREVIEW_GATE_RUNNER_NETWORK]).toEqual({
      driver: "overlay",
      internal: true,
    });
    const beside = Object.entries(doc.services).filter(([, { networks = [] }]) =>
      networks.includes(PREVIEW_GATE_RUNNER_NETWORK),
    );
    expect(beside.map(([name]) => name)).toEqual(["runner"]);

    // The front is on a network without a way out, and can't change an answer.
    expect(front.networks).toEqual(["gate"]);
    expect(doc.networks.gate).toMatchObject({ internal: true });
    expect(front.user).toBe("1000:1000");
    expect(front.volumes).toEqual([
      { type: "volume", source: "requests", target: PREVIEW_GATE_PATHS.requests },
      { type: "volume", source: "answers", target: PREVIEW_GATE_PATHS.answers, read_only: true },
    ]);
    // Neither the front nor the tunnel is on the previews' network; Caddy only reads their sites.
    expect(cloudflared.networks).toEqual(["tunnel"]);
    expect(caddy.networks).toEqual(["tunnel", "gate", "preview_edge"]);
    expect(doc.networks.preview_edge).toMatchObject({ name: "opscrew-shop-preview-preview-edge" });
    expect(caddy.volumes?.[0]).toMatchObject({ source: "sites", read_only: true });
  });

  it("holds the token's SHA-256 and names each other secret as a variable", () => {
    const everything = [gate.stackYaml, ...gate.configs.map(({ content }) => content)].join("\n");
    expect(everything).not.toContain(TOKEN);
    expect(front.environment?.OPSCREW_GATE_TOKEN_SHA256).toBe(sha256Hex(TOKEN));
    expect(cloudflared.environment).toEqual({ TUNNEL_TOKEN: "${OPSCREW_TUNNEL_TOKEN}" });
    expect(runner.environment?.OPSCREW_PREVIEW_VALUES).toBe("${OPSCREW_PREVIEW_VALUES}");
    expect(gate.variables).toEqual(["OPSCREW_TUNNEL_TOKEN", "OPSCREW_PREVIEW_VALUES"]);
    expect(gate.stackYaml.match(/(?<!\$)\$\{\w+\}/g)?.sort()).toEqual([
      "${OPSCREW_PREVIEW_VALUES}",
      "${OPSCREW_TUNNEL_TOKEN}",
    ]);
    // Nothing of a Portainer key or a registry login unless the plan asks for the latter.
    expect(everything).not.toMatch(/PORTAINER_API_KEY|X-API-Key/i);
    expect(gate.stackYaml).not.toContain(PREVIEW_GATE_VARIABLES.packageToken);
  });

  it("gives a package token to the runner alone, and only when the plan says so", () => {
    const withToken = render(gatePlan({ privateImage: true }));
    const { services } = parse(withToken.stackYaml) as StackDoc;
    const holders = Object.entries(services).filter(([, service]) =>
      JSON.stringify(service).includes("OPSCREW_GHCR_READ_TOKEN"),
    );
    expect(holders.map(([name]) => name)).toEqual(["runner"]);
    expect(withToken.variables).toContain("OPSCREW_GHCR_READ_TOKEN");
  });

  it("binds each program and the recipe to the stack file by content", () => {
    for (const { name, content, sha256 } of gate.configs) {
      expect(sha256).toBe(sha256Hex(content));
      expect(name).toBe(`opscrew-${APP}-gate-${name.split("-").at(-2)}-${sha256.slice(0, 12)}`);
      expect(name.length).toBeLessThanOrEqual(64);
      // Docker's own limit for a config.
      expect(Buffer.byteLength(content)).toBeLessThan(500_000);
      expect(gate.stackYaml).toContain(name);
    }
    expect(Object.keys(doc.configs).sort()).toEqual(gate.configs.map(({ name }) => name).sort());
    expect(gate.recipe.recipeFiles["settings.env"]).toContain(`EDGE_STACK=${gate.stackName}\n`);
    expect(gate.recipe.recipeFiles["template/site.caddy"]).toMatch(/^http:\/\/pr-@N@-@R@\./);
    const other = render(gatePlan({ cap: 3 }));
    expect(other.stackSha256).not.toBe(gate.stackSha256);
  });

  it("keeps the longest app name's config names within Docker's limit", () => {
    const plan = gatePlan();
    const long = { ...plan, app: { ...plan.app, name: "a".repeat(31) } } as DeployPlan;
    for (const { name } of render(long).configs) expect(name.length).toBeLessThanOrEqual(64);
  });

  it("runs a release command and a seed in stages of their own, as on an own Swarm", () => {
    const base = gatePlan({ seed: "node seed.mjs" });
    // The deploy workflow of a Portainer Swarm learns of a release command's end from the app's
    // site. A preview has none that GitHub asks: the runner waits for it on the Swarm.
    const plan = { ...base, app: { ...base.app, releaseCommand: "node migrate.mjs" } };
    const { recipeFiles } = render(plan).recipe;
    const services = (file: string) =>
      Object.keys((parse(recipeFiles[`template/${file}`] ?? "") as StackDoc).services);
    expect(services("before.yaml")).toEqual(["db", "release"]);
    expect(services("release.yaml")).toEqual(["release"]);
    expect(services("seed.yaml")).toEqual(["seed"]);
    expect(recipeFiles["template/release.yaml"]).toContain("node migrate.mjs");
    expect(recipeFiles["template/swarm-stack.yaml"]).not.toContain("node migrate.mjs");
  });

  it("serves the gate beside the previews, at an address no preview can have", () => {
    const plan = gatePlan();
    expect(previewGateHostname(plan)).toBe(`gate.${DOMAIN}`);
    expect(previewGateUrl(plan)).toBe(`https://gate.${DOMAIN}/v1/previews`);
    const caddyfile = gate.configs.find(({ name }) => name.includes("-gate-caddy-"))?.content;
    expect(caddyfile).toContain(`http://gate.${DOMAIN} {`);
    expect(caddyfile).toContain("reverse_proxy opscrew-shop-preview-preview-gate_gate:8080");
    expect(caddyfile).toContain("max_size 1KB");
    expect(caddyfile).toContain("auto_https off");
    // The visitor's address comes from the tunnel's connector, and reaches the app as its own site's.
    expect(caddyfile).toContain("client_ip_headers CF-Connecting-IP");
    const site = gate.recipe.recipeFiles["template/site.caddy"];
    expect(site).toContain("request_header X-Real-IP {client_ip}");
    expect(site).toContain("header_up X-Forwarded-For {client_ip}");
    expect(site).toContain("header_up X-Forwarded-Proto https");
    expect(site).not.toMatch(/request_header -CF-Connecting-IP$/m);
  });

  it("is only for a Portainer Swarm behind a Cloudflare Tunnel", () => {
    const plan = gatePlan();
    expect(hasPreviewGate(plan)).toBe(true);
    const open = {
      ...plan,
      target: { ...plan.target, web: { mode: "caddy" } },
    } as unknown as DeployPlan;
    expect(() => render(open)).toThrow(/Cloudflare Tunnel/);
    const single = { ...plan, target: { ...plan.target, swarm: undefined } } as DeployPlan;
    expect(hasPreviewGate(single)).toBe(false);
    expect(() => render(single)).toThrow(/Docker Swarm in Portainer/);
    expect(() => renderPreviewGate(plan, { ...OPTIONS, tokenSha256: TOKEN })).toThrow();
  });

  it("says in its approval what a break-in reaches", () => {
    const text = previewGateDisclosure(gatePlan() as PreviewGatePlan).join("\n");
    expect(text).toContain(
      "whoever breaks into it controls the whole Swarm, every other stack included",
    );
    expect(text).not.toContain("package token");
    const withToken = previewGateDisclosure(
      gatePlan({ privateImage: true }) as PreviewGatePlan,
    ).join("\n");
    expect(withToken).toContain("can read every package that token's account can read");
    // Where else the token is, which no rotation reaches.
    expect(withToken).toContain("Docker Swarm also keeps the token with each preview that runs");
    expect(withToken).toContain("revoke the old one on GitHub");
  });

  it("never sends an empty value for the previews' own values", () => {
    expect(previewGateValues("")).not.toBe("");
    const text = Buffer.from(previewGateValues("KEY=1\n"), "base64").toString("utf8");
    expect(text.split("\n").filter((line) => !line.startsWith("#"))).toEqual(["KEY=1", ""]);
  });
});

const OPTIONS = {
  repository: "acme/shop",
  imageName: "ghcr.io/acme/shop",
  clusterId: "cluster1234567890",
  dataNodeId: NODE,
  env: ENV,
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function temp(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `opscrew-${name}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function stopAtEnd(child: ChildProcess): void {
  cleanups.unshift(() => child.kill("SIGKILL"));
}

/** Ends a process started as its own group with everything it started. */
function killGroup(child: ChildProcess): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
  } catch {
    // It has ended.
  }
}

async function until<T>(probe: () => T | undefined, what: string): Promise<T> {
  for (let i = 0; i < 200; i += 1) {
    const value = probe();
    if (value !== undefined) return value;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/** The front as Node.js runs it, with the two folders and nobody on their other side. */
async function startFront(env: Record<string, string> = {}) {
  const dir = temp("gate-front");
  const requests = join(dir, "requests");
  const answers = join(dir, "answers");
  for (const folder of [requests, answers]) mkdirSync(folder);
  const script = join(dir, "gate.mjs");
  writeFileSync(script, renderPreviewGateFront());
  const child = spawn(process.execPath, [script], {
    env: {
      ...process.env,
      OPSCREW_GATE_TOKEN_SHA256: sha256Hex(TOKEN),
      OPSCREW_GATE_REQUESTS: requests,
      OPSCREW_GATE_ANSWERS: answers,
      OPSCREW_GATE_PORT: "0",
      ...env,
    },
  });
  stopAtEnd(child);
  let log = "";
  child.stdout.setEncoding("utf8").on("data", (text) => (log += text));
  child.stderr.setEncoding("utf8").on("data", (text) => (log += text));
  const port = Number(await until(() => /ready on (\d+)/.exec(log)?.[1], `the front (${log})`));
  const send = (
    body: string,
    options: { token?: string; method?: string; path?: string; headers?: object } = {},
  ) =>
    new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>(
      (resolve, reject) => {
        const { token = `Bearer ${TOKEN}` } = options;
        const req = http.request(
          {
            port,
            host: "127.0.0.1",
            method: options.method ?? "POST",
            path: options.path ?? "/v1/previews",
            agent: false,
            headers: {
              ...(token === "" ? {} : { authorization: token }),
              "content-length": Buffer.byteLength(body),
              ...options.headers,
            },
          },
          (res) => {
            let text = "";
            res.setEncoding("utf8").on("data", (chunk) => (text += chunk));
            res.on("end", () =>
              resolve({ status: res.statusCode ?? 0, body: text, headers: res.headers }),
            );
            res.on("error", reject);
          },
        );
        req.on("error", reject);
        req.end(body);
      },
    );
  const waiting = () => readdirSync(requests).filter((name) => !name.startsWith("."));
  /** Answers the one request that waits, as the runner does, and gives what it asked. */
  const answer = async (text: string) => {
    const name = await until(() => waiting()[0], "a request");
    const asked = readFileSync(join(requests, name), "utf8");
    writeFileSync(join(answers, `.${name}`), text);
    renameSync(join(answers, `.${name}`), join(answers, name));
    rmSync(join(requests, name));
    return { name, asked };
  };
  return { port, send, waiting, answer, log: () => log };
}

describe("the gate's front", () => {
  it("hands a good request to the runner and answers with what it says", async () => {
    const front = await startFront({ OPSCREW_GATE_QUIET_MS: "100" });
    for (const request of [`up 12 ${DIGEST}`, "down 999999", "list"]) {
      const response = front.send(`${request}\n`);
      await sleep(600);
      const { name, asked } = await front.answer("opscrew-swarm-preview: said so\nexit 3\n");
      expect(asked).toBe(request);
      expect(name).toMatch(/^\d{13}-[0-9a-f]{32}$/);
      const { status, body, headers } = await response;
      expect(status).toBe(200);
      // Empty lines keep the connection alive until the answer is there.
      expect(body).toMatch(/^\n+opscrew-swarm-preview: said so\nexit 3\n$/);
      expect(headers["cache-control"]).toBe("no-store");
    }
    expect(front.log()).not.toContain(TOKEN);
    expect(front.log()).toContain("asked up 12\n");
  });

  it("answers every request without the right token alike, before it reads the body", async () => {
    const front = await startFront();
    const answers = await Promise.all([
      front.send("list", { token: "" }),
      front.send("list", { token: "Bearer " }),
      front.send("list", { token: `Bearer ${TOKEN}x` }),
      front.send("list", { token: `Bearer ${TOKEN.slice(0, -1)}` }),
      front.send("list", { token: TOKEN }),
      front.send("list", { token: `Basic ${TOKEN}` }),
      front.send("list", { token: `Bearer ${sha256Hex(TOKEN)}` }),
      front.send("list", { token: `Bearer ${"a".repeat(6_000)}` }),
      front.send("list", { token: "", path: "/", method: "GET" }),
      front.send("x".repeat(10_000), { token: "" }).catch(() => undefined),
    ]);
    for (const answer of answers) {
      if (answer !== undefined) {
        expect([answer.status, answer.body]).toEqual([401, "unauthorized\n"]);
      }
    }
    expect(front.waiting()).toEqual([]);

    // One that says it sends a body and never does gets its answer at once.
    const said = await new Promise<string>((resolve) => {
      const socket = connect(front.port, "127.0.0.1", () =>
        socket.write("POST /v1/previews HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n"),
      );
      let text = "";
      socket.setEncoding("utf8").on("data", (chunk) => (text += chunk));
      socket.on("close", () => resolve(text));
    });
    expect(said).toMatch(/^HTTP\/1\.1 401 /);
  });

  it("refuses everything that isn't exactly one of the three requests", async () => {
    const front = await startFront();
    const bad = [
      "",
      "\n",
      "lists",
      "list\n\n",
      " list",
      "LIST",
      "gc",
      "logs 12",
      "down 0",
      "down 012",
      "down 1234567",
      "down 12 13",
      "down -1",
      "down opscrew-shop",
      `up 12  ${DIGEST}`,
      `up 12 ${DIGEST}\nlist`,
      `up 12 ${DIGEST} --prune`,
      `up 12 ${DIGEST.toUpperCase()}`,
      `up 12 ${DIGEST}0`,
      "up 12 latest",
      `up 12 ghcr.io/acme/shop@${DIGEST}`,
      `up ../12 ${DIGEST}`,
      `up 12;id ${DIGEST}`,
      "up 12 $(id)",
      "down 12\0",
      "services: {}",
    ];
    for (const request of bad) {
      const { status, body } = await front.send(request);
      expect([status, body], JSON.stringify(request)).toEqual([400, "refused request\n"]);
    }
    expect(front.waiting()).toEqual([]);
    // What it refused is in no log.
    expect(front.log()).not.toContain("--prune");
  });

  it("refuses another path, another method and a body that is too long", async () => {
    const front = await startFront();
    expect((await front.send("list", { path: "/" })).status).toBe(404);
    expect((await front.send("list", { path: "/v1/previews/../x" })).status).toBe(404);
    expect((await front.send("list", { path: "/v1/previews?x=1" })).status).toBe(404);
    expect((await front.send("", { method: "GET" })).status).toBe(405);
    expect((await front.send("list", { method: "PUT" })).status).toBe(405);
    const long = "l".repeat(PREVIEW_GATE_LIMITS.bodyBytes + 1);
    expect((await front.send(long)).status).toBe(413);
    // In pieces, without saying how long it is.
    const chunked = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          port: front.port,
          host: "127.0.0.1",
          method: "POST",
          path: "/v1/previews",
          agent: false,
          headers: { authorization: `Bearer ${TOKEN}` },
        },
        (res) => resolve(res.resume().statusCode ?? 0),
      );
      req.on("error", reject);
      for (let i = 0; i < 10; i += 1) req.write("l".repeat(20));
      req.end();
    });
    expect(chunked).toBe(413);
    expect(front.waiting()).toEqual([]);
    // Each is recorded, without the path or the method it asked for.
    const refused = () =>
      [...front.log().matchAll(/^\S+ (refused .*)$/gm)].map(([, what]) => what ?? "");
    await until(() => (refused().length >= 7 ? true : undefined), "the record");
    expect(refused()).toEqual([
      ...Array<string>(3).fill("refused path"),
      ...Array<string>(2).fill("refused method"),
      ...Array<string>(2).fill("refused size"),
    ]);
  });

  it("limits good requests and guesses apart", async () => {
    const front = await startFront();
    const { perMinute, refusedPerMinute } = PREVIEW_GATE_LIMITS;
    // In groups: the front drops connections past the 64 it takes at once.
    const refused: number[] = [];
    while (refused.length < refusedPerMinute + 15) {
      const group = Array.from({ length: 15 }, () => front.send("list", { token: "Bearer x" }));
      refused.push(...(await Promise.all(group)).map(({ status }) => status));
    }
    expect(refused.filter((status) => status === 401).length).toBeLessThanOrEqual(
      refusedPerMinute + 2,
    );
    expect(refused).toContain(429);
    // GitHub's own requests still get through...
    const good: number[] = [];
    for (let i = 0; i < perMinute; i += 1) good.push((await front.send("no such request")).status);
    expect(new Set(good)).toEqual(new Set([400]));
    // ...until they are too many themselves.
    const more = await Promise.all(Array.from({ length: 5 }, () => front.send("no such request")));
    expect(more.map(({ status }) => status)).toContain(429);
  });

  it("lets only a few requests wait", async () => {
    const front = await startFront();
    const pending = Array.from({ length: PREVIEW_GATE_LIMITS.waiting }, () => front.send("list"));
    await until(
      () => (front.waiting().length === PREVIEW_GATE_LIMITS.waiting ? true : undefined),
      "the requests",
    );
    expect(await front.send("list")).toMatchObject({ status: 503, body: "busy\n" });
    for (const _ of pending) await front.answer("exit 0\n");
    expect((await Promise.all(pending)).map(({ status }) => status)).toEqual(
      pending.map(() => 200),
    );
    const next = front.send("list");
    await front.answer("exit 0\n");
    expect((await next).status).toBe(200);
  });

  it("gives up on a runner that never answers", async () => {
    const front = await startFront({ OPSCREW_GATE_MINUTES: "0.01" });
    expect(await front.send("down 12")).toMatchObject({ status: 200, body: "exit 124\n" });
    // And doesn't leave the request for it to start when nobody waits for it any more.
    expect(front.waiting()).toEqual([]);
  });

  it("doesn't start without its token's SHA-256", () => {
    const dir = temp("gate-front");
    const script = join(dir, "gate.mjs");
    writeFileSync(script, renderPreviewGateFront());
    for (const value of ["", TOKEN, "a".repeat(63)]) {
      const run = spawnSync(process.execPath, [script], {
        encoding: "utf8",
        env: { ...process.env, OPSCREW_GATE_TOKEN_SHA256: value, OPSCREW_GATE_PORT: "0" },
        timeout: 20_000,
      });
      expect(run.status).toBe(1);
      expect(run.stderr).not.toContain(TOKEN);
    }
  });
});

/**
 * The runner under a folder that stands for `/`, with a helper that writes down what it gets.
 * Only on Linux and macOS: the runner is for a Linux container.
 */
function startRunner(options: { packageToken?: string; helper?: (root: string) => string } = {}) {
  const root = temp("gate-runner");
  const at = (path: string) => join(root, path.slice(1));
  const gate = render(gatePlan(options.packageToken === undefined ? {} : { privateImage: true }));
  const content = (name: string) =>
    gate.configs.find((config) => config.name.includes(`-gate-${name}-`))?.content ?? "";
  const put = (path: string, text: string, mode = 0o644) => {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), text);
    chmodSync(at(path), mode);
  };
  put(PREVIEW_GATE_RUNNER_PATH, renderPreviewGateRunner(), 0o755);
  put(PREVIEW_GATE_PATHS.recipe, content("recipe"));
  put(
    SWARM_PREVIEW_HELPER_PATH,
    options.helper?.(root) ??
      `#!/bin/sh
read -r token || true
echo "$* [\${SSH_ORIGINAL_COMMAND-none}] [\${token:-}] [\${OPSCREW_GHCR_READ_TOKEN-}\${OPSCREW_PREVIEW_VALUES-}]" >> "${root}/asked"
echo "opscrew-swarm-preview: running for \${SSH_ORIGINAL_COMMAND:-gc}"
exit 7
`,
    0o755,
  );
  const { requests, answers, work } = PREVIEW_GATE_PATHS;
  for (const folder of [requests, answers, work]) mkdirSync(at(folder), { recursive: true });
  let said = "";
  const start = () => {
    const child = spawn("sh", [at(PREVIEW_GATE_RUNNER_PATH)], {
      detached: true,
      env: {
        PATH: process.env.PATH,
        OPSCREW_APP: APP,
        OPSCREW_PREVIEW_VALUES: previewGateValues("STRIPE_KEY=mine\n"),
        ...(options.packageToken === undefined
          ? {}
          : { OPSCREW_GHCR_READ_TOKEN: options.packageToken }),
      },
    });
    cleanups.unshift(() => killGroup(child));
    child.stdout.setEncoding("utf8").on("data", (text) => (said += text));
    child.stderr.setEncoding("utf8").on("data", (text) => (said += text));
    return child;
  };
  const asked = () =>
    existsSync(join(root, "asked"))
      ? readFileSync(join(root, "asked"), "utf8").split("\n").filter(Boolean)
      : [];
  let count = 0;
  /** A request as the front hands it over; its name. */
  const request = (text: string, name?: string) => {
    count += 1;
    const file = name ?? `${String(1_700_000_000_000 + count)}-${"0".repeat(31)}${count % 10}`;
    writeFileSync(at(`${requests}/.${file}`), text);
    renameSync(at(`${requests}/.${file}`), at(`${requests}/${file}`));
    return file;
  };
  const answerTo = (name: string) =>
    until(() => {
      const file = at(`${answers}/${name}`);
      return existsSync(file) ? readFileSync(file, "utf8") : undefined;
    }, `the answer to ${name} (${said})`);
  return { root, at, gate, start, request, answerTo, asked, said: () => said };
}

describe.skipIf(process.platform === "win32")("the gate's runner (real sh)", () => {
  it("unpacks the approved recipe and runs the own Swarm's helper for each request", async () => {
    const runner = startRunner();
    runner.start();
    const answer = await runner.answerTo(runner.request(`up 12 ${DIGEST}`));
    expect(answer).toBe(`opscrew-swarm-preview: running for up 12 ${DIGEST}\nexit 7\n`);
    await until(
      () => (readdirSync(runner.at(PREVIEW_GATE_PATHS.requests)).length === 0 ? true : undefined),
      "the request's end",
    );
    const recipe = runner.at(`/srv/apps/${APP}/previews`);
    for (const [path, content] of Object.entries(runner.gate.recipe.recipeFiles)) {
      expect(readFileSync(join(recipe, path), "utf8"), path).toBe(content);
    }
    expect(readFileSync(join(recipe, "values.env"), "utf8")).toContain("\nSTRIPE_KEY=mine\n");
    // The cleanup at the start as a local request, then the asked one as GitHub's.
    const asked = runner.asked();
    expect(asked).toContain(`${APP} gc [none] [] []`);
    expect(asked).toContain(`${APP} [up 12 ${DIGEST}] [] []`);
  });

  it("gives the package token to a start alone, on its standard input", async () => {
    const packageToken = fakeSecret("github-token", "gate");
    const runner = startRunner({ packageToken });
    runner.start();
    await runner.answerTo(runner.request(`up 12 ${DIGEST}`));
    await runner.answerTo(runner.request("down 12"));
    expect(runner.asked()).toContain(`${APP} [up 12 ${DIGEST}] [${packageToken}] []`);
    expect(runner.asked()).toContain(`${APP} [down 12] [] []`);
    expect(runner.said()).not.toContain(packageToken);
  });

  it("takes nothing from the front but small files with a request's name", async () => {
    const runner = startRunner();
    const { requests } = PREVIEW_GATE_PATHS;
    const secret = join(runner.root, "secret");
    writeFileSync(secret, "down 77");
    const id = (last: string) => `1700000000000-${"f".repeat(31)}${last}`;
    symlinkSync(secret, runner.at(`${requests}/${id("1")}`));
    spawnSync("mkfifo", [runner.at(`${requests}/${id("2")}`)]);
    mkdirSync(runner.at(`${requests}/${id("3")}`));
    for (const name of ["x", "$(touch pwned)", "-rf", "1700000000000-short", "a b", "*?"]) {
      writeFileSync(runner.at(`${requests}/${name}`), "down 78");
    }
    runner.start();
    const long = await runner.answerTo(runner.request("l".repeat(5_000), id("4")));
    expect(long).toMatch(/exit 7\n$/);
    // The helper gets one byte too many, never the whole, and refuses it like any other.
    expect(runner.asked()).toContain(
      `${APP} [${"l".repeat(PREVIEW_GATE_LIMITS.bodyBytes + 1)}] [] []`,
    );
    const asked = runner.asked().join("\n");
    expect(asked).not.toContain("down 77");
    expect(asked).not.toContain("down 78");
    expect(readFileSync(secret, "utf8")).toBe("down 77");
    await until(
      () => (readdirSync(runner.at(requests)).join() === id("3") ? true : undefined),
      "the other files' end",
    );
    expect(existsSync(join(runner.root, "pwned"))).toBe(false);
  });

  it("starts a request again that a restart cut off", async () => {
    const helper = (root: string) => `#!/bin/sh
echo "$* [\${SSH_ORIGINAL_COMMAND-none}]" >> "${root}/asked"
case "\${SSH_ORIGINAL_COMMAND-}" in down*) if [ ! -e "${root}/cut" ]; then : > "${root}/cut"; sleep 60; fi ;; esac
echo done
`;
    const runner = startRunner({ helper });
    const first = runner.start();
    const name = runner.request("down 12");
    await until(() => (existsSync(join(runner.root, "cut")) ? true : undefined), "the first try");
    killGroup(first);
    // What was in memory is gone with the container; the request's folder isn't.
    rmSync(runner.at(PREVIEW_GATE_PATHS.work), { recursive: true });
    mkdirSync(runner.at(PREVIEW_GATE_PATHS.work));
    expect(existsSync(runner.at(`${PREVIEW_GATE_PATHS.answers}/${name}`))).toBe(false);
    runner.start();
    expect(await runner.answerTo(name)).toBe("done\nexit 0\n");
    expect(runner.asked().filter((line) => line.endsWith("[down 12]"))).toHaveLength(2);
  });

  it("works on a few requests at once", async () => {
    const helper = (root: string) => `#!/bin/sh
[ -n "\${SSH_ORIGINAL_COMMAND-}" ] || exit 0
echo "$SSH_ORIGINAL_COMMAND" >> "${root}/asked"
while [ ! -e "${root}/go" ]; do sleep 0.1; done
`;
    const runner = startRunner({ helper });
    const names = Array.from({ length: PREVIEW_GATE_LIMITS.running + 2 }, (_, i) =>
      runner.request(`down ${i + 1}`),
    );
    runner.start();
    await until(
      () => (runner.asked().length >= PREVIEW_GATE_LIMITS.running ? true : undefined),
      "the first requests",
    );
    await sleep(2_500);
    // In their order, and no more than that.
    expect(runner.asked().sort()).toEqual(["down 1", "down 2", "down 3", "down 4"]);
    writeFileSync(join(runner.root, "go"), "");
    for (const name of names) expect(await runner.answerTo(name)).toBe("\nexit 0\n");
  });

  it("starts two requests for one pull request in their order", async () => {
    const helper = (root: string) => `#!/bin/sh
case "\${SSH_ORIGINAL_COMMAND-}" in
  "down 12") sleep 0.5; : > "${root}/taken" ;;
  "up 12 "*) if [ -e "${root}/taken" ]; then echo second; else echo first; fi ;;
  "up 13 "*) if [ -e "${root}/taken" ]; then echo late; else echo beside; fi ;;
esac
`;
    const runner = startRunner({ helper });
    const [down, up, other] = ["down 12", `up 12 ${DIGEST}`, `up 13 ${DIGEST}`].map((text) =>
      runner.request(text),
    );
    runner.start();
    expect(await runner.answerTo(down ?? "")).toBe("\nexit 0\n");
    expect(await runner.answerTo(up ?? "")).toBe("second\nexit 0\n");
    // Another pull request's doesn't wait for them.
    expect(await runner.answerTo(other ?? "")).toBe("beside\nexit 0\n");
  });

  it("prints each line the helper records, once, and nothing the helper answers", async () => {
    const runner = startRunner({
      helper: (root) => `#!/bin/sh
state="${root}/srv/apps/${APP}/previews/state"
mkdir -p "$state"
echo "2026-12-30T10:00:00Z \${SSH_ORIGINAL_COMMAND:-gc} - github running" >> "$state/previews.log"
[ -z "\${SSH_ORIGINAL_COMMAND:-}" ] || echo "opscrew-swarm-preview: running pr-12-secret.example.net"
`,
    });
    runner.start();
    await runner.answerTo(runner.request("down 12"));
    await runner.answerTo(runner.request("list"));
    const lines = (what: string) =>
      runner
        .said()
        .split("\n")
        .filter((line) => line.includes(` ${what} - github running`)).length;
    await until(() => (lines("list") > 0 ? true : undefined), `the record (${runner.said()})`);
    expect([lines("gc"), lines("down 12"), lines("list")]).toEqual([1, 1, 1]);
    expect(runner.said()).not.toContain("pr-12-secret");
  });

  it("closes: takes no request any more and removes each preview, but nothing foreign", async () => {
    const helper = (root: string) => `#!/bin/sh
shift
case "\${SSH_ORIGINAL_COMMAND-local} $*" in
  "local list")
    for n in 12 13 14; do [ -e "${root}/gone-$n" ] || echo "$n running - 1 2 sha256:x pr-$n.example.com"; done
    echo "opscrew-swarm-preview: listed 3/3" ;;
  "local down 13") echo "opscrew-swarm-preview: refused label"; exit 2 ;;
  "local down 14")
    if [ ! -e "${root}/tried" ]; then : > "${root}/tried"; echo "opscrew-swarm-preview: busy 600"; exit 6; fi
    : > "${root}/gone-14"; echo "opscrew-swarm-preview: removed 14" ;;
  "local down "*) : > "${root}/gone-$2"; echo "opscrew-swarm-preview: removed $2" ;;
  "up "*)
    echo up >> "${root}/asked"
    while [ ! -e "${root}/go" ]; do sleep 0.1; done ;;
esac
`;
    const runner = startRunner({ helper });
    const close = (argument: string = PREVIEW_GATE_CLOSE) =>
      spawnSync("sh", [runner.at(PREVIEW_GATE_RUNNER_PATH), argument], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, OPSCREW_APP: APP },
        timeout: 20_000,
      });
    runner.start();
    const working = runner.request(`up 15 ${DIGEST}`);
    await until(() => (runner.asked().length === 1 ? true : undefined), "the request's start");
    // One is still being worked on, and one preview was busy.
    const first = close();
    expect([first.status, first.stdout]).toEqual([
      75,
      "12 removed 12\n13 refused label\n14 busy 600\n",
    ]);
    const late = runner.request(`up 16 ${DIGEST}`);
    writeFileSync(join(runner.root, "go"), "");
    await runner.answerTo(working);
    await until(
      () =>
        readdirSync(runner.at(`${PREVIEW_GATE_PATHS.work}/jobs`)).length === 0 ? true : undefined,
      "the request's end",
    );
    const second = close();
    expect([second.status, second.stdout]).toEqual([0, "13 refused label\n14 removed 14\n"]);
    await sleep(2_500);
    expect(runner.asked()).toEqual(["up"]);
    expect(existsSync(runner.at(`${PREVIEW_GATE_PATHS.answers}/${late}`))).toBe(false);
    expect(close("open").status).toBe(64);
  });

  it("stops at a damaged recipe", () => {
    for (const line of ["../../etc/passwd YQ==\n", "/etc/passwd YQ==\n", " YQ==\n"]) {
      const runner = startRunner();
      writeFileSync(runner.at(PREVIEW_GATE_PATHS.recipe), line);
      const run = spawnSync("sh", [runner.at(PREVIEW_GATE_RUNNER_PATH)], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, OPSCREW_APP: APP },
        timeout: 20_000,
      });
      expect(run.status).toBe(65);
    }
  });
});
