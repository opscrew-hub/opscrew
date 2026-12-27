import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { StaticContaboCatalog } from "./catalog";
import { definition } from "./definition";

describe("Contabo's declaration", () => {
  it("declares its order, image, prefixes, redaction and agent policy", () => {
    expect(declaration).toEqual({
      contractVersion: 1,
      id: "contabo",
      order: 30,
      defaultImage: "d64d5c6c-9dda-4e38-8174-0ee282474d8a",
      credentials: { envPrefixes: ["CNTB", "CONTABO"], redaction: [] },
      agentPolicy: { commands: ["cntb"], configDirs: [] },
      outgoingMail: {
        port25: "open",
        page: "https://help.contabo.com/en/support/solutions/articles/103000280507-is-there-a-limit-to-how-many-emails-can-be-sent-from-my-server-",
        requires: "Contabo limits a server to about 25 mails a minute.",
        reverseDns:
          "Set it to the mail server's name on the server's IP address, through the provider's console or API.",
      },
      objectStorage: { backups: false },
    });
  });

  it("is what the definition is built from", () => {
    expect(definition.id).toBe(declaration.id);
    expect(definition.offering.defaultImage).toBe(declaration.defaultImage);
    expect(definition.credentials.envPrefixes).toEqual(declaration.credentials.envPrefixes);
  });

  it("samples a server type of its static price list at its price", async () => {
    const samples = definition.samples;
    const offers = await new StaticContaboCatalog().listOffers(samples?.location);
    expect(offers.find((offer) => offer.id === samples?.serverType)).toMatchObject({
      // To the cent, as plans show it.
      monthly: { amount: expect.closeTo(samples?.monthly ?? Number.NaN, 2) },
      pricesIncludeVat: samples?.pricesIncludeVat,
    });
  });
});
