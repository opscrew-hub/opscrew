import { Redactor } from "@opscrew/core";
import type { CloudProvider } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { createdPlan } from "../design/created";
import { FakeFirewalls, fakeWantedFirewall, ownPlan } from "../testing";
import { firewallDrift } from "./firewalls";

/** The first provider whose servers are set up by host plans, as the registry lists it. */
const creator = (() => {
  const found = CLOUD_PROVIDERS.find(({ id }) => setsUpByHostPlan(id));
  if (found === undefined) throw new Error("no provider sets its servers up by host plans");
  return found;
})();
const CREATOR = creator.id as CloudProvider;

const deps = {
  env: {},
  fetch: async () => {
    throw new Error("no network in these tests");
  },
  redactor: new Redactor(),
  version: "0.0.0-test",
};

describe("firewallDrift of an own server OpsCrew created", () => {
  const plan = createdPlan(ownPlan({ deployed: true, proxied: false }), {
    provider: CREATOR,
    serverType: creator.samples.serverType,
  });
  const wanted = fakeWantedFirewall(CREATOR, creator.samples.server.id);

  it("reports how the creator's firewall differs, through the creator's connector", async () => {
    const firewalls = new FakeFirewalls();
    const drift = await firewallDrift(
      deps,
      plan,
      async () => ({ wanted_firewalls: { server: wanted } }),
      { [CREATOR]: firewalls },
    );
    const resource = creator.terraform.firewallResourceType;
    expect(drift).toEqual([
      {
        address: `module.server.${resource}`,
        type: resource.split(".")[0],
        name: resource.split(".")[1],
        provider: "terraform.io/builtin/terraform",
        action: "update",
        attributes: [],
        differences: ["Contabo has no firewall named shop-firewall."],
      },
    ]);
    expect(firewalls.calls).toEqual(["differences shop-firewall"]);

    // As the plan wants it: no drift.
    firewalls.seed(wanted);
    expect(
      await firewallDrift(deps, plan, async () => ({ wanted_firewalls: { server: wanted } }), {
        [CREATOR]: firewalls,
      }),
    ).toEqual([]);
  });

  it("reads nothing for an own server OpsCrew did not create", async () => {
    let read = false;
    const drift = await firewallDrift(
      deps,
      ownPlan({ deployed: true }),
      async () => {
        read = true;
        return {};
      },
      {},
    );
    expect(drift).toEqual([]);
    expect(read).toBe(false);
  });
});
