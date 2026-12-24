import { createHash, createHmac } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expandFakeSecrets, fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import type { GameConfigField } from "./adapter";
import {
  type ConfigFileHandle,
  type ConfigFileStat,
  type ConfigRoot,
  configPathEscape,
  createGameConfigEditor,
  type GameConfigEntry,
  type GameConfigFiles,
  type GameConfigResult,
  isTypedConfigRequest,
  nodeConfigFiles,
} from "./edit";
import type { ValueChecks } from "./values";

const WINDOWS = process.platform === "win32";
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes);
const same = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean =>
  a !== undefined && b !== undefined && Buffer.from(a).equals(Buffer.from(b));

/** A fixture's text, its `{{FAKE:…}}` markers filled in. */
function fixture(path: string): Uint8Array {
  const url = new URL(`./__fixtures__/${path}`, import.meta.url);
  return encode(expandFakeSecrets(readFileSync(url, "utf8")));
}

/** Every fake secret the fixtures used here hold. */
const FIXTURE_SECRETS = [
  ...["rcon", "game", "admin"].map((seed) => fakeSecret("generic-password", seed)),
  fakeSecret("generic-password", "palworld"),
  fakeSecret("generic-password"),
];

const KEY = new Uint8Array(32).fill(7);
const OTHER_KEY = new Uint8Array(32).fill(9);
const revisionOf = (bytes: Uint8Array, key = KEY): string =>
  `r1.${createHmac("sha256", key).update(bytes).digest("hex")}`;

const CHECKS: ValueChecks = {
  knownSecrets: [fakeSecret("generic-password", "admin")],
  redact: (text) => text.replace(/(Bearer\s+)\S+/g, "$1[REDACTED]"),
};

const str = (pointer: string, maxLength = 64): GameConfigField => ({
  pointer,
  type: "string",
  maxLength,
  access: "read-write",
});
const int = (pointer: string, min: number, max: number, read = false): GameConfigField => ({
  pointer,
  type: "integer",
  min,
  max,
  access: read ? "read" : "read-write",
});
const bool = (pointer: string): GameConfigField => ({
  pointer,
  type: "boolean",
  access: "read-write",
});

/** Arma Reforger's config as the Docker data folder holds it, with plan.md D5's grant. */
const ARMA: GameConfigEntry = {
  path: "serverfiles/armarserver_config.json",
  format: "json",
  fields: [
    str("/game/name"),
    int("/game/maxPlayers", 1, 128),
    bool("/game/visible"),
    bool("/game/gameProperties/disableThirdPerson"),
    int("/bindPort", 1, 65535, true),
  ],
};
const ARMA_BYTES = fixture("json/armar-server.json");

/** Palworld's settings, whose one value packs many settings and the admin password. */
const PALWORLD: GameConfigEntry = {
  path: "Pal/Saved/Config/LinuxServer/PalWorldSettings.ini",
  format: "ini",
  fields: [str("/~1Script~1Pal.PalGameWorldSettings/OptionSettings", 256)],
};

/** ARK's settings, which the game writes back while it runs. */
const ARK: GameConfigEntry = {
  path: "ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini",
  format: "ini",
  fields: [int("/ServerSettings/MaxPlayers", 1, 255)],
  requireStopped: true,
};

const STOPPED = { running: false };
const RUNNING = { running: true };

// ---------------------------------------------------------------------------------------------
// The two file-system ports: an in-memory one and the real one on a temp folder. A wrapper adds
// a log of every call and lets a test fault, block or change things at any step, on either.
// ---------------------------------------------------------------------------------------------

const errno = (code: string, message = code): Error => Object.assign(new Error(message), { code });

interface MemoryNode {
  kind: ConfigFileStat["kind"];
  bytes: Uint8Array;
  mode: number;
  uid: number;
  gid: number;
  ino: number;
  ctimeMs: number;
  nlink: number;
}

const parentOf = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
};

/** A file system in memory, with one data root and one recovery root. */
class MemoryFiles implements GameConfigFiles {
  readonly uid = 1000;
  readonly nodes = new Map<string, MemoryNode>();
  private serial = 1;

  constructor() {
    this.nodes.set("data:", this.node("folder", new Uint8Array(), 0o755));
  }

  node(kind: MemoryNode["kind"], bytes: Uint8Array, mode: number, uid = this.uid): MemoryNode {
    const serial = this.serial++;
    return { kind, bytes, mode, uid, gid: uid, ino: serial, ctimeMs: serial, nlink: 1 };
  }

  /** Writes a file in place (keeping its inode), making its folders, as a game would. */
  put(root: ConfigRoot, path: string, bytes: Uint8Array, uid = this.uid): void {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index++) {
      const folder = `${root}:${parts.slice(0, index).join("/")}`;
      if (!this.nodes.has(folder))
        this.nodes.set(folder, this.node("folder", new Uint8Array(), 0o755));
    }
    const existing = this.nodes.get(`${root}:${path}`);
    if (existing) {
      existing.bytes = bytes;
      existing.ctimeMs = this.serial++;
    } else {
      this.nodes.set(`${root}:${path}`, this.node("file", bytes, 0o644, uid));
    }
  }

  private parent(root: ConfigRoot, path: string): void {
    const parent = this.nodes.get(`${root}:${parentOf(path)}`);
    if (parent === undefined) throw errno("ENOENT");
    if (parent.kind === "link") throw configPathEscape("a folder on the way is a link");
  }

  private statOf(node: MemoryNode): ConfigFileStat {
    const { kind, mode, uid, gid, ino, ctimeMs, nlink } = node;
    return { kind, dev: 1, ino, size: node.bytes.length, mode, uid, gid, nlink, ctimeMs };
  }

  private handle(node: MemoryNode): ConfigFileHandle {
    return {
      stat: async () => this.statOf(node),
      read: async () => node.bytes.slice(),
      write: async (bytes) => {
        node.bytes = Buffer.concat([node.bytes, bytes]);
        node.ctimeMs = this.serial++;
      },
      chmod: async (mode) => {
        node.mode = mode;
      },
      sync: async () => {},
      verify: async () => {},
      close: async () => {},
    };
  }

  async open(root: ConfigRoot, path: string) {
    this.parent(root, path);
    const node = this.nodes.get(`${root}:${path}`);
    if (node === undefined) throw errno("ENOENT");
    if (node.kind === "link") throw errno("ELOOP");
    return this.handle(node);
  }

  async create(root: ConfigRoot, path: string) {
    this.parent(root, path);
    if (this.nodes.has(`${root}:${path}`)) throw errno("EEXIST");
    const node = this.node("file", new Uint8Array(), 0o600);
    this.nodes.set(`${root}:${path}`, node);
    return this.handle(node);
  }

  async lstat(root: ConfigRoot, path: string) {
    const node = this.nodes.get(`${root}:${path}`);
    return node && this.statOf(node);
  }

  async list(root: ConfigRoot, folder: string) {
    const prefix = folder === "" ? `${root}:` : `${root}:${folder}/`;
    return [...this.nodes.keys()]
      .filter((key) => key.startsWith(prefix) && key.length > prefix.length)
      .map((key) => key.slice(prefix.length))
      .filter((name) => !name.includes("/"));
  }

  async folder(root: ConfigRoot, folder: string) {
    const node = this.nodes.get(`${root}:${folder}`);
    if (node === undefined) throw errno("ENOENT");
    if (node.kind !== "folder") throw configPathEscape("a folder on the way is a link");
    return this.statOf(node);
  }

  async link(root: ConfigRoot, from: string, to: string) {
    const node = this.nodes.get(`${root}:${from}`);
    if (node === undefined) throw errno("ENOENT");
    if (this.nodes.has(`${root}:${to}`)) throw errno("EEXIST");
    node.nlink++;
    this.nodes.set(`${root}:${to}`, node);
  }

  async rename(root: ConfigRoot, from: string, to: string) {
    const node = this.nodes.get(`${root}:${from}`);
    if (node === undefined) throw errno("ENOENT");
    this.nodes.delete(`${root}:${from}`);
    this.nodes.set(`${root}:${to}`, node);
  }

  async remove(root: ConfigRoot, path: string) {
    const node = this.nodes.get(`${root}:${path}`);
    if (node) node.nlink--;
    this.nodes.delete(`${root}:${path}`);
  }

  async syncFolder() {}

  async prepareRecovery() {
    if (!this.nodes.has("recovery:")) {
      this.nodes.set("recovery:", this.node("folder", new Uint8Array(), 0o700));
    }
  }
}

/** What a test can see and change of a port's files, the same way for both ports. */
interface Setup {
  readonly name: string;
  readonly files: GameConfigFiles;
  /** Writes a file in place, making its folders: the test's setup, or the game writing. */
  put(path: string, bytes: Uint8Array, root?: ConfigRoot): void;
  get(root: ConfigRoot, path: string): Uint8Array | undefined;
  /** The names in a folder, `[]` when it is missing. */
  names(root: ConfigRoot, folder?: string): string[];
  /** A file's or folder's permission bits, or `undefined` where the platform has none. */
  mode(root: ConfigRoot, path: string): number | undefined;
}

function memorySetup(): Setup {
  const files = new MemoryFiles();
  return {
    name: "memory",
    files,
    put: (path, bytes, root = "data") => files.put(root, path, bytes),
    get: (root, path) => files.nodes.get(`${root}:${path}`)?.bytes,
    names: (root, folder = "") => {
      if (!files.nodes.has(`${root}:${folder}`)) return [];
      const prefix = folder === "" ? `${root}:` : `${root}:${folder}/`;
      return [...files.nodes.keys()]
        .filter((key) => key.startsWith(prefix) && key.length > prefix.length)
        .map((key) => key.slice(prefix.length))
        .filter((name) => !name.includes("/"))
        .sort();
    },
    mode: (root, path) => files.nodes.get(`${root}:${path}`)?.mode,
  };
}

async function nodeSetup(): Promise<Setup> {
  const dir = await tempDir("game-config-");
  const roots = { data: join(dir, "data"), home: dir, recovery: join(dir, "recovery") };
  mkdirSync(roots.data);
  const full = (root: ConfigRoot, path: string) => join(roots[root], ...path.split("/"));
  return {
    name: "temp folder",
    files: nodeConfigFiles({ dataRoot: roots.data, recoveryRoot: roots.recovery }),
    put: (path, bytes, root = "data") => {
      mkdirSync(dirname(full(root, path)), { recursive: true });
      writeFileSync(full(root, path), bytes);
    },
    get: (root, path) => {
      const target = full(root, path);
      return existsSync(target) ? new Uint8Array(readFileSync(target)) : undefined;
    },
    names: (root, folder = "") => {
      const target = full(root, folder);
      return existsSync(target) ? readdirSync(target).sort() : [];
    },
    mode: (root, path) => (WINDOWS ? undefined : statSync(full(root, path)).mode & 0o777),
  };
}

const SETUPS: [string, () => Setup | Promise<Setup>][] = [
  ["memory", memorySetup],
  ["temp folder", nodeSetup],
];

type Hook = (op: string, root: ConfigRoot, path: string) => void | Promise<void>;

/** One call the wrapper saw: `<op> <root> <path>`. */
type Logged = string;

/**
 * `files` with each call logged, `before` called ahead of each (to fault, block or change things)
 * and `stat` able to change what a handle's `stat` returns.
 */
function hooked(
  files: GameConfigFiles,
  hooks: {
    before?: Hook;
    stat?: (root: ConfigRoot, path: string, stat: ConfigFileStat) => ConfigFileStat;
  } = {},
): { files: GameConfigFiles; log: Logged[] } {
  const log: Logged[] = [];
  const step = async (op: string, root: ConfigRoot, path: string) => {
    log.push(`${op} ${root} ${path}`);
    await hooks.before?.(op, root, path);
  };
  /** Runs `call` after the step's log line and hook. */
  const after =
    <T>(op: string, root: ConfigRoot, path: string, call: () => Promise<T>) =>
    async (): Promise<T> => {
      await step(op, root, path);
      return call();
    };
  const wrap = (handle: ConfigFileHandle, root: ConfigRoot, path: string): ConfigFileHandle => ({
    stat: after("stat", root, path, async () => {
      const stat = await handle.stat();
      return hooks.stat ? hooks.stat(root, path, stat) : stat;
    }),
    read: after("read", root, path, () => handle.read()),
    write: (bytes) => after("write", root, path, () => handle.write(bytes))(),
    chmod: (mode) => after("chmod", root, path, () => handle.chmod(mode))(),
    sync: after("sync", root, path, () => handle.sync()),
    verify: after("verify", root, path, () => handle.verify()),
    close: after("close", root, path, () => handle.close()),
  });
  return {
    log,
    files: {
      uid: files.uid,
      open: (root, path) =>
        after("open", root, path, async () => wrap(await files.open(root, path), root, path))(),
      create: (root, path) =>
        after("create", root, path, async () => wrap(await files.create(root, path), root, path))(),
      lstat: (root, path) => after("lstat", root, path, () => files.lstat(root, path))(),
      list: (root, folder) => after("list", root, folder, () => files.list(root, folder))(),
      folder: (root, folder) => after("folder", root, folder, () => files.folder(root, folder))(),
      link: (root, from, to) =>
        after("link", root, `${from} -> ${to}`, () => files.link(root, from, to))(),
      rename: (root, from, to) =>
        after("rename", root, `${from} -> ${to}`, () => files.rename(root, from, to))(),
      remove: (root, path) => after("remove", root, path, () => files.remove(root, path))(),
      syncFolder: (root, folder) =>
        after("syncFolder", root, folder, () => files.syncFolder(root, folder))(),
      prepareRecovery: after("prepareRecovery", "recovery", "", () => files.prepareRecovery()),
    },
  };
}

/** A promise a test resolves later, to hold a request at one step. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

const TEMP = /\.tmp-[0-9a-f]{16}$/;

// ---------------------------------------------------------------------------------------------
// Requests.
// ---------------------------------------------------------------------------------------------

const readRequest = (file = ARMA.path) => ({
  requestId: "read-1",
  action: "config-edit",
  op: "read",
  file,
});
const patchRequest = (revision: string, set: Record<string, unknown>, file = ARMA.path) => ({
  requestId: "patch-1",
  action: "config-edit",
  op: "patch",
  file,
  revision,
  set,
});
const rollbackRequest = (revision: string, file = ARMA.path) => ({
  requestId: "rollback-1",
  action: "config-edit",
  op: "rollback",
  file,
  revision,
});

function editorFor(
  files: GameConfigFiles,
  options: { entries?: GameConfigEntry[]; key?: Uint8Array } = {},
) {
  return createGameConfigEditor({
    entries: options.entries ?? [ARMA, PALWORLD, ARK],
    files,
    revisionKey: options.key ?? KEY,
    checks: CHECKS,
    now: () => new Date("2026-12-17T10:00:00.000Z"),
  });
}

type Editor = ReturnType<typeof editorFor>;

/** The reply's fields, failing the test on an error reply. */
function ok(result: GameConfigResult): Record<string, unknown> {
  if (!result.reply.ok) {
    throw new Error(`expected ok, got ${result.reply.code}: ${result.reply.error}`);
  }
  return result.reply as unknown as Record<string, unknown>;
}

/** The refusal code of a result, failing the test on success. */
function code(result: GameConfigResult): string {
  if (result.reply.ok) throw new Error("expected a refusal");
  return result.reply.code;
}

async function currentRevision(editor: Editor, file = ARMA.path): Promise<string> {
  return ok(await editor.handle(readRequest(file), STOPPED)).revision as string;
}

const ARMA_PATCH = { "/game/maxPlayers": 48, "/game/gameProperties/disableThirdPerson": true };
const ARMA_PATCHED = encode(
  decode(ARMA_BYTES)
    .replace('"maxPlayers": 64', '"maxPlayers": 48')
    .replace('"disableThirdPerson": false', '"disableThirdPerson": true'),
);

/** The recovery folder's files and their bytes. */
function recoveryState(setup: Setup): [string, string][] {
  return setup
    .names("recovery")
    .map((name) => [name, Buffer.from(setup.get("recovery", name) ?? []).toString("hex")]);
}

/** True when no temp file of the agent's is left in the file's folder or the recovery folder. */
function noTemps(setup: Setup, path = ARMA.path): boolean {
  return [...setup.names("data", parentOf(path)), ...setup.names("recovery")].every(
    (name) => !TEMP.test(name),
  );
}

// ---------------------------------------------------------------------------------------------
// The tests.
// ---------------------------------------------------------------------------------------------

describe("isTypedConfigRequest", () => {
  it("is true for a request naming op, file or set, and false for a legacy one", () => {
    expect(isTypedConfigRequest({ action: "config-edit", op: "read", file: "a.json" })).toBe(true);
    expect(isTypedConfigRequest({ action: "config-edit", file: "a.json" })).toBe(true);
    expect(isTypedConfigRequest({ action: "config-edit", set: {} })).toBe(true);
    expect(isTypedConfigRequest({ action: "config-edit", path: "a.ini", updates: {} })).toBe(false);
    expect(isTypedConfigRequest(null)).toBe(false);
  });
});

describe("createGameConfigEditor", () => {
  it("refuses a revision key shorter than 32 bytes", () => {
    expect(() =>
      createGameConfigEditor({
        entries: [ARMA],
        files: new MemoryFiles(),
        revisionKey: new Uint8Array(16),
        checks: CHECKS,
      }),
    ).toThrow(/32 random bytes/);
  });
});

// The temp folder port fsyncs every write, which is slow on a busy CI or container disk.
describe.each(SETUPS)("the edit core on the %s port", { timeout: 20_000 }, (_name, makeSetup) => {
  async function armaSetup(): Promise<Setup> {
    const setup = await makeSetup();
    setup.put(ARMA.path, ARMA_BYTES);
    return setup;
  }

  describe("revisions", () => {
    it("are r1. and the HMAC-SHA-256 of the file's bytes with the key", async () => {
      const setup = await armaSetup();
      const revision = await currentRevision(editorFor(setup.files));
      expect(revision).toBe(revisionOf(ARMA_BYTES));
      expect(revision).not.toContain(createHash("sha256").update(ARMA_BYTES).digest("hex"));
    });

    it("differ with another key, so a revision from before a restart is stale", async () => {
      const setup = await armaSetup();
      const before = await currentRevision(editorFor(setup.files));
      const restarted = editorFor(setup.files, { key: OTHER_KEY });
      expect(await currentRevision(restarted)).toBe(revisionOf(ARMA_BYTES, OTHER_KEY));
      expect(await currentRevision(restarted)).not.toBe(before);
      const result = await restarted.handle(patchRequest(before, ARMA_PATCH), STOPPED);
      expect(code(result)).toBe("stale-revision");
      expect(same(setup.get("data", ARMA.path), ARMA_BYTES)).toBe(true);
    });
  });

  describe("reads", () => {
    it("return each granted field with its type, access and value, and nothing else", async () => {
      const setup = await armaSetup();
      const reply = ok(await editorFor(setup.files).handle(readRequest(), RUNNING));
      expect(reply).toEqual({
        ok: true,
        requestId: "read-1",
        op: "read",
        file: ARMA.path,
        format: "json",
        adapter: "json@1",
        revision: revisionOf(ARMA_BYTES),
        requireStopped: false,
        running: true,
        fields: [
          {
            pointer: "/game/name",
            type: "string",
            access: "read-write",
            state: "set",
            value: "OpsCrew fixture server",
          },
          {
            pointer: "/game/maxPlayers",
            type: "integer",
            access: "read-write",
            state: "set",
            value: 64,
          },
          {
            pointer: "/game/visible",
            type: "boolean",
            access: "read-write",
            state: "set",
            value: true,
          },
          {
            pointer: "/game/gameProperties/disableThirdPerson",
            type: "boolean",
            access: "read-write",
            state: "set",
            value: false,
          },
          { pointer: "/bindPort", type: "integer", access: "read", state: "set", value: 2001 },
        ],
      });
    });

    describe("a file with more than 50 granted fields (FR-8985)", () => {
      const BIG: GameConfigEntry = {
        path: "big.json",
        format: "json",
        fields: Array.from({ length: 200 }, (_, i) => int(`/k${i}`, 0, 1000)),
      };
      const TEXT = JSON.stringify(Object.fromEntries(BIG.fields.map((_, i) => [`k${i}`, i])));
      const ask = (pointers?: unknown) => ({
        ...readRequest(BIG.path),
        ...(pointers === undefined ? {} : { pointers }),
      });
      const pointersFrom = (at: number, count = 50) =>
        BIG.fields.slice(at, at + count).map((field) => field.pointer);
      async function bigSetup() {
        const setup = await makeSetup();
        setup.put(BIG.path, encode(TEXT));
        return editorFor(setup.files, { entries: [BIG, ARMA] });
      }

      it("reads the named fields in the order asked, with one revision for an unchanged file", async () => {
        const editor = await bigSetup();
        const revisions = new Set<unknown>();
        for (let at = 0; at < 200; at += 50) {
          const pointers = pointersFrom(at).reverse();
          const result = await editor.handle(ask(pointers), STOPPED);
          const reply = ok(result);
          revisions.add(reply.revision);
          expect(reply.fields).toEqual(
            pointers.map((pointer) => ({
              pointer,
              type: "integer",
              access: "read-write",
              state: "set",
              value: Number(pointer.slice(2)),
            })),
          );
          expect(result.audit).toMatchObject({ op: "read", pointers, outcome: "ok" });
        }
        expect(revisions.size).toBe(1);
        const [revision] = revisions as Set<string>;
        const patched = await editor.handle(
          patchRequest(revision as string, { "/k199": 7 }, BIG.path),
          STOPPED,
        );
        expect(ok(patched).changed).toEqual(["/k199"]);
        const after = ok(await editor.handle(ask(["/k199"]), STOPPED));
        expect(after.revision).not.toBe(revision);
        expect(after.fields).toMatchObject([{ pointer: "/k199", value: 7 }]);
        const back = await editor.handle(
          rollbackRequest(after.revision as string, BIG.path),
          STOPPED,
        );
        expect(ok(back)).toMatchObject({ revision, changed: ["/k199"] });
      });

      it("asks for names without a list, and refuses a list it can't answer", async () => {
        const editor = await bigSetup();
        const unnamed = await editor.handle(ask(), STOPPED);
        expect(code(unnamed)).toBe("too-many-fields");
        expect((unnamed.reply as { error: string }).error).toContain(
          "up to 50 of them in pointers",
        );
        for (const [pointers, expected] of [
          [["/k1", "/other"], "not-granted"],
          [["/k1", "/k1"], "bad-request"],
          [pointersFrom(0, 51), "bad-request"],
          [[], "bad-request"],
          [["/k1", 2], "bad-request"],
          ["/k1", "bad-request"],
          [{ 0: "/k1", length: 1 }, "bad-request"],
          [null, "bad-request"],
        ] as const) {
          const result = await editor.handle(ask(pointers), STOPPED);
          expect(code(result), JSON.stringify(pointers)).toBe(expected);
          expect(JSON.stringify(result)).not.toContain("/other");
        }
        for (const request of [
          { ...patchRequest("r1.x", { "/k1": 1 }, BIG.path), pointers: ["/k1"] },
          { ...rollbackRequest("r1.x", BIG.path), pointers: ["/k1"] },
        ]) {
          expect(code(await editor.handle(request, STOPPED))).toBe("bad-request");
        }
      });

      it("names fields of a small file too, which still answers in full without a list", async () => {
        const setup = await armaSetup();
        const editor = editorFor(setup.files);
        const all = ok(await editor.handle(readRequest(), STOPPED));
        expect(all.fields).toHaveLength(ARMA.fields.length);
        const one = await editor.handle({ ...readRequest(), pointers: ["/bindPort"] }, STOPPED);
        expect(ok(one).fields).toEqual(
          (all.fields as { pointer: string }[]).filter((field) => field.pointer === "/bindPort"),
        );
        expect(ok(one).revision).toBe(all.revision);
      });
    });

    it("say that a file runs others, which can override its settings (FR-8970)", async () => {
      const setup = await makeSetup();
      const entry = (path: string): GameConfigEntry => ({
        path,
        format: "cvars",
        fields: [str("/sv_hostname")],
      });
      const editor = editorFor(setup.files, { entries: [entry("server.cfg"), entry("plain.cfg")] });
      setup.put("server.cfg", encode('sv_hostname "One"\nexec banned_user.cfg\n'));
      setup.put("plain.cfg", encode('sv_hostname "Two"\n// exec banned_user.cfg\n'));
      const runs = await editor.handle(readRequest("server.cfg"), STOPPED);
      expect(ok(runs).runsOtherFiles).toBe(true);
      expect(JSON.stringify(runs)).not.toContain("banned_user");
      const plain = ok(await editor.handle(readRequest("plain.cfg"), STOPPED));
      expect(plain).not.toHaveProperty("runsOtherFiles");
    });

    it("read Palworld's aggregate value as sensitive, with no value", async () => {
      const setup = await makeSetup();
      setup.put(PALWORLD.path, fixture("ini/aggregate.ini"));
      const reply = ok(await editorFor(setup.files).handle(readRequest(PALWORLD.path), STOPPED));
      expect(reply.adapter).toBe("ini@2");
      expect(reply.fields).toEqual([
        {
          pointer: "/~1Script~1Pal.PalGameWorldSettings/OptionSettings",
          type: "string",
          access: "read-write",
          state: "sensitive",
        },
      ]);
    });

    it("show sensitive, redacted and out-of-limits values without their values", async () => {
      const setup = await makeSetup();
      const entry: GameConfigEntry = {
        path: "motd.json",
        format: "json",
        fields: [str("/a"), str("/b"), str("/c", 4), int("/d", 1, 10), str("/e")],
      };
      setup.put(
        entry.path,
        encode(
          JSON.stringify({
            a: `x ${fakeSecret("generic-password", "admin")}`,
            b: "Bearer abcdefghij",
            c: "toolong",
            d: 11,
            e: "fine",
          }),
        ),
      );
      const reply = ok(
        await editorFor(setup.files, { entries: [entry] }).handle(readRequest(entry.path), STOPPED),
      );
      expect(
        (reply.fields as { state: string; value?: unknown }[]).map((f) => [f.state, f.value]),
      ).toEqual([
        ["sensitive", undefined],
        ["redacted", undefined],
        ["invalid", undefined],
        ["invalid", undefined],
        ["set", "fine"],
      ]);
    });

    it("refuse a missing file with missing-file", async () => {
      const setup = await makeSetup();
      const result = await editorFor(setup.files).handle(readRequest(), STOPPED);
      expect(code(result)).toBe("missing-file");
      expect(result.reply).toMatchObject({ ok: false, requestId: "read-1", op: "read" });
    });

    it("refuse content the format doesn't accept, with the line and no content", async () => {
      const setup = await makeSetup();
      setup.put(ARMA.path, fixture("json/comments.jsonc"));
      const result = await editorFor(setup.files).handle(readRequest(), STOPPED);
      expect(result.reply).toMatchObject({ ok: false, code: "unsupported-content", line: 2 });
      expect(JSON.stringify(result)).not.toContain("player limit");
    });
  });

  describe("patches", () => {
    it("change only the patched values' bytes and return the new revision", async () => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files);
      const revision = await currentRevision(editor);
      const reply = ok(await editor.handle(patchRequest(revision, ARMA_PATCH), STOPPED));
      expect(reply).toEqual({
        ok: true,
        requestId: "patch-1",
        op: "patch",
        revision: revisionOf(ARMA_PATCHED),
        changed: ["/game/maxPlayers", "/game/gameProperties/disableThirdPerson"],
        restartRequired: false,
      });
      expect(decode(setup.get("data", ARMA.path))).toBe(decode(ARMA_PATCHED));
      expect(noTemps(setup)).toBe(true);
    });

    it("say a restart is needed only when the game runs and something changed", async () => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files);
      let revision = await currentRevision(editor);
      const changed = ok(
        await editor.handle(patchRequest(revision, { "/game/maxPlayers": 10 }), RUNNING),
      );
      expect(changed.restartRequired).toBe(true);
      revision = changed.revision as string;
      const unchanged = ok(
        await editor.handle(patchRequest(revision, { "/game/maxPlayers": 10 }), RUNNING),
      );
      expect(unchanged.restartRequired).toBe(false);
      const stopped = ok(
        await editor.handle(patchRequest(revision, { "/game/maxPlayers": 12 }), STOPPED),
      );
      expect(stopped.restartRequired).toBe(false);
    });

    it("write nothing and keep the revision when nothing changes", async () => {
      const setup = await armaSetup();
      const { files, log } = hooked(setup.files);
      const editor = editorFor(files);
      const revision = await currentRevision(editor);
      const reply = ok(
        await editor.handle(
          patchRequest(revision, { "/game/maxPlayers": 64, "/game/visible": true }),
          RUNNING,
        ),
      );
      expect(reply).toMatchObject({ revision, changed: [], restartRequired: false });
      expect(log.filter((line) => /^(create|rename|remove)/.test(line))).toEqual([]);
      expect(setup.names("recovery")).toEqual([]);
    });

    it("add a missing granted leaf to its existing object", async () => {
      const setup = await makeSetup();
      const entry: GameConfigEntry = {
        path: "a.json",
        format: "json",
        fields: [str("/game/motd")],
      };
      setup.put(entry.path, encode('{\n  "game": {\n    "name": "x"\n  }\n}\n'));
      const editor = editorFor(setup.files, { entries: [entry] });
      const revision = await currentRevision(editor, entry.path);
      const read = ok(await editor.handle(readRequest(entry.path), STOPPED));
      expect((read.fields as { state: string }[])[0]?.state).toBe("missing");
      ok(await editor.handle(patchRequest(revision, { "/game/motd": "Hi" }, entry.path), STOPPED));
      expect(decode(setup.get("data", entry.path))).toBe(
        '{\n  "game": {\n    "name": "x",\n    "motd": "Hi"\n  }\n}\n',
      );
    });

    it("refuse a missing file with missing-file", async () => {
      const setup = await makeSetup();
      const result = await editorFor(setup.files).handle(
        patchRequest(revisionOf(ARMA_BYTES), ARMA_PATCH),
        STOPPED,
      );
      expect(code(result)).toBe("missing-file");
      expect(setup.names("data", "serverfiles")).toEqual([]);
    });

    it("refuse a patch to Palworld's sensitive aggregate value, writing nothing", async () => {
      const setup = await makeSetup();
      const bytes = fixture("ini/aggregate.ini");
      setup.put(PALWORLD.path, bytes);
      const editor = editorFor(setup.files);
      const revision = await currentRevision(editor, PALWORLD.path);
      const result = await editor.handle(
        patchRequest(
          revision,
          { "/~1Script~1Pal.PalGameWorldSettings/OptionSettings": "(Difficulty=Hard)" },
          PALWORLD.path,
        ),
        STOPPED,
      );
      expect(code(result)).toBe("sensitive");
      expect(same(setup.get("data", PALWORLD.path), bytes)).toBe(true);
    });

    it('refuse a new value holding Password="x" as sensitive', async () => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files);
      const revision = await currentRevision(editor);
      const result = await editor.handle(
        patchRequest(revision, { "/game/name": 'Password="x"' }),
        STOPPED,
      );
      expect(code(result)).toBe("sensitive");
      expect(same(setup.get("data", ARMA.path), ARMA_BYTES)).toBe(true);
    });

    it("overwrite a stored value outside its limits", async () => {
      const setup = await makeSetup();
      setup.put(
        ARMA.path,
        encode(decode(ARMA_BYTES).replace('"maxPlayers": 64', '"maxPlayers": 500')),
      );
      const editor = editorFor(setup.files);
      const read = ok(await editor.handle(readRequest(), STOPPED));
      expect((read.fields as { state: string }[])[1]?.state).toBe("invalid");
      const reply = ok(
        await editor.handle(
          patchRequest(read.revision as string, { "/game/maxPlayers": 50 }),
          STOPPED,
        ),
      );
      expect(reply.changed).toEqual(["/game/maxPlayers"]);
    });
  });

  describe("refused requests", () => {
    const REFUSALS: [string, (revision: string) => unknown, string][] = [
      [
        "an ungranted pointer",
        (r) => patchRequest(r, { "/game/passwordAdmin": "x" }),
        "not-granted",
      ],
      ["an ungranted file", (r) => patchRequest(r, { "/a": 1 }, "other.json"), "not-granted"],
      ["a read field", (r) => patchRequest(r, { "/bindPort": 2002 }), "read-only"],
      ["a wrong type", (r) => patchRequest(r, { "/game/maxPlayers": "48" }), "invalid-value"],
      [
        "a value out of its limits",
        (r) => patchRequest(r, { "/game/maxPlayers": 129 }),
        "invalid-value",
      ],
      [
        "a control character",
        (r) => patchRequest(r, { "/game/name": "a\u0007b" }),
        "invalid-value",
      ],
      ["a line break", (r) => patchRequest(r, { "/game/name": "a\nb" }), "invalid-value"],
      [
        "more than 50 fields",
        (r) =>
          patchRequest(r, Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`/f${i}`, 1]))),
        "bad-request",
      ],
      ["no fields", (r) => patchRequest(r, {}), "bad-request"],
      ["op with path", (r) => ({ ...patchRequest(r, ARMA_PATCH), path: ARMA.path }), "bad-request"],
      ["op with updates", () => ({ ...readRequest(), updates: { a: "b" } }), "bad-request"],
      ["file without op", () => ({ action: "config-edit", file: ARMA.path }), "bad-request"],
      [
        "set without op",
        (r) => ({ action: "config-edit", set: ARMA_PATCH, revision: r }),
        "bad-request",
      ],
      ["an unknown op", () => ({ ...readRequest(), op: "delete" }), "bad-request"],
      [
        "a patch without a revision",
        () => ({ ...readRequest(), op: "patch", set: ARMA_PATCH }),
        "bad-request",
      ],
      [
        "a read with set",
        (r) => ({ ...readRequest(), set: ARMA_PATCH, revision: r }),
        "bad-request",
      ],
      [
        "a request id that isn't plain",
        () => ({ ...readRequest(), requestId: "a b\n" }),
        "bad-request",
      ],
    ];

    it.each(REFUSALS)("refuse %s, writing nothing", async (_label, request, expected) => {
      const setup = await armaSetup();
      const { files, log } = hooked(setup.files);
      const editor = editorFor(files);
      const revision = await currentRevision(editor);
      const result = await editor.handle(request(revision), STOPPED);
      expect(code(result)).toBe(expected);
      expect(result.audit).toMatchObject({ outcome: "refused", code: expected });
      expect(typeof (result.reply as { error?: string }).error).toBe("string");
      expect(log.filter((line) => /^(create|rename|remove)/.test(line))).toEqual([]);
      expect(same(setup.get("data", ARMA.path), ARMA_BYTES)).toBe(true);
    });
  });

  describe("entry paths", () => {
    /** Paths that aren't a plain path inside the data folder. */
    const NOT_PLAIN = [
      "../outside/x.json",
      "serverfiles/../../outside/x.json",
      "/etc/x.json",
      "C:/x.json",
      "serverfiles\\x.json",
      "serverfiles/x\u0000.json",
      "serverfiles//x.json",
      "serverfiles/",
      "./x.json",
      "serverfiles/./x.json",
      "serverfiles/..",
    ];
    /** Paths a shell, tmux or the system reads, refused as the legacy rule refuses them. */
    const NOT_GAME = [
      "lgsm/config-default/config-lgsm/armarserver/_default.cfg",
      "serverfiles/lgsm/x.cfg",
      "config-lgsm/armarserver/common.cfg",
      "LGSM/x.cfg",
      "tmux/x.conf",
      ".config/environment.d/x.conf",
      "systemd/user/x.conf",
      "pip/pip.conf",
      ".pip/pip.conf",
      "gnupg/x.conf",
      ".gnupg/x.conf",
      "secrets-armarserver.cfg",
      "serverfiles/Secrets-x.json",
      ".bashrc",
      "serverfiles/.hidden.json",
    ];

    it.each([...NOT_PLAIN, ...NOT_GAME])(
      "refuses an entry at %j as path-escape for every op, before touching a file",
      async (path) => {
        const setup = await armaSetup();
        const entry: GameConfigEntry = { ...ARMA, path };
        const { files, log } = hooked(setup.files);
        const editor = editorFor(files, { entries: [entry] });
        const revision = revisionOf(ARMA_BYTES);
        for (const request of [
          readRequest(path),
          patchRequest(revision, ARMA_PATCH, path),
          rollbackRequest(revision, path),
        ]) {
          const result = await editor.handle(request, STOPPED);
          expect(code(result)).toBe("path-escape");
          expect(result.audit).toMatchObject({ outcome: "refused", code: "path-escape" });
        }
        expect(log).toEqual([]);
      },
    );

    it("says why a file a shell or the system reads is refused, and what to do", async () => {
      const setup = await armaSetup();
      const path = "lgsm/config-lgsm/armarserver/common.cfg";
      const editor = editorFor(setup.files, { entries: [{ ...ARMA, path }] });
      const result = await editor.handle(readRequest(path), STOPPED);
      expect(result.reply).toMatchObject({ code: "path-escape" });
      expect((result.reply as { error: string }).error).toMatch(/LinuxGSM or the system/);
      expect((result.reply as { error: string }).error).toMatch(/writableConfigs/);
    });

    it.each([
      "serverfiles/lgsm.json",
      "serverfiles/mysecrets-x.json",
      "serverfiles/x.json.d/y.json",
      "serverfiles/a..b.json",
    ])("lets a plain game file at %j through to the file system", async (path) => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files, { entries: [{ ...ARMA, path }] });
      expect(code(await editor.handle(readRequest(path), STOPPED))).toBe("missing-file");
    });
  });

  describe("refusal messages", () => {
    const errorOf = (result: GameConfigResult): string => (result.reply as { error: string }).error;

    it("names a missing parent, section or array path in unsupported-content", async () => {
      const setup = await armaSetup();
      const entry: GameConfigEntry = { ...ARMA, fields: [int("/absent/maxPlayers", 1, 128)] };
      const editor = editorFor(setup.files, { entries: [entry] });
      const result = await editor.handle(
        patchRequest(await currentRevision(editor), { "/absent/maxPlayers": 4 }),
        STOPPED,
      );
      expect(code(result)).toBe("unsupported-content");
      expect(errorOf(result)).toMatch(/parent/);
      expect(errorOf(result)).toMatch(/section/);
      expect(errorOf(result)).toMatch(/array/);
    });

    it("names no single format's reader in unsupported-content", async () => {
      const setup = await makeSetup();
      const entry: GameConfigEntry = { path: "x.yml", format: "yaml", fields: [str("/a")] };
      setup.put(entry.path, encode("a: &anchor text\nb: *anchor\n"));
      const result = await editorFor(setup.files, { entries: [entry] }).handle(
        readRequest(entry.path),
        STOPPED,
      );
      expect(code(result)).toBe("unsupported-content");
      expect(errorOf(result)).toMatch(/one block per name|anchor/);
      expect(errorOf(result)).toMatch(/by hand, then read it again/);
      // Both agents pass on only a printable line of at most 1024 characters.
      expect(errorOf(result)).toMatch(/^[ -~]{1,1024}$/);
    });

    it("gives too-large a next step", async () => {
      const setup = await makeSetup();
      setup.put(ARMA.path, new Uint8Array(1024 * 1024 + 1).fill(0x20));
      const result = await editorFor(setup.files).handle(readRequest(), STOPPED);
      expect(code(result)).toBe("too-large");
      expect(errorOf(result)).toMatch(/Make the file smaller by hand/);
    });

    it("gives no-recovery a next step", async () => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files);
      const result = await editor.handle(rollbackRequest(await currentRevision(editor)), STOPPED);
      expect(code(result)).toBe("no-recovery");
      expect(errorOf(result)).toMatch(/Read the file, then set the values you want with a patch/);
    });
  });

  describe("one change at a time", () => {
    it("refuses a stale revision and writes nothing", async () => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files);
      const old = await currentRevision(editor);
      ok(await editor.handle(patchRequest(old, { "/game/maxPlayers": 30 }), STOPPED));
      const written = setup.get("data", ARMA.path);
      const result = await editor.handle(patchRequest(old, { "/game/maxPlayers": 40 }), STOPPED);
      expect(code(result)).toBe("stale-revision");
      expect(same(setup.get("data", ARMA.path), written)).toBe(true);
    });

    it("writes exactly once for two patches against one revision at the same moment", async () => {
      const setup = await armaSetup();
      const { files, log } = hooked(setup.files);
      const editor = editorFor(files);
      const revision = await currentRevision(editor);
      const results = await Promise.all([
        editor.handle(patchRequest(revision, { "/game/maxPlayers": 30 }), STOPPED),
        editor.handle(patchRequest(revision, { "/game/maxPlayers": 40 }), STOPPED),
      ]);
      expect(results.map((result) => result.reply.ok)).toEqual([true, false]);
      expect(code(results[1] as GameConfigResult)).toBe("busy");
      expect(
        log.filter((line) => line.startsWith(`rename data `) && line.endsWith(`-> ${ARMA.path}`)),
      ).toHaveLength(1);
    });

    it("refuses a second change at once while one runs, and still serves a read", async () => {
      const setup = await armaSetup();
      const held = gate();
      const reached = gate();
      const { files } = hooked(setup.files, {
        before: async (op, root, path) => {
          if (op === "sync" && root === "data" && TEMP.test(path)) {
            reached.open();
            await held.wait;
          }
        },
      });
      const editor = editorFor(files);
      const revision = await currentRevision(editor);
      const first = editor.handle(patchRequest(revision, { "/game/maxPlayers": 30 }), STOPPED);
      await reached.wait;
      const second = await editor.handle(
        patchRequest(revision, { "/game/maxPlayers": 40 }),
        STOPPED,
      );
      expect(code(second)).toBe("busy");
      expect(code(await editor.handle(rollbackRequest(revision), STOPPED))).toBe("busy");
      const read = ok(await editor.handle(readRequest(), STOPPED));
      expect(read.revision).toBe(revision);
      held.open();
      expect(ok(await first).changed).toEqual(["/game/maxPlayers"]);
      ok(
        await editor.handle(
          patchRequest(ok(await first).revision as string, { "/game/maxPlayers": 41 }),
          STOPPED,
        ),
      );
    });
  });

  describe("write faults", () => {
    const fault = (op: string, root: ConfigRoot, pattern: RegExp, error: () => Error) => ({
      before: (o: string, r: ConfigRoot, p: string) => {
        if (o === op && r === root && pattern.test(p)) throw error();
      },
    });
    const FAULTS: [
      string,
      (setup: Setup) => Parameters<typeof hooked>[1],
      string,
      /** The data file's bytes afterwards, when not the bytes before the patch. */
      Uint8Array?,
    ][] = [
      [
        "creating the temp file",
        () => fault("create", "data", TEMP, () => errno("ENOSPC")),
        "write-failed",
      ],
      ["writing it", () => fault("write", "data", TEMP, () => errno("ENOSPC")), "write-failed"],
      ["fsync", () => fault("sync", "data", TEMP, () => errno("EIO")), "write-failed"],
      [
        "rename",
        () => fault("rename", "data", /\.tmp-[0-9a-f]{16} -> /, () => errno("EXDEV")),
        "write-failed",
      ],
      [
        "writing the recovery copy",
        () => fault("write", "recovery", TEMP, () => errno("ENOSPC")),
        "write-failed",
      ],
      [
        "no write access to the file's folder",
        () => fault("create", "data", TEMP, () => errno("EACCES")),
        "owner-mismatch",
      ],
      [
        "no permission to create in the recovery folder",
        () => fault("create", "recovery", TEMP, () => errno("EPERM")),
        "owner-mismatch",
      ],
      [
        "an owner mismatch",
        () => ({
          stat: (root, path, stat) =>
            root === "data" && TEMP.test(path) ? { ...stat, uid: stat.uid + 1 } : stat,
        }),
        "owner-mismatch",
      ],
      [
        "a change of size before the rename",
        (setup) => ({
          before: (op, root, path) => {
            if (op === "lstat" && root === "data" && path === ARMA.path) {
              setup.put(ARMA.path, encode(`${decode(ARMA_BYTES)}\n`));
            }
          },
        }),
        "changed-during-write",
        encode(`${decode(ARMA_BYTES)}\n`),
      ],
      [
        "a /proc/self/fd path outside the root",
        () =>
          fault("verify", "data", TEMP, () =>
            configPathEscape("the temp file is outside the data folder"),
          ),
        "path-escape",
      ],
    ];

    it.each(FAULTS)(
      "%s leaves the file, the recovery copy and its record as they were, and no temp file",
      async (_label, hooks, expected, after) => {
        const setup = await armaSetup();
        // A first patch leaves a recovery copy and its record for the fault to keep.
        const plain = editorFor(setup.files);
        let revision = await currentRevision(plain);
        revision = ok(
          await plain.handle(patchRequest(revision, { "/game/maxPlayers": 30 }), STOPPED),
        ).revision as string;
        const before = setup.get("data", ARMA.path);
        const recovery = recoveryState(setup);
        expect(recovery).toHaveLength(2);

        const { files } = hooked(setup.files, hooks(setup));
        const result = await editorFor(files).handle(patchRequest(revision, ARMA_PATCH), STOPPED);
        expect(code(result)).toBe(expected);
        expect(same(setup.get("data", ARMA.path), after ?? before)).toBe(true);
        expect(recoveryState(setup)).toEqual(recovery);
        expect(noTemps(setup)).toBe(true);
        expect(result.audit).toMatchObject({ op: "patch", outcome: "refused", code: expected });
      },
    );

    it("names the owner in an owner mismatch", async () => {
      const setup = await armaSetup();
      const { files } = hooked(setup.files, {
        stat: (root, path, stat) =>
          root === "data" && TEMP.test(path) ? { ...stat, uid: 4242 } : stat,
      });
      const editor = editorFor(files);
      const result = await editor.handle(
        patchRequest(await currentRevision(editor), ARMA_PATCH),
        STOPPED,
      );
      expect(result.reply).toMatchObject({ code: "owner-mismatch" });
      expect((result.reply as { error: string }).error).toMatch(/belongs to uid \d+ and gid \d+/);
      expect((result.reply as { error: string }).error).toMatch(/uid 4242/);
    });

    it("names the folder it may not create in", async () => {
      for (const [root, where] of [
        ["data", "serverfiles"],
        ["recovery", "the recovery folder"],
      ] as const) {
        const setup = await armaSetup();
        const { files } = hooked(
          setup.files,
          fault("create", root, TEMP, () => errno("EACCES")),
        );
        const editor = editorFor(files);
        const result = await editor.handle(
          patchRequest(await currentRevision(editor), ARMA_PATCH),
          STOPPED,
        );
        expect(result.reply).toMatchObject({ code: "owner-mismatch" });
        const error = (result.reply as { error: string }).error;
        expect(error).toContain(`may not create files in ${where}`);
        expect(error).toMatch(/then try again/);
      }
    });

    it("names the file's owner when it may not open it", async () => {
      const setup = await armaSetup();
      const { files } = hooked(
        setup.files,
        fault("open", "data", /^serverfiles\/armarserver_config\.json$/, () => errno("EACCES")),
      );
      const result = await editorFor(files).handle(readRequest(), STOPPED);
      expect(result.reply).toMatchObject({ code: "owner-mismatch" });
      const error = (result.reply as { error: string }).error;
      expect(error).toMatch(
        /serverfiles\/armarserver_config\.json belongs to uid \d+ and gid \d+, and the agent runs as uid \d+/,
      );
    });

    it("syncs the folder after the rename, and the recovery folder after its renames", async () => {
      const setup = await armaSetup();
      const { files, log } = hooked(setup.files);
      const editor = editorFor(files);
      ok(await editor.handle(patchRequest(await currentRevision(editor), ARMA_PATCH), STOPPED));
      const at = (pattern: RegExp) => log.findIndex((line) => pattern.test(line));
      const fileRename = at(/^rename data serverfiles\/armarserver_config\.json\.tmp-/);
      const folderSync = at(/^syncFolder data serverfiles$/);
      const copyRename = at(/^rename recovery \S+\.copy\.tmp-/);
      const recordRename = at(/^rename recovery \S+\.record\.tmp-/);
      const recoverySync = at(/^syncFolder recovery $/);
      expect(fileRename).toBeGreaterThan(-1);
      expect(folderSync).toBeGreaterThan(fileRename);
      expect(copyRename).toBeGreaterThan(folderSync);
      expect(recordRename).toBeGreaterThan(copyRename);
      expect(recoverySync).toBeGreaterThan(recordRename);
      // The new copy and record were written under temporary names before the file's rename.
      expect(at(/^create recovery \S+\.copy\.tmp-/)).toBeLessThan(fileRename);
      expect(at(/^create recovery \S+\.record\.tmp-/)).toBeLessThan(fileRename);
    });
  });

  describe("read-back", () => {
    it("reports changed-after-write, leaves the file as the game wrote it and refuses a rollback", async () => {
      const setup = await armaSetup();
      const gameBytes = encode(decode(ARMA_BYTES).replace('"maxPlayers": 64', '"maxPlayers": 99'));
      const { files } = hooked(setup.files, {
        before: (op, root) => {
          if (op === "syncFolder" && root === "data") setup.put(ARMA.path, gameBytes);
        },
      });
      const editor = editorFor(files);
      const result = await editor.handle(
        patchRequest(await currentRevision(editor), ARMA_PATCH),
        STOPPED,
      );
      expect(code(result)).toBe("changed-after-write");
      expect(same(setup.get("data", ARMA.path), gameBytes)).toBe(true);
      const plain = editorFor(setup.files);
      const rollback = await plain.handle(rollbackRequest(await currentRevision(plain)), STOPPED);
      expect(code(rollback)).toBe("no-recovery");
      expect(same(setup.get("data", ARMA.path), gameBytes)).toBe(true);
    });
  });

  describe("the recovery copy", () => {
    it("is one copy and one record per file, holding the bytes before the last patch", async () => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files);
      let revision = await currentRevision(editor);
      revision = ok(
        await editor.handle(patchRequest(revision, { "/game/maxPlayers": 30 }), STOPPED),
      ).revision as string;
      const middle = setup.get("data", ARMA.path) as Uint8Array;
      ok(await editor.handle(patchRequest(revision, ARMA_PATCH), STOPPED));
      const names = setup.names("recovery");
      expect(names).toHaveLength(2);
      const copy = names.find((name) => name.endsWith(".copy")) as string;
      const record = names.find((name) => name.endsWith(".record")) as string;
      expect(same(setup.get("recovery", copy), middle)).toBe(true);
      const sha = (bytes: Uint8Array | undefined) =>
        createHash("sha256")
          .update(bytes ?? new Uint8Array())
          .digest("hex");
      expect(JSON.parse(decode(setup.get("recovery", record)))).toEqual({
        version: 1,
        file: ARMA.path,
        oldSha256: sha(middle),
        newSha256: sha(setup.get("data", ARMA.path)),
        time: "2026-12-17T10:00:00.000Z",
        requestId: "patch-1",
        changed: ["/game/maxPlayers", "/game/gameProperties/disableThirdPerson"],
      });
    });

    it.skipIf(WINDOWS)(
      "lives in a folder of mode 0700, its files 0600 (not on Windows: no modes)",
      async () => {
        const setup = await armaSetup();
        const editor = editorFor(setup.files);
        ok(await editor.handle(patchRequest(await currentRevision(editor), ARMA_PATCH), STOPPED));
        expect(setup.mode("recovery", "")).toBe(0o700);
        for (const name of setup.names("recovery"))
          expect(setup.mode("recovery", name)).toBe(0o600);
      },
    );

    it.skipIf(WINDOWS)("keeps the file's mode (not on Windows: no modes)", async () => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files);
      const mode = setup.mode("data", ARMA.path);
      ok(await editor.handle(patchRequest(await currentRevision(editor), ARMA_PATCH), STOPPED));
      expect(setup.mode("data", ARMA.path)).toBe(mode);
    });

    it("stays byte for byte on a refusal", async () => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files);
      const old = await currentRevision(editor);
      const revision = ok(
        await editor.handle(patchRequest(old, { "/game/maxPlayers": 30 }), STOPPED),
      ).revision as string;
      const recovery = recoveryState(setup);
      for (const request of [
        patchRequest(old, ARMA_PATCH),
        patchRequest(revision, { "/bindPort": 1 }),
        patchRequest(revision, { "/game/maxPlayers": 0 }),
        rollbackRequest(old),
      ]) {
        expect((await editor.handle(request, STOPPED)).reply.ok).toBe(false);
      }
      expect(recoveryState(setup)).toEqual(recovery);
    });
  });

  describe("rollback", () => {
    it("restores the copy while the file is what the agent wrote, then removes the copy", async () => {
      const setup = await armaSetup();
      const { files, log } = hooked(setup.files);
      const editor = editorFor(files);
      const patched = ok(
        await editor.handle(patchRequest(await currentRevision(editor), ARMA_PATCH), STOPPED),
      );
      const start = log.length;
      const reply = ok(await editor.handle(rollbackRequest(patched.revision as string), RUNNING));
      expect(reply).toEqual({
        ok: true,
        requestId: "rollback-1",
        op: "rollback",
        revision: revisionOf(ARMA_BYTES),
        changed: ["/game/maxPlayers", "/game/gameProperties/disableThirdPerson"],
        restartRequired: true,
      });
      expect(same(setup.get("data", ARMA.path), ARMA_BYTES)).toBe(true);
      expect(setup.names("recovery")).toEqual([]);
      // It writes no new copy.
      expect(log.slice(start).filter((line) => line.startsWith("create recovery"))).toEqual([]);
      expect(noTemps(setup)).toBe(true);
    });

    it("refuses a second rollback with no-recovery", async () => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files);
      const patched = ok(
        await editor.handle(patchRequest(await currentRevision(editor), ARMA_PATCH), STOPPED),
      );
      const rolled = ok(await editor.handle(rollbackRequest(patched.revision as string), STOPPED));
      const again = await editor.handle(rollbackRequest(rolled.revision as string), STOPPED);
      expect(code(again)).toBe("no-recovery");
      expect(same(setup.get("data", ARMA.path), ARMA_BYTES)).toBe(true);
    });

    it("refuses with no-recovery after another writer's change, keeping both files", async () => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files);
      ok(await editor.handle(patchRequest(await currentRevision(editor), ARMA_PATCH), STOPPED));
      const gameBytes = encode(
        decode(ARMA_PATCHED).replace('"maxPlayers": 48', '"maxPlayers": 47'),
      );
      setup.put(ARMA.path, gameBytes);
      const recovery = recoveryState(setup);
      const result = await editor.handle(rollbackRequest(await currentRevision(editor)), STOPPED);
      expect(code(result)).toBe("no-recovery");
      expect(same(setup.get("data", ARMA.path), gameBytes)).toBe(true);
      expect(recoveryState(setup)).toEqual(recovery);
    });

    it("refuses a stale revision", async () => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files);
      const old = await currentRevision(editor);
      ok(await editor.handle(patchRequest(old, ARMA_PATCH), STOPPED));
      expect(code(await editor.handle(rollbackRequest(old), STOPPED))).toBe("stale-revision");
      expect(same(setup.get("data", ARMA.path), ARMA_PATCHED)).toBe(true);
    });

    it("refuses with no-recovery when no patch was made", async () => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files);
      const result = await editor.handle(rollbackRequest(await currentRevision(editor)), STOPPED);
      expect(code(result)).toBe("no-recovery");
    });

    it("refuses with no-recovery when the copy no longer matches its record", async () => {
      const setup = await armaSetup();
      const editor = editorFor(setup.files);
      const patched = ok(
        await editor.handle(patchRequest(await currentRevision(editor), ARMA_PATCH), STOPPED),
      );
      const copy = setup.names("recovery").find((name) => name.endsWith(".copy")) as string;
      // The copy is changed behind the agent's back (natively the game user could).
      setup.put(copy, encode("{}"), "recovery");
      const result = await editor.handle(rollbackRequest(patched.revision as string), STOPPED);
      expect(code(result)).toBe("no-recovery");
      expect(same(setup.get("data", ARMA.path), ARMA_PATCHED)).toBe(true);
    });
  });

  describe("leftovers", () => {
    it("removes the agent's own temp files at the next edit, and leaves others", async () => {
      const setup = await armaSetup();
      const own = `${ARMA.path}.tmp-0123456789abcdef`;
      const notOurs = [
        `${ARMA.path}.tmp-xyz`,
        `${ARMA.path}.bak`,
        "serverfiles/other.json.tmp-0123456789abcdef",
      ];
      setup.put(own, encode("half written"));
      for (const name of notOurs) setup.put(name, encode("keep"));
      const editor = editorFor(setup.files);
      // A read is not an edit.
      ok(await editor.handle(readRequest(), STOPPED));
      expect(setup.get("data", own)).toBeDefined();
      ok(await editor.handle(patchRequest(await currentRevision(editor), ARMA_PATCH), STOPPED));
      expect(setup.get("data", own)).toBeUndefined();
      for (const name of notOurs) expect(decode(setup.get("data", name))).toBe("keep");
    });
  });

  describe("running games", () => {
    it("refuses a patch to a requireStopped file while the game runs, and still reads it", async () => {
      const setup = await makeSetup();
      const bytes = fixture("ini/ark-game-user-settings.ini");
      setup.put(ARK.path, bytes);
      const editor = editorFor(setup.files);
      const read = ok(await editor.handle(readRequest(ARK.path), RUNNING));
      expect(read).toMatchObject({ requireStopped: true, running: true, adapter: "ini@2" });
      expect(read.fields).toEqual([
        {
          pointer: "/ServerSettings/MaxPlayers",
          type: "integer",
          access: "read-write",
          state: "set",
          value: 70,
        },
      ]);
      const revision = read.revision as string;
      const running = await editor.handle(
        patchRequest(revision, { "/ServerSettings/MaxPlayers": 60 }, ARK.path),
        RUNNING,
      );
      expect(code(running)).toBe("game-running");
      expect(same(setup.get("data", ARK.path), bytes)).toBe(true);
      const stopped = ok(
        await editor.handle(
          patchRequest(revision, { "/ServerSettings/MaxPlayers": 60 }, ARK.path),
          STOPPED,
        ),
      );
      expect(stopped).toMatchObject({
        changed: ["/ServerSettings/MaxPlayers"],
        restartRequired: false,
      });
      expect(decode(setup.get("data", ARK.path))).toBe(
        decode(bytes).replace("MaxPlayers = 70\r\n", "MaxPlayers = 60\r\n"),
      );
      const rollback = await editor.handle(
        rollbackRequest(stopped.revision as string, ARK.path),
        RUNNING,
      );
      expect(code(rollback)).toBe("game-running");
    });
  });

  describe("no leaks", () => {
    it("puts no fixture secret in any reply or audit record, and no value in an audit record", async () => {
      const setup = await armaSetup();
      setup.put(PALWORLD.path, fixture("ini/aggregate.ini"));
      setup.put(ARK.path, fixture("ini/ark-game-user-settings.ini"));
      const editor = editorFor(setup.files);
      const results: GameConfigResult[] = [];
      const run = async (request: unknown, state = STOPPED) => {
        const result = await editor.handle(request, state);
        results.push(result);
        return result;
      };
      const read = ok(await run(readRequest()));
      const patched = ok(
        await run(patchRequest(read.revision as string, { "/game/name": "Renamed by the test" })),
      );
      await run(patchRequest(read.revision as string, { "/game/name": "Stale rename" }));
      await run(rollbackRequest(patched.revision as string));
      const pal = ok(await run(readRequest(PALWORLD.path)));
      await run(
        patchRequest(
          pal.revision as string,
          { "/~1Script~1Pal.PalGameWorldSettings/OptionSettings": "(Difficulty=Hard)" },
          PALWORLD.path,
        ),
      );
      await run(readRequest(ARK.path));
      await run(patchRequest(read.revision as string, { "/game/passwordAdmin": "x" }));

      const everything = JSON.stringify(results);
      for (const secret of FIXTURE_SECRETS) expect(everything).not.toContain(secret);
      const audits = JSON.stringify(results.map((result) => result.audit));
      for (const value of [
        "Renamed by the test",
        "Stale rename",
        "OpsCrew fixture server",
        "Difficulty",
      ]) {
        expect(audits).not.toContain(value);
      }
      expect(results.map((result) => result.audit)).toEqual([
        {
          requestId: "read-1",
          action: "config-edit",
          op: "read",
          file: ARMA.path,
          adapter: "json@1",
          outcome: "ok",
        },
        {
          requestId: "patch-1",
          action: "config-edit",
          op: "patch",
          file: ARMA.path,
          adapter: "json@1",
          pointers: ["/game/name"],
          outcome: "ok",
          restartRequired: false,
        },
        {
          requestId: "patch-1",
          action: "config-edit",
          op: "patch",
          file: ARMA.path,
          adapter: "json@1",
          pointers: ["/game/name"],
          outcome: "refused",
          code: "stale-revision",
        },
        {
          requestId: "rollback-1",
          action: "config-edit",
          op: "rollback",
          file: ARMA.path,
          adapter: "json@1",
          pointers: ["/game/name"],
          outcome: "ok",
          restartRequired: false,
        },
        {
          requestId: "read-1",
          action: "config-edit",
          op: "read",
          file: PALWORLD.path,
          adapter: "ini@2",
          outcome: "ok",
        },
        {
          requestId: "patch-1",
          action: "config-edit",
          op: "patch",
          file: PALWORLD.path,
          adapter: "ini@2",
          pointers: ["/~1Script~1Pal.PalGameWorldSettings/OptionSettings"],
          outcome: "refused",
          code: "sensitive",
        },
        {
          requestId: "read-1",
          action: "config-edit",
          op: "read",
          file: ARK.path,
          adapter: "ini@2",
          outcome: "ok",
        },
        {
          requestId: "patch-1",
          action: "config-edit",
          op: "patch",
          file: ARMA.path,
          adapter: "json@1",
          pointers: [],
          outcome: "refused",
          code: "not-granted",
        },
      ]);
    });
  });

  describe("size", () => {
    /** A JSON file of 50 granted strings at the longest pointer and value the limits allow. */
    function largest(char: string): { entry: GameConfigEntry; bytes: Uint8Array } {
      const keys = Array.from(
        { length: 50 },
        (_, i) => `k${String(i).padStart(2, "0")}${"x".repeat(252)}`,
      );
      const entry: GameConfigEntry = {
        path: "serverfiles/armarserver_config.json",
        format: "json",
        fields: keys.map((key) => str(`/${key}`, 256)),
      };
      const doc = Object.fromEntries(keys.map((key) => [key, char.repeat(256)]));
      return { entry, bytes: encode(JSON.stringify(doc, null, 4)) };
    }

    async function replyBytes(char: string): Promise<number> {
      const setup = await makeSetup();
      const { entry, bytes } = largest(char);
      expect(entry.fields.every((field) => field.pointer.length === 256)).toBe(true);
      setup.put(entry.path, bytes);
      const editor = editorFor(setup.files, { entries: [entry] });
      const result = await editor.handle(
        { ...readRequest(entry.path), requestId: "0123456789abcdef0123456789abcdef" },
        STOPPED,
      );
      const reply = ok(result);
      expect((reply.fields as { state: string }[]).every((field) => field.state === "set")).toBe(
        true,
      );
      return Buffer.byteLength(JSON.stringify(reply));
    }

    it("keeps the largest read reply at about 31 KiB, and under 48 KiB at the escape extreme", async () => {
      const plain = await replyBytes("v");
      expect(plain).toBeGreaterThan(28 * 1024);
      expect(plain).toBeLessThanOrEqual(31 * 1024);
      for (const char of ['"', "\\"]) {
        const escaped = await replyBytes(char);
        expect(escaped).toBeGreaterThan(plain);
        expect(escaped).toBeLessThan(48 * 1024);
      }
    });
  });
});

describe("the in-memory port", () => {
  it("leaves a temp file of another uid, and a folder with a temp file's name", async () => {
    const setup = memorySetup();
    const files = setup.files as MemoryFiles;
    setup.put(ARMA.path, ARMA_BYTES);
    const otherUid = `${ARMA.path}.tmp-00000000000000aa`;
    const folder = `${ARMA.path}.tmp-00000000000000bb`;
    files.put("data", otherUid, encode("theirs"), 0);
    files.nodes.set(`data:${folder}`, files.node("folder", new Uint8Array(), 0o755));
    const editor = editorFor(files);
    ok(await editor.handle(patchRequest(await currentRevision(editor), ARMA_PATCH), STOPPED));
    expect(decode(setup.get("data", otherUid))).toBe("theirs");
    expect(files.nodes.get(`data:${folder}`)?.kind).toBe("folder");
  });

  it("refuses a change of inode or of ctime alone before the rename", async () => {
    for (const change of ["inode", "ctime"] as const) {
      const setup = memorySetup();
      const files = setup.files as MemoryFiles;
      setup.put(ARMA.path, ARMA_BYTES);
      const { files: watched } = hooked(files, {
        before: (op, root, path) => {
          const node = files.nodes.get(`data:${ARMA.path}`);
          if (op !== "lstat" || root !== "data" || path !== ARMA.path || !node) return;
          if (change === "inode") node.ino += 1000;
          else node.ctimeMs += 1;
        },
      });
      const editor = editorFor(watched);
      const result = await editor.handle(patchRequest(revisionOf(ARMA_BYTES), ARMA_PATCH), STOPPED);
      expect(code(result)).toBe("changed-during-write");
      expect(same(setup.get("data", ARMA.path), ARMA_BYTES)).toBe(true);
      expect(noTemps(setup)).toBe(true);
    }
  });
});

describe("the temp-folder port", () => {
  async function setupWith(bytes = ARMA_BYTES) {
    const setup = await nodeSetup();
    setup.put(ARMA.path, bytes);
    return setup;
  }

  it("creates the recovery folder when it is missing", async () => {
    const setup = await setupWith();
    expect(setup.names("recovery")).toEqual([]);
    const editor = editorFor(setup.files);
    ok(await editor.handle(patchRequest(await currentRevision(editor), ARMA_PATCH), STOPPED));
    expect(setup.names("recovery")).toHaveLength(2);
  });

  it("refuses a file with a second hard link as not-regular-file", async () => {
    const dir = await tempDir("game-config-");
    const data = join(dir, "data");
    mkdirSync(join(data, "serverfiles"), { recursive: true });
    const target = join(data, ...ARMA.path.split("/"));
    writeFileSync(target, ARMA_BYTES);
    linkSync(target, join(dir, "second-link.json"));
    const files = nodeConfigFiles({ dataRoot: data, recoveryRoot: join(dir, "recovery") });
    expect(code(await editorFor(files).handle(readRequest(), STOPPED))).toBe("not-regular-file");
  });

  it("refuses a folder on the way that leads outside the data folder as path-escape", async () => {
    const dir = await tempDir("game-config-");
    const data = join(dir, "data");
    const outside = join(dir, "outside");
    mkdirSync(data);
    mkdirSync(outside);
    writeFileSync(join(outside, "armarserver_config.json"), ARMA_BYTES);
    symlinkSync(outside, join(data, "serverfiles"), "junction");
    const files = nodeConfigFiles({ dataRoot: data, recoveryRoot: join(dir, "recovery") });
    const editor = editorFor(files);
    expect(code(await editor.handle(readRequest(), STOPPED))).toBe("path-escape");
    const result = await editor.handle(patchRequest(revisionOf(ARMA_BYTES), ARMA_PATCH), STOPPED);
    expect(code(result)).toBe("path-escape");
    expect(
      same(new Uint8Array(readFileSync(join(outside, "armarserver_config.json"))), ARMA_BYTES),
    ).toBe(true);
  });

  /** A data folder and a sibling `outside/x.json`, which nothing may read or write. */
  async function escapeSetup() {
    const dir = await tempDir("game-config-");
    const data = join(dir, "data");
    const outsideFile = join(dir, "outside", "x.json");
    mkdirSync(join(data, "serverfiles"), { recursive: true });
    mkdirSync(join(dir, "outside"));
    writeFileSync(outsideFile, ARMA_BYTES);
    writeFileSync(join(data, ...ARMA.path.split("/")), ARMA_BYTES);
    const files = nodeConfigFiles({ dataRoot: data, recoveryRoot: join(dir, "recovery") });
    const untouched = () =>
      same(new Uint8Array(readFileSync(outsideFile)), ARMA_BYTES) &&
      readdirSync(join(dir, "outside")).join() === "x.json";
    return { dir, data, files, untouched };
  }

  it("refuses ../outside/x.json for read, patch and rollback, leaving it byte for byte", async () => {
    const { files, untouched } = await escapeSetup();
    const outside = "../outside/x.json";
    const editor = editorFor(files, { entries: [{ ...ARMA, path: outside }] });
    const revision = revisionOf(ARMA_BYTES);
    for (const request of [
      readRequest(outside),
      patchRequest(revision, ARMA_PATCH, outside),
      rollbackRequest(revision, outside),
    ]) {
      expect(code(await editor.handle(request, STOPPED))).toBe("path-escape");
    }
    expect(untouched()).toBe(true);
  });

  it("refuses ../outside/x.json in every port call, leaving it byte for byte", async () => {
    const { files, untouched } = await escapeSetup();
    const outside = "../outside/x.json";
    const calls: [string, () => Promise<unknown>][] = [
      ["open", () => files.open("data", outside)],
      ["create", () => files.create("data", "../outside/y.json")],
      ["lstat", () => files.lstat("data", outside)],
      ["list", () => files.list("data", "../outside")],
      ["rename from", () => files.rename("data", outside, "serverfiles/y.json")],
      ["rename to", () => files.rename("data", ARMA.path, outside)],
      ["remove", () => files.remove("data", outside)],
      ["remove from recovery", () => files.remove("recovery", "../outside/x.json")],
      ["syncFolder", () => files.syncFolder("data", "../outside")],
    ];
    for (const [name, call] of calls) {
      await expect(call(), name).rejects.toMatchObject({ code: "path-escape" });
    }
    expect(untouched()).toBe(true);
  });

  it.each([
    "",
    "/etc/x.json",
    "C:/x.json",
    "serverfiles\\x.json",
    "serverfiles/x\u0000.json",
    "serverfiles//x.json",
    "serverfiles/",
    ".",
    "..",
    "./x.json",
    "serverfiles/./x.json",
    "serverfiles/../x.json",
  ])("refuses the path %j as path-escape", async (path) => {
    const { files } = await escapeSetup();
    await expect(files.open("data", path)).rejects.toMatchObject({ code: "path-escape" });
    await expect(files.lstat("data", path)).rejects.toMatchObject({ code: "path-escape" });
    await expect(files.remove("data", path)).rejects.toMatchObject({ code: "path-escape" });
    if (path !== "") {
      await expect(files.list("data", path)).rejects.toMatchObject({ code: "path-escape" });
    }
  });

  it("refuses a recovery folder that is a link in a rollback, leaving the file and the link's target", async () => {
    const dir = await tempDir("game-config-");
    const data = join(dir, "data");
    const recovery = join(dir, "recovery");
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(join(data, "serverfiles"), { recursive: true });
    writeFileSync(join(data, ...ARMA.path.split("/")), ARMA_BYTES);
    const files = nodeConfigFiles({ dataRoot: data, recoveryRoot: recovery });
    const editor = editorFor(files);
    const patched = ok(
      await editor.handle(patchRequest(await currentRevision(editor), ARMA_PATCH), STOPPED),
    );
    // The recovery folder moves away, and a link to it takes its place.
    renameSync(recovery, elsewhere);
    symlinkSync(elsewhere, recovery, "junction");
    const kept = readdirSync(elsewhere)
      .sort()
      .map((name) => [name, readFileSync(join(elsewhere, name)).toString("hex")]);
    const result = await editor.handle(rollbackRequest(patched.revision as string), STOPPED);
    expect(code(result)).toBe("path-escape");
    expect(
      same(new Uint8Array(readFileSync(join(data, ...ARMA.path.split("/")))), ARMA_PATCHED),
    ).toBe(true);
    expect(
      readdirSync(elsewhere)
        .sort()
        .map((name) => [name, readFileSync(join(elsewhere, name)).toString("hex")]),
    ).toEqual(kept);
    await expect(files.list("recovery", "")).rejects.toMatchObject({ code: "path-escape" });
    await expect(files.remove("recovery", kept[0]?.[0] as string)).rejects.toMatchObject({
      code: "path-escape",
    });
  });

  it.skipIf(WINDOWS)(
    "refuses a link in the file's place (not on Windows: links need admin)",
    async () => {
      const dir = await tempDir("game-config-");
      const data = join(dir, "data");
      mkdirSync(join(data, "serverfiles"), { recursive: true });
      writeFileSync(join(dir, "real.json"), ARMA_BYTES);
      symlinkSync(join(dir, "real.json"), join(data, ...ARMA.path.split("/")));
      const files = nodeConfigFiles({ dataRoot: data, recoveryRoot: join(dir, "recovery") });
      expect(code(await editorFor(files).handle(readRequest(), STOPPED))).toBe("not-regular-file");
    },
  );

  it.skipIf(process.platform !== "linux")(
    "refuses a temp file whose folder was swapped for a link (Linux only: reads /proc/self/fd)",
    async () => {
      const dir = await tempDir("game-config-");
      const data = join(dir, "data");
      const outside = join(dir, "outside");
      mkdirSync(join(data, "serverfiles"), { recursive: true });
      mkdirSync(outside);
      writeFileSync(join(data, ...ARMA.path.split("/")), ARMA_BYTES);
      const { files } = hooked(
        nodeConfigFiles({ dataRoot: data, recoveryRoot: join(dir, "recovery") }),
        {
          before: (op, root, path) => {
            // Right after the temp file is made, its folder moves out and a link takes its place.
            if (op === "verify" && root === "data" && TEMP.test(path)) {
              renameSync(join(data, "serverfiles"), join(outside, "serverfiles"));
              symlinkSync(join(outside, "serverfiles"), join(data, "serverfiles"));
            }
          },
        },
      );
      const editor = editorFor(files);
      const revision = revisionOf(ARMA_BYTES);
      const result = await editor.handle(patchRequest(revision, ARMA_PATCH), STOPPED);
      expect(code(result)).toBe("path-escape");
      const moved = readdirSync(join(outside, "serverfiles"));
      expect(moved).toEqual(["armarserver_config.json"]);
      expect(
        same(
          new Uint8Array(readFileSync(join(outside, "serverfiles", moved[0] as string))),
          ARMA_BYTES,
        ),
      ).toBe(true);
    },
  );
});
