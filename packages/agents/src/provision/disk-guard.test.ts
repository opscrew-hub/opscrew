import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputeCatalog, FetchLike } from "@opscrew/contracts";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import type { CloudProvider, DeployPlan } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { afterEach, describe, expect, it } from "vitest";
import { createdPlan } from "../design/created";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import {
  createProject,
  createTestPhaseDeps,
  euCatalog,
  FakeEngine,
  FakeGitHub,
  MemoryCatalog,
  offer,
  ownPlan,
  planJsonFor,
  projectRunner,
  ScriptedApprovalHandler,
  testPlan,
} from "../testing";
import {
  checkStorageVolumeSpace,
  requireNoSmallerDisk,
  STORAGE_SNAPSHOT_HEADROOM_BYTES,
  storageVolumeSpaceRequired,
} from "./disk-guard";
import { runProvision } from "./run";

const APPLIED = { lastApplyAt: "2026-10-11T12:30:00.000Z", lastPlanHash: "a".repeat(64) };

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A deployed plan (Hetzner, nbg1) whose app server is `serverType`, with extra `servers`. */
function deployedPlan(
  serverType: string,
  servers: DeployPlan["servers"] = undefined,
  provider: CloudProvider = "hetzner",
): DeployPlan {
  const plan = testPlan({ provider });
  return {
    ...plan,
    target: { ...plan.target, serverType },
    deployment: APPLIED,
    ...(servers !== undefined ? { servers } : {}),
  } as DeployPlan;
}

function extra(
  name: string,
  location: string,
  serverType: string,
): NonNullable<DeployPlan["servers"]>[number] {
  return {
    name,
    target: { provider: "hetzner", mode: "vps-compose", location, serverType, backups: false },
  };
}

/** A project root whose committed `terraform.tfvars.json` holds `tfvars` (the last render). */
async function rootWith(plan: DeployPlan, tfvars: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-disk-guard-"));
  roots.push(root);
  await mkdir(join(root, plan.infra.dir), { recursive: true });
  await writeFile(join(root, plan.infra.dir, "terraform.tfvars.json"), JSON.stringify(tfvars));
  return root;
}

/** The catalogue fake, recording each provider and location asked for. */
function catalogs(catalog: ComputeCatalog = euCatalog()) {
  const asked: string[] = [];
  return {
    asked,
    catalogFor: async (provider: CloudProvider, location?: string) => {
      asked.push(`${provider} ${location ?? "-"}`);
      return catalog;
    },
  };
}

async function refusal(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

describe("requireNoSmallerDisk", () => {
  it("refuses the app's server moving to a type with a smaller disk, before any change", async () => {
    const plan = deployedPlan("cx23");
    const root = await rootWith(plan, { location: "nbg1", server_type: "cx33" });
    const { catalogFor } = catalogs();

    const error = await refusal(
      requireNoSmallerDisk({ root, plan, catalogFor, command: "opscrew provision" }),
    );
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toBe(
      "Server app can't move from cx33 (80 GB disk) to cx23 (40 GB): Hetzner Cloud can't make a server's disk smaller, and the attempt would leave the server switched off. Set its serverType back to cx33, or pick a type with at least 80 GB of disk. Nothing was changed.",
    );
    expect(error.hint).toContain("opscrew provision");
  });

  it("refuses an extra server's smaller disk and names every one", async () => {
    const plan = deployedPlan("cx23", [extra("db", "nbg1", "cx33"), extra("jobs", "nbg1", "cx23")]);
    const root = await rootWith(plan, {
      location: "nbg1",
      server_type: "cx33",
      db_location: "nbg1",
      db_server_type: "cx43",
      jobs_location: "nbg1",
      jobs_server_type: "cx23",
    });
    const error = await refusal(
      requireNoSmallerDisk({ root, plan, ...catalogs(), command: "opscrew provision" }),
    );
    expect(error.message).toContain("Server app can't move from cx33 (80 GB disk) to cx23 (40 GB)");
    expect(error.message).toContain("Server db can't move from cx43 (160 GB disk) to cx33 (80 GB)");
    expect(error.message).not.toContain("jobs");
    expect(error.message.endsWith("Nothing was changed.")).toBe(true);
  });

  it("says a DigitalOcean Droplet", async () => {
    const plan = deployedPlan("s-1vcpu-2gb", undefined, "digitalocean");
    const root = await rootWith(plan, { location: "fra1", server_type: "s-2vcpu-4gb" });
    const droplet = (id: string, diskGb: number, price: number) =>
      offer({
        id,
        vcpus: 2,
        memoryGb: 4,
        diskGb,
        price,
        provider: "digitalocean",
        location: "fra1",
      });
    const catalog = new MemoryCatalog(
      [droplet("s-1vcpu-2gb", 50, 12), droplet("s-2vcpu-4gb", 80, 24)],
      undefined,
      "digitalocean",
    );
    const { asked, catalogFor } = catalogs(catalog);
    const error = await refusal(
      requireNoSmallerDisk({ root, plan, catalogFor, command: "opscrew provision" }),
    );
    expect(error.message).toBe(
      "Server app can't move from s-2vcpu-4gb (80 GB disk) to s-1vcpu-2gb (50 GB): DigitalOcean can't make a Droplet's disk smaller. Set its serverType back to s-2vcpu-4gb, or pick a type with at least 80 GB of disk. Nothing was changed.",
    );
    expect(asked).toEqual(["digitalocean fra1"]);
  });

  it("still refuses when the current type is no longer sold where the server runs", async () => {
    const plan = deployedPlan("cx23");
    const root = await rootWith(plan, { location: "nbg1", server_type: "cx33" });
    // cx33 is sold only in fsn1 now; its disk is still the type's own.
    const catalog = new MemoryCatalog([
      offer({ id: "cx23", vcpus: 2, memoryGb: 4, diskGb: 40, price: 5.49 }),
      offer({ id: "cx33", vcpus: 4, memoryGb: 8, diskGb: 80, price: 8.49, location: "fsn1" }),
    ]);
    const error = await refusal(
      requireNoSmallerDisk({ root, plan, ...catalogs(catalog), command: "opscrew provision" }),
    );
    expect(error.message).toContain("Server app can't move from cx33 (80 GB disk) to cx23 (40 GB)");
  });

  it("refuses a type the provider has none of in the location now, before any change", async () => {
    // Live 2026-11-20: Hetzner switched the server off, then had no cx33 to place in nbg1.
    const base = euCatalog();
    const catalog: ComputeCatalog = {
      provider: base.provider,
      extras: (location) => base.extras(location),
      listOffers: async (location) =>
        (await base.listOffers(location)).map((o) =>
          o.id === "cx33" && o.location === "nbg1" ? { ...o, available: false } : o,
        ),
    };
    const plan = deployedPlan("cx33");
    const root = await rootWith(plan, { location: "nbg1", server_type: "cx23" });
    const error = await refusal(
      requireNoSmallerDisk({
        root,
        plan,
        catalogFor: async () => catalog,
        command: "opscrew provision",
      }),
    );
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toBe(
      "Server app can't move to cx33 now: Hetzner Cloud has none free in nbg1 right now, and the attempt would leave the server switched off. Set its serverType back to cx23 or pick a type Hetzner Cloud has there, or run `opscrew provision` again later. Nothing was changed.",
    );
  });

  it("lets a larger disk and the same disk through", async () => {
    // cx23 → cx33 grows the disk; cx33 (80 GB) → cpx22 (80 GB) keeps it.
    const plan = deployedPlan("cx33", [extra("db", "nbg1", "cpx22")]);
    const root = await rootWith(plan, {
      location: "nbg1",
      server_type: "cx23",
      db_location: "nbg1",
      db_server_type: "cx33",
    });
    await expect(
      requireNoSmallerDisk({ root, plan, ...catalogs(), command: "opscrew provision" }),
    ).resolves.toEqual([]);
  });

  it("warns, and lets through, a type the catalogue doesn't know", async () => {
    const plan = deployedPlan("cx99");
    const root = await rootWith(plan, { location: "nbg1", server_type: "cx33" });
    const warnings = await requireNoSmallerDisk({
      root,
      plan,
      ...catalogs(),
      command: "opscrew provision",
    });
    expect(warnings).toEqual([
      "Hetzner Cloud's catalogue doesn't list cx99, so OpsCrew couldn't check that server app's new type has at least the disk of cx33. Hetzner Cloud can't make a server's disk smaller, and the attempt would leave the server switched off: check the type before you approve.",
    ]);
  });

  it("lets a new server and a replaced one (another location) through without the catalogue", async () => {
    const plan = deployedPlan("cx23", [extra("db", "nbg1", "cx23")]);
    // The app's server moves to another location (a new server); db is not deployed yet.
    const root = await rootWith(plan, { location: "fsn1", server_type: "cx33" });
    const { asked, catalogFor } = catalogs();
    await expect(
      requireNoSmallerDisk({ root, plan, catalogFor, command: "opscrew provision" }),
    ).resolves.toEqual([]);
    expect(asked).toEqual([]);
  });

  it("checks nothing before the servers exist", async () => {
    const plan = { ...deployedPlan("cx23"), deployment: { lastPlanHash: "b".repeat(64) } };
    const root = await rootWith(plan, { location: "nbg1", server_type: "cx33" });
    const { asked, catalogFor } = catalogs();
    await expect(
      requireNoSmallerDisk({ root, plan, catalogFor, command: "opscrew provision" }),
    ).resolves.toEqual([]);
    expect(asked).toEqual([]);
  });

  it("refuses a created own server's smaller disk, lets a larger size through, and warns of a custom one", async () => {
    const creator = CLOUD_PROVIDERS.find(
      ({ id, terraform }) => setsUpByHostPlan(id) && !terraform.connectorServerAdoption,
    );
    if (creator === undefined) throw new Error("no provider sets its servers up by host plans");
    const ladder = creator.connector({ env: {} }).catalog();
    const [small, medium] = (await ladder.listOffers()).sort((a, b) => a.diskGb - b.diskGb);
    if (small === undefined || medium === undefined) throw new Error("no sizes");
    const { asked, catalogFor } = catalogs(ladder);
    const created = (serverType: string): DeployPlan => ({
      ...createdPlan(ownPlan({ proxied: false }), {
        provider: creator.id as CloudProvider,
        serverType,
      }),
      deployment: APPLIED,
    });
    const plan = created(small.id);
    const root = await rootWith(plan, { app_name: "shop", server_type: medium.id });

    const error = await refusal(
      requireNoSmallerDisk({ root, plan, catalogFor, command: "opscrew provision" }),
    );
    const { displayName, serverNoun } = creator;
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toBe(
      `The ${serverNoun} OpsCrew created can't move from ${medium.id} (${medium.diskGb} GB disk) to ${small.id} (${small.diskGb} GB): ${displayName} can't make a ${serverNoun}'s disk smaller. Set target.created.serverType back to ${medium.id}, or pick a size with at least ${medium.diskGb} GB of disk. Nothing was changed.`,
    );
    expect(asked).toEqual([`${creator.id} -`]);

    const larger = await rootWith(plan, { app_name: "shop", server_type: small.id });
    const guard = (serverType: string) =>
      requireNoSmallerDisk({
        root: larger,
        plan: created(serverType),
        catalogFor,
        command: "opscrew provision",
      });
    await expect(guard(medium.id)).resolves.toEqual([]);
    // Back to what the last provision left, after a declined plan of a larger one (#583).
    await expect(
      requireNoSmallerDisk({ root, plan: asLeft(plan), catalogFor, command: "opscrew provision" }),
    ).resolves.toEqual([]);
    // A custom size isn't refused, but the check it couldn't make is said.
    await expect(guard("c6-m12-d100")).resolves.toEqual([
      `${displayName}'s catalogue doesn't list c6-m12-d100, so OpsCrew couldn't check that the ${serverNoun} OpsCrew created keeps at least the disk of ${small.id}. ${displayName} can't make a ${serverNoun}'s disk smaller: check the size before you approve.`,
    ]);
  });
});

/** `plan` as the last provision left it, by its own record. */
function asLeft(plan: DeployPlan): DeployPlan {
  const provisionedBy = "0.2.17";
  return {
    ...plan,
    deployment: {
      ...plan.deployment,
      provisionedPlanSha256: provisionedPlanSha256(plan, provisionedBy),
      provisionedBy,
    },
  };
}

describe("requireNoSmallerDisk after a run that only planned, whose files hold other types (#583)", () => {
  const command = "opscrew provision";

  it("lets plan.yaml go back to what the last provision left, whatever the files say", async () => {
    // cx23 runs; a declined plan would have made it a cx33.
    const plan = deployedPlan("cx23");
    const root = await rootWith(plan, { location: "nbg1", server_type: "cx33" });
    await expect(
      requireNoSmallerDisk({ root, plan: asLeft(plan), ...catalogs(), command }),
    ).resolves.toEqual([]);
    await refusal(requireNoSmallerDisk({ root, plan, ...catalogs(), command }));
  });

  it("refuses a smaller disk by the infrastructure plan's own change", async () => {
    // cx33 and cx43 run; the files hold the smaller types already.
    const plan = deployedPlan("cx23", [extra("db", "nbg1", "cx33")]);
    const root = await rootWith(plan, {
      location: "nbg1",
      server_type: "cx23",
      db_location: "nbg1",
      db_server_type: "cx33",
    });
    await expect(requireNoSmallerDisk({ root, plan, ...catalogs(), command })).resolves.toEqual([]);
    const planned = {
      changes: ["server", "server_db"].map((module) => ({
        address: `module.${module}.hcloud_server.this`,
        type: "hcloud_server",
        name: "this",
        provider: "registry.opentofu.org/hetznercloud/hcloud",
        action: "update" as const,
      })),
      planJson: {
        variables: { server_type: { value: "cx23" }, db_server_type: { value: "cx33" } },
        resource_changes: [
          { module: "server", from: "cx33", to: "cx23" },
          { module: "server_db", from: "cx43", to: "cx33" },
        ].map(({ module, from, to }) => ({
          address: `module.${module}.hcloud_server.this`,
          change: { before: { server_type: from }, after: { server_type: to } },
        })),
      },
    };
    const { message } = await refusal(
      requireNoSmallerDisk({ root, plan, ...catalogs(), command, planned }),
    );
    expect(message).toContain("Server app can't move from cx33 (80 GB disk) to cx23 (40 GB)");
    expect(message).toContain("Server db can't move from cx43 (160 GB disk) to cx33 (80 GB)");
  });
});

const HCLOUD = fakeSecret("hcloud-token");

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A fake Hetzner API with cx23 (40 GB) and cx33 (80 GB) in nbg1. */
const hetznerApi: FetchLike = async (input, init) => {
  const url = new URL(String(input));
  if (new Headers(init?.headers).get("authorization") !== `Bearer ${HCLOUD}`) {
    return json({ error: { message: "bad token" } }, 401);
  }
  if (url.pathname === "/v1/locations") {
    return json({ locations: [{ id: 1, name: "nbg1", country: "DE", city: "Nuremberg" }] });
  }
  if (url.pathname === "/v1/server_types") {
    const price = (net: string) => ({ net, gross: net });
    const type = (id: number, name: string, cores: number, memory: number, disk: number) => ({
      id,
      name,
      cores,
      memory,
      disk,
      cpu_type: "shared",
      architecture: "x86",
      deprecated: false,
      prices: [{ location: "nbg1", price_hourly: price("0.01"), price_monthly: price("5.4900") }],
      locations: [{ id: 1, name: "nbg1", available: true }],
    });
    return json({
      server_types: [type(1, "cx23", 2, 4, 40), type(2, "cx33", 4, 8, 80)],
      meta: { pagination: { page: 1, per_page: 50, next_page: null } },
    });
  }
  if (url.pathname === "/v1/pricing") return json({ pricing: { currency: "EUR" } });
  return json({ error: { message: "not found" } }, 404);
};

describe.skipIf(!findExecutable("git"))("provision with a smaller disk", () => {
  it("stops before the IaC engine, any approval or any file, and leaks no token", async () => {
    const plan = deployedPlan("cx23");
    const project = await createProject(plan);
    roots.push(project.root, project.bare);
    const tfvarsFile = join(project.root, plan.infra.dir, "terraform.tfvars.json");
    const tfvars = `${JSON.stringify({ location: "nbg1", server_type: "cx33" })}\n`;
    await mkdir(join(project.root, plan.infra.dir), { recursive: true });
    await writeFile(tfvarsFile, tfvars);
    const engine = new FakeEngine();
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: {
        ...process.env,
        OPSCREW_HOME: join(project.root, ".home-opscrew"),
        HCLOUD_TOKEN: HCLOUD,
      },
      runner: projectRunner(),
      approvalHandler: handler,
      fetch: hetznerApi,
    });
    deps.redactor.addLiteral(HCLOUD, "HCLOUD_TOKEN");
    let engineAsked = false;

    const error = await refusal(
      runProvision(deps, {
        services: {
          engine: async () => {
            engineAsked = true;
            return engine;
          },
          provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
          github: new FakeGitHub(),
        },
      }),
    );
    expect(error.message).toContain(
      "Server app can't move from cx33 (80 GB disk) to cx23 (40 GB): Hetzner Cloud can't make a server's disk smaller",
    );
    expect(error.message.endsWith("Nothing was changed.")).toBe(true);
    expect(engineAsked).toBe(false);
    expect(engine.calls).toEqual([]);
    expect(handler.requests).toEqual([]);
    await expect(readFile(tfvarsFile, "utf8")).resolves.toBe(tfvars);
    await expect(readFile(join(project.root, plan.infra.dir, "main.tf"), "utf8")).rejects.toThrow();
    const printed = `${deps.reporter.text()}\n${JSON.stringify(deps.audit.entries)}\n${error.message}\n${error.hint}`;
    expect(printed).not.toContain(HCLOUD);

    // The files hold the smaller type already (a plan that was declined): the plan itself says it.
    await writeFile(tfvarsFile, `${JSON.stringify({ location: "nbg1", server_type: "cx23" })}\n`);
    const address = "module.server.hcloud_server.this";
    const shrinks = new FakeEngine({
      changes: [
        {
          address,
          type: "hcloud_server",
          name: "this",
          provider: "registry.opentofu.org/hetznercloud/hcloud",
          action: "update",
        },
      ],
      planJson: {
        ...(planJsonFor() as Record<string, unknown>),
        variables: { server_type: { value: "cx23" } },
        resource_changes: [
          {
            address,
            type: "hcloud_server",
            change: {
              actions: ["update"],
              before: { server_type: "cx33" },
              after: { server_type: "cx23" },
              after_unknown: { firewall_ids: true, ssh_keys: [true] },
            },
          },
        ],
      },
    });
    for (const planOnly of [true, false]) {
      const late = await refusal(
        runProvision(deps, {
          planOnly,
          skipOtherAppsCheck: true,
          push: false,
          secrets: false,
          services: {
            engine: async () => shrinks,
            provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
            github: new FakeGitHub(),
          },
        }),
      );
      expect(late.message).toContain("Server app can't move from cx33 (80 GB disk) to cx23");
      expect(late.message).toContain("OpsCrew applied nothing of this infrastructure plan.");
    }
    expect(handler.requests.filter((request) => request.kind === "iac-apply")).toEqual([]);
    expect(shrinks.applied).toEqual([]);
  });
});

describe("storage volume snapshot space check (feature 076, T7617)", () => {
  it("requires folder size plus 1 GiB headroom", () => {
    expect(STORAGE_SNAPSHOT_HEADROOM_BYTES).toBe(1024 * 1024 * 1024);
    expect(storageVolumeSpaceRequired(500_000_000)).toBe(500_000_000 + 1024 * 1024 * 1024);
    expect(storageVolumeSpaceRequired(0)).toBe(1024 * 1024 * 1024);
  });

  it("passes when free space is at least folder size plus 1 GiB", () => {
    const folderBytes = 2 * 1024 * 1024 * 1024;
    const result = checkStorageVolumeSpace(folderBytes, 3 * 1024 * 1024 * 1024);
    expect(result).toEqual({
      ok: true,
      neededBytes: 3 * 1024 * 1024 * 1024,
    });
  });

  it("fails and reports how much space is needed when free space is below folder size plus 1 GiB", () => {
    const folderBytes = 2 * 1024 * 1024 * 1024;
    const freeBytes = 2 * 1024 * 1024 * 1024;
    const result = checkStorageVolumeSpace(folderBytes, freeBytes);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected insufficient space");
    expect(result.neededBytes).toBe(3 * 1024 * 1024 * 1024);
    expect(result.message).toContain("3.00 GB");
    expect(result.message).toContain("2.00 GB");
    expect(result.message).toContain("Not enough free space on the storage volume");
  });
});
