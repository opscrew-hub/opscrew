// The pinned backup (feature 101): one table of cases that the Docker agent and the native LinuxGSM
// agent both pass (SC-10103). Each runs as rendered, on real folders, with its outside faked: Docker's
// API for the first; for the second the sudo helpers, which run the script's own helper stages.
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256Hex } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderGameAgentScript } from "./game-agent-script";
import { renderNativeGameAgentScript } from "./native-game-agent-script";

type Reply = Record<string, unknown>;
interface AgentUnderTest {
  ask(action: string, options?: object): Promise<Reply>;
  hello: Reply;
}
interface Harness {
  /** The game's world, and the folder with its backups. */
  world: string;
  backups: string;
  audit: Reply[];
  /** Native only: the update helper exits non-zero once its backup stage has answered. */
  failUpdate?: boolean;
  /** What the agent asked of the server beyond reading: container calls, or helper runs. */
  effects: string[];
  /** Starts the agent (again) with `maxCount` and `actions` in its bounds. */
  start(maxCount: number, actions?: string[]): Promise<AgentUnderTest>;
  close(): Promise<void>;
}

const START = Date.parse("2026-12-23T10:00:00.000Z");
const ACTIONS = ["status", "world-backup", "game-update"];
const NATIVE_MAIN = "// Start the approved service or one of its fixed helpers.";
const iso = (ms: number) => new Date(ms).toISOString();
const boundsOf = (maxCount: number, actions: string[]) => ({
  schemaVersion: 1,
  app: "bot",
  environment: "prod",
  allowedActions: actions,
  worldDir: "world",
  backupLimits: { dir: "copies", maxCount, minFreeDiskMb: 100 },
  updateLimits: {
    requireBackupFirst: true,
    minIntervalSeconds: 60,
    minFreeDiskMb: 100,
    buildMarkerPath: "version.txt",
  },
});

let root = "";
let harness: Harness;

/** `script` up to `end`, as a module exporting `names`. */
async function moduleOf<T>(script: string, end: string, names: string): Promise<T> {
  const main = script.indexOf(end);
  expect(main).toBeGreaterThan(0);
  const file = join(root, `agent-${randomBytes(4).toString("hex")}.mjs`);
  writeFileSync(file, `${script.slice(0, main)}export { ${names} };\n`);
  return (await import(pathToFileURL(file).href)) as T;
}

async function dockerHarness(): Promise<Harness> {
  const effects: string[] = [];
  const server = createServer((req, res) => {
    if (req.method === "POST") {
      effects.push(req.url ?? "");
      res.writeHead(204).end();
      return;
    }
    res.end(JSON.stringify({ Image: "sha256:game", State: { Running: true, Status: "running" } }));
  });
  const socket =
    process.platform === "win32"
      ? `\\\\.\\pipe\\opscrew-pin-${randomBytes(6).toString("hex")}`
      : join(root, "docker.sock");
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  const auditFile = join(root, "audit.jsonl");
  vi.stubEnv("DOCKER_HOST", socket);
  vi.stubEnv("OPSCREW_PROJECT", "bot");
  vi.stubEnv("OPSCREW_GAME_AUDIT_LOG", auditFile);
  const backups = join(root, "game-backups");
  mkdirSync(backups);
  mkdirSync(join(root, "game-control"));
  return {
    world: join(root, "serverfiles", "world"),
    backups,
    effects,
    get audit() {
      const text = existsSync(auditFile) ? readFileSync(auditFile, "utf8") : "";
      return text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Reply);
    },
    async start(maxCount, actions = ACTIONS) {
      let script = renderGameAgentScript();
      for (const [name, mount, folder] of [
        ["DATA_ROOT", "/game-data", "serverfiles"],
        ["BACKUP_ROOT", "/game-backups", "game-backups"],
        ["CONTROL_ROOT", "/game-control", "game-control"],
      ] as const) {
        const line = `const ${name} = "${mount}";`;
        expect(script).toContain(line);
        script = script.replace(
          line,
          () => `const ${name} = ${JSON.stringify(join(root, folder))};`,
        );
      }
      // The hello main() sends spreads pinHello(bounds, true).
      expect(script).toContain("...pinHello(bounds, true), actions:");
      const agent = await moduleOf<{
        handleAction(bounds: object, request: object): Promise<Reply>;
        pinHello(bounds: object, updates: boolean): Reply;
      }>(script, "main().catch(", "handleAction, pinHello");
      const bounds = boundsOf(maxCount, actions);
      return {
        ask: (action, options) =>
          agent.handleAction(bounds, { requestId: "r-1", action, ...options }),
        hello: agent.pinHello(bounds, true),
      };
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function nativeHarness(): Promise<Harness> {
  const effects: string[] = [];
  const audit: Reply[] = [];
  const data = join(root, "serverfiles");
  const gameBackups = join(root, "game-backups");
  mkdirSync(join(gameBackups, "copies"), { recursive: true });
  const dirs = { OPSCREW_GAME_DATA_ROOT: data, OPSCREW_GAME_BACKUPS_ROOT: gameBackups };
  const native: Harness = {
    world: join(data, "world"),
    backups: join(gameBackups, "copies"),
    effects,
    audit,
    async start(maxCount, actions = ACTIONS) {
      const agent = await moduleOf<{
        createAgent(input: object): () => void;
        runData(env: object, bounds: object, mode: string, input?: object): Reply;
      }>(renderNativeGameAgentScript(), NATIVE_MAIN, "createAgent, runData");
      const bounds = {
        ...boundsOf(maxCount, actions),
        service: "opscrew-gamesrv-bot.service",
        console: "linuxgsm",
      };
      const text = JSON.stringify(bounds);
      const token = `opscrew_game_agent_${randomBytes(32).toString("base64url")}`;
      const files: Record<string, string> = {
        bounds: text,
        credentials: `OPSCREW_GAME_AGENT_URL=wss://dashboard.example.com/agent\nOPSCREW_GAME_AGENT_TOKEN=${token}\n`,
      };
      class Socket extends EventEmitter {
        bufferedAmount = 0;
        frames: Reply[] = [];
        constructor() {
          super();
          sockets.push(this);
        }
        send(raw: string) {
          this.frames.push(JSON.parse(raw));
        }
        terminate() {}
      }
      const sockets: Socket[] = [];
      const helper = (mode: string, input?: object) =>
        `${JSON.stringify(agent.runData(dirs, bounds, mode, input))}\n`;
      const connect = agent.createAgent({
        env: {
          OPSCREW_GAME_APP: "bot",
          OPSCREW_GAME_USER: "gamesrv-bot",
          OPSCREW_GAME_BOUNDS_FILE: "bounds",
          OPSCREW_GAME_BOUNDS_SHA256: sha256Hex(text),
          OPSCREW_GAME_CREDENTIALS_FILE: "credentials",
          OPSCREW_GAME_AUDIT_LOG: "audit",
        },
        read: (key: string) => files[key],
        audit: (_file: string, entry: Reply) => audit.push(JSON.parse(JSON.stringify(entry))),
        now: () => Date.now(),
        WebSocket: Socket,
        async execute(_file: string, args: string[], _timeout: number, input?: string) {
          const name = args.at(-1) ?? "";
          effects.push(`${name} ${input ?? ""}`.trim());
          try {
            if (name.includes("-update-") && native.failUpdate) {
              return { code: 1, stdout: helper("--backup-before-update") };
            }
            // The root wrapper's two stages, which take no input.
            const stdout = name.includes("-update-")
              ? helper("--backup-before-update") + helper("--build-after-update")
              : helper("--data", JSON.parse(input ?? ""));
            return { code: 0, stdout };
          } catch {
            return { code: 1, stdout: "" };
          }
        },
      });
      connect();
      const socket = sockets[0];
      if (!socket) throw new Error("No connection.");
      socket.emit("open");
      return {
        async ask(action, options) {
          const message = Buffer.from(JSON.stringify({ requestId: "r-1", action, ...options }));
          await socket.listeners("message")[0]?.(message, false);
          const { type: _, ...reply } = socket.frames.at(-1) ?? {};
          return reply;
        },
        hello: socket.frames[0] ?? {},
      };
    },
    close: async () => {},
  };
  return native;
}

/** The backups there, oldest first. */
const copies = () =>
  readdirSync(harness.backups)
    .filter((name) => name.startsWith("world-"))
    .sort();
const record = () => join(harness.backups, ".pin.json");
const tick = (seconds = 1) => vi.setSystemTime(Date.now() + seconds * 1000);
/** A backup that must work, a second after the last one: its reply. */
async function backup(agent: AgentUnderTest, options?: object): Promise<Reply> {
  tick();
  const reply = await agent.ask("world-backup", options);
  expect(reply).toMatchObject({ ok: true, backupId: expect.stringMatching(/^world-/) });
  return reply;
}

/** The cases both agents pass. */
const CASES: readonly (readonly [string, () => Promise<void>])[] = [
  [
    "keeps a pinned backup through any number of later ones, never over maxCount (SC-10101)",
    async () => {
      const agent = await harness.start(2);
      const pinned = await backup(agent, { pinSeconds: 86400 });
      expect(pinned.pinnedUntil).toBe(iso(START + 1000 + 86_400_000));
      expect(harness.audit.at(-1)).toMatchObject({
        action: "world-backup",
        backupId: pinned.backupId,
        pinnedUntil: pinned.pinnedUntil,
        outcome: "ok",
      });
      for (let i = 0; i < 4; i++) {
        const later = await backup(agent);
        expect(copies()).toEqual([pinned.backupId, later.backupId]);
      }
      // The record alone is beside them: no temp file.
      expect(readdirSync(harness.backups).filter((name) => !name.startsWith("world-"))).toEqual([
        ".pin.json",
      ]);
    },
  ],
  [
    "keeps the pin when the agent restarts",
    async () => {
      const pinned = await backup(await harness.start(2), { pinSeconds: 600 });
      const restarted = await harness.start(2);
      await backup(restarted);
      await backup(restarted);
      expect(copies()).toContain(pinned.backupId);
    },
  ],
  [
    "rotates the backup once its pin has ended (SC-10102)",
    async () => {
      const agent = await harness.start(2);
      const pinned = await backup(agent, { pinSeconds: 60 });
      await backup(agent);
      tick(60);
      await backup(agent);
      expect(copies()).toHaveLength(2);
      expect(copies()).not.toContain(pinned.backupId);
      expect(await agent.ask("world-backup", { releasePin: pinned.backupId })).toMatchObject({
        ok: true,
        released: false,
      });
    },
  ],
  [
    "releases the pin without a backup, and says so when that backup isn't pinned (SC-10102)",
    async () => {
      const agent = await harness.start(2);
      const pinned = await backup(agent, { pinSeconds: 600 });
      const other = await backup(agent);
      const release = (releasePin: unknown) => agent.ask("world-backup", { releasePin });
      const reply = { ok: true, requestId: "r-1" };
      expect(await release(other.backupId)).toEqual({ ...reply, released: false });
      expect(existsSync(record())).toBe(true);
      expect(await release(pinned.backupId)).toEqual({ ...reply, released: true });
      expect(harness.audit.at(-1)).toMatchObject({
        action: "world-backup",
        releasePin: pinned.backupId,
        released: true,
        outcome: "ok",
      });
      expect(await release(pinned.backupId)).toEqual({ ...reply, released: false });
      expect(copies()).toEqual([pinned.backupId, other.backupId]);
      await backup(agent);
      expect(copies()).not.toContain(pinned.backupId);
    },
  ],
  [
    "replaces the pin with a newer one, and the older backup rotates",
    async () => {
      const agent = await harness.start(2);
      const first = await backup(agent, { pinSeconds: 600 });
      const second = await backup(agent, { pinSeconds: 600 });
      expect(harness.audit.at(-1)).toMatchObject({
        backupId: second.backupId,
        replacedPin: first.backupId,
      });
      const later = await backup(agent);
      expect(copies()).toEqual([second.backupId, later.backupId]);
    },
  ],
  [
    "keeps the old pin when a backup that would replace it fails",
    async () => {
      const agent = await harness.start(2);
      const pinned = await backup(agent, { pinSeconds: 600 });
      const before = readFileSync(record(), "utf8");
      renameSync(harness.world, `${harness.world}-away`);
      for (const action of ["world-backup", "game-update"]) {
        tick(61);
        expect(await agent.ask(action, { pinSeconds: 600 }), action).toMatchObject({ ok: false });
      }
      renameSync(`${harness.world}-away`, harness.world);
      expect(readFileSync(record(), "utf8")).toBe(before);
      await backup(agent);
      await backup(agent);
      expect(copies()).toContain(pinned.backupId);
    },
  ],
  [
    "leaves no partial backup, prunes nothing and keeps the pin when a copy fails midway",
    async () => {
      const agent = await harness.start(2);
      const pinned = await backup(agent, { pinSeconds: 600 });
      const other = await backup(agent);
      const before = readFileSync(record(), "utf8");
      const copy = vi.spyOn(fs, "cpSync").mockImplementation((_from, to) => {
        mkdirSync(String(to), { recursive: true });
        writeFileSync(join(String(to), "save"), "half");
        throw new Error("ENOSPC");
      });
      for (const action of ["world-backup", "game-update"]) {
        tick(61);
        expect(await agent.ask(action, { pinSeconds: 600 }), action).toMatchObject({ ok: false });
      }
      expect(copy).toHaveBeenCalledTimes(2);
      copy.mockRestore();
      expect(readdirSync(harness.backups).sort()).toEqual([
        ".pin.json",
        pinned.backupId,
        other.backupId,
      ]);
      expect(readFileSync(record(), "utf8")).toBe(before);
      const later = await backup(agent);
      expect(copies()).toEqual([pinned.backupId, later.backupId]);
      expect(readFileSync(join(harness.backups, String(later.backupId), "save"), "utf8")).toBe(
        "the world",
      );
    },
  ],
  [
    "pins the backup a game-update takes",
    async () => {
      const agent = await harness.start(2);
      const older = await backup(agent, { pinSeconds: 86400 });
      tick();
      const update = await agent.ask("game-update", { pinSeconds: 3600 });
      expect(update).toMatchObject({ ok: true, pinnedUntil: iso(Date.now() + 3_600_000) });
      expect(harness.audit.at(-1)).toMatchObject({
        action: "game-update",
        backupId: update.backupId,
        pinnedUntil: update.pinnedUntil,
        replacedPin: older.backupId,
        outcome: "ok",
      });
      await backup(agent);
      const later = await backup(agent);
      expect(copies()).toEqual([update.backupId, later.backupId]);
    },
  ],
  [
    "refuses bad options before anything runs",
    async () => {
      const agent = await harness.start(2);
      const id = "world-2026-12-23T09-00-00-000Z-0123456789ab";
      for (const pinSeconds of [59, 86401, 60.5, -60, "600", true, null, [600]]) {
        for (const action of ["world-backup", "game-update"]) {
          const reply = await agent.ask(action, { pinSeconds });
          expect(reply, `${action} ${pinSeconds}`).toMatchObject({ ok: false });
          expect(reply.error).toContain("from 60 to 86400");
        }
      }
      for (const releasePin of ["../world", `${id}/..`, `../${id}`, `${id}\n`, "", 5, null, [id]]) {
        const reply = await agent.ask("world-backup", { releasePin });
        expect(reply, String(releasePin)).toMatchObject({ ok: false });
        expect(reply.error).toContain("must be the backupId");
      }
      for (const [action, options] of [
        ["world-backup", { releasePin: id, pinSeconds: 600 }],
        ["game-update", { releasePin: id }],
      ] as const) {
        expect((await agent.ask(action, options)).error).toContain("no other option");
      }
      expect(harness.audit.every((entry) => entry.outcome === "refused")).toBe(true);
      expect(harness.effects).toEqual([]);
      expect(readdirSync(harness.backups)).toEqual([]);
    },
  ],
  [
    "refuses a pin with maxCount 1, announces none, and lets no earlier pin hold there",
    async () => {
      const two = await harness.start(2);
      expect(two.hello).toMatchObject({ backupPin: { maxSeconds: 86400 } });
      const pinned = await backup(two, { pinSeconds: 600 });
      const effects = harness.effects.length;
      const one = await harness.start(1);
      expect(one.hello).not.toHaveProperty("backupPin");
      for (const action of ["world-backup", "game-update"]) {
        const reply = await one.ask(action, { pinSeconds: 600 });
        expect(reply).toMatchObject({ ok: false });
        expect(reply.error).toContain("maxCount of at least 2");
      }
      expect(harness.effects).toHaveLength(effects);
      expect(copies()).toEqual([pinned.backupId]);
      const only = await backup(one);
      expect(copies()).toEqual([only.backupId]);
      expect((await harness.start(2, ["status"])).hello).not.toHaveProperty("backupPin");
    },
  ],
  [
    "takes an invalid record as no pin",
    async () => {
      const agent = await harness.start(2);
      const until = (seconds: number) => iso(Date.now() + seconds * 1000);
      const records: Record<string, (id: string) => string> = {
        empty: () => "",
        "not JSON": () => "{",
        null: () => "null",
        "no end": (backupId) => JSON.stringify({ backupId }),
        "a bad end": (backupId) => JSON.stringify({ backupId, until: "tomorrow" }),
        "an end over a day ahead": (backupId) => JSON.stringify({ backupId, until: until(90_000) }),
        "a missing backup": (id) =>
          JSON.stringify({
            backupId: `${id.slice(0, -1)}${id.endsWith("0") ? 1 : 0}`,
            until: until(600),
          }),
        "a path": (id) => JSON.stringify({ backupId: `../copies/${id}`, until: until(600) }),
        "an oversized file": (backupId) =>
          JSON.stringify({ backupId, until: until(600), more: "x".repeat(1024) }),
      };
      for (const [name, text] of Object.entries(records)) {
        const oldest = await backup(agent);
        writeFileSync(record(), text(String(oldest.backupId)));
        await backup(agent);
        await backup(agent);
        expect(copies(), name).toHaveLength(2);
        expect(copies(), name).not.toContain(oldest.backupId);
        // A new pin replaces it.
        const pinned = await backup(agent, { pinSeconds: 60 });
        expect(harness.audit.at(-1), name).not.toHaveProperty("replacedPin");
        expect(JSON.parse(readFileSync(record(), "utf8")).backupId).toBe(pinned.backupId);
        tick(60);
      }
      rmSync(record());
      mkdirSync(record());
      await backup(agent);
      await backup(agent);
      expect(copies()).toHaveLength(2);
    },
  ],
  [
    "fails the request, never over maxCount, when the pin can't be written",
    async () => {
      const agent = await harness.start(2);
      await backup(agent);
      await backup(agent);
      mkdirSync(record());
      tick();
      expect(await agent.ask("world-backup", { pinSeconds: 600 })).toMatchObject({ ok: false });
      expect(copies()).toHaveLength(2);
      expect(readdirSync(harness.backups).filter((name) => name.includes(".tmp-"))).toEqual([]);
    },
  ],
  [
    "never prunes the newest backup, even after the clock went back",
    async () => {
      const agent = await harness.start(2);
      const pinned = await backup(agent, { pinSeconds: 600 });
      await backup(agent);
      tick(-30);
      const newest = await backup(agent);
      expect(copies()).toEqual([newest.backupId, pinned.backupId]);
    },
  ],
  [
    "counts and prunes only its own backups, never a folder or file with a similar name",
    async () => {
      const agent = await harness.start(2);
      const pinned = await backup(agent, { pinSeconds: 600 });
      const id = String(pinned.backupId);
      const old = id.replace("world-2026", "world-2020");
      const folders = ["world-before-mods", "world-2020", `${old}-copy`, `my-${old}`, `${old}0`];
      for (const name of folders) mkdirSync(join(harness.backups, name));
      // A file, though its name is exactly a backup's.
      writeFileSync(join(harness.backups, old), "a file");
      for (let i = 0; i < 3; i++) {
        const { backupId } = await backup(agent);
        expect(readdirSync(harness.backups).sort()).toEqual(
          [".pin.json", ...folders, old, id, backupId].sort(),
        );
      }
    },
  ],
  [
    "behaves as before without the options (FR-10111)",
    async () => {
      const agent = await harness.start(2);
      expect(Object.keys(await backup(agent)).sort()).toEqual(["backupId", "ok", "requestId"]);
      tick();
      expect(Object.keys(await agent.ask("game-update")).sort()).toEqual([
        "backupId",
        "buildAfter",
        "buildBefore",
        "ok",
        "requestId",
      ]);
      for (const entry of harness.audit) {
        for (const key of ["pinnedUntil", "replacedPin", "releasePin", "released"]) {
          expect(entry).not.toHaveProperty(key);
        }
      }
      expect(existsSync(record())).toBe(false);
    },
  ],
];

function prepare(create: () => Promise<Harness>) {
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "opscrew-pin-"));
    mkdirSync(join(root, "serverfiles", "world"), { recursive: true });
    writeFileSync(join(root, "serverfiles", "world", "save"), "the world");
    writeFileSync(join(root, "serverfiles", "version.txt"), "build-1\n");
    vi.useFakeTimers({ toFake: ["Date"], now: START });
    harness = await create();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await harness.close();
    rmSync(root, { recursive: true, force: true });
  });
}

describe.each([
  ["Docker", dockerHarness],
  ["native LinuxGSM", nativeHarness],
] as const)("a pinned backup in the %s agent (feature 101)", (_name, create) => {
  prepare(create);

  it.each(CASES)("%s", (_case, run) => run());

  it.skipIf(process.platform === "win32")("takes a symlinked record as no pin", async () => {
    const agent = await harness.start(2);
    const oldest = await backup(agent, { pinSeconds: 600 });
    renameSync(record(), join(root, "elsewhere.json"));
    symlinkSync(join(root, "elsewhere.json"), record());
    await backup(agent);
    await backup(agent);
    expect(copies()).not.toContain(oldest.backupId);
  });

  it.skipIf(process.platform === "win32")("never counts or prunes a link", async () => {
    const agent = await harness.start(2);
    const pinned = await backup(agent, { pinSeconds: 600 });
    const link = String(pinned.backupId).replace("world-2026", "world-2020");
    symlinkSync(harness.world, join(harness.backups, link));
    await backup(agent);
    const later = await backup(agent);
    expect(copies()).toEqual([link, pinned.backupId, later.backupId]);
    expect(readFileSync(join(harness.world, "save"), "utf8")).toBe("the world");
  });
});

describe("the Docker agent's staging folder for a backup", () => {
  prepare(dockerHarness);
  const LEFT = ".pending-0123456789ab";

  it("goes at the next backup when a crash left it, and nothing else does", async () => {
    const agent = await harness.start(2);
    const kept = [".pending-other", ".pending-0123456789abc", "x.pending-0123456789ab", "mine"];
    for (const name of [LEFT, ...kept]) {
      mkdirSync(join(harness.backups, name));
      writeFileSync(join(harness.backups, name, "save"), "half");
    }
    // A file with the pattern's name isn't the agent's folder.
    writeFileSync(join(harness.backups, ".pending-ffffffffffff"), "a file");
    const { backupId } = await backup(agent);
    expect(readdirSync(harness.backups).sort()).toEqual(
      [...kept, ".pending-ffffffffffff", backupId].sort(),
    );
  });

  it.skipIf(process.platform === "win32")("is never a link", async () => {
    const agent = await harness.start(2);
    symlinkSync(harness.world, join(harness.backups, LEFT));
    await backup(agent);
    expect(readdirSync(harness.backups)).toContain(LEFT);
    expect(readFileSync(join(harness.world, "save"), "utf8")).toBe("the world");
  });
});

describe("a pinned game-update in the Docker agent", () => {
  prepare(dockerHarness);

  it("names the pinned backup when the update fails after it, so it can be released", async () => {
    const agent = await harness.start(2);
    // The update request can't be written: a folder is in its place.
    mkdirSync(join(root, "game-control", "update-request"));
    const reply = await agent.ask("game-update", { pinSeconds: 600 });
    expect(reply).toMatchObject({
      ok: false,
      backupId: copies()[0],
      pinnedUntil: iso(START + 600_000),
    });
    expect(harness.audit.at(-1)).toMatchObject({
      backupId: reply.backupId,
      pinnedUntil: reply.pinnedUntil,
      outcome: "refused",
    });
    expect(harness.effects.map((path) => path.split("/").at(-1))).toEqual(["stop", "start"]);
  });
});

describe("a pinned game-update in the native LinuxGSM agent", () => {
  prepare(nativeHarness);

  it("gives the update helper no input, and pins through the game user's data helper", async () => {
    const agent = await harness.start(2);
    const { backupId } = await agent.ask("game-update", { pinSeconds: 600 });
    expect(harness.effects).toEqual([
      "/usr/local/libexec/opscrew-linuxgsm-update-bot",
      `/usr/local/libexec/opscrew-linuxgsm-data-bot ${JSON.stringify({ action: "game-update", backupId, pinSeconds: 600 })}`,
    ]);
  });

  it("pins and names the backup of an update that failed after it", async () => {
    const agent = await harness.start(2);
    harness.failUpdate = true;
    const reply = await agent.ask("game-update", { pinSeconds: 600 });
    expect(reply).toMatchObject({
      ok: false,
      backupId: copies()[0],
      pinnedUntil: iso(START + 600_000),
    });
    expect(JSON.parse(readFileSync(record(), "utf8"))).toEqual({
      backupId: reply.backupId,
      until: reply.pinnedUntil,
    });
    expect(harness.audit.at(-1)).toMatchObject({
      backupId: reply.backupId,
      pinnedUntil: reply.pinnedUntil,
      outcome: "failed",
    });
  });

  it("refuses and announces no pin when the plan installs no data helper", async () => {
    const agent = await harness.start(2, ["game-update"]);
    expect(agent.hello).not.toHaveProperty("backupPin");
    const reply = await agent.ask("game-update", { pinSeconds: 600 });
    expect(reply).toMatchObject({ ok: false });
    expect(reply.error).toContain("grant world-backup as well");
    expect(harness.effects).toEqual([]);
  });

  it("answers an update whose pin failed without pinnedUntil, and audits it", async () => {
    const agent = await harness.start(2);
    mkdirSync(record());
    const reply = await agent.ask("game-update", { pinSeconds: 600 });
    expect(reply).toMatchObject({ ok: true, backupId: copies()[0] });
    expect(reply).not.toHaveProperty("pinnedUntil");
    expect(harness.audit.at(-1)).toMatchObject({ pin: "failed", outcome: "ok" });
  });

  it("checks the options again in the helper", async () => {
    const { runData } = await moduleOf<{
      runData(env: object, bounds: object, mode: string, input: object): Reply;
    }>(renderNativeGameAgentScript(), NATIVE_MAIN, "runData");
    const env = {
      OPSCREW_GAME_DATA_ROOT: join(root, "serverfiles"),
      OPSCREW_GAME_BACKUPS_ROOT: join(root, "game-backups"),
    };
    const id = "world-2026-12-23T09-00-00-000Z-0123456789ab";
    const refused = (maxCount: number, input: object) =>
      expect(
        () => runData(env, boundsOf(maxCount, ACTIONS), "--data", input),
        JSON.stringify(input),
      ).toThrow();
    for (const input of [
      { action: "world-backup", pinSeconds: 59 },
      { action: "world-backup", releasePin: "../copies" },
      { action: "world-backup", releasePin: id, pinSeconds: 600 },
      { action: "game-update" },
      { action: "game-update", backupId: id },
      { action: "game-update", backupId: id, pinSeconds: 600 },
      { action: "game-update", backupId: "../copies", pinSeconds: 600 },
    ]) {
      refused(2, input);
    }
    refused(1, { action: "world-backup", pinSeconds: 600 });
    expect(readdirSync(harness.backups)).toEqual([]);
  });
});

describe("the native data helper beside another one still running", () => {
  prepare(nativeHarness);
  const HOUR = 3600;

  async function helper(): Promise<() => string> {
    const { runData } = await moduleOf<{
      runData(env: object, bounds: object, mode: string, input: object): Reply;
    }>(renderNativeGameAgentScript(), NATIVE_MAIN, "runData");
    const env = {
      OPSCREW_GAME_DATA_ROOT: join(root, "serverfiles"),
      OPSCREW_GAME_BACKUPS_ROOT: join(root, "game-backups"),
    };
    return () =>
      String(runData(env, boundsOf(2, ACTIONS), "--data", { action: "world-backup" }).backupId);
  }

  it.each([
    ["older", 5],
    ["newer", -5],
  ])(
    "keeps both new copies when the %s one ends last, then returns to maxCount",
    async (_name, seconds) => {
      const agent = await harness.start(2);
      const pinned = await backup(agent, { pinSeconds: 600 });
      await backup(agent);
      const run = await helper();
      tick(30);
      const copy = fs.cpSync;
      let inner = "";
      vi.spyOn(fs, "cpSync").mockImplementationOnce((...args) => {
        // The other helper starts and ends while this one copies.
        tick(seconds);
        inner = run();
        copy(...args);
      });
      const outer = run();
      expect(inner < outer).toBe(seconds < 0);
      expect(copies()).toEqual([String(pinned.backupId), inner, outer].sort());
      tick(30);
      const next = run();
      expect(copies()).toEqual([pinned.backupId, next]);
    },
  );

  it("removes what a killed one left, once none can still be using it", async () => {
    const run = await helper();
    vi.spyOn(os, "uptime").mockReturnValue(2 * HOUR);
    const staging = (name: string, age: number) => {
      mkdirSync(join(harness.backups, name));
      writeFileSync(join(harness.backups, name, "save"), "half");
      const at = Date.now() / 1000 - age;
      utimesSync(join(harness.backups, name), at, at);
    };
    staging(".pending-aB3xY9", HOUR + 1);
    const kept = {
      ".pending-inUse1": HOUR - 1,
      // Its clock was ahead.
      ".pending-ahead1": -2 * HOUR,
      ".pending-other": 2 * HOUR,
      ".pending-aB3xY99": 2 * HOUR,
      "x.pending-aB3xY9": 2 * HOUR,
    };
    for (const [name, age] of Object.entries(kept)) staging(name, age);
    const file = join(harness.backups, ".pending-aFile1");
    writeFileSync(file, "a file");
    utimesSync(file, 0, 0);
    const backupId = run();
    expect(readdirSync(harness.backups).sort()).toEqual(
      [...Object.keys(kept), ".pending-aFile1", backupId].sort(),
    );
  });

  it("leaves every staging folder in the server's first hour, when its clock may still jump", async () => {
    const run = await helper();
    mkdirSync(join(harness.backups, ".pending-aB3xY9"));
    utimesSync(join(harness.backups, ".pending-aB3xY9"), 0, 0);
    const uptime = vi.spyOn(os, "uptime").mockReturnValue(HOUR - 1);
    run();
    expect(readdirSync(harness.backups)).toContain(".pending-aB3xY9");
    uptime.mockReturnValue(HOUR + 1);
    tick();
    run();
    expect(readdirSync(harness.backups)).not.toContain(".pending-aB3xY9");
  });

  it.skipIf(process.platform === "win32")("never follows a staging link", async () => {
    const run = await helper();
    vi.spyOn(os, "uptime").mockReturnValue(2 * HOUR);
    utimesSync(harness.world, 0, 0);
    symlinkSync(harness.world, join(harness.backups, ".pending-aLink1"));
    run();
    expect(readdirSync(harness.backups)).toContain(".pending-aLink1");
    expect(readFileSync(join(harness.world, "save"), "utf8")).toBe("the world");
  });
});
