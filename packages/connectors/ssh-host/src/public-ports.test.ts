import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { applyHostPlan } from "./apply";
import { UFW_NETWORK_COMMENT, UFW_PUBLIC_PORT_COMMENT } from "./constants";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { parseSs } from "./parse";
import { planHost, planUndo } from "./plan";
import { appRecord } from "./steps";
import type { DesiredHost } from "./types";

const DEPLOY_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockDeployKeyForPublicPortsTests0000000000 deploy@opscrew";

function desired(overrides: Partial<DesiredHost> = {}): DesiredHost {
  return {
    app: "mc",
    projectId: "proj-mc",
    repositoryUrl: "https://github.com/acme/mc",
    hostnames: ["mc.example.com"],
    services: [],
    memoryMb: 2048,
    admin: { user: "root", isRoot: true },
    deploy: { user: "deploy", publicKey: DEPLOY_KEY },
    sshPort: 22,
    hostKeyType: "ssh-ed25519",
    access: "public",
    ...overrides,
  };
}

describe("native LinuxGSM public ports on a provision retry (#377)", () => {
  const ports = ["17777/udp", "2001/udp"];
  const game = desired({ publicPorts: ports, linuxGsm: true });
  const owner = "mc gamesrv-mc 45599";
  const socket = 'udp UNCONN 0 0 0.0.0.0:17777 0.0.0.0:* users:(("enfMain",pid=45599,fd=18))';
  const other = socket.replace("45599", "45600");

  async function running() {
    const fake = new FakeHost();
    const first = planHost(await inspectHost(fake), desired({ publicPorts: ports }), "provision");
    await applyHostPlan(fake, first, {
      approvedHash: hostPlanHash(first),
      command: "provision",
      verifyLogin: async () => true,
    });
    return inspectHost(fake);
  }

  it("allows both recorded UDP listeners of the active game's own unit", async () => {
    const facts = await running();
    const query = socket.replace("17777", "2001").replace("fd=18", "fd=14");
    facts.listeners = parseSs([socket, query].join("\n"), owner);
    const retry = planHost(facts, game, "provision");
    expect(retry.findings).toEqual([]);
    expect(retry.steps.find((step) => step.id === "ufw")?.state).toBe("in-place");
  });

  it("keeps foreign, mixed and uncertain ownership blocked even with identical process names", async () => {
    const facts = await running();
    for (const [line, members] of [
      [socket, ""],
      [socket, "other gamesrv-other 45599"],
      [socket, "mc gamesrv-other 45599"],
      [socket, `${owner} extra`],
      [socket, `${owner}\nother gamesrv-other 45599`],
      [other, owner],
      [`${socket}\n${other}`, owner],
      [socket.replace("))", '),("enfMain",pid=45600,fd=9))'), owner],
      [socket.replace("))", '),("enfMain",fd=9))'), owner],
      [socket.replace(/ users:.*/, ""), owner],
      [socket.replace("pid=45599", "pid=45599x"), owner],
    ] as const) {
      facts.listeners = parseSs(line, members);
      expect(planHost(facts, game, "provision").findings, line).toContainEqual(
        expect.objectContaining({ code: "public-port-conflict" }),
      );
    }
  });

  it("does not excuse a container publication or a WireGuard reservation on the game's port", async () => {
    const facts = await running();
    facts.listeners = parseSs(socket, owner);
    for (const project of ["mc", "other"]) {
      facts.containers = [
        {
          name: `${project}-app-1`,
          project,
          ports: "0.0.0.0:17777->17777/udp",
          running: true,
          networks: [],
        },
      ];
      expect(planHost(facts, game, "provision").findings).toContainEqual(
        expect.objectContaining({ code: "public-port-conflict" }),
      );
    }
    facts.containers = [];
    facts.firewall.ufwRules.push({ rule: "allow 17777/udp", comment: UFW_NETWORK_COMMENT });
    expect(planHost(facts, game, "provision").findings).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining("WireGuard") }),
    );
  });

  it("requires this native project's active record for the exact protocol and port", async () => {
    const facts = await running();
    facts.listeners = parseSs(socket, owner);
    const record = facts.apps[0]?.record;
    if (!record) throw new Error("Missing test app record");
    const blocks = (target: DesiredHost) =>
      expect(planHost(facts, target, "provision").findings).toContainEqual(
        expect.objectContaining({ code: "public-port-conflict" }),
      );
    blocks(desired({ publicPorts: ports }));
    blocks({ ...game, projectId: "another-project" });
    record.publicPorts = ["17777/tcp"];
    blocks(game);
    record.publicPorts = ports;
    record.state = "data-kept";
    blocks(game);
    facts.apps = [];
    blocks(game);
  });
});

describe("own-server ufw publicPorts (feature 067)", () => {
  it("opens declared publicPorts with opscrew-public-port comment and omits params when empty", async () => {
    const fake = new FakeHost();
    const facts = await inspectHost(fake);

    const plainPlan = planHost(facts, desired(), "opscrew provision");
    const plainUfw = plainPlan.steps.find((s) => s.id === "ufw");
    expect(plainUfw?.params.publicPortAdd).toBeUndefined();
    expect(plainUfw?.params.publicPortRemove).toBeUndefined();

    const plan = planHost(
      facts,
      desired({ publicPorts: ["25565/tcp", "19132/udp"] }),
      "opscrew provision",
    );
    expect(plan.findings).toEqual([]);
    const ufw = plan.steps.find((s) => s.id === "ufw");
    expect(ufw?.state).toBe("change");
    expect(ufw?.params.publicPortAdd).toBe("25565/tcp 19132/udp");
    expect(ufw?.title).toContain("25565/tcp, 19132/udp");

    await applyHostPlan(fake, plan, {
      approvedHash: hostPlanHash(plan),
      command: "opscrew provision",
      verifyLogin: async () => true,
    });

    expect(fake.ufwRules).toContainEqual({
      rule: "allow 25565/tcp",
      comment: UFW_PUBLIC_PORT_COMMENT,
    });
    expect(fake.ufwRules).toContainEqual({
      rule: "allow 19132/udp",
      comment: UFW_PUBLIC_PORT_COMMENT,
    });

    // Re-planning with the same publicPorts is in-place.
    const afterFacts = await inspectHost(fake);
    const secondPlan = planHost(
      afterFacts,
      desired({ publicPorts: ["25565/tcp", "19132/udp"] }),
      "opscrew provision",
    );
    expect(secondPlan.steps.find((s) => s.id === "ufw")?.state).toBe("in-place");

    // Removing 19132/udp schedules removal of the stale opscrew-public-port rule only.
    const narrowedPlan = planHost(
      afterFacts,
      desired({ publicPorts: ["25565/tcp"] }),
      "opscrew provision",
    );
    const narrowedUfw = narrowedPlan.steps.find((s) => s.id === "ufw");
    expect(narrowedUfw?.state).toBe("change");
    expect(narrowedUfw?.params.publicPortRemove).toBe("19132/udp");

    await applyHostPlan(fake, narrowedPlan, {
      approvedHash: hostPlanHash(narrowedPlan),
      command: "opscrew provision",
      verifyLogin: async () => true,
    });
    expect(fake.ufwRules).toContainEqual({
      rule: "allow 25565/tcp",
      comment: UFW_PUBLIC_PORT_COMMENT,
    });
    expect(fake.ufwRules.some((r) => r.rule === "allow 19132/udp")).toBe(false);
  });

  it("removes opscrew-public-port rules during planUndo without touching user rules", async () => {
    const fake = new FakeHost();
    fake.ufwActive = true;
    fake.ufwRules.push({ rule: "allow 9999/tcp", comment: "user-custom" });
    const facts = await inspectHost(fake);
    const plan = planHost(facts, desired({ publicPorts: ["25565/tcp"] }), "opscrew provision");
    await applyHostPlan(fake, plan, {
      approvedHash: hostPlanHash(plan),
      command: "opscrew provision",
      verifyLogin: async () => true,
    });
    // Simulate app torn down so undo can run.
    fake.files.delete("/etc/opscrew/apps/mc.json");
    if (fake.files.has("/etc/opscrew/host.json")) {
      const hostRec = JSON.parse(fake.files.get("/etc/opscrew/host.json") ?? "{}") as {
        apps?: string[];
      };
      hostRec.apps = [];
      fake.files.set("/etc/opscrew/host.json", JSON.stringify(hostRec));
    }
    const undoFacts = await inspectHost(fake);
    const undo = planUndo(
      undoFacts,
      { repositoryUrl: "https://github.com/acme/mc" },
      "opscrew destroy --undo-host",
    );
    const ufwUndo = undo.steps.find((s) => s.id === "ufw");
    expect(String(ufwUndo?.params.removeRules ?? "")).toContain("25565/tcp");
    expect(String(ufwUndo?.params.removeRules ?? "")).not.toContain("9999/tcp");
  });

  it("rejects malformed or duplicate publicPorts entries in DesiredHost", async () => {
    const fake = new FakeHost();
    const facts = await inspectHost(fake);
    for (const bad of [["0/tcp"], ["70000/udp"], ["25565/sctp"], ["25565/tcp", "25565/tcp"]]) {
      expect(() => planHost(facts, desired({ publicPorts: bad }), "opscrew provision")).toThrow();
    }
  });

  it("blocks before approval when publicPorts collide with SSH, shared apps, WireGuard, monitoring agents, or host listeners", async () => {
    // 1. Custom SSH port on the server (even when ufw already allows it).
    const sshFake = new FakeHost();
    sshFake.ufwActive = true;
    sshFake.sshdBase.port = [2222];
    sshFake.listeners = [{ proto: "tcp", address: "0.0.0.0", port: 2222, process: "sshd" }];
    sshFake.ufwRules.push({ rule: "allow 2222/tcp", comment: "opscrew-ssh" });
    const sshPlan = planHost(
      await inspectHost(sshFake),
      desired({ sshPort: 2222, publicPorts: ["2222/tcp"] }),
      "opscrew provision",
    );
    expect(sshPlan.steps.find((s) => s.id === "ufw")?.state).toBe("blocked");
    expect(sshPlan.findings).toContainEqual(
      expect.objectContaining({
        code: "public-port-conflict",
        message: expect.stringContaining("2222/tcp"),
      }),
    );

    // 2. Another OpsCrew app's public port on a shared server (recorded in /etc/opscrew/apps).
    const sharedFake = new FakeHost();
    sharedFake.files.set(
      "/etc/opscrew/apps/other.json",
      JSON.stringify(
        appRecord({
          app: "other",
          projectId: "proj-other",
          access: "public",
          hostnames: ["other.example.com"],
          services: [],
          memoryMb: 512,
          deployKey: DEPLOY_KEY,
          publicPorts: ["25565/tcp"],
        }),
      ),
    );
    sharedFake.files.set(
      "/etc/opscrew/host.json",
      JSON.stringify({ schemaVersion: 1, apps: ["other"], opscrewVersion: "0.1.0", changes: [] }),
    );
    const sharedPlan = planHost(
      await inspectHost(sharedFake),
      desired({ publicPorts: ["25565/tcp"] }),
      "opscrew provision",
    );
    expect(sharedPlan.steps.find((s) => s.id === "ufw")?.state).toBe("blocked");
    expect(sharedPlan.findings).toContainEqual(
      expect.objectContaining({
        code: "public-port-conflict",
        message: expect.stringContaining('"other"'),
      }),
    );

    // 3. Another OpsCrew WireGuard network's UDP port (wg-opscrew<k>).
    const wgFake = new FakeHost();
    wgFake.ufwActive = true;
    wgFake.ufwRules.push({ rule: "allow 51821/udp", comment: UFW_NETWORK_COMMENT });
    const wgPlan = planHost(
      await inspectHost(wgFake),
      desired({ publicPorts: ["51821/udp"] }),
      "opscrew provision",
    );
    expect(wgPlan.steps.find((s) => s.id === "ufw")?.state).toBe("blocked");
    expect(wgPlan.findings).toContainEqual(
      expect.objectContaining({
        code: "public-port-conflict",
        message: expect.stringContaining("WireGuard"),
      }),
    );

    // 4. Installed monitoring agents (Beszel agent 45876/tcp, Grafana Alloy 12345/tcp).
    const monFake = new FakeHost();
    monFake.madeDirs.add("/srv/opscrew/addons/beszel");
    monFake.files.set("/srv/opscrew/addons/beszel/compose.yaml", "services: {}\n");
    monFake.madeDirs.add("/srv/opscrew/addons/alloy");
    monFake.files.set("/srv/opscrew/addons/alloy/compose.yaml", "services: {}\n");
    const monPlan = planHost(
      await inspectHost(monFake),
      desired({ publicPorts: ["45876/tcp", "12345/tcp"] }),
      "opscrew provision",
    );
    expect(monPlan.steps.find((s) => s.id === "ufw")?.state).toBe("blocked");
    expect(monPlan.findings.map((f) => f.message)).toEqual(
      expect.arrayContaining([expect.stringContaining("Beszel"), expect.stringContaining("Alloy")]),
    );

    // 5. Re-provisioning this same app while its own container holds 25565/tcp does NOT conflict.
    const ownFake = new FakeHost();
    ownFake.dockerRunning = true;
    ownFake.packages.set("docker-ce", "5:28.5.1-1~ubuntu.24.04~noble");
    ownFake.files.set(
      "/etc/opscrew/apps/mc.json",
      JSON.stringify(
        appRecord({
          app: "mc",
          projectId: "proj-mc",
          access: "public",
          hostnames: ["mc.example.com"],
          services: [],
          memoryMb: 2048,
          deployKey: DEPLOY_KEY,
          publicPorts: ["25565/tcp"],
        }),
      ),
    );
    ownFake.files.set(
      "/etc/opscrew/host.json",
      JSON.stringify({ schemaVersion: 1, apps: ["mc"], opscrewVersion: "0.1.0", changes: [] }),
    );
    ownFake.containers.push({
      name: "mc-app-1",
      project: "mc",
      ports: "0.0.0.0:25565->25565/tcp, [::]:25565->25565/tcp",
    });
    ownFake.listeners.push({
      proto: "tcp",
      address: "0.0.0.0",
      port: 25565,
      process: "docker-proxy",
    });
    const ownPlan = planHost(
      await inspectHost(ownFake),
      desired({ publicPorts: ["25565/tcp"] }),
      "opscrew provision",
    );
    expect(ownPlan.findings).toEqual([]);
    expect(ownPlan.steps.find((s) => s.id === "ufw")?.state).toBe("change");
  });
});
