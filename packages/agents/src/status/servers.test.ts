import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { rootMainFile } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { splitPlan } from "../network/__fixtures__/plans";
import { recordServerAddress } from "../shared";
import { writePoolRecord } from "../shared/pool-record";
import { createTestPhaseDeps, SERVER_IPV4, testPlan } from "../testing";
import { FakeServerPool, POOL_RECORD } from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import { withoutDeploys } from "./__fixtures__/deploys";
import { APP_HOST, DATA_HOST, splitWorld } from "./__fixtures__/split";
import { componentStatusReport } from "./run";

const NOW = new Date("2026-10-30T12:00:00.000Z");
const MIB = 1024 ** 2;

/** The figures command's answer: 2 CPUs, 4 GB, a disk 50% full, and each container's figures. */
function figures(containers: { name: string; memoryMb: number }[]): string {
  return [
    "==opscrew-figures:cpus",
    "2",
    "==opscrew-figures:load",
    "0.52 0.40 0.31 1/123 4567",
    "==opscrew-figures:memory",
    "               total        used        free      shared  buff/cache   available",
    "Mem:      4000000000  1500000000   500000000     1000000  2000000000  2400000000",
    "==opscrew-figures:disk",
    "Filesystem        1-blocks        Used   Available Capacity Mounted on",
    "/dev/sda1      40000000000 20000000000 20000000000      50% /",
    "==opscrew-figures:stats",
    ...containers.map((c) =>
      JSON.stringify({ Name: c.name, CPUPerc: "1.50%", MemUsage: "100MiB / 512MiB" }),
    ),
    "==opscrew-figures:inspect",
    ...containers.map((c) =>
      JSON.stringify({
        name: `/${c.name}`,
        restarts: 0,
        startedAt: "2026-10-30T10:00:00Z",
        memoryLimit: c.memoryMb * MIB,
      }),
    ),
    "",
  ].join("\n");
}

/** What a fake server answers: its containers (`docker ps`), its figures. */
interface FakeServer {
  ps: string;
  figures: string;
  /** What the deploys' read prints (`deploysCommand`). */
  deploys?: string;
}

/** Shells on fake servers by address, recording each command with its server's address. */
function fakeServers(servers: Record<string, FakeServer>) {
  const commands: { host: string; command: string }[] = [];
  const remote = (host: string): RemoteExec => ({
    host,
    async run(command): Promise<CommandResult> {
      commands.push({ host, command });
      const server = servers[host];
      if (server === undefined) return { exitCode: 255, stdout: "", stderr: "timed out" };
      if (command.includes("{{.Names}}|{{.State}}")) {
        return { exitCode: 0, stdout: server.ps, stderr: "" };
      }
      if (command.includes("==opscrew-deploys:")) {
        return { exitCode: 0, stdout: server.deploys ?? "", stderr: "" };
      }
      return { exitCode: 0, stdout: server.figures, stderr: "" };
    },
  });
  return { remote, commands };
}

/** `plan`, deployed and seen running. */
function deployed(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    deployment: { ...plan.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
  });
}

async function serverDeps() {
  const deps = await createTestPhaseDeps({ clock: { now: () => NOW } });
  await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
  await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
  await writeFile(deps.paths.files.deployKey, "placeholder for the deploy key file\n");
  return deps;
}

describe("status of a plan without servers or a network", () => {
  it("shows exactly what it showed before split placement", async () => {
    const deps = await serverDeps();
    const servers = fakeServers({
      [SERVER_IPV4]: {
        ps: "shop-app-1|running\nshop-db-1|running\n",
        figures: figures([
          { name: "shop-app-1", memoryMb: 512 },
          { name: "shop-db-1", memoryMb: 512 },
        ]),
        deploys: [
          "==opscrew-deploys:running",
          `ghcr.io/acme/shop@sha256:${"1".repeat(64)}`,
          "==opscrew-deploys:previous",
          "==opscrew-deploys:since",
          String(Date.UTC(2026, 9, 30, 10) / 1000),
        ].join("\n"),
      },
    });
    const report = await componentStatusReport(deps, deployed(testPlan({ deployed: true })), {
      services: { remote: servers.remote },
    });
    expect(report.lines).toMatchSnapshot();
    expect(Object.keys(report).sort()).toEqual([
      "deploys",
      "lines",
      "resources",
      "snapshot",
      "status",
    ]);
  });
});

describe("status while the app's server can't be read, with servers on demand (100, T10021)", () => {
  const token = fakeSecret("hcloud-token", "pool");
  /** `status` of `plan` with every server silent and the pool's provider down. */
  async function silent(plan: DeployPlan, record: boolean) {
    const deps = await createTestPhaseDeps({
      clock: { now: () => NOW },
      env: { OPSCREW_CONTROLLER_HCLOUD_TOKEN: token },
    });
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
    await writeFile(deps.paths.files.deployKey, "placeholder for the deploy key file\n");
    if (record) await writePoolRecord(deps.paths, POOL_RECORD);
    const serverPool = new FakeServerPool([]);
    serverPool.probe = async () => {
      throw new OpsCrewError("PROVIDER_ERROR", "Hetzner Cloud answered HTTP 503.");
    };
    const report = await componentStatusReport(deps, plan, {
      services: { remote: fakeServers({}).remote, serverPool: serverPool.open },
    });
    expect(report.status).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain(token);
    return report;
  }

  it("shows the pool on this computer's record, and that its provider is down", async () => {
    const report = await silent(withCreatedCopies(deployed(testPlan({ deployed: true }))), true);
    const at = report.lines.findIndex((line) => line.startsWith("Servers on demand:"));
    expect(report.lines[at]).toMatch(
      /^Servers on demand: app couldn't be read, so OpsCrew doesn't know which exist now\. This computer's record names web-9 and job-9 at hetzner, at most .*22\.32 for a whole month\.$/,
    );
    expect(report.lines[at + 1]).toMatch(
      /^ {2}Pool token isolation: OpsCrew could not check .*HTTP 503/,
    );
    expect(report.controllers?.poolIsolationNote).toContain("HTTP 503");
    expect(report.controllers?.poolIsolationAlert).toBeUndefined();
  });

  it("says that servers which left the plan may still cost money", async () => {
    const report = await silent(deployed(testPlan({ deployed: true })), true);
    expect(report.lines.join("\n")).toContain(
      "Servers on demand that the plan doesn't have any more may still exist at hetzner",
    );
  });

  it("names them also when nothing is deployed (any more)", async () => {
    const line = (lines: readonly string[]) =>
      lines.find((each) => each.startsWith("Servers on demand"));
    expect(line((await silent(testPlan(), true)).lines)).toContain("may still exist at hetzner");
    expect(line((await silent(withCreatedCopies(testPlan()), true)).lines)).toContain(
      "This computer's record names web-9 and job-9",
    );
    expect(line((await silent(testPlan(), false)).lines)).toBeUndefined();
  });

  it("says nothing more without a record", async () => {
    const report = await silent(deployed(testPlan({ deployed: true })), false);
    expect(report.lines.join("\n")).not.toMatch(/on demand|Pool token/);
    expect(report.controllers).toBeUndefined();
  });
});

describe("status of an app on two servers", () => {
  it("shows each server by name with its components and figures, then the private network", async () => {
    const w = await splitWorld({
      network: (network) => ({
        ...network,
        grants: [{ device: "laptop", service: "db", access: "read-only" }],
      }),
    });
    const report = await componentStatusReport(w.deps, w.plan, {
      services: { remote: w.remote },
      network: w.network,
    });
    const range = w.plan.network?.range;
    expect(withoutDeploys(report.lines)).toEqual([
      "Components on server app:",
      "  The web process (app): running",
      "",
      "Resources on server app (read now):",
      expect.stringMatching(/^ {2}Server app: load 0\.52/),
      expect.stringMatching(/^ {2}The web process \(app\): CPU 1\.5%/),
      "",
      "Components on server data:",
      "  PostgreSQL (db): running",
      "",
      "Resources on server data (read now):",
      expect.stringMatching(/^ {2}Server data: load 0\.52/),
      expect.stringMatching(/^ {2}PostgreSQL \(db\): CPU 1\.5%/),
      "",
      `Private network (${range}):`,
      "  app to data: up, last handshake 5 seconds ago, round trip 0.8 ms",
      "  data to app: up, last handshake 10 seconds ago",
      "  Device laptop (" +
        `${w.prefix}.100): last handshake with server app 1 minute ago, with server data 6 minutes ago`,
      "  Access: device laptop to PostgreSQL (db), read-only",
      "  Public SSH: open on every server",
      "",
      "Snapshots: none yet; `opscrew snapshot` takes one.",
    ]);
    // The data for the MCP server: every server, the links, the devices without keys, the grants.
    expect(
      report.servers?.map((s) => [s.name, s.status?.components.map((c) => c.service)]),
    ).toEqual([
      ["app", ["app"]],
      ["data", ["db"]],
    ]);
    expect(report.links).toHaveLength(4);
    expect(report.devices).toEqual([{ name: "laptop", address: `${w.prefix}.100` }]);
    expect(report.grants).toEqual([{ device: "laptop", service: "db", access: "read-only" }]);
    // Each server is read on its own shell; the probe gave the privilege, the reads are audited.
    expect(new Set(w.commands.map((c) => c.host))).toEqual(new Set([APP_HOST, DATA_HOST]));
    const audit = w.deps.audit.entries;
    expect(audit.map((e: { target?: string }) => e.target)).toContain("server data");
    expect(JSON.stringify(audit)).not.toContain(DATA_HOST);
  });

  it("warns while the servers' firewall doesn't let the network's port in, with provision (#750)", async () => {
    const w = await splitWorld();
    w.handshakes.app = { data: 5 };
    w.handshakes.data = { app: 10 };
    const main = join(w.deps.paths.root, rootMainFile(w.plan));
    await mkdir(dirname(main), { recursive: true });
    const read = async (text: string) => {
      await writeFile(main, text);
      const { lines } = await componentStatusReport(w.deps, w.plan, {
        services: { remote: w.remote },
        network: w.network,
      });
      return lines.filter((line) => line.includes("UDP 51820"));
    };
    const closed = 'module "server" {\n}\n\nmodule "server_data" {\n}\n';
    expect(await read(closed)).toEqual([
      expect.stringMatching(/^ {2}Warning: .*server app and .*server data.*`opscrew provision`/),
    ]);
    expect(await read(closed.replaceAll("{\n", "{\n  wireguard_port = 51820\n"))).toEqual([]);
  });

  it("flags a service that should be published on the private address and isn't, with provision", async () => {
    const w = await splitWorld();
    const data = w.servers[DATA_HOST];
    if (data !== undefined) data.ports = "db|\n";
    const report = await componentStatusReport(w.deps, w.plan, {
      services: { remote: w.remote },
      network: w.network,
    });
    // The network's section ends before the snapshots' (024).
    expect(withoutDeploys(report.lines).at(-3)).toBe(
      `  Warning: PostgreSQL (db) on server data is not published on its private address ${w.prefix}.2:5432, so the app can't reach it. Run \`opscrew provision\` to fix it.`,
    );
    expect(report.servers?.[1]?.unpublished).toEqual([
      { service: "db", port: 5432, address: `${w.prefix}.2` },
    ]);
  });

  it("lists who may open each admin page, and warns of one that isn't published yet (feature 120)", async () => {
    const w = await splitWorld({
      network: (network) => ({
        ...network,
        grants: [{ device: "laptop", service: "dashboard", access: "admin" }],
      }),
      base: {
        ...splitPlan(),
        adminPorts: [
          { name: "dashboard", port: 8080 },
          { name: "metrics", port: 9090 },
        ],
        deploy: { ...splitPlan().deploy, strategy: "recreate" },
      },
    });
    const read = async (ports: string) => {
      const app = w.servers[APP_HOST];
      if (app !== undefined) app.ports = ports;
      const report = await componentStatusReport(w.deps, w.plan, {
        services: { remote: w.remote },
        network: w.network,
      });
      return { report, lines: withoutDeploys(report.lines) };
    };

    const open = await read(`app|${w.prefix}.1:8080->8080/tcp\n`);
    const at = open.lines.findIndex((line) => line.startsWith("  Access: "));
    expect(open.lines.slice(at, at + 4)).toEqual([
      "  Access: device laptop may open the admin page dashboard (TCP port 8080)",
      "  Access to databases and caches: none",
      "  Access to the admin page metrics (TCP port 9090): no device",
      "  Public SSH: open on every server",
    ]);
    expect(open.report.servers?.[0]?.unpublished).toEqual([]);

    const waiting = await read("app|\n");
    expect(waiting.lines).toContain(
      `  Warning: the admin page dashboard (TCP port 8080) doesn't answer yet: server app doesn't publish it on its private address ${w.prefix}.1:8080. Run \`opscrew provision\`, and let the deploy of its pull request run.`,
    );
  });

  it("names a server it cannot reach, and its links as not read", async () => {
    const w = await splitWorld();
    w.offline.add(DATA_HOST);
    const report = await componentStatusReport(w.deps, w.plan, {
      services: { remote: w.remote },
      network: w.network,
    });
    expect(report.lines).toContain("Components on server data (from opscrew/plan.yaml):");
    expect(report.lines).toContainEqual(
      expect.stringMatching(/^OpsCrew could not read server data\. /),
    );
    expect(report.lines).toContain(
      "  data to app: not read: OpsCrew could not reach server data over SSH",
    );
    expect(report.lines).toContainEqual(
      expect.stringMatching(/^ {2}Device laptop .*with server data not read$/),
    );
  });

  it("says when a server's login cannot become root to read the network", async () => {
    const w = await splitWorld();
    const data = w.servers[DATA_HOST];
    if (data !== undefined) data.privilege = "sudo-password";
    const report = await componentStatusReport(w.deps, w.plan, {
      services: { remote: w.remote },
      network: w.network,
    });
    expect(report.lines).toContain(
      "  data to app: not read: OpsCrew can't read the private network on server data without root (give its login passwordless sudo)",
    );
  });

  it("lists every server's planned components before the first deploy, and no network read", async () => {
    const w = await splitWorld();
    const { firstDeployAt: _f, ...deployment } = w.plan.deployment;
    const report = await componentStatusReport(
      w.deps,
      { ...w.plan, deployment },
      { services: { remote: w.remote }, network: w.network },
    );
    expect(withoutDeploys(report.lines)).toEqual([
      "Components on server app (from opscrew/plan.yaml):",
      "  The web process (app)",
      "",
      "Components on server data (from opscrew/plan.yaml):",
      "  PostgreSQL (db)",
    ]);
    // Provision ran, so the deploys' section follows, read from GitHub only.
    expect(report.lines.at(-2)).toBe("Deploys (read from GitHub now):");
    expect(w.commands).toEqual([]);
  });

  it("reads Docker through sudo on an own server whose login needs it, probed once", async () => {
    const w = await splitWorld({ data: "own" });
    const data = w.servers[DATA_HOST];
    if (data !== undefined) {
      data.privilege = "sudo";
      data.dockerThroughSudo = true;
    }
    const report = await componentStatusReport(w.deps, w.plan, {
      services: { remote: w.remote },
      network: w.network,
    });
    expect(report.lines).toContain("  PostgreSQL (db): running");
    expect(report.servers?.[1]?.unpublished).toEqual([]);
    const onData = w.commands.filter((c) => c.host === DATA_HOST).map((c) => c.command);
    expect(onData.filter((c) => c.includes("{{.Names}}|{{.State}}"))).toEqual([
      expect.stringMatching(/^sudo -n sh -c /),
    ]);
    // Once by `serverShell`, once by the network's read, once by the snapshots' read.
    expect(onData.filter((c) => c.includes("echo sudo-password"))).toHaveLength(3);
  });

  it("names an extra server's failed read with its own next step", async () => {
    const w = await splitWorld({ data: "own" });
    const data = w.servers[DATA_HOST];
    if (data !== undefined) data.dockerThroughSudo = true;
    const report = await componentStatusReport(w.deps, w.plan, {
      services: { remote: w.remote },
      network: w.network,
    });
    expect(report.lines).toContain(
      "OpsCrew could not read server data. OpsCrew could not read the app's containers on the server over SSH (exit code 1). Check that server data is on and that this computer reaches it over SSH, then run `opscrew status` again.",
    );
  });

  it("shows closed public SSH and no devices", async () => {
    const w = await splitWorld({
      network: (network) => ({ ...network, devices: [], publicSsh: false }),
    });
    const report = await componentStatusReport(w.deps, w.plan, {
      services: { remote: w.remote },
      network: w.network,
    });
    expect(withoutDeploys(report.lines).slice(-4)).toEqual([
      "  data to app: up, last handshake 10 seconds ago",
      "  Devices: none",
      "  Access to databases and caches: none",
      "  Public SSH: closed on every server (SSH answers only on the private network)",
    ]);
  });

  it("includes storage server status lines in componentStatusReport (B3)", async () => {
    const w = await splitWorld({ data: "own" });
    const dataServer = w.servers[DATA_HOST];
    if (dataServer !== undefined) dataServer.privilege = "root";
    const storagePlan = DeployPlanSchema.parse({
      ...w.plan,
      dns: { ...w.plan.dns, domain: "example.com" },
      services: w.plan.services.filter((s) => s.server !== "data"),
      network: w.plan.network ? { ...w.plan.network, grants: [] } : undefined,
      servers: [
        {
          name: "data",
          target: { provider: "own", mode: "vps-compose", arch: "amd64" },
          storage: {
            kind: "sftp-links",
            hostname: "files.example.com",
            dir: "/srv/storage",
          },
        },
      ],
    });
    const baseRemote = w.remote;
    const remote = (host: string): RemoteExec => {
      const inner = baseRemote(host);
      return {
        host,
        async run(command, options) {
          if (host === DATA_HOST && options?.input?.includes("data-volume.inspect")) {
            return {
              exitCode: 0,
              stdout: [
                "mounted=yes",
                "marker=opscrew-volume:shop:data",
                "size=214748364800",
                "used=53687091200",
                "",
              ].join("\n"),
              stderr: "",
            };
          }
          if (host === DATA_HOST && command.includes("curl -sS")) {
            return { exitCode: 0, stdout: "403\n", stderr: "" };
          }
          if (host === DATA_HOST && command.includes("scheduled.log")) {
            return { exitCode: 0, stdout: "2026-12-10T03:00:00Z ok\n", stderr: "" };
          }
          if (host === DATA_HOST && command.includes("drills.log")) {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return inner.run(command, options);
        },
      };
    };
    const report = await componentStatusReport(w.deps, storagePlan, {
      services: { remote },
      network: w.network,
    });
    expect(report.lines).toContain("Storage server (data):");
    expect(report.lines).toContain("  Kind: sftp-links");
    expect(report.lines).toContain("  Hostname: files.example.com");
  });
});

describe("componentStatusReport with copies on several servers (100)", () => {
  const image = (letter: string) => `ghcr.io/example/shop@sha256:${letter.repeat(64)}`;

  async function report(releases: { app: string; data: string }) {
    const w = await splitWorld();
    const answer = (release: string) => (command: string) =>
      command.includes("APP_IMAGE=")
        ? { exitCode: 0, stdout: `${release}\n`, stderr: "" }
        : undefined;
    for (const [host, release] of [
      [APP_HOST, releases.app],
      [DATA_HOST, releases.data],
    ] as const) {
      const server = w.servers[host];
      if (server !== undefined) server.other = answer(release);
    }
    const plan = { ...w.plan, app: { ...w.plan.app, servers: ["data"] } };
    return componentStatusReport(w.deps, plan, {
      services: { remote: w.remote },
      network: w.network,
    });
  }

  it("names a copy on another release than app", async () => {
    const other = await report({ app: image("a"), data: image("b") });
    expect(other.lines.join("\n")).toContain(
      "Server data has release sha256:bbbbbbbbbbbb of the app, and server app has sha256:aaaaaaaaaaaa.\nRun the latest run of the deploy workflow again (or push a commit): it puts every copy on the same release.",
    );
    expect(other.servers?.map((s) => s.release)).toEqual([
      `sha256:${"a".repeat(64)}`,
      `sha256:${"b".repeat(64)}`,
    ]);
  });

  it("says nothing when they match, and what it could not read", async () => {
    const same = await report({ app: image("a"), data: image("a") });
    expect(same.lines.join("\n")).not.toContain("release");
    const unread = await report({ app: image("a"), data: "" });
    expect(unread.lines.join("\n")).toContain(
      "OpsCrew could not read which release server data has, so it can't compare it with server app's.",
    );
  });
});
