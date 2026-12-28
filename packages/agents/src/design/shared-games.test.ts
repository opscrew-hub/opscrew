import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type AppRecord, type HostFacts, HostFactsSchema } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { gameServerBoundsDisclosure } from "@opscrew/iac-templates";
import {
  type Architecture,
  type DeployPlan,
  DeployPlanSchema,
  type ProjectFacts,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import { recordOwnServerAnswers } from "../interview";
import { recordServerAddress } from "../shared";
import { inspectOwnServerForDesign } from "../shared/own-server-design";
import {
  createdServerFacts,
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  euCatalog,
  FakeHostServer,
  freshFacts,
  makeFacts,
  makeRequirements,
  OWN_IPV4,
  ownRunner,
  ScriptedRunner,
  SERVER_IPV4,
  type SharedServerProject,
  secondAppRecord,
  sharedServerProject,
  staticSpaFacts,
  type TestPhaseDeps,
  testPlan,
} from "../testing";
import { runDesign } from "./run";

/** Valheim's ports, and an RCON port on the loopback address only. */
const VALHEIM_PORTS = [
  { name: "game", protocol: "udp", default: 2456, set: [{ lgsm: "port" }] },
  { name: "query", protocol: "udp", default: 2457, set: "derived" },
  { name: "rcon", protocol: "tcp", default: 25575, public: false, set: "derived" },
];

/** The first app: a Valheim world `name` on a Hetzner server OpsCrew created, moved by `offset`. */
function valheim(name = "shop", offset = 0): DeployPlan {
  const base = testPlan({ deployed: true, postgres: false });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      name,
      healthCheck: { kind: "process" },
      publicPorts: [
        { port: 2456 + offset, protocol: "udp" },
        { port: 2457 + offset, protocol: "udp" },
      ],
      env: [],
    },
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: {
        serverScript: "vhserver",
        memoryMb: 2048,
        diskGb: 8,
        ports: VALHEIM_PORTS,
        ...(offset === 0 ? {} : { portOffset: offset }),
      },
    },
  });
}

/**
 * The second Valheim world's `opscrew/declared.yaml`: its own ports (2456 and 2457/udp), 2,048 MB,
 * `diskGb` (8 by default; `null` leaves it out), its `ports` unless false, and an agent that queries
 * the game.
 */
function declaredWorld(o: { diskGb?: number | null; ports?: boolean } = {}): string {
  const diskGb = o.diskGb === undefined ? 8 : o.diskGb;
  return [
    "schemaVersion: 1",
    "app:",
    "  healthCheck: { kind: process }",
    "  publicPorts:",
    "    - { port: 2456, protocol: udp }",
    "    - { port: 2457, protocol: udp }",
    "game:",
    "  runtime: linuxgsm",
    "  linuxgsm:",
    "    serverScript: vhserver",
    "    memoryMb: 2048",
    ...(diskGb === null ? [] : [`    diskGb: ${diskGb}`]),
    ...(o.ports === false
      ? []
      : [
          "    ports:",
          "      - { name: game, protocol: udp, default: 2456, set: [{ lgsm: port }] }",
          "      - { name: query, protocol: udp, default: 2457, set: derived }",
        ]),
    "  agent:",
    "    enabled: true",
    "    allowedActions: [status]",
    "    query: { protocol: a2s, port: 2457 }",
    "",
  ].join("\n");
}

/** An Arma Reforger server's `opscrew/declared.yaml`: 2001/udp for players and RCON on 19999/udp. */
function declaredReforger(): string {
  return [
    "schemaVersion: 1",
    "app:",
    "  healthCheck: { kind: process }",
    "  publicPorts:",
    "    - { port: 2001, protocol: udp }",
    "game:",
    "  runtime: linuxgsm",
    "  linuxgsm:",
    "    serverScript: armarserver",
    "    memoryMb: 2048",
    "    diskGb: 8",
    "    ports:",
    "      - name: game",
    "        protocol: udp",
    "        default: 2001",
    "        set: [{ file: armarserver_config.json, format: json, pointer: /bindPort }]",
    "      - { name: rcon, protocol: udp, default: 19999, public: false, set: derived }",
    "",
  ].join("\n");
}

/** The project's runner with a GitHub origin and no network: `git ls-remote` fails. */
function withGitHub(base: PhaseDeps["runner"]): ScriptedRunner {
  return new ScriptedRunner(async (command, args, options) => {
    if (command === "git" && args.includes("get-url")) {
      return { exitCode: 0, stdout: "https://github.com/example/world2.git\n", stderr: "" };
    }
    if (command === "git" && args.includes("ls-remote")) {
      return { exitCode: 128, stdout: "", stderr: "no network in tests" };
    }
    return base.run(command, args, options);
  });
}

/** The deploy login's shell on the fake server: every command it runs answers nothing. */
const shell = (connection: { host: string }): RemoteExec => ({
  host: connection.host,
  run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
});

/** Writes `opscrew/declared.yaml` at `file`. */
async function writeDeclared(file: string, yaml: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, yaml, "utf8");
}

/** Writes `opscrew/architecture.json` with `facts`. */
async function writeFacts(deps: TestPhaseDeps, facts: ProjectFacts): Promise<void> {
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-12-18T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts,
    summary: "A test app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
}

interface SharedWorld extends SharedServerProject {
  server: FakeHostServer;
}

/**
 * The second Valheim world `world2` (`declared`, {@link declaredWorld} by default) beside the first
 * app, the Valheim world "shop", on its server, which has `memoryGb` of memory (8 by default), 40 GB
 * of free disk and the other apps' `records`.
 */
async function sharedWorld(
  o: { declared?: string; memoryGb?: number; records?: AppRecord[] } = {},
): Promise<SharedWorld> {
  const project = await sharedServerProject({ plan: valheim() });
  const { deps } = project;
  deps.runner = withGitHub(deps.runner);
  await writeFacts(deps, makeFacts({ name: "world2", port: 3000 }));
  const { region: _region, ...base } = makeRequirements();
  await writeArtifact("requirements", deps.paths.files.requirements, { ...base, provider: "own" });
  await writeDeclared(deps.paths.files.declared, o.declared ?? declaredWorld());
  const server = new FakeHostServer(
    HostFactsSchema.parse({
      ...createdServerFacts(o.records ?? []),
      memoryBytes: (o.memoryGb ?? 8) * 1024 ** 3,
    }),
  );
  return { ...project, server };
}

/** Design as the CLI runs it: the server read first, then design. */
async function design(world: SharedWorld) {
  const ownServer = await inspectOwnServerForDesign(world.deps, {
    services: { remote: shell, host: world.server },
  });
  return runDesign(world.deps, { ownServer });
}

/** The server's facts with the game `world2` installed there, and `listeners`. */
function installed(facts: HostFacts, listeners: HostFacts["listeners"] = []): HostFacts {
  return HostFactsSchema.parse({
    ...facts,
    linuxGsm: [{ app: "world2", unit: true, home: true }],
    listeners: [...facts.listeners, ...listeners],
  });
}

/** The refusal `promise` ends with. */
async function failure(promise: Promise<unknown>): Promise<Error & { code: string; hint: string }> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown as Error & { code: string; hint: string },
  );
  expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
  return error as Error & { code: string; hint: string };
}

/** The refusal `promise` ends with, before plan.yaml was written or the server changed. */
async function refusal(world: SharedWorld, promise: Promise<unknown>) {
  const error = await failure(promise);
  await expect(readFile(world.deps.paths.files.plan, "utf8")).rejects.toThrow();
  expect(world.server.applies).toEqual([]);
  return error;
}

const REACH =
  "Every game on this server runs its agent as the same deploy login: a change to one game's deploy workflow or key reaches the others.";

describe("design of a native game beside other apps (094 T9411)", () => {
  it("moves the game's ports apart from the other apps', and says so in the summary (FR-9413, FR-9435)", async () => {
    const world = await sharedWorld();
    const result = await design(world);
    const { plan } = result;
    expect(plan.app.name).toBe("world2");
    expect(plan.target).toMatchObject({
      provider: "own",
      shares: { app: "shop", provider: "hetzner" },
    });
    // The first app holds 2456 and 2457/udp (and 25575/tcp): 10 up frees every port of the game.
    expect(plan.gameServer?.linuxgsm?.portOffset).toBe(10);
    expect(plan.app.publicPorts).toEqual([
      { port: 2466, protocol: "udp" },
      { port: 2467, protocol: "udp" },
    ]);
    expect(plan.gameServer?.agent?.query).toEqual({ protocol: "a2s", port: 2467 });
    expect(await readArtifact("plan", world.deps.paths.files.plan)).toEqual(plan);

    expect(result.lines).toContain('This game shares its server with "shop".');
    expect(result.lines).toContain(
      "Its ports: 2466/udp (game) and 2467/udp (query), each moved 10 up from the game's own, apart from the other apps' and programs' ports (portOffset 10).",
    );
    expect(result.lines).toContain(
      "It takes 2048 MB of memory for the game and 64 MB for its agent, and needs 18 GB of free disk on the server: its diskGb, 8 GB, and 10 GB for its updates and logs.",
    );
    expect(result.warnings).toContain(REACH);
    expect(result.lines.filter((line) => line === REACH)).toHaveLength(1);
    const said = world.deps.reporter.text();
    expect(said).toContain('This game shares its server with "shop".');
    expect(said).toContain(REACH);
    expect(world.server.applies).toEqual([]);

    // A design with nothing changed picks the same offset and leaves the plan as it is.
    const before = await readFile(world.deps.paths.files.plan, "utf8");
    const again = await design(world);
    expect(again.plan).toEqual(plan);
    expect(await readFile(world.deps.paths.files.plan, "utf8")).toBe(before);
    expect(said).not.toContain(world.firstKey);
    expect(before).not.toContain(world.firstKey);
  });

  it("names every other app on the server in the summary", async () => {
    // A web app served directly, as the games are: one behind Cloudflare's proxy can't share
    // their firewall (FR-9424).
    const inventory: AppRecord = { ...secondAppRecord(), access: "public" };
    const world = await sharedWorld({ records: [inventory] });
    const result = await design(world);
    expect(result.lines).toContain('This game shares its server with "shop" and "inventory".');
  });

  it("keeps an installed game's offset, and picks it again once the game is gone (FR-9411)", async () => {
    const world = await sharedWorld();
    expect((await design(world)).plan.gameServer?.linuxgsm?.portOffset).toBe(10);
    // The first app moves 100 up: 2456 and 2457/udp are free now, but the game is installed at 10.
    await writeArtifact("plan", world.first.files.plan, valheim("shop", 100));
    const facts = world.server.facts;
    world.server.facts = installed(facts);
    const kept = await design(world);
    expect(kept.plan.gameServer?.linuxgsm?.portOffset).toBe(10);
    expect(kept.plan.app.publicPorts).toEqual([
      { port: 2466, protocol: "udp" },
      { port: 2467, protocol: "udp" },
    ]);
    expect(kept.plan.gameServer?.agent?.query?.port).toBe(2467);

    // Not installed any more: the smallest free offset, the game's own ports.
    world.server.facts = facts;
    const moved = await design(world);
    expect(moved.plan.gameServer?.linuxgsm?.portOffset).toBe(0);
    expect(moved.plan.app.publicPorts).toEqual([
      { port: 2456, protocol: "udp" },
      { port: 2457, protocol: "udp" },
    ]);
    expect(moved.plan.gameServer?.agent?.query?.port).toBe(2457);
    expect(moved.lines).toContain(
      "Its ports: 2456/udp (game) and 2457/udp (query), the game's own (portOffset 0).",
    );
    expect(await readArtifact("plan", world.deps.paths.files.plan)).toEqual(moved.plan);
  });

  it("keeps the game's admin page and moves its port with the game (feature 120, D7)", async () => {
    const query = "      - { name: query, protocol: udp, default: 2457, set: derived }";
    const web = "      - { name: web, protocol: tcp, default: 8085, public: false, set: derived }";
    const world = await sharedWorld({
      declared: declaredWorld().replace(query, `${query}\n${web}`),
    });
    const { plan } = await design(world);
    expect(plan.gameServer?.linuxgsm?.portOffset).toBe(10);
    await writeArtifact(
      "plan",
      world.deps.paths.files.plan,
      DeployPlanSchema.parse({ ...plan, adminPorts: [{ name: "dashboard", port: 8095 }] }),
    );
    const kept = await design(world);
    expect(kept.plan.adminPorts).toEqual([{ name: "dashboard", port: 8095 }]);
    expect(kept.lines).toContain(
      "The admin page dashboard (TCP port 8095) is closed to everyone. `opscrew vpn grant <device> dashboard` lets one device open it over the private network.",
    );

    // The first app moves away: the game goes back to its own ports, and the page with it.
    await writeArtifact("plan", world.first.files.plan, valheim("shop", 100));
    const moved = await design(world);
    expect(moved.plan.gameServer?.linuxgsm?.portOffset).toBe(0);
    expect(moved.plan.adminPorts).toEqual([{ name: "dashboard", port: 8085 }]);
  });

  it("stops an installed game whose port another program took, naming it, and keeps plan.yaml", async () => {
    const world = await sharedWorld();
    await design(world);
    const before = await readFile(world.deps.paths.files.plan, "utf8");
    world.server.facts = installed(world.server.facts, [
      { proto: "udp", address: "0.0.0.0", port: 2466, process: "foo" },
    ]);
    const error = await failure(design(world));
    expect(error.message).toBe(
      "This game is installed with portOffset 10, so it keeps its ports 2466/udp and 2467/udp, which its players and server lists know. Now 2466/udp is held by the program foo. Stop or move what holds it, then run `opscrew design` again. Nothing was changed.",
    );
    expect(error.hint).toBe("Once the ports are free, run `opscrew design` again.");
    expect(await readFile(world.deps.paths.files.plan, "utf8")).toBe(before);
    expect(world.server.applies).toEqual([]);
  });

  it("stops before plan.yaml is written when the server has too little memory (FR-9431)", async () => {
    const world = await sharedWorld({ memoryGb: 4 });
    const error = await refusal(world, design(world));
    expect(error.message).toMatch(
      /^The server of "shop" is too small for this game\. It has 4096 MB of memory, and needs \d+ MB: 2112 MB for this game, /,
    );
    expect(error.message).toMatch(/Nothing was changed\.$/);
    expect(error.hint).toMatch(/^The cheapest Hetzner size in /);
  });

  it("stops before plan.yaml is written when the server has too little free disk (FR-9432)", async () => {
    const world = await sharedWorld({ declared: declaredWorld({ diskGb: 35 }) });
    const error = await refusal(world, design(world));
    expect(error.message).toBe(
      'The server of "shop" is too small for this game. It has 40 GB of free disk, and this game needs 45 GB: its diskGb, 35 GB, and 10 GB for its updates and logs. Nothing was changed.',
    );
  });

  it("designs an installed game again though its files took the free disk (FR-9432)", async () => {
    const world = await sharedWorld();
    await design(world);
    world.server.facts = HostFactsSchema.parse({
      ...installed(world.server.facts),
      diskFreeBytes: 3 * 1024 ** 3,
    });
    const again = await design(world);
    expect(again.plan.gameServer?.linuxgsm?.portOffset).toBe(10);
    // The room for updates stays a warning, as for every app; the game's diskGb isn't asked again.
    const disk = again.warnings.filter((line) => line.includes("free disk"));
    expect(disk).toHaveLength(1);
    expect(disk[0]).toContain("at least 10 GB of free disk");
  });

  it("moves agent.rcon.port with the game's ports (FR-9413)", async () => {
    const world = await sharedWorld({ declared: declaredReforger() });
    const { plan } = await design(world);
    // Nothing on the server holds Arma Reforger's own ports.
    expect(plan.gameServer?.linuxgsm?.portOffset).toBe(0);
    const rcon = {
      port: 19999,
      passwordVar: "RCON_PASSWORD",
      protocol: "bercon",
      dialect: "arma-reforger",
    } as const;
    await writeArtifact(
      "plan",
      world.deps.paths.files.plan,
      DeployPlanSchema.parse({
        ...plan,
        gameServer: {
          ...plan.gameServer,
          agent: { enabled: true, console: "linuxgsm", allowedActions: ["status"], rcon },
        },
      }),
    );
    const other: AppRecord = {
      ...secondAppRecord({ app: "reforger1" }),
      access: "public",
      hostnames: [],
      publicPorts: ["2001/udp"],
      web: false,
    };
    world.server.facts = HostFactsSchema.parse({
      ...world.server.facts,
      apps: [{ name: other.app, record: other }],
    });
    const moved = (await design(world)).plan;
    expect(moved.gameServer?.linuxgsm?.portOffset).toBe(10);
    expect(moved.app.publicPorts).toEqual([{ port: 2011, protocol: "udp" }]);
    expect(moved.gameServer?.agent?.rcon).toEqual({ ...rcon, port: 20009 });
  });

  it("stops a game that shares a server without its disk, naming the setting (FR-9405)", async () => {
    const world = await sharedWorld({ declared: declaredWorld({ diskGb: null }) });
    const error = await refusal(world, design(world));
    expect(error.message).toBe(
      `This game shares the server of "shop", so OpsCrew counts its memory and disk beside the other apps' and moves its ports apart from theirs, and opscrew/declared.yaml doesn't set game.linuxgsm.diskGb. plan.yaml was not changed.`,
    );
    expect(error.hint).toBe(
      "Set game.linuxgsm.diskGb in opscrew/declared.yaml, or give the game a server of its own, then run `opscrew design` again.",
    );
  });

  it("leaves the agent's bounds disclosure as it was", async () => {
    const world = await sharedWorld();
    const result = await design(world);
    const disclosure = gameServerBoundsDisclosure(result.plan);
    expect(result.warnings).toContain(disclosure);
    expect(disclosure).toMatchInlineSnapshot(
      `"The native game action agent connects outbound for world2 (prod). The hash-approved host plan installs its systemd unit, fixed commands and root-owned bounds at /etc/opscrew/game-agent/world2/bounds.json. The agent checks the approved SHA-256 digest before each request. Root, users who can edit units, sudoers or bounds, and anyone with equivalent privileges (including deploy in the docker group) can exceed those limits. Anyone able to change the deploy workflow or dashboard URL can redirect the bearer token."`,
    );
  });
});

/**
 * The Valheim world `world2` (`diskGb` 8) on the user's own server, which has 8 GB of memory and
 * `freeGb` of free disk; the game is installed there when `isInstalled`.
 */
async function ownWorld(freeGb: number, isInstalled = false) {
  const deps = await createTestPhaseDeps({ runner: withGitHub(ownRunner()) });
  deps.env.HOME = join(deps.paths.root, "home");
  await writeFacts(deps, makeFacts({ name: "world2", port: 3000 }));
  const { region: _region, ...base } = makeRequirements();
  await writeArtifact("requirements", deps.paths.files.requirements, { ...base, provider: "own" });
  await writeDeclared(deps.paths.files.declared, declaredWorld());
  await recordOwnServerAnswers(deps.paths, {
    host: OWN_IPV4,
    port: 22,
    user: "root",
    agent: true,
    reachable: true,
    serve: "dns-only",
  });
  const facts = HostFactsSchema.parse({
    ...freshFacts({ memoryGb: 8 }),
    diskFreeBytes: freeGb * 1024 ** 3,
  });
  const server = new FakeHostServer(isInstalled ? installed(facts) : facts);
  const run = async () => {
    const ownServer = await inspectOwnServerForDesign(deps, {
      hostKey: ED25519_FINGERPRINT,
      services: { host: server },
    });
    return runDesign(deps, { ownServer });
  };
  return { deps, server, run };
}

describe("design of a native game on the user's own server (094, FR-9432)", () => {
  it("stops before plan.yaml is written when the free disk can't hold the game's diskGb", async () => {
    const world = await ownWorld(17);
    const error = await failure(world.run());
    expect(error.message).toBe(
      "Your server is too small for this game. It has 17 GB of free disk, and this game needs 18 GB: its diskGb, 8 GB, and 10 GB for its updates and logs. Nothing was changed.",
    );
    expect(error.hint).toMatch(
      /^Give your server at least \d+ MB of memory and 18 GB of free disk/,
    );
    await expect(readFile(world.deps.paths.files.plan, "utf8")).rejects.toThrow();
    expect(world.server.applies).toEqual([]);
  });

  it("goes on with room for it, and once the game is installed there", async () => {
    const world = await ownWorld(18);
    const { plan } = await world.run();
    expect(plan.target).toMatchObject({ provider: "own", access: "public" });
    world.server.facts = HostFactsSchema.parse({
      ...installed(world.server.facts),
      diskFreeBytes: 3 * 1024 ** 3,
    });
    const again = await world.run();
    expect(again.plan.gameServer?.linuxgsm?.portOffset).toBe(plan.gameServer?.linuxgsm?.portOffset);
  });

  /** A listener of `process` on `port`/udp, `app`'s game when given. */
  const listener = (port: number, process: string, app?: string) => ({
    proto: "udp" as const,
    address: "0.0.0.0",
    port,
    process,
    ...(app === undefined ? {} : { linuxGsmApp: app }),
  });

  /** {@link ownWorld} designed with its ports 10 up, since a program holds 2456/udp, not installed. */
  async function movedWorld() {
    const world = await ownWorld(40);
    const free = world.server.facts;
    world.server.facts = HostFactsSchema.parse({
      ...free,
      listeners: [...free.listeners, listener(2456, "foo")],
    });
    const { plan } = await world.run();
    expect(plan.gameServer?.linuxgsm?.portOffset).toBe(10);
    const { files } = world.deps.paths;
    const planText = () => readFile(files.plan, "utf8");
    return { ...world, free, plan, files, planText };
  }

  it("refuses to drop the ports of an installed game whose ports it moved, and keeps plan.yaml (R3)", async () => {
    const world = await movedWorld();
    const before = await world.planText();
    world.server.facts = installed(world.free);
    await writeDeclared(world.files.declared, declaredWorld({ ports: false }));
    const error = await failure(world.run());
    expect(error.message).toBe(
      "This game's files on the server have its ports moved 10 up, 2466/udp (game) and 2467/udp (query), but opscrew/declared.yaml no longer lists game.linuxgsm.ports. Without the list, the firewall would open the game's own ports while the game keeps the moved ones, so its players couldn't connect. Nothing was changed.",
    );
    expect(error.hint).toBe(
      "Put game.linuxgsm.ports back in opscrew/declared.yaml as it was, then run `opscrew design` again.",
    );
    expect(await world.planText()).toBe(before);
    expect(world.server.applies).toEqual([]);

    // Destroyed with its files kept, they still hold the moved ports.
    world.server.facts = HostFactsSchema.parse({
      ...world.free,
      linuxGsm: [{ app: "world2", unit: false, home: true }],
    });
    expect((await failure(world.run())).message).toBe(error.message);
    world.server.facts = installed(world.free);

    // Put back, the design goes on with the installed ports.
    await writeDeclared(world.files.declared, declaredWorld());
    const kept = (await world.run()).plan;
    expect(kept.gameServer?.linuxgsm?.portOffset).toBe(10);
  });

  it("lets the ports go before the game is installed, or while they are the game's own (R3)", async () => {
    const moved = await movedWorld();
    moved.server.facts = moved.free;
    await writeDeclared(moved.files.declared, declaredWorld({ ports: false }));
    const { plan } = await moved.run();
    expect(plan.gameServer?.linuxgsm).not.toHaveProperty("ports");
    expect(plan.app.publicPorts?.map((entry) => entry.port)).toEqual([2456, 2457]);

    const own = await ownWorld(40);
    expect((await own.run()).plan.gameServer?.linuxgsm?.portOffset).toBe(0);
    own.server.facts = installed(own.server.facts);
    await writeDeclared(own.deps.paths.files.declared, declaredWorld({ ports: false }));
    expect((await own.run()).plan.gameServer?.linuxgsm).not.toHaveProperty("ports");
  });

  /** {@link movedWorld}'s game installed, once an older OpsCrew let its ports go from the plan. */
  async function droppedWorld() {
    const world = await movedWorld();
    const { plan } = world;
    const { ports: _ports, portOffset: _offset, ...linuxgsm } = plan.gameServer?.linuxgsm ?? {};
    await writeArtifact(
      "plan",
      world.files.plan,
      DeployPlanSchema.parse({
        ...plan,
        app: {
          ...plan.app,
          publicPorts: [
            { port: 2456, protocol: "udp" },
            { port: 2457, protocol: "udp" },
          ],
        },
        gameServer: {
          ...plan.gameServer,
          linuxgsm,
          agent: {
            ...plan.gameServer?.agent,
            query: { ...plan.gameServer?.agent?.query, port: 2457 },
          },
        },
      }),
    );
    return { ...world, dropped: await world.planText() };
  }

  it("keeps the installed offset when the ports come back to a plan that lost them (R3)", async () => {
    const world = await droppedWorld();
    // The game's own ports are free now, and the game runs on the moved ones.
    world.server.facts = installed(world.free, [
      listener(2466, "valheim_server", "world2"),
      listener(2467, "valheim_server", "world2"),
    ]);
    const { plan } = await world.run();
    expect(plan.gameServer?.linuxgsm?.portOffset).toBe(10);
    expect(plan.app.publicPorts?.map((entry) => entry.port)).toEqual([2466, 2467]);
    expect(plan.gameServer?.agent?.query?.port).toBe(2467);
  });

  it("says what to do when the ports come back and the server doesn't show the installed ones (R3)", async () => {
    const world = await droppedWorld();
    world.server.facts = installed(world.free);
    const stopped = await failure(world.run());
    expect(stopped.message).toContain(
      "This game is installed on the server, and opscrew/plan.yaml doesn't say which ports it runs on. It has no open port now, as when it is stopped, and",
    );
    expect(stopped.hint).toContain(
      "Start the game, so OpsCrew sees its ports, then run `opscrew design` again.",
    );

    world.server.facts = installed(world.free, [listener(3000, "valheim_server", "world2")]);
    const other = await failure(world.run());
    expect(other.message).toContain("It listens on 3000/udp, which doesn't fit the ports");
    expect(other.hint).toContain("Set the ports the game uses now as `default`");
    expect(await world.planText()).toBe(world.dropped);
    expect(world.server.applies).toEqual([]);

    // Destroyed with its files kept: no player knows its ports any more, so it gets free ones.
    world.server.facts = HostFactsSchema.parse({
      ...world.free,
      linuxGsm: [{ app: "world2", unit: false, home: true }],
    });
    expect((await world.run()).plan.gameServer?.linuxgsm?.portOffset).toBe(0);
  });
});

/** A project for Hetzner, at up to 40 EUR a month, with `facts` and `declared`. */
async function hetznerProject(facts: ProjectFacts, declared?: string): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps();
  await writeFacts(deps, facts);
  await writeArtifact(
    "requirements",
    deps.paths.files.requirements,
    makeRequirements({ budgetMonthly: { amount: 40, currency: "EUR" } }),
  );
  if (declared !== undefined) await writeDeclared(deps.paths.files.declared, declared);
  return deps;
}

/** The free disk of the server type `plan` chose, from {@link euCatalog}. */
function diskOf(plan: DeployPlan): number | undefined {
  const { serverType, location } = plan.target as { serverType?: string; location?: string };
  return euCatalog().offers.find((o) => o.id === serverType && o.location === location)?.diskGb;
}

describe("design of a native game alone on its server (094 T9411)", () => {
  it("designs as before without ports or diskGb: no offset and no line of other apps", async () => {
    const deps = await hetznerProject(
      makeFacts({ name: "world2", port: 3000 }),
      "schemaVersion: 1\ngame:\n  runtime: linuxgsm\n  linuxgsm: { serverScript: vhserver }\n",
    );
    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.gameServer).toEqual({
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "vhserver" },
    });
    expect(result.plan.target).not.toHaveProperty("sharedPorts");
    expect(result.lines.some((line) => line.startsWith("Bare-metal LinuxGSM runtime"))).toBe(true);
    expect(result.lines.some((line) => line.startsWith("This game shares its server"))).toBe(false);
    expect(result.lines.some((line) => line.startsWith("Its ports:"))).toBe(false);
    expect(result.warnings).not.toContain(REACH);
    expect(diskOf(result.plan)).toBeLessThan(100);
  });

  it("orders a server with room for the game's diskGb (FR-9434)", async () => {
    const deps = await hetznerProject(
      makeFacts({ name: "world2", port: 3000 }),
      "schemaVersion: 1\ngame:\n  runtime: linuxgsm\n  linuxgsm: { serverScript: vhserver, diskGb: 100 }\n",
    );
    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.gameServer?.linuxgsm?.diskGb).toBe(100);
    expect(diskOf(result.plan)).toBeGreaterThanOrEqual(100);
  });
});

/** A world2 record with its public ports moved 10 up, as its provision writes it. */
const WORLD2: AppRecord = {
  ...secondAppRecord({ app: "world2" }),
  publicPorts: ["2466/udp", "2467/udp"],
  web: false,
};

describe("the first app's design on the server OpsCrew created for it (094 T9411, FR-9426)", () => {
  it("lists the other apps' public ports from their records as target.sharedPorts", async () => {
    const deps = await hetznerProject(staticSpaFacts());
    await runDesign(deps, { catalog: euCatalog() });
    const designed = await readArtifact("plan", deps.paths.files.plan);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...designed,
      deployment: { lastApplyAt: "2026-12-18T12:30:00.000Z" },
    });
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
    await writeFile(deps.paths.files.deployKey, "placeholder for the deploy key\n");
    let records: AppRecord[] = [WORLD2];
    const looked: string[] = [];
    const otherApps = {
      remote: (host: string): RemoteExec => ({
        host,
        run: async () => {
          throw new Error("the fake inspection should have handled this");
        },
      }),
      inspect: async (remote: RemoteExec) => {
        looked.push(remote.host);
        return createdServerFacts(records);
      },
    };

    const result = await runDesign(deps, { catalog: euCatalog(), otherApps });
    expect(looked).toEqual([SERVER_IPV4]);
    expect(result.plan.target).toMatchObject({
      sharedPorts: [
        { app: "world2", port: 2466, protocol: "udp" },
        { app: "world2", port: 2467, protocol: "udp" },
      ],
    });
    expect(await readArtifact("plan", deps.paths.files.plan)).toEqual(result.plan);

    // The game is gone: its ports go too.
    records = [];
    const after = await runDesign(deps, { catalog: euCatalog(), otherApps });
    expect(after.plan.target).not.toHaveProperty("sharedPorts");
  });

  it("refuses when another app's record holds one of its own ports, naming both, and keeps plan.yaml (FR-9427)", async () => {
    const deps = await hetznerProject(makeFacts({ name: "shop", port: 3000 }), declaredWorld());
    await runDesign(deps, { catalog: euCatalog() });
    const designed = await readArtifact("plan", deps.paths.files.plan);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...designed,
      deployment: { lastApplyAt: "2026-12-18T12:30:00.000Z" },
    });
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
    await writeFile(deps.paths.files.deployKey, "placeholder for the deploy key\n");
    const before = await readFile(deps.paths.files.plan, "utf8");
    const otherApps = {
      remote: (host: string) => shell({ host }),
      inspect: async () =>
        createdServerFacts([{ ...WORLD2, publicPorts: ["2457/udp", "2467/udp"] }]),
    };
    const error = await failure(runDesign(deps, { catalog: euCatalog(), otherApps }));
    expect(error.message).toBe(
      'This app uses a port that another app on its server has already: 2457/udp ("world2"). Only one app on a server can use a port. Nothing was changed.',
    );
    expect(error.hint).toContain("then run `opscrew design` again.");
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });
});
