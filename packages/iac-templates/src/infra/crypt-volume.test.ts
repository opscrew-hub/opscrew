// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are HCL interpolation, not JavaScript templates.
/**
 * Feature 081 (T8112): the app server's encrypted data volume (`module "volume_app"`,
 * `volumeIds` on server-side attachment providers, `var.volume_gb`, and `output "crypt_volume"`).
 */
import { type CloudProvider, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { testCloudflareAccount, testContext, testPlan } from "../__fixtures__/plans";
import type { RenderContext, RenderedFile } from "../types";
import { STUB_VOLUME_FILE } from "./__fixtures__/volume-provider";
import { renderInfra } from "./index";

vi.mock("@opscrew/providers", async (importOriginal) => {
  const { withVolumeProviders } = await import("./__fixtures__/volume-provider");
  return withVolumeProviders(await importOriginal());
});

const root = (files: readonly RenderedFile[], name: string) =>
  files.find((f) => f.path === `opscrew/infra/prod/${name}`)?.content ?? "";

function moduleBody(main: string, name: string): string {
  const match = new RegExp(`module "${name}" \\{\\n([\\s\\S]*?)\\n\\}`).exec(main);
  if (!match?.[1]) throw new Error(`no module ${name}`);
  return match[1];
}

function args(body: string): Record<string, string> {
  return Object.fromEntries(
    [...body.matchAll(/^ {2}(\w+) += (.*)$/gm)].map((m) => [m[1], (m[2] ?? "").trim()]),
  );
}

const ctx = (o: Partial<RenderContext> = {}) =>
  testContext({ cloudflare: testCloudflareAccount(), ...o });

function encryptedPlan(
  provider: CloudProvider,
  dataEncryption: { backing: "volume" | "file"; sizeGb: number },
) {
  const base = testPlan({ provider, domain: "shop.example.com" });
  return { ...base, dataEncryption };
}

describe("app server encrypted data volume (081, T8112)", () => {
  it("renders module volume_app, volume_gb variable/tfvars, crypt_volume output, and vendors the volume module on Hetzner (volume-side attach)", () => {
    const plan = encryptedPlan("hetzner", { backing: "volume", sizeGb: 25 });
    const files = renderInfra(plan, ctx());
    const main = root(files, "main.tf");

    const serverArgs = args(moduleBody(main, "server"));
    expect(serverArgs.volume_ids).toBeUndefined();

    expect(args(moduleBody(main, "volume_app"))).toEqual({
      source: '"../modules/hetzner-volume"',
      name: '"${var.app_name}-app-volume"',
      location: "var.location",
      size_gb: "var.volume_gb",
      server_id: "module.server.server_id",
      delete_protection: "var.delete_protection",
      labels: '{ "managed-by" = "opscrew", app = var.app_name }',
    });
    expect(main.indexOf('module "volume_app"')).toBeGreaterThan(main.indexOf('module "server"'));

    expect(root(files, "variables.tf")).toContain('variable "volume_gb" {');
    expect(JSON.parse(root(files, "terraform.tfvars.json")).volume_gb).toBe(25);
    expect(root(files, "outputs.tf")).toContain(
      [
        'output "crypt_volume" {',
        "  value = {",
        "    volume_id   = module.volume_app.volume_id",
        "    device_path = module.volume_app.device_path",
        "    size_gb     = var.volume_gb",
        "  }",
        "}",
      ].join("\n"),
    );
    expect(files.map((f) => f.path)).toContain(
      `opscrew/infra/modules/hetzner-volume/${STUB_VOLUME_FILE}`,
    );
  });

  it("passes volume_ids to module server on DigitalOcean (server-side attach)", () => {
    const plan = encryptedPlan("digitalocean", { backing: "volume", sizeGb: 40 });
    const files = renderInfra(plan, ctx());
    const main = root(files, "main.tf");

    const serverArgs = args(moduleBody(main, "server"));
    expect(serverArgs.volume_ids).toBe("[module.volume_app.volume_id]");

    const volArgs = args(moduleBody(main, "volume_app"));
    expect(volArgs).toEqual({
      source: '"../modules/digitalocean-volume"',
      name: '"${var.app_name}-app-volume"',
      location: "var.location",
      size_gb: "var.volume_gb",
      labels: '{ "managed-by" = "opscrew", app = var.app_name }',
    });
    expect(JSON.parse(root(files, "terraform.tfvars.json")).volume_gb).toBe(40);
    expect(root(files, "outputs.tf")).toContain('output "crypt_volume" {');
    expect(files.map((f) => f.path)).toContain(
      `opscrew/infra/modules/digitalocean-volume/${STUB_VOLUME_FILE}`,
    );
  });

  it("renders the exact same root byte for byte for backing: file and for plans without dataEncryption (SC-8106)", () => {
    const plain = testPlan({ provider: "hetzner", domain: "shop.example.com" });
    const fileBacked = DeployPlanSchema.parse({
      ...plain,
      dataEncryption: { backing: "file", sizeGb: 20 },
    });
    expect(renderInfra(fileBacked, ctx())).toEqual(renderInfra(plain, ctx()));
    expect(root(renderInfra(fileBacked, ctx()), "main.tf")).not.toContain("volume_app");
    expect(root(renderInfra(fileBacked, ctx()), "outputs.tf")).not.toContain("crypt_volume");
    expect(
      JSON.parse(root(renderInfra(fileBacked, ctx()), "terraform.tfvars.json")),
    ).not.toHaveProperty("volume_gb");
  });

  it("keeps module volume_app as a separate module so replacing module.server never destroys the volume", () => {
    const plan = encryptedPlan("hetzner", { backing: "volume", sizeGb: 30 });
    const main = root(renderInfra(plan, ctx()), "main.tf");
    // Volume lives in its own root-level module call, never nested inside module.server.
    expect(main).toContain('module "volume_app" {');
    expect(moduleBody(main, "server")).not.toContain("hetzner-volume");
  });

  it("throws a plain English error when backing is volume on a provider with no volumeModule", () => {
    const plan = {
      ...testPlan({ provider: "contabo", domain: "shop.example.com" }),
      dataEncryption: { backing: "volume" as const, sizeGb: 20 },
    };
    expect(() => renderInfra(plan, ctx())).toThrow(/no volume OpsCrew can attach/i);
  });
});
