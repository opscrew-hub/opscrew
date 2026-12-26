import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import type {
  AdoptableServer,
  AdoptServerRequest,
  ApprovalRequest,
  AppServer,
  PlanSummary,
  ServerAdoptionApi,
  ServerSnapshotApi,
} from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import type { CloudProvider, DeployPlan } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it, vi } from "vitest";
import { createdPlan } from "../design/created";
import {
  type AdoptedServerInput,
  readAdoptedServer,
  readOwnServer,
  recordAdoptedServer,
} from "../shared/server-record";
import {
  createProject,
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  FakeFirewalls,
  FakeGitHub,
  FakeHostServer,
  fakeSharedCloudflare,
  fakeWantedFirewall,
  freshFacts,
  OWN_IPV4,
  OwnEngine,
  ownCloudflare,
  ownPlan,
  ownRunner,
  PUBLIC_CHANGES,
  placeholderKey,
  publicOutputs,
  ScriptedApprovalHandler,
  ScriptedRunner,
} from "../testing";
import { adoptApproved, adoptionNotes, requireAdoptableServer } from "./adopted";
import { followingPlans } from "./more-plans";
import { runProvision } from "./run";
import type { ProvisionServices } from "./types";

/** The first provider whose servers the user orders and OpsCrew adopts (ADR 0029, D14). */
const adopter = (() => {
  const found = CLOUD_PROVIDERS.find(({ terraform }) => terraform.connectorServerAdoption);
  if (found === undefined) throw new Error("no provider adopts servers");
  return found;
})();
const ADOPTER = adopter.id as CloudProvider;
/** The server's id in the provider's panel, as the interview recorded it. */
const ID = adopter.samples.server.id;
const COMMAND = "opscrew provision --env staging";
const ADDRESS = `module.server.${adopter.terraform.serverResourceType}`;
const IPV6 = "2001:db8::20";

const adoptedPlan = (): DeployPlan =>
  createdPlan(ownPlan({ proxied: false }), {
    provider: ADOPTER,
    serverType: adopter.samples.serverType,
    location: adopter.samples.location,
  });

/** The server as the provider lists it: there, enabled, with its addresses, tagged for no app. */
const LISTED: AdoptableServer = {
  id: ID,
  name: "v2202612345678901",
  status: "online",
  disabled: false,
  ipv4: OWN_IPV4,
  ipv6: IPV6,
};

/** The record's input in the plan: the adopted server's provider, id and address. */
const INPUT = { provider: ADOPTER, server_id: ID, ipv4_address: OWN_IPV4 };

/** The plan's JSON with the record of the adopted server the plan creates, its input `input`. */
function planJson(input: Record<string, unknown> = INPUT, actions = ["create"]) {
  return {
    format_version: "1.2",
    resource_changes: [{ address: ADDRESS, change: { actions, after: { input } } }],
  };
}

/** A saved plan that creates the record (or, with `no-op`, finds it in the state). */
function savedPlan(input: Record<string, unknown> = INPUT, action: "create" | "no-op" = "create") {
  return {
    planHash: "a".repeat(64),
    changes: [
      {
        address: ADDRESS,
        type: "terraform_data",
        name: "server",
        provider: "terraform.io/builtin/terraform",
        action,
      },
    ],
    planJson: planJson(input, [action]),
  };
}

/** The adoption API's fake: its listing, and each adoption and release in `events`. */
function fakeAdoption(events: string[], servers: AdoptableServer[] = [LISTED]) {
  const requests: AdoptServerRequest[] = [];
  const api: ServerAdoptionApi = {
    listAdoptable: async () => {
      events.push("list servers");
      return servers;
    },
    adopt: async (request) => {
      events.push("adopt");
      requests.push(request);
      const listed = servers.find((server) => server.id === request.serverId);
      return {
        serverId: request.serverId,
        reinstalled: false,
        ...(listed?.ipv4 === undefined ? {} : { ipv4: listed.ipv4 }),
        ...(listed?.ipv6 === undefined ? {} : { ipv6: listed.ipv6 }),
      };
    },
    release: async () => {
      events.push("release");
      return { warnings: [] };
    },
  };
  return { api, requests };
}

interface WorldOptions {
  record?: Partial<AdoptedServerInput>;
  answer?: (request: ApprovalRequest) => boolean;
  /** Where each SSH host key scan goes, as `ssh <host>`. */
  events?: string[];
}

/** A project whose plan adopts the server the user ordered, with the interview's answers recorded. */
async function world(o: WorldOptions = {}) {
  const plan = adoptedPlan();
  const project = await createProject(plan);
  const home = await mkdtemp(join(tmpdir(), "opscrew-adopted-home-"));
  const key = await placeholderKey(home);
  const handler = new ScriptedApprovalHandler(o.answer ?? (() => true));
  const env: Record<string, string | undefined> = {
    ...process.env,
    OPSCREW_HOME: join(project.root, ".home-opscrew"),
  };
  for (const name of Object.keys(env)) if (name.startsWith("TF_VAR_")) delete env[name];
  const own = ownRunner();
  const runner = new ScriptedRunner(async (command, args, options) => {
    if (command === "ssh-keyscan") o.events?.push(`ssh ${args[args.length - 1]}`);
    return own.run(command, args, options);
  });
  const deps = await createTestPhaseDeps({
    root: project.root,
    env,
    runner,
    approvalHandler: handler,
    interactive: false,
  });
  await recordAdoptedServer(deps.paths, {
    serverId: ID,
    keyPath: key,
    agent: false,
    serve: "dns-only",
    ...o.record,
  });
  const host = new FakeHostServer(freshFacts());
  return { ...project, plan, deps, handler, home, key, host };
}

describe("requireAdoptableServer: the read before the plan", () => {
  it("lists the account's servers and records the named one's addresses, read only", async () => {
    const w = await world();
    const events: string[] = [];
    const { api } = fakeAdoption(events);
    const server = await requireAdoptableServer(w.deps, {
      plan: w.plan,
      outputs: undefined,
      adoption: api,
      approving: false,
      command: COMMAND,
    });
    expect(server).toEqual(LISTED);
    expect(events).toEqual(["list servers"]);
    expect(await readAdoptedServer(w.deps.paths)).toEqual({
      serverId: ID,
      ipv4: OWN_IPV4,
      ipv6: IPV6,
      keyPath: w.key,
      agent: false,
      serve: "dns-only",
    });
    expect(w.deps.redactor.redact(`at ${OWN_IPV4}`)).toBe("at [REDACTED:server-address]");
  });

  it("refuses an id the account doesn't have, one tagged for another app, or a disabled one", async () => {
    const { ipv4: _ipv4, ...noIpv4 } = LISTED;
    for (const [servers, says] of [
      [[{ ...LISTED, id: "2002" }], `has no ${adopter.serverNoun} with the id ${ID}`],
      [[{ ...LISTED, claimedByApp: "blog" }], "tagged for another OpsCrew app, blog"],
      [[{ ...LISTED, disabled: true }], "as disabled"],
      [[noIpv4], "no public IPv4 address"],
    ] as const) {
      const w = await world();
      const events: string[] = [];
      const { api } = fakeAdoption(events, [...servers]);
      await expect(
        requireAdoptableServer(w.deps, {
          plan: w.plan,
          outputs: undefined,
          adoption: api,
          approving: false,
          command: COMMAND,
        }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(new RegExp(`${says}.*Nothing was changed\\.$`)),
      });
      expect(events).toEqual(["list servers"]);
      // No address was recorded.
      expect((await readAdoptedServer(w.deps.paths))?.ipv4).toBeUndefined();
    }
  });

  it("goes on with the server tagged for this app, and refuses another than the state's", async () => {
    const w = await world();
    const events: string[] = [];
    const { api } = fakeAdoption(events, [{ ...LISTED, claimedByApp: "shop" }]);
    const input = { plan: w.plan, adoption: api, approving: false, command: COMMAND };
    await requireAdoptableServer(w.deps, { ...input, outputs: { server_id: ID } });
    await expect(
      requireAdoptableServer(w.deps, { ...input, outputs: { server_id: "2002" } }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("instead of adopting a second one"),
    });
    expect(events).toEqual(["list servers"]);
  });

  it("with --approve, records nothing and stops when the address changed since the plan", async () => {
    const w = await world({ record: { ipv4: OWN_IPV4, ipv6: IPV6 } });
    const input = { plan: w.plan, outputs: undefined, approving: true, command: COMMAND };
    // The same address: it goes on.
    await requireAdoptableServer(w.deps, { ...input, adoption: fakeAdoption([]).api });
    // Another address: it stops, and the recorded one stays.
    const moved = fakeAdoption([], [{ ...LISTED, ipv4: "203.0.113.99", ipv6: "2001:db8::99" }]);
    await expect(
      requireAdoptableServer(w.deps, { ...input, adoption: moved.api }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        "changed since the plan was saved, so OpsCrew applied nothing; plan again",
      ),
      hint: `Run \`${COMMAND}\` to plan again, then approve the new plan.`,
    });
    expect(await readAdoptedServer(w.deps.paths)).toMatchObject({ ipv4: OWN_IPV4, ipv6: IPV6 });
  });
});

describe("the approval and the adoption after it", () => {
  it("names the server in the approval and says it is never wiped", () => {
    const notes = adoptionNotes(adoptedPlan(), savedPlan(), COMMAND);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`${adopter.displayName} ${adopter.serverNoun} ${ID} you ordered`);
    expect(notes[0]).toContain("It never wipes or reinstalls");
    // Once the state holds the record, or for a plan that adopts nothing: no note.
    expect(adoptionNotes(adoptedPlan(), savedPlan(INPUT, "no-op"), COMMAND)).toEqual([]);
    expect(adoptionNotes(ownPlan(), savedPlan(), COMMAND)).toEqual([]);
  });

  it("adopts by the id the approved plan holds, never reinstalling, audited", async () => {
    const w = await world({ record: { serverId: "2002", ipv4: OWN_IPV4 } });
    const events: string[] = [];
    const { api, requests } = fakeAdoption(events);
    await adoptApproved(w.deps, {
      plan: w.plan,
      // A saved plan's JSON holds the address redacted: the recorded one is compared.
      saved: savedPlan({ ...INPUT, ipv4_address: "[REDACTED:server-address]" }),
      adoption: api,
      deployPublicKey: "ssh-ed25519 AAAAdeploy",
      phase: "provision",
      command: COMMAND,
    });
    // The approved plan's id, not the record's.
    expect(requests).toEqual([
      {
        serverId: ID,
        app: "shop",
        deployKeyName: "opscrew-shop",
        deployPublicKey: "ssh-ed25519 AAAAdeploy",
        reinstall: false,
      },
    ]);
    const actions = w.deps.audit.entries.map((entry) => entry.action);
    expect(actions).toEqual(["adopt server", "adopted server"]);
  });

  it("stops when the adoption fails or the provider reports another address than recorded", async () => {
    const w = await world({ record: { ipv4: "203.0.113.99" } });
    const input = {
      plan: w.plan,
      saved: savedPlan(),
      deployPublicKey: "ssh-ed25519 AAAAdeploy",
      phase: "provision" as const,
      command: COMMAND,
    };
    const failing = {
      adopt: async () => {
        throw new Error("SCP said no");
      },
    };
    await expect(adoptApproved(w.deps, { ...input, adoption: failing })).rejects.toMatchObject({
      code: "PROVIDER_ERROR",
      message: expect.stringContaining("Nothing was applied"),
    });
    const { api } = fakeAdoption([]);
    await expect(adoptApproved(w.deps, { ...input, adoption: api })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("than the approved plan was made with"),
    });
  });

  it("stops, adopting nothing, when the plan creates the record without saying which server", async () => {
    const w = await world({ record: { ipv4: OWN_IPV4 } });
    const adopt = vi.fn();
    for (const input of [{ provider: ADOPTER }, { ...INPUT, server_id: "[REDACTED]" }]) {
      const saved = savedPlan(input);
      await expect(
        adoptApproved(w.deps, {
          plan: w.plan,
          saved,
          adoption: { adopt },
          deployPublicKey: "ssh-ed25519 AAAAdeploy",
          phase: "provision",
          command: COMMAND,
        }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("doesn't say which one"),
        hint: `Run \`${COMMAND}\` to plan again, then approve the new plan.`,
      });
      expect(() => adoptionNotes(w.plan, saved, COMMAND)).toThrow(/doesn't say which one/);
    }
    expect(adopt).not.toHaveBeenCalled();
  });

  it("adopts nothing for a plan whose server OpsCrew creates", async () => {
    const creator = CLOUD_PROVIDERS.find(
      ({ id, terraform }) => setsUpByHostPlan(id) && !terraform.connectorServerAdoption,
    );
    if (creator === undefined) return;
    const plan = createdPlan(ownPlan({ proxied: false }), {
      provider: creator.id as CloudProvider,
      serverType: creator.samples.serverType,
    });
    const adopt = vi.fn();
    const deps = await createTestPhaseDeps();
    await adoptApproved(deps, {
      plan,
      saved: savedPlan(),
      adoption: { adopt },
      deployPublicKey: "ssh-ed25519 AAAAdeploy",
      phase: "provision",
      command: COMMAND,
    });
    expect(adopt).not.toHaveBeenCalled();
    expect(adoptionNotes(plan, savedPlan(), COMMAND)).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))("runProvision for a server the user ordered", () => {
  const SERVER_CREATE = {
    address: ADDRESS,
    type: "terraform_data",
    name: "server",
    provider: "terraform.io/builtin/terraform",
    action: "create" as const,
  };

  /** An engine whose plans hold the record of the adopted server, and whose applies are events. */
  class AdoptingEngine extends OwnEngine {
    constructor(private readonly events: string[]) {
      super([...PUBLIC_CHANGES, SERVER_CREATE], {
        ...publicOutputs(),
        created_ipv4: OWN_IPV4,
        server_id: ID,
        created_admin_user: "root",
        wanted_firewalls: { server: fakeWantedFirewall(ADOPTER, ID) },
      });
    }

    override async plan(...args: Parameters<OwnEngine["plan"]>): Promise<PlanSummary> {
      const summary = await super.plan(...args);
      const adopts = summary.changes.some((change) => change.address === ADDRESS);
      return adopts ? { ...summary, planJson: planJson() } : summary;
    }

    override async apply(...args: Parameters<OwnEngine["apply"]>) {
      this.events.push("engine apply");
      return super.apply(...args);
    }
  }

  async function provisionWorld(servers: AdoptableServer[] = [LISTED]) {
    const events: string[] = [];
    const requests: ApprovalRequest[] = [];
    const w = await world({
      answer: (request) => {
        events.push(`approve ${request.kind}`);
        requests.push(request);
        return true;
      },
      events,
    });
    const engine = new AdoptingEngine(events);
    const adoption = fakeAdoption(events, servers);
    const tagged: AppServer[] = [];
    const github = new FakeGitHub();
    const services: ProvisionServices = {
      engine: async () => engine,
      github,
      cloudflare: ownCloudflare(),
      tcpConnect: async () => true,
      sleep: async () => undefined,
      own: { host: w.host, homeDir: w.home },
      sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
      provider: {
        configured: true,
        verify: async () => ({ ok: true, message: "Ready." }),
        // Only the look for servers of the app's: anything else (a new server's wait) fails.
        servers: { findAppServers: async () => tagged } as unknown as ServerSnapshotApi,
        adoption: adoption.api,
      },
      firewalls: { [ADOPTER]: new FakeFirewalls((entry) => events.push(entry)) },
    };
    return { ...w, events, requests, engine, services, adoption, github };
  }

  it("lists, then adopts after approval 1, applies the firewall and sets it up as root after approval 2", async () => {
    const p = await provisionWorld();
    const result = await runProvision(p.deps, {
      services: p.services,
      hostKey: ED25519_FINGERPRINT,
    });
    const at = (event: string) => p.events.indexOf(event);
    expect(at("list servers")).toBeGreaterThanOrEqual(0);
    expect(at("list servers")).toBeLessThan(at("approve iac-apply"));
    expect(at("approve iac-apply")).toBeLessThan(at("adopt"));
    expect(at("adopt")).toBeLessThan(at("engine apply"));
    expect(at("engine apply")).toBeLessThan(at("sync shop-firewall"));
    // The hand-off only after the adoption: SSH at the address the adoption reported.
    expect(at("sync shop-firewall")).toBeLessThan(at(`ssh ${OWN_IPV4}`));
    expect(at(`ssh ${OWN_IPV4}`)).toBeLessThan(at("approve host-apply"));
    expect(p.events.filter((e) => e === "adopt" || e === "release")).toEqual(["adopt"]);
    expect(p.adoption.requests).toMatchObject([{ serverId: ID, app: "shop", reinstall: false }]);

    // The approval names the server and says it is never wiped.
    const infra = p.requests.find((request) => request.kind === "iac-apply");
    expect(infra?.details).toContain(`${adopter.serverNoun} ${ID} you ordered`);
    expect(infra?.details).toContain("never wipes or reinstalls");

    // The id and addresses reach the root only as TF_VAR_*; no own hardware's variables.
    const env = p.engine.plans[0]?.env ?? {};
    expect(env).toMatchObject({
      TF_VAR_adopted_server_id: ID,
      TF_VAR_adopted_ipv4: OWN_IPV4,
      TF_VAR_adopted_ipv6: IPV6,
      TF_VAR_server_ipv4: OWN_IPV4,
    });
    expect(env.TF_VAR_created_address).toBeUndefined();
    expect(env.TF_VAR_admin_ssh_public_key).toBeUndefined();

    // The login the module reports, root, at the adopted address, with the host key pinned.
    expect(await readOwnServer(p.deps.paths)).toMatchObject({
      host: OWN_IPV4,
      user: "root",
      keyPath: p.key,
      hostKey: ED25519_FINGERPRINT,
    });
    expect(result.hostPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(p.host.applies).toHaveLength(1);
    // Never a cloud server's first-boot wait.
    expect(p.deps.reporter.text()).not.toContain("cloud-init");
  });

  it("says in the pull request that OpsCrew adopted the server you ordered and destroy only releases it", async () => {
    const p = await provisionWorld();
    await runProvision(p.deps, { services: p.services, hostKey: ED25519_FINGERPRINT });
    const body = p.github.pulls[0]?.body ?? "";
    expect(body).toContain(
      `It also records the ${adopter.serverNoun} you ordered at ${adopter.displayName}, which OpsCrew adopted for the app: \`opscrew destroy\` releases it and never deletes it.`,
    );
    expect(body).not.toContain("It also creates the");
    expect(body).not.toContain("never creates, reinstalls or deletes your server");
  });

  it("stops before any plan when the server is tagged for another app", async () => {
    const p = await provisionWorld([{ ...LISTED, claimedByApp: "blog" }]);
    await expect(
      runProvision(p.deps, { services: p.services, hostKey: ED25519_FINGERPRINT }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("tagged for another OpsCrew app, blog"),
    });
    expect(p.events).toEqual(["list servers"]);
    expect(p.engine.plans).toEqual([]);
  });

  it("applies nothing and hands nothing off when the adoption fails after the approval", async () => {
    const p = await provisionWorld();
    p.adoption.api.adopt = async () => {
      p.events.push("adopt");
      throw new Error("SCP said no");
    };
    await expect(
      runProvision(p.deps, { services: p.services, hostKey: ED25519_FINGERPRINT }),
    ).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
    expect(p.events).toContain("approve iac-apply");
    expect(p.events).toContain("adopt");
    expect(p.events).not.toContain("engine apply");
    expect(p.events.some((event) => event.startsWith("ssh "))).toBe(false);
    expect(await readOwnServer(p.deps.paths)).toBeUndefined();
  });

  /** `--plan-only`, then the hashes it printed to `--approve`. */
  async function planOnly(p: Awaited<ReturnType<typeof provisionWorld>>) {
    const planned = await runProvision(p.deps, {
      services: p.services,
      hostKey: ED25519_FINGERPRINT,
      planOnly: true,
    });
    expect(p.events).not.toContain("adopt");
    expect(p.engine.applies).toEqual([]);
    expect(followingPlans(planned)).toEqual([
      { plan: "the host plan for the new server", certain: true },
    ]);
    return {
      planned,
      hashes: [planned.cloudflarePlanHash, planned.planHash].filter(
        (hash): hash is string => hash !== undefined,
      ),
    };
  }

  it("adopts on a scripted --approve of the plan --plan-only saved, its address redacted there", async () => {
    const p = await provisionWorld();
    const { planned, hashes } = await planOnly(p);
    const result = await runProvision(p.deps, {
      services: p.services,
      hostKey: ED25519_FINGERPRINT,
      approveHashes: hashes,
    });
    expect(p.adoption.requests).toMatchObject([{ serverId: ID, app: "shop", reinstall: false }]);
    expect(result).toMatchObject({ applied: true, planHash: planned.planHash });
    // The saved plan was applied, not made again, and the server set up after it.
    expect(p.engine.plans).toHaveLength(1);
    expect(p.host.applies).toHaveLength(1);
    expect(await readOwnServer(p.deps.paths)).toMatchObject({ host: OWN_IPV4, user: "root" });
  });

  it("stops a scripted --approve when the address changed since --plan-only, adopting nothing", async () => {
    const listed = [LISTED];
    const p = await provisionWorld(listed);
    const { hashes } = await planOnly(p);
    listed[0] = { ...LISTED, ipv4: "203.0.113.99" };
    await expect(
      runProvision(p.deps, {
        services: p.services,
        hostKey: ED25519_FINGERPRINT,
        approveHashes: hashes,
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("changed since the plan was saved"),
    });
    expect(p.events).not.toContain("adopt");
    expect(p.engine.applies).toEqual([]);
    expect((await readAdoptedServer(p.deps.paths))?.ipv4).toBe(OWN_IPV4);
  });
});
