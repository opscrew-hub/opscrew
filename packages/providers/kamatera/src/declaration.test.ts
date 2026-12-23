import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { KamateraCatalog } from "./catalog";
import { definition } from "./definition";

/** A fetch that fails, so the catalogue reads its static price list. */
const offline = () => Promise.reject(new Error("offline"));

describe("Kamatera's declaration", () => {
  it("declares its order, image, prefixes, redaction and agent policy", () => {
    expect(declaration).toEqual({
      contractVersion: 1,
      id: "kamatera",
      order: 50,
      defaultImage: "Ubuntu 24.04",
      credentials: { envPrefixes: ["KAMATERA", "CLOUDCLI"], redaction: [] },
      agentPolicy: { commands: ["cloudcli"], configDirs: [] },
      outgoingMail: {
        port25: "open",
        page: "https://www.kamatera.com/faq/answer/do-you-restrict-port-25/",
        reverseDns:
          "Ask support for it in a ticket; Kamatera sets conditions, such as the domain's website being hosted there.",
        reverseDnsPage: "https://www.kamatera.com/faq/answer/do-you-offer-reverse-dns-lookup/",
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
    const offers = await new KamateraCatalog({ fetch: offline }).listOffers(samples?.location);
    expect(offers.find((offer) => offer.id === samples?.serverType)).toMatchObject({
      // To the cent, as plans show it.
      monthly: { amount: expect.closeTo(samples?.monthly ?? Number.NaN, 2) },
      pricesIncludeVat: samples?.pricesIncludeVat,
    });
  });
});
