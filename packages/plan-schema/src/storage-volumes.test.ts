import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  checkAutoscalePolicyForPlan,
  DeclaredAppSchema,
  DeployPlanSchema,
  hasLocalStorage,
  MAX_STORAGE_VOLUMES,
  parseArtifact,
  StorageVolumeNameSchema,
  StorageVolumeSchema,
  StorageVolumesSchema,
  snapshotsOn,
  storageDirsOverlap,
  storageVolumeKey,
  storageVolumesOf,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = (name: string) => readFile(new URL(name, FIXTURES), "utf8");
const validPlan = async () => parseArtifact("plan", await fixture("plan.yaml"), "fixture");

function pathsOf(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => i.path.join(".")) ?? [];
}

function messagesOf(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => i.message) ?? [];
}

describe("StorageVolumeNameSchema, StorageVolumeSchema, StorageVolumesSchema (069, FR-6901)", () => {
  it("accepts valid lower-case slugs and rejects reserved or malformed names", () => {
    for (const ok of ["a", "vmail", "rspamd", "app-data-1", "a".repeat(31)]) {
      expect(StorageVolumeNameSchema.safeParse(ok).success, ok).toBe(true);
    }
    for (const reserved of ["sqlite", "files"]) {
      const res = StorageVolumeNameSchema.safeParse(reserved);
      expect(res.success, reserved).toBe(false);
      expect(messagesOf(res)[0]).toContain("reserved");
    }
    for (const bad of ["", "1vol", "Vmail", "my_vol", "a".repeat(32), "bad name", "-lead"]) {
      expect(StorageVolumeNameSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it("accepts relative and absolute dirs with optional trimmed purpose and refuses . or invalid purpose", () => {
    expect(StorageVolumeSchema.parse({ name: "vmail", dir: "/var/vmail" })).toEqual({
      name: "vmail",
      dir: "/var/vmail",
    });
    expect(
      StorageVolumeSchema.parse({
        name: "uploads",
        dir: "data/uploads",
        purpose: "  User uploaded media  ",
      }),
    ).toEqual({
      name: "uploads",
      dir: "data/uploads",
      purpose: "User uploaded media",
    });

    for (const dir of [".", "./", "/"]) {
      expect(pathsOf(StorageVolumeSchema.safeParse({ name: "root", dir })), dir).toEqual(["dir"]);
    }
    expect(pathsOf(StorageVolumeSchema.safeParse({ name: "uploads", dir: "../outside" }))).toEqual([
      "dir",
    ]);
    expect(
      pathsOf(StorageVolumeSchema.safeParse({ name: "uploads", dir: "data", purpose: "   " })),
    ).toEqual(["purpose"]);
    expect(
      pathsOf(
        StorageVolumeSchema.safeParse({
          name: "uploads",
          dir: "data",
          purpose: "a".repeat(161),
        }),
      ),
    ).toEqual(["purpose"]);
    expect(
      pathsOf(
        StorageVolumeSchema.safeParse({
          name: "uploads",
          dir: "data",
          purpose: "line1\nline2",
        }),
      ),
    ).toEqual(["purpose"]);
  });

  it("enforces cardinality 1..16, unique names, unique normalized dirs, and no nested/overlapping paths", () => {
    expect(StorageVolumesSchema.safeParse([]).success).toBe(false);
    const maxOk = Array.from({ length: MAX_STORAGE_VOLUMES }, (_, i) => ({
      name: `vol-${i}`,
      dir: `data/vol-${i}`,
    }));
    expect(StorageVolumesSchema.safeParse(maxOk).success).toBe(true);
    const tooMany = [...maxOk, { name: "vol-extra", dir: "data/vol-extra" }];
    expect(StorageVolumesSchema.safeParse(tooMany).success).toBe(false);

    // Duplicate name
    const dupName = StorageVolumesSchema.safeParse([
      { name: "media", dir: "media" },
      { name: "media", dir: "exports" },
    ]);
    expect(pathsOf(dupName)).toEqual(["1.name"]);

    // Duplicate normalized dir (relative and absolute)
    expect(
      pathsOf(
        StorageVolumesSchema.safeParse([
          { name: "a", dir: "uploads/" },
          { name: "b", dir: "./uploads" },
        ]),
      ),
    ).toEqual(["1.dir"]);
    expect(
      pathsOf(
        StorageVolumesSchema.safeParse([
          { name: "a", dir: "/var/vmail/" },
          { name: "b", dir: "/var/vmail" },
        ]),
      ),
    ).toEqual(["1.dir"]);

    // Nested / overlapping dirs in both orders
    for (const [first, second] of [
      ["/data", "/data/sub"],
      ["/data/sub", "/data"],
      ["uploads", "uploads/tmp"],
      ["uploads/tmp", "uploads"],
    ] as const) {
      const res = StorageVolumesSchema.safeParse([
        { name: "first", dir: first },
        { name: "second", dir: second },
      ]);
      expect(pathsOf(res), `${first} vs ${second}`).toEqual(["1.dir"]);
      expect(messagesOf(res)[0]).toContain("overlaps");
    }

    // Sibling prefix dirs are NOT overlapping
    expect(
      StorageVolumesSchema.safeParse([
        { name: "data", dir: "/data" },
        { name: "data-v2", dir: "/data-v2" },
        { name: "uploads", dir: "uploads" },
        { name: "uploads-archive", dir: "uploads-archive" },
      ]).success,
    ).toBe(true);
  });

  it("exports helpers storageVolumesOf, hasLocalStorage, storageVolumeKey, and storageDirsOverlap", () => {
    expect(storageVolumeKey("vmail")).toBe("vol_vmail");
    expect(storageVolumeKey("app-media-2")).toBe("vol_app_media_2");

    expect(storageVolumesOf({})).toEqual([]);
    expect(hasLocalStorage({})).toBe(false);
    expect(hasLocalStorage({ storage: { sqlite: { dir: "db" } } })).toBe(true);
    expect(hasLocalStorage({ storage: { files: { dir: "uploads" } } })).toBe(true);
    expect(hasLocalStorage({ storage: { volumes: [{ name: "vmail", dir: "vmail" }] } })).toBe(true);
    expect(storageVolumesOf({ storage: { volumes: [{ name: "vmail", dir: "vmail" }] } })).toEqual([
      { name: "vmail", dir: "vmail" },
    ]);

    expect(storageDirsOverlap("/data", "/data/sub")).toBe(true);
    expect(storageDirsOverlap("uploads", "./uploads/tmp")).toBe(true);
    expect(storageDirsOverlap("/data", "/data-2")).toBe(false);
    expect(storageDirsOverlap("data", "/app/data")).toBe(false);
    expect(storageDirsOverlap("data", "/app/data/sub", "/app")).toBe(true);
  });
});

describe("DeclaredAppSchema storage.volumes (069, FR-6901)", () => {
  it("accepts valid storage.volumes and rejects overlaps with sqlite and files", () => {
    const parsed = DeclaredAppSchema.parse({
      schemaVersion: 1,
      storage: {
        files: { dir: "uploads" },
        volumes: [
          { name: "vmail", dir: "/var/vmail", purpose: "Mailboxes" },
          { name: "rspamd", dir: "/var/lib/rspamd" },
        ],
      },
    });
    expect(parsed.storage?.volumes).toEqual([
      { name: "vmail", dir: "/var/vmail", purpose: "Mailboxes" },
      { name: "rspamd", dir: "/var/lib/rspamd" },
    ]);

    expect(
      pathsOf(
        DeclaredAppSchema.safeParse({
          schemaVersion: 1,
          storage: {
            sqlite: { dir: "data" },
            volumes: [{ name: "cache", dir: "data/cache" }],
          },
        }),
      ),
    ).toEqual(["storage.volumes.0.dir"]);

    expect(
      pathsOf(
        DeclaredAppSchema.safeParse({
          schemaVersion: 1,
          storage: {
            files: { dir: "uploads" },
            volumes: [{ name: "thumbs", dir: "uploads/thumbs" }],
          },
        }),
      ),
    ).toEqual(["storage.volumes.0.dir"]);
  });
});

describe("DeployPlanSchema storage.volumes rules (069, FR-6902–FR-6904)", () => {
  const ownBuild = {
    builder: "own-dockerfile" as const,
    chosen: "auto" as const,
    reason: "Dockerfile found",
    runtime: { language: "python" as const, version: "3.12" },
    probe: "python" as const,
    workdir: "/var/www/app",
  };

  it("accepts relative volumes with rolling deploy and counts them in snapshotsOn", async () => {
    const plan = await validPlan();
    const parsed = DeployPlanSchema.parse({
      ...plan,
      services: [],
      deploy: { strategy: "rolling", snapshots: true },
      storage: {
        volumes: [
          { name: "media", dir: "media", purpose: "User media" },
          { name: "exports", dir: "exports" },
        ],
      },
    });
    expect(storageVolumesOf(parsed)).toHaveLength(2);
    expect(parsed.deploy.strategy).toBe("rolling");
    expect(snapshotsOn(parsed)).toBe(true);
  });

  it("allows absolute volume dirs only with own-dockerfile and refuses workdir / ancestors / overlaps", async () => {
    const plan = await validPlan();
    const ownPlan = {
      ...plan,
      app: { ...plan.app, build: ownBuild },
      deploy: { ...plan.deploy, strategy: "recreate" as const },
      storage: {
        sqlite: { dir: "/var/lib/app/sqlite" },
        files: { dir: "/var/lib/app/assets" },
        volumes: [
          { name: "vmail", dir: "/var/vmail", purpose: "Mailboxes" },
          { name: "rspamd", dir: "/var/lib/rspamd" },
        ],
      },
    };
    expect(DeployPlanSchema.parse(ownPlan).storage).toEqual(ownPlan.storage);

    // Refused on non-own-dockerfile builders
    for (const builder of ["generated-dockerfile", "railpack", "buildpacks"] as const) {
      const res = DeployPlanSchema.safeParse({
        ...ownPlan,
        app: { ...ownPlan.app, build: { ...ownBuild, builder } },
        storage: { volumes: [{ name: "vmail", dir: "/var/vmail" }] },
      });
      expect(pathsOf(res), builder).toEqual(["storage.volumes.0.dir"]);
    }

    // Refuses workdir itself and ancestors of workdir
    expect(
      pathsOf(
        DeployPlanSchema.safeParse({
          ...ownPlan,
          storage: { volumes: [{ name: "appdir", dir: "/var/www/app" }] },
        }),
      ),
    ).toEqual(["storage.volumes.0.dir"]);
    expect(
      pathsOf(
        DeployPlanSchema.safeParse({
          ...ownPlan,
          storage: { volumes: [{ name: "varroot", dir: "/var" }] },
        }),
      ),
    ).toEqual(["storage.volumes.0.dir"]);

    // Cross-field overlap with sqlite, files, and relative-vs-absolute via workdir
    expect(
      pathsOf(
        DeployPlanSchema.safeParse({
          ...ownPlan,
          storage: {
            sqlite: { dir: "/var/lib/app/sqlite" },
            volumes: [{ name: "sub", dir: "/var/lib/app/sqlite/wal" }],
          },
        }),
      ),
    ).toEqual(["storage.volumes.0.dir"]);

    expect(
      pathsOf(
        DeployPlanSchema.safeParse({
          ...ownPlan,
          storage: {
            files: { dir: "uploads" },
            volumes: [{ name: "thumbs", dir: "/var/www/app/uploads/thumbs" }],
          },
        }),
      ),
    ).toEqual(["storage.volumes.0.dir"]);

    expect(
      pathsOf(
        DeployPlanSchema.safeParse({
          ...ownPlan,
          storage: {
            volumes: [
              { name: "rel", dir: "data" },
              { name: "abs", dir: "/var/www/app/data/sub" },
            ],
          },
        }),
      ),
    ).toEqual(["storage.volumes.1.dir"]);
  });

  it("accepts storage.volumes on Portainer and user's own server", async () => {
    const plan = await validPlan();
    const portainer = DeployPlanSchema.safeParse({
      ...plan,
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 1,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "caddy" },
      },
      storage: { volumes: [{ name: "data", dir: "data" }] },
    });
    expect(portainer.success).toBe(true);

    const own = DeployPlanSchema.safeParse({
      ...plan,
      target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
      security: { ...plan.security, httpAllowedFrom: "edge" },
      storage: { volumes: [{ name: "data", dir: "data" }] },
    });
    expect(own.success).toBe(true);
  });

  it("supports storage.volumes on localhost and preview environments matching storage.files (069, FR-6904)", async () => {
    const plan = await validPlan();
    const volumes = [
      { name: "media", dir: "media", purpose: "User media" },
      { name: "exports", dir: "exports" },
    ];

    const local = DeployPlanSchema.parse({
      ...plan,
      services: [],
      dns: { provider: "none", proxied: false, www: false },
      target: {
        provider: "localhost",
        mode: "local-compose",
        arch: "amd64",
        ports: { http: 8080, https: 8443 },
        image: "local-build",
        edge: "caddy",
      },
      deploy: { strategy: "rolling", snapshots: true },
      storage: { volumes },
    });
    expect(storageVolumesOf(local)).toEqual(volumes);
    expect(snapshotsOn(local)).toBe(true);

    const preview = DeployPlanSchema.parse({
      ...plan,
      services: [],
      app: { ...plan.app, name: "shop-preview" },
      environment: {
        name: "preview",
        deploySource: { from: "main" },
        previews: { domain: "previews.example.com", cap: 3, lifetimeDays: 7 },
      },
      dns: { provider: "cloudflare", zone: "previews.example.com", proxied: true, www: false },
      security: { ...plan.security, httpAllowedFrom: "edge" },
      supplyChain: { ...plan.supplyChain, sign: false },
      cicd: { ...plan.cicd, deployTags: { enabled: false, release: false } },
      deploy: { strategy: "rolling" },
      storage: { volumes },
    });
    expect(storageVolumesOf(preview)).toEqual(volumes);
    expect(snapshotsOn(preview)).toBe(false);
  });

  it("refuses storage.volumes on serverless targets (Cloudflare Workers, GitHub Pages) and shared hosting", async () => {
    const plan = await validPlan();
    const volumes = [{ name: "media", dir: "media" }];

    const cfWorkers = DeployPlanSchema.safeParse({
      ...plan,
      services: [],
      processes: { workers: [], cron: [] },
      target: {
        provider: "cloudflare-workers",
        mode: "workers-assets",
        worker: "example-app",
        render: "static",
        notFound: "single-page-application",
        site: { tool: "node", outputDir: "dist" },
      },
      storage: { volumes },
    });
    expect(pathsOf(cfWorkers)).toContain("storage.volumes");

    const ghPages = DeployPlanSchema.safeParse({
      ...plan,
      services: [],
      processes: { workers: [], cron: [] },
      dns: { ...plan.dns, proxied: false, www: false },
      security: { ...plan.security, wafCustomRules: false },
      target: {
        provider: "github-pages",
        mode: "pages-workflow",
        site: { tool: "node", outputDir: "dist" },
      },
      storage: { volumes },
    });
    expect(pathsOf(ghPages)).toContain("storage.volumes");

    const hosting = DeployPlanSchema.safeParse({
      ...plan,
      services: [],
      processes: { workers: [], cron: [] },
      target: {
        provider: "hosting",
        panel: "cpanel",
        app: "php",
        webRoot: "public",
      },
      storage: { volumes },
    });
    expect(pathsOf(hosting)).toContain("storage.volumes");
    expect(messagesOf(hosting).some((m) => m.includes("hosting account"))).toBe(true);
  });

  it("refuses storage.volumes with multi-server web copies, worker copies on extra servers, and autoscaling", async () => {
    const plan = await validPlan();
    const volumes = [{ name: "media", dir: "media" }];
    const extraServer = {
      name: "web2",
      target: {
        provider: "hetzner" as const,
        location: "fsn1",
        serverType: "cx23",
        mode: "vps-compose" as const,
        backups: false,
      },
    };
    const network = {
      kind: "wireguard" as const,
      range: "10.99.0.0/24",
      members: [
        { name: "app", address: "10.99.0.1", port: 51820, publicKey: "a".repeat(43) + "=" },
        { name: "web2", address: "10.99.0.2", port: 51820, publicKey: "b".repeat(43) + "=" },
      ],
    };

    const webCopies = DeployPlanSchema.safeParse({
      ...plan,
      servers: [extraServer],
      network,
      app: { ...plan.app, servers: ["web2"] },
      storage: { volumes },
    });
    expect(webCopies.success).toBe(false);
    expect(
      webCopies.error?.issues.some(
        (i) => i.path.join(".") === "app.servers" && i.message.includes("storage.volumes"),
      ),
    ).toBe(true);

    const workerCopies = DeployPlanSchema.safeParse({
      ...plan,
      servers: [extraServer],
      network,
      processes: {
        workers: [
          {
            name: "jobs",
            command: "node worker.js",
            memoryMb: 256,
            count: 1,
            enabled: true,
            source: "user",
            servers: ["web2"],
          },
        ],
        cron: [],
      },
      storage: { volumes },
    });
    expect(workerCopies.success).toBe(false);
    expect(
      workerCopies.error?.issues.some(
        (i) =>
          i.path.join(".") === "processes.workers.0.servers" &&
          i.message.includes("storage.volumes"),
      ),
    ).toBe(true);

    const autoscalePolicy = {
      app: plan.app.name,
      environment: "prod",
      statelessCopies: ["web2"],
      minCopies: 1,
      maxCopies: 2,
      cooldownSeconds: 300,
      monthlyBudgetCap: { amount: 50, currency: "EUR" as const },
      triggers: [
        {
          metric: "cpu_percent" as const,
          scaleOutAbove: 80,
          scaleInBelow: 20,
          sustainedSeconds: 60,
        },
      ],
    };
    const scaled = DeployPlanSchema.safeParse({
      ...plan,
      servers: [extraServer],
      network,
      app: { ...plan.app, servers: ["web2"] },
      scaling: { loadBalancer: { kind: "edge" }, autoscale: autoscalePolicy },
      storage: { volumes },
    });
    expect(scaled.success).toBe(false);
    expect(
      scaled.error?.issues.some(
        (i) =>
          i.path.join(".") === "scaling.autoscale.statelessCopies" &&
          i.message.includes("storage.volumes"),
      ),
    ).toBe(true);

    const policyCheck = checkAutoscalePolicyForPlan(autoscalePolicy, {
      ...plan,
      servers: [extraServer],
      app: { ...plan.app, servers: ["web2"] },
      storage: { volumes },
    });
    expect(policyCheck.ok).toBe(false);
    if (!policyCheck.ok) {
      expect(policyCheck.issues.some((m) => m.includes("storage.volumes"))).toBe(true);
    }
  });
});
