import { BACKUP_STORAGE_PROVIDERS } from "@opscrew/contracts";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  type BackupsBucketProvider,
  DeployPlanSchema,
  EDGE_PROVIDER_IDS,
  EDGES,
  type EdgePlanFacts,
  type EdgeProviderId,
  SEPARATE_EDGE_PROVIDER_IDS,
  type SeparateEdgeProviderId,
  SHARED_HEADER_EDGE_IDS,
  SnapshotsSchema,
  WebPortsOpenToSchema,
} from "./index";

describe("edge proxy providers table (119)", () => {
  it("lists every edge in schema order and derives the five edge lists from EDGES", () => {
    expect(EDGE_PROVIDER_IDS).toEqual(["cloudflare", "bunny", "gcore", "fastly"]);
    expect(SEPARATE_EDGE_PROVIDER_IDS).toEqual(["bunny", "gcore", "fastly"]);
    expect(SHARED_HEADER_EDGE_IDS).toEqual(["bunny", "gcore"]);

    expect(WebPortsOpenToSchema.options).toEqual(["any", ...EDGE_PROVIDER_IDS]);
    expect(DeployPlanSchema.in.shape.dns.shape.edge.unwrap().options).toEqual(
      SEPARATE_EDGE_PROVIDER_IDS,
    );
    expect(
      DeployPlanSchema.in.shape.deployment.unwrap().shape.edgeNames.unwrap().shape.edge.options,
    ).toEqual(SEPARATE_EDGE_PROVIDER_IDS);

    expectTypeOf<EdgeProviderId>().toEqualTypeOf<"cloudflare" | "bunny" | "gcore" | "fastly">();
    expectTypeOf<SeparateEdgeProviderId>().toEqualTypeOf<"bunny" | "gcore" | "fastly">();
  });

  it("refuses a new edge id without its row at compile time", () => {
    // @ts-expect-error adding a new edge id requires its row in EDGES
    const incomplete: Readonly<Record<EdgeProviderId | "new-edge", EdgePlanFacts>> = { ...EDGES };
    expect(Object.keys(incomplete)).toEqual(EDGE_PROVIDER_IDS);
  });
});

describe("backup bucket providers enum (119)", () => {
  it("derives snapshots.offsite bucket providers from BACKUP_STORAGE_PROVIDERS in order", () => {
    const [managedBucket] = SnapshotsSchema.shape.offsite.unwrap().options;
    expect(managedBucket?.shape.provider.options).toEqual(["r2", ...BACKUP_STORAGE_PROVIDERS]);
    expectTypeOf<BackupsBucketProvider>().toEqualTypeOf<
      "r2" | (typeof BACKUP_STORAGE_PROVIDERS)[number]
    >();
  });
});
