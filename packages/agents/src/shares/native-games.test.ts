/**
 * Two native LinuxGSM games on one server, from design to destroy, on a fake host (feature 094,
 * T9413, SC-9403): on a server OpsCrew created for the first game, where the second one is a second
 * app, and on the user's own server. The fake keeps what each step leaves there; every step of a
 * game also runs through ssh-host's own apply on a shell that only records its scripts, so the
 * tests read what each game's steps would really touch.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type ApplyOptions,
  type ApplyResult,
  type AppRecord,
  applyHostPlan,
  type HostFacts,
  HostFactsSchema,
  type HostPlan,
  hostPlanHash,
  LINUXGSM_ETC_DIR,
  linuxGsmHomeDir,
  linuxGsmSudoersPath,
  linuxGsmUfwComment,
  linuxGsmUnitName,
  linuxGsmUser,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type Architecture, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDesign } from "../design";
import { runDestroy } from "../destroy";
import { recordOwnServerAnswers } from "../interview";
import { BEFORE, SharedServer } from "../provision/__fixtures__/second-app";
import { runProvision } from "../provision/run";
import type { ProvisionServices } from "../provision/types";
import { type HostAdapterApi, recordOwnServer } from "../shared";
import { inspectOwnServerForDesign } from "../shared/own-server-design";
import { ensureDeployKey } from "../shared/ssh-keys";
import {
  createdServerFacts,
  createProject,
  createTestPhaseDeps,
  ED25519,
  ED25519_FINGERPRINT,
  euCatalog,
  FakeDestroyGitHub,
  FakeEngine,
  FakeGitPlatform,
  FakeHostServer,
  fakeSharedCloudflare,
  freshFacts,
  makeFacts,
  makeRequirements,
  OWN_IPV4,
  OwnEngine,
  ownCloudflare,
  ownRunner,
  readyRemote,
  ScriptedApprovalHandler,
  ScriptedRunner,
  SERVER_IPV4,
  sharedServerProject,
  withOtherApp,
} from "../testing";
import { exportFacts } from "./facts";
import { joinPhase, readJoinRequest } from "./join";
import { joinRequest } from "./request";

/** The first game's app and the second's. */
const FIRST = "shop";
const SECOND = "world2";

/** The steps that are a native game's own. */
const GAME_STEPS = new Set(["linuxgsm", "game-agent"]);

/** A Valheim world's `opscrew/declared.yaml`: 2456 and 2457/udp, 2,048 MB, 8 GB and an agent. */
const VALHEIM = [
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
  "    diskGb: 8",
  "    ports:",
  "      - { name: game, protocol: udp, default: 2456, set: [{ lgsm: port }] }",
  "      - { name: query, protocol: udp, default: 2457, set: derived }",
  "  agent:",
  "    enabled: true",
  "    allowedActions: [status]",
  "    query: { protocol: a2s, port: 2457 }",
  "",
].join("\n");

/** A plan step's `<port>/<protocol>` words. */
const words = (value: unknown) =>
  String(value ?? "")
    .split(" ")
    .filter(Boolean);

/** What {@link FakeHostServer} doesn't keep of `plan`: the games, their ports and their rules. */
function withGames(before: HostFacts, after: HostFacts, plan: HostPlan): HostFacts {
  const facts = structuredClone(after);
  const { app } = plan;
  // The fake's setup writes the firewall anew: the rules for games' ports stay as they were.
  const isGame = (rule: { comment: string | null }) =>
    /^opscrew-(?:public|game)-port\b/.test(rule.comment ?? "");
  let rules = [
    ...facts.firewall.ufwRules.filter((rule) => !isGame(rule)),
    ...before.firewall.ufwRules.filter(isGame),
  ];
  let games = [...(facts.linuxGsm ?? [])];
  let users = [...(facts.linuxGsmUsers ?? [])];
  let agents = [...(facts.nativeGameAgents ?? [])];
  for (const step of plan.steps) {
    if (step.state !== "change") continue;
    const { params } = step;
    if (step.id === "app-record" && plan.purpose === "setup") {
      facts.apps = facts.apps.map((item) =>
        item.name !== app || item.record === null
          ? item
          : {
              ...item,
              record: {
                ...item.record,
                ...(params.publicPorts === undefined
                  ? {}
                  : { publicPorts: words(params.publicPorts) }),
                ...(params.loopbackPorts === undefined
                  ? {}
                  : { loopbackPorts: words(params.loopbackPorts) }),
                ...(params.web === false ? { web: false as const } : {}),
              },
            },
      );
    }
    if (step.id === "ufw") {
      const gone = new Set(words(params.publicPortRemove).map((port) => `allow ${port}`));
      rules = [
        ...rules.filter((rule) => rule.comment !== "opscrew-public-port" || !gone.has(rule.rule)),
        ...words(params.publicPortAdd).map((port) => ({
          rule: `allow ${port}`,
          comment: "opscrew-public-port",
        })),
      ];
    }
    if (step.id === "game-agent") {
      agents = agents.filter((name) => name !== app);
      if (params.remove !== true) agents.push(app);
    }
    if (step.id !== "linuxgsm") continue;
    rules = rules.filter((rule) => rule.comment !== linuxGsmUfwComment(app));
    if (params.remove === true) continue;
    games = [...games.filter((game) => game.app !== app), { app, unit: true, home: true }];
    users = [...new Set([...users, linuxGsmUser(app)])];
    rules.push(
      ...words(params.ufwPublicPorts).map((port) => ({
        rule: `allow ${port}`,
        comment: linuxGsmUfwComment(app),
      })),
    );
  }
  return HostFactsSchema.parse({
    ...facts,
    firewall: { ...facts.firewall, ufwRules: rules },
    linuxGsm: games.length > 0 ? games : undefined,
    linuxGsmUsers: users.length > 0 ? users : undefined,
    nativeGameAgents: agents.length > 0 ? agents : undefined,
  });
}

/** Everything ssh-host sends to the server for the game's own steps of `plan`, in order. */
async function gameScripts(plan: HostPlan, options: ApplyOptions): Promise<string | undefined> {
  const { otherApps: _otherApps, ...rest } = plan;
  const steps = plan.steps.filter((step) => step.state === "change" && GAME_STEPS.has(step.id));
  if (steps.length === 0) return undefined;
  const game: HostPlan = { ...rest, steps };
  const sent: string[] = [];
  const remote: RemoteExec = {
    host: "server",
    run: async (command, run) => {
      sent.push(command, run?.input ?? "");
      const stdout = command.includes("opscrew-host: privilege") ? "root\n" : "";
      const config = configIn(`${command}\n${run?.input ?? ""}`);
      return { exitCode: 0, stdout: `${stdout}${config}`, stderr: config };
    },
  };
  await applyHostPlan(remote, game, {
    ...options,
    approvedHash: hostPlanHash(game),
    verifyLogin: async () => true,
  });
  return sent.join("\n");
}

/** One host plan the server got, with the scripts of its game steps. */
interface Applied {
  plan: HostPlan;
  scripts: string | undefined;
}

/** The server of the games: `base` with what {@link withGames} keeps. */
class GameServer implements HostAdapterApi {
  readonly applied: Applied[] = [];
  constructor(readonly base: FakeHostServer) {}

  get facts(): HostFacts {
    return this.base.facts;
  }

  // Bound: provision passes the two on by themselves.
  readonly inspect = (remote: RemoteExec): Promise<HostFacts> => this.base.inspect(remote);

  readonly apply = async (
    remote: RemoteExec,
    plan: HostPlan,
    options: ApplyOptions,
  ): Promise<ApplyResult> => {
    const before = this.base.facts;
    const result = await this.base.apply(remote, plan, options);
    this.base.facts = withGames(before, this.base.facts, plan);
    this.applied.push({ plan, scripts: await gameScripts(plan, options) });
    return result;
  };

  /** The host plans of the app `name`, in order. */
  of(name: string): Applied[] {
    return this.applied.filter(({ plan }) => plan.app === name);
  }

  /** Everything the server holds of the app `name`. */
  parts(name: string) {
    const { facts } = this;
    const record = facts.apps.find((app) => app.name === name)?.record;
    const ports = new Set((record?.publicPorts ?? []).map((port) => `allow ${port}`));
    return {
      record,
      game: facts.linuxGsm?.find((game) => game.app === name),
      user: facts.linuxGsmUsers?.includes(linuxGsmUser(name)) === true,
      agent: facts.nativeGameAgents?.includes(name) === true,
      folders: facts.dirs.filter((dir) => dir.path.endsWith(`/${name}`)),
      rules: facts.firewall.ufwRules.filter(
        (rule) =>
          rule.comment === linuxGsmUfwComment(name) ||
          (rule.comment === "opscrew-public-port" && ports.has(rule.rule)),
      ),
    };
  }
}

/** The password players type to join, as the owner wrote it into the game's own config. */
const WORLD_PASSWORD = fakeSecret("generic-password", "native-games-world");

/** The line of the game's own config a script that reads the config gets, and how often it did. */
const gameConfig = { line: `serverpassword="${WORLD_PASSWORD}"\n`, served: 0 };

/** {@link gameConfig}'s line when `script` reads the game's own LinuxGSM config, else nothing. */
function configIn(script: string): string {
  if (!script.includes("config-lgsm")) return "";
  gameConfig.served += 1;
  return gameConfig.line;
}

/** What the server answers when asked for its proxy: none, since no app there serves the web. */
const NO_EDGE = "opscrew-edge-read 1\nproxy=none\n--origin--\n--site--\n--end--\n";
const readsEdge = (command: string | undefined) =>
  command?.includes("opscrew-edge-read 1") === true;

/** {@link readyRemote} on a server without a proxy. */
function gameRemote(host: string): RemoteExec {
  const ready = readyRemote(host);
  return {
    host,
    run: async (command, options) => {
      if (readsEdge(command)) return { exitCode: 0, stdout: NO_EDGE, stderr: "" };
      const answer = await ready.run(command, options);
      const config = configIn(`${command}\n${options?.input ?? ""}`);
      return { ...answer, stdout: `${answer.stdout}${config}` };
    },
  };
}

/** Real git without its network, a server without a proxy over `ssh`, and `ssh-keyscan` answering {@link ED25519} however it's asked. */
function runner(): ScriptedRunner {
  const own = ownRunner();
  return new ScriptedRunner(async (command, args, options) => {
    if (command === "git" && args.includes("ls-remote")) {
      return { exitCode: 128, stdout: "", stderr: "no network in tests" };
    }
    if (command === "ssh" && readsEdge(args.at(-1))) {
      return { exitCode: 0, stdout: NO_EDGE, stderr: "" };
    }
    if (command === "ssh-keyscan" && !args.includes("-p")) {
      const stdout = `${args[args.length - 1]} ssh-ed25519 ${ED25519}\n`;
      return { exitCode: 0, stdout, stderr: "" };
    }
    const answer = await own.run(command, args, options);
    if (command !== "ssh") return answer;
    const config = configIn(`${args.join(" ")}\n${options?.input ?? ""}`);
    return { ...answer, stdout: `${answer.stdout}${config}` };
  });
}

/** The computer both games' repositories are on: one OpsCrew home and a fake cloud token. */
async function computer() {
  return {
    home: await mkdtemp(join(tmpdir(), "opscrew-native-games-")),
    cloudToken: fakeSecret("generic-password", "native-games-cloud"),
  };
}

type Computer = Awaited<ReturnType<typeof computer>>;

/** The Valheim world `name` in a git project of its own, analysed and declared, not designed. */
async function world(
  name: string,
  at: Computer,
  provider: "hetzner" | "own",
  origin = `https://github.com/example/${name}.git`,
) {
  const project = await createProject();
  await rm(join(project.root, "opscrew", "plan.yaml"));
  await project.git(project.root, "remote", "set-url", "origin", origin);
  const handler = new ScriptedApprovalHandler(() => true);
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: join(at.home, "user"),
    OPSCREW_HOME: at.home,
    HCLOUD_TOKEN: at.cloudToken,
  };
  delete env.TF_VAR_server_ipv4;
  delete env.TF_VAR_server_ipv6;
  const deps = await createTestPhaseDeps({
    root: project.root,
    env,
    runner: runner(),
    approvalHandler: handler,
    interactive: false,
  });
  const { files } = deps.paths;
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-12-18T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: makeFacts({ name, port: 3000 }),
    summary: "A game.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", files.architecture, architecture);
  const requirements = makeRequirements({ budgetMonthly: { amount: 40, currency: "EUR" } });
  const { region: _region, ...ownRequirements } = requirements;
  await writeArtifact(
    "requirements",
    files.requirements,
    provider === "own" ? { ...ownRequirements, provider } : requirements,
  );
  await mkdir(dirname(files.declared), { recursive: true });
  await writeFile(files.declared, VALHEIM);
  return { ...project, name, deps, handler, github: new FakeDestroyGitHub() };
}

type World = Awaited<ReturnType<typeof world>>;

/** Merges the deployment files provision committed, as the user does: each run's own branch. */
async function merged(w: World): Promise<void> {
  await w.git(w.root, "checkout", "-q", "main");
  const setup = ["branch", "--format=%(refname:short)", "--list", "opscrew/deploy-setup*"];
  const branches = (await w.git(w.root, ...setup)).split("\n").filter(Boolean);
  expect(branches.length).toBeGreaterThan(0);
  for (const branch of branches) await w.git(w.root, "merge", "-q", branch.trim());
}

/** The services both kinds of server share. */
const shared = (w: World, server: GameServer) => ({
  github: w.github,
  tcpConnect: async () => true,
  sleep: async () => undefined,
  remote: gameRemote,
  own: { host: server, homeDir: join(w.deps.paths.homeDir, "user") },
  sharedCloudflare: fakeSharedCloudflare(),
});

/** The provision services of a world on a server it reaches as its own (a second app's too). */
function ownServices(w: World, server: GameServer, ipv4: string) {
  const engine = new OwnEngine([], {
    server_ipv4: ipv4,
    server_ipv6: null,
    url: null,
    servers: { own: { ipv4, ipv6: null } },
  });
  return { ...shared(w, server), engine: async () => engine, cloudflare: ownCloudflare() };
}

/** Destroys `w`, keeping its data. */
function destroy(w: World, services: ReturnType<typeof ownServices>) {
  return runDestroy(w.deps, {
    services: {
      engine: services.engine,
      github: w.github,
      cloudflare: { verifyToken: async () => ({ ok: true, message: "ok" }) },
      own: services.own,
      sharedCloudflare: services.sharedCloudflare,
    },
    confirm: async () => true,
  });
}

/**
 * The app `name`'s own user, folders, units, helpers, credentials, backups, marker and rule, and
 * nothing else: each of these forms names one app.
 */
function namesOf(name: string): RegExp {
  return new RegExp(
    [
      `gamesrv-${name}\\b`,
      `gamesrv/${name}\\b`,
      `opscrew-linuxgsm-[a-z]+-${name}\\b`,
      `game-agent[-/]${name}\\b`,
      `/srv/(?:apps|data)/${name}\\b`,
      `opscrew-game-port ${name}\\b`,
    ].join("|"),
  );
}

/** Commands that hit every game on the server without naming one, so {@link namesOf} misses them. */
const HITS_EVERY_GAME = [
  /\bufw\b[^\n;|&]*\b(?:reset|disable)\b/,
  /\b(?:iptables|ip6tables)\b[^\n;|&]*\s(?:-F|--flush)\b/,
  /\bnft\s+flush\b/,
  /\bkillall\b/,
  /\b(?:opscrew-)?(?:gamesrv|game-agent|linuxgsm)-\*/,
  /\/(?:gamesrv|game-agent|opscrew-game-agent|srv\/apps|srv\/data)\/\*/,
  /\brm\s[^\n;|&]*\/(?:srv(?:\/(?:gamesrv|apps|data))?|etc\/opscrew(?:\/(?:gamesrv|game-agent))?|var\/lib\/opscrew-game-agent)\/?["']?(?=\s|$|[;|&])/m,
  /\bsystemctl\s[^\n;|&]*\b(?:stop|disable|kill|mask|restart)\b[^\n;|&]*\*/,
];

/**
 * No step of `name`'s host plans, and no script of its game's, names a part of `other`, and no
 * script of its game's hits every game there.
 */
function expectApart(server: GameServer, name: string, other: string): void {
  const plans = server.of(name);
  expect(plans.length).toBeGreaterThan(0);
  for (const { plan, scripts } of plans) {
    for (const step of plan.steps) expect(JSON.stringify(step)).not.toMatch(namesOf(other));
    // A game's own steps don't even say the other app's name.
    expect(scripts ?? "").not.toMatch(new RegExp(`\\b${other}\\b`));
    for (const command of HITS_EVERY_GAME) expect(scripts ?? "").not.toMatch(command);
  }
}

/** The scripts that installed `name`'s game name each of its own parts. */
function expectOwnParts(server: GameServer, name: string, ufwRule: boolean): void {
  const install = server
    .of(name)
    .find(({ plan }) =>
      plan.steps.some((step) => step.id === "linuxgsm" && step.params.remove !== true),
    );
  for (const own of [
    linuxGsmUser(name),
    linuxGsmHomeDir(name),
    linuxGsmUnitName(name),
    linuxGsmSudoersPath(name),
    `opscrew-game-agent-${name}.service`,
    `/etc/opscrew/game-agent/${name}`,
    `/var/lib/opscrew-game-agent/${name}`,
    `${LINUXGSM_ETC_DIR}/${name}.installing`,
    ...(ufwRule ? [linuxGsmUfwComment(name)] : []),
  ]) {
    expect(install?.scripts).toContain(own);
  }
}

/**
 * No secret of this computer is in what the worlds said, asked, recorded, saved or committed, nor
 * in a host plan: the cloud token, each world's private deploy key, and the password in the game's
 * own config, which the server did hand to the scripts that read it.
 */
async function expectNoSecret(at: Computer, server: GameServer, ...worlds: World[]) {
  expect(gameConfig.served).toBeGreaterThan(0);
  const secrets = [at.cloudToken, WORLD_PASSWORD];
  const seen = [JSON.stringify(server.applied.map(({ plan }) => plan))];
  for (const w of worlds) {
    const { deps } = w;
    secrets.push(await readFile(deps.paths.files.deployKey, "utf8"));
    const plans = deps.paths.files.plansDir;
    const saved = await readdir(plans).catch(() => [] as string[]);
    seen.push(
      deps.reporter.text(),
      JSON.stringify(deps.audit.entries),
      JSON.stringify(w.handler.requests),
      JSON.stringify(w.github.pulls),
      await readFile(deps.paths.files.plan, "utf8"),
      await w.git(w.root, "log", "-p", "--all"),
      ...(await Promise.all(saved.map((file) => readFile(join(plans, file), "utf8")))),
    );
  }
  const text = seen.join("\n");
  for (const secret of secrets) {
    const lines = secret.split("\n").filter((line) => line.length > 20 && !line.startsWith("--"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(text.includes(line)).toBe(false);
  }
}

/** The first world designed and provisioned on a Hetzner server OpsCrew created for it. */
async function createdWorld() {
  const at = await computer();
  const facts = createdServerFacts();
  const server = new GameServer(
    new SharedServer(
      HostFactsSchema.parse({
        ...facts,
        memoryBytes: 8 * 1024 ** 3,
        deployUser: { groups: ["deploy", "docker"], keys: [...BEFORE] },
      }),
    ),
  );
  const first = await world(FIRST, at, "hetzner");
  const otherApps = { remote: gameRemote, inspect: async () => server.facts };
  const engine = new FakeEngine();
  const services: ProvisionServices = {
    ...shared(first, server),
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    serverHost: server,
    otherApps,
  };
  const design = () => runDesign(first.deps, { catalog: euCatalog(), otherApps });
  await design();
  await runProvision(first.deps, { services });
  await merged(first);
  return { at, server, first, design, services };
}

/** The second world beside {@link createdWorld}'s, designed. */
async function besideFirst(c: Awaited<ReturnType<typeof createdWorld>>) {
  const second = await world(SECOND, c.at, "own");
  const { deps } = second;
  const key = await ensureDeployKey(deps.paths, deps.redactor);
  await recordOwnServer(deps.paths, {
    host: SERVER_IPV4,
    port: 22,
    user: "deploy",
    agent: false,
    keyPath: key.privateKeyFile,
    shares: { root: c.first.root, environment: "prod" },
  });
  const ownServer = await inspectOwnServerForDesign(deps, {
    services: { host: c.server, remote: (connection) => gameRemote(connection.host) },
  });
  const designed = await runDesign(deps, { ownServer });
  return { second, designed, services: ownServices(second, c.server, SERVER_IPV4) };
}

describe("the commands that hit every game (N1)", () => {
  const hits = (script: string) => HITS_EVERY_GAME.some((command) => command.test(script));

  it.each([
    "ufw --force reset",
    "ufw disable",
    "iptables -F",
    "nft flush ruleset",
    "killall valheim_server.x86_64",
    'systemctl stop "opscrew-gamesrv-*"',
    "systemctl disable --now 'opscrew*'",
    "rm -rf /srv/gamesrv",
    'rm -rf --one-file-system -- "/srv/gamesrv/"',
    "rm -rf /srv/gamesrv/*",
    "rm -rf /etc/opscrew/game-agent && true",
  ])("catches %s", (script) => {
    expect(hits(script)).toBe(true);
  });

  it.each([
    'ufw --force delete allow "$r" >/dev/null',
    "systemctl stop opscrew-gamesrv-world2.service",
    "rm -rf --one-file-system -- /srv/gamesrv/world2",
    'pkill -KILL -u "$GAME_USER"',
  ])("passes %s", (script) => {
    expect(hits(script)).toBe(false);
  });
});

describe.skipIf(!findExecutable("git"))(
  "two native games on a server OpsCrew created (094)",
  () => {
    it("runs both apart from each other, opens the second's ports, and removes it without touching the first", async () => {
      const c = await createdWorld();
      const { server, first } = c;
      expect(server.parts(FIRST).rules.map((rule) => rule.rule)).toEqual([
        "allow 2456/udp",
        "allow 2457/udp",
      ]);

      const { second, designed, services } = await besideFirst(c);
      expect(designed.plan.gameServer?.linuxgsm?.portOffset).toBe(10);
      expect(designed.plan.app.publicPorts?.map((entry) => entry.port)).toEqual([2466, 2467]);
      await runProvision(second.deps, { services });
      await merged(second);
      expect(server.parts(SECOND)).toMatchObject({
        record: { publicPorts: ["2466/udp", "2467/udp"], web: false, shares: { app: FIRST } },
        game: { unit: true, home: true },
        user: true,
      });
      expect(server.parts(SECOND).rules.map((rule) => rule.rule)).toEqual([
        "allow 2466/udp",
        "allow 2467/udp",
      ]);
      // Its last line says how the first app's cloud firewall opens them.
      expect(second.deps.reporter.text()).toContain(
        "its plan then lists 2466/udp and 2467/udp in target.sharedPorts, and the firewall opens them.",
      );

      // The first app's design lists them, and its provision opens them.
      const listed = (await c.design()).plan;
      expect(listed.target).toMatchObject({
        sharedPorts: [
          { app: SECOND, port: 2466, protocol: "udp" },
          { app: SECOND, port: 2467, protocol: "udp" },
        ],
      });
      await runProvision(first.deps, { services: c.services });
      await merged(first);
      const variables = await readFile(
        join(first.root, listed.infra.dir, "terraform.tfvars.json"),
        "utf8",
      );
      expect(JSON.parse(variables).public_ports).toEqual(
        [2456, 2457, 2466, 2467].map((port) => ({ port, protocol: "udp" })),
      );

      // Isolation (SC-9403): each game's steps name only its own parts.
      expectOwnParts(server, FIRST, true);
      expectOwnParts(server, SECOND, true);
      expectApart(server, FIRST, SECOND);
      expectApart(server, SECOND, FIRST);

      // The second's removal leaves every part of the first, and closes only its own ports.
      const kept = server.parts(FIRST);
      const result = await destroy(second, services);
      expect(server.parts(FIRST)).toEqual(kept);
      expect(server.parts(SECOND)).toMatchObject({ agent: false, rules: [] });
      // At most a record that its data is kept, which holds no port.
      expect(server.parts(SECOND).record?.state).not.toBe("active");
      expect(server.parts(SECOND).record?.publicPorts).toBeUndefined();
      expect(server.parts(SECOND).game?.unit).not.toBe(true);
      expect(server.facts.deployUser?.keys).toEqual(BEFORE);
      expectApart(server, SECOND, FIRST);
      expect(result.remaining.join("\n")).toContain(
        `2466/udp and 2467/udp are still open in the firewall of "${FIRST}"'s server`,
      );
      expect((await c.design()).plan.target).not.toHaveProperty("sharedPorts");

      await expectNoSecret(c.at, server, first, second);
    });

    it("lets a second game whose repository is on GitLab join from its request (102)", async () => {
      const c = await createdWorld();
      const { server, first } = c;
      const token = fakeSecret("gitlab-token");
      const origin = `https://oauth2:${token}@gitlab.com/example/games/${SECOND}.git`;
      const second = await world(SECOND, c.at, "own", origin);
      const { deps } = second;
      const { paths } = deps;
      await recordOwnServer(paths, {
        host: SERVER_IPV4,
        port: 22,
        user: "deploy",
        agent: false,
        keyPath: paths.files.deployKey,
        shares: { facts: await exportFacts(first.deps) },
        hostKey: ED25519_FINGERPRINT,
        joined: true,
      });
      const request = readJoinRequest(JSON.stringify(await joinRequest(deps)), "--request");
      const repository = `https://gitlab.com/example/games/${SECOND}`;
      expect(request).toMatchObject({ app: SECOND, repository });
      const joined = await joinPhase(first.deps, request, {
        services: { remote: gameRemote, host: server },
      });
      expect(joined.applied).toBe(true);

      const ownServer = await inspectOwnServerForDesign(deps, {
        services: { host: server, remote: (connection) => gameRemote(connection.host) },
      });
      // The game's agent needs GitHub Actions, so a game on another platform runs without it.
      await expect(runDesign(deps, { ownServer })).rejects.toMatchObject({
        code: "INVALID_INPUT",
        hint: expect.stringContaining("remove game.agent"),
      });
      await writeFile(paths.files.declared, VALHEIM.slice(0, VALHEIM.indexOf("  agent:")));
      const { plan } = await runDesign(deps, { ownServer });
      expect(plan.cicd).toMatchObject({ provider: "gitlab-ci", registry: "gitlab-registry" });
      const gitPlatform = Object.assign(new FakeGitPlatform(), {
        restrictPipelineVariables: async () => undefined,
      }).client;
      await runProvision(deps, {
        services: { ...ownServices(second, server, SERVER_IPV4), github: null, gitPlatform },
      });
      expect(server.parts(SECOND)).toMatchObject({
        record: { repository, shares: { app: FIRST }, web: false },
        game: { unit: true, home: true },
      });

      // Joined again after its own provision: the same repository, so the plan has no finding.
      const planned = await joinPhase(first.deps, request, {
        planOnly: true,
        services: { remote: gameRemote, host: server },
      });
      expect(planned.plan.findings).toEqual([]);
      const said = JSON.stringify([
        request,
        server.applied.map((applied) => applied.plan),
        ...[first, second].map((w) => [
          w.deps.reporter.text(),
          w.deps.audit.entries,
          w.handler.requests,
        ]),
      ]);
      expect(said).not.toContain(token);
    });

    it("refuses the second game before any change once the server is too small for it", async () => {
      const c = await createdWorld();
      const { second, services } = await besideFirst(c);
      const { server } = c;
      server.base.facts = HostFactsSchema.parse({ ...server.facts, memoryBytes: 4 * 1024 ** 3 });
      const before = server.applied.length;
      await expect(runProvision(second.deps, { services })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(/4096 MB of memory.*Nothing was changed\.$/s),
      });
      expect(server.applied).toHaveLength(before);
      expect(server.parts(SECOND).record).toBeUndefined();
    });

    it("refuses a game beside a first app behind Cloudflare's proxy, before plan.yaml is written", async () => {
      // The first app, a web app at shop.example.com, and its login are in this OpsCrew home.
      const { ref, deps: owner } = await sharedServerProject();
      const at = { ...(await computer()), home: owner.paths.homeDir };
      const second = await world(SECOND, at, "own");
      const { deps } = second;
      const key = await ensureDeployKey(deps.paths, deps.redactor);
      await recordOwnServer(deps.paths, {
        host: SERVER_IPV4,
        port: 22,
        user: "deploy",
        agent: false,
        keyPath: key.privateKeyFile,
        shares: ref,
      });
      const facts = HostFactsSchema.parse({ ...createdServerFacts(), memoryBytes: 16 * 1024 ** 3 });
      const server = new GameServer(new SharedServer(facts));
      const design = async () => {
        const ownServer = await inspectOwnServerForDesign(deps, {
          services: { host: server, remote: (connection) => gameRemote(connection.host) },
        });
        return runDesign(deps, { ownServer });
      };
      await expect(design()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(
          `This app can't run beside "${FIRST}" on its server: The OpsCrew app "${FIRST}" on this server is served behind Cloudflare's proxy`,
        ),
      });
      await expect(readFile(deps.paths.files.plan, "utf8")).rejects.toThrow();
      expect(server.applied).toEqual([]);
    });
  },
);

/** The world `name` on the user's own server, designed; `provision` runs next. */
async function onOwnServer(name: string, at: Computer, server: GameServer) {
  const w = await world(name, at, "own");
  await recordOwnServerAnswers(w.deps.paths, {
    host: OWN_IPV4,
    port: 22,
    user: "root",
    agent: true,
    reachable: true,
    serve: "dns-only",
  });
  const ownServer = await inspectOwnServerForDesign(w.deps, {
    hostKey: ED25519_FINGERPRINT,
    services: { host: server },
  });
  const designed = await runDesign(w.deps, { ownServer });
  const services = ownServices(w, server, OWN_IPV4);
  const provision = () => runProvision(w.deps, { services, hostKey: ED25519_FINGERPRINT });
  return { w, designed, services, provision };
}

describe.skipIf(!findExecutable("git"))("two native games on the user's own server (094)", () => {
  it("runs both without a domain, apart from each other, and removes the first without touching the second", async () => {
    const at = await computer();
    const server = new GameServer(new FakeHostServer(freshFacts({ memoryGb: 8 })));
    const one = await onOwnServer(FIRST, at, server);
    expect(one.designed.plan.gameServer?.linuxgsm?.portOffset).toBe(0);
    await one.provision();
    await merged(one.w);
    const two = await onOwnServer(SECOND, at, server);
    expect(two.designed.plan.gameServer?.linuxgsm?.portOffset).toBe(10);
    await two.provision();
    await merged(two.w);

    const rules = (name: string) => server.parts(name).rules.map((rule) => rule.rule);
    expect(rules(FIRST)).toEqual(["allow 2456/udp", "allow 2457/udp"]);
    expect(rules(SECOND)).toEqual(["allow 2466/udp", "allow 2467/udp"]);
    for (const name of [FIRST, SECOND]) {
      expect(server.parts(name)).toMatchObject({
        record: { hostnames: [], web: false },
        game: { unit: true, home: true },
        user: true,
      });
      expectOwnParts(server, name, false);
    }
    expectApart(server, FIRST, SECOND);
    expectApart(server, SECOND, FIRST);

    const kept = server.parts(SECOND);
    await destroy(one.w, one.services);
    expect(server.parts(SECOND)).toEqual(kept);
    expect(server.parts(FIRST).agent).toBe(false);
    expect(server.parts(FIRST).game?.unit).not.toBe(true);
    expect(server.facts.firewall.ufwRules.map((rule) => rule.rule)).not.toContain("allow 2456/udp");
    expectApart(server, FIRST, SECOND);

    await expectNoSecret(at, server, one.w, two.w);
  });

  it("refuses a game beside an app behind Cloudflare's proxy, before any change", async () => {
    const at = await computer();
    const facts = withOtherApp({ facts: freshFacts({ memoryGb: 8 }) });
    const [blog] = facts.apps;
    const record: AppRecord = { ...(blog?.record as AppRecord), access: "web-filter" };
    const server = new GameServer(
      new FakeHostServer(HostFactsSchema.parse({ ...facts, apps: [{ name: record.app, record }] })),
    );
    const game = await onOwnServer(SECOND, at, server);
    await expect(game.provision()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        `The OpsCrew app "${record.app}" on this server is served behind Cloudflare's proxy`,
      ),
    });
    expect(server.applied).toEqual([]);
    expect(await readArtifact("plan", game.w.deps.paths.files.plan)).toEqual(game.designed.plan);
  });
});
