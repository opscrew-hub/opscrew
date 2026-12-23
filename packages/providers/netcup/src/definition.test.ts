import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PlannedResourceJson } from "@opscrew/contracts";
import { findExecutable, NodeCommandRunner, Redactor } from "@opscrew/core";
import { describe, expect, it, vi } from "vitest";
import { StaticNetcupCatalog } from "./catalog";
import { NETCUP_API_URL, NETCUP_ENV, NETCUP_TOKEN_URL } from "./client";
import { netcupConnector } from "./connector";
import { definition } from "./definition";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("@opscrew/provider-netcup definition & connector (ADR 0029 D14)", () => {
  it("declares ADR 0029 D14 portal-ordered / builtinOnly flags and valid module files", () => {
    expect(definition.id).toBe("netcup");
    expect(definition.terraform.connectorFirewall).toBe(true);
    expect(definition.terraform.connectorRemoval).toBe(true);
    expect(definition.terraform.connectorServerAdoption).toBe(true);
    expect(definition.terraform.builtinOnly).toBe(true);
    expect(definition.terraform.serverResourceType).toBe("terraform_data.server");
    expect(definition.terraform.firewallResourceType).toBe("terraform_data.firewall");
    expect(definition.texts.secops.sshKeyAttribute).toBe("input.ssh_keys");
    expect(definition.terraform.extraShared).toEqual({
      resources: [],
      sshKeyId: "var.deploy_ssh_public_key",
    });
    expect(Object.keys(definition.terraform.module.files).sort()).toEqual([
      "main.tf",
      "outputs.tf",
      "variables.tf",
      "versions.tf",
    ]);
  });

  it("exposes static G12.5 catalogue across all six netcup locations", async () => {
    const catalog = new StaticNetcupCatalog();
    const all = await catalog.listOffers();
    expect(all.length).toBeGreaterThan(40);
    const nue = await catalog.listOffers("NUE");
    expect(nue.some((o) => o.id === "vps-500-g12.5" && o.monthly.amount === 8.68)).toBe(true);
    expect(nue.every((o) => o.location === "NUE" && o.provider === "netcup")).toBe(true);
    expect(await catalog.listOffers("UNKNOWN")).toEqual([]);

    const extras = await catalog.extras("NUE");
    expect(extras.ipv4Monthly).toEqual({ amount: 0.5, currency: "EUR" });
    expect(extras.snapshotsIncluded).toBe(true);
    expect(extras.pricesIncludeVat).toBe(false);
    await expect(catalog.extras("UNKNOWN")).rejects.toThrow(/Unknown netcup location/);
  });

  it("stays unconfigured without NETCUP_SCP_REFRESH_TOKEN and exposes servers/firewalls/adoption when configured", async () => {
    const empty = netcupConnector({ env: {} });
    expect(empty.configured).toBe(false);
    expect(empty.servers).toBeUndefined();
    expect(empty.firewalls).toBeUndefined();
    expect(empty.adoption).toBeUndefined();
    const missingCheck = await empty.verifyCredentials();
    expect(missingCheck.ok).toBe(false);
    expect(missingCheck.message).toContain(NETCUP_ENV.refreshToken);

    const fetchMock = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target === NETCUP_TOKEN_URL) {
        return jsonResponse({ access_token: "test-access-token", expires_in: 300 });
      }
      if (target === `${NETCUP_API_URL}/api/v1/servers`) {
        return jsonResponse([
          {
            id: 1001,
            name: "v220261206",
            hostname: "v220261206.goodsrv.de",
            nickname: "",
            disabled: false,
            serverLiveInfo: { state: "RUNNING" },
          },
        ]);
      }
      if (target === `${NETCUP_API_URL}/api/v1/servers/1001?loadServerLiveInfo=true`) {
        return jsonResponse({
          id: 1001,
          name: "v220261206",
          disabled: false,
          ipv4Addresses: [{ ip: "198.51.100.42" }],
          ipv6Addresses: [{ networkPrefix: "2001:db8::42", networkPrefixLength: 64 }],
          serverLiveInfo: { state: "RUNNING" },
        });
      }
      return jsonResponse({ message: `unexpected ${target}` }, 404);
    });

    const redactor = new Redactor();
    const connector = netcupConnector({
      env: {
        [NETCUP_ENV.refreshToken]: "fake-refresh-token-value",
        [NETCUP_ENV.userId]: "4242",
      },
      fetch: fetchMock as unknown as typeof fetch,
      redactor,
    });
    expect(connector.configured).toBe(true);
    expect(connector.servers).toBeDefined();
    expect(connector.firewalls).toBeDefined();
    expect(connector.adoption).toBeDefined();

    const check = await connector.verifyCredentials();
    expect(check.ok).toBe(true);
    expect(check.identity).toBe("scp-user:4242");

    const adoptable = await connector.adoption?.listAdoptable();
    expect(adoptable).toEqual([
      {
        id: "1001",
        name: "v220261206",
        status: "running",
        disabled: false,
        ipv4: "198.51.100.42",
        ipv6: "2001:db8::42",
      },
    ]);
  });

  it("refuses, through the connector, to release a server tagged for another app, changing nothing", async () => {
    const changes: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === NETCUP_TOKEN_URL) {
        return jsonResponse({ access_token: "test-access-token", expires_in: 300 });
      }
      const method = init?.method ?? "GET";
      if (method !== "GET") changes.push(`${method} ${target}`);
      if (target === `${NETCUP_API_URL}/api/v1/servers/400?loadServerLiveInfo=true`) {
        return jsonResponse({
          id: 400,
          name: "v220261400",
          nickname: "opscrew-app:blog",
          disabled: false,
          serverLiveInfo: { state: "RUNNING" },
        });
      }
      return jsonResponse({ message: `unexpected ${method} ${target}` }, 404);
    });
    const connector = netcupConnector({
      env: { [NETCUP_ENV.refreshToken]: "fake-refresh-token-value", [NETCUP_ENV.userId]: "4242" },
      fetch: fetchMock as unknown as typeof fetch,
      redactor: new Redactor(),
    });
    await expect(connector.adoption?.release("400", "shop")).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("tagged for another OpsCrew app (blog)"),
    });
    expect(changes).toEqual([]);
  });

  it("warns in verifyCredentials when Keycloak rotates the refresh token without printing any token value", async () => {
    const initialRefresh = "initial-refresh-token-secret-value";
    const rotatedRefresh = "rotated-refresh-token-secret-value";
    const fetchMock = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target === NETCUP_TOKEN_URL) {
        return jsonResponse({
          access_token: "test-access-token",
          refresh_token: rotatedRefresh,
          expires_in: 300,
        });
      }
      if (target === `${NETCUP_API_URL}/api/v1/servers`) {
        return jsonResponse([]);
      }
      return jsonResponse({ message: `unexpected ${target}` }, 404);
    });

    const redactor = new Redactor();
    const connector = netcupConnector({
      env: {
        [NETCUP_ENV.refreshToken]: initialRefresh,
        [NETCUP_ENV.userId]: "4242",
      },
      fetch: fetchMock as unknown as typeof fetch,
      redactor,
    });

    const check = await connector.verifyCredentials();
    expect(check.ok).toBe(true);
    expect(check.identity).toBe("scp-user:4242");
    expect(check.message).toMatch(/rotated this OIDC refresh token/i);
    expect(check.message).toMatch(/never prints or writes tokens to disk/i);
    expect(check.message).toContain("scope=openid offline_access");
    expect(check.message).not.toContain(initialRefresh);
    expect(check.message).not.toContain(rotatedRefresh);
  });

  it("evaluates SecOps rules and firewall attachment for terraform_data.server + terraform_data.firewall", () => {
    const server: PlannedResourceJson = {
      address: "module.server.terraform_data.server",
      type: "terraform_data",
      name: "server",
      values: {
        input: {
          provider: "netcup",
          server_id: "1001",
          ssh_keys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey"],
        },
      },
      unknown: {},
    };
    const firewall: PlannedResourceJson = {
      address: "module.server.terraform_data.firewall",
      type: "terraform_data",
      name: "firewall",
      values: {
        input: {
          name: "shop-firewall",
          description: "OpsCrew's firewall of shop.",
          server_ids: ["1001"],
          rules: [
            { protocol: "tcp", ports: ["22"], ipv4: ["203.0.113.10/32"], ipv6: ["::1/128"] },
            { protocol: "tcp", ports: ["80", "443"], ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
          ],
        },
      },
      unknown: {},
    };

    expect(definition.texts.secops.attached(server, [firewall], {})).toBe(true);
    expect(definition.texts.secops.attached(server, [], {})).toBe(false);

    const rules = definition.texts.secops.rules(firewall);
    expect(rules).toEqual([
      { direction: "in", protocol: "tcp", port: "22", source_ips: ["203.0.113.10/32", "::1/128"] },
      { direction: "in", protocol: "tcp", port: "80", source_ips: ["0.0.0.0/0", "::/0"] },
      { direction: "in", protocol: "tcp", port: "443", source_ips: ["0.0.0.0/0", "::/0"] },
    ]);
  });
});

// Runs the module with OpenTofu and Terraform (builtin terraform_data only, so nothing is
// downloaded); only with OPSCREW_IT=1. Binaries come from OPSCREW_TOFU_BIN / OPSCREW_TERRAFORM_BIN
// or PATH.
const runIt = process.env.OPSCREW_IT === "1";
if (!runIt) {
  console.warn("[provider-netcup] skipping the module's engine runs: set OPSCREW_IT=1.");
}

/** A root with the app's server, adopted by `var.server_id`, and what it outputs. */
const ADOPTED_ROOT = [
  'variable "server_id" {',
  "  type = string",
  "}",
  "",
  'module "server" {',
  '  source         = "./modules/netcup"',
  '  name           = "shop"',
  '  location       = "NUE"',
  '  server_type    = "vps-500-g12.5"',
  '  image          = "ubuntu-24.04"',
  '  ssh_public_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey"',
  '  app_tag        = "opscrew-app:shop"',
  "  server_id      = var.server_id",
  '  ipv4_address   = "203.0.113.10"',
  "}",
  "",
  'output "server_id" {',
  "  value = module.server.server_id",
  "}",
  "",
  'output "firewall_server_ids" {',
  "  value = module.server.wanted_firewall.server_ids",
  "}",
  "",
].join("\n");

describe.skipIf(!runIt)("netcup's module with the engines (integration)", () => {
  for (const name of ["tofu", "terraform"] as const) {
    const bin = process.env[`OPSCREW_${name.toUpperCase()}_BIN`] || findExecutable(name);
    if (runIt && bin === undefined) {
      console.warn(
        `[provider-netcup] skipping ${name}: no ${name} binary (set OPSCREW_${name.toUpperCase()}_BIN or add it to PATH).`,
      );
    }
    it.skipIf(bin === undefined)(
      `keeps the firewall and the server_id output on the adopted server when the id changes, with ${name}`,
      async () => {
        const root = await mkdtemp(join(tmpdir(), `opscrew-netcup-${name}-`));
        for (const [path, content] of Object.entries(definition.terraform.module.files)) {
          const target = join(root, "modules/netcup", path);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, content);
        }
        await writeFile(join(root, "main.tf"), ADOPTED_ROOT);
        const runner = new NodeCommandRunner();
        const run = async (args: string[]) => {
          const result = await runner.run(bin as string, [...args, "-no-color"], { cwd: root });
          expect(result.exitCode, result.stdout + result.stderr).toBe(0);
          return result.stdout;
        };
        const apply = ["apply", "-auto-approve", "-input=false"];
        await run(["init", "-input=false"]);
        await run([...apply, "-var=server_id=1001"]);
        expect(await run([...apply, "-var=server_id=2002"])).toMatch(
          /0 added, 0 changed, 0 destroyed/,
        );
        expect(JSON.parse(await run(["output", "-json"]))).toMatchObject({
          server_id: { value: "1001" },
          firewall_server_ids: { value: ["1001"] },
        });
      },
      300_000,
    );
  }
});
