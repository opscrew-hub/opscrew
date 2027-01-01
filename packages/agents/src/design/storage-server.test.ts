import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CLOUD_PROVIDER_DECLARATIONS, type ProviderExtras } from "@opscrew/contracts";
import { formatMoney } from "@opscrew/core";
import { STORAGE_CADDY_MEMORY_MB, STORAGE_NAMES, VERIFIER_MEMORY_MB } from "@opscrew/iac-templates";
import type { CostEstimate, DeployPlan, StorageServer } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, MemoryCatalog, makeFacts, makeRequirements, offer } from "../testing";
import { designComponents } from "./components";
import { costFor } from "./cost";
import { type DesignedCloudServer, designCloudServer, totalCost } from "./servers";
import { storagePrice } from "./storage";
import {
  designedStorage,
  type ProvisionedStorage,
  provisionedStorage,
  readStorageServers,
  requireStorageKept,
  requireValidVolumeName,
  STORAGE_DNS_PROVIDERS,
  STORAGE_SERVER_MIN_MB,
  storageEdgeLimits,
  storageServerLines,
  storageServersFile,
  storageVolumeCost,
  type VolumeOffer,
  volumeOfferOf,
  withStoragePlacement,
} from "./storage-server";

const AS_OF = "2026-11-11T00:00:00.000Z";
const LIVE_AS_OF = "2026-12-11T08:00:00.000Z";

/** A provider's volume, as a stub provider declares it. */
function stubOffer(init: Partial<VolumeOffer["pricing"]> & Partial<VolumeOffer> = {}): VolumeOffer {
  const { resize = "online", currency = "EUR", ...pricing } = init;
  return {
    resize,
    currency,
    pricing: {
      perGbMonth: 0.044,
      pricesAsOf: AS_OF,
      pricingSource: "https://example.com/pricing",
      billing: "hourly",
      ...pricing,
    },
  };
}

const extras = (more: Partial<ProviderExtras> = {}): ProviderExtras => ({
  pricesIncludeVat: false,
  source: "static",
  asOf: AS_OF,
  ...more,
});

const SFTP: StorageServer = {
  kind: "sftp-links",
  hostname: "storage.shop.example.com",
  volumeGb: 50,
};

/** Storage server `files` at `provider`, its server at `price` a month and its volume priced. */
function storageServer(
  provider: string,
  volumeOffer: VolumeOffer,
  price = 5.49,
  storage: StorageServer = SFTP,
): DesignedCloudServer {
  const server = offer({
    id: "s-2",
    vcpus: 2,
    memoryGb: 2,
    diskGb: 40,
    price,
    location: "loc1",
    provider: provider as "hetzner",
    monthly: { amount: price, currency: volumeOffer.currency },
  });
  return {
    server: {
      name: "files",
      target: {
        provider: provider as "hetzner",
        mode: "vps-compose",
        location: "loc1",
        serverType: "s-2",
        backups: false,
      },
      storage,
    },
    services: [],
    vcpus: 2,
    memoryGb: 2,
    diskGb: 40,
    cost: costFor(server, extras(), { backups: false }),
    volume: storageVolumeCost({
      name: "files",
      provider,
      volumeGb: storage.volumeGb ?? 0,
      extras: extras(),
      offer: volumeOffer,
    }),
    warnings: [],
  };
}

/** The app server's cost: one line at `amount` in `currency`. */
function appCost(amount: number, currency: "EUR" | "USD"): CostEstimate {
  return {
    monthly: { amount, currency },
    breakdown: [{ item: "Server cx23 (fsn1)", monthly: { amount, currency } }],
    pricesIncludeVat: false,
    source: "static",
    asOf: AS_OF,
  };
}

describe("the storage server's size", () => {
  it("holds Caddy and, for links, the verifier, beside Garage's own limit", () => {
    expect(storageEdgeLimits(SFTP)).toEqual([
      { name: "the storage edge's Caddy", memoryMb: STORAGE_CADDY_MEMORY_MB },
      { name: "the link verifier", memoryMb: VERIFIER_MEMORY_MB },
    ]);
    expect(storageEdgeLimits({ kind: "s3" })).toEqual([
      { name: "the storage edge's Caddy", memoryMb: STORAGE_CADDY_MEMORY_MB },
    ]);
    expect(storageEdgeLimits(undefined)).toEqual([]);
  });

  /** 1, 2 and 4 GB types in fsn1, and a cheaper 2 GB one in nbg1. */
  const catalog = () =>
    new MemoryCatalog([
      offer({ id: "s-1", vcpus: 1, memoryGb: 1, diskGb: 20, price: 2, location: "fsn1" }),
      offer({ id: "s-2", vcpus: 1, memoryGb: 2, diskGb: 40, price: 4, location: "fsn1" }),
      offer({ id: "s-4", vcpus: 2, memoryGb: 4, diskGb: 80, price: 7, location: "fsn1" }),
      offer({ id: "s-2", vcpus: 1, memoryGb: 2, diskGb: 40, price: 3, location: "nbg1" }),
    ]);
  const app = {
    provider: "hetzner",
    mode: "vps-compose",
    location: "fsn1",
    serverType: "s-4",
    image: "ubuntu-24.04",
    backups: false,
    edge: "caddy",
  } as const;
  const design = (serverType?: string) =>
    designCloudServer({
      name: "files",
      target: serverType === undefined ? undefined : { serverType },
      services: [],
      addons: storageEdgeLimits(SFTP),
      app,
      region: "eu-central",
      backups: false,
      catalogFor: async () => catalog(),
      minMemoryMb: STORAGE_SERVER_MIN_MB,
    });

  it("is the smallest type with at least 2 GB at the app's server's location", async () => {
    const designed = await design();
    expect(designed.server.target).toMatchObject({ location: "fsn1", serverType: "s-2" });
    // Without the floor, the 1 GB type holds Caddy, the verifier and the system's share.
    const free = await designCloudServer({
      name: "files",
      target: undefined,
      services: [],
      addons: storageEdgeLimits(SFTP),
      app,
      region: "eu-central",
      backups: false,
      catalogFor: async () => catalog(),
    });
    expect(free.server.target.serverType).toBe("s-1");
  });

  it("keeps a type the user names", async () => {
    expect((await design("s-1")).server.target.serverType).toBe("s-1");
    expect((await design("s-4")).server.target.serverType).toBe("s-4");
  });

  it("never picks a Basic Cube size for a storage server needing an attached block volume", async () => {
    const cubeCatalog = {
      provider: "ionos" as const,
      listOffers: async () => [
        {
          ...offer({
            id: "cube-xs",
            vcpus: 1,
            memoryGb: 2,
            diskGb: 50,
            price: 4.9,
            location: "de/fra/1",
            provider: "ionos",
          }),
          note: "A Basic Cube can't be resized (a bigger size means a new server, with the data moved), and its disk can't be snapshotted.",
          blockVolumes: false as const,
        },
        offer({
          id: "vcpu-2-2",
          vcpus: 2,
          memoryGb: 2,
          diskGb: 40,
          price: 12.5,
          location: "de/fra/1",
          provider: "ionos",
        }),
      ],
      extras: async () => extras(),
    };
    const picked = await designCloudServer({
      name: "files",
      target: undefined,
      services: [],
      addons: storageEdgeLimits(SFTP),
      app: { ...app, provider: "ionos", location: "de/fra/1", serverType: "vcpu-2-2" },
      region: "eu-central",
      backups: false,
      catalogFor: async () => cubeCatalog,
      minMemoryMb: STORAGE_SERVER_MIN_MB,
      volumeGb: 50,
    });
    expect(picked.server.target.serverType).toBe("vcpu-2-2");

    // Explicit Basic Cube serverType on a storage server is refused before writing plan.yaml (B1, N1).
    await expect(
      designCloudServer({
        name: "files",
        target: { serverType: "cube-xs" },
        services: [],
        addons: storageEdgeLimits(SFTP),
        app: { ...app, provider: "ionos", location: "de/fra/1", serverType: "vcpu-2-2" },
        region: "eu-central",
        backups: false,
        catalogFor: async () => cubeCatalog,
        minMemoryMb: STORAGE_SERVER_MIN_MB,
        volumeGb: 50,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(/Server files.*cube-xs.*attached block volume/),
      hint: expect.stringContaining("such as vcpu-2-2"),
    });

    // A deployed Basic Cube kept by design is also refused, with the replacement hint (B1, L1).
    await expect(
      designCloudServer({
        name: "files",
        target: undefined,
        services: [],
        addons: storageEdgeLimits(SFTP),
        app: { ...app, provider: "ionos", location: "de/fra/1", serverType: "vcpu-2-2" },
        region: "eu-central",
        backups: false,
        catalogFor: async () => cubeCatalog,
        deployed: { location: "de/fra/1", serverType: "cube-xs" },
        minMemoryMb: STORAGE_SERVER_MIN_MB,
        volumeGb: 50,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(/Server files.*cube-xs.*attached block volume/),
      hint: expect.stringMatching(/must be replaced.*such as vcpu-2-2/s),
    });
  });
});

describe("the storage server's Garage", () => {
  const dns = { provider: "cloudflare", domain: "shop.example.com" } as const;
  const s3: StorageServer = { ...SFTP, kind: "s3" };

  it("is one Garage, beside services of other kinds", () => {
    const placed = [
      { name: "garage", kind: "garage" },
      { name: "cache", kind: "valkey" },
    ] as const;
    expect(designedStorage("files", s3, dns, placed, { app: "shop", provider: "hetzner" })).toEqual(
      s3,
    );
  });

  it("refuses a second Garage on the storage server, naming both, before plan.yaml changes", () => {
    const placed = [
      { name: "garage", kind: "garage" },
      { name: "media", kind: "garage" },
    ] as const;
    expect(() =>
      designedStorage("files", s3, dns, placed, { app: "shop", provider: "hetzner" }),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message:
          "Server files is the app's storage server, which runs one Garage, and plan.yaml places 2 there: garage and media. plan.yaml was not changed.",
        hint: "Keep one Garage on a storage server: place the others on another server (services[].server) or remove them in opscrew/plan.yaml, then run `opscrew design` again.",
      }),
    );
  });
});

describe("the storage server's hostname", () => {
  it("is storage.<dns.domain> unless the plan names one, and is otherwise kept as written", () => {
    const dns = { provider: "cloudflare", domain: "shop.example.com" } as const;
    const { hostname: _hostname, ...written } = SFTP;
    const ctx = { app: "shop", provider: "hetzner" };
    expect(designedStorage("files", written, dns, [], ctx)).toEqual(SFTP);
    const named = { ...SFTP, hostname: "files.shop.example.com" };
    expect(designedStorage("files", named, dns, [], ctx)).toEqual(named);
    expect(
      designedStorage("files", named, { provider: "none", domain: "shop.example.com" }, [], ctx),
    ).toEqual(named);
  });

  it("is refused without a domain", () => {
    expect(() =>
      designedStorage("files", SFTP, { provider: "none" }, [], {
        app: "shop",
        provider: "hetzner",
      }),
    ).toThrow(
      /Server files is the app's storage server, which visitors reach at a name in the app's domain, and the plan has no domain/,
    );
  });

  it("is refused with a DNS provider whose records can't take a second name, naming those that can", () => {
    expect(STORAGE_DNS_PROVIDERS).toEqual(["cloudflare", "none"]);
    for (const provider of ["bunny", "gcore", "dnssrv"] as const) {
      expect(() =>
        designedStorage("files", SFTP, { provider, domain: "shop.example.com" }, [], {
          app: "shop",
          provider: "hetzner",
        }),
      ).toThrow(
        expect.objectContaining({
          code: "INVALID_INPUT",
          message: `Server files is the app's storage server, whose name needs DNS records of its own, and OpsCrew can't add a second name at ${provider} (dns.provider) yet. plan.yaml was not changed.`,
          hint: 'Use dns.provider "cloudflare" or "none" (with "none" you add its records yourself), or remove storage from server files in opscrew/plan.yaml, then run `opscrew design` again.',
        }),
      );
    }
  });

  it("refuses a cloud volume name over 32 characters, not starting with a letter, or containing -- or __", () => {
    const dns = { provider: "cloudflare", domain: "shop.example.com" } as const;
    // 32 chars exact is allowed: "inventory-service-storage-volume" is 32 characters.
    expect(() =>
      designedStorage("storage", SFTP, dns, [], { app: "inventory-service", provider: "linode" }),
    ).not.toThrow();
    // 35 chars: "inventory-service-eu-storage-volume"
    expect(() =>
      designedStorage("storage", SFTP, dns, [], {
        app: "inventory-service-eu",
        provider: "linode",
      }),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message: expect.stringMatching(
          /Server storage.*inventory-service-eu-storage-volume.*35 characters.*at most 32/,
        ),
        hint: expect.stringContaining(
          "Pick a shorter server name for storage in opscrew/plan.yaml",
        ),
      }),
    );
    // Starting with a digit: app.name is the cause, so the hint says to change app.name.
    expect(() => requireValidVolumeName("3dprint", "files")).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message: expect.stringMatching(
          /Server files.*"3dprint-files-volume" must start with a letter/,
        ),
        hint: expect.stringContaining("Change app.name in opscrew/plan.yaml"),
      }),
    );
    // Double hyphen in app.name: hint says to change app.name.
    expect(() => requireValidVolumeName("my--shop", "files")).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message: expect.stringMatching(/cannot contain "--" or "__"/),
        hint: expect.stringContaining("Change app.name in opscrew/plan.yaml"),
      }),
    );
    // Trailing hyphen in app.name creates "--" with the separator: hint says to change app.name (N1).
    expect(() => requireValidVolumeName("shop-", "files")).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message: expect.stringMatching(/cannot contain "--" or "__"/),
        hint: expect.stringContaining("Change app.name in opscrew/plan.yaml"),
      }),
    );
    // Double hyphen in server name alone: hint says to pick another server name.
    expect(() => requireValidVolumeName("shop", "my--files")).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message: expect.stringMatching(/cannot contain "--" or "__"/),
        hint: expect.stringContaining("Pick a server name for my--files in opscrew/plan.yaml"),
      }),
    );
    // Own servers have no cloud volume, so they are exempt.
    expect(() =>
      designedStorage("storage", SFTP, dns, [], { app: "inventory-service-eu", provider: "own" }),
    ).not.toThrow();
  });
});

describe("what a provisioned storage server can't do", () => {
  const next = (storage: Partial<StorageServer> = {}, target: Record<string, unknown> = {}) => ({
    storage: { ...SFTP, ...storage },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "fsn1",
      serverType: "cx23",
      backups: false,
      ...target,
    } as DesignedCloudServer["server"]["target"],
  });
  const provisioned: ProvisionedStorage = {
    kind: "sftp-links",
    provider: "hetzner",
    location: "fsn1",
    volumeGb: 50,
  };

  it("keeps everything as provisioned, and grows the volume", () => {
    expect(() => requireStorageKept("files", provisioned, next())).not.toThrow();
    expect(() => requireStorageKept("files", provisioned, next({ volumeGb: 80 }))).not.toThrow();
    expect(() => requireStorageKept("files", {}, next({ kind: "s3" }))).not.toThrow();
  });

  it("refuses a smaller volume", () => {
    expect(() => requireStorageKept("files", provisioned, next({ volumeGb: 30 }))).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message:
          "Server files's volume is 50 GB, and opscrew/plan.yaml makes it 30 GB (servers[].storage.volumeGb), but providers only grow a volume. plan.yaml was not changed.",
        hint: "Set servers[].storage.volumeGb to 50 or more for server files, then run `opscrew design` again.",
      }),
    );
  });

  const instead = (what: string) =>
    `To ${what}, copy the files off it first, remove server files from opscrew/plan.yaml and run \`opscrew provision\` (it deletes the server and its volume), then add the new storage server.`;

  it("refuses another kind", () => {
    expect(() => requireStorageKept("files", provisioned, next({ kind: "s3" }))).toThrow(
      expect.objectContaining({
        message:
          'Server files keeps the app\'s files as "sftp-links", and opscrew/plan.yaml makes it "s3" (servers[].storage.kind), but a storage server can\'t change its kind with the files on it. plan.yaml was not changed.',
        hint: `Set servers[].storage.kind back to "sftp-links" for server files, then run \`opscrew design\` again. ${instead('use "s3"')}`,
      }),
    );
  });

  it("refuses another provider", () => {
    const moved = next({}, { provider: "digitalocean", location: "fra1" });
    expect(() => requireStorageKept("files", provisioned, moved)).toThrow(
      expect.objectContaining({
        message:
          "Server files keeps the app's files on Hetzner Cloud, and opscrew/plan.yaml moves it to DigitalOcean (servers[].target.provider), but its files can't follow it there. plan.yaml was not changed.",
        hint: `Set servers[].target.provider back to hetzner for server files, then run \`opscrew design\` again. ${instead("move it")}`,
      }),
    );
    const own = {
      storage: { ...SFTP, volumeGb: undefined, dir: "/mnt/files" },
      target: { provider: "own", mode: "vps-compose", arch: "amd64" } as const,
    };
    expect(() => requireStorageKept("files", provisioned, own)).toThrow(
      /on Hetzner Cloud, and opscrew\/plan.yaml moves it to your own server/,
    );
  });

  it("refuses another location", () => {
    expect(() => requireStorageKept("files", provisioned, next({}, { location: "nbg1" }))).toThrow(
      expect.objectContaining({
        message:
          "Server files keeps the app's files on a volume in fsn1, and opscrew/plan.yaml moves it to nbg1 (servers[].target.location), but a volume can't move to another location. plan.yaml was not changed.",
        hint: `Set servers[].target.location back to fsn1 for server files, then run \`opscrew design\` again. ${instead("move it")}`,
      }),
    );
  });

  it("reads kind, provider, location and volumeGb from the record rather than terraform.tfvars.json", async () => {
    const deps = await createTestPhaseDeps();
    expect(await readStorageServers(deps.paths)).toBeUndefined();
    expect(await provisionedStorage(deps.paths, "files")).toEqual({});
    await mkdir(deps.paths.stateDir, { recursive: true });
    await writeFile(
      storageServersFile(deps.paths),
      JSON.stringify({
        version: 1,
        servers: { files: { kind: "s3", provider: "hetzner", location: "fsn1", volumeGb: 50 } },
      }),
    );
    // A declined or --plan-only run that wrote a smaller volumeGb or different location into
    // terraform.tfvars.json must not override the applied record in .opscrew/storage-servers.json.
    const infra = join(deps.paths.root, "infra");
    await mkdir(infra, { recursive: true });
    await writeFile(
      join(infra, "terraform.tfvars.json"),
      JSON.stringify({ files_location: "nbg1", files_volume_gb: 20 }),
    );
    expect(await provisionedStorage(deps.paths, "files")).toEqual({
      kind: "s3",
      provider: "hetzner",
      location: "fsn1",
      volumeGb: 50,
    });
    expect(await provisionedStorage(deps.paths, "other")).toEqual({});
  });

  it("stops on a damaged record rather than guess", async () => {
    const deps = await createTestPhaseDeps();
    await mkdir(deps.paths.stateDir, { recursive: true });
    for (const text of ["{", JSON.stringify({ version: 1, servers: { files: { kind: "ftp" } } })]) {
      await writeFile(storageServersFile(deps.paths), text);
      await expect(readStorageServers(deps.paths)).rejects.toMatchObject({
        code: "ARTIFACT_INVALID",
        message:
          "OpsCrew's record of the storage servers it provisioned (.opscrew/storage-servers.json) is damaged, so it can't tell what the storage server holds. plan.yaml was not changed.",
      });
    }
  });
});

describe("the storage server's cost (SC-7609)", () => {
  // Every provider that declares a volume; stub ones while none does.
  const declared = CLOUD_PROVIDER_DECLARATIONS.filter((declaration) => declaration.volume);
  const cases: { id: string; offer: VolumeOffer }[] =
    declared.length > 0
      ? declared.map(({ id }) => ({ id, offer: volumeOfferOf(id) as VolumeOffer }))
      : [
          { id: "stub-hourly", offer: stubOffer() },
          {
            id: "stub-monthly",
            offer: stubOffer({ perGbMonth: 0.1, billing: "monthly", currency: "USD" }),
          },
        ];

  it.each(cases)(
    "$id: the total is the server's price plus volumeGb × perGbMonth",
    ({ id, offer: volume }) => {
      const server = storageServer(id, volume, 6.5);
      const app = appCost(5, volume.currency);
      const total = totalCost(app, [server]);
      const expected = 5 + 6.5 + Math.round(50 * volume.pricing.perGbMonth * 100) / 100;
      expect(total.monthly).toEqual({
        amount: Math.round(expected * 100) / 100,
        currency: volume.currency,
      });
      expect(total.breakdown.at(-1)).toMatchObject({
        item: "Server files (storage volume, 50 GB)",
        provider: id,
        ...(volume.pricing.billing === "monthly" ? { billing: "monthly" } : {}),
      });
      expect(total.asOf).toBe(AS_OF);
    },
  );

  it("takes the live price over the published one", () => {
    const live = storageVolumeCost({
      name: "files",
      provider: "stub",
      volumeGb: 50,
      extras: extras({
        volumePerGbMonth: { amount: 0.05, currency: "EUR" },
        source: "live",
        asOf: LIVE_AS_OF,
      }),
      offer: stubOffer(),
    });
    expect(live.perGbMonth).toEqual({ amount: 0.05, currency: "EUR" });
    expect(live.cost).toMatchObject({
      monthly: { amount: 2.5, currency: "EUR" },
      source: "live",
      asOf: LIVE_AS_OF,
    });
    const published = storageVolumeCost({
      name: "files",
      provider: "stub",
      volumeGb: 50,
      extras: extras(),
      offer: stubOffer(),
    });
    expect(published.cost).toMatchObject({
      monthly: { amount: 2.2, currency: "EUR" },
      source: "static",
      asOf: AS_OF,
    });
  });

  it("says the volume's line, how it is billed and that it is billed while detached", () => {
    const hourly = storageServer("stub", stubOffer());
    expect(storageServerLines({}, hourly, () => stubOffer())).toEqual([
      "Server files: storage volume, 50 GB, €2.20/month (€0.044 per GB, estimate as of 2026-11-11), billed by the hour, and billed while detached.",
    ]);
    const monthlyOffer = stubOffer({ billing: "monthly", perGbMonth: 0.1, currency: "USD" });
    const monthly = storageServer("stub", monthlyOffer);
    expect(storageServerLines({}, monthly, () => monthlyOffer)[0]).toBe(
      "Server files: storage volume, 50 GB, $5.00/month ($0.1 per GB, estimate as of 2026-11-11), billed by the month, and billed while detached.",
    );
  });

  it("says nothing of another server, a server the user owns or a provider without volumes", () => {
    const server = storageServer("stub", stubOffer());
    expect(storageServerLines({}, { ...server, volume: undefined }, () => stubOffer())).toEqual([]);
    expect(storageServerLines({}, server, () => undefined)).toEqual([]);
    expect(
      storageServerLines(
        { dns: { provider: "none" } },
        { ...server, volume: undefined },
        () => undefined,
        { ipv4: "203.0.113.40", ipv6: "2001:db8::40" },
      ),
    ).toEqual([
      "DNS for storage.shop.example.com (dns.provider: none): add A storage.shop.example.com -> 203.0.113.40 and AAAA storage.shop.example.com -> 2001:db8::40 at your DNS provider (server files).",
    ]);
  });
});

describe("what design says of the volume", () => {
  const server = storageServer("stub", stubOffer());
  const lines = (snapshots: DeployPlan["snapshots"], offer = stubOffer()) =>
    storageServerLines({ snapshots }, server, () => offer).slice(1);

  it("says how much of it the files can use beside the scheduled snapshots", () => {
    expect(lines({ schedule: { every: "weekly", keep: 4 } })).toEqual([
      "Each scheduled snapshot keeps a full copy of the files on server files's volume: with the last 4 kept, the files can use about 10 GB of its 50 GB.",
    ]);
    expect(lines({ schedule: {} })[0]).toContain(
      "with the last 4 kept, the files can use about 10 GB",
    );
    expect(lines({ schedule: { keep: 1 } })[0]).toContain("about 25 GB of its 50 GB");
    expect(lines(undefined)).toEqual([]);
  });

  it("counts the copies each release keeps on it too (#778)", () => {
    const released = (snapshots: DeployPlan["snapshots"]) =>
      storageServerLines({ snapshots }, server, () => stubOffer(), undefined, 3).slice(1);
    expect(released(undefined)).toEqual([
      "Each release keeps a full copy of the files on server files's volume: with the last 3 kept, the files can use about 12 GB of its 50 GB.",
    ]);
    expect(released({ schedule: {} })).toEqual([
      "Each release and each scheduled snapshot keep a full copy of the files on server files's volume: with the last 3 and 4 kept, the files can use about 6 GB of its 50 GB.",
    ]);
  });

  it("sizes and prices the off-site copies where OpsCrew prices their bucket", () => {
    const offsite = { provider: "hetzner", bucket: "shop-prod-backups", region: "fsn1" } as const;
    // Weekly, each copy kept 90 days: about 13 copies of 50 GB.
    const price = storagePrice("hetzner", { storageGb: 650, egressGbPerMonth: 0 });
    expect(lines({ schedule: { every: "weekly", keep: 4 }, offsite })[1]).toBe(
      `Off-site copies of server files's files: up to 650 GB (50 GB for each of about 13 copies, each kept 90 days), about ${formatMoney(price)}/month at ${STORAGE_NAMES.hetzner}.`,
    );
    // Daily for 30 days.
    expect(lines({ schedule: { every: "daily" }, offsite: { ...offsite, days: 30 } })[1]).toContain(
      "up to 1500 GB (50 GB for each of about 30 copies, each kept 30 days)",
    );
    // Without a schedule, by hand: each copy.
    const r2 = storagePrice("r2", { storageGb: 50, egressGbPerMonth: 0 });
    expect(lines({ offsite: { provider: "r2", bucket: "shop-prod-backups" } })).toEqual([
      `Off-site copies of server files's files: up to 50 GB for each snapshot, each kept 90 days, about ${formatMoney(r2)}/month at ${STORAGE_NAMES.r2} for each.`,
    ]);
  });

  it("gives the size alone where the user's own bucket or machine keeps the copies", () => {
    const s3 = {
      provider: "s3",
      endpoint: "https://s3.example.com",
      bucket: "my-backups",
    } as const;
    expect(lines({ schedule: { every: "12h", keep: 2 }, offsite: { ...s3, days: 7 } })[1]).toBe(
      "Off-site copies of server files's files: up to 700 GB (50 GB for each of about 14 copies, each kept 7 days), which your own bucket's provider bills.",
    );
    const sftp = {
      provider: "sftp",
      host: "backup.example.com",
      user: "shop-backups",
      path: "/backups",
      hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
    } as const;
    expect(lines({ offsite: sftp })).toEqual([
      "Off-site copies of server files's files: up to 50 GB for each snapshot, each kept 90 days, on your own machine, which OpsCrew prices nothing for.",
    ]);
  });

  it("says a grow stops the server where the provider doesn't grow a volume online", () => {
    expect(lines(undefined, stubOffer({ resize: "stopped" }))).toEqual([
      "Growing server files's volume (a larger servers[].storage.volumeGb) stops the server for the resize: the provider grows a volume only while its server is off.",
    ]);
    expect(lines(undefined, stubOffer({ resize: "unknown" }))).toEqual([
      "Growing server files's volume (a larger servers[].storage.volumeGb) stops the server for the resize: the provider doesn't say it can grow a volume while its server runs.",
    ]);
    expect(lines(undefined, stubOffer({ resize: "online" }))).toEqual([]);
  });
});

describe("the s3 kind", () => {
  it("places Garage on the storage server unless plan.yaml places it", () => {
    const servers = [{ name: "files", storage: { kind: "s3" as const, volumeGb: 50 } }];
    expect(withStoragePlacement({ servers, placed: { db: "db" } }).placed).toEqual({
      db: "db",
      garage: "files",
    });
    const placed = { servers, placed: { garage: "other" } };
    expect(withStoragePlacement(placed)).toBe(placed);
    const links = {
      servers: [{ name: "files", storage: { kind: "sftp-links" as const } }],
      placed: {},
    };
    expect(withStoragePlacement(links)).toBe(links);
  });

  it("holds the app's bucket in the storage server's Garage, whatever the interview answered", () => {
    const facts = makeFacts({
      objectStorage: {
        client: "@aws-sdk/client-s3",
        presignedUploads: true,
        variables: ["S3_ENDPOINT"],
      },
    });
    const requirements = makeRequirements({ keepExternalServices: { s3: true } });
    const designed = designComponents({ facts, requirements, storageServer: "files" });
    expect(designed.components.storage?.objectStorage).toMatchObject({
      provider: "garage",
      bucket: "demo-app-uploads",
      region: "garage",
      cors: true,
    });
    expect(designed.components.services).toEqual([
      expect.objectContaining({
        name: "garage",
        kind: "garage",
        variable: "S3_ENDPOINT",
        reason:
          "The app's bucket is Garage on the storage server files (servers[].storage.kind \"s3\"), which keeps the files on that server's volume.",
      }),
    ]);
    // Without an S3 client found, the bucket is still Garage's.
    const plain = designComponents({ facts: makeFacts(), requirements, storageServer: "files" });
    expect(plain.components.storage?.objectStorage?.provider).toBe("garage");
    expect(plain.components.services.map((service) => service.kind)).toEqual(["garage"]);
    // Without a storage server, the interview's answer stands.
    expect(designComponents({ facts, requirements }).components.storage).toBeUndefined();
  });
});
