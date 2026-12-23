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
import { readFile } from "node:fs/promises";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import {
  blockingPolicyFailures,
  evaluatePlanPolicies,
  PORTAINER_ORIGIN_VALUE,
} from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { ownPlan, portainerPlan, protectedByAccess } from "../testing";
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

/** The tunnel policies' results on `json` as provision evaluates it, masked. */
function results(json: string, plan: DeployPlan) {
  const all = evaluatePlanPolicies(maskSensitivePlanJson(JSON.parse(json)), plan);
  return { all, tunnel: all.filter((r) => r.policyId.startsWith("tunnel-")) };
}

describe("the tunnel policies on the engine's own plans", () => {
  it.each([
    ["own-first", OWN, ["tunnel-ingress", "tunnel-ssh-access", "tunnel-ssh-dns"]],
    ["own-rotate", OWN, ["tunnel-ingress", "tunnel-ssh-access", "tunnel-ssh-dns"]],
    // No record of the SSH hostname to check: it is held back with its Access application.
    ["own-held-back", OWN, ["tunnel-ingress", "tunnel-ssh-access"]],
    [
      "portainer-first",
      PORTAINER,
      ["tunnel-ingress", "tunnel-ingress", "tunnel-ssh-access", "tunnel-ssh-dns"],
    ],
    [
      "portainer-later",
      PORTAINER,
      ["tunnel-ingress", "tunnel-ingress", "tunnel-ssh-access", "tunnel-ssh-dns"],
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
    const masked = maskSensitivePlanJson(JSON.parse(await text("portainer-first")));
    expect(JSON.stringify(masked)).not.toContain("192.0.2.44");
    expect(JSON.stringify(masked).split(PORTAINER_ORIGIN_VALUE)).toHaveLength(3);
    expect(maskSensitivePlanJson(masked)).toEqual(masked);
  });
});
