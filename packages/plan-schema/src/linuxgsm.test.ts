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
      { ...agent, console: "rcon", rcon },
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

  it("refuses console: rcon with runtime: linuxgsm, saying to use linuxgsm or Docker (#398)", () => {
    const rcon = { port: 25575, passwordVar: "RCON_PASSWORD" };
    const declared = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      game: { runtime: "linuxgsm", linuxgsm: { serverScript: "mcserver" }, console: "rcon", rcon },
    });
    expect(declared.success).toBe(false);
    expect(declared.error?.issues.map((issue) => issue.message).join("\n")).toMatch(
      /cannot be "rcon" with runtime: "linuxgsm".*set console to "linuxgsm".*runtime: "docker"/,
    );
    const plan = GameServerSchema.safeParse({
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "mcserver" },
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
