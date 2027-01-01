/**
 * `opscrew secure` of a second app on the server OpsCrew created for the first app (feature 030,
 * plan 8.): the server's hardening (SSH, the firewall, Lynis and ssh-audit) is the first app's,
 * said in one skipped check; the app's own checks (its services, its site) still run.
 */
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CommandResult, Scanner } from "@opscrew/contracts";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import type { LocalDocker, TcpConnect } from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { inventoryPlan } from "../provision/__fixtures__/second-app";
import { recordOwnServer, recordServerAddress } from "../shared";
import { writeKnownHost } from "../shared/wait";
import { botPlan } from "../shares/__fixtures__/first-apps";
import { firstAppPaths } from "../shares/reference";
import {
  createTestPhaseDeps,
  ED25519,
  ED25519_FINGERPRINT,
  ScriptedRunner,
  SERVER_IPV4,
} from "../testing";
import { firstAppHardening, ownSecureTarget } from "./own";
import { runSecure } from "./run";

const NOW = "2026-10-14T12:00:00.000Z";

/** The deploy login's shell on the shared server: only the app's own service checks answer. */
function serverScript(command: string, args: readonly string[]): CommandResult {
  const ok = (stdout: string): CommandResult => ({
    exitCode: 0,
    stdout: `${stdout}\n`,
    stderr: "",
  });
  if (command !== "ssh") return { exitCode: 1, stdout: "", stderr: "not a git repository" };
  // The app's Postgres (`db`): no published port, its password set.
  if (args.at(-1)?.includes("{{.Ports}}")) return ok("5432/tcp");
  if (args.at(-1)?.includes("docker inspect")) return ok("POSTGRES_PASSWORD");
  return { exitCode: 127, stdout: "", stderr: "unexpected command" };
}

/** A provisioned second app `inventory` beside `shop`, joined, with its deploy key here. */
async function secondApp() {
  const root = await mkdtemp(join(tmpdir(), "opscrew-secure-second-"));
  const runner = new ScriptedRunner(serverScript);
  const deps = await createTestPhaseDeps({ root, runner, clock: { now: () => new Date(NOW) } });
  await writeArtifact("plan", deps.paths.files.plan, {
    ...inventoryPlan(),
    deployment: { lastApplyAt: NOW },
  });
  await recordOwnServer(deps.paths, {
    host: SERVER_IPV4,
    port: 22,
    user: "deploy",
    agent: false,
    keyPath: deps.paths.files.deployKey,
    hostKey: ED25519_FINGERPRINT,
    publicIpv4: SERVER_IPV4,
    shares: { root: join(root, "elsewhere", "shop"), environment: "prod" },
    joined: true,
  });
  // The host key the first app pinned, without which ssh would refuse the server.
  await writeKnownHost(deps.paths.files.knownHosts, SERVER_IPV4, [
    { type: "ssh-ed25519", key: ED25519 },
  ]);
  await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
  await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
  await writeFile(deps.paths.files.deployKey, "placeholder for the deploy key file\n");
  return Object.assign(deps, { runner });
}

/** The outside view: every probed port is closed; the probes are kept. */
function closed(): TcpConnect & { probed: string[] } {
  const probed: string[] = [];
  return Object.assign(
    async (host: string, port: number) => {
      probed.push(`${host}:${port}`);
      return false;
    },
    { probed },
  );
}

const noScanners: Scanner[] = [];

describe("runSecure of a second app", () => {
  it("names the first app's server hardening once and runs only the app's own checks", async () => {
    const deps = await secondApp();
    expect((await ownSecureTarget(deps, inventoryPlan()))?.firstApp).toBe("shop");
    const connect = closed();
    const docker: LocalDocker = {
      run: async () => {
        throw new Error("Could not run docker: it is not installed or not on PATH.");
      },
    };
    const result = await runSecure(deps, {
      scanners: noScanners,
      tcpConnect: connect,
      deep: true,
      docker,
    });

    const { message, hint } = firstAppHardening("shop");
    expect(message).toBe(
      "The server's hardening (SSH, the firewall, Lynis and ssh-audit) belongs to \"shop\", which OpsCrew created the server for; only this app's own checks run here.",
    );
    expect(hint).toBe('Run `opscrew secure` in the repository of "shop" to check it.');
    const ids = result.hostChecks.map((check) => check.id);
    expect(result.hostChecks[0]).toMatchObject({
      id: "server-hardening",
      status: "skip",
      message,
      remediation: hint,
    });
    // The server's checks are the first app's: none of them ran here.
    for (const id of ["ssh-hardening", "ufw", "listening-ports", "setup-finished"]) {
      expect(ids).not.toContain(id);
    }
    const ran = deps.runner.calls.map((call) => call.args.at(-1) ?? "");
    expect(ran.some((command) => command.includes("sshd_config"))).toBe(false);
    expect(ran.some((command) => command.includes("{{.Ports}}"))).toBe(true);
    // No probe of the server's SSH or its password logins; its services' ports are probed.
    const probes = result.probes.map((check) => check.id);
    expect(probes).not.toContain("ssh-password-login-disabled");
    expect(probes).not.toContain("ssh-port-open");
    expect(connect.probed).toContain(`${SERVER_IPV4}:5432`);
    expect(connect.probed).not.toContain(`${SERVER_IPV4}:22`);
    // Lynis and ssh-audit are the first app's too; the site's TLS audit stays the app's.
    const [lynis, sshAudit, testssl] = result.deep ?? [];
    for (const run of [lynis, sshAudit]) {
      expect(run?.results).toEqual([expect.objectContaining({ status: "skip", message })]);
    }
    expect(testssl?.results).toEqual([
      expect.objectContaining({
        status: "skip",
        message: expect.stringContaining("Docker is not installed on this computer"),
      }),
    ]);

    // Neither the report nor the terminal names the server's address.
    const report = await readFile(deps.paths.files.securityReport, "utf8");
    expect(report).toContain(message);
    expect(`${report}\n${deps.reporter.text()}`).not.toContain(SERVER_IPV4);
  });

  it("warns while its site can be reached past Cloudflare, without this computer's folders in the report (108)", async () => {
    const deps = await secondApp();
    const root = join(deps.paths.root, "elsewhere", "shop");
    await mkdir(root, { recursive: true });
    const { plan } = firstAppPaths(deps.paths, { root, environment: "prod" }).files;
    const limits = { sharedWeb: "cloudflare" };
    const limited = { webPortsOpenTo: "cloudflare" };
    const secure = async () => {
      const result = await runSecure(deps, { scanners: noScanners, tcpConnect: closed() });
      return result.probes.find((check) => check.id === "shared-web-ports");
    };
    const secured = async (target: object, deployment: object) => {
      const first = botPlan();
      await writeArtifact("plan", plan, {
        ...first,
        target: { ...first.target, ...target },
        deployment: { ...first.deployment, ...deployment },
      } as typeof first);
      return secure();
    };
    expect(await secured({}, {})).toMatchObject({
      status: "warn",
      message: expect.stringContaining("can also be reached past Cloudflare's proxy"),
      remediation: expect.stringContaining('In the project of "shop", run `opscrew design`'),
    });
    const report = await readFile(deps.paths.files.securityReport, "utf8");
    expect(report).toContain("past Cloudflare's proxy");
    expect(report).not.toContain("elsewhere");
    // Designed there, not provisioned: the firewall is still open.
    expect(await secured(limits, {})).toMatchObject({
      status: "warn",
      remediation: expect.stringContaining('In the project of "shop", run `opscrew provision`'),
    });
    expect(await secured(limits, limited)).toBeUndefined();

    // Secure goes on when that app's plan can't be read.
    await writeFile(plan, "schemaVersion: 1\napp: [\n");
    expect(await secure()).toMatchObject({
      status: "warn",
      message: expect.stringContaining(`OpsCrew couldn't read the plan of "shop"`),
    });

    // A site with DNS only that a leftover target.sharedWeb keeps visitors from (FR-10807).
    const site = await readArtifact("plan", deps.paths.files.plan);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...site,
      dns: { ...site.dns, proxied: false },
      security: { ...site.security, httpAllowedFrom: "any" },
    } as typeof site);
    expect(await secured(limits, limited)).toMatchObject({
      status: "warn",
      message: expect.stringContaining("This site can't be reached"),
      remediation: expect.stringContaining("its plan then has no target.sharedWeb"),
    });
    expect(await secured({}, {})).toBeUndefined();
  });
});
