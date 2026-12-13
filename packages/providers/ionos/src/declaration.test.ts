import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { IonosCatalog } from "./catalog";
import { definition } from "./definition";

describe("IONOS Cloud's declaration", () => {
  it("declares its order, image, prefixes, redaction and agent policy", () => {
    expect(declaration).toEqual({
      contractVersion: 1,
      id: "ionos",
      order: 100,
      defaultImage: "Ubuntu 24.04",
      // No token format of its own: IONOS documents none, and a JWT is already masked by core's
      // generic rule; the client registers the exact value with the redactor.
      credentials: { envPrefixes: ["IONOS"], redaction: [] },
      // ionosctl keeps its config in $XDG_CONFIG_HOME/ionosctl (docs.ionos.com/cli-ionosctl).
      agentPolicy: { commands: ["ionosctl"], configDirs: ["ionosctl"] },
      volume: {
        minGb: 1,
        maxGb: 4096,
        resize: "unknown",
      },
    });
  });

  it("is what the definition is built from", () => {
    expect(definition.id).toBe(declaration.id);
    expect(definition.offering.defaultImage).toBe(declaration.defaultImage);
    expect(definition.credentials.envPrefixes).toEqual(declaration.credentials.envPrefixes);
  });

  it("samples a size of its static price list at its price", async () => {
    const { samples } = definition;
    const offers = await new IonosCatalog().listOffers(samples.location);
    expect(offers.find((offer) => offer.id === samples.serverType)).toMatchObject({
      // To the cent, as plans show it.
      monthly: { amount: expect.closeTo(samples.monthly, 2) },
      pricesIncludeVat: samples.pricesIncludeVat,
    });
  });

  it("samples the server as the server API reports it, with ids it takes", () => {
    const { samples } = definition;
    // The server API's ids: `<data centre id>/<server id>` for a server, a UUID for a snapshot.
    const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
    for (const id of [samples.server.id, samples.newServer.id]) {
      expect(id).toMatch(new RegExp(`^${uuid}/${uuid}$`));
    }
    expect(samples.snapshotId).toMatch(new RegExp(`^${uuid}$`));
    expect(samples.server).toEqual({
      id: samples.server.id,
      // IONOS's `vmState`, lower case.
      status: "running",
      // Found through its data centre's name, as `findAppServers` reports every server.
      nameOnly: true,
    });
  });
});
