/**
 * Feature 081 (T8113): unit tests for `design/data-encryption.ts` covering requirements
 * inheritance, `--encrypt-data` / `--no-encrypt-data` override, keeping an existing plan's field,
 * backing/size/disk-surcharge/cost calculation, every FR-8104 + CI + swap refusal, and design
 * summary lines.
 */
import type { ComputeCatalog, ComputeOffer } from "@opscrew/contracts";
import type { ProjectFacts, Requirements } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  DATA_ENCRYPTION_FILE_MIN_GB,
  DATA_ENCRYPTION_FILE_SLACK_GIB,
  dataEncryptionSummaryLines,
  dataEncryptionVolumeCost,
  designDataEncryption,
  requireDataEncryptionNoShrink,
  requireDataEncryptionSupported,
  resolveEncryptDataChoice,
} from "./data-encryption";
import { buildDesignOptions } from "./options";
import { buildOwnServerOption } from "./own";
import type { VolumeOffer } from "./storage-server";

const STUB_VOLUME_OFFER: VolumeOffer = {
  resize: "online",
  currency: "EUR",
  pricing: {
    perGbMonth: 0.044,
    billing: "hourly",
    pricesAsOf: "2026-12-01",
    pricingSource: "https://example.test/volumes",
  },
};

describe("design/data-encryption (081, T8113)", () => {
  it("resolves encryption from flag -> existing plan -> requirements", () => {
    // New environment inherits requirements.encryptData.
    expect(resolveEncryptDataChoice({ requirements: { encryptData: true } })).toBe(true);
    expect(resolveEncryptDataChoice({ requirements: { encryptData: false } })).toBe(false);
    expect(resolveEncryptDataChoice({ requirements: {} })).toBe(false);

    // Later design keeps existing plan's field even when requirements differ.
    expect(
      resolveEncryptDataChoice({
        previousPlan: { dataEncryption: { backing: "file", sizeGb: 20 } },
        requirements: { encryptData: false },
      }),
    ).toBe(true);
    expect(
      resolveEncryptDataChoice({
        previousPlan: { dataEncryption: undefined },
        requirements: { encryptData: true },
      }),
    ).toBe(false);

    // Explicit CLI flag overrides both requirements and existing plan.
    expect(
      resolveEncryptDataChoice({
        flag: true,
        previousPlan: { dataEncryption: undefined },
        requirements: { encryptData: false },
      }),
    ).toBe(true);
    expect(
      resolveEncryptDataChoice({
        flag: false,
        previousPlan: { dataEncryption: { backing: "file", sizeGb: 20 } },
        requirements: { encryptData: true },
      }),
    ).toBe(false);
  });

  it("picks file backing with 2x data share + 2 GiB server disk surcharge when no volume is declared", () => {
    const small = designDataEncryption({
      provider: "contabo",
      userScale: "<1k",
      services: [{ kind: "postgres", enabled: true }],
    });
    expect(small.dataEncryption).toEqual({ backing: "file", sizeGb: 20 });
    expect(small.extraServerDiskGb).toBe(20 + DATA_ENCRYPTION_FILE_SLACK_GIB);

    const larger = designDataEncryption({
      provider: "contabo",
      userScale: "1k-10k",
      services: [{ kind: "postgres", enabled: true }],
      hasKeptStorage: true,
    });
    expect(larger.dataEncryption).toEqual({ backing: "file", sizeGb: 50 });
    expect(larger.extraServerDiskGb).toBe(50 + DATA_ENCRYPTION_FILE_SLACK_GIB);

    // Stateless app with file backing gets minimum 5 GB.
    const min = designDataEncryption({
      provider: "own",
      userScale: "<1k",
      services: [],
    });
    expect(min.dataEncryption).toEqual({ backing: "file", sizeGb: DATA_ENCRYPTION_FILE_MIN_GB });
    expect(min.extraServerDiskGb).toBe(
      DATA_ENCRYPTION_FILE_MIN_GB + DATA_ENCRYPTION_FILE_SLACK_GIB,
    );
  });

  it("picks volume backing with zero root-disk surcharge and prices its cost line when provider declares a volume", () => {
    // Hetzner declares a real block volume in the provider registry (076).
    const realHetzner = designDataEncryption({
      provider: "hetzner",
      userScale: "<1k",
      services: [{ kind: "postgres", enabled: true }],
    });
    expect(realHetzner.dataEncryption).toEqual({ backing: "volume", sizeGb: 20 });
    expect(realHetzner.extraServerDiskGb).toBe(0);

    const res = designDataEncryption({
      provider: "hetzner",
      userScale: "<1k",
      services: [{ kind: "postgres", enabled: true }],
      declaredVolume: { minGb: 10, maxGb: 10240 },
      volumeOffer: STUB_VOLUME_OFFER,
    });
    expect(res.dataEncryption).toEqual({ backing: "volume", sizeGb: 20 });
    expect(res.extraServerDiskGb).toBe(0);

    const priced = dataEncryptionVolumeCost({
      provider: "hetzner",
      dataEncryption: res.dataEncryption,
      offer: STUB_VOLUME_OFFER,
    });
    expect(priced?.cost.monthly).toEqual({ amount: 0.88, currency: "EUR" });
    expect(priced?.cost.breakdown[0]?.item).toBe("Encrypted data volume (20 GB)");

    // Own server always uses file backing even if a volume offer were passed.
    const own = designDataEncryption({
      provider: "own",
      userScale: "<1k",
      services: [{ kind: "postgres", enabled: true }],
      declaredVolume: { minGb: 10, maxGb: 10240 },
      volumeOffer: STUB_VOLUME_OFFER,
    });
    expect(own.dataEncryption.backing).toBe("file");
    expect(
      dataEncryptionVolumeCost({ provider: "own", dataEncryption: own.dataEncryption }),
    ).toBeUndefined();
  });

  it("never shrinks below previous sizeGb and refuses explicit shrinking", () => {
    const kept = designDataEncryption({
      provider: "hetzner",
      userScale: "<1k",
      services: [{ kind: "postgres", enabled: true }],
      previous: { backing: "file", sizeGb: 60 },
    });
    expect(kept.dataEncryption.sizeGb).toBe(60);
    expect(() => requireDataEncryptionNoShrink(60, 40)).toThrow(/cannot shrink/i);
    expect(() => requireDataEncryptionNoShrink(60, 60)).not.toThrow();
  });

  it("refuses every unsupported target, preview, non-GitHub CI, off-app data, and own-server unsafe swap", () => {
    for (const provider of [
      "portainer",
      "localhost",
      "hosting",
      "cloudflare-workers",
      "github-pages",
      "aws",
      "azure",
      "gcp",
    ]) {
      let caught: unknown;
      try {
        requireDataEncryptionSupported({ provider, services: [] });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({
        code: "INVALID_INPUT",
        hint: expect.stringMatching(/--no-encrypt-data/),
      });
    }

    for (const [provider, name] of Object.entries({
      aws: "an AWS managed-cloud target",
      azure: "an Azure managed-cloud target",
      gcp: "a Google Cloud managed-cloud target",
      hosting: "a hosting account",
    })) {
      expect(() => requireDataEncryptionSupported({ provider, services: [] })).toThrow(
        `runs only on a cloud server OpsCrew creates or your own server, not on ${name}.`,
      );
    }

    expect(() =>
      requireDataEncryptionSupported({ provider: "hetzner", isPreview: true, services: [] }),
    ).toThrow(/preview environments/i);

    expect(() =>
      requireDataEncryptionSupported({
        provider: "hetzner",
        cicdProvider: "gitlab-ci",
        services: [],
      }),
    ).toThrow(/GitHub Actions/i);

    // Finding 4: named environments without `secrets: "environment"` (or prefixed secrets) are refused.
    expect(() =>
      requireDataEncryptionSupported({
        provider: "hetzner",
        environment: { name: "staging" },
        services: [],
      }),
    ).toThrow(/GitHub environment/);
    expect(() =>
      requireDataEncryptionSupported({
        provider: "hetzner",
        environment: { name: "staging", secrets: "prefixed" },
        services: [],
      }),
    ).toThrow(/GitHub environment/);
    expect(() =>
      requireDataEncryptionSupported({
        provider: "hetzner",
        environment: { name: "staging", secrets: "environment" },
        services: [],
      }),
    ).not.toThrow();

    expect(() =>
      requireDataEncryptionSupported({
        provider: "hetzner",
        services: [{ name: "db", enabled: true, server: "db-1" }],
      }),
    ).toThrow(/server "db-1"/);

    expect(() =>
      requireDataEncryptionSupported({
        provider: "hetzner",
        services: [{ name: "db", enabled: true, replica: { server: "rep-1" } }],
      }),
    ).toThrow(/replica/i);

    expect(() =>
      requireDataEncryptionSupported({
        provider: "hetzner",
        servers: [{ name: "files", storage: { kind: "s3", hostname: "storage.example.com" } }],
        services: [],
      }),
    ).toThrow(/storage server "files"/);

    expect(() =>
      requireDataEncryptionSupported({
        provider: "own",
        services: [],
        swap: [
          { name: "/swapfile", type: "file", safe: false },
          { name: "/dev/zram0", type: "partition", safe: true },
        ],
      }),
    ).toThrow(/\/swapfile/);

    // Own server with safe swap only OR unencryptedSwap: accepted passes.
    expect(() =>
      requireDataEncryptionSupported({
        provider: "own",
        services: [],
        swap: [{ name: "/dev/zram0", type: "partition", safe: true }],
      }),
    ).not.toThrow();
    expect(() =>
      requireDataEncryptionSupported({
        provider: "own",
        services: [],
        swap: [{ name: "/swapfile", type: "file", safe: false }],
        unencryptedSwap: "accepted",
      }),
    ).not.toThrow();
  });

  it("refuses a database whose data moved to a folder of its own (#536)", () => {
    const input = { provider: "hetzner", services: [] };
    expect(() =>
      requireDataEncryptionSupported({ ...input, postgresDataGenerations: {} }),
    ).not.toThrow();
    expect(() =>
      requireDataEncryptionSupported({
        ...input,
        postgresDataGenerations: { db: "0123456789abcdef" },
      }),
    ).toThrow(/"db".*rebuilt/);
  });

  it("produces design summary lines with the shared locked-after-reboot sentence", () => {
    const lines = dataEncryptionSummaryLines(
      {
        dataEncryption: { backing: "file", sizeGb: 20 },
        observability: { check: { enabled: true, intervalMinutes: 15 } },
      },
      { isPublic: true },
    );
    expect(lines).toEqual([
      "Data encryption: LUKS2 (file, 20 GB on the server's disk).",
      "After a reboot, the data stays locked until the next deploy, the scheduled check (every 15 minutes) or `opscrew unlock` opens it; until then the site answers 503.",
    ]);
    expect(dataEncryptionSummaryLines({})).toEqual([]);
  });

  it("picks a bigger Hetzner server when file-backed encryption raises disk need", async () => {
    const facts: ProjectFacts = {
      name: "shop",
      languages: ["typescript"],
      packageManager: "npm",
      frameworks: [],
      appKind: "fullstack",
      platformExport: { platform: "none", evidence: [] },
      build: {},
      runtimeVersions: {},
      envVars: [],
      services: [{ kind: "postgres", evidence: ["dependency:pg"] }],
      docker: {},
      monorepo: false,
      appDir: ".",
      git: {},
    };
    const requirements: Requirements = {
      schemaVersion: 1,
      answeredAt: "2026-12-13T00:00:00.000Z",
      expectedMonthlyUsers: "<1k",
      budgetMonthly: { amount: 30, currency: "EUR" },
      provider: "hetzner",
      region: "eu-central",
      uptime: "standard",
      dataCriticality: "important",
      dnsProvider: "none",
      keepExternalServices: {},
      encryptData: true,
    };
    const offers: ComputeOffer[] = [
      {
        id: "cx22",
        provider: "hetzner",
        location: "fsn1",
        vcpus: 2,
        memoryGb: 4,
        diskGb: 40,
        cpuType: "shared",
        architecture: "x86",
        monthly: { amount: 4.5, currency: "EUR" },
        pricesIncludeVat: false,
        available: true,
        deprecated: false,
        source: "static",
        asOf: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "cx32",
        provider: "hetzner",
        location: "fsn1",
        vcpus: 4,
        memoryGb: 8,
        diskGb: 80,
        cpuType: "shared",
        architecture: "x86",
        monthly: { amount: 8.5, currency: "EUR" },
        pricesIncludeVat: false,
        available: true,
        deprecated: false,
        source: "static",
        asOf: "2026-12-01T00:00:00.000Z",
      },
    ];
    const catalog: ComputeCatalog = {
      provider: "hetzner",
      listOffers: async (loc) => (loc === "fsn1" ? offers : []),
      extras: async () => ({
        ipv4Monthly: { amount: 0.6, currency: "EUR" },
        source: "static",
        asOf: "2026-12-01T00:00:00.000Z",
        pricesIncludeVat: false,
      }),
    };

    // Without encryption: 20 + 10 = 30 GB disk -> cx22 (40 GB) fits.
    const plain = await buildDesignOptions({ facts, requirements, catalog });
    expect(plain[0]?.target.serverType).toBe("cx22");

    // With file-backed 20 GB encryption (+22 GB disk -> 52 GB needed): cx22 (40 GB) is skipped, cx32 (80 GB) picked.
    const designed = designDataEncryption({
      provider: "hetzner",
      userScale: "<1k",
      services: [{ kind: "postgres", enabled: true }],
      previous: { backing: "file", sizeGb: 20 },
    });
    expect(designed.dataEncryption).toEqual({ backing: "file", sizeGb: 20 });
    expect(designed.extraServerDiskGb).toBe(22);
    const encrypted = await buildDesignOptions({
      facts,
      requirements,
      catalog,
      extraDiskGb: designed.extraServerDiskGb,
      dataEncryption: designed.dataEncryption,
    });
    expect(encrypted[0]?.target.serverType).toBe("cx32");
  });

  it("raises free-disk requirement on an own server when file-backed encryption is enabled", async () => {
    const facts: ProjectFacts = {
      name: "shop",
      languages: ["typescript"],
      packageManager: "npm",
      frameworks: [],
      appKind: "fullstack",
      platformExport: { platform: "none", evidence: [] },
      build: {},
      runtimeVersions: {},
      envVars: [],
      services: [{ kind: "postgres", evidence: ["dependency:pg"] }],
      docker: {},
      monorepo: false,
      appDir: ".",
      git: {},
    };
    const requirements: Requirements = {
      schemaVersion: 1,
      answeredAt: "2026-12-13T00:00:00.000Z",
      expectedMonthlyUsers: "<1k",
      budgetMonthly: { amount: 30, currency: "EUR" },
      provider: "own",
      uptime: "standard",
      dataCriticality: "important",
      dnsProvider: "none",
      keepExternalServices: {},
      encryptData: true,
    };
    const catalog: ComputeCatalog = {
      provider: "own",
      listOffers: async () => [
        {
          id: "own-server",
          provider: "own",
          location: "own",
          vcpus: 2,
          memoryGb: 4,
          diskGb: 35,
          cpuType: "shared",
          architecture: "x86",
          monthly: { amount: 0, currency: "EUR" },
          pricesIncludeVat: false,
          available: true,
          deprecated: false,
          source: "live",
          asOf: "2026-12-01T00:00:00.000Z",
        },
      ],
      extras: async () => ({
        ipv4Monthly: { amount: 0, currency: "EUR" },
        source: "live",
        asOf: "2026-12-01T00:00:00.000Z",
        pricesIncludeVat: false,
      }),
    };

    // Without encryption: 30 GB free disk needed, server has 35 GB -> no disk warning.
    const plain = await buildOwnServerOption({ facts, requirements, catalog, access: "public" });
    expect(plain.warnings.some((w) => /free disk/i.test(w))).toBe(false);

    // With file-backed 20 GB encryption (+22 GB -> 52 GB needed), 35 GB free disk warns.
    const encrypted = await buildOwnServerOption({
      facts,
      requirements,
      catalog,
      access: "public",
      extraDiskGb: 22,
    });
    expect(encrypted.warnings.some((w) => /free disk/i.test(w) && /52 GB/.test(w))).toBe(true);
  });
});
