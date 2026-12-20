import { describe, expect, it } from "vitest";
import {
  dockerArmar,
  GOLDEN_CARRIED,
  hytserver,
  nativeValheim,
  POSIX_SYMLINKS_SUPPORTED,
  walkFixtureTree,
} from "./__fixtures__/game-migrate";
import {
  carriedPath,
  classifyLayoutPath,
  collisionNamesForDirection,
  collisionReasonForPath,
  DOCKER_LINUXGSM_ENV_PATHS,
  DOCKER_LINUXGSM_HOME,
  GAME_MIGRATION_DENYLIST,
  GAME_MIGRATION_LAYOUT,
  isCarriedTopLevelName,
  isGameMigrationDenied,
  isSteamOwnPath,
  mapCarriedTree,
  skipReasonForPath,
} from "./game-migrate-layout";

describe("game runtime migration layout map (feature 092, T9204)", () => {
  it("GAME_MIGRATION_LAYOUT holds all R4 rows and gives every skipped row a non-empty reason", () => {
    const ids = GAME_MIGRATION_LAYOUT.map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);

    // Renamed instance configs row
    const configs = GAME_MIGRATION_LAYOUT.find((row) => row.action === "rename");
    expect(configs).toMatchObject({
      dockerPath: "config-lgsm",
      nativePath: "lgsm/config-lgsm",
      action: "rename",
    });

    // Catch-all carried row
    const carried = GAME_MIGRATION_LAYOUT.find((row) => row.action === "carry");
    expect(carried).toMatchObject({
      dockerPath: "*",
      nativePath: "*",
      action: "carry",
    });

    // Every R4 skipped row must exist and carry a plain-English reason
    const skipped = GAME_MIGRATION_LAYOUT.filter((row) => row.action === "skip");
    expect(skipped.length).toBeGreaterThanOrEqual(13);
    for (const row of skipped) {
      expect(row.reason, `skipped row ${row.id} must have a reason`).toBeTruthy();
      expect(row.reason?.trim().length).toBeGreaterThan(5);
    }

    const dockerSkipped = new Set(skipped.map((row) => row.dockerPath).filter(Boolean));
    expect(dockerSkipped).toEqual(new Set(["data", "backup", "log", ".machine-id"]));

    const nativeSkipped = new Set(skipped.map((row) => row.nativePath).filter(Boolean));
    expect(nativeSkipped).toEqual(
      new Set([
        "lgsm/data",
        "lgsm/backup",
        "log",
        "<serverScript>",
        "linuxgsm.sh",
        "lgsm/modules",
        "lgsm/config-default",
        "lgsm/lock",
        "lgsm/tmp",
        ".tmux",
        "game-backups",
        ".opscrew-config-recovery",
      ]),
    );
  });

  it("exports R3 Docker LinuxGSM paths and the hytserver denylist", () => {
    expect(DOCKER_LINUXGSM_HOME).toBe("/data");
    expect(DOCKER_LINUXGSM_ENV_PATHS).toEqual({
      LGSM_LOGDIR: "/data/log",
      LGSM_SERVERFILES: "/data/serverfiles",
      LGSM_DATADIR: "/data/data",
      LGSM_CONFIG: "/data/config-lgsm",
      LGSM_BACKUPDIR: "/data/backup",
    });
    expect(GAME_MIGRATION_DENYLIST).toEqual(["hytserver"]);
    expect(isGameMigrationDenied("hytserver")).toBe(true);
    expect(isGameMigrationDenied("armarserver")).toBe(false);
    expect(isGameMigrationDenied("vhserver")).toBe(false);
  });

  it("carriedPath(from, to, path) and its inverse round-trip every carried fixture path", () => {
    const dockerTree = dockerArmar();
    const nativeTree = nativeValheim();
    const hytTree = hytserver();
    try {
      for (const tree of [dockerTree, nativeTree, hytTree]) {
        const from = tree.runtime;
        const to = from === "docker" ? "linuxgsm" : "docker";
        for (const relPath of tree.logicalPaths) {
          const mapped = carriedPath(from, to, relPath, tree.serverScript);
          if (mapped === null) continue;
          // 3-arg round-trip
          expect(carriedPath(to, from, mapped)).toBe(relPath);
          // 4-arg round-trip
          expect(carriedPath(to, from, mapped, tree.serverScript)).toBe(relPath);
        }
      }
    } finally {
      dockerTree.dispose();
      nativeTree.dispose();
      hytTree.dispose();
    }
  });

  it("rejects equal runtimes and unsafe paths in carriedPath", () => {
    expect(() => carriedPath("docker", "docker", "serverfiles/a")).toThrow(/different runtimes/i);
    expect(() => carriedPath("linuxgsm", "linuxgsm", "serverfiles/a")).toThrow(
      /different runtimes/i,
    );
    expect(carriedPath("docker", "linuxgsm", "/etc/passwd")).toBeNull();
    expect(carriedPath("docker", "linuxgsm", "../etc/passwd")).toBeNull();
    expect(carriedPath("docker", "linuxgsm", "serverfiles/../etc/passwd")).toBeNull();
    expect(carriedPath("docker", "linuxgsm", "")).toBeNull();
  });

  it("produces the exact golden carried set for dockerArmar, nativeValheim, and hytserver", () => {
    const cases = [
      { name: "dockerArmar" as const, build: () => dockerArmar() },
      { name: "nativeValheim" as const, build: () => nativeValheim() },
      { name: "hytserver" as const, build: () => hytserver() },
    ];
    for (const entry of cases) {
      const tree = entry.build();
      try {
        const golden = GOLDEN_CARRIED[entry.name];
        const from = golden.from as "docker" | "linuxgsm";
        const to = golden.to as "docker" | "linuxgsm";
        const result = mapCarriedTree(tree.logicalPaths, from, to, tree.serverScript);
        expect(result.carriedPaths).toEqual(golden.carriedPaths);
        expect(result.carriedTopLevel).toEqual(golden.carriedTopLevel);
        for (const skipped of result.skippedPaths) {
          expect(skipReasonForPath(from, skipped, tree.serverScript)).toBeTruthy();
        }
      } finally {
        tree.dispose();
      }
    }
  });

  it.skipIf(!POSIX_SYMLINKS_SUPPORTED)(
    "matches the golden carried set when walking the real materialized trees (requires POSIX symlinks)",
    () => {
      const dockerTree = dockerArmar();
      const nativeTree = nativeValheim();
      try {
        expect(
          mapCarriedTree(
            walkFixtureTree(dockerTree.dir),
            "docker",
            "linuxgsm",
            dockerTree.serverScript,
          ).carriedPaths,
        ).toEqual(GOLDEN_CARRIED.dockerArmar.carriedPaths);
        expect(
          mapCarriedTree(
            walkFixtureTree(nativeTree.dir),
            "linuxgsm",
            "docker",
            nativeTree.serverScript,
          ).carriedPaths,
        ).toEqual(GOLDEN_CARRIED.nativeValheim.carriedPaths);
      } finally {
        dockerTree.dispose();
        nativeTree.dispose();
      }
    },
  );

  it("validates carried top-level names against single segments and the layout map", () => {
    expect(isCarriedTopLevelName("docker", "linuxgsm", "serverfiles", "armarserver")).toBe(true);
    expect(isCarriedTopLevelName("docker", "linuxgsm", "config-lgsm", "armarserver")).toBe(true);
    expect(isCarriedTopLevelName("docker", "linuxgsm", ".steam", "armarserver")).toBe(true);
    expect(isCarriedTopLevelName("docker", "linuxgsm", "data", "armarserver")).toBe(false);
    expect(isCarriedTopLevelName("docker", "linuxgsm", "backup", "armarserver")).toBe(false);
    expect(isCarriedTopLevelName("docker", "linuxgsm", "log", "armarserver")).toBe(false);
    expect(isCarriedTopLevelName("docker", "linuxgsm", ".machine-id", "armarserver")).toBe(false);
    expect(isCarriedTopLevelName("docker", "linuxgsm", "lgsm", "armarserver")).toBe(false);
    expect(isCarriedTopLevelName("docker", "linuxgsm", "serverfiles/profile", "armarserver")).toBe(
      false,
    );
    expect(isCarriedTopLevelName("docker", "linuxgsm", "..", "armarserver")).toBe(false);
    expect(isCarriedTopLevelName("docker", "linuxgsm", ".", "armarserver")).toBe(false);

    expect(isCarriedTopLevelName("linuxgsm", "docker", "serverfiles", "vhserver")).toBe(true);
    expect(isCarriedTopLevelName("linuxgsm", "docker", ".config", "vhserver")).toBe(true);
    expect(isCarriedTopLevelName("linuxgsm", "docker", "lgsm", "vhserver")).toBe(true);
    expect(isCarriedTopLevelName("linuxgsm", "docker", "vhserver", "vhserver")).toBe(false);
    expect(isCarriedTopLevelName("linuxgsm", "docker", "linuxgsm.sh", "vhserver")).toBe(false);
    expect(isCarriedTopLevelName("linuxgsm", "docker", "log", "vhserver")).toBe(false);
    expect(isCarriedTopLevelName("linuxgsm", "docker", ".tmux", "vhserver")).toBe(false);
    expect(isCarriedTopLevelName("linuxgsm", "docker", "game-backups", "vhserver")).toBe(false);
    expect(
      isCarriedTopLevelName("linuxgsm", "docker", ".opscrew-config-recovery", "vhserver"),
    ).toBe(false);
    expect(isCarriedTopLevelName("linuxgsm", "docker", "config-lgsm", "vhserver")).toBe(false);
    expect(isCarriedTopLevelName("linuxgsm", "docker", "lgsm/config-lgsm", "vhserver")).toBe(false);
  });

  it("identifies Steam's own paths (.steam and serverfiles/steamapps)", () => {
    expect(isSteamOwnPath(".steam")).toBe(true);
    expect(isSteamOwnPath(".steam/sdk64/steamclient.so")).toBe(true);
    expect(isSteamOwnPath("serverfiles/steamapps")).toBe(true);
    expect(isSteamOwnPath("serverfiles/steamapps/libraryfolders.vdf")).toBe(true);
    expect(isSteamOwnPath("serverfiles/profile/server.json")).toBe(false);
    expect(isSteamOwnPath("config-lgsm/armarserver/common.cfg")).toBe(false);
  });

  it("classifies destination-reserved collisions distinctly from skips and never drops any valid path silently (B4)", () => {
    const samplePaths = [
      "serverfiles/game.bin",
      "config-lgsm/armarserver/common.cfg",
      "lgsm/config-lgsm/armarserver/common.cfg",
      "lgsm/data/serverlist.csv",
      "lgsm/backup/b.tar.gz",
      "lgsm/modules/alert.sh",
      "lgsm/config-default/x",
      "lgsm/lock/x.lock",
      "lgsm/tmp/x",
      "lgsm/custom.txt",
      "data/serverlist.csv",
      "backup/old.tar.gz",
      "log/console.log",
      ".machine-id",
      "linuxgsm.sh",
      "armarserver",
      ".tmux/sock",
      "game-backups/w.tar",
      ".opscrew-config-recovery/r.json",
      ".config/unity3d/world.db",
      ".steam/sdk64/steamclient.so",
      "Mods/custom.pak",
    ];

    const directions = [
      { from: "docker" as const, to: "linuxgsm" as const, script: "armarserver" },
      { from: "linuxgsm" as const, to: "docker" as const, script: "armarserver" },
    ];

    for (const { from, to, script } of directions) {
      for (const path of samplePaths) {
        const mapped = carriedPath(from, to, path, script);
        const skipReason = skipReasonForPath(from, path, script);
        const collisionReason = collisionReasonForPath(from, to, path, script);
        const classified = classifyLayoutPath(from, to, path, script);

        if (mapped === null) {
          // Every uncarried valid path MUST be explicitly explained as either a skip OR a collision (never both, never silent).
          expect(
            Boolean(skipReason) !== Boolean(collisionReason),
            `${from}->${to} "${path}": expected exclusive skip or collision reason (skip=${skipReason}, collision=${collisionReason})`,
          ).toBe(true);
          expect(["skip", "collision"]).toContain(classified.kind);
        } else {
          expect(skipReason).toBeUndefined();
          expect(collisionReason).toBeUndefined();
          expect(["carry", "rename"]).toContain(classified.kind);
        }
      }
    }

    // Specific B4 collision assertions
    expect(collisionNamesForDirection("docker", "linuxgsm", "armarserver")).toEqual([
      "lgsm",
      "linuxgsm.sh",
      ".tmux",
      "game-backups",
      ".opscrew-config-recovery",
      "armarserver",
    ]);
    expect(collisionNamesForDirection("linuxgsm", "docker", "vhserver")).toEqual([
      "config-lgsm",
      "data",
      "backup",
      ".machine-id",
    ]);

    const dockerWithCollisions = mapCarriedTree(
      ["serverfiles/a", "lgsm/stray.txt", ".tmux/stray", "data/lgsm.csv"],
      "docker",
      "linuxgsm",
      "armarserver",
    );
    expect(dockerWithCollisions.carriedPaths).toEqual(["serverfiles/a"]);
    expect(dockerWithCollisions.skippedPaths).toEqual(["data/lgsm.csv"]);
    expect(dockerWithCollisions.collisionPaths).toEqual([".tmux/stray", "lgsm/stray.txt"]);

    const nativeWithCollisions = mapCarriedTree(
      ["serverfiles/a", "data/stray.txt", "config-lgsm/stray.cfg", "log/a.log"],
      "linuxgsm",
      "docker",
      "vhserver",
    );
    expect(nativeWithCollisions.carriedPaths).toEqual(["serverfiles/a"]);
    expect(nativeWithCollisions.skippedPaths).toEqual(["log/a.log"]);
    expect(nativeWithCollisions.collisionPaths).toEqual([
      "config-lgsm/stray.cfg",
      "data/stray.txt",
    ]);
    expect(nativeWithCollisions.invalidPaths).toEqual([]);

    const withInvalid = mapCarriedTree(
      ["serverfiles/a", "/etc/passwd", "../escape", "serverfiles/../bad", ""],
      "docker",
      "linuxgsm",
      "armarserver",
    );
    expect(withInvalid.carriedPaths).toEqual(["serverfiles/a"]);
    expect(withInvalid.invalidPaths).toEqual([
      "",
      "../escape",
      "/etc/passwd",
      "serverfiles/../bad",
    ]);
  });
});
