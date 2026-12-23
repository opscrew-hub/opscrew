import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type AppRecord, HostFactsSchema } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { KAMAL_PROXY_MEMORY_MB } from "@opscrew/iac-templates";
import {
  type Architecture,
  type DeployPlan,
  DeployPlanSchema,
  type Requirements,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDesign } from "../design";
import { type OwnServerAnswers, recordOwnServerAnswers } from "../interview";
import {
  createdServerFacts,
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  FakeHostServer,
  freshFacts,
  HOME_IPV4,
  HOME_IPV6,
  homeNetworkFacts,
  hostKeyBlob,
  LAN_IPV4,
  makeRequirements,
  nextPostgresFacts,
  OWN_IPV4,
  ownPlan,
  ownRunner,
  ScriptedRunner,
  secondAppRecord,
  sharedServerProject,
  type TestPhaseDeps,
  testPlan,
} from "../testing";
import { appMemoryMb } from "./memory";
import { inspectOwnServerForDesign, requireSecondAppFits } from "./own-server-design";

const SD = { source: "/dev/mmcblk0p2", disk: "mmcblk0", kind: "sd" } as const;

/** A Raspberry Pi with its data on an SD card, as inspection reports it. */
const PI_FACTS = HostFactsSchema.parse({
  ...freshFacts({
    arch: "arm64",
    user: "pi",
    addresses: [{ interface: "eth0", family: "ipv4", address: LAN_IPV4, public: false }],
  }),
  board: "Raspberry Pi 5 Model B Rev 1.0",
  storage: { srv: SD, docker: SD },
});

/** A project for a Postgres app on the user's own server, with the interview's `answers`. */
async function project(
  answers: OwnServerAnswers,
): Promise<{ deps: TestPhaseDeps; runner: ScriptedRunner }> {
  const runner = ownRunner();
  const deps = await createTestPhaseDeps({ runner });
  deps.env.HOME = join(deps.paths.root, "home");
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-11-19T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: nextPostgresFacts(),
    summary: "A test app.",
    risks: [],
    aiEnriched: false,
  };
  const { region: _region, ...base } = makeRequirements();
  const requirements: Requirements = {
    ...base,
    provider: "own",
    dnsProvider: "cloudflare",
    domain: "shop.example.com",
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact("requirements", deps.paths.files.requirements, requirements);
  await recordOwnServerAnswers(deps.paths, answers);
  return { deps, runner };
}

/** Every file under `dir`, as text. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")),
  );
}

describe("inspectOwnServerForDesign for a server at home", () => {
  it("reads the home's network after inspection, so design serves from home and warns of the Pi's SD card", async () => {
    const { deps, runner } = await project({
      host: LAN_IPV4,
      port: 22,
      user: "pi",
      agent: true,
      home: {},
      serve: "proxy",
    });
    const server = new FakeHostServer(PI_FACTS);
    server.homeNetwork = homeNetworkFacts();
    const input = await inspectOwnServerForDesign(deps, {
      hostKey: ED25519_FINGERPRINT,
      services: { host: server },
    });
    expect(server.inspections).toBe(1);
    expect(server.detections).toBe(1);
    expect(input).toMatchObject({
      homeNetwork: homeNetworkFacts(),
      board: "Raspberry Pi 5 Model B Rev 1.0",
      storage: { srv: SD, docker: SD },
    });

    const result = await runDesign(deps, { ownServer: input });
    expect(result.plan.target).toMatchObject({ access: "public", home: { ipv4: true } });
    expect(result.plan.environment).toMatchObject({ runner: "server" });
    expect(result.warnings).toContainEqual(
      expect.stringContaining(
        "Your server is a Raspberry Pi whose data is on an SD card (/dev/mmcblk0p2), and the app keeps db there.",
      ),
    );
    expect(result.lines).toContain(`On your router, forward TCP 80 and TCP 443 to ${LAN_IPV4}.`);

    // A proxied app's address: in nothing the fakes saw, said or wrote.
    const seen = [
      deps.reporter.text(),
      JSON.stringify(result),
      JSON.stringify(deps.audit.entries),
      JSON.stringify(runner.calls),
      ...(await filesUnder(deps.paths.root)),
    ].join("\n");
    for (const address of [HOME_IPV4, HOME_IPV6]) expect(seen).not.toContain(address);
  });

  it("never reads the network of a server not at home", async () => {
    const { deps } = await project({
      host: OWN_IPV4,
      port: 22,
      user: "root",
      agent: true,
      reachable: true,
      serve: "proxy",
    });
    // Nothing is scripted: a call to detectHomeNetwork would throw.
    const server = new FakeHostServer(freshFacts());
    const input = await inspectOwnServerForDesign(deps, {
      hostKey: ED25519_FINGERPRINT,
      services: { host: server },
    });
    expect(server.inspections).toBe(1);
    expect(server.detections).toBe(0);
    expect(input).not.toHaveProperty("homeNetwork");

    const result = await runDesign(deps, { ownServer: input });
    expect(result.plan.target).toMatchObject({ access: "public" });
    expect(result.plan.target).not.toHaveProperty("home");
  });
});

/** The second app's deploy key (a public key; not a secret). */
const DEPLOY_KEY = `ssh-ed25519 ${hostKeyBlob("ssh-ed25519", "world2-deploy")} opscrew-deploy@world2`;

/** The deploy login's shell on the fake server: every command it runs answers nothing. */
const shell = (connection: { host: string }): RemoteExec => ({
  host: connection.host,
  run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
});

/** The project's runner with a GitHub origin. */
function withGitHub(base: TestPhaseDeps["runner"]): ScriptedRunner {
  return new ScriptedRunner(async (command, args, options) => {
    if (command === "git" && args.includes("get-url")) {
      return { exitCode: 0, stdout: "https://github.com/example/world2.git\n", stderr: "" };
    }
    return base.run(command, args, options);
  });
}

/**
 * The second Valheim world `world2` beside "shop" on its server: 2,048 MB, 8 GB of disk, its ports
 * moved by 10.
 */
function world2(): DeployPlan {
  const base = ownPlan({ domain: null, postgres: false });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      name: "world2",
      healthCheck: { kind: "process" },
      publicPorts: [
        { port: 2466, protocol: "udp" },
        { port: 2467, protocol: "udp" },
      ],
      env: [],
    },
    target: { ...base.target, shares: { app: "shop", provider: "hetzner" } },
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: {
        serverScript: "vhserver",
        memoryMb: 2048,
        diskGb: 8,
        ports: [
          { name: "game", protocol: "udp", default: 2456, set: [{ lgsm: "port" }] },
          { name: "query", protocol: "udp", default: 2457, set: "derived" },
        ],
        portOffset: 10,
      },
    },
    observability: { check: { enabled: false } },
  });
}

/**
 * What design read of the server of "shop" (proxied at shop.example.com, on Hetzner), which holds
 * the other apps' `records` and `memoryGb` of memory (16 by default), for the second app.
 */
async function sharedServer(o: { records?: AppRecord[]; memoryGb?: number } = {}) {
  const project = await sharedServerProject();
  const { deps } = project;
  deps.runner = withGitHub(deps.runner);
  const server = new FakeHostServer(
    HostFactsSchema.parse({
      ...createdServerFacts(o.records ?? []),
      memoryBytes: (o.memoryGb ?? 16) * 1024 ** 3,
    }),
  );
  const read = await inspectOwnServerForDesign(deps, { services: { remote: shell, host: server } });
  if (read.shares === undefined) throw new Error("expected the server of another app");
  return { deps, shares: read.shares, server };
}

/** The refusal `promise` ends with. */
async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown as Error & { code: string; hint: string },
  );
  expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
  expect(error?.message).toMatch(/Nothing was changed\.$/);
  return error as Error & { code: string; hint: string };
}

describe("requireSecondAppFits for a native game", () => {
  it("refuses a server too small, counting the first app's and every active record's memory", async () => {
    const inventory = secondAppRecord();
    const archive = secondAppRecord({ app: "archive", state: "data-kept" });
    // The game's own record, from an earlier provision: never counted beside itself.
    const own: AppRecord = { ...secondAppRecord({ app: "world2", memoryMb: 4096 }), web: false };
    const t = await sharedServer({ records: [inventory, archive, own], memoryGb: 2 });
    const error = await refusal(
      requireSecondAppFits(t.deps, t.shares, world2(), { deployPublicKey: DEPLOY_KEY }),
    );
    const shopMb =
      appMemoryMb(testPlan({ deployed: true, domain: "shop.example.com" })) + KAMAL_PROXY_MEMORY_MB;
    expect(error.message).toMatch(
      /^The server of "shop" is too small for this game\. It has 2048 MB of memory, and needs \d+ MB: 2048 MB for this game, /,
    );
    expect(error.message).toContain(
      `("shop" ${shopMb} MB and "inventory" ${512 + KAMAL_PROXY_MEMORY_MB} MB)`,
    );
    expect(error.message).not.toContain("archive");
    expect(error.message).not.toContain("world2");
    expect(error.hint).toMatch(
      /^The cheapest Hetzner size in Nuremberg \(nbg1\) that holds every app is \S+, with \d+ GB of memory/,
    );
    expect(error.hint).toContain("set target.serverType to");
    expect(t.server.applies).toEqual([]);
  });

  it("refuses a native game beside a first app behind Cloudflare's proxy (SC-9406)", async () => {
    const t = await sharedServer();
    const error = await refusal(
      requireSecondAppFits(t.deps, t.shares, world2(), { deployPublicKey: DEPLOY_KEY }),
    );
    expect(error.message).toMatch(/^This app can't run beside "shop" on its server: /);
    expect(error.message).toContain('The OpsCrew app "shop" on this server is served');
    expect(error.message).toContain("The apps share the server's firewall");
    expect(t.server.applies).toEqual([]);
  });
});
