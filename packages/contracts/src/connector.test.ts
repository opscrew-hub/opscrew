// The provider ids are built from the generated list of cloud server providers (ADR 0041 D5), so a
// new provider package changes no hand-kept list here (D10). tsc checks the type assertions.
import { describe, expect, expectTypeOf, it } from "vitest";
import { CLOUD_PROVIDER_IDS, type CloudProviderId, type ProviderId, type VpsProviderId } from ".";

describe("provider ids", () => {
  it("come from the generated list of cloud server providers", () => {
    expectTypeOf<CloudProviderId>().toEqualTypeOf<(typeof CLOUD_PROVIDER_IDS)[number]>();
    expectTypeOf<ProviderId>().toEqualTypeOf<
      CloudProviderId | "cloudflare" | "github" | "own" | "portainer" | "kubernetes"
    >();
    expectTypeOf<VpsProviderId>().toEqualTypeOf<CloudProviderId | "own">();
    expect(CLOUD_PROVIDER_IDS.length).toBeGreaterThan(0);
    expect(new Set(CLOUD_PROVIDER_IDS).size).toBe(CLOUD_PROVIDER_IDS.length);
    for (const id of CLOUD_PROVIDER_IDS) expect(id).toMatch(/^[a-z][a-z0-9-]*$/);
  });
});
