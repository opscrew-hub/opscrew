import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { StaticLinodeCatalog } from "./catalog";
import { definition } from "./definition";

describe("Linode's declaration", () => {
  it("declares its order, image, prefixes, redaction and agent policy", () => {
    expect(declaration).toEqual({
      contractVersion: 1,
      id: "linode",
      order: 60,
      defaultImage: "linode/ubuntu24.04",
      credentials: { envPrefixes: ["LINODE"], redaction: [] },
      agentPolicy: { commands: ["linode-cli"], configDirs: [] },
      volume: {
        minGb: 10,
        maxGb: 10240,
        resize: "stopped",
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
    const offers = await new StaticLinodeCatalog().listOffers(samples?.location);
    expect(offers.find((offer) => offer.id === samples?.serverType)).toMatchObject({
      // To the cent, as plans show it.
      monthly: { amount: expect.closeTo(samples?.monthly ?? Number.NaN, 2) },
      pricesIncludeVat: samples?.pricesIncludeVat,
    });
  });
});
