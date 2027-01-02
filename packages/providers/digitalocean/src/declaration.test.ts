import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { StaticDigitalOceanCatalog } from "./catalog";
import { definition } from "./definition";
import { LOAD_BALANCER_MODULE_FILES } from "./generated/load-balancer-module";
import {
  STATIC_LB_PRICES_AS_OF,
  STATIC_LB_PRICES_USD,
  STATIC_LB_PRICING_SOURCE,
} from "./static-prices";

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("DigitalOcean's declaration", () => {
  it("declares its order, image, prefixes, redaction and agent policy", () => {
    // The pattern core's redactor used before it moved here (ADR 0041 D5), unchanged.
    const core = /(?<![A-Za-z0-9_])do[por]_v1_[0-9a-f]{64}(?![A-Za-z0-9_])/g;
    expect(declaration).toEqual({
      contractVersion: 1,
      id: "digitalocean",
      order: 20,
      defaultImage: "ubuntu-24-04-x64",
      credentials: {
        envPrefixes: ["DIGITALOCEAN"],
        redaction: [
          {
            id: "digitalocean-token",
            pattern: { source: core.source, flags: core.flags },
            sample: "dop_v1_{{hex:64}}",
          },
        ],
      },
      agentPolicy: { commands: ["doctl"], configDirs: ["doctl"] },
      controllerToken: {
        envVars: ["OPSCREW_CONTROLLER_DIGITALOCEAN_TOKEN"],
        place: "team",
        setup: expect.stringContaining("a token with custom scopes"),
      },
      loadBalancer: {
        defaultSize: "1",
        sizes: ["1", "2", "3", "4", "5", "6"],
        priceKey: "digitalocean-lb",
        currency: "USD",
        minHealthIntervalSeconds: 3,
        sourceFiltering: true,
        checkPort: "own",
        join: { restart: "none", interface: "automatic" },
        certificate: "api",
      },
      volume: {
        minGb: 1,
        maxGb: 16384,
        resize: "unknown",
      },
      outgoingMail: {
        port25: "blocked",
        page: "https://docs.digitalocean.com/support/why-is-smtp-blocked/",
        requires: "Ports 25, 465 and 587 are closed on every Droplet.",
        reverseDns:
          "It follows the Droplet's name when that is a full host name, so rename the Droplet to the mail server's name.",
        reverseDnsPage:
          "https://docs.digitalocean.com/products/networking/dns/how-to/manage-records/",
      },
      objectStorage: { backups: true },
    });
    expect(definition.offering.loadBalancer).toEqual({
      pricesAsOf: STATIC_LB_PRICES_AS_OF,
      pricingSource: STATIC_LB_PRICING_SOURCE,
      monthly: STATIC_LB_PRICES_USD,
    });
  });

  it("keeps generated load-balancer-module.ts in sync with load-balancer/", () => {
    const dir = join(PACKAGE_DIR, "load-balancer");
    const onDisk = Object.fromEntries(
      readdirSync(dir)
        .sort()
        .map((file) => [file, readFileSync(join(dir, file), "utf8").replace(/\r\n/g, "\n")]),
    );
    expect(LOAD_BALANCER_MODULE_FILES).toEqual(onDisk);
  });

  it("is what the definition is built from", () => {
    expect(definition.id).toBe(declaration.id);
    expect(definition.offering.defaultImage).toBe(declaration.defaultImage);
    expect(definition.credentials.envPrefixes).toEqual(declaration.credentials.envPrefixes);
    const [declared] = declaration.credentials.redaction;
    const [rule] = definition.credentials.tokenRules;
    expect(rule).toMatchObject({ id: declared?.id, sample: declared?.sample });
    expect(rule?.pattern.source).toBe(declared?.pattern.source);
    expect(rule?.pattern.flags).toBe(declared?.pattern.flags);
  });

  it("gives every token rule a sample its pattern matches once filled", () => {
    for (const { id, pattern, sample } of definition.credentials.tokenRules) {
      expect([...fakeToken(sample).matchAll(pattern)], id).toHaveLength(1);
    }
  });

  it("samples a server type of its static price list at its price", async () => {
    const samples = definition.samples;
    const offers = await new StaticDigitalOceanCatalog().listOffers(samples?.location);
    expect(offers.find((offer) => offer.id === samples?.serverType)).toMatchObject({
      // To the cent, as plans show it.
      monthly: { amount: expect.closeTo(samples?.monthly ?? Number.NaN, 2) },
      pricesIncludeVat: samples?.pricesIncludeVat,
    });
  });
});
