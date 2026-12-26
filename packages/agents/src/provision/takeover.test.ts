// 026 plan 4.3 and 4.4: provision takes over a server the infrastructure state lost (FR-2607,
// SC-2605) and reads credentials that come as a set. Hetzner keeps its own definition; DigitalOcean's
// stands in for a provider like Contabo: four credentials, cancelled at the end of the term.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import type {
  AppServer,
  CloudProviderDefinition,
  PlanSummary,
  ResourceChange,
  ServerSnapshotApi,
  VpsConnector,
} from "@opscrew/contracts";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import {
  createProject,
  createTestPhaseDeps,
  DIGITALOCEAN_CREATE,
  FakeEngine,
  type FakeEngineScenario,
  FakeGitHub,
  fakeSharedCloudflare,
  planJsonFor,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  testPlan,
  writeFakeState,
  writeStagingPlan,
} from "../testing";
import {
  OVH_ADDRESSES,
  OVH_ENV,
  OVH_PROJECT,
  OVH_SERVER_ID,
  ovhChange,
  ovhcloudPlanJson,
} from "./__fixtures__/ovhcloud";
import { DEPLOY_SETUP_BRANCH } from "./publish";
import { previewDeploymentFiles } from "./render";
import { runProvision } from "./run";
import { applyMarkerFile, requireNoEarlierSetup } from "./takeover";
import type { ProvisionServices } from "./types";

const { SET } = vi.hoisted(() => ({ SET: ["SET_ID", "SET_SECRET", "SET_USER", "SET_PASS"] }));

vi.mock("@opscrew/providers", async (importActual) => {
  const actual = await importActual<typeof import("@opscrew/providers")>();
  const base = actual.cloudProvider("digitalocean");
  const set: CloudProviderDefinition = {
    ...base,
    credentials: { ...base.credentials, envVars: SET, mode: "all" },
    offering: { ...base.offering, removal: { kind: "cancel-at-term-end", minimumTermMonths: 1 } },
    connector: (deps): VpsConnector => ({
      id: "digitalocean",
      displayName: base.displayName,
      credentials: {
        envVars: [...SET],
        description: "The four API credentials; they reach the whole account.",
        scopes: [],
        createUrl: "https://set.example/api",
      },
      configured: SET.every((name) => (deps.env[name] ?? "").trim() !== ""),
      servers: undefined,
      catalog: () => {
        throw new Error("no catalogue in this test");
      },
      verifyCredentials: async () => ({ ok: true, message: "The API credentials work." }),
    }),
  };
  const CLOUD_PROVIDERS = actual.CLOUD_PROVIDERS.map((p) => (p.id === set.id ? set : p));
  return {
    ...actual,
    CLOUD_PROVIDERS,
    cloudProvider: (id: string) =>
      CLOUD_PROVIDERS.find((p) => p.id === id) ?? actual.cloudProvider(id),
  };
});

const SERVER = "module.server.hcloud_server.this";

/** The provider's server API as a fake: `servers` is what it has, `lookups` what was asked. */
function fakeServers(servers: AppServer[] = []) {
  const lookups: string[] = [];
  const unexpected = async (): Promise<never> => {
    throw new Error("not used by provision");
  };
  const api: ServerSnapshotApi = {
    findAppServers: async (app) => {
      lookups.push(app);
      return servers;
    },
    snapshotServer: unexpected,
    listSnapshots: unexpected,
    deleteSnapshot: unexpected,
    rebuild: unexpected,
    powerOff: unexpected,
    powerOn: unexpected,
  };
  return { api, servers, lookups };
}

/** A fake engine whose state lists `inState`. */
class StateEngine extends FakeEngine {
  inState: string[] = [];
  override readonly stateResources = async () => [...this.inState];
}

/** A provider's server module as {@link LostServerEngine} plans it. */
interface ServerModule {
  /** The server's state address, and the module's other resources' (each created first). */
  server: string;
  others: string[];
  /** The create of `address` in the plan's changes. */
  create: (address: string) => ResourceChange;
  /** The plan's JSON: the server's create, or its import of `id`. */
  planJson: (importing: string | undefined) => unknown;
}

const HETZNER: ServerModule = {
  server: SERVER,
  others: ["module.server.hcloud_ssh_key.deploy", "module.server.hcloud_firewall.this"],
  create: (address) => ({
    address,
    type: address.split(".")[2] as string,
    name: address.split(".")[3] as string,
    provider: "registry.opentofu.org/hetznercloud/hcloud",
    action: "create",
  }),
  planJson: (id) => {
    const json = planJsonFor();
    const [server] = json.resource_changes;
    return id === undefined
      ? json
      : {
          ...json,
          resource_changes: [
            { ...server, change: { ...server?.change, actions: ["no-op"], importing: { id } } },
          ],
        };
  },
};

const OVHCLOUD: ServerModule = {
  server: OVH_ADDRESSES.server,
  others: [OVH_ADDRESSES.key, OVH_ADDRESSES.group],
  create: (address) => ovhChange(address, "create"),
  planJson: (id) => ovhcloudPlanJson(id === undefined ? {} : { importing: id }),
};

/**
 * An engine like the real one for a lost server: a plan creates the server unless the root module
 * imports it, then plans the import instead, its id evaluated as the engine does (each
 * `${var.<name>}` from `TF_VAR_<name>` in its environment, a missing one an error).
 */
class LostServerEngine extends StateEngine {
  /** The plans made, by what each creates. */
  readonly creates: string[][] = [];
  /** The plans made, by the server id each imports (`undefined`: none). */
  readonly imported: (string | undefined)[] = [];
  /** The root's `main.tf` each plan read. */
  readonly mains: string[] = [];
  /** The state has outputs before this run applies anything (a deployment that exists). */
  deployed = false;

  constructor(
    scenario: FakeEngineScenario = {},
    readonly module: ServerModule = HETZNER,
  ) {
    super(scenario);
  }

  override async output(): Promise<Record<string, unknown>> {
    return this.deployed ? this.outputs : super.output();
  }

  override async plan(
    dir: string,
    planFile: string,
    options?: Parameters<FakeEngine["plan"]>[2],
  ): Promise<PlanSummary> {
    const { module } = this;
    const main = await readFile(join(dir, "main.tf"), "utf8");
    const to = module.server.replaceAll(".", "\\.");
    const block = new RegExp(`import \\{\\n {2}to = ${to}\\n {2}id = "([^"\\n]+)"`).exec(main)?.[1];
    const id = block?.replace(/\$\{var\.(\w+)\}/g, (_, name: string) => {
      const value = options?.env?.[`TF_VAR_${name}`];
      if (value === undefined) throw new Error(`Error: No value for required variable ${name}`);
      return value;
    });
    const create = [...module.others, ...(id === undefined ? [module.server] : [])].filter(
      (address) => !this.inState.includes(address),
    );
    Object.assign(this.scenario, {
      changes: create.map(module.create),
      planJson: module.planJson(id),
    } satisfies FakeEngineScenario);
    this.mains.push(main);
    this.creates.push(create);
    this.imported.push(id);
    return super.plan(dir, planFile, options);
  }
}

async function setup(
  o: {
    plan?: ReturnType<typeof testPlan>;
    engine?: FakeEngine;
    servers?: ServerSnapshotApi;
    env?: Record<string, string | undefined>;
  } = {},
) {
  const project = await createProject(o.plan ?? testPlan({ userSecret: false }));
  const engine = o.engine ?? new LostServerEngine();
  const github = new FakeGitHub();
  const handler = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew"), ...o.env },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  const services: ProvisionServices = {
    engine: async () => engine,
    provider: {
      configured: true,
      verify: async () => ({ ok: true, message: "ok" }),
      ...(o.servers !== undefined ? { servers: o.servers } : {}),
    },
    github,
    tcpConnect: async () => true,
    remote: readyRemote,
    sleep: async () => undefined,
    sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
  };
  const main = () => readFile(join(project.root, "opscrew/infra/prod/main.tf"), "utf8");
  return { ...project, deps, engine, handler, services, main };
}

/** The marker an apply that stopped left, creating `servers`. */
async function writeMarker(paths: { stateDir: string }, servers: string[]): Promise<void> {
  const marker = { planHash: "a".repeat(64), startedAt: "2026-10-11T10:00:00.000Z", servers };
  await mkdir(paths.stateDir, { recursive: true });
  await writeFile(applyMarkerFile(paths), JSON.stringify(marker));
}

const applyRequest = (handler: ScriptedApprovalHandler) =>
  handler.requests.filter((r) => r.kind === "iac-apply").at(-1);

describe.skipIf(!findExecutable("git"))("provision takes over a server the state lost", () => {
  it("SC-2605: a create that timed out, then a second provision, buys no second server", async () => {
    const provider = fakeServers();
    const engine = new LostServerEngine({
      applyOk: false,
      applyLog: "Error: timeout while waiting for the server to be created",
    });
    const run = await setup({ engine, servers: provider.api });
    const marker = applyMarkerFile(run.deps.paths);

    // The first provision: the provider has no server of the app's, so it goes on; its apply stops.
    await expect(runProvision(run.deps, { services: run.services })).rejects.toMatchObject({
      code: "ENGINE_FAILED",
    });
    expect(provider.lookups).toEqual(["shop"]);
    expect(engine.creates[0]).toContain(SERVER);
    // The marker of the stopped apply names the server it was creating.
    expect(JSON.parse(await readFile(marker, "utf8"))).toMatchObject({ servers: [SERVER] });

    // The server exists at the provider, untagged; the state has its key and firewall only.
    provider.servers.push({ id: "4711", name: "shop", status: "running", nameOnly: true });
    engine.inState = ["module.server.hcloud_ssh_key.deploy", "module.server.hcloud_firewall.this"];
    await writeFakeState(run.deps.paths);
    engine.scenario.applyOk = true;

    const result = await runProvision(run.deps, { services: run.services });
    expect(provider.lookups).toEqual(["shop", "shop"]);
    // The second plan imports the server instead of creating one.
    expect(engine.imported[1]).toBe("4711");
    expect(engine.creates[1]).toEqual([]);
    const apply = applyRequest(run.handler);
    expect(apply?.title).toContain(
      "(0 to create, 0 to update, 0 to delete, 0 to replace, 1 to import)",
    );
    expect(apply?.details).toContain(`← import  ${SERVER} (id 4711)`);
    expect(apply?.details).toContain(
      "Hetzner Cloud has the server shop (id 4711, running) without OpsCrew's tag, which the infrastructure state lacks: OpsCrew's last provision of prod stopped while creating it. The plan takes it over with an import instead of buying another server",
    );
    expect(result.applied).toBe(true);
    expect(existsSync(marker)).toBe(false);

    // The state holds the server now: the committed main.tf is the plain render, so drift's
    // comparison of the generated files finds nothing.
    expect(await run.main()).not.toContain("import {");
    expect(
      await run.git(run.root, "show", `${DEPLOY_SETUP_BRANCH}:opscrew/infra/prod/main.tf`),
    ).not.toContain("import {");
    const preview = await previewDeploymentFiles(run.deps, {
      services: run.services,
      foreignRecords: "report",
      createDeployKey: false,
    });
    expect(preview.changed).toEqual([]);
    expect(preview.created).toEqual([]);
  });

  it("SC-3502: on OVHcloud too, importing the instance by its project's id from the environment", async () => {
    const provider = fakeServers();
    const engine = new LostServerEngine(
      {
        applyOk: false,
        applyLog: "Error: timeout while waiting for state to become 'ACTIVE' (last state: 'BUILD')",
        outputs: { server_ipv4: "203.0.113.10", server_id: OVH_SERVER_ID, server_name: "shop" },
      },
      OVHCLOUD,
    );
    const run = await setup({
      plan: testPlan({ provider: "ovhcloud", userSecret: false }),
      engine,
      servers: provider.api,
      env: OVH_ENV,
    });

    // The first provision: its create of the instance gets no answer in time.
    await expect(runProvision(run.deps, { services: run.services })).rejects.toMatchObject({
      code: "ENGINE_FAILED",
    });
    expect(provider.lookups).toEqual(["shop"]);
    expect(engine.creates[0]).toContain(OVH_ADDRESSES.server);
    expect(JSON.parse(await readFile(applyMarkerFile(run.deps.paths), "utf8"))).toMatchObject({
      servers: [OVH_ADDRESSES.server],
    });

    // OVHcloud has the instance, which it reports by its name only; the state lacks it.
    provider.servers.push({ id: OVH_SERVER_ID, name: "shop", status: "CREATING", nameOnly: true });
    engine.inState = [OVH_ADDRESSES.key, OVH_ADDRESSES.group];
    await writeFakeState(run.deps.paths);
    engine.scenario.applyOk = true;

    const result = await runProvision(run.deps, { services: run.services });
    expect(provider.lookups).toEqual(["shop", "shop"]);
    expect(engine.creates[1]).toEqual([]);
    // The import's id names the project only by its root variable; the engine reads its value
    // from TF_VAR_ovhcloud_project_id.
    expect(engine.mains[1]).toContain(
      `import {\n  to = ${OVH_ADDRESSES.server}\n  id = "\${var.ovhcloud_project_id}/${OVH_SERVER_ID}"\n}`,
    );
    expect(engine.imported[1]).toBe(`${OVH_PROJECT}/${OVH_SERVER_ID}`);
    expect(applyRequest(run.handler)?.details).toContain(
      `OVHcloud has the server shop (id ${OVH_SERVER_ID}, CREATING) without OpsCrew's tag, which the infrastructure state lacks: OpsCrew's last provision of prod stopped while creating it. The plan takes it over with an import instead of buying another server`,
    );
    expect(result.applied).toBe(true);
    expect(existsSync(applyMarkerFile(run.deps.paths))).toBe(false);

    // The project's id is in no main.tf, rendered or committed, and masked in what was shown.
    const committed = await run.git(
      run.root,
      "show",
      `${DEPLOY_SETUP_BRANCH}:opscrew/infra/prod/main.tf`,
    );
    for (const main of [...engine.mains, await run.main(), committed]) {
      expect(main).not.toContain(OVH_PROJECT);
    }
    const shown = `${run.deps.reporter.text()}\n${JSON.stringify(run.handler.requests)}`;
    for (const value of [OVH_ENV.OVH_CLIENT_ID, OVH_ENV.OVH_CLIENT_SECRET]) {
      expect(shown).not.toContain(value);
    }
    expect(run.deps.redactor.redact(shown)).not.toContain(OVH_PROJECT);
  });

  it("takes over a tagged server the state lacks without an earlier stop", async () => {
    const provider = fakeServers([{ id: "512", name: "shop", status: "off" }]);
    const run = await setup({ servers: provider.api });
    await writeFakeState(run.deps.paths);
    await runProvision(run.deps, { services: run.services });
    expect((run.engine as LostServerEngine).imported).toEqual(["512"]);
    expect(run.deps.reporter.text()).toContain(
      "Hetzner Cloud has the server shop (id 512, off), which the infrastructure state lacks: an earlier apply created it but stopped before recording it.",
    );
  });

  it("names a saved plan's taken-over server in its approval (`--approve <hash>`)", async () => {
    const provider = fakeServers([{ id: "512", name: "shop", status: "running" }]);
    const engine = new LostServerEngine();
    const run = await setup({ engine, servers: provider.api });
    await writeFakeState(run.deps.paths);
    const saved = await runProvision(run.deps, { services: run.services, planOnly: true });
    expect(await run.main()).toContain(`import {\n  to = ${SERVER}\n  id = "512"\n}`);

    await runProvision(run.deps, {
      services: run.services,
      approveHashes: [saved.planHash as string],
    });
    expect(engine.calls.filter((call) => call === "plan")).toHaveLength(1);
    expect(applyRequest(run.handler)?.details).toContain(
      "Hetzner Cloud has the server shop (id 512), which the infrastructure state lacks: an earlier apply created it but stopped before recording it. The plan takes it over with an import instead of buying another server",
    );
    expect(await run.main()).not.toContain("import {");
  });

  it("clears the marker on a run with nothing to change", async () => {
    const engine = new LostServerEngine();
    engine.inState = [
      "module.server.hcloud_ssh_key.deploy",
      "module.server.hcloud_firewall.this",
      SERVER,
    ];
    engine.deployed = true;
    const run = await setup({ engine, servers: fakeServers().api });
    await writeFakeState(run.deps.paths);
    await writeMarker(run.deps.paths, [SERVER]);
    await runProvision(run.deps, { services: run.services });
    expect(engine.calls).not.toContain("apply");
    expect(existsSync(applyMarkerFile(run.deps.paths))).toBe(false);
  });

  it("refuses an untagged server at an address the stopped apply was not creating", async () => {
    const provider = fakeServers([{ id: "4711", name: "shop", status: "running", nameOnly: true }]);
    const engine = new LostServerEngine();
    engine.inState = ["module.server.hcloud_ssh_key.deploy", "module.server.hcloud_firewall.this"];
    const run = await setup({ engine, servers: provider.api });
    await writeFakeState(run.deps.paths);
    // The apply that stopped created no server (its DNS records, say).
    await writeMarker(run.deps.paths, []);
    await expect(runProvision(run.deps, { services: run.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        "Hetzner Cloud has a server named shop (id 4711) without OpsCrew's tag, which the infrastructure state lacks. OpsCrew takes such a server over only when its last provision of prod stopped while creating it, and it did not",
      ),
      hint: "Rename the server in the Hetzner Cloud Console if it is not the app's, or remove it there if it is a leftover; then run `opscrew provision` again.",
    });
    expect(engine.calls).not.toContain("plan");
  });

  it("stops before planning when the provider's servers cannot be listed", async () => {
    const provider = fakeServers();
    provider.api.findAppServers = async () => {
      throw new OpsCrewError("PROVIDER_ERROR", "Hetzner Cloud did not answer (503).");
    };
    const run = await setup({ servers: provider.api });
    await writeFakeState(run.deps.paths);
    await expect(runProvision(run.deps, { services: run.services })).rejects.toMatchObject({
      message: "Hetzner Cloud did not answer (503).",
    });
    expect(run.engine.calls).not.toContain("plan");
  });

  it("stops before planning at an untagged server when OpsCrew's last provision did not stop", async () => {
    const provider = fakeServers([{ id: "4711", name: "shop", status: "running", nameOnly: true }]);
    const run = await setup({ servers: provider.api });
    await writeFakeState(run.deps.paths);
    const error = await runProvision(run.deps, { services: run.services }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        "Hetzner Cloud has a server named shop (id 4711) without OpsCrew's tag, which the infrastructure state lacks.",
      ),
      hint: "Rename the server in the Hetzner Cloud Console if it is not the app's, or remove it there if it is a leftover; then run `opscrew provision` again.",
    });
    expect((error as Error).message).toContain("no server was bought");
    expect(run.engine.calls).not.toContain("plan");
  });

  it("stops when several servers have the app's name", async () => {
    const provider = fakeServers([
      { id: "1", name: "shop", status: "running" },
      { id: "2", name: "shop", status: "running" },
    ]);
    const run = await setup({ servers: provider.api });
    await writeFakeState(run.deps.paths);
    await expect(runProvision(run.deps, { services: run.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        "Hetzner Cloud has 2 servers named shop (ids 1 and 2) that the infrastructure state lacks",
      ),
    });
    expect(run.engine.calls).not.toContain("plan");
  });

  it("never takes over a cancelled server: the plan buys a new one, for another term", async () => {
    const provider = fakeServers([
      { id: "77", name: "shop", status: "running", cancelledUntil: "2026-12-31T00:00:00Z" },
    ]);
    const run = await setup({
      plan: testPlan({ provider: "digitalocean", userSecret: false }),
      engine: new StateEngine({
        changes: DIGITALOCEAN_CREATE,
        planJson: planJsonFor({ provider: "digitalocean" }),
      }),
      servers: provider.api,
    });
    await writeFakeState(run.deps.paths);
    await runProvision(run.deps, { services: run.services });
    const note =
      "DigitalOcean has the Droplet shop (id 77), which the infrastructure state lacks, cancelled until 2026-12-31. OpsCrew cannot take back a cancelled Droplet, so the plan buys a new one, for another term of at least 1 month.";
    expect(run.deps.reporter.text()).toContain(note);
    expect(applyRequest(run.handler)?.details).toContain(note);
    expect(await run.main()).not.toContain("import {");
  });

  it("looks nothing up and says nothing when the state has every server", async () => {
    const provider = fakeServers([{ id: "4711", name: "shop", status: "running" }]);
    const engine = new LostServerEngine();
    engine.inState = [SERVER];
    const run = await setup({ engine, servers: provider.api });
    await writeFakeState(run.deps.paths);
    await runProvision(run.deps, { services: run.services });
    expect(provider.lookups).toEqual([]);
    expect(await run.main()).not.toContain("import {");
    expect(run.deps.reporter.text()).not.toContain("infrastructure state lacks");
  });
});

describe.skipIf(!findExecutable("git"))("provision with credentials as a set", () => {
  it("names the missing ones and stops before anything is called", async () => {
    const run = await setup({
      plan: testPlan({ provider: "digitalocean", userSecret: false }),
      env: { SET_ID: "a", SET_SECRET: "b", SET_USER: "c", SET_PASS: undefined },
    });
    const { provider: _fake, ...services } = run.services;
    await expect(runProvision(run.deps, { services })).rejects.toMatchObject({
      code: "CREDENTIALS_MISSING",
      message:
        "DigitalOcean needs all of SET_ID, SET_SECRET, SET_USER and SET_PASS: SET_PASS is not set.",
      hint: "The four API credentials; they reach the whole account. Create them at https://set.example/api",
    });
    expect(run.engine.calls).toEqual([]);
  });

  it("names every variable of the set when the provider refuses the apply (403)", async () => {
    const run = await setup({
      plan: testPlan({ provider: "digitalocean", userSecret: false }),
      engine: new StateEngine({
        changes: DIGITALOCEAN_CREATE,
        planJson: planJsonFor({ provider: "digitalocean" }),
        applyOk: false,
        applyLog:
          'Error: Error creating droplet: POST https://api.digitalocean.com/v2/droplets: 403 (request "r3") You are not authorized to perform this operation',
      }),
    });
    const error = await runProvision(run.deps, { services: run.services }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "ENGINE_FAILED" });
    expect((error as OpsCrewError).hint).toContain(
      "DigitalOcean refused the request, so its API credentials probably lack a permission OpsCrew needs. Create new ones at https://set.example/api, set SET_ID, SET_SECRET, SET_USER and SET_PASS to them, then run `opscrew provision` again.",
    );
  });
});

describe("the servers of an app with no state on this computer (#663)", () => {
  /** The look before a first setup: what it throws (or `undefined`), says and asked the provider. */
  async function look(
    servers: AppServer[],
    o: {
      plan?: DeployPlan;
      environment?: string;
      root?: string;
      /** What an extra server's provider has, by provider. */
      others?: ProvisionServices["providers"];
    } = {},
  ) {
    const provider = fakeServers(servers);
    const names: (readonly string[] | undefined)[] = [];
    const { findAppServers } = provider.api;
    provider.api.findAppServers = async (app, asked) => {
      names.push(asked);
      return findAppServers(app, asked);
    };
    const deps = await createTestPhaseDeps({
      ...(o.root === undefined ? {} : { root: o.root }),
      ...(o.environment === undefined ? {} : { environment: o.environment }),
    });
    const flag = o.environment === undefined ? "" : ` --env ${o.environment}`;
    const error = await requireNoEarlierSetup(deps, {
      plan: o.plan ?? testPlan({ userSecret: false }),
      services: {
        provider: {
          configured: true,
          verify: async () => ({ ok: true, message: "ok" }),
          servers: provider.api,
        },
        ...(o.others === undefined ? {} : { providers: o.others }),
      },
      command: `opscrew provision${flag}`,
    }).then(
      () => undefined,
      (e: unknown) => e as OpsCrewError,
    );
    return { error, deps, provider, names };
  }

  /** `testPlan` with an extra server `data`, at Hetzner too. */
  const withData = (provider?: DeployPlan["target"]["provider"]): DeployPlan => {
    const plan = testPlan({ userSecret: false });
    // Only the names and providers count here, so no service has to run on it.
    const target = { ...plan.target, provider: provider ?? plan.target.provider };
    return { ...plan, servers: [{ name: "data", target }] } as unknown as DeployPlan;
  };

  it("stops at a tagged server, naming it and every way on", async () => {
    const { error } = await look([{ id: "4711", name: "shop", status: "running" }]);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "Hetzner Cloud has the server shop (id 4711), tagged as shop's, but this computer has no infrastructure state of prod. OpsCrew doesn't take it over without the state and the deploy key, and a plan would buy another server. OpsCrew stopped before planning, so no server was bought.",
      hint: "If prod was deployed from another computer or a CI job, run `opscrew secrets restore` first, which brings its state and keys from the recovery copy. If a first setup that never finished left it, delete it in the Hetzner Cloud Console: the key to it is gone. If it belongs to another app named shop in that account, give this one another name (app.name in opscrew/plan.yaml, then `opscrew design`). Then run `opscrew provision` again.",
    });
  });

  it("stops at every live server tagged for the app, one the plan doesn't name included", async () => {
    const { error } = await look([
      { id: "1", name: "shop", status: "running" },
      { id: "2", name: "shop-old", status: "off" },
      { id: "3", name: "shop-gone", status: "running", cancelledUntil: "2026-12-31T00:00:00Z" },
    ]);
    expect(error?.message).toContain(
      "has the servers shop (id 1) and shop-old (id 2), tagged as shop's",
    );
    expect(error?.hint).toContain("delete them in the Hetzner Cloud Console");
  });

  it("stops at an untagged server with the name of one of the plan's", async () => {
    const { error } = await look([{ id: "4711", name: "shop", status: "running", nameOnly: true }]);
    expect(error?.message).toContain(
      "has the server shop (id 4711), which has the name of this app's but not OpsCrew's tag,",
    );
    expect(error?.hint).toContain("If it isn't this app's, rename it there, or give this one");
  });

  it("goes on beside an untagged server whose name only starts with the app's", async () => {
    const { error, deps } = await look([
      { id: "4711", name: "shop-staging", status: "running", nameOnly: true },
    ]);
    expect(error).toBeUndefined();
    expect(deps.reporter.text()).toBe("");
  });

  it("looks for the extra servers too, by their names", async () => {
    const { error, names } = await look(
      [{ id: "9", name: "shop-data", status: "running", nameOnly: true }],
      { plan: withData() },
    );
    expect(names).toEqual([["shop", "shop-data"]]);
    expect(error?.message).toContain("has the server shop-data (id 9)");
  });

  it("looks at an extra server's own provider", async () => {
    const extra = fakeServers([{ id: "12", name: "shop-data", status: "active" }]);
    const { error, provider } = await look([], {
      plan: withData("digitalocean"),
      others: {
        digitalocean: {
          configured: true,
          verify: async () => ({ ok: true, message: "ok" }),
          servers: extra.api,
        },
      },
    });
    expect(provider.lookups).toEqual(["shop"]);
    // This file's DigitalOcean cancels at the end of a term.
    expect(error?.message).toContain("DigitalOcean has the Droplet shop-data (id 12)");
    expect(error?.hint).toContain("cancel it in");
  });

  it("names the servers at every provider in one stop", async () => {
    const extra = fakeServers([{ id: "12", name: "shop-data", status: "active", nameOnly: true }]);
    const { error } = await look([{ id: "4711", name: "shop", status: "running" }], {
      plan: withData("digitalocean"),
      others: {
        digitalocean: {
          configured: true,
          verify: async () => ({ ok: true, message: "ok" }),
          servers: extra.api,
        },
      },
    });
    expect(error?.message).toBe(
      "Hetzner Cloud has the server shop (id 4711), tagged as shop's, and DigitalOcean has the Droplet shop-data (id 12), which has the name of this app's but not OpsCrew's tag, but this computer has no infrastructure state of prod. OpsCrew doesn't take them over without the state and the deploy key, and a plan would buy another server. OpsCrew stopped before planning, so no server was bought.",
    );
    expect(error?.hint).toContain(
      "left them, delete shop in the Hetzner Cloud Console and cancel shop-data in",
    );
    expect(error?.hint).toContain("If shop belongs to another app named shop in that account,");
    expect(error?.hint).toContain("If shop-data isn't this app's, rename it there,");
  });

  it("goes on after a cancelled server, and says that another one is bought", async () => {
    const { error, deps } = await look([
      { id: "77", name: "shop", status: "running", cancelledUntil: "2026-12-31T00:00:00Z" },
    ]);
    expect(error).toBeUndefined();
    expect(deps.reporter.text()).toContain(
      "Hetzner Cloud has the server shop (id 77), which the infrastructure state lacks, cancelled until 2026-12-31.",
    );
  });

  it("asks no provider for an app on a server the user has, as one that shares another app's", async () => {
    const plan = testPlan({ userSecret: false });
    const own = DeployPlanSchema.parse({
      ...plan,
      target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
    });
    const { error, provider } = await look([{ id: "1", name: "shop", status: "running" }], {
      plan: own,
    });
    expect(error).toBeUndefined();
    expect(provider.lookups).toEqual([]);
  });

  it("stops when the provider can't list its servers, saying why OpsCrew asked", async () => {
    const provider = fakeServers();
    provider.api.findAppServers = async () => {
      throw new OpsCrewError("PROVIDER_ERROR", "Hetzner Cloud did not answer (503).", {
        hint: "Try again later.",
      });
    };
    const run = requireNoEarlierSetup(await createTestPhaseDeps(), {
      plan: testPlan({ userSecret: false }),
      services: {
        provider: {
          configured: true,
          verify: async () => ({ ok: true, message: "ok" }),
          servers: provider.api,
        },
      },
      command: "opscrew provision",
    });
    await expect(run).rejects.toMatchObject({
      code: "PROVIDER_ERROR",
      message:
        "Hetzner Cloud did not answer (503). OpsCrew asks Hetzner Cloud for this app's servers before its first setup, so that it never buys a second one. OpsCrew stopped before planning, so no server was bought.",
      hint: "Try again later.",
    });
  });

  describe.skipIf(!findExecutable("git"))("in a provision", () => {
    it.each([false, true])(
      "stops before any key, plan or approval (--plan-only: %s)",
      async (planOnly) => {
        const provider = fakeServers([{ id: "4711", name: "shop", status: "running" }]);
        const run = await setup({ servers: provider.api });
        await expect(
          runProvision(run.deps, { services: run.services, planOnly }),
        ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
        expect(run.engine.calls).toEqual([]);
        expect(run.handler.requests).toEqual([]);
        // Nothing here that `opscrew secrets restore` would find to differ from the copy.
        expect(existsSync(run.deps.paths.files.deployKey)).toBe(false);
        expect(existsSync(run.deps.paths.files.statePassphrase)).toBe(false);
      },
    );

    it("sets staging up beside a running prod, and names its commands when it stops", async () => {
      const { root } = await createProject(testPlan({ userSecret: false }));
      await writeStagingPlan(root, testPlan({ userSecret: false }));
      const plan = await readArtifact(
        "plan",
        join(root, "opscrew", "environments", "staging", "plan.yaml"),
      );
      const beside = await look([{ id: "1", name: "shop", status: "running", nameOnly: true }], {
        plan,
        root,
        environment: "staging",
      });
      expect(beside.error).toBeUndefined();
      expect(beside.provider.lookups).toEqual(["shop-staging"]);
      expect(beside.names).toEqual([["shop-staging"]]);

      const { error } = await look([{ id: "2", name: "shop-staging", status: "running" }], {
        plan,
        root,
        environment: "staging",
      });
      expect(error?.message).toContain("no infrastructure state of staging");
      expect(error?.hint).toContain("run `opscrew secrets restore --env staging` first");
      expect(error?.hint).toContain("another name with `opscrew env add`");
      expect(error?.hint).toContain("Then run `opscrew provision --env staging` again.");
    });
  });
});
