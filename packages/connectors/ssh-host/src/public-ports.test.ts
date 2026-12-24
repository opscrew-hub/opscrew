import { afterEach, describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { ed25519PublicKey, TUNNEL_COMPOSE, TUNNEL_ID } from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { applyHostPlan } from "./apply";
import { UFW_NETWORK_COMMENT, UFW_PUBLIC_PORT_COMMENT } from "./constants";
import type { AppRecord, HostFacts } from "./facts";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { parseSs } from "./parse";
import { planHost, planTeardown, planUndo } from "./plan";
import { appRecord, stepScripts } from "./steps";
import { type DesiredHost, DesiredHostSchema, type HostPlan } from "./types";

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

describe("several native games on a server the user owns (feature 094)", () => {
  const VALHEIM = ["2456/udp", "2457/udp"];
  const CF = { ipv4: ["173.245.48.0/20", "103.21.244.0/22"] };
  const RECORD = "/etc/opscrew/apps/valheim.json";
  /** Each app's deploy key, made once per app at runtime (a public key). */
  const keys = new Map<string, string>();
  const keyOf = (app: string) => {
    const key = keys.get(app) ?? ed25519PublicKey();
    keys.set(app, key);
    return key;
  };

  /** A native game without a domain: `app`'s own project, repository and deploy key. */
  function game(app: string, overrides: Partial<DesiredHost> = {}): DesiredHost {
    return desired({
      app,
      projectId: `proj-${app}`,
      repositoryUrl: `https://github.com/acme/${app}`,
      deploy: { user: "deploy", publicKey: keyOf(app) },
      hostnames: [],
      linuxGsm: true,
      publicPorts: VALHEIM,
      ...overrides,
    });
  }

  /** A web app "site" with its own domain, project and deploy key. */
  function site(overrides: Partial<DesiredHost> = {}): DesiredHost {
    return desired({
      app: "site",
      projectId: "proj-site",
      repositoryUrl: "https://github.com/acme/site",
      deploy: { user: "deploy", publicKey: keyOf("site") },
      hostnames: ["site.example.com"],
      ...overrides,
    });
  }

  async function apply(fake: FakeHost, plan: HostPlan) {
    expect(plan.findings).toEqual([]);
    await applyHostPlan(fake, plan, {
      approvedHash: hostPlanHash(plan),
      command: "opscrew provision",
      verifyLogin: async () => true,
    });
  }

  /** A server the user owns with the native game "valheim" provisioned on it. */
  async function withValheim(): Promise<FakeHost> {
    const fake = new FakeHost();
    await apply(fake, planHost(await inspectHost(fake), game("valheim"), "opscrew provision"));
    return fake;
  }

  /** Writes `record` as another app's record, as its own host plan would have. */
  function addRecord(fake: FakeHost, record: AppRecord): void {
    fake.files.set(`/etc/opscrew/apps/${record.app}.json`, JSON.stringify(record));
  }

  /** The record of another app on the server, by name, with `extra` fields. */
  function otherRecord(app: string, extra: Partial<Parameters<typeof appRecord>[0]> = {}) {
    return appRecord({
      app,
      projectId: `proj-${app}`,
      access: "public",
      hostnames: [],
      services: [],
      memoryMb: 1024,
      deployKey: keyOf(app),
      ...extra,
    });
  }

  const codes = (plan: HostPlan) => plan.findings.map((finding) => finding.code);

  it("records an app with no web as web: false, and a web app's record byte for byte as before", async () => {
    const fake = await withValheim();
    expect(JSON.parse(fake.files.get(RECORD) ?? "{}")).toMatchObject({
      app: "valheim",
      hostnames: [],
      publicPorts: VALHEIM,
      web: false,
    });
    expect(fake.files.get(RECORD)?.endsWith(',"web":false}')).toBe(true);
    const again = planHost(await inspectHost(fake), game("valheim"), "opscrew provision");
    expect(again.steps.find((step) => step.id === "app-record")).toMatchObject({
      state: "in-place",
      params: { web: false },
    });

    const web = new FakeHost();
    const plan = planHost(await inspectHost(web), desired(), "opscrew provision");
    expect(plan.steps.find((step) => step.id === "app-record")?.params).not.toHaveProperty("web");
    await apply(web, plan);
    expect(web.files.get("/etc/opscrew/apps/mc.json")).toBe(
      `{"schemaVersion":1,"app":"mc","projectId":"proj-mc","state":"active","access":"public","hostnames":["mc.example.com"],"folders":{"app":"/srv/apps/mc","data":"/srv/data/mc"},"composeProject":"mc","services":[],"memoryMb":2048,"deployKey":"${DEPLOY_KEY}"}`,
    );
  });

  it("lets two native games without domains share the server; a web app without a domain is still refused", async () => {
    const fake = await withValheim();
    const second = planHost(
      await inspectHost(fake),
      game("valheim2", { publicPorts: ["2466/udp", "2467/udp"] }),
      "opscrew provision",
    );
    expect(second.findings).toEqual([]);
    expect(second.steps.find((step) => step.id === "app-record")?.params).toMatchObject({
      web: false,
    });
    // The apply checks the claim again and must keep its `web: false`.
    await apply(fake, second);
    expect(JSON.parse(fake.files.get("/etc/opscrew/apps/valheim2.json") ?? "{}")).toMatchObject({
      web: false,
    });

    addRecord(fake, otherRecord("valheim2", { publicPorts: ["2466/udp", "2467/udp"], web: false }));
    const noDomain = planHost(
      await inspectHost(fake),
      site({ hostnames: [] }),
      "opscrew provision",
    );
    expect(codes(noDomain)).toEqual(["no-domain-shared"]);
    expect(noDomain.findings[0]?.message).toContain('"valheim"');
    expect(noDomain.findings[0]?.message).toContain('"valheim2"');
    // A web app with its own domain is fine next to them: they hold no port 80.
    expect(planHost(await inspectHost(fake), site(), "opscrew provision").findings).toEqual([]);
  });

  it("says to provision an old native-game record without web again", async () => {
    const fake = await withValheim();
    const { web: _web, ...old } = JSON.parse(fake.files.get(RECORD) ?? "{}");
    fake.files.set(RECORD, JSON.stringify(old));
    const facts: HostFacts = await inspectHost(fake);
    facts.linuxGsm = [{ app: "valheim", unit: true, home: true }];
    const plan = planHost(facts, site(), "opscrew provision");
    expect(codes(plan)).toEqual(["no-domain-shared"]);
    expect(plan.findings[0]?.message).toContain('"valheim"');
    expect(plan.findings[0]?.hint).toContain(
      'Run opscrew provision again in the project of "valheim"',
    );
    // Without the game on the inspected host, it reads as a web app without a domain.
    facts.linuxGsm = [];
    expect(planHost(facts, site(), "opscrew provision").findings[0]?.hint).toContain(
      'Give "valheim" a domain',
    );
    // Another game, with no web, is not refused for it.
    facts.linuxGsm = [{ app: "valheim", unit: true, home: true }];
    expect(
      codes(planHost(facts, game("valheim2", { publicPorts: ["2466/udp"] }), "opscrew provision")),
    ).toEqual([]);
  });

  it("refuses a public game next to an app behind the proxy or a tunnel, and the reverse (FR-9424)", async () => {
    const fake = await withValheim();
    const tunnel = {
      access: "tunnel" as const,
      tunnel: { compose: TUNNEL_COMPOSE, tunnelId: TUNNEL_ID },
    };
    for (const behind of [site({ webFilter: CF }), site(tunnel)]) {
      expect(codes(planHost(await inspectHost(fake), behind, "opscrew provision"))).toContain(
        "access-mode-conflict",
      );
    }
    for (const access of ["web-filter", "tunnel"] as const) {
      const other = new FakeHost();
      addRecord(other, otherRecord("site", { access, hostnames: ["site.example.com"] }));
      const plan = planHost(await inspectHost(other), game("valheim"), "opscrew provision");
      expect(codes(plan), access).toContain("access-mode-conflict");
      expect(
        plan.findings.find((finding) => finding.code === "access-mode-conflict")?.message,
      ).toContain('"site"');
    }
  });

  it("removes a stale opscrew-public-port rule no other active record lists, also beside other apps", async () => {
    const fake = await withValheim();
    addRecord(fake, otherRecord("valheim2", { publicPorts: ["2476/udp"], web: false }));
    for (const port of ["2466/udp", "2476/udp"]) {
      fake.ufwRules.push({ rule: `allow ${port}`, comment: UFW_PUBLIC_PORT_COMMENT });
    }
    const plan = planHost(await inspectHost(fake), game("valheim"), "opscrew provision");
    const ufw = plan.steps.find((step) => step.id === "ufw");
    expect(ufw?.state).toBe("change");
    expect(ufw?.params.publicPortRemove).toBe("2466/udp");
    expect(plan.findings).toEqual([]);
  });

  it("closes the app's own ports in its teardown, keeping one another record lists (Q7)", async () => {
    const fake = await withValheim();
    const teardown = async () =>
      planTeardown(
        await inspectHost(fake),
        {
          deleteData: false,
          app: "valheim",
          projectId: "proj-valheim",
          repositoryUrl: "https://github.com/acme/valheim",
        },
        "opscrew destroy",
      );
    const alone = (await teardown()).steps.find((step) => step.id === "ufw");
    expect(alone).toMatchObject({
      state: "change",
      scope: "app",
      params: { publicPortRemove: "2456/udp 2457/udp" },
    });

    addRecord(fake, otherRecord("other", { publicPorts: ["2457/udp"], web: false }));
    const plan = await teardown();
    expect(plan.steps.find((step) => step.id === "ufw")?.params).toEqual({
      publicPortRemove: "2456/udp",
    });
    // A web app without public ports closes nothing.
    const web = new FakeHost();
    await apply(web, planHost(await inspectHost(web), desired(), "opscrew provision"));
    const webPlan = planTeardown(
      await inspectHost(web),
      {
        deleteData: false,
        app: "mc",
        projectId: "proj-mc",
        repositoryUrl: "https://github.com/acme/mc",
      },
      "opscrew destroy",
    );
    expect(webPlan.steps.map((step) => step.id)).not.toContain("ufw");
  });

  it("refuses LinuxGSM ports on an app that is not a native game", () => {
    const parsed = DesiredHostSchema.safeParse(desired({ linuxGsmPorts: ["19999/udp"] }));
    expect(parsed.error?.issues.map((issue) => issue.path[0])).toEqual(["linuxGsmPorts"]);
    expect(
      DesiredHostSchema.safeParse(game("valheim", { linuxGsmPorts: ["19999/udp"] })).success,
    ).toBe(true);
  });

  describe.skipIf(!BASH_AVAILABLE)("the teardown's ufw step in a real shell", () => {
    let h: ShellHarness | undefined;
    afterEach(() => h?.dispose());

    it("closes the web ports with the last website: only OpsCrew's own rules (108)", () => {
      h = new ShellHarness();
      h.stub(
        "ufw",
        `case "$1" in
  show) cat "$S/ufw-added" ;;
  *) exit 0 ;;
esac`,
      );
      h.write(
        "/state/ufw-added",
        [
          "Added user rules (see 'ufw status' for running firewall):",
          "ufw allow 80/tcp comment 'opscrew-web'",
          "ufw allow 443/tcp",
          "ufw allow 443/udp comment 'opscrew-web'",
          "ufw allow 2456/udp comment 'opscrew-public-port'",
          "",
        ].join("\n"),
      );
      const step = {
        id: "ufw" as const,
        title: "ufw",
        state: "change" as const,
        scope: "app" as const,
        params: { webRemove: "80/tcp 443/tcp 443/udp" },
      };
      const scripts = stepScripts(
        {
          schemaVersion: 1,
          purpose: "teardown",
          app: "shop",
          steps: [step],
          findings: [],
          deleteData: false,
        },
        step,
      );
      const run = h.run(scripts.apply);
      expect(run.status, run.stderr).toBe(0);
      expect(h.calls().filter((call) => call.includes("delete"))).toEqual([
        "ufw --force delete allow 80/tcp",
        "ufw --force delete allow 443/udp",
      ]);
      // The rules are still in the stub's list, so the check says so.
      expect(h.run(scripts.verify).status).not.toBe(0);
    });

    it("deletes only the app's own opscrew-public-port rules", () => {
      h = new ShellHarness();
      h.stub(
        "ufw",
        `case "$1" in
  show) cat "$S/ufw-added" ;;
  *) exit 0 ;;
esac`,
      );
      h.write(
        "/state/ufw-added",
        [
          "Added user rules (see 'ufw status' for running firewall):",
          "ufw allow 22/tcp comment 'opscrew-ssh'",
          "ufw allow 2456/udp comment 'opscrew-public-port'",
          "ufw allow 2457/udp comment 'my-own-rule'",
          "",
        ].join("\n"),
      );
      const step = {
        id: "ufw" as const,
        title: "ufw",
        state: "change" as const,
        scope: "app" as const,
        params: { publicPortRemove: "2456/udp 2457/udp" },
      };
      const plan: HostPlan = {
        schemaVersion: 1,
        purpose: "teardown",
        app: "valheim",
        steps: [step],
        findings: [],
        deleteData: false,
      };
      const scripts = stepScripts(plan, step);
      expect(scripts.deadMan).toBeUndefined();
      const run = h.run(scripts.apply);
      expect(run.status, run.stderr).toBe(0);
      expect(h.calls().filter((call) => call.includes("delete"))).toEqual([
        "ufw --force delete allow 2456/udp",
      ]);
    });
  });
});
