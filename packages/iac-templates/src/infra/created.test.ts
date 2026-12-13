// biome-ignore-all lint/suspicious/noTemplateCurlyInString: HCL interpolation in expected file contents, not JavaScript templates.
import { checkDialect } from "@opscrew/iac-engine";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, cloudProvider, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { adopterProvider, creatorProvider, withCreated } from "../__fixtures__/created";
import {
  CF_RANGES,
  homePlan,
  testCloudflare,
  testCloudflareAccount,
  testContext,
  testPlan,
} from "../__fixtures__/plans";
import { SERVER_MODULE_FILES } from "../generated/modules";
import type { RenderContext, RenderedFile } from "../types";
import { splitPlan } from "./__fixtures__/servers";
import { renderInfra, tfvars } from "./index";
import { MODULE_FILES } from "./modules";

const creator = creatorProvider();
const MODULE = creator.terraform.module.name;

/** The root variables of design 5: passed only as TF_VAR_* from `.opscrew/server.json`. */
const CREATED_VARIABLES = ["created_address", "created_gateway", "admin_ssh_public_key"];

function file(files: readonly RenderedFile[], suffix: string): string {
  const found = files.find((f) => f.path.endsWith(suffix));
  if (!found) throw new Error(`no ${suffix} in ${files.map((f) => f.path).join(", ")}`);
  return found.content;
}

function block(content: string, kind: "module" | "variable" | "output", name: string): string {
  return new RegExp(`^${kind} "${name}" \\{[\\s\\S]*?\\n\\}`, "m").exec(content)?.[0] ?? "";
}

function variableNames(files: readonly RenderedFile[]): string[] {
  return [...file(files, "prod/variables.tf").matchAll(/^variable "([^"]+)"/gm)].map(
    (m) => m[1] ?? "",
  );
}

function vendored(files: readonly RenderedFile[]): string[] {
  return files
    .filter((f) => f.path.startsWith("opscrew/infra/modules/"))
    .map((f) => f.path.replace("opscrew/infra/modules/", ""));
}

const context = (overrides: Partial<RenderContext> = {}) =>
  testContext({ cloudflare: testCloudflare(), ...overrides });

/** The parts of a created own server every access mode has. */
function expectCreatedServer(plan: DeployPlan, files: readonly RenderedFile[]): void {
  const main = file(files, "prod/main.tf");
  const { provider } = creator.terraform;
  expect(main).toContain(`provider "${provider.name}" {}`);
  expect(file(files, "prod/versions.tf")).toContain(`source  = "${provider.source}"`);
  const server = block(main, "module", "server");
  expect(server).toContain(`source = "../modules/${MODULE}"`);
  expect(server).toMatch(/^ {2}server_type +=\s*var\.server_type$/m);
  expect(server).toMatch(/^ {2}image +=\s*var\.image$/m);
  expect(server).toMatch(/^ {2}address +=\s*var\.created_address$/m);
  expect(server).toMatch(/^ {2}gateway +=\s*var\.created_gateway$/m);
  expect(server).toMatch(/^ {2}admin_ssh_public_key +=\s*var\.admin_ssh_public_key$/m);
  expect(server).toMatch(/^ {2}deploy_ssh_public_key +=\s*var\.deploy_ssh_public_key$/m);
  expect(server).toMatch(/^ {2}ssh_allowed_cidrs +=\s*var\.ssh_allowed_cidrs$/m);
  expect(server).toMatch(/^ {2}http_allowed_cidrs +=\s*var\.http_allowed_cidrs$/m);
  // Its first boot is none of OpsCrew's: no check key line goes to the module.
  expect(server).not.toContain("check_key_line");

  const variables = file(files, "prod/variables.tf");
  for (const name of [
    "server_type",
    "image",
    ...CREATED_VARIABLES,
    "deploy_ssh_public_key",
    "ssh_allowed_cidrs",
    "http_allowed_cidrs",
  ]) {
    expect(block(variables, "variable", name), name).not.toBe("");
  }
  for (const name of CREATED_VARIABLES) {
    expect(block(variables, "variable", name), name).not.toContain("default");
    expect(block(variables, "variable", name), name).toContain(`TF_VAR_${name}`);
  }
  // Each variable once.
  expect(new Set(variableNames(files)).size).toBe(variableNames(files).length);

  const values = JSON.parse(file(files, "terraform.tfvars.json"));
  expect(values).toMatchObject({
    app_name: "shop",
    server_type: creator.samples.serverType,
    image: creator.offering.defaultImage,
    ssh_allowed_cidrs: plan.security.sshAllowedCidrs,
  });
  expect(values.deploy_ssh_public_key).toMatch(/^ssh-ed25519 /);
  expect(values.http_allowed_cidrs).toEqual(expect.any(Array));
  for (const name of [...CREATED_VARIABLES, "server_ipv4", "server_ipv6", "check_key_line"]) {
    expect(values, name).not.toHaveProperty(name);
  }

  const outputs = file(files, "prod/outputs.tf");
  expect(outputs).toContain('output "server_id" {\n  value = module.server.server_id\n}');
  expect(outputs).toContain('output "created_ipv4" {\n  value = module.server.ipv4\n}');
  // The admin login comes from the creator's module, which outputs it: never a name in OpsCrew.
  expect(outputs).toContain('output "created_admin_user" {\n  value = module.server.admin_user\n}');
  expect(creator.terraform.module.files["outputs.tf"]).toMatch(/^output "admin_user" \{/m);
  if (creator.terraform.connectorFirewall) {
    expect(block(outputs, "output", "wanted_firewalls")).toContain(
      `    server = {\n      provider = "${creator.id}"\n      firewall = module.server.wanted_firewall\n    }`,
    );
  }

  // The creator's module alone: none of the shared first boot's files beside it (D15, not D5).
  expect(vendored(files).filter((path) => path.startsWith(`${MODULE}/`))).toEqual(
    Object.keys(creator.terraform.module.files)
      .map((path) => `${MODULE}/${path}`)
      .sort((a, b) => a.localeCompare(b)),
  );
  expect(checkDialect(files.filter((f) => f.path.endsWith(".tf")))).toEqual([]);
}

describe("an own root with target.created (public)", () => {
  const plan = withCreated(testPlan({ provider: "own", domain: "example.com", www: true }));
  const files = renderInfra(plan, context());

  it("renders the creator's provider and module beside the DNS records", () => {
    expectCreatedServer(plan, files);
    expect(vendored(files).filter((path) => !path.startsWith(`${MODULE}/`))).toEqual([
      "cloudflare-dns/main.tf",
      "cloudflare-dns/outputs.tf",
      "cloudflare-dns/variables.tf",
      "cloudflare-dns/versions.tf",
    ]);
    expect(file(files, "prod/main.tf")).toMatchSnapshot("main.tf");
    expect(file(files, "prod/variables.tf")).toMatchSnapshot("variables.tf");
    expect(file(files, "prod/outputs.tf")).toMatchSnapshot("outputs.tf");
    expect(file(files, "prod/versions.tf")).toMatchSnapshot("versions.tf");
    expect(file(files, "terraform.tfvars.json")).toMatchSnapshot("terraform.tfvars.json");
  });

  it("keeps the public DNS records on var.server_ipv4, the address OpsCrew records", () => {
    const dns = block(file(files, "prod/main.tf"), "module", "dns");
    expect(dns).toMatch(/^ {2}ipv4 +=\s*var\.server_ipv4$/m);
    expect(dns).toMatch(/^ {2}ipv6 +=\s*var\.server_ipv6$/m);
    expect(variableNames(files)).toEqual(expect.arrayContaining(["server_ipv4", "server_ipv6"]));
    const outputs = file(files, "prod/outputs.tf");
    expect(outputs).toContain('output "server_ipv4" {\n  value = var.server_ipv4\n}');
  });

  it("writes the plan's image, or the provider's default without one", () => {
    const image = "my-template";
    expect(tfvars(withCreated(plan, { image }), context())).toMatchObject({ image });
    expect(tfvars(plan, context())).toMatchObject({ image: creator.offering.defaultImage });
  });

  it("stops plainly when the plan gives the server a location, which only an ordered one has", () => {
    const placed = DeployPlanSchema.parse({
      ...plan,
      target: {
        ...plan.target,
        created: {
          provider: creator.id,
          serverType: creator.samples.serverType,
          location: adopterProvider().samples.location,
        },
      },
    });
    expect(() => renderInfra(placed, context())).toThrow(
      /target\.created\.location .* only a server you ordered in its provider's portal has one: run `opscrew design` again/,
    );
  });

  it("lets the web in from the edge's ranges, as on a cloud server", () => {
    const edge = DeployPlanSchema.parse({
      ...plan,
      security: { ...plan.security, httpAllowedFrom: "edge" },
    });
    expect(tfvars(edge, context({ cloudflareRanges: CF_RANGES }))).toMatchObject({
      http_allowed_cidrs: CF_RANGES,
    });
    expect(tfvars(plan, context())).toMatchObject({ http_allowed_cidrs: ["0.0.0.0/0", "::/0"] });
  });

  it("gives the module the private network's port and declares the shared variables once beside extra servers", () => {
    const split = withCreated(
      splitPlan({ app: { provider: "own" }, servers: [{ name: "db", provider: "hetzner" }] }),
    );
    const rendered = renderInfra(split, testContext({ checkKeyLine: "check-key-line" }));
    expect(block(file(rendered, "prod/main.tf"), "module", "server")).toMatch(
      /^ {2}wireguard_port += 51820$/m,
    );
    expect(block(file(rendered, "prod/main.tf"), "module", "server_db")).toContain(
      "check_key_line",
    );
    const names = variableNames(rendered);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(expect.arrayContaining([...CREATED_VARIABLES, "check_key_line"]));
    expect(file(rendered, "prod/main.tf")).toContain('module "server_db" {');
  });
});

describe("an own root with target.created at a provider that adopts servers ordered in its portal (ADR 0029 D14)", () => {
  const adopter = adopterProvider();
  const plan = withCreated(testPlan({ provider: "own", domain: "example.com", www: true }), {
    provider: adopter,
  });
  const files = renderInfra(plan, context());
  const main = file(files, "prod/main.tf");
  const server = block(main, "module", "server");
  const ADOPTED_VARIABLES = ["adopted_server_id", "adopted_ipv4", "adopted_ipv6"];

  it("gives the module the adopted server's id and addresses, passed only as TF_VAR_*", () => {
    expect(server).toContain(`source = "../modules/${adopter.terraform.module.name}"`);
    expect(server).toMatch(/^ {2}server_id +=\s*var\.adopted_server_id$/m);
    expect(server).toMatch(/^ {2}ipv4_address +=\s*var\.adopted_ipv4$/m);
    expect(server).toMatch(/^ {2}ipv6_address +=\s*var\.adopted_ipv6$/m);
    expect(server).toMatch(/^ {2}location +=\s*var\.location$/m);
    const variables = file(files, "prod/variables.tf");
    for (const name of ADOPTED_VARIABLES) {
      expect(block(variables, "variable", name), name).toContain(`TF_VAR_${name}`);
    }
    expect(block(variables, "variable", "adopted_ipv6")).toContain("default     = null");
    expect(block(variables, "variable", "adopted_server_id")).not.toContain("default");
    // The own hardware's address, gateway and admin key are never asked of a server you ordered.
    for (const name of CREATED_VARIABLES) expect(variableNames(files)).not.toContain(name);
    expect(main).toContain("which\n# OpsCrew adopts once the plan is approved, never wiping it");
    const values = JSON.parse(file(files, "terraform.tfvars.json"));
    expect(values).toMatchObject({
      location: adopter.samples.location,
      server_type: adopter.samples.serverType,
    });
    for (const name of ADOPTED_VARIABLES) expect(values, name).not.toHaveProperty(name);
    expect(checkDialect(files.filter((f) => f.path.endsWith(".tf")))).toEqual([]);
  });

  it("outputs the id, the address and root as the admin login, and the firewall its connector applies", () => {
    const outputs = file(files, "prod/outputs.tf");
    expect(outputs).toContain('output "server_id" {\n  value = module.server.server_id\n}');
    expect(outputs).toContain('output "created_ipv4" {\n  value = module.server.ipv4\n}');
    expect(adopter.terraform.module.files["outputs.tf"]).toMatch(
      /output "admin_user" \{[^}]*value += "root"/,
    );
    expect(block(outputs, "output", "wanted_firewalls")).toContain(
      `provider = "${adopter.id}"\n      firewall = module.server.wanted_firewall`,
    );
    // Its module records the server in built-in resources only: no provider block or binary.
    expect(main).not.toContain(`provider "${adopter.terraform.provider.name}" {}`);
    expect(file(files, "prod/versions.tf")).not.toContain(adopter.terraform.provider.source);
  });

  it("stops plainly without the location the server was ordered in", () => {
    const placeless = DeployPlanSchema.parse({
      ...plan,
      target: {
        ...plan.target,
        created: { provider: adopter.id, serverType: adopter.samples.serverType },
      },
    });
    expect(() => renderInfra(placeless, context())).toThrow(
      /no target\.created\.location .* run `opscrew design` again/,
    );
  });
});

describe("an own root with target.created at home", () => {
  const plan = withCreated(homePlan());
  const files = renderInfra(plan, context());

  it("renders the creator's module, with no address variable", () => {
    expectCreatedServer(plan, files);
    expect(file(files, "prod/variables.tf")).not.toContain("server_ipv");
    expect(file(files, "prod/main.tf")).toMatchSnapshot("main.tf");
    expect(file(files, "prod/variables.tf")).toMatchSnapshot("variables.tf");
    expect(file(files, "prod/outputs.tf")).toMatchSnapshot("outputs.tf");
    expect(file(files, "terraform.tfvars.json")).toMatchSnapshot("terraform.tfvars.json");
  });
});

describe("an own root with target.created behind the tunnel", () => {
  const plan = withCreated(
    testPlan({ provider: "own", access: "tunnel", domain: "shop.example.com" }),
  );
  const files = renderInfra(plan, context({ cloudflare: testCloudflareAccount() }));

  it("renders the creator's module beside the tunnel", () => {
    expectCreatedServer(plan, files);
    expect(file(files, "prod/main.tf")).toContain('module "tunnel" {');
    expect(file(files, "prod/variables.tf")).not.toContain("server_ipv");
    expect(file(files, "prod/main.tf")).toMatchSnapshot("main.tf");
    expect(file(files, "prod/variables.tf")).toMatchSnapshot("variables.tf");
    expect(file(files, "prod/outputs.tf")).toMatchSnapshot("outputs.tf");
    expect(file(files, "terraform.tfvars.json")).toMatchSnapshot("terraform.tfvars.json");
  });
});

describe("the vendored server modules", () => {
  it("add no shared first-boot file beside a module of a provider set up by host plans", () => {
    for (const { id, terraform } of CLOUD_PROVIDERS) {
      const own = Object.keys(MODULE_FILES)
        .filter((path) => path.startsWith(`${terraform.module.name}/`))
        .map((path) => path.slice(terraform.module.name.length + 1));
      const shared = Object.keys(SERVER_MODULE_FILES).filter((path) => own.includes(path));
      if (setsUpByHostPlan(id)) {
        expect(own.sort(), id).toEqual(Object.keys(terraform.module.files).sort());
        expect(shared, id).toEqual([]);
      } else {
        expect(shared, id).toContain("cloud-init.yaml.tftpl");
      }
    }
  });
});

describe("an own root with an ordered host-plan server (ovhcloudvps, T8005)", () => {
  const ordered = cloudProvider("ovhcloudvps");
  const plan = DeployPlanSchema.parse({
    ...testPlan({ provider: "own", domain: "example.com", www: true }),
    target: {
      ...testPlan({ provider: "own", domain: "example.com", www: true }).target,
      created: {
        provider: ordered.id,
        location: ordered.samples.location,
        serverType: ordered.samples.serverType,
      },
    },
  });

  it("renders ovh_vps with location, image_id and admin key, and no LAN address or gateway variables", () => {
    const files = renderInfra(plan, context());
    const main = file(files, "prod/main.tf");
    expect(main).toContain('source = "../modules/ovhcloudvps-server"');
    expect(main).toContain("location             = var.location");
    expect(main).toContain("server_type          = var.server_type");
    expect(main).toContain("image_id             = var.created_image_id");
    expect(main).toContain("admin_ssh_public_key = var.admin_ssh_public_key");
    const vars = variableNames(files);
    expect(vars).toEqual(
      expect.arrayContaining([
        "location",
        "server_type",
        "image",
        "admin_ssh_public_key",
        "created_image_id",
      ]),
    );
    expect(vars).not.toContain("created_address");
    expect(vars).not.toContain("created_gateway");
    expect(tfvars(plan, context())).toMatchObject({
      location: ordered.samples.location,
      server_type: ordered.samples.serverType,
      image: ordered.offering.defaultImage,
    });
    expect(checkDialect(files.filter((f) => f.path.endsWith(".tf")))).toEqual([]);
  });

  it("refuses an ordered host-plan server without target.created.location", () => {
    const missingLocation = DeployPlanSchema.parse({
      ...plan,
      target: {
        ...plan.target,
        created: { provider: ordered.id, serverType: ordered.samples.serverType },
      },
    });
    expect(() => renderInfra(missingLocation, context())).toThrow(
      /no target\.created\.location .* run `opscrew design` again/,
    );
  });
});
