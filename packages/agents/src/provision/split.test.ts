import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import {
  type ApplyOptions,
  type ApplyResult,
  type HostFacts,
  HostFactsSchema,
  type HostPlan,
  hostPlanHash,
  inspectRunners,
} from "@opscrew/connector-ssh-host";
import type { IacEngine, PlanSummary, RemoteExec, ResourceChange } from "@opscrew/contracts";
import { findExecutable, OpsCrewError, resolveProjectPaths, tokenRefused } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DEPLOY_PAUSED_VARIABLE, IMAGES } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { appPlan } from "../apps/__fixtures__/sites";
import type { PhaseDeps } from "../context";
import { recordStorageServer } from "../design/storage-server";
import { allocateNetwork, type NetworkHostFacts } from "../network";
import { splitPlan, withNetwork } from "../network/__fixtures__/plans";
import type { PortainerServices } from "../portainer";
import { providerProfile } from "../providers";
import { ownHostPlans } from "../rotate/keys";
import { FakeCloudRunnerHost } from "../runners/__fixtures__/cloud-host";
import { openPublicSsh } from "../secure/public-ssh";
import { generatedValuesFile, recordGeneratedEntries } from "../shared/app-secrets";
import { lastServerSetup } from "../shared/host-plan";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import { ensureStatePassphrase } from "../shared/secret-files";
import { hasDeployment, reopenedPlan } from "../shared/server-address";
import {
  readServerAddresses,
  recordOwnServer,
  updateServerAddresses,
} from "../shared/server-record";
import { ensureDeployKey } from "../shared/ssh-keys";
import { writeKnownHost } from "../shared/wait";
import { linksPlan } from "../storage-server/__fixtures__/plans";
import {
  createProject,
  createTestPhaseDeps,
  DEPLOYED_AT,
  ED25519,
  ED25519_FINGERPRINT,
  FakeEngine,
  FakeGitHub,
  FakeHostServer,
  FakeRunnerGitHub,
  fakeSharedCloudflare,
  freshFacts,
  freshTuning,
  OWN_IPV4,
  OwnEngine,
  ownCloudflare,
  ownPlan,
  ownRunner,
  PUBLIC_CHANGES,
  planJsonFor,
  preparedServerFacts,
  publicOutputs,
  readyRemote,
  ScriptedApprovalHandler,
  ScriptedRunner,
  SERVER_IPV4,
  SERVER_IPV6,
  testKeyMaker,
  testPlan,
  writeFakeState,
} from "../testing";
import { firstAppLook, noOtherApps } from "../testing/other-apps";
import { nativeServersPlan } from "./__fixtures__/native-servers";
import { type GiveUpServerOptions, giveUpExtraServer } from "./lost-extra";
import { followingPlans } from "./more-plans";
import { runProvision } from "./run";
import { isRemovalLiftRequest } from "./servers";
import type { ProvisionOptions, ProvisionServices } from "./types";

const DATA_IPV4 = "203.0.113.30";
const DATA_IPV6 = "2001:db8::30";
/** The pull request the first run opened, while it is still open. */
const OPEN_PULL = { number: 7, url: "https://github.com/acme/shop/pull/7" };
const HCLOUD = fakeSecret("hcloud-token");
const STRIPE = fakeSecret("stripe-live-key");

/** The state's outputs after an apply: the app's server and the extra server `data`. */
function splitOutputs(extra: Record<string, unknown> = {}) {
  return {
    server_ipv4: SERVER_IPV4,
    server_ipv6: SERVER_IPV6,
    server_id: "4711",
    server_name: "shop",
    url: `http://${SERVER_IPV4}`,
    extra_servers: {
      data: { ipv4: DATA_IPV4, ipv6: DATA_IPV6, id: "4712", name: "shop-data" },
      ...extra,
    },
  };
}

/** What deploy reads on a server OpsCrew created: a fresh Ubuntu, root only through Docker. */
function cloudFacts(network: HostFacts["network"] = null): HostFacts {
  return HostFactsSchema.parse({
    ...freshFacts({ user: "deploy", privilege: "docker" }),
    network,
  });
}

/** One host apply on a server OpsCrew created. */
interface CloudApply {
  host: string;
  plan: HostPlan;
  options: ApplyOptions;
}

/** The deploy user's host adapter on the servers OpsCrew created, by address. */
function cloudHosts(facts: Record<string, HostFacts>) {
  const inspected: { host: string; rootImage: string }[] = [];
  const applies: CloudApply[] = [];
  return {
    inspected,
    applies,
    adapter: {
      async inspect(remote: RemoteExec, options?: { rootImage?: string }) {
        inspected.push({ host: remote.host, rootImage: options?.rootImage ?? "" });
        return facts[remote.host] ?? cloudFacts();
      },
      async apply(remote: RemoteExec, plan: HostPlan, options: ApplyOptions): Promise<ApplyResult> {
        if (options.approvedHash !== hostPlanHash(plan)) throw new Error("host plan hash mismatch");
        applies.push({ host: remote.host, plan, options });
        return {
          applied: plan.steps.filter((s) => s.state === "change").map((s) => s.id),
          skipped: plan.steps.filter((s) => s.state !== "change").map((s) => s.id),
        };
      },
    },
  };
}

/**
 * Real git, `ssh` that works, and `ssh-keyscan` answering with {@link ED25519}: on port 22 as
 * a server OpsCrew created presents it, elsewhere named `[host]:port` as for the user's own.
 */
function keyscanRunner(): ScriptedRunner {
  const own = ownRunner();
  return new ScriptedRunner(async (command, args, options) => {
    if (command === "ssh-keyscan" && !args.includes("-p")) {
      const stdout = `${args[args.length - 1]} ssh-ed25519 ${ED25519}\n`;
      return { exitCode: 0, stdout, stderr: "" };
    }
    return own.run(command, args, options);
  });
}

/** The split plan (`db` on server `data`) on its private network, with the keys design made. */
function networkedPlan(data: "cloud" | "own" = "cloud") {
  const base = splitPlan({ data });
  const facts: Record<string, NetworkHostFacts> =
    data === "own" ? { data: { udpPortsInUse: [], wireguardInterfaces: [] } } : {};
  const { network, privateKeys } = allocateNetwork(base, facts, testKeyMaker(data));
  return { plan: withNetwork(base, network), privateKeys };
}

interface SplitSetup {
  plan: DeployPlan;
  privateKeys: Record<string, string>;
  /** The engine fake (default {@link FakeEngine} with {@link splitOutputs}); it lists its calls. */
  engine?: IacEngine & { readonly calls: string[] };
  facts?: Record<string, HostFacts>;
  /** This computer's commands (default {@link keyscanRunner}). */
  runner?: ScriptedRunner;
  services?: ProvisionServices;
}

async function setup(o: SplitSetup) {
  const project = await createProject(o.plan);
  await writeFile(join(project.root, "production.env"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
  const engine = o.engine ?? new FakeEngine({ outputs: splitOutputs() });
  const github = new FakeGitHub();
  const handler = new ScriptedApprovalHandler(() => true);
  const env: Record<string, string | undefined> = {
    ...process.env,
    OPSCREW_HOME: join(project.root, ".home-opscrew"),
    HCLOUD_TOKEN: HCLOUD,
    OPSCREW_APP_ENV_FILE: "production.env",
  };
  const deps = await createTestPhaseDeps({
    root: project.root,
    env,
    runner: o.runner ?? keyscanRunner(),
    approvalHandler: handler,
  });
  deps.redactor.addLiteral(HCLOUD, "HCLOUD_TOKEN");
  // Design keeps the network's private keys with the generated values.
  await recordGeneratedEntries(deps, "network", o.privateKeys);
  const hosts = cloudHosts(o.facts ?? {});
  const services: ProvisionServices = {
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    github,
    tcpConnect: async () => true,
    remote: readyRemote,
    sleep: async () => undefined,
    sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
    serverHost: hosts.adapter,
    // The look for apps from other repositories on the app's server finds none.
    otherApps: hasDeployment(o.plan) ? await firstAppLook(deps.paths) : { inspect: noOtherApps },
    ...o.services,
  };
  return { ...project, deps, engine, github, handler, services, hosts };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** The user's own server `data`: a fresh Ubuntu at {@link OWN_IPV4} answering SSH on 2222. */
function ownDataFacts(facts: Partial<HostFacts> = {}): HostFacts {
  return HostFactsSchema.parse({
    ...freshFacts({
      sshPorts: [2222],
      addresses: [{ interface: "eth0", family: "ipv4", address: OWN_IPV4, public: true }],
    }),
    ...facts,
  });
}

/**
 * {@link setup} with `data` the user's own server (a fresh Ubuntu answering SSH on 2222, with
 * `facts` over it): its address and login on this computer, its host key pinned at design.
 */
async function ownExtraSetup(
  plan: DeployPlan,
  privateKeys: Record<string, string>,
  facts: Partial<HostFacts> = {},
) {
  const own = new FakeHostServer(ownDataFacts(facts));
  const s = await setup({
    plan,
    privateKeys,
    engine: new FakeEngine(),
    services: { own: { host: own } },
  });
  await updateServerAddresses(s.deps.paths, (current) => ({
    ...current,
    servers: { data: { ipv4: OWN_IPV4 } },
    ownServers: {
      data: { host: OWN_IPV4, port: 2222, user: "root", agent: true, hostKey: ED25519_FINGERPRINT },
    },
  }));
  return { ...s, own };
}

/**
 * {@link setup} with the app on the user's own server (public mode on Cloudflare, a fresh Ubuntu),
 * whose engine has `outputs` after its apply; run it with the host key `ED25519_FINGERPRINT`.
 */
async function ownAppSetup(
  plan: DeployPlan,
  privateKeys: Record<string, string>,
  outputs: Record<string, unknown> = publicOutputs(),
) {
  const own = new FakeHostServer();
  const engine = new OwnEngine(PUBLIC_CHANGES, outputs);
  const s = await setup({
    plan,
    privateKeys,
    engine,
    services: {
      own: { host: own },
      cloudflare: ownCloudflare(),
      providers: {
        hetzner: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
      },
    },
  });
  delete s.deps.env.TF_VAR_server_ipv4;
  delete s.deps.env.TF_VAR_server_ipv6;
  await recordOwnServer(s.deps.paths, {
    host: OWN_IPV4,
    port: 22,
    user: "root",
    agent: true,
    reachable: true,
  });
  return { ...s, own, ownEngine: engine };
}

/** `plan` with Portainer on, reached only from the server (and its private address). */
function withPortainer<P extends Omit<DeployPlan, "network">>(plan: P): P {
  return { ...plan, portainer: { enabled: true, version: "2.45.2", access: "local" } };
}

/** `plan` on its private network with the device `laptop`; `own` names the user's own servers. */
function withLaptop(plan: Omit<DeployPlan, "network">, own: readonly string[]) {
  const keys = testKeyMaker("laptop");
  const facts = Object.fromEntries(
    own.map((name) => [name, { udpPortsInUse: [], wireguardInterfaces: [] }]),
  );
  const { network, privateKeys } = allocateNetwork(plan, facts, keys);
  const prefix = network.range.split(".").slice(0, 3).join(".");
  const laptop = {
    name: "laptop",
    address: `${prefix}.100`,
    publicKey: keys().publicKey,
    addedAt: "2026-10-30T10:00:00.000Z",
  };
  return {
    plan: withNetwork(plan, { ...network, devices: [laptop] }),
    privateKeys,
    prefix,
  };
}

/** Every user-visible or persisted text of the run, the saved plans and the committed files. */
async function everything(s: Setup): Promise<string> {
  const plans = s.deps.paths.files.plansDir;
  const saved = await Promise.all(
    (await readdir(plans)).map((name) => readFile(join(plans, name), "utf8")),
  );
  const committed = await s.git(s.root, "show", "HEAD");
  return [
    s.deps.reporter.text(),
    JSON.stringify(s.deps.audit.entries),
    JSON.stringify(s.handler.requests),
    ...saved,
    committed,
  ].join("\n");
}

const titles = (s: Setup, kind: string) =>
  s.handler.requests.filter((r) => r.kind === kind).map((r) => r.title);

const stepOf = (plan: HostPlan, id: string) => plan.steps.find((step) => step.id === id);

describe.skipIf(!findExecutable("git"))("runProvision with extra servers", () => {
  it("stops before anything is made beside the app server-data, whose secret has the server's name (#642)", async () => {
    const { plan, privateKeys } = networkedPlan();
    const s = await setup({ plan, privateKeys });
    const further = resolveProjectPaths(s.root, { env: s.deps.env, app: "server-data" });
    await writeArtifact("app", join(s.root, "opscrew/apps/server-data/app.yaml"), {
      schemaVersion: 1,
      dir: "sites/data",
    });
    await writeArtifact(
      "plan",
      further.files.plan,
      appPlan("server-data", undefined, testPlan({ deployed: true })),
    );
    const stops = (options: Partial<ProvisionOptions>) =>
      expect(runProvision(s.deps, { services: s.services, ...options })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message:
          "The first app's prod and the app server-data's prod both need a value of their own in the secret OPSCREW_SERVER_DATA_HOST, in the same place, so one would get the other's. Nothing was changed.",
        hint: expect.stringContaining("rename the server data everywhere"),
      });
    await stops({});
    await stops({ planOnly: true });
    await stops({ planOnly: true, secrets: false });

    // The names need no look at GitHub's secrets: a token refused it (#644) hides no clash.
    let refused = 0;
    const refuse = async () => {
      refused += 1;
      throw tokenRefused(403, "GitHub refused to read a secret (HTTP 403).");
    };
    Object.assign(s.github, {
      actionsSecretExists: refuse,
      environmentSecretExists: refuse,
      actionsSecretUpdatedAt: refuse,
      environmentSecretUpdatedAt: refuse,
    });
    await stops({ planOnly: true });
    expect(refused).toBeGreaterThan(0);
    expect(s.engine.calls).toEqual([]);
    expect(s.handler.requests).toEqual([]);
  });

  it("creates the extra cloud server, links each server by its own host plan and stores each server's secrets", async () => {
    const { plan, privateKeys } = networkedPlan();
    const tried: string[] = [];
    const s = await setup({
      plan,
      privateKeys,
      services: {
        tcpConnect: async (host) => {
          tried.push(host);
          return true;
        },
      },
    });
    // A grant's password the device logins keep with the generated values.
    const grant = randomBytes(16).toString("hex");
    await recordGeneratedEntries(s.deps, "grants", { "laptop/db": grant });

    const result = await runProvision(s.deps, { services: s.services });

    // With public SSH open, each new server is awaited at its public address.
    expect(tried).toEqual([SERVER_IPV4, DATA_IPV4]);

    // The network's host plans after the infrastructure, one per server, `app` first, each
    // approved by its own hash, before the secrets and the pull request.
    expect(s.handler.requests.map((r) => r.kind)).toEqual([
      "repo-write",
      "iac-apply",
      "host-apply",
      "host-apply",
      "github-secrets",
      "git-push",
      "pull-request",
    ]);
    const network = titles(s, "host-apply");
    expect(network[0]).toMatch(/^Apply the private network's host plan to server app /);
    expect(network[1]).toMatch(/^Apply the private network's host plan to server data /);
    expect(s.handler.requests.find((r) => r.kind === "host-apply")?.details).toContain(
      "Host plan for server app",
    );

    // The extra server's address is on this computer only, and its host key is pinned.
    expect((await readServerAddresses(s.deps.paths)).servers).toEqual({
      data: { ipv4: DATA_IPV4, ipv6: DATA_IPV6 },
    });
    await expect(readFile(s.deps.paths.files.knownHosts, "utf8")).resolves.toContain(
      `${DATA_IPV4} ssh-ed25519 ${ED25519}`,
    );

    // Each server inspected and changed as deploy, root through Docker in the pinned image.
    expect(s.hosts.inspected).toEqual([
      { host: SERVER_IPV4, rootImage: IMAGES.caddy.ref },
      { host: DATA_IPV4, rootImage: IMAGES.caddy.ref },
    ]);
    expect(s.hosts.applies.map((a) => [a.host, a.options.rootImage])).toEqual([
      [SERVER_IPV4, IMAGES.caddy.ref],
      [DATA_IPV4, IMAGES.caddy.ref],
    ]);
    // Neither server holds its key yet, so each gets its own, and only its own.
    expect(s.hosts.applies.map((a) => a.options.secrets?.wireguardKey)).toEqual([
      privateKeys.app,
      privateKeys.data,
    ]);
    // Postgres is published on data's private address: its host's own containers may reach it,
    // and its filter lets the app's server in.
    const [app, data] = s.hosts.applies.map((a) => a.plan);
    expect(stepOf(app as HostPlan, "network")?.params.localPorts).toBe("");
    expect(stepOf(data as HostPlan, "network")?.params).toMatchObject({
      localPorts: "5432",
      sshPort: 22,
    });
    expect(stepOf(data as HostPlan, "network-filter")?.title).toContain("TCP port 5432");

    // The deploy reaches the extra server with its own secrets.
    expect(s.github.secrets.get("OPSCREW_SERVER_DATA_HOST")).toBe(DATA_IPV4);
    expect(s.github.secrets.get("OPSCREW_SERVER_DATA_KNOWN_HOSTS")).toBe(
      `${DATA_IPV4} ssh-ed25519 ${ED25519}\n`,
    );
    // The pull request carries the extra server's Compose file and the workflow.
    const committed = await s.git(s.root, "show", "--name-only", "--format=", "HEAD");
    expect(committed).toContain("opscrew/runtime/servers/data/compose.yaml");
    expect(committed).toContain(".github/workflows/opscrew-deploy.yml");
    expect(result.serverHostPlanHashes).toHaveLength(2);

    // The approvals are on record, and where each service runs from now on, also in the commit.
    const after = await readArtifact("plan", s.deps.paths.files.plan);
    expect(after.approvals.filter((a) => a.kind === "host-apply")).toHaveLength(2);
    expect(after.deployment.placement).toEqual({ db: "data" });
    expect(await s.git(s.root, "show", "HEAD:opscrew/plan.yaml")).toContain("placement:");

    // Provision's rewrite of the generated values keeps the network's keys and the grants.
    const generated = JSON.parse(await readFile(generatedValuesFile(s.deps), "utf8"));
    expect(generated.network).toEqual(privateKeys);
    expect(generated.grants).toEqual({ "laptop/db": grant });

    // No private key reaches a plan, the output, the audit log or the repository.
    const text = await everything(s);
    for (const key of Object.values(privateKeys)) expect(text).not.toContain(key);
    expect(text).not.toContain(grant);
    expect(text).not.toContain(STRIPE);
  });

  it("passes a server's private key only when it lacks it or holds another", async () => {
    const { plan, privateKeys } = networkedPlan();
    const data = plan.network?.members.find((m) => m.name === "data");
    const holds = (publicKey: string): HostFacts["network"] => ({
      dropIn: null,
      interfaces: [
        {
          name: "wg-opscrew0",
          config: "0".repeat(64),
          publicKey,
          enabled: true,
          active: true,
          addresses: [],
          peers: [],
        },
      ],
      filterUnit: null,
      filters: [],
    });
    const s = await setup({
      plan,
      privateKeys,
      // The app's server holds another key; data holds its own.
      facts: {
        [SERVER_IPV4]: cloudFacts(holds(testKeyMaker("other")().publicKey)),
        [DATA_IPV4]: cloudFacts(holds(data?.publicKey ?? "")),
      },
    });

    await runProvision(s.deps, { services: s.services });

    expect(s.hosts.applies.map((a) => a.options.secrets)).toEqual([
      { wireguardKey: privateKeys.app },
      {},
    ]);
  });

  it("stops before a server's plan when it needs its key and this computer has none", async () => {
    const { plan, privateKeys } = networkedPlan();
    const s = await setup({ plan, privateKeys: { app: privateKeys.app as string } });

    await expect(runProvision(s.deps, { services: s.services })).rejects.toThrow(
      /Server data needs its private network key, and this computer does not have it/,
    );
    expect(s.hosts.applies.map((a) => a.host)).toEqual([SERVER_IPV4]);
  });

  it("with --plan-only, leaves the network's host plans for when the servers exist", async () => {
    const { plan, privateKeys } = networkedPlan();
    const s = await setup({ plan, privateKeys });

    const result = await runProvision(s.deps, { services: s.services, planOnly: true });

    expect(s.handler.requests.map((r) => r.kind)).toEqual(["repo-write"]);
    expect(s.deps.reporter.text()).toContain(
      "The private network's host plans follow once every server exists and is set up",
    );
    expect(result.serverHostPlanHashes).toBeUndefined();
    expect(followingPlans(result)).toEqual([
      { plan: "the private network's host plans", certain: true },
    ]);
  });

  it("with --plan-only on servers that exist, shows each server's plan, and --approve takes one hash per server", async () => {
    const { plan, privateKeys } = networkedPlan();
    const deployed = DeployPlanSchema.parse({
      ...plan,
      deployment: { lastApplyAt: "2026-10-12T08:00:00.000Z", placement: { db: "data" } },
    });
    const s = await setup({ plan: deployed, privateKeys });
    await updateServerAddresses(s.deps.paths, (current) => ({
      ...current,
      servers: { data: { ipv4: DATA_IPV4, ipv6: DATA_IPV6 } },
    }));

    const planned = await runProvision(s.deps, { services: s.services, planOnly: true });

    expect(planned.serverHostPlanHashes).toHaveLength(2);
    expect(s.hosts.applies).toEqual([]);
    // In scripts every plan is approved by its own hash, and nothing else is.
    const hashes = [planned.planHash as string, ...(planned.serverHostPlanHashes ?? [])];
    const byHash = new ScriptedApprovalHandler((request) =>
      request.kind === "iac-apply" || request.kind === "host-apply"
        ? hashes.includes(request.planHash ?? "")
        : true,
    );
    const deps = await createTestPhaseDeps({
      root: s.root,
      env: s.deps.env,
      runner: keyscanRunner(),
      approvalHandler: byHash,
    });
    await runProvision(deps, { services: s.services, approveHashes: hashes });

    expect(s.hosts.applies.map((a) => a.host)).toEqual([SERVER_IPV4, DATA_IPV4]);
    expect(byHash.requests.filter((r) => r.kind === "host-apply").map((r) => r.planHash)).toEqual(
      planned.serverHostPlanHashes,
    );
  });

  it("with --plan-only on an extra server its plan replaces, plans nothing for the one that goes", async () => {
    const { plan, privateKeys } = networkedPlan();
    const engine = new FakeEngine({ outputs: splitOutputs() });
    const s = await setup({
      plan: DeployPlanSchema.parse({
        ...plan,
        deployment: { lastApplyAt: DEPLOYED_AT, placement: { db: "data" } },
        tuning: [{ setting: "vm.swappiness", value: 10, server: "data" }],
      }),
      privateKeys,
      engine,
    });
    await updateServerAddresses(s.deps.paths, (current) => ({
      ...current,
      servers: { data: { ipv4: DATA_IPV4, ipv6: DATA_IPV6 } },
    }));
    engine.scenario.changes = [
      {
        address: "module.server_data.hcloud_server.this",
        type: "hcloud_server",
        name: "this",
        provider: "registry.opentofu.org/hetznercloud/hcloud",
        action: "replace",
      },
    ];
    const planned = await runProvision(s.deps, { services: s.services, planOnly: true });
    expect(planned.serverHostPlanHashes).toBeUndefined();
    expect(followingPlans(planned)).toEqual([
      { plan: "the private network's host plans", certain: true },
      { plan: "the host plan that tunes server data", certain: true },
      {
        plan: "the deletion of the servers on demand",
        certain: false,
        when: "if there are any; it couldn't be checked",
      },
    ]);
  });

  it("in a script that names an applied infrastructure plan again, plans afresh rather than applying it twice", async () => {
    const { plan, privateKeys } = networkedPlan();
    const deployed = DeployPlanSchema.parse({
      ...plan,
      deployment: { lastApplyAt: "2026-10-12T08:00:00.000Z", placement: { db: "data" } },
    });
    const engine = new FakeEngine({ outputs: splitOutputs() });
    const s = await setup({ plan: deployed, privateKeys, engine });
    await updateServerAddresses(s.deps.paths, (current) => ({
      ...current,
      servers: { data: { ipv4: DATA_IPV4, ipv6: DATA_IPV6 } },
    }));
    const planned = await runProvision(s.deps, { services: s.services, planOnly: true });
    const infrastructure = planned.planHash as string;
    const approved = [infrastructure];
    const byHash = new ScriptedApprovalHandler((request) =>
      request.kind === "iac-apply" || request.kind === "host-apply"
        ? approved.includes(request.planHash ?? "")
        : true,
    );
    const deps = await createTestPhaseDeps({
      root: s.root,
      env: s.deps.env,
      runner: keyscanRunner(),
      approvalHandler: byHash,
    });
    // Only the infrastructure plan's hash: it is applied, and the run stops at the host plans.
    await expect(
      runProvision(deps, { services: s.services, approveHashes: [infrastructure] }),
    ).rejects.toBeInstanceOf(OpsCrewError);
    const applies = () => s.engine.calls.filter((call) => call === "apply").length;
    expect(applies()).toBe(1);

    // Every hash again, as a script gives them: the applied plan is not applied twice (a real
    // engine refuses a stale saved plan); a fresh plan finds nothing to change.
    approved.push(...(planned.serverHostPlanHashes ?? []));
    engine.scenario.changes = [];
    await runProvision(deps, { services: s.services, approveHashes: [...approved] });
    expect(applies()).toBe(1);
    expect(s.hosts.applies.map((a) => a.host)).toEqual([SERVER_IPV4, DATA_IPV4]);
  });

  it("refuses a live service placed on another server by hand, before anything changes", async () => {
    const { plan, privateKeys } = networkedPlan();
    // db runs on the app's server; plan.yaml was edited to place it on data, without design's move.
    const edited = DeployPlanSchema.parse({
      ...plan,
      deployment: {
        lastApplyAt: "2026-10-12T08:00:00.000Z",
        firstDeployAt: "2026-10-12T09:00:00.000Z",
        placement: { db: "app" },
      },
    });
    const s = await setup({ plan: edited, privateKeys });

    await expect(runProvision(s.deps, { services: s.services })).rejects.toMatchObject({
      message: expect.stringMatching(/places db on server data, but it runs on the app's server/),
      hint: expect.stringContaining("Run `opscrew design`"),
    });
    expect(s.handler.requests).toEqual([]);
    expect(s.engine.calls).toEqual([]);
  });

  /**
   * db moving to data at `step`, with its password on this computer, and the app's settings on the
   * app's server using db's copy on `uses` (`data` when an earlier window switched them and was
   * interrupted): `url` is db's address on data.
   */
  async function movingSetup(step: "started" | "deployed", uses: "app" | "data") {
    const { plan, privateKeys } = networkedPlan();
    const moving = DeployPlanSchema.parse({
      ...plan,
      deployment: {
        lastApplyAt: "2026-10-12T08:00:00.000Z",
        firstDeployAt: "2026-10-12T09:00:00.000Z",
        placement: { db: "app" },
      },
      move: { service: "db", from: "app", to: "data", step, copy: "dump" },
    });
    const s = await setup({ plan: moving, privateKeys });
    const password = randomBytes(16).toString("hex");
    const file = generatedValuesFile(s.deps);
    const kept = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...kept, dbPassword: password }));
    const data = moving.network?.members.find((m) => m.name === "data")?.address;
    const url = `postgresql://app:${password}@${data}:5432/app`;
    const used = uses === "data" ? url : `postgresql://app:${password}@db:5432/app`;
    s.services.remote = (host) =>
      host === SERVER_IPV4
        ? {
            host,
            run: async (command, options) =>
              command === "cat /srv/apps/shop/app.env"
                ? { exitCode: 0, stdout: `DATABASE_URL=${used}\n\n`, stderr: "" }
                : command.includes(".encrypted-env-names")
                  ? { exitCode: 44, stdout: "", stderr: "" }
                  : readyRemote(host).run(command, options),
          }
        : readyRemote(host);
    return { ...s, url };
  }

  it("refuses to go on with a move while a rollback pins the app's deploys, before any change", async () => {
    const s = await movingSetup("deployed", "app");
    const pinned = JSON.stringify({
      "shop/prod": {
        reason: "rollback",
        since: "2026-10-12T10:00:00.000Z",
        image: `sha256:${"ab".repeat(32)}`,
        commit: "c".repeat(40),
      },
    });
    s.github.variables.set(DEPLOY_PAUSED_VARIABLE, pinned);

    await expect(runProvision(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "The deploys of shop/prod are paused since 2026-10-12T10:00:00.000Z: `opscrew rollback` pinned it to ccccccc (sha256:abababababab), and db's move needs the app's deploys. Nothing was changed.",
      hint: "Run `opscrew rollback --resume` first, then `opscrew provision` again.",
    });
    expect(s.handler.requests).toEqual([]);
    expect(s.engine.calls).toEqual([]);
    expect(s.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBe(pinned);
  });

  it("refuses to go on with a move while a credential rotation pauses the app's deploys, before any change", async () => {
    const s = await movingSetup("deployed", "app");
    const rotating = JSON.stringify({
      "shop/prod": { reason: "rotation", since: "2026-10-12T10:00:00.000Z", hash: "a".repeat(64) },
    });
    s.github.variables.set(DEPLOY_PAUSED_VARIABLE, rotating);

    await expect(runProvision(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "The deploys of shop/prod are paused since 2026-10-12T10:00:00.000Z for a credential rotation's window, begun on another computer: `opscrew rotate` with its services, or with `--undo`, ends it there, and db's move needs the app's deploys. Nothing was changed.",
      hint: "Finish or undo the rotation first, then run `opscrew provision` again.",
    });
    expect(s.handler.requests).toEqual([]);
    expect(s.engine.calls).toEqual([]);
    expect(s.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBe(rotating);
  });

  it("stops a move, before any change, when the token may not read the deploy pause", async () => {
    const s = await movingSetup("deployed", "app");
    s.github.getRepoVariable = async () => {
      throw new OpsCrewError("CREDENTIALS_INVALID", "GitHub refused to read the variable.");
    };

    await expect(runProvision(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "CREDENTIALS_INVALID",
    });
    expect(s.handler.requests).toEqual([]);
    expect(s.engine.calls).toEqual([]);
  });

  it("hands a move over once everything else is set up", async () => {
    const s = await movingSetup("started", "app");

    await runProvision(s.deps, { services: s.services });
    // The move waits for the deploy of these files to start db's new copy on data.
    expect(s.deps.reporter.text()).toContain(
      "db moves to server data once the deploy has started its new copy there",
    );
    // Everything before the move is done, and the placement waits for the move.
    expect(s.github.pulls).toHaveLength(1);
    const after = await readArtifact("plan", s.deps.paths.files.plan);
    expect(after.deployment.placement).toEqual({ db: "app" });
    expect(after.move?.step).toBe("started");
  });

  it("records a switch the app's server already made before it stores the settings, even when publishing then fails", async () => {
    const s = await movingSetup("deployed", "data");
    s.github.createPullRequest = async () => {
      throw new Error("GitHub is down");
    };

    await expect(runProvision(s.deps, { services: s.services })).rejects.toThrow();
    expect(s.github.secrets.get("OPSCREW_APP_ENV")).toContain(`DATABASE_URL=${s.url}`);
    const after = await readArtifact("plan", s.deps.paths.files.plan);
    expect(after.move?.step).toBe("switched");
  });

  it("records the switch from a plan that still says started, as committed", async () => {
    const s = await movingSetup("started", "data");
    await runProvision(s.deps, { services: s.services });
    expect(s.github.secrets.get("OPSCREW_APP_ENV")).toContain(`DATABASE_URL=${s.url}`);
    const after = await readArtifact("plan", s.deps.paths.files.plan);
    expect(after.move?.step).toBe("switched");
  });

  it("doesn't record the switch when the new settings can't be stored in GitHub", async () => {
    const s = await movingSetup("deployed", "data");
    s.github.setActionsSecret = async () => {
      throw new OpsCrewError("COMMAND_FAILED", "GitHub is down.");
    };
    await expect(runProvision(s.deps, { services: s.services })).rejects.toThrow(/GitHub is down/);
    const after = await readArtifact("plan", s.deps.paths.files.plan);
    expect(after.move?.step).toBe("deployed");
  });

  it("sets up an extra server the user owns with its own host plan, kept as that server's setup", async () => {
    const { plan, privateKeys } = networkedPlan("own");
    const s = await ownExtraSetup(plan, privateKeys);
    const { own } = s;

    await runProvision(s.deps, { services: s.services });

    expect(titles(s, "host-apply")).toEqual([
      expect.stringMatching(/^Apply the host plan to server data \(\d+ changes\)$/),
      expect.stringMatching(/^Apply the private network's host plan to server app /),
      expect.stringMatching(/^Apply the private network's host plan to server data /),
    ]);
    // The own-server setup, as root over the admin login; then its network with sshd's own port.
    const [setupPlan, networkPlan] = own.applies.map((a) => a.plan);
    expect(stepOf(setupPlan as HostPlan, "sshd")).toBeDefined();
    expect(stepOf(networkPlan as HostPlan, "network")?.params.sshPort).toBe(2222);
    expect(own.applies[1]?.options.rootImage).toBeUndefined();

    // Its last setup plan is kept per server, never as the app's server's approval.
    const kept = await lastServerSetup(s.deps, "data");
    expect(kept && hostPlanHash(kept)).toBe(hostPlanHash(setupPlan as HostPlan));
    const after = await readArtifact("plan", s.deps.paths.files.plan);
    expect(after.approvals.map((a) => a.planHash)).not.toContain(
      hostPlanHash(setupPlan as HostPlan),
    );

    // The deploy reaches it on its login's port, its host key under `[host]:port`.
    expect(s.github.secrets.get("OPSCREW_SERVER_DATA_HOST")).toBe(OWN_IPV4);
    expect(s.github.secrets.get("OPSCREW_SERVER_DATA_KNOWN_HOSTS")).toBe(
      `[${OWN_IPV4}]:2222 ssh-ed25519 ${ED25519}\n`,
    );
    const workflow = await readFile(join(s.root, ".github/workflows/opscrew-deploy.yml"), "utf8");
    expect(workflow).toContain("2222");
  });

  it("opens no web ports on an extra server the user owns, and something on port 80 there is no conflict", async () => {
    const { plan, privateKeys } = networkedPlan("own");
    const s = await ownExtraSetup(plan, privateKeys, {
      listeners: [
        { proto: "tcp", address: "0.0.0.0", port: 2222, process: "sshd" },
        { proto: "tcp", address: "0.0.0.0", port: 80, process: "nginx" },
      ],
      firewall: {
        ufw: "active",
        ufwRules: [{ rule: "allow 80/tcp", comment: null }],
        ufwDefaults: { incoming: "deny", outgoing: "allow", routed: "disabled" },
        foreign: [],
      },
    });

    await runProvision(s.deps, { services: s.services });

    const setupPlan = s.own.applies[0]?.plan as HostPlan;
    expect(setupPlan.findings).toEqual([]);
    expect(stepOf(setupPlan, "ufw")?.params).toMatchObject({ webRules: "" });
    expect(stepOf(setupPlan, "ufw")?.title).not.toContain("HTTP");
  });

  it("gives an extra server the user owns the scheduled check's key, as root, once", async () => {
    const { plan, privateKeys } = networkedPlan("own");
    const checked = DeployPlanSchema.parse({
      ...plan,
      observability: { check: { enabled: true } },
    });
    const s = await ownExtraSetup(checked, privateKeys);

    await runProvision(s.deps, { services: s.services });

    expect(titles(s, "host-apply")).toContain(
      "Let the scheduled check of acme/shop read the disk of server data with its own key",
    );
    const step = s.own.applies.flatMap((a) => a.plan.steps).find((st) => st.id === "check-key");
    expect(step?.params).toMatchObject({ repository: "acme/shop", runAs: "root" });

    // Once the server lists the repository's check key, no step is planned for it.
    s.own.facts = {
      ...s.own.facts,
      deployUser: {
        groups: ["deploy", "docker"],
        keys: s.own.facts.deployUser?.keys ?? [],
        checkKeys: ["acme/shop"],
      },
    };
    s.github.openPull = OPEN_PULL;
    s.handler.requests.length = 0;
    await runProvision(s.deps, { services: s.services });
    const again = titles(s, "host-apply").filter((title) => title.includes("scheduled check"));
    expect(again.filter((title) => title.includes("server data"))).toEqual([]);
  });

  it("puts Portainer on the own app server's private address once the network is up there", async () => {
    const { plan, privateKeys, prefix } = withLaptop(withPortainer(ownPlan()), ["app"]);
    const s = await ownAppSetup(plan, privateKeys);
    const planned = await runProvision(s.deps, {
      services: s.services,
      hostKey: ED25519_FINGERPRINT,
      planOnly: true,
    });
    expect(followingPlans(planned)).toContainEqual({
      plan: "the host plan that puts Portainer's web UI on your server's private address",
      certain: true,
    });
    const privatePort = `${prefix}.1:9443:9443`;
    const portainerCompose = (hostPlan: HostPlan | undefined) =>
      String(hostPlan && stepOf(hostPlan, "portainer")?.params.composeFinal);

    await runProvision(s.deps, { services: s.services, hostKey: ED25519_FINGERPRINT });

    // The setup comes first, without the private address the network plan after it brings up.
    const [setupPlan, networkPlan] = s.own.applies.map((a) => a.plan);
    expect(portainerCompose(setupPlan)).not.toContain(privatePort);
    expect(stepOf(networkPlan as HostPlan, "network")).toBeDefined();
    expect(s.deps.reporter.text()).toContain(
      "Portainer's web UI goes on your server's private address at the next `opscrew provision`",
    );

    // Once the server has the network's interface, the next run publishes it there.
    const member = plan.network?.members.find((m) => m.name === "app");
    s.own.facts = HostFactsSchema.parse({
      ...s.own.facts,
      network: {
        dropIn: null,
        interfaces: [
          {
            name: "wg-opscrew0",
            config: "0".repeat(64),
            publicKey: member?.publicKey ?? "",
            enabled: true,
            active: true,
            addresses: [`${prefix}.1/24`],
            peers: [],
          },
        ],
        filterUnit: null,
        filters: [],
      },
    });
    s.ownEngine.changes = [];
    s.github.openPull = OPEN_PULL;
    await runProvision(s.deps, { services: s.services });
    const last = s.own.applies.filter((a) => stepOf(a.plan, "portainer") !== undefined).at(-1);
    expect(portainerCompose(last?.plan)).toContain(privatePort);
  });

  it("lets the devices reach the app server's dashboards on its private address, through the filter", async () => {
    const { plan, privateKeys, prefix } = withLaptop(withPortainer(splitPlan()), []);
    const s = await setup({ plan, privateKeys });

    await runProvision(s.deps, { services: s.services });

    const [app] = s.hosts.applies.map((a) => a.plan);
    const filter = stepOf(app as HostPlan, "network-filter");
    expect(filter?.title).toContain("TCP port 9443");
    expect(filter?.reason).toContain(`9443 from ${prefix}.100`);
  });

  it("gives an extra cloud server the check's key at its first boot under the user's own app server", async () => {
    const { plan: networked, privateKeys } = withLaptop(splitPlan({ app: "own" }), ["app"]);
    const plan = DeployPlanSchema.parse({
      ...networked,
      observability: { check: { enabled: true } },
    });
    const s = await ownAppSetup(plan, privateKeys, {
      ...publicOutputs(),
      extra_servers: { data: { ipv4: DATA_IPV4, ipv6: DATA_IPV6, id: "4712", name: "shop-data" } },
    });

    await runProvision(s.deps, { services: s.services, hostKey: ED25519_FINGERPRINT });

    const infra = join(s.root, plan.infra.dir);
    const main = await readFile(join(infra, "main.tf"), "utf8");
    const module = main.slice(main.indexOf('module "server_data"'));
    expect(module.slice(0, module.indexOf("\n}\n"))).toContain("check_key_line");
    const tfvars = JSON.parse(await readFile(join(infra, "terraform.tfvars.json"), "utf8"));
    expect(tfvars.check_key_line).toContain("acme/shop");
    expect(s.github.secrets.get("OPSCREW_SERVER_DATA_HOST")).toBe(DATA_IPV4);
  });

  it("refuses before any change when the token of an extra server's provider is missing", async () => {
    const split = splitPlan();
    const { plan, privateKeys } = withLaptop(
      {
        ...split,
        servers: [
          {
            name: "data",
            target: {
              provider: "digitalocean",
              mode: "vps-compose",
              location: "fra1",
              serverType: "s-1vcpu-2gb",
              image: "ubuntu-24-04-x64",
              backups: false,
            },
          },
        ],
      },
      [],
    );
    const s = await setup({ plan, privateKeys });
    for (const name of providerProfile("digitalocean").tokenVars) delete s.deps.env[name];

    await expect(runProvision(s.deps, { services: s.services })).rejects.toThrow(/DigitalOcean/);
    expect(s.handler.requests).toEqual([]);
    expect(s.engine.calls).toEqual([]);
  });

  /** MongoDB on `data`, the user's own extra server, with `own` over its facts. */
  const mongoOnData = async (own: Partial<HostFacts>) => {
    const base = splitPlan({ data: "own" });
    const mongo = {
      ...base,
      services: [
        ...base.services,
        {
          kind: "mongodb",
          version: "8.0",
          memoryMb: 512,
          reason: "The app uses mongoose.",
          licence: "SSPL-1.0",
          server: "data",
        },
      ],
    } as Omit<DeployPlan, "network">;
    const facts = { data: { udpPortsInUse: [], wireguardInterfaces: [] } };
    const { network, privateKeys } = allocateNetwork(mongo, facts, testKeyMaker("mongo"));
    const plan = withNetwork(mongo, network);
    return { plan, s: await ownExtraSetup(plan, privateKeys, own) };
  };

  it.each<[string, Partial<HostFacts>, string]>([
    [
      "whose CPU lacks AVX",
      { avx: false },
      "Server data's CPU lacks AVX, which MongoDB needs on x86 since version 5, so the service mongodb could not start there. Nothing was changed.",
    ],
    [
      "whose kernel MongoDB refuses",
      { kernel: { release: "6.19.3" } },
      "Server data runs the Linux kernel 6.19.3. MongoDB doesn't start on Linux 6.19.0 to 7.0.13, so the service mongodb could not start there. Nothing was changed.",
    ],
  ])(
    "stops before any change when MongoDB goes on an extra server %s",
    async (_case, own, message) => {
      const { s } = await mongoOnData(own);

      await expect(runProvision(s.deps, { services: s.services })).rejects.toThrow(message);
      expect(s.handler.requests).toEqual([]);
      expect(s.own.applies).toEqual([]);
    },
  );

  it("replaces the deploy key on an extra server whose updated kernel stopped MongoDB", async () => {
    const { plan, s } = await mongoOnData({ kernel: { release: "6.19.3" } });
    const deployKey = (await ensureDeployKey(s.deps.paths, s.deps.redactor)).publicKeyOpenSsh;
    await ownHostPlans(s.deps, plan, "opscrew rotate deploy-key", { provision: s.services })({
      server: "data",
      deployKey,
    });
    expect(s.own.applies).toHaveLength(1);
    expect(s.own.facts.deployUser?.keys).toEqual([deployKey]);
  });

  /**
   * The deployed split plan without server `data`, whose state, address, deploy secrets and
   * protection the last run left (`RemovalEngine`).
   */
  async function removalSetup(engine = new RemovalEngine(), networked = networkedPlan()) {
    const { plan: split, privateKeys } = networked;
    const { servers: _servers, network: _network, ...rest } = split;
    const basePlan = DeployPlanSchema.parse({
      ...rest,
      services: split.services.map(({ server: _server, ...service }) => service),
      deployment: { lastApplyAt: "2026-10-12T08:00:00.000Z" },
    });
    const plan =
      basePlan.gameServer?.runtime === "linuxgsm"
        ? DeployPlanSchema.parse({
            ...basePlan,
            deployment: {
              ...basePlan.deployment,
              provisionedPlanSha256: provisionedPlanSha256(basePlan, "0.2.18"),
              provisionedBy: "0.2.18",
            },
          })
        : basePlan;
    const s = await setup({ plan, privateKeys, engine });
    await writeFakeState(s.deps.paths);
    await updateServerAddresses(s.deps.paths, (current) => ({
      ...current,
      servers: { data: { ipv4: DATA_IPV4 } },
    }));
    // The last run stored the server's deploy secrets.
    await mkdir(dirname(s.deps.paths.files.deploySecrets), { recursive: true });
    const names = ["OPSCREW_SERVER_DATA_HOST", "OPSCREW_SERVER_DATA_KNOWN_HOSTS"];
    await writeFile(
      s.deps.paths.files.deploySecrets,
      JSON.stringify({ host: SERVER_IPV4, repo: "acme/shop", names }),
    );
    for (const name of names) s.github.secrets.set(name, DATA_IPV4);
    // The root as the last run left it still declares the server's protection.
    const dir = join(s.root, plan.infra.dir);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "variables.tf"),
      'variable "data_delete_protection" {\n  type    = bool\n  default = true\n}\n',
    );
    return { ...s, engine };
  }

  it("deletes an extra cloud server the plan no longer lists only with its name typed, its protection lifted first", async () => {
    const s = await removalSetup();
    const { engine } = s;

    // A run that applies nothing cannot lift the protection its deletion needs: it stops first,
    // and names the script's way.
    const refusal = runProvision(s.deps, { services: s.services, planOnly: true });
    await expect(refusal).rejects.toThrow(
      /Server data is no longer in servers, so the next plan deletes it/,
    );
    await expect(refusal).rejects.toMatchObject({
      hint: expect.stringContaining(
        "In a script, run `opscrew provision --confirm shop-data --yes`: it lifts the protection, then plans the deletion",
      ),
    });
    expect(s.handler.requests).toEqual([]);

    await runProvision(s.deps, { services: s.services });

    const iac = s.handler.requests.filter((r) => r.kind === "iac-apply");
    expect(iac.map((r) => r.title)).toEqual([
      "Lift delete protection on shop-data",
      expect.stringContaining("Apply the infrastructure plan"),
    ]);
    // The protection is lifted before any file is written, with the server's variable.
    expect(s.handler.requests.map((r) => r.kind).indexOf("repo-write")).toBe(1);
    expect(engine.vars[0]).toEqual({ data_delete_protection: "false" });
    expect(iac[1]).toMatchObject({ allowDestroy: true, confirmPhrase: "shop-data" });
    expect(iac[1]?.details).toContain(
      "Server data is no longer in servers in opscrew/plan.yaml, so this plan deletes it (shop-data)",
    );
    // Both approvals are on record in the plan, the lift's too.
    const recorded = await readArtifact("plan", s.deps.paths.files.plan);
    expect(recorded.approvals.map((a) => a.planHash)).toEqual(
      expect.arrayContaining([iac[0]?.planHash, iac[1]?.planHash]),
    );
    // Gone from the state, it is forgotten on this computer too, and so are its deploy secrets.
    expect((await readServerAddresses(s.deps.paths)).servers).toBeUndefined();
    expect(s.handler.requests.find((r) => r.kind === "github-secrets")?.details).toContain(
      "Deleted, since the deploy no longer reads them (names only):\n  OPSCREW_SERVER_DATA_HOST\n  OPSCREW_SERVER_DATA_KNOWN_HOSTS",
    );
    expect(s.github.secrets.has("OPSCREW_SERVER_DATA_HOST")).toBe(false);
  });

  it("deletes server data of a native game once nothing runs there, with its name typed (093)", async () => {
    // The game's database is gone from the plan, and `data` with it.
    const { plan, privateKeys } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
    const s = await removalSetup(new RemovalEngine(), {
      plan: { ...plan, services: [] },
      privateKeys,
    });
    await runProvision(s.deps, {
      services: { ...s.services, own: { host: s.hosts.adapter } },
    });
    const iac = s.handler.requests.filter((r) => r.kind === "iac-apply");
    expect(iac.map((r) => r.title)).toEqual([
      "Lift delete protection on shop-data",
      expect.stringContaining("Apply the infrastructure plan"),
    ]);
    expect(iac[1]).toMatchObject({ allowDestroy: true, confirmPhrase: "shop-data" });
    expect((await readServerAddresses(s.deps.paths)).servers).toBeUndefined();
  });

  it("in a script, lifts the protection its --confirm names cover, then only plans the deletion that --approve applies", async () => {
    const s = await removalSetup();
    const { engine } = s;

    // The script's --confirm run: the lift, approved by its hash, then the deletion planned only.
    const planned = await runProvision(s.deps, {
      services: s.services,
      planOnly: true,
      liftConfirmedBy: ["shop-data"],
    });
    expect(titles(s, "iac-apply")).toEqual(["Lift delete protection on shop-data"]);
    const lift = s.handler.requests.find((r) => r.kind === "iac-apply");
    expect(lift?.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(lift !== undefined && isRemovalLiftRequest(lift)).toBe(true);
    expect(engine.vars).toEqual([{ data_delete_protection: "false" }, undefined]);
    expect(planned.applied).toBe(false);
    expect(planned.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(planned.planHash).not.toBe(lift?.planHash);
    expect(s.deps.audit.entries).toContainEqual(
      expect.objectContaining({
        action: "iac-apply",
        target: lift?.planHash,
        decision: "approved",
      }),
    );
    const recorded = await readArtifact("plan", s.deps.paths.files.plan);
    expect(recorded.approvals.map((a) => a.planHash)).toContain(lift?.planHash);

    // The protection is off, so --plan-only plans the deletion again, and lifts nothing.
    const again = await runProvision(s.deps, { services: s.services, planOnly: true });
    expect(again.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(titles(s, "iac-apply")).toEqual(["Lift delete protection on shop-data"]);

    // --approve applies the deletion, typed by name, and lifts nothing.
    const before = s.handler.requests.length;
    await runProvision(s.deps, { services: s.services, approveHashes: [again.planHash ?? ""] });
    const iac = s.handler.requests.slice(before).filter((r) => r.kind === "iac-apply");
    expect(iac).toEqual([
      expect.objectContaining({
        planHash: again.planHash,
        allowDestroy: true,
        confirmPhrase: "shop-data",
      }),
    ]);
    expect(engine.vars.slice(2).every((vars) => vars === undefined)).toBe(true);
    expect((await readServerAddresses(s.deps.paths)).servers).toBeUndefined();
  });

  it("refuses a lift plan that also turns off the app's server's protection", async () => {
    const s = await removalSetup(new RemovalEngine(["module.server.hcloud_server.this"]));
    const refusal = runProvision(s.deps, {
      services: s.services,
      planOnly: true,
      liftConfirmedBy: ["shop-data"],
    });
    await expect(refusal).rejects.toThrow(
      "Lifting the delete protection on shop-data would also change other things",
    );
    await expect(refusal).rejects.toMatchObject({
      message: expect.stringContaining("update module.server.hcloud_server.this"),
    });
    expect(s.handler.requests).toEqual([]);
    expect(s.engine.calls).not.toContain("apply");
  });

  it("in a script, refuses before any plan when --confirm misses a server the lift covers", async () => {
    const s = await removalSetup();
    const refusal = runProvision(s.deps, {
      services: s.services,
      planOnly: true,
      liftConfirmedBy: ["shop"],
    });
    await expect(refusal).rejects.toThrow(
      "Lifting the delete protection on shop-data needs its name confirmed, so nothing was changed.",
    );
    await expect(refusal).rejects.toMatchObject({
      hint: expect.stringContaining("with --confirm shop-data added"),
    });
    expect(s.engine.vars).toEqual([]);
    expect(s.handler.requests).toEqual([]);
  });

  it.each([
    ["an app", () => testPlan({ deployed: true })],
    [
      "a native game (093)",
      () => {
        const { plan } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
        const { servers: _servers, network: _network, ...rest } = plan;
        const deployment = testPlan({ deployed: true }).deployment;
        const base = DeployPlanSchema.parse({ ...rest, services: [], deployment });
        return DeployPlanSchema.parse({
          ...base,
          deployment: {
            ...base.deployment,
            provisionedPlanSha256: provisionedPlanSha256(base, "0.2.18"),
            provisionedBy: "0.2.18",
          },
        });
      },
    ],
  ])(
    "takes %s off an extra server the user owns that the plan no longer lists, with its name typed",
    async (_what, planOf) => {
      const own = new FakeHostServer();
      const s = await setup({
        plan: planOf(),
        privateKeys: {},
        engine: new FakeEngine(),
        services: { own: { host: own } },
      });
      own.facts = preparedServerFacts(s.deps.paths.projectId);
      await updateServerAddresses(s.deps.paths, (current) => ({
        ...current,
        servers: { old: { ipv4: OWN_IPV4 } },
        ownServers: {
          old: {
            host: OWN_IPV4,
            port: 22,
            user: "root",
            agent: true,
            hostKey: ED25519_FINGERPRINT,
          },
        },
      }));

      // The game's own step goes to the game host, the removal to the user's server.
      const on = (host: string) => (host === SERVER_IPV4 ? s.hosts.adapter : own);
      const services: ProvisionServices = {
        ...s.services,
        own: {
          host: {
            inspect: (remote) => on(remote.host).inspect(remote),
            apply: (remote, hostPlan, options) => on(remote.host).apply(remote, hostPlan, options),
          },
        },
      };
      // Settings only a newer OpsCrew knows would be left behind: refused before any change (106).
      const { facts } = own;
      own.facts = { ...facts, tuning: { ...freshTuning(), unknown: ["net.core.busy_poll"] } };
      await expect(runProvision(s.deps, { services })).rejects.toThrow(
        /can't take server old out yet, so it removed nothing from it\..*net\.core\.busy_poll/,
      );
      expect(own.applies).toEqual([]);
      own.facts = facts;
      await runProvision(s.deps, { services });

      const removal = s.handler.requests.filter(
        (r) => r.kind === "host-apply" && r.title.includes("server old"),
      );
      expect(removal.map((r) => r.title)).toEqual([
        "Remove shop from server old (its data stays)",
        "Undo OpsCrew's settings on server old",
      ]);
      for (const request of removal) {
        expect(request).toMatchObject({ allowDestroy: true, confirmPhrase: "old" });
      }
      expect(own.applies.map((a) => a.plan.purpose)).toEqual(["teardown", "undo"]);
      const record = await readServerAddresses(s.deps.paths);
      expect(record.ownServers).toBeUndefined();
      expect(record.servers).toBeUndefined();
    },
  );

  describe("with public SSH closed", () => {
    /**
     * {@link setup} for the split plan with public SSH closed, deploys on the server's runner and
     * this computer the device `laptop`, after earlier runs pinned the host keys at the public
     * addresses. `tcpConnect` answers only on the private addresses (or nowhere: `offline`), and
     * lists the addresses it was asked for. With `data: "own"`, `data` is the user's own server (a
     * fresh Ubuntu answering SSH on 2222), its login and host key on this computer.
     */
    async function closedSetup(o: { offline?: boolean; data?: "cloud" | "own" } = {}) {
      const own = o.data === "own";
      const {
        plan: open,
        privateKeys,
        prefix,
      } = withLaptop(splitPlan({ data: o.data ?? "cloud" }), own ? ["data"] : []);
      const plan = DeployPlanSchema.parse({
        ...open,
        environment: { ...open.environment, runner: "server" },
        security: { ...open.security, sshAllowedCidrs: [] },
        network: { ...open.network, publicSsh: false },
      });
      // The cloud firewalls lose their SSH rule: the plan's only change.
      const planJson = planJsonFor();
      for (const resource of planJson.planned_values.root_module.child_modules[0]?.resources ??
        []) {
        const values = resource.values as { rule?: { port: string }[] };
        values.rule = values.rule?.filter((rule) => rule.port !== "22");
      }
      const firewall: ResourceChange = {
        address: "module.server.hcloud_firewall.this",
        type: "hcloud_firewall",
        name: "this",
        provider: "hcloud",
        action: "update",
      };
      const { extra_servers: _data, ...appOnly } = splitOutputs();
      const tried: string[] = [];
      // Every address the first-boot (cloud-init) check ran at.
      const firstBoot: string[] = [];
      let clock = 0;
      const s = await setup({
        plan,
        privateKeys,
        engine: new FakeEngine({
          outputs: own ? appOnly : splitOutputs(),
          changes: [firewall],
          planJson,
        }),
        services: {
          tcpConnect: async (host) => {
            tried.push(host);
            return o.offline !== true && host !== SERVER_IPV4 && host !== DATA_IPV4;
          },
          sleep: async (ms) => {
            clock += ms;
          },
          now: () => clock,
          runnerHost: new FakeCloudRunnerHost(),
          runnerGitHub: new FakeRunnerGitHub(),
          remote: (host) => {
            const shell = readyRemote(host);
            return {
              host,
              run: async (command, options) => {
                if (command.includes("/var/lib/opscrew-ready")) firstBoot.push(host);
                return shell.run(command, options);
              },
            };
          },
          ...(own ? { own: { host: new FakeHostServer(ownDataFacts()) } } : {}),
        },
      });
      const ownData = {
        servers: { data: { ipv4: OWN_IPV4 } },
        ownServers: {
          data: {
            host: OWN_IPV4,
            port: 2222,
            user: "root",
            agent: true,
            hostKey: ED25519_FINGERPRINT,
          },
        },
      };
      await updateServerAddresses(s.deps.paths, (current) => ({
        ...current,
        deployment: { ipv4: SERVER_IPV4, ipv6: SERVER_IPV6 },
        thisDevice: "laptop",
        ...(own ? ownData : { servers: { data: { ipv4: DATA_IPV4, ipv6: DATA_IPV6 } } }),
      }));
      for (const host of own ? [SERVER_IPV4] : [SERVER_IPV4, DATA_IPV4]) {
        await writeKnownHost(s.deps.paths.files.knownHosts, host, [
          { type: "ssh-ed25519", key: ED25519 },
        ]);
      }
      return { ...s, prefix, tried, firstBoot, elapsed: () => clock };
    }

    it("waits for and pins each server on its private address, where the deploy reaches it", async () => {
      const s = await closedSetup();

      await runProvision(s.deps, { services: s.services });

      // Each server is awaited on the network only: the public addresses no longer answer SSH.
      expect(s.tried).toEqual([`${s.prefix}.1`, `${s.prefix}.2`]);
      // Their first-boot checks go there too.
      expect(s.firstBoot).toEqual([`${s.prefix}.1`, `${s.prefix}.2`]);
      expect(s.firstBoot).not.toContain(SERVER_IPV4);
      expect(s.firstBoot).not.toContain(DATA_IPV4);
      const text = s.deps.reporter.text();
      expect(text).toContain(
        `Waiting for the server at ${s.prefix}.1 to accept SSH over the app's private network`,
      );
      expect(text).toContain(
        `Waiting for the server data at ${s.prefix}.2 to accept SSH over the app's private network`,
      );
      // The keys pinned earlier, under the private addresses too; none read again publicly.
      const pinned = await readFile(s.deps.paths.files.knownHosts, "utf8");
      expect(pinned).toContain(`${s.prefix}.1 ssh-ed25519 ${ED25519}`);
      expect(pinned).toContain(`${s.prefix}.2 ssh-ed25519 ${ED25519}`);
      const { calls } = s.deps.runner as ScriptedRunner;
      expect(calls.filter((call) => call.command === "ssh-keyscan")).toEqual([]);
      // The deploy reaches the extra server at its private address, with the key named there.
      expect(s.github.secrets.get("OPSCREW_SERVER_DATA_KNOWN_HOSTS")).toBe(
        `${s.prefix}.2 ssh-ed25519 ${ED25519}\n`,
      );
      expect(s.github.secrets.has("OPSCREW_SERVER_DATA_HOST")).toBe(false);
    });

    it("gives the deploy an extra server the user owns at its private address, as this run reached it", async () => {
      const s = await closedSetup({ data: "own" });

      await runProvision(s.deps, { services: s.services });

      expect(s.github.secrets.get("OPSCREW_SERVER_DATA_KNOWN_HOSTS")).toBe(
        `[${s.prefix}.2]:2222 ssh-ed25519 ${ED25519}\n`,
      );
    });

    it("says this computer's tunnel looks down when a server doesn't answer on the network", async () => {
      const s = await closedSetup({ offline: true });

      const error = await runProvision(s.deps, { services: s.services }).catch((e: unknown) => e);

      expect(error).toMatchObject({
        code: "COMMAND_FAILED",
        message: `OpsCrew could not reach server app at its private address ${s.prefix}.1. Public SSH is closed, so OpsCrew connects over the app's private network, and this computer's tunnel (device laptop) looks down.`,
      });
      expect((error as OpsCrewError).hint).toContain("`sudo wg show`");
      expect(s.tried.every((host) => host === `${s.prefix}.1`)).toBe(true);
      // The server exists, so the wait over the network is short: 30 seconds, not 5 minutes.
      expect(s.elapsed()).toBe(30_000);
    });
  });

  describe("opening public SSH again", () => {
    const ALLOWED = ["198.51.100.0/24", "2001:db8::/32"];

    /** What inspection reads on a server OpsCrew created with public SSH closed: ufw on, SSH on the network only. */
    function closedFacts(): HostFacts {
      const facts = freshFacts({ user: "deploy", privilege: "docker" });
      return HostFactsSchema.parse({
        ...facts,
        firewall: {
          ...facts.firewall,
          ufw: "active",
          ufwRules: [
            {
              rule: "allow in on wg-opscrew0 to any port 22 proto tcp",
              comment: "opscrew-network",
            },
          ],
        },
        network: { dropIn: null, interfaces: [], filterUnit: null, filters: [] },
      });
    }

    /**
     * The split plan, deployed, with public SSH closed (the allow-list kept), deploys on the
     * server's runner and this computer the device `laptop`, the host keys pinned at the public
     * addresses. The cloud firewalls drop SSH at the public addresses until the infrastructure
     * apply opens it (`openedByHand`: the user opened it in the provider's console already), and
     * the private addresses answer only while this computer's tunnel is up (`tunnel`, default on).
     * With `tunnelDeleted`, the plan also deletes a Cloudflare Tunnel, whose connector's removal
     * goes first. With `data: "own"`, `data` is the user's own server (SSH on 2222), whose firewall
     * drops public SSH until its host plan opens it. Every SSH connection and wait is listed with its
     * stage: before provision (`secure`), in
     * provision before its infrastructure apply (`provision`), or after it (`applied`).
     */
    async function openingSetup(
      o: {
        tunnel?: boolean;
        openedByHand?: boolean;
        tunnelDeleted?: boolean;
        data?: "cloud" | "own";
      } = {},
    ) {
      const own = o.data === "own";
      const {
        plan: open,
        privateKeys,
        prefix,
      } = withLaptop(splitPlan({ data: o.data ?? "cloud" }), own ? ["data"] : []);
      const plan = DeployPlanSchema.parse({
        ...open,
        environment: { ...open.environment, runner: "server" },
        security: { ...open.security, sshAllowedCidrs: [] },
        network: { ...open.network, publicSsh: false, publicSshAllowedCidrs: ALLOWED },
        deployment: { ...open.deployment, lastApplyAt: DEPLOYED_AT, placement: { db: "data" } },
      });
      // The cloud firewalls get their SSH rule back, for the kept allow-list: the plan's only change.
      const planJson = planJsonFor();
      for (const resource of planJson.planned_values.root_module.child_modules[0]?.resources ??
        []) {
        const values = resource.values as { rule?: { port: string; source_ips: string[] }[] };
        for (const rule of values.rule ?? []) if (rule.port === "22") rule.source_ips = ALLOWED;
      }
      const { extra_servers: _data, ...appOnly } = splitOutputs();
      const engine = new FakeEngine({
        outputs: own ? appOnly : splitOutputs(),
        changes: [
          {
            address: "module.server.hcloud_firewall.this",
            type: "hcloud_firewall",
            name: "this",
            provider: "hcloud",
            action: "update",
          },
          ...(o.tunnelDeleted === true
            ? [
                {
                  address: "module.portainer_tunnel.cloudflare_zero_trust_tunnel_cloudflared.this",
                  type: "cloudflare_zero_trust_tunnel_cloudflared",
                  name: "this",
                  provider: "cloudflare",
                  action: "delete" as const,
                },
              ]
            : []),
        ],
        planJson,
      });
      const applied = () => engine.calls.includes("apply");
      let provisioning = false;
      /** The own server's `public-ssh` host plan was applied. */
      let dataOpened = false;
      const reached: { host: string; stage: "secure" | "provision" | "applied" }[] = [];
      /** True when SSH answers at `host` now. */
      const answers = (host: string): boolean => {
        const stage = applied() ? "applied" : provisioning ? "provision" : "secure";
        reached.push({ host, stage });
        if (host === OWN_IPV4) return o.openedByHand === true || dataOpened;
        if (host === SERVER_IPV4 || host === DATA_IPV4) return o.openedByHand === true || applied();
        return o.tunnel !== false;
      };
      const timedOut = (host: string) => ({
        exitCode: 255,
        stdout: "",
        stderr: `ssh: connect to host ${host} port 22: Connection timed out`,
      });
      // This computer's own ssh logins (the host plans' checks), behind the same firewalls.
      const keyscan = keyscanRunner();
      const runner = new ScriptedRunner(async (command, args, options) => {
        const host = args.find((arg) => arg.includes("@"))?.split("@")[1];
        if (command === "ssh" && host !== undefined && !answers(host)) return timedOut(host);
        return keyscan.run(command, args, options);
      });
      const runnerHost = new FakeCloudRunnerHost();
      /** Where the tunnel connector's removal was applied. */
      const connector: string[] = [];
      const applyHost = async (remote: RemoteExec, p: HostPlan, options: ApplyOptions) => {
        if (options.approvedHash !== hostPlanHash(p)) throw new Error("host plan hash mismatch");
        connector.push(remote.host);
        return { applied: p.steps.map((step) => step.id), skipped: [] };
      };
      // Provision passes its services on to the connector's removal, which reads `applyHost`.
      const services: ProvisionServices & Pick<PortainerServices, "applyHost"> = {
        tcpConnect: async (host) => answers(host),
        runnerHost: { inspect: inspectRunners, apply: runnerHost.apply },
        runnerGitHub: new FakeRunnerGitHub(),
        remote: (host) => ({
          host,
          run: async (command, options) =>
            answers(host) ? readyRemote(host).run(command, options) : timedOut(host),
        }),
        applyHost,
      };
      // The user's own server, whose every inspection and apply says where it was reached.
      const ownHost = new FakeHostServer(ownDataFacts());
      const ownServices: ProvisionServices = {
        own: {
          host: {
            inspect: async (remote) => {
              if (!answers(remote.host)) throw new Error(timedOut(remote.host).stderr);
              return ownHost.inspect(remote);
            },
            apply: (remote, p, options) => ownHost.apply(remote, p, options),
          },
        },
      };
      const s = await setup({
        plan,
        privateKeys,
        engine,
        runner,
        services: { ...services, ...(own ? ownServices : {}) },
      });
      const ownLogin = {
        host: OWN_IPV4,
        port: 2222,
        user: "root",
        agent: true as const,
        hostKey: ED25519_FINGERPRINT,
      };
      await updateServerAddresses(s.deps.paths, (current) => ({
        ...current,
        deployment: { ipv4: SERVER_IPV4, ipv6: SERVER_IPV6 },
        ...(own
          ? { servers: { data: { ipv4: OWN_IPV4 } }, ownServers: { data: ownLogin } }
          : { servers: { data: { ipv4: DATA_IPV4, ipv6: DATA_IPV6 } } }),
        thisDevice: "laptop",
      }));
      for (const host of [SERVER_IPV4, own ? `[${OWN_IPV4}]:2222` : DATA_IPV4]) {
        await writeKnownHost(s.deps.paths.files.knownHosts, host, [
          { type: "ssh-ed25519", key: ED25519 },
        ]);
      }
      /** The `public-ssh` host plans' adapter: what each server's inspection read, by address. */
      const inspected: string[] = [];
      const hostApplies: string[] = [];
      const secure = {
        host: {
          async inspect(remote: RemoteExec) {
            inspected.push(remote.host);
            // The user's own server is reached as its admin, here root.
            return own && remote.host === `${prefix}.2`
              ? { ...closedFacts(), user: "root", privilege: "root" as const }
              : closedFacts();
          },
          async apply(remote: RemoteExec, p: HostPlan, options: ApplyOptions) {
            if (options.approvedHash !== hostPlanHash(p))
              throw new Error("host plan hash mismatch");
            hostApplies.push(remote.host);
            if (own && remote.host === `${prefix}.2`) dataOpened = true;
            return { applied: p.steps.map((step) => step.id), skipped: [] };
          },
        },
        provision: (deps: PhaseDeps, options: ProvisionOptions) => {
          provisioning = true;
          return runProvision(deps, { ...options, services: s.services });
        },
      };
      /** The addresses reached at `stage`, in order. */
      const at = (stage: (typeof reached)[number]["stage"]) =>
        reached.filter((r) => r.stage === stage).map((r) => r.host);
      return { ...s, plan, prefix, secure, inspected, hostApplies, connector, at };
    }

    it("reaches the servers over the private network until the apply opens the cloud firewalls", async () => {
      const s = await openingSetup();

      const result = await openPublicSsh(s.deps, { services: s.secure });

      expect(result.provision?.applied).toBe(true);
      expect(s.inspected).toEqual([`${s.prefix}.1`, `${s.prefix}.2`]);
      // Provision's reads before its apply (the server's edge, its runner) go over the network.
      expect(s.at("provision")).toContain(`${s.prefix}.1`);
      expect(s.at("provision")).not.toContain(SERVER_IPV4);
      expect(s.at("provision")).not.toContain(DATA_IPV4);
      // After the apply, public as the plan says: each server awaited at its public address.
      expect(s.at("applied")).toContain(SERVER_IPV4);
      expect(s.at("applied")).toContain(DATA_IPV4);
      const plan = await readArtifact("plan", s.deps.paths.files.plan);
      expect(plan.network?.publicSsh).toBe(true);
      expect(plan.security.sshAllowedCidrs).toEqual(ALLOWED);
    });

    it("removes a deleted tunnel's connector over the private network before the apply", async () => {
      const s = await openingSetup({ tunnelDeleted: true });

      const result = await openPublicSsh(s.deps, { services: s.secure });

      expect(result.provision?.applied).toBe(true);
      expect(s.connector).toEqual([`${s.prefix}.1`]);
      expect(s.at("provision")).not.toContain(SERVER_IPV4);
    });

    it("finishes a run that stopped between the host plans and provision over the private network", async () => {
      const s = await openingSetup();
      // The host plans opened ufw and the plan says open; the cloud firewalls still drop SSH.
      await writeArtifact("plan", s.deps.paths.files.plan, reopenedPlan(s.plan));

      const result = await openPublicSsh(s.deps, { services: s.secure });

      expect(result.provision?.applied).toBe(true);
      expect(s.inspected).toEqual([]);
      // Each server answered over the network first.
      expect(s.at("secure")).toEqual([`${s.prefix}.1`, `${s.prefix}.2`]);
      expect(s.at("provision")).toContain(`${s.prefix}.1`);
      expect(s.at("provision")).not.toContain(SERVER_IPV4);
      expect(s.at("provision")).not.toContain(DATA_IPV4);
      expect(s.at("applied")).toContain(SERVER_IPV4);
    });

    it("keeps the public addresses when this computer's tunnel is down and the user opened port 22 by hand", async () => {
      const s = await openingSetup({ tunnel: false, openedByHand: true });

      const result = await openPublicSsh(s.deps, { services: s.secure });

      expect(result.provision?.applied).toBe(true);
      expect(s.inspected).toEqual([SERVER_IPV4, DATA_IPV4]);
      // Provision reaches the servers as a plain provision does.
      expect(s.at("provision")).toContain(SERVER_IPV4);
      expect(s.at("provision")).not.toContain(`${s.prefix}.1`);
    });

    // Nothing it shows is applied, so the public addresses stay closed for the whole run.
    it.each([
      ["servers OpsCrew created", "cloud"],
      ["the app's cloud server and a server the user owns", "own"],
    ] as const)(
      "plans the opening of %s over the private network with --plan-only",
      async (_what, data) => {
        const s = await openingSetup({ data });
        const before = await readFile(s.deps.paths.files.plan, "utf8");

        const result = await openPublicSsh(s.deps, { planOnly: true, services: s.secure });

        for (const stage of ["secure", "provision"] as const) {
          expect(s.at(stage), stage).toContain(`${s.prefix}.1`);
          for (const host of [SERVER_IPV4, DATA_IPV4, OWN_IPV4]) {
            expect(s.at(stage), stage).not.toContain(host);
          }
        }
        // Provision connects to the user's own extra server for its setup plan too.
        if (data === "own") expect(s.at("provision")).toContain(`${s.prefix}.2`);
        // Every plan, and none applied.
        expect(result.provision).toMatchObject({ applied: false, planHash: expect.any(String) });
        expect(result.pendingHostPlans?.map(({ server }) => server)).toEqual(["app", "data"]);
        expect(s.engine.calls).not.toContain("apply");
        expect(s.hostApplies).toEqual([]);
        expect(await readFile(s.deps.paths.files.plan, "utf8")).toBe(before);

        // The run that applies them takes the hashes it showed.
        const approveHashes = [result.provision?.planHash ?? "", ...result.hostPlanHashes];
        const real = await openPublicSsh(s.deps, { approveHashes, services: s.secure });
        expect(real.provision?.applied).toBe(true);
        expect(real.provision?.planHash).toBe(result.provision?.planHash);
        expect(real.hostPlanHashes).toEqual(result.hostPlanHashes);
      },
    );

    it("finishes nothing with --plan-only while the plan says open, over the private network too", async () => {
      const s = await openingSetup();
      await writeArtifact("plan", s.deps.paths.files.plan, reopenedPlan(s.plan));

      const result = await openPublicSsh(s.deps, { planOnly: true, services: s.secure });

      expect(result.provision?.applied).toBe(false);
      expect(s.at("provision")).toContain(`${s.prefix}.1`);
      expect(s.at("provision")).not.toContain(SERVER_IPV4);
      expect(s.at("provision")).not.toContain(DATA_IPV4);
    });

    it("keeps the public addresses with --plan-only where the user opened port 22 by hand", async () => {
      const s = await openingSetup({ tunnel: false, openedByHand: true });

      const result = await openPublicSsh(s.deps, { planOnly: true, services: s.secure });

      expect(result.provision?.applied).toBe(false);
      expect(s.at("provision")).toContain(SERVER_IPV4);
      expect(s.at("provision")).not.toContain(`${s.prefix}.1`);
    });

    it("leaves a plain provision as it is: the public addresses before the apply too", async () => {
      const s = await openingSetup({ openedByHand: true });
      await writeArtifact("plan", s.deps.paths.files.plan, reopenedPlan(s.plan));

      await s.secure.provision(s.deps, {});

      expect(s.at("provision")).toContain(SERVER_IPV4);
      expect(s.at("provision")).not.toContain(`${s.prefix}.1`);
    });

    it("stops a plain provision at the runner while the cloud firewalls still drop public SSH", async () => {
      const s = await openingSetup();
      await writeArtifact("plan", s.deps.paths.files.plan, reopenedPlan(s.plan));

      const error = await s.secure.provision(s.deps, {}).catch((e: unknown) => e);

      expect(error).toMatchObject({ message: "OpsCrew could not read the runner on the server." });
    });
  });

  it("refuses before any change to take the app off an extra own server while public SSH is closed", async () => {
    const base = testPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      environment: { runner: "server" },
      security: { ...base.security, sshAllowedCidrs: [] },
      network: {
        range: "10.200.4.0/24",
        members: [
          {
            name: "app",
            address: "10.200.4.1",
            port: 51820,
            publicKey: Buffer.alloc(32, 1).toString("base64"),
          },
        ],
        publicSsh: false,
      },
    });
    const own = new FakeHostServer();
    const s = await setup({
      plan,
      privateKeys: {},
      engine: new FakeEngine(),
      services: { own: { host: own } },
    });
    await updateServerAddresses(s.deps.paths, (current) => ({
      ...current,
      servers: { old: { ipv4: OWN_IPV4 } },
      ownServers: {
        old: { host: OWN_IPV4, port: 22, user: "root", agent: true, hostKey: ED25519_FINGERPRINT },
      },
    }));

    await expect(runProvision(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "opscrew/plan.yaml no longer lists server old, but public SSH is closed, so OpsCrew could not reach it to take the app off. Nothing was changed.",
      hint: expect.stringContaining(
        "run `opscrew secure --open-public-ssh`, then remove it again and run `opscrew provision`",
      ),
    });
    expect(s.engine.calls).toEqual([]);
    expect(own.applies).toEqual([]);
    expect(s.handler.requests).toEqual([]);
    expect((await readServerAddresses(s.deps.paths)).ownServers?.old).toBeDefined();
  });
});

/**
 * The engine of a deployment whose extra server `data` was removed from the plan: the state lists
 * it until the deletion is applied; the first plan lifts its delete protection, the next deletes it.
 */
class RemovalEngine extends FakeEngine {
  readonly vars: (Record<string, string> | undefined)[] = [];
  #deleted = false;

  /** `liftsAlso`: other servers whose protection the lift plan turns off too. */
  constructor(private readonly liftsAlso: readonly string[] = []) {
    super({ outputs: splitOutputs() });
  }

  override get outputs(): Record<string, unknown> {
    const { extra_servers: _extra, ...rest } = splitOutputs();
    return this.#deleted ? rest : splitOutputs();
  }

  override async plan(
    dir: string,
    planFile: string,
    options?: { vars?: Record<string, string> },
  ): Promise<PlanSummary> {
    this.vars.push(options?.vars);
    const lift = options?.vars !== undefined;
    const server = "module.server_data.hcloud_server.this";
    const lifted = [server, ...this.liftsAlso];
    const changes: ResourceChange[] = lift
      ? lifted.map((address) => ({
          address,
          type: "hcloud_server",
          name: "this",
          provider: "hcloud",
          action: "update",
        }))
      : [
          {
            address: server,
            type: "hcloud_server",
            name: "this",
            provider: "hcloud",
            action: "delete",
          },
          {
            address: "module.server_data.hcloud_firewall.this",
            type: "hcloud_firewall",
            name: "this",
            provider: "hcloud",
            action: "delete",
          },
        ];
    const protection = (on: boolean) => ({ delete_protection: on, rebuild_protection: on });
    this.scenario.changes = changes;
    this.scenario.planJson = lift
      ? {
          resource_changes: lifted.map((address) => ({
            address,
            change: { actions: ["update"], before: protection(true), after: protection(false) },
          })),
        }
      : undefined;
    return super.plan(dir, planFile);
  }

  override async apply(...args: Parameters<FakeEngine["apply"]>) {
    const result = await super.apply(...args);
    if (this.scenario.changes?.some((c) => c.action === "delete")) this.#deleted = true;
    return { ...result, outputs: this.outputs };
  }

  override async output(): Promise<Record<string, unknown>> {
    this.calls.push("output");
    return this.outputs;
  }
}

describe.skipIf(!findExecutable("git"))(
  "runProvision with a designed move and copies (100)",
  () => {
    it.each([
      ["web", {}],
      ["web", { planOnly: true }],
      ["worker", {}],
    ] as const)(
      "refuses with a %s copy on another server before any change (%o)",
      async (kind, options) => {
        const { plan: split, privateKeys } = networkedPlan();
        const plan = DeployPlanSchema.parse({
          ...split,
          app: { ...split.app, ...(kind === "web" ? { servers: ["data"] } : {}) },
          processes: {
            ...split.processes,
            ...(kind === "worker"
              ? {
                  workers: [
                    {
                      name: "mailer",
                      command: "node mailer.js",
                      source: "user",
                      servers: ["data"],
                    },
                  ],
                }
              : {}),
          },
          deployment: {
            lastApplyAt: DEPLOYED_AT,
            firstDeployAt: DEPLOYED_AT,
            placement: { db: "app" },
          },
          move: { service: "db", from: "app", to: "data", step: "started", copy: "dump" },
        });
        const s = await setup({ plan, privateKeys });
        const before = await readFile(s.deps.paths.files.plan, "utf8");

        await expect(
          runProvision(s.deps, { services: s.services, ...options }),
        ).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
          message: expect.stringContaining(
            "shop also runs on server data, and moving db to server data stops the app on its own server only",
          ),
        });
        expect(s.handler.requests).toEqual([]);
        expect(s.engine.calls).toEqual([]);
        expect(s.hosts.inspected).toEqual([]);
        expect(await readFile(s.deps.paths.files.plan, "utf8")).toBe(before);
      },
    );
  },
);

/** {@link RemovalEngine} whose provider has no server `data` any more, but still what it left. */
class LostEngine extends RemovalEngine {
  /** What the look at the provider doesn't find of the state. */
  missing: readonly string[] = ["module.server_data.hcloud_server.this"];

  override readonly stateResources = async () => [
    "module.server.hcloud_server.this",
    "module.server.hcloud_firewall.this",
    "module.server_data.hcloud_server.this",
    "module.server_data.hcloud_firewall.this",
  ];

  override async plan(
    dir: string,
    planFile: string,
    options?: { vars?: Record<string, string>; refreshOnly?: boolean },
  ): Promise<PlanSummary> {
    const gone = (address: string) => this.missing.includes(address);
    if (options?.refreshOnly === true) {
      const summary = await FakeEngine.prototype.plan.call(this, dir, planFile, {});
      const drift = this.missing.map((address) => ({
        address,
        type: address.split(".")[2] as string,
        name: "this",
        provider: "hcloud",
        action: "delete" as const,
        attributes: [],
      }));
      return { ...summary, changes: [], hasDestroy: false, drift };
    }
    // The files of the last run still have the server, so a plan of them would make it again.
    if (options?.vars !== undefined) throw new Error("the protection of a lost server is lifted");
    const summary = await super.plan(dir, planFile, options);
    return { ...summary, changes: summary.changes.filter(({ address }) => !gone(address)) };
  }
}

describe.skipIf(!findExecutable("git"))("provision --server-lost <name> (105)", () => {
  const quiet = {
    port: async (host: string) => (host === "github.com" ? ("open" as const) : ("silent" as const)),
    web: async () => ({ kind: "silent" as const }),
  };
  /** What a test of the look needs, with nothing at the provider and nothing answering. */
  function look(s: Setup, listed: { id: string; name: string; status: string }[] = []) {
    const services: NonNullable<GiveUpServerOptions["services"]> = {
      engine: async () => s.engine,
      providers: {
        hetzner: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
      },
      servers: { hetzner: { findAppServers: async () => listed } as never },
      lostProbe: quiet,
      sleep: async () => undefined,
    };
    return services;
  }
  const failure = (run: Promise<unknown>): Promise<OpsCrewError> =>
    run.then(
      () => {
        throw new Error("it went on");
      },
      (error: unknown) => {
        if (error instanceof OpsCrewError) return error;
        throw error;
      },
    );
  const never = {
    inspect: async () => {
      throw new Error("the lost server was asked");
    },
    apply: async () => {
      throw new Error("the lost server was asked");
    },
  };

  /** The deployed app without server `old`, the user's own, whose login the last run left here. */
  async function ownWorld(change: (plan: DeployPlan) => DeployPlan = (plan) => plan) {
    const s = await setup({
      plan: change(testPlan({ deployed: true })),
      privateKeys: {},
      engine: new FakeEngine(),
      services: { own: { host: never } },
    });
    await updateServerAddresses(s.deps.paths, (current) => ({
      ...current,
      servers: { old: { ipv4: OWN_IPV4 } },
      ownServers: {
        old: { host: OWN_IPV4, port: 22, user: "root", agent: true, hostKey: ED25519_FINGERPRINT },
      },
    }));
    return s;
  }

  it("forgets the user's own server that is gone, and the next run needs nothing of it", async () => {
    const s = await ownWorld();
    await giveUpExtraServer(s.deps, { name: "old", services: look(s) });

    const [approval, ...others] = s.handler.requests;
    expect(others).toEqual([]);
    expect(approval).toMatchObject({
      kind: "remote-exec",
      title: "One of the app's servers is lost: go on without server old",
      allowDestroy: true,
      confirmPhrase: "old",
      planHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(approval?.details).toContain("SSH at your old server's address: no answer.");
    expect(approval?.details).toContain("ever switched on again");
    expect(approval?.details).toContain("com.docker.compose.project=shop");
    const record = await readServerAddresses(s.deps.paths);
    expect(record.ownServers).toBeUndefined();
    expect(record.servers).toBeUndefined();
    expect(record.lostServers).toBeUndefined();

    await runProvision(s.deps, { services: s.services });
    expect(titles(s, "host-apply").filter((title) => title.includes("old"))).toEqual([]);
    const workflow = await readFile(join(s.root, ".github/workflows/opscrew-deploy.yml"), "utf8");
    expect(workflow).not.toContain("OPSCREW_SERVER_OLD");
  });

  it("refuses a server that answers with its recorded host key, and one it can't place", async () => {
    const s = await ownWorld();
    const services = { ...look(s), lostProbe: { ...quiet, port: async () => "open" as const } };
    const answers = await failure(giveUpExtraServer(s.deps, { name: "old", services }));
    expect(answers.message).toContain("Server old is not lost.");
    expect(answers.hint).toContain("`opscrew provision` takes the app off it without this flag");

    const refuses = {
      ...look(s),
      lostProbe: {
        ...quiet,
        port: async (host: string) =>
          host === "github.com" ? ("open" as const) : ("refused" as const),
      },
    };
    const unclear = await failure(giveUpExtraServer(s.deps, { name: "old", services: refuses }));
    expect(unclear.message).toContain("OpsCrew can't tell whether server old is lost");
    expect(unclear.hint).toContain("--confirm-off old");
    expect(s.handler.requests).toEqual([]);
    expect((await readServerAddresses(s.deps.paths)).ownServers?.old).toBeDefined();

    await giveUpExtraServer(s.deps, { name: "old", confirmOff: "old", services: refuses });
    expect(s.handler.requests[0]?.details).toContain("(--confirm-off old)");
  });

  it("changes nothing when the name isn't typed", async () => {
    const s = await ownWorld();
    const { approvals } = s.deps;
    const request = approvals.request.bind(approvals);
    let hash: string | undefined;
    s.deps.approvals.request = async (asked) => {
      hash = asked.planHash;
      return { ...(await request(asked)), approved: false };
    };
    const error = await failure(giveUpExtraServer(s.deps, { name: "old", services: look(s) }));
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(error.hint).toContain("opscrew provision --server-lost old");
    expect(error.hint).toContain(`--approve ${hash}`);
    expect((await readServerAddresses(s.deps.paths)).ownServers?.old).toBeDefined();
  });

  it("doesn't take silence for an answer while public SSH is closed", async () => {
    const { plan: open } = withLaptop(splitPlan(), []);
    const closed = DeployPlanSchema.parse({
      ...open,
      security: { ...open.security, sshAllowedCidrs: [] },
      network: { ...open.network, publicSsh: false },
    });
    const s = await ownWorld(() => closed);
    const error = await failure(giveUpExtraServer(s.deps, { name: "old", services: look(s) }));
    expect(error.message).toContain("Public SSH is closed on your servers");
    expect(error.hint).toContain("--confirm-off old");
    await giveUpExtraServer(s.deps, { name: "old", confirmOff: "old", services: look(s) });
    expect((await readServerAddresses(s.deps.paths)).ownServers).toBeUndefined();
  });

  it("refuses another name, the app's own server, and a confirmation of another server", async () => {
    const s = await ownWorld();
    const services = look(s);
    const app = await failure(giveUpExtraServer(s.deps, { name: "app", services }));
    expect(app.hint).toContain("opscrew retarget --to <target> --server-lost app");
    const unknown = await failure(giveUpExtraServer(s.deps, { name: "web-9", services }));
    expect(unknown).toMatchObject({ code: "INVALID_INPUT" });
    expect(unknown.hint).toContain("They have old.");
    const other = await failure(
      giveUpExtraServer(s.deps, { name: "old", confirmOff: "app", services }),
    );
    expect(other).toMatchObject({ code: "INVALID_INPUT" });
    expect(s.handler.requests).toEqual([]);
  });

  it("also works while a move waits for the server, which provision itself doesn't", async () => {
    const s = await ownWorld((plan) => ({
      ...plan,
      cloudflareMove: {
        startedAt: DEPLOYED_AT,
        preparedAt: DEPLOYED_AT,
        step: "prepared",
        dsAtStart: false,
        zone: plan.dns.zone ?? "example.com",
        from: { accountId: "0".repeat(32), zoneId: "1".repeat(32) },
        to: { accountId: "2".repeat(32), zoneId: "3".repeat(32) },
      },
    }));
    await giveUpExtraServer(s.deps, { name: "old", services: look(s) });
    expect((await readServerAddresses(s.deps.paths)).ownServers).toBeUndefined();
    await expect(runProvision(s.deps, { services: s.services })).rejects.toThrow(/Cloudflare/);
  });

  it("takes out a server OpsCrew created that its provider deleted, lifting no protection", async () => {
    const engine = new LostEngine();
    const { plan: split, privateKeys } = networkedPlan();
    const { servers: _servers, network: _network, ...rest } = split;
    const plan = DeployPlanSchema.parse({
      ...rest,
      services: split.services.map(({ server: _server, ...service }) => service),
      deployment: { lastApplyAt: DEPLOYED_AT },
    });
    const s = await setup({ plan, privateKeys, engine });
    await writeFakeState(s.deps.paths);
    await ensureStatePassphrase(s.deps.paths);
    await updateServerAddresses(s.deps.paths, (current) => ({
      ...current,
      servers: { data: { ipv4: DATA_IPV4 } },
    }));
    const dir = join(s.root, plan.infra.dir);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "variables.tf"),
      'variable "data_delete_protection" {\n  type    = bool\n  default = true\n}\n',
    );

    // Listed at its provider under any name, or found by its id: not lost.
    const listed = [{ id: "4712", name: "shop-data", status: "off" }];
    const there = await failure(
      giveUpExtraServer(s.deps, { name: "data", services: look(s, listed) }),
    );
    expect(there.message).toContain("still lists your server shop-data");
    engine.missing = [];
    const renamed = await failure(giveUpExtraServer(s.deps, { name: "data", services: look(s) }));
    expect(renamed.message).toContain("still finds your server by its id");
    engine.missing = ["module.server_data.hcloud_server.this"];
    expect(s.handler.requests).toEqual([]);

    await giveUpExtraServer(s.deps, { name: "data", services: look(s) });
    expect(s.handler.requests[0]?.details).toContain("so it is deleted");
    expect(s.handler.requests[0]?.details).not.toContain("ever switched on again");
    expect((await readServerAddresses(s.deps.paths)).lostServers).toEqual(["data"]);
    // Asked again, it says what is next and changes nothing.
    await giveUpExtraServer(s.deps, { name: "data", services: look(s) });
    expect(s.handler.requests).toHaveLength(1);

    await runProvision(s.deps, { services: s.services });
    const [apply, ...more] = s.handler.requests.filter((r) => r.kind === "iac-apply");
    expect(more).toEqual([]);
    expect(apply).toMatchObject({ allowDestroy: true, confirmPhrase: "shop-data" });
    expect(apply?.details).toContain("Server data was given up as lost");
    const record = await readServerAddresses(s.deps.paths);
    expect(record.servers).toBeUndefined();
    expect(record.lostServers).toBeUndefined();
  });

  it("refuses a server that holds data by the plan or by the last deploy, naming what keeps it", async () => {
    const { plan, privateKeys } = networkedPlan();
    const deployed = DeployPlanSchema.parse({
      ...plan,
      deployment: { lastApplyAt: DEPLOYED_AT, placement: { db: "data" } },
    });
    const s = await setup({ plan: deployed, privateKeys, engine: new LostEngine() });
    await writeFakeState(s.deps.paths);
    await ensureStatePassphrase(s.deps.paths);
    const holds = await failure(giveUpExtraServer(s.deps, { name: "data", services: look(s) }));
    expect(holds.message).toContain("Server data ran db, with its data");
    expect(holds.hint).toContain("under the same name");
    expect(holds.hint).toContain("opscrew restore <id> --from offsite");

    // Taken out by hand, the last deploy still had it there.
    const { servers: _servers, network: _network, ...rest } = deployed;
    await writeArtifact(
      "plan",
      s.deps.paths.files.plan,
      DeployPlanSchema.parse({
        ...rest,
        services: rest.services.map(({ server: _server, ...service }) => service),
      }),
    );
    const moved = await failure(giveUpExtraServer(s.deps, { name: "data", services: look(s) }));
    expect(moved.message).toContain("Server data ran db, with its data");
    expect(s.handler.requests).toEqual([]);
  });

  it.each([
    ["in the plan", true],
    ["taken out of it by hand", false],
  ])("refuses a storage server, whose private files would be lost (%s)", async (_how, named) => {
    const plan = linksPlan();
    const { servers: _servers, network: _network, ...without } = plan;
    const s = await setup({
      plan: DeployPlanSchema.parse({
        ...(named ? plan : without),
        deployment: { lastApplyAt: DEPLOYED_AT },
      }),
      privateKeys: {},
      engine: new FakeEngine(),
      services: { own: { host: never } },
    });
    await updateServerAddresses(s.deps.paths, (current) => ({
      ...current,
      servers: { files: { ipv4: OWN_IPV4 } },
      ownServers: {
        files: {
          host: OWN_IPV4,
          port: 22,
          user: "root",
          agent: true,
          hostKey: ED25519_FINGERPRINT,
        },
      },
    }));
    if (!named) {
      await recordStorageServer(s.deps.paths, "files", { kind: "sftp-links", provider: "own" });
    }
    const error = await failure(giveUpExtraServer(s.deps, { name: "files", services: look(s) }));
    expect(error.message).toContain("Server files is the app's storage server");
    expect(error.message).toContain("private files");
    expect(error.hint).toContain("under the same name");
    expect(error.hint).toContain("remove ownServers.files from .opscrew/server.json");
    expect(error.hint).toContain(
      "`opscrew restore <id> --from offsite --key-file <file> --only files`",
    );
    expect(error.hint).toContain("`opscrew snapshot list`");
    expect(s.handler.requests).toEqual([]);
    expect((await readServerAddresses(s.deps.paths)).ownServers?.files).toBeDefined();
  });

  it("lists every place that still names it, with a standby's", async () => {
    const { plan, privateKeys } = networkedPlan();
    const named = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, servers: ["data"] },
      services: plan.services.map(({ server: _server, ...service }) => service),
      processes: {
        ...plan.processes,
        workers: [{ name: "mailer", command: "node mailer.js", source: "user", servers: ["data"] }],
      },
      deployment: { lastApplyAt: DEPLOYED_AT },
    });
    const s = await setup({ plan: named, privateKeys, engine: new LostEngine() });
    await writeFakeState(s.deps.paths);
    await ensureStatePassphrase(s.deps.paths);
    const error = await failure(giveUpExtraServer(s.deps, { name: "data", services: look(s) }));
    expect(error.message).toContain(
      "opscrew/plan.yaml still names server data: app.servers, servers[data], processes.workers[mailer].servers and network.members[data]",
    );
    expect(error.hint).toContain("opscrew design");
    expect(s.handler.requests).toEqual([]);
  });
});
