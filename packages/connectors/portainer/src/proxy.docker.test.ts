/**
 * A real Portainer, in two parts. First, Portainer's Docker proxy against a real, throwaway Portainer CE (the pinned `IMAGES.portainer`)
 * with this computer's Docker socket mounted, set up through its API: the administrator, the local
 * environment, a standard user with access to it, and both users' access tokens.
 *
 * Through `dockerProxyTransport`:
 * - a chunked `PUT` of a 1 GiB archive into a created (never started) busybox container's volume,
 *   and a `GET` of the file back, with the same SHA-256;
 * - a Portainer stack's container (Compose labels it), stopped and started with the standard
 *   user's token; and a Compose-labelled container the administrator made, which the standard user
 *   may not stop (recorded), stopped and started with the administrator's token.
 *
 * Then the same Portainer on a throwaway Docker Swarm (a Docker of its own in a container) with a
 * stack from a Git branch, as an app's is (feature 113, T11326): a rotation's new password reaches
 * every copy while the branch's webhook goes on working, a port open for TCP and UDP at once, and
 * how the client reads an encrypted network. The branch is served by Git's own HTTP server here,
 * with a login, so this part needs Docker on Linux.
 *
 * Gated: OPSCREW_DOCKER_TESTS=1 with a running Docker daemon. Passwords and tokens are made at
 * runtime and never printed. Every container, volume, network and image the test made is removed
 * afterwards; images Docker had before are kept.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { DockerTransport } from "@opscrew/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deployBaseline, waitForDeploy } from "./apply";
import { type PortainerClient, portainerClient } from "./client";
import { inspectCertificate, type PortainerEndpoint, pinnedRequest } from "./pinned";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping Portainer's Docker proxy on Docker: ${SKIP}.`);

/** The pinned images, read from `@opscrew/iac-templates`' pins so the test never drifts. */
function pinnedRef(name: string): string {
  const pins = readFileSync(new URL("../../../iac-templates/src/pins.ts", import.meta.url), "utf8");
  const ref = new RegExp(`\\n  ${name}: \\{\\s*ref: "([^"]+)"`).exec(pins)?.[1];
  if (ref === undefined) throw new Error(`No pinned ${name} image in iac-templates' pins.ts.`);
  return ref;
}

const GIB = 1024 ** 3;
const MINUTES = 60_000;
const RUN = `opscrew-t2304-${randomBytes(4).toString("hex")}`;
const TEST_LABEL = "opscrew.test";

/** Runs `docker`; its output is returned, never shown (`docker logs` holds the setup token). */
function docker(
  args: string[],
  timeoutMs = 2 * MINUTES,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "docker",
      args,
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`docker ${args[0]} failed (exit ${String(error.code)}).`));
        else resolve({ stdout, stderr });
      },
    );
  });
}

async function dockerOut(args: string[], timeoutMs?: number): Promise<string> {
  return (await docker(args, timeoutMs)).stdout;
}

async function until<T>(what: string, ms: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(2_000);
  }
}

async function imageIds(): Promise<Set<string>> {
  const out = await dockerOut(["image", "ls", "-a", "-q", "--no-trunc"]);
  return new Set(out.split(/\s+/).filter((id) => id !== ""));
}

/** A one-entry ustar header for a regular file of `size` bytes. */
function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512);
  const field = (offset: number, length: number, value: string) =>
    header.write(value, offset, length, "ascii");
  const octal = (value: number, length: number) =>
    `${value.toString(8).padStart(length - 1, "0")}\0`;
  field(0, 100, name);
  field(100, 8, octal(0o644, 8));
  field(108, 8, octal(0, 8));
  field(116, 8, octal(0, 8));
  field(124, 12, octal(size, 12));
  field(136, 12, octal(Math.floor(Date.now() / 1000), 12));
  field(148, 8, "        ");
  field(156, 1, "0");
  field(257, 6, "ustar\0");
  field(263, 2, "00");
  let sum = 0;
  for (const byte of header) sum += byte;
  field(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return header;
}

/**
 * A tar holding `name` with `size` pseudo-random bytes (AES-CTR of zeros), made as it streams;
 * `digest` settles with the file's SHA-256 once the stream has been read.
 */
function randomTar(name: string, size: number): { body: Readable; digest: Promise<string> } {
  const hash = createHash("sha256");
  let done: (value: string) => void = () => undefined;
  const digest = new Promise<string>((resolve) => {
    done = resolve;
  });
  const cipher = createCipheriv("aes-128-ctr", randomBytes(16), randomBytes(16));
  const zeros = Buffer.alloc(1024 * 1024);
  async function* parts() {
    yield tarHeader(name, size);
    for (let left = size; left > 0; left -= zeros.length) {
      const part = cipher.update(left >= zeros.length ? zeros : zeros.subarray(0, left));
      hash.update(part);
      yield part;
    }
    done(hash.digest("hex"));
    const padding = (512 - (size % 512)) % 512;
    yield Buffer.alloc(padding + 1024);
  }
  return { body: Readable.from(parts(), { objectMode: false }), digest };
}

/** The size and SHA-256 of the regular file named `name` in a streamed tar. */
async function tarFile(body: Readable, name: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let found: number | undefined;
  let buffer: Buffer = Buffer.alloc(0);
  let remaining = 0;
  let skip = 0;
  let hashing = false;
  for await (const chunk of body) {
    buffer = buffer.length === 0 ? (chunk as Buffer) : Buffer.concat([buffer, chunk as Buffer]);
    for (;;) {
      if (remaining > 0) {
        const take = Math.min(remaining, buffer.length);
        if (hashing) hash.update(buffer.subarray(0, take));
        remaining -= take;
        buffer = buffer.subarray(take);
        if (remaining > 0) break;
        continue;
      }
      if (skip > 0) {
        const take = Math.min(skip, buffer.length);
        skip -= take;
        buffer = buffer.subarray(take);
        if (skip > 0) break;
        continue;
      }
      if (buffer.length < 512) break;
      const header = buffer.subarray(0, 512);
      buffer = buffer.subarray(512);
      if (header.every((byte) => byte === 0)) continue;
      const entry = header.toString("ascii", 0, 100).replace(/\0.*$/s, "");
      const size = Number.parseInt(header.toString("ascii", 124, 136).replace(/\0.*$/s, ""), 8);
      const type = String.fromCharCode(header[156] ?? 0);
      hashing = (type === "0" || type === "\0") && entry === name;
      if (hashing) found = size;
      remaining = size;
      skip = (512 - (size % 512)) % 512;
    }
  }
  if (found === undefined) throw new Error(`The archive has no ${name}.`);
  return { bytes: found, sha256: hash.digest("hex") };
}

/** Reads a whole answer as JSON (or `undefined` when it is empty). */
async function json(body: Readable): Promise<unknown> {
  const parts: Buffer[] = [];
  for await (const chunk of body) parts.push(chunk as Buffer);
  const text = Buffer.concat(parts).toString("utf8");
  return text === "" ? undefined : JSON.parse(text);
}

async function dockerCall(
  transport: DockerTransport,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  const response = await transport.request({
    method,
    path,
    ...(body !== undefined && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  return { status: response.status, json: await json(response.body) };
}

async function running(transport: DockerTransport, id: string): Promise<boolean> {
  const inspected = await dockerCall(transport, "GET", `/containers/${id}/json`);
  expect(inspected.status).toBe(200);
  return (inspected.json as { State: { Running: boolean } }).State.Running;
}

/**
 * Sets up a fresh Portainer whose port 9443 Docker `published` on this computer: the administrator,
 * the environment of the Docker it runs on, a standard user with access to it, and both tokens.
 */
async function setUpPortainer(
  published: string,
  readLogs: () => Promise<{ stdout: string; stderr: string }>,
): Promise<{
  endpoint: PortainerEndpoint;
  environmentId: number;
  admin: PortainerClient;
  standard: PortainerClient;
}> {
  const port = published.trim().split(":").pop();
  const url = `https://127.0.0.1:${port}`;
  const certificate = await until("Portainer's certificate", 2 * MINUTES, () =>
    inspectCertificate(url),
  );
  const endpoint: PortainerEndpoint = { url, certFingerprint: certificate.fingerprint };
  const request = pinnedRequest(endpoint);
  /** One setup call; only the status is ever reported (answers may hold password hashes). */
  const api = async (
    method: "GET" | "POST" | "PUT",
    path: string,
    what: string,
    init: { json?: unknown; form?: Record<string, string>; headers?: Record<string, string> },
  ): Promise<Record<string, unknown>> => {
    const headers: Record<string, string> = { Accept: "application/json", ...init.headers };
    let body: string | undefined;
    if (init.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.json);
    } else if (init.form !== undefined) {
      const boundary = `opscrew-${randomBytes(12).toString("hex")}`;
      headers["Content-Type"] = `multipart/form-data; boundary=${boundary}`;
      body = `${Object.entries(init.form)
        .map(
          ([name, value]) =>
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        )
        .join("")}--${boundary}--\r\n`;
    }
    const response = await request({
      method,
      path,
      headers,
      timeoutMs: MINUTES,
      ...(body !== undefined && { body }),
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Portainer refused to ${what} (HTTP ${response.status}).`);
    }
    return response.body === "" ? {} : (JSON.parse(response.body) as Record<string, unknown>);
  };
  await until("Portainer's API", 2 * MINUTES, () =>
    api("GET", "/api/system/status", "report its status", {}),
  );

  // A fresh Portainer: the administrator (with the setup token, when this version prints one).
  const logs = await readLogs();
  const setupToken = /^\s*setup_token=([0-9a-f]{16,})\b/m.exec(
    `${logs.stdout}\n${logs.stderr}`,
  )?.[1];
  const adminPassword = randomBytes(24).toString("base64url");
  await api("POST", "/api/users/admin/init", "initialise the administrator", {
    json: { Username: "admin", Password: adminPassword },
    ...(setupToken !== undefined && { headers: { "X-Setup-Token": setupToken } }),
  });
  const session = async (username: string, password: string) => {
    const auth = await api("POST", "/api/auth", "log in", {
      json: { Username: username, Password: password },
    });
    return { Authorization: `Bearer ${String(auth.jwt)}` };
  };
  const adminSession = await session("admin", adminPassword);
  const environment = await api("POST", "/api/endpoints", "add the local environment", {
    form: { Name: "local", EndpointCreationType: "1" },
    headers: adminSession,
  });
  const environmentId = Number(environment.Id);
  const adminToken = await api("POST", "/api/users/1/tokens", "create the admin's token", {
    json: { description: RUN, password: adminPassword },
    headers: adminSession,
  });
  const admin = portainerClient(endpoint, String(adminToken.rawAPIKey));

  // A standard user (role 2) with access to the environment, and that user's own token.
  const standardPassword = randomBytes(24).toString("base64url");
  const adminKey = { "X-API-Key": String(adminToken.rawAPIKey) };
  const user = await api("POST", "/api/users", "create the standard user", {
    json: { Username: "standard", Password: standardPassword, Role: 2 },
    headers: adminKey,
  });
  await api("PUT", `/api/endpoints/${environmentId}`, "give the standard user access", {
    json: { UserAccessPolicies: { [String(user.Id)]: { RoleId: 0 } } },
    headers: adminKey,
  });
  const standardToken = await api(
    "POST",
    `/api/users/${String(user.Id)}/tokens`,
    "create the standard user's token",
    {
      json: { description: RUN, password: standardPassword },
      headers: await session("standard", standardPassword),
    },
  );
  const standard = portainerClient(endpoint, String(standardToken.rawAPIKey));
  return { endpoint, environmentId, admin, standard };
}

describe.skipIf(SKIP !== undefined)("Portainer's Docker proxy on Docker", () => {
  const portainerImage = pinnedRef("portainer");
  const busybox = pinnedRef("busybox");
  let imagesBefore = new Set<string>();
  let environmentId = 0;
  let admin: PortainerClient;
  let standard: PortainerClient;
  const stackName = `${RUN}-stack`;

  beforeAll(async () => {
    imagesBefore = await imageIds();
    await docker(["pull", "-q", portainerImage], 10 * MINUTES);
    await docker(["pull", "-q", busybox], 10 * MINUTES);
    await docker([
      "run",
      "-d",
      "--name",
      RUN,
      "--label",
      `${TEST_LABEL}=${RUN}`,
      "-p",
      "127.0.0.1::9443",
      "-v",
      "/var/run/docker.sock:/var/run/docker.sock",
      "-v",
      `${RUN}-data:/data`,
      portainerImage,
    ]);
    ({ environmentId, admin, standard } = await setUpPortainer(
      await dockerOut(["port", RUN, "9443/tcp"]),
      () => docker(["logs", RUN]),
    ));
  }, 15 * MINUTES);

  afterAll(async () => {
    const remove = async (args: string[]) => {
      await docker(args).catch(() => undefined);
    };
    for (const label of [`${TEST_LABEL}=${RUN}`, `com.docker.compose.project=${stackName}`]) {
      const ids = (await dockerOut(["ps", "-aq", "--filter", `label=${label}`]).catch(() => ""))
        .split(/\s+/)
        .filter((id) => id !== "");
      if (ids.length > 0) await remove(["rm", "-f", "-v", ...ids]);
    }
    const volumes = (
      await dockerOut(["volume", "ls", "-q", "--filter", `name=${RUN}`]).catch(() => "")
    )
      .split(/\s+/)
      .filter((name) => name !== "");
    if (volumes.length > 0) await remove(["volume", "rm", "-f", ...volumes]);
    await remove(["network", "rm", `${stackName}_default`]);
    const added = [...(await imageIds())].filter((id) => !imagesBefore.has(id));
    if (added.length > 0) await remove(["image", "rm", "-f", ...added]);
  }, 5 * MINUTES);

  it(
    "writes 1 GiB chunked into a created container's volume and reads it back, same SHA-256",
    async () => {
      const transport = standard.dockerProxyTransport(environmentId, undefined);
      const volume = `${RUN}-volume`;
      const created = await dockerCall(transport, "POST", "/volumes/create", {
        Name: volume,
        Labels: { [TEST_LABEL]: RUN },
      });
      // Docker answers 201; Portainer's proxy rewrites the volume answer (with its access control) as 200.
      expect(created.status).toBe(200);
      const container = await dockerCall(
        transport,
        "POST",
        `/containers/create?name=${RUN}-carrier`,
        {
          Image: busybox,
          Cmd: ["true"],
          Labels: { [TEST_LABEL]: RUN },
          HostConfig: { Mounts: [{ Type: "volume", Source: volume, Target: "/data" }] },
        },
      );
      expect(container.status).toBe(201);
      const id = (container.json as { Id: string }).Id;

      const tar = randomTar("data/blob", GIB);
      let started = Date.now();
      const put = await transport.request({
        method: "PUT",
        path: `/containers/${id}/archive?path=%2F`,
        headers: { "Content-Type": "application/x-tar" },
        body: tar.body,
      });
      const putBody = await json(put.body).catch(() => undefined);
      expect(put.status, JSON.stringify(putBody)).toBe(200);
      const written = await tar.digest;
      const putSeconds = (Date.now() - started) / 1000;

      started = Date.now();
      const get = await transport.request({
        method: "GET",
        path: `/containers/${id}/archive?path=%2Fdata%2Fblob`,
      });
      expect(get.status).toBe(200);
      const read = await tarFile(get.body, "blob");
      const getSeconds = (Date.now() - started) / 1000;
      expect(read).toEqual({ bytes: GIB, sha256: written });
      console.log(
        `1 GiB through Portainer's proxy: PUT ${putSeconds.toFixed(1)} s, GET ${getSeconds.toFixed(1)} s.`,
      );
    },
    20 * MINUTES,
  );

  it(
    "stops and starts a stack's container with the standard user's token",
    async () => {
      const stack = await standard.createStringStack(environmentId, {
        name: stackName,
        compose: `services:\n  app:\n    image: ${busybox}\n    command: ["sleep", "3600"]\n`,
        env: [],
      });
      const transport = standard.dockerProxyTransport(environmentId, undefined);
      const filters = encodeURIComponent(
        JSON.stringify({ label: [`com.docker.compose.project=${stackName}`] }),
      );
      const id = await until("the stack's container", 3 * MINUTES, async () => {
        const list = await dockerCall(
          transport,
          "GET",
          `/containers/json?all=1&filters=${filters}`,
        );
        return (list.json as { Id: string; State: string }[]).find(
          (item) => item.State === "running",
        )?.Id;
      });
      expect((await dockerCall(transport, "POST", `/containers/${id}/stop?t=1`)).status).toBe(204);
      expect(await running(transport, id)).toBe(false);
      expect((await dockerCall(transport, "POST", `/containers/${id}/start`)).status).toBe(204);
      expect(await running(transport, id)).toBe(true);
      expect(await standard.removeStack(stack.id, environmentId)).toBe("removed");
    },
    10 * MINUTES,
  );

  it(
    "needs the administrator's token for a Compose-labelled container the standard user did not create",
    async () => {
      const adminTransport = admin.dockerProxyTransport(environmentId, undefined);
      const project = `${RUN}-other`;
      const created = await dockerCall(
        adminTransport,
        "POST",
        `/containers/create?name=${project}-app-1`,
        {
          Image: busybox,
          Cmd: ["sleep", "3600"],
          Labels: {
            [TEST_LABEL]: RUN,
            "com.docker.compose.project": project,
            "com.docker.compose.service": "app",
            "com.docker.compose.container-number": "1",
            "com.docker.compose.oneoff": "False",
          },
        },
      );
      expect(created.status).toBe(201);
      const id = (created.json as { Id: string }).Id;
      expect((await dockerCall(adminTransport, "POST", `/containers/${id}/start`)).status).toBe(
        204,
      );

      const refused = await dockerCall(
        standard.dockerProxyTransport(environmentId, undefined),
        "POST",
        `/containers/${id}/stop?t=1`,
      );
      console.log(
        `A standard user's stop of a container it did not create: HTTP ${refused.status}.`,
      );
      expect(refused.status).toBe(403);
      expect(await running(adminTransport, id)).toBe(true);

      expect((await dockerCall(adminTransport, "POST", `/containers/${id}/stop?t=1`)).status).toBe(
        204,
      );
      expect(await running(adminTransport, id)).toBe(false);
      expect((await dockerCall(adminTransport, "POST", `/containers/${id}/start`)).status).toBe(
        204,
      );
      expect(await running(adminTransport, id)).toBe(true);
    },
    5 * MINUTES,
  );
});

/** Asks `host:port` once over TCP or UDP and answers what it says. */
function ask(protocol: "tcp" | "udp", host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    if (protocol === "tcp") {
      const socket = connect(port, host);
      socket.setTimeout(5_000, () => socket.destroy(new Error("no answer")));
      socket.on("error", reject);
      socket.once("data", (text) => {
        socket.destroy();
        resolve(text.toString("utf8"));
      });
      return;
    }
    const socket = createSocket("udp4");
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("no answer"));
    }, 5_000);
    socket.on("error", reject);
    socket.once("message", (text) => {
      clearTimeout(timer);
      socket.close();
      resolve(text.toString("utf8"));
    });
    socket.send("who", port, host);
  });
}

/** Serves the bare repositories below `root` over HTTP with Git's own server, to one login only. */
function gitServer(root: string, login: { username: string; password: string }): http.Server {
  const expected = `Basic ${Buffer.from(`${login.username}:${login.password}`).toString("base64")}`;
  return http.createServer((req, res) => {
    if (req.headers.authorization !== expected) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' }).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://git");
    const git = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        REMOTE_USER: login.username,
        REQUEST_METHOD: req.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
      },
    });
    req.pipe(git.stdin);
    const parts: Buffer[] = [];
    git.stdout.on("data", (part: Buffer) => parts.push(part));
    git.on("close", () => {
      const answer = Buffer.concat(parts);
      const split = answer.indexOf("\r\n\r\n");
      const headers = Object.fromEntries(
        answer
          .subarray(0, split)
          .toString("latin1")
          .split("\r\n")
          .map((line) => [
            line.slice(0, line.indexOf(":")),
            line.slice(line.indexOf(":") + 1).trim(),
          ]),
      );
      const { Status: status = "200", ...rest } = headers;
      res.writeHead(Number.parseInt(status, 10), rest).end(answer.subarray(split + 4));
    });
  });
}

describe.skipIf(SKIP !== undefined)("Portainer's stacks on a Docker Swarm", () => {
  const NAME = `${RUN}-swarm`;
  const STACK = "opscrew-shop";
  const BRANCH = "refs/heads/opscrew-deploy";
  const SECRET = "OPSCREW_SVC_DB_PASSWORD";
  const login = { username: "opscrew", password: randomBytes(18).toString("hex") };
  const webhookId = randomUUID();
  const wait = { now: Date.now, sleep, intervalMs: 1_000, timeoutMs: 5 * MINUTES };
  let work = "";
  let server: http.Server;
  let gateway = "";
  let address = "";
  let endpoint: PortainerEndpoint;
  let environmentId = 0;
  let admin: PortainerClient;

  const inSwarm = (...args: string[]) =>
    dockerOut(["exec", NAME, "docker", ...args], 10 * MINUTES).then((out) => out.trim());
  const git = (args: string[], input = "") =>
    execFileSync("git", args, {
      cwd: join(work, "shop.git"),
      encoding: "utf8",
      input,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "OpsCrew Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "OpsCrew Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    }).trim();
  /** Puts `compose` on the deploy branch, as a deploy does. */
  function push(compose: string): void {
    const blob = git(["hash-object", "-w", "--stdin"], compose);
    const tree = git(["mktree"], `100644 blob ${blob}\tcompose.yaml\n`);
    git(["update-ref", BRANCH, git(["commit-tree", tree, "-m", "deploy"])]);
  }

  /**
   * Answers over TCP and UDP on one port, with the address the question came from. The ports are in
   * the form `renderSwarmStack` gives `publicPorts`.
   */
  const ECHO = [
    'const answer = (from) => "from " + from.replace("::ffff:", "");',
    'require("net").createServer((s) => { s.on("error", () => {}); s.end(answer(s.remoteAddress)); }).listen(27015);',
    'const udp = require("dgram").createSocket("udp4");',
    'udp.on("message", (_, from) => udp.send(answer(from.address), from.port, from.address)).bind(27015);',
    'process.on("SIGTERM", () => process.exit(0));',
  ].join(" ");
  const ports = (published: number, mode: "host" | "ingress") =>
    ["tcp", "udp"].map((protocol) => ({ target: 27015, published, protocol, mode }));
  const compose = (version: string) =>
    // JSON is YAML too.
    JSON.stringify({
      version: "3.8",
      services: {
        app: {
          image: pinnedRef("alpine"),
          command: ["sleep", "3600"],
          init: true,
          environment: {
            VERSION: version,
            DATABASE_URL: `postgresql://app:\${${SECRET}}@db:5432/app`,
            OTHER: "${OTHER}",
          },
          networks: ["edge"],
          deploy: {
            replicas: 2,
            update_config: { parallelism: 1, delay: "2s", order: "start-first" },
          },
        },
        ...Object.fromEntries(
          (["host", "ingress"] as const).map((mode, n) => [
            mode,
            {
              image: pinnedRef("nodeAlpine"),
              command: ["node", "-e", ECHO],
              ports: ports(27015 + n, mode),
              networks: ["edge"],
              deploy: { replicas: 1, update_config: { order: "stop-first" } },
            },
          ]),
        ),
      },
      networks: { edge: { driver: "overlay", driver_opts: { encrypted: "true" } } },
    });

  beforeAll(async () => {
    await docker(["network", "create", NAME]);
    gateway = (
      await dockerOut([
        "network",
        "inspect",
        "--format",
        "{{(index .IPAM.Config 0).Gateway}}",
        NAME,
      ])
    ).trim();
    await docker(
      [
        ...["run", "--detach", "--name", NAME, "--network", NAME, "--privileged"],
        ...["--memory", "3g", "--env", "DOCKER_TLS_CERTDIR=", "--publish", "127.0.0.1::9443"],
        pinnedRef("dockerDind"),
      ],
      10 * MINUTES,
    );
    await until("Docker in the container", 2 * MINUTES, () => inSwarm("info"));
    address = (await dockerOut(["exec", NAME, "hostname", "-i"])).trim().split(/\s+/)[0] ?? "";
    await inSwarm("swarm", "init", "--advertise-addr", address);
    await inSwarm(
      ...["run", "--detach", "--name", "portainer", "--publish", "9443:9443"],
      ...["--volume", "/var/run/docker.sock:/var/run/docker.sock"],
      pinnedRef("portainer"),
    );
    ({ endpoint, environmentId, admin } = await setUpPortainer(
      await dockerOut(["port", NAME, "9443/tcp"]),
      () => docker(["exec", NAME, "docker", "logs", "portainer"]),
    ));

    work = mkdtempSync(join(tmpdir(), "opscrew-portainer-git-"));
    execFileSync("git", ["init", "-q", "--bare", join(work, "shop.git")]);
    server = gitServer(work, login);
    await new Promise<void>((resolve) => server.listen(0, gateway, resolve));
  }, 15 * MINUTES);
  afterAll(async () => {
    server?.closeAllConnections();
    server?.close();
    if (work !== "") rmSync(work, { recursive: true, force: true });
    await docker(["rm", "--force", "--volumes", NAME]).catch(() => undefined);
    await docker(["network", "rm", NAME]).catch(() => undefined);
  }, 5 * MINUTES);

  const serverPort = () => (server.address() as { port: number }).port;
  const settings = (password: string) => ({
    repositoryUrl: `http://${gateway}:${serverPort()}/shop.git`,
    referenceName: BRANCH,
    composeFile: "compose.yaml",
    authentication: login,
    webhookId,
    env: [
      { name: SECRET, value: password },
      { name: "OTHER", value: "kept" },
    ],
  });
  /** The variables of the app's service, and of each of its running copies. */
  async function variables(): Promise<{ service: string[]; copies: string[][] }> {
    const list = async (...args: string[]) => JSON.parse(await inSwarm(...args)) as string[];
    const format = "{{json .Spec.TaskTemplate.ContainerSpec.Env}}";
    const ids = (
      await inSwarm("ps", "--quiet", "--filter", `label=com.docker.swarm.service.name=${STACK}_app`)
    ).split("\n");
    return {
      service: await list("service", "inspect", "--format", format, `${STACK}_app`),
      copies: await Promise.all(
        ids
          .filter((id) => id !== "")
          .map((id) => list("inspect", "--format", "{{json .Config.Env}}", id)),
      ),
    };
  }
  const has = (env: string[], version: string, password: string) =>
    env.includes(`VERSION=${version}`) &&
    env.includes(`DATABASE_URL=postgresql://app:${password}@db:5432/app`) &&
    env.includes("OTHER=kept");
  /** Waits until both copies run on `version` and `password`, and no other copy does. */
  const running = (version: string, password: string) =>
    until(`two copies of ${version}`, 4 * MINUTES, async () => {
      const { service, copies } = await variables();
      return (
        (has(service, version, password) &&
          copies.length === 2 &&
          copies.every((env) => has(env, version, password))) ||
        undefined
      );
    });
  /** Asks Portainer to deploy the branch, as the deploy workflow does; the status it answers. */
  const callWebhook = async () =>
    (
      await pinnedRequest(endpoint)({
        method: "POST",
        path: `/api/stacks/webhooks/${webhookId}`,
        headers: {},
        timeoutMs: MINUTES,
      })
    ).status;
  const deploy = () =>
    until("Portainer's webhook", 3 * MINUTES, async () =>
      (await callWebhook()) === 204 ? true : undefined,
    );

  let stackId = 0;
  it(
    "gives every copy a rotation's new password from the same version, and the webhook goes on",
    async () => {
      const [first, second] = [randomBytes(16).toString("hex"), randomBytes(16).toString("hex")];
      push(compose("v1"));
      const swarmId = (await admin.swarmInfo(environmentId)).id;
      const created = await admin.createSwarmGitStack(environmentId, swarmId, {
        name: STACK,
        ...settings(first),
      });
      stackId = created.id;
      await waitForDeploy(
        { client: admin, wait, again: "the test" },
        created,
        { kind: "new" },
        STACK,
      );
      await running("v1", first);
      expect((await admin.listStacks(environmentId)).map(({ name }) => name)).toContain(STACK);
      push(compose("v2"));
      await deploy();
      await running("v2", first);
      const before = await admin.getStack(stackId);

      // The rotation, as `applyStackPlan` sends it: the settings with the new Env, then a redeploy.
      const baseline = await deployBaseline(admin, stackId);
      await admin.updateGitStack(stackId, environmentId, { ...settings(second), prune: true });
      await sleep(10_000);
      // Saving alone deploys nothing.
      expect(has((await variables()).service, "v2", first)).toBe(true);
      const { referenceName, authentication, env } = settings(second);
      const started = await admin.redeployGitStack(stackId, environmentId, {
        referenceName,
        authentication,
        env,
        prune: true,
      });
      await waitForDeploy({ client: admin, wait, again: "the test" }, started, baseline, STACK);
      await running("v2", second);
      const states = await admin.swarmStackState(environmentId, STACK, { first, second });
      expect(states.find(({ name }) => name === `${STACK}_app`)).toMatchObject({
        replicas: 2,
        holds: ["second"],
      });

      // Portainer still follows the branch, and a later deploy keeps the new password.
      const after = await admin.getStack(stackId);
      expect(after?.autoUpdate).toEqual(before?.autoUpdate);
      expect(after?.autoUpdate).toMatchObject({ webhook: true });
      expect(after?.gitConfig).toEqual(before?.gitConfig);
      expect(after?.gitConfig).toMatchObject({ referenceName: BRANCH, authenticated: true });
      expect(after?.envKeys).toEqual(before?.envKeys);
      push(compose("v3"));
      await deploy();
      await running("v3", second);
    },
    20 * MINUTES,
  );

  it(
    "opens one port for TCP and UDP at once, on the node itself or through the Swarm",
    async () => {
      const services = await admin.listSwarmServices(environmentId);
      const from: Record<string, string> = {};
      for (const [mode, port] of [
        ["host", 27015],
        ["ingress", 27016],
      ] as const) {
        const name = `${STACK}_${mode}`;
        const spec = JSON.parse(
          await inSwarm(
            "service",
            "inspect",
            "--format",
            "{{json .Spec.EndpointSpec.Ports}}",
            name,
          ),
        ) as { Protocol: string; PublishedPort: number; PublishMode: string }[];
        expect(spec.map((p) => `${p.PublishedPort}/${p.Protocol} ${p.PublishMode}`).sort()).toEqual(
          [`${port}/tcp ${mode}`, `${port}/udp ${mode}`],
        );
        expect(services.find((service) => service.name === name)?.publishedPortSpecs).toEqual(
          expect.arrayContaining([
            { port, protocol: "tcp" },
            { port, protocol: "udp" },
          ]),
        );
        for (const protocol of ["tcp", "udp"] as const) {
          from[`${mode}/${protocol}`] = await until(`${mode} ${protocol}`, 2 * MINUTES, () =>
            ask(protocol, address, port),
          );
        }
      }
      console.log("Who a service sees behind each kind of port:", JSON.stringify(from), gateway);
      // Published on the node, a service sees who asks; through the Swarm, the Swarm's own address.
      expect(from["host/tcp"]).toBe(`from ${gateway}`);
      expect(from["host/udp"]).toBe(`from ${gateway}`);
      expect(from["ingress/tcp"]).not.toBe(`from ${gateway}`);
      expect(from["ingress/udp"]).not.toBe(`from ${gateway}`);
    },
    10 * MINUTES,
  );

  it("creates a volume as a stack's own", { timeout: 2 * MINUTES }, async () => {
    const name = `${STACK}_snapshots`;
    const mine = { name, project: STACK };
    // Portainer on Docker's socket: Docker ignores the node each call names.
    const { swarmNodeId = "" } = await admin.dockerInfo(environmentId);
    const node = await admin.swarmNodeName(environmentId, swarmNodeId);
    await admin.createStackVolume(environmentId, { name, stack: STACK, node });
    expect(await admin.listVolumes(environmentId)).toContainEqual(mine);
    // One that exists keeps its label.
    await admin.createStackVolume(environmentId, { name, stack: "another", node });
    expect(await admin.listVolumes(environmentId)).toContainEqual(mine);
    expect(await admin.removeVolume(environmentId, name, node)).toBe("removed");
    expect(await admin.removeVolume(environmentId, name, node)).toBe("absent");
  });

  it("tells when a service was created, and how many tasks it asks for", {
    timeout: 2 * MINUTES,
  }, async () => {
    const [service] = await admin.listSwarmServices(environmentId);
    expect(service?.replicas).toBeGreaterThan(0);
    const age = Date.now() - Date.parse(service?.createdAt ?? "");
    expect(age).toBeGreaterThan(0);
    expect(age).toBeLessThan(60 * MINUTES);
  });

  it("reads that the stack's network is encrypted", { timeout: 2 * MINUTES }, async () => {
    expect(await admin.networkInspect(environmentId, `${STACK}_edge`, undefined)).toMatchObject({
      encrypted: true,
    });
    expect(
      (await admin.networkInspect(environmentId, "ingress", undefined))?.encrypted,
    ).toBeUndefined();
  });
});
