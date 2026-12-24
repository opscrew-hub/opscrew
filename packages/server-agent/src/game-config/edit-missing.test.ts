/**
 * Settings files that aren't there yet (spec FR-8988, plan.md D18) and the empty ones a new INI
 * section goes into (FR-8987): reading one, creating it with only the settings of a patch, and
 * undoing that.
 */
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import type { GameConfigField, GameConfigFormat } from "./adapter";
import {
  ADAPTERS,
  createGameConfigEditor,
  type GameConfigEntry,
  type GameConfigFiles,
  type GameConfigResult,
  nodeConfigFiles,
} from "./edit";

const WINDOWS = process.platform === "win32";
const STOPPED = { running: false };
const RUNNING = { running: true };
const FILE = "ProjectWar/Saved/ServerConfig.ini";

const text = (pointer: string): GameConfigField => ({
  pointer,
  type: "string",
  maxLength: 64,
  access: "read-write",
});
const count = (pointer: string): GameConfigField => ({
  pointer,
  type: "integer",
  min: 0,
  max: 100,
  access: "read-write",
});
const FIELDS = [text("/BaseServerConfig/ServerName"), count("/BaseServerConfig/MaxPlayers")];

/** A game's data folder with `folders` in it and an editor of `path`. */
async function game(
  options: {
    path?: string;
    format?: GameConfigFormat;
    fields?: readonly GameConfigField[];
    requireStopped?: boolean;
    folder?: boolean;
    files?: (files: GameConfigFiles) => GameConfigFiles;
  } = {},
) {
  const { path = FILE, format = "ini", fields = FIELDS, requireStopped, folder = true } = options;
  const dir = await tempDir("game-config-missing-");
  const data = join(dir, "data");
  const recovery = join(dir, "recovery");
  mkdirSync(data);
  const at = join(data, ...path.split("/"));
  if (folder) mkdirSync(dirname(at), { recursive: true });
  const real = nodeConfigFiles({ dataRoot: data, recoveryRoot: recovery });
  const files = options.files?.(real) ?? real;
  const entry: GameConfigEntry = {
    path,
    format,
    fields,
    ...(requireStopped === undefined ? {} : { requireStopped }),
  };
  const make = () =>
    createGameConfigEditor({
      entries: [entry],
      files,
      revisionKey: new Uint8Array(32).fill(7),
      checks: { knownSecrets: [], redact: (value) => value },
    });
  const editor = make();
  const ask = (op: string, more: object = {}, state = STOPPED) =>
    editor.handle({ requestId: "r-1", action: "config-edit", op, file: path, ...more }, state);
  return {
    dir,
    data,
    at,
    ask,
    get: () => readFileSync(at, "utf8"),
    names: () => (existsSync(dirname(at)) ? readdirSync(dirname(at)) : []),
    recovery: () => (existsSync(recovery) ? readdirSync(recovery) : []),
  };
}

function ok(result: GameConfigResult): Record<string, unknown> {
  if (!result.reply.ok) throw new Error(`${result.reply.code}: ${result.reply.error}`);
  return result.reply as unknown as Record<string, unknown>;
}
const code = (result: GameConfigResult) => (result.reply.ok ? "ok" : result.reply.code);
const revisionOf = async (one: Awaited<ReturnType<typeof game>>) =>
  ok(await one.ask("read")).revision as string;

describe("a settings file that isn't there", () => {
  it("reads as missing settings, with a revision of its own", async () => {
    const one = await game();
    const reply = ok(await one.ask("read"));
    expect(reply).toMatchObject({ fileMissing: true, revision: expect.stringMatching(/^r1\./) });
    expect(reply.fields).toEqual(
      FIELDS.map(({ pointer, type, access }) => ({ pointer, type, access, state: "missing" })),
    );
    expect(one.names()).toEqual([]);
    writeFileSync(one.at, "");
    const empty = ok(await one.ask("read"));
    expect(empty).not.toHaveProperty("fileMissing");
    expect(empty.revision).not.toBe(reply.revision);
  });

  it("is created with only the settings of the patch", async () => {
    const one = await game();
    const revision = await revisionOf(one);
    const set = { "/BaseServerConfig/ServerName": "My server" };
    const { reply, audit } = await one.ask("patch", { revision, set }, RUNNING);
    expect(reply).toMatchObject({
      ok: true,
      changed: ["/BaseServerConfig/ServerName"],
      restartRequired: true,
    });
    expect(audit).toMatchObject({ outcome: "ok", file: FILE });
    expect(JSON.stringify(audit)).not.toContain("My server");
    expect(one.get()).toBe("[BaseServerConfig]\nServerName=My server\n");
    expect(one.names()).toEqual(["ServerConfig.ini"]);
    expect(statSync(one.at).nlink).toBe(1);
    const read = ok(await one.ask("read"));
    expect(read).not.toHaveProperty("fileMissing");
    expect(read.revision).toBe((reply as { revision?: string }).revision);
    expect(read.fields).toMatchObject([{ state: "set", value: "My server" }, { state: "missing" }]);
  });

  it("is written in the plainest form of each format", async () => {
    const forms: [GameConfigFormat, string, string, string][] = [
      ["ini", "a.ini", "/Name", "Name=x y\n"],
      ["ini", "b.ini", "/Server/Name", "[Server]\nName=x y\n"],
      ["properties", "a.properties", "/name", "name=x y\n"],
      ["keyvalue", "a.txt", "/name", "name=x y\n"],
      ["cvars", "a.cfg", "/hostname", 'hostname "x y"\n'],
    ];
    for (const [format, path, pointer, wanted] of forms) {
      const one = await game({ format, path, fields: [text(pointer)] });
      const revision = await revisionOf(one);
      const result = await one.ask("patch", { revision, set: { [pointer]: "x y" } });
      expect(code(result), path).toBe("ok");
      expect(one.get(), path).toBe(wanted);
    }
  });

  it("brings the blocks its settings are in", async () => {
    const fields = [text("/title"), text("/server/title"), count("/server/limits/players")];
    const set = { "/server/limits/players": 8, "/server/title": "x y", "/title": "t" };
    for (const [format, path, wanted] of [
      ["yaml", "a.yaml", "title: t\nserver:\n  title: x y\n  limits:\n    players: 8\n"],
      ["toml", "a.toml", 'title = "t"\n[server]\ntitle = "x y"\n[server.limits]\nplayers = 8\n'],
      [
        "armacfg",
        "a.cfg",
        'title = "t";\nclass server\n{\n\ttitle = "x y";\n\tclass limits\n\t{\n\t\tplayers = 8;\n\t};\n};\n',
      ],
      [
        "unturned",
        "a.txt",
        "title t\nserver\n{\n\ttitle x y\n\tlimits\n\t{\n\t\tplayers 8\n\t}\n}\n",
      ],
      ["miniyaml", "a.yaml", "title: t\nserver:\n\ttitle: x y\n\tlimits:\n\t\tplayers: 8\n"],
    ] as const) {
      const one = await game({ format, path, fields });
      const revision = await revisionOf(one);
      expect(code(await one.ask("patch", { revision, set })), format).toBe("ok");
      expect(one.get(), format).toBe(wanted);
      expect(ok(await one.ask("read")).fields, format).toMatchObject([
        { value: "t" },
        { value: "x y" },
        { value: 8 },
      ]);
    }
  });

  it("doesn't add a missing block to a file that is there", async () => {
    for (const [format, path] of [
      ["yaml", "a.yaml"],
      ["toml", "a.toml"],
      ["armacfg", "a.cfg"],
      ["unturned", "a.txt"],
    ] as const) {
      const one = await game({ format, path, fields: [text("/server/title")] });
      writeFileSync(one.at, "");
      const revision = await revisionOf(one);
      const result = await one.ask("patch", { revision, set: { "/server/title": "x" } });
      expect(code(result), format).toBe("unsupported-content");
      expect(one.get(), format).toBe("");
    }
  });

  it("adds a missing top-level miniyaml block, and a rollback takes it away (FR-8990)", async () => {
    const fields = [text("/Server/Name"), count("/Server/Port"), text("/Server/Deep/Name")];
    for (const before of ["", "Game:\r\n    Scale: 1 # x", "#Server:\n\n"]) {
      const one = await game({ format: "miniyaml", path: "settings.yaml", fields });
      writeFileSync(one.at, before);
      const revision = await revisionOf(one);
      const deep = await one.ask("patch", { revision, set: { "/Server/Deep/Name": "x" } });
      expect(code(deep)).toBe("unsupported-content");
      expect(one.get()).toBe(before);
      const set = { "/Server/Name": "x y", "/Server/Port": 8 };
      const patched = ok(await one.ask("patch", { revision, set }));
      expect(patched.changed).toEqual(Object.keys(set));
      expect(one.get().startsWith(before)).toBe(true);
      expect(one.get().match(/^Server:/gm)).toHaveLength(1);
      expect(ok(await one.ask("read")).fields).toMatchObject([
        { value: "x y" },
        { value: 8 },
        { state: "missing" },
      ]);
      const back = ok(await one.ask("rollback", { revision: patched.revision }));
      expect(back.revision).toBe(revision);
      expect(one.get()).toBe(before);
    }
  });

  it("holds no value that ends its place in the new file", async () => {
    const bad = ['a"b\\', "a\nb=1", "a\u2028b", "x\r", "\0", "{", "a;b"];
    for (const [format, path, pointer] of [
      ["ini", "a.ini", "/S/v"],
      ["properties", "a.properties", "/v"],
      ["keyvalue", "a.txt", "/v"],
      ["cvars", "a.cfg", "/v"],
      ["yaml", "a.yaml", "/s/v"],
      ["toml", "a.toml", "/s/v"],
      ["armacfg", "a.cfg", "/s/v"],
      ["unturned", "a.txt", "/s/v"],
      ["miniyaml", "a.yaml", "/s/v"],
    ] as const) {
      for (const value of bad) {
        const one = await game({ format, path, fields: [text(pointer), text(`${pointer}2`)] });
        const revision = await revisionOf(one);
        const result = await one.ask("patch", { revision, set: { [pointer]: value } });
        if (code(result) !== "ok") {
          expect(code(result), `${format} ${JSON.stringify(value)}`).toBe("invalid-value");
          expect(one.names()).toEqual([]);
          continue;
        }
        expect(
          ok(await one.ask("read")).fields,
          `${format} ${JSON.stringify(value)}`,
        ).toMatchObject([{ state: "set", value }, { state: "missing" }]);
      }
    }
  });

  it("is refused for the formats that need a structure around every setting", async () => {
    for (const [format, path] of [
      ["json", "a.json"],
      ["xml", "a.xml"],
      ["lua", "a.lua"],
      ["sii", "a.sii"],
    ] as const) {
      const one = await game({ format, path, fields: [text("/a/b")] });
      expect(code(await one.ask("read")), format).toBe("missing-file");
      const revision = `r1.${"0".repeat(64)}`;
      expect(code(await one.ask("patch", { revision, set: { "/a/b": "x" } }))).toBe("missing-file");
    }
  });

  it("answers stale-revision to a patch made for a file, and for no file once there is one", async () => {
    const one = await game();
    const set = { "/BaseServerConfig/MaxPlayers": 8 };
    const none = await revisionOf(one);
    writeFileSync(one.at, "[BaseServerConfig]\nMaxPlayers=4\n");
    const some = await revisionOf(one);
    expect(code(await one.ask("patch", { revision: none, set }))).toBe("stale-revision");
    expect(one.get()).toContain("MaxPlayers=4");
    rmSync(one.at);
    expect(code(await one.ask("patch", { revision: some, set }))).toBe("stale-revision");
    expect(one.names()).toEqual([]);
  });

  it("never replaces a file that appears while it writes", async () => {
    let appear = () => {};
    const one = await game({
      files: (files) => ({
        ...files,
        async link(root, from, to) {
          appear();
          return files.link(root, from, to);
        },
      }),
    });
    appear = () => writeFileSync(one.at, "the game's own\n");
    const revision = await revisionOf(one);
    const result = await one.ask("patch", {
      revision,
      set: { "/BaseServerConfig/MaxPlayers": 8 },
    });
    expect(code(result)).toBe("stale-revision");
    expect(one.get()).toBe("the game's own\n");
    expect(one.names()).toEqual(["ServerConfig.ini"]);
    expect(one.recovery()).toEqual([]);
  });

  it("leaves nothing behind when the write fails", async () => {
    const one = await game({
      files: (files) => ({
        ...files,
        link: async () => {
          throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        },
      }),
    });
    const revision = await revisionOf(one);
    const set = { "/BaseServerConfig/MaxPlayers": 8 };
    expect(code(await one.ask("patch", { revision, set }))).toBe("write-failed");
    expect(one.names()).toEqual([]);
    expect(one.recovery()).toEqual([]);
  });

  it("clears the second name an interrupted write left, then reads the file", async () => {
    const one = await game();
    writeFileSync(one.at, "[BaseServerConfig]\nMaxPlayers=4\n");
    linkSync(one.at, `${one.at}.tmp-0123456789abcdef`);
    expect(ok(await one.ask("read")).fields).toMatchObject([{}, { state: "set", value: 4 }]);
    expect(one.names()).toEqual(["ServerConfig.ini"]);
    linkSync(one.at, `${one.at}.other`);
    expect(code(await one.ask("read"))).toBe("not-regular-file");
  });

  it("waits for a stopped game when the plan says so", async () => {
    const one = await game({ requireStopped: true });
    const revision = await revisionOf(one);
    const set = { "/BaseServerConfig/MaxPlayers": 8 };
    expect(code(await one.ask("patch", { revision, set }, RUNNING))).toBe("game-running");
    expect(one.names()).toEqual([]);
    expect(code(await one.ask("patch", { revision, set }))).toBe("ok");
  });
});

describe("the folder of a missing file", () => {
  const revision = `r1.${"0".repeat(64)}`;
  const set = { "/BaseServerConfig/MaxPlayers": 8 };

  it("has to exist", async () => {
    const one = await game({ folder: false });
    expect(code(await one.ask("read"))).toBe("missing-folder");
    expect(code(await one.ask("patch", { revision, set }))).toBe("missing-folder");
    expect(readdirSync(one.data)).toEqual([]);
    writeFileSync(join(one.data, "ProjectWar"), "a file");
    expect(code(await one.ask("read"))).toBe("missing-folder");
  });

  it("has to belong to the user the agent writes as", async () => {
    const one = await game({
      files: (files) => ({
        ...files,
        async folder(root, path) {
          const stat = await files.folder(root, path);
          return stat && { ...stat, uid: stat.uid + 1 };
        },
      }),
    });
    expect(code(await one.ask("read"))).toBe("missing-folder");
    expect(code(await one.ask("patch", { revision, set }))).toBe("missing-folder");
    expect(one.names()).toEqual([]);
  });

  it.skipIf(WINDOWS)("may not be reached through a link", async () => {
    const one = await game({ folder: false });
    const outside = join(one.dir, "outside");
    mkdirSync(join(outside, "Saved"), { recursive: true });
    symlinkSync(outside, join(one.data, "ProjectWar"));
    expect(code(await one.ask("read"))).toBe("path-escape");
    expect(code(await one.ask("patch", { revision, set }))).toBe("path-escape");
    expect(readdirSync(join(outside, "Saved"))).toEqual([]);
  });

  it.skipIf(WINDOWS)("may not become a link while the agent writes", async () => {
    let swap = () => {};
    const one = await game({
      files: (files) => ({
        ...files,
        async link(root, from, to) {
          swap();
          return files.link(root, from, to);
        },
      }),
    });
    const outside = join(one.dir, "outside");
    mkdirSync(outside);
    swap = () => {
      rmSync(dirname(one.at), { recursive: true });
      symlinkSync(outside, dirname(one.at));
    };
    const missing = await revisionOf(one);
    expect(code(await one.ask("patch", { revision: missing, set }))).toBe("path-escape");
    expect(readdirSync(outside)).toEqual([]);
  });

  it.skipIf(WINDOWS)("gives the new file its mode, without the right to run it", async () => {
    for (const [folder, file] of [
      [0o755, 0o644],
      [0o775, 0o664],
      [0o700, 0o600],
    ] as const) {
      const one = await game();
      const { chmodSync } = await import("node:fs");
      chmodSync(dirname(one.at), folder);
      const result = await one.ask("patch", { revision: await revisionOf(one), set });
      expect(code(result)).toBe("ok");
      expect(statSync(one.at).mode & 0o7777).toBe(file);
    }
  });
});

describe("undoing a created file", () => {
  const set = { "/BaseServerConfig/MaxPlayers": 8 };

  it("removes it, and only once", async () => {
    const one = await game();
    const missing = await revisionOf(one);
    const { revision } = ok(await one.ask("patch", { revision: missing, set }));
    const { reply, audit } = await one.ask("rollback", { revision });
    expect(reply).toMatchObject({
      ok: true,
      revision: missing,
      changed: ["/BaseServerConfig/MaxPlayers"],
    });
    expect(audit).toMatchObject({ pointers: ["/BaseServerConfig/MaxPlayers"], outcome: "ok" });
    expect(one.names()).toEqual([]);
    expect(one.recovery()).toEqual([]);
    expect(code(await one.ask("rollback", { revision: missing }))).toBe("missing-file");
  });

  it("leaves a file the game wrote since", async () => {
    const one = await game();
    ok(await one.ask("patch", { revision: await revisionOf(one), set }));
    writeFileSync(one.at, `${one.get()}ServerID=1\n`);
    const revision = await revisionOf(one);
    expect(code(await one.ask("rollback", { revision }))).toBe("no-recovery");
    expect(one.get()).toContain("ServerID=1");
  });

  it("leaves a file that changes while it undoes", async () => {
    let change = () => {};
    let armed = false;
    const one = await game({
      files: (files) => ({
        ...files,
        async lstat(root, path) {
          if (armed && root === "data" && path === FILE) change();
          return files.lstat(root, path);
        },
      }),
    });
    const { revision } = ok(await one.ask("patch", { revision: await revisionOf(one), set }));
    change = () => writeFileSync(one.at, "[BaseServerConfig]\nMaxPlayers=99\nmore=1\n");
    armed = true;
    expect(code(await one.ask("rollback", { revision }))).toBe("changed-during-write");
    expect(one.get()).toContain("MaxPlayers=99");
  });

  /** An editor whose game writes with `write` just before, or just after, its file is moved. */
  async function racing(before: (at: string) => void, after: (at: string) => void = () => {}) {
    let armed = false;
    const one = await game({
      files: (files) => ({
        ...files,
        async rename(root, from, to) {
          const now = armed && root === "data";
          if (now) before(one.at);
          await files.rename(root, from, to);
          if (now) after(one.at);
        },
      }),
    });
    const { revision } = ok(await one.ask("patch", { revision: await revisionOf(one), set }));
    armed = true;
    return { one, result: await one.ask("rollback", { revision }) };
  }
  const THEIRS = "[BaseServerConfig]\nMaxPlayers=99\n";

  it("puts back what the game wrote between the last check and the move", async () => {
    const { one, result } = await racing((at) => writeFileSync(at, THEIRS));
    expect(code(result)).toBe("changed-during-write");
    expect(one.get()).toBe(THEIRS);
    expect(one.names()).toEqual(["ServerConfig.ini"]);
    expect(statSync(one.at).nlink).toBe(1);
    // It is the game's file now: there is nothing of the agent's to undo.
    expect(code(await one.ask("rollback", { revision: await revisionOf(one) }))).toBe(
      "no-recovery",
    );
  });

  it("never replaces a file the game makes while it puts one back", async () => {
    const NEWER = "[BaseServerConfig]\nMaxPlayers=50\n";
    const { one, result } = await racing(
      (at) => writeFileSync(at, THEIRS),
      (at) => writeFileSync(at, NEWER),
    );
    expect(code(result)).toBe("changed-during-write");
    expect(one.get()).toBe(NEWER);
    expect(one.names()).toEqual(["ServerConfig.ini"]);
  });

  it("keeps the game's file under its other name when it can't put it back", async () => {
    let armed = false;
    const one = await game({
      files: (files) => ({
        ...files,
        async rename(root, from, to) {
          if (armed && root === "data") writeFileSync(one.at, THEIRS);
          await files.rename(root, from, to);
        },
        async link(root, from, to) {
          if (armed) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
          await files.link(root, from, to);
        },
      }),
    });
    const { revision } = ok(await one.ask("patch", { revision: await revisionOf(one), set }));
    armed = true;
    const { reply } = await one.ask("rollback", { revision });
    expect(reply).toMatchObject({ ok: false, code: "write-failed" });
    const [left = "", ...others] = one.names();
    expect(others).toEqual([]);
    expect(readFileSync(join(dirname(one.at), left), "utf8")).toBe(THEIRS);
    expect(JSON.stringify(reply)).toContain(left);
  });

  it("goes back to the first patch, not to no file, after a second one", async () => {
    const one = await game();
    const first = ok(await one.ask("patch", { revision: await revisionOf(one), set }));
    const second = ok(
      await one.ask("patch", {
        revision: first.revision,
        set: { "/BaseServerConfig/MaxPlayers": 9 },
      }),
    );
    ok(await one.ask("rollback", { revision: second.revision }));
    expect(one.get()).toBe("[BaseServerConfig]\nMaxPlayers=8\n");
  });
});

describe("which formats start from nothing", () => {
  it("is each adapter's own word", () => {
    const starts = Object.values(ADAPTERS).filter((adapter) => adapter.create !== undefined);
    expect(starts.map(({ id }) => id).sort()).toEqual(
      [
        ...["armacfg", "cvars", "ini", "keyvalue", "miniyaml"],
        ...["properties", "toml", "unturned", "yaml"],
      ].sort(),
    );
  });
});
