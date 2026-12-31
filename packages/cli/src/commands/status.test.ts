import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  allocateNetwork,
  CONTROLLERS_MARK,
  MONITORING_STATUS_COMMAND,
  recordApprovedControllerHash,
  recordServerAddress,
  serverAddressesFile,
} from "@opscrew/agents";
import {
  FakeCloudflare,
  FakeGitHub,
  ScriptedRunner,
  SERVER_IPV4,
  SERVER_IPV6,
  testKeyMaker,
  testKeyPair,
  testPlan,
} from "@opscrew/agents/testing";
import type { RemoteExec } from "@opscrew/contracts";
import { claimLocalState, ProjectStateStore, resolveProjectPaths, sha256Hex } from "@opscrew/core";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { main } from "../program";
import { createTestContext } from "../test-context";

const argv = (...args: string[]) => ["node", "opscrew", ...args];

let dir: string;
/** The environment with OpsCrew's folder for this test. */
let home: { OPSCREW_HOME: string };
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "opscrew-status-"));
  home = { OPSCREW_HOME: path.join(dir, "opscrew-home") };
  execFileSync("git", ["init", "-q", dir]);
  claimLocalState(resolveProjectPaths(dir, { env: home }));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A provisioned project: the plan (without any address) and the address in the local state. */
async function provisioned(): Promise<void> {
  const paths = resolveProjectPaths(dir, { env: home });
  await writeArtifact("plan", paths.files.plan, testPlan({ deployed: true, userSecret: false }));
  await recordServerAddress(paths, { ipv4: SERVER_IPV4, ipv6: SERVER_IPV6 });
  await new ProjectStateStore(paths.files.state).markPhase("provision", "ok");
}

describe("opscrew status and the server's address", () => {
  it("shows the address from OpsCrew's local state", async () => {
    await provisioned();
    const ctx = createTestContext({ cwd: dir, env: home });
    expect(await main(argv("status"), ctx)).toBe(0);
    expect(ctx.output).toMatch(/provision\s+ok/);
    expect(ctx.output).toContain(
      `Server address (kept on this computer only, never in the repository):\n  ${SERVER_IPV4} (IPv6 ${SERVER_IPV6})\n`,
    );
  });

  it("says that Bitbucket's pipeline file holds the address too (#638)", async () => {
    await provisioned();
    const paths = resolveProjectPaths(dir, { env: home });
    const plan = testPlan({ deployed: true, userSecret: false });
    await writeArtifact(
      "plan",
      paths.files.plan,
      DeployPlanSchema.parse({
        ...plan,
        cicd: { provider: "bitbucket-pipelines", registry: "bitbucket-packages", branch: "main" },
      }),
    );
    const ctx = createTestContext({ cwd: dir, env: home });
    await main(argv("status"), ctx);
    expect(ctx.output).toContain("Server address (also in bitbucket-pipelines.yml, where everyone");
    expect(ctx.output).not.toContain("never in the repository");
  });

  it("still shows a plan with web copies on demand and no pool, and says what to add (100)", async () => {
    await provisioned();
    const { plan } = resolveProjectPaths(dir, { env: home }).files;
    await writeFile(
      plan,
      `${await readFile(plan, "utf8")}scaling:\n  autoscale:\n    app: shop\n    environment: prod\n    poolMode: on-demand\n    statelessCopies: [pool-1, pool-2]\n    minCopies: 1\n    maxCopies: 3\n    triggers:\n      - { metric: cpu_percent, scaleOutAbove: 70, scaleInBelow: 25 }\n    monthlyBudgetCap: { amount: 40, currency: EUR }\n`,
    );
    const ctx = createTestContext({ cwd: dir, env: home });
    expect(await main(argv("status"), ctx)).toBe(0);
    expect(ctx.errors).toMatch(/scaling\.pool is required.*name the provider.*goes on without it/);
    expect(ctx.output).toContain("\nImage signing: off (the default).");
    const ip = createTestContext({ cwd: dir, env: home });
    expect(await main(argv("status", "--ip"), ip)).toBe(0);
    expect(ip.output).toBe(`${SERVER_IPV4}\n`);
  });

  it("shows the image builder and the deploy strategy with their reasons", async () => {
    const paths = resolveProjectPaths(dir, { env: home });
    const plan = testPlan({ userSecret: false });
    const build = {
      builder: "railpack" as const,
      chosen: "auto" as const,
      reason: "Rust: Railpack builds it.",
      runtime: { language: "rust" as const, version: "1.98" },
      probe: "bash" as const,
    };
    await writeArtifact("plan", paths.files.plan, { ...plan, app: { ...plan.app, build } });
    await new ProjectStateStore(paths.files.state).markPhase("design", "ok");
    const ctx = createTestContext({ cwd: dir, env: home });
    expect(await main(argv("status"), ctx)).toBe(0);
    expect(ctx.output).toContain("\nImage builder: railpack. Rust: Railpack builds it.\n");
    expect(ctx.output).toContain("\nDeploys: rolling. New versions start next to the running one");
    // The supply-chain settings, with what each does and the setting that changes it.
    expect(ctx.output).toContain("\nImage signing: off (the default). Set supplyChain.sign: true");
    expect(ctx.output).toContain("\nDeploy tags: off (the default). Set cicd.deployTags.enabled");
    expect(ctx.output).toContain(
      "\nImage retention: keeps the newest 10 deployed images in GitHub's container registry, never the running or the previous one",
    );
  });

  it("shows signing, deploy tags and image retention as plan.yaml sets them", async () => {
    const paths = resolveProjectPaths(dir, { env: home });
    const plan = testPlan({ userSecret: false });
    await writeArtifact("plan", paths.files.plan, {
      ...plan,
      supplyChain: { sign: true },
      cicd: {
        ...plan.cicd,
        deployTags: { enabled: true, release: true },
        imageRetention: { enabled: false, keep: 10 },
      },
    });
    const ctx = createTestContext({ cwd: dir, env: home });
    expect(await main(argv("status"), ctx)).toBe(0);
    expect(ctx.output).toContain(
      "\nImage signing: on. Each image gets a keyless cosign signature.",
    );
    expect(ctx.output).toContain("Sigstore's public log");
    expect(ctx.output).toContain(
      "\nDeploy tags: on. Each healthy deploy tags its commit deploy-<UTC time> and gets a GitHub Release naming the image digest.",
    );
    expect(ctx.output).toContain("\nImage retention: off. Every deployed image stays");
  });

  it("prints only the IPv4 address with --ip, for ssh deploy@$(opscrew status --ip)", async () => {
    await provisioned();
    const ctx = createTestContext({ cwd: dir, env: home });
    expect(await main(argv("status", "--ip"), ctx)).toBe(0);
    expect(ctx.output).toBe(`${SERVER_IPV4}\n`);
  });

  it("still shows the phases when .opscrew/server.json is damaged, with a note on what to do", async () => {
    await provisioned();
    const paths = resolveProjectPaths(dir, { env: home });
    await writeFile(serverAddressesFile(paths), "{ not json");
    const ctx = createTestContext({ cwd: dir, env: home });
    expect(await main(argv("status"), ctx)).toBe(0);
    expect(ctx.output).toMatch(/provision\s+ok/);
    const note = ctx.output
      .split("\n")
      .filter((line) => line.startsWith("Server address: unknown."));
    expect(note).toHaveLength(1);
    expect(note[0]).toContain(".opscrew/server.json) is damaged");
    expect(note[0]).toContain("Delete .opscrew/server.json and run the command again");
    expect(ctx.output).not.toContain(SERVER_IPV4);

    // --ip has nothing to print: it stops with the same explanation.
    const ip = createTestContext({ cwd: dir, env: home });
    expect(await main(argv("status", "--ip"), ip)).not.toBe(0);
    expect(ip.output).toBe("");
    expect(ip.errors).toContain("is damaged");
  });

  it("shows the proxy, each certificate's expiry and the recovery copy (FR-1462)", async () => {
    const paths = resolveProjectPaths(dir, { env: home });
    const plan = testPlan({ deployed: true, domain: "shop.example.com", userSecret: false });
    await writeArtifact("plan", paths.files.plan, {
      ...plan,
      dns: { ...plan.dns, proxied: false },
      deployment: { ...plan.deployment, firstDeployAt: "2026-10-11T12:00:00.000Z" },
    });
    const ctx = createTestContext({ cwd: dir, env: home });
    withServices(ctx, {
      clock: { now: () => new Date("2026-10-21T12:00:00.000Z") },
      verify: {
        tlsConnect: async () => ({
          subjectAltNames: ["shop.example.com"],
          validFrom: "2026-10-01T00:00:00.000Z",
          validTo: "2026-12-30T00:00:00.000Z",
          issuer: "Let's Encrypt",
        }),
      },
    });
    expect(await main(argv("status"), ctx)).toBe(0);
    expect(ctx.output).toContain("\nProxy: Caddy\n");
    expect(ctx.output).toContain(
      "\nCertificates:\n  shop.example.com (from Let's Encrypt): expires 2026-12-30 (69 days left)\n",
    );
    expect(ctx.output).toContain("\nSecrets copy: none yet (`opscrew provision` makes it).\n");
  });

  describe("the app's components (FR-1331)", () => {
    /** A deployed plan with a worker and MySQL, after a deploy `opscrew verify` saw. */
    async function deployedWithComponents(): Promise<void> {
      await provisioned();
      const paths = resolveProjectPaths(dir, { env: home });
      const base = testPlan({ deployed: true, userSecret: false });
      await writeArtifact(
        "plan",
        paths.files.plan,
        DeployPlanSchema.parse({
          ...base,
          deployment: { ...base.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
          processes: {
            workers: [{ name: "worker", command: "node worker.js", source: "procfile" }],
          },
          services: [
            ...base.services,
            { kind: "mysql", version: "8.4", memoryMb: 512, reason: "mysql2", licence: "GPL-2.0" },
          ],
        }),
      );
    }
    /** The deploy user's shell, answering `docker ps` (or failing with `exitCode`). */
    function shell(stdout: string, exitCode = 0) {
      const hosts: string[] = [];
      const remote = (host: string): RemoteExec => {
        hosts.push(host);
        return { host, run: async () => ({ exitCode, stdout, stderr: "" }) };
      };
      return { remote, hosts };
    }

    it("shows the private network: each device's last handshake, the grants and public SSH", async () => {
      const paths = resolveProjectPaths(dir, { env: home });
      const base = testPlan({ deployed: true, userSecret: false });
      const plan = DeployPlanSchema.parse({
        ...base,
        deployment: { ...base.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
      });
      const { network } = allocateNetwork(plan, {}, testKeyMaker());
      const prefix = network.range.split(".").slice(0, 3).join(".");
      const laptop = testKeyPair("laptop");
      await writeArtifact(
        "plan",
        paths.files.plan,
        DeployPlanSchema.parse({
          ...plan,
          network: {
            ...network,
            devices: [
              {
                name: "laptop",
                address: `${prefix}.100`,
                publicKey: laptop.publicKey,
                addedAt: "2026-10-12T10:00:00.000Z",
              },
            ],
            grants: [{ device: "laptop", service: "db", access: "read-only" }],
          },
        }),
      );
      await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
      const now = new Date("2026-10-12T12:00:00.000Z");
      const ctx = withServices(createTestContext({ cwd: dir, env: home }), {
        clock: { now: () => now },
        provision: { remote: shell("shop-app-1|running\nshop-db-1|running\n").remote },
        // The login becomes root through Docker; the laptop's last handshake was a minute ago.
        vpn: {
          remote: async (host) => ({
            host,
            run: async () => ({ exitCode: 0, stdout: "docker\n", stderr: "" }),
          }),
          readWireGuard: async () => [
            {
              publicKey: laptop.publicKey,
              latestHandshake: new Date(now.getTime() - 60_000),
              allowedIps: [`${prefix}.100/32`],
            },
          ],
        },
      });
      expect(await main(argv("status"), ctx), ctx.errors).toBe(0);
      expect(ctx.output).toContain(
        [
          `Private network (${network.range}):`,
          `  Device laptop (${prefix}.100): last handshake with server app 1 minute ago`,
          "  Access: device laptop to PostgreSQL (db), read-only",
          "  Public SSH: open on every server",
        ].join("\n"),
      );
      expect(ctx.output).not.toContain(laptop.privateKey);
    });

    it("lists each component and whether it runs, read over SSH as the deploy user", async () => {
      await deployedWithComponents();
      const ssh = shell("shop-app-1|running\nshop-worker-1|exited\nshop-db-1|running\n");
      const ctx = withServices(createTestContext({ cwd: dir, env: home }), {
        provision: { remote: ssh.remote },
      });
      expect(await main(argv("status"), ctx)).toBe(0);
      // The components (reusing the same shell for the 079 stopped marker), then the snapshots (024).
      expect(ssh.hosts).toEqual([SERVER_IPV4, SERVER_IPV4]);
      expect(ctx.output).toContain(
        [
          "Components:",
          "  The web process (app): running",
          "  The worker (worker): stopped",
          "  PostgreSQL (db): running",
          "  MySQL (mysql): no container",
        ].join("\n"),
      );
    });

    it("shows the resource figures with their flags, and the scheduled check's state and alerts", async () => {
      const paths = resolveProjectPaths(dir, { env: home });
      const base = testPlan({ deployed: true, userSecret: false });
      await writeArtifact(
        "plan",
        paths.files.plan,
        DeployPlanSchema.parse({
          ...base,
          deployment: { ...base.deployment, firstDeployAt: "2026-10-11T09:00:00.000Z" },
          processes: {
            workers: [{ name: "worker", command: "node worker.js", source: "procfile" }],
          },
          observability: { check: { enabled: true } },
        }),
      );
      await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
      // The project's deploy key: the figures are read as the deploy user.
      await mkdir(path.dirname(paths.files.deployKey), { recursive: true });
      await writeFile(paths.files.deployKey, "placeholder for the deploy key file\n");
      const MIB = 1024 ** 2;
      const stats = (name: string, cpu: string, memory: string) =>
        JSON.stringify({ CPUPerc: cpu, MemUsage: memory, Name: name, MemPerc: "1.00%" });
      const figures = [
        "==opscrew-figures:cpus",
        "2",
        "==opscrew-figures:load",
        "0.52 0.40 0.31 1/123 4567",
        "==opscrew-figures:memory",
        "               total        used        free      shared  buff/cache   available",
        "Mem:      4000000000  1500000000   500000000     1000000  2000000000  2400000000",
        "==opscrew-figures:disk",
        "Filesystem        1-blocks        Used   Available Capacity Mounted on",
        "/dev/sda1      40000000000 39000000000  1000000000      98% /",
        "==opscrew-figures:stats",
        stats("shop-app-1", "3.25%", "486.4MiB / 512MiB"),
        stats("shop-worker-1", "0.10%", "40MiB / 3.725GiB"),
        "==opscrew-figures:inspect",
        JSON.stringify({
          name: "/shop-app-1",
          restarts: 0,
          startedAt: "2026-10-11T09:59:59Z",
          memoryLimit: 512 * MIB,
        }),
        JSON.stringify({
          name: "/shop-worker-1",
          restarts: 1,
          startedAt: "2026-10-11T11:30:00Z",
          memoryLimit: 0,
        }),
        "",
      ].join("\n");
      const remote = (host: string): RemoteExec => ({
        host,
        run: async (command) => ({
          exitCode: 0,
          stdout: command.startsWith("export LC_ALL=C")
            ? figures
            : "shop-app-1|running\nshop-worker-1|running\nshop-db-1|running\n",
          stderr: "",
        }),
      });
      const github = new FakeGitHub();
      github.workflowStates.set("opscrew-check.yml", "active");
      github.issues.set("opscrew-check", [
        {
          number: 12,
          title: "shop (prod): the disk is filling up",
          url: "https://github.com/acme/shop/issues/12",
          body: "",
          createdAt: "2026-10-11T11:00:00Z",
        },
      ]);
      const ctx = withServices(createTestContext({ cwd: dir, env: home }), {
        clock: { now: () => new Date("2026-10-11T12:00:00.000Z") },
        // The repository's GitHub remote, for the scheduled check.
        runner: new ScriptedRunner((_command, args) =>
          args.includes("get-url")
            ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
            : { exitCode: 1, stdout: "", stderr: "" },
        ),
        provision: { remote, github },
      });
      expect(await main(argv("status"), ctx), ctx.errors).toBe(0);
      expect(ctx.output).toContain(
        [
          "Resources (read now):",
          "  Server: load 0.52, 0.40, 0.31 (1, 5 and 15 minutes) on 2 CPUs; memory 1.5 GB used of 3.7 GB; disk 36.3 GB used, 954 MB free of 37.3 GB (98% full)",
          "  The web process (app): CPU 3.3%, memory 486 MB of 512 MB (95%), 0 restarts, started 2 hours ago",
          "  The worker (worker): CPU 0.1%, memory 40 MB (no limit), 1 restart, started 30 minutes ago",
        ].join("\n"),
      );
      // Each flag: the disk past 95% (high), the memory near its limit, the restart.
      expect(ctx.output).toMatch(/\n {2}High: The server's disk is 98% full/);
      expect(ctx.output).toContain(
        "  Warning: The web process (app) uses 95% of its 512 MB memory limit.",
      );
      expect(ctx.output).toContain(
        "  Warning: The worker (worker) restarted 1 time since the last deploy",
      );
      expect(ctx.output).toContain(
        [
          "Scheduled check (.github/workflows/opscrew-check.yml, read from GitHub now):",
          "  State: on",
          "  Open alerts:",
          "    #12 shop (prod): the disk is filling up: https://github.com/acme/shop/issues/12",
        ].join("\n"),
      );
      expect(ctx.output).not.toContain("could not read the resource figures");
    });

    it("a server it cannot read leaves a note, and the rest of status is shown", async () => {
      await deployedWithComponents();
      const ssh = shell("", 255);
      const ctx = withServices(createTestContext({ cwd: dir, env: home }), {
        provision: { remote: ssh.remote },
      });
      expect(await main(argv("status"), ctx)).toBe(0);
      expect(ctx.output).toMatch(/provision\s+ok/);
      expect(ctx.output).toContain("Components (from opscrew/plan.yaml):\n  The web process (app)");
      expect(ctx.output).toContain(
        "OpsCrew could not check whether they run. OpsCrew could not read the app's containers on the server over SSH (exit code 255).",
      );
    });

    it("before a deploy was seen, lists them from the plan without connecting; --ip never connects", async () => {
      await provisioned();
      const ssh = shell("");
      const ctx = withServices(createTestContext({ cwd: dir, env: home }), {
        provision: { remote: ssh.remote },
      });
      expect(await main(argv("status"), ctx)).toBe(0);
      expect(ctx.output).toContain(
        "Components (from opscrew/plan.yaml):\n  The web process (app)\n  PostgreSQL (db)\n",
      );
      await deployedWithComponents();
      const ip = withServices(createTestContext({ cwd: dir, env: home }), {
        provision: { remote: ssh.remote },
      });
      expect(await main(argv("status", "--ip"), ip)).toBe(0);
      expect(ssh.hosts).toEqual([]);
    });
  });

  it("with self-hosted monitoring, a line on whether every server sent within 5 minutes", async () => {
    await provisioned();
    const paths = resolveProjectPaths(dir, { env: home });
    const base = testPlan({ deployed: true, userSecret: false });
    await writeArtifact(
      "plan",
      paths.files.plan,
      DeployPlanSchema.parse({
        ...base,
        observability: {
          ...base.observability,
          monitoring: {
            enabled: true,
            where: { kind: "app" },
            versions: { prometheus: "3.15.1", loki: "3.7.9", grafana: "13.3.0", alloy: "1.21.3" },
            retention: { metricsDays: 15, logsDays: 7, metricsMaxGb: 23 },
          },
        },
      }),
    );
    const now = new Date("2026-11-04T12:00:00.000Z");
    const seconds = now.getTime() / 1000;
    /** The stack on the app's server: the app's figures arrived `ago` seconds before now. */
    const stack = (ago: number) => (host: string) => ({
      host,
      run: async (command: string) =>
        command === MONITORING_STATUS_COMMAND
          ? {
              exitCode: 0,
              stdout: [
                "==opscrew-monitoring:figures",
                JSON.stringify({
                  status: "success",
                  data: {
                    resultType: "vector",
                    result: [
                      {
                        metric: { app: "shop", env: "prod", server: "app" },
                        value: [seconds, String(seconds - ago)],
                      },
                    ],
                  },
                }),
              ].join("\n"),
              stderr: "",
            }
          : { exitCode: 255, stdout: "", stderr: "" },
    });
    const sending = withServices(createTestContext({ cwd: dir, env: home }), {
      clock: { now: () => now },
      provision: { remote: stack(20) },
    });
    expect(await main(argv("status"), sending), sending.errors).toBe(0);
    expect(sending.output).toContain(
      "\nMonitoring: 1 server sending to the monitoring stack on server app, each within the last 5 minutes.\n",
    );
    const silent = withServices(createTestContext({ cwd: dir, env: home }), {
      clock: { now: () => now },
      provision: { remote: stack(900) },
    });
    expect(await main(argv("status"), silent), silent.errors).toBe(0);
    expect(silent.output).toContain(
      "\nMonitoring: server app sent nothing to the monitoring stack on server app for more than 5 minutes. Check its agent, Grafana Alloy, and its link on the private network;",
    );
  });

  it("shows a due renewal of a domain OpsCrew bought, and nothing without one (FR-3113)", async () => {
    const paths = resolveProjectPaths(dir, { env: home });
    const plan = testPlan({ domain: "example.com", userSecret: false });
    const renewal = {
      item: "example.com",
      provider: "cloudflare" as const,
      price: { amount: 10.44, currency: "USD" as const },
      next: "2026-11-30T12:00:00.000Z",
      autoRenew: false,
    };
    const cf = new FakeCloudflare();
    cf.own("example.com", { expiresAt: renewal.next, autoRenew: false });
    const run = async () => {
      const ctx = createTestContext({ cwd: dir, env: home });
      withServices(ctx, {
        clock: { now: () => new Date("2026-11-20T12:00:00.000Z") },
        domain: cf.services(),
      });
      expect(await main(argv("status"), ctx)).toBe(0);
      return ctx.output;
    };

    await writeArtifact("plan", paths.files.plan, plan);
    expect(await run()).not.toContain("renew");
    expect(cf.events).toEqual([]);

    await writeArtifact("plan", paths.files.plan, {
      ...plan,
      cost: { ...plan.cost, renewals: [renewal] },
    });
    expect(await run()).toContain(
      "\nWarning: auto-renew is off for example.com, so it expires on 2026-11-30 unless you renew it. Turn it on with `opscrew domain auto-renew on`.\n",
    );
    expect(cf.events).toEqual(["accounts", "getDomain example.com"]);
  });

  it("says where the address is when this computer does not know it", async () => {
    const paths = resolveProjectPaths(dir, { env: home });
    await writeArtifact("plan", paths.files.plan, testPlan({ deployed: true, userSecret: false }));
    const ctx = createTestContext({ cwd: dir, env: home });
    expect(await main(argv("status", "--ip"), ctx)).toBe(1);
    expect(ctx.output).toBe("");
    expect(ctx.errors).toContain("OpsCrew does not know the server's address on this computer.");
    expect(ctx.errors).toContain("the computer that ran `opscrew provision`");

    const plain = createTestContext({ cwd: dir, env: home });
    expect(await main(argv("status"), plain)).toBe(0);
    expect(plain.output).not.toContain("Server address");
  });

  it("shows the managed load balancer cutover stage in prepare, active, and rollback states", async () => {
    const paths = resolveProjectPaths(dir, { env: home });
    const base = testPlan({ domain: "shop.example.com", deployed: true, userSecret: false });
    const withCopy = (kind: "provider" | "edge", stage: "prepare" | "active" | "rollback") =>
      DeployPlanSchema.parse({
        ...base,
        dns: { ...base.dns, provider: "cloudflare", proxied: true },
        security: { ...base.security, httpAllowedFrom: "any" },
        app: { ...base.app, servers: ["web2"] },
        servers: [
          {
            name: "web2",
            target: {
              provider: "hetzner",
              mode: "vps-compose",
              location: "nbg1",
              serverType: "cx23",
              backups: false,
            },
          },
        ],
        scaling: {
          loadBalancer:
            kind === "provider"
              ? { kind: "provider", policy: "least_conn", size: "lb11" }
              : { kind: "edge", policy: "least_conn" },
        },
        deployment: {
          ...base.deployment,
          loadBalancer: {
            id: "8801",
            stage,
            size: "lb11",
            policy: "least_conn",
          },
        },
        network: {
          range: "10.200.4.0/24",
          members: [
            { name: "app", address: "10.200.4.1", port: 51820, publicKey: `${"1".repeat(42)}A=` },
            { name: "web2", address: "10.200.4.2", port: 51820, publicKey: `${"2".repeat(42)}A=` },
          ],
        },
      });

    for (const [kind, stage, expected] of [
      ["provider", "prepare", "provider load balancer (lb11), prepare: least_conn"],
      ["provider", "active", "provider load balancer (lb11), active: least_conn"],
      ["edge", "rollback", "edge load balancer (provider load balancer rollback): least_conn"],
    ] as const) {
      await writeArtifact("plan", paths.files.plan, withCopy(kind, stage));
      const ctx = createTestContext({ cwd: dir, env: home });
      expect(await main(argv("status"), ctx), ctx.errors).toBe(0);
      expect(ctx.output).toContain(expected);
    }
  });

  it("shows controller status in human and --json outputs and copies actions into audit log once", async () => {
    const paths = resolveProjectPaths(dir, { env: home });
    const base = testPlan({ deployed: true, userSecret: false });
    await writeArtifact(
      "plan",
      paths.files.plan,
      DeployPlanSchema.parse({
        ...base,
        deployment: { ...base.deployment, firstDeployAt: "2026-12-01T09:00:00.000Z" },
      }),
    );
    await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
    await mkdir(path.dirname(paths.files.deployKey), { recursive: true });
    await writeFile(paths.files.deployKey, "placeholder deploy key\n");
    const recipeHash = sha256Hex("crash-loop-v1");
    await recordApprovedControllerHash(paths, "crash-loop", recipeHash);

    const deploysAndControllers = [
      "==opscrew-deploys:running",
      `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`,
      "==opscrew-deploys:previous",
      `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`,
      "==opscrew-deploys:since",
      String(Date.UTC(2026, 11, 4, 20, 10) / 1000),
      `${CONTROLLERS_MARK}present`,
      `${CONTROLLERS_MARK}crash-loop-hash`,
      recipeHash,
      `${CONTROLLERS_MARK}crash-loop-state`,
      JSON.stringify({ armed: false, disarmedReason: "rolled back after crash loop" }),
      `${CONTROLLERS_MARK}paused`,
      JSON.stringify({
        fromDigest: `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`,
        toDigest: `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`,
        pausedAt: "2026-12-04T20:10:00Z",
        reason: "rollback",
      }),
      `${CONTROLLERS_MARK}actions`,
      JSON.stringify({
        time: "2026-12-04T20:10:00Z",
        controller: "crash-loop",
        recipeHash,
        action: "rollback-once",
        reason: "Rolled back after 3 restarts.",
        from: `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`,
        to: `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`,
        holder: "cli-inv-1",
        alertOwner: true,
      }),
      "",
    ].join("\n");

    const remote = (host: string): RemoteExec => ({
      host,
      run: async (command) => ({
        exitCode: 0,
        stdout: command.includes("==opscrew-deploys:")
          ? deploysAndControllers
          : "shop-app-1|running\nshop-db-1|running\n",
        stderr: "",
      }),
    });

    // Human output (syncs action into audit log on first call)
    const human = withServices(createTestContext({ cwd: dir, env: home }), {
      clock: { now: () => new Date("2026-12-04T20:15:00.000Z") },
      runner: new ScriptedRunner(),
      provision: { remote },
    });
    expect(await main(argv("status"), human), human.errors).toBe(0);
    expect(human.output).toContain("Controllers (read from the server now):");
    expect(human.output).toContain("Crash-loop rollback: paused and disarmed");
    expect(human.output).toContain("Open alert: rollback-once at 2026-12-04 20:10 UTC");

    // JSON output (second call must not duplicate audit entries)
    const jsonCtx = withServices(createTestContext({ cwd: dir, env: home }), {
      clock: { now: () => new Date("2026-12-04T20:16:00.000Z") },
      runner: new ScriptedRunner(),
      provision: { remote },
    });
    expect(await main(argv("status", "--json"), jsonCtx), jsonCtx.errors).toBe(0);
    const parsed = JSON.parse(jsonCtx.output);
    expect(parsed.controllers).toMatchObject({
      syncedAuditCount: 0,
      controllers: [
        expect.objectContaining({
          controller: "crash-loop",
          state: "paused",
          armed: false,
          paused: true,
          recipeHashMatches: true,
        }),
      ],
    });
    expect(jsonCtx.output).not.toContain(SERVER_IPV4);

    // --json refuses --ip
    const bad = createTestContext({ cwd: dir, env: home });
    expect(await main(argv("status", "--json", "--ip"), bad)).toBe(2);
    expect(bad.errors).toContain("--json does not go with --ip.");
  });

  it("reports 'the app's process' and Docker health status in --json for a no-web plan", async () => {
    const paths = resolveProjectPaths(dir, { env: home });
    const base = testPlan({ deployed: true, userSecret: false });
    const { port: _port, healthPath: _healthPath, ...appRest } = base.app;
    await writeArtifact(
      "plan",
      paths.files.plan,
      DeployPlanSchema.parse({
        ...base,
        app: {
          ...appRest,
          name: "bot",
          healthCheck: { kind: "command", command: "python -m bot.health" },
        },
        deploy: { ...base.deploy, strategy: "recreate" },
        dns: { provider: "none", proxied: false, www: false },
        security: { ...base.security, httpAllowedFrom: "any" },
        deployment: { ...base.deployment, firstDeployAt: "2026-12-01T09:00:00.000Z" },
      }),
    );
    await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
    await mkdir(path.dirname(paths.files.deployKey), { recursive: true });
    await writeFile(paths.files.deployKey, "placeholder deploy key\n");

    const remote = (host: string): RemoteExec => ({
      host,
      run: async (command) => ({
        exitCode: 0,
        stdout: command.includes("==opscrew-deploys:")
          ? ""
          : "bot-app-1|running|bot_internal|Up 5 minutes (healthy)\n",
        stderr: "",
      }),
    });

    const jsonCtx = withServices(createTestContext({ cwd: dir, env: home }), {
      runner: new ScriptedRunner(),
      provision: { remote },
    });
    expect(await main(argv("status", "--json"), jsonCtx), jsonCtx.errors).toBe(0);
    const parsed = JSON.parse(jsonCtx.output);
    expect(parsed.components?.components?.[0]).toMatchObject({
      service: "app",
      what: "the app's process",
      health: "healthy",
    });
  });

  it("shows the app stopped on purpose with its start command and expected site check (T7910)", async () => {
    const paths = resolveProjectPaths(dir, { env: home });
    const base = testPlan({ deployed: true, userSecret: false });
    await writeArtifact(
      "plan",
      paths.files.plan,
      DeployPlanSchema.parse({
        ...base,
        deployment: { ...base.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
      }),
    );
    await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
    await new ProjectStateStore(paths.files.state).markPhase("provision", "ok");

    const marker = JSON.stringify({
      stoppedAt: "2026-12-12T10:00:00Z",
      runId: "local-0123456789ab",
    });
    const image = `sha256:${"a".repeat(64)}`;
    const appControlRead = [
      "===CONTAINERS===",
      `aaaaaaaaaaaa|app|exited|2026-12-12T09:00:00Z|${image}`,
      "===MARKER===",
      "present",
      marker,
      "===END===",
      "",
    ].join("\n");
    const remote = (host: string): RemoteExec => ({
      host,
      run: async (command) => ({
        exitCode: 0,
        stdout: command.includes("app-control.read")
          ? appControlRead
          : command.includes(".stopped")
            ? `---OPSCREW-STOPPED-PRESENT---\n${marker}\n`
            : "shop-app-1|exited\nshop-db-1|exited\n",
        stderr: "",
      }),
    });

    const ctx = withServices(createTestContext({ cwd: dir, env: home }), {
      runner: new ScriptedRunner(),
      provision: { remote },
    });
    expect(await main(argv("status"), ctx), ctx.errors).toBe(0);
    expect(ctx.output).toContain(
      "The app: stopped (since 2026-12-12 10:00 UTC) on app. Start it with `opscrew start`.",
    );
    expect(ctx.output).toContain(
      "Site check: a failing site check is expected while the app is stopped, not a fault.",
    );

    // The hosted dashboard reads this field (#590).
    const json = withServices(createTestContext({ cwd: dir, env: home }), {
      runner: new ScriptedRunner(),
      provision: { remote },
    });
    expect(await main(argv("status", "--json"), json), json.errors).toBe(0);
    expect(JSON.parse(json.output).stopped).toEqual({
      since: "2026-12-12T10:00:00Z",
      servers: ["app"],
    });
  });

  it("shows a canary's promotion that never finished, and what to run (#611)", async () => {
    const paths = resolveProjectPaths(dir, { env: home });
    const base = testPlan({ deployed: true, userSecret: false });
    await writeArtifact(
      "plan",
      paths.files.plan,
      DeployPlanSchema.parse({
        ...base,
        scaling: { canary: { enabled: true } },
        deployment: { ...base.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
      }),
    );
    await recordServerAddress(paths, { ipv4: SERVER_IPV4 });
    await new ProjectStateStore(paths.files.state).markPhase("provision", "ok");
    const image = (digit: string) => `ghcr.io/acme/shop@sha256:${digit.repeat(64)}`;
    const canary = [
      "---OPSCREW_CANARY---",
      "false||0|",
      "---OPSCREW_RELEASE---",
      image("1"),
      image("2"),
      "---OPSCREW_PROXY_JSON---",
      '{"shop":{"rollout":{"enabled":false,"percentage":0}}}',
      "",
    ].join("\n");
    let read = canary;
    const services = {
      runner: new ScriptedRunner(),
      provision: {
        remote: (host: string): RemoteExec => ({
          host,
          run: async (command) => ({
            exitCode: 0,
            stdout: command.includes("---OPSCREW_CANARY---")
              ? read
              : "shop-app-1|running\nshop-db-1|running\n",
            stderr: "",
          }),
        }),
      },
    };
    const ctx = withServices(createTestContext({ cwd: dir, env: home }), services);
    expect(await main(argv("status"), ctx), ctx.errors).toBe(0);
    expect(ctx.output).toContain(`Canary promotion: not finished for ${image("2")}`);
    expect(ctx.output).toContain("run `opscrew canary promote`");

    // The hosted dashboard reads this field.
    const json = withServices(createTestContext({ cwd: dir, env: home }), services);
    expect(await main(argv("status", "--json"), json), json.errors).toBe(0);
    expect(JSON.parse(json.output).canary).toBeUndefined();
    expect(JSON.parse(json.output).unfinishedPromotion).toEqual({
      image: image("2"),
      promoted: ["app"],
      waiting: [],
      command: "opscrew canary promote",
    });

    // A canary Docker keeps restarting (#611, finding 15).
    const at = "2026-12-01T10:00:00Z";
    read = canary.replace(
      "false||0|",
      `true|${image("2")}|7|/shop-canary-1|${at}|true|${at}|\n${at}`,
    );
    const text = withServices(createTestContext({ cwd: dir, env: home }), services);
    expect(await main(argv("status"), text), text.errors).toBe(0);
    expect(text.output).toContain("Canary on server app: restarting (7 restarts).");
    const restarting = withServices(createTestContext({ cwd: dir, env: home }), services);
    expect(await main(argv("status", "--json"), restarting), restarting.errors).toBe(0);
    expect(JSON.parse(restarting.output).canary).toEqual([
      { server: "app", state: "restarting", restarts: 7, image: image("2") },
    ]);
  });
});
