import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { applyHostPlan } from "./apply";
import type { HostFacts } from "./facts";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { planMeshNetworkFilter, planPublicSsh, planTailscaleMesh } from "./plan";
import { stepScripts } from "./steps";
import {
  parseTailscaleInspect,
  parseTailscaleStatus,
  readHeadscalePolicy,
  readTailscaleStatus,
  SELF_MESH_CHECK_HELPER,
  TAILSCALE_DOCKER_DROP_IN,
  TAILSCALE_INTERFACE,
  TailscaleMeshParamsSchema,
  tailscaleDockerDropIn,
} from "./tailscale";

const BASE_FACTS = await inspectHost(new FakeHost());

function fakeFacts(overrides: Partial<HostFacts> = {}): HostFacts {
  return {
    ...BASE_FACTS,
    firewall: {
      ...BASE_FACTS.firewall,
      ufw: "active",
      ufwRules: [
        {
          rule: "allow in on tailscale0 to any port 22 proto tcp",
          comment: "opscrew-network-ssh",
        },
      ],
    },
    ...overrides,
  };
}

describe("056 Tailscale and Headscale ssh-host step", () => {
  it("validates Tailscale and Headscale params and rejects plaintext HTTP, embedded logins, or mismatched controlUrl", () => {
    expect(
      TailscaleMeshParamsSchema.safeParse({
        provider: "tailscale",
        hostname: "shop-app",
        tags: ["tag:opscrew-shop"],
        sshPort: 22,
        acceptDns: false,
      }).success,
    ).toBe(true);

    expect(
      TailscaleMeshParamsSchema.safeParse({
        provider: "headscale",
        controlUrl: "https://headscale.example.com",
        hostname: "shop-app",
        tags: ["tag:opscrew-shop"],
        sshPort: 22,
        acceptDns: false,
      }).success,
    ).toBe(true);

    expect(
      TailscaleMeshParamsSchema.safeParse({
        provider: "headscale",
        controlUrl: "http://headscale.example.com",
        hostname: "shop-app",
        tags: ["tag:opscrew-shop"],
        sshPort: 22,
        acceptDns: false,
      }).success,
    ).toBe(false);

    expect(
      TailscaleMeshParamsSchema.safeParse({
        provider: "headscale",
        controlUrl: "https://user:pass@headscale.example.com",
        hostname: "shop-app",
        tags: ["tag:opscrew-shop"],
        sshPort: 22,
        acceptDns: false,
      }).success,
    ).toBe(false);

    expect(
      TailscaleMeshParamsSchema.safeParse({
        provider: "tailscale",
        controlUrl: "https://headscale.example.com",
        hostname: "shop-app",
        tags: ["tag:opscrew-shop"],
        sshPort: 22,
        acceptDns: false,
      }).success,
    ).toBe(false);
  });

  it("plans tailscale-mesh with zero secrets, uses --auth-key=file: with stdin, and applies Headscale policy via CLI", async () => {
    const headscalePolicy = JSON.stringify(
      {
        groups: { "group:opscrew-admins": ["admin@"] },
        tagOwners: { "tag:opscrew-shop": ["group:opscrew-admins"] },
        acls: [{ action: "accept", src: ["group:opscrew-admins"], dst: ["tag:opscrew-shop:22"] }],
      },
      null,
      2,
    );
    const plan = planTailscaleMesh(
      fakeFacts(),
      {
        app: "shop",
        mesh: {
          provider: "headscale",
          controlUrl: "https://headscale.example.com",
          hostname: "shop-app",
          tags: ["tag:opscrew-shop"],
          sshPort: 22,
          acceptDns: false,
          headscalePolicy,
        },
      },
      "opscrew vpn mesh headscale",
    );

    expect(plan.findings).toEqual([]);
    expect(plan.steps).toHaveLength(1);
    const step = plan.steps[0];
    expect(step?.id).toBe("tailscale-mesh");
    expect(step?.title).toContain("Headscale ACL policy");
    expect(JSON.stringify(plan)).not.toContain("hskey-");
    expect(JSON.stringify(plan)).not.toContain("tskey-");

    const scripts = stepScripts(plan, step as NonNullable<typeof step>);
    expect(scripts.secrets).toEqual({ names: ["tailscaleAuthKey"], required: false });
    expect(scripts.apply).toContain("Missing Tailscale/Headscale auth key on standard input.");
    expect(scripts.apply).toContain('--auth-key="file:$KEY_FILE"');
    expect(scripts.apply).toContain('--login-server="$CONTROL_URL"');
    expect(scripts.apply).toContain("--netfilter-mode=off");
    expect(scripts.apply).toContain("chmod 0600");
    expect(scripts.apply).toContain("trap cleanup_temp EXIT INT TERM");
    expect(scripts.apply).toContain('headscale policy check --file "$POLICY_TMP"');
    expect(scripts.apply).toContain('headscale policy set --file "$POLICY_TMP"');
    expect(scripts.apply).toContain(TAILSCALE_DOCKER_DROP_IN);
    expect(scripts.check).toContain("self_mesh_matches");
    expect(scripts.check).toContain("tailscale status --json --peers=false");
    expect(scripts.check).toContain("tailscale debug prefs");
    expect(scripts.check).toContain("DOCKER_DROP_IN_SHA256");
    expect(scripts.verify).toContain("self_mesh_matches");
    // Verify normalizes trailing newlines from `headscale policy get` via command substitution.
    expect(scripts.verify).toContain("live_text=$(headscale policy get 2>/dev/null)");
    expect(scripts.verify).toContain("printf '%s' \"$live_text\" | sha256sum");
    expect(SELF_MESH_CHECK_HELPER).toContain(".Self.HostName == $h");
    expect(SELF_MESH_CHECK_HELPER).toContain(".Self.Tags");
    expect(SELF_MESH_CHECK_HELPER).toContain("ControlURL");
    expect(SELF_MESH_CHECK_HELPER).toContain("NetfilterMode");

    const dropIn = tailscaleDockerDropIn();
    expect(dropIn).toContain("Wants=tailscaled.service");
    expect(dropIn).toContain("After=tailscaled.service");
    expect(dropIn).toContain("ip -4 -o addr show dev tailscale0");

    // Verify applyHostPlan enforces hash approval and passes auth key ONLY via stdin.
    const seen: Array<{ command: string; input?: string }> = [];
    const authKey = fakeSecret("headscale-key");
    const remote: RemoteExec = {
      host: "203.0.113.10",
      async run(command, options): Promise<CommandResult> {
        seen.push({ command, ...(options?.input !== undefined ? { input: options.input } : {}) });
        if (command.includes("privilege.probe") || command.includes("id -u")) {
          return { exitCode: 0, stdout: "root\n", stderr: "", timedOut: false };
        }
        if (command.includes("record.read")) {
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        }
        if (command.includes("tailscale-mesh.check")) {
          return {
            exitCode: 0,
            stdout: "prev.installed=false\nstate=change\n",
            stderr: "",
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };

    const applied = await applyHostPlan(remote, plan, {
      approvedHash: hostPlanHash(plan),
      command: "opscrew vpn mesh headscale",
      secrets: { tailscaleAuthKey: authKey },
      verifyLogin: async () => true,
    });
    expect(applied.applied).toEqual(["tailscale-mesh"]);
    const applyCall = seen.find((c) => c.command.includes("tailscale-mesh.apply"));
    expect(applyCall?.input).toBe(`${authKey}\n`);
    // Key must NEVER appear in any command line sent to SSH.
    for (const call of seen) {
      expect(call.command).not.toContain(authKey);
    }
  });

  it("checks ufw status format (N/tcp on tailscale0) and ufw show added in removal scripts", () => {
    const plan = planTailscaleMesh(
      fakeFacts(),
      {
        app: "shop",
        mesh: {
          provider: "tailscale",
          hostname: "shop-app",
          tags: ["tag:opscrew-shop"],
          sshPort: 2222,
          acceptDns: false,
          remove: true,
        },
      },
      "opscrew vpn mesh tailscale --remove",
    );
    const step = plan.steps[0];
    const scripts = stepScripts(plan, step as NonNullable<typeof step>);
    expect(scripts.check).toContain(
      'ufw status 2>/dev/null | grep -qE "(^|[[:space:]])$SSH_PORT/tcp[[:space:]]+on[[:space:]]+$IFACE([[:space:]]|$)"',
    );
    expect(scripts.check).toContain(
      'ufw show added 2>/dev/null | grep -q "in on $IFACE to any port $SSH_PORT proto tcp"',
    );
    expect(scripts.verify).toContain(
      'ufw status 2>/dev/null | grep -qE "(^|[[:space:]])$SSH_PORT/tcp[[:space:]]+on[[:space:]]+$IFACE([[:space:]]|$)"',
    );
    expect(scripts.apply).toContain('rm -f "$DOCKER_DROP_IN"');
    expect(scripts.verify).toContain('if [ -f "$DOCKER_DROP_IN" ]; then return 1; fi');
  });

  it("marks planTailscaleMesh in-place ONLY when hostname, tags, controlUrl, netfilterMode=off, Docker drop-in, and ufw rule all match", () => {
    const connected = fakeFacts({
      tailscale: {
        installed: true,
        running: true,
        backendState: "Running",
        hostname: "shop-app",
        ips: ["100.64.0.10"],
        dnsName: "shop-app.tailnet.ts.net",
        tags: ["tag:opscrew-shop"],
        headscaleInstalled: false,
        controlUrl: "https://controlplane.tailscale.com",
        netfilterMode: "off",
        dockerDropInPresent: true,
      },
    });
    const inPlacePlan = planTailscaleMesh(
      connected,
      {
        app: "shop",
        mesh: {
          provider: "tailscale",
          hostname: "shop-app",
          tags: ["tag:opscrew-shop"],
          sshPort: 22,
          acceptDns: false,
        },
      },
      "opscrew vpn mesh tailscale",
    );
    expect(inPlacePlan.steps[0]?.state).toBe("in-place");

    // Tailscale netfilter mode left enabled ("on") -> "change" so --netfilter-mode=off is enforced
    const netfilterOn = fakeFacts({
      tailscale: {
        ...connected.tailscale,
        installed: true,
        running: true,
        backendState: "Running",
        hostname: "shop-app",
        ips: ["100.64.0.10"],
        dnsName: "shop-app.tailnet.ts.net",
        tags: ["tag:opscrew-shop"],
        headscaleInstalled: false,
        controlUrl: "https://controlplane.tailscale.com",
        netfilterMode: "on",
        dockerDropInPresent: true,
      },
    });
    expect(
      planTailscaleMesh(
        netfilterOn,
        {
          app: "shop",
          mesh: {
            provider: "tailscale",
            hostname: "shop-app",
            tags: ["tag:opscrew-shop"],
            sshPort: 22,
            acceptDns: false,
          },
        },
        "opscrew vpn mesh tailscale",
      ).steps[0]?.state,
    ).toBe("change");

    // Different control plane (e.g. another Headscale) with same hostname -> "change"
    const wrongTailnet = fakeFacts({
      tailscale: {
        ...connected.tailscale,
        installed: true,
        running: true,
        backendState: "Running",
        hostname: "shop-app",
        ips: ["100.64.0.10"],
        dnsName: "shop-app.other.internal",
        tags: ["tag:opscrew-shop"],
        headscaleInstalled: false,
        controlUrl: "https://other-headscale.example.com",
        netfilterMode: "off",
        dockerDropInPresent: true,
      },
    });
    expect(
      planTailscaleMesh(
        wrongTailnet,
        {
          app: "shop",
          mesh: {
            provider: "tailscale",
            hostname: "shop-app",
            tags: ["tag:opscrew-shop"],
            sshPort: 22,
            acceptDns: false,
          },
        },
        "opscrew vpn mesh tailscale",
      ).steps[0]?.state,
    ).toBe("change");

    // Missing expected tag -> "change"
    const wrongTags = fakeFacts({
      tailscale: {
        installed: true,
        running: true,
        backendState: "Running",
        hostname: "shop-app",
        ips: ["100.64.0.10"],
        dnsName: "shop-app.tailnet.ts.net",
        tags: ["tag:different-app"],
        headscaleInstalled: false,
        controlUrl: "https://controlplane.tailscale.com",
        dockerDropInPresent: true,
      },
    });
    expect(
      planTailscaleMesh(
        wrongTags,
        {
          app: "shop",
          mesh: {
            provider: "tailscale",
            hostname: "shop-app",
            tags: ["tag:opscrew-shop"],
            sshPort: 22,
            acceptDns: false,
          },
        },
        "opscrew vpn mesh tailscale",
      ).steps[0]?.state,
    ).toBe("change");

    // Server left the mesh -> state becomes "change"
    const leftMesh = fakeFacts({
      tailscale: {
        installed: true,
        running: true,
        backendState: "NeedsLogin",
        hostname: "shop-app",
        ips: [],
        dnsName: null,
        tags: [],
        headscaleInstalled: false,
      },
    });
    const driftedPlan = planTailscaleMesh(
      leftMesh,
      {
        app: "shop",
        mesh: {
          provider: "tailscale",
          hostname: "shop-app",
          tags: ["tag:opscrew-shop"],
          sshPort: 22,
          acceptDns: false,
        },
      },
      "opscrew vpn mesh tailscale",
    );
    expect(driftedPlan.steps[0]?.state).toBe("change");
  });

  it("plans a host-side network-filter on tailscale0 without any WireGuard step", () => {
    const plan = planMeshNetworkFilter(
      fakeFacts(),
      {
        app: "shop",
        filter: {
          interface: TAILSCALE_INTERFACE,
          address: "100.64.0.11",
          rules: [{ port: 5432, sources: ["100.64.0.10"] }],
        },
      },
      "opscrew provision",
    );
    expect(plan.findings).toEqual([]);
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.id).toBe("network-filter");
    expect(plan.steps[0]?.params).toEqual({
      interface: "tailscale0",
      address: "100.64.0.11",
      rules: "5432=100.64.0.10",
    });
    const scripts = stepScripts(plan, plan.steps[0] as NonNullable<(typeof plan.steps)[0]>);
    expect(scripts.apply).toContain("opscrew-network-filter-tailscale0");
  });

  it("allows closing public SSH on tailscale0 in planPublicSsh", () => {
    const plan = planPublicSsh(
      fakeFacts(),
      {
        app: "shop",
        publicSsh: {
          open: false,
          interface: TAILSCALE_INTERFACE,
          allowedCidrs: [],
          sshPort: 22,
          cloudServer: true,
        },
      },
      "opscrew secure --close-public-ssh",
    );
    expect(plan.findings).toEqual([]);
    expect(plan.steps[0]?.params.interface).toBe("tailscale0");
    expect(plan.steps[0]?.state).toBe("in-place");
  });

  it("parses tailscale status --json, inspect snippet, and reads Headscale policy", async () => {
    const json = JSON.stringify({
      BackendState: "Running",
      Self: {
        HostName: "shop-app",
        DNSName: "shop-app.tailnet.ts.net.",
        TailscaleIPs: ["100.64.0.1"],
        Online: true,
        Tags: ["tag:opscrew-shop"],
      },
      Peer: {
        "nodekey:aaa": {
          HostName: "shop-data",
          DNSName: "shop-data.tailnet.ts.net.",
          TailscaleIPs: ["100.64.0.2"],
          Online: true,
          LastHandshake: "2026-12-02T17:00:00Z",
          Tags: ["tag:opscrew-shop"],
        },
        "nodekey:bbb": {
          HostName: "laptop",
          TailscaleIPs: ["100.64.0.10"],
          Online: false,
          LastHandshake: "0001-01-01T00:00:00Z",
          Tags: ["tag:opscrew-shop-operator"],
        },
      },
    });
    const parsed = parseTailscaleStatus(json);
    expect(parsed.backendState).toBe("Running");
    expect(parsed.self?.hostname).toBe("shop-app");
    expect(parsed.self?.dnsName).toBe("shop-app.tailnet.ts.net");
    expect(parsed.peers).toHaveLength(2);
    expect(parsed.peers[0]?.lastHandshake?.toISOString()).toBe("2026-12-02T17:00:00.000Z");
    expect(parsed.peers[1]?.lastHandshake).toBeUndefined();

    const inspected = parseTailscaleInspect(
      `installed=yes\nheadscale=yes\nrunning=yes\ndropin=yes\ncontrolUrl=https://hs.example.com\nnetfilterMode=0\nstatus=${json}\n`,
    );
    expect(inspected).toEqual({
      installed: true,
      running: true,
      backendState: "Running",
      hostname: "shop-app",
      ips: ["100.64.0.1"],
      dnsName: "shop-app.tailnet.ts.net",
      tags: ["tag:opscrew-shop"],
      headscaleInstalled: true,
      controlUrl: "https://hs.example.com",
      netfilterMode: "off",
      dockerDropInPresent: true,
    });

    const remote: RemoteExec = {
      host: "203.0.113.10",
      async run(cmd): Promise<CommandResult> {
        if (cmd.includes("headscale-policy.read")) {
          return { exitCode: 0, stdout: '{"acls":[]}\n', stderr: "", timedOut: false };
        }
        return { exitCode: 0, stdout: json, stderr: "", timedOut: false };
      },
    };
    const live = await readTailscaleStatus(remote);
    expect(live).toEqual(parsed);
    expect(await readHeadscalePolicy(remote)).toBe('{"acls":[]}\n');
    expect(fakeSecret("tailscale-key")).toMatch(/^tskey-auth-/);
    expect(fakeSecret("headscale-key")).toMatch(/^hskey-auth-/);
  });

  it("reads Headscale's policy as root when told how, and never takes a failed read for none (#790)", async () => {
    const image = `caddy@sha256:${"a".repeat(64)}`;
    const calls: { command: string; input?: string }[] = [];
    const server = (exitCode: number, stdout: string): RemoteExec => ({
      host: "203.0.113.10",
      async run(command, options): Promise<CommandResult> {
        calls.push({ command, ...(options?.input === undefined ? {} : { input: options.input }) });
        return { exitCode, stdout, stderr: "" };
      },
    });
    const access = { privilege: "docker", rootImage: image } as const;
    expect(await readHeadscalePolicy(server(0, '{"acls":[]}'), undefined, access)).toBe(
      '{"acls":[]}',
    );
    expect(calls[0]?.command).toMatch(/^docker run .*nsenter/);
    expect(calls[0]?.input).toContain("/srv/opscrew/addons/headscale/config/policy.hujson");
    await expect(
      readHeadscalePolicy(server(1, ""), undefined, { privilege: "sudo", rootImage: image }),
    ).rejects.toThrow(/could not read Headscale's policy/);
    expect(calls[1]?.command).toMatch(/^sudo -n /);
    await expect(readHeadscalePolicy(server(1, ""))).rejects.toThrow(
      /could not read Headscale's policy/,
    );
  });

  describe.skipIf(!BASH_AVAILABLE)("the policy read, in a real shell (#790)", () => {
    const FILE = "/srv/hs/policy.hujson";
    const RULES = '{"acls":[]} // mine';

    /** The policy read with `headscale` answering as `cli` says (not installed without it). */
    async function read(cli: string | undefined, files: Record<string, string> = {}, cat?: string) {
      const shell = new ShellHarness();
      try {
        if (cli !== undefined) shell.stub("headscale", cli);
        if (cat !== undefined) shell.stub("cat", cat);
        for (const [path, content] of Object.entries(files)) shell.write(path, content);
        const remote: RemoteExec = {
          host: "203.0.113.10",
          async run(command): Promise<CommandResult> {
            const { status, stdout, stderr } = shell.run(command);
            return { exitCode: status ?? 1, stdout, stderr };
          },
        };
        return await readHeadscalePolicy(remote, FILE);
      } finally {
        shell.dispose();
      }
    }
    const fails = (words: string) => `echo 'Error: loading ACL policy: ${words}' >&2; exit 1`;

    it("takes Headscale's own answer, and its words that none is set for none", async () => {
      expect((await read(`echo '${RULES}'`, { [FILE]: "{}" })).trim()).toBe(RULES);
      const none = fails(
        "rpc error: code = Unknown desc = loading ACL from database: acl policy not found",
      );
      expect(await read(none)).toBe("");
      // The database has none: an old file isn't Headscale's policy.
      expect(await read(none, { [FILE]: RULES })).toBe("");
      const noPath = fails('reading policy from path "": open : no such file or directory');
      expect(await read(noPath)).toBe("");
      expect(await read(noPath, { [FILE]: RULES })).toBe(RULES);
    });

    it.each([
      ["Headscale isn't running", "connecting to headscale: context deadline exceeded"],
      ["the database can't be read", "loading ACL from database: database is locked"],
      [
        "its file is missing",
        'reading policy from path "/etc/headscale/p.hujson": open: no such file',
      ],
    ])("stops when %s, with a file or without one", async (_when, words) => {
      const unsaid = /didn't say which access policy it has/;
      await expect(read(fails(words))).rejects.toThrow(unsaid);
      await expect(read(fails(words), { [FILE]: RULES })).rejects.toThrow(unsaid);
    });

    it("without Headscale's command reads the file, none only when there is no file", async () => {
      expect(await read(undefined)).toBe("");
      expect(await read(undefined, { [FILE]: RULES })).toBe(RULES);
      const addon = "/srv/opscrew/addons/headscale/config/policy.hujson";
      expect(await read(undefined, { [addon]: RULES })).toBe(RULES);
      await expect(read(undefined, { [addon]: RULES }, "exit 1")).rejects.toThrow(
        /could not read Headscale's access policy in .*policy\.hujson/,
      );
    });
  });

  it("binds tailscale0 network-filter ACCEPT rules to -i tailscale0 (anti-spoofing) and flags spoofable rules in parser", async () => {
    const { networkFilterRuleSpecs } = await import("./network-filter");
    const { parseNetworkFilterRules } = await import("./parse");
    const specs = networkFilterRuleSpecs({
      interface: "tailscale0",
      address: "100.64.0.11",
      rules: [{ port: 5432, sources: ["100.64.0.10"] }],
    });
    expect(specs[0]).toBe(
      "-i tailscale0 -s 100.64.0.10/32 -p tcp -m conntrack --ctstate NEW --ctorigdst 100.64.0.11 --ctorigdstport 5432 --ctdir ORIGINAL -j ACCEPT",
    );
    // Drop rules stay interface-agnostic so spoofed packets on eth0/other interfaces are dropped.
    expect(specs[1]).not.toContain("-i tailscale0");
    expect(specs[2]).not.toContain("-i tailscale0");

    // Parser accepts `-i tailscale0` rules and rejects rules missing `-i tailscale0` when required.
    const withIface = specs.map((s) => `-A OPSCREW-tailscale0 ${s}`);
    expect(parseNetworkFilterRules(withIface, "tailscale0")).toEqual([
      { port: 5432, sources: ["100.64.0.10"] },
    ]);
    const spoofable = [
      "-A OPSCREW-tailscale0 -s 100.64.0.10/32 -p tcp -m conntrack --ctstate NEW --ctorigdst 100.64.0.11 --ctorigdstport 5432 --ctdir ORIGINAL -j ACCEPT",
      "-A OPSCREW-tailscale0 -p tcp -m conntrack --ctstate NEW --ctorigdst 100.64.0.11 --ctorigdstport 5432 --ctdir ORIGINAL -j DROP",
    ];
    expect(parseNetworkFilterRules(spoofable, "tailscale0")).toEqual([]);
  });

  it("uses tailscale set --netfilter-mode=off without demanding a fresh pre-auth key on an already-joined node", async () => {
    const { tailscaleMeshStepScripts } = await import("./tailscale");
    const plan = planTailscaleMesh(
      {
        ...BASE_FACTS,
        tailscale: {
          installed: true,
          running: true,
          backendState: "Running",
          hostname: "shop-app",
          ips: ["100.64.0.10"],
          dnsName: null,
          tags: ["tag:opscrew-shop"],
          headscaleInstalled: false,
          controlUrl: "https://controlplane.tailscale.com",
          netfilterMode: "on",
          dockerDropInPresent: true,
        },
      },
      {
        app: "shop",
        mesh: {
          provider: "tailscale",
          hostname: "shop-app",
          tags: ["tag:opscrew-shop"],
          sshPort: 22,
          acceptDns: false,
        },
      },
      "opscrew vpn mesh tailscale",
    );
    const step = plan.steps[0];
    expect(step?.state).toBe("change");
    if (step === undefined) return;
    const scripts = tailscaleMeshStepScripts(step);
    expect(scripts.secrets).toEqual({ names: ["tailscaleAuthKey"], required: false });
    expect(scripts.apply).toContain("self_mesh_identity_matches");
    expect(scripts.apply).toContain(
      'tailscale set --netfilter-mode=off --accept-dns="$ACCEPT_DNS"',
    );
    expect(scripts.apply).toContain("ufw allow in proto udp to any port 41641");
  });
});
