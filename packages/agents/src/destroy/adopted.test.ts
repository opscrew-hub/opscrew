import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import type {
  ApprovalRequest,
  IacRunOptions,
  PlanSummary,
  ResourceChange,
  ServerAdoptionApi,
  ServerSnapshotApi,
} from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import type { CloudProvider } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { createdPlan } from "../design/created";
import { runProvision } from "../provision/run";
import { readAdoptedServer, readOwnServer, recordAdoptedServer } from "../shared/server-record";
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
} from "../testing";
import { runDestroy } from "./run";
import type { DestroyPreview, DestroyServices } from "./types";

/** The first provider whose servers the user orders and OpsCrew adopts (ADR 0029, D14). */
const adopter = (() => {
  const found = CLOUD_PROVIDERS.find(({ terraform }) => terraform.connectorServerAdoption);
  if (found === undefined) throw new Error("no provider adopts servers");
  return found;
})();
const ADOPTER = adopter.id as CloudProvider;
const ID = adopter.samples.server.id;
const WANTED = fakeWantedFirewall(ADOPTER, ID);
const { serverNoun: NOUN, displayName } = adopter;

/** The adopted server's resources in the root (`module.server`): its record and its firewall. */
const SERVER_RESOURCES: ResourceChange[] = [
  adopter.terraform.serverResourceType,
  adopter.terraform.firewallResourceType,
].map((resource) => {
  const [type = "", name = ""] = resource.split(".");
  return {
    address: `module.server.${resource}`,
    type,
    name,
    provider: "terraform.io/builtin/terraform",
    action: "create" as const,
  };
});
const [RECORD] = SERVER_RESOURCES.map((change) => change.address);

/** Each resource change as the plan's JSON has it; the record holds the adopted server's id. */
function resourceChanges(actions: string[], removed: ReadonlySet<string>) {
  return SERVER_RESOURCES.filter((change) => !removed.has(change.address)).map((change) => {
    const input =
      change.address === RECORD
        ? { provider: ADOPTER, server_id: ID, ipv4_address: OWN_IPV4 }
        : WANTED.firewall;
    const [before, after] = actions[0] === "delete" ? [{ input }, null] : [null, { input }];
    return { address: change.address, change: { actions, before, after } };
  });
}

/**
 * The own engine fake for the adopted server: its first plan creates the record (with the id in its
 * JSON), and its removal plan deletes it and the firewall besides the Cloudflare record, until the
 * record is taken out of the state (`state rm`), as after its release.
 */
class AdoptedEngine extends OwnEngine {
  readonly removed = new Set<string>();
  constructor(readonly events: string[]) {
    super([...PUBLIC_CHANGES, ...SERVER_RESOURCES], {
      ...publicOutputs(),
      created_ipv4: OWN_IPV4,
      server_id: ID,
      created_admin_user: "root",
      wanted_firewalls: { server: WANTED },
    });
  }

  override async plan(
    dir: string,
    planFile: string,
    options?: IacRunOptions & { destroy?: boolean },
  ): Promise<PlanSummary> {
    const summary = await super.plan(dir, planFile, options);
    if (options?.destroy !== true) {
      return Object.keys(this.state).length === 0
        ? {
            ...summary,
            planJson: {
              format_version: "1.2",
              resource_changes: resourceChanges(["create"], new Set()),
            },
          }
        : summary;
    }
    if (summary.changes.length === 0) return summary;
    const changes = [
      ...summary.changes,
      ...SERVER_RESOURCES.filter((change) => !this.removed.has(change.address)).map((change) => ({
        ...change,
        action: "delete" as const,
      })),
    ];
    return {
      ...summary,
      changes,
      counts: { ...summary.counts, delete: changes.length },
      planJson: {
        format_version: "1.2",
        resource_changes: resourceChanges(["delete"], this.removed),
        output_changes: { wanted_firewalls: { before: this.state.wanted_firewalls ?? null } },
      },
    };
  }

  override async apply(...args: Parameters<OwnEngine["apply"]>) {
    const result = await super.apply(...args);
    this.events.push(Object.keys(this.state).length === 0 ? "engine destroy" : "engine apply");
    return result;
  }

  override async stateRemove(_dir: string, addresses: readonly string[]): Promise<void> {
    for (const address of addresses) this.removed.add(address);
  }

  override stateResources = async (): Promise<string[]> =>
    Object.keys(this.state).length === 0
      ? []
      : [...PUBLIC_CHANGES, ...SERVER_RESOURCES]
          .map((change) => change.address)
          .filter((address) => !this.removed.has(address));
}

/** The fake server, each host plan it applies heard in `events`. */
class HeardHost extends FakeHostServer {
  events: string[] = [];
  override async apply(...args: Parameters<FakeHostServer["apply"]>) {
    const result = await super.apply(...args);
    this.events.push(`host ${args[1].purpose}`);
    return result;
  }
}

/** The adoption API's fake: the server listed, each adoption and release heard in `events`. */
function fakeAdoption(events: string[]) {
  const released: [string, string][] = [];
  const api: ServerAdoptionApi = {
    listAdoptable: async () => [
      { id: ID, name: "v2202612345678901", status: "online", disabled: false, ipv4: OWN_IPV4 },
    ],
    adopt: async (request) => {
      events.push("adopt");
      return { serverId: request.serverId, ipv4: OWN_IPV4, reinstalled: false };
    },
    release: async (serverId, app) => {
      events.push("release");
      released.push([serverId, app]);
      return { warnings: [] };
    },
  };
  return { api, released };
}

/** A project whose server the user ordered OpsCrew adopted and set up, every outside service faked. */
async function provisioned(answer?: (request: ApprovalRequest) => boolean) {
  const events: string[] = [];
  const plan = createdPlan(ownPlan({ proxied: false }), {
    provider: ADOPTER,
    serverType: adopter.samples.serverType,
    location: adopter.samples.location,
  });
  const project = await createProject(plan);
  const home = await mkdtemp(join(tmpdir(), "opscrew-adopted-destroy-"));
  const key = await placeholderKey(home);
  let answering = (_request: ApprovalRequest) => true;
  const handler = new ScriptedApprovalHandler((request) => {
    events.push(request.kind);
    return answering(request);
  });
  const env: Record<string, string | undefined> = {
    ...process.env,
    OPSCREW_HOME: join(project.root, ".home-opscrew"),
  };
  for (const name of Object.keys(env)) if (name.startsWith("TF_VAR_")) delete env[name];
  const deps = await createTestPhaseDeps({
    root: project.root,
    env,
    runner: ownRunner(),
    approvalHandler: handler,
    interactive: false,
  });
  await recordAdoptedServer(deps.paths, {
    serverId: ID,
    keyPath: key,
    agent: false,
    serve: "dns-only",
  });
  const host = new HeardHost(freshFacts());
  const engine = new AdoptedEngine(events);
  const github = new FakeGitHub();
  const verify = async () => ({ ok: true, message: "Ready." });
  const adoption = fakeAdoption(events);
  const sharedCloudflare = fakeSharedCloudflare(new FakeZone());
  await runProvision(deps, {
    hostKey: ED25519_FINGERPRINT,
    services: {
      engine: async () => engine,
      github,
      cloudflare: ownCloudflare(),
      tcpConnect: async () => true,
      sleep: async () => undefined,
      own: { host, homeDir: home },
      sharedCloudflare,
      provider: {
        configured: true,
        verify,
        servers: { findAppServers: async () => [] } as unknown as ServerSnapshotApi,
        adoption: adoption.api,
      },
      firewalls: { [ADOPTER]: new FakeFirewalls() },
    },
  });
  await project.git(project.root, "checkout", "-q", "main");
  await project.git(project.root, "merge", "-q", "opscrew/deploy-setup");
  // What the destroy reaches from here on, each call heard in order.
  events.length = 0;
  answering = answer ?? (() => true);
  const firewalls = new FakeFirewalls((entry) => events.push(entry));
  firewalls.seed(WANTED);
  const requests: string[] = [];
  deps.fetch = (async (input: string | URL | Request) => {
    requests.push(String(input instanceof Request ? input.url : input));
    throw new Error("no request leaves this computer in this test");
  }) as typeof fetch;
  host.events = events;
  const services: DestroyServices = {
    engine: async () => engine,
    github,
    cloudflare: ownCloudflare(),
    sharedCloudflare,
    own: { host, homeDir: home },
    provider: { configured: true, verify },
    adoption: adoption.api,
    firewalls: { [ADOPTER]: firewalls },
  };
  return { deps, plan, engine, host, events, firewalls, requests, services, handler, adoption };
}

type Provisioned = Awaited<ReturnType<typeof provisioned>>;

/** `opscrew destroy` with the typed name `typed`, keeping the preview and what was said before. */
function destroy(p: Provisioned, typed = "shop") {
  const previews: { preview: DestroyPreview; said: string }[] = [];
  const run = runDestroy(p.deps, {
    services: p.services,
    confirm: async (preview) => {
      previews.push({ preview, said: p.deps.reporter.text() });
      return preview.name === typed;
    },
  });
  return { run, previews };
}

describe.skipIf(!findExecutable("git"))("opscrew destroy of a server the user ordered", () => {
  it("asks for the app's name to release the server, saying it is never deleted", async () => {
    const p = await provisioned();
    const { run, previews } = destroy(p, "not-the-name");
    await expect(run).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    const { preview, said } = previews[0] ?? { said: "" };
    expect(preview?.name).toBe("shop");
    expect(preview?.confirmPrompt).toContain(`release the ${NOUN} you ordered, never deleting it`);
    expect(said).toContain("stay on its disk until you cancel it");
    // No snapshot is offered against a deletion that never comes.
    expect(said).not.toContain("snapshot would go with");
    expect(p.events).toEqual([]);
    expect(p.adoption.released).toEqual([]);
  });

  it("releases it through the approved plan once the app is off it, never deleting it", async () => {
    const p = await provisioned();
    const result = await destroy(p).run;
    expect(p.events.slice(0, 6)).toEqual([
      "iac-apply",
      "host-apply",
      "host teardown",
      "release",
      "engine destroy",
      `remove ${WANTED.firewall.name}`,
    ]);
    expect(p.adoption.released).toEqual([[ID, "shop"]]);
    // Never an adoption again, and nothing reached outside the fakes.
    expect(p.events).not.toContain("adopt");
    expect(p.requests).toEqual([]);

    const request = p.handler.requests.filter((r) => r.kind === "iac-apply").at(-1);
    expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "shop" });
    expect(request?.details).toContain(
      `releases the ${NOUN} you ordered for shop at ${displayName}: OpsCrew clears its tag and shuts it down, and never deletes it or wipes its disk`,
    );

    const actions = p.deps.audit.entries.map((entry) => entry.action);
    expect(actions).toEqual(expect.arrayContaining(["release server", "released server"]));
    const text = p.deps.reporter.text();
    expect(text).toContain(`Released the ${displayName} ${NOUN} ${ID}`);
    expect(text).toContain(`the ${NOUN} you ordered for shop at ${displayName} is released`);
    expect(result.remaining.join("\n")).toContain("OpsCrew releases it and never deletes it");
    // The server is no longer the app's: its login and the interview's answers go.
    expect(await readAdoptedServer(p.deps.paths)).toBeUndefined();
    expect(await readOwnServer(p.deps.paths)).toBeUndefined();
  });
});
