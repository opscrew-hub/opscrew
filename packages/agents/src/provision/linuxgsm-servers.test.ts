import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import {
  type ApplyOptions,
  type ApplyResult,
  type HostFacts,
  type HostPlan,
  hostPlanHash,
  planLinuxGsm,
  renderLinuxGsmUnit,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { nativeRemoteServices, TOOLS } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { allocateNetwork } from "../network";
import { withNetwork } from "../network/__fixtures__/plans";
import type { HostAdapterApi } from "../shared";
import { recordGeneratedEntries } from "../shared/app-secrets";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import { recordOwnServer, updateServerAddresses } from "../shared/server-record";
import {
  createProject,
  createTestPhaseDeps,
  ED25519,
  ED25519_FINGERPRINT,
  FakeEngine,
  FakeGitHub,
  FakeHostServer,
  fakeSharedCloudflare,
  OWN_IPV4,
  OwnEngine,
  ownCloudflare,
  ownRunner,
  PUBLIC_CHANGES,
  publicOutputs,
  readyRemote,
  ScriptedApprovalHandler,
  ScriptedRunner,
  SERVER_IPV4,
  testKeyMaker,
} from "../testing";
import { noOtherApps } from "../testing/other-apps";
import {
  cloudServerFacts,
  DATA_IPV4,
  GAME_SERVICES,
  type NativeGame,
  type NativeHost,
  nativeServersOutputs,
  nativeServersPlan,
  OWN_DATA_IPV4,
  OWN_DATA_SSH_PORT,
  ownDataFacts,
  ownGameHostFacts,
} from "./__fixtures__/native-servers";
import { cloudLinuxGsmPlan } from "./linuxgsm";
import { followingPlans } from "./more-plans";
import { runProvision } from "./run";
import type { ProvisionServices } from "./types";

/** One host apply, with the server's address. */
interface Apply {
  host: string;
  plan: HostPlan;
  options: ApplyOptions;
}

/**
 * A host adapter over servers by address: each inspects as its facts say and records its applies
 * (in `events` too, after the approvals the handler records there), refusing a plan whose approved
 * hash isn't its own.
 */
function hostsByAddress(
  facts: Record<string, HostFacts>,
  fallback: () => HostFacts,
  events: string[],
) {
  const applies: Apply[] = [];
  const servers = new Map<string, FakeHostServer>();
  const server = (host: string) => {
    let found = servers.get(host);
    if (found === undefined) {
      found = new FakeHostServer(facts[host] ?? fallback());
      servers.set(host, found);
    }
    return found;
  };
  const adapter: HostAdapterApi = {
    inspect: (remote: RemoteExec) => server(remote.host).inspect(remote),
    async apply(remote: RemoteExec, plan: HostPlan, options: ApplyOptions): Promise<ApplyResult> {
      const result = await server(remote.host).apply(remote, plan, options);
      events.push(`apply ${hostPlanHash(plan)}`);
      applies.push({ host: remote.host, plan, options });
      return result;
    },
  };
  return { adapter, applies };
}

/**
 * Real git, `ssh` that works, and `ssh-keyscan` answering with {@link ED25519}: on port 22 as a
 * server OpsCrew created presents it, elsewhere named `[host]:port` as for the user's own.
 */
function keyscanRunner(): ScriptedRunner {
  const own = ownRunner();
  return new ScriptedRunner(async (command, args, options) => {
    if (command === "ssh-keyscan" && !args.includes("-p")) {
      const stdout = `${args[args.length - 1]} ssh-ed25519 ${ED25519}\n`;
      return { exitCode: 0, stdout, stderr: "" };
    }
    return own.run(command, args, options);
  });
}

/**
 * A project for the native game `game` on `host` (or `plan`), with its network's keys on this
 * computer: at Hetzner the engine creates both servers; owned, both servers' logins and host keys
 * are recorded. Every approval asked and every host plan applied is in `events`, in order.
 */
async function setup(host: NativeHost, game: NativeGame, plan?: DeployPlan) {
  const fixture = nativeServersPlan({ host, game });
  const project = await createProject(plan ?? fixture.plan);
  const github = new FakeGitHub();
  const events: string[] = [];
  const handler = new ScriptedApprovalHandler((request) => {
    events.push(`approve ${request.planHash ?? request.kind}`);
    return true;
  });
  const own = host === "own";
  const env: Record<string, string | undefined> = {
    ...process.env,
    OPSCREW_HOME: join(project.root, ".home-opscrew"),
  };
  delete env.TF_VAR_server_ipv4;
  delete env.TF_VAR_server_ipv6;
  const deps = await createTestPhaseDeps({
    root: project.root,
    env,
    runner: keyscanRunner(),
    approvalHandler: handler,
  });
  await recordGeneratedEntries(deps, "network", fixture.privateKeys);
  const hosts = hostsByAddress(
    own ? { [OWN_IPV4]: ownGameHostFacts(), [OWN_DATA_IPV4]: ownDataFacts() } : {},
    cloudServerFacts,
    events,
  );
  const engine = own
    ? new OwnEngine(PUBLIC_CHANGES, publicOutputs())
    : new FakeEngine({ outputs: nativeServersOutputs() });
  const services: ProvisionServices = {
    engine: async () => engine,
    provider: {
      configured: true,
      verify: async () => {
        events.push("provider");
        return { ok: true, message: "ok" };
      },
    },
    github,
    tcpConnect: async () => true,
    remote: readyRemote,
    sleep: async () => undefined,
    sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
    serverHost: hosts.adapter,
    own: { host: hosts.adapter },
    ...(own ? { cloudflare: ownCloudflare() } : {}),
  };
  if (own) {
    await recordOwnServer(deps.paths, {
      host: OWN_IPV4,
      port: 22,
      user: "root",
      agent: true,
      reachable: true,
    });
    await updateServerAddresses(deps.paths, (current) => ({
      ...current,
      servers: { data: { ipv4: OWN_DATA_IPV4 } },
      ownServers: {
        data: {
          host: OWN_DATA_IPV4,
          port: OWN_DATA_SSH_PORT,
          user: "root",
          agent: true,
          hostKey: ED25519_FINGERPRINT,
        },
      },
    }));
  }
  return { ...project, ...fixture, deps, github, handler, services, hosts, engine, events };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/**
 * Everything the run printed, kept or published: the reporter, the audit log, the saved plans, the
 * committed files, the commit messages and the pull requests.
 */
async function everything(s: Setup): Promise<string> {
  const plans = s.deps.paths.files.plansDir;
  const saved = await Promise.all(
    (await readdir(plans)).map((name) => readFile(join(plans, name), "utf8")),
  );
  const files = (await s.git(s.root, "ls-tree", "-r", "--name-only", "HEAD")).split("\n");
  const committed = await Promise.all(
    files.filter((f) => f !== "").map((f) => readFile(join(s.root, f), "utf8").catch(() => "")),
  );
  return [
    s.deps.reporter.text(),
    JSON.stringify(s.deps.audit.entries),
    ...saved,
    ...committed,
    await s.git(s.root, "log", "--format=%B"),
    ...s.github.pulls.map((p) => `${p.title}\n${p.body}`),
  ].join("\n");
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * The plan's LinuxGSM step as one host without the ordering would have it: on a server OpsCrew
 * created, the step opens the game's public ports in ufw too (094, Q4).
 */
function unordered(plan: DeployPlan): HostPlan {
  const lgsm = plan.gameServer?.linuxgsm;
  if (lgsm === undefined) throw new Error("not a native game");
  const ufwPublicPorts =
    plan.target.provider === "own"
      ? []
      : (plan.app.publicPorts ?? []).map((entry) => `${entry.port}/${entry.protocol}`);
  return planLinuxGsm({
    app: plan.app.name,
    enabled: true,
    serverScript: lgsm.serverScript,
    aptPackages: lgsm.aptPackages,
    memoryMb: lgsm.memoryMb,
    cpuQuotaPercent: lgsm.cpuQuotaPercent,
    linuxgsmUrl: TOOLS.linuxgsm.url,
    linuxgsmSha256: TOOLS.linuxgsm.sha256,
    ...(ufwPublicPorts.length > 0 ? { ufwPublicPorts } : {}),
  });
}

/** `plan` on its game host alone: no extra servers, no network, every service beside the game. */
function oneHost(plan: DeployPlan): DeployPlan {
  const { servers: _servers, network: _network, ...rest } = plan;
  return DeployPlanSchema.parse({
    ...rest,
    services: plan.services.map(({ server: _server, ...service }) => service),
  });
}

const LAYOUTS: [NativeHost, NativeGame][] = [
  ["hetzner", "armarserver"],
  ["hetzner", "mcserver"],
  ["own", "armarserver"],
  ["own", "mcserver"],
];

describe("the LinuxGSM step of a native game with services on another server (093, D5)", () => {
  it.each(LAYOUTS)("%s, %s: starts the game after the private network", (host, game) => {
    const { plan } = nativeServersPlan({ host, game });
    const step = cloudLinuxGsmPlan(plan, undefined)?.steps[0];
    expect(step?.params.afterPrivateNetwork).toBe(true);
    const unit = renderLinuxGsmUnit({
      app: plan.app.name,
      serverScript: game,
      afterPrivateNetwork: true,
    });
    expect(unit).toContain("Wants=wg-quick.target\nAfter=wg-quick.target\n");
    expect(step?.params.unitSha256).toBe(sha256(unit));
  });

  it("has no ordering, and keeps its hash, with every service on the game host", () => {
    const plan = oneHost(nativeServersPlan({ host: "hetzner", game: "armarserver" }).plan);
    const host = cloudLinuxGsmPlan(plan, undefined) as HostPlan;
    expect(host.steps[0]?.params).not.toHaveProperty("afterPrivateNetwork");
    expect(hostPlanHash(host)).toBe(hostPlanHash(unordered(plan)));
  });

  it("has no ordering, and keeps its hash, with a network for devices only", () => {
    const single = oneHost(nativeServersPlan({ host: "own", game: "mcserver" }).plan);
    const keys = testKeyMaker("laptop");
    const free = { udpPortsInUse: [], wireguardInterfaces: [] };
    const { network } = allocateNetwork(single, { app: free }, keys);
    const prefix = network.range.split(".").slice(0, 3).join(".");
    const laptop = {
      name: "laptop",
      address: `${prefix}.100`,
      publicKey: keys().publicKey,
      addedAt: "2026-12-17T10:00:00.000Z",
    };
    const plan = withNetwork(single, { ...network, devices: [laptop] });
    const host = cloudLinuxGsmPlan(plan, undefined) as HostPlan;
    expect(host.steps[0]?.params).not.toHaveProperty("afterPrivateNetwork");
    expect(hostPlanHash(host)).toBe(hostPlanHash(unordered(plan)));
  });

  it("has no ordering on a mesh-only network (Later)", () => {
    const { plan: wireguard } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
    const plan = DeployPlanSchema.parse({
      ...wireguard,
      network: {
        members: [],
        devices: [],
        grants: [],
        mesh: {
          provider: "tailscale",
          tags: ["tag:opscrew-bot"],
          nodes: [
            { name: "app", address: "100.64.0.10", filtered: true },
            { name: "data", address: "100.64.0.11", filtered: true },
          ],
        },
      },
    });
    const host = cloudLinuxGsmPlan(plan, undefined) as HostPlan;
    expect(host.steps[0]?.params).not.toHaveProperty("afterPrivateNetwork");
    expect(hostPlanHash(host)).toBe(hostPlanHash(unordered(plan)));
  });
});

describe.skipIf(!findExecutable("git"))(
  "runProvision of a native game with services on another server (093)",
  () => {
    it.each(LAYOUTS)(
      "%s, %s: approves each server's host plans by their own hashes, deploys data with its own secrets, and leaks none",
      async (host, game) => {
        const s = await setup(host, game);
        const own = host === "own";
        const gameHost = own ? OWN_IPV4 : SERVER_IPV4;
        const dataHost = own ? OWN_DATA_IPV4 : DATA_IPV4;

        const result = await runProvision(s.deps, {
          services: s.services,
          ...(own ? { hostKey: ED25519_FINGERPRINT } : {}),
        });

        // Every host plan: the extra server's setup on an owned server, each server's network and
        // the game's LinuxGSM step, each shown and approved by its own hash before it applies.
        const titles = s.handler.requests
          .filter((r) => r.kind === "host-apply")
          .map((r) => r.title);
        expect(titles).toEqual(
          expect.arrayContaining([
            expect.stringMatching(new RegExp(`^Install bare-metal LinuxGSM runtime \\(${game} `)),
            expect.stringMatching(/^Apply the private network's host plan to server app /),
            expect.stringMatching(/^Apply the private network's host plan to server data /),
            ...(own ? [expect.stringMatching(/^Apply the host plan to server data /)] : []),
          ]),
        );
        expect(s.hosts.applies).toHaveLength(titles.length);
        for (const apply of s.hosts.applies) {
          const hash = hostPlanHash(apply.plan);
          expect(apply.options.approvedHash).toBe(hash);
          const applied = s.events.indexOf(`apply ${hash}`);
          expect(s.events.slice(0, applied)).toContain(`approve ${hash}`);
        }
        expect(result.serverHostPlanHashes?.length).toBeGreaterThanOrEqual(3);

        // The game host's LinuxGSM step starts the game after the private network.
        const linuxgsm = s.hosts.applies.find((a) => a.plan.steps[0]?.id === "linuxgsm");
        expect(linuxgsm?.host).toBe(gameHost);
        expect(linuxgsm?.plan.steps[0]?.params.afterPrivateNetwork).toBe(true);
        // The network's host plans go to each server.
        const networks = s.hosts.applies.filter((a) => a.plan.steps[0]?.id === "network");
        expect(networks.map((a) => a.host)).toEqual([gameHost, dataHost]);

        // The workflow is the native one with data's steps and the reach check; data's Compose
        // file is committed with it.
        const workflow = await s.git(s.root, "show", "HEAD:.github/workflows/opscrew-deploy.yml");
        const [remote] = nativeRemoteServices(s.plan);
        expect(remote?.server).toBe("data");
        expect(workflow).toContain(`nc -z -w 5 ${remote?.address} ${remote?.port}`);
        expect(workflow).toContain("OPSCREW_SERVER_DATA_HOST");
        expect(workflow).toContain(`opscrew-gamesrv-${s.plan.app.name}.service`);
        const compose = await s.git(
          s.root,
          "show",
          "HEAD:opscrew/runtime/servers/data/compose.yaml",
        );
        const service = GAME_SERVICES[game];
        expect(compose).toContain(`  ${service.name}:`);
        expect(compose).toContain(game === "armarserver" ? "postgres:" : "mariadb:");

        // data's deploy secrets are its own: its address, its host key, its service's env file.
        const secrets = s.github.secrets;
        expect(secrets.get("OPSCREW_SERVER_DATA_HOST")).toBe(dataHost);
        expect(secrets.get("OPSCREW_SERVER_DATA_KNOWN_HOSTS")).toBe(
          `${own ? `[${dataHost}]:${OWN_DATA_SSH_PORT}` : dataHost} ssh-ed25519 ${ED25519}\n`,
        );
        const serviceEnv = `OPSCREW_SERVICE_${service.name.toUpperCase()}_ENV`;
        expect([...secrets.keys()].filter((name) => name.startsWith("OPSCREW_SERVICE_"))).toEqual([
          serviceEnv,
        ]);
        // The game's login, in app.env on the game host, reaches the service at data's private
        // address.
        expect(secrets.get("OPSCREW_APP_ENV")).toContain(`@${remote?.address}:${remote?.port}/`);

        // No fixture secret is printed, kept in a plan, committed or in the pull request.
        const text = await everything(s);
        const fixtureSecrets = [
          ...Object.values(s.privateKeys),
          ...(secrets.get(serviceEnv) ?? "")
            .split("\n")
            .filter((line) => /PASSWORD=/.test(line))
            .map((line) => line.slice(line.indexOf("=") + 1)),
          secrets.get("OPSCREW_SSH_PRIVATE_KEY") ?? "",
        ];
        expect(fixtureSecrets.length).toBeGreaterThanOrEqual(4);
        for (const secret of fixtureSecrets) {
          expect(secret.length).toBeGreaterThan(8);
          expect(text).not.toContain(secret.trim());
        }
      },
    );

    it("plans both servers with --plan-only and applies nothing", async () => {
      const s = await setup("hetzner", "armarserver");
      const result = await runProvision(s.deps, { services: s.services, planOnly: true });
      expect(result.applied).toBe(false);
      expect(s.handler.requests.map((r) => r.kind)).toEqual(["repo-write"]);
      expect(s.hosts.applies).toEqual([]);
      const main = await readFile(join(s.root, s.plan.infra.dir, "main.tf"), "utf8");
      expect(main).toContain('module "server_data"');
      expect(followingPlans(result)).toContainEqual({
        plan: "the host plan for the LinuxGSM game server",
        certain: true,
      });
    });

    /** `plan` deployed before 093: no placement recorded. */
    const unrecorded = (plan: DeployPlan) =>
      DeployPlanSchema.parse({
        ...plan,
        deployment: {
          lastApplyAt: "2026-12-01T08:00:00.000Z",
          firstDeployAt: "2026-12-01T09:00:00.000Z",
        },
      });

    /** The game host's Compose file the last provision committed, with `body` as its services. */
    async function committedCompose(s: Setup, body: string): Promise<void> {
      const compose = join(s.root, "opscrew", "runtime", "compose.yaml");
      await mkdir(dirname(compose), { recursive: true });
      await writeFile(compose, `# LinuxGSM runs under systemd.\n${body}`);
      await s.git(s.root, "add", "opscrew/runtime/compose.yaml");
      await s.git(s.root, "commit", "-m", "chore(opscrew): deployment files");
    }

    const ranMessage =
      /^db \(PostgreSQL\) runs on the app's server, and OpsCrew can't move a LinuxGSM game's service to server data yet/;

    it("lets a native game deployed on one host before 093, with no placement record, add db on data", async () => {
      const old = unrecorded(nativeServersPlan({ host: "hetzner", game: "armarserver" }).plan);
      const s = await setup("hetzner", "armarserver", old);
      // No service ran on the game host.
      await committedCompose(s, "services: {}\n");
      const result = await runProvision(s.deps, { services: s.services, planOnly: true });
      expect(result.applied).toBe(false);
      expect(s.hosts.applies).toEqual([]);

      // Had db run on the game host, the same plan is a move, refused before any change.
      const ran = await setup("hetzner", "armarserver", old);
      await committedCompose(ran, "services:\n  db:\n    image: postgres:17\n");
      await expect(
        runProvision(ran.deps, { services: ran.services, planOnly: true }),
      ).rejects.toMatchObject({ message: expect.stringMatching(ranMessage) });
      expect(ran.events).toEqual([]);
    });

    it("lets a db only planned on the game host (--plan-only) go on data instead", async () => {
      const { plan } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
      const old = unrecorded(plan);
      // The game ran alone on its host; the owner adds db there and only plans it.
      const s = await setup("hetzner", "armarserver", unrecorded(oneHost(plan)));
      await committedCompose(s, "services: {}\n");
      await runProvision(s.deps, { services: s.services, planOnly: true });
      const working = await readFile(join(s.root, "opscrew", "runtime", "compose.yaml"), "utf8");
      expect(working).toContain("  db:\n");

      // Then places it on data: it never ran, so it goes there. The new private network looks
      // for other apps on the game host first; none run there.
      await writeArtifact("plan", s.deps.paths.files.plan, old);
      const services = { ...s.services, otherApps: { inspect: noOtherApps } };
      const result = await runProvision(s.deps, { services, planOnly: true });
      expect(result.applied).toBe(false);
      expect(s.hosts.applies).toEqual([]);
    });

    it.each([
      ["hetzner", "armarserver", "db (PostgreSQL)"],
      ["own", "mcserver", "mysql (MariaDB)"],
    ] as const)(
      "%s, %s: refuses %s placed by hand on another server than it runs on, with no move, before any change",
      async (host, game, words) => {
        const { plan } = nativeServersPlan({ host, game });
        const name = plan.services[0]?.name ?? "";
        // It runs on the game host; plan.yaml was edited to place it on data, without design.
        const editedBase = DeployPlanSchema.parse({
          ...plan,
          deployment: {
            lastApplyAt: "2026-12-17T08:00:00.000Z",
            firstDeployAt: "2026-12-17T09:00:00.000Z",
            placement: { [name]: "app" },
          },
        });
        const edited = DeployPlanSchema.parse({
          ...editedBase,
          deployment: {
            ...editedBase.deployment,
            provisionedPlanSha256: provisionedPlanSha256(editedBase, "0.2.18"),
            provisionedBy: "0.2.18",
          },
        });
        const s = await setup(host, game, edited);
        const written = async () =>
          (await readdir(s.root, { recursive: true }))
            .filter((file) => file !== join(".opscrew", "state.json"))
            .sort();
        const files = await written();

        const error = await runProvision(s.deps, {
          services: s.services,
          ...(host === "own" ? { hostKey: ED25519_FINGERPRINT } : {}),
        }).catch((e: unknown) => e);

        expect(error).toMatchObject({
          code: "PHASE_PRECONDITION",
          message: `${words} runs on the app's server, and OpsCrew can't move a LinuxGSM game's service to server data yet: the game keeps running during a move and would go on using the old copy. Nothing was changed.`,
          hint: `Keep services[].server of ${name} as it was (the app's server). A service the game has not deployed yet may go on any server.`,
        });
        expect(s.events).toEqual([]);
        expect(s.engine instanceof FakeEngine ? s.engine.calls : s.engine.plans).toEqual([]);
        expect(await written()).toEqual(files);
      },
    );

    it.each([
      ["hetzner", "armarserver", "db"],
      ["own", "mcserver", "mysql"],
    ] as const)(
      "%s, %s: refuses a plan with a move of %s before any change",
      async (host, game, name) => {
        const { plan } = nativeServersPlan({ host, game });
        const movingBase = DeployPlanSchema.parse({
          ...plan,
          deployment: {
            lastApplyAt: "2026-12-17T08:00:00.000Z",
            firstDeployAt: "2026-12-17T09:00:00.000Z",
            placement: { [name]: "app" },
          },
          move: { service: name, from: "app", to: "data", step: "started", copy: "dump" },
        });
        const moving = DeployPlanSchema.parse({
          ...movingBase,
          deployment: {
            ...movingBase.deployment,
            provisionedPlanSha256: provisionedPlanSha256(movingBase, "0.2.18"),
            provisionedBy: "0.2.18",
          },
        });
        const s = await setup(host, game, moving);
        // Besides the phase's own record of the failed run (`.opscrew/state.json`).
        const written = async () =>
          (await readdir(s.root, { recursive: true }))
            .filter((file) => file !== join(".opscrew", "state.json"))
            .sort();
        const files = await written();

        const error = await runProvision(s.deps, {
          services: s.services,
          ...(host === "own" ? { hostKey: ED25519_FINGERPRINT } : {}),
        }).catch((e: unknown) => e);

        expect(error).toMatchObject({
          code: "PHASE_PRECONDITION",
          message: `OpsCrew can't move ${name} of a LinuxGSM game to another server yet: the game keeps running during a move and would go on using the old copy. Nothing was changed.`,
          hint: expect.stringContaining(`keep services[].server of ${name} as it was`),
        });
        // No approval, host apply, provider or engine call, and no file written.
        expect(s.events).toEqual([]);
        expect(s.engine instanceof FakeEngine ? s.engine.calls : s.engine.plans).toEqual([]);
        expect(await written()).toEqual(files);
      },
    );
  },
);
