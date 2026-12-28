import { mkdir, rm, writeFile } from "node:fs/promises";
import { type HostPlan, hostPlanHash } from "@opscrew/connector-ssh-host";
import type { CheckResult, CommandResult } from "@opscrew/contracts";
import { publishedOnNetwork, renderCompose } from "@opscrew/iac-templates";
import { APP_SERVER, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import type { TcpConnect } from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { hostPlanFile, keepServerSetup } from "../shared/host-plan";
import { updateServerAddresses } from "../shared/server-record";
import { nativeWorld, SERVICE_PORTS } from "../status/__fixtures__/native";
import { APP_HOST, DATA_HOST, splitWorld } from "../status/__fixtures__/split";
import { HOST_KEY, ScriptedRunner } from "../testing";
import { type RunSecureOptions, runSecure } from "./run";
import {
  hostChecksFor,
  type NetworkFilterReader,
  nativeLoopbackChecks,
  networkListing,
  onDemandServersNote,
  privateAddressChecks,
} from "./servers";

const HARDENED_SSHD = [
  "PasswordAuthentication no",
  "KbdInteractiveAuthentication no",
  "PermitRootLogin no",
  "MaxAuthTries 3",
  "X11Forwarding no",
  "AllowUsers deploy",
].join("\n");

/** A hardened server's answers to the host checks; `undefined` for any other command. */
function hardened(command: string): CommandResult | undefined {
  const ok = (stdout: string): CommandResult => ({
    exitCode: 0,
    stdout: `${stdout}\n`,
    stderr: "",
  });
  switch (command) {
    case "cat /etc/ssh/sshd_config.d/10-opscrew.conf":
      return ok(HARDENED_SSHD);
    case "systemctl is-active fail2ban":
    case "grep -qx 'ENABLED=yes' /etc/ufw/ufw.conf":
      return ok("active");
    case "systemctl is-enabled unattended-upgrades":
      return ok("enabled");
    case "ss -H -tln":
      return ok("LISTEN 0 4096 0.0.0.0:22 0.0.0.0:*");
    case "df -P /":
      return ok(
        "Filesystem     1024-blocks    Used Available Capacity Mounted on\n/dev/sda1         39000000 4200000  33000000      12% /",
      );
    case "test -f /var/lib/opscrew-ready && echo yes || echo no":
      return ok("yes");
    case "test -f /var/run/reboot-required && echo yes || echo no":
      return ok("no");
    case "apt list --upgradable 2>/dev/null | grep -ci security || true":
      return ok("0");
    default:
      if (command.includes("docker inspect")) return ok("POSTGRES_PASSWORD");
      return undefined;
  }
}

describe("servers on demand (100)", () => {
  it("says that secure doesn't look at them, only for a plan that has them", () => {
    const scaling = (poolMode: string) =>
      ({ scaling: { autoscale: { poolMode } } }) as unknown as Parameters<
        typeof onDemandServersNote
      >[0];
    expect(onDemandServersNote({})).toEqual([]);
    const workers = { scaling: { workerAutoscale: { poolMode: "on-demand" } } } as unknown;
    expect(onDemandServersNote(workers as ReturnType<typeof scaling>)).toHaveLength(1);
    expect(onDemandServersNote(scaling("kept"))).toEqual([]);
    expect(onDemandServersNote(scaling("on-demand"))).toEqual([
      expect.objectContaining({
        id: "servers-on-demand",
        status: "skip",
        message: expect.stringContaining("doesn't look at the servers autoscaling creates"),
      }),
    ]);
  });
});

/** Outside view: the app's server answers 22, 80 and 443; server data only 22. */
const outside: TcpConnect = async (host, port) =>
  host === DATA_HOST ? port === 22 : [22, 80, 443].includes(port);

/** The split app ready for `secure`: its plan written, both servers hardened. */
async function secureWorld(
  world: {
    grant?: boolean;
    data?: "cloud" | "own";
    publicSsh?: boolean;
    /** What this computer's other ssh logins answer (default exit 1). */
    ssh?: CommandResult;
  } = {},
) {
  const runner = new ScriptedRunner((command, args) =>
    command === "ssh" && args.includes("PubkeyAuthentication=no")
      ? { exitCode: 255, stdout: "", stderr: "Permission denied (publickey)." }
      : command === "ssh" && world.ssh !== undefined
        ? world.ssh
        : { exitCode: 1, stdout: "", stderr: "not a git repository" },
  );
  const w = await splitWorld({
    runner,
    data: world.data ?? "cloud",
    network: (network) => ({
      ...network,
      ...(world.grant ? { grants: [{ device: "laptop", service: "db", access: "full" }] } : {}),
      ...(world.publicSsh !== undefined ? { publicSsh: world.publicSsh } : {}),
    }),
  });
  for (const server of Object.values(w.servers)) server.other = hardened;
  await writeArtifact("plan", w.deps.paths.files.plan, w.plan);
  const filter: NetworkFilterReader = async () => [{ port: 5432, sources: [`${w.prefix}.1`] }];
  const options = (extra: Partial<RunSecureOptions> = {}): RunSecureOptions => ({
    scanners: [],
    offline: true,
    tcpConnect: outside,
    remote: w.remote(APP_HOST),
    serverRemote: w.remote,
    readNetworkFilter: filter,
    ...extra,
  });
  return { ...w, runner, options };
}

function find(checks: readonly CheckResult[], id: string): CheckResult {
  const check = checks.find((c) => c.id === id);
  if (check === undefined) throw new Error(`no check ${id}: ${checks.map((c) => c.id).join(", ")}`);
  return check;
}

describe("secure across an app's servers", () => {
  it("checks every server as the app's, each named, and passes a hardened split app", async () => {
    const w = await secureWorld();
    const result = await runSecure(w.deps, w.options());

    expect(result.problems).toEqual([]);
    expect(result.passed).toBe(true);
    // The app's server: today's checks, named, without the service placed elsewhere.
    expect(find(result.hostChecks, "ufw").title).toBe("Server app: Host firewall (ufw) is enabled");
    expect(result.hostChecks.some((c) => c.id === "service-db-port")).toBe(false);
    // Server data: the same hardening checks, and its service's login.
    expect(find(result.hostChecks, "server-data-ufw")).toMatchObject({
      title: "Server data: Host firewall (ufw) is enabled",
      message: "On server data: ufw is enabled.",
      status: "pass",
      target: "server data",
    });
    expect(find(result.hostChecks, "server-data-service-db-login").status).toBe("pass");
    // Its Postgres is published on the private address, which replaces the "no port" check.
    expect(result.hostChecks.some((c) => c.id === "server-data-service-db-port")).toBe(false);
    expect(find(result.hostChecks, "service-db-private")).toMatchObject({
      status: "pass",
      message: `PostgreSQL (db) on server data is published only on ${w.prefix}.2:5432, and the network's filter admits only server app (${w.prefix}.1).`,
    });
    // From outside: no web or service port on server data, and SSH refuses passwords.
    expect(find(result.probes, "server-data-port-80-closed").status).toBe("pass");
    expect(find(result.probes, "server-data-port-5432-closed").status).toBe("pass");
    expect(find(result.probes, "server-data-ssh-password-login-disabled").status).toBe("pass");
    // The grants and public SSH are listed.
    expect(find(result.settings, "network-grants").message).toBe(
      "No device has access to a database or cache.",
    );
    expect(find(result.settings, "public-ssh").message).toContain("SSH is open");
    // The committed report never holds server data's address.
    expect(result.report).not.toContain(DATA_HOST);
    expect(result.report).toContain("Server data: Host firewall (ufw) is enabled");
  });

  it("finds a service published outside its private address, or without the filter's rule", async () => {
    const w = await secureWorld();
    const data = w.servers[DATA_HOST];
    if (data !== undefined) data.ports = "db|0.0.0.0:5432->5432/tcp\n";
    const open = await runSecure(w.deps, w.options());
    expect(find(open.hostChecks, "service-db-private")).toMatchObject({
      status: "fail",
      severity: "critical",
      message:
        "PostgreSQL (db) on server data is published on 0.0.0.0:5432, so it can be reached outside the private network.",
    });
    expect(open.passed).toBe(false);

    const v = await secureWorld();
    const noRule = await runSecure(v.deps, v.options({ readNetworkFilter: async () => undefined }));
    expect(find(noRule.hostChecks, "service-db-private")).toMatchObject({
      status: "fail",
      remediation:
        "Run `opscrew provision`: it shows the network-filter host plan for server data.",
    });

    const u = await secureWorld();
    const noRoot = u.servers[DATA_HOST];
    if (noRoot !== undefined) noRoot.privilege = "none";
    const unchecked = await runSecure(u.deps, u.options());
    expect(find(unchecked.hostChecks, "service-db-private")).toMatchObject({
      status: "warn",
      message: `PostgreSQL (db) on server data is published only on ${u.prefix}.2:5432, but OpsCrew can't read the network's filter on server data without root, so it was not checked.`,
    });
  });

  it("fails a filter that admits more than the app's server and the granted devices", async () => {
    const w = await secureWorld();
    const result = await runSecure(
      w.deps,
      w.options({
        readNetworkFilter: async () => [
          { port: 5432, sources: [`${w.prefix}.1`, `${w.prefix}.100`] },
        ],
      }),
    );
    expect(find(result.hostChecks, "service-db-private")).toMatchObject({
      status: "fail",
      message: `PostgreSQL (db) on server data is published only on ${w.prefix}.2:5432, but the network's filter also admits device laptop (${w.prefix}.100) on port 5432.`,
      remediation:
        "Run `opscrew provision`: it shows the network-filter host plan for server data.",
    });

    // Granted, the laptop is expected; a filter without it leaves the laptop out.
    const g = await secureWorld({ grant: true });
    const granted = await runSecure(g.deps, g.options());
    expect(find(granted.hostChecks, "service-db-private")).toMatchObject({
      status: "warn",
      message: `PostgreSQL (db) on server data is published only on ${g.prefix}.2:5432, but the network's filter does not admit device laptop (${g.prefix}.100), so it can't reach it.`,
    });
  });

  it("checks an own server whose login reaches Docker only through sudo", async () => {
    const w = await secureWorld({ data: "own" });
    const data = w.servers[DATA_HOST];
    if (data !== undefined) {
      data.privilege = "sudo";
      data.dockerThroughSudo = true;
    }
    const result = await runSecure(w.deps, w.options());
    expect(find(result.hostChecks, "server-data-service-db-login").status).toBe("pass");
    expect(find(result.hostChecks, "service-db-private").status).toBe("pass");
    const onData = w.commands.filter((c) => c.host === DATA_HOST).map((c) => c.command);
    expect(onData.find((c) => c.includes("docker inspect"))).toMatch(/^sudo -n sh -c /);
  });

  it("reads an own server's SSH ports and password choice from its last setup plan", async () => {
    const w = await secureWorld({ data: "own" });
    // Server data's setup found sshd on 22 and 2200, and the user kept password logins.
    const setup: HostPlan = {
      schemaVersion: 1,
      purpose: "setup",
      app: w.plan.app.name,
      steps: [
        {
          id: "ufw",
          title: "ufw",
          state: "in-place",
          scope: "shared",
          params: { sshPorts: "22 2200" },
        },
        {
          id: "sshd",
          title: "sshd",
          state: "in-place",
          scope: "shared",
          params: { disablePasswords: false },
        },
      ],
      findings: [],
    };
    await mkdir(w.deps.paths.files.plansDir, { recursive: true });
    await writeFile(hostPlanFile(w.deps.paths, hostPlanHash(setup)), JSON.stringify(setup));
    await keepServerSetup(w.deps, "data", hostPlanHash(setup));
    const data = w.servers[DATA_HOST];
    if (data !== undefined) {
      data.other = (command) =>
        command === "ss -H -tln"
          ? { exitCode: 0, stdout: "LISTEN 0 4096 0.0.0.0:2200 0.0.0.0:*\n", stderr: "" }
          : command.startsWith("cat /etc/ssh/sshd_config.d/")
            ? {
                exitCode: 0,
                stdout: `${HARDENED_SSHD.replace("PasswordAuthentication no", "PasswordAuthentication yes")}\n`,
                stderr: "",
              }
            : hardened(command);
    }

    const result = await runSecure(w.deps, w.options());

    expect(find(result.hostChecks, "server-data-listening-ports").status).toBe("pass");
    expect(find(result.hostChecks, "server-data-ssh-hardening").status).toBe("warn");
  });

  it("skips the extra servers' host checks with the app's when the deploy key is missing", async () => {
    const w = await secureWorld();
    await rm(w.deps.paths.files.deployKey);
    const { remote: _r, ...options } = w.options();
    const result = await runSecure(w.deps, options);
    expect(result.hostChecks.filter((c) => c.target === "server data")).toEqual([]);
    expect(find(result.probes, "server-data-port-5432-closed").status).toBe("pass");
    expect(w.commands.filter((c) => c.host === DATA_HOST)).toEqual([]);
  });

  it("checks the app's server at its private address once public SSH is closed, saying when the tunnel looks down", async () => {
    const w = await secureWorld({
      publicSsh: false,
      ssh: {
        exitCode: 255,
        stdout: "",
        stderr: "ssh: connect to host port 22: Connection timed out",
      },
    });
    await writeFile(w.deps.paths.files.knownHosts, `${APP_HOST} ${HOST_KEY}\n`);
    await updateServerAddresses(w.deps.paths, (current) => ({ ...current, thisDevice: "laptop" }));
    const { remote: _r, ...options } = w.options();
    const result = await runSecure(w.deps, options);
    const logins = w.runner.calls
      .filter((call) => call.command === "ssh" && !call.args.includes("PubkeyAuthentication=no"))
      .map((call) => call.args.at(-2));
    expect(logins.length).toBeGreaterThan(0);
    expect(new Set(logins)).toEqual(new Set([`deploy@${w.prefix}.1`]));
    expect(find(result.hostChecks, "ufw")).toMatchObject({
      status: "warn",
      message: expect.stringContaining("this computer's tunnel (device laptop) looks down"),
    });
  });

  it("names a server it cannot reach", async () => {
    const w = await secureWorld();
    w.offline.add(DATA_HOST);
    const result = await runSecure(w.deps, w.options());
    expect(find(result.hostChecks, "server-data-ssh-hardening")).toMatchObject({
      status: "fail",
      target: "server data",
    });
    expect(find(result.hostChecks, "server-data-private-ports")).toMatchObject({
      status: "warn",
      message: expect.stringMatching(/^OpsCrew could not read the ports server data publishes\. /),
    });
  });

  it("lists each grant by device, service and access", async () => {
    const w = await secureWorld({ grant: true });
    const result = await runSecure(w.deps, w.options());
    expect(find(result.settings, "network-grants").message).toBe(
      "device laptop to PostgreSQL (db), full.",
    );
  });

  it("holds an admin page to the private address and its granted devices (feature 120)", async () => {
    const w = await secureWorld();
    const plan = DeployPlanSchema.parse({
      ...w.plan,
      app: {
        ...w.plan.app,
        publicPorts: [{ port: 25565, protocol: "tcp", purpose: "Game traffic" }],
      },
      adminPorts: [
        { name: "dashboard", port: 8080 },
        { name: "metrics", port: 9090 },
      ],
      deploy: { ...w.plan.deploy, strategy: "recreate" },
      network: {
        ...w.plan.network,
        grants: [{ device: "laptop", service: "dashboard", access: "admin" }],
      },
    });
    const page = `${w.prefix}.1:8080`;
    const check = async (ports: string, sources: string[] = [`${w.prefix}.100`]) => {
      const appServer = w.servers[APP_HOST];
      if (appServer !== undefined) appServer.ports = `app|${ports}\n`;
      const checks = await privateAddressChecks(w.deps, plan, {
        hostChecks: true,
        connect: outside,
        timeoutMs: 5_000,
        appRemote: w.remote(APP_HOST),
        remote: w.remote,
        readNetworkFilter: async () => [
          { port: 5432, sources: [`${w.prefix}.1`] },
          { port: 8080, sources },
        ],
      });
      // A page no device is granted is published nowhere, so there is nothing to hold it to.
      expect(checks.map((c) => c.id)).not.toContain("admin-page-metrics-private");
      return find(checks, "admin-page-dashboard-private");
    };

    // The app's own public port, in the same container, is meant to answer everywhere.
    expect(await check(`0.0.0.0:25565->25565/tcp, ${page}->8080/tcp`)).toMatchObject({
      status: "pass",
      message: `The admin page dashboard (TCP port 8080) on server app is published only on ${page}, and the network's filter admits only device laptop (${w.prefix}.100).`,
    });
    for (const address of ["0.0.0.0", "[::]"]) {
      expect(await check(`${page}->8080/tcp, ${address}:8080->8080/tcp`)).toMatchObject({
        status: "fail",
        severity: "critical",
        message: `The admin page dashboard (TCP port 8080) on server app is published on ${address}:8080, so it can be reached outside the private network.`,
      });
    }
    expect(await check(`${page}->8080/tcp`, [`${w.prefix}.1`, `${w.prefix}.100`])).toMatchObject({
      status: "fail",
      message: expect.stringContaining(`also admits server app (${w.prefix}.1) on port 8080`),
    });
    expect((await check("0.0.0.0:25565->25565/tcp")).status).toBe("warn");

    // The host's own list of listening ports: the page on the private address is no finding, on a
    // public one it is.
    const listening = hostChecksFor(plan, APP_SERVER, undefined).find(
      (c) => c.id === "listening-ports",
    );
    const heard = (address: string) =>
      listening?.evaluate({
        exitCode: 0,
        stdout: `LISTEN 0 4096 0.0.0.0:25565 0.0.0.0:*\nLISTEN 0 4096 ${address}:8080 0.0.0.0:*\n`,
        stderr: "",
      });
    expect(heard(`${w.prefix}.1`)?.status).toBe("pass");
    expect(heard("0.0.0.0")).toMatchObject({
      status: "fail",
      message: "Unexpected ports listen on public addresses: 8080.",
    });

    const grants = find(networkListing(plan), "network-grants");
    expect(grants.title).toBe("Device access to the app's databases, caches and admin pages");
    expect(grants.message).toBe("device laptop may open the admin page dashboard (TCP port 8080).");
  });

  it("verifies default no-grant native LinuxGSM game-host services stay on 127.0.0.1 only (#423)", async () => {
    const w = await secureWorld();
    const { port: _port, healthPath: _healthPath, ...appWithoutWeb } = w.plan.app;
    const singleHostNative = DeployPlanSchema.parse({
      ...w.plan,
      app: {
        ...appWithoutWeb,
        healthCheck: { kind: "process" },
        publicPorts: [{ port: 2001, protocol: "udp", purpose: "Game traffic" }],
      },
      deploy: { ...w.plan.deploy, strategy: "recreate" },
      processes: { workers: [], cron: [] },
      dns: { provider: "none", proxied: false },
      servers: undefined,
      network: undefined,
      services: w.plan.services.map(({ server: _server, ...rest }) => rest),
      gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
    });
    const appServer = w.servers[APP_HOST];
    if (appServer !== undefined) {
      appServer.ports = "db|127.0.0.1:5432->5432/tcp\n";
    }
    const passed = await nativeLoopbackChecks(w.deps, singleHostNative, {
      appRemote: w.remote(APP_HOST),
      remote: w.remote,
    });
    expect(find(passed, "service-db-loopback")).toMatchObject({
      status: "pass",
      message: expect.stringContaining("127.0.0.1:5432 (loopback only)"),
    });

    // Also wired into runSecure without plan.network.
    await writeArtifact("plan", w.deps.paths.files.plan, singleHostNative);
    const fullRun = await runSecure(w.deps, w.options());
    expect(find(fullRun.hostChecks, "service-db-loopback").status).toBe("pass");

    // Fails naming the binding on 0.0.0.0, ::, another host address, or a stray loopback port.
    for (const [portsLine, badBinding] of [
      ["db|0.0.0.0:5432->5432/tcp\n", "0.0.0.0:5432"],
      ["db|127.0.0.1:5432->5432/tcp, [::]:5432->5432/tcp\n", "[::]:5432"],
      ["db|127.0.0.1:5432->5432/tcp, :::5432->5432/tcp\n", ":::5432"],
      ["db|192.0.2.5:5432->5432/tcp\n", "192.0.2.5:5432"],
      ["db|127.0.0.1:5432->5432/tcp, 127.0.0.1:9999->9999/tcp\n", "127.0.0.1:9999"],
    ] as const) {
      if (appServer !== undefined) appServer.ports = portsLine;
      const failed = await nativeLoopbackChecks(w.deps, singleHostNative, {
        appRemote: w.remote(APP_HOST),
        remote: w.remote,
      });
      expect(find(failed, "service-db-loopback")).toMatchObject({
        status: "fail",
        severity: "critical",
        message: expect.stringContaining(badBinding),
      });
    }

    // With PgBouncer enabled, only db-pooler publishes 127.0.0.1:6432; raw db must stay internal.
    const pooledNative = DeployPlanSchema.parse({
      ...singleHostNative,
      services: singleHostNative.services.map((service) =>
        service.kind === "postgres"
          ? { ...service, options: { logins: "separate", pooler: "pgbouncer" } }
          : service,
      ),
    });
    if (appServer !== undefined) {
      appServer.ports = "db|5432/tcp\ndb-pooler|127.0.0.1:6432->6432/tcp\n";
    }
    const pooledPass = await nativeLoopbackChecks(w.deps, pooledNative, {
      appRemote: w.remote(APP_HOST),
      remote: w.remote,
    });
    expect(find(pooledPass, "service-db-loopback")).toMatchObject({
      status: "pass",
      message: expect.stringContaining("127.0.0.1:6432 (loopback only)"),
    });

    if (appServer !== undefined) {
      appServer.ports = "db|127.0.0.1:5432->5432/tcp\ndb-pooler|127.0.0.1:6432->6432/tcp\n";
    }
    const pooledRawExposed = await nativeLoopbackChecks(w.deps, pooledNative, {
      appRemote: w.remote(APP_HOST),
      remote: w.remote,
    });
    expect(find(pooledRawExposed, "service-db-loopback")).toMatchObject({
      status: "fail",
      message: expect.stringContaining("127.0.0.1:5432"),
    });
  });

  it("allows 127.0.0.1 alongside a private-network binding on a native LinuxGSM game host (#423)", async () => {
    const w = await secureWorld({ grant: true });
    const { port: _port, healthPath: _healthPath, ...appWithoutWeb } = w.plan.app;
    const nativePlan = DeployPlanSchema.parse({
      ...w.plan,
      app: {
        ...appWithoutWeb,
        healthCheck: { kind: "process" },
        publicPorts: [{ port: 2001, protocol: "udp", purpose: "Game traffic" }],
      },
      deploy: { ...w.plan.deploy, strategy: "recreate" },
      processes: { workers: [], cron: [] },
      dns: { provider: "none", proxied: false },
      servers: undefined,
      services: w.plan.services.map(({ server: _server, ...rest }) => rest),
      network: {
        ...w.plan.network,
        members: (w.plan.network?.members ?? []).filter((member) => member.name === "app"),
      },
      gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
    });
    const appServer = w.servers[APP_HOST];
    if (appServer !== undefined) {
      appServer.ports = `db|${w.prefix}.1:5432->5432/tcp, 127.0.0.1:5432->5432/tcp\n`;
    }
    const ok = await privateAddressChecks(w.deps, nativePlan, {
      hostChecks: true,
      connect: outside,
      timeoutMs: 5_000,
      appRemote: w.remote(APP_HOST),
      remote: w.remote,
      readNetworkFilter: async () => [
        { port: 5432, sources: [`${w.prefix}.1`, `${w.prefix}.100`] },
      ],
    });
    expect(find(ok, "service-db-private").status).toBe("pass");

    if (appServer !== undefined) {
      appServer.ports = `db|${w.prefix}.1:5432->5432/tcp, 127.0.0.1:5432->5432/tcp, 0.0.0.0:5432->5432/tcp\n`;
    }
    const open = await privateAddressChecks(w.deps, nativePlan, {
      hostChecks: true,
      connect: outside,
      timeoutMs: 5_000,
      appRemote: w.remote(APP_HOST),
      remote: w.remote,
      readNetworkFilter: async () => [
        { port: 5432, sources: [`${w.prefix}.1`, `${w.prefix}.100`] },
      ],
    });
    expect(find(open, "service-db-private")).toMatchObject({
      status: "fail",
      message: expect.stringContaining("0.0.0.0:5432"),
    });
  });

  it("passes both loopback and private checks for pooled Postgres with a device grant on a native host (#423)", async () => {
    const w = await secureWorld({ grant: true });
    const { port: _port, healthPath: _healthPath, ...appWithoutWeb } = w.plan.app;
    const pooledGrantedNative = DeployPlanSchema.parse({
      ...w.plan,
      app: {
        ...appWithoutWeb,
        healthCheck: { kind: "process" },
        publicPorts: [{ port: 2001, protocol: "udp", purpose: "Game traffic" }],
      },
      deploy: { ...w.plan.deploy, strategy: "recreate" },
      processes: { workers: [], cron: [] },
      dns: { provider: "none", proxied: false },
      servers: undefined,
      services: w.plan.services.map(({ server: _server, ...rest }) =>
        rest.kind === "postgres"
          ? { ...rest, options: { logins: "separate", pooler: "pgbouncer" } }
          : rest,
      ),
      network: {
        ...w.plan.network,
        members: (w.plan.network?.members ?? []).filter((member) => member.name === "app"),
      },
      gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
    });
    const composeServices = parse(renderCompose(pooledGrantedNative).content).services as Record<
      string,
      { ports?: string[] }
    >;
    expect(composeServices.db?.ports).toEqual([`${w.prefix}.1:5432:5432`]);
    expect(composeServices["db-pooler"]?.ports).toEqual(["127.0.0.1:6432:6432"]);
    expect(publishedOnNetwork(pooledGrantedNative, APP_SERVER)).toEqual([
      { service: "db", port: 5432, address: `${w.prefix}.1` },
    ]);
    const dockerPsPorts = (name: string) =>
      (composeServices[name]?.ports ?? [])
        .map((mapping) => {
          const [addr, hostPort, containerPort] = mapping.split(":");
          return `${addr}:${hostPort}->${containerPort}/tcp`;
        })
        .join(", ");
    const appServer = w.servers[APP_HOST];
    if (appServer !== undefined) {
      appServer.ports = `db|${dockerPsPorts("db")}\ndb-pooler|${dockerPsPorts("db-pooler")}\n`;
    }
    const loopback = await nativeLoopbackChecks(w.deps, pooledGrantedNative, {
      appRemote: w.remote(APP_HOST),
      remote: w.remote,
    });
    expect(find(loopback, "service-db-loopback")).toMatchObject({
      status: "pass",
      message: expect.stringContaining(
        "127.0.0.1:6432 (loopback) and its expected private address",
      ),
    });

    const priv = await privateAddressChecks(w.deps, pooledGrantedNative, {
      hostChecks: true,
      connect: outside,
      timeoutMs: 5_000,
      appRemote: w.remote(APP_HOST),
      remote: w.remote,
      readNetworkFilter: async () => [
        { port: 5432, sources: [`${w.prefix}.1`, `${w.prefix}.100`] },
      ],
    });
    expect(find(priv, "service-db-private").status).toBe("pass");
  });
});

describe("secure of a native game with its database on another server (093)", () => {
  /** The native game's servers, hardened, with the network's filter admitting only `sources`. */
  async function nativeSecure(sources: (prefix: string) => string[]) {
    const runner = new ScriptedRunner((command, args) =>
      command === "ssh" && args.includes("PubkeyAuthentication=no")
        ? { exitCode: 255, stdout: "", stderr: "Permission denied (publickey)." }
        : { exitCode: 1, stdout: "", stderr: "not a git repository" },
    );
    const w = await nativeWorld({ runner });
    for (const server of Object.values(w.servers)) server.other = hardened;
    await writeArtifact("plan", w.deps.paths.files.plan, w.plan);
    const result = await runSecure(w.deps, {
      scanners: [],
      offline: true,
      tcpConnect: async (_host, port) => port === 22,
      remote: w.remote(APP_HOST),
      serverRemote: w.remote,
      readNetworkFilter: async () => [
        { port: SERVICE_PORTS.armarserver, sources: sources(w.prefix) },
      ],
    });
    return { w, result };
  }

  it("names each server and passes a database that answers only on the private network", async () => {
    const { w, result } = await nativeSecure((prefix) => [`${prefix}.1`]);
    expect(find(result.hostChecks, "ufw").title).toBe("Server app: Host firewall (ufw) is enabled");
    expect(find(result.hostChecks, "server-data-ufw").title).toBe(
      "Server data: Host firewall (ufw) is enabled",
    );
    expect(find(result.hostChecks, "service-db-private")).toMatchObject({
      status: "pass",
      message: `PostgreSQL (db) on server data is published only on ${w.prefix}.2:5432, and the network's filter admits only server app (${w.prefix}.1).`,
    });
    expect(find(result.probes, "server-data-port-5432-closed").status).toBe("pass");
    // The database isn't on the game host, so its loopback check doesn't run there.
    expect(result.hostChecks.some((c) => c.id === "service-db-port")).toBe(false);
    expect(result.report).not.toContain(DATA_HOST);
    for (const secret of w.secrets) expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("fails a filter that lets another device reach the database", async () => {
    const { result } = await nativeSecure((prefix) => [`${prefix}.1`, `${prefix}.100`]);
    const check = find(result.hostChecks, "service-db-private");
    expect(check.status).toBe("fail");
    expect(check.message).toContain("server data");
    expect(check.message).toContain("device laptop");
  });
});
