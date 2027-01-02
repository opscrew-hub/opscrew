import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { StaticOvhcloudCatalog } from "./catalog";
import { definition } from "./definition";

describe("OVHcloud's declaration", () => {
  it("declares its order, image, prefixes, redaction and agent policy", () => {
    expect(declaration).toEqual({
      contractVersion: 1,
      id: "ovhcloud",
      order: 40,
      defaultImage: "Ubuntu 24.04",
      credentials: { envPrefixes: ["OVH"], redaction: [] },
      agentPolicy: { commands: ["ovhcloud", "openstack"], configDirs: [] },
      controllerToken: {
        envVars: [
          "OPSCREW_CONTROLLER_OVH_CLIENT_ID",
          "OPSCREW_CONTROLLER_OVH_CLIENT_SECRET",
          "OPSCREW_CONTROLLER_OVH_PROJECT_ID",
        ],
        setup: expect.stringContaining("only the actions that OpsCrew's guide on OVHcloud lists"),
      },
      loadBalancer: {
        defaultSize: "SMALL",
        sizes: ["SMALL", "MEDIUM", "LARGE", "XL"],
        priceKey: "ovhcloud-lb",
        currency: "EUR",
        minHealthIntervalSeconds: 5,
        sourceFiltering: true,
        checkPort: "own",
        join: { restart: "none", interface: "host-plan" },
        certificate: "api",
      },
      volume: {
        minGb: 10,
        maxGb: 12000,
        resize: "unknown",
      },
      outgoingMail: {
        port25: "on-request",
        page: "https://docs.ovhcloud.com/en/guides/public-cloud/cross-functional/faq-pci",
        requires:
          "Port 25 is closed on Public Cloud instances until support opens it; in Local Zones no mail can be sent.",
      },
    });
  });

  it("is what the definition is built from", () => {
    expect(definition.id).toBe(declaration.id);
    expect(definition.offering.defaultImage).toBe(declaration.defaultImage);
    expect(definition.credentials.envPrefixes).toEqual(declaration.credentials.envPrefixes);
  });

  it("samples a server type of its static price list at its price", async () => {
    const samples = definition.samples;
    const offers = await new StaticOvhcloudCatalog().listOffers(samples?.location);
    expect(offers.find((offer) => offer.id === samples?.serverType)).toMatchObject({
      // To the cent, as plans show it.
      monthly: { amount: expect.closeTo(samples?.monthly ?? Number.NaN, 2) },
      pricesIncludeVat: samples?.pricesIncludeVat,
    });
  });
});
