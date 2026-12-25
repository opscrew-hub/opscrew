/**
 * Offline host-plan port-isolation tests for multiple Docker game apps on one server
 * (feature 092 US7, SC-9208, T9216):
 * - Three Docker game apps (two `armarserver` apps and one `vhserver` app) plan and apply cleanly
 *   on one server with distinct app records, folders, memory limits, and UDP public ports.
 * - A fourth game plan that reuses any port of the existing three gets the `public-port-conflict`
 *   finding and blocks before any server change (both from recorded app ports and from running
 *   containers, and in `planServerFirewall`).
 * - Removing the first app leaves the other two apps' records, folders, and containers intact.
 */
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { applyHostPlan } from "./apply";
import { APP_RECORDS_DIR, UFW_PUBLIC_PORT_COMMENT } from "./constants";
import { AppRecordSchema } from "./facts";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { planHost, planServerFirewall, planTeardown } from "./plan";
import type { DesiredHost } from "./types";

const DEPLOY_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockDeployKeyForGameAppsPortsTests0000000 deploy@opscrew";

interface GameHostSpec {
  readonly app: string;
  readonly projectId: string;
  readonly hostname: string;
  readonly memoryMb: number;
  readonly publicPorts: readonly string[];
}

const THREE_GAMES: readonly [GameHostSpec, GameHostSpec, GameHostSpec] = [
  {
    app: "armar-alpha",
    projectId: "proj-armar-alpha",
    hostname: "armar-alpha.example.com",
    memoryMb: 2048,
    publicPorts: ["2001/udp", "17777/udp"],
  },
  {
    app: "armar-bravo",
    projectId: "proj-armar-bravo",
    hostname: "armar-bravo.example.com",
    memoryMb: 3072,
    publicPorts: ["2011/udp", "17787/udp"],
  },
  {
    app: "valheim-one",
    projectId: "proj-valheim-one",
    hostname: "valheim-one.example.com",
    memoryMb: 4096,
    publicPorts: ["2456/udp", "2457/udp"],
  },
];

function desiredGame(spec: GameHostSpec, overrides: Partial<DesiredHost> = {}): DesiredHost {
  return {
    app: spec.app,
    projectId: spec.projectId,
    repositoryUrl: `https://github.com/acme/${spec.app}`,
    hostnames: [spec.hostname],
    services: [],
    memoryMb: spec.memoryMb,
    admin: { user: "root", isRoot: true },
    deploy: { user: "deploy", publicKey: DEPLOY_KEY },
    sshPort: 22,
    hostKeyType: "ssh-ed25519",
    access: "public",
    web: false,
    publicPorts: [...spec.publicPorts],
    ...overrides,
  };
}

function addRunningGameContainer(fake: FakeHost, spec: GameHostSpec): void {
  const ports = spec.publicPorts
    .map((rule) => {
      const [port, proto] = rule.split("/") as [string, string];
      return `0.0.0.0:${port}->${port}/${proto}`;
    })
    .join(", ");
  fake.containers.push({
    name: `${spec.app}-app-1`,
    project: spec.app,
    ports,
  });
  for (const rule of spec.publicPorts) {
    const [port, proto] = rule.split("/") as [string, "tcp" | "udp"];
    fake.listeners.push({
      proto,
      address: "0.0.0.0",
      port: Number(port),
      process: "docker-proxy",
    });
  }
}

async function provisionThreeGames(options: { withContainers?: boolean } = {}): Promise<FakeHost> {
  const fake = new FakeHost();
  for (const spec of THREE_GAMES) {
    const facts = await inspectHost(fake);
    const plan = planHost(facts, desiredGame(spec), "opscrew provision");
    expect(plan.findings, spec.app).toEqual([]);
    await applyHostPlan(fake, plan, {
      approvedHash: hostPlanHash(plan),
      command: "opscrew provision",
      verifyLogin: async () => true,
    });
    if (options.withContainers) {
      addRunningGameContainer(fake, spec);
    }
  }
  return fake;
}

describe("multi-game Docker host public ports (092, US7, T9216)", () => {
  it("plans and applies two armarserver apps and one vhserver app with distinct records, folders, memory limits, and UFW rules", async () => {
    const fake = await provisionThreeGames({ withContainers: true });

    const records = THREE_GAMES.map((spec) => {
      const raw = fake.files.get(`${APP_RECORDS_DIR}/${spec.app}.json`);
      expect(raw, `missing record for ${spec.app}`).toBeDefined();
      return AppRecordSchema.parse(JSON.parse(raw as string));
    });

    // Distinct Compose project names, app/data folders, memory limits, and public ports.
    expect(records.map((r) => r.composeProject)).toEqual([
      "armar-alpha",
      "armar-bravo",
      "valheim-one",
    ]);
    expect(records.map((r) => r.folders.app)).toEqual([
      "/srv/apps/armar-alpha",
      "/srv/apps/armar-bravo",
      "/srv/apps/valheim-one",
    ]);
    expect(records.map((r) => r.folders.data)).toEqual([
      "/srv/data/armar-alpha",
      "/srv/data/armar-bravo",
      "/srv/data/valheim-one",
    ]);
    expect(records.map((r) => r.memoryMb)).toEqual([2048, 3072, 4096]);

    // All six UDP public ports are open in ufw without any prior app's rules being dropped.
    const allPorts = THREE_GAMES.flatMap((g) => g.publicPorts);
    for (const port of allPorts) {
      expect(fake.ufwRules).toContainEqual({
        rule: `allow ${port}`,
        comment: UFW_PUBLIC_PORT_COMMENT,
      });
    }

    // Re-planning each of the three apps while all three containers are running stays green and in-place.
    const facts = await inspectHost(fake);
    for (const spec of THREE_GAMES) {
      const retry = planHost(facts, desiredGame(spec), "opscrew provision");
      expect(retry.findings, spec.app).toEqual([]);
      expect(retry.steps.find((s) => s.id === "ufw")?.state, spec.app).toBe("in-place");
    }
  });

  it("blocks a fourth game plan with public-port-conflict when it reuses any port of the three apps", async () => {
    // 1. Even before containers start, recorded app publicPorts block a colliding fourth plan.
    const recordedOnly = await provisionThreeGames({ withContainers: false });
    const recordedFacts = await inspectHost(recordedOnly);
    for (const [owner, reusedPort] of [
      ["armar-alpha", "2001/udp"],
      ["armar-bravo", "17787/udp"],
      ["valheim-one", "2456/udp"],
    ] as const) {
      const fourth = desiredGame({
        app: "armar-clash",
        projectId: "proj-armar-clash",
        hostname: "armar-clash.example.com",
        memoryMb: 2048,
        publicPorts: [reusedPort, "2099/udp"],
      });
      const plan = planHost(recordedFacts, fourth, "opscrew provision");
      expect(plan.steps.find((s) => s.id === "ufw")?.state, reusedPort).toBe("blocked");
      expect(plan.steps.find((s) => s.id === "app-record")?.state, reusedPort).toBe("blocked");
      expect(plan.findings, reusedPort).toContainEqual(
        expect.objectContaining({
          code: "public-port-conflict",
          message: expect.stringContaining(reusedPort),
        }),
      );
      expect(plan.findings, reusedPort).toContainEqual(
        expect.objectContaining({
          code: "public-port-conflict",
          message: expect.stringContaining(`"${owner}"`),
        }),
      );
    }

    // 2. With live containers running, both `planHost` and `planServerFirewall` report `public-port-conflict`.
    const withLive = await provisionThreeGames({ withContainers: true });
    const liveFacts = await inspectHost(withLive);
    const fourthLive = desiredGame({
      app: "armar-clash",
      projectId: "proj-armar-clash",
      hostname: "armar-clash.example.com",
      memoryMb: 2048,
      publicPorts: ["2011/udp", "17799/udp"],
    });
    const liveHostPlan = planHost(liveFacts, fourthLive, "opscrew provision");
    expect(liveHostPlan.steps.find((s) => s.id === "ufw")?.state).toBe("blocked");
    expect(liveHostPlan.findings).toContainEqual(
      expect.objectContaining({
        code: "public-port-conflict",
        message: expect.stringContaining("2011/udp"),
      }),
    );

    const fwPlan = planServerFirewall(
      liveFacts,
      {
        app: "armar-clash",
        serverFirewall: {
          ssh: ["0.0.0.0/0", "::/0"],
          web: ["0.0.0.0/0", "::/0"],
          publicPorts: ["2457/udp"],
        },
      },
      "opscrew provision",
    );
    expect(fwPlan.steps[0]?.state).toBe("blocked");
    expect(fwPlan.findings).toContainEqual(
      expect.objectContaining({
        code: "public-port-conflict",
        message: expect.stringContaining("2457/udp"),
      }),
    );
  });

  it("keeps the other two game apps' records, folders, and containers intact when removing the first app", async () => {
    const fake = await provisionThreeGames({ withContainers: true });
    const [first, second, third] = THREE_GAMES;
    const teardown = planTeardown(
      await inspectHost(fake),
      {
        app: first.app,
        projectId: first.projectId,
        repositoryUrl: `https://github.com/acme/${first.app}`,
        deleteData: true,
      },
      "opscrew destroy",
    );
    expect(teardown.findings).toEqual([]);
    await applyHostPlan(fake, teardown, {
      approvedHash: hostPlanHash(teardown),
      command: "opscrew destroy",
      verifyLogin: async () => true,
    });

    expect(fake.files.has(`${APP_RECORDS_DIR}/${first.app}.json`)).toBe(false);
    expect(fake.containers.some((c) => c.project === first.app)).toBe(false);

    for (const survivor of [second, third]) {
      expect(fake.files.has(`${APP_RECORDS_DIR}/${survivor.app}.json`)).toBe(true);
      expect(fake.dirs.has(`/srv/apps/${survivor.app}`)).toBe(true);
      expect(fake.dirs.has(`/srv/data/${survivor.app}`)).toBe(true);
      expect(fake.containers.some((c) => c.project === survivor.app)).toBe(true);
    }
  });
});

describe("a native game's RCON port in the server's firewall (#600)", () => {
  const spec: GameHostSpec = {
    app: "css-one",
    projectId: "proj-css-one",
    hostname: "css-one.example.com",
    memoryMb: 2048,
    publicPorts: ["27015/udp"],
  };
  const withRcon = desiredGame(spec, {
    linuxGsm: true,
    linuxGsmPorts: ["27015/tcp"],
    rconPort: "27015/tcp",
  });
  const ufwOf = async (rule?: string, change: (fake: FakeHost) => void = () => {}) => {
    const fake = new FakeHost();
    if (rule !== undefined) fake.ufwRules.push({ rule, comment: "mine" });
    change(fake);
    return planHost(await inspectHost(fake), withRcon, "opscrew provision");
  };

  it("opens only the game's udp port", async () => {
    const plan = await ufwOf();
    expect(plan.findings).toEqual([]);
    const ufw = JSON.stringify(plan.steps.find((step) => step.id === "ufw"));
    expect(ufw).toContain("27015/udp");
    expect(ufw).not.toContain("27015/tcp");
  });

  it("blocks while the user's own rule lets every address reach it", async () => {
    for (const rule of [
      "allow 27015/tcp",
      "allow 27015",
      "allow 27000:27100/tcp",
      "allow in on eth0 to any port 27015 proto tcp",
      "allow in on eth0",
      "allow in on tuna0 to any port 27015 proto tcp",
      "allow from 0.0.0.0/0",
      "allow from ::/0 to any port 27015",
      "allow to 203.0.113.10 port 27015",
    ]) {
      const plan = await ufwOf(rule);
      expect(plan.steps.find((step) => step.id === "ufw")?.state, rule).toBe("blocked");
      const finding = plan.findings.find((entry) => entry.code === "public-port-conflict");
      expect(finding?.message, rule).toContain("reach 27015/tcp, the port of the game's RCON");
      expect(finding?.message, rule).toContain(rule);
      expect(finding?.hint, rule).toContain(`sudo ufw delete ${rule}`);
    }
    for (const rule of [
      "allow 27015/udp",
      "allow from 198.51.100.0/24 to any port 27015",
      "allow in on lo",
      "allow in on wg0 to any port 27015 proto tcp",
      "allow in on tun0 to any port 27015 proto tcp",
      "allow in on tap1",
      "allow in on ztabcdef12 to any port 27015",
      "allow from 0.0.0.0/0 to any port 2222",
    ]) {
      expect((await ufwOf(rule)).findings, rule).toEqual([]);
    }
  });

  it("only says so when a rule's profile doesn't show its ports", async () => {
    const plan = await ufwOf("allow Minecraft");
    expect(plan.findings).toEqual([]);
    const reason = plan.steps.find((step) => step.id === "ufw")?.reason;
    expect(reason).toContain("can't tell which ports this rule opens: allow Minecraft");
    const ssh = await ufwOf("allow OpenSSH");
    expect(ssh.steps.find((step) => step.id === "ufw")?.reason).not.toContain("can't tell");
  });

  it("stops where ufw leaves IPv6 open and the game listens there, and else says so", async () => {
    const ipv6 = "2: eth0    inet6 2a01:4f8:1:2::1/64 scope global \\       valid_lft forever";
    const reasonOf = (plan: Awaited<ReturnType<typeof ufwOf>>) =>
      plan.steps.find((step) => step.id === "ufw")?.reason ?? "";
    const quiet = await ufwOf(undefined, (fake) => {
      fake.ufwIpv6 = "no";
      fake.addresses.push(ipv6);
    });
    expect(quiet.findings).toEqual([]);
    expect(reasonOf(quiet)).toContain("ufw doesn't filter IPv6");
    const open = await ufwOf(undefined, (fake) => {
      fake.ufwIpv6 = "no";
      fake.addresses.push(ipv6);
      fake.listeners.push({ proto: "tcp", address: "*", port: 27015, process: "srcds_linux" });
    });
    expect(open.findings.map((finding) => finding.message).join()).toContain("over IPv6 too");
    // Without a public IPv6 address, or with IPv6 filtered, there is nothing to say.
    for (const change of [
      (fake: FakeHost) => {
        fake.ufwIpv6 = "no";
      },
      (fake: FakeHost) => {
        fake.addresses.push(ipv6);
      },
    ]) {
      expect(reasonOf(await ufwOf(undefined, change))).not.toContain("IPv6=");
    }
  });

  it("refuses a second game with the same RCON port", async () => {
    const fake = new FakeHost();
    const first = planHost(await inspectHost(fake), withRcon, "opscrew provision");
    await applyHostPlan(fake, first, {
      approvedHash: hostPlanHash(first),
      command: "opscrew provision",
      verifyLogin: async () => true,
    });
    const second = desiredGame(
      {
        ...spec,
        app: "css-two",
        projectId: "proj-css-two",
        hostname: "css-two.example.com",
        publicPorts: ["27025/udp"],
      },
      { linuxGsm: true, linuxGsmPorts: ["27015/tcp"], rconPort: "27015/tcp" },
    );
    const plan = planHost(await inspectHost(fake), second, "opscrew provision");
    expect(plan.findings).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining("27015/tcp") }),
    );
    expect(plan.steps.some((step) => step.state === "blocked")).toBe(true);
  });
});
