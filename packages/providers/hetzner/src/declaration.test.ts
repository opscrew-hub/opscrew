import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { StaticHetznerCatalog } from "./catalog";
import { definition } from "./definition";
import { LOAD_BALANCER_MODULE_FILES } from "./generated/load-balancer-module";
import {
  STATIC_LB_PRICES_AS_OF,
  STATIC_LB_PRICES_EUR,
  STATIC_LB_PRICING_SOURCE,
} from "./static-prices";

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("Hetzner's declaration", () => {
  it("declares its order, image, prefixes, redaction and agent policy", () => {
    expect(declaration).toEqual({
      contractVersion: 1,
      id: "hetzner",
      order: 10,
      defaultImage: "ubuntu-24.04",
      credentials: { envPrefixes: ["HCLOUD", "HETZNER"], redaction: [] },
      agentPolicy: { commands: ["hcloud"], configDirs: ["hcloud"] },
      loadBalancer: {
        defaultSize: "lb11",
        sizes: ["lb11", "lb21", "lb31"],
        priceKey: "hetzner-lb",
        currency: "EUR",
        minHealthIntervalSeconds: 3,
        sourceFiltering: false,
        checkPort: "own",
        join: { restart: "none", interface: "automatic" },
        certificate: "api",
      },
      controllerToken: {
        envVars: ["OPSCREW_CONTROLLER_HCLOUD_TOKEN"],
      },
      volume: {
        minGb: 10,
        maxGb: 10240,
        resize: "online",
      },
      outgoingMail: {
        port25: "on-request",
        page: "https://docs.hetzner.com/cloud/servers/faq/",
        requires:
          "Ports 25 and 465 are closed; after one month and a paid first invoice you can ask for them to be opened with a limit request, which is decided case by case.",
        reverseDns:
          "Set it to the mail server's name on the server's IP address, through the provider's console or API.",
      },
      objectStorage: { backups: true },
    });
    expect(definition.offering.loadBalancer).toEqual({
      pricesAsOf: STATIC_LB_PRICES_AS_OF,
      pricingSource: STATIC_LB_PRICING_SOURCE,
      monthly: STATIC_LB_PRICES_EUR,
    });
    expect(STATIC_LB_PRICES_EUR).toEqual({ lb11: 7.49, lb21: 21.49, lb31: 42.99 });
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
  });

  it("gives every token rule a sample its pattern matches once filled", () => {
    const [rule] = definition.credentials.tokenRules;
    expect(rule?.sample).toBe("HCLOUD_TOKEN={{alnum:64}}");
    for (const { id, pattern, sample } of definition.credentials.tokenRules) {
      expect([...fakeToken(sample).matchAll(pattern)], id).toHaveLength(1);
    }
  });

  it("samples a server type of its static price list at its price", async () => {
    const samples = definition.samples;
    const offers = await new StaticHetznerCatalog().listOffers(samples?.location);
    expect(offers.find((offer) => offer.id === samples?.serverType)).toMatchObject({
      // To the cent, as plans show it.
      monthly: { amount: expect.closeTo(samples?.monthly ?? Number.NaN, 2) },
      pricesIncludeVat: samples?.pricesIncludeVat,
    });
  });
});
