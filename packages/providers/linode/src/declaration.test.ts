import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import declaration from "../declaration.json";
import { StaticLinodeCatalog } from "./catalog";
import { definition } from "./definition";
import { VOLUME_MODULE_FILES } from "./generated/volume-module";

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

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

  it("keeps generated volume-module.ts in sync with volume/", () => {
    const dir = join(PACKAGE_DIR, "volume");
    const onDisk = Object.fromEntries(
      readdirSync(dir)
        .sort()
        .map((file) => [file, readFileSync(join(dir, file), "utf8").replace(/\r\n/g, "\n")]),
    );
    expect(VOLUME_MODULE_FILES).toEqual(onDisk);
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
