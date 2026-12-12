// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are HCL interpolation, not JavaScript templates.
/**
 * The storage server in the infrastructure root (feature 076, design 2): its module call, its
 * volume, the volume's size and output, and the DNS records of its hostname. No built-in provider
 * declares a volume yet, so Hetzner and DigitalOcean get stub volume modules here.
 */
import { describe, expect, it, vi } from "vitest";
import { testCloudflareAccount, testContext } from "../__fixtures__/plans";
import type { RenderContext, RenderedFile } from "../types";
import { STORAGE_HOSTNAME, storagePlan } from "./__fixtures__/storage-server";
import { STUB_VOLUME_FILE } from "./__fixtures__/volume-provider";
import { renderInfra } from "./index";

vi.mock("@opscrew/providers", async (importOriginal) => {
  const { withVolumeProviders } = await import("./__fixtures__/volume-provider");
  return withVolumeProviders(await importOriginal());
});

const root = (files: readonly RenderedFile[], name: string) =>
  files.find((f) => f.path === `opscrew/infra/prod/${name}`)?.content ?? "";

/** The body of `module "<name>"` in `main`. */
function moduleBody(main: string, name: string): string {
  const match = new RegExp(`module "${name}" \\{\\n([\\s\\S]*?)\\n\\}`).exec(main);
  if (!match?.[1]) throw new Error(`no module ${name}`);
  return match[1];
}

/** `name = value` arguments of a module body, whitespace-normalised. */
function args(body: string): Record<string, string> {
  return Object.fromEntries(
    [...body.matchAll(/^ {2}(\w+) += (.*)$/gm)].map((m) => [m[1], (m[2] ?? "").trim()]),
  );
}

/** The comment lines right above `module "<name>"`. */
function commentAbove(main: string, name: string): string[] {
  const lines = main.split("\n");
  const at = lines.indexOf(`module "${name}" {`);
  const comments: string[] = [];
  for (let i = at - 1; i >= 0 && lines[i]?.startsWith("#"); i--) comments.unshift(lines[i] ?? "");
  return comments;
}

function expectSnapshots(files: readonly RenderedFile[]): void {
  for (const name of ["versions.tf", "main.tf", "variables.tf", "outputs.tf"]) {
    expect(root(files, name), name).toMatchSnapshot(name);
  }
  expect(JSON.parse(root(files, "terraform.tfvars.json"))).toMatchSnapshot("terraform.tfvars.json");
}

const ctx = (o: Partial<RenderContext> = {}) =>
  testContext({ cloudflare: testCloudflareAccount(), ...o });

describe("a storage server OpsCrew creates, its volume attached on the volume's side (Hetzner)", () => {
  const files = renderInfra(storagePlan(), ctx());
  const main = root(files, "main.tf");

  it("serves the web from the storage server, open to all, with no volume_ids for a module that doesn't take them", () => {
    expect(commentAbove(main, "server_files")).toEqual([
      "# The files server: the storage server, its files on the volume below. Its web ports are open",
      "# to all: its name is DNS only.",
    ]);
    expect(args(moduleBody(main, "server_files"))).toEqual({
      source: '"../modules/hetzner-vps"',
      name: '"${var.app_name}-files"',
      location: "var.files_location",
      server_type: "var.files_server_type",
      image: "var.files_image",
      backups: "var.files_backups",
      delete_protection: "var.files_delete_protection",
      ssh_public_key: "var.deploy_ssh_public_key",
      ssh_allowed_cidrs: "var.ssh_allowed_cidrs",
      labels: '{ "managed-by" = "opscrew", app = var.app_name }',
      web: "true",
      http_allowed_cidrs: '["0.0.0.0/0", "::/0"]',
      wireguard_port: "51820",
      ssh_key_id: "module.server.ssh_key_id",
    });
  });

  it("renders module volume_files from the provider's arguments: its size from files_volume_gb, its delete protection the server's", () => {
    expect(commentAbove(main, "volume_files")).toEqual([
      "# The files server's volume, a module of its own: replacing the server moves only the",
      "# attachment, and the files stay.",
    ]);
    expect(args(moduleBody(main, "volume_files"))).toEqual({
      source: '"../modules/hetzner-volume"',
      name: '"${var.app_name}-files-volume"',
      location: "var.files_location",
      size_gb: "var.files_volume_gb",
      server_id: "module.server_files.server_id",
      delete_protection: "var.files_delete_protection",
      labels: '{ "managed-by" = "opscrew", app = var.app_name }',
    });
    // Right after the server's module call.
    expect(main.indexOf('module "volume_files"')).toBeGreaterThan(
      main.indexOf('module "server_files"'),
    );
  });

  it("declares files_volume_gb and writes the plan's size to terraform.tfvars.json", () => {
    expect(root(files, "variables.tf")).toContain(
      [
        'variable "files_volume_gb" {',
        "  description = \"Size in GB of the files server's volume, which keeps the app's files. It can only grow.\"",
        "  type        = number",
        "}",
      ].join("\n"),
    );
    expect(JSON.parse(root(files, "terraform.tfvars.json")).files_volume_gb).toBe(50);
  });

  it("outputs storage_volume: the volume's id, the path the mount step finds it at, and its size", () => {
    expect(root(files, "outputs.tf")).toContain(
      [
        "# The storage server's volume: its id, the path its server finds it at, and its size in GB.",
        'output "storage_volume" {',
        "  value = {",
        "    volume_id   = module.volume_files.volume_id",
        "    device_path = module.volume_files.device_path",
        "    size_gb     = var.files_volume_gb",
        "  }",
        "}",
      ].join("\n"),
    );
  });

  it("vendors the provider's volume module beside its server module", () => {
    expect(files.map((f) => f.path)).toContain(
      `opscrew/infra/modules/hetzner-volume/${STUB_VOLUME_FILE}`,
    );
    expect(files.filter((f) => f.path.includes("/modules/hetzner-volume/"))).toHaveLength(1);
  });

  it("matches its snapshots", () => {
    expectSnapshots(files);
  });
});

describe("a storage server OpsCrew creates, its volume attached on the server's side (DigitalOcean)", () => {
  const plan = storagePlan({
    provider: "digitalocean",
    app: { provider: "digitalocean", domain: "shop.example.com" },
  });
  const files = renderInfra(plan, ctx());
  const main = root(files, "main.tf");

  it("passes the volume's id to the server's module, which takes the attachment", () => {
    const server = args(moduleBody(main, "server_files"));
    expect(server).toMatchObject({
      web: "true",
      http_allowed_cidrs: '["0.0.0.0/0", "::/0"]',
      volume_ids: "[module.volume_files.volume_id]",
    });
    const volume = args(moduleBody(main, "volume_files"));
    expect(volume).not.toHaveProperty("server_id");
    // DigitalOcean has no delete protection: its volume module gets none either.
    expect(volume).not.toHaveProperty("delete_protection");
    expect(volume.size_gb).toBe("var.files_volume_gb");
  });

  it("matches its snapshots", () => {
    expectSnapshots(files);
  });
});

describe("the storage hostname's DNS records", () => {
  it("are a second call of the records module, DNS only, without www, with Caddy's CAA issuers, at the storage server's addresses", () => {
    const main = root(renderInfra(storagePlan(), ctx()), "main.tf");
    expect(commentAbove(main, "storage_dns")).toEqual([
      "# The storage server's name, DNS only: Caddy there gets its certificate itself.",
    ]);
    expect(args(moduleBody(main, "storage_dns"))).toEqual({
      source: '"../modules/cloudflare-dns"',
      zone_id: "var.cloudflare_zone_id",
      domain: `"${STORAGE_HOSTNAME}"`,
      ipv4: "module.server_files.ipv4_address",
      ipv6: "module.server_files.ipv6_address",
      proxied: "false",
      www: "false",
      caa_issuers: '["letsencrypt.org", "sectigo.com"]',
    });
    // The app's own records stay as they are.
    expect(args(moduleBody(main, "dns"))).toMatchObject({ domain: "var.domain", www: "var.www" });
  });

  it("name no issuer at the zone's apex, where CAA would bind every name in the zone", () => {
    const main = root(renderInfra(storagePlan({ hostname: "example.com" }), ctx()), "main.tf");
    expect(args(moduleBody(main, "storage_dns")).caa_issuers).toBe("[]");
  });

  it.each([
    ["none", { provider: "none", proxied: false }],
    ["bunny", { provider: "bunny", proxied: false }],
    ["gcore", { provider: "gcore", proxied: false }],
    ["dnssrv", { provider: "dnssrv", proxied: false }],
  ] as const)("are not in the root with dns.provider %s", (_name, dns) => {
    const files = renderInfra(storagePlan({ dns }), ctx({ edge: { dnsZoneId: 12345 } }));
    expect(root(files, "main.tf")).not.toContain('module "storage_dns"');
    for (const file of files.filter((f) => f.path.includes("/prod/"))) {
      expect(file.content, file.path).not.toContain(STORAGE_HOSTNAME);
    }
    // The volume doesn't depend on the records.
    expect(root(files, "main.tf")).toContain('module "volume_files"');
  });
});

describe("a storage server the user owns", () => {
  it("has no volume, and its records point at its address from .opscrew/server.json", () => {
    const files = renderInfra(storagePlan({ provider: "own" }), ctx());
    const main = root(files, "main.tf");
    expect(main).not.toContain("volume");
    expect(root(files, "outputs.tf")).not.toContain("storage_volume");
    expect(JSON.parse(root(files, "terraform.tfvars.json"))).not.toHaveProperty("files_volume_gb");
    expect(args(moduleBody(main, "storage_dns"))).toEqual({
      source: '"../modules/cloudflare-dns"',
      zone_id: "var.cloudflare_zone_id",
      domain: `"${STORAGE_HOSTNAME}"`,
      ipv4: "var.files_server_ipv4",
      ipv6: "var.files_server_ipv6",
      ipv6_record: "var.files_server_ipv6 != null",
      proxied: "false",
      www: "false",
      caa_issuers: '["letsencrypt.org", "sectigo.com"]',
    });
    const variables = root(files, "variables.tf");
    expect(variables).toContain(
      [
        'variable "files_server_ipv4" {',
        '  description = "Public IPv4 address of the files server. OpsCrew passes it as TF_VAR_files_server_ipv4 from .opscrew/server.json; it is never written to a committed file."',
        "  type        = string",
        "}",
      ].join("\n"),
    );
    expect(variables).toContain('variable "files_server_ipv6" {');
    expect(root(files, "terraform.tfvars.json")).not.toContain("files_server_ipv");
  });

  it("has no address variable when nothing points at it (dns.provider none)", () => {
    const files = renderInfra(
      storagePlan({ provider: "own", dns: { provider: "none", proxied: false } }),
      ctx(),
    );
    expect(root(files, "variables.tf")).not.toContain("files_server_ipv");
  });
});

describe("an app on a server the user owns with a storage server OpsCrew creates", () => {
  it("renders the volume, its size and output, and the storage hostname's records in the own root", () => {
    const files = renderInfra(
      storagePlan({ app: { provider: "own", domain: "shop.example.com" } }),
      ctx(),
    );
    const main = root(files, "main.tf");
    expect(args(moduleBody(main, "server_files"))).toMatchObject({ web: "true" });
    expect(args(moduleBody(main, "volume_files")).size_gb).toBe("var.files_volume_gb");
    expect(args(moduleBody(main, "storage_dns")).ipv4).toBe("module.server_files.ipv4_address");
    expect(root(files, "variables.tf")).toContain('variable "files_volume_gb" {');
    expect(root(files, "outputs.tf")).toContain('output "storage_volume" {');
    expect(JSON.parse(root(files, "terraform.tfvars.json")).files_volume_gb).toBe(50);
    expect(files.map((f) => f.path)).toContain(
      `opscrew/infra/modules/hetzner-volume/${STUB_VOLUME_FILE}`,
    );
  });

  it("vendors the records module for the storage hostname when the app goes through a tunnel", () => {
    const files = renderInfra(
      storagePlan({ app: { provider: "own", access: "tunnel", domain: "shop.example.com" } }),
      ctx(),
    );
    expect(root(files, "main.tf")).toContain('module "storage_dns"');
    expect(files.map((f) => f.path)).toContain("opscrew/infra/modules/cloudflare-dns/main.tf");
  });
});

describe("a created storage server at a provider without a volume", () => {
  it("is refused (plan-schema refuses it first)", () => {
    expect(() =>
      renderInfra(
        storagePlan({
          provider: "contabo",
          app: { provider: "contabo", domain: "shop.example.com" },
        }),
        ctx(),
      ),
    ).toThrow(/Contabo has no volume OpsCrew can attach/);
  });
});
