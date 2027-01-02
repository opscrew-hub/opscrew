import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import type {
  ApprovalRequest,
  IacRunOptions,
  PlanSummary,
  ResourceChange,
  ServerSnapshotApi,
} from "@opscrew/contracts";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { type CloudProvider, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it, vi } from "vitest";
import { createdPlan } from "../design/created";
import { splitPlan } from "../network/__fixtures__/plans";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { runProvision } from "../provision/run";
import { keepPendingRotation } from "../rotate/values-pending";
import { serverRunnerName } from "../runners";
import { readCreatedServer, readOwnServer, recordCreatedServer } from "../shared/server-record";
import {
  createProject,
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  FakeFirewalls,
  FakeGitHub,
  FakeHostServer,
  FakeRunnerGitHub,
  fakeSharedCloudflare,
  fakeWantedFirewall,
  freshFacts,
  hostKeyBlob,
  listedRunner,
  newerTuning,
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
import { createdDataLoss, deletesItsData, previewsRemovalIntro } from "./own";
import { runDestroy } from "./run";
import { confirmsRemovalByEmail, destroyConfirmPrompt } from "./texts";
import type { DestroyOptions, DestroyPreview, DestroyServices } from "./types";

/** The first provider whose servers are set up by host plans, as the registry lists it. */
const creator = (() => {
  const found = CLOUD_PROVIDERS.find(
    ({ id, terraform }) => setsUpByHostPlan(id) && !terraform.connectorServerAdoption,
  );
  if (found === undefined) throw new Error("no provider sets its servers up by host plans");
  return found;
})();
const CREATED = { provider: creator.id as CloudProvider, serverType: creator.samples.serverType };
const ADMIN_KEY = `ssh-ed25519 ${hostKeyBlob("ssh-ed25519", "admin-login")}`;
const WANTED = fakeWantedFirewall(CREATED.provider, "101");

/** The created server's resources in the root (`module.server`), as the engine fake names them. */
const SERVER_RESOURCES: ResourceChange[] = [
  ["vm", "this"],
  ["terraform_data", "firewall"],
].map(([type = "", name = ""]) => ({
  address: `module.server.${type}.${name}`,
  type,
  name,
  provider: "registry.opentofu.org/fake/fake",
  action: "create" as const,
}));

/**
 * The own engine fake whose removal plan deletes the created server's resources besides the
 * Cloudflare record, with the firewall the root wanted before the plan (`output_changes`).
 */
class CreatedEngine extends OwnEngine {
  readonly events: string[];
  constructor(events: string[], wanted: typeof WANTED | null = WANTED) {
    super([...PUBLIC_CHANGES, ...SERVER_RESOURCES], {
      ...publicOutputs(),
      created_ipv4: OWN_IPV4,
      server_id: "101",
      created_admin_user: "module-admin",
      ...(wanted !== null ? { wanted_firewalls: { server: wanted } } : {}),
    });
    this.events = events;
  }

  override async plan(
    dir: string,
    planFile: string,
    options?: IacRunOptions & { destroy?: boolean },
  ): Promise<PlanSummary> {
    const summary = await super.plan(dir, planFile, options);
    if (options?.destroy !== true || summary.changes.length === 0) return summary;
    const changes = [
      ...summary.changes,
      ...SERVER_RESOURCES.map((change) => ({ ...change, action: "delete" as const })),
    ];
    return {
      ...summary,
      changes,
      counts: { ...summary.counts, delete: changes.length },
      planJson: {
        format_version: "1.2",
        planned_values: { root_module: {} },
        output_changes: { wanted_firewalls: { before: this.state.wanted_firewalls ?? null } },
      },
    };
  }

  override async apply(...args: Parameters<OwnEngine["apply"]>) {
    const result = await super.apply(...args);
    this.events.push(Object.keys(this.state).length === 0 ? "engine destroy" : "engine apply");
    return result;
  }

  /** `state list`: the created server and the record while the state holds anything. */
  override stateResources = async (): Promise<string[]> =>
    Object.keys(this.state).length === 0
      ? []
      : [PUBLIC_CHANGES, SERVER_RESOURCES].flat().map((change) => change.address);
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

/** A project whose own server OpsCrew created and set up, with every outside service faked. */
async function provisioned(answer?: (request: ApprovalRequest) => boolean) {
  const events: string[] = [];
  const plan = createdPlan(ownPlan({ proxied: false }), CREATED);
  const project = await createProject(plan);
  const home = await mkdtemp(join(tmpdir(), "opscrew-created-destroy-"));
  const key = await placeholderKey(home);
  await writeFile(`${key}.pub`, `${ADMIN_KEY} me@laptop\n`);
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
  await recordCreatedServer(deps.paths, {
    address: `${OWN_IPV4}/24`,
    gateway: "203.0.113.1",
    keyPath: key,
    agent: false,
    reachable: true,
    serve: "dns-only",
  });
  const host = new HeardHost(freshFacts());
  const engine = new CreatedEngine(events);
  const github = new FakeGitHub();
  const verify = vi.fn(async () => ({ ok: true, message: "Ready." }));
  const findAppServers = vi.fn(async () => []);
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
        servers: { findAppServers } as unknown as ServerSnapshotApi,
      },
      firewalls: { [CREATED.provider]: new FakeFirewalls() },
    },
  });
  await project.git(project.root, "checkout", "-q", "main");
  await project.git(project.root, "merge", "-q", "opscrew/deploy-setup");
  // What the destroy reaches from here on, each call heard in order.
  events.length = 0;
  findAppServers.mockClear();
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
    firewalls: { [CREATED.provider]: firewalls },
  };
  return {
    deps,
    plan,
    engine,
    host,
    events,
    firewalls,
    requests,
    services,
    handler,
    findAppServers,
    github,
    /** How the user answers from now on. */
    answer: (next: (request: ApprovalRequest) => boolean) => {
      answering = next;
    },
  };
}

type Provisioned = Awaited<ReturnType<typeof provisioned>>;

/** `opscrew destroy` with the typed name `typed` (the VM's), keeping the preview. */
function destroy(p: Provisioned, options: Partial<DestroyOptions> = {}, typed = "shop") {
  const previews: { preview: DestroyPreview; said: string; before: string[] }[] = [];
  const run = runDestroy(p.deps, {
    services: p.services,
    confirm: async (preview) => {
      previews.push({ preview, said: p.deps.reporter.text(), before: [...p.events] });
      return preview.name === typed;
    },
    ...options,
  });
  return { run, previews };
}

const { serverNoun: NOUN, name: COMPANY, displayName } = creator;

describe.skipIf(!findExecutable("git"))("opscrew destroy of an own server OpsCrew created", () => {
  it("offers OpsCrew's off-server snapshot first, saying the VM's own snapshots go with it", async () => {
    const p = await provisioned();
    const { run, previews } = destroy(p);
    await run;
    expect(previews).toHaveLength(1);
    const said = previews[0]?.said ?? "";
    expect(said).toContain("`opscrew snapshot");
    expect(said).toContain(`a ${COMPANY} snapshot would go with the ${NOUN}`);
    // Offered before anything was approved or changed.
    expect(previews[0]?.before).toEqual([]);
  });

  it("needs allowDestroy and the typed VM name before any change", async () => {
    const p = await provisioned();
    const { run, previews } = destroy(p, {}, "not-the-name");
    await expect(run).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    const prompt = previews[0]?.preview.confirmPrompt ?? "";
    expect(prompt).toContain(`the ${NOUN}'s name`);
    expect(prompt).not.toContain("stays");
    expect(p.events).toEqual([]);
    expect(p.host.applies.filter((a) => a.plan.purpose !== "setup")).toEqual([]);

    const refused = await provisioned((request) => request.kind !== "iac-apply");
    await expect(destroy(refused).run).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(refused.events).toEqual(["iac-apply"]);
    const request = refused.handler.requests.filter((r) => r.kind === "iac-apply").at(-1);
    expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "shop" });
    expect(request?.details).toContain(`module.server.vm.this`);
    expect(request?.details).toContain(`deletes the ${NOUN} shop`);
    expect(request?.details).not.toMatch(/is not part of this plan/);
  });

  it("deletes the VM through the approved plan once the app is off it, then removes its firewall", async () => {
    const p = await provisioned();
    const { run } = destroy(p);
    const result = await run;
    expect(p.events.slice(0, 5)).toEqual([
      "iac-apply",
      "host-apply",
      "host teardown",
      "engine destroy",
      `remove ${WANTED.firewall.name}`,
    ]);
    const applied = p.engine.applies.at(-1);
    expect(applied?.destroy).toBe(true);
    expect(applied?.approval.allowDestroy).toBe(true);
    expect(result.destroyed.map((change) => change.address)).toEqual(
      expect.arrayContaining(SERVER_RESOURCES.map((change) => change.address)),
    );
    const text = p.deps.reporter.text();
    expect(text).toContain(`Deleted the ${NOUN} shop`);
    expect(text).not.toContain("Your server itself");
    expect(result.remaining.join("\n")).toContain(`Everything else on ${displayName} stays`);
  });

  it("clears the record's created and its login, and runs no host undo", async () => {
    const p = await provisioned();
    const { run } = destroy(p, { undoHost: true });
    await run;
    expect(await readCreatedServer(p.deps.paths)).toBeUndefined();
    expect(await readOwnServer(p.deps.paths)).toBeUndefined();
    expect(p.host.applies.map((a) => a.plan.purpose).filter((x) => x !== "setup")).toEqual([
      "teardown",
    ]);
    expect(p.deps.reporter.text()).toContain("nothing to undo");
  });

  it("says nothing of settings a newer version made there: they go with the server (106)", async () => {
    const p = await provisioned();
    p.host.facts = { ...p.host.facts, tuning: newerTuning("shop") };
    await destroy(p).run;
    expect(p.host.applies.at(-1)?.plan.purpose).toBe("teardown");
    const text = p.deps.reporter.text();
    expect(text).not.toContain("net.core.busy_poll");
    expect(text).not.toContain("--undo-host");
  });

  it("reaches nothing on the host outside the VM's own resources", async () => {
    const p = await provisioned();
    const { run } = destroy(p);
    await run;
    // No request left this computer: the creator is reached only through its connector's fakes.
    expect(p.requests).toEqual([]);
    expect(p.findAppServers).not.toHaveBeenCalled();
    expect(p.firewalls.calls).toEqual([`remove ${WANTED.firewall.name}`]);
    // The plan deletes the VM's resources and the app's records, nothing else of the host.
    const deleted = p.engine.applies.at(-1)?.destroy === true;
    expect(deleted).toBe(true);
    const all = p.deps.reporter.text();
    for (const line of all.split("\n").filter((l) => /^\s*- delete /.test(l))) {
      expect(line).toMatch(/module\.server\.|cloudflare_/);
    }
  });
  it("isn't stopped by an unfinished rotation: the data goes with the server (#775)", async () => {
    const p = await provisioned();
    await keepPendingRotation(p.deps, {
      hash: "ab".repeat(32),
      step: "started",
      names: ["db"],
      services: {},
    });
    await destroy(p).run;
    expect(p.events).toContain("engine destroy");
  });

  it("is, when a database is on the user's own extra server, where it stays", () => {
    expect(deletesItsData(createdPlan(ownPlan({ proxied: false }), CREATED))).toBe(true);
    const split = createdPlan(nativeServersPlan({ host: "own", game: "mcserver" }).plan, CREATED);
    expect(deletesItsData(split)).toBe(false);
  });

  it("finishes a run stopped after the VM's deletion without reaching the deleted VM", async () => {
    const p = await provisioned((request) => request.kind !== "github-secrets");
    await expect(destroy(p).run).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(p.events).toContain("engine destroy");
    const inspections = p.host.inspections;
    const applies = p.host.applies.length;
    const calls = p.firewalls.calls.length;
    p.answer(() => true);
    p.events.length = 0;
    const said = p.deps.reporter.text().length;

    const result = await destroy(p).run;
    // Nothing reached the deleted VM: no login, no inspection, no host plan, no firewall call.
    expect(p.host.inspections).toBe(inspections);
    expect(p.host.applies).toHaveLength(applies);
    expect(p.firewalls.calls).toHaveLength(calls);
    expect(p.events).toEqual(["github-secrets"]);
    expect(result.secretsRemoved.length).toBeGreaterThan(0);
    expect(await readCreatedServer(p.deps.paths)).toBeUndefined();
    expect(await readOwnServer(p.deps.paths)).toBeUndefined();
    const again = p.deps.reporter.text().slice(said);
    expect(again).not.toContain("the login to your server");
    expect(again).not.toContain("Connecting to your server");
  });

  it("deletes the registration the deleted VM's runner left, and goes on when it cannot", async () => {
    const p = await provisioned((request) => request.kind !== "github-secrets");
    await expect(destroy(p).run).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    await writeArtifact("plan", p.deps.paths.files.plan, {
      ...(await readArtifact("plan", p.deps.paths.files.plan)),
      environment: { runner: "server", deploySource: { from: "main" } },
    });
    const name = serverRunnerName(p.plan, OWN_IPV4);
    const runnerGitHub = new FakeRunnerGitHub();
    const other = listedRunner(2, "0123abcd-shop-prod", "opscrew-shop-prod");
    runnerGitHub.runners = [listedRunner(1, name, "opscrew-shop-prod"), other];
    vi.spyOn(runnerGitHub, "deleteRunner").mockRejectedValueOnce(
      new OpsCrewError("PROVIDER_ERROR", "GitHub answered 500."),
    );
    p.services.runnerGitHub = runnerGitHub;
    // The secrets are refused again: the run got past the runner, with a warning.
    await expect(destroy(p).run).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(p.deps.reporter.text()).toContain(
      `If the repository's runner settings still list ${name}, delete it there: its server is gone.`,
    );
    p.answer(() => true);
    await destroy(p).run;
    expect(runnerGitHub.runners).toEqual([other]);
  });

  it("says in the pull request that OpsCrew creates the VM and destroy deletes it", async () => {
    const p = await provisioned();
    const body = p.github.pulls[0]?.body ?? "";
    expect(body).toContain(
      `It also creates the ${NOUN} the app runs on, on ${displayName}, which \`opscrew destroy\` deletes`,
    );
    expect(body).not.toContain("never creates, reinstalls or deletes your server");
  });
});

describe("what deleting a created server says with the user's own server data beside it (093)", () => {
  const vm = {
    noun: "VM",
    on: "your host",
    it: "the VM shop",
    released: false,
    fate: "deletes it",
    stays: "The rest stays.",
  };
  const MARIADB = "the MariaDB database";
  const native = nativeServersPlan({ host: "own", game: "mcserver" }).plan;

  it("never names the database on data as going with the created server", () => {
    const said = createdDataLoss(native, vm, false);
    expect(said).toContain("Deleting the VM also deletes everything on it: everything the app");
    expect(said).not.toContain(MARIADB);
  });

  it("names it on server data, with its snapshots there, once --delete-data deletes it too", () => {
    const said = createdDataLoss(native, vm, true);
    const [here = "", there = ""] = said.split("With `--delete-data`");
    expect(here).not.toContain(MARIADB);
    expect(there).toContain(`${MARIADB} on server data with any snapshots of it there`);
  });

  it("keeps each service of a Docker app with its own server", () => {
    const plan = splitPlan({ data: "own" });
    const said = createdDataLoss(plan, vm, true);
    const [here = "", there = ""] = said.split("With `--delete-data`");
    expect(here).not.toContain("the PostgreSQL database");
    expect(there).toContain("the PostgreSQL database on server data");
  });
});

describe("the removal of a preview environment's previews", () => {
  it("says the created server goes with the teardown, and any other server stays", () => {
    const stays = `Everything else on ${displayName} stays: OpsCrew deletes only the ${NOUN} shop it created, with its disks and its own snapshots.`;
    const created = previewsRemovalIntro("shop", stays);
    expect(created.at(-1)).toBe(stays);
    expect(created.join("\n")).not.toContain("Your server itself stays");
    expect(previewsRemovalIntro("shop").at(-1)).toContain("Your server itself stays");
  });
});

describe("confirm-by-email removal wording (ovhcloudvps, T8005)", () => {
  it("flags ovhcloudvps as confirm-by-email and warns in the typed destroy prompt", () => {
    expect(confirmsRemovalByEmail("ovhcloudvps")).toBe(true);
    expect(confirmsRemovalByEmail("hetzner")).toBe(false);
    expect(confirmsRemovalByEmail("proxmox")).toBe(false);
    const prompt = destroyConfirmPrompt("shop", "own", {
      noun: "VPS",
      confirmByEmail: true,
    });
    expect(prompt).toContain("terminate the VPS");
    expect(prompt).toContain(
      "Terraform requests termination and confirms it from the account's emails, up to 30 minutes",
    );
  });

  it("allows opscrew destroy for an ordered ovhcloudvps server even after the admin SSH key changed", async () => {
    const events: string[] = [];
    const plan = createdPlan(ownPlan({ proxied: false }), {
      provider: "ovhcloudvps",
      location: "DE",
      serverType: "vps-2027-model1",
    });
    const project = await createProject(plan);
    const home = await mkdtemp(join(tmpdir(), "opscrew-ovh-destroy-"));
    const key = await placeholderKey(home);
    await writeFile(`${key}.pub`, `${ADMIN_KEY} me@laptop\n`);
    const handler = new ScriptedApprovalHandler((request) => {
      events.push(request.kind);
      return true;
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
    await recordCreatedServer(deps.paths, {
      provider: "ovhcloudvps",
      keyPath: key,
      agent: false,
      reachable: true,
      serve: "dns-only",
    });
    const host = new HeardHost(freshFacts());
    const engine = new CreatedEngine(events, null);
    const github = new FakeGitHub();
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
          verify: async () => ({ ok: true, message: "OVHcloud VPS ready." }),
          servers: { findAppServers: async () => [] } as unknown as ServerSnapshotApi,
          resolveServerImageId: async () => "img-ubuntu-2404-uuid",
        },
      },
    });
    await project.git(project.root, "checkout", "-q", "main");
    await project.git(project.root, "merge", "-q", "opscrew/deploy-setup");
    // Rotate the local admin SSH key after Plan 2 recorded the earlier fingerprint.
    const rotatedKey = `ssh-ed25519 ${hostKeyBlob("ssh-ed25519", "rotated-ovh-admin")}`;
    await writeFile(`${key}.pub`, `${rotatedKey} me@laptop\n`);
    await runDestroy(deps, {
      confirm: async (preview) => preview.name === plan.app.name,
      services: {
        engine: async () => engine,
        github,
        cloudflare: ownCloudflare(),
        sharedCloudflare,
        own: { host, homeDir: home },
        provider: {
          configured: true,
          verify: async () => ({ ok: true, message: "OVHcloud VPS ready." }),
        },
      },
    });
    expect(engine.applies.at(-1)?.destroy).toBe(true);
  });
});
