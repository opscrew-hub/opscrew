/**
 * One exact file in a native game user's home folder (`root: home`; spec FR-8965, plan.md D13): the
 * path rule against plan-schema's, and the edit core on the native layout, where the data folder and
 * the recovery folder sit inside the home folder.
 */
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { tempDir } from "@opscrew/core/testing";
import { gameServerWritableConfigPathIssue } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { GameConfigField } from "./adapter";
import {
  createGameConfigEditor,
  type GameConfigEntry,
  type GameConfigFiles,
  type GameConfigResult,
  isHomeConfigPath,
  nodeConfigFiles,
} from "./edit";

const WINDOWS = process.platform === "win32";
const FIELD: GameConfigField = {
  pointer: "/MaxPlayers",
  type: "integer",
  min: 1,
  max: 64,
  access: "read-write",
};
const TRUCKS = ".local/share/Euro Truck Simulator 2/server_config.ini";
const BEFORE = "; players\r\nMaxPlayers=8\r\nMOTD=hello\r\n";
const AFTER = BEFORE.replace("=8", "=16");
const STOPPED = { running: false };

const homeEntry = (path: string): GameConfigEntry => ({
  root: "home",
  path,
  format: "ini",
  fields: [FIELD],
});
const dataEntry = (path: string): GameConfigEntry => ({ path, format: "ini", fields: [FIELD] });

/** `/srv/gamesrv/<app>` as the native agent sees it. */
async function nativeHome() {
  const dir = await tempDir("game-config-home-");
  const home = join(dir, "pz");
  mkdirSync(join(home, "serverfiles"), { recursive: true });
  const at = (path: string) => join(home, ...path.split("/"));
  return {
    dir,
    home,
    at,
    put(path: string, text = BEFORE) {
      mkdirSync(dirname(at(path)), { recursive: true });
      writeFileSync(at(path), text);
    },
    get: (path: string) => readFileSync(at(path), "utf8"),
    recovery: () => {
      const folder = at(".opscrew-config-recovery");
      return existsSync(folder) ? readdirSync(folder).sort() : [];
    },
    files: nodeConfigFiles({
      dataRoot: at("serverfiles"),
      recoveryRoot: at(".opscrew-config-recovery"),
      homeRoot: home,
    }),
  };
}

const editorOf = (files: GameConfigFiles, entries: GameConfigEntry[]) =>
  createGameConfigEditor({
    entries,
    files,
    revisionKey: new Uint8Array(32).fill(7),
    checks: { knownSecrets: [], redact: (text) => text },
  });
type Editor = ReturnType<typeof editorOf>;

const request = (op: string, file: string, more: object = {}) => ({
  requestId: `${op}-1`,
  action: "config-edit",
  op,
  file,
  ...more,
});
const inHome = { root: "home" };

function ok(result: GameConfigResult): Record<string, unknown> {
  if (!result.reply.ok) throw new Error(`${result.reply.code}: ${result.reply.error}`);
  return result.reply as unknown as Record<string, unknown>;
}
const code = (result: GameConfigResult) => (result.reply.ok ? "ok" : result.reply.code);

async function patched(editor: Editor, file: string, more: object, value = 16): Promise<string> {
  const { revision } = ok(await editor.handle(request("read", file, more), STOPPED));
  const set = { "/MaxPlayers": value };
  const reply = ok(
    await editor.handle(request("patch", file, { ...more, revision, set }), STOPPED),
  );
  return reply.revision as string;
}

describe("isHomeConfigPath", () => {
  /** What plan-schema says of `path`, whose extension fits its format. */
  const granted = (path: string) =>
    gameServerWritableConfigPathIssue(path, "ini", "home") === undefined;

  const ALLOWED = [
    "server.ini",
    "Zomboid/Server/pzserver.ini",
    TRUCKS,
    ".config/unity3d/IronGate/Valheim/prefs.ini",
    ".config/x.ini",
    ".klei/DoNotStarveTogether/Cluster_1/cluster.ini",
    ".klei/.x/a.ini",
    "Zomboid/log/a.ini",
    "Zomboid/backups/a.ini",
    "Zomboid/serverfiles/a.ini",
    "Zomboid/opscrew/a.ini",
    "logs/a.ini",
  ];
  const REFUSED = [
    "",
    "/etc/a.ini",
    "../a.ini",
    "Zomboid/../a.ini",
    "./a.ini",
    "Zomboid//a.ini",
    "Zomboid/a.ini/",
    "Zomboid\\a.ini",
    "C:/a.ini",
    "Zomboid/a\0.ini",
    "Zomboid/a\n.ini",
    "Zomboid/$HOME/a.ini",
    "Zombo\u00efd/a.ini",
    "serverfiles/a.ini",
    "SERVERFILES/a.ini",
    "lgsm/a.ini",
    "Zomboid/lgsm/a.ini",
    "config-lgsm/a.ini",
    "log/a.ini",
    "Log/a.ini",
    "backups/a.ini",
    "game-backups/a.ini",
    "opscrew/a.ini",
    "opscrew-x/a.ini",
    "opscrew.ini",
    ".opscrew-config-recovery/a.ini",
    ".OpsCrew-rcon/a.ini",
    ".hidden/a.ini",
    ".local/a.ini",
    ".local/state/a.ini",
    ".LOCAL/share/a.ini",
    ".Config/a.ini",
    ".Klei/a.ini",
    ".kleifoo/a.ini",
    ".steam/a.ini",
    ".ssh/a.ini",
    ".git/a.ini",
    ".gnupg/a.ini",
    "Zomboid/.x/a.ini",
    "Zomboid/.a.ini",
    ".a.ini",
    ".config/.a.ini",
    ".config/.ssh/a.ini",
    ".config/systemd/a.ini",
    ".config/SystemD/user/a.ini",
    ".config/environment.d/a.ini",
    ".config/tmux/a.ini",
    ".config/autostart/a.ini",
    ".config/AUTOSTART/a.ini",
    ".config/containers/a.ini",
    ".config/Containers/systemd/a.ini",
    ".config/user-tmpfiles.d/a.ini",
    ".config/pip.conf",
    ".config/pip/a.ini",
    ".local/share/systemd/user/a.ini",
    ".klei/secrets/a.ini",
    "secrets/a.ini",
    "Zomboid/secrets.ini",
    "Zomboid/secrets-pz.ini",
    "Zomboid/id_rsa.ini",
    "Euro Truck  Simulator 2/a.ini",
    " Zomboid/a.ini",
    "Zomboid /a.ini",
    "Zomboid/ /a.ini",
    "Zomboid/a b.ini",
    "Zomboid/a.ini ",
  ];

  it("grants a game's settings and refuses the rest, as plan-schema does", () => {
    for (const path of ALLOWED) {
      expect(isHomeConfigPath(path), path).toBe(true);
      expect(granted(path), path).toBe(true);
    }
    for (const path of REFUSED) {
      expect(isHomeConfigPath(path), JSON.stringify(path)).toBe(false);
      expect(granted(path), JSON.stringify(path)).toBe(false);
    }
  });

  it("agrees with plan-schema on names put together at random", () => {
    const names = [
      ...["serverfiles", "lgsm", "config-lgsm", "log", "backups", "game-backups", "opscrew"],
      ...["opscrew-a", ".opscrew", ".opscrew-a", ".config", ".local", "share", ".klei", ".x"],
      ...[
        "systemd",
        "environment.d",
        "tmux",
        "autostart",
        "containers",
        "user-tmpfiles.d",
        "pip",
        ".pip",
        "gnupg",
        ".gnupg",
      ],
      ...[".ssh", ".git", "secrets", "secrets-a", "secrets.a", ".env", ".env.a", ".netrc"],
      ...["id_rsa", "id_rsa.a", "id_ed25519", "id_ecdsa", "authorized_keys", "a.key", "a.pem"],
      ...[
        "a",
        "A b",
        "a  b",
        " a",
        "a ",
        "",
        ".",
        "..",
        "$a",
        "a\\b",
        "a:b",
        "\u00e9",
        "Log",
        "LGSM",
      ],
    ];
    let seed = 565;
    const pick = (count: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * count);
    };
    let both = 0;
    for (let round = 0; round < 40_000; round++) {
      const parts = Array.from({ length: pick(4) }, () => names[pick(names.length)] as string);
      if (pick(3) === 0)
        parts.unshift(...([[".config"], [".local", "share"], [".klei"]][pick(3)] ?? []));
      const path = [...parts, `${pick(4) === 0 ? names[pick(names.length)] : "a"}.ini`].join("/");
      expect(isHomeConfigPath(path), JSON.stringify(path)).toBe(granted(path));
      if (granted(path)) both++;
    }
    expect(both).toBeGreaterThan(500);
  });
});

describe("a file in the home folder", () => {
  it("is read, patched and rolled back like one in the data, and says root: home", async () => {
    const native = await nativeHome();
    native.put(TRUCKS);
    const editor = editorOf(native.files, [homeEntry(TRUCKS)]);
    const read = await editor.handle(request("read", TRUCKS, inHome), STOPPED);
    expect(ok(read)).toMatchObject({
      file: TRUCKS,
      root: "home",
      fields: [{ pointer: "/MaxPlayers", state: "set", value: 8 }],
    });
    expect(read.audit).toMatchObject({ file: TRUCKS, root: "home", outcome: "ok" });

    const revision = await patched(editor, TRUCKS, inHome);
    expect(native.get(TRUCKS)).toBe(AFTER);
    expect(native.recovery()).toHaveLength(2);
    expect(readdirSync(dirname(native.at(TRUCKS)))).toEqual([basename(TRUCKS)]);

    ok(await editor.handle(request("rollback", TRUCKS, { ...inHome, revision }), STOPPED));
    expect(native.get(TRUCKS)).toBe(BEFORE);
    expect(native.recovery()).toEqual([]);
  });

  it("never stands for the file with the same path in the data", async () => {
    const native = await nativeHome();
    const path = "Zomboid/server.ini";
    native.put(path);
    native.put(`serverfiles/${path}`, BEFORE.replace("=8", "=32"));
    const editor = editorOf(native.files, [dataEntry(path), homeEntry(path)]);

    const data = ok(await editor.handle(request("read", path), STOPPED));
    expect(data).not.toHaveProperty("root");
    expect(data).toMatchObject({ fields: [{ value: 32 }] });
    // root: data says the same as no root.
    expect(ok(await editor.handle(request("read", path, { root: "data" }), STOPPED))).toEqual(data);

    const dataRevision = await patched(editor, path, {}, 33);
    const homeRevision = await patched(editor, path, inHome, 9);
    expect(native.get(path)).toContain("=9");
    expect(native.get(`serverfiles/${path}`)).toContain("=33");
    // Each keeps its own recovery copy.
    expect(native.recovery()).toHaveLength(4);
    ok(
      await editor.handle(
        request("rollback", path, { ...inHome, revision: homeRevision }),
        STOPPED,
      ),
    );
    expect(native.get(path)).toBe(BEFORE);
    expect(native.get(`serverfiles/${path}`)).toContain("=33");
    ok(await editor.handle(request("rollback", path, { revision: dataRevision }), STOPPED));
    expect(native.get(`serverfiles/${path}`)).toContain("=32");
  });

  it("isn't undone from a recovery copy of the data's file, even one moved into its place", async () => {
    const native = await nativeHome();
    const path = "Zomboid/server.ini";
    native.put(path);
    native.put(`serverfiles/${path}`);
    const editor = editorOf(native.files, [dataEntry(path), homeEntry(path)]);
    await patched(editor, path, {});
    const revision = await patched(editor, path, inHome);
    const folder = native.at(".opscrew-config-recovery");
    const records = native
      .recovery()
      .filter((name) => name.endsWith(".record"))
      .map((name) => join(folder, name));
    const isHome = (file: string) => JSON.parse(readFileSync(file, "utf8")).root === "home";
    const home = records.find(isHome) as string;
    const data = records.find((file) => !isHome(file)) as string;
    renameSync(data, home);
    const undo = await editor.handle(request("rollback", path, { ...inHome, revision }), STOPPED);
    expect(code(undo)).toBe("no-recovery");
    expect(native.get(path)).toBe(AFTER);
  });

  it("is found only by a request that names its root", async () => {
    const native = await nativeHome();
    native.put(TRUCKS);
    native.put("server.ini");
    native.put("serverfiles/server.ini");
    const editor = editorOf(native.files, [homeEntry(TRUCKS), dataEntry("server.ini")]);
    expect(code(await editor.handle(request("read", TRUCKS), STOPPED))).toBe("not-granted");
    expect(code(await editor.handle(request("read", "server.ini", inHome), STOPPED))).toBe(
      "not-granted",
    );
    for (const root of ["etc", "recovery", "", null, 1, ["home"]]) {
      const result = await editor.handle(request("read", TRUCKS, { root }), STOPPED);
      expect(code(result), JSON.stringify(root)).toBe("bad-request");
    }
  });

  it.each([
    "serverfiles/a.ini",
    "log/a.ini",
    "backups/a.ini",
    "lgsm/config-lgsm/a.ini",
    ".opscrew-config-recovery/a.ini",
    ".hidden/a.ini",
    ".ssh/a.ini",
    ".config/systemd/user/a.ini",
    ".config/autostart/a.ini",
    "../a.ini",
  ])("is refused at %s, whatever the manifest says", async (path) => {
    const native = await nativeHome();
    native.put(path);
    const editor = editorOf(native.files, [homeEntry(path)]);
    const revision = "r1.x";
    for (const [op, more] of [
      ["read", {}],
      ["patch", { revision, set: { "/MaxPlayers": 16 } }],
      ["rollback", { revision }],
    ] as const) {
      const result = await editor.handle(request(op, path, { ...inHome, ...more }), STOPPED);
      expect(code(result), op).toBe("path-escape");
    }
    expect(native.get(path)).toBe(BEFORE);
  });

  it("is refused with an unknown root in the manifest, or by a port that has no home", async () => {
    const native = await nativeHome();
    native.put("a.ini");
    const strange = { ...homeEntry("a.ini"), root: "etc" } as unknown as GameConfigEntry;
    const result = await editorOf(native.files, [strange]).handle(
      request("read", "a.ini", inHome),
      STOPPED,
    );
    expect(code(result)).toBe("not-granted");
    const docker = nodeConfigFiles({
      dataRoot: native.at("serverfiles"),
      recoveryRoot: native.at("recovery"),
    });
    expect(
      code(
        await editorOf(docker, [homeEntry("a.ini")]).handle(
          request("read", "a.ini", inHome),
          STOPPED,
        ),
      ),
    ).toBe("path-escape");
  });

  it("is refused behind a linked folder, even one that stays in the home folder", async () => {
    const native = await nativeHome();
    native.put("serverfiles/cfg/a.ini");
    mkdirSync(join(native.dir, "outside"));
    writeFileSync(join(native.dir, "outside", "a.ini"), BEFORE);
    symlinkSync(native.at("serverfiles/cfg"), native.at("Inside"), "junction");
    symlinkSync(join(native.dir, "outside"), native.at("Outside"), "junction");
    for (const path of ["Inside/a.ini", "Outside/a.ini"]) {
      const editor = editorOf(native.files, [homeEntry(path)]);
      const read = await editor.handle(request("read", path, inHome), STOPPED);
      expect(code(read), path).toBe("path-escape");
      expect(read.reply).toMatchObject({ error: expect.stringMatching(/folder/) });
    }
  });

  it("is refused with a second hard link", async () => {
    const native = await nativeHome();
    native.put("Zomboid/a.ini");
    linkSync(native.at("Zomboid/a.ini"), native.at("other.ini"));
    const editor = editorOf(native.files, [homeEntry("Zomboid/a.ini")]);
    expect(code(await editor.handle(request("read", "Zomboid/a.ini", inHome), STOPPED))).toBe(
      "not-regular-file",
    );
  });

  it.skipIf(WINDOWS)("is refused as a link itself (not on Windows: links need admin)", async () => {
    const native = await nativeHome();
    native.put("Zomboid/real.ini");
    symlinkSync(native.at("Zomboid/real.ini"), native.at("Zomboid/a.ini"));
    const editor = editorOf(native.files, [homeEntry("Zomboid/a.ini")]);
    expect(code(await editor.handle(request("read", "Zomboid/a.ini", inHome), STOPPED))).toBe(
      "not-regular-file",
    );
  });

  it.skipIf(process.platform !== "linux")(
    "is left alone when its folder is swapped for a link during a patch (Linux only: reads /proc/self/fd)",
    async () => {
      const native = await nativeHome();
      const path = "Zomboid/a.ini";
      native.put(path);
      const outside = join(native.dir, "outside");
      const { files } = native;
      const swapping: GameConfigFiles = {
        ...files,
        async create(root, name) {
          const handle = await files.create(root, name);
          if (root !== "home") return handle;
          return {
            ...handle,
            verify: () => {
              renameSync(native.at("Zomboid"), outside);
              symlinkSync(outside, native.at("Zomboid"));
              return handle.verify();
            },
          };
        },
      };
      const editor = editorOf(swapping, [homeEntry(path)]);
      const { revision } = ok(await editor.handle(request("read", path, inHome), STOPPED));
      const set = { "/MaxPlayers": 16 };
      const result = await editor.handle(
        request("patch", path, { ...inHome, revision, set }),
        STOPPED,
      );
      expect(code(result)).toBe("path-escape");
      expect(readdirSync(outside)).toEqual(["a.ini"]);
      expect(readFileSync(join(outside, "a.ini"), "utf8")).toBe(BEFORE);
    },
  );
});
