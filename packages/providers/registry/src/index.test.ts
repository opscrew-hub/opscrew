import { existsSync } from "node:fs";
import { BlockList, isIPv4, isIPv6 } from "node:net";
import { CLOUD_PROVIDER_DECLARATIONS, CLOUD_PROVIDER_IDS } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { type CloudProvider, CloudProviderSchema, DEFAULT_IMAGES } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { CLOUD_PROVIDER_DEFINITIONS } from "./generated/definitions";
import {
  CLOUD_CREDENTIALS,
  CLOUD_PROVIDERS,
  CLOUD_TARGET_PROVIDERS,
  cloudProvider,
  ordersInLocation,
  setsUpByHostPlan,
} from "./index";
import { validateCloudProvider } from "./validate";

/** The guide's folder, where each provider has its page. */
const GUIDE = new URL("../../../../docs/guide/", import.meta.url);

/** The documentation address ranges a sample's new server is in (RFC 5737, RFC 3849). */
const DOCUMENTATION = new BlockList();
DOCUMENTATION.addSubnet("198.51.100.0", 24, "ipv4");
DOCUMENTATION.addSubnet("2001:db8::", 32, "ipv6");

describe("the registry", () => {
  it("lists the generated definitions in order, as their packages export them", () => {
    expect(CLOUD_PROVIDERS).toHaveLength(CLOUD_PROVIDER_DEFINITIONS.length);
    expect(CLOUD_PROVIDERS).toHaveLength(CLOUD_PROVIDER_IDS.length);
    for (const [index, definition] of CLOUD_PROVIDER_DEFINITIONS.entries()) {
      expect(CLOUD_PROVIDERS[index]).toBe(definition);
    }
    expect(CLOUD_PROVIDERS.map((provider) => provider.id)).toEqual(CLOUD_PROVIDER_IDS);
  });

  it("has the ids of plan-schema's cloud providers, in order", () => {
    expect(CLOUD_PROVIDERS.map((provider) => provider.id)).toEqual(CloudProviderSchema.options);
  });

  it("returns a provider's definition itself", () => {
    for (const definition of CLOUD_PROVIDER_DEFINITIONS) {
      expect(cloudProvider(definition.id)).toBe(definition);
    }
  });

  it("names each provider's credentials: every one of a set, else the first", () => {
    expect(CLOUD_CREDENTIALS).toBe(
      CLOUD_PROVIDER_DEFINITIONS.map(
        ({ credentials: { mode, envVars }, displayName }) =>
          `${mode === "all" ? listText(envVars) : envVars[0]} for ${displayName}`,
      ).join(", "),
    );
    expect(CLOUD_CREDENTIALS).toContain("HCLOUD_TOKEN for Hetzner Cloud");
    expect(CLOUD_CREDENTIALS).toContain(
      "CNTB_OAUTH2_CLIENT_ID, CNTB_OAUTH2_CLIENT_SECRET, CNTB_OAUTH2_USER and CNTB_OAUTH2_PASS for Contabo",
    );
  });

  it("refuses an unknown provider, naming the known ones", () => {
    let error: unknown;
    try {
      cloudProvider("no-such-cloud");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error).toMatchObject({
      code: "INVALID_INPUT",
      message: 'OpsCrew does not create servers on "no-such-cloud".',
      hint: `Choose one of its cloud providers: ${listText(CLOUD_PROVIDER_IDS)}.`,
    });
  });
});

describe("providers whose servers are set up by host plans (ADR 0029 D15)", () => {
  it("are left out of the cloud targets, which keep the registry's order", () => {
    expect(CLOUD_TARGET_PROVIDERS).toEqual(
      CLOUD_PROVIDERS.filter((provider) => !setsUpByHostPlan(provider.id)),
    );
    for (const provider of CLOUD_TARGET_PROVIDERS) {
      expect(CLOUD_PROVIDERS).toContain(provider);
    }
  });

  it("tells providers that order in declared locations from own-hardware host-plan providers", () => {
    for (const provider of CLOUD_PROVIDERS) {
      expect(ordersInLocation(provider.id), provider.id).toBe(
        Object.keys(provider.regions.coordinates).length > 0,
      );
    }
    expect(ordersInLocation("netcup")).toBe(true);
    expect(ordersInLocation("proxmox")).toBe(false);
    expect(ordersInLocation("nosuchcloud")).toBe(false);
  });

  it("leave a provider declared host-plan out of the cloud targets, but in the registry", async () => {
    vi.resetModules();
    vi.doMock("@opscrew/contracts", async (importOriginal) => {
      const contracts = await importOriginal<typeof import("@opscrew/contracts")>();
      return {
        ...contracts,
        CLOUD_PROVIDER_DECLARATIONS: contracts.CLOUD_PROVIDER_DECLARATIONS.map((declared) =>
          declared.id === "hetzner" ? { ...declared, serverSetup: "host-plan" } : declared,
        ),
      };
    });
    try {
      const registry = await import("./index");
      expect(registry.setsUpByHostPlan("hetzner")).toBe(true);
      for (const id of ["digitalocean", "own", "portainer", "nosuchcloud", ""]) {
        expect(registry.setsUpByHostPlan(id), id).toBe(false);
      }
      expect(registry.CLOUD_PROVIDERS.map(({ id }) => id)).toEqual(CLOUD_PROVIDER_IDS);
      expect(registry.CLOUD_TARGET_PROVIDERS.map(({ id }) => id)).toEqual(
        CLOUD_TARGET_PROVIDERS.map(({ id }) => id).filter((id) => id !== "hetzner"),
      );
    } finally {
      vi.doUnmock("@opscrew/contracts");
      vi.resetModules();
    }
  });
});

describe.each(CLOUD_PROVIDERS.map((provider) => [provider.id, provider] as const))(
  "%s conforms to the contract",
  (id, provider) => {
    const declaration = CLOUD_PROVIDER_DECLARATIONS.find((declared) => declared.id === id);
    const { samples } = provider;
    // Offline: Kamatera's catalogue reads its public price file when it can.
    const offline = () => Promise.reject(new Error("offline"));

    it("passes validation", () => {
      expect(validateCloudProvider(provider)).toBe(provider);
    });

    it("has plan-schema's default image", () => {
      expect(DEFAULT_IMAGES[provider.id as CloudProvider]).toBe(provider.offering.defaultImage);
    });

    it("gives module arguments for the app's server, an extra server and the previous one", () => {
      for (const call of [
        { prefix: "" },
        { prefix: "data_", extra: "data" },
        { prefix: "previous_" },
      ] as const) {
        const args = provider.terraform.moduleArguments(call);
        expect(args[0]?.[0], JSON.stringify(call)).toBe("name");
      }
    });

    it("prices its offers and extras by its billing facts", async () => {
      const { billing, snapshots, currency } = provider.offering;
      const catalog = provider.connector({ env: {}, fetch: offline }).catalog();
      const offers = await catalog.listOffers();
      expect(offers.length).toBeGreaterThan(0);
      for (const offer of offers) {
        const where = `${offer.id} in ${offer.location}`;
        expect(offer.billing, where).toBe(billing.model);
        expect(offer.monthly.currency, where).toBe(currency);
        if (billing.model === "hourly") {
          expect(offer.hourly?.currency, where).toBe(currency);
          expect(offer.hourly?.amount, where).toBeGreaterThan(0);
          expect(offer.hourly?.amount ?? Infinity, where).toBeLessThan(offer.monthly.amount);
        } else {
          expect(offer.hourly, where).toBeUndefined();
        }
        if (!billing.setupFee) expect(offer.setupFee, where).toBeUndefined();
      }
      if (billing.setupFee) expect(offers.some((offer) => offer.setupFee !== undefined)).toBe(true);
      const extras = await catalog.extras(offers[0]?.location ?? "");
      if (snapshots.kind === "per-gb") {
        expect(extras.snapshotPerGbMonth).toEqual({ amount: snapshots.perGbMonth, currency });
        expect(extras.snapshotPerGbHour).toEqual({ amount: snapshots.perGbHour, currency });
      }
      if (extras.ipv4Monthly !== undefined && billing.model === "hourly") {
        expect(extras.ipv4Hourly?.currency).toBe(currency);
      }
    });

    it("has a plain sign-up page and pricing page", () => {
      expect(provider.signupUrl).toMatch(/^https:\/\/[^?#]+$/);
      expect(provider.pricingUrl).toMatch(/^https:\/\/[^?#]+$/);
    });

    it("has no servers without credentials", () => {
      const connector = provider.connector({ env: {} });
      expect(connector.configured).toBe(false);
      expect(connector.servers).toBeUndefined();
    });

    it("recognises the filled sample of every token rule and redaction entry", () => {
      const rules = [
        ...provider.credentials.tokenRules,
        ...(declaration?.credentials.redaction ?? []),
      ];
      for (const { id: rule, pattern, sample } of rules) {
        expect(sample, rule).toMatch(/\{\{[a-z0-9]+:\d+\}\}/);
        expect([...fakeToken(sample).matchAll(pattern)], rule).not.toHaveLength(0);
      }
    });

    it("samples a server type of its static price list in one of its locations, at its price", async () => {
      expect(Object.values(provider.regions.locations).flat()).toContain(samples.location);
      const catalog = provider.connector({ env: {}, fetch: offline }).catalog();
      const offers = await catalog.listOffers(samples.location);
      const offer = offers.find(
        (candidate) =>
          candidate.id === samples.serverType && candidate.location === samples.location,
      );
      expect(offer, `${samples.serverType} in ${samples.location}`).toMatchObject({
        // To the cent, as plans show it.
        monthly: { amount: expect.closeTo(samples.monthly, 2) },
        pricesIncludeVat: samples.pricesIncludeVat,
      });
    });

    it("gives its new server documentation addresses", () => {
      const { ipv4, ipv6 } = samples.newServer;
      expect(isIPv4(ipv4), ipv4).toBe(true);
      expect(DOCUMENTATION.check(ipv4, "ipv4"), ipv4).toBe(true);
      expect(isIPv6(ipv6), ipv6).toBe(true);
      expect(DOCUMENTATION.check(ipv6, "ipv6"), ipv6).toBe(true);
    });

    it("has a guide page", () => {
      expect(existsSync(new URL(`${id}.md`, GUIDE)), `docs/guide/${id}.md`).toBe(true);
    });
  },
);
