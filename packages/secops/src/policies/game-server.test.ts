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

  it("gives a plan without protocol, dialect or controls the same findings as before feature 091", () => {
    const ids = [
      "game-server-supported-target",
      "game-server-single-recreate-container",
      "game-server-allowed-actions-non-empty",
      "game-server-config-edit-bounds",
      "game-server-writable-config-paths-safe",
      "game-server-writable-config-keys-non-secret",
      "game-server-update-requires-backup",
      "game-server-rcon-port-private",
      "game-server-rcon-password-generated",
      "game-server-bounds-disclosure",
    ];
    const rconResults = (plan: DeployPlan) =>
      evaluateGameServerPolicies(plan).filter((r) => r.policyId.startsWith("game-server-rcon"));
    const passing = rconPlan({ publicPorts: [{ port: 25565, protocol: "tcp" }] });
    expect(evaluateGameServerPolicies(passing).map((r) => r.policyId)).toEqual(ids);
    expect(rconResults(passing)).toEqual([
      {
        policyId: "game-server-rcon-port-private",
        title: "Game-server RCON port stays off the public ports",
        severity: "critical",
        passed: true,
        message:
          "RCON's port 25575/tcp is reached only on the game-server agent's private network.",
        resource: "gameServer.agent",
      },
      {
        policyId: "game-server-rcon-password-generated",
        title: "Game-server RCON password is a generated secret",
        severity: "critical",
        passed: true,
        message:
          "RCON_PASSWORD is a generated secret in app.env: OpsCrew generates it with at least 24 characters, and the agent refuses a shorter one.",
        resource: "gameServer.agent",
      },
    ]);
    const failing = rconPlan({ env: [], publicPorts: [{ port: 25575, protocol: "tcp" }] });
    expect(evaluateGameServerPolicies(failing).map((r) => r.policyId)).toEqual(ids);
    expect(rconResults(failing).map((r) => r.message)).toEqual([
      "RCON's port 25575/tcp is also a public port in app.publicPorts (25575/tcp), which would let anyone on the internet try its password; remove it from app.publicPorts, or give RCON another port.",
      "RCON_PASSWORD must be a generated secret in app.env (source: generated, secret: true), so RCON's password is OpsCrew's, at least 24 characters, and nobody else's; run `opscrew design`, which adds it that way.",
    ]);
    const noPort = rconPlan({}, { rcon: { passwordVar: "RCON_PASSWORD" } });
    expect(rconResults(noPort)[0]?.message).toBe(
      "gameServer.agent.rcon.port must be a TCP port from 1 to 65535 with console: rcon.",
    );
  });
});

describe("evaluateGameServerPolicies with RCON protocols, dialects and controls (feature 091, spec FR-9170)", () => {
  const GENERATED = { name: "RCON_PASSWORD", secret: true, source: "generated" as const };
  const BERCON = {
    port: 19999,
    passwordVar: "RCON_PASSWORD",
    protocol: "bercon",
    dialect: "arma-reforger",
  };
  const MODERATION = [
    { id: "players.list", version: 1, handler: "players.list" },
    { id: "players.kick", version: 1, handler: "players.kick" },
    { id: "bans.list", version: 1, handler: "bans.list" },
  ];

  /** A Docker plan with `app` and `agent` changes; the agent reaches the game over BERCon. */
  function dockerPlan(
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
          console: "attach",
          rcon: BERCON,
          allowedActions: ["status"],
          controls: MODERATION,
          ...agent,
        },
      },
    } as unknown as DeployPlan;
  }

  /** A native LinuxGSM Arma Reforger plan whose agent reaches the game over BERCon on loopback. */
  function nativePlan(
    app: Record<string, unknown> = {},
    agent: Record<string, unknown> = {},
    serverScript = "armarserver",
  ): DeployPlan {
    const plan = dockerPlan(app, { console: "linuxgsm", ...agent });
    return {
      ...plan,
      gameServer: { ...plan.gameServer, runtime: "linuxgsm", linuxgsm: { serverScript } },
    } as unknown as DeployPlan;
  }

  /** A native game whose console commands go over its own RCON (#600). */
  function nativeRcon(
    serverScript: string,
    port: number,
    protocol: string | undefined = "source",
    more: Record<string, unknown> = {},
    app: Record<string, unknown> = {},
  ): DeployPlan {
    const agent = {
      console: "rcon",
      rcon: { port, passwordVar: "RCON_PASSWORD", protocol, ...more },
      allowedActions: ["status", "console-command", "world-backup"],
      worldDir: "world",
      backupLimits: { dir: "copies", maxCount: 3, minFreeDiskMb: 1024 },
      controls: undefined,
    };
    return nativePlan(app, agent, serverScript);
  }

  const rule = (plan: DeployPlan, policyId: string) =>
    evaluateGameServerPolicies(plan).find((result) => result.policyId === policyId);

  const CONTROL_RULES = [
    "game-server-control-actions-granted",
    "game-server-control-handlers-built-in",
    "game-server-control-params-non-secret",
    "game-server-control-string-params-bounded",
    "game-server-control-dialect-supported",
  ];

  it("passes every row of the selection table, with one passing block per rule", () => {
    const rows: Array<[string, DeployPlan]> = [
      [
        "docker, console: rcon, bercon without a dialect",
        dockerPlan(
          {},
          {
            console: "rcon",
            rcon: { port: 19999, passwordVar: "RCON_PASSWORD", protocol: "bercon" },
            allowedActions: ["status", "console-command"],
            controls: undefined,
          },
        ),
      ],
      [
        "docker, console: rcon, bercon with arma-reforger",
        dockerPlan({}, { console: "rcon", allowedActions: ["status", "console-command"] }),
      ],
      ["docker, console: attach, controls only", dockerPlan()],
      ["native arma-reforger, controls only", nativePlan()],
      ["native Counter-Strike: Source, console: rcon (#600)", nativeRcon("cssserver", 27015)],
      ["native DayZ, console: rcon over BattlEye (#600)", nativeRcon("dayzserver", 2305, "bercon")],
    ];
    for (const [name, plan] of rows) {
      const results = evaluateGameServerPolicies(plan);
      expect(blockingPolicyFailures(results), name).toEqual([]);
      expect(rule(plan, "game-server-rcon-combination")?.passed, name).toBe(true);
      expect(rule(plan, "game-server-rcon-port-private")?.passed, name).toBe(true);
      expect(rule(plan, "game-server-rcon-password-generated")?.passed, name).toBe(true);
    }
    const withControls = evaluateGameServerPolicies(dockerPlan());
    for (const policyId of CONTROL_RULES) {
      expect(
        withControls.filter((result) => result.policyId === policyId),
        policyId,
      ).toMatchObject([{ passed: true, severity: "critical" }]);
    }
    expect(rule(nativePlan(), "game-server-rcon-port-private")?.message).toContain("19999/udp");
    expect(rule(nativePlan(), "game-server-rcon-port-private")?.message).toContain("loopback");
  });

  it("takes rcon.commands only as true, with console: linuxgsm in Docker, and keeps RCON private there (#666)", () => {
    const rcon = { port: 25575, passwordVar: "RCON_PASSWORD", commands: true };
    const agent = {
      console: "linuxgsm",
      rcon,
      allowedActions: ["status", "console-command"],
      controls: undefined,
    };
    const passing = dockerPlan({}, agent);
    expect(blockingPolicyFailures(evaluateGameServerPolicies(passing))).toEqual([]);
    expect(rule(passing, "game-server-rcon-combination")?.passed).toBe(true);
    expect(rule(passing, "game-server-rcon-port-private")?.message).toBe(
      "RCON's port 25575/tcp is reached only on the game-server agent's private network.",
    );
    const publicPorts = [{ port: 25575, protocol: "tcp" }];
    expect(rule(dockerPlan({ publicPorts }, agent), "game-server-rcon-port-private")?.passed).toBe(
      false,
    );
    expect(
      rule(dockerPlan({ env: [] }, agent), "game-server-rcon-password-generated")?.passed,
    ).toBe(false);
    // Rust's and 7 Days to Die's protocols, for console commands alone, and private as well.
    for (const protocol of ["webrcon", "telnet"]) {
      const own = { ...agent, rcon: { ...rcon, protocol } };
      expect(blockingPolicyFailures(evaluateGameServerPolicies(dockerPlan({}, own)))).toEqual([]);
      expect(rule(dockerPlan({ publicPorts }, own), "game-server-rcon-port-private")?.passed).toBe(
        false,
      );
      const { commands: _commands, ...without } = own.rcon;
      expect(
        rule(dockerPlan({}, { ...own, rcon: without }), "game-server-rcon-combination")?.passed,
      ).toBe(false);
    }
    expect(
      rule(
        dockerPlan({}, { ...agent, rcon: { ...rcon, protocol: "quake" } }),
        "game-server-rcon-combination",
      )?.message,
    ).toContain("source, bercon, webrcon, telnet, fivem");
    // FiveM's console answers on the port players use: the one exception in Docker.
    const fivem = { ...agent, rcon: { ...rcon, port: 30120, protocol: "fivem" } };
    const players = [
      { port: 30120, protocol: "udp" },
      { port: 30120, protocol: "tcp" },
    ];
    const open = dockerPlan({ publicPorts: players }, fivem);
    expect(blockingPolicyFailures(evaluateGameServerPolicies(open))).toEqual([]);
    expect(rule(open, "game-server-rcon-port-private")?.message).toContain(
      "RCON answers on the game's own public port 30120/udp, which players reach from the internet",
    );
    expect(rule(dockerPlan({}, fivem), "game-server-rcon-port-private")?.message).toContain(
      "reached only on the game-server agent's private network",
    );
    // Only for that protocol, and only for its console commands.
    for (const other of [
      { ...fivem, rcon: { ...fivem.rcon, protocol: "bercon" } },
      { ...fivem, console: "rcon" },
      { ...fivem, rcon: { ...fivem.rcon, commands: undefined } },
    ]) {
      const plan = dockerPlan({ publicPorts: players }, other);
      expect(rule(plan, "game-server-rcon-port-private")?.passed).toBe(false);
    }
    expect(
      rule(
        dockerPlan({ publicPorts: players, env: [] }, fivem),
        "game-server-rcon-password-generated",
      )?.passed,
    ).toBe(false);
    const dialect = { ...BERCON, commands: true };
    expect(
      rule(dockerPlan({}, { rcon: dialect, console: "linuxgsm" }), "game-server-rcon-combination")
        ?.passed,
    ).toBe(true);
    for (const plan of [
      dockerPlan({}, { ...agent, console: "rcon" }),
      dockerPlan({}, { ...agent, console: "attach" }),
      dockerPlan({}, { ...agent, rcon: { ...rcon, commands: false } }),
      nativePlan({}, { rcon: dialect }),
    ]) {
      const result = rule(plan, "game-server-rcon-combination");
      expect(result).toMatchObject({ passed: false, severity: "critical" });
      expect(result?.message).toContain("gameServer.agent.rcon.commands takes only true");
    }
  });

  it("takes rcon.zeroId only as true, with source and no dialect, in Docker (#505)", () => {
    const rcon = { port: 25575, passwordVar: "RCON_PASSWORD", zeroId: true };
    const agent = { console: "rcon", rcon, allowedActions: ["status", "console-command"] };
    const own = { ...agent, controls: undefined };
    for (const fits of [
      own,
      { ...own, rcon: { ...rcon, protocol: "source" } },
      { ...own, console: "linuxgsm", rcon: { ...rcon, commands: true } },
    ]) {
      const plan = dockerPlan({}, fits);
      expect(blockingPolicyFailures(evaluateGameServerPolicies(plan))).toEqual([]);
      expect(rule(plan, "game-server-rcon-combination")?.passed).toBe(true);
    }
    for (const plan of [
      dockerPlan({}, { ...own, rcon: { ...rcon, zeroId: false } }),
      dockerPlan({}, { ...own, rcon: { ...rcon, protocol: "bercon" } }),
      dockerPlan({}, { ...own, rcon: { ...rcon, protocol: "source", dialect: "ark" } }),
      nativePlan({}, { ...own, rcon }, "pwserver"),
    ]) {
      const result = rule(plan, "game-server-rcon-combination");
      expect(result).toMatchObject({ passed: false, severity: "critical" });
      expect(result?.message).toContain("gameServer.agent.rcon.zeroId takes only true");
    }
  });

  it("blocks a protocol, dialect and runtime combination outside FR-9101 and FR-9102", () => {
    const cases: Array<[DeployPlan, string]> = [
      [
        dockerPlan({}, { rcon: { ...BERCON, dialect: undefined }, controls: undefined }),
        "set gameServer.agent.rcon.dialect",
      ],
      [dockerPlan({}, { rcon: { ...BERCON, protocol: "source" } }), "set protocol: bercon"],
      [dockerPlan({}, { rcon: { ...BERCON, protocol: undefined } }), "set protocol: bercon"],
      [dockerPlan({}, { rcon: { ...BERCON, protocol: "telnet" } }), "source, bercon"],
      [dockerPlan({}, { rcon: { ...BERCON, dialect: "minecraft" } }), "arma-reforger"],
      [
        nativePlan({}, { rcon: { ...BERCON, dialect: undefined }, controls: undefined }),
        "set gameServer.agent.rcon.dialect",
      ],
      [
        nativePlan({}, { rcon: { ...BERCON, dialect: undefined, protocol: undefined } }),
        "set gameServer.agent.rcon.dialect",
      ],
      [nativePlan({}, {}, "rustserver"), "linuxgsm.serverScript: armarserver"],
    ];
    for (const [plan, expected] of cases) {
      const result = rule(plan, "game-server-rcon-combination");
      expect(result, expected).toMatchObject({ passed: false, severity: "critical" });
      expect(result?.message).toContain("gameServer.agent.rcon");
      expect(result?.message).toContain(expected);
    }
  });

  it("lets only the games listed by name answer on the port players use (#601)", () => {
    const at = (port: number, protocol: "tcp" | "udp") => ({ publicPorts: [{ port, protocol }] });
    const [port, password] = [
      "game-server-rcon-port-private",
      "game-server-rcon-password-generated",
    ];
    const cs = nativeRcon("csserver", 27015, "goldsrc", {}, at(27015, "udp"));
    expect(blockingPolicyFailures(evaluateGameServerPolicies(cs))).toEqual([]);
    expect(rule(cs, port)?.message).toContain(
      "RCON answers on the game's own public port 27015/udp, which players reach from the internet",
    );
    expect(rule(cs, port)?.message).toContain("32 random characters");
    expect(rule(cs, "game-server-linuxgsm-console")?.message).toContain(
      "answers on the game's public port",
    );
    // CoD4x takes the same password on the public UDP port too (#637); its TCP port stays private.
    const cod4 = nativeRcon("cod4server", 28960, "source", {}, at(28960, "udp"));
    expect(blockingPolicyFailures(evaluateGameServerPolicies(cod4))).toEqual([]);
    expect(rule(cod4, port)?.message).toContain(
      "takes the same password on its own public port 28960/udp, which players reach from the internet",
    );
    expect(rule(cod4, "game-server-linuxgsm-console")?.message).toContain(
      "answers on the game's public port",
    );
    const css = nativeRcon("cssserver", 27015, "source", {}, at(27015, "udp"));
    expect(rule(css, port)?.message).not.toContain("internet");
    // Every other game keeps the rule, whatever protocol the plan names.
    for (const plan of [
      nativeRcon("rustserver", 28016, "webrcon", {}, at(28016, "tcp")),
      nativeRcon("sdtdserver", 8081, "telnet", {}, at(8081, "tcp")),
      nativeRcon("cssserver", 27015, "goldsrc", {}, at(27015, "tcp")),
      nativeRcon("cod4server", 28960, "source", {}, at(28960, "tcp")),
      nativeRcon("armarserver", 19999, "bercon", {}, at(19999, "udp")),
      dockerPlan(at(19999, "udp"), {}),
    ]) {
      expect(rule(plan, port)?.passed).toBe(false);
    }
    const docker = dockerPlan({}, { console: "rcon", rcon: { ...BERCON, protocol: "goldsrc" } });
    expect(rule(docker, "game-server-rcon-combination")?.passed).toBe(false);

    const sf = (env: object) =>
      nativeRcon("sfserver", 7777, "satisfactory", {}, { ...at(7777, "tcp"), env: [env] });
    const token = sf({ name: "RCON_PASSWORD", secret: true, source: "user", optional: true });
    expect(blockingPolicyFailures(evaluateGameServerPolicies(token))).toEqual([]);
    expect(rule(token, port)?.message).toContain("Only the game's own token protects it");
    expect(rule(sf(GENERATED), password)).toMatchObject({ passed: false });
    expect(rule(sf(GENERATED), password)?.message).toContain("source: user, secret: true");
  });

  it("holds a native game's console: rcon to its own entry (#600)", () => {
    for (const [plan, policy, message] of [
      [
        nativeRcon("cssserver", 27015, "bercon"),
        "game-server-rcon-combination",
        "cssserver speaks source; set protocol: source",
      ],
      [
        nativeRcon("dayzserver", 2305, "source"),
        "game-server-rcon-combination",
        "dayzserver speaks bercon; set protocol: bercon",
      ],
      [
        nativeRcon("cssserver", 27015, "source", { dialect: "arma-reforger" }),
        "game-server-rcon-combination",
        "dialect arma-reforger isn't cssserver's; remove it",
      ],
      [
        nativeRcon("qlserver", 28960),
        "game-server-linuxgsm-console",
        'can\'t be "rcon" for "qlserver" on bare metal',
      ],
      [
        nativeRcon(
          "cssserver",
          27015,
          "source",
          {},
          {
            publicPorts: [{ port: 27015, protocol: "tcp" }],
          },
        ),
        "game-server-rcon-port-private",
        "remove it from app.publicPorts",
      ],
    ] as const) {
      expect(rule(plan, policy)?.passed, message).toBe(false);
      expect(rule(plan, policy)?.message).toContain(message);
    }
    // Players' own UDP port has the same number.
    const played = nativeRcon(
      "cssserver",
      27015,
      "source",
      {},
      {
        publicPorts: [{ port: 27015, protocol: "udp" }],
      },
    );
    expect(rule(played, "game-server-rcon-port-private")).toMatchObject({
      passed: true,
      message: expect.stringContaining("closed in the server's firewall"),
    });
    expect(rule(played, "game-server-linuxgsm-console")?.message).toContain("cssserver's own RCON");
  });

  it("matches the public-port check to the RCON port's transport: UDP for bercon, TCP for source", () => {
    for (const plan of [
      dockerPlan({ publicPorts: [{ port: 19999, protocol: "udp" }] }),
      dockerPlan({ publicPorts: [{ port: 2001, containerPort: 19999, protocol: "udp" }] }),
      nativePlan({ publicPorts: [{ port: 19999, protocol: "udp" }] }),
    ]) {
      const result = rule(plan, "game-server-rcon-port-private");
      expect(result?.passed).toBe(false);
      expect(result?.message).toContain("19999/udp");
      expect(result?.message).toContain("remove it from app.publicPorts");
    }
    const tcp = dockerPlan({ publicPorts: [{ port: 19999, protocol: "tcp" }] });
    expect(rule(tcp, "game-server-rcon-port-private")?.passed).toBe(true);
    const source = dockerPlan(
      { publicPorts: [{ port: 19999, protocol: "udp" }] },
      {
        console: "rcon",
        rcon: { port: 19999, passwordVar: "RCON_PASSWORD", protocol: "source" },
        allowedActions: ["status", "console-command"],
        controls: undefined,
      },
    );
    expect(rule(source, "game-server-rcon-port-private")?.passed).toBe(true);
    const noPort = rule(
      dockerPlan({}, { rcon: { ...BERCON, port: undefined } }),
      "game-server-rcon-port-private",
    );
    expect(noPort?.passed).toBe(false);
    expect(noPort?.message).toContain("must be a UDP port from 1 to 65535");
  });

  it("checks the generated secret for every plan with rcon, native included", () => {
    for (const plan of [dockerPlan({ env: [] }), nativePlan({ env: [] })]) {
      const result = rule(plan, "game-server-rcon-password-generated");
      expect(result?.passed).toBe(false);
      expect(result?.message).toContain("RCON_PASSWORD must be a generated secret in app.env");
      expect(result?.message).toContain("opscrew design");
    }
  });

  it("blocks a control whose action handler isn't in allowedActions", () => {
    const result = rule(
      dockerPlan({}, { controls: [{ id: "gamesrv.restart-now", version: 1, handler: "restart" }] }),
      "game-server-control-actions-granted",
    );
    expect(result?.passed).toBe(false);
    expect(result?.message).toContain("gameServer.agent.controls[0] (gamesrv.restart-now)");
    expect(result?.message).toContain("add restart to gameServer.agent.allowedActions");
  });

  it("blocks console-command, config-edit or an unknown name as a handler", () => {
    for (const handler of ["console-command", "config-edit", "shell.exec"]) {
      const result = rule(
        dockerPlan(
          {},
          {
            allowedActions: ["status", "console-command", "config-edit"],
            controls: [{ id: "gamesrv.anything", version: 1, handler }],
          },
        ),
        "game-server-control-handlers-built-in",
      );
      expect(result?.passed, handler).toBe(false);
      expect(result?.message).toContain(`gameServer.agent.controls[0].handler (${handler})`);
      expect(result?.message).toContain("pick a built-in handler");
    }
  });

  it("blocks a secret-shaped parameter name", () => {
    const result = rule(
      dockerPlan(
        {},
        {
          controls: [
            {
              id: "test.ping",
              version: 1,
              handler: "test.ping",
              params: { apiToken: { type: "boolean" }, bypass: { type: "boolean" } },
            },
          ],
        },
      ),
      "game-server-control-params-non-secret",
    );
    expect(result?.passed).toBe(false);
    expect(result?.message).toContain("gameServer.agent.controls[0].params.apiToken");
    expect(result?.message).toContain("gameServer.agent.controls[0].params.bypass");
    expect(result?.message).toContain("rename");
  });

  it("blocks a string parameter without an anchored pattern or a maxLength, or over 128", () => {
    for (const param of [
      { type: "string", maxLength: 32 },
      { type: "string", pattern: "[a-z]+", maxLength: 32 },
      { type: "string", pattern: "^[a-z]+", maxLength: 32 },
      { type: "string", pattern: "^[a-z]+$" },
      { type: "string", pattern: "^[a-z]+$", maxLength: 200 },
    ]) {
      const plan = dockerPlan(
        {},
        {
          controls: [
            { id: "test.ping", version: 1, handler: "test.ping", params: { name: param } },
          ],
        },
      );
      const result = rule(plan, "game-server-control-string-params-bounded");
      expect(result?.passed, JSON.stringify(param)).toBe(false);
      expect(result?.message).toContain("gameServer.agent.controls[0].params.name");
    }
  });

  it("blocks a moderation handler without a dialect that supports it", () => {
    const plan = dockerPlan(
      {},
      {
        console: "rcon",
        rcon: { port: 25575, passwordVar: "RCON_PASSWORD" },
        allowedActions: ["status", "console-command"],
        controls: [{ id: "players.kick", version: 1, handler: "players.kick" }],
      },
    );
    const result = rule(plan, "game-server-control-dialect-supported");
    expect(result?.passed).toBe(false);
    expect(result?.message).toContain("gameServer.agent.controls[0] (players.kick)");
    expect(result?.message).toContain("rcon.dialect");
  });

  it("checks Wave 6 dialects (minecraft-java, id's games, cod4x, rust) across Docker, native scripts, and public-port rules (T9119-T9121)", () => {
    // Minecraft Java works in Docker and natively for both mcserver and pmcserver.
    const mcRcon = {
      port: 25575,
      passwordVar: "RCON_PASSWORD",
      protocol: "source",
      dialect: "minecraft-java",
    };
    const mcDocker = dockerPlan(
      {},
      {
        console: "rcon",
        rcon: mcRcon,
        allowedActions: ["status", "console-command"],
        controls: [
          { id: "players.list", version: 1, handler: "players.list" },
          { id: "players.kick", version: 1, handler: "players.kick" },
          { id: "bans.list", version: 1, handler: "bans.list" },
          { id: "bans.remove", version: 1, handler: "bans.remove" },
        ],
      },
    );
    expect(blockingPolicyFailures(evaluateGameServerPolicies(mcDocker))).toEqual([]);
    for (const script of ["mcserver", "pmcserver"]) {
      const mcNative = nativePlan(
        {},
        {
          console: "linuxgsm",
          rcon: mcRcon,
          controls: [{ id: "players.list", version: 1, handler: "players.list" }],
        },
        script,
      );
      expect(blockingPolicyFailures(evaluateGameServerPolicies(mcNative)), script).toEqual([]);
    }
    // Minecraft Java omits temporary players.ban.
    const mcTempBan = dockerPlan(
      {},
      {
        console: "rcon",
        rcon: mcRcon,
        allowedActions: ["status", "console-command"],
        controls: [{ id: "players.ban", version: 1, handler: "players.ban" }],
      },
    );
    expect(rule(mcTempBan, "game-server-control-dialect-supported")?.passed).toBe(false);

    // Native-only dialect (quake3) is refused in Docker and allowed on q3server's public UDP port.
    const q3Docker = dockerPlan(
      {},
      {
        console: "attach",
        rcon: { port: 27960, passwordVar: "RCON_PASSWORD", protocol: "quake", dialect: "quake3" },
        controls: [{ id: "players.list", version: 1, handler: "players.list" }],
      },
    );
    expect(rule(q3Docker, "game-server-rcon-combination")?.passed).toBe(false);
    const q3Native = nativePlan(
      { publicPorts: [{ port: 27960, protocol: "udp" }] },
      {
        console: "linuxgsm",
        rcon: { port: 27960, passwordVar: "RCON_PASSWORD", protocol: "quake", dialect: "quake3" },
        controls: [
          { id: "players.list", version: 1, handler: "players.list" },
          { id: "players.kick", version: 1, handler: "players.kick" },
        ],
      },
      "q3server",
    );
    expect(blockingPolicyFailures(evaluateGameServerPolicies(q3Native))).toEqual([]);

    // Enemy Territory works on both etlserver and wetserver for players.list, refuses players.kick.
    for (const script of ["etlserver", "wetserver"]) {
      const etOk = nativePlan(
        { publicPorts: [{ port: 27960, protocol: "udp" }] },
        {
          console: "linuxgsm",
          rcon: {
            port: 27960,
            passwordVar: "RCON_PASSWORD",
            protocol: "quake",
            dialect: "enemy-territory",
          },
          controls: [{ id: "players.list", version: 1, handler: "players.list" }],
        },
        script,
      );
      expect(blockingPolicyFailures(evaluateGameServerPolicies(etOk)), script).toEqual([]);
    }
    const etKick = nativePlan(
      { publicPorts: [{ port: 27960, protocol: "udp" }] },
      {
        console: "linuxgsm",
        rcon: {
          port: 27960,
          passwordVar: "RCON_PASSWORD",
          protocol: "quake",
          dialect: "enemy-territory",
        },
        controls: [{ id: "players.kick", version: 1, handler: "players.kick" }],
      },
      "etlserver",
    );
    expect(rule(etKick, "game-server-control-dialect-supported")?.passed).toBe(false);

    // Rust supports players.list alone natively over webrcon TCP (private port).
    const rustNative = nativePlan(
      {},
      {
        console: "linuxgsm",
        rcon: { port: 28016, passwordVar: "RCON_PASSWORD", protocol: "webrcon", dialect: "rust" },
        controls: [{ id: "players.list", version: 1, handler: "players.list" }],
      },
      "rustserver",
    );
    expect(blockingPolicyFailures(evaluateGameServerPolicies(rustNative))).toEqual([]);
  });

  it("blocks writableConfigs grants on any setting OpsCrew writes for RCON, including parent pointers, case and ./ (T9119)", () => {
    const armaGrant = (path: string, pointer: string, access: "read" | "read-write" = "read") =>
      nativePlan(
        {},
        {
          allowedActions: ["status", "config-edit"],
          writableConfigs: [
            {
              path,
              format: "json",
              fields: [{ pointer, type: "string", maxLength: 64, access }],
            },
          ],
        },
        "armarserver",
      );

    for (const [path, pointer, access] of [
      ["armarserver_config.json", "/rcon/address", "read"],
      ["armarserver_config.json", "/rcon/port", "read-write"],
      ["armarserver_config.json", "/rcon/permission", "read"],
      ["armarserver_config.json", "/rcon/password", "read"],
      ["armarserver_config.json", "/rcon", "read"],
      ["ArmarServer_Config.json", "/rcon/port", "read"],
      ["./armarserver_config.json", "/rcon/port", "read"],
      ["./ArmarServer_Config.json", "/rcon", "read-write"],
    ] as const) {
      const result = rule(armaGrant(path, pointer, access), "game-server-agent-grants-skip-rcon");
      expect(result, `${path} ${pointer} ${access}`).toMatchObject({
        passed: false,
        severity: "critical",
      });
      expect(result?.message).toContain("a setting of the game's RCON");
    }

    // Non-RCON settings in armarserver_config.json pass.
    expect(
      rule(
        armaGrant("armarserver_config.json", "/game/name", "read-write"),
        "game-server-agent-grants-skip-rcon",
      )?.passed,
    ).toBe(true);
    expect(
      rule(
        armaGrant("armarserver_config.json", "/a2s/port", "read"),
        "game-server-agent-grants-skip-rcon",
      )?.passed,
    ).toBe(true);

    // LINUXGSM_RCON_GAMES dialect (minecraft-java with console: linuxgsm) blocks its RCON settings too.
    const mcGrant = nativePlan(
      {},
      {
        console: "linuxgsm",
        rcon: {
          port: 25575,
          passwordVar: "RCON_PASSWORD",
          protocol: "source",
          dialect: "minecraft-java",
        },
        allowedActions: ["status", "config-edit"],
        writableConfigs: [{ path: "./Server.Properties", allowedKeys: ["enable-rcon"] }],
      },
      "mcserver",
    );
    expect(rule(mcGrant, "game-server-agent-grants-skip-rcon")).toMatchObject({
      passed: false,
      severity: "critical",
    });
  });

  it("adds no new rule to a plan without rcon or controls", () => {
    const ids = evaluateGameServerPolicies(rawPlanWithAgent({})).map((r) => r.policyId);
    expect(ids.filter((id) => id.startsWith("game-server-rcon"))).toEqual([]);
    expect(ids.filter((id) => id.startsWith("game-server-control"))).toEqual([]);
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

describe("evaluateGameServerPolicies with typed grants (feature 089, spec FR-8941)", () => {
  it("gives a plan with only legacy entries the same findings as before typed grants", () => {
    const passing = rawPlanWithAgent({});
    const failing = rawPlanWithAgent({
      writableConfigs: [
        { path: "server.properties", allowedKeys: ["motd", "rcon.password"] },
        { path: "lgsm/config-lgsm/common.cfg", allowedKeys: ["maxplayers"] },
        { path: "config.json", allowedKeys: [] },
        { allowedKeys: ["motd"] },
      ],
    });
    const noConfigs = rawPlanWithAgent({ writableConfigs: [] });
    expect({
      passing: evaluateGameServerPolicies(passing),
      failing: evaluateGameServerPolicies(failing),
      noConfigs: evaluateGameServerPolicies(noConfigs),
    }).toMatchSnapshot();
  });

  /** Arma Reforger's config, as plan.md D5 grants it. */
  const ARMA = {
    path: "serverfiles/armarserver_config.json",
    format: "json",
    fields: [
      { pointer: "/game/name", type: "string", maxLength: 64 },
      { pointer: "/game/maxPlayers", type: "integer", min: 1, max: 128 },
      { pointer: "/game/visible", type: "boolean" },
      { pointer: "/bindPort", type: "integer", min: 1, max: 65535, access: "read" },
    ],
  };
  const ARK = {
    path: "ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini",
    format: "ini",
    requireStopped: true,
    fields: [
      { pointer: "/ServerSettings/DifficultyOffset", type: "number", min: 0, max: 1 },
      {
        pointer: "/ServerSettings/ServerPort",
        type: "integer",
        min: 1,
        max: 65535,
        access: "read",
      },
    ],
  };
  const LEGACY = { path: "server.properties", allowedKeys: ["motd"] };

  const typedRule = (
    entries: unknown[],
    policyId: string,
  ): ReturnType<typeof evaluateGameServerPolicies>[number] | undefined =>
    evaluateGameServerPolicies(rawPlanWithAgent({ writableConfigs: entries })).find(
      (r) => r.policyId === policyId,
    );

  it("passes a plan with typed and legacy entries, counting typed entries as named files", () => {
    const plan = validDeployPlan({
      agent: {
        enabled: true,
        worldDir: "world",
        allowedActions: [...GAME_SERVER_ACTIONS],
        writableConfigs: [LEGACY, ARMA, ARK],
        updateLimits: { requireBackupFirst: true, minIntervalSeconds: 300, minFreeDiskMb: 1024 },
        backupLimits: { dir: "backups/worlds", maxCount: 10, minFreeDiskMb: 1024 },
      },
    });
    const results = evaluateGameServerPolicies(plan);
    expect(results.filter((r) => !r.passed)).toEqual([]);
    expect(results.find((r) => r.policyId === "game-server-config-edit-bounds")?.message).toMatch(
      /3 explicit config file/,
    );
    expect(results.map((r) => r.policyId)).toEqual(
      expect.arrayContaining([
        "game-server-typed-config-entries",
        "game-server-typed-config-fields-valid",
        "game-server-typed-config-fields-non-secret",
        "game-server-typed-config-fields-read-only",
      ]),
    );

    const typedOnly = validDeployPlan({
      agent: { enabled: true, allowedActions: ["status", "config-edit"], writableConfigs: [ARMA] },
    });
    expect(blockingPolicyFailures(evaluatePlanPolicies({}, typedOnly))).toEqual([]);
  });

  it("checks a typed entry's path against its format, and keeps the lgsm and secrets-* refusals", () => {
    const paths = (entry: Record<string, unknown>) =>
      typedRule([entry], "game-server-writable-config-paths-safe");
    expect(paths(ARMA)?.passed).toBe(true);
    expect(paths({ ...ARMA, format: "ini" })?.passed).toBe(false);
    expect(paths({ ...ARK, path: "lgsm/config-lgsm/armarserver/common.ini" })?.message).toMatch(
      /lgsm/,
    );
    expect(paths({ ...ARK, path: "serverfiles/secrets-common.ini" })?.passed).toBe(false);
    expect(paths({ ...ARMA, format: "yaml" })?.passed).toBe(false);
  });

  it("blocks config-edit when a typed entry lists no fields", () => {
    const rule = typedRule([{ ...ARMA, fields: [] }], "game-server-config-edit-bounds");
    expect(rule?.passed).toBe(false);
    expect(rule?.message).toMatch(/allowedKeys list, or typed fields/);
  });

  it("blocks a secret-shaped name anywhere in a pointer, read or write, saying to drop the field", () => {
    const rule = typedRule(
      [
        {
          ...ARMA,
          fields: [
            ...ARMA.fields,
            { pointer: "/game/passwordAdmin", type: "string", maxLength: 64, access: "read" },
            { pointer: "/a/secrets/b", type: "integer", min: 1, max: 8 },
          ],
        },
      ],
      "game-server-typed-config-fields-non-secret",
    );
    expect(rule?.passed).toBe(false);
    expect(rule?.severity).toBe("critical");
    expect(rule?.message).toContain('"serverfiles/armarserver_config.json" /game/passwordAdmin');
    expect(rule?.message).toContain('"serverfiles/armarserver_config.json" /a/secrets/b');
    expect(rule?.message).toMatch(/drop/);
    expect(rule?.message).not.toContain("/game/name");
  });

  it.each([
    ["json", "/rcon~1password", ARMA],
    ["json", "/a~0secret", ARMA],
    ["ini", "/AdminPassword/MaxPlayers", ARK],
    ["ini", "/ServerSettings/SERVERADMINPASSWORD", ARK],
  ])("blocks the %s pointer %s as secret-shaped", (_format, pointer, entry) => {
    const rule = typedRule(
      [{ ...entry, fields: [{ pointer, type: "integer", min: 1, max: 8, access: "read" }] }],
      "game-server-typed-config-fields-non-secret",
    );
    expect(rule?.passed).toBe(false);
    expect(rule?.message).toContain(`"${entry.path}" ${pointer}`);
  });

  it("blocks two typed entries naming the same file", () => {
    const rule = typedRule(
      [ARMA, { ...ARMA, path: "./serverfiles//armarserver_config.json" }],
      "game-server-typed-config-entries",
    );
    expect(rule?.passed).toBe(false);
    expect(rule?.message).toContain(
      '"./serverfiles//armarserver_config.json" repeats an earlier writableConfigs entry; combine its fields into one entry',
    );
  });

  it("blocks a read-write port, address, command, location or mod field, saying to make it read", () => {
    const rule = typedRule(
      [
        {
          ...ARK,
          fields: [
            { pointer: "/ServerSettings/ServerPort", type: "integer", min: 1, max: 65535 },
            { pointer: "/ServerSettings/ActiveMods", type: "string", maxLength: 64 },
          ],
        },
      ],
      "game-server-typed-config-fields-read-only",
    );
    expect(rule?.passed).toBe(false);
    expect(rule?.message).toContain(
      '"ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini" /ServerSettings/ServerPort',
    );
    expect(rule?.message).toContain("/ServerSettings/ActiveMods");
    expect(rule?.message).toMatch(/access: read/);
    expect(typedRule([ARK], "game-server-typed-config-fields-read-only")?.passed).toBe(true);
    // A field with no access is read-write.
    expect(
      typedRule(
        [{ ...ARMA, fields: [{ pointer: "/bindAddress", type: "string", maxLength: 64 }] }],
        "game-server-typed-config-fields-read-only",
      )?.passed,
    ).toBe(false);
  });

  it.each([
    ["an ini pointer four deep", { ...ARK, fields: [{ ...ARK.fields[0], pointer: "/a/b/c/d" }] }],
    [
      "a duplicate pointer",
      { ...ARMA, fields: [ARMA.fields[0], { ...ARMA.fields[0], maxLength: 32 }] },
    ],
    [
      "one pointer inside another",
      { ...ARMA, fields: [{ pointer: "/game", type: "boolean" }, ARMA.fields[0]] },
    ],
    [
      "ini keys differing only in case",
      {
        ...ARK,
        fields: [ARK.fields[0], { ...ARK.fields[0], pointer: "/serversettings/difficultyoffset" }],
      },
    ],
    [
      "a string without maxLength",
      { ...ARMA, fields: [{ pointer: "/game/name", type: "string" }] },
    ],
    [
      "min above max",
      { ...ARMA, fields: [{ pointer: "/game/maxPlayers", type: "integer", min: 9, max: 1 }] },
    ],
    ["an unknown type", { ...ARMA, fields: [{ pointer: "/game/name", type: "date" }] }],
    ["an array index", { ...ARMA, fields: [{ pointer: "/game/-", type: "boolean" }] }],
  ])("blocks %s, naming the field", (_name, entry) => {
    const rule = typedRule([entry], "game-server-typed-config-fields-valid");
    expect(rule?.passed).toBe(false);
    expect(rule?.message).toContain(`"${entry.path}" /`);
    expect(rule?.message).toMatch(/drop each field/i);
  });

  it("blocks an entry that is both legacy and typed, an unknown format, or too many files or fields", () => {
    const entries = (list: unknown[]) => typedRule(list, "game-server-typed-config-entries");
    expect(entries([ARMA, ARK])?.passed).toBe(true);
    const both = entries([{ ...ARMA, allowedKeys: ["motd"] }]);
    expect(both?.passed).toBe(false);
    expect(both?.message).toContain('"serverfiles/armarserver_config.json"');
    expect(entries([{ ...ARMA, format: "csv" }])?.passed).toBe(false);
    expect(entries([{ ...ARMA, requireStopped: "yes" }])?.passed).toBe(false);
    const nine = Array.from({ length: 9 }, (_, i) => ({ ...ARMA, path: `c${i}.json` }));
    expect(entries(nine)?.message).toMatch(/9 typed files/);
    const many = Array.from({ length: 201 }, (_, i) => ({
      pointer: `/k${i}`,
      type: "boolean",
    }));
    expect(entries([{ ...ARMA, fields: many.slice(0, 200) }])?.passed).toBe(true);
    expect(entries([{ ...ARMA, fields: many }])?.message).toMatch(/201 fields/);
    const big = Array.from({ length: 8 }, (_, f) => ({
      path: `c${f}.json`,
      format: "json",
      fields: Array.from({ length: 50 }, (_, i) => ({
        pointer: `/${"x".repeat(100)}${i}`,
        type: "boolean",
      })),
    }));
    expect(entries(big)?.message).toMatch(/40 KiB/);
  });

  describe("the formats of #565", () => {
    const entry = (format: string, path: string, pointer: string, extra = {}) => ({
      path,
      format,
      fields: [{ pointer, type: "integer", min: 0, max: 64, ...extra }],
    });
    const rules = (one: unknown) => ({
      secret: typedRule([one], "game-server-typed-config-fields-non-secret"),
      valid: typedRule([one], "game-server-typed-config-fields-valid"),
      readOnly: typedRule([one], "game-server-typed-config-fields-read-only"),
    });

    it("passes one field of each", () => {
      for (const one of [
        entry("cvars", "csgo/cfg/csgoserver.cfg", "/mp_timelimit"),
        entry("xml", "sdtdserver.xml", "/ServerSettings/property[@name=MaxPlayers]/@value"),
        entry("yaml", "spigot.yml", "/world-settings/default/view-distance"),
        entry("armacfg", "cfg/dayz.cfg", "/maxPlayers"),
        entry("sii", "server_config.sii", "/server_config/max_players"),
        entry("toml", "velocity.toml", "/show-max-players"),
        entry("lua", "config.lua", "/Server/MaxPlayers"),
        entry("unturned", "Servers/a/Config.txt", "/Server/Max_Ping_Milliseconds"),
        entry("miniyaml", "Support/settings.yaml", "/Server/JoinChatDelay"),
        entry("ini", "Pal.ini", "/S/OptionSettings/ServerPlayerMaxNum"),
        entry("ini", "Game.ini", "/~1Script~1Engine.GameSession/MaxPlayers"),
        entry("ini", "GameUserSettings.ini", "/SessionSettings/SessionName"),
        entry("ini", "Game.ini", "/~1Script~1Mordhau.MordhauGameSession/MaxSlots"),
        entry("ini", "Game.ini", "/~1Script~1FactoryGame.FGSaveSession/MaxSlots"),
      ]) {
        const plan = rawPlanWithAgent({ writableConfigs: [one] });
        const failed = evaluateGameServerPolicies(plan).filter((r) => !r.passed);
        expect(failed, one.path).toEqual([]);
      }
    });

    it("blocks a secret-shaped selector, packed member and setting, even read-only", () => {
      for (const one of [
        entry("xml", "a.xml", "/s/property[@name=ServerPassword]/@value", { access: "read" }),
        entry("ini", "Pal.ini", "/S/OptionSettings/AdminPassword", { access: "read" }),
        entry("cvars", "server.cfg", "/rcon_password", { access: "read" }),
        entry("ini", "Game.ini", "/~1Script~1Engine.GameSessionKey/Id", { access: "read" }),
        entry("ini", "Game.ini", "/SessionSettings/SessionToken", { access: "read" }),
        entry("ini", "Game.ini", "/TIGameSession/ServerPassword", { access: "read" }),
        entry("ini", "Game.ini", "/TIGameSession/MyGameSession", { access: "read" }),
      ]) {
        expect(rules(one).secret?.passed).toBe(false);
        expect(rules(one).secret?.message).toContain(one.fields[0]?.pointer);
      }
    });

    it("blocks a console command, and text where the format has its own booleans", () => {
      expect(rules(entry("cvars", "server.cfg", "/exec")).valid?.message).toContain(
        "runs as a console command",
      );
      const flag = { type: "boolean", min: undefined, max: undefined, text: ["1", "0"] };
      expect(rules(entry("toml", "a.toml", "/a", flag)).valid?.passed).toBe(false);
      expect(rules(entry("cvars", "a.cfg", "/a", flag)).valid?.passed).toBe(false);
      const bool = (format: string, path: string) => ({
        path,
        format,
        fields: [{ pointer: "/a", type: "boolean", text: ["1", "0"] }],
      });
      expect(rules(bool("cvars", "a.cfg")).valid?.passed).toBe(true);
      expect(rules(bool("lua", "a.lua")).valid?.message).toContain("text is not for json, toml");
    });

    it("blocks a read-write port behind an XML selector, and a repeat in other letter case", () => {
      const port = entry("xml", "a.xml", "/s/property[@name=ServerPort]/@value");
      expect(rules(port).readOnly?.passed).toBe(false);
      const twice = entry("cvars", "a.cfg", "/sv_lan");
      twice.fields.push({ ...twice.fields[0], pointer: "/SV_LAN" } as (typeof twice.fields)[0]);
      expect(rules(twice).valid?.message).toContain("repeats /sv_lan");
    });
  });

  describe("root: home (#565)", () => {
    const fields = [{ pointer: "/MaxPlayers", type: "integer", min: 1, max: 64 }];
    const home = { root: "home", path: "Zomboid/Server/pz.ini", format: "ini", fields };
    const failed = (writableConfigs: unknown[], native = true) => {
      const plan = rawPlanWithAgent({ writableConfigs });
      const results = evaluateGameServerPolicies(
        native
          ? ({
              ...plan,
              gameServer: { ...plan.gameServer, runtime: "linuxgsm" },
            } as unknown as DeployPlan)
          : plan,
      );
      return results
        .filter(
          (r) => !r.passed && /writable-config-paths|typed-config-entries/.test(r.policyId ?? ""),
        )
        .map((r) => r.message)
        .join("\n");
    };

    it("passes a native game's file in its user's home folder", () => {
      expect(failed([home])).toBe("");
      expect(failed([{ ...home, path: ".local/share/Euro Truck Simulator 2/a.ini" }])).toBe("");
      // The same path in the data is another file, and the backups are never in the home folder.
      expect(failed([home, { ...home, root: undefined }])).toBe("");
      expect(failed([{ ...home, path: "worlds/a.ini" }])).toBe("");
    });

    it.each([
      "serverfiles/a.ini",
      "log/a.ini",
      "backups/a.ini",
      "opscrew/a.ini",
      ".opscrew-config-recovery/a.ini",
      ".hidden/a.ini",
      ".ssh/a.ini",
      ".config/systemd/user/a.conf",
      ".config/autostart/a.ini",
      ".config/containers/a.conf",
      ".config/user-tmpfiles.d/a.conf",
      ".config/pip.conf",
      "Zomboid/my file.ini",
      "../a.ini",
    ])("blocks %s", (path) => {
      expect(failed([{ ...home, path }])).toContain(JSON.stringify(path));
    });

    it("blocks an unknown root, a repeat, and home on Docker", () => {
      expect(failed([{ ...home, root: "etc" }])).toContain('has root "etc"; use data or home');
      expect(failed([home, home])).toContain("repeats an earlier writableConfigs entry");
      expect(failed([home], false)).toContain("only for a bare-metal LinuxGSM game");
    });
  });

  it("adds no typed rule to a plan with only legacy entries", () => {
    const ids = evaluateGameServerPolicies(rawPlanWithAgent({})).map((r) => r.policyId);
    expect(ids.some((id) => id.startsWith("game-server-typed-config"))).toBe(false);
  });
});
