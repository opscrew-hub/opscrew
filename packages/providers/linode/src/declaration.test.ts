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
      controllerToken: {
        envVars: ["OPSCREW_CONTROLLER_LINODE_TOKEN"],
        place: "account",
        setup:
          "Open a second Akamai account for them alone, and create a Personal Access Token with only Linodes and Firewalls set to Read and Write and an expiry you will renew.",
      },
      loadBalancer: {
        defaultSize: "common",
        sizes: ["common"],
        priceKey: "linode-nodebalancer",
        currency: "USD",
        minHealthIntervalSeconds: 6,
        sourceFiltering: true,
        checkPort: "traffic",
        join: { restart: "reboot", interface: "automatic", permanent: true },
        certificate: "state",
      },
      volume: {
        minGb: 10,
        maxGb: 10240,
        resize: "stopped",
      },
      outgoingMail: {
        port25: "on-request",
        page: "https://techdocs.akamai.com/cloud-computing/docs/send-email",
        requires:
          "Ports 25, 465 and 587 are closed on some new accounts; a support request opens them, and asks for the server's DNS and reverse DNS first.",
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
    const offers = await new StaticLinodeCatalog().listOffers(samples?.location);
    expect(offers.find((offer) => offer.id === samples?.serverType)).toMatchObject({
      // To the cent, as plans show it.
      monthly: { amount: expect.closeTo(samples?.monthly ?? Number.NaN, 2) },
      pricesIncludeVat: samples?.pricesIncludeVat,
    });
  });
});
