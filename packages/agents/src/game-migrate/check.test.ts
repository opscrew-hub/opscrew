import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  GameMigrateBaselineSchema,
  type GameMigrateInspectResult,
  linuxGsmUser,
} from "@opscrew/connector-ssh-host";
import { exists } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordOwnServer, recordServerAddress, serverAddressesFile } from "../shared";
import { createTestPhaseDeps } from "../testing";
import {
  a2sConnectionRefused,
  buildA2sChallengeReply,
  buildA2sInfoReply,
  createFakeA2sSockets,
  DISTINCTIVE_SERVER_NAME,
  gameFixtureA2sReply,
} from "./__fixtures__/a2s";
import {
  designGamePlanPair,
  FakeMigrationGitHub,
  GAME_FIXTURES,
  makeInspectFixture,
} from "./__fixtures__/plans";
import {
  containerPublishesPort,
  createA2sBaselineProbe,
  GAME_MIGRATION_CHECK_POLL_INTERVAL_MS,
  GAME_MIGRATION_CHECK_TIMEOUT_MS,
  GAME_MIGRATION_STABLE_UPTIME_MS,
  probeA2sBaseline,
  requireA2sBaselineBeforeHold,
  resolveMigrationServerAddress,
  toStoredBaseline,
  waitForDestinationCheck,
} from "./check";
import { previewGameMigration } from "./preview";

/** Test-net RFC 5737 public IPv4 address (joined so no literal IP is scattered). */
const SERVER_IPV4 = [203, 0, 113, 42].join(".");
const OWN_IPV4 = [198, 51, 100, 77].join(".");
const START_MS = Date.parse("2026-12-20T12:00:00.000Z");

async function listAllFiles(dir: string): Promise<string[]> {
  if (!(await exists(dir))) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listAllFiles(full)));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

/** Builds a healthy post-start `GameMigrateInspectResult` for the destination runtime. */
function makeDestinationInspect(
  gameId: "armarserver" | "vhserver",
  toRuntime: "linuxgsm" | "docker",
  overrides: Partial<GameMigrateInspectResult> = {},
): GameMigrateInspectResult {
  const spec = GAME_FIXTURES[gameId];
  const nativeUser = linuxGsmUser(spec.appName);
  const base = makeInspectFixture(
    gameId,
    toRuntime === "linuxgsm" ? "docker-to-native" : "native-to-docker",
  );
  if (toRuntime === "linuxgsm") {
    return {
      ...base,
      listeners: spec.publicPorts.map((p) => ({
        proto: p.protocol,
        address: "0.0.0.0",
        port: p.port,
        process: spec.serverScript,
        owner: nativeUser,
      })),
      unit: {
        loadState: "loaded",
        activeState: "active",
        subState: "exited",
        enabled: "enabled",
        restarts: 0,
        activeEnterMonotonicUsec: 500_000_000,
        agentActiveState: "active",
        gameProcesses: 2,
      },
      containers: [],
      ...overrides,
    };
  }
  return {
    ...base,
    listeners: spec.publicPorts.map((p) => ({
      proto: p.protocol,
      address: "0.0.0.0",
      port: p.port,
      process: "docker-proxy",
      owner: "root",
    })),
    unit: undefined,
    containers: [
      {
        name: `${spec.appName}-app-1`,
        service: "app",
        state: "running",
        ports: spec.publicPorts.map((p) => `0.0.0.0:${p.port}->${p.port}/${p.protocol}`).join(", "),
      },
      {
        name: `${spec.appName}-opscrew-game-agent-1`,
        service: "opscrew-game-agent",
        state: "running",
        ports: "",
      },
    ],
    ...overrides,
  };
}

describe("resolveMigrationServerAddress (FR-9250, T9210)", () => {
  it("reads the public address from .opscrew/server.json (deployment), where verify reads it", async () => {
    const { docker } = await designGamePlanPair("armarserver");
    const deps = await createTestPhaseDeps();
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    const address = await resolveMigrationServerAddress(deps, docker);
    expect(address).toEqual({ ipv4: SERVER_IPV4 });
  });

  it("reads own server public address from .opscrew/server.json without writing any file", async () => {
    const { docker } = await designGamePlanPair("armarserver");
    const ownPlan: DeployPlan = {
      ...docker,
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        edge: "caddy",
      },
    };
    const deps = await createTestPhaseDeps();
    await recordOwnServer(deps.paths, {
      host: OWN_IPV4,
      port: 22,
      user: "root",
      agent: true,
      reachable: true,
      serve: "dns-only",
      publicIpv4: OWN_IPV4,
    });

    const beforeText = await readFile(serverAddressesFile(deps.paths), "utf8");
    const address = await resolveMigrationServerAddress(deps, ownPlan);
    const afterText = await readFile(serverAddressesFile(deps.paths), "utf8");

    expect(address).toEqual({ ipv4: OWN_IPV4 });
    expect(afterText).toBe(beforeText);
  });

  it("falls back to infrastructureOutputs like verify, and NEVER writes the address to any file", async () => {
    const { docker } = await designGamePlanPair("armarserver");
    const appliedPlan: DeployPlan = {
      ...docker,
      deployment: {
        ...docker.deployment,
        lastApplyAt: "2026-12-18T12:00:00.000Z",
      },
    };
    const deps = await createTestPhaseDeps();
    await mkdir(deps.paths.files.tfstateDir, { recursive: true });
    await writeFile(join(deps.paths.files.tfstateDir, "prod.tfstate"), '{"resources":[]}');
    expect(await exists(serverAddressesFile(deps.paths))).toBe(false);

    const address = await resolveMigrationServerAddress(deps, appliedPlan, {
      engine: async () =>
        ({
          info: { name: "tofu", version: "1.13.1", binary: "/fake/tofu" },
          init: async () => {},
          output: async () => ({ server_ipv4: SERVER_IPV4 }),
        }) as never,
    });

    expect(address).toEqual({ ipv4: SERVER_IPV4 });
    // Must never write .opscrew/server.json or any file containing the server IP.
    expect(await exists(serverAddressesFile(deps.paths))).toBe(false);
    const allFiles = [
      ...(await listAllFiles(deps.paths.root)),
      ...(await listAllFiles(deps.paths.stateDir)),
    ];
    for (const file of allFiles) {
      const content = await readFile(file, "utf8");
      expect(content, `file ${file} must not store server IP`).not.toContain(SERVER_IPV4);
    }
  });
});

describe("A2S baseline probe and privacy invariants (FR-9250, T9210)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: START_MS });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends A2S_INFO to the server's public address on the query port, keeps map/folder/game/maxPlayers, and never stores the distinctive server name", async () => {
    const secretInName = fakeSecret("generic-password");
    const reply = buildA2sInfoReply({
      map: "Everon",
      folder: "armareforger",
      game: "Arma Reforger",
      maxPlayers: 32,
      gamePort: 2001,
      name: `${DISTINCTIVE_SERVER_NAME} ${secretInName}`,
    });
    const fake = createFakeA2sSockets({
      answers: [{ reply: buildA2sChallengeReply() }, { reply }],
    });

    const outcome = await probeA2sBaseline({
      host: SERVER_IPV4,
      port: 17777,
      createSocket: fake.createSocket,
    });

    expect(outcome).toEqual({
      ok: true,
      baseline: {
        map: "Everon",
        folder: "armareforger",
        game: "Arma Reforger",
        maxPlayers: 32,
        gamePort: 2001,
      },
    });
    expect(fake.sockets).toHaveLength(1);
    expect(fake.sockets[0]?.connectedTo).toEqual({ host: SERVER_IPV4, port: 17777 });

    if (outcome.ok) {
      expect("name" in outcome.baseline).toBe(false);
      const stored = toStoredBaseline(outcome.baseline);
      expect(GameMigrateBaselineSchema.safeParse(stored).success).toBe(true);
      expect(stored).toEqual({
        map: "Everon",
        folder: "armareforger",
        game: "Arma Reforger",
        maxPlayers: 32,
      });
      const combined = JSON.stringify({ outcome, stored });
      expect(combined).not.toContain(DISTINCTIVE_SERVER_NAME);
      expect(combined).not.toContain(secretInName);
    }
  });

  it("refuses in the preview when the baseline fails, and leaks no server name when it succeeds", async () => {
    const { docker, native } = await designGamePlanPair("armarserver");
    const deps = await createTestPhaseDeps();
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    await writeArtifact("plan", deps.paths.files.plan, native);
    const github = new FakeMigrationGitHub();
    github.setPlan(native.cicd.branch, "opscrew/plan.yaml", docker);

    // 1. Failed baseline refuses in preview before any change.
    const failingFake = createFakeA2sSockets({
      answers: [{ error: a2sConnectionRefused() }],
    });
    await expect(
      previewGameMigration(deps, {
        github,
        owner: "acme",
        repo: "reforger",
        inspect: async () => makeInspectFixture("armarserver", "docker-to-native"),
        probeBaseline: createA2sBaselineProbe(deps, docker, {
          createSocket: failingFake.createSocket,
        }),
        planOnly: true,
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("A2S_INFO"),
    });
    expect(github.writes).toEqual([]);

    // 2. Passing baseline keeps distinctive server name out of preview record and output text.
    const okFake = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver") }],
    });
    const result = await previewGameMigration(deps, {
      github,
      owner: "acme",
      repo: "reforger",
      inspect: async () => makeInspectFixture("armarserver", "docker-to-native"),
      probeBaseline: createA2sBaselineProbe(deps, docker, {
        createSocket: okFake.createSocket,
      }),
      planOnly: true,
    });
    expect(result.text).not.toContain(DISTINCTIVE_SERVER_NAME);
    expect(JSON.stringify(result.preview)).not.toContain(DISTINCTIVE_SERVER_NAME);
    expect(result.text).not.toContain(SERVER_IPV4);
  });

  it("stops right before hold with a PHASE_PRECONDITION refusal when the pre-hold baseline fails", async () => {
    const { docker } = await designGamePlanPair("armarserver");
    const deps = await createTestPhaseDeps();
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    const failingFake = createFakeA2sSockets({
      answers: [{ error: a2sConnectionRefused() }],
    });
    await expect(
      requireA2sBaselineBeforeHold({
        deps,
        plan: docker,
        createSocket: failingFake.createSocket,
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Nothing was changed"),
    });
  });

  it("succeeds right before hold when A2S answers cleanly (including without EDF gamePort)", async () => {
    const { docker } = await designGamePlanPair("armarserver");
    const deps = await createTestPhaseDeps();
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });

    const noPortFake = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver", { gamePort: undefined }) }],
    });
    const baseline = await requireA2sBaselineBeforeHold({
      deps,
      plan: docker,
      createSocket: noPortFake.createSocket,
    });
    expect(baseline).toEqual({
      map: "Everon",
      folder: "armareforger",
      game: "Arma Reforger",
      maxPlayers: 32,
    });
    expect("gamePort" in baseline).toBe(false);
    expect("name" in baseline).toBe(false);
  });
});

describe("waitForDestinationCheck (FR-9251, FR-9252, T9210)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: START_MS });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("polls every 10 seconds on a fake clock and passes once both on-server status (60s stable) and A2S pass", async () => {
    const { native } = await designGamePlanPair("armarserver");
    const baseline = GAME_FIXTURES.armarserver.a2s;
    const pollTimes: number[] = [];

    // First 2 polls: still booting (activating, A2S unavailable).
    // Poll 3..9 (t=20s..80s): running stably for 60s with matching A2S & listeners -> passes at t=80s.
    let inspectCalls = 0;
    const fake = createFakeA2sSockets((idx) =>
      idx === 0
        ? { answers: [{ error: a2sConnectionRefused() }] }
        : {
            answers: [
              { reply: buildA2sChallengeReply() },
              { reply: gameFixtureA2sReply("armarserver") },
            ],
          },
    );

    const promise = waitForDestinationCheck({
      destination: native,
      baseline,
      host: SERVER_IPV4,
      createSocket: fake.createSocket,
      inspect: async () => {
        pollTimes.push(Date.now() - START_MS);
        inspectCalls++;
        if (inspectCalls <= 2) {
          return makeDestinationInspect("armarserver", "linuxgsm", {
            unit: {
              loadState: "loaded",
              activeState: "activating",
              subState: "start",
              enabled: "enabled",
              restarts: 0,
              activeEnterMonotonicUsec: 0,
              agentActiveState: "inactive",
              gameProcesses: 0,
            },
            listeners: [],
          });
        }
        return makeDestinationInspect("armarserver", "linuxgsm");
      },
    });

    await vi.advanceTimersByTimeAsync(120_000);
    const result = await promise;

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.actual).toEqual({
        map: "Everon",
        folder: "armareforger",
        game: "Arma Reforger",
        maxPlayers: 32,
        gamePort: 2001,
      });
      expect(result.elapsedMs).toBe(80_000);
      expect(JSON.stringify(result)).not.toContain(DISTINCTIVE_SERVER_NAME);
    }
    // Every poll is spaced at exact 10-second ticks.
    expect(pollTimes).toEqual([0, 10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000, 80_000]);
    expect(GAME_MIGRATION_CHECK_POLL_INTERVAL_MS).toBe(10_000);
    expect(GAME_MIGRATION_STABLE_UPTIME_MS).toBe(60_000);
    expect(GAME_MIGRATION_CHECK_TIMEOUT_MS).toBe(15 * 60 * 1000);
  });

  it("passes for a Docker destination when container runs stably for 60s, publishes all ports, and A2S has no gamePort in EDF", async () => {
    const { docker } = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const baseline = GAME_FIXTURES.vhserver.a2s;
    const fake = createFakeA2sSockets({
      answers: [
        {
          reply: gameFixtureA2sReply("vhserver", {
            gamePort: undefined,
            extraSteamId: 4242,
          }),
        },
      ],
    });

    const promise = waitForDestinationCheck({
      destination: docker,
      baseline,
      host: SERVER_IPV4,
      createSocket: fake.createSocket,
      inspect: async () => makeDestinationInspect("vhserver", "docker"),
    });

    await vi.advanceTimersByTimeAsync(60_000);
    const result = await promise;
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect("gamePort" in result.actual).toBe(false);
      expect(result.elapsedMs).toBe(60_000);
      expect(JSON.stringify(result)).not.toContain(DISTINCTIVE_SERVER_NAME);
    }
  });

  it.each([
    ["another map", { map: "Arland" }, /map/i],
    ["another folder", { folder: "wrongfolder" }, /folder/i],
    ["another game", { game: "Different Game" }, /game/i],
    ["another capacity (maxPlayers)", { maxPlayers: 16 }, /maxPlayers|capacity/i],
  ])("fails, naming the reason, for %s", async (_label, overrides, pattern) => {
    const { native } = await designGamePlanPair("armarserver");
    const fake = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver", overrides) }],
    });

    const result = await waitForDestinationCheck({
      destination: native,
      baseline: GAME_FIXTURES.armarserver.a2s,
      host: SERVER_IPV4,
      createSocket: fake.createSocket,
      inspect: async () => makeDestinationInspect("armarserver", "linuxgsm"),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("a2s-mismatch");
      expect(result.reason).toMatch(pattern);
      expect(result.reason).not.toContain(DISTINCTIVE_SERVER_NAME);
    }
  });

  it("fails, naming the reason, when the advertised gamePort is outside app.publicPorts", async () => {
    const { native } = await designGamePlanPair("armarserver");
    const fake = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver", { gamePort: 9999 }) }],
    });

    const result = await waitForDestinationCheck({
      destination: native,
      baseline: GAME_FIXTURES.armarserver.a2s,
      host: SERVER_IPV4,
      createSocket: fake.createSocket,
      inspect: async () => makeDestinationInspect("armarserver", "linuxgsm"),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("advertised-port-outside-public-ports");
      expect(result.reason).toContain("9999");
      expect(result.reason).toContain("publicPorts");
    }
  });

  it("fails, naming the reason, on a native unit restart within 60 seconds (NRestarts or ActiveEnterTimestampMonotonic change)", async () => {
    const { native } = await designGamePlanPair("armarserver");
    const fake = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver") }],
    });

    // Case 1: NRestarts increments at t=30s.
    let poll = 0;
    const p1 = waitForDestinationCheck({
      destination: native,
      baseline: GAME_FIXTURES.armarserver.a2s,
      host: SERVER_IPV4,
      createSocket: fake.createSocket,
      inspect: async () => {
        poll++;
        return makeDestinationInspect("armarserver", "linuxgsm", {
          unit: {
            loadState: "loaded",
            activeState: "active",
            subState: "exited",
            enabled: "enabled",
            restarts: poll >= 4 ? 1 : 0,
            activeEnterMonotonicUsec: 500_000_000,
            agentActiveState: "active",
            gameProcesses: 2,
          },
        });
      },
    });
    await vi.advanceTimersByTimeAsync(40_000);
    const r1 = await p1;
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.code).toBe("restarted-within-60s");
      expect(r1.reason).toMatch(/restart.*60 seconds/i);
    }

    // Case 2: activeEnterMonotonicUsec changes at t=20s.
    let poll2 = 0;
    const p2 = waitForDestinationCheck({
      destination: native,
      baseline: GAME_FIXTURES.armarserver.a2s,
      host: SERVER_IPV4,
      createSocket: fake.createSocket,
      inspect: async () => {
        poll2++;
        return makeDestinationInspect("armarserver", "linuxgsm", {
          unit: {
            loadState: "loaded",
            activeState: "active",
            subState: "exited",
            enabled: "enabled",
            restarts: 0,
            activeEnterMonotonicUsec: poll2 >= 3 ? 520_000_000 : 500_000_000,
            agentActiveState: "active",
            gameProcesses: 2,
          },
        });
      },
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const r2 = await p2;
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.code).toBe("restarted-within-60s");
      expect(r2.reason).toMatch(/restart.*60 seconds/i);
    }
  });

  it("fails, naming the reason, on a Docker container restart within 60 seconds", async () => {
    const { docker } = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const fake = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("vhserver") }],
    });

    let poll = 0;
    const pending = waitForDestinationCheck({
      destination: docker,
      baseline: GAME_FIXTURES.vhserver.a2s,
      host: SERVER_IPV4,
      createSocket: fake.createSocket,
      inspect: async () => {
        poll++;
        return makeDestinationInspect("vhserver", "docker", {
          containers: [
            {
              name: "valheim-app-1",
              service: "app",
              state: poll >= 3 ? "restarting" : "running",
              ports: "0.0.0.0:2456->2456/udp, 0.0.0.0:2457->2457/udp",
            },
          ],
        });
      },
    });

    await vi.advanceTimersByTimeAsync(30_000);
    const result = await pending;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("restarted-within-60s");
      expect(result.reason).toMatch(/restart.*60 seconds/i);
    }
  });

  it("fails, naming the reason, when a public port has no listener of the destination (even if A2S answers)", async () => {
    const { native } = await designGamePlanPair("armarserver");
    const fake = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver") }],
    });

    // Only query port 17777/udp has a native listener; game port 2001/udp is missing.
    const pending = waitForDestinationCheck({
      destination: native,
      baseline: GAME_FIXTURES.armarserver.a2s,
      host: SERVER_IPV4,
      createSocket: fake.createSocket,
      inspect: async () =>
        makeDestinationInspect("armarserver", "linuxgsm", {
          listeners: [
            {
              proto: "udp",
              address: "0.0.0.0",
              port: 17777,
              process: "armarserver",
              owner: linuxGsmUser("reforger"),
            },
          ],
        }),
    });

    await vi.advanceTimersByTimeAsync(GAME_MIGRATION_CHECK_TIMEOUT_MS + 10_000);
    const result = await pending;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("missing-listener");
      expect(result.timedOut).toBe(true);
      expect(result.reason).toContain("2001/udp");
      expect(result.reason).toContain(linuxGsmUser("reforger"));
    }
  });

  it("fails on Docker destination when a public port is not published by the running container", async () => {
    const { docker } = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const fake = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("vhserver") }],
    });

    const pending = waitForDestinationCheck({
      destination: docker,
      baseline: GAME_FIXTURES.vhserver.a2s,
      host: SERVER_IPV4,
      createSocket: fake.createSocket,
      inspect: async () =>
        makeDestinationInspect("vhserver", "docker", {
          containers: [
            {
              name: "valheim-app-1",
              service: "app",
              state: "running",
              // 2456/udp is only exposed, NOT published with ->
              ports: "2456/udp, 0.0.0.0:2457->2457/udp",
            },
          ],
        }),
    });

    await vi.advanceTimersByTimeAsync(GAME_MIGRATION_CHECK_TIMEOUT_MS + 10_000);
    const result = await pending;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("missing-listener");
      expect(result.reason).toContain("2456/udp");
    }
  });

  it("fails with timeout after 15 minutes when the destination never answers A2S", async () => {
    const { native } = await designGamePlanPair("armarserver");
    const fake = createFakeA2sSockets({
      answers: [{ error: a2sConnectionRefused() }],
    });

    const pending = waitForDestinationCheck({
      destination: native,
      baseline: GAME_FIXTURES.armarserver.a2s,
      host: SERVER_IPV4,
      createSocket: fake.createSocket,
      inspect: async () => makeDestinationInspect("armarserver", "linuxgsm"),
    });

    await vi.advanceTimersByTimeAsync(GAME_MIGRATION_CHECK_TIMEOUT_MS + 10_000);
    const result = await pending;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("timeout");
      expect(result.timedOut).toBe(true);
      expect(result.elapsedMs).toBeGreaterThanOrEqual(GAME_MIGRATION_CHECK_TIMEOUT_MS);
      expect(result.reason).toMatch(/15 minutes/i);
      expect(result.polls).toBe(91);
    }
  });
});

describe("containerPublishesPort", () => {
  it("parses single ports, IPv6 binds, and ranges while rejecting unmapped exposed ports", () => {
    expect(containerPublishesPort("0.0.0.0:2456->2456/udp", 2456, "udp")).toBe(true);
    expect(containerPublishesPort("[::]:2456->2456/udp", 2456, "udp")).toBe(true);
    expect(containerPublishesPort(":::2456->2456/udp", 2456, "udp")).toBe(true);
    expect(containerPublishesPort("0.0.0.0:2456-2458->2456-2458/udp", 2457, "udp")).toBe(true);
    expect(containerPublishesPort("2456/udp", 2456, "udp")).toBe(false);
    expect(containerPublishesPort("0.0.0.0:2456->2456/tcp", 2456, "udp")).toBe(false);
    expect(containerPublishesPort("0.0.0.0:2456->9999/udp", 2456, "udp")).toBe(false);
  });
});
