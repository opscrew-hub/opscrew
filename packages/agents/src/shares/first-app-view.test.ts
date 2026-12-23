/**
 * `firstAppView` (feature 095): the first app as its folder or the server's facts describe it, and
 * the design and provision of a second app that knows the first app only by the server's facts,
 * logged in with its own key. A fenced file system proves the facts route reads nothing of the
 * first app's folder or of the OpsCrew home.
 */
import { realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { HostFactsSchema } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { DEPLOY_SECRETS } from "@opscrew/iac-templates";
import { type Architecture, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PhaseDeps } from "../context";
import { runDesign } from "../design/run";
import {
  BEFORE,
  everythingSeen,
  type SecondAppProject,
  secondAppProject,
} from "../provision/__fixtures__/second-app";
import { runProvision } from "../provision/run";
import {
  knownHostsName,
  type OwnServerConnection,
  readOwnServer,
  recordOwnServer,
} from "../shared";
import { inspectOwnServerForDesign } from "../shared/own-server-design";
import {
  createdServerFacts,
  ED25519,
  ED25519_FINGERPRINT,
  FakeHostServer,
  makeRequirements,
  ScriptedRunner,
  SERVER_IPV4,
  type SharedServerProject,
  secondAppRecord,
  sharedServerProject,
  staticSpaFacts,
  testPlan,
} from "../testing";
import { exportFacts } from "./facts";
import { firstApp, firstAppView } from "./first-app";

/**
 * The test's file system: a read under a folder of `forbidden` is recorded in `tried` and fails;
 * every other read goes to the real one. Paths compare without case and with `/` for `\`.
 */
const fence = vi.hoisted(() => {
  const forbidden: string[] = [];
  const tried: string[] = [];
  const norm = (file: string) => file.replace(/\\/g, "/").toLowerCase();
  const under = (file: string) =>
    forbidden.some((folder) => {
      const at = norm(folder);
      const path = norm(file);
      return path === at || path.startsWith(`${at}/`);
    });
  const wrap =
    (read: (...args: never[]) => unknown) =>
    (...args: unknown[]): unknown => {
      const [file] = args;
      const path = file instanceof URL ? file.pathname : String(file);
      if (under(path)) {
        tried.push(path);
        throw new Error(`The test's file system refuses to read ${path}.`);
      }
      return (read as (...args: unknown[]) => unknown)(...args);
    };
  return { forbidden, tried, wrap };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    access: fence.wrap(real.access),
    lstat: fence.wrap(real.lstat),
    open: fence.wrap(real.open),
    opendir: fence.wrap(real.opendir),
    readdir: fence.wrap(real.readdir),
    readFile: fence.wrap(real.readFile),
    stat: fence.wrap(real.stat),
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    accessSync: fence.wrap(real.accessSync),
    existsSync: fence.wrap(real.existsSync),
    lstatSync: fence.wrap(real.lstatSync),
    openSync: fence.wrap(real.openSync),
    readdirSync: fence.wrap(real.readdirSync),
    readFileSync: fence.wrap(real.readFileSync),
    statSync: fence.wrap(real.statSync),
  };
});

afterEach(() => {
  fence.forbidden.length = 0;
  fence.tried.length = 0;
});

/** Fails every read under `folders`, also as their real paths, for the rest of the test. */
function forbid(...folders: string[]): void {
  for (const folder of folders) fence.forbidden.push(folder, realpathSync.native(folder));
}

/** The server's facts of the first app of `project`, as its own project exports them. */
function factsOf(project: SharedServerProject) {
  return exportFacts({ ...project.deps, paths: project.first });
}

/** A shell that answers every command, keeping the logins it was opened with. */
function fakeLogins() {
  const logins: OwnServerConnection[] = [];
  return {
    logins,
    remote: (connection: OwnServerConnection): RemoteExec => {
      logins.push(connection);
      return { host: connection.host, run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) };
    },
  };
}

describe("firstAppView", () => {
  it("returns exactly firstApp's plan, address, login and host key from the first app's folder", async () => {
    const project = await sharedServerProject();
    const { plan, address, login, hostKey } = await firstApp(project.deps, project.ref);
    expect(await firstAppView(project.deps, project.ref)).toEqual({
      plan,
      address,
      login,
      hostKey,
    });
  });

  it("returns the same from the server's facts, reading nothing of the folder or the OpsCrew home", async () => {
    const project = await sharedServerProject();
    const fromFolder = await firstAppView(project.deps, project.ref);
    const facts = await factsOf(project);
    forbid(project.ref.root, project.deps.paths.homeDir);

    const view = await firstAppView(project.deps, { facts });
    expect(view).toEqual(fromFolder);
    expect(view.hostKey).toEqual({
      type: "ssh-ed25519",
      key: ED25519,
      fingerprint: ED25519_FINGERPRINT,
    });
    expect(fence.tried).toEqual([]);
  });

  it("refuses a second app with web on a first app without web, from the folder and the facts (094)", async () => {
    const plain = testPlan({ deployed: true, postgres: false });
    const worker = DeployPlanSchema.parse({
      ...plain,
      app: { name: "shop", healthCheck: { kind: "process" }, env: [] },
      deploy: { ...plain.deploy, strategy: "recreate" },
    });
    const project = await sharedServerProject({ plan: worker });
    const facts = await factsOf(project);
    const web = testPlan({ domain: "landing.example.com" });
    for (const ref of [project.ref, { facts }]) {
      await expect(firstAppView(project.deps, ref, web)).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(/^"shop" serves no web .*Nothing was changed\.$/),
        hint: expect.stringContaining("`opscrew interview`"),
      });
      expect((await firstAppView(project.deps, ref, worker)).plan.app.name).toBe("shop");
    }
  });

  it("reads the first app's folder for a folder reference, as the fence sees", async () => {
    const project = await sharedServerProject();
    forbid(project.ref.root, project.deps.paths.homeDir);
    await firstAppView(project.deps, project.ref).catch(() => undefined);
    expect(fence.tried.length).toBeGreaterThan(0);
  });
});

const DOMAIN = "landing.example.com";
const NOW = new Date("2026-11-19T12:00:00.000Z");

/** Cloudflare's IP ranges, as its public endpoint answers them. */
const cloudflareRanges: PhaseDeps["fetch"] = async (input) => {
  if (String(input) !== "https://api.cloudflare.com/client/v4/ips") {
    throw new Error(`Unexpected network call in a test: ${String(input)}`);
  }
  return new Response(
    JSON.stringify({
      success: true,
      errors: [],
      result: { ipv4_cidrs: ["173.245.48.0/20"], ipv6_cidrs: ["2400:cb00::/32"] },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};

/** The project's runner with a GitHub origin and no network: `git ls-remote` fails. */
function withGitHub(base: PhaseDeps["runner"]): ScriptedRunner {
  return new ScriptedRunner(async (command, args, options) => {
    if (command === "git" && args.includes("get-url")) {
      return { exitCode: 0, stdout: "https://github.com/example/landing.git\n", stderr: "" };
    }
    if (command === "git" && args.includes("ls-remote")) {
      return { exitCode: 128, stdout: "", stderr: "no network in tests" };
    }
    return base.run(command, args, options);
  });
}

/** The `-i` key files of every ssh call of the second app's provision. */
function keyFiles(s: SecondAppProject): string[] {
  return s.runner.calls
    .filter((call) => call.command === "ssh")
    .flatMap((call) => {
      const at = call.args.indexOf("-i");
      return at < 0 ? [] : [call.args[at + 1] as string];
    });
}

describe("a second app that has the server's facts", () => {
  it("is designed beside the first app with its own key, without the first app's folder", async () => {
    const project = await sharedServerProject();
    const { deps } = project;
    const facts = await factsOf(project);
    await recordOwnServer(deps.paths, {
      ...project.own,
      hostKey: ED25519_FINGERPRINT,
      shares: { facts },
      joined: true,
    });
    await rm(project.ref.root, { recursive: true, force: true });
    await rm(project.first.projectHomeDir, { recursive: true, force: true });
    deps.runner = withGitHub(deps.runner);
    deps.fetch = cloudflareRanges;
    deps.clock = { now: () => NOW };
    const architecture: Architecture = {
      schemaVersion: 1,
      generatedAt: "2026-11-19T10:00:00.000Z",
      generator: { tool: "opscrew", version: "0.0.0-test" },
      facts: staticSpaFacts(),
      summary: "A test app.",
      risks: [],
      aiEnriched: false,
    };
    await writeArtifact("architecture", deps.paths.files.architecture, architecture);
    const { region: _region, ...base } = makeRequirements();
    await writeArtifact("requirements", deps.paths.files.requirements, {
      ...base,
      provider: "own",
      domain: DOMAIN,
      dnsProvider: "cloudflare",
    });
    const server = new FakeHostServer(
      HostFactsSchema.parse({
        ...createdServerFacts([secondAppRecord()]),
        memoryBytes: 4 * 1024 ** 3,
      }),
    );

    const shell = fakeLogins();
    const ownServer = await inspectOwnServerForDesign(deps, {
      services: { remote: shell.remote, host: server },
    });
    const result = await runDesign(deps, { ownServer });
    expect(result.plan.target).toEqual({
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      edge: "caddy",
      shares: { app: "shop", provider: "hetzner" },
    });
    expect(result.plan.dns).toMatchObject({
      provider: "cloudflare",
      domain: DOMAIN,
      proxied: true,
    });
    expect(shell.logins.length).toBeGreaterThan(0);
    for (const login of shell.logins) {
      expect(login).toMatchObject({
        host: SERVER_IPV4,
        user: "deploy",
        keyPath: deps.paths.files.deployKey,
        hostKey: ED25519_FINGERPRINT,
      });
    }
    expect(server.applies).toEqual([]);
    expect((await readOwnServer(deps.paths))?.shares).toEqual({ facts });
    expect(deps.reporter.text()).not.toContain(SERVER_IPV4);
  });

  it("is provisioned beside the first app with its own key, without the first app's folder", async () => {
    const s = await secondAppProject();
    const facts = await factsOf(s.shared);
    await recordOwnServer(s.deps.paths, {
      host: SERVER_IPV4,
      port: 22,
      user: "deploy",
      agent: false,
      keyPath: s.key.privateKeyFile,
      hostKey: ED25519_FINGERPRINT,
      shares: { facts },
      joined: true,
    });
    // The first app's project joined this app: its own key is on the server already.
    const joined = structuredClone(s.host.facts);
    if (joined.deployUser !== null) joined.deployUser.keys = [...BEFORE, s.key.publicKeyOpenSsh];
    s.host.facts = joined;
    await rm(s.shared.ref.root, { recursive: true, force: true });
    await rm(s.shared.first.projectHomeDir, { recursive: true, force: true });

    const result = await runProvision(s.deps, { services: s.services });
    expect(s.host.applies).toHaveLength(1);
    const apply = s.host.applies[0];
    expect(apply?.options.approvedHash).toBe(result.hostPlanHash);
    const step = (id: string) => apply?.plan.steps.find((item) => item.id === id);
    expect(step("deploy-key")?.state).toBe("in-place");
    expect(step("app-record")?.params.shares).toBe("shop");
    // Every login is the app's own: the first app's deploy key is never used.
    const used = keyFiles(s);
    expect(used.length).toBeGreaterThan(0);
    expect(used.every((file) => file === s.key.privateKeyFile)).toBe(true);
    // GitHub's machines reach the facts' address with the facts' host key, as this app.
    expect(s.github.secrets.get(DEPLOY_SECRETS.host)).toBe(SERVER_IPV4);
    expect(s.github.secrets.get(DEPLOY_SECRETS.knownHosts)).toBe(
      `${knownHostsName(SERVER_IPV4)} ssh-ed25519 ${ED25519}\n`,
    );
    expect(await readOwnServer(s.deps.paths)).toMatchObject({
      keyPath: s.key.privateKeyFile,
      shares: { facts },
      joined: true,
    });
    expect(await everythingSeen(s)).not.toContain(s.shared.firstKey);
    const printed = `${s.deps.reporter.text()}\n${JSON.stringify(s.deps.audit.entries)}`;
    expect(printed).not.toContain(SERVER_IPV4);
  });
});
