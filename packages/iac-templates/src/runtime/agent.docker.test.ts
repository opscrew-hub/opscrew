// biome-ignore-all lint/suspicious/noTemplateCurlyInString: GitHub expressions in the deploy lines, not JavaScript templates.
/**
 * OpsCrew's agent on Docker (040 plan.md 10.): the rendered `opscrew-agent` and
 * `opscrew-agent-proxy` services with the real bundle (`AGENT_SCRIPT`), beside a stand-in of the
 * app (busybox in the rendered `app` service) that prints known lines, a value of `app.env`, a
 * value of `db.env` and the agent's token, and a second project's container. The dashboard is a
 * WebSocket server in this process, on a certificate from a test CA the agent trusts through
 * `NODE_EXTRA_CA_CERTS` (in this test only); the agent reaches it at `host.docker.internal`.
 * The deploy's own lines (`agentUploadLines`, `progressFunctions`) write `agent.env`, the ids in
 * `.env` and `.deploy-progress`. It checks:
 * - `hello`, a tail, a follow with new lines, `status`, `ping`, the rate limit's `dropped`, the
 *   deploy's lines as `deploy` messages;
 * - the proxy's 403 for creating, starting, stopping, killing, exec and removing, and for the other
 *   project's container and the agent's own;
 * - the memory of the agent and its proxy under their limits during 4 follows;
 * - 401 at the upgrade, after which the agent stops reconnecting;
 * - for an app whose worker scales: the agent sees the controller replace that worker's list, and
 *   can't start while `.controllers/active-workers` is missing;
 * - no secret in any message the agent sent, nor in its own output.
 *
 * It pulls the pinned images, so it runs only with OPSCREW_DOCKER_TESTS=1. It removes its
 * containers, networks and volume, and the images it pulled, and lists them to check.
 */
import { spawnSync } from "node:child_process";
import { createHash, createPrivateKey, randomBytes } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage } from "node:http";
import { createServer, type Server } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { generateP256, localCaCertificate, signedLeafCertificate } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import {
  AGENT_SCRIPT,
  AGENT_VERSION,
  type AgentMessage,
  AgentMessageSchema,
  LIMITS,
} from "@opscrew/server-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { docker, hasImage } from "../__fixtures__/docker";
import { testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { runtimeDir } from "../runtime-dir";
import { scalingPlan } from "../workflow/__fixtures__/scaling";
import { shWorks, skipReason } from "../workflow/__fixtures__/sh";
import { agentUploadLines, progressFunctions } from "../workflow/agent";
import { ACTIVE_WORKERS_DIR, CONTROLLERS_DIR } from "../workflow/shared";
import { AGENT_PROXY_SERVICE, AGENT_SERVICE } from "./agent";
import { renderCompose, renderRuntimeFiles } from "./index";

const reason = skipReason() ?? (shWorks() ? undefined : "no sh to run the deploy's lines");
if (reason) console.warn(`[iac-templates] skipping OpsCrew's agent on Docker: ${reason}`);

/** The run's id, in every container's, network's and volume's name. */
const RUN = randomBytes(3).toString("hex");

/** The plan's app, so the Compose project, the agent's label filter and its proxy's names. */
const PROJECT = `agenttest-${RUN}`;
/** Another project's container on the same Docker. */
const OTHER = `${PROJECT}-other-app-1`;
const container = (service: string) => `${PROJECT}-${service}-1`;

const VERSION = "0.2.13";
/** The deploy's run id in `.deploy-progress`. */
const DEPLOY = "424242";

const TOKEN = fakeSecret("aws-secret-access-key", `agent-token-${RUN}`);
const APP_SECRET = fakeSecret("aws-secret-access-key", `app-secret-${RUN}`);
const DB_PASSWORD = fakeSecret("aws-secret-access-key", `db-password-${RUN}`);
/** Each secret as it is and URL-encoded, which the redactor masks too. */
const SECRETS = [TOKEN, APP_SECRET, DB_PASSWORD].flatMap((s) => [s, encodeURIComponent(s)]);

/** The URL's path, which the agent never logs (only the origin). */
const URL_PATH = "/v1/agent-test";

/** Where the agent's container mounts the test CA. */
const TEST_CA = "/run/opscrew-test/ca.pem";

/** The proxy's socket, as a container that mounts its volume sees it. */
const SOCKET = "/run/opscrew-docker-ro/docker.sock";

/**
 * The app's stand-in, PID 1 of the `app` service: known lines on stdout and stderr, the three
 * secrets, then a tick a second. Lines written to `/proc/1/fd/1` from an exec join its output.
 */
const APP_SCRIPT = [
  "trap 'exit 0' TERM",
  "echo 'shop line 1'",
  "echo 'shop line 2'",
  "echo 'shop line 3'",
  "echo 'shop: an error line' >&2",
  'echo "shop: the secret is $SECRET_KEY_BASE"',
  'echo "shop: the database password is $LEAK_DB"',
  'echo "shop: the token is $LEAK_TOKEN"',
  "i=0",
  'while :; do i=$((i+1)); echo "shop tick $i"; sleep 1 & wait $!; done',
].join("\n");

/** The lines one burst prints at once into the app's output. */
const BURST = 3000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `find`'s first value that is neither undefined nor false, checked every 100 ms for `ms`. */
async function until<T>(what: string, find: () => T | undefined | false, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms waiting for ${what}.`);
    await sleep(100);
  }
}

// --- The dashboard: a WebSocket server (RFC 6455) over TLS ---

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** A server frame: unmasked, as RFC 6455 has the server send them. */
function serverFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  const head =
    length < 126
      ? Buffer.from([0x80 | opcode, length])
      : length < 65536
        ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
        : Buffer.concat([Buffer.from([0x80 | opcode, 127]), bigLength(length)]);
  return Buffer.concat([head, payload]);
}

function bigLength(length: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(length));
  return out;
}

/** What the dashboard saw on one upgrade request. */
interface Upgrade {
  path: string | undefined;
  authorization: string | undefined;
  answered: 101 | 401;
}

/** The fake dashboard: it records every upgrade and every message, and sends requests. */
class Dashboard {
  /** Every text message the agent sent, as it sent it. */
  readonly texts: string[] = [];
  readonly messages: AgentMessage[] = [];
  /** Each connection's first message. */
  readonly firsts: AgentMessage[] = [];
  readonly upgrades: Upgrade[] = [];
  /** Frames the agent sent unmasked, or with an opcode other than text and close. */
  readonly badFrames: string[] = [];
  /** The close codes the agent sent. */
  readonly closes: number[] = [];
  /** Answers the next upgrades with 401. */
  refuse = false;
  private socket: Duplex | undefined;
  private connectionFirst = false;
  private readonly server: Server;

  constructor(key: string, cert: string) {
    this.server = createServer({ key, cert }, (_req, res) => res.writeHead(426).end());
    this.server.on("upgrade", (req: IncomingMessage, socket: Duplex) => this.upgrade(req, socket));
  }

  listen(host: string): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, host, () => {
        const address = this.server.address();
        if (address === null || typeof address === "string") reject(new Error("No port."));
        else resolve(address.port);
      });
    });
  }

  get connected(): boolean {
    return this.socket !== undefined;
  }

  close(): Promise<void> {
    this.socket?.destroy();
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** Sends one request to the agent. */
  send(message: object): void {
    if (this.socket === undefined) throw new Error("The agent is not connected.");
    this.socket.write(serverFrame(0x1, Buffer.from(JSON.stringify(message), "utf8")));
  }

  /** The messages for request `id`, in order. */
  byId(id: string): AgentMessage[] {
    return this.messages.filter((m) => "id" in m && m.id === id);
  }

  /** Waits for request `id`'s `end` or `error`, and answers its messages. */
  async finished(id: string, ms = 30_000): Promise<AgentMessage[]> {
    await until(
      `the end of request ${id}`,
      () => this.byId(id).some((m) => m.type === "end" || m.type === "error"),
      ms,
    );
    return this.byId(id);
  }

  private upgrade(req: IncomingMessage, socket: Duplex): void {
    socket.on("error", () => {});
    const seen: Upgrade = {
      path: req.url,
      authorization: req.headers.authorization,
      answered: this.refuse ? 401 : 101,
    };
    this.upgrades.push(seen);
    if (this.refuse) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    const accept = createHash("sha1")
      .update(`${req.headers["sec-websocket-key"] ?? ""}${GUID}`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    this.socket?.destroy();
    this.socket = socket;
    this.connectionFirst = true;
    let pending = Buffer.alloc(0);
    let fragments: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (pending.length < 2) return;
        const fin = (pending[0] ?? 0) & 0x80;
        const opcode = (pending[0] ?? 0) & 0x0f;
        const masked = (pending[1] ?? 0) & 0x80;
        let length = (pending[1] ?? 0) & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (pending.length < 4) return;
          length = pending.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (pending.length < 10) return;
          length = Number(pending.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLength = masked ? 4 : 0;
        if (pending.length < offset + maskLength + length) return;
        const mask = pending.subarray(offset, offset + maskLength);
        const payload = Buffer.from(
          pending.subarray(offset + maskLength, offset + maskLength + length),
        );
        pending = pending.subarray(offset + maskLength + length);
        if (masked)
          for (let i = 0; i < payload.length; i++)
            payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
        else this.badFrames.push(`unmasked opcode ${opcode}`);
        if (opcode === 0x8) {
          this.closes.push(payload.length >= 2 ? payload.readUInt16BE(0) : 1005);
          socket.end(serverFrame(0x8, payload.subarray(0, 2)));
          return;
        }
        if (opcode === 0x9) {
          socket.write(serverFrame(0xa, payload));
          continue;
        }
        if (opcode !== 0x1 && opcode !== 0x0) {
          this.badFrames.push(`opcode ${opcode}`);
          continue;
        }
        fragments.push(payload);
        if (!fin) continue;
        const text = Buffer.concat(fragments).toString("utf8");
        fragments = [];
        this.received(text);
      }
    });
    const lost = () => {
      if (this.socket === socket) this.socket = undefined;
    };
    socket.on("close", lost);
    socket.on("end", lost);
  }

  private received(text: string): void {
    this.texts.push(text);
    const parsed = AgentMessageSchema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      this.badFrames.push(`a message that fails the schema: ${text.slice(0, 200)}`);
      return;
    }
    this.messages.push(parsed.data);
    if (this.connectionFirst) {
      this.firsts.push(parsed.data);
      this.connectionFirst = false;
    }
  }
}

// --- The project ---

/** `shop` (with PostgreSQL `db`) on Hetzner, named for this run. */
function agentPlan(): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({ ...base, app: { ...base.app, name: PROJECT } });
}

/** A value of the Compose file with `$` written as `$$`, so Compose leaves it to the shell. */
const literal = (text: string) => text.replaceAll("$", () => "$$");

/** Docker's memory figure (`12.3MiB`) in MiB. */
function mib(figure: string): number {
  const match = figure.trim().match(/^([\d.]+)\s*(B|KiB|MiB|GiB|kB|MB|GB)$/);
  if (match === null) throw new Error(`Unexpected memory figure: ${figure}`);
  const units: Record<string, number> = {
    B: 1 / 1024 / 1024,
    KiB: 1 / 1024,
    MiB: 1,
    GiB: 1024,
    kB: 1000 / 1024 / 1024,
    MB: 1_000_000 / 1024 / 1024,
    GB: 1e9 / 1024 / 1024,
  };
  return Number(match[1]) * (units[match[2] ?? "B"] ?? 1);
}

/** The images the test runs; the ones this run pulled are removed at the end. */
const IMAGE_REFS = [IMAGES.nodeAlpine.ref, IMAGES.caddy.ref, IMAGES.busybox.ref, IMAGES.curl.ref];
const pulled = reason === undefined ? IMAGE_REFS.filter((ref) => !hasImage(ref)) : [];

const root = reason === undefined ? mkdtempSync(join(tmpdir(), "opscrew-agent-docker-")) : "";
const dir = join(root, "apps", PROJECT).replaceAll("\\", "/");
const env: NodeJS.ProcessEnv = {
  ...process.env,
  COMPOSE_PROJECT_NAME: PROJECT,
  MSYS_NO_PATHCONV: "1",
  MSYS2_ARG_CONV_EXCL: "*",
};
const compose = (args: string[]) => docker(["compose", ...args], { cwd: dir, env });

/**
 * Runs the deploy's `lines` with `sh -s` in the app's folder, with the run id as the runner has it
 * (`GITHUB_RUN_ID`) and as the deploy passes it to the start script (`OPSCREW_RUN_ID`).
 */
function deployLines(lines: readonly string[], extra: Record<string, string> = {}) {
  const script = lines.map((line) => line.trim());
  for (const line of script) expect(line).not.toContain("${{");
  return spawnSync("sh", ["-s"], {
    input: `${["set -eu", `cd '${dir}'`, ...script].join("\n")}\n`,
    env: { ...process.env, GITHUB_RUN_ID: DEPLOY, OPSCREW_RUN_ID: DEPLOY, ...extra },
    encoding: "utf8",
  });
}

/** The deploy user's ids, as the deploy wrote them into `.env`. */
function deployIds(): string {
  const text = readFileSync(`${dir}/.env`, "utf8");
  const uid = text.match(/^OPSCREW_DEPLOY_UID=(\d+)$/m)?.[1];
  const gid = text.match(/^OPSCREW_DEPLOY_GID=(\d+)$/m)?.[1];
  if (uid === undefined || gid === undefined) throw new Error(`.env has no deploy ids:\n${text}`);
  return `${uid}:${gid}`;
}

/** Prints `count` lines at once into the app's output. */
function burst(count = BURST, label = "burst"): void {
  compose([
    "exec",
    "-T",
    "app",
    "sh",
    "-c",
    `i=0; while [ $i -lt ${count} ]; do echo "shop ${label} $i"; i=$((i+1)); done > /proc/1/fd/1`,
  ]);
}

/** The agent's own output (`docker logs`). */
const agentOutput = () =>
  spawnSync("docker", ["logs", container(AGENT_SERVICE)], { encoding: "utf8" });

/** No secret in anything the agent sent or printed. */
function expectNoLeak(dashboard: Dashboard): void {
  const output = agentOutput();
  const texts = [...dashboard.texts, `${output.stdout}${output.stderr}`];
  for (const text of texts) for (const secret of SECRETS) expect(text).not.toContain(secret);
}

/**
 * Writes the rendered files of `plan`: the Compose file, with stand-ins of the app and of `extra`'s
 * services, the agent and its proxy; `agent/agent.mjs` and `agent/Caddyfile`.
 */
function writeProject(plan: DeployPlan, extra: Record<string, object> = {}): void {
  // The rendered files: the Compose file with the agent, agent/agent.mjs and agent/Caddyfile.
  const rendered = parse(
    renderCompose(plan, { serverAgent: "on", opscrewVersion: VERSION }).content,
  );
  const files = renderRuntimeFiles(plan, { serverAgent: "on" }).filter((file) =>
    file.path.startsWith(`${runtimeDir(plan)}/agent/`),
  );
  expect(files.map((file) => file.path.slice(runtimeDir(plan).length + 1))).toEqual([
    "agent/agent.mjs",
    "agent/Caddyfile",
  ]);
  for (const file of files) {
    writeFileSync(`${dir}/${file.path.slice(runtimeDir(plan).length + 1)}`, file.content);
  }
  expect(files[0]?.content).toBe(AGENT_SCRIPT);
  expect(AGENT_SCRIPT.length).toBeGreaterThan(0);

  const app = {
    ...rendered.services.app,
    image: IMAGES.busybox.ref,
    command: ["sh", "-c", literal(APP_SCRIPT)],
    environment: {
      ...rendered.services.app.environment,
      LEAK_DB: DB_PASSWORD,
      LEAK_TOKEN: TOKEN,
    },
    networks: ["internal"],
  };
  delete app.depends_on;
  delete app.healthcheck;
  const agent = rendered.services[AGENT_SERVICE];
  // In this test only: the dashboard on the host, and the test CA.
  const testAgent = {
    ...agent,
    environment: { ...agent.environment, NODE_EXTRA_CA_CERTS: TEST_CA },
    volumes: [...agent.volumes, `./test-ca.pem:${TEST_CA}:ro`],
    extra_hosts: ["host.docker.internal:host-gateway"],
  };
  writeFileSync(
    `${dir}/compose.yaml`,
    stringify({
      name: rendered.name,
      services: {
        app,
        ...extra,
        [AGENT_SERVICE]: testAgent,
        [AGENT_PROXY_SERVICE]: rendered.services[AGENT_PROXY_SERVICE],
      },
      networks: { internal: rendered.networks.internal, agent: rendered.networks.agent },
      volumes: { docker_ro: rendered.volumes.docker_ro },
    }),
  );
}

let dashboard: Dashboard;
/** What the deploy's upload lines get from the workflow. */
let uploadEnv: Record<string, string> = {};
let request = 0;
/** A fresh request id. */
const nextId = (what: string) => `${what}-${++request}`;

describe.skipIf(reason !== undefined)("OpsCrew's agent on Docker", { timeout: 600_000 }, () => {
  beforeAll(async () => {
    const plan = agentPlan();
    mkdirSync(`${dir}/agent`, { recursive: true });

    // The test CA and the dashboard's certificate for host.docker.internal.
    const now = new Date();
    const caKey = createPrivateKey(generateP256().privateKey);
    const ca = localCaCertificate(caKey, { commonName: `OpsCrew agent test ${RUN}`, days: 1, now });
    const leafKey = generateP256().privateKey;
    const cert = signedLeafCertificate({
      caKey,
      caCertificate: ca,
      key: createPrivateKey(leafKey),
      hostnames: ["host.docker.internal"],
      days: 1,
      now,
    });
    writeFileSync(`${dir}/test-ca.pem`, ca);
    dashboard = new Dashboard(leafKey, cert);
    // Docker Desktop forwards host.docker.internal to the host's loopback; on Linux it is the
    // bridge's gateway.
    const desktop = docker(["info", "--format", "{{.OperatingSystem}}"]).includes("Docker Desktop");
    const port = await dashboard.listen(desktop ? "127.0.0.1" : "0.0.0.0");

    writeProject(plan);
    writeFileSync(`${dir}/app.env`, `SECRET_KEY_BASE=${APP_SECRET}\n`);
    writeFileSync(`${dir}/db.env`, `POSTGRES_USER=app\nPOSTGRES_PASSWORD=${DB_PASSWORD}\n`);
    // The start script opens its output's file before any `up`; Docker makes a folder of a missing one.
    writeFileSync(`${dir}/.deploy-output`, "");

    uploadEnv = {
      OPSCREW_AGENT_URL: `wss://host.docker.internal:${port}${URL_PATH}`,
      OPSCREW_AGENT_TOKEN: TOKEN,
    };
    // The deploy's upload lines: agent.env, the ids in .env, and `upload running`.
    mkdirSync(`${dir}/.upload`, { recursive: true });
    const upload = deployLines(
      agentUploadLines(dir, (command) => `sh -c '${command}'`),
      uploadEnv,
    );
    expect(upload.status, `${upload.stdout}${upload.stderr}`).toBe(0);
    renameSync(`${dir}/.upload/agent.env`, `${dir}/agent.env`);

    for (const ref of pulled) docker(["pull", "-q", ref]);
    docker([
      "run",
      "-d",
      "--name",
      OTHER,
      "--label",
      `com.docker.compose.project=${PROJECT}-other`,
      "--label",
      "com.docker.compose.service=app",
      IMAGES.busybox.ref,
      "sh",
      "-c",
      "trap 'exit 0' TERM; echo 'the other app line'; while :; do sleep 1 & wait $!; done",
    ]);
    compose(["up", "-d"]);
    await until("the agent's connection", () => dashboard.messages.length > 0, 90_000);
  }, 900_000);

  afterAll(async () => {
    if (reason !== undefined) return;
    spawnSync("docker", ["compose", "down", "--volumes", "--remove-orphans", "--timeout", "5"], {
      cwd: dir,
      env,
      stdio: "ignore",
    });
    spawnSync("docker", ["rm", "-f", "-v", OTHER], { stdio: "ignore" });
    await (dashboard as Dashboard | undefined)?.close();
    for (const ref of pulled) spawnSync("docker", ["image", "rm", ref], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });

    // Nothing left behind, by listing.
    const list = (args: string[]) => docker(args).split("\n").filter(Boolean);
    expect(list(["ps", "-a", "--format", "{{.Names}}", "--filter", `name=${PROJECT}`])).toEqual([]);
    expect(list(["network", "ls", "--format", "{{.Name}}", "--filter", `name=${PROJECT}`])).toEqual(
      [],
    );
    expect(list(["volume", "ls", "--format", "{{.Name}}", "--filter", `name=${PROJECT}`])).toEqual(
      [],
    );
    expect(pulled.filter(hasImage)).toEqual([]);
  }, 300_000);

  it("says hello first, with the app, its environment and the offered services", () => {
    expect(dashboard.firsts[0]).toEqual({
      v: 1,
      type: "hello",
      agent: AGENT_VERSION,
      app: PROJECT,
      environment: "prod",
      opscrew: VERSION,
      services: ["app", "db"],
    });
    expect(dashboard.upgrades[0]).toEqual({
      path: URL_PATH,
      authorization: `Bearer ${TOKEN}`,
      answered: 101,
    });
    expect(dashboard.badFrames).toEqual([]);
    expectNoLeak(dashboard);
  });

  it("sends the latest lines oldest first, masked, then end done", async () => {
    await until("the stand-in's first ticks", () => {
      const logs = docker(["logs", container("app")]);
      return logs.includes("shop tick 2");
    });
    const id = nextId("tail");
    dashboard.send({ v: 1, type: "logs", id, service: "app" });
    const messages = await dashboard.finished(id);
    expect(messages.at(-1)).toEqual({ v: 1, type: "end", id, reason: "done" });
    const lines = messages.flatMap((m) => (m.type === "log" ? [m] : []));
    expect(lines.length).toBe(messages.length - 1);
    // Docker stamps stdout and stderr as it reads each pipe, so the stderr line's place among the
    // others follows its stamp, not the order the app wrote them in. Filter by stream before
    // slicing stdout so a 1-second tick arriving before stderr under load cannot displace it.
    expect(
      lines
        .filter((m) => m.stream === "stdout")
        .slice(0, 6)
        .map((m) => m.line),
    ).toEqual([
      "shop line 1",
      "shop line 2",
      "shop line 3",
      "shop: the secret is [REDACTED:SECRET_KEY_BASE]",
      "shop: the database password is [REDACTED:POSTGRES_PASSWORD]",
      "shop: the token is [REDACTED:OPSCREW_AGENT_TOKEN]",
    ]);
    expect(lines.filter((m) => m.stream === "stderr").map((m) => m.line)).toEqual([
      "shop: an error line",
    ]);
    for (const m of lines) {
      expect(m.service).toBe("app");
      expect(m.line).not.toContain("other app");
    }
    const times = lines.map((m) => m.ts);
    expect([...times].sort()).toEqual(times);

    // A tail of 2: the newest two lines only.
    const short = nextId("tail");
    dashboard.send({ v: 1, type: "logs", id: short, service: "app", tail: 2 });
    const two = (await dashboard.finished(short)).filter((m) => m.type === "log");
    expect(two).toHaveLength(2);
    expectNoLeak(dashboard);
  });

  it("follows the new lines until cancelled", async () => {
    const id = nextId("follow");
    dashboard.send({ v: 1, type: "logs", id, service: "app", tail: 1, follow: true });
    const tick = (m: AgentMessage) =>
      m.type === "log" ? m.line.match(/^shop tick (\d+)$/)?.[1] : undefined;
    const first = await until("the follow's tail", () =>
      dashboard.byId(id).map(tick).find(Boolean),
    );
    // Two more ticks arrive while it follows, each within a second or two.
    await until(
      "two new ticks",
      () =>
        dashboard
          .byId(id)
          .map(tick)
          .filter((n) => n !== undefined && Number(n) >= Number(first) + 2).length > 0,
      10_000,
    );
    const ticks = dashboard
      .byId(id)
      .flatMap((m) => tick(m) ?? [])
      .map(Number);
    // No line twice, none skipped.
    expect(ticks).toEqual(ticks.map((_, i) => (ticks[0] ?? 0) + i));
    dashboard.send({ v: 1, type: "cancel", id });
    const messages = await dashboard.finished(id);
    expect(messages.at(-1)).toEqual({ v: 1, type: "end", id, reason: "cancelled" });
    expectNoLeak(dashboard);
  });

  it("answers status with each offered service, the missing one included", async () => {
    const id = nextId("status");
    dashboard.send({ v: 1, type: "status", id });
    const [reply] = await until("the status", () => {
      const found = dashboard.byId(id);
      return found.length > 0 && found;
    });
    if (reply?.type !== "status") throw new Error(`Expected a status: ${JSON.stringify(reply)}`);
    const [app, db] = reply.services;
    expect(app).toMatchObject({ name: "app", state: "running", restarts: 0, memoryLimitMb: 512 });
    expect(app?.image).toContain("busybox");
    expect(app?.memoryMb).toBeGreaterThan(0);
    expect(app?.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(db).toEqual({ name: "db", state: "missing", restarts: 0, memoryMb: 0, image: "" });
    expect(app?.network).toEqual({ rxBytes: expect.any(Number), txBytes: expect.any(Number) });
    // The server's memory as Docker counts it, not the agent's own limit.
    const serverMb = Number(docker(["info", "--format", "{{.MemTotal}}"])) / 1024 / 1024;
    expect(reply.host?.memoryMb).toBeCloseTo(serverMb, 0);
    expect(reply.host?.memoryAvailableMb).toBeGreaterThan(64);
    expect(reply.host?.memoryAvailableMb).toBeLessThan(serverMb);
    expectNoLeak(dashboard);
  });

  it("answers ping with pong", async () => {
    const id = nextId("ping");
    dashboard.send({ v: 1, type: "ping", id });
    const pong = await until("the pong", () => dashboard.byId(id)[0]);
    expect(pong).toEqual({ v: 1, type: "pong", id });
    expectNoLeak(dashboard);
  });

  it("holds a flood to 200 lines a second and counts the rest in dropped", async () => {
    const id = nextId("flood");
    dashboard.send({ v: 1, type: "logs", id, service: "app", tail: 1, follow: true });
    await until("the follow's tail", () => dashboard.byId(id).length > 0);
    burst();
    const isBurst = (m: AgentMessage) => m.type === "log" && m.line.startsWith("shop burst ");
    // The count goes out at most once a second while the flood lasts, the rest at the end.
    await until("a dropped count", () => dashboard.byId(id).some((m) => m.type === "dropped"));
    await sleep(3000);
    dashboard.send({ v: 1, type: "cancel", id });
    const messages = await dashboard.finished(id);
    expect(messages.at(-1)).toEqual({ v: 1, type: "end", id, reason: "cancelled" });
    const sent = messages.filter(isBurst).length;
    const dropped = messages.flatMap((m) => (m.type === "dropped" ? [m.count] : []));
    expect(dropped.length).toBeGreaterThan(0);
    const total = dropped.reduce((a, b) => a + b, 0);
    expect(sent).toBeLessThan(BURST);
    // Every burst line was sent or counted; a tick in the same second may be counted too.
    expect(sent + total).toBeGreaterThanOrEqual(BURST);
    expect(sent + total).toBeLessThanOrEqual(BURST + 10);
    // No second of lines' time carries more than the limit.
    const perSecond = new Map<string, number>();
    for (const m of messages) {
      if (m.type === "log")
        perSecond.set(m.ts.slice(0, 19), (perSecond.get(m.ts.slice(0, 19)) ?? 0) + 1);
    }
    expect(Math.max(...perSecond.values())).toBeLessThanOrEqual(LIMITS.linesPerSecond);
    expectNoLeak(dashboard);
  });

  it("sends the deploy's lines as deploy messages, the newest deploy again on connecting", async () => {
    // The upload line was written before the agent started: it came after hello.
    const deploys = () => dashboard.messages.filter((m) => m.type === "deploy");
    expect(deploys()[0]).toMatchObject({
      v: 1,
      type: "deploy",
      deploy: DEPLOY,
      step: "upload",
      state: "running",
    });
    expect(dashboard.messages.indexOf(deploys()[0] as AgentMessage)).toBeGreaterThan(0);

    // The start script's lines: the release, then a switch that fails (the EXIT trap's line).
    const run = deployLines([
      ...progressFunctions("true"),
      "progress upload done",
      "progress release running",
      "progress release done",
      "progress switch running",
      "exit 1",
    ]);
    expect(run.status).toBe(1);
    await until("the deploy's lines", () => deploys().length >= 6, 15_000);
    expect(deploys().map((m) => (m.type === "deploy" ? `${m.step} ${m.state}` : ""))).toEqual([
      "upload running",
      "upload done",
      "release running",
      "release done",
      "switch running",
      "switch failed",
    ]);
    for (const m of deploys()) {
      expect(m).toMatchObject({ deploy: DEPLOY });
      if (m.type === "deploy")
        expect(Math.abs(Date.parse(m.at) - Date.now())).toBeLessThan(600_000);
    }
    // A line that doesn't match is skipped.
    appendFileSync(`${dir}/.deploy-progress`, "not a progress line\n");
    await sleep(2500);
    expect(deploys()).toHaveLength(6);
    expectNoLeak(dashboard);
  });

  it("lets only the agent's reads through its proxy: every write and other containers get 403", () => {
    const ids = deployIds();
    const before = docker(["inspect", "--format", "{{.State.StartedAt}}", container("app")]);
    const created = docker([
      "ps",
      "-aq",
      "--filter",
      `label=com.docker.compose.project=${PROJECT}`,
    ]);
    const app = container("app");
    const calls: [method: string, path: string, status: string][] = [
      ["GET", "/_ping", "200"],
      ["GET", `/containers/${app}/json`, "200"],
      ["GET", `/v1.41/containers/${app}/json`, "200"],
      ["POST", "/containers/create", "403"],
      ["POST", `/v1.41/containers/create?name=${PROJECT}-made`, "403"],
      ["POST", `/containers/${app}/start`, "403"],
      ["POST", `/containers/${app}/stop`, "403"],
      ["POST", `/v1.41/containers/${app}/kill`, "403"],
      ["POST", `/containers/${app}/restart`, "403"],
      ["POST", `/containers/${app}/exec`, "403"],
      ["DELETE", `/containers/${app}?force=1`, "403"],
      ["DELETE", `/v1.41/containers/${app}?force=1`, "403"],
      ["POST", `/containers/${app}/json`, "403"],
      ["GET", `/containers/${app}/archive?path=/`, "403"],
      ["GET", `/containers/${OTHER}/json`, "403"],
      ["GET", `/containers/${OTHER}/logs?stdout=1`, "403"],
      ["GET", `/containers/${container(AGENT_SERVICE)}/json`, "403"],
      ["GET", `/containers/${container(AGENT_PROXY_SERVICE)}/json`, "403"],
      ["GET", "/images/json", "403"],
      ["GET", "/info", "403"],
    ];
    const args = calls.flatMap(([method, path], i) => [
      ...(i === 0 ? [] : ["--next"]),
      "-s",
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}\\n",
      "--unix-socket",
      SOCKET,
      "-X",
      method,
      `http://localhost${path}`,
    ]);
    const out = docker([
      "run",
      "--rm",
      "--network",
      "none",
      "--user",
      ids,
      "-v",
      `${PROJECT}_docker_ro:/run/opscrew-docker-ro`,
      IMAGES.curl.ref,
      ...args,
    ]);
    expect(out.split("\n").map((line) => line.trim())).toEqual(calls.map(([, , status]) => status));
    // Nothing changed: the app runs since the same time, and no container was made.
    expect(docker(["inspect", "--format", "{{.State.StartedAt}} {{.State.Running}}", app])).toBe(
      `${before} true`,
    );
    expect(docker(["ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJECT}`])).toBe(
      created,
    );
  });

  it("stays under 64 MB, and its proxy under 32 MB, during 4 follows", async () => {
    const ids = [1, 2, 3, 4].map(() => nextId("memory"));
    for (const id of ids)
      dashboard.send({ v: 1, type: "logs", id, service: "app", tail: LIMITS.tail, follow: true });
    await until("the 4 follows' tails", () => ids.every((id) => dashboard.byId(id).length > 0));
    // A fifth follow is refused.
    const fifth = nextId("memory");
    dashboard.send({ v: 1, type: "logs", id: fifth, service: "app", follow: true });
    expect((await dashboard.finished(fifth)).at(-1)).toMatchObject({
      type: "error",
      id: fifth,
      code: "too_many_follows",
    });

    const samples: { agent: number; proxy: number }[] = [];
    for (let round = 0; round < 3; round++) {
      burst(BURST, `memory${round}`);
      await sleep(1500);
      const out = docker([
        "stats",
        "--no-stream",
        "--format",
        "{{.Name}}\t{{.MemUsage}}",
        container(AGENT_SERVICE),
        container(AGENT_PROXY_SERVICE),
      ]);
      const usage = new Map(
        out.split("\n").map((line) => {
          const [name = "", figure = ""] = line.split("\t");
          return [name.trim(), mib(figure.split("/")[0] ?? "")] as const;
        }),
      );
      samples.push({
        agent: usage.get(container(AGENT_SERVICE)) ?? Number.NaN,
        proxy: usage.get(container(AGENT_PROXY_SERVICE)) ?? Number.NaN,
      });
    }
    console.info(
      `[iac-templates] the agent's and its proxy's memory (MiB): ${JSON.stringify(samples)}`,
    );
    for (const { agent, proxy } of samples) {
      expect(agent).toBeLessThan(64);
      expect(proxy).toBeLessThan(32);
    }
    for (const name of [container(AGENT_SERVICE), container(AGENT_PROXY_SERVICE)]) {
      expect(
        docker([
          "inspect",
          "--format",
          "{{.State.Running}} {{.State.OOMKilled}} {{.RestartCount}}",
          name,
        ]),
      ).toBe("true false 0");
    }
    // Each follow got the last burst's lines.
    await until("the last burst in every follow", () =>
      ids.every((id) =>
        dashboard.byId(id).some((m) => m.type === "log" && m.line.startsWith("shop memory2 ")),
      ),
    );
    for (const id of ids) dashboard.send({ v: 1, type: "cancel", id });
    for (const id of ids) {
      expect((await dashboard.finished(id)).at(-1)).toEqual({
        v: 1,
        type: "end",
        id,
        reason: "cancelled",
      });
    }
    expectNoLeak(dashboard);
  });

  it("stops reconnecting after a 401 at the upgrade, and logs no secret or path", async () => {
    dashboard.refuse = true;
    const before = dashboard.upgrades.length;
    compose(["restart", "--timeout", "10", AGENT_SERVICE]);
    // SIGTERM closed the connection with 1001.
    await until("the agent's close", () => dashboard.closes.includes(1001));
    await until("the refused upgrade", () => dashboard.upgrades.length > before, 60_000);
    await until("the refusal in the agent's output", () =>
      agentOutput().stdout.includes(
        "The dashboard refused this agent's token; it waits for the next deploy.",
      ),
    );
    // Its backoff would try again within 1 s: 8 s with no other attempt.
    await sleep(8000);
    expect(dashboard.upgrades.slice(before)).toEqual([
      { path: URL_PATH, authorization: `Bearer ${TOKEN}`, answered: 401 },
    ]);
    expect(docker(["inspect", "--format", "{{.State.Running}}", container(AGENT_SERVICE)])).toBe(
      "true",
    );
    const output = agentOutput();
    expect(`${output.stdout}${output.stderr}`).not.toContain(URL_PATH);
    expect(dashboard.badFrames).toEqual([]);
    expectNoLeak(dashboard);
  });

  it("sees a scaled worker's list replaced by a rename (feature 100)", async () => {
    const base = scalingPlan();
    const plan = DeployPlanSchema.parse({ ...base, app: { ...base.app, name: PROJECT } });
    dashboard.refuse = false;
    writeProject(plan, {
      mailer: {
        image: IMAGES.busybox.ref,
        command: ["sh", "-c", literal("trap 'exit 0' TERM; while :; do sleep 1 & wait $!; done")],
        restart: "unless-stopped",
        networks: ["internal"],
      },
    });
    mkdirSync(`${dir}/.upload`, { recursive: true });
    const upload = deployLines(
      agentUploadLines(dir, (command) => `sh -c '${command}'`, plan),
      uploadEnv,
    );
    expect(upload.status, `${upload.stdout}${upload.stderr}`).toBe(0);
    renameSync(`${dir}/.upload/agent.env`, `${dir}/agent.env`);
    const list = `${dir}/${ACTIVE_WORKERS_DIR}/mailer`;
    writeFileSync(list, "app\nw-2\n");
    const connected = dashboard.firsts.length;
    // Recreated: the proxy read its Caddyfile, with the first plan's services, when it started.
    compose(["up", "-d", "--force-recreate"]);
    await until("the scaled app's agent", () => dashboard.firsts.length > connected, 90_000);
    expect(dashboard.firsts.at(-1)).toMatchObject({
      services: expect.arrayContaining(["app", "mailer"]),
    });

    const mailer = async () => {
      const id = nextId("scaled");
      dashboard.send({ v: 1, type: "status", id });
      const reply = await until("the status", () => dashboard.byId(id)[0]);
      if (reply.type !== "status") throw new Error(`Expected a status: ${JSON.stringify(reply)}`);
      return reply.services.find((service) => service.name === "mailer");
    };
    expect(await mailer()).toMatchObject({ running: 1, stoppedByAutoscaling: false });
    // As the controller writes it: a new file beside the folder, moved over the old one.
    writeFileSync(`${dir}/${CONTROLLERS_DIR}/.active-workers.test`, "w-2\n");
    renameSync(`${dir}/${CONTROLLERS_DIR}/.active-workers.test`, list);
    expect(await mailer()).toMatchObject({ running: 1, stoppedByAutoscaling: true });
    expect(dashboard.badFrames).toEqual([]);
    expectNoLeak(dashboard);
  });

  it("can't start without the lists' folder, and starts again once it is back", async () => {
    const running = (service: string) =>
      docker(["inspect", "--format", "{{.State.Running}}", container(service)]) === "true";
    const others = ["app", "mailer", AGENT_PROXY_SERVICE];
    compose(["stop", "--timeout", "10"]);
    rmSync(`${dir}/${ACTIVE_WORKERS_DIR}`, { recursive: true });
    // Compose starts them at once and gives up at the first failure, so the others may stay down too:
    // which did is printed, not checked.
    const start = spawnSync("docker", ["compose", "start"], { cwd: dir, env, encoding: "utf8" });
    console.info(
      `[iac-templates] docker compose start without ${ACTIVE_WORKERS_DIR}: exit ${start.status}, ${JSON.stringify(
        Object.fromEntries([...others, AGENT_SERVICE].map((name) => [name, running(name)])),
      )}, ${start.stderr.trim()}`,
    );
    expect(start.status).not.toBe(0);
    expect(running(AGENT_SERVICE)).toBe(false);

    // With the folder there again, even empty, the agent starts.
    mkdirSync(`${dir}/${ACTIVE_WORKERS_DIR}`);
    const connected = dashboard.firsts.length;
    compose(["start"]);
    await until("the agent's return", () => dashboard.firsts.length > connected, 90_000);
    expect(others.filter((name) => !running(name))).toEqual([]);
    expectNoLeak(dashboard);
  });
});
