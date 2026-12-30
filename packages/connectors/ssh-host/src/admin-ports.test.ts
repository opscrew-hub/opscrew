import { chmodSync } from "node:fs";
import { sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import {
  applyApproved,
  cloudServer,
  provision,
  SH_AVAILABLE,
  SHOP_PROJECT,
  SHOP_REPOSITORY,
  shSyntax,
  wireguardKeys,
} from "./__fixtures__/helpers";
import { ShellHarness } from "./__fixtures__/shell-harness";
import { adminPageExposed, adminPortRules } from "./admin-ports";
import {
  EDGE_HOST_NETWORK,
  EDGE_HOST_SUBNET,
  UFW_ADMIN_EDGE_COMMENT_PREFIX,
  UFW_ADMIN_PAGE_COMMENT,
} from "./constants";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import {
  inspectLinuxGsm,
  type LinuxGsmFacts,
  linuxGsmInstalled,
  linuxGsmStepScripts,
  linuxGsmTeardownStep,
  parseLinuxGsmFacts,
  planLinuxGsm,
  renderLinuxGsmJournalHelper,
  renderLinuxGsmJournalSudoers,
} from "./linuxgsm";
import type { NetworkStepParams } from "./network";
import { type NetworkFilterRule, networkFilterFields } from "./network-filter";
import { planNetwork, planTeardown } from "./plan";
import { asRoot, pipedScript } from "./shell";
import { stepScripts } from "./steps";
import type { HostPlan, HostStep } from "./types";

const COMMAND = "opscrew vpn grant laptop dashboard";
const IMAGE = `caddy:2.11.7-alpine@sha256:${"0".repeat(63)}1`;
const IFACE = "wg-opscrew0";
const ADDRESS = "10.200.4.1";
const KEY = wireguardKeys("app").privateKey;
const OWN = (source: string, port = 8080) =>
  `allow in on ${IFACE} from ${source} to ${ADDRESS} port ${port} proto tcp`;

const network: NetworkStepParams = {
  interface: IFACE,
  address: `${ADDRESS}/24`,
  port: 51820,
  publicKey: wireguardKeys("app").publicKey,
  peers: [],
  otherInterfaces: [],
  sshPort: 22,
  localPorts: [],
};

/** The game's page `dashboard` for these devices, each with its private address. */
function dashboard(devices: Record<string, string>): NetworkFilterRule {
  return {
    port: 8080,
    sources: Object.values(devices),
    page: { name: "dashboard", devices: Object.keys(devices) },
  };
}

const LAPTOP = dashboard({ laptop: "10.200.4.100" });
const CLOSED = dashboard({});

async function ownServer(): Promise<FakeHost> {
  const fake = new FakeHost();
  await provision(fake);
  return fake;
}

async function planPages(fake: FakeHost, adminPorts?: NetworkFilterRule[], rootImage?: string) {
  const facts = await inspectHost(fake, rootImage === undefined ? {} : { rootImage });
  return planNetwork(facts, { app: "shop", network, adminPorts }, COMMAND);
}

/** The plan of a command that only takes access away, leaving `adminPorts`. */
async function planClosing(fake: FakeHost, adminPorts: NetworkFilterRule[], rootImage?: string) {
  const facts = await inspectHost(fake, rootImage === undefined ? {} : { rootImage });
  return planNetwork(facts, { app: "shop", network, adminPorts, closing: true }, COMMAND);
}

const pageStep = (plan: HostPlan) => plan.steps.find((step) => step.id === "admin-ports");
const pageRules = (fake: FakeHost) =>
  fake.ufwRules.filter(({ comment }) => comment === UFW_ADMIN_PAGE_COMMENT).map(({ rule }) => rule);
const otherRules = (fake: FakeHost) =>
  fake.ufwRules.filter(({ comment }) => comment !== UFW_ADMIN_PAGE_COMMENT);

function scriptsOf(rules: NetworkFilterRule[]) {
  return scriptsFor(networkFilterFields({ interface: IFACE, address: ADDRESS, rules }));
}

function scriptsFor(params: HostStep["params"]) {
  const step: HostStep = {
    id: "admin-ports",
    title: "Admin pages",
    state: "change",
    scope: "app",
    params,
  };
  return stepScripts(
    { schemaVersion: 1, purpose: "setup", app: "shop", steps: [step], findings: [] },
    step,
  );
}

describe("an admin page's ufw rules", () => {
  it("are one per device: the interface, the device's address, the server's address and the port", () => {
    expect(
      adminPortRules({
        interface: IFACE,
        address: ADDRESS,
        rules: [dashboard({ laptop: "10.200.4.101", desktop: "10.200.4.100" }), { ...CLOSED }],
      }),
    ).toEqual([
      "in on wg-opscrew0 from 10.200.4.100 to 10.200.4.1 port 8080 proto tcp",
      "in on wg-opscrew0 from 10.200.4.101 to 10.200.4.1 port 8080 proto tcp",
    ]);
  });
});

describe("planning a native game's admin pages", () => {
  it("names the page and the device, comes first, and changes nothing the second time", async () => {
    const fake = await ownServer();
    const plan = await planPages(fake, [LAPTOP]);
    expect(plan.findings).toEqual([]);
    expect(plan.steps.map((step) => [step.id, step.state])).toEqual([
      ["admin-ports", "change"],
      ["network", "change"],
    ]);
    expect(pageStep(plan)?.title).toBe(
      "Open the admin page dashboard (TCP port 8080) on 10.200.4.1 to the device laptop",
    );
    expect(pageStep(plan)?.scope).toBe("app");
    expect(pageStep(plan)?.reason).toContain(`ufw ${OWN("10.200.4.100")}`);
    await applyApproved(fake, plan, { command: COMMAND, secrets: { wireguardKey: KEY } });
    expect(pageRules(fake)).toEqual([OWN("10.200.4.100")]);

    const rules = structuredClone(fake.ufwRules);
    const again = await planPages(fake, [LAPTOP]);
    expect(again.steps.map((step) => step.state)).toEqual(["in-place", "in-place"]);
    await applyApproved(fake, again, { command: COMMAND });
    expect(fake.ufwRules).toEqual(rules);
  });

  it("revokes one device's rule, then the last one, and leaves every other rule as it was", async () => {
    const fake = await ownServer();
    fake.ufwRules.push(
      { rule: "allow 9443/tcp", comment: "mine" },
      // The user's own rule on the interface, for another port.
      { rule: `allow in on ${IFACE} from 10.200.4.100 to any port 9000 proto tcp`, comment: null },
    );
    const both = dashboard({ laptop: "10.200.4.100", desktop: "10.200.4.101" });
    await applyApproved(fake, await planPages(fake, [both]), {
      command: COMMAND,
      secrets: { wireguardKey: KEY },
    });
    const others = structuredClone(otherRules(fake));
    expect(pageRules(fake)).toHaveLength(2);

    await applyApproved(fake, await planPages(fake, [LAPTOP]), { command: COMMAND });
    expect(pageRules(fake)).toEqual([OWN("10.200.4.100")]);
    expect(otherRules(fake)).toEqual(others);

    const last = await planPages(fake, [CLOSED]);
    expect(pageStep(last)).toMatchObject({
      state: "change",
      title: "Let no device open an admin page of the game on 10.200.4.1",
    });
    await applyApproved(fake, last, { command: COMMAND });
    expect(pageRules(fake)).toEqual([]);
    expect(otherRules(fake)).toEqual(others);
  });

  it("removes OpsCrew's rules when the plan no longer lists the page, and else has no such step", async () => {
    const fake = await ownServer();
    const before = await planPages(fake);
    expect(before.steps.map((step) => step.id)).toEqual(["network"]);
    await applyApproved(fake, await planPages(fake, [LAPTOP]), {
      command: COMMAND,
      secrets: { wireguardKey: KEY },
    });
    const stale = await planPages(fake);
    expect(pageStep(stale)).toMatchObject({ state: "change" });
    await applyApproved(fake, stale, { command: COMMAND });
    expect(pageRules(fake)).toEqual([]);
    expect(pageStep(await planPages(fake))).toBeUndefined();
  });

  /** The plan is stopped: one finding, every step blocked. */
  function expectBlocked(plan: HostPlan, message: RegExp): void {
    expect(plan.findings).toHaveLength(1);
    expect(plan.findings[0]).toMatchObject({ code: "admin-page-open" });
    expect(plan.findings[0]?.message).toMatch(message);
    expect(plan.findings[0]?.message).toContain("dashboard");
    expect(plan.steps.map((step) => step.state)).toEqual(plan.steps.map(() => "blocked"));
  }

  it("stops when ufw is off, missing or allows incoming traffic by default", async () => {
    const off = await ownServer();
    off.ufwActive = false;
    expectBlocked(await planPages(off, [LAPTOP]), /ufw is off/);
    const absent = await ownServer();
    absent.packages.delete("ufw");
    expectBlocked(await planPages(absent, [LAPTOP]), /ufw is not installed/);
    const allows = await ownServer();
    allows.ufwDefaults = { ...allows.ufwDefaults, incoming: "allow" };
    expectBlocked(await planPages(allows, [LAPTOP]), /doesn't deny incoming traffic/);
    // Without a device to let in, none of it matters.
    expect((await planPages(off, [CLOSED])).findings).toEqual([]);
  });

  it("stops when a rule lets others in, and names it", async () => {
    for (const rule of [
      "allow 8080/tcp",
      "allow 8000:8100/tcp",
      "allow from any to 10.200.4.1 port 8080 proto tcp",
      // Every device of the private network.
      `allow in on ${IFACE}`,
      `allow in on ${IFACE} to any port 8080 proto tcp`,
      "allow from 10.200.4.0/24 to any port 8080 proto tcp",
      // Another VPN of the user's, and the home network.
      "allow in on tailscale0",
      "allow from 192.168.1.0/24 to any port 8080",
      "allow from 192.168.1.0/24",
      // The very rule OpsCrew would add, but the user's own.
      OWN("10.200.4.100"),
    ]) {
      const fake = await ownServer();
      fake.ufwRules.push({ rule, comment: null });
      const plan = await planPages(fake, [LAPTOP]);
      expectBlocked(plan, /already lets others reach/);
      expect(plan.findings[0]?.message, rule).toContain(`"${rule}"`);
      expect(plan.findings[0]?.hint, rule).toContain(`sudo ufw delete ${rule}`);
    }
  });

  it("goes on beside another app's own admin page rule, and rules for other ports", async () => {
    const fake = await ownServer();
    fake.ufwRules.push(
      {
        rule: "allow in on wg-opscrew1 from 10.200.5.100 to 10.200.5.1 port 8080 proto tcp",
        comment: UFW_ADMIN_PAGE_COMMENT,
      },
      { rule: "allow in on tailscale0 to any port 22 proto tcp", comment: null },
      { rule: "allow from 192.168.1.0/24 to any port 9443", comment: null },
      // Only the server itself.
      { rule: "allow in on lo", comment: null },
      { rule: "allow in on lo to any port 8080 proto tcp", comment: null },
    );
    const plan = await planPages(fake, [LAPTOP]);
    expect(plan.findings).toEqual([]);
    expect(pageStep(plan)?.state).toBe("change");
  });

  it("stops at a rule it can't read, and at a public IPv6 address ufw doesn't filter", async () => {
    for (const rule of ["allow 'My Panel'", "allow from 192.168.1.0/24 to any app 'My Panel'"]) {
      const unclear = await ownServer();
      unclear.ufwRules.push({ rule, comment: null });
      const plan = await planPages(unclear, [LAPTOP]);
      expect(plan.findings[0], rule).toMatchObject({ code: "admin-page-open" });
      expect(plan.findings[0]?.message).toContain("My Panel");
      expect(pageStep(plan)?.state).toBe("blocked");
    }

    const ipv6 = await ownServer();
    ipv6.ufwIpv6 = "no";
    ipv6.addresses.push(
      "2: eth0    inet6 2a01:4f8:c0c:1234::1/64 scope global \\       valid_lft forever preferred_lft forever",
    );
    expectBlocked(await planPages(ipv6, [LAPTOP]), /IPv6/);
  });

  it("keeps the page's name apart from the services in the network filter's title", async () => {
    const fake = await ownServer();
    const plan = planNetwork(
      await inspectHost(fake),
      {
        app: "shop",
        network,
        filter: {
          interface: IFACE,
          address: ADDRESS,
          rules: [{ port: 5432, sources: ["10.200.4.100"] }, LAPTOP],
        },
      },
      COMMAND,
    );
    expect(plan.steps.find((step) => step.id === "network-filter")?.title).toBe(
      "Let only the app's servers and the devices granted access reach TCP port 5432 on 10.200.4.1. Open the admin page dashboard (TCP port 8080) on 10.200.4.1 to the device laptop",
    );
  });

  const BOTH = dashboard({ laptop: "10.200.4.100", phone: "10.200.4.101" });
  const opened = async (rules: NetworkFilterRule) => {
    const fake = await ownServer();
    await applyApproved(fake, await planPages(fake, [rules]), {
      command: COMMAND,
      secrets: { wireguardKey: KEY },
    });
    return fake;
  };
  /** What each firewall that is no good for opening a page has. */
  const SPOILED: [string, { active?: boolean; incoming?: string; rule?: string }][] = [
    ["ufw off", { active: false }],
    ["incoming allowed", { incoming: "allow" }],
    ["an unknown rule", { rule: "allow 'My Panel'" }],
    ["an open rule", { rule: "allow 8080/tcp" }],
  ];
  const spoil = (fake: FakeHost, how: (typeof SPOILED)[number][1]) => {
    if (how.active === false) fake.ufwActive = false;
    if (how.incoming !== undefined) {
      fake.ufwDefaults = { ...fake.ufwDefaults, incoming: how.incoming };
    }
    if (how.rule !== undefined) fake.ufwRules.push({ rule: how.rule, comment: null });
  };

  it.each(SPOILED)(
    "takes a device's access away with %s, and keeps the finding for the rest",
    async (_, how) => {
      const fake = await opened(BOTH);
      spoil(fake, how);
      const others = structuredClone(otherRules(fake));
      expectBlocked(await planPages(fake, [LAPTOP]), /dashboard/);

      const closing = await planClosing(fake, [LAPTOP]);
      expect(closing.findings).toEqual([]);
      expect(pageStep(closing)).toMatchObject({
        state: "change",
        title: "Close the game's admin pages on 10.200.4.1 to every device that isn't granted them",
      });
      expect(pageStep(closing)?.reason).toContain(`ufw ${OWN("10.200.4.101")}`);
      await applyApproved(fake, closing, { command: COMMAND });
      expect(pageRules(fake)).toEqual([OWN("10.200.4.100")]);

      expect(pageStep(await planClosing(fake, [LAPTOP]))?.state).toBe("in-place");
      await applyApproved(fake, await planClosing(fake, []), { command: COMMAND });
      expect(pageRules(fake)).toEqual([]);
      expect(otherRules(fake)).toEqual(others);
    },
  );

  it.each(SPOILED)("never opens a page while taking access away with %s", async (_, how) => {
    // The laptop is granted the page, but its rule isn't on the server.
    const fake = await opened(dashboard({ phone: "10.200.4.101" }));
    spoil(fake, how);
    const closing = await planClosing(fake, [LAPTOP]);
    expect(pageStep(closing)?.reason).toContain("None is added.");
    await applyApproved(fake, closing, { command: COMMAND });
    expect(pageRules(fake)).toEqual([]);
  });

  it.each(SPOILED)("says who may still open a closed page with %s", async (_, how) => {
    const fake = await ownServer();
    const page = { name: "dashboard", port: 8080 };
    expect(adminPageExposed(await inspectHost(fake), page, COMMAND)).toBeUndefined();
    spoil(fake, how);
    const exposed = adminPageExposed(await inspectHost(fake), page, COMMAND);
    expect(exposed?.message).toContain("dashboard (TCP port 8080)");
    expect(exposed?.message).toContain(how.rule ?? "ufw");
    // The device's access is gone: there is no command to run again.
    expect(exposed?.hint).not.toContain(COMMAND);
  });

  it("on a server OpsCrew created, takes access away with ufw off", async () => {
    const fake = cloudServer();
    fake.dockerAccess = true;
    fake.ufwActive = true;
    await applyApproved(fake, await planPages(fake, [BOTH], IMAGE), {
      command: COMMAND,
      secrets: { wireguardKey: KEY },
      rootImage: IMAGE,
    });
    fake.ufwActive = false;
    const { notes } = await applyApproved(fake, await planClosing(fake, [LAPTOP], IMAGE), {
      command: COMMAND,
      rootImage: IMAGE,
    });
    expect(notes).toEqual(["The firewall ufw is off on this server."]);
    expect(pageRules(fake)).toEqual([OWN("10.200.4.100")]);
  });

  it("on a server OpsCrew created, leaves ufw being on to the script, which changes nothing when it's off", async () => {
    const fake = cloudServer();
    fake.dockerAccess = true;
    const plan = await planPages(fake, [LAPTOP], IMAGE);
    expect(plan.findings).toEqual([]);
    fake.ufwActive = false;
    const rules = structuredClone(fake.ufwRules);
    await expect(
      applyApproved(fake, plan, {
        command: COMMAND,
        secrets: { wireguardKey: KEY },
        rootImage: IMAGE,
      }),
    ).rejects.toThrow(/ufw is off/);
    expect(fake.ufwRules).toEqual(rules);
    expect(fake.wireguard.size).toBe(0);
  });

  it("closes the pages in the app's teardown and leaves the user's rules", async () => {
    const fake = await ownServer();
    fake.ufwRules.push({ rule: "allow 9443/tcp", comment: "mine" });
    await applyApproved(fake, await planPages(fake, [LAPTOP]), {
      command: COMMAND,
      secrets: { wireguardKey: KEY },
    });
    const teardown = planTeardown(
      await inspectHost(fake),
      { deleteData: true, app: "shop", projectId: SHOP_PROJECT, repositoryUrl: SHOP_REPOSITORY },
      "opscrew destroy",
    );
    expect(pageStep(teardown)).toMatchObject({
      state: "change",
      params: { interface: IFACE, remove: true },
    });
    await applyApproved(fake, teardown, { command: "opscrew destroy" });
    expect(pageRules(fake)).toEqual([]);
    expect(fake.ufwRules).toContainEqual({ rule: "allow 9443/tcp", comment: "mine" });
  });
});

describe("the admin pages step's scripts", () => {
  it("are valid sh, as root and through Docker", () => {
    for (const set of [scriptsOf([LAPTOP]), scriptsFor({ interface: IFACE, remove: true })]) {
      for (const script of [set.check, set.apply, set.verify]) {
        for (const command of [script, asRoot("sudo", script), pipedScript(script)]) {
          const syntax = shSyntax(command);
          if (syntax !== undefined) expect(syntax.ok, syntax.stderr).toBe(true);
        }
      }
    }
  });
});

describe.skipIf(!SH_AVAILABLE)("the admin pages step in a real shell (commands stubbed)", () => {
  /** ufw over a file of `ufw show added` lines, as it prints them. */
  const UFW = `f="$S/ufw"
touch "$f"
case "$1" in
  status) if [ -e "$S/ufw-active" ]; then echo 'Status: active'; else echo 'Status: inactive'; fi ;;
  show) echo "Added user rules (see 'ufw status' for running firewall):"; cat "$f" ;;
  allow)
    shift
    rule=''
    comment=''
    while [ $# -gt 0 ]; do
      if [ "$1" = comment ]; then comment=$2; shift 2; else rule="$rule $1"; shift; fi
    done
    echo "ufw allow$rule comment '$comment'" >> "$f" ;;
  --force)
    shift 3
    rule="ufw allow $*"
    { grep -v -x -F "$rule" "$f" | grep -v -F "$rule comment '"; } > "$f.new" || true
    mv "$f.new" "$f" ;;
esac`;
  const USER = [
    "ufw allow 22/tcp comment 'opscrew-ssh'",
    `ufw allow in on ${IFACE} from 10.200.4.100 to any port 9000 proto tcp`,
    "ufw allow 9443/tcp comment 'mine'",
  ];
  const own = (source: string) => `ufw ${OWN(source)} comment '${UFW_ADMIN_PAGE_COMMENT}'`;

  function harness(rules: string[]): ShellHarness {
    const h = new ShellHarness();
    h.stub("ufw", UFW);
    h.write("/state/ufw-active", "");
    h.write("/state/ufw", `${rules.join("\n")}\n`);
    h.write("/etc/default/ufw", 'IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\n');
    return h;
  }
  const rules = (h: ShellHarness) => (h.read("/state/ufw") ?? "").split("\n").filter(Boolean);
  const changes = (h: ShellHarness) =>
    h.calls().filter((call) => /^ufw (allow|--force)/.test(call));

  it("adds the missing rule, removes OpsCrew's other one, and changes nothing the second time", () => {
    const h = harness([...USER, own("10.200.4.101")]);
    try {
      const scripts = scriptsOf([LAPTOP]);
      expect(h.run(scripts.check).stdout).toContain("state=change");
      const run = h.run(scripts.apply);
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(rules(h)).toEqual([...USER, own("10.200.4.100")]);
      expect(h.run(scripts.verify).status).toBe(0);
      expect(h.run(scripts.check).stdout).toContain("state=in-place");
      const before = changes(h).length;
      expect(h.run(scripts.apply).status).toBe(0);
      expect(changes(h)).toHaveLength(before);
    } finally {
      h.dispose();
    }
  });

  it("removes OpsCrew's rules alone, also with ufw off", () => {
    const h = harness([...USER, own("10.200.4.100"), own("10.200.4.101")]);
    try {
      h.run(`rm -f '${h.root}/state/ufw-active'`);
      // One device's rule goes, the other's stays: nothing is added, so ufw needn't be on.
      const fewer = scriptsOf([LAPTOP]);
      expect(h.run(fewer.apply).status).toBe(0);
      expect(rules(h)).toEqual([...USER, own("10.200.4.100")]);
      expect(h.run(fewer.verify).status).toBe(0);
      const scripts = scriptsFor({ interface: IFACE, remove: true });
      expect(h.run(scripts.apply).status).toBe(0);
      expect(rules(h)).toEqual(USER);
      expect(h.run(scripts.verify).status).toBe(0);
    } finally {
      h.dispose();
    }
  });

  it("adds nothing when it only takes access away", () => {
    const h = harness([...USER, own("10.200.4.101")]);
    try {
      const fields = networkFilterFields({ interface: IFACE, address: ADDRESS, rules: [LAPTOP] });
      const scripts = scriptsFor({ ...fields, closing: true, sayUfwOff: true });
      expect(h.run(scripts.check).stdout).toContain("state=change");
      const run = h.run(scripts.apply);
      expect(run.status).toBe(0);
      expect(run.stdout).not.toContain("opscrew.note=");
      expect(rules(h)).toEqual(USER);
      expect(h.run(scripts.verify).status).toBe(0);
      expect(h.run(scripts.check).stdout).toContain("state=in-place");
    } finally {
      h.dispose();
    }
  });

  it("says that ufw is off when it takes access away", () => {
    const h = harness([...USER, own("10.200.4.101")]);
    try {
      h.run(`rm -f '${h.root}/state/ufw-active'`);
      const fields = networkFilterFields({ interface: IFACE, address: ADDRESS, rules: [] });
      const run = h.run(scriptsFor({ ...fields, closing: true, sayUfwOff: true }).apply);
      expect(run.status).toBe(0);
      expect(run.stdout).toMatch(/^opscrew\.note=The firewall ufw is off on this server, .+\n/m);
      expect(rules(h)).toEqual(USER);
    } finally {
      h.dispose();
    }
  });

  it("refuses with ufw off, allowing by default, or with the user's own rule for the same", () => {
    const h = harness(USER);
    const scripts = scriptsOf([LAPTOP]);
    const refused = (message: string, expected: string[]) => {
      const run = h.run(scripts.apply);
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain(message);
      expect(rules(h)).toEqual(expected);
    };
    try {
      h.run(`rm -f '${h.root}/state/ufw-active'`);
      refused("ufw is off", USER);
      h.write("/state/ufw-active", "");
      h.write("/etc/default/ufw", 'DEFAULT_INPUT_POLICY="ACCEPT"\n');
      refused("does not deny incoming traffic", USER);
      h.write("/etc/default/ufw", 'DEFAULT_INPUT_POLICY="DROP"\n');
      const same = [...USER, own("10.200.4.101"), `ufw ${OWN("10.200.4.100")}`];
      h.write("/state/ufw", `${same.join("\n")}\n`);
      refused("already has your own ufw rule for the same", same);
    } finally {
      h.dispose();
    }
  });
});

describe("native game edge-bridge ufw rules for public admin pages (feature 120 wave 2)", () => {
  const LGSM = "#!/bin/sh\n# linuxgsm.sh test stub\n";
  const baseOptions = {
    app: "sdtd",
    enabled: true as const,
    serverScript: "sdtdserver",
    aptPackages: [],
    linuxgsmUrl:
      "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh",
    linuxgsmSha256: sha256Hex(LGSM),
  };

  function healthyFacts(extra: Partial<LinuxGsmFacts> = {}): LinuxGsmFacts {
    const unitSha256 = String(planLinuxGsm(baseOptions).steps[0]?.params.unitSha256 ?? "");
    return {
      userPresent: true,
      userIds: "42:42",
      homePresent: true,
      homeStat: "42:42:750",
      tmuxDirPresent: true,
      tmuxDirStat: "42:42:700",
      envPresent: false,
      linuxgsmSha256: baseOptions.linuxgsmSha256,
      serverScriptPresent: true,
      gameFilesPresent: true,
      unitSha256,
      journalHelperSha256: sha256Hex(renderLinuxGsmJournalHelper("sdtd")),
      journalSudoersSha256: sha256Hex(renderLinuxGsmJournalSudoers("sdtd")),
      journalHelperStat: "0:0:755",
      journalSudoersStat: "0:0:440",
      unitActive: true,
      unitEnabled: true,
      unitFailed: false,
      ...extra,
    };
  }

  it("scopes adminEdgePorts to opscrew-edge-host (B2), settles to in-place (L1), and plans stale removal (B3)", () => {
    const plain = planLinuxGsm(baseOptions);
    expect(plain.steps[0]?.params).not.toHaveProperty("adminEdgePorts");
    // Empty adminEdgePorts with no stale rules/site stays byte-identical (SC-12002).
    const cleanEmpty = planLinuxGsm({
      ...baseOptions,
      adminEdgePorts: [],
      current: healthyFacts({ adminEdgeOwn: [], adminEdgeSite: false }),
    });
    expect(cleanEmpty.steps[0]?.params).not.toHaveProperty("adminEdgePorts");
    expect(cleanEmpty.steps[0]?.state).toBe("in-place");

    // B2: opening port 8080 scopes strictly to opscrew-edge-host (172.30.254.0/28).
    const withPublic = planLinuxGsm({ ...baseOptions, adminEdgePorts: [8080] });
    expect(withPublic.steps[0]?.params).toMatchObject({
      adminEdgePorts: "8080",
      adminEdgeComment: `${UFW_ADMIN_EDGE_COMMENT_PREFIX}sdtd`,
    });
    expect(withPublic.steps[0]?.title).toContain(
      `allow only the ${EDGE_HOST_NETWORK} Docker network (${EDGE_HOST_SUBNET}, never the internet) to reach admin page TCP port 8080`,
    );
    expect(withPublic.steps[0]?.state).toBe("change");
    expect(hostPlanHash(withPublic)).not.toBe(hostPlanHash(plain));

    // L1: once inspection sees the exact fixed-subnet rule, provision settles to in-place.
    const parsed = parseLinuxGsmFacts(
      `admin_edge_own=${EDGE_HOST_SUBNET}:8080 \nadmin_edge_site=present\n`,
    );
    expect(parsed.adminEdgeOwn).toEqual([`${EDGE_HOST_SUBNET}:8080`]);
    expect(parsed.adminEdgeSite).toBe(true);
    const settled = planLinuxGsm({
      ...baseOptions,
      adminEdgePorts: [8080],
      current: healthyFacts({ adminEdgeOwn: [`${EDGE_HOST_SUBNET}:8080`], adminEdgeSite: true }),
    });
    expect(settled.steps[0]?.state).toBe("in-place");

    // An old rule with a different subnet (e.g. opscrew-edge 172.18.0.0/16) is NOT in-place.
    const oldSubnet = planLinuxGsm({
      ...baseOptions,
      adminEdgePorts: [8080],
      current: healthyFacts({ adminEdgeOwn: ["172.18.0.0/16:8080"], adminEdgeSite: true }),
    });
    expect(oldSubnet.steps[0]?.state).toBe("change");

    // B3: when public is removed (adminEdgePorts: []) and stale ufw rules or site remain, plan removal.
    const staleRemoval = planLinuxGsm({
      ...baseOptions,
      adminEdgePorts: [],
      current: healthyFacts({ adminEdgeOwn: [`${EDGE_HOST_SUBNET}:8080`], adminEdgeSite: true }),
    });
    expect(staleRemoval.steps[0]?.state).toBe("change");
    expect(staleRemoval.steps[0]?.params).toMatchObject({
      adminEdgePorts: "",
      adminEdgeComment: `${UFW_ADMIN_EDGE_COMMENT_PREFIX}sdtd`,
    });
    expect(staleRemoval.steps[0]?.title).toContain(
      `remove the game's admin page ufw edge-bridge rules (comment "${UFW_ADMIN_EDGE_COMMENT_PREFIX}sdtd") and its edge site files from /srv/edge/sites`,
    );

    // Site file alone (even if ufw rule was already deleted) still triggers removal.
    const siteOnlyStale = planLinuxGsm({
      ...baseOptions,
      adminEdgePorts: [],
      current: healthyFacts({ adminEdgeOwn: [], adminEdgeSite: true }),
    });
    expect(siteOnlyStale.steps[0]?.state).toBe("change");
    expect(siteOnlyStale.steps[0]?.params).toMatchObject({ adminEdgePorts: "" });

    // linuxGsmInstalled and linuxGsmTeardownStep detect leftover admin-edge rules/sites.
    expect(
      linuxGsmInstalled({
        ...healthyFacts(),
        unitActive: false,
        unitEnabled: false,
        unitSha256: undefined,
        journalHelperSha256: undefined,
        journalSudoersSha256: undefined,
        adminEdgeOwn: [`${EDGE_HOST_SUBNET}:8080`],
      }),
    ).toBe(true);
    expect(
      linuxGsmInstalled({
        ...healthyFacts(),
        unitActive: false,
        unitEnabled: false,
        unitSha256: undefined,
        journalHelperSha256: undefined,
        journalSudoersSha256: undefined,
        adminEdgeSite: true,
      }),
    ).toBe(true);

    const teardown = linuxGsmTeardownStep(
      {
        os: { id: "ubuntu", version: "24.04", arch: "amd64" },
        docker: { installed: true, major: 27, compose: true },
        firewall: {
          ufwActive: true,
          ufwRules: [
            {
              rule: `allow from ${EDGE_HOST_SUBNET} to any port 8080 proto tcp`,
              comment: `${UFW_ADMIN_EDGE_COMMENT_PREFIX}sdtd`,
            },
          ],
        },
        apps: [],
      } as never,
      "sdtd",
      false,
    );
    expect(teardown?.id).toBe("linuxgsm");
    expect(teardown?.params.remove).toBe(true);

    for (const candidate of [
      withPublic.steps[0],
      staleRemoval.steps[0],
      planLinuxGsm({ app: "sdtd", enabled: false }).steps[0],
    ]) {
      expect(candidate).toBeDefined();
      if (candidate) {
        const scripts = linuxGsmStepScripts(candidate);
        for (const script of [scripts.check, scripts.apply, scripts.verify]) {
          const syntax = shSyntax(script);
          if (syntax !== undefined) expect(syntax.ok, syntax.stderr).toBe(true);
        }
      }
    }
  });

  it("ignores scoped opscrew-admin-edge rules in adminPortsBlocker but still blocks wildcard rules", async () => {
    const scoped = await ownServer();
    scoped.ufwRules.push({
      rule: `allow from ${EDGE_HOST_SUBNET} to any port 8080 proto tcp`,
      comment: `${UFW_ADMIN_EDGE_COMMENT_PREFIX}sdtd`,
    });
    const plan = await planPages(scoped, [LAPTOP]);
    expect(plan.findings).toEqual([]);

    const tampered = await ownServer();
    tampered.ufwRules.push({
      rule: "allow from 0.0.0.0/0 to any port 8080 proto tcp",
      comment: `${UFW_ADMIN_EDGE_COMMENT_PREFIX}sdtd`,
    });
    const blocked = await planPages(tampered, [LAPTOP]);
    expect(blocked.findings.length).toBeGreaterThan(0);
    expect(blocked.findings[0]).toMatchObject({ code: "admin-page-open" });
  });

  describe.skipIf(!SH_AVAILABLE)(
    "native game admin-edge ufw and site scripts in a real shell (B2, B3, L1, L6, L7)",
    () => {
      function gameShell(): {
        h: ShellHarness;
        run: (script: string) => ReturnType<ShellHarness["run"]>;
        ufwRules: () => string[];
        inspect: () => Promise<LinuxGsmFacts>;
      } {
        const h = new ShellHarness();
        h.write("/etc/systemd/system/.keep", "");
        h.write("/etc/sudoers.d/.keep", "");
        h.write("/tmp/.keep", "");
        h.write("/srv/edge/sites/.keep", "");
        h.write("/srv/edge/compose.yaml", "name: opscrew-edge\nx-opscrew-edge-proxy: caddy\n");
        const home = "/srv/gamesrv/sdtd";
        h.write(`${home}/linuxgsm.sh`, LGSM);
        h.write(`${home}/sdtdserver`, "#!/bin/sh\n");
        for (const f of ["linuxgsm.sh", "sdtdserver"]) chmodSync(h.native(`${home}/${f}`), 0o750);
        h.write(`${home}/.tmux/.keep`, "");
        h.write(`${home}/serverfiles/game`, "installed\n");

        for (const name of ["apt-get", "visudo", "crontab"]) h.stub(name, "exit 0");
        h.stub("curl", "exit 1");
        h.stub("dpkg", 'if [ "$1" = --print-architecture ]; then echo amd64; fi');
        h.stub("id", "echo 42");
        h.stub("pgrep", "exit 1", { log: false });
        h.stub("timeout", '[ "$1" = -k ] || exit 13\nshift 3\nexec "$@"', { log: false });
        h.stub(
          "stat",
          `case "$2" in
  %s) wc -c < "$3" | tr -d ' '; exit ;;
  %a) echo 640; exit ;;
esac
case "$3" in
  */.tmux) echo 42:42:700 ;;
  */libexec/opscrew-linuxgsm-*) echo 0:0:755 ;;
  */sudoers.d/opscrew-linuxgsm-journal-*) echo 0:0:440 ;;
  *) echo 42:42:750 ;;
esac`,
          { log: false },
        );
        h.stub(
          "runuser",
          `[ "$1" = -u ] && [ "$3" = -- ] || exit 12
export USER="$2" HOME="${h.posix("/srv/gamesrv")}/sdtd" S
shift 3
exec "$@"`,
          { log: false },
        );
        h.stub(
          "systemctl",
          `for unit do :; done
case "$1" in
  enable) touch "$S/enabled-$unit" "$S/active-$unit" ;;
  disable) rm -f "$S/enabled-$unit" ;;
  stop) rm -f "$S/active-$unit" ;;
  start) touch "$S/active-$unit" ;;
  is-active) [ -f "$S/active-$unit" ] ;;
  is-enabled) [ -f "$S/enabled-$unit" ] ;;
  is-failed) exit 1 ;;
esac`,
        );
        // Fake docker storing per-network subnets in $S/net-<name> and handling edge compose reloads.
        h.stub(
          "docker",
          `case "$1 $2" in
  "network inspect")
    net="$3"
    [ -f "$S/net-$net" ] || exit 1
    if [ "$4" = "--format" ]; then cat "$S/net-$net"; fi
    exit 0 ;;
  "network create")
    shift 2
    sub=""
    while [ $# -gt 1 ]; do
      if [ "$1" = "--subnet" ]; then sub="$2"; shift 2
      elif [ "$1" = "--gateway" ]; then shift 2
      else shift; fi
    done
    net="$1"
    printf '%s\\n' "$sub" > "$S/net-$net"
    exit 0 ;;
  "compose -p")
    case "$*" in
      *" ps -q --status running "*)
        [ -f "$S/edge-running" ] && echo "edge-cid-1"
        exit 0 ;;
      *" exec -T "*)
        [ -f "$S/edge-reload-fail" ] && exit 1
        echo "reloaded" > "$S/edge-reloaded"
        exit 0 ;;
    esac
    exit 0 ;;
  *) exit 0 ;;
esac`,
        );
        h.stub(
          "ufw",
          `f="$S/ufw"
touch "$f"
case "$1" in
  show) echo "Added user rules (see 'ufw status' for running firewall):"; cat "$f" ;;
  allow)
    shift
    rule=''
    comment=''
    while [ $# -gt 0 ]; do
      if [ "$1" = comment ]; then comment=$2; shift 2; else rule="$rule $1"; shift; fi
    done
    echo "ufw allow$rule comment '$comment'" >> "$f" ;;
  --force)
    shift 3
    rule="ufw allow $*"
    { grep -v -x -F "$rule" "$f" | grep -v -F "$rule comment '"; } > "$f.new" || true
    mv "$f.new" "$f" ;;
esac`,
        );
        const run = (script: string) =>
          h.run(
            script.replace(/\/etc\/sudoers\.d|\/usr\/local\/libexec|\/tmp\/opscrew-lgsm\./g, (p) =>
              h.posix(p),
            ),
          );
        const ufwRules = () => (h.read("/state/ufw") ?? "").split("\n").filter(Boolean);
        const inspect = () =>
          inspectLinuxGsm(
            {
              host: "localhost",
              run: async (command) => {
                const res = run(command);
                return { ...res, exitCode: res.status ?? 1, timedOut: false };
              },
            },
            "sdtd",
            "sdtdserver",
            "root",
          );
        return { h, run, ufwRules, inspect };
      }

      it("creates opscrew-edge-host, adds fixed-subnet ufw rule, passes verify & check, and settles inspect (B2, L1, L7)", async () => {
        const { h, run, ufwRules, inspect } = gameShell();
        try {
          const step = planLinuxGsm({ ...baseOptions, adminEdgePorts: [8080] }).steps[0];
          if (!step) throw new Error("Expected install step");
          const scripts = linuxGsmStepScripts(step);

          expect(run(scripts.check).stdout).toContain("state=change");
          const applied = run(scripts.apply);
          expect(applied.stderr).toBe("");
          expect(applied.status).toBe(0);
          expect(h.read(`/state/net-${EDGE_HOST_NETWORK}`)?.trim()).toBe(EDGE_HOST_SUBNET);
          expect(ufwRules()).toEqual([
            `ufw allow from ${EDGE_HOST_SUBNET} to any port 8080 proto tcp comment '${UFW_ADMIN_EDGE_COMMENT_PREFIX}sdtd'`,
          ]);
          expect(run(scripts.verify).status).toBe(0);
          expect(run(scripts.check).stdout).toContain("state=in-place");

          // Inspection reads the rule back and planLinuxGsm settles to in-place (L1).
          const facts = await inspect();
          expect(facts.adminEdgeOwn).toEqual([`${EDGE_HOST_SUBNET}:8080`]);
          const next = planLinuxGsm({
            ...baseOptions,
            adminEdgePorts: [8080],
            current: facts,
          });
          expect(next.steps[0]?.state).toBe("in-place");
        } finally {
          h.dispose();
        }
      });

      it("refuses to open ufw when opscrew-edge-host already exists with a different subnet (B2)", () => {
        const { h, run, ufwRules } = gameShell();
        try {
          h.write(`/state/net-${EDGE_HOST_NETWORK}`, "172.18.0.0/16\n");
          const step = planLinuxGsm({ ...baseOptions, adminEdgePorts: [8080] }).steps[0];
          if (!step) throw new Error("Expected install step");
          const scripts = linuxGsmStepScripts(step);
          const applied = run(scripts.apply);
          expect(applied.status).not.toBe(0);
          expect(applied.stderr).toContain(`instead of the expected ${EDGE_HOST_SUBNET}`);
          expect(ufwRules()).toEqual([]);
        } finally {
          h.dispose();
        }
      });

      it("does not make the edge's lock as root when the game has no site files there", async () => {
        const { h, run, ufwRules, inspect } = gameShell();
        try {
          const openStep = planLinuxGsm({ ...baseOptions, adminEdgePorts: [8080] }).steps[0];
          if (!openStep) throw new Error("Expected install step");
          expect(run(linuxGsmStepScripts(openStep).apply).status).toBe(0);
          h.write("/srv/edge/sites/blog.caddy", "blog.example.com {}\n");
          const closeStep = planLinuxGsm({
            ...baseOptions,
            adminEdgePorts: [],
            current: await inspect(),
          }).steps[0];
          const closed = run(linuxGsmStepScripts(closeStep as HostStep).apply);
          expect(closed.status, closed.stderr).toBe(0);
          expect(ufwRules()).toEqual([]);
          expect(h.exists("/srv/edge/.lock")).toBe(false);
          expect(h.exists("/srv/edge/sites/blog.caddy")).toBe(true);
        } finally {
          h.dispose();
        }
      });

      it("removes stale ufw rules and edge site files (including OLS _admin_*.vhconf) when public is removed (B3, L6, L7)", async () => {
        const { h, run, ufwRules, inspect } = gameShell();
        try {
          // Pre-install with port 8080 public + edge site files + another app's site file.
          const openStep = planLinuxGsm({ ...baseOptions, adminEdgePorts: [8080] }).steps[0];
          if (!openStep) throw new Error("Expected install step");
          expect(run(linuxGsmStepScripts(openStep).apply).status).toBe(0);
          h.write("/srv/edge/sites/sdtd.caddy", "admin.example.com {}\n");
          h.write("/srv/edge/sites/sdtd_admin_dashboard.vhconf", "docRoot /var/www/opscrew/\n");
          h.write("/srv/edge/sites/blog.caddy", "blog.example.com {}\n");

          const before = await inspect();
          expect(before.adminEdgeOwn).toEqual([`${EDGE_HOST_SUBNET}:8080`]);
          expect(before.adminEdgeSite).toBe(true);

          // Plan with public removed (adminEdgePorts: []).
          const closePlan = planLinuxGsm({
            ...baseOptions,
            adminEdgePorts: [],
            current: before,
          });
          expect(closePlan.steps[0]?.state).toBe("change");
          const closeScripts = linuxGsmStepScripts(closePlan.steps[0] as HostStep);
          expect(run(closeScripts.check).stdout).toContain("state=change");
          const closed = run(closeScripts.apply);
          expect(closed.stderr).toBe("");
          expect(closed.status).toBe(0);
          expect(ufwRules()).toEqual([]);
          expect(h.exists("/srv/edge/sites/sdtd.caddy")).toBe(false);
          expect(h.exists("/srv/edge/sites/sdtd_admin_dashboard.vhconf")).toBe(false);
          expect(h.exists("/srv/edge/sites/blog.caddy")).toBe(true);
          expect(run(closeScripts.verify).status).toBe(0);
          expect(run(closeScripts.check).stdout).toContain("state=in-place");

          // Next inspect + plan settles completely and omits adminEdgePorts.
          const after = await inspect();
          expect(after.adminEdgeOwn).toEqual([]);
          expect(after.adminEdgeSite).toBe(false);
          const settled = planLinuxGsm({
            ...baseOptions,
            adminEdgePorts: [],
            current: after,
          });
          expect(settled.steps[0]?.state).toBe("in-place");
          expect(settled.steps[0]?.params).not.toHaveProperty("adminEdgePorts");
        } finally {
          h.dispose();
        }
      });

      it("removes ufw rules and edge site files on linuxgsm destroy and OLS _admin_*.vhconf on app teardown (B3, L6, L7)", () => {
        const { h, run, ufwRules } = gameShell();
        try {
          const openStep = planLinuxGsm({ ...baseOptions, adminEdgePorts: [8080] }).steps[0];
          if (!openStep) throw new Error("Expected install step");
          expect(run(linuxGsmStepScripts(openStep).apply).status).toBe(0);
          h.write("/srv/edge/sites/sdtd.caddy", "admin.example.com {}\n");
          h.write("/srv/edge/sites/sdtd_admin_dashboard.vhconf", "docRoot /var/www/opscrew/\n");
          h.write("/srv/edge/sites/blog_admin_dashboard.vhconf", "docRoot /var/www/opscrew/\n");

          const rmStep = planLinuxGsm({ app: "sdtd", enabled: false }).steps[0];
          if (!rmStep) throw new Error("Expected removal step");
          const rmScripts = linuxGsmStepScripts(rmStep);
          expect(run(rmScripts.check).stdout).toContain("state=change");
          const removed = run(rmScripts.apply);
          expect(removed.stderr).toBe("");
          expect(removed.status).toBe(0);
          expect(ufwRules()).toEqual([]);
          expect(h.exists("/srv/edge/sites/sdtd.caddy")).toBe(false);
          expect(h.exists("/srv/edge/sites/sdtd_admin_dashboard.vhconf")).toBe(false);
          expect(h.exists("/srv/edge/sites/blog_admin_dashboard.vhconf")).toBe(true);
          expect(run(rmScripts.verify).status).toBe(0);
          expect(run(rmScripts.check).stdout).toContain("state=in-place");
        } finally {
          h.dispose();
        }

        // L6: app-dirs.teardown deletes `<app>_admin_*.vhconf` without touching other apps.
        const h2 = new ShellHarness();
        try {
          h2.stub("docker", "exit 0");
          h2.stub("systemctl", "exit 0");
          h2.write(
            "/srv/edge/compose.yaml",
            "name: opscrew-edge\nx-opscrew-edge-proxy: openlitespeed\n",
          );
          h2.write("/srv/apps/shop/compose.yaml", "name: shop\n");
          h2.write("/srv/edge/sites/shop.vhconf", "# shop\n");
          h2.write("/srv/edge/sites/shop_admin_dashboard.vhconf", "# shop admin\n");
          h2.write("/srv/edge/sites/blog_admin_dashboard.vhconf", "# blog admin\n");
          const teardownStep: HostStep = {
            id: "app-dirs",
            title: "Remove shop",
            state: "change",
            scope: "app",
            params: { app: "shop", remove: true, deleteData: false },
          };
          const teardownPlan: HostPlan = {
            schemaVersion: 1,
            purpose: "teardown",
            app: "shop",
            findings: [],
            steps: [teardownStep],
          };
          const tdScripts = stepScripts(teardownPlan, teardownStep);
          const applied = h2.run(tdScripts.apply);
          expect(applied.status, applied.stderr).toBe(0);
          expect(h2.exists("/srv/edge/sites/shop.vhconf")).toBe(false);
          expect(h2.exists("/srv/edge/sites/shop_admin_dashboard.vhconf")).toBe(false);
          expect(h2.exists("/srv/edge/sites/blog_admin_dashboard.vhconf")).toBe(true);
          expect(h2.run(tdScripts.verify).status).toBe(0);
        } finally {
          h2.dispose();
        }
      });

      it("preserves companion edge site files while settling or removing stale native ufw rules (Round-2 B2) and fails loudly on edge reload failure under lock (Round-2 L3)", async () => {
        const { h, run, ufwRules, inspect } = gameShell();
        try {
          // Setup: stale native ufw rule on 8080 AND live companion edge site `/srv/edge/sites/sdtd.caddy`.
          const openStep = planLinuxGsm({ ...baseOptions, adminEdgePorts: [8080] }).steps[0];
          if (!openStep) throw new Error("Expected install step");
          expect(run(linuxGsmStepScripts(openStep).apply).status).toBe(0);
          h.write("/srv/edge/sites/sdtd.caddy", "companion.example.com {}\n");

          // With keepAdminEdgeSite: true (a companion public admin page still exists), removing the
          // native page removes ONLY the ufw rule and keeps `/srv/edge/sites/sdtd.caddy` intact.
          const before = await inspect();
          const removeUfwOnly = planLinuxGsm({
            ...baseOptions,
            adminEdgePorts: [],
            keepAdminEdgeSite: true,
            current: before,
          });
          expect(removeUfwOnly.steps[0]?.state).toBe("change");
          expect(removeUfwOnly.steps[0]?.params).toMatchObject({
            adminEdgePorts: "",
            adminEdgeKeepSite: true,
          });
          expect(removeUfwOnly.steps[0]?.title).not.toContain("edge site files");

          const scripts = linuxGsmStepScripts(removeUfwOnly.steps[0] as HostStep);
          expect(run(scripts.check).stdout).toContain("state=change");
          const applied = run(scripts.apply);
          expect(applied.stderr).toBe("");
          expect(applied.status).toBe(0);
          expect(ufwRules()).toEqual([]);
          expect(h.exists("/srv/edge/sites/sdtd.caddy")).toBe(true);
          expect(run(scripts.verify).status).toBe(0);
          expect(run(scripts.check).stdout).toContain("state=in-place");

          // Next inspect + plan settles cleanly to in-place even though `/srv/edge/sites/sdtd.caddy` exists!
          const after = await inspect();
          expect(after.adminEdgeOwn).toEqual([]);
          expect(after.adminEdgeSite).toBe(true);
          const settled = planLinuxGsm({
            ...baseOptions,
            adminEdgePorts: [],
            keepAdminEdgeSite: true,
            current: after,
          });
          expect(settled.steps[0]?.state).toBe("in-place");
          expect(settled.steps[0]?.params).not.toHaveProperty("adminEdgePorts");

          // Round-2 L3: when all public pages are removed and a running edge proxy rejects the
          // reload, apply fails loudly instead of swallowing the error, and acquires `/srv/edge/.lock`.
          h.write("/srv/edge/compose.yaml", "name: opscrew-edge\nx-opscrew-edge-proxy: caddy\n");
          h.write("/state/edge-running", "1\n");
          h.write("/state/edge-reload-fail", "1\n");
          const removeAll = planLinuxGsm({
            ...baseOptions,
            adminEdgePorts: [],
            current: after,
          });
          const removeAllScripts = linuxGsmStepScripts(removeAll.steps[0] as HostStep);
          expect(removeAllScripts.apply).toContain('9>"$EDGE_DIR/.lock"');
          const failedReload = run(removeAllScripts.apply);
          expect(failedReload.status).not.toBe(0);
          expect(failedReload.stderr).toContain("reloading Caddy failed");
        } finally {
          h.dispose();
        }
      });
    },
  );
});
