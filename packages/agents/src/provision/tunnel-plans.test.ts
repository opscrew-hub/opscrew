/**
 * The policies on plans the engine really wrote (issue #492). `__fixtures__/tunnel-plans` holds
 * `tofu show -json` output of the roots OpsCrew renders for an own server behind a tunnel and for a
 * Portainer target with both tunnels: OpenTofu 1.13.1 and Cloudflare's provider 5.30.0, against a
 * stand-in for Cloudflare's API on localhost, so every id and address is synthetic. Terraform
 * 1.16.5 writes the same. Cut to what OpsCrew reads: no prior state, data sources, outputs or
 * resources the root plans none of.
 *
 * - `*-first`: nothing exists yet. `*-later`: applied, nothing changes.
 * - `own-rotate`: planned with `-replace` of the deploy's service token.
 * - `own-held-back`: planned with `-var access_applications=false -var
 *   protected_route_records=false`, as a move to a Cloudflare account whose zone is pending.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import {
  blockingPolicyFailures,
  evaluatePlanPolicies,
  OTHER_ORIGIN_VALUE,
  PORTAINER_ORIGIN_VALUE,
} from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import {
  createTestPhaseDeps,
  FakeEngine,
  ownPlan,
  portainerPlan,
  protectedByAccess,
} from "../testing";
import { planAndApply } from "./plan-apply";
import { maskSensitivePlanJson } from "./plan-json";

const CONFIG = "cloudflare_zero_trust_tunnel_cloudflared_config";
/** Portainer's address in the plans (a documentation address). */
const ORIGIN = "https://192.0.2.44:9443";

const text = (name: string) =>
  readFile(new URL(`./__fixtures__/tunnel-plans/${name}.json`, import.meta.url), "utf8");

/** `plan` once provision has learned its Cloudflare zone. */
const inZone = (plan: DeployPlan) =>
  DeployPlanSchema.parse({ ...plan, dns: { ...plan.dns, zone: "example.com" } });
const OWN = inZone(ownPlan({ access: "tunnel" }));
const PORTAINER = inZone(portainerPlan({ redeploy: "cloudflare" }));

/** `json` as OpsCrew keeps it, planned with Portainer's address `origin` from the environment. */
const mask = (json: string, origin = ORIGIN) =>
  maskSensitivePlanJson(JSON.parse(json), { portainerOrigin: origin });

/** The tunnel policies' results on `json` as provision evaluates it, masked. */
function results(json: string, plan: DeployPlan) {
  const all = evaluatePlanPolicies(mask(json), plan);
  return { all, tunnel: all.filter((r) => r.policyId.startsWith("tunnel-")) };
}

/**
 * `json` with one more resource in the root, planned to be created: its `values`, the ones the plan
 * marks `sensitive` (a sensitive variable or `sensitive(…)` in the configuration) and its id.
 */
function withResource(
  json: string,
  type: string,
  values: Record<string, unknown>,
  sensitive: Record<string, unknown>,
): string {
  const plan = JSON.parse(json);
  const base = { address: `${type}.extra`, mode: "managed", type, name: "extra" };
  plan.planned_values.root_module.resources = [{ ...base, values, sensitive_values: sensitive }];
  plan.resource_changes.push({
    ...base,
    change: { actions: ["create"], after_unknown: { id: true } },
  });
  plan.configuration.root_module.resources = [
    {
      ...base,
      expressions: Object.fromEntries(
        Object.entries(values).map(([key, value]) => [
          key,
          sensitive[key] === undefined ? { constant_value: value } : { references: ["var.hidden"] },
        ]),
      ),
    },
  ];
  return JSON.stringify(plan);
}

describe("the tunnel policies on the engine's own plans", () => {
  it.each([
    [
      "own-first",
      OWN,
      ["tunnel-host-dns", "tunnel-ingress", "tunnel-ssh-access", "tunnel-ssh-dns"],
    ],
    [
      "own-rotate",
      OWN,
      ["tunnel-host-dns", "tunnel-ingress", "tunnel-ssh-access", "tunnel-ssh-dns"],
    ],
    // No record of the SSH hostname to check: it is held back with its Access application.
    ["own-held-back", OWN, ["tunnel-host-dns", "tunnel-ingress", "tunnel-ssh-access"]],
    [
      "portainer-first",
      PORTAINER,
      [
        "tunnel-host-dns",
        "tunnel-ingress",
        "tunnel-ingress",
        "tunnel-ssh-access",
        "tunnel-ssh-dns",
      ],
    ],
    [
      "portainer-later",
      PORTAINER,
      [
        "tunnel-host-dns",
        "tunnel-ingress",
        "tunnel-ingress",
        "tunnel-ssh-access",
        "tunnel-ssh-dns",
      ],
    ],
  ] as const)("pass %s", async (name, plan, ids) => {
    const { all, tunnel } = results(await text(name), plan);
    expect(blockingPolicyFailures(all)).toEqual([]);
    expect(tunnel.map((r) => r.policyId).sort()).toEqual(ids);
    expect(tunnel.every((r) => r.passed)).toBe(true);
  });

  it("has the shapes the policies rely on", async () => {
    const plan = JSON.parse(await text("portainer-first"));
    // A `-var` is text, a value from terraform.tfvars.json a boolean.
    const held = JSON.parse(await text("own-held-back"));
    expect(held.variables.access_applications).toEqual({ value: "false" });
    expect(held.variables.protected_route_records).toEqual({ value: "false" });
    expect(plan.variables.access_applications).toEqual({ value: true });
    // The service of the one route from a sensitive variable is marked, nothing else of it.
    const { child_modules: modules } = plan.planned_values.root_module;
    const config = modules
      .flatMap((module: { resources: { address: string }[] }) => module.resources)
      .find((r: { address: string }) => r.address === `module.portainer_tunnel.${CONFIG}.this`);
    expect(config.sensitive_values).toEqual({
      config: { ingress: [{ origin_request: {}, service: true }, {}] },
    });
    // References: every step of each one, and never the expression around it.
    const { portainer_tunnel: tunnel, access } = plan.configuration.root_module.module_calls;
    expect(tunnel.expressions.routes).toEqual({
      references: ["var.portainer_hostname", "var.portainer_origin"],
    });
    const expression = (module: typeof tunnel, address: string, attribute: string) =>
      module.module.resources.find((r: { address: string }) => r.address === address).expressions[
        attribute
      ];
    expect(expression(tunnel, `${CONFIG}.this`, "config")).toEqual({ references: ["var.routes"] });
    expect(expression(tunnel, `${CONFIG}.this`, "tunnel_id")).toEqual({
      references: [
        "cloudflare_zero_trust_tunnel_cloudflared.this.id",
        "cloudflare_zero_trust_tunnel_cloudflared.this",
      ],
    });
    expect(expression(access, "cloudflare_zero_trust_access_application.ssh", "policies")).toEqual({
      references: [
        "cloudflare_zero_trust_access_policy.ssh[0].id",
        "cloudflare_zero_trust_access_policy.ssh[0]",
        "cloudflare_zero_trust_access_policy.ssh",
      ],
    });
  });

  it("fail a real plan without the app's own Access, which the deploy's does not stand in for", async () => {
    const { all } = results(await text("own-first"), protectedByAccess(OWN));
    expect(blockingPolicyFailures(all).map((r) => r.policyId)).toEqual([
      "cloudflare-access-applied",
    ]);
  });

  it("fail a webhook route to a function of Portainer's address", async () => {
    // `service = replace(var.portainer_origin, "192.0.2.44", "198.51.100.9")`: the engine writes the
    // same plan, references included, but for the service.
    const elsewhere = (await text("portainer-first")).replace(
      `"service":"${ORIGIN}"`,
      '"service":"https://198.51.100.9:9443"',
    );
    const failures = blockingPolicyFailures(results(elsewhere, PORTAINER).all);
    expect(failures.map((r) => [r.policyId, r.resource])).toEqual([
      ["tunnel-ingress", `module.portainer_tunnel.${CONFIG}.this`],
    ]);
    expect(failures[0]?.message).toContain("at: portainer-shop.example.com.");
    expect(JSON.stringify(failures)).not.toContain("198.51.100.9");
  });

  it("see Portainer's address only as its mask", async () => {
    const masked = mask(await text("portainer-first"));
    expect(JSON.stringify(masked)).not.toContain("192.0.2.44");
    expect(JSON.stringify(masked).split(PORTAINER_ORIGIN_VALUE)).toHaveLength(3);
    expect(maskSensitivePlanJson(masked)).toEqual(masked);
  });

  it("see an address OpsCrew did not pass as another one's mask (round 5, L1)", async () => {
    const masked = mask(await text("portainer-first"), "https://192.0.2.45:9443");
    expect(JSON.stringify(masked)).not.toContain("192.0.2.44");
    expect(JSON.stringify(masked)).not.toContain(PORTAINER_ORIGIN_VALUE);
    expect(masked).toMatchObject({
      variables: { portainer_origin: { value: OTHER_ORIGIN_VALUE } },
    });
    expect(maskSensitivePlanJson(masked)).toEqual(masked);
  });

  describe("fail a value the configuration hides as sensitive (round 5, B1)", () => {
    const failures = (json: string) =>
      blockingPolicyFailures(results(json, OWN).all).map((r) => [r.policyId, r.resource]);

    it("a second Access application on a path of SSH's hostname that lets everyone in", async () => {
      const uri = "ssh-shop.example.com/x";
      const json = withResource(
        await text("own-first"),
        "cloudflare_zero_trust_access_application",
        {
          type: "self_hosted",
          domain: uri,
          destinations: [{ type: "public", uri }],
          policies: [{ decision: "bypass", include: [{ everyone: {} }] }],
        },
        { domain: true, destinations: [{ uri: true }] },
      );
      expect(failures(json)).toEqual([
        ["tunnel-checkable", "cloudflare_zero_trust_access_application.extra"],
      ]);
    });

    it("a record of SSH's hostname to a tunnel while its Access is held back", async () => {
      const json = withResource(
        await text("own-held-back"),
        "cloudflare_dns_record",
        {
          name: "ssh-shop.example.com",
          type: "CNAME",
          content: "00000000-0000-4000-8000-000000000001.cfargotunnel.com",
          proxied: true,
          ttl: 1,
        },
        { name: true },
      );
      expect(failures(json)).toEqual([["tunnel-checkable", "cloudflare_dns_record.extra"]]);
    });

    it("an origin rule whose phase is hidden", async () => {
      const json = withResource(
        await text("own-first"),
        "cloudflare_ruleset",
        { kind: "zone", name: "rules", phase: "http_request_origin", rules: [] },
        { phase: true },
      );
      expect(failures(json)).toEqual([["tunnel-ingress", "cloudflare_ruleset.extra"]]);
    });
  });

  describe("compare the plan with what OpsCrew gave the engine (round 5, L1)", () => {
    /** Plans `json` through `planAndApply`, with `tfvars` in the root and `env`. */
    async function planned(
      json: string,
      plan: DeployPlan,
      { tfvars = {}, env = {} }: { tfvars?: object; env?: Record<string, string> },
    ) {
      const deps = await createTestPhaseDeps();
      const dir = join(deps.paths.root, plan.infra.dir);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "terraform.tfvars.json"), JSON.stringify(tfvars));
      const engine = new FakeEngine({
        planJson: JSON.parse(json),
        changes: [
          {
            address: `module.tunnel.${CONFIG}.this`,
            type: CONFIG,
            name: "this",
            provider: "registry.opentofu.org/cloudflare/cloudflare",
            action: "create",
          },
        ],
      });
      return planAndApply(deps, { engine, dir, env, deployPlan: plan, files: [], planOnly: true });
    }
    const STOPPED = "The plan fails 1 security policy: The tunnel routes only where it should.";

    /** The error `planned` stops with: it names `variable` and its file, and holds no value. */
    async function stopped(run: Promise<unknown>, variable: string, ...values: string[]) {
      const error = (await run.catch((e: unknown) => e)) as OpsCrewError;
      expect(error).toBeInstanceOf(OpsCrewError);
      expect(error.message).toContain(STOPPED);
      expect(error.hint).toContain(`Remove ${variable} from that *.tfvars file`);
      expect(error.hint).not.toContain("Render the infrastructure again");
      for (const value of values) expect(`${error.message} ${error.hint}`).not.toContain(value);
    }

    it("sshd's port, which another variables file can set in the plan", async () => {
      const first = await text("own-first");
      const elsewhere = first
        .replace('"ssh_port": {"value":22}', '"ssh_port": {"value":5432}')
        .replace("ssh://localhost:22", "ssh://localhost:5432");
      expect(elsewhere).toContain('"ssh_port": {"value":5432}');
      expect((await planned(first, OWN, { tfvars: { ssh_port: 22 } })).plan).toBeDefined();
      expect((await planned(elsewhere, OWN, { tfvars: { ssh_port: 5432 } })).plan).toBeDefined();
      await stopped(planned(elsewhere, OWN, { tfvars: { ssh_port: 22 } }), "ssh_port", "5432");
      // A route that differs for another reason is rendered again.
      const route = first.replace("ssh://localhost:22", "ssh://localhost:5432");
      const error = await planned(route, OWN, { tfvars: { ssh_port: 22 } }).catch((e) => e);
      expect((error as OpsCrewError).hint).toContain("Render the infrastructure again");
    });

    it("Portainer's address, which another variables file can set in the plan", async () => {
      const first = await text("portainer-first");
      const passed = (origin: string) => ({ env: { TF_VAR_portainer_origin: origin } });
      expect((await planned(first, PORTAINER, passed(ORIGIN))).plan).toBeDefined();
      for (const given of [passed("https://192.0.2.45:9443"), {}]) {
        await stopped(planned(first, PORTAINER, given), "portainer_origin", "192.0.2.");
      }
    });
  });
});
