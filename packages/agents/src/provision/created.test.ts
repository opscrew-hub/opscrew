import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import { HostFactsSchema } from "@opscrew/connector-ssh-host";
import type {
  ApprovalRequest,
  AppServer,
  FirewallApi,
  ServerSnapshotApi,
  WantedFirewall,
} from "@opscrew/contracts";
import { findExecutable, Redactor } from "@opscrew/core";
import { fakePpk, fakeSecret, fakeToken } from "@opscrew/core/testing";
import { type CloudProvider, type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it, vi } from "vitest";
import { createdPlan } from "../design/created";
import { homePlan } from "../design/home";
import { setupEngine } from "../destroy/common";
import { driftEngine } from "../drift/infra";
import { projectEngine } from "../shared/engine";
import {
  type CreatedServerInput,
  readCreatedServer,
  readOwnServer,
  recordCreatedServer,
  recordOwnServer,
} from "../shared/server-record";
import {
  createProject,
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  FakeEngine,
  FakeFirewalls,
  FakeGitHub,
  FakeHostServer,
  FakeRunnerGitHub,
  fakeSharedCloudflare,
  fakeWantedFirewall,
  freshFacts,
  homeNetworkFacts,
  hostKeyBlob,
  LAN_IPV4,
  OTHER_DEPLOY_KEY,
  OWN_IPV4,
  OwnEngine,
  type OwnPlanOptions,
  ownCloudflare,
  ownPlan,
  ownRunner,
  PUBLIC_CHANGES,
  placeholderKey,
  publicOutputs,
  ScriptedApprovalHandler,
  ScriptedRunner,
  TUNNEL_CHANGES,
  tunnelOutputs,
} from "../testing";
import {
  adminPublicKey,
  createdHandOffPending,
  handOffCreated,
  ORDERED_VARIABLES,
  recordOrderedAdminKey,
  requireNoUnknownServer,
  resolveOrderedServerImage,
  setCreatedVariables,
  withCurrentAddress,
} from "./created";
import { followingPlans } from "./more-plans";
import { applyOwnHostPlan, ownEngineEnv, ownTarget, prepareOwnServer } from "./own";
import { planAndApply } from "./plan-apply";
import { runProvision } from "./run";
import { provisionEngine } from "./steps";
import type { ProvisionServices } from "./types";

// Kept as it is, but its calls are seen: which files OpsCrew reads.
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

/** The first provider whose servers are set up by host plans, as the registry lists it. */
const creator = (() => {
  const found = CLOUD_PROVIDERS.find(
    ({ id, terraform }) => setsUpByHostPlan(id) && !terraform.connectorServerAdoption,
  );
  if (found === undefined) throw new Error("no provider sets its servers up by host plans");
  return found;
})();
const CREATED = { provider: creator.id as CloudProvider, serverType: creator.samples.serverType };
const COMMAND = "opscrew provision";
/** The public half of the admin login (a deterministic key blob, not a secret). */
const ADMIN_KEY = `ssh-ed25519 ${hostKeyBlob("ssh-ed25519", "admin-login")}`;
/** What the creator's check says, its certificate trust with the CA's full fingerprint. */
const TRUST = `Ready (TLS via the pinned CA in /etc/opscrew/ca.pem, SHA-256 fingerprint ${"0123456789abcdef".repeat(4)}).`;
/** The admin login the creator's module reports (never a name OpsCrew writes itself). */
const MODULE_USER = "module-admin";

const createdOwnPlan = (o: OwnPlanOptions = {}): DeployPlan =>
  createdPlan(ownPlan({ proxied: false, ...o }), CREATED);

/** The creator's settings, its token from the declaration's sample, and its insecure flag. */
function settings(insecure?: string): Record<string, string> {
  const [endpoint = "", token = ""] = creator.credentials.envVars;
  const flag = endpoint.replace(/[^_]+$/, "INSECURE");
  return {
    [endpoint]: "https://hypervisor.example.test:8006",
    [token]: fakeToken(creator.credentials.tokenRules[0]?.sample ?? ""),
    ...(insecure === undefined ? {} : { [flag]: insecure }),
  };
}

/** The root's outputs after the apply created the server (T7410's names). */
function createdOutputs(ipv4 = OWN_IPV4): Record<string, unknown> {
  return {
    created_ipv4: ipv4,
    server_id: "101",
    created_admin_user: MODULE_USER,
    wanted_firewalls: { server: fakeWantedFirewall(CREATED.provider, "101") },
  };
}

interface WorldOptions {
  plan?: DeployPlan;
  record?: Partial<CreatedServerInput>;
  runner?: ScriptedRunner;
  answer?: (request: ApprovalRequest) => boolean;
}

/** A project whose plan creates its own server, with the interview's answers recorded. */
async function world(o: WorldOptions = {}) {
  const plan = o.plan ?? createdOwnPlan();
  const project = await createProject(plan);
  const home = await mkdtemp(join(tmpdir(), "opscrew-created-home-"));
  const key = await placeholderKey(home);
  await writeFile(`${key}.pub`, `${ADMIN_KEY} me@laptop\n`);
  const handler = new ScriptedApprovalHandler(o.answer ?? (() => true));
  const env: Record<string, string | undefined> = {
    ...process.env,
    OPSCREW_HOME: join(project.root, ".home-opscrew"),
  };
  for (const name of Object.keys(env)) if (name.startsWith("TF_VAR_")) delete env[name];
  const deps = await createTestPhaseDeps({
    root: project.root,
    env,
    runner: o.runner ?? ownRunner(),
    approvalHandler: handler,
    interactive: false,
  });
  await recordCreatedServer(deps.paths, {
    address: `${OWN_IPV4}/24`,
    gateway: "203.0.113.1",
    keyPath: key,
    agent: false,
    reachable: true,
    serve: "dns-only",
    ...o.record,
  });
  const host = new FakeHostServer(freshFacts());
  return { ...project, plan, deps, handler, home, key, host };
}

type World = Awaited<ReturnType<typeof world>>;

const handOff = (w: World, outputs: Record<string, unknown>, extra: object = {}) =>
  handOffCreated(w.deps, {
    plan: w.plan,
    outputs,
    hostKey: ED25519_FINGERPRINT,
    services: { sleep: async () => undefined, own: { host: w.host, homeDir: w.home } },
    phase: "provision",
    command: COMMAND,
    ...extra,
  });

describe("the created server's root variables (074 design 5)", () => {
  it("come from .opscrew/server.json, as TF_VAR_* only, registered with the redactor", async () => {
    const w = await world();
    const env: Record<string, string | undefined> = {};
    await ownEngineEnv(w.deps, { target: ownTarget(w.plan) }, env);
    expect(env).toEqual({
      TF_VAR_created_address: `${OWN_IPV4}/24`,
      TF_VAR_created_gateway: "203.0.113.1",
      TF_VAR_admin_ssh_public_key: ADMIN_KEY,
      // Served directly before it exists: DNS points at its public static address.
      TF_VAR_server_ipv4: OWN_IPV4,
    });
    for (const value of [OWN_IPV4, "203.0.113.1"]) {
      expect(w.deps.redactor.redact(`value ${value} end`)).toBe(
        "value [REDACTED:server-address] end",
      );
    }
    // The login's public half is no secret.
    expect(w.deps.redactor.redact(`key ${ADMIN_KEY}`)).toBe(`key ${ADMIN_KEY}`);
  });

  it("hide the address and the gateway each as a whole, never one inside the other", async () => {
    const w = await world({
      plan: createdOwnPlan({ access: "tunnel" }),
      record: {
        address: "192.168.1.10/24",
        gateway: "192.168.1.1",
        reachable: false,
        serve: "tunnel",
      },
    });
    await ownEngineEnv(w.deps, { target: ownTarget(w.plan) }, {});
    expect(w.deps.redactor.redact("at 192.168.1.10, through 192.168.1.1.")).toBe(
      "at [REDACTED:server-address], through [REDACTED:server-address].",
    );
  });

  it("use the SSH agent's one key, and stop before any plan with none or several", async () => {
    const agent = (stdout: string, exitCode = 0) =>
      new ScriptedRunner((command, args) =>
        command === "ssh-add" && args[0] === "-L"
          ? { exitCode, stdout, stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "" },
      );
    const other = `ssh-ed25519 ${hostKeyBlob("ssh-ed25519", "other")}`;
    expect(
      await adminPublicKey(
        { redactor: new Redactor(), env: {}, runner: agent(`${ADMIN_KEY} me@laptop\n`) },
        { agent: true },
      ),
    ).toBe(ADMIN_KEY);
    for (const runner of [
      agent("The agent has no identities.\n", 1),
      agent(`${ADMIN_KEY} a\n${other} b\n`),
    ]) {
      await expect(
        adminPublicKey({ redactor: new Redactor(), env: {}, runner }, { agent: true }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        // Destroy and drift read the key too: never worded as if the server were still to come.
        message: expect.stringMatching(
          /^OpsCrew needs the public half of the SSH key it logs in to the server with, .*Nothing was changed\.$/,
        ),
        hint: expect.stringMatching(/^Name the key file in `opscrew interview`/),
      });
    }
  });

  it("stop when the key file's .pub is not on this computer, never reading the private key", async () => {
    const w = await world();
    const env: Record<string, string | undefined> = {};
    const missing = join(w.home, ".ssh", "id_missing");
    await recordCreatedServer(w.deps.paths, {
      address: `${OWN_IPV4}/24`,
      gateway: "203.0.113.1",
      keyPath: missing,
      agent: false,
      reachable: true,
      serve: "dns-only",
    });
    await expect(ownEngineEnv(w.deps, { target: ownTarget(w.plan) }, env)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(`${missing}.pub`),
      hint: expect.stringContaining(`ssh-keygen -y -f ${missing}`),
    });
  });

  it("never read an OpenSSH private key beyond its start (FR-9901)", async () => {
    const w = await world();
    const keyPath = join(w.home, ".ssh", "id_admin");
    await writeFile(keyPath, fakeSecret("private-key-pem", "admin-key"));
    vi.mocked(readFile).mockClear();
    await expect(adminPublicKey(w.deps, { agent: false, keyPath })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(`${keyPath}.pub`),
    });
    const read = vi.mocked(readFile).mock.calls.map(([file]) => file);
    expect(read).toContain(`${keyPath}.pub`);
    expect(read).not.toContain(keyPath);
  });

  it("take the public key from a PuTTY key file without a .pub beside it (FR-9909)", async () => {
    const w = await world();
    const keyPath = join(w.home, ".ssh", "admin.ppk");
    const read = () => adminPublicKey(w.deps, { agent: false, keyPath });
    const ppk = fakePpk({ type: "ecdsa-sha2-nistp256" });
    await writeFile(keyPath, ppk.text);
    expect(await read()).toBe(ppk.publicKey);
    // The same key as its .pub file names it, so adding that file later never looks like a new key.
    await writeFile(`${keyPath}.pub`, `${ppk.publicKey} me@laptop\n`);
    expect(await read()).toBe(ppk.publicKey);
    // PuTTYgen's own public key format isn't OpenSSH's: the key file's is used.
    await writeFile(`${keyPath}.pub`, "---- BEGIN SSH2 PUBLIC KEY ----\n");
    expect(await read()).toBe(ppk.publicKey);
    // A .pub beside the key still wins.
    await writeFile(`${keyPath}.pub`, `${ADMIN_KEY} me@laptop\n`);
    expect(await read()).toBe(ADMIN_KEY);

    await rm(`${keyPath}.pub`);
    await writeFile(keyPath, ppk.text.replace("test key", "other key"));
    await expect(read()).rejects.toMatchObject({ message: expect.stringContaining("is damaged") });
    await writeFile(keyPath, fakePpk({ encryption: "aes256-cbc" }).text);
    await expect(read()).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("has a passphrase"),
      hint: expect.not.stringContaining("ssh-keygen"),
    });
  });

  describe("with OPSCREW_ADMIN_SSH_PUBLIC_KEY (a run on the user's own runner)", () => {
    const VARIABLE = "OPSCREW_ADMIN_SSH_PUBLIC_KEY";
    /** A runner that fails the test if it is asked anything: the ssh-agent is never read. */
    const silent = () =>
      new ScriptedRunner(() => {
        throw new Error("the ssh-agent must not be read");
      });
    /** A key path that doesn't exist: read, it would stop with the missing `.pub`. */
    const nowhere = { agent: false, keyPath: join(tmpdir(), "opscrew-no-such-dir", "id_none") };

    it("returns the variable's key, reading neither the ssh-agent nor the key path", async () => {
      for (const created of [{ agent: true }, nowhere]) {
        const runner = silent();
        expect(
          await adminPublicKey(
            { redactor: new Redactor(), env: { [VARIABLE]: `${ADMIN_KEY} ci@runner\n` }, runner },
            created,
          ),
        ).toBe(ADMIN_KEY);
        expect(runner.calls).toEqual([]);
      }
    });

    it("unset or empty, reads the ssh-agent as before", async () => {
      for (const env of [{}, { [VARIABLE]: "" }]) {
        const runner = new ScriptedRunner(() => ({
          exitCode: 0,
          stdout: `${ADMIN_KEY} me@laptop\n`,
          stderr: "",
        }));
        expect(
          await adminPublicKey({ redactor: new Redactor(), env, runner }, { agent: true }),
        ).toBe(ADMIN_KEY);
        expect(runner.calls).toHaveLength(1);
      }
    });

    it("stops on anything but one OpenSSH public key line, never repeating the value", async () => {
      const blob = hostKeyBlob("ssh-ed25519", "other");
      const other = `ssh-ed25519 ${blob}`;
      for (const value of [
        blob,
        `ssh-dss ${blob}`,
        `not a key ${blob}`,
        `${ADMIN_KEY}\n${other}`,
        `${ADMIN_KEY} a\r\n${other} b\n`,
      ]) {
        const stop = adminPublicKey(
          { redactor: new Redactor(), env: { [VARIABLE]: value }, runner: silent() },
          nowhere,
        );
        await expect(stop).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
          message: expect.stringMatching(/^OPSCREW_ADMIN_SSH_PUBLIC_KEY .*Nothing was changed\.$/),
        });
        const error = (await stop.catch((e: unknown) => e)) as { message: string; hint?: string };
        for (const text of [error.message, error.hint ?? ""]) expect(text).not.toContain(blob);
      }
    });
  });

  it("set no DNS address behind the tunnel, and stop served directly without a public one", async () => {
    const tunnel = await world({
      plan: createdOwnPlan({ access: "tunnel", domain: "shop.example.com" }),
      record: { address: "dhcp", gateway: undefined, reachable: false, serve: "tunnel" },
    });
    const env: Record<string, string | undefined> = {};
    await ownEngineEnv(tunnel.deps, { target: ownTarget(tunnel.plan) }, env);
    expect(env).toEqual({
      TF_VAR_created_address: "dhcp",
      TF_VAR_created_gateway: "",
      TF_VAR_admin_ssh_public_key: ADMIN_KEY,
    });
    const direct = await world({ record: { address: `${LAN_IPV4}/24`, gateway: "192.168.1.1" } });
    await expect(
      ownEngineEnv(direct.deps, { target: ownTarget(direct.plan) }, {}),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("is not a public one"),
    });
  });
});

describe("a server of the app's that the state doesn't know", () => {
  it("stops before the plan; the state's own server passes", async () => {
    const w = await world();
    const servers = {
      findAppServers: vi.fn(async () => [{ id: "101", name: "shop", status: "running" }]),
    };
    const input = { plan: w.plan, servers, command: COMMAND };
    await expect(
      requireNoUnknownServer(w.deps, { ...input, outputs: undefined }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/shop \(id 101\).*Nothing was changed\.$/),
      hint: expect.stringContaining(`Then run \`${COMMAND}\` again.`),
    });
    await requireNoUnknownServer(w.deps, { ...input, outputs: { server_id: "101" } });
    expect(servers.findAppServers).toHaveBeenCalledWith("shop");
  });
});

/** The creator's firewalls with the datacenter firewall off: nothing changes, one sentence said. */
class OffFirewalls implements FirewallApi {
  readonly calls: string[] = [];
  constructor(private readonly said: string) {}
  async sync(wanted: WantedFirewall): Promise<string[]> {
    this.calls.push(`sync ${wanted.name}`);
    return [this.said];
  }
  async differences(): Promise<string[]> {
    return [];
  }
  async remove(): Promise<boolean> {
    return false;
  }
}

describe("provision of a created own server (074 design 8, steps 1–6)", () => {
  /** Plans, approves and applies the created server's root as provision does. */
  async function create(w: World, firewalls: FirewallApi, events: string[]) {
    const engine = new OwnEngine(
      [
        {
          address: "module.server.vm.this",
          type: "vm",
          name: "this",
          provider: "registry.opentofu.org/fake/fake",
          action: "create",
        },
      ],
      createdOutputs(),
    );
    const verify = vi.fn(async () => {
      events.push("check");
      return { ok: true, message: TRUST };
    });
    // 1. The creator's check before the engine runs.
    const setup = await projectEngine(w.deps, w.plan, {
      services: { engine: async () => engine, provider: { verify } },
    });
    // 2. The root's variables, and the look for a server the state doesn't know.
    await ownEngineEnv(w.deps, { target: ownTarget(w.plan) }, setup.env);
    const findAppServers = vi.fn(async () => {
      events.push("find servers");
      return [];
    });
    await requireNoUnknownServer(w.deps, {
      plan: w.plan,
      outputs: undefined,
      servers: { findAppServers },
      command: COMMAND,
    });
    // 3. Approval 1 by hash, the apply, and the firewall after it.
    const applied = await planAndApply(w.deps, {
      engine,
      dir: join(w.root, w.plan.infra.dir),
      env: setup.env,
      deployPlan: w.plan,
      files: [],
      command: COMMAND,
      phase: "provision",
      firewalls: { [CREATED.provider]: firewalls },
    });
    return { engine, applied };
  }

  it("creates it after approval 1, waits for SSH, pins its key and sets it up after approval 2", async () => {
    const events: string[] = [];
    const w = await world({
      answer: (request) => {
        events.push(`approve ${request.kind}`);
        return true;
      },
    });
    const firewalls = new FakeFirewalls((entry) => events.push(entry));
    const { engine, applied } = await create(w, firewalls, events);
    expect(engine.plans[0]?.env).toMatchObject({
      TF_VAR_created_address: `${OWN_IPV4}/24`,
      TF_VAR_admin_ssh_public_key: ADMIN_KEY,
      TF_VAR_server_ipv4: OWN_IPV4,
    });
    // 4. The hand-off: SSH answers, the host key named is pinned, `own` written from `created`.
    const handed = await handOff(w, applied.outputs);
    const own = await readOwnServer(w.deps.paths);
    expect(own).toMatchObject({
      host: OWN_IPV4,
      port: 22,
      user: MODULE_USER,
      keyPath: w.key,
      agent: false,
      reachable: true,
      serve: "dns-only",
      hostKey: ED25519_FINGERPRINT,
    });
    // 6. The own-server host plan, approval 2 by its hash.
    const run = await prepareOwnServer(w.deps, {
      plan: w.plan,
      options: { hostKey: ED25519_FINGERPRINT },
      services: { own: { host: w.host, homeDir: w.home }, cloudflare: ownCloudflare() },
      deployPublicKey: OTHER_DEPLOY_KEY,
      deployKeyFile: w.deps.paths.files.deployKey,
      phase: "provision",
      command: COMMAND,
      inspected: handed,
    });
    expect(run.address).toEqual({ ipv4: OWN_IPV4 });
    const host = await applyOwnHostPlan(w.deps, run, {
      plan: w.plan,
      outputs: applied.outputs,
      deployPublicKey: OTHER_DEPLOY_KEY,
      phase: "provision",
      command: COMMAND,
    });
    expect(host.approval).toBeDefined();
    expect(w.host.applies).toHaveLength(1);
    // Only reads before approval 1 (SC-7401); the firewall follows the apply.
    expect(events).toEqual([
      "check",
      "find servers",
      "approve iac-apply",
      "sync shop-firewall",
      "approve host-apply",
    ]);
    expect(w.deps.reporter.text()).toContain(TRUST);
  });

  it("leaves the hypervisor's firewall alone when it is off, and says so", async () => {
    const said = `${creator.displayName}'s own firewall is off; the host plan's firewall protects the VM.`;
    const w = await world();
    const firewalls = new OffFirewalls(said);
    await create(w, firewalls, []);
    expect(firewalls.calls).toEqual(["sync shop-firewall"]);
    expect(w.deps.reporter.text()).toContain(said);
  });

  it("keeps the host key pinned before when the hand-off goes on at the same address", async () => {
    const w = await world();
    await recordOwnServer(w.deps.paths, {
      host: OWN_IPV4,
      port: 22,
      user: MODULE_USER,
      agent: false,
      keyPath: w.key,
      reachable: true,
      serve: "dns-only",
      hostKey: ED25519_FINGERPRINT,
    });
    // Nobody here to confirm a key, and none named: the pinned one is used.
    await handOff(w, createdOutputs(), { hostKey: undefined });
    expect(await readOwnServer(w.deps.paths)).toMatchObject({
      host: OWN_IPV4,
      hostKey: ED25519_FINGERPRINT,
    });

    // At another address the key pinned before is gone.
    const other = await world();
    await recordOwnServer(other.deps.paths, {
      host: "198.51.100.40",
      port: 22,
      user: MODULE_USER,
      agent: true,
      reachable: true,
      hostKey: ED25519_FINGERPRINT,
    });
    await expect(handOff(other, createdOutputs(), { hostKey: undefined })).rejects.toMatchObject({
      message: expect.stringContaining("host key"),
    });
    expect((await readOwnServer(other.deps.paths))?.hostKey).toBeUndefined();
  });

  it("records the address DHCP gave it, from the root's outputs", async () => {
    const w = await world({
      plan: createdOwnPlan({ access: "tunnel" }),
      record: {
        address: "dhcp",
        gateway: undefined,
        agent: true,
        keyPath: undefined,
        reachable: false,
        serve: "tunnel",
      },
    });
    const handed = await handOff(w, createdOutputs("192.168.1.77"));
    expect(handed.address).toEqual({ ipv4: "192.168.1.77" });
    expect(await readOwnServer(w.deps.paths)).toMatchObject({
      host: "192.168.1.77",
      user: MODULE_USER,
      agent: true,
      serve: "tunnel",
      hostKey: ED25519_FINGERPRINT,
    });
  });

  describe("after its DHCP lease changed (L-new-3)", () => {
    const OLD_LEASE = "192.168.1.77";
    const NEW_LEASE = "192.168.1.88";
    const dhcp = {
      plan: createdOwnPlan({ access: "tunnel" }),
      record: {
        address: "dhcp",
        gateway: undefined,
        agent: true,
        keyPath: undefined,
        reachable: false,
        serve: "tunnel",
      },
    } satisfies WorldOptions;

    /** A world whose VM the state holds at `OLD_LEASE`, logged in to and pinned there before. */
    async function leased(o: Pick<WorldOptions, "runner"> = {}) {
      const w = await world({ ...dhcp, ...o });
      await recordOwnServer(w.deps.paths, {
        host: OLD_LEASE,
        port: 22,
        user: MODULE_USER,
        agent: true,
        reachable: false,
        serve: "tunnel",
        hostKey: ED25519_FINGERPRINT,
      });
      return w;
    }

    /** The creator's servers, whose guest agent reports `address` for the VM. */
    const reporting = (address: string | undefined) => ({
      findAppServers: async () => [],
      serverAddress: vi.fn(async (_id: string) => address),
    });

    /** The hand-off with the state at `OLD_LEASE` before and after, nobody to confirm a key. */
    const handOffLeased = (
      w: World,
      servers: ReturnType<typeof reporting>,
      known: Record<string, unknown> = createdOutputs(OLD_LEASE),
    ) =>
      handOff(w, createdOutputs(OLD_LEASE), {
        hostKey: undefined,
        known,
        services: {
          sleep: async () => undefined,
          own: { host: w.host, homeDir: w.home },
          provider: { configured: true, verify: vi.fn(), servers },
        },
      });

    const scanned = (w: World) =>
      (w.deps.runner as ScriptedRunner).calls
        .filter((call) => call.command === "ssh-keyscan")
        .map((call) => call.args[call.args.length - 1]);

    it("goes on at the new address with the key pinned before, when the VM presents it", async () => {
      const w = await leased();
      const servers = reporting(NEW_LEASE);
      const handed = await handOffLeased(w, servers);
      expect(servers.serverAddress).toHaveBeenCalledWith("101");
      expect(handed.address).toEqual({ ipv4: NEW_LEASE });
      expect(await readOwnServer(w.deps.paths)).toMatchObject({
        host: NEW_LEASE,
        hostKey: ED25519_FINGERPRINT,
      });
      expect(scanned(w)).not.toContain(OLD_LEASE);
    });

    it("refuses another machine answering at the new address, as a changed host key", async () => {
      const other = [{ type: "ssh-ed25519", key: hostKeyBlob("ssh-ed25519", "another-machine") }];
      const w = await leased({ runner: ownRunner(other) });
      const error = await handOffLeased(w, reporting(NEW_LEASE)).catch((e) => e);
      expect(error.message).toContain(`at ${NEW_LEASE} (SSH port 22)`);
      expect(error.message).toContain(
        `changed since you confirmed it (confirmed: ${ED25519_FINGERPRINT}`,
      );
      expect(w.host.inspections).toBe(0);
    });

    it("keeps the pin after a refusal at the new address, so one bad read can't drop it", async () => {
      const other = [{ type: "ssh-ed25519", key: hostKeyBlob("ssh-ed25519", "another-machine") }];
      const w = await leased({ runner: ownRunner(other) });
      await expect(handOffLeased(w, reporting(NEW_LEASE))).rejects.toMatchObject({
        message: expect.stringContaining("changed since you confirmed it"),
      });
      expect(await readOwnServer(w.deps.paths)).toMatchObject({
        host: OLD_LEASE,
        hostKey: ED25519_FINGERPRINT,
      });

      // The next run, the agent reporting the old address again: the pinned key is still required.
      const error = await handOffLeased(w, reporting(OLD_LEASE)).catch((e) => e);
      expect(error.message).toContain(`at ${OLD_LEASE} (SSH port 22)`);
      expect(error.message).toContain(
        `changed since you confirmed it (confirmed: ${ED25519_FINGERPRINT}`,
      );
    });

    it("trusts nothing pinned for another server the state held before", async () => {
      const w = await leased();
      const error = await handOffLeased(w, reporting(NEW_LEASE), {
        ...createdOutputs(OLD_LEASE),
        server_id: "100",
      }).catch((e) => e);
      expect(error.message).toContain("This is OpsCrew's first connection");
      expect(error.message).not.toContain("changed since you confirmed it");
    });

    it("keeps the state's address while the guest agent doesn't answer", async () => {
      const w = await leased();
      const handed = await handOffLeased(w, reporting(undefined));
      expect(handed.address).toEqual({ ipv4: OLD_LEASE });
      expect(scanned(w)).not.toContain(NEW_LEASE);
      expect(w.deps.reporter.text()).toContain(
        "The guest agent didn't report the VM's address; using the one in the infrastructure state.",
      );
    });
  });

  it("stops when the state has no address for it, as when DHCP's guest agent reported none", async () => {
    const w = await world({
      plan: createdOwnPlan({ access: "tunnel" }),
      record: { address: "dhcp", gateway: undefined, reachable: false, serve: "tunnel" },
    });
    const { created_ipv4: _none, ...outputs } = createdOutputs();
    const error = await handOff(w, outputs).catch((e) => e);
    expect(error).toMatchObject({
      code: "ENGINE_FAILED",
      message: `The new ${creator.serverNoun} was created, but the infrastructure state has no address for it: with dhcp, its guest agent reported none to ${creator.displayName} in time.`,
      hint: expect.stringContaining(`then run \`${COMMAND}\` again: it reads the address again`),
    });
    expect(await readOwnServer(w.deps.paths)).toBeUndefined();
  });

  it("stops when SSH never answers from here, within the bound, and records no login", async () => {
    let now = 0;
    const silent = new ScriptedRunner(() => ({ exitCode: 1, stdout: "", stderr: "" }));
    const w = await world({ runner: silent });
    const error = await handOff(w, createdOutputs(), {
      services: {
        sleep: async (ms: number) => {
          now += ms;
        },
        now: () => now,
        own: { host: w.host, homeDir: w.home },
      },
    }).catch((e) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("it is not reachable from here"),
      hint: expect.stringMatching(
        /^Run OpsCrew on a computer in the new .* network, or on a runner there/,
      ),
    });
    expect(now).toBe(5 * 60_000);
    expect(await readOwnServer(w.deps.paths)).toBeUndefined();
  });

  describe("at home", () => {
    const atHome = (proxied: boolean, ipv4: boolean) => {
      const plan = createdOwnPlan({ proxied });
      return homePlan(plan, { ipv4, planFile: "opscrew/plan.yaml", flags: "" });
    };
    const homeRecord = (serve: "proxy" | "dns-only") => ({
      address: `${LAN_IPV4}/24`,
      gateway: "192.168.1.1",
      reachable: undefined,
      serve,
      home: {},
    });

    it("reads the network on the new server, records SSH's sources and says the router's forwards", async () => {
      const w = await world({ plan: atHome(false, true), record: homeRecord("dns-only") });
      w.host.homeNetwork = homeNetworkFacts();
      const handed = await handOff(w, createdOutputs(LAN_IPV4));
      const own = await readOwnServer(w.deps.paths);
      expect(own?.home?.sshFrom).toEqual(["192.168.1.0/24", "fe80::/10"]);
      expect(own?.home?.network?.lan?.address).toBe(LAN_IPV4);
      expect(handed.session.connection.home?.sshFrom).toEqual(own?.home?.sshFrom);
      expect(w.host.detections).toBe(1);
      expect(w.deps.reporter.text()).toMatch(/forward/i);
    });

    it("stops when the network serves the site over another family than the plan: design again", async () => {
      const w = await world({ plan: atHome(true, true), record: homeRecord("proxy") });
      w.host.homeNetwork = homeNetworkFacts({ ipv4: { route: false } });
      await expect(handOff(w, createdOutputs(LAN_IPV4))).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(
          /serves the site over IPv6 .* OpsCrew didn't set it up yet\.$/,
        ),
        hint: expect.stringContaining("Run `opscrew design` again"),
      });
    });
  });
});

describe("every engine run of a created own server starts with the creator's check", () => {
  it("refuses the insecure flag in provision, destroy and drift, before the engine", async () => {
    const plan = createdOwnPlan();
    const deps = await createTestPhaseDeps({ env: settings("1") });
    const engine = vi.fn(async () => new FakeEngine());
    for (const run of [
      () => provisionEngine(deps, plan, { services: { engine } }),
      () => setupEngine(deps, plan, { services: { engine } }),
      () => driftEngine(deps, plan, { services: { engine } }, undefined),
    ]) {
      await expect(run()).rejects.toMatchObject({
        code: "CREDENTIALS_INVALID",
        message: expect.stringContaining("INSECURE"),
      });
    }
    expect(engine).not.toHaveBeenCalled();
  });
});

describe.skipIf(!findExecutable("git"))("runProvision for a created own server", () => {
  const SERVER_CREATE = {
    address: "module.server.vm.this",
    type: "vm",
    name: "this",
    provider: "registry.opentofu.org/fake/fake",
    action: "create" as const,
  };

  /**
   * A project from the interview's record, with every outside service faked; `servers` are the
   * creator's servers tagged for the app, and the clock moves only with the waits.
   */
  async function provisionWorld(o: Pick<WorldOptions, "plan" | "record"> = {}) {
    const events: string[] = [];
    const w = await world({
      ...o,
      answer: (request) => {
        events.push(request.kind);
        return true;
      },
    });
    const engine = new OwnEngine([...PUBLIC_CHANGES, SERVER_CREATE], {
      ...publicOutputs(),
      ...createdOutputs(o.record?.home === undefined ? OWN_IPV4 : LAN_IPV4),
    });
    const verify = vi.fn(async () => {
      events.push("check");
      return { ok: true, message: TRUST };
    });
    const servers: AppServer[] = [];
    const findAppServers = vi.fn(async () => {
      events.push("find servers");
      return servers;
    });
    let now = 0;
    const services: ProvisionServices = {
      engine: async () => engine,
      github: new FakeGitHub(),
      cloudflare: ownCloudflare(),
      tcpConnect: async () => true,
      sleep: async (ms: number) => {
        now += ms;
      },
      now: () => now,
      own: { host: w.host, homeDir: w.home },
      sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
      provider: {
        configured: true,
        verify,
        servers: { findAppServers } as unknown as ServerSnapshotApi,
      },
      firewalls: { [CREATED.provider]: new FakeFirewalls((entry) => events.push(entry)) },
    };
    return { ...w, events, engine, services, findAppServers, servers };
  }

  /** The VM the first run's apply created, as the creator lists it. */
  const CREATED_VM: AppServer = { id: "101", name: "shop", status: "running" };
  /** A server the user owned before the interview described a new one. */
  const OLD_SERVER = "198.51.100.40";

  const waits = (text: string) => text.split("Waiting for SSH on the new").length - 1;

  it("creates the server after approval 1 and sets it up after approval 2, from the interview's answers", async () => {
    const p = await provisionWorld();
    const result = await runProvision(p.deps, {
      services: p.services,
      hostKey: ED25519_FINGERPRINT,
    });
    const at = (event: string) => p.events.indexOf(event);
    expect(at("check")).toBeGreaterThanOrEqual(0);
    expect(at("check")).toBeLessThan(at("find servers"));
    expect(at("find servers")).toBeLessThan(at("iac-apply"));
    expect(at("iac-apply")).toBeLessThan(at("sync shop-firewall"));
    expect(at("sync shop-firewall")).toBeLessThan(at("host-apply"));
    expect(p.events.filter((e) => e === "iac-apply" || e === "host-apply")).toEqual([
      "iac-apply",
      "host-apply",
    ]);
    expect(p.engine.plans[0]?.env).toMatchObject({
      TF_VAR_created_address: `${OWN_IPV4}/24`,
      TF_VAR_admin_ssh_public_key: ADMIN_KEY,
      TF_VAR_server_ipv4: OWN_IPV4,
    });
    expect(await readOwnServer(p.deps.paths)).toMatchObject({
      host: OWN_IPV4,
      user: MODULE_USER,
      hostKey: ED25519_FINGERPRINT,
    });
    expect(result.hostPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(p.host.applies).toHaveLength(1);
    expect(waits(p.deps.reporter.text())).toBe(1);
    // The closing summary names the certificate trust and the CA's fingerprint the check found.
    const summary = `Checked ${creator.displayName} before the engine ran: ${TRUST}`;
    const text = p.deps.reporter.text();
    expect(text).toContain(summary);
    expect(text.lastIndexOf(summary)).toBeGreaterThan(text.lastIndexOf("Waiting for SSH"));
  });

  it("says with --plan-only that the new server's host plan follows, which has an approval of its own", async () => {
    const p = await provisionWorld();
    const planned = await runProvision(p.deps, { services: p.services, planOnly: true });
    expect(p.engine.applies).toEqual([]);
    expect(followingPlans(planned)).toEqual([
      { plan: "the host plan for the new server", certain: true },
    ]);
  });

  it("stops before any key is made when the creator has the app's server and no state is here (#663)", async () => {
    const p = await provisionWorld();
    p.servers.push(CREATED_VM);
    await expect(
      runProvision(p.deps, { services: p.services, hostKey: ED25519_FINGERPRINT }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("shop (id 101)"),
      hint: expect.stringContaining("opscrew secrets restore"),
    });
    expect(p.events).toEqual(["check", "find servers"]);
    expect(p.engine.plans).toEqual([]);
    // Nothing here that `opscrew secrets restore` would find to differ from the copy.
    expect(existsSync(p.deps.paths.files.deployKey)).toBe(false);
    expect(existsSync(p.deps.paths.files.statePassphrase)).toBe(false);
  });

  it("takes the own-server path on a later run: no hand-off, no look for unknown servers", async () => {
    const p = await provisionWorld();
    await runProvision(p.deps, { services: p.services, hostKey: ED25519_FINGERPRINT });
    const inspections = p.host.inspections;
    p.engine.changes = [];
    await p.git(p.root, "checkout", "-q", "main");
    await p.git(p.root, "merge", "-q", "opscrew/deploy-setup");
    await runProvision(p.deps, { services: p.services, hostKey: ED25519_FINGERPRINT });
    expect(waits(p.deps.reporter.text())).toBe(1);
    // The first run's two looks: before any key is made (#663) and before its plan.
    expect(p.findAppServers).toHaveBeenCalledTimes(2);
    // Connected and inspected before anything was planned, as on any server the user owns.
    expect(p.host.inspections).toBeGreaterThan(inspections);
  });

  it("after the VM's DHCP lease changed, sets it up at its new address with the key pinned before", async () => {
    const p = await provisionWorld({
      plan: createdOwnPlan({ access: "tunnel" }),
      record: { address: "dhcp", gateway: undefined, reachable: false, serve: "tunnel" },
    });
    // DHCP serves through the tunnel: the apply creates it too.
    p.engine.changes = [...TUNNEL_CHANGES, SERVER_CREATE];
    p.engine.nextOutputs = {
      ...tunnelOutputs({
        token: `eyJ${fakeSecret("cloudflare-token", "tunnel")}`,
        clientId: `${fakeSecret("generic-password", "client-id")}.access`,
        clientSecret: fakeSecret("generic-password", "client-secret"),
      }),
      ...createdOutputs(),
    };
    let lease: string | undefined;
    const serverAddress = vi.fn(async (_id: string) => lease);
    p.services.provider = {
      configured: true,
      verify: async () => ({ ok: true, message: TRUST }),
      servers: { findAppServers: p.findAppServers, serverAddress } as unknown as ServerSnapshotApi,
    };
    await runProvision(p.deps, { services: p.services, hostKey: ED25519_FINGERPRINT });
    expect(await readOwnServer(p.deps.paths)).toMatchObject({ host: OWN_IPV4 });
    p.engine.changes = [];
    await p.git(p.root, "checkout", "-q", "main");
    await p.git(p.root, "merge", "-q", "opscrew/deploy-setup");

    // The guest agent reports a new lease; no key is named, so the one pinned before must hold.
    lease = "203.0.113.88";
    const runner = p.deps.runner as ScriptedRunner;
    const before = runner.calls.length;
    await runProvision(p.deps, { services: p.services });
    expect(serverAddress).toHaveBeenCalledWith("101");
    expect(await readOwnServer(p.deps.paths)).toMatchObject({
      host: lease,
      hostKey: ED25519_FINGERPRINT,
    });
    const scanned = runner.calls
      .slice(before)
      .filter((call) => call.command === "ssh-keyscan")
      .map((call) => call.args[call.args.length - 1]);
    expect(scanned).toContain(lease);
    expect(scanned).not.toContain(OWN_IPV4);
    expect(p.engine.applies).toHaveLength(1);
  });

  it("sets up the new VM, never the server an earlier interview recorded", async () => {
    const p = await provisionWorld();
    await recordOwnServer(p.deps.paths, {
      host: OLD_SERVER,
      port: 22,
      user: "old-admin",
      agent: true,
      reachable: true,
      hostKey: ED25519_FINGERPRINT,
    });
    const result = await runProvision(p.deps, {
      services: p.services,
      hostKey: ED25519_FINGERPRINT,
    });
    expect(p.events.filter((e) => e === "iac-apply" || e === "host-apply")).toEqual([
      "iac-apply",
      "host-apply",
    ]);
    expect(p.findAppServers).toHaveBeenCalledTimes(2);
    expect(waits(p.deps.reporter.text())).toBe(1);
    expect(await readOwnServer(p.deps.paths)).toMatchObject({ host: OWN_IPV4, user: MODULE_USER });
    expect(result.hostPlanHash).toMatch(/^[0-9a-f]{64}$/);
    // Nothing reached for the old server.
    const runner = p.deps.runner as ScriptedRunner;
    expect(JSON.stringify(runner.calls)).not.toContain(OLD_SERVER);
  });

  it("goes on after a stop between approval 1's apply and approval 2, creating nothing again", async () => {
    const p = await provisionWorld();
    const reachable = p.deps.runner;
    // The first run: the VM is created, but SSH never answers this computer.
    p.deps.runner = new ScriptedRunner((command, args, options) =>
      command === "ssh-keyscan"
        ? { exitCode: 1, stdout: "", stderr: "" }
        : reachable.run(command, args, options),
    );
    await expect(
      runProvision(p.deps, { services: p.services, hostKey: ED25519_FINGERPRINT }),
    ).rejects.toMatchObject({ message: expect.stringContaining("it is not reachable from here") });
    expect(await readOwnServer(p.deps.paths)).toBeUndefined();
    expect(p.engine.applies).toHaveLength(1);

    // The run again: the creator lists the VM, which the state knows, and nothing is created.
    p.servers.push(CREATED_VM);
    p.engine.changes = [];
    p.deps.runner = reachable;
    const result = await runProvision(p.deps, {
      services: p.services,
      hostKey: ED25519_FINGERPRINT,
    });
    // Twice in the first run, once in this one, whose state is here.
    expect(p.findAppServers).toHaveBeenCalledTimes(3);
    expect(p.engine.applies).toHaveLength(1);
    expect(p.events.filter((e) => e === "iac-apply" || e === "host-apply")).toEqual([
      "iac-apply",
      "host-apply",
    ]);
    expect(await readOwnServer(p.deps.paths)).toMatchObject({
      host: OWN_IPV4,
      hostKey: ED25519_FINGERPRINT,
    });
    expect(result.hostPlanHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("at home, goes on from the hand-off after a stop at the host key and reaches approval 2", async () => {
    // The domain's records are the user's to add at their DNS provider: no address updater.
    const elsewhere = createdOwnPlan();
    const plan = homePlan(
      { ...elsewhere, dns: { ...elsewhere.dns, provider: "none" } },
      {
        ipv4: true,
        planFile: "opscrew/plan.yaml",
        flags: "",
      },
    );
    const p = await provisionWorld({
      plan,
      record: {
        address: `${LAN_IPV4}/24`,
        gateway: "192.168.1.1",
        reachable: undefined,
        serve: "dns-only",
        home: {},
      },
    });
    p.host.facts = HostFactsSchema.parse({
      ...freshFacts({
        addresses: [{ interface: "eth0", family: "ipv4", address: LAN_IPV4, public: false }],
      }),
      sshClient: { address: "192.168.1.10", port: 50022 },
      sshFirewall: { nft: true, table: null, files: { rules: null, unit: null }, enabled: false },
    });
    p.host.homeNetwork = homeNetworkFacts();
    p.services.runnerGitHub = new FakeRunnerGitHub();
    // The first run, with nobody to confirm the new VM's host key.
    await expect(runProvision(p.deps, { services: p.services })).rejects.toMatchObject({
      message: expect.stringContaining("host key"),
    });
    expect(await readOwnServer(p.deps.paths)).toMatchObject({ host: LAN_IPV4 });
    expect((await readOwnServer(p.deps.paths))?.home?.sshFrom).toBeUndefined();

    // The run again, naming the key: the hand-off reads the network and approval 2 follows.
    p.engine.changes = [];
    const result = await runProvision(p.deps, {
      services: p.services,
      hostKey: ED25519_FINGERPRINT,
    });
    expect(p.events.filter((e) => e === "iac-apply" || e === "host-apply")).toEqual([
      "iac-apply",
      "host-apply",
    ]);
    expect(p.engine.applies).toHaveLength(1);
    const own = await readOwnServer(p.deps.paths);
    expect(own?.hostKey).toBe(ED25519_FINGERPRINT);
    expect(own?.home?.sshFrom).toEqual(["192.168.1.0/24", "fe80::/10"]);
    expect(result.hostPlanHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("whether provision hands a created server off", () => {
  const outputs = createdOutputs();
  const own = { host: OWN_IPV4 };
  const home = homePlan(createdOwnPlan(), { ipv4: true, planFile: "opscrew/plan.yaml", flags: "" });

  it("does until the state holds the server and the login recorded is its own", () => {
    const plan = createdOwnPlan();
    expect(createdHandOffPending(plan, undefined, undefined)).toBe(true);
    expect(createdHandOffPending(plan, publicOutputs(), own)).toBe(true);
    expect(createdHandOffPending(plan, outputs, undefined)).toBe(true);
    expect(createdHandOffPending(plan, outputs, { host: "198.51.100.40" })).toBe(true);
    expect(createdHandOffPending(plan, { ...outputs, created_ipv4: undefined }, own)).toBe(true);
    expect(createdHandOffPending(plan, outputs, own)).toBe(false);
    expect(createdHandOffPending(ownPlan(), undefined, undefined)).toBe(false);
  });

  it("does again once the creator reports a new DHCP lease for the state's server", async () => {
    const w = await world({ record: { address: "dhcp", gateway: undefined } });
    const servers = { serverAddress: vi.fn(async (_id: string) => "192.168.1.88") };
    const current = await withCurrentAddress(w.deps, { plan: w.plan, outputs, servers });
    expect(current).toMatchObject({ created_ipv4: "192.168.1.88", server_id: "101" });
    expect(createdHandOffPending(w.plan, current, own)).toBe(true);
    expect(servers.serverAddress).toHaveBeenCalledWith("101");

    // Not asked without a server in the state, nor for a creator that can't read addresses.
    const { server_id: _none, ...unheld } = outputs;
    expect(await withCurrentAddress(w.deps, { plan: w.plan, outputs: unheld, servers })).toBe(
      unheld,
    );
    expect(servers.serverAddress).toHaveBeenCalledTimes(1);
    expect(await withCurrentAddress(w.deps, { plan: w.plan, outputs, servers: {} })).toBe(outputs);
    // A creator that can't read addresses was never asked, so nothing is said about it.
    expect(w.deps.reporter.text()).not.toContain("guest agent");
  });

  it("never asks for the address of a server with a static one", async () => {
    const w = await world();
    const servers = { serverAddress: vi.fn(async (_id: string) => "192.168.1.88") };
    expect(await withCurrentAddress(w.deps, { plan: w.plan, outputs, servers })).toBe(outputs);
    expect(servers.serverAddress).not.toHaveBeenCalled();
  });

  it("does at home until SSH's sources are recorded", () => {
    const lan = createdOutputs(LAN_IPV4);
    expect(createdHandOffPending(home, lan, { host: LAN_IPV4, home: {} })).toBe(true);
    expect(
      createdHandOffPending(home, lan, { host: LAN_IPV4, home: { sshFrom: ["192.168.1.0/24"] } }),
    ).toBe(false);
  });
});

describe("ordered host-plan server variables and two-plan image resolution (ovhcloudvps, T8005, Findings 3 & 7)", () => {
  it("sets TF_VAR_admin_ssh_public_key and empty TF_VAR_created_image_id on plan 1 without calling the provider API, resolves image_id once after plan 1 into server.json, and reuses it on plan 2 and later runs", async () => {
    const { root } = await createProject();
    const keyPath = join(root, "admin-key");
    const pubKey = `ssh-ed25519 ${hostKeyBlob("ssh-ed25519", "ovh-admin")}`;
    await writeFile(keyPath, "placeholder-key\n");
    await writeFile(`${keyPath}.pub`, `${pubKey}\n`);
    const deps = await createTestPhaseDeps({ root });
    await recordCreatedServer(deps.paths, {
      provider: "ovhcloudvps",
      keyPath,
      agent: false,
      reachable: true,
      serve: "proxy",
    });
    const created = {
      provider: "ovhcloudvps" as const,
      location: "DE",
      serverType: "vps-2027-model1",
    };

    // Plan 1 (order): TF_VAR_created_image_id is empty and zero provider calls run.
    const env1: Record<string, string | undefined> = {};
    await setCreatedVariables(deps, created, env1);
    expect(env1[ORDERED_VARIABLES.adminKey]).toBe(pubKey);
    expect(env1[ORDERED_VARIABLES.imageId]).toBe("");
    expect(env1.TF_VAR_created_address).toBeUndefined();
    expect(env1.TF_VAR_created_gateway).toBeUndefined();

    // After Plan 1 applies: resolveOrderedServerImage queries /vps/{serviceName}/images/available once and caches in server.json.
    const resolveServerImageId = vi.fn(async () => "img-ubuntu-2404-uuid");
    const plan = {
      target: {
        provider: "own" as const,
        mode: "vps-compose" as const,
        arch: "amd64" as const,
        access: "public" as const,
        edge: "caddy" as const,
        created,
      },
    };
    const resolved = await resolveOrderedServerImage(deps, {
      plan,
      outputs: { server_id: "vps-0001.vps.ovh.net" },
      connector: { resolveServerImageId },
    });
    expect(resolved).toBe("img-ubuntu-2404-uuid");
    expect(resolveServerImageId).toHaveBeenCalledTimes(1);
    expect(resolveServerImageId).toHaveBeenCalledWith("vps-0001.vps.ovh.net", "Ubuntu 24.04");
    expect((await readCreatedServer(deps.paths))?.imageId).toBe("img-ubuntu-2404-uuid");

    // Re-calling resolveOrderedServerImage reuses server.json without calling the API again.
    expect(
      await resolveOrderedServerImage(deps, {
        plan,
        outputs: { server_id: "vps-0001.vps.ovh.net" },
        connector: { resolveServerImageId },
      }),
    ).toBe("img-ubuntu-2404-uuid");
    expect(resolveServerImageId).toHaveBeenCalledTimes(1);

    // Plan 2 (rebuild) and later runs (drift, destroy) read the cached imageId from server.json.
    const env2: Record<string, string | undefined> = {};
    await setCreatedVariables(deps, created, env2, { serverId: "vps-0001.vps.ovh.net" });
    expect(env2[ORDERED_VARIABLES.imageId]).toBe("img-ubuntu-2404-uuid");

    // Replacement VPS (different server_id) does NOT reuse the old VPS's cached imageId (L2).
    const envReplaced: Record<string, string | undefined> = {};
    await setCreatedVariables(deps, created, envReplaced, { serverId: "vps-0002.vps.ovh.net" });
    expect(envReplaced[ORDERED_VARIABLES.imageId]).toBe("");
    const resolved2 = await resolveOrderedServerImage(deps, {
      plan,
      outputs: { server_id: "vps-0002.vps.ovh.net" },
      connector: { resolveServerImageId },
    });
    expect(resolved2).toBe("img-ubuntu-2404-uuid");
    expect(resolveServerImageId).toHaveBeenCalledTimes(2);
    expect((await readCreatedServer(deps.paths))?.imageServerId).toBe("vps-0002.vps.ovh.net");

    // After Plan 2 records the admin key fingerprint, a different admin key is refused before any
    // plan runs so Terraform never silently wipes/rebuilds the VPS (B2).
    await recordOrderedAdminKey(deps, "vps-0002.vps.ovh.net", pubKey);
    const otherKey = `ssh-ed25519 ${hostKeyBlob("ssh-ed25519", "different-ovh-admin")}`;
    await expect(
      setCreatedVariables(
        { ...deps, env: { ...deps.env, OPSCREW_ADMIN_SSH_PUBLIC_KEY: otherKey } },
        created,
        {},
        { serverId: "vps-0002.vps.ovh.net" },
      ),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("rebuilds and wipes"),
    });

    // Destroy skips the key-change guard (and even tolerates a missing key file) since a destroy
    // plan never rebuilds the VPS in place (Round 2 Low-1).
    const destroyEnv: Record<string, string | undefined> = {};
    await setCreatedVariables(
      { ...deps, env: { ...deps.env, OPSCREW_ADMIN_SSH_PUBLIC_KEY: otherKey } },
      created,
      destroyEnv,
      { serverId: "vps-0002.vps.ovh.net", destroying: true },
    );
    expect(destroyEnv[ORDERED_VARIABLES.adminKey]).toBe(otherKey);
    expect(destroyEnv[ORDERED_VARIABLES.imageId]).toBe("img-ubuntu-2404-uuid");

    await recordCreatedServer(deps.paths, {
      provider: "ovhcloudvps",
      keyPath: join(root, "deleted-key"),
      agent: false,
      reachable: true,
      serve: "proxy",
      imageId: "img-ubuntu-2404-uuid",
      imageServerId: "vps-0002.vps.ovh.net",
      adminKeyFingerprint: "a".repeat(64),
    });
    const missingKeyDestroyEnv: Record<string, string | undefined> = {};
    await setCreatedVariables(deps, created, missingKeyDestroyEnv, {
      serverId: "vps-0002.vps.ovh.net",
      destroying: true,
    });
    expect(missingKeyDestroyEnv[ORDERED_VARIABLES.adminKey]).toBe("");
  });

  it("runs Plan 1 -> resolveServerImageId -> hash-approved Plan 2 in runProvision, recovers if resolver fails after Plan 1, and skips Plan 2 once cached (B1, B2, L4)", async () => {
    const ovhPlan = createdPlan(ownPlan({ proxied: false }), {
      provider: "ovhcloudvps",
      location: "DE",
      serverType: "vps-2027-model1",
    });
    const events: string[] = [];
    const w = await world({
      plan: ovhPlan,
      record: {
        provider: "ovhcloudvps",
        address: undefined,
        gateway: undefined,
        reachable: true,
        serve: "dns-only",
      },
      answer: (request) => {
        events.push(request.kind);
        return true;
      },
    });
    const VPS_CHANGE = {
      address: "module.server.ovh_vps.this",
      type: "ovh_vps",
      name: "this",
      provider: "registry.opentofu.org/ovh/ovh",
      action: "create" as const,
    };
    const engine = new OwnEngine([...PUBLIC_CHANGES, VPS_CHANGE], {
      ...publicOutputs(),
      server_id: "vps-00000001.vps.ovh.net",
      created_ipv4: OWN_IPV4,
      created_admin_user: "ubuntu",
    });
    let attempts = 0;
    const resolveServerImageId = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("OVHcloud API returned HTTP 429");
      return "img-ubuntu-2404-uuid";
    });
    const servers: AppServer[] = [];
    const services: ProvisionServices = {
      engine: async () => engine,
      github: new FakeGitHub(),
      cloudflare: ownCloudflare(),
      tcpConnect: async () => true,
      sleep: async () => undefined,
      now: () => 0,
      own: { host: w.host, homeDir: w.home },
      sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
      provider: {
        configured: true,
        verify: async () => ({ ok: true, message: "OVHcloud VPS ready." }),
        servers: { findAppServers: async () => servers } as unknown as ServerSnapshotApi,
        resolveServerImageId,
      },
    };

    // Shown alone first: the plan that installs the ordered server and its host plan follow.
    const shown = await runProvision(w.deps, { services, planOnly: true });
    expect(followingPlans(shown)).toEqual([
      {
        plan: "the infrastructure plan that installs the new server with your SSH key",
        certain: true,
      },
      { plan: "the host plan for the new server", certain: true },
    ]);
    engine.plans.length = 0;
    events.length = 0;

    // Run 1: Plan 1 applies with empty image_id, then resolveServerImageId throws HTTP 429 (B1).
    await expect(runProvision(w.deps, { services, hostKey: ED25519_FINGERPRINT })).rejects.toThrow(
      /HTTP 429/,
    );
    expect(engine.applies).toHaveLength(1);
    expect(engine.plans[0]?.env?.[ORDERED_VARIABLES.imageId]).toBe("");
    expect((await readCreatedServer(w.deps.paths))?.imageId).toBeUndefined();

    // Run 2 (B1 recovery): VPS now exists in state; provision resolves image_id BEFORE the main
    // plan, runs the rebuild plan with image_id set, records adminKeyFingerprint, and hands off.
    servers.push({ id: "vps-00000001.vps.ovh.net", name: "shop", status: "running" });
    engine.changes = [{ ...VPS_CHANGE, action: "update" as const }];
    engine.nextOutputs = {
      ...publicOutputs(),
      server_id: "vps-00000001.vps.ovh.net",
      created_ipv4: "198.51.100.99",
      created_admin_user: "ubuntu",
    };
    const recovered = await runProvision(w.deps, { services, hostKey: ED25519_FINGERPRINT });
    expect(resolveServerImageId).toHaveBeenCalledTimes(2);
    expect(engine.plans[1]?.env?.[ORDERED_VARIABLES.imageId]).toBe("img-ubuntu-2404-uuid");
    expect(engine.applies).toHaveLength(2);
    expect(recovered.hostPlanHash).toMatch(/^[0-9a-f]{64}$/);
    const saved = await readCreatedServer(w.deps.paths);
    expect(saved?.imageId).toBe("img-ubuntu-2404-uuid");
    expect(saved?.imageServerId).toBe("vps-00000001.vps.ovh.net");
    expect(saved?.adminKeyFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(await readOwnServer(w.deps.paths)).toMatchObject({ host: "198.51.100.99" });

    // Fresh two-plan happy path (no prior failure): both Plan 1 and Plan 2 apply under separate
    // hash-bound approvals, both recorded in plan.yaml, and handoff reads Plan 2's outputs (L4).
    const w2 = await world({
      plan: ovhPlan,
      record: {
        provider: "ovhcloudvps",
        address: undefined,
        gateway: undefined,
        reachable: true,
        serve: "dns-only",
      },
    });
    const engine2 = new OwnEngine([...PUBLIC_CHANGES, VPS_CHANGE], {
      ...publicOutputs(),
      server_id: "vps-00000002.vps.ovh.net",
      created_ipv4: OWN_IPV4,
      created_admin_user: "ubuntu",
    });
    const resolve2 = vi.fn(async () => "img-ubuntu-2404-fresh");
    const result2 = await runProvision(w2.deps, {
      hostKey: ED25519_FINGERPRINT,
      services: {
        ...services,
        engine: async () => engine2,
        github: new FakeGitHub(),
        sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
        own: { host: w2.host, homeDir: w2.home },
        provider: {
          configured: true,
          verify: async () => ({ ok: true, message: "OVHcloud VPS ready." }),
          servers: { findAppServers: async () => [] } as unknown as ServerSnapshotApi,
          resolveServerImageId: resolve2,
        },
      },
    });
    expect(resolve2).toHaveBeenCalledTimes(1);
    expect(engine2.plans).toHaveLength(2);
    expect(engine2.plans[0]?.env?.[ORDERED_VARIABLES.imageId]).toBe("");
    expect(engine2.plans[1]?.env?.[ORDERED_VARIABLES.imageId]).toBe("img-ubuntu-2404-fresh");
    expect(engine2.applies).toHaveLength(2);
    const persistedPlan2 = await readArtifact("plan", w2.deps.paths.files.plan);
    expect(
      persistedPlan2.approvals.filter((a) => a.kind === "iac-apply").length,
    ).toBeGreaterThanOrEqual(2);
    expect(result2.hostPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await readCreatedServer(w2.deps.paths))?.adminKeyFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it("fails closed when the connector exposes no resolveServerImageId hook (Finding 7)", async () => {
    const { root } = await createProject();
    const deps = await createTestPhaseDeps({ root });
    await recordCreatedServer(deps.paths, {
      provider: "ovhcloudvps",
      agent: true,
      reachable: true,
      serve: "proxy",
    });
    await expect(
      resolveOrderedServerImage(deps, {
        plan: {
          target: {
            provider: "own",
            mode: "vps-compose",
            arch: "amd64",
            access: "public",
            edge: "caddy",
            created: { provider: "ovhcloudvps", location: "DE", serverType: "vps-2027-model1" },
          },
        },
        outputs: { server_id: "vps-0001.vps.ovh.net" },
        connector: {},
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("does not expose an image resolver"),
    });
  });
});
