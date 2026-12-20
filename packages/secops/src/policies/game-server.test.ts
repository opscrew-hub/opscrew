// biome-ignore-all lint/suspicious/noTemplateCurlyInString: testing Docker Compose interpolation payload rejection.
import { type DeployPlan, DeployPlanSchema, GAME_SERVER_ACTIONS } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { blockingPolicyFailures, evaluateGameServerPolicies, evaluatePlanPolicies } from "./index";

function validDeployPlan(gameServer?: unknown): DeployPlan {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-10-11T12:00:00.000Z",
    updatedAt: "2026-10-11T12:00:00.000Z",
    app: { name: "mc-server", port: 8080, healthPath: "/health", env: [] },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cx23",
      backups: true,
    },
    deploy: { strategy: "recreate" },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 7.09, currency: "EUR" },
      breakdown: [{ item: "server", monthly: { amount: 7.09, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-06-15T00:00:00.000Z",
    },
    codeChanges: [],
    infra: {},
    dns: { provider: "none", proxied: false },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {},
    ...(gameServer === undefined ? {} : { gameServer }),
  });
}

/** Builds a raw plan bypassing DeployPlanSchema so SecOps defense-in-depth is tested directly. */
function rawPlanWithAgent(
  agentOverrides: Record<string, unknown>,
  planOverrides: Record<string, unknown> = {},
): DeployPlan {
  const base = validDeployPlan();
  return {
    ...base,
    ...planOverrides,
    gameServer: {
      agent: {
        enabled: true,
        dataDir: "data",
        worldDir: "world",
        allowedActions: [
          "start",
          "stop",
          "restart",
          "status",
          "config-edit",
          "game-update",
          "world-backup",
        ],
        writableConfigs: [
          { path: "server.properties", allowedKeys: ["motd", "difficulty", "max-players"] },
        ],
        updateLimits: { requireBackupFirst: true, minIntervalSeconds: 300, minFreeDiskMb: 1024 },
        backupLimits: { dir: "backups/worlds", maxCount: 10, minFreeDiskMb: 1024 },
        ...agentOverrides,
      },
    },
  } as unknown as DeployPlan;
}

describe("evaluateGameServerPolicies (ADR 0043 D6 & D7)", () => {
  it("returns no results when gameServer.agent is absent or disabled", () => {
    expect(evaluateGameServerPolicies(validDeployPlan())).toEqual([]);
    expect(
      evaluateGameServerPolicies(
        validDeployPlan({ agent: { enabled: false, allowedActions: ["status"] } }),
      ),
    ).toEqual([]);
  });

  it("passes all rules and emits the ADR 0043 D7 disclosure for a valid gameServer.agent plan", () => {
    const plan = validDeployPlan({
      agent: {
        enabled: true,
        worldDir: "world",
        allowedActions: [...GAME_SERVER_ACTIONS],
        writableConfigs: [
          { path: "server.properties", allowedKeys: ["motd", "difficulty", "max-players", "pvp"] },
        ],
        updateLimits: { requireBackupFirst: true, minIntervalSeconds: 300, minFreeDiskMb: 1024 },
        backupLimits: { dir: "backups/worlds", maxCount: 10, minFreeDiskMb: 1024 },
      },
    });

    const results = evaluateGameServerPolicies(plan);
    expect(blockingPolicyFailures(results)).toEqual([]);
    expect(results.every((r) => r.passed)).toBe(true);

    const disclosure = results.find((r) => r.policyId === "game-server-bounds-disclosure");
    expect(disclosure).toBeDefined();
    expect(disclosure?.severity).toBe("info");
    expect(disclosure?.passed).toBe(true);
    expect(disclosure?.message).toMatch(/\broot\b/i);
    expect(disclosure?.message).toMatch(/deploy user/i);
    expect(disclosure?.message).toMatch(/deploy runner/i);
    expect(disclosure?.message).toMatch(/`docker` group/i);
  });

  it("is registered in evaluatePlanPolicies and produces zero extra results for non-game plans", () => {
    const nonGame = validDeployPlan();
    const nonGameResults = evaluatePlanPolicies({}, nonGame);
    expect(nonGameResults.filter((r) => r.policyId.startsWith("game-server-"))).toEqual([]);

    const game = validDeployPlan({
      agent: {
        enabled: true,
        allowedActions: ["status", "restart"],
      },
    });
    const gameResults = evaluatePlanPolicies({}, game);
    expect(gameResults.some((r) => r.policyId === "game-server-bounds-disclosure")).toBe(true);
    expect(blockingPolicyFailures(gameResults)).toEqual([]);
  });

  it.each([
    "${U:-..}/${U:-.env}",
    "config:ro",
    "config,type=bind",
    "/etc/passwd",
    "/srv/apps/mc/server.properties",
    "../app.env",
    "config/../../.env",
    "config\\server.properties",
    ".",
    "./server.properties",
    ".env",
    "sub/.env",
    ".env.production",
    "app.env",
    "agent.env",
    "tls/cert.pem",
    "server.key",
    "keystore.p12",
    "bundle.pfx",
    "trust.jks",
    "secrets.yaml",
    "config/secrets.json",
    "secrets/db.toml",
    "config/secrets/foo.toml",
    "opscrew/plan.yaml",
    ".ssh/id_ed25519",
    "id_rsa",
    "keys/id_ed25519",
    "authorized_keys",
    ".netrc",
    ".git/config",
  ])("blocks unsafe writable config path %j even when bypassing schema validation", (badPath) => {
    const raw = rawPlanWithAgent({
      writableConfigs: [{ path: badPath, allowedKeys: ["motd"] }],
    });
    const results = evaluatePlanPolicies({}, raw);
    const rule = results.find((r) => r.policyId === "game-server-writable-config-paths-safe");
    expect(rule?.passed, badPath).toBe(false);
    expect(rule?.severity, badPath).toBe("critical");
    expect(blockingPolicyFailures(results).some((r) => r.policyId === rule?.policyId)).toBe(true);
  });

  it.each([
    "config-lgsm/x/common.cfg",
    "lgsm/config-lgsm/x/x.cfg",
    "secrets-common.cfg",
    ".tmux.conf",
    ".config/tmux/tmux.conf",
    ".config/pip/pip.conf",
    ".gnupg/gpg.conf",
  ])("blocks LinuxGSM's own config file %j as a writable config", (badPath) => {
    const raw = rawPlanWithAgent({
      writableConfigs: [{ path: badPath, allowedKeys: ["motd"] }],
    });
    const results = evaluatePlanPolicies({}, raw);
    const rule = results.find((r) => r.policyId === "game-server-writable-config-paths-safe");
    expect(rule?.passed, badPath).toBe(false);
    expect(rule?.severity, badPath).toBe("critical");
    expect(rule?.message, badPath).toContain(badPath);
    expect(blockingPolicyFailures(results).some((r) => r.policyId === rule?.policyId)).toBe(true);
  });

  it.each([
    "config-lgsm/x/common.cfg",
    "lgsm/config-lgsm/x/x.cfg",
    "secrets-common.cfg",
    ".tmux.conf",
  ])("blocks LinuxGSM's own file %j as the build marker", (badPath) => {
    const raw = rawPlanWithAgent({
      updateLimits: {
        requireBackupFirst: true,
        minIntervalSeconds: 300,
        minFreeDiskMb: 1024,
        buildMarkerPath: badPath,
      },
    });
    const results = evaluatePlanPolicies({}, raw);
    const rule = results.find((r) => r.policyId === "game-server-writable-config-paths-safe");
    expect(rule?.passed, badPath).toBe(false);
    expect(rule?.message, badPath).toContain("choose another marker file");
    expect(blockingPolicyFailures(results).some((r) => r.policyId === rule?.policyId)).toBe(true);
  });

  it("blocks unsafe or overlapping backupLimits.dir paths even when bypassing schema validation", () => {
    const traversal = rawPlanWithAgent({
      backupLimits: { dir: "../escape", maxCount: 5, minFreeDiskMb: 512 },
    });
    expect(
      evaluateGameServerPolicies(traversal).find(
        (r) => r.policyId === "game-server-writable-config-paths-safe",
      )?.passed,
    ).toBe(false);

    // backupLimits.dir overlapping worldDir (equal, ancestor, descendant)
    for (const dir of ["world", "world/backups"]) {
      const overlapWorld = rawPlanWithAgent({
        worldDir: "world",
        backupLimits: { dir, maxCount: 5, minFreeDiskMb: 512 },
      });
      const rule = evaluateGameServerPolicies(overlapWorld).find(
        (r) => r.policyId === "game-server-writable-config-paths-safe",
      );
      expect(rule?.passed, dir).toBe(false);
      expect(rule?.severity, dir).toBe("critical");
    }

    // backupLimits.dir overlapping writableConfigs path
    const overlapConfig = rawPlanWithAgent({
      writableConfigs: [{ path: "config/server.properties", allowedKeys: ["motd"] }],
      backupLimits: { dir: "config", maxCount: 5, minFreeDiskMb: 512 },
    });
    expect(
      evaluateGameServerPolicies(overlapConfig).find(
        (r) => r.policyId === "game-server-writable-config-paths-safe",
      )?.passed,
    ).toBe(false);
  });

  it.each([
    "PASSWORD",
    "PASS",
    "PW",
    "PWD",
    "SECRET",
    "TOKEN",
    "KEY",
    "AUTH",
    "CREDENTIAL",
    "PRIVATE",
    "SALT",
    "WEBHOOK",
    "DSN",
    "COOKIE",
    "SESSION",
    "CERT",
    "RCON_PASSWORD",
    "ADMIN_PASSWORD",
    "API_KEY",
    "serverpass",
    "joinpass",
    "adminpw",
    "rconPassword",
    "admin-pass",
    "auth_token",
    "private_key",
    "db_credentials",
  ])(
    "blocks secret-named writable config key %j even when bypassing schema validation",
    (badKey) => {
      const raw = rawPlanWithAgent({
        writableConfigs: [{ path: "server.properties", allowedKeys: ["motd", badKey] }],
      });
      const results = evaluatePlanPolicies({}, raw);
      const rule = results.find(
        (r) => r.policyId === "game-server-writable-config-keys-non-secret",
      );
      expect(rule?.passed, badKey).toBe(false);
      expect(rule?.severity, badKey).toBe("critical");
      expect(rule?.message, badKey).toContain(badKey);
      expect(blockingPolicyFailures(results).some((r) => r.policyId === rule?.policyId)).toBe(true);
    },
  );

  it("blocks game-update or world-backup without requireBackupFirst === true, backupLimits, or worldDir", () => {
    const missingFlag = rawPlanWithAgent({
      updateLimits: { requireBackupFirst: false, minIntervalSeconds: 300, minFreeDiskMb: 1024 },
    });
    const r1 = evaluateGameServerPolicies(missingFlag);
    expect(r1.find((r) => r.policyId === "game-server-update-requires-backup")?.passed).toBe(false);
    expect(blockingPolicyFailures(r1).length).toBeGreaterThan(0);

    const missingUpdateLimits = rawPlanWithAgent({ updateLimits: undefined });
    expect(
      evaluateGameServerPolicies(missingUpdateLimits).find(
        (r) => r.policyId === "game-server-update-requires-backup",
      )?.passed,
    ).toBe(false);

    const missingBackupLimits = rawPlanWithAgent({ backupLimits: undefined });
    expect(
      evaluateGameServerPolicies(missingBackupLimits).find(
        (r) => r.policyId === "game-server-update-requires-backup",
      )?.passed,
    ).toBe(false);

    const missingWorldDir = rawPlanWithAgent({ worldDir: undefined });
    expect(
      evaluateGameServerPolicies(missingWorldDir).find(
        (r) => r.policyId === "game-server-update-requires-backup",
      )?.passed,
    ).toBe(false);
  });

  it("blocks config-edit with empty writableConfigs, empty allowedKeys, or empty allowedActions", () => {
    const emptyConfigs = rawPlanWithAgent({
      allowedActions: ["status", "config-edit"],
      writableConfigs: [],
    });
    const r1 = evaluateGameServerPolicies(emptyConfigs);
    expect(r1.find((r) => r.policyId === "game-server-config-edit-bounds")?.passed).toBe(false);
    expect(blockingPolicyFailures(r1).length).toBeGreaterThan(0);

    const emptyKeys = rawPlanWithAgent({
      allowedActions: ["config-edit"],
      writableConfigs: [{ path: "server.properties", allowedKeys: [] }],
    });
    expect(
      evaluateGameServerPolicies(emptyKeys).find(
        (r) => r.policyId === "game-server-config-edit-bounds",
      )?.passed,
    ).toBe(false);

    const emptyActions = rawPlanWithAgent({ allowedActions: [] });
    const r3 = evaluateGameServerPolicies(emptyActions);
    expect(r3.find((r) => r.policyId === "game-server-allowed-actions-non-empty")?.passed).toBe(
      false,
    );
    expect(blockingPolicyFailures(r3).length).toBeGreaterThan(0);

    const unknownAction = rawPlanWithAgent({ allowedActions: ["status", "wipe-world"] });
    expect(
      evaluateGameServerPolicies(unknownAction).find(
        (r) => r.policyId === "game-server-allowed-actions-non-empty",
      )?.passed,
    ).toBe(false);
  });

  it("blocks raw gameServer.agent plans on unsupported targets via evaluatePlanPolicies", () => {
    const rawAws = rawPlanWithAgent(
      {},
      {
        target: {
          provider: "aws",
          mode: "aws-managed",
          region: "us-east-1",
          guardrails: {
            privateDatabase: true,
            encryptionAtRest: true,
            automatedBackups: true,
            s3BlockPublicAccess: true,
            leastPrivilegeIam: true,
            logRetention: true,
            noPrivateCa: true,
          },
          observability: { logsRetentionDays: 30, alarms: true },
          components: {
            compute: {
              service: "lightsail-containers",
              why: "Flat-rate container.",
              alternatives: [],
              monthlyCostUsd: 7,
              config: { power: "nano", scale: 1 },
            },
            network: {
              service: "vpc-public-strict-sg",
              why: "No NAT Gateway.",
              alternatives: [],
              monthlyCostUsd: 0,
              config: { natGateway: false },
            },
          },
        },
      },
    );
    const awsResults = evaluatePlanPolicies({}, rawAws);
    const awsRule = awsResults.find((r) => r.policyId === "game-server-supported-target");
    expect(awsRule?.passed).toBe(false);
    expect(awsRule?.severity).toBe("critical");

    const rawPortainer = rawPlanWithAgent(
      {},
      { target: { provider: "portainer", mode: "portainer-stack" } },
    );
    const portainerResults = evaluatePlanPolicies({}, rawPortainer);
    const portainerRule = portainerResults.find(
      (r) => r.policyId === "game-server-supported-target",
    );
    expect(portainerRule?.passed).toBe(false);
    expect(portainerRule?.severity).toBe("critical");
  });

  it("blocks rolling deploy, scaling, extra copies (N2), reserved dataDir (N3), and structured config extensions (S5)", () => {
    const rolling = rawPlanWithAgent({}, { deploy: { strategy: "rolling", drainSeconds: 30 } });
    expect(
      evaluateGameServerPolicies(rolling).find(
        (r) => r.policyId === "game-server-single-recreate-container",
      )?.passed,
    ).toBe(false);

    const scaled = rawPlanWithAgent(
      {},
      { scaling: { loadBalancer: { kind: "edge", policy: "round_robin" } } },
    );
    expect(
      evaluateGameServerPolicies(scaled).find(
        (r) => r.policyId === "game-server-single-recreate-container",
      )?.passed,
    ).toBe(false);

    for (const badDataDir of ["game-agent", "agent", "edge", "services", "game-backups"]) {
      const raw = rawPlanWithAgent({ dataDir: badDataDir });
      expect(
        evaluateGameServerPolicies(raw).find(
          (r) => r.policyId === "game-server-writable-config-paths-safe",
        )?.passed,
        badDataDir,
      ).toBe(false);
    }

    for (const badCfg of ["config.json", "settings.yaml", "world.toml"]) {
      const raw = rawPlanWithAgent({
        writableConfigs: [{ path: badCfg, allowedKeys: ["motd"] }],
      });
      expect(
        evaluateGameServerPolicies(raw).find(
          (r) => r.policyId === "game-server-writable-config-paths-safe",
        )?.passed,
        badCfg,
      ).toBe(false);
    }
  });
});

describe("evaluateGameServerPolicies with console: rcon (ADR 0043, 2026-12-11 amendment)", () => {
  const RCON = { port: 25575, passwordVar: "RCON_PASSWORD" };
  const GENERATED = { name: "RCON_PASSWORD", secret: true, source: "generated" as const };

  /** A valid plan whose agent sends console commands over RCON, with `app` and `agent` changes. */
  function rconPlan(
    app: Record<string, unknown> = {},
    agent: Record<string, unknown> = {},
  ): DeployPlan {
    const base = validDeployPlan();
    return {
      ...base,
      app: { ...base.app, env: [GENERATED], ...app },
      gameServer: {
        agent: {
          enabled: true,
          dataDir: "data",
          appDataPath: "/game-data",
          console: "rcon",
          rcon: RCON,
          allowedActions: ["status", "console-command"],
          ...agent,
        },
      },
    } as unknown as DeployPlan;
  }
  const rule = (plan: DeployPlan, policyId: string) =>
    evaluateGameServerPolicies(plan).find((result) => result.policyId === policyId);

  it("passes a private RCON port and a generated password, and adds nothing without rcon", () => {
    const plan = rconPlan({ publicPorts: [{ port: 25565, protocol: "tcp" }] });
    expect(DeployPlanSchema.safeParse(plan).success).toBe(true);
    const results = evaluateGameServerPolicies(plan);
    expect(blockingPolicyFailures(results)).toEqual([]);
    expect(rule(plan, "game-server-rcon-port-private")).toMatchObject({
      passed: true,
      severity: "critical",
    });
    expect(rule(plan, "game-server-rcon-password-generated")).toMatchObject({
      passed: true,
      severity: "critical",
    });
    expect(rule(plan, "game-server-rcon-password-generated")?.message).toContain(
      "at least 24 characters",
    );

    const attach = rawPlanWithAgent({});
    const ids = evaluateGameServerPolicies(attach).map((result) => result.policyId);
    expect(ids.filter((id) => id.startsWith("game-server-rcon"))).toEqual([]);
  });

  it("blocks an RCON port that is also a public TCP port, either side of the mapping", () => {
    for (const publicPort of [
      { port: 25575, protocol: "tcp" },
      { port: 25575, containerPort: 25565, protocol: "tcp" },
      { port: 35575, containerPort: 25575, protocol: "tcp" },
    ]) {
      const result = rule(rconPlan({ publicPorts: [publicPort] }), "game-server-rcon-port-private");
      expect(result?.passed, JSON.stringify(publicPort)).toBe(false);
      expect(result?.message).toContain("25575/tcp");
    }
    // Source games serve UDP on the port number RCON takes over TCP.
    const udp = rconPlan({ publicPorts: [{ port: 25575, protocol: "udp" }] });
    expect(rule(udp, "game-server-rcon-port-private")?.passed).toBe(true);
    for (const rcon of [
      undefined,
      { port: 0, passwordVar: "RCON_PASSWORD" },
      { passwordVar: "X" },
    ]) {
      const result = rule(rconPlan({}, { rcon }), "game-server-rcon-port-private");
      expect(result?.passed, JSON.stringify(rcon)).toBe(false);
      expect(result?.message).toContain("must be a TCP port from 1 to 65535");
    }
  });

  it("blocks a password variable that isn't a generated secret in app.env, whose value could be short", () => {
    for (const env of [
      [],
      [{ ...GENERATED, source: "user" }],
      [{ ...GENERATED, secret: false }],
      [{ name: "OTHER_PASSWORD", secret: true, source: "generated" }],
    ]) {
      const result = rule(rconPlan({ env }), "game-server-rcon-password-generated");
      expect(result?.passed, JSON.stringify(env)).toBe(false);
      expect(result?.message).toContain("RCON_PASSWORD");
      expect(result?.message).toContain("opscrew design");
    }
    for (const rcon of [undefined, { port: 25575 }]) {
      const result = rule(rconPlan({}, { rcon }), "game-server-rcon-password-generated");
      expect(result?.passed, JSON.stringify(rcon)).toBe(false);
    }
  });

  it("blocks through evaluatePlanPolicies too", () => {
    const plan = rconPlan({ env: [] });
    const blocking = blockingPolicyFailures(evaluatePlanPolicies({}, plan));
    expect(blocking.map((result) => result.policyId)).toContain(
      "game-server-rcon-password-generated",
    );
  });
});

describe("evaluateGameServerPolicies for native games on a shared server (feature 094, FR-9443)", () => {
  const SHARED_ID = "game-server-linuxgsm-shared-limits";
  const GRANTS_ID = "game-server-agent-grants-skip-ports";
  const PORTS = [
    { name: "game", protocol: "udp", default: 2456, set: [{ lgsm: "port" }] },
    { name: "query", protocol: "udp", default: 2457, set: "derived" },
    {
      name: "java",
      protocol: "tcp",
      default: 25565,
      set: [{ file: "server.properties", format: "properties", pointer: "/server-port" }],
    },
  ];

  /** A raw native game on the user's own server that another app's server is shared with. */
  function sharedGame(
    linuxgsm: Record<string, unknown>,
    agent?: Record<string, unknown>,
  ): DeployPlan {
    return {
      app: { name: "valheim", env: [] },
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        shares: { firstAppDir: "../first", firstApp: "first" },
      },
      deploy: { strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "vhserver", ...linuxgsm },
        ...(agent === undefined ? {} : { agent }),
      },
    } as never;
  }

  const result = (plan: DeployPlan, id: string) =>
    evaluateGameServerPolicies(plan).find((entry) => entry.policyId === id);

  it("takes a shared native game with memoryMb, diskGb and ports, under the renamed rule", () => {
    const results = evaluateGameServerPolicies(
      sharedGame({ memoryMb: 4096, diskGb: 8, ports: PORTS }),
    );
    const shared = results.find((entry) => entry.policyId === SHARED_ID);
    expect(shared?.passed).toBe(true);
    expect(shared?.severity).toBe("high");
    expect(results.map((entry) => entry.policyId)).not.toContain("game-server-linuxgsm-single-app");
  });

  it("refuses a shared native game without memoryMb, diskGb or ports, naming each missing field", () => {
    const none = result(sharedGame({}), SHARED_ID);
    expect(none?.passed).toBe(false);
    expect(none?.message).toContain("linuxgsm.memoryMb, linuxgsm.diskGb and linuxgsm.ports");
    const noDisk = result(sharedGame({ memoryMb: 4096, ports: PORTS }), SHARED_ID);
    expect(noDisk?.passed).toBe(false);
    expect(noDisk?.message).toContain("needs linuxgsm.diskGb");
    expect(noDisk?.message).not.toContain("linuxgsm.memoryMb");
    expect(noDisk?.message).not.toContain("linuxgsm.ports");
  });

  it("still takes a native game alone on its server without those fields", () => {
    const base = sharedGame({});
    const alone = {
      ...base,
      target: { provider: "hetzner", mode: "vps-compose", location: "nbg1", serverType: "cx23" },
    } as never;
    const shared = result(alone, SHARED_ID);
    expect(shared?.passed).toBe(true);
    expect(shared?.message).toBe("Bare-metal LinuxGSM targets a dedicated Linux server.");
  });

  it("refuses a writableConfigs grant on a key a ports target writes", () => {
    const agent = {
      enabled: true,
      console: "linuxgsm",
      allowedActions: ["status", "config-edit"],
      writableConfigs: [{ path: "server.properties", allowedKeys: ["motd", "server-port"] }],
    };
    const grants = result(
      sharedGame({ memoryMb: 4096, diskGb: 8, ports: PORTS }, agent),
      GRANTS_ID,
    );
    expect(grants?.passed).toBe(false);
    expect(grants?.severity).toBe("critical");
    expect(grants?.message).toContain("server-port");
    expect(grants?.message).toContain("java port");

    const apart = result(
      sharedGame(
        { memoryMb: 4096, diskGb: 8, ports: PORTS },
        { ...agent, writableConfigs: [{ path: "server.properties", allowedKeys: ["motd"] }] },
      ),
      GRANTS_ID,
    );
    expect(apart?.passed).toBe(true);
  });

  it("adds no grant rule to a game without ports, so existing plans' results are unchanged", () => {
    const plan = rawPlanWithAgent({});
    expect(evaluateGameServerPolicies(plan).map((entry) => entry.policyId)).not.toContain(
      GRANTS_ID,
    );
  });
});
