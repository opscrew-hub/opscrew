/**
 * What a cloud provider's object storage needs to be used everywhere (feature 119): its definition's
 * `objectStorage`, and nothing else. Linode has here a storage whose key the user makes, and Vultr one
 * OpsCrew orders, though its connector can't order any.
 */
import type { CloudProviderDefinition, ProviderObjectStorageSpec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type RenderContext,
  rcloneSettings,
  renderBackups,
  renderStorage,
  STORAGE_NAMES,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type * as Providers from "@opscrew/providers";
import { cloudProvider } from "@opscrew/providers";
import { describe, expect, it, vi } from "vitest";
import { requireStorageKey } from "../provision/storage";
import { storageEndpoint, storageValue } from "../shared";
import { s3Remote } from "../shared/rclone";
import { createTestPhaseDeps, testPlan } from "../testing";
import { storageOffers, storageOfferText } from "./storage";

vi.mock("@opscrew/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof Providers>();
  const price = () => ({
    amount: 5,
    currency: "USD" as const,
    source: "https://example.com/pricing",
    checkedOn: "2026-12-26",
  });
  const shared = { regionAt: (location: string) => `${location}-1`, monthlyPrice: price };
  const oak: ProviderObjectStorageSpec = {
    ...shared,
    name: "Oak Storage",
    regionDescription: (bucket) => `Oak region of ${bucket}.`,
    endpoint: (region) => `https://${region}.oak.example.com`,
    rclone: { provider: "Oak" },
    key: { made: "console", steps: () => ["Make a key."], place: "the Oak console" },
    backups: { expires: true, regionHelp: "Choose an Oak region" },
    offeredWhere: "on Linode",
    egressText: (sent) => `Egress: ${sent}.`,
  };
  const elm: ProviderObjectStorageSpec = {
    ...shared,
    name: "Elm Storage",
    regionDescription: (bucket) => `Elm endpoint of ${bucket}.`,
    signing: { region: "elm-1", note: "Elm signs for elm-1." },
    rclone: { provider: "Other" },
    key: { made: "ordered", sizeGb: 500, transfer: "free transfer", panel: "Elm's panel" },
    offeredWhere: "on Vultr",
  };
  const withStorage = (provider: CloudProviderDefinition): CloudProviderDefinition => {
    if (provider.id === "linode") return { ...provider, objectStorage: oak };
    return provider.id === "vultr" ? { ...provider, objectStorage: elm } : provider;
  };
  return {
    ...actual,
    CLOUD_PROVIDERS: actual.CLOUD_PROVIDERS.map(withStorage),
    cloudProvider: (id: string) => withStorage(actual.cloudProvider(id)),
  };
});

const EXPECTED = { storageGb: 10, egressGbPerMonth: 50 };

/** The test plan with a bucket at `provider`, whose id the schema's own list doesn't have yet. */
function withBucketAt(provider: string): DeployPlan {
  const objectStorage = {
    provider,
    bucket: "shop-uploads",
    region: "eu-1",
    cors: false,
    expected: EXPECTED,
    price: { monthly: 5, currency: "USD", source: "test", checkedOn: "2026-12-26" },
  };
  return { ...testPlan(), storage: { objectStorage } } as unknown as DeployPlan;
}

const file = (files: ReturnType<typeof renderStorage>, name: string) =>
  files.find(({ path }) => path.endsWith(`/${name}`))?.content ?? "";

describe("a cloud provider's object storage, from its definition alone", () => {
  const key = {
    accessKeyId: fakeSecret("aws-access-key-id", "oak"),
    secretAccessKey: fakeSecret("aws-secret-access-key", "oak"),
  };

  it("is offered, priced and named", () => {
    const offers = storageOffers(
      { provider: "linode", region: "eu-central", dnsProvider: "none" },
      EXPECTED,
    );
    const offer = offers.find(({ provider }) => provider === ("linode" as string));
    expect(offer).toMatchObject({ region: expect.stringMatching(/-1$/), price: { amount: 5 } });
    expect(offer && storageOfferText(offer)).toBe("Oak Storage $5.00/month");
  });

  it("gets a storage root and a root for the copies", () => {
    const plan = withBucketAt("linode");
    const main = file(renderStorage(plan, {} as RenderContext), "main.tf");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL interpolation, not a template.
    expect(main).toContain('s3 = "https://${var.region}.oak.example.com"');
    expect(main).toContain("  region = var.region\n");
    expect(main).toContain("# Oak Storage speaks S3 but is not AWS");
    const copies = {
      ...plan,
      snapshots: { offsite: { provider: "linode", bucket: "shop-prod-backups", region: "eu-1" } },
    } as unknown as DeployPlan;
    const backups = renderBackups(copies, {} as RenderContext);
    expect(file(backups, "main.tf")).toContain('"aws_s3_bucket_lifecycle_configuration"');
    expect(file(backups, "variables.tf")).toContain("Oak region of the off-server copies' bucket.");
  });

  it("has an endpoint and an rclone section", () => {
    const bucket = { provider: "linode", region: "eu-1" };
    expect(storageEndpoint(bucket, undefined)).toBe("https://eu-1.oak.example.com");
    expect(s3Remote("new", bucket as Parameters<typeof s3Remote>[1], key)).toEqual([
      "[new]",
      "type = s3",
      "provider = Oak",
      `access_key_id = ${key.accessKeyId}`,
      `secret_access_key = ${key.secretAccessKey}`,
      "endpoint = https://eu-1.oak.example.com",
      "region = eu-1",
      "no_check_bucket = true",
    ]);
    expect(rcloneSettings(bucket as Parameters<typeof rcloneSettings>[0])).toMatchObject({
      RCLONE_CONFIG_OFFSITE_PROVIDER: "Oak",
      RCLONE_CONFIG_OFFSITE_REGION: "eu-1",
    });
  });

  it("is signed for its own region where OpsCrew orders it, and offered up to its size", () => {
    expect(Object.values(STORAGE_NAMES)).toEqual(expect.arrayContaining(["Elm Storage"]));
    expect(storageValue("AWS_REGION", withBucketAt("vultr"), undefined)).toBe("elm-1");
    const offered = (storageGb: number) =>
      storageOffers(
        { provider: "vultr", region: "eu-central", dnsProvider: "none" },
        { ...EXPECTED, storageGb },
      ).some(({ provider }) => provider === ("vultr" as string));
    expect([offered(500), offered(501)]).toEqual([true, false]);
  });

  it("is refused by name when the provider's connector can't order it", async () => {
    const ask = async (env: Record<string, string>) => {
      const deps = await createTestPhaseDeps({ env });
      return requireStorageKey(deps, withBucketAt("vultr"), {}, { command: "opscrew provision" });
    };
    const { envVars } = cloudProvider("vultr").credentials;
    const env = Object.fromEntries(envVars.map((name) => [name, "a".repeat(36)]));
    await expect(ask(env)).rejects.toMatchObject({
      code: "INTERNAL",
      message: expect.stringContaining("OpsCrew cannot order Elm Storage: its connector for Vultr"),
    });
    await expect(ask({})).rejects.toMatchObject({ code: "CREDENTIALS_MISSING" });
  });
});
