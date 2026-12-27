import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { appDirs, type HostFacts, HostFactsSchema, planUndo } from "@opscrew/connector-ssh-host";
import type {
  ApprovalRequest,
  CommandResult,
  RemoteExec,
  ServerSnapshotApi,
} from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  networkInterface,
  readArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { readStorageServers, recordStorageServer } from "../design/storage-server";
import { allocateNetwork } from "../network";
import { splitPlan, withNetwork } from "../network/__fixtures__/plans";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { removalNotes } from "../provision/servers";
import { ensureStatePassphrase, type HostAdapterApi, recordOwnServer } from "../shared";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import { readServerAddresses, updateServerAddresses } from "../shared/server-record";
import {
  createProject,
  createTestPhaseDeps,
  deployedResources,
  ED25519_FINGERPRINT,
  FakeDestroyGitHub,
  FakeHostServer,
  FakeServers,
  fakeCloudflare,
  freshTuning,
  HOST_KEY,
  OwnEngine,
  ownRunner,
  preparedServerFacts,
  projectRunner,
  ScriptedApprovalHandler,
  ScriptedDestroyEngine,
  SERVER_ADDRESS,
  SERVER_IPV4,
  serverAttributes,
  testKeyMaker,
  testPlan,
} from "../testing";
import { firstAppLook } from "../testing/other-apps";
import { freshFacts } from "../testing/own";
import { dataSnapshotOffer } from "./cancel";
import { unprotectPlanProblems } from "./checks";
import { runDestroy } from "./run";
import {
  confirmExtraServers,
  forgetExtraCloudServers,
  readStorageRemovalContext,
  serverLines,
  serverSnapshots,
} from "./servers";
import type { DestroyPreview, DestroyServices } from "./types";

const DATA_HOST = "203.0.113.20";
/** The user's own game host. */
const GAME_HOST = "203.0.113.50";
const DATA_ADDRESS = "module.server_data.hcloud_server.this";

/** A deployed app whose Postgres runs on `data` (a Hetzner server, or the user's own). */
function deployedSplit(data: "cloud" | "own", publicSsh = true): DeployPlan {
  const base = splitPlan({ data });
  const deployed = {
    ...base,
    security: { ...base.security, ...(publicSsh ? {} : { sshAllowedCidrs: [] }) },
    deployment: {
      ...base.deployment,
      lastPlanHash: "a".repeat(64),
      lastApplyAt: "2026-10-10T09:00:00.000Z",
      firstDeployAt: "2026-10-10T09:30:00.000Z",
    },
  };
  const facts = { data: { udpPortsInUse: [], wireguardInterfaces: [] } };
  const network = allocateNetwork(deployed, facts, testKeyMaker()).network;
  return withNetwork(deployed, { ...network, publicSsh });
}

/** The data server's resources in the destroy plan, beside the app server's. */
function dataResources() {
  return [
    ...deployedResources(),
    {
      address: "module.server_data.hcloud_firewall.this",
      type: "hcloud_firewall",
      name: "this",
      provider: "registry.opentofu.org/hetznercloud/hcloud",
      action: "delete" as const,
    },
    {
      address: DATA_ADDRESS,
      type: "hcloud_server",
      name: "this",
      provider: "registry.opentofu.org/hetznercloud/hcloud",
      action: "delete" as const,
    },
  ];
}

/** The protection-lifting plan of both Hetzner servers. */
function unprotectBoth() {
  const change = (address: string) => ({
    address,
    mode: "managed",
    type: "hcloud_server",
    change: {
      actions: ["update"],
      before: serverAttributes(),
      after: serverAttributes({ delete_protection: false, rebuild_protection: false }),
      after_unknown: {},
    },
  });
  return {
    changes: [SERVER_ADDRESS, DATA_ADDRESS].map((address) => ({
      address,
      type: "hcloud_server",
      name: "this",
      provider: "registry.opentofu.org/hetznercloud/hcloud",
      action: "update" as const,
    })),
    planJson: {
      format_version: "1.2",
      resource_changes: [change(SERVER_ADDRESS), change(DATA_ADDRESS)],
    },
  };
}

async function setup(plan: DeployPlan, answer: (request: ApprovalRequest) => boolean = () => true) {
  const project = await createProject(plan);
  const engine = new ScriptedDestroyEngine({
    resources: plan.servers?.[0]?.target.provider === "own" ? deployedResources() : dataResources(),
    unprotect: plan.servers?.[0]?.target.provider === "own" ? undefined : unprotectBoth(),
  });
  const handler = new ScriptedApprovalHandler(answer);
  const deps = await createTestPhaseDeps({
    root: project.root,
    env: {
      ...process.env,
      OPSCREW_HOME: join(project.root, ".home-opscrew"),
      HCLOUD_TOKEN: fakeSecret("hcloud-token"),
      CLOUDFLARE_API_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
      GH_TOKEN: undefined,
    },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  await ensureStatePassphrase(deps.paths);
  await mkdir(deps.paths.files.tfstateDir, { recursive: true });
  await writeFile(join(deps.paths.files.tfstateDir, "prod.tfstate"), '{"version":4}\n');
  await mkdir(join(project.root, plan.infra.dir), { recursive: true });
  await mkdir(dirname(deps.paths.files.knownHosts), { recursive: true });
  await writeFile(
    deps.paths.files.knownHosts,
    `${SERVER_IPV4} ${HOST_KEY}\n${DATA_HOST} ${HOST_KEY}\n`,
  );
  const own = plan.servers?.[0]?.target.provider === "own";
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    servers: { data: { ipv4: DATA_HOST } },
    ...(own
      ? { ownServers: { data: { host: DATA_HOST, port: 22, user: "root", agent: true } } }
      : {}),
  }));
  const services: DestroyServices = {
    // The look for apps from other repositories on the server finds none.
    otherApps: await firstAppLook(deps.paths),
    engine: async () => engine,
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    servers: new FakeServers(),
    cloudflare: fakeCloudflare(),
    github: new FakeDestroyGitHub(),
    sleep: async () => undefined,
  };
  return { project, engine, handler, deps, services };
}

/**
 * The fake host adapter of the user's own server `data`, prepared for `shop` with its network,
 * and with `others` another project's app `blog` set up there too.
 */
function ownDataServer(plan: DeployPlan, projectId: string, others = false): FakeHostServer {
  const member = plan.network?.members.find((m) => m.name === "data");
  const iface = networkInterface(member ?? { port: 51820 });
  const facts = preparedServerFacts(projectId);
  const shop = facts.apps[0]?.record;
  const blog =
    others && shop !== undefined && shop !== null
      ? [
          {
            name: "blog",
            record: {
              ...shop,
              app: "blog",
              projectId: "blog-project",
              folders: appDirs("blog"),
              composeProject: "blog",
            },
          },
        ]
      : [];
  return new FakeHostServer(
    HostFactsSchema.parse({
      ...facts,
      apps: [...facts.apps, ...blog],
      record:
        facts.record === null
          ? null
          : {
              ...facts.record,
              apps: [...facts.record.apps, ...blog.map((app) => app.name)],
              networks: { [iface]: "shop" },
            },
    }) as HostFacts,
  );
}

/** A shell on the user's own server whose privilege probe says root. */
function rootShell(address: string): RemoteExec {
  return {
    host: address,
    async run(command): Promise<CommandResult> {
      const stdout = command.includes("echo sudo-password") ? "root\n" : "";
      return { exitCode: 0, stdout, stderr: "" };
    },
  };
}

/** Wraps `fakeServers` to record every `(app, names)` passed to `findAppServers`. */
function trackFind(
  fakeServers: FakeServers,
  findCalls: Array<{ app: string; names: readonly string[] | undefined }>,
): ServerSnapshotApi {
  return Object.assign(Object.create(fakeServers) as FakeServers, {
    findAppServers: async (app: string, names?: readonly string[]) => {
      findCalls.push({ app, names });
      return fakeServers.findAppServers(app);
    },
  });
}

describe.skipIf(!findExecutable("git"))("runDestroy with extra servers (US2 #6, FR-1812)", () => {
  it("deletes the extra Hetzner server after its own typed name, with its protection lifted", async () => {
    const plan = deployedSplit("cloud");
    const s = await setup(plan);
    const asked: DestroyPreview[] = [];
    await runDestroy(s.deps, {
      services: s.services,
      snapshot: false,
      confirm: async (preview) => {
        asked.push(preview);
        return true;
      },
    });
    // The app's name, then the extra server's, each listing every server.
    expect(asked.map((p) => [p.name, p.server])).toEqual([
      ["shop", undefined],
      ["shop-data", "data"],
    ]);
    expect(asked[1]?.confirmPrompt).toBe(
      "Type shop-data to delete server data (the Hetzner Cloud server shop-data) and everything on it (anything else cancels)",
    );
    expect(asked[0]?.servers).toEqual([
      "Server app: the Hetzner Cloud server shop is deleted; OpsCrew takes no snapshot of it.",
      "Server data: the Hetzner Cloud server shop-data is deleted with the PostgreSQL database on it and any snapshots of it there; OpsCrew takes no snapshot of it.",
    ]);
    // Every plan passes both servers' delete protection off.
    const vars = { delete_protection: "false", data_delete_protection: "false" };
    expect(s.engine.planOptions.every((o) => JSON.stringify(o.vars) === JSON.stringify(vars))).toBe(
      true,
    );
    const lift = s.handler.requests.find((r) => r.title.startsWith("Lift delete protection"));
    expect(lift?.title).toBe("Lift delete protection on shop and shop-data");
    const destroy = s.handler.requests.find((r) => r.title.startsWith("Delete shop"));
    expect(destroy).toMatchObject({ allowDestroy: true, confirmPhrase: "shop" });
    expect(destroy?.details).toContain(DATA_ADDRESS);
    expect(destroy?.details).toContain(
      "Server data: the Hetzner Cloud server shop-data is deleted",
    );
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["unprotect", "destroy"]);
    // The deleted extra server is forgotten on this computer: its address and its host key.
    expect((await readServerAddresses(s.deps.paths)).servers).toBeUndefined();
    expect(await readFile(s.deps.paths.files.knownHosts, "utf8")).not.toContain(DATA_HOST);
  });

  it("deletes nothing when the extra server's name is not typed", async () => {
    const s = await setup(deployedSplit("cloud"));
    const error = await runDestroy(s.deps, {
      services: s.services,
      snapshot: false,
      confirm: async (preview) => preview.server === undefined,
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "APPROVAL_REFUSED" });
    expect((error as Error).message).toContain("nothing was deleted");
    expect(s.engine.applied).toEqual([]);
    expect((await readServerAddresses(s.deps.paths)).servers?.data?.ipv4).toBe(DATA_HOST);
  });

  it("snapshots every server it deletes, each with its own record, and none with --no-snapshot", async () => {
    const s = await setup(deployedSplit("cloud"));
    const servers = s.services.servers as FakeServers;
    const asked: DestroyPreview[] = [];
    const result = await runDestroy(s.deps, {
      services: s.services,
      snapshot: true,
      confirm: async (preview) => {
        asked.push(preview);
        return true;
      },
    });
    expect(servers.snapshots.map((snapshot) => snapshot.name)).toEqual([
      "opscrew-shop-before-destroy-20261011T120000Z",
      "opscrew-shop-data-before-destroy-20261011T120000Z",
    ]);
    expect(asked[0]?.servers?.[1]).toContain("a snapshot of it is taken first");
    expect(result.remaining.join("\n")).toContain("The snapshot of shop-data (Hetzner image 9001)");
    // Both records go once the teardown finished.
    expect(await readdir(s.deps.paths.stateDir)).not.toContainEqual(
      expect.stringMatching(/snapshot/),
    );

    const none = await setup(deployedSplit("cloud"));
    await runDestroy(none.deps, {
      services: none.services,
      snapshot: false,
      confirm: async () => true,
    });
    expect((none.services.servers as FakeServers).snapshots).toEqual([]);
  });

  it("names the snapshots taken earlier of every server it deletes, each by its name", async () => {
    const s = await setup(deployedSplit("cloud"));
    const servers = s.services.servers as FakeServers;
    // Both fake servers have the state id 4711: the app's is read first, then shop-data's.
    const answers = [["101"], ["201", "202"]];
    let reads = 0;
    servers.listSnapshots = async () =>
      (answers[reads++] ?? []).map((id) => ({ id, createdAt: "2026-10-01T00:00:00Z" }));
    const result = await runDestroy(s.deps, {
      services: s.services,
      snapshot: false,
      confirm: async () => true,
    });
    expect(reads).toBe(2);
    const destroy = s.handler.requests.find((r) => r.title.startsWith("Delete shop"));
    const billing =
      "Hetzner bills snapshots per GB per month at the rate listed on https://www.hetzner.com/cloud";
    expect(destroy?.details).toContain(
      `The snapshot of shop taken earlier stays: Hetzner image 101 (${billing}; OpsCrew never deletes it).`,
    );
    expect(destroy?.details).toContain(
      `The 2 snapshots of shop-data taken earlier stay: Hetzner image 201 and Hetzner image 202 (${billing}; OpsCrew never deletes them).`,
    );
    expect(result.remaining).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^The snapshot of shop taken earlier \(Hetzner image 101\)\./),
        expect.stringMatching(
          /^The 2 snapshots of shop-data taken earlier \(Hetzner image 201 and Hetzner image 202\)\./,
        ),
      ]),
    );
  });

  it("removes OpsCrew's part from an extra own server after the infrastructure, SSH reopened first", async () => {
    const plan = deployedSplit("own", false);
    const s = await setup(plan);
    const host = ownDataServer(plan, s.deps.paths.projectId);
    const deletedBefore: number[] = [];
    const apply = host.apply.bind(host);
    host.apply = async (remote, hostPlan, options) => {
      deletedBefore.push(s.engine.applied.length);
      return apply(remote, hostPlan, options);
    };
    await runDestroy(s.deps, {
      services: { ...s.services, remote: rootShell, own: { host, verifyLogin: async () => true } },
      snapshot: false,
      confirm: async () => true,
    });
    const applied = host.applies.map((a) => [
      a.plan.purpose,
      a.plan.steps.filter((step) => step.state === "change").map((step) => step.id),
    ]);
    expect(applied[0]).toEqual(["setup", ["public-ssh"]]);
    expect(applied[1]?.[0]).toBe("teardown");
    expect(applied[1]?.[1]).toEqual(
      expect.arrayContaining(["app-dirs", "network-filter", "network"]),
    );
    expect(applied[2]?.[0]).toBe("undo");
    // After the infrastructure was deleted (lifting the protection, then the destroy plan).
    expect(deletedBefore).toEqual([2, 2, 2]);
    const hosts = s.handler.requests.filter((r) => r.kind === "host-apply");
    expect(hosts.map((r) => [r.title, r.allowDestroy, r.confirmPhrase])).toEqual([
      ["Open SSH on server data again before its private network is removed", undefined, undefined],
      [
        expect.stringMatching(/^Remove shop's services and private network from server data/),
        true,
        "shop",
      ],
      [expect.stringMatching(/^Undo OpsCrew's changes to server data/), true, "shop"],
    ]);
    const after = await readArtifact("plan", s.deps.paths.files.plan);
    expect(after.network?.publicSsh).toBe(true);
    expect(after.security.sshAllowedCidrs).toEqual(["0.0.0.0/0", "::/0"]);
    expect(after.deployment.destroyedAt).toBeDefined();
    // The user's own server keeps its login on this computer.
    expect((await readServerAddresses(s.deps.paths)).ownServers?.data?.host).toBe(DATA_HOST);
  });

  it("stops before an extra own server with something a newer version set, and one run finishes it after the update (106)", async () => {
    const plan = deployedSplit("own", false);
    const s = await setup(plan);
    const host = ownDataServer(plan, s.deps.paths.projectId);
    const tuning = { ...freshTuning(), unknown: ["net.core.busy_poll"] };
    host.facts = { ...host.facts, tuning };
    const run = () =>
      runDestroy(s.deps, {
        services: {
          ...s.services,
          remote: rootShell,
          own: { host, verifyLogin: async () => true },
        },
        snapshot: false,
        confirm: async () => true,
      });
    await expect(run()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        /can't remove shop from server data yet, so it removed nothing from it\..*net\.core\.busy_poll/,
      ),
      hint: expect.stringContaining("Update OpsCrew"),
    });
    // Only SSH was opened again, before the private network went.
    expect(host.applies.map((a) => a.plan.purpose)).toEqual(["setup"]);

    host.facts = { ...host.facts, tuning: freshTuning() };
    await run();
    expect(host.applies.map((a) => a.plan.purpose)).toEqual(["setup", "teardown", "undo"]);
    const { deployment } = await readArtifact("plan", s.deps.paths.files.plan);
    expect(deployment.destroyedAt).toBeDefined();
  });

  it("changes nothing on an extra own server when the destroy plan is refused", async () => {
    const plan = deployedSplit("own", false);
    const s = await setup(plan, (request) => !request.title.startsWith("Delete shop"));
    const host = ownDataServer(plan, s.deps.paths.projectId);
    const before = await readFile(s.deps.paths.files.plan, "utf8");
    const error = await runDestroy(s.deps, {
      services: { ...s.services, remote: rootShell, own: { host, verifyLogin: async () => true } },
      snapshot: false,
      confirm: async () => true,
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "APPROVAL_REFUSED" });
    expect((error as Error).message).toContain("Nothing was deleted.");
    expect(host.applies).toEqual([]);
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["unprotect"]);
    expect(await readFile(s.deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("keeps OpsCrew's setup on an extra own server that another OpsCrew app still uses", async () => {
    const plan = deployedSplit("own");
    const s = await setup(plan);
    const host = ownDataServer(plan, s.deps.paths.projectId, true);
    // What a newer version set there for another app is that app's to take back (106).
    host.facts = {
      ...host.facts,
      tuning: {
        ...freshTuning(),
        unknown: ["net.core.busy_poll in /etc/opscrew/tuning/apps/blog"],
      },
    };
    await runDestroy(s.deps, {
      services: { ...s.services, remote: rootShell, own: { host, verifyLogin: async () => true } },
      snapshot: false,
      confirm: async () => true,
    });
    expect(host.applies.map((a) => a.plan.purpose)).toEqual(["teardown"]);
    expect(s.deps.reporter.text()).toContain(
      'OpsCrew\'s setup stays on server data: the OpsCrew app "blog" still uses it.',
    );
  });

  it("snapshots, lifts protection on, and confirms an extra server dropped from plan.yaml while still in state (#57)", async () => {
    // 1. Start from a split plan whose extra server `data` is in Terraform state, then drop `data` from plan.yaml.
    const full = deployedSplit("cloud");
    const { servers: _droppedServers, network: _droppedNetwork, ...rest } = full;
    const droppedPlan: DeployPlan = {
      ...rest,
      services: full.services.map(({ server: _server, ...service }) => service),
    };
    const s = await setup(droppedPlan);
    // `variables.tf` still declares `data_delete_protection` because provision has not re-run.
    await writeFile(
      join(s.project.root, droppedPlan.infra.dir, "variables.tf"),
      'variable "delete_protection" {}\nvariable "data_delete_protection" {}\n',
    );
    const findCalls: Array<{ app: string; names: readonly string[] | undefined }> = [];
    const fakeServers = s.services.servers as FakeServers;
    const trackedServices: DestroyServices = {
      ...s.services,
      servers: trackFind(fakeServers, findCalls),
    };

    // 2. Refusing the dropped server's typed name deletes nothing.
    const refused = await runDestroy(s.deps, {
      services: trackedServices,
      confirm: async (preview) => preview.server === undefined,
    }).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: "APPROVAL_REFUSED" });
    expect((refused as Error).message).toContain("nothing was deleted");
    expect(s.engine.applied).toEqual([]);

    // 3. Confirming both names snapshots both servers (under default `auto`), lifts protection on both, and cleans up.
    const asked: DestroyPreview[] = [];
    const result = await runDestroy(s.deps, {
      services: trackedServices,
      confirm: async (preview) => {
        asked.push(preview);
        return true;
      },
    });
    expect(asked.map((p) => [p.name, p.server])).toEqual([
      ["shop", undefined],
      ["shop-data", "data"],
    ]);
    expect(asked[0]?.servers).toEqual([
      "Server app: the Hetzner Cloud server shop is deleted with the PostgreSQL database on it and any snapshots of it there; a snapshot of it is taken first.",
      "Server data (removed from plan.yaml, still in the state): the Hetzner Cloud server shop-data is deleted; a snapshot of it is taken first.",
    ]);
    expect(findCalls).toContainEqual({ app: "shop", names: ["shop-data"] });
    expect(fakeServers.snapshots.map((snapshot) => snapshot.name)).toEqual([
      "opscrew-shop-before-destroy-20261011T120000Z",
      "opscrew-shop-data-before-destroy-20261011T120000Z",
    ]);
    const lift = s.handler.requests.find((r) => r.title.startsWith("Lift delete protection"));
    expect(lift?.title).toBe("Lift delete protection on shop and shop-data");
    expect(s.engine.applied.map((a) => a.kind)).toEqual(["unprotect", "destroy"]);
    expect(result.remaining.join("\n")).toContain("The snapshot of shop-data (Hetzner image 9001)");
    expect(await readdir(s.deps.paths.stateDir)).not.toContainEqual(
      expect.stringMatching(/snapshot/),
    );
    expect((await readServerAddresses(s.deps.paths)).servers).toBeUndefined();
    expect(await readFile(s.deps.paths.files.knownHosts, "utf8")).not.toContain(DATA_HOST);
  });

  it("uses the state-recorded name of a dropped Kamatera extra server for findAppServers and typed confirmation (#57)", async () => {
    const full = deployedSplit("cloud");
    const { servers: _droppedServers, network: _droppedNetwork, ...rest } = full;
    const droppedPlan: DeployPlan = {
      ...rest,
      services: full.services.map(({ server: _server, ...service }) => service),
    };
    const kamateraAddress = "module.server_cache.kamatera_server.this";
    const s = await setup(droppedPlan);
    const kamateraEngine = new ScriptedDestroyEngine({
      resources: [
        ...deployedResources(),
        {
          address: kamateraAddress,
          type: "kamatera_server",
          name: "this",
          provider: "registry.opentofu.org/kamatera/kamatera",
          action: "delete",
        },
      ],
    });
    const basePlan = kamateraEngine.plan.bind(kamateraEngine);
    kamateraEngine.plan = async (dir, planFile, options) => {
      const summary = await basePlan(dir, planFile, options);
      if (options?.destroy !== true) return summary;
      return {
        ...summary,
        planJson: {
          format_version: "1.2",
          resource_changes: [
            {
              address: SERVER_ADDRESS,
              type: "hcloud_server",
              change: { actions: ["delete"], before: { id: "4711", name: "shop" } },
            },
            {
              address: kamateraAddress,
              type: "kamatera_server",
              change: {
                actions: ["delete"],
                before: { id: "k-99", name: "shop-cache-state" },
              },
            },
          ],
        },
      };
    };
    const findCalls: Array<{ app: string; names: readonly string[] | undefined }> = [];
    const fakeServers = new FakeServers();
    fakeServers.servers = [
      { id: "4711", name: "shop", status: "running" },
      { id: "k-99", name: "shop-cache-state", status: "on", nameOnly: true },
    ];
    const trackedServers = trackFind(fakeServers, findCalls);
    const asked: DestroyPreview[] = [];
    await runDestroy(s.deps, {
      services: {
        ...s.services,
        engine: async () => kamateraEngine,
        servers: trackedServers,
      },
      confirm: async (preview) => {
        asked.push(preview);
        return true;
      },
    });
    expect(asked.map((p) => [p.name, p.server])).toEqual([
      ["shop", undefined],
      ["shop-cache-state", "cache"],
    ]);
    expect(findCalls).toContainEqual({ app: "shop", names: ["shop-cache-state"] });
    expect(fakeServers.snapshots.map((snapshot) => snapshot.name)).toContain(
      "opscrew-shop-cache-state-before-destroy-20261011T120000Z",
    );
  });

  it("omits undeclared <name>_delete_protection -var when variables.tf was already re-rendered without the dropped server (#57)", async () => {
    const full = deployedSplit("cloud");
    const { servers: _droppedServers, network: _droppedNetwork, ...rest } = full;
    const droppedPlan: DeployPlan = {
      ...rest,
      services: full.services.map(({ server: _server, ...service }) => service),
    };
    const s = await setup(droppedPlan);
    // Earlier provision already re-rendered `variables.tf` without `data_delete_protection`.
    await writeFile(
      join(s.project.root, droppedPlan.infra.dir, "variables.tf"),
      'variable "delete_protection" {}\n',
    );
    // Unprotect only touches `app`'s server (module.server_data has no protection variable left).
    const unprotectAppOnly = {
      changes: [
        {
          address: SERVER_ADDRESS,
          type: "hcloud_server",
          name: "this",
          provider: "registry.opentofu.org/hetznercloud/hcloud",
          action: "update" as const,
        },
      ],
      planJson: {
        format_version: "1.2",
        resource_changes: [
          {
            address: SERVER_ADDRESS,
            mode: "managed",
            type: "hcloud_server",
            change: {
              actions: ["update"],
              before: serverAttributes(),
              after: serverAttributes({ delete_protection: false, rebuild_protection: false }),
              after_unknown: {},
            },
          },
        ],
      },
    };
    const engine = new ScriptedDestroyEngine({
      resources: dataResources(),
      unprotect: unprotectAppOnly,
    });
    const asked: DestroyPreview[] = [];
    await runDestroy(s.deps, {
      services: { ...s.services, engine: async () => engine },
      confirm: async (preview) => {
        asked.push(preview);
        return true;
      },
    });
    // Still confirms and snapshots the dropped server, but NEVER passes undeclared `data_delete_protection`.
    expect(asked.map((p) => [p.name, p.server])).toEqual([
      ["shop", undefined],
      ["shop-data", "data"],
    ]);
    for (const opts of engine.planOptions) {
      expect(opts.vars).toEqual({ delete_protection: "false" });
      expect(opts.vars).not.toHaveProperty("data_delete_protection");
    }
    const lift = s.handler.requests.find((r) => r.title.startsWith("Lift delete protection"));
    expect(lift?.title).toBe("Lift delete protection on shop");
  });
});

describe("serverSnapshots and dataSnapshotOffer for dropped extra servers (#57)", () => {
  it("discovers dropped extra servers from plan deletions across providers, skips module.server_previous, and respects --no-snapshot", () => {
    const full = deployedSplit("cloud");
    const { servers: _droppedServers, network: _droppedNetwork, ...rest } = full;
    const plan: DeployPlan = {
      ...rest,
      services: full.services.map(({ server: _server, ...service }) => service),
    };
    const preview = {
      changes: [
        ...deployedResources(),
        {
          address: "module.server_previous.hcloud_server.this",
          type: "hcloud_server",
          name: "this",
          provider: "registry.opentofu.org/hetznercloud/hcloud",
          action: "delete" as const,
        },
        {
          address: "module.server_db.digitalocean_droplet.this",
          type: "digitalocean_droplet",
          name: "this",
          provider: "registry.opentofu.org/digitalocean/digitalocean",
          action: "delete" as const,
        },
        {
          address: "module.server_archive.contabo_instance.this",
          type: "contabo_instance",
          name: "this",
          provider: "registry.opentofu.org/contabo/contabo",
          action: "delete" as const,
        },
      ],
      planJson: {
        format_version: "1.2",
        resource_changes: [
          {
            address: SERVER_ADDRESS,
            type: "hcloud_server",
            change: { actions: ["delete"], before: { id: "4711", name: "shop" } },
          },
          {
            address: "module.server_db.digitalocean_droplet.this",
            type: "digitalocean_droplet",
            change: { actions: ["delete"], before: { id: 888, backups: true } },
          },
          {
            address: "module.server_archive.contabo_instance.this",
            type: "contabo_instance",
            change: {
              actions: ["delete"],
              // Contabo sets internal `name` (`vmi…`) alongside OpsCrew's `display_name`: prefer `display_name`.
              before: { id: "c-10", name: "vmi123456", display_name: "shop-archive-old" },
            },
          },
        ],
      },
    };

    const autoSnapshots = serverSnapshots(plan, preview, "auto");
    expect(autoSnapshots.map((s) => [s.server, s.provider, s.name, s.ids, s.wanted])).toEqual([
      ["app", "hetzner", undefined, ["4711"], true],
      // Fallback name `<app>-<server>` when state omits `before.name`, snapshots wanted by default.
      ["db", "digitalocean", "shop-db", ["888"], true],
      // Contabo snapshots go with the server (`wanted: false`), state `display_name` preserved.
      ["archive", "contabo", "shop-archive-old", ["c-10"], false],
    ]);

    const noSnapshots = serverSnapshots(plan, preview, false);
    expect(noSnapshots.every((s) => !s.wanted)).toBe(true);

    // `serverLines` includes dropped state servers even when `plan.servers` is empty.
    const lines = serverLines(plan, autoSnapshots);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("Server db (removed from plan.yaml, still in the state)");
    expect(lines[2]).toContain("shop-archive-old");

    // `dataSnapshotOffer` produces plain-English text even when dropped server has no services in plan.yaml.
    const contaboOnly = autoSnapshots.filter((s) => s.server === "archive");
    const offer = dataSnapshotOffer(plan, contaboOnly, "");
    expect(offer).toContain("To keep any data on server archive,");
  });
});

describe("storage server destroy and removal (T7614)", () => {
  it("asks for <app>-<server>-volume beside the server's name, skips attachment-only changes, lists volume first, allows volume protection lift, and cleans storage-servers.json", async () => {
    const base = deployedSplit("cloud");
    const plan: DeployPlan = {
      ...base,
      servers: [
        {
          name: "files",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "fsn1",
            serverType: "cx22",
            backups: false,
          },
          storage: {
            kind: "sftp-links",
            hostname: "storage.shop.example.com",
            volumeGb: 80,
          },
        },
      ],
    };

    const resources = [
      {
        address: "module.server_files.hcloud_server.this",
        type: "hcloud_server",
        name: "this",
        provider: "registry.opentofu.org/hetznercloud/hcloud",
        action: "delete" as const,
      },
      {
        address: "module.volume_files.hcloud_volume.this",
        type: "hcloud_volume",
        name: "this",
        provider: "registry.opentofu.org/hetznercloud/hcloud",
        action: "delete" as const,
      },
    ];

    // Summary lists the volume first with its size and newest off-site copy date (or "no off-site copy").
    const lines = serverLines(plan, [], {
      changes: resources,
      offsiteCopyDates: { files: "2026-12-10" },
    });
    expect(lines[0]).toContain(
      "Storage volume shop-files-volume (80 GB, newest off-site copy: 2026-12-10)",
    );
    expect(serverLines(plan, [], { changes: resources })[0]).toContain("no off-site copy");

    // confirmExtraServers asks for both shop-files and shop-files-volume.
    const deps = await createTestPhaseDeps();
    const asked: string[] = [];
    await confirmExtraServers(
      {
        deps,
        provider: "hetzner",
        app: "shop",
        command: "opscrew destroy",
        what: "destroy",
        phase: "provision",
      },
      plan,
      { name: "shop", provider: "hetzner", deleteProtection: true, resources, snapshot: false },
      async (p) => {
        asked.push(p.name);
        return true;
      },
    );
    expect(asked).toEqual(["shop-files", "shop-files-volume"]);

    // Attachment-only change does NOT ask for shop-files-volume.
    const askedAttach: string[] = [];
    await confirmExtraServers(
      {
        deps,
        provider: "hetzner",
        app: "shop",
        command: "opscrew destroy",
        what: "destroy",
        phase: "provision",
      },
      plan,
      {
        name: "shop",
        provider: "hetzner",
        deleteProtection: true,
        resources: [
          {
            address: "module.volume_files.hcloud_volume_attachment.this",
            type: "hcloud_volume_attachment",
            name: "this",
            provider: "registry.opentofu.org/hetznercloud/hcloud",
            action: "replace",
          },
        ],
        snapshot: false,
      },
      async (p) => {
        askedAttach.push(p.name);
        return true;
      },
    );
    expect(askedAttach).toEqual([]);

    // Hetzner volume protection is allowed in the same lift plan as the server's.
    expect(
      unprotectPlanProblems(
        [
          {
            address: "module.server_files.hcloud_server.this",
            type: "hcloud_server",
            name: "this",
            provider: "registry.opentofu.org/hetznercloud/hcloud",
            action: "update",
          },
          {
            address: "module.volume_files.hcloud_volume.this",
            type: "hcloud_volume",
            name: "this",
            provider: "registry.opentofu.org/hetznercloud/hcloud",
            action: "update",
          },
        ],
        {
          format_version: "1.2",
          resource_changes: [
            {
              address: "module.server_files.hcloud_server.this",
              mode: "managed",
              type: "hcloud_server",
              change: {
                actions: ["update"],
                before: { delete_protection: true, rebuild_protection: true },
                after: { delete_protection: false, rebuild_protection: false },
                after_unknown: {},
              },
            },
            {
              address: "module.volume_files.hcloud_volume.this",
              mode: "managed",
              type: "hcloud_volume",
              change: {
                actions: ["update"],
                before: { delete_protection: true },
                after: { delete_protection: false },
                after_unknown: {},
              },
            },
          ],
        },
        { within: ["module.server_files.", "module.volume_files."] },
      ),
    ).toEqual([]);

    // Removing a storage server cleans up `.opscrew/storage-servers.json`.
    await recordStorageServer(deps.paths, "files", {
      kind: "sftp-links",
      provider: "hetzner",
      location: "fsn1",
      volumeGb: 80,
    });
    expect((await readStorageServers(deps.paths))?.servers.files).toBeDefined();
    await forgetExtraCloudServers(deps, plan);
    expect((await readStorageServers(deps.paths))?.servers.files).toBeUndefined();
  });

  it("planUndo includes a hash-approved storage removal step that keeps <dir> unless deleteData is true (B5)", () => {
    const facts = freshFacts();
    const keepPlan = planUndo(
      facts,
      { storage: { app: "shop", dir: "/mnt/files", deleteData: false } },
      "opscrew destroy",
    );
    const keepStep = keepPlan.steps.find((s) => s.id === "storage");
    expect(keepStep).toMatchObject({
      id: "storage",
      state: "change",
      params: { remove: true, app: "shop", dir: "/mnt/files", deleteData: false },
    });
    expect(keepStep?.title).toContain("files in /mnt/files stay");

    const deletePlan = planUndo(
      facts,
      { storage: { app: "shop", dir: "/mnt/files", deleteData: true } },
      "opscrew destroy",
    );
    const deleteStep = deletePlan.steps.find((s) => s.id === "storage");
    expect(deleteStep).toMatchObject({
      id: "storage",
      state: "change",
      params: { remove: true, app: "shop", dir: "/mnt/files", deleteData: true },
    });
    expect(deleteStep?.title).toContain("/mnt/files/shop");
  });

  it("removalNotes reads recorded volumeGb when the storage server is already removed from plan.servers (B6)", () => {
    const planWithoutStorage = testPlan();
    const saved = {
      changes: [
        {
          address: "module.volume_files.hcloud_volume.main",
          type: "hcloud_volume",
          name: "main",
          provider: "hetzner",
          action: "delete" as const,
        },
      ],
    };
    const notes = removalNotes(planWithoutStorage, saved, [], {
      recordedSizes: { files: 80 },
      offsiteCopyDates: { files: "2026-12-11T03:00:00Z" },
    });
    expect(notes[0]).toContain("80 GB");
    expect(notes[0]).toContain("newest off-site copy: 2026-12-11T03:00:00Z");
  });

  it("readStorageRemovalContext reads recordedSizes and newest off-site copy dates from <root>/.snapshots (F3)", async () => {
    const deps = await createTestPhaseDeps();
    const base = testPlan();
    const planWithoutOffsite: DeployPlan = {
      ...base,
      servers: [
        {
          name: "files",
          target: { provider: "own", mode: "vps-compose", arch: "amd64" },
          storage: { kind: "sftp-links", hostname: "storage.shop.example.com", dir: "/mnt/files" },
        },
      ],
    };
    const plan: DeployPlan = {
      ...planWithoutOffsite,
      snapshots: { offsite: { provider: "r2", bucket: "shop-backups" } },
    };
    await recordStorageServer(deps.paths, "files", {
      kind: "sftp-links",
      provider: "own",
      location: "own",
      volumeGb: 80,
    });
    await updateServerAddresses(deps.paths, (current) => ({
      ...current,
      servers: { files: { ipv4: "203.0.113.55" } },
      ownServers: { files: { host: "203.0.113.55", port: 22, user: "deploy", agent: true } },
    }));

    // When snapshots.offsite is not configured, skip SSH and report "no off-site copy" (Low 4).
    let sshCalls = 0;
    const noOffsiteCtx = await readStorageRemovalContext(deps, planWithoutOffsite, {
      remote: () => {
        sshCalls += 1;
        return {
          host: "203.0.113.55",
          run: async () => ({ exitCode: 1, stdout: "", stderr: "should not run", timedOut: false }),
        };
      },
    });
    expect(sshCalls).toBe(0);
    expect(noOffsiteCtx.offsiteCopyDates).toEqual({});

    const remote: RemoteExec = {
      host: "203.0.113.55",
      run: async (command) => {
        if (!command.includes("snapshot.sh 'list'") || !command.includes("/mnt/files/.snapshots")) {
          return { exitCode: 1, stdout: "", stderr: "unexpected command", timedOut: false };
        }
        return {
          exitCode: 0,
          stdout: [
            JSON.stringify({
              id: "20261210T030000Z",
              kind: "scheduled",
              taken: "2026-12-10T03:00:00Z",
              version: "",
              services: [],
            }),
            JSON.stringify({
              id: "20261211T030000Z",
              kind: "scheduled",
              taken: "2026-12-11T03:00:00Z",
              version: "",
              services: [],
            }),
            JSON.stringify({
              id: "20261212T030000Z",
              kind: "manual",
              taken: "2026-12-12T03:00:00Z",
              version: "",
              services: [],
            }),
            "offsite 20261210T030000Z",
            "offsite 20261211T030000Z",
            "",
          ].join("\n"),
          stderr: "",
          timedOut: false,
        };
      },
    };

    const ctx = await readStorageRemovalContext(deps, plan, { remote: () => remote });
    expect(ctx.recordedSizes).toEqual({ files: 80 });
    // Ignores 2026-12-12 (not copied off-site) and picks the newest off-site copy (2026-12-11).
    expect(ctx.offsiteCopyDates).toEqual({ files: "2026-12-11T03:00:00Z" });

    // Unreachable storage server records "unknown" and never claims "no off-site copy" (R5).
    const unreachable: RemoteExec = {
      host: "203.0.113.55",
      run: async () => ({
        exitCode: 255,
        stdout: "",
        stderr: "connection refused",
        timedOut: false,
      }),
    };
    const unknownCtx = await readStorageRemovalContext(deps, plan, { remote: () => unreachable });
    expect(unknownCtx.offsiteCopyDates).toEqual({ files: "unknown" });
    const unknownNotes = removalNotes(
      testPlan(),
      {
        changes: [
          {
            address: "module.volume_files.hcloud_volume.main",
            type: "hcloud_volume",
            name: "main",
            provider: "hetzner",
            action: "delete",
          },
        ],
      },
      [],
      unknownCtx,
    );
    expect(unknownNotes[0]).toContain("off-site copy unknown (server files couldn't be read)");
    expect(unknownNotes[0]).not.toContain("no off-site copy");
  });
});

describe.skipIf(!findExecutable("git"))(
  "runDestroy of a native game with its database on another server (093, SC-9305)",
  () => {
    /** The native game with its database on `data`, deployed. */
    function deployedNative(host: "hetzner" | "own"): DeployPlan {
      const { plan } = nativeServersPlan({
        host,
        game: host === "own" ? "mcserver" : "armarserver",
      });
      const deployed = DeployPlanSchema.parse({
        ...plan,
        deployment: {
          ...plan.deployment,
          lastPlanHash: "a".repeat(64),
          lastApplyAt: "2026-12-10T09:00:00.000Z",
          firstDeployAt: "2026-12-10T09:30:00.000Z",
        },
      });
      return DeployPlanSchema.parse({
        ...deployed,
        deployment: {
          ...deployed.deployment,
          provisionedPlanSha256: provisionedPlanSha256(deployed, "0.2.0"),
          provisionedBy: "0.2.0",
        },
      });
    }

    it("lists both Hetzner servers, and deletes data only with its own name typed", async () => {
      const s = await setup(deployedNative("hetzner"));
      const asked: DestroyPreview[] = [];
      await runDestroy(s.deps, {
        services: s.services,
        snapshot: false,
        confirm: async (preview) => {
          asked.push(preview);
          return true;
        },
      });
      expect(asked.map((p) => [p.name, p.server])).toEqual([
        ["shop", undefined],
        ["shop-data", "data"],
      ]);
      expect(asked[0]?.servers).toEqual([
        "Server app: the Hetzner Cloud server shop is deleted; OpsCrew takes no snapshot of it.",
        "Server data: the Hetzner Cloud server shop-data is deleted with the PostgreSQL database on it and any snapshots of it there; OpsCrew takes no snapshot of it.",
      ]);

      const kept = await setup(deployedNative("hetzner"));
      await expect(
        runDestroy(kept.deps, {
          services: kept.services,
          snapshot: false,
          confirm: async (preview) => preview.server === undefined,
        }),
      ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
      expect(kept.engine.applied).toEqual([]);
    });

    /**
     * Two servers the user owns, the game on one and MariaDB on the other, each with a second
     * game's app `survival` (094). `home`: the game's files are still there.
     */
    async function ownServers(o: { home?: boolean } = {}) {
      const plan = deployedNative("own");
      const s = await setup(plan);
      const { projectId } = s.deps.paths;
      const survival = (facts: HostFacts): HostFacts => {
        const shop = facts.apps[0]?.record;
        if (shop === undefined || shop === null || facts.record === null) throw new Error("no app");
        const record = {
          ...shop,
          app: "survival",
          projectId: "survival-project",
          folders: appDirs("survival"),
          composeProject: "survival",
        };
        return HostFactsSchema.parse({
          ...facts,
          apps: [...facts.apps, { name: "survival", record }],
          record: { ...facts.record, apps: ["shop", "survival"] },
        }) as HostFacts;
      };
      const game = new FakeHostServer(
        HostFactsSchema.parse({
          ...survival(preparedServerFacts(projectId)),
          linuxGsm: [
            ...(o.home === false ? [] : [{ app: "shop", unit: true, home: true }]),
            { app: "survival", unit: true, home: true },
          ],
          linuxGsmUsers: [...(o.home === false ? [] : ["gamesrv-shop"]), "gamesrv-survival"],
        }) as HostFacts,
      );
      const data = new FakeHostServer(survival(preparedServerFacts(projectId)));
      const on = (host: string) => (host === GAME_HOST ? game : data);
      const adapter: HostAdapterApi = {
        inspect: (remote) => on(remote.host).inspect(remote),
        apply: (remote, hostPlan, options) => on(remote.host).apply(remote, hostPlan, options),
      };
      await recordOwnServer(s.deps.paths, {
        host: GAME_HOST,
        port: 22,
        user: "root",
        agent: true,
        reachable: true,
      });
      const deps = { ...s.deps, runner: ownRunner() };
      const services: DestroyServices = {
        ...s.services,
        engine: async () => new OwnEngine([], {}),
        remote: rootShell,
        own: {
          host: adapter,
          remote: ({ host }) => rootShell(host),
          verifyLogin: async () => true,
        },
      };
      const asked: DestroyPreview[] = [];
      const run = (deleteData: boolean, confirmed = true) =>
        runDestroy(deps, {
          services,
          hostKey: ED25519_FINGERPRINT,
          deleteData,
          confirm: async (preview) => {
            asked.push(preview);
            return confirmed;
          },
        });
      // What this computer keeps of the app, and what its servers' env files hold.
      const secrets = [fakeSecret("stripe-live-key", "db"), deps.env.HCLOUD_TOKEN ?? ""];
      await writeFile(join(deps.paths.root, ".env"), `DB_SECRET=${secrets[0]}\n`);
      expect(secrets.every((secret) => secret.length > 8)).toBe(true);
      return { ...s, deps, game, data, asked, run, secrets };
    }

    /** Each step a server's host plans changed, with whether its plan deletes data. */
    const changed = (server: FakeHostServer) =>
      server.applies.map((a) => [
        a.plan.purpose,
        a.plan.deleteData === true,
        a.plan.steps.filter((step) => step.state === "change").map((step) => step.id),
      ]);

    it("removes only OpsCrew's parts of this game from the user's own servers, keeping its files, user and data", async () => {
      const s = await ownServers();
      const result = await s.run(false);
      expect(s.asked[0]?.servers).toEqual([
        "Server app: the app, its private network and OpsCrew's records of them are removed; your server stays.",
        "Server data: OpsCrew's services, the private network and OpsCrew's setup are removed; your server stays.",
      ]);
      expect(s.asked[0]?.dataWarning).toBeUndefined();
      expect(s.game.facts.linuxGsm).toEqual([
        { app: "shop", unit: false, home: true },
        { app: "survival", unit: true, home: true },
      ]);
      expect(s.game.facts.linuxGsmUsers).toContain("gamesrv-shop");
      expect(result.remaining.join("\n")).toContain(
        "the game server's files in /srv/gamesrv/shop and its user gamesrv-shop",
      );
      expect(changed(s.game).every(([, deletes]) => deletes === false)).toBe(true);
      expect(changed(s.data).every(([, deletes]) => deletes === false)).toBe(true);
      // The second game keeps its app and OpsCrew's setup on both servers (094).
      for (const server of [s.game, s.data]) {
        expect(server.applies.some((a) => a.plan.purpose === "undo")).toBe(false);
        expect(server.facts.apps.map((app) => app.name)).toContain("survival");
      }
      expect(s.deps.reporter.text()).toContain("OpsCrew's setup stays on server data");
    });

    it("with --delete-data names the game's files and the database on data before anything goes", async () => {
      const s = await ownServers();
      await expect(s.run(true, false)).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
      const warning = s.asked[0]?.dataWarning ?? "";
      expect(warning).toContain(
        "its game server's files in /srv/gamesrv/shop with its user gamesrv-shop",
      );
      expect(warning).toContain(
        "the MariaDB database on server data with any snapshots of it there",
      );
      expect(warning).not.toContain("survival");
      expect(s.deps.reporter.text()).toContain("the MariaDB database on server data");
      expect([...s.game.applies, ...s.data.applies]).toEqual([]);

      const done = await ownServers();
      await done.run(true);
      expect(done.game.facts.linuxGsm).toEqual([{ app: "survival", unit: true, home: true }]);
      expect(done.game.facts.linuxGsmUsers).toEqual(["gamesrv-survival"]);
      expect(changed(done.data)[0]?.slice(0, 2)).toEqual(["teardown", true]);
      const shown = JSON.stringify([
        done.asked,
        done.handler.requests,
        done.deps.audit.entries,
        done.deps.reporter.text(),
      ]);
      for (const secret of done.secrets) expect(shown).not.toContain(secret);
    });

    it("with --delete-data names the database on data even when the game host has no data left", async () => {
      const s = await ownServers({ home: false });
      s.game.facts = {
        ...s.game.facts,
        dirs: s.game.facts.dirs.map((dir) => ({ ...dir, entries: 0 })),
      };
      await expect(s.run(true, false)).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
      expect(s.asked[0]?.dataWarning).toContain("the MariaDB database on server data");
      expect([...s.game.applies, ...s.data.applies]).toEqual([]);
    });
  },
);

describe.skipIf(!findExecutable("git"))("--delete-data with the user's own extra server", () => {
  it("names the database on it beside the cloud server's own warning", async () => {
    const plan = deployedSplit("own");
    const s = await setup(plan);
    const host = ownDataServer(plan, s.deps.paths.projectId);
    const asked = async (deleteData: boolean) => {
      let warning: string | undefined;
      await runDestroy(s.deps, {
        services: {
          ...s.services,
          remote: rootShell,
          own: { host, verifyLogin: async () => true },
        },
        snapshot: false,
        deleteData,
        confirm: async (preview) => {
          warning = preview.dataWarning;
          return false;
        },
      }).catch(() => undefined);
      return warning ?? "";
    };
    expect(await asked(false)).not.toContain("server data");
    expect(await asked(true)).toContain("the PostgreSQL database on server data");
    expect(host.applies).toEqual([]);
  });
});
