/**
 * Feature 126 (T12604, SC-12603) in containers: two web servers behind a load balancer, with the
 * rendered Compose files and the rendered start scripts. Each server is a Compose project here, and
 * its private address one of this computer's own; everything else is what a server runs. Once for a
 * balancer that asks the app's health path, and once for one that asks OpsCrew's path on its port.
 *
 * Gated by `OPSCREW_DOCKER_TESTS=1` with a running Docker daemon, on Linux (`flock`, loopback
 * addresses).
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { type CloudProvider, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LB_PROVIDERS, providerPlan } from "../__fixtures__/balancer";
import { docker } from "../__fixtures__/docker";
import { loadBalancerPrivateBind } from "../load-balancer";
import { IMAGES } from "../pins";
import { fakeBin } from "../workflow/__fixtures__/sh";
import { balancerCountSeconds, canaryFrontLines } from "../workflow/canary-front";
import { canaryRollbackCommands, copyServerSwitchCommands } from "../workflow/switch";
import { balancerCheck, LB_HEALTH_CHECK_RETRIES } from "./health-gate";
import { renderServerCompose } from "./index";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  if (process.platform !== "linux") return "it needs Linux";
  const check = spawnSync("docker", ["info"], { timeout: 30_000, stdio: "ignore" });
  return check.status === 0 ? undefined : "the Docker daemon is not running";
}

const SKIP = skipReason();
if (SKIP !== undefined) console.warn(`Skipping the canary's Docker test: ${SKIP}.`);

const RUN = randomBytes(3).toString("hex");
const IMAGE = `opscrew-canary-front-${RUN}`;
/** The same images under a name the deploy doesn't clean up: it removes an app's unused releases. */
const KEPT = `${IMAGE}-kept`;
const DOMAIN = "shop.example.com";
const INTERVAL_SECONDS = 5;
const VISITOR = "203.0.113.9";

/** Says its release, and what reached it. Health by GET /api/health. */
const APP = [
  'const http = require("node:http");',
  'process.on("SIGTERM", () => server.close(() => process.exit(0)));',
  "const server = http.createServer((req, res) => {",
  '  if (req.url === "/api/health") return res.end("healthy");',
  // Never ends: the visitor leaves before.
  '  if (req.url.startsWith("/slow")) return res.write("a".repeat(100000));',
  '  res.setHeader("content-type", "application/json");',
  '  res.setHeader("set-cookie", "own=1");',
  "  res.end(JSON.stringify({ release: process.env.RELEASE, headers: req.headers }));",
  "}).listen(3000);",
].join("\n");

interface Answer {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

function get(host: string, target: string, headers: http.OutgoingHttpHeaders, timeout = 20_000) {
  return new Promise<Answer>((resolve, reject) => {
    const req = http.request(
      { host, port: 18090, path: target, headers, agent: false, timeout },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One web server: its app's folder, and the addresses that stand for its private ones. */
class Server {
  readonly app: string;
  readonly dir: string;
  constructor(
    readonly root: string,
    name: string,
    /** The balancer sends to it; the WireGuard address follows it. */
    readonly address: string,
  ) {
    this.app = `cf${RUN}${name}`;
    this.dir = `${root}/apps/${this.app}`;
    mkdirSync(`${root}/edge`, { recursive: true });
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(`${this.dir}/app.env`, "");
    const real = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).stdout.trim();
    fakeBin(root, {
      // The app's image is only here, so nothing pulls it.
      docker: [
        "#!/bin/sh",
        'case "$1 $2 $3 $4" in "compose pull"* | "pull "* | "logout"* | "compose --profile canary pull") exit 0 ;; esac',
        `exec "${real}" "$@"`,
      ].join("\n"),
      ip: `#!/bin/sh\necho "1: lo    inet ${address}/32 scope host lo"`,
    });
  }

  get wireguard(): string {
    return this.address.replace(/\d+$/, (last) => String(Number(last) + 1));
  }

  /** `text` with this server's addresses, and without the check of a registry's digest. */
  #here(plan: DeployPlan, text: string): string {
    const bind = loadBalancerPrivateBind(plan, "web2")?.bindAddress;
    if (bind === undefined) throw new Error("the plan has no address for the balancer");
    return text
      .replaceAll(bind, this.address)
      .replaceAll("10.200.4.2", this.wireguard)
      .replaceAll('|| ! image_ref "$target"', "");
  }

  plan(plan: DeployPlan): DeployPlan {
    return DeployPlanSchema.parse({ ...plan, app: { ...plan.app, name: this.app } });
  }

  /** Copies the plan's files there, as the deploy does before it runs the script. */
  upload(plan: DeployPlan): void {
    const named = this.plan(plan);
    writeFileSync(
      `${this.dir}/compose.yaml`,
      this.#here(named, renderServerCompose(named, "web2").content),
    );
  }

  /** Runs `lines` as the workflow does, without stopping this process. */
  #run(plan: DeployPlan, lines: readonly string[], args: readonly string[]) {
    return new Promise<{ status: number | null; output: string }>((resolve, reject) => {
      const child = spawn("sh", ["-s", "--", ...args], {
        env: {
          ...process.env,
          PATH: `${this.root}/bin:${process.env.PATH}`,
          OPSCREW_APPS_DIR: `${this.root}/apps`,
          OPSCREW_EDGE_DIR: `${this.root}/edge`,
        },
      });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => {
          output += chunk;
        });
      }
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, output }));
      child.stdin.end(`${this.#here(plan, lines.join("\n"))}\n`);
    });
  }

  /** The plan's deploy of `release` there, or with `words` in the script's own names. */
  async deploy(plan: DeployPlan, release: string, words: Record<string, string> = {}) {
    const named = this.plan(plan);
    docker(["tag", `${KEPT}:${release}`, `${IMAGE}:${release}`]);
    const lines = copyServerSwitchCommands(named, "web2");
    const args = lines.flatMap((line) => {
      const word = /^ {2}(\w+)="\$\{\d+:-(.*)\}"$/.exec(line);
      return word === null ? [] : [words[word[1] as string] || word[2] || "none"];
    });
    const done = await this.#run(named, lines, [`${IMAGE}:${release}`, ...args]);
    expect(done.status, done.output).toBe(0);
    return done.output;
  }

  /** What a cancelled canary start runs: the same words to kamal-proxy as `opscrew canary abort`. */
  async endCanary(plan: DeployPlan, run: string) {
    const named = this.plan(plan);
    const done = await this.#run(named, canaryRollbackCommands(named), [run]);
    expect(done.output).toContain("cleaned");
  }

  /** The server leaves as a deploy makes it, which is then gone: only the way back goes on. */
  async leaves(plan: DeployPlan) {
    const named = this.plan(plan);
    const lines = canaryFrontLines(named, "web2").before.map((line) => line.trim());
    const from = (text: string) => {
      const found = lines.find((line) => line.includes(text));
      if (found === undefined) throw new Error(`no line with ${text}`);
      return found;
    };
    const done = await this.#run(
      named,
      [
        `cd ${this.dir}`,
        // Long enough for the balancer to count, and no two minutes more.
        from("exec -d").replace(/sleep \d+;/, `sleep ${balancerCountSeconds(named) + 5};`),
        from("--target 127.0.0.1:1").replace(/^if ! (.*); then$/, "$1"),
      ],
      [],
    );
    expect(done.status, done.output).toBe(0);
  }

  log(service: string): string {
    const filter = `label=com.docker.compose.project=${this.app}`;
    const label = `label=com.docker.compose.service=${service}`;
    const id = docker(["ps", "-q", "--filter", filter, "--filter", label]).trim();
    const { stdout, stderr } = spawnSync("docker", ["logs", id], { encoding: "utf8" });
    return `${stdout}${stderr}`;
  }

  containers(): string[] {
    return docker([
      "ps",
      "--filter",
      `label=com.docker.compose.project=${this.app}`,
      "--format",
      '{{.Label "com.docker.compose.service"}}',
    ])
      .split("\n")
      .sort();
  }

  remove(): void {
    const filter = `label=com.docker.compose.project=${this.app}`;
    for (const kind of ["container", "volume", "network"]) {
      const all = kind === "container" ? ["-a"] : [];
      const ids = docker([kind, "ls", "-q", ...all, "--filter", filter])
        .split("\n")
        .filter(Boolean);
      if (ids.length === 0) continue;
      const force = kind === "container" ? ["-f", "-v"] : [];
      spawnSync("docker", [kind, "rm", ...force, ...ids], { stdio: "ignore" });
    }
  }
}

/** A provider's balancer: it checks each server, and sends round robin to those that pass. */
class Balancer {
  readonly #counts = new Map<string, number>();
  readonly #in = new Set<string>();
  #running = true;
  #next = 0;
  readonly #checks: Promise<unknown>;

  constructor(
    readonly servers: readonly Server[],
    checkPath: string,
  ) {
    this.#checks = Promise.all(
      servers.map(async ({ address }) => {
        while (this.#running) {
          const passes = await get(address, checkPath, { Host: DOMAIN }, 5000).then(
            ({ status }) => status === 200,
            () => false,
          );
          const now = this.#in.has(address);
          // Each provider counts three in a row before it changes its mind.
          const count = passes === now ? 0 : (this.#counts.get(address) ?? 0) + 1;
          this.#counts.set(address, count);
          if (count >= LB_HEALTH_CHECK_RETRIES) {
            this.#counts.set(address, 0);
            if (now) this.#in.delete(address);
            else this.#in.add(address);
          }
          await pause(INTERVAL_SECONDS * 1000);
        }
      }),
    );
  }

  get serving(): string[] {
    return [...this.#in].sort();
  }

  async settled(count: number): Promise<void> {
    const end = Date.now() + 60_000;
    while (this.#in.size !== count) {
      if (Date.now() > end) throw new Error(`the balancer sends to ${this.serving.join()}`);
      await pause(200);
    }
  }

  async send(target: string, cookie?: string) {
    const up = this.servers.filter(({ address }) => this.#in.has(address));
    const server = up[this.#next++ % up.length];
    if (server === undefined) throw new Error("no server passes the balancer's check");
    const answer = await get(server.address, target, {
      Host: DOMAIN,
      "X-Forwarded-For": VISITOR,
      "X-Forwarded-Proto": "https",
      ...(cookie === undefined ? {} : { Cookie: cookie }),
    });
    return { ...answer, server: server.address };
  }

  async stop(): Promise<void> {
    this.#running = false;
    await this.#checks;
  }
}

/** Visitors who ask all the time, and what they got that wasn't the app's answer. */
class Visitors {
  readonly lost: string[] = [];
  answers = 0;
  #running = true;
  readonly #all: Promise<unknown>;

  constructor(balancer: Balancer) {
    this.#all = Promise.all(
      Array.from({ length: 6 }, async () => {
        while (this.#running) {
          try {
            const { status, server } = await balancer.send("/orders");
            if (status === 200) this.answers += 1;
            else this.lost.push(`${new Date().toISOString()} ${server} ${status}`);
          } catch (error) {
            this.lost.push(`${new Date().toISOString()} ${String(error)}`);
          }
          await pause(20);
        }
      }),
    );
  }

  async stop(): Promise<void> {
    this.#running = false;
    await this.#all;
  }
}

const rolloutCookie = ({ headers }: Answer) =>
  /kamal-rollout=[^;]+/.exec((headers["set-cookie"] ?? []).join("\n"))?.[0];

const releaseOf = ({ status, body }: Answer) =>
  status === 200 ? (JSON.parse(body) as { release: string }).release : `status ${status}`;

/** One provider of each kind of check. */
const KINDS = (["own", "traffic"] as const).map((kind) => {
  const found = LB_PROVIDERS.find(
    ({ lb, def }) =>
      lb.checkPort === kind && def.terraform.loadBalancerModule?.privateNetwork !== undefined,
  );
  if (found === undefined) throw new Error(`no provider with a check on its ${kind} port`);
  return [kind, found.id] as const;
});

describe.skipIf(SKIP !== undefined)("a canary behind a load balancer, in containers (126)", () => {
  let work = "";

  beforeAll(() => {
    work = mkdtempSync(path.join(tmpdir(), "opscrew-canary-front-"));
    const context = `${work}/image`;
    mkdirSync(context);
    writeFileSync(`${context}/app.js`, APP);
    for (const release of ["v1", "v2"]) {
      writeFileSync(
        `${context}/Dockerfile`,
        [
          `FROM ${IMAGES.nodeAlpine.ref}`,
          "COPY app.js /app.js",
          `ENV RELEASE=${release}`,
          "USER node",
          'CMD ["node", "/app.js"]',
          "",
        ].join("\n"),
      );
      docker(["build", "-q", "-t", `${KEPT}:${release}`, context]);
    }
    for (const image of [IMAGES.caddy.ref, IMAGES.kamalProxy.ref]) docker(["pull", "-q", image]);
  }, 600_000);

  afterAll(() => {
    for (const release of ["v1", "v2"]) {
      for (const name of [IMAGE, KEPT]) {
        spawnSync("docker", ["image", "rm", "-f", `${name}:${release}`], { stdio: "ignore" });
      }
    }
    if (work !== "") rmSync(work, { recursive: true, force: true });
  }, 300_000);

  it.each(KINDS)(
    "keeps a visitor on one release, and loses no request (%s, %s)",
    async (kind, id) => {
      const planOf = (o: Parameters<typeof providerPlan>[1] = {}) => {
        const plan = providerPlan(id as CloudProvider, { stage: "active", ...o });
        return DeployPlanSchema.parse({
          ...plan,
          deploy: { ...plan.deploy, drainSeconds: 5 },
          scaling: {
            ...plan.scaling,
            loadBalancer: {
              ...plan.scaling?.loadBalancer,
              healthCheckIntervalSeconds: INTERVAL_SECONDS,
            },
          },
        });
      };
      const plain = planOf();
      const on = planOf({ extra: { canary: { enabled: true } } });
      const off = planOf({ canaryFront: true });
      expect(balancerCheck(plain)).toBe(kind === "traffic" ? kind : undefined);
      const servers = [
        new Server(`${work}/${kind}-a`, `${kind}a`, "127.0.1.11"),
        new Server(`${work}/${kind}-b`, `${kind}b`, "127.0.1.21"),
      ];
      const upload = (plan: DeployPlan) => {
        for (const server of servers) server.upload(plan);
      };
      upload(plain);
      for (const server of servers) await server.deploy(plain, "v1");
      const balancer = new Balancer(
        servers,
        kind === "traffic" ? "/.opscrew/balancer-check" : "/api/health",
      );
      let visitors: Visitors | undefined;
      try {
        await balancer.settled(2);
        const before = JSON.parse((await balancer.send("/who")).body).headers;
        visitors = new Visitors(balancer);

        // Turned on: one server after the other, and nobody notices.
        upload(on);
        for (const server of servers) {
          expect(await server.deploy(on, "v1")).toContain("leaves the load balancer's load");
          expect(balancer.serving).toHaveLength(2);
          expect(server.containers()).toEqual(["app", "app-proxy", "canary-front"]);
        }
        expect(visitors.lost).toEqual([]);
        // Again: nothing changes, so nothing leaves.
        for (const server of servers) {
          expect(await server.deploy(on, "v1")).not.toContain("leaves the load balancer's load");
        }

        // The visitor's address and protocol as before: theirs, then one private one.
        const first = await balancer.send("/who");
        const after = JSON.parse(first.body).headers;
        const hops = (list: string) => list.split(",").map((one) => one.trim());
        expect(hops(before["x-forwarded-for"])).toHaveLength(2);
        expect(hops(after["x-forwarded-for"])).toHaveLength(2);
        expect(hops(after["x-forwarded-for"])[0]).toBe(VISITOR);
        for (const name of ["x-forwarded-proto", "x-forwarded-host", "host"]) {
          expect(after[name], name).toEqual(before[name]);
        }
        expect(after["x-forwarded-proto"]).toBe("https");
        expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
        // The cookie beside the app's own, and only for a visitor without one.
        expect(first.headers["set-cookie"]).toHaveLength(2);
        expect(rolloutCookie(first)).toBeDefined();
        expect(rolloutCookie(await balancer.send("/who", rolloutCookie(first)))).toBeUndefined();

        // A visitor who leaves before the answer's end: no log has the address, with its token.
        const token = randomBytes(12).toString("hex");
        for (const server of servers) {
          await new Promise<void>((resolve, reject) => {
            const req = http.get(
              { host: server.address, port: 18090, path: `/slow?token=${token}`, agent: false },
              (res) => {
                res.once("data", () => {
                  res.destroy();
                  resolve();
                });
              },
            );
            req.on("error", reject);
          });
        }
        await pause(2000);
        for (const server of servers) expect(server.log("canary-front")).not.toContain(token);

        // A deploy that died while its server was out: that server's own proxy brings it back.
        const [out] = servers as [Server];
        await out.leaves(on);
        await balancer.settled(1);
        await balancer.settled(2);
        expect(visitors.lost).toEqual([]);

        // A canary at 20% on both servers.
        for (const server of servers) {
          await server.deploy(on, "v2", {
            MODE: "canary",
            CANARY_PERCENT: "20",
            _canary_run: "1.1",
          });
        }
        const cookies = await Promise.all(
          Array.from({ length: 150 }, async () => {
            const cookie = rolloutCookie(await balancer.send("/"));
            if (cookie === undefined) throw new Error("a visitor got no cookie");
            return cookie;
          }),
        );
        const shares = { v1: 0, v2: 0 };
        for (const cookie of cookies) {
          const seen = new Set<string>();
          const at = new Set<string>();
          for (let n = 0; n < 6 || at.size < 2; n += 1) {
            const answer = await balancer.send("/", cookie);
            seen.add(releaseOf(answer));
            at.add(answer.server);
          }
          expect([...seen], cookie).toHaveLength(1);
          shares[[...seen][0] as "v1" | "v2"] += 1;
        }
        // 20% of 150, give or take.
        expect(shares.v2).toBeGreaterThan(10);
        expect(shares.v2).toBeLessThan(55);

        // Taken back: within seconds nobody gets it, while the balancer goes on as before.
        const ended = Date.now();
        await Promise.all(servers.map((server) => server.endCanary(on, "1.1")));
        const back = new Set<string>();
        for (const cookie of cookies) back.add(releaseOf(await balancer.send("/", cookie)));
        expect([...back]).toEqual(["v1"]);
        expect(Date.now() - ended).toBeLessThan(30_000);
        expect(balancer.serving).toHaveLength(2);
        expect(visitors.lost).toEqual([]);

        // Turned off: the same way back.
        upload(off);
        for (const server of servers) {
          expect(await server.deploy(off, "v1")).toContain("leaves the load balancer's load");
          expect(balancer.serving).toHaveLength(2);
          expect(server.containers()).toEqual(["app", "app-proxy"]);
        }
        expect(rolloutCookie(await balancer.send("/who"))).toBeUndefined();
        expect(visitors.lost).toEqual([]);
        expect(visitors.answers).toBeGreaterThan(1000);
      } finally {
        await visitors?.stop();
        await balancer.stop();
        for (const server of servers) server.remove();
      }
    },
    1_500_000,
  );
});
