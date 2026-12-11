import type { AdoptableServer } from "@opscrew/contracts";
import { Redactor } from "@opscrew/core";
import type { CloudProvider } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { createdPlan } from "../design/created";
import { FakeFirewalls, fakeWantedFirewall, ownPlan } from "../testing";
import { adoptionDrift } from "./adopted";
import { firewallDrift } from "./firewalls";

/** The first provider whose servers the user orders and OpsCrew adopts (ADR 0029, D14). */
const adopter = (() => {
  const found = CLOUD_PROVIDERS.find(({ terraform }) => terraform.connectorServerAdoption);
  if (found === undefined) throw new Error("no provider adopts servers");
  return found;
})();
const ADOPTER = adopter.id as CloudProvider;
const ID = adopter.samples.server.id;
const RESOURCE = adopter.terraform.serverResourceType;

const deps = {
  env: {},
  fetch: async () => {
    throw new Error("no network in these tests");
  },
  redactor: new Redactor(),
  version: "0.0.0-test",
};

const plan = createdPlan(ownPlan({ deployed: true, proxied: false }), {
  provider: ADOPTER,
  serverType: adopter.samples.serverType,
  location: adopter.samples.location,
});
const outputs = async () => ({ server_id: ID });

/** The adoption API's listing, read only; adopting or releasing fails the test. */
function listing(servers: AdoptableServer[]) {
  const calls: string[] = [];
  return {
    calls,
    listAdoptable: async () => {
      calls.push("listAdoptable");
      return servers;
    },
  };
}

const listed: AdoptableServer = {
  id: ID,
  name: "v2202612345678901",
  status: "online",
  disabled: false,
  ipv4: "203.0.113.20",
  claimedByApp: "shop",
};

/** The drift of the server's record with `differences`. */
function recordDrift(differences: string[]) {
  return [
    {
      address: `module.server.${RESOURCE}`,
      type: RESOURCE.split(".")[0],
      name: RESOURCE.split(".")[1],
      provider: "terraform.io/builtin/terraform",
      action: "update",
      attributes: [],
      differences,
    },
  ];
}

describe("adoptionDrift of a server the user ordered (ADR 0029, D14)", () => {
  it("reads the server through the adoption listing: no drift while it is there, tagged and enabled", async () => {
    const api = listing([listed]);
    expect(await adoptionDrift(deps, plan, outputs, api)).toEqual([]);
    expect(api.calls).toEqual(["listAdoptable"]);
  });

  it("reports the server gone from the account", async () => {
    const api = listing([]);
    expect(await adoptionDrift(deps, plan, outputs, api)).toEqual(
      recordDrift([
        `${adopter.displayName} lists no ${adopter.serverNoun} ${ID} on your account: it was cancelled or moved outside OpsCrew.`,
      ]),
    );
  });

  it("reports the tag gone or another app's, and the server disabled", async () => {
    const { claimedByApp: _app, ...untagged } = listed;
    expect(
      await adoptionDrift(deps, plan, outputs, listing([{ ...untagged, disabled: true }])),
    ).toEqual(
      recordDrift([
        `${adopter.displayName}'s ${adopter.serverNoun} ${ID} is no longer tagged for shop.`,
        `${adopter.displayName} lists ${adopter.serverNoun} ${ID} as disabled.`,
      ]),
    );
    expect(
      await adoptionDrift(deps, plan, outputs, listing([{ ...listed, claimedByApp: "blog" }])),
    ).toEqual(
      recordDrift([
        `${adopter.displayName}'s ${adopter.serverNoun} ${ID} is tagged for another OpsCrew app, blog, not shop.`,
      ]),
    );
  });

  it("reads nothing before the state holds the server, nor for a server OpsCrew created", async () => {
    const api = listing([]);
    expect(await adoptionDrift(deps, plan, async () => ({}), api)).toEqual([]);
    const creator = CLOUD_PROVIDERS.find(
      ({ id, terraform }) => setsUpByHostPlan(id) && !terraform.connectorServerAdoption,
    );
    const others = [
      ownPlan({ deployed: true }),
      ...(creator === undefined
        ? []
        : [
            createdPlan(ownPlan({ deployed: true }), {
              provider: creator.id as CloudProvider,
              serverType: creator.samples.serverType,
            }),
          ]),
    ];
    for (const other of others) {
      expect(await adoptionDrift(deps, other, outputs, api)).toEqual([]);
    }
    expect(api.calls).toEqual([]);
  });

  it("stops without the provider's credentials instead of reporting no drift", async () => {
    // `deps.env` is empty, so the provider's connector has no adoption API.
    await expect(adoptionDrift(deps, plan, outputs, undefined)).rejects.toMatchObject({
      code: "CREDENTIALS_MISSING",
      message: expect.stringContaining(`OpsCrew cannot reach ${adopter.displayName}`),
    });
  });
});

describe("firewallDrift of a server the user ordered (ADR 0029, D8 and D14)", () => {
  it("reads the adopted server's firewall through its provider's connector", async () => {
    const wanted = fakeWantedFirewall(ADOPTER, ID);
    const firewalls = new FakeFirewalls(undefined, adopter.displayName);
    const notes: string[] = [];
    const firewallOutputs = async () => ({ wanted_firewalls: { server: wanted } });
    const drift = await firewallDrift(deps, plan, firewallOutputs, { [ADOPTER]: firewalls }, notes);
    const resource = adopter.terraform.firewallResourceType;
    expect(drift).toEqual([
      {
        address: `module.server.${resource}`,
        type: resource.split(".")[0],
        name: resource.split(".")[1],
        provider: "terraform.io/builtin/terraform",
        action: "update",
        attributes: [],
        differences: [`${adopter.displayName} has no firewall named shop-firewall.`],
      },
    ]);
    expect(firewalls.calls).toEqual(["differences shop-firewall"]);

    firewalls.seed(wanted);
    expect(
      await firewallDrift(deps, plan, firewallOutputs, { [ADOPTER]: firewalls }, notes),
    ).toEqual([]);
  });
});
