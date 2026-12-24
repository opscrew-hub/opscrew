/**
 * Feature 089 (T8912): typed config-edit in both runtimes, in containers.
 *
 * - **Docker:** the rendered typed-mode `game-agent.mjs` runs in `IMAGES.nodeAlpine` as uid 1000
 *   with a read-only root. A temp data folder holding Arma Reforger's `armar-server.json` is
 *   bind-mounted at `/game-data`, the recovery folder at `/game-config-recovery`.
 * - **Native:** a Debian bookworm container gets `nodejs` and `sudo` from apt, a `deploy` user and
 *   the game user `gamesrv-test`. The rendered native script is installed root-owned with its bounds
 *   in `/etc/opscrew/game-agent/test`, and the data helper at
 *   `/usr/local/libexec/opscrew-linuxgsm-data-test` and the sudoers file exactly as the
 *   `game-agent` step writes them (`nativeAgentFiles`). Its credentials and action log are in
 *   `/srv/apps/test`, as the unit's are. The agent's typed route runs as `deploy` and reaches
 *   `armar-server.json` in `/srv/gamesrv/test/serverfiles` only through sudo and the helper, as the
 *   game user.
 *
 * In each, the runner (`__fixtures__/game-config-runner.mjs`) calls the agent's handler for a
 * read, a patch, a stale patch, a rollback, and a patch onto a file another uid owns. After each
 * step the test checks the file's bytes (so every byte outside the patched spans), its owner and
 * mode, that no temp file is left, and that no fixture secret is in any reply or audit line. Then it
 * reads, patches and rolls back one file of each format #565 added (T8917).
 *
 * It pulls the pinned images, so it runs only with OPSCREW_DOCKER_TESTS=1. It removes its
 * containers and temp folders, pass or fail, and the images it pulled.
 */
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  linuxGsmHomeDir,
  linuxGsmSudoersPath,
  linuxGsmUser,
  nativeAgentFiles,
} from "@opscrew/connector-ssh-host";
import { expandFakeSecrets, fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, GAME_CONFIG_FORMATS } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { noWebProcessPlan, testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { FORMAT_FILES, FORMAT_SECRETS } from "./__fixtures__/game-config-formats";
import { renderGameAgentBounds, renderGameAgentFiles } from "./game-agent";
import { renderNativeGameAgentScript } from "./native-game-agent-script";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  if (info.status !== 0 || info.stdout.trim() !== "linux") {
    return "no Docker engine for Linux containers is running";
  }
  return undefined;
}

const reason = skipReason();
if (reason) {
  console.warn(`[iac-templates] skipping typed game config edits in containers (089): ${reason}`);
}

/**
 * Debian 12's slim image, by the digest of its multi-arch index (read from Docker Hub with
 * `docker buildx imagetools inspect debian:bookworm-slim`, 2026-12-18).
 */
const DEBIAN =
  "debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e";

/** The run's id, in every container's name. */
const RUN = randomBytes(3).toString("hex");
const DOCKER_ENV = { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" };
/** Every container this test starts gets these limits. */
const LIMITS = ["--cpus", "2", "--memory", "1g"];

/** Arma Reforger's config in the shape of LinuxGSM's default, its fake secrets expanded. */
const ARMA_TEXT = expandFakeSecrets(
  readFileSync(
    new URL(
      "../../../server-agent/src/game-config/__fixtures__/json/armar-server.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const SECRETS = ["rcon", "game", "admin"].map((seed) => fakeSecret("generic-password", seed));
const ARMA = "armar-server.json";
const PATCH = { "/game/maxPlayers": 48, "/game/gameProperties/disableThirdPerson": true };
const CHANGED = Object.keys(PATCH);

/** The files of `formats/` beside the fixture, sorted as `ls` lists them. */
const FORMAT_NAMES = FORMAT_FILES.map(({ grant }) => grant.path.replace("formats/", "")).sort();

/** `text` with `from` replaced once, checking it is there exactly once. */
function once(text: string, from: string, to: string): string {
  expect(text.split(from)).toHaveLength(2);
  return text.replace(from, to);
}
const ARMA_PATCHED = once(
  once(ARMA_TEXT, '"maxPlayers": 64,', '"maxPlayers": 48,'),
  '"disableThirdPerson": false,',
  '"disableThirdPerson": true,',
);

/** plan.md D5's grant, on the fixture at the data root. */
const GRANT = {
  path: ARMA,
  format: "json",
  fields: [
    { pointer: "/game/name", type: "string", maxLength: 64 },
    { pointer: "/game/maxPlayers", type: "integer", min: 1, max: 128 },
    { pointer: "/game/visible", type: "boolean" },
    { pointer: "/game/gameProperties/disableThirdPerson", type: "boolean" },
    { pointer: "/bindPort", type: "integer", min: 1, max: 65535, access: "read" },
  ],
};
/** The fixture's grant and one of each format #565 added: the 8 typed files a plan may grant. */
const GRANTS = [GRANT, ...FORMAT_FILES.map(({ grant }) => grant)];
/** The format whose file the native game keeps in its user's home folder (`root: home`, T8918). */
const HOME_FORMAT = "sii";
const READ_FIELDS = [
  {
    pointer: "/game/name",
    type: "string",
    access: "read-write",
    state: "set",
    value: "OpsCrew fixture server",
  },
  { pointer: "/game/maxPlayers", type: "integer", access: "read-write", state: "set", value: 64 },
  { pointer: "/game/visible", type: "boolean", access: "read-write", state: "set", value: true },
  {
    pointer: "/game/gameProperties/disableThirdPerson",
    type: "boolean",
    access: "read-write",
    state: "set",
    value: false,
  },
  { pointer: "/bindPort", type: "integer", access: "read", state: "set", value: 2001 },
];

/** A Docker plan whose agent may read and edit the fixture. */
function dockerPlan(): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      agent: {
        enabled: true,
        dataDir: "data",
        allowedActions: ["status", "config-edit"],
        writableConfigs: GRANTS,
      },
    },
  });
}

/** A native LinuxGSM plan of the app `test`, whose agent may read and edit the fixture. */
function nativePlan(): DeployPlan {
  const base = noWebProcessPlan({ provider: "own" });
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, name: "test" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "armarserver" },
      agent: {
        enabled: true,
        console: "linuxgsm",
        allowedActions: ["status", "config-edit"],
        writableConfigs: GRANTS.map((grant) =>
          grant.format === HOME_FORMAT ? { ...grant, root: "home" } : grant,
        ),
      },
    },
  });
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The rendered bounds manifest of `plan`. */
function boundsOf(plan: DeployPlan): string {
  const content = renderGameAgentBounds(plan)?.content;
  if (content === undefined) throw new Error("The plan renders no bounds.");
  expect(JSON.parse(content)).toMatchObject({ schemaVersion: 2 });
  return content;
}

/** `script` as a module: the part before `marker` (its start), then `exports`. */
function moduleOf(script: string, marker: string, exports: string): string {
  const start = script.indexOf(marker);
  expect(start).toBeGreaterThan(0);
  return `${script.slice(0, start)}export { ${exports} };\n`;
}

/** Runs `script` with `sh` in `container` as `user` and returns its output, trimmed. */
function sh(container: string, user: string, script: string): string {
  return docker(["exec", "-u", user, container, "sh", "-c", script], { timeoutMs: 600_000 });
}

/** A file's bytes in `container`, read as root. */
function bytesOf(container: string, file: string): string {
  return Buffer.from(sh(container, "0", `base64 -w 0 ${file}`), "base64").toString("utf8");
}

/** `uid:gid:mode` of a path in `container`. */
function ownerOf(container: string, file: string): string {
  return sh(container, "0", `stat -c '%u:%g:%a' ${file}`);
}

/** The names in a folder of `container`, dotfiles included, sorted. */
function namesIn(container: string, folder: string): string[] {
  return sh(container, "0", `ls -A ${folder}`).split("\n").filter(Boolean).sort();
}

/**
 * The runner in a container (`docker exec -i`): one request per line in, one JSON line per
 * request out. Everything it printed stays in `stdout` and `stderr`.
 */
class Runner {
  stdout = "";
  stderr = "";
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: string[] = [];
  private waiting: ((line: string) => void) | undefined;
  private readonly exited: Promise<number | null>;

  constructor(args: string[]) {
    this.child = spawn("docker", args, { env: DOCKER_ENV });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      this.stdout += `${line}\n`;
      const waiting = this.waiting;
      this.waiting = undefined;
      if (waiting) waiting(line);
      else this.lines.push(line);
    });
    this.exited = new Promise((resolve) => this.child.on("close", resolve));
  }

  /** The runner's next line, parsed. */
  next(): Promise<Record<string, unknown>> {
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(JSON.parse(queued));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`The runner answered nothing in 60 s:\n${this.stderr}`)),
        60_000,
      );
      this.waiting = (line) => {
        clearTimeout(timer);
        resolve(JSON.parse(line));
      };
    });
  }

  /** Sends one request and returns the reply. */
  ask(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.child.stdin.write(`${JSON.stringify(request)}\n`);
    return this.next();
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await this.exited;
  }
}

/** What differs between the two runtimes for the shared steps. */
interface Runtime {
  container: string;
  /** The granted file and its folder, as the agent's container sees them. */
  file: string;
  folder: string;
  /** The native game user's home folder, where the `root: home` grant's file is. */
  home?: string;
  recovery: string;
  audit: string;
  /** `uid:gid` of the user that writes the file. */
  owner: string;
  /** Another user's `uid:gid`, given the file for the last patch. */
  other: string;
  /** Credentials this runtime's agent holds, besides the fixture's: never in any output. */
  secrets: string[];
  runner: () => Runner;
}

/**
 * The scenario both runtimes run, in order: each step relies on the one before. `extra` is one
 * more check of the runtime, after them.
 */
function scenario(
  name: string,
  setup: () => Runtime,
  extra?: [title: string, check: (rt: Runtime) => void],
) {
  describe.skipIf(reason !== undefined)(name, () => {
    let rt: Runtime;
    let runner: Runner;
    /** Every reply, as the runner printed it. */
    const replies: string[] = [];
    let first = "";
    let patched = "";
    let id = 0;
    const ask = async (op: string, more: Record<string, unknown> = {}) => {
      const reply = await runner.ask({
        requestId: `${op}-${++id}`,
        action: "config-edit",
        op,
        file: ARMA,
        ...more,
      });
      replies.push(JSON.stringify(reply));
      return reply;
    };
    /** The file's bytes, owner and mode, and no temp file beside it. */
    const expectFile = (text: string, owner = rt.owner) => {
      expect(bytesOf(rt.container, rt.file)).toBe(text);
      expect(ownerOf(rt.container, rt.file)).toBe(`${owner}:644`);
      expect(namesIn(rt.container, rt.folder)).toEqual([ARMA, "formats"]);
    };

    beforeAll(async () => {
      rt = setup();
      runner = rt.runner();
      const hello = await runner.next();
      replies.push(JSON.stringify(hello));
      expect(hello).toMatchObject({
        type: "hello",
        config: {
          protocol: 1,
          formats: {
            ...Object.fromEntries(GAME_CONFIG_FORMATS.map((format) => [format, 1])),
            ini: 2,
          },
          readPointers: 50,
          newFiles: [
            "ini",
            "properties",
            "keyvalue",
            "cvars",
            "yaml",
            "armacfg",
            "toml",
            "unturned",
            "miniyaml",
          ],
        },
      });
    }, 600_000);

    afterAll(async () => {
      await runner?.close();
    });

    it("reads the granted fields with a revision, and nothing else of the file", async () => {
      const reply = await ask("read", { requestId: "read-1" });
      expect(reply).toMatchObject({
        ok: true,
        requestId: "read-1",
        op: "read",
        file: ARMA,
        format: "json",
        adapter: "json@1",
        revision: expect.stringMatching(/^r1\.[0-9a-f]{64}$/),
        requireStopped: false,
        running: true,
        fields: READ_FIELDS,
      });
      first = reply.revision as string;
      expectFile(ARMA_TEXT);
    });

    it("patches two fields, changing only their bytes, and keeps one recovery copy", async () => {
      const reply = await ask("patch", { revision: first, set: PATCH });
      expect(reply).toMatchObject({
        ok: true,
        op: "patch",
        revision: expect.stringMatching(/^r1\.[0-9a-f]{64}$/),
        changed: CHANGED,
        restartRequired: true,
      });
      patched = reply.revision as string;
      expect(patched).not.toBe(first);
      expectFile(ARMA_PATCHED);
      const kept = namesIn(rt.container, rt.recovery);
      expect(kept.map((entry) => entry.replace(/^[0-9a-f]{64}/, ""))).toEqual([".copy", ".record"]);
      for (const entry of kept) {
        expect(ownerOf(rt.container, `${rt.recovery}/${entry}`)).toBe(`${rt.owner}:600`);
      }
      expect(ownerOf(rt.container, rt.recovery)).toBe(`${rt.owner}:700`);
    });

    it("refuses a stale patch, writing nothing", async () => {
      const reply = await ask("patch", { revision: first, set: { "/game/maxPlayers": 10 } });
      expect(reply).toMatchObject({ ok: false, op: "patch", code: "stale-revision" });
      expectFile(ARMA_PATCHED);
      expect(namesIn(rt.container, rt.recovery)).toHaveLength(2);
    });

    it("rolls the patch back once, removing the recovery copy", async () => {
      const reply = await ask("rollback", { revision: patched });
      expect(reply).toMatchObject({
        ok: true,
        op: "rollback",
        revision: first,
        changed: CHANGED,
        restartRequired: true,
      });
      expectFile(ARMA_TEXT);
      expect(namesIn(rt.container, rt.recovery)).toEqual([]);
      const again = await ask("rollback", { revision: first });
      expect(again).toMatchObject({ ok: false, op: "rollback", code: "no-recovery" });
      expectFile(ARMA_TEXT);
    });

    it("refuses a patch onto a file another uid owns, leaving it as it was", async () => {
      sh(rt.container, "0", `chown ${rt.other} ${rt.file}`);
      const read = await ask("read");
      expect(read).toMatchObject({ ok: true, revision: first, fields: READ_FIELDS });
      const reply = await ask("patch", { revision: first, set: PATCH });
      expect(reply).toMatchObject({ ok: false, op: "patch", code: "owner-mismatch" });
      expectFile(ARMA_TEXT, rt.other);
      expect(namesIn(rt.container, rt.recovery)).toEqual([]);
    });

    it.each(FORMAT_FILES)(
      "reads, patches and rolls back a $grant.format file, changing only the granted values",
      async ({ grant, text, set, patched, runsOtherFiles }) => {
        const inHome = grant.format === HOME_FORMAT && rt.home !== undefined;
        const root = inHome ? { root: "home" } : {};
        const file = grant.path;
        const folder = inHome ? rt.home : rt.folder;
        const own = `${folder}/${file}`;
        const expectBytes = (bytes: string) => {
          expect(bytesOf(rt.container, own)).toBe(bytes);
          expect(ownerOf(rt.container, own)).toBe(`${rt.owner}:644`);
          expect(namesIn(rt.container, `${folder}/formats`)).toEqual(FORMAT_NAMES);
        };
        const read = await ask("read", { file, ...root });
        expect(read).toMatchObject({
          ok: true,
          file,
          ...root,
          format: grant.format,
          adapter: `${grant.format}@1`,
          fields: grant.fields.map(({ pointer }) => ({ pointer, state: "set" })),
        });
        expect(read.runsOtherFiles).toBe(runsOtherFiles ? true : undefined);
        const patch = await ask("patch", { file, ...root, revision: read.revision, set });
        expect(patch).toMatchObject({ ok: true, changed: Object.keys(set) });
        expectBytes(patched);
        const rollback = await ask("rollback", { file, ...root, revision: patch.revision });
        expect(rollback).toMatchObject({ ok: true, revision: read.revision });
        expectBytes(text);
        expect(namesIn(rt.container, rt.recovery)).toEqual([]);
      },
    );

    it("puts no fixture secret and no value in any reply, audit line or log line", () => {
      const audit = sh(rt.container, "0", `cat ${rt.audit}`);
      const entries = audit
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const typed = entries.filter((entry) => entry.action === "config-edit");
      expect(typed.length).toBeGreaterThanOrEqual(7);
      for (const entry of typed) {
        expect(entry).not.toHaveProperty("set");
        expect(entry).not.toHaveProperty("value");
        const { ts: _ts, ...rest } = entry;
        // No patched value: 48 or 10 as a JSON value.
        expect(JSON.stringify(rest)).not.toMatch(/:(?:48|10)[,}\]]/);
      }
      // The check means something only when the fixture holds every secret it looks for.
      for (const secret of SECRETS) expect(ARMA_TEXT).toContain(secret);
      for (const secret of FORMAT_SECRETS) {
        expect(FORMAT_FILES.some(({ text }) => text.includes(secret))).toBe(true);
      }
      for (const secret of [...SECRETS, ...FORMAT_SECRETS, ...rt.secrets]) {
        for (const text of [...replies, audit, runner.stdout, runner.stderr]) {
          expect(text).not.toContain(secret);
        }
      }
    });

    if (extra) it(extra[0], () => extra[1](rt));
  });
}

/** Writes the files of `formats/` under `folder`. */
function writeFormats(folder: string): void {
  mkdirSync(`${folder}/formats`);
  for (const { grant, text } of FORMAT_FILES) writeFileSync(`${folder}/${grant.path}`, text);
}

/** Containers and folders to remove, and images this test pulled. */
const containers: string[] = [];
const folders: string[] = [];
const pulled: string[] = [];

function pull(ref: string): void {
  if (hasImage(ref)) return;
  docker(["pull", "-q", ref]);
  pulled.push(ref);
}

/** A temp folder for one runtime, forward slashes for Docker's bind mounts. */
function tempFolder(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `opscrew-t8912-${name}-`)).replaceAll("\\", "/");
  folders.push(dir);
  return dir;
}

afterAll(() => {
  for (const name of containers) {
    spawnSync("docker", ["rm", "-f", "-v", name], { env: DOCKER_ENV, stdio: "ignore" });
  }
  for (const dir of folders) {
    // The containers left files of their own users there, which only root can remove on Linux.
    spawnSync(
      "docker",
      [
        ...["run", "--rm", "-v", `${dir}:/clean`, IMAGES.nodeAlpine.ref],
        ...["find", "/clean", "-mindepth", "1", "-delete"],
      ],
      { env: DOCKER_ENV, stdio: "ignore" },
    );
    rmSync(dir, { recursive: true, force: true });
  }
  for (const ref of pulled) {
    spawnSync("docker", ["image", "rm", ref], { env: DOCKER_ENV, stdio: "ignore" });
  }
}, 120_000);

scenario("typed config-edit in the Docker agent's container (089, T8912)", () => {
  pull(IMAGES.nodeAlpine.ref);
  const plan = dockerPlan();
  const bounds = boundsOf(plan);
  const script = renderGameAgentFiles(plan).find((file) =>
    file.path.endsWith("/game-agent.mjs"),
  )?.content;
  if (script === undefined) throw new Error("The plan renders no game-agent.mjs.");
  const dir = tempFolder("docker");
  for (const folder of ["game-data", "game-config-recovery", "log", "opt"]) {
    mkdirSync(`${dir}/${folder}`);
  }
  writeFileSync(`${dir}/game-data/${ARMA}`, ARMA_TEXT);
  writeFormats(`${dir}/game-data`);
  writeFileSync(`${dir}/bounds.json`, bounds);
  writeFileSync(
    `${dir}/opt/agent.mjs`,
    moduleOf(script, "main().catch(", "handleAction, loadBounds, CONFIG_CAPABILITY"),
  );
  writeFileSync(
    `${dir}/opt/runner.mjs`,
    readFileSync(new URL("./__fixtures__/game-config-runner.mjs", import.meta.url)),
  );
  const container = `opscrew-t8912-docker-${RUN}`;
  containers.push(container);
  docker([
    "run",
    "-d",
    "--name",
    container,
    ...LIMITS,
    "--user",
    "1000:1000",
    "--read-only",
    "-e",
    "OPSCREW_GAME_BOUNDS_FILE=/etc/opscrew/game-agent.bounds.json",
    "-e",
    `OPSCREW_GAME_BOUNDS_SHA256=${sha256(bounds)}`,
    "-e",
    "OPSCREW_GAME_AUDIT_LOG=/var/log/opscrew/game-agent.audit.jsonl",
    "-v",
    `${dir}/game-data:/game-data`,
    "-v",
    `${dir}/game-config-recovery:/game-config-recovery`,
    "-v",
    `${dir}/log:/var/log/opscrew`,
    "-v",
    `${dir}/bounds.json:/etc/opscrew/game-agent.bounds.json:ro`,
    "-v",
    `${dir}/opt:/opt/t8912:ro`,
    IMAGES.nodeAlpine.ref,
    "tail",
    "-f",
    "/dev/null",
  ]);
  // As the deploy creates them: the deploy user's data, and its recovery folder with mode 0700.
  sh(
    container,
    "0",
    [
      "chown -R 1000:1000 /game-data /game-config-recovery /var/log/opscrew",
      "chmod 0755 /game-data /game-data/formats /var/log/opscrew",
      `chmod 0644 /game-data/${ARMA} /game-data/formats/*`,
      "chmod 0700 /game-config-recovery",
    ].join(" && "),
  );
  expect(sh(container, "1000", "id -u; touch /probe 2>/dev/null || echo read-only")).toBe(
    "1000\nread-only",
  );
  return {
    container,
    file: `/game-data/${ARMA}`,
    folder: "/game-data",
    recovery: "/game-config-recovery",
    audit: "/var/log/opscrew/game-agent.audit.jsonl",
    owner: "1000:1000",
    other: "1001:1001",
    secrets: [],
    runner: () =>
      new Runner([
        "exec",
        "-i",
        container,
        "node",
        "/opt/t8912/runner.mjs",
        "docker",
        "/opt/t8912/agent.mjs",
      ]),
  };
});

scenario("typed config-edit through the native agent and its data helper (089, T8912)", () => {
  pull(DEBIAN);
  const app = "test";
  const user = linuxGsmUser(app);
  const home = linuxGsmHomeDir(app);
  const plan = nativePlan();
  const bounds = boundsOf(plan);
  const digest = sha256(bounds);
  const script = renderNativeGameAgentScript(plan);
  const runtime = `/run/opscrew-game-agent-${app}`;
  const helper = `/usr/local/libexec/opscrew-linuxgsm-data-${app}`;
  const serverScript = plan.gameServer?.linuxgsm?.serverScript;
  if (serverScript === undefined) throw new Error("The native plan has no LinuxGSM server script.");
  // The data helper and the sudoers file exactly as the native `game-agent` step writes them.
  const real = nativeAgentFiles(app, serverScript, { script, boundsJson: bounds });
  if (real.dataHelper === undefined) throw new Error("The bounds grant no data helper.");
  const token = `opscrew_game_agent_${randomBytes(32).toString("base64url")}`;
  const dir = tempFolder("native");
  const files: Record<string, string | Buffer> = {
    [ARMA]: ARMA_TEXT,
    "agent.mjs": script,
    "bounds.json": bounds,
    "agent-module.mjs": moduleOf(
      script,
      "// Start the approved service or one of its fixed helpers.",
      "createAgent, read, audit, execute",
    ),
    "runner.mjs": readFileSync(new URL("./__fixtures__/game-config-runner.mjs", import.meta.url)),
    "data-helper": real.dataHelper,
    sudoers: real.sudoers,
    credentials: `OPSCREW_GAME_AGENT_URL=wss://dashboard.example.com/game-agent\nOPSCREW_GAME_AGENT_TOKEN=${token}\n`,
    // No systemd in a container: a stand-in that says the game runs and logs who asked.
    systemctl: `#!/bin/sh\necho "$(id -u) $*" >> /tmp/systemctl.calls\ncase "$1" in is-active) echo active ;; show) echo 1 ;; *) exit 1 ;; esac\n`,
  };
  for (const [name, content] of Object.entries(files)) writeFileSync(`${dir}/${name}`, content);
  writeFormats(dir);
  const container = `opscrew-t8912-native-${RUN}`;
  containers.push(container);
  docker([
    "run",
    "-d",
    "--name",
    container,
    ...LIMITS,
    "-v",
    `${dir}:/t:ro`,
    DEBIAN,
    "tail",
    "-f",
    "/dev/null",
  ]);
  const agentDir = `/etc/opscrew/game-agent/${app}`;
  sh(
    container,
    "0",
    `set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends nodejs sudo >/dev/null 2>&1
useradd -m -s /bin/sh deploy
mkdir -p /srv/gamesrv
useradd --system --create-home --home-dir ${home} --shell /bin/bash ${user}
chmod 0750 ${home}
install -d -m 0755 -o ${user} -g ${user} ${home}/serverfiles
install -m 0644 -o ${user} -g ${user} /t/${ARMA} ${home}/serverfiles/${ARMA}
install -d -m 0755 -o ${user} -g ${user} ${home}/serverfiles/formats
install -m 0644 -o ${user} -g ${user} /t/formats/* ${home}/serverfiles/formats/
install -d -m 0755 -o ${user} -g ${user} ${home}/formats
install -m 0644 -o ${user} -g ${user} /t/formats/* ${home}/formats/
install -d -m 0755 -o root -g root /etc/opscrew /etc/opscrew/game-agent ${agentDir} /usr/local/libexec /opt/t8912
install -m 0644 -o root -g root /t/agent.mjs ${agentDir}/agent.mjs
install -m 0644 -o root -g root /t/bounds.json ${agentDir}/bounds.json
# Stands in for the agent unit's read-only bind of ${agentDir} at ${runtime}.
ln -s ${agentDir} ${runtime}
install -m 0755 -o root -g root /t/data-helper ${helper}
install -m 0440 -o root -g root /t/sudoers ${linuxGsmSudoersPath(app)}
visudo -cf ${linuxGsmSudoersPath(app)} >/dev/null
install -m 0755 -o root -g root /t/systemctl /usr/bin/systemctl
install -m 0644 -o root -g root /t/agent-module.mjs /t/runner.mjs /opt/t8912/
# The agent unit's credentials and action log live in the app's folder (ProtectHome=true).
install -d -m 0755 -o root -g root /srv/apps
install -d -m 0750 -o deploy -g deploy /srv/apps/${app}
install -m 0600 -o deploy -g deploy /t/credentials /srv/apps/${app}/game-agent.env`,
  );
  const ids = (name: string) => sh(container, "0", `echo "$(id -u ${name}):$(id -g ${name})"`);
  return {
    container,
    file: `${home}/serverfiles/${ARMA}`,
    folder: `${home}/serverfiles`,
    home,
    recovery: `${home}/.opscrew-config-recovery`,
    audit: `/srv/apps/${app}/game-agent.audit.jsonl`,
    owner: ids(user),
    other: ids("deploy"),
    secrets: [token],
    runner: () =>
      new Runner([
        "exec",
        "-i",
        "-u",
        "deploy",
        "-e",
        `OPSCREW_GAME_APP=${app}`,
        "-e",
        `OPSCREW_GAME_USER=${user}`,
        "-e",
        `OPSCREW_GAME_BOUNDS_FILE=${runtime}/bounds.json`,
        "-e",
        `OPSCREW_GAME_BOUNDS_SHA256=${digest}`,
        "-e",
        `OPSCREW_GAME_CREDENTIALS_FILE=/srv/apps/${app}/game-agent.env`,
        "-e",
        `OPSCREW_GAME_AUDIT_LOG=/srv/apps/${app}/game-agent.audit.jsonl`,
        container,
        "node",
        "/opt/t8912/runner.mjs",
        "native",
        "/opt/t8912/agent-module.mjs",
      ]),
  };
}, [
  "checks whether the game runs with an unprivileged systemctl, as deploy",
  (rt) => {
    const calls = sh(rt.container, "0", "cat /tmp/systemctl.calls").split("\n");
    const deploy = sh(rt.container, "0", "id -u deploy");
    expect(calls.length).toBeGreaterThanOrEqual(7);
    for (const call of calls) {
      expect(call).toMatch(
        new RegExp(
          `^${deploy} (?:is-active|show --property=TasksCurrent --value) opscrew-gamesrv-test\\.service$`,
        ),
      );
    }
  },
]);
