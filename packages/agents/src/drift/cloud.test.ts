/**
 * `opscrew drift` on AWS, Azure and Google Cloud (issue #531), from the command's own entry point:
 * the files, the live resources and what isn't applied yet, and never a change.
 */
import { appendFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedCloudProviderId } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { CLOUD_FACTS, MANAGED_CLOUDS, managedCloudProject } from "../testing";
import { driftNextSteps, renderDriftReport, runDrift } from "./index";
import { changedPaths, ignoredByCode } from "./managed";

/** A changed scaling limit of each cloud as its engine reports it, with the name drift gives it. */
const SCALING: Record<
  ManagedCloudProviderId,
  { address: string; before: unknown; after: unknown; attribute: string; named: string }
> = {
  aws: {
    address: "aws_appautoscaling_target.app",
    before: { max_capacity: 3 },
    after: { max_capacity: 9 },
    attribute: "max_capacity",
    named: "max_capacity",
  },
  azure: {
    address: "azurerm_container_app.app",
    before: { template: [{ max_replicas: 3, container: [{ image: "shop:1" }] }] },
    after: { template: [{ max_replicas: 9, container: [{ image: "shop:2" }] }] },
    attribute: "template",
    named: "template.max_replicas",
  },
  gcp: {
    address: "google_cloud_run_v2_service.app",
    before: {
      template: [{ scaling: [{ max_instance_count: 3 }], containers: [{ image: "shop:1" }] }],
    },
    after: {
      template: [{ scaling: [{ max_instance_count: 9 }], containers: [{ image: "shop:2" }] }],
    },
    attribute: "template",
    named: "template.scaling.max_instance_count",
  },
};

function changed(address: string, attributes: string[]) {
  const [type = "", name = ""] = address.split(".");
  return { address, type, name, provider: "test", action: "update" as const, attributes };
}

describe.each(MANAGED_CLOUDS)("opscrew drift on %s", (id) => {
  const { name } = CLOUD_FACTS[id];

  it("finds nothing after provision, and only reads", async () => {
    const { deps, services, engine, cloud } = await managedCloudProject(id);
    const report = await runDrift(deps, { services });
    expect(report.files).toEqual({ changed: [], created: [] });
    expect({ drift: report.drift, pending: report.pending }).toEqual({ drift: [], pending: [] });
    expect(report.provider).toBe(id);
    expect(engine.planned.map((p) => p.refreshOnly)).toEqual([true, false]);
    expect(engine.applied).toBe(0);
    // The plan files are gone, so nobody can approve one.
    expect(
      (await readdir(deps.paths.files.plansDir)).filter((file) => file.startsWith("drift-")),
    ).toEqual([]);
    expect(cloud.calls.map((c) => c.method)).toContain("verifyCredentials");
    expect(cloud.calls.map((c) => c.method)).not.toContain("writeSecrets");
    expect(deps.audit.entries).toContainEqual(expect.objectContaining({ action: "drift-check" }));
  });

  it("names an edited file, a missing one and what isn't applied yet", async () => {
    const { deps, plan, services, engine } = await managedCloudProject(id);
    const dir = join(deps.paths.root, plan.infra.dir);
    const [first = "", second = ""] = (await readdir(dir)).filter((f) => f.endsWith(".tf")).sort();
    await appendFile(join(dir, first), "# mine\n");
    await rm(join(dir, second));
    engine.pending = [
      { address: "test.one", type: "test", name: "one", provider: "test", action: "create" },
    ];
    const report = await runDrift(deps, { services });
    expect(report.clean).toBe(false);
    expect(report.files).toEqual({
      changed: [`${plan.infra.dir}/${first}`],
      created: [`${plan.infra.dir}/${second}`],
    });
    const text = renderDriftReport(report, plan);
    expect(text).toContain("test.one (not applied yet)");
  });

  it("names a scaling limit changed in the console, without its value, and not the deployed image", async () => {
    const { deps, plan, services, engine } = await managedCloudProject(id);
    const { address, before, after, attribute, named } = SCALING[id];
    engine.drift = [changed(address, [attribute])];
    engine.driftJson = [{ address, change: { before, after } }];
    const report = await runDrift(deps, { services });
    expect(report.drift).toEqual([changed(address, [named])]);
    const text = renderDriftReport(report, plan);
    expect(text).toContain(`~ ${address}: ${named} changed`);
    expect(text).toContain(`for example in the ${name} or Cloudflare console`);
    expect(text).not.toMatch(/shop:2|9 /);
    expect(driftNextSteps(report, plan)[0]).toContain("opscrew provision");
  });

  it("stops before anything is deployed, and when the cloud refuses the credentials", async () => {
    const designed = await managedCloudProject(id, { deployed: false });
    await expect(runDrift(designed.deps, { services: designed.services })).rejects.toMatchObject({
      message: expect.stringContaining("This computer holds no state of prod's resources"),
    });
    let ok = true;
    const refused = await managedCloudProject(id, {
      cloud: { verifyCredentials: async () => ({ ok, ...(ok ? {} : { error: "expired token" }) }) },
    });
    ok = false;
    await expect(runDrift(refused.deps, { services: refused.services })).rejects.toMatchObject({
      code: "CREDENTIALS_INVALID",
      message: "expired token",
    });
    expect(refused.engine.planned).toEqual([]);
  });
});

describe("what the code leaves to others", () => {
  it("is read from the rendered files", () => {
    const content = [
      'resource "aws_ecs_service" "app" {',
      "  desired_count = 2",
      "  lifecycle {",
      "    ignore_changes = [desired_count, task_definition]",
      "  }",
      "}",
      'resource "azurerm_container_app" "app" {',
      "  lifecycle {",
      "    ignore_changes = [template[0].container[0].image]",
      "  }",
      "}",
      'resource "aws_vpc" "main" {',
      "}",
      "",
    ].join("\n");
    expect([...ignoredByCode([{ path: "a.tf", kind: "iac", content }])]).toEqual([
      ["aws_ecs_service.app", ["desired_count", "task_definition"]],
      ["azurerm_container_app.app", ["template.container.image"]],
    ]);
  });

  it("takes an empty value as none, and names a block that came or went itself", () => {
    expect(changedPaths({ a: null, b: [], c: "" }, { a: "", b: null })).toEqual([]);
    expect(changedPaths({ a: [{ b: 1, c: 2 }] }, { a: [] })).toEqual(["a"]);
    expect(changedPaths({ a: [{ b: 1 }, { b: 2 }] }, { a: [{ b: 3 }, { b: 4 }] })).toEqual(["a.b"]);
  });
});
