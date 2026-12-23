import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { StaticVultrCatalog } from "./catalog";
import { definition } from "./definition";

describe("Vultr's declaration", () => {
  it("declares its order, image, prefixes, redaction and agent policy", () => {
    expect(declaration).toEqual({
      contractVersion: 1,
      id: "vultr",
      order: 70,
      defaultImage: "2284",
      credentials: { envPrefixes: ["VULTR"], redaction: [] },
      agentPolicy: { commands: ["vultr-cli"], configDirs: [] },
      volume: {
        minGb: 1,
        maxGb: 10240,
        resize: "unknown",
      },
      outgoingMail: {
        port25: "on-request",
        page: "https://docs.vultr.com/support/products/compute/why-is-smtp-blocked",
        requires: "Open a support ticket that says what you send mail for.",
        reverseDns:
          "Set it to the mail server's name on the server's IP address, through the provider's console or API.",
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
    const offers = await new StaticVultrCatalog().listOffers(samples?.location);
    expect(offers.find((offer) => offer.id === samples?.serverType)).toMatchObject({
      // To the cent, as plans show it.
      monthly: { amount: expect.closeTo(samples?.monthly ?? Number.NaN, 2) },
      pricesIncludeVat: samples?.pricesIncludeVat,
    });
  });
});
