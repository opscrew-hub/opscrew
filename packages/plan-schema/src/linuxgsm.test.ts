import { describe, expect, it } from "vitest";
import {
  ALLOWED_LINUXGSM_APT_PACKAGES,
  DeclaredAppSchema,
  DeployPlanSchema,
  GameServerSchema,
  gameServerRuntimeOf,
  linuxGsmOf,
} from "./index";

function basePlan() {
  return {
    schemaVersion: 1 as const,
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-14T00:00:00.000Z",
    app: {
      name: "arma-reforger",
      env: [],
      healthCheck: { kind: "process" as const },
      publicPorts: [{ port: 2001, protocol: "udp" as const }],
    },
    target: {
      provider: "hetzner" as const,
      mode: "vps-compose" as const,
      location: "fsn1",
      serverType: "cx32",
      backups: false,
    },
    dns: { provider: "none" as const, proxied: false, www: false },
    cicd: { provider: "github-actions" as const, registry: "ghcr" as const, branch: "main" },
    security: { wafCustomRules: false, httpAllowedFrom: "any" as const },
    deploy: { strategy: "recreate" as const },
    services: [],
    externalServices: [],
    codeChanges: [],
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static" as const,
      asOf: "2026-12-14T00:00:00.000Z",
    },
  };
}

describe("bare-metal LinuxGSM runtime schema (Feature 082, #346)", () => {
  it("accepts explicit native game.agent bounds and the exact disable shorthand", () => {
    const parse = (agent: unknown) =>
      DeclaredAppSchema.parse({
        schemaVersion: 1,
        game: { runtime: "linuxgsm", linuxgsm: { serverScript: "fctrserver" }, agent },
      }).game?.agent;
    const bounds = { enabled: true, allowedActions: ["status"], console: "linuxgsm" };
    expect(parse(bounds)).toMatchObject(bounds);
    expect(parse({ enabled: false })).toEqual({ enabled: false });
  });

  it("refuses implicit, malformed, or contradictory game.agent grants and credentials", () => {
    const game = { runtime: "linuxgsm", linuxgsm: { serverScript: "fctrserver" } };
    const agent = { enabled: true, allowedActions: ["status"] };
    const rcon = { port: 25575, passwordVar: "RCON_PASSWORD" };
    const valid = (fields: object) =>
      DeclaredAppSchema.safeParse({ schemaVersion: 1, game: fields }).success;
    for (const invalid of [
      true,
      false,
      null,
      {},
      { enabled: true },
      { allowedActions: ["status"] },
      { enabled: false, token: "forbidden" },
      { ...agent, token: "forbidden" },
      { ...agent, allowedActions: [] },
      { ...agent, allowedActions: ["start", "start"] },
      { ...agent, allowedActions: ["shell"] },
      { ...agent, allowedActions: ["config-edit"] },
      { ...agent, dataDir: "../data" },
      { ...agent, console: "attach" },
      { ...agent, console: "rcon" },
    ]) {
      expect(valid({ ...game, agent: invalid })).toBe(false);
    }
    expect(valid({ runtime: "docker", console: "linuxgsm", agent })).toBe(false);
    expect(valid({ console: "linuxgsm", agent: { enabled: false } })).toBe(false);
    expect(
      valid({ ...game, console: "rcon", rcon, agent: { ...agent, console: "linuxgsm" } }),
    ).toBe(false);
    expect(
      valid({ ...game, console: "linuxgsm", agent: { ...agent, console: "rcon", rcon } }),
    ).toBe(false);
  });

  describe("game.writableConfigs (#559)", () => {
    const native = { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } };
    const legacy = { path: "server.cfg", allowedKeys: ["motd"] };
    const typed = (path: string, pointer = "/game/maxPlayers") => ({
      path,
      format: "json",
      fields: [{ pointer, type: "integer", min: 1, max: 128 }],
    });
    const issues = (game: object) =>
      (DeclaredAppSchema.safeParse({ schemaVersion: 1, game }).error?.issues ?? []).map(
        (issue) => `${issue.path.join(".")}: ${issue.message}`,
      );

    it("accepts the agent's entries, and an empty list, for a native game", () => {
      const list = [legacy, typed("armarserver_config.json")];
      const parsed = DeclaredAppSchema.parse({
        schemaVersion: 1,
        game: { ...native, writableConfigs: list },
      });
      expect(parsed.game?.writableConfigs).toMatchObject(list);
      expect(issues({ ...native, writableConfigs: [] })).toEqual([]);
    });

    it("refuses a Docker game, saying where its grants go", () => {
      expect(issues({ runtime: "docker", console: "attach", writableConfigs: [legacy] })).toEqual([
        'game.writableConfigs: is only supported with game.runtime: "linuxgsm"; for a Docker game, grant files in gameServer.agent.writableConfigs of opscrew/plan.yaml',
      ]);
    });

    it("refuses it beside game.agent in any form, saying which one to keep", () => {
      const agent = { enabled: true, allowedActions: ["status"] };
      for (const writableConfigs of [[legacy], []]) {
        for (const enabled of [true, false]) {
          expect(issues({ ...native, writableConfigs, agent: { ...agent, enabled } })).toEqual([
            "game.writableConfigs: can't be set beside game.agent, which already declares every bound; keep game.agent and list the files in game.agent.writableConfigs, or remove game.agent to change only the files and keep the plan's other bounds",
          ]);
        }
        expect(issues({ ...native, writableConfigs, agent: { enabled: false } })).toEqual([
          "game.writableConfigs: can't be set beside game.agent: { enabled: false }, which removes the agent; keep game.agent and remove writableConfigs for no agent, or remove game.agent to grant these files",
        ]);
      }
    });

    it("applies the plan's limits, each with the path to its field", () => {
      expect(issues({ ...native, writableConfigs: [legacy, legacy] })).toEqual([
        'game.writableConfigs.1.path: repeats "server.cfg" in writableConfigs; combine its allowedKeys into a single entry',
      ]);
      const nine = Array.from({ length: 9 }, (_, index) => typed(`${index}.json`));
      expect(issues({ ...native, writableConfigs: nine })).toEqual([
        "game.writableConfigs: has 9 typed files, over the 8 a plan may grant; drop some, or move their fields into fewer files",
      ]);
      const large = Array.from({ length: 8 }, (_, file) => ({
        path: `${file}.json`,
        format: "json",
        fields: Array.from({ length: 50 }, (_, field) => ({
          pointer: `/${"x".repeat(200)}${field}`,
          type: "boolean",
        })),
      }));
      expect(issues({ ...native, writableConfigs: large })).toEqual([
        expect.stringMatching(
          /^game\.writableConfigs: takes \d+ bytes as JSON, reaching the 40 KiB/,
        ),
      ]);
      expect(
        issues({ ...native, writableConfigs: [{ path: "server.cfg", allowedKeys: ["password"] }] }),
      ).toEqual([expect.stringMatching(/^game\.writableConfigs\.0\.allowedKeys\.0: /)]);
      const set = [{ file: "armarserver_config.json", format: "json", pointer: "/bindPort" }];
      const ports = [{ name: "game", protocol: "udp", default: 2001, set }];
      const port = {
        ...typed("armarserver_config.json"),
        fields: [{ pointer: "/bindPort", type: "integer", min: 1, max: 65535, access: "read" }],
      };
      expect(
        issues({
          ...native,
          linuxgsm: { ...native.linuxgsm, ports },
          writableConfigs: [port],
        }),
      ).toEqual([
        "game.writableConfigs.0.fields.0.pointer: names /bindPort of armarserver_config.json, which linuxgsm.ports' game port writes, and the agent never changes a port; remove this field",
      ]);
    });
  });

  describe("a declared native path that starts with serverfiles/ (#559)", () => {
    const native = { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } };
    const agent = {
      enabled: true,
      allowedActions: ["status", "config-edit", "world-backup", "game-update"],
      worldDir: "world",
      writableConfigs: [{ path: "cfg/server.cfg", allowedKeys: ["motd"] }],
      updateLimits: { requireBackupFirst: true, buildMarkerPath: "build.txt" },
      backupLimits: { dir: "copies", maxCount: 3, minFreeDiskMb: 1024 },
    };
    const issues = (game: object) =>
      (
        DeclaredAppSchema.safeParse({ schemaVersion: 1, game: { ...native, ...game } }).error
          ?.issues ?? []
      ).map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    const says = (path: string) =>
      `starts with serverfiles/, but a native game's paths already start in its serverfiles folder; write "${path}" instead`;
    const file = (path: string) => [{ path, allowedKeys: ["motd"] }];

    it("is refused in both writableConfigs, with the corrected path", () => {
      expect(issues({ writableConfigs: file("serverfiles/cfg/server.cfg") })).toEqual([
        `game.writableConfigs.0.path: ${says("cfg/server.cfg")}`,
      ]);
      expect(issues({ writableConfigs: file("serverfiles/serverfiles/server.cfg") })).toEqual([
        `game.writableConfigs.0.path: ${says("server.cfg")}`,
      ]);
      expect(
        issues({ agent: { ...agent, writableConfigs: file("serverfiles/cfg/server.cfg") } }),
      ).toEqual([`game.agent.writableConfigs.0.path: ${says("cfg/server.cfg")}`]);
      // Another folder whose name only begins that way, or one further down, is the game's own.
      for (const path of ["serverfiles2/a.cfg", "cfg/serverfiles/a.cfg"]) {
        expect(issues({ writableConfigs: file(path) })).toEqual([]);
      }
    });

    it("is refused in game.agent's worldDir and buildMarkerPath, which start in the same folder", () => {
      expect(issues({ agent })).toEqual([]);
      expect(
        issues({
          agent: {
            ...agent,
            worldDir: "serverfiles/world",
            updateLimits: { ...agent.updateLimits, buildMarkerPath: "serverfiles/build.txt" },
          },
        }),
      ).toEqual([
        `game.agent.worldDir: ${says("world")}`,
        `game.agent.updateLimits.buildMarkerPath: ${says("build.txt")}`,
      ]);
      expect(issues({ agent: { ...agent, worldDir: "serverfiles" } })).toEqual([
        "game.agent.worldDir: names the serverfiles folder, where a native game's paths already start; name the folder or file inside it",
      ]);
      // Backups live in a folder of their own, beside serverfiles.
      const backupLimits = { ...agent.backupLimits, dir: "serverfiles/copies" };
      expect(issues({ agent: { ...agent, backupLimits } })).toEqual([]);
    });

    it("still loads in a plan's gameServer, so today's plan.yaml keeps working", () => {
      const writableConfigs = file("serverfiles/cfg/server.cfg");
      const planned = { ...agent, console: "linuxgsm", worldDir: "serverfiles/world" };
      expect(
        GameServerSchema.safeParse({ ...native, agent: { ...planned, writableConfigs } }).success,
      ).toBe(true);
    });
  });

  it("accepts a universal Custom LinuxGSM Game declared.yaml with runtime: linuxgsm and dynamic publicPorts", () => {
    const parsed = DeclaredAppSchema.parse({
      schemaVersion: 1,
      app: {
        healthCheck: { kind: "process" },
        publicPorts: [
          { port: 2001, protocol: "udp" },
          { port: 17777, protocol: "udp" },
        ],
      },
      game: {
        runtime: "linuxgsm",
        linuxgsm: {
          serverScript: "armarserver",
          aptPackages: ["libsdl2-2.0-0", "libcurl4"],
          memoryMb: 4096,
          cpuQuotaPercent: 200,
        },
      },
    });
    expect(parsed.game?.runtime).toBe("linuxgsm");
    expect(parsed.game?.linuxgsm?.serverScript).toBe("armarserver");
  });

  it("refuses console: rcon with runtime: linuxgsm for a game without an RCON entry (#398, #600)", () => {
    const rcon = { port: 25575, passwordVar: "RCON_PASSWORD" };
    const declared = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      game: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "fivemserver" },
        console: "rcon",
        rcon,
      },
    });
    expect(declared.success).toBe(false);
    expect(declared.error?.issues.map((issue) => issue.message).join("\n")).toMatch(
      /cannot be "rcon" with runtime: "linuxgsm".*fivemserver: its remote console has a protocol of its own.*Set console to "linuxgsm".*runtime: "docker"/,
    );
    const plan = GameServerSchema.safeParse({
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "fivemserver" },
      agent: {
        enabled: true,
        allowedActions: ["status"],
        console: "rcon",
        rcon,
      },
    });
    expect(plan.success).toBe(false);
    expect(plan.error?.issues.map((issue) => issue.message).join("\n")).toContain(
      'cannot be "rcon" with runtime: "linuxgsm"',
    );
    // RCON stays available on Docker.
    expect(
      DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        game: { runtime: "docker", console: "rcon", rcon },
      }).success,
    ).toBe(true);
  });

  it("refuses runtime: linuxgsm without linuxgsm config or with console: attach", () => {
    expect(
      DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        game: { runtime: "linuxgsm" },
      }).success,
    ).toBe(false);

    expect(
      DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        game: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "fctrserver" },
          console: "attach",
        },
      }).success,
    ).toBe(false);
  });

  it("refuses invalid serverScript or non-allowlisted aptPackages", () => {
    expect(
      DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        game: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "bad;rm -rf /" },
        },
      }).success,
    ).toBe(false);

    expect(
      DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        game: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "fctrserver", aptPackages: ["--option=evil"] },
        },
      }).success,
    ).toBe(false);
  });

  it("defaults existing Docker game plans to runtime: docker and accepts runtime: linuxgsm on a dedicated Linux server", () => {
    const dockerPlan = DeployPlanSchema.parse(basePlan());
    expect(gameServerRuntimeOf(dockerPlan)).toBe("docker");
    expect(linuxGsmOf(dockerPlan)).toBeUndefined();

    const lgsmPlan = DeployPlanSchema.parse({
      ...basePlan(),
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver", memoryMb: 4096 },
      },
    });
    expect(gameServerRuntimeOf(lgsmPlan)).toBe("linuxgsm");
    expect(linuxGsmOf(lgsmPlan)?.serverScript).toBe("armarserver");
  });

  it("refuses runtime: linuxgsm on localhost, portainer, or shared own servers", () => {
    const localhost = DeployPlanSchema.safeParse({
      ...basePlan(),
      target: {
        provider: "localhost",
        mode: "local-compose",
        arch: "amd64",
        image: "local-build",
        ports: { http: 8080, https: 8443 },
      },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
      },
    });
    expect(localhost.success).toBe(false);

    const shared = DeployPlanSchema.safeParse({
      ...basePlan(),
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        shares: { app: "other-app", provider: "hetzner" },
      },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
      },
    });
    // Feature 094: a native game shares a server only with its memoryMb, diskGb and ports.
    expect(shared.success).toBe(false);
    expect(JSON.stringify(shared.error?.issues)).toMatch(/memoryMb|diskGb|ports/);

    const portainer = DeployPlanSchema.safeParse({
      ...basePlan(),
      target: {
        provider: "portainer",
        mode: "portainer-compose",
        endpointId: 1,
        url: "https://portainer.example.com",
      },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
      },
    });
    expect(portainer.success).toBe(false);

    const rolling = DeployPlanSchema.safeParse({
      ...basePlan(),
      deploy: { strategy: "rolling" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
      },
    });
    expect(rolling.success).toBe(false);

    const dockerWithLinuxgsm = DeployPlanSchema.safeParse({
      ...basePlan(),
      gameServer: {
        runtime: "docker",
        linuxgsm: { serverScript: "armarserver" },
      },
    });
    expect(dockerWithLinuxgsm.success).toBe(false);

    const dockerDeclaredNoConsole = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      game: { runtime: "docker" },
    });
    expect(dockerDeclaredNoConsole.success).toBe(false);

    const dupApt = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      game: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver", aptPackages: ["libcurl4", "libcurl4"] },
      },
    });
    expect(dupApt.success).toBe(false);

    const missingAgentConsole = DeployPlanSchema.safeParse({
      ...basePlan(),
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
        agent: { enabled: true, allowedActions: ["status"] },
      },
    });
    expect(missingAgentConsole.success).toBe(false);
  });

  it("allows all 54 curated Ubuntu 24.04 LinuxGSM v26.6.0 aptPackages (#354)", () => {
    const added24 = [
      "dos2unix",
      "dotnet-runtime-10.0",
      "libc++1",
      "libc6-dev",
      "libc6:i386",
      "libcurl4-gnutls-dev:i386",
      "libgpg-error0:i386",
      "libicu74",
      "libidn2-0:i386",
      "libncursesw6",
      "libpulse-dev",
      "libsqlite3-0",
      "libstdc++5:i386",
      "libx11-6:i386",
      "libxext6:i386",
      "libxi6",
      "libxml2-utils",
      "libzstd1",
      "mono-complete",
      "openjdk-25-jre",
      "rng-tools5",
      "speex",
      "speex:i386",
      "zlib1g",
    ] as const;
    expect(ALLOWED_LINUXGSM_APT_PACKAGES).toHaveLength(54);
    expect(new Set(ALLOWED_LINUXGSM_APT_PACKAGES).size).toBe(54);
    // Kept in byte order, so a new entry has one place to go and a diff shows it.
    expect([...ALLOWED_LINUXGSM_APT_PACKAGES]).toEqual([...ALLOWED_LINUXGSM_APT_PACKAGES].sort());
    const parsed = DeclaredAppSchema.parse({
      schemaVersion: 1,
      game: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "mcserver", aptPackages: [...added24] },
      },
    });
    expect(parsed.game?.linuxgsm?.aptPackages).toEqual([...added24]);
    // Every entry parses, at most 24 to a list as aptPackages allows.
    for (let i = 0; i < ALLOWED_LINUXGSM_APT_PACKAGES.length; i += 24) {
      const chunk = ALLOWED_LINUXGSM_APT_PACKAGES.slice(i, i + 24);
      const declared = DeclaredAppSchema.parse({
        schemaVersion: 1,
        game: { runtime: "linuxgsm", linuxgsm: { serverScript: "mcserver", aptPackages: chunk } },
      });
      expect(declared.game?.linuxgsm?.aptPackages).toEqual(chunk);
    }
    // The ssh-host connector's package name check (`APT_PACKAGE_RE`) accepts every entry.
    for (const name of ALLOWED_LINUXGSM_APT_PACKAGES) {
      expect(name).toMatch(/^[a-z0-9][a-z0-9+.-]{0,63}(?::i386)?$/);
    }
  });
});
