/**
 * The storage edge on Docker with the pinned images (T7605, research open point 6). The rendered
 * files run as rendered, with these changes for the test only: the project and the external
 * network get the run's names, Caddy publishes no port and is reached as `storage.example.test`
 * on the project's network, and its Caddyfile starts with `local_certs`, so its certificate comes
 * from Caddy's internal CA, which the clients trust.
 *
 * The storage root is a Docker volume's own folder on the engine's host, so the files have real
 * owners and modes: the SFTP user's (1234) and group's (4321), 0750 folders and 0640 files, which
 * Caddy reads only through `group_add`. Links are signed with `signLink` from the verifier's own
 * package. The `s3` kind runs the catalog's Garage, and the AWS CLI (pinned below, in this test
 * only) reads and writes through Caddy.
 *
 * It pulls the images, so it runs only with OPSCREW_DOCKER_TESTS=1. It removes every container,
 * network and volume it makes, and no image.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signLink } from "@opscrew/server-agent";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { docker } from "../__fixtures__/docker";
import { renderContext, serviceSpec } from "../catalog";
import { GARAGE_STORAGE, withServices } from "../catalog/__fixtures__/plans";
import { onThisComputer } from "../edge/__fixtures__/localhost";
import { IMAGES } from "../pins";
import { skipReason } from "../workflow/__fixtures__/sh";
import { renderStorageEdge, STORAGE_EDGE_NETWORK, VERIFIER_MEMORY_MB } from "./index";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the storage edge on Docker: ${reason}`);

/** The AWS CLI 2.43.7 (read from Docker Hub 2026-12-10), for this test only: never shipped. */
const AWS_CLI =
  "amazon/aws-cli:2.43.7@sha256:7c55c4b0a46756763006bc78766dcbcbb30f1642f26a5ec73b31af255bff12bd";

const RUN = randomBytes(3).toString("hex");
const PREFIX = `opscrew-t7605-${RUN}`;
const HOST = "storage.example.test";
const APP = "shop";
const SFTP_UID = 1234;
const GROUP = 4321;
const DEPLOY = 2000;

/** HTTPS requests to Caddy as JSON on stdin; each answer (or counts by status) as JSON on stdout. */
const CLIENT = `const https = require("node:https");
const { createHash } = require("node:crypto");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c)).on("end", async () => {
  const { ca, host, requests, concurrency, summary } = JSON.parse(Buffer.concat(chunks).toString());
  const agent = new https.Agent({ keepAlive: true, maxSockets: concurrency });
  const one = (r) => new Promise((resolve, reject) => {
    const options = { host, port: 443, servername: host, ca, agent, method: r.method, path: r.path, headers: r.headers };
    const req = https.request(options, (res) => {
      const hash = createHash("sha256");
      const body = [];
      let size = 0;
      res.on("data", (c) => { hash.update(c); size += c.length; if (size <= 4096) body.push(c); });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, sha256: hash.digest("hex"), body: size <= 4096 ? Buffer.concat(body).toString() : "" }));
    });
    req.setTimeout(60000, () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
  const results = [];
  let next = 0;
  const worker = async () => { while (next < requests.length) { const i = next++; results[i] = await one(requests[i]); } };
  await Promise.all(Array.from({ length: concurrency }, worker));
  agent.destroy();
  if (!summary) return process.stdout.write(JSON.stringify(results));
  const counts = {};
  for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
  process.stdout.write(JSON.stringify(counts));
});
`;

/** Stands in for the verifier: logs each request's headers as a JSON line and answers 204. */
const RECORDER = `require("node:http").createServer((req, res) => {
  process.stdout.write(JSON.stringify({ url: req.url, headers: req.headers }) + "\\n");
  res.writeHead(204).end();
}).listen(8080, "0.0.0.0", () => process.stdout.write("listening\\n"));
`;

/** Makes folders and files in the storage volume (JSON on stdin), or says which paths exist. */
const FILES = `const fs = require("node:fs");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c)).on("end", () => {
  const { dirs = [], files = [], exists = [] } = JSON.parse(Buffer.concat(chunks).toString());
  const own = (p) => { fs.chownSync(p.path, p.uid, p.gid); fs.chmodSync(p.path, p.mode); };
  for (const d of dirs) { fs.mkdirSync(d.path, { recursive: true }); own(d); }
  for (const f of files) { fs.writeFileSync(f.path, Buffer.from(f.content, "base64")); own(f); }
  process.stdout.write(JSON.stringify(exists.map((p) => fs.existsSync(p))));
});
`;

/** One answer of {@link CLIENT}. */
interface Answer {
  status: number;
  headers: Record<string, string | undefined>;
  sha256: string;
  body: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `fn`'s value once it stops throwing, retried every 2 seconds for up to `ms`. */
async function eventually<T>(fn: () => T, ms = 300_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      return fn();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await sleep(2_000);
    }
  }
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const now = () => Math.floor(Date.now() / 1000);

let work = "";
let storageRoot = "";
const volume = `${PREFIX}-root`;
const projects: string[] = [];
const containers: string[] = [];
const networks: string[] = [];

/** A file of the test's own (a script, the CA) in the work folder: its path for `--mount`. */
function workFile(name: string, content: string): string {
  writeFileSync(join(work, name), content);
  return `${work}/${name}`;
}

/** `--mount` of the work folder's `file` at `target`, read-only. */
const mount = (file: string, target: string) => [
  "--mount",
  `type=bind,source=${file},target=${target},readonly`,
];

/** Runs {@link FILES} as root on the storage volume (at `/v`), and returns what it printed. */
function inVolume(input: { dirs?: object[]; files?: object[]; exists?: string[] }): boolean[] {
  const script = workFile("files.cjs", FILES);
  return JSON.parse(
    docker(
      [
        "run",
        "--rm",
        "-i",
        "-v",
        `${volume}:/v`,
        ...mount(script, "/opt/files.cjs"),
        IMAGES.nodeAlpine.ref,
        "node",
        "/opt/files.cjs",
      ],
      { input: JSON.stringify(input) },
    ),
  );
}

/** Folders and files as the SFTP user leaves them (umask 0027), at `/v/<app>/files/<name>`. */
const asSftp = (name: string, mode: number) => ({
  path: `/v/${APP}/files/${name}`,
  uid: SFTP_UID,
  gid: GROUP,
  mode,
});
const sftpDir = (name: string) => asSftp(name, 0o750);
const sftpFile = (name: string, content: Buffer) => ({
  ...asSftp(name, 0o640),
  content: content.toString("base64"),
});

/** One rendered storage edge as a Compose project of the run, started. */
class Edge {
  readonly dir: string;
  constructor(
    readonly name: string,
    files: { path: string; content: string }[],
    /** The external network that replaces `opscrew-storage` (kind s3). */
    external?: string,
  ) {
    projects.push(name);
    this.dir = mkdtempSync(join(work, `${name}-`)).replaceAll("\\", "/");
    for (const file of files) {
      const content =
        file.path === "compose.yaml"
          ? this.forTest(file.content, external)
          : file.path === "Caddyfile"
            ? `{\n\tlocal_certs\n\tskip_install_trust\n}\n\n${file.content}`
            : file.content;
      writeFileSync(join(this.dir, file.path), content);
    }
  }

  /** The run's project name, no published port, `HOST` on the default network, the run's network. */
  private forTest(text: string, external?: string): string {
    const compose = parse(text);
    compose.name = this.name;
    const caddy = compose.services.caddy;
    delete caddy.ports;
    caddy.networks = Object.fromEntries(
      (caddy.networks as string[]).map((net) => [
        net === STORAGE_EDGE_NETWORK && external ? external : net,
        net === "default" ? { aliases: [HOST] } : {},
      ]),
    );
    // Compose makes the run's own default network: the host step makes the server's.
    delete compose.networks.default;
    if (external) compose.networks = { [external]: { external: true } };
    return stringify(compose);
  }

  get network(): string {
    return `${this.name}_default`;
  }

  compose(args: string[]): string {
    return docker(["compose", "-f", `${this.dir}/compose.yaml`, ...args], {
      cwd: this.dir,
      timeoutMs: 900_000,
    });
  }

  container(service: string): string {
    return this.compose(["ps", "-q", service]);
  }

  /** Caddy's internal root certificate, once Caddy has made it. */
  async ca(): Promise<string> {
    return eventually(() =>
      this.compose(["exec", "-T", "caddy", "cat", "/data/caddy/pki/authorities/local/root.crt"]),
    );
  }
}

/** `requests` through Caddy from a container on `edge`'s network; the answers. */
function client(edge: Edge, ca: string, requests: object[], concurrency = 1): Answer[] {
  const script = workFile("client.cjs", CLIENT);
  return JSON.parse(
    docker(
      [
        "run",
        "--rm",
        "-i",
        "--network",
        edge.network,
        ...mount(script, "/opt/client.cjs"),
        IMAGES.nodeAlpine.ref,
        "node",
        "/opt/client.cjs",
      ],
      {
        input: JSON.stringify({ ca, host: HOST, requests, concurrency, summary: false }),
        timeoutMs: 600_000,
      },
    ),
  );
}

/** {@link client} in the background with counts by status, for the load. */
function clientCounts(edge: Edge, ca: string, requests: object[]): Promise<Record<string, number>> {
  const script = workFile("client.cjs", CLIENT);
  const child = spawn(
    "docker",
    [
      "run",
      "--rm",
      "-i",
      "--network",
      edge.network,
      ...mount(script, "/opt/client.cjs"),
      IMAGES.nodeAlpine.ref,
      "node",
      "/opt/client.cjs",
    ],
    { env: { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" } },
  );
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  child.stderr.on("data", (chunk) => {
    err += chunk;
  });
  child.stdin.end(JSON.stringify({ ca, host: HOST, requests, concurrency: 16, summary: true }));
  return new Promise((resolve, reject) => {
    child.on("close", (code) =>
      code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`the load failed: ${err}`)),
    );
  });
}

/** A container's memory now, in MiB, from `docker stats`. */
function memoryMiB(container: string): number {
  const usage = docker(["stats", "--no-stream", "--format", "{{.MemUsage}}", container]);
  const match = /^([\d.]+)\s*([KMG]i?B)/.exec(usage);
  if (!match) throw new Error(`docker stats said: ${usage}`);
  const scale: Record<string, number> = { KiB: 1 / 1024, MiB: 1, GiB: 1024, kB: 1 / 1024, MB: 1 };
  return Number(match[1]) * (scale[match[2] ?? ""] ?? Number.NaN);
}

/** A GET of `path` signed with `key`, valid for `ttl` seconds. */
function link(path: string, key: { kid: string; secret: string }, ttl = 300): string {
  return signLink({ path, exp: now() + ttl, ...key });
}

describe.skipIf(reason !== undefined)("the storage edge on Docker (OPSCREW_DOCKER_TESTS=1)", () => {
  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-storage-edge-")).replaceAll("\\", "/");
    docker(["volume", "create", volume]);
    storageRoot = docker(["volume", "inspect", "-f", "{{.Mountpoint}}", volume]);
    inVolume({
      dirs: [{ path: `/v/${APP}`, uid: 0, gid: 0, mode: 0o755 }, sftpDir(""), sftpDir("sub")],
    });
  }, 600_000);

  afterAll(() => {
    const quiet = (args: string[]) => spawnSync("docker", args, { stdio: "ignore" });
    for (const container of containers) quiet(["rm", "-f", "-v", container]);
    for (const project of projects) {
      quiet(["compose", "-p", project, "down", "-v", "--remove-orphans", "--timeout", "5"]);
    }
    for (const network of networks) quiet(["network", "rm", network]);
    quiet(["volume", "rm", "-f", volume]);
    if (work !== "") rmSync(work, { recursive: true, force: true });
  }, 600_000);

  describe("sftp-links", () => {
    const key = { kid: "k1", secret: randomBytes(32).toString("hex") };
    let edge: Edge;
    let ca = "";
    const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
      client(edge, ca, [{ method, path, headers }])[0] as Answer;

    beforeAll(async () => {
      edge = new Edge(
        `${PREFIX}-links`,
        renderStorageEdge({
          kind: "sftp-links",
          app: APP,
          hostname: HOST,
          root: storageRoot,
          gid: GROUP,
          deployUid: DEPLOY,
          deployGid: DEPLOY,
        }),
      );
      mkdirSync(join(edge.dir, "keys"));
      writeFileSync(join(edge.dir, "keys", "links.keys"), `${key.kid} ${key.secret}\n`);
      edge.compose(["up", "-d", "--wait", "--wait-timeout", "600"]);
      ca = await edge.ca();
      // The first answer waits for Caddy's certificate for HOST.
      await eventually(() => expect(get("/nothing-here.txt").status).toBe(403));
    }, 900_000);

    it("serves a file uploaded into the folder at once by a valid link, with its SHA-256", () => {
      const content = randomBytes(200_000);
      inVolume({ files: [sftpFile("report.bin", content)] });
      const answer = get(link("/report.bin", key));
      expect(answer.status).toBe(200);
      expect(answer.sha256).toBe(sha256(content));
    });

    it("refuses an expired, a forged and a POST link with 403, serving nothing", () => {
      const content = randomBytes(1_000);
      inVolume({ files: [sftpFile("held.bin", content)] });
      const expired = signLink({ path: "/held.bin", exp: now() - 31, ...key });
      const forged = link("/held.bin", { kid: key.kid, secret: randomBytes(32).toString("hex") });
      const answers = client(edge, ca, [
        { method: "GET", path: expired, headers: {} },
        { method: "GET", path: forged, headers: {} },
        { method: "POST", path: link("/held.bin", key), headers: {} },
        { method: "GET", path: link("/held.bin", key).replace("/held.bin", "/report.bin") },
      ]);
      expect(answers).toHaveLength(4);
      for (const answer of answers) {
        expect(answer.status).toBe(403);
        expect(answer.sha256).not.toBe(sha256(content));
        expect(answer.body).toBe("");
      }
    });

    it("lists nothing at a link to a folder", () => {
      inVolume({ files: [sftpFile("sub/inner.txt", Buffer.from("inner"))] });
      const answer = get(link("/sub", key));
      // Caddy answers a folder with no index file 404 (no listing: `file_server` has no `browse`).
      expect(answer.status).toBe(404);
      expect(answer.body).not.toContain("inner.txt");
    });

    it("serves the file each accepted path names, as the verifier saw it raw (SC-7602)", () => {
      const named = {
        "a b.txt": randomBytes(500),
        "é.pdf": randomBytes(500),
        "x~y_z-1.txt": randomBytes(500),
      };
      // Decoys a path served undecoded would name instead.
      const decoys = { "a%20b.txt": randomBytes(500), "%C3%A9.pdf": randomBytes(500) };
      inVolume({
        files: Object.entries({ ...named, ...decoys }).map(([name, data]) => sftpFile(name, data)),
      });
      const cases: [string, Buffer][] = [
        ["/a%20b.txt", named["a b.txt"]],
        ["/%C3%A9.pdf", named["é.pdf"]],
        ["/x~y_z-1.txt", named["x~y_z-1.txt"]],
        // Double encoding is decoded once: `%2520` names the file `a%20b.txt`, never `a b.txt`.
        ["/a%2520b.txt", decoys["a%20b.txt"]],
      ];
      const answers = client(
        edge,
        ca,
        cases.map(([path]) => ({ method: "GET", path: link(path, key), headers: {} })),
      );
      cases.forEach(([path, data], i) => {
        expect(answers[i]?.status, path).toBe(200);
        expect(answers[i]?.sha256, path).toBe(sha256(data));
      });
    });

    it("sends an .html file with the four headers of FR-7615", () => {
      inVolume({ files: [sftpFile("page.html", Buffer.from("<script>alert(1)</script>"))] });
      const answer = get(link("/page.html", key));
      expect(answer.status).toBe(200);
      expect(answer.headers).toMatchObject({
        "content-security-policy": "sandbox",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "cache-control": "private",
      });
    });

    it("needs at most half the verifier's memory limit, idle and after 10,000 links (open point 4)", async () => {
      inVolume({ files: [sftpFile("small.txt", randomBytes(100))] });
      const verifier = edge.container("verifier");
      const idle = memoryMiB(verifier);
      const other = { kid: key.kid, secret: randomBytes(32).toString("hex") };
      const requests = Array.from({ length: 10_000 }, (_, i) => ({
        method: "GET",
        path: link("/small.txt", i % 2 === 0 ? key : other, 300 + (i % 300)),
        headers: {},
      }));
      const load = clientCounts(edge, ca, requests);
      const samples = [idle];
      let done = false;
      const finished = () => {
        done = true;
      };
      load.then(finished, finished);
      while (!done) {
        samples.push(memoryMiB(verifier));
        await sleep(500);
      }
      expect(await load).toEqual({ 200: 5_000, 403: 5_000 });
      const after = memoryMiB(verifier);
      const peak = Math.max(...samples, after);
      console.log(
        `[T7605] the verifier's memory (docker stats): idle ${idle.toFixed(1)} MiB, peak ${peak.toFixed(1)} MiB in ${samples.length} samples, after 10,000 links ${after.toFixed(1)} MiB; limit ${VERIFIER_MEMORY_MB} MiB`,
      );
      expect(2 * peak).toBeLessThanOrEqual(VERIFIER_MEMORY_MB);
    }, 900_000);

    it("passes Cookie, Authorization and Range on to the verifier, which reads none of them (open point 2)", async () => {
      const content = randomBytes(4_000);
      inVolume({ files: [sftpFile("ranged.bin", content)] });
      const headers = { Cookie: "session=c", Authorization: "Bearer a", Range: "bytes=0-99" };
      const signed = link("/ranged.bin", key);
      const recorder = `${PREFIX}-recorder`;
      containers.push(recorder);
      edge.compose(["stop", "verifier"]);
      let seen: { url: string; headers: Record<string, string> }[];
      try {
        docker([
          "run",
          "-d",
          "--name",
          recorder,
          "--network",
          `${edge.name}_verify`,
          "--network-alias",
          "verifier",
          ...mount(workFile("recorder.cjs", RECORDER), "/opt/recorder.cjs"),
          IMAGES.nodeAlpine.ref,
          "node",
          "/opt/recorder.cjs",
        ]);
        await eventually(() => expect(docker(["logs", recorder])).toContain("listening"));
        expect(get(signed, headers).status).toBe(206);
        seen = docker(["logs", recorder])
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line));
      } finally {
        docker(["rm", "-f", "-v", recorder]);
        edge.compose(["up", "-d", "--wait", "--wait-timeout", "600"]);
      }
      // Recorded: `uri /verify` keeps the link's own query on the request to the verifier, which
      // ignores it and reads the link from X-Forwarded-Uri alone.
      expect(seen.map((request) => request.url)).toEqual([`/verify?${signed.split("?")[1]}`]);
      const forwarded = seen[0]?.headers ?? {};
      console.log(
        `[T7605] the verifier was asked ${seen[0]?.url.split("?")[0]}?<the link's query>, with the headers ${Object.keys(forwarded).sort().join(", ")}`,
      );
      // Recorded: Caddy passes the request's own headers on, Cookie, Authorization and Range
      // included, beside X-Forwarded-Method and X-Forwarded-Uri.
      expect(forwarded).toMatchObject({
        cookie: "session=c",
        authorization: "Bearer a",
        range: "bytes=0-99",
        "x-forwarded-method": "GET",
        "x-forwarded-uri": signed,
      });
      // The verifier reads none of them: with them, a valid link is served (its range) and a forged
      // one refused, as without them.
      const served = get(signed, headers);
      expect(served.status).toBe(206);
      expect(served.sha256).toBe(sha256(content.subarray(0, 100)));
      const forged = link("/ranged.bin", { kid: key.kid, secret: randomBytes(32).toString("hex") });
      expect(get(forged, headers).status).toBe(403);
    }, 900_000);

    it("fails closed with the verifier down (open point 1)", () => {
      const content = randomBytes(1_000);
      inVolume({ files: [sftpFile("down.bin", content)] });
      edge.compose(["stop", "verifier"]);
      try {
        // Nothing on the verifier's network but Caddy: no stand-in answers for the verifier.
        const members = docker([
          "network",
          "inspect",
          "-f",
          "{{json .Containers}}",
          `${edge.name}_verify`,
        ]);
        expect(Object.keys(JSON.parse(members))).toHaveLength(1);
        const answer = get(link("/down.bin", key));
        console.log(`[T7605] Caddy's answer with the verifier down: ${answer.status}`);
        // Pinned: Caddy answers 502 when it can't reach the verifier, and serves nothing.
        expect(answer.status).toBe(502);
        expect(answer.sha256).not.toBe(sha256(content));
      } finally {
        edge.compose(["up", "-d", "--wait", "--wait-timeout", "600"]);
      }
      expect(get(link("/down.bin", key)).sha256).toBe(sha256(content));
    }, 900_000);
  });

  it("doesn't start Caddy, and creates nothing, while the files folder is missing (FR-7613)", () => {
    const missing = `${storageRoot}/missing`;
    const edge = new Edge(
      `${PREFIX}-missing`,
      renderStorageEdge({
        kind: "sftp-links",
        app: APP,
        hostname: HOST,
        root: missing,
        gid: GROUP,
        deployUid: DEPLOY,
        deployGid: DEPLOY,
      }),
    );
    const up = spawnSync(
      "docker",
      ["compose", "-f", `${edge.dir}/compose.yaml`, "up", "-d", "caddy"],
      {
        cwd: edge.dir,
        encoding: "utf8",
        env: { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" },
        timeout: 900_000,
      },
    );
    console.log(`[T7605] up with the folder missing: ${`${up.stdout}${up.stderr}`.trim()}`);
    expect(up.status).not.toBe(0);
    expect(`${up.stdout}${up.stderr}`).toMatch(/bind source path does not exist/);
    expect(edge.compose(["ps", "-q", "--status", "running"])).toBe("");
    expect(inVolume({ exists: [`/v/missing`] })).toEqual([false]);
  }, 900_000);

  describe("s3", () => {
    const external = `${PREFIX}-storage`;
    const garage = `${PREFIX}-garage`;
    const plan = onThisComputer(
      withServices([{ kind: "garage" } as never], { storage: GARAGE_STORAGE }),
    );
    const service = plan.services[0];
    if (service === undefined) throw new Error("no Garage in the plan");
    const secrets: Record<string, string> = {
      "rpc-secret": randomBytes(32).toString("hex"),
      "key-id": `GK${randomBytes(12).toString("hex")}`,
      "secret-key": randomBytes(32).toString("hex"),
    };
    const bucket = GARAGE_STORAGE.objectStorage.bucket;
    let edge: Edge;
    let caFile = "";

    beforeAll(async () => {
      const spec = serviceSpec("garage");
      const ctx = renderContext(plan, service, (name) => secrets[name] ?? "");
      const toml = spec.configFiles?.(ctx).find((f) => f.name === "garage.toml")?.content ?? "";
      const env = spec.environment(ctx);
      networks.push(external);
      docker(["network", "create", external]);
      containers.push(garage);
      docker(
        [
          "run",
          "-d",
          "--name",
          garage,
          "--network",
          external,
          "--network-alias",
          service.name,
          ...Object.keys(env).flatMap((name) => ["-e", name]),
          ...mount(workFile("garage.toml", toml), "/etc/garage.toml"),
          IMAGES.garage.ref,
          ...(spec.command?.(ctx) ?? []),
        ],
        { env: { ...process.env, ...env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" } },
      );
      await eventually(() => docker(["exec", garage, "/garage", "bucket", "info", bucket]));
      edge = new Edge(
        `${PREFIX}-s3`,
        renderStorageEdge({
          kind: "s3",
          app: APP,
          hostname: HOST,
          root: storageRoot,
          gid: GROUP,
          deployUid: DEPLOY,
          deployGid: DEPLOY,
          garageService: service.name,
        }),
        external,
      );
      edge.compose(["up", "-d", "--wait", "--wait-timeout", "600"]);
      const ca = await edge.ca();
      caFile = workFile("ca.crt", `${ca}\n`);
      // Garage answers an unsigned request once Caddy has its certificate for HOST.
      await eventually(() =>
        expect(client(edge, ca, [{ method: "GET", path: "/", headers: {} }])[0]?.status).toBe(403),
      );
    }, 900_000);

    it("keeps Host for Garage, so the AWS CLI puts, lists and gets through Caddy, and a presigned GET works with wget (open points 3 and 5)", () => {
      const object = Buffer.from(randomBytes(150_000).toString("base64"));
      const objectKey = "notes/a.txt";
      const cli = `set -eu
mkdir -p /tmp/aws
printf '[default]\\nregion = garage\\ns3 =\\n  addressing_style = path\\n' > /tmp/aws/config
export AWS_CONFIG_FILE=/tmp/aws/config
cat > /tmp/object
aws s3api put-object --bucket "$BUCKET" --key "$KEY" --body /tmp/object >/dev/null
echo "list: $(aws s3api list-objects-v2 --bucket "$BUCKET" --query 'Contents[].Key' --output text)"
aws s3api get-object --bucket "$BUCKET" --key "$KEY" /tmp/back >/dev/null
echo "get: $(sha256sum /tmp/back | cut -d ' ' -f 1)"
echo "presign: $(aws s3 presign "s3://$BUCKET/$KEY" --expires-in 300)"
`;
      const out = docker(
        [
          "run",
          "--rm",
          "-i",
          "--network",
          edge.network,
          ...["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "BUCKET", "KEY"].flatMap((n) => [
            "-e",
            n,
          ]),
          "-e",
          `AWS_ENDPOINT_URL_S3=https://${HOST}`,
          "-e",
          "AWS_CA_BUNDLE=/opt/ca.crt",
          ...mount(caFile, "/opt/ca.crt"),
          "--entrypoint",
          "sh",
          AWS_CLI,
          "-c",
          cli,
        ],
        {
          input: object.toString(),
          env: {
            ...process.env,
            AWS_ACCESS_KEY_ID: secrets["key-id"],
            AWS_SECRET_ACCESS_KEY: secrets["secret-key"],
            BUCKET: bucket,
            KEY: objectKey,
            MSYS_NO_PATHCONV: "1",
            MSYS2_ARG_CONV_EXCL: "*",
          },
          timeoutMs: 900_000,
        },
      );
      const field = (name: string) =>
        out
          .split("\n")
          .find((line) => line.startsWith(`${name}: `))
          ?.slice(name.length + 2);
      // Garage accepted each signed request through Caddy: Caddy kept the client's Host, which
      // SigV4 signs.
      expect(field("list")).toBe(objectKey);
      expect(field("get")).toBe(sha256(object));
      const presigned = field("presign") ?? "";
      console.log(`[T7605] the presigned link's form: ${presigned.split("?")[0]}?X-Amz-…`);
      expect(presigned.startsWith(`https://${HOST}/${bucket}/${objectKey}?`)).toBe(true);
      const fetched = docker(
        [
          "run",
          "--rm",
          "--network",
          edge.network,
          "-e",
          "URL",
          ...mount(caFile, "/etc/ssl/certs/ca-certificates.crt"),
          IMAGES.nodeAlpine.ref,
          "sh",
          "-c",
          'wget -q -O - "$URL" | sha256sum',
        ],
        {
          env: { ...process.env, URL: presigned, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" },
        },
      );
      expect(fetched.split(" ")[0]).toBe(sha256(object));
    }, 900_000);
  });
});
