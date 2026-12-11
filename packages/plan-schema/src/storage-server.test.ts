// Feature 076: `servers[].storage`, the app's storage server (T7603, FR-7601-FR-7605).
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DeployPlanSchema, parseArtifact, StorageServerSchema } from "./index";
import { checkStorageServer } from "./storage-server";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);

/** A WireGuard public key, made up at runtime. */
const key = () => randomBytes(32).toString("base64");

/** The fixture's plan on Hetzner (dns.domain app.example.com in zone example.com), as parsed. */
async function serverPlan() {
  return parseArtifact("plan", await readFile(new URL("plan.yaml", FIXTURES), "utf8"), "fixture");
}

const OWN = { provider: "own", mode: "vps-compose", arch: "amd64" } as const;
const HETZNER = {
  provider: "hetzner",
  mode: "vps-compose",
  location: "nbg1",
  serverType: "cx23",
  backups: false,
} as const;

const SFTP_OWN = { kind: "sftp-links", hostname: "storage.example.com", dir: "/mnt/files" };
const SFTP_CREATED = { kind: "sftp-links", hostname: "storage.example.com", volumeGb: 50 };

const garage = {
  name: "garage",
  kind: "garage",
  version: "2.4",
  memoryMb: 64,
  options: {},
  reason: "The app stores files through S3.",
  licence: "AGPL-3.0",
};
const objectStorage = {
  provider: "garage",
  bucket: "shop-files",
  region: "garage",
  expected: { storageGb: 10, egressGbPerMonth: 1 },
  price: {
    monthly: 0,
    currency: "EUR",
    source: "Garage on the storage server",
    checkedOn: "2026-12-10",
  },
};

type Plan = Awaited<ReturnType<typeof serverPlan>>;
type Server = { name: string; target: object; storage?: object };

/**
 * The fixture's plan with `servers` (by default one storage server, `files`, on the user's own
 * server) on the private network, then `edit` applied.
 */
async function storagePlan(
  servers: Server[] = [{ name: "files", target: OWN, storage: SFTP_OWN }],
  edit: (plan: Plan) => Record<string, unknown> = (plan) => plan,
) {
  const plan = await serverPlan();
  const members = ["app", ...servers.map((server) => server.name)].map((name, i) => ({
    name,
    address: `10.200.4.${i + 1}`,
    port: 51820,
    publicKey: key(),
  }));
  return edit({ ...plan, servers, network: { range: "10.200.4.0/24", members } } as Plan);
}

/** The plan's issues as `path: message` lines, through the plan schema. */
function issues(plan: unknown): string[] {
  const result = DeployPlanSchema.safeParse(plan);
  return result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

/**
 * The provider declarations with a volume declared for `ids` and for no other provider, whatever
 * the real declarations say.
 */
function declaring(ids: string[]) {
  return CLOUD_PROVIDER_DECLARATIONS.map(({ volume: _, ...declared }) =>
    ids.includes(declared.id)
      ? { ...declared, volume: { minGb: 10, maxGb: 10240, resize: "online" as const } }
      : declared,
  );
}

/** The storage check's issues for a plan, read against `declarations` (Hetzner's volume only). */
function checked(plan: unknown, declarations = declaring(["hetzner"])): string[] {
  const result = z
    .any()
    .superRefine((value, ctx) => checkStorageServer(value, ctx, declarations))
    .safeParse(plan);
  return result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

/** Expects exactly one issue among `found` at `path`, containing every one of `parts`. */
function expectIssue(found: string[], path: string, ...parts: string[]) {
  const atPath = found.filter((line) => line.startsWith(`${path}: `));
  expect(atPath, found.join("\n")).toHaveLength(1);
  for (const part of parts) expect(atPath[0]).toContain(part);
}

describe("servers[].storage", () => {
  it("is accepted on a server the user owns, and a plan without it parses as before", async () => {
    expect(issues(await storagePlan())).toEqual([]);
    const plan = DeployPlanSchema.parse(await storagePlan());
    expect(plan.servers?.[0]?.storage).toEqual(SFTP_OWN);
    expect(issues(await serverPlan())).toEqual([]);
  });

  it("is accepted with mount on a server the user owns", async () => {
    const storage = { ...SFTP_OWN, mount: true };
    expect(issues(await storagePlan([{ name: "files", target: OWN, storage }]))).toEqual([]);
  });

  it("refuses a kind it doesn't have", () => {
    const result = StorageServerSchema.safeParse({ ...SFTP_OWN, kind: "nfs" });
    expect(result.success).toBe(false);
  });

  describe("the volume on a server OpsCrew creates", () => {
    const created = (storage: object) => storagePlan([{ name: "files", target: HETZNER, storage }]);

    it("is accepted within the provider's sizes", async () => {
      expect(checked(await created(SFTP_CREATED))).toEqual([]);
      expect(checked(await created({ ...SFTP_CREATED, volumeGb: 10 }))).toEqual([]);
      expect(checked(await created({ ...SFTP_CREATED, volumeGb: 10240 }))).toEqual([]);
    });

    it("needs volumeGb", async () => {
      const { volumeGb: _, ...storage } = SFTP_CREATED;
      expectIssue(
        checked(await created(storage)),
        "servers.0.storage.volumeGb",
        "is required",
        "10",
        "10240",
      );
    });

    it.each([9, 10241])("refuses %s GB, naming both bounds", async (volumeGb) => {
      expectIssue(
        checked(await created({ ...SFTP_CREATED, volumeGb })),
        "servers.0.storage.volumeGb",
        "from 10 to 10240 GB",
      );
    });

    it("refuses a fraction of a GB", () => {
      const result = StorageServerSchema.safeParse({ ...SFTP_CREATED, volumeGb: 10.5 });
      expect(result.error?.issues[0]?.message).toContain("whole number of GB");
    });

    it("refuses dir and mount, which are for a server the user owns", async () => {
      const found = checked(await created({ ...SFTP_CREATED, dir: "/mnt/files", mount: true }));
      expectIssue(found, "servers.0.storage.dir", "a server you own", "remove dir");
      expectIssue(found, "servers.0.storage.mount", "a server you own", "remove mount");
    });

    it("refuses a provider without a volume, naming those with one and offering a server you own", async () => {
      const plan = await created(SFTP_CREATED);
      expectIssue(
        checked(plan, declaring(["digitalocean", "vultr"])),
        "servers.0.target.provider",
        '"hetzner"',
        "digitalocean or vultr",
        "target: { provider: own }",
      );
      expectIssue(
        checked(plan, declaring([])),
        "servers.0.target.provider",
        "no provider in OpsCrew has one yet",
        "target: { provider: own }",
      );
    });
  });

  describe("on a server the user owns", () => {
    const owned = (storage: object) => storagePlan([{ name: "files", target: OWN, storage }]);

    it("needs dir", async () => {
      const { dir: _, ...storage } = SFTP_OWN;
      expectIssue(issues(await owned(storage)), "servers.0.storage.dir", "is required");
    });

    it("refuses volumeGb", async () => {
      expectIssue(
        issues(await owned({ ...SFTP_OWN, volumeGb: 50 })),
        "servers.0.storage.volumeGb",
        "a server OpsCrew creates",
        "remove volumeGb",
      );
    });

    it.each([
      ["a relative folder", "mnt/files", "absolute"],
      ["/", "/", "must not be `/`"],
      ["a .. segment", "/mnt/../etc/files", "`..`"],
      ["a trailing /", "/mnt/files/", "/mnt/files"],
      ["a doubled /", "/mnt//files", "/mnt/files"],
      ["a . segment", "/mnt/./files", "/mnt/files"],
      ["/srv/apps", "/srv/apps/files", "/srv/apps"],
      ["/srv/edge", "/srv/edge", "/srv/edge"],
      ["/srv/data", "/srv/data/files", "/srv/data"],
      ["/proc", "/proc/files", "/proc"],
      ["/sys", "/sys", "/sys"],
      ["/dev", "/dev/sdb", "/dev"],
      ["/run", "/run/files", "/run"],
      ["/boot", "/boot/files", "/boot"],
      ["/etc", "/etc/files", "/etc"],
      ["/srv/storage-edge", "/srv/storage-edge", "/srv/storage-edge"],
      ["a folder in /srv/storage-edge", "/srv/storage-edge/x", "/srv/storage-edge"],
      // A parent of OpsCrew's folders: the off-site copy would archive them with the files.
      ["/srv, the parent of OpsCrew's folders", "/srv", "/srv/apps"],
    ])("refuses a dir with %s", async (_what, dir, part) => {
      expectIssue(issues(await owned({ ...SFTP_OWN, dir })), "servers.0.storage.dir", part);
    });

    it("accepts a folder whose name only starts like a refused one", async () => {
      expect(issues(await owned({ ...SFTP_OWN, dir: "/srv/data-files" }))).toEqual([]);
      expect(issues(await owned({ ...SFTP_OWN, dir: "/srv/storage" }))).toEqual([]);
      expect(issues(await owned({ ...SFTP_OWN, dir: "/etcetera" }))).toEqual([]);
    });
  });

  describe("one, and only storage", () => {
    it("refuses a second storage server, naming the first", async () => {
      const plan = await storagePlan([
        { name: "files", target: OWN, storage: SFTP_OWN },
        { name: "more", target: OWN, storage: { ...SFTP_OWN, hostname: "more.example.com" } },
      ]);
      expectIssue(issues(plan), "servers.1.storage", '"files"');
    });

    it("refuses it in app.servers", async () => {
      const plan = await storagePlan(undefined, (p) => ({
        ...p,
        app: { ...p.app, servers: ["files"] },
      }));
      expectIssue(issues(plan), "app.servers.0", "storage server", "files");
    });

    it("refuses it in a worker's servers", async () => {
      const plan = await storagePlan(undefined, (p) => ({
        ...p,
        processes: {
          ...p.processes,
          workers: [
            { name: "jobs", command: "node worker.js", source: "user", servers: ["files"] },
          ],
        },
      }));
      expectIssue(issues(plan), "processes.workers.0.servers.0", "storage server");
    });

    it("accepts it in a disabled worker's servers, which runs no copy", async () => {
      const plan = await storagePlan(undefined, (p) => ({
        ...p,
        processes: {
          ...p.processes,
          workers: [
            {
              name: "jobs",
              command: "node worker.js",
              source: "user",
              enabled: false,
              servers: ["files"],
            },
          ],
        },
      }));
      expect(checked(plan)).toEqual([]);
    });

    it("refuses a replica on it", async () => {
      const plan = await storagePlan(undefined, (p) => ({
        ...p,
        services: p.services.map((service, i) =>
          i === 0 ? { ...service, replica: { server: "files" } } : service,
        ),
      }));
      expect(issues(plan)).toContainEqual(expect.stringMatching(/storage server/));
      expectIssue(checked(plan), "services.0.replica.server", "storage server");
    });

    it("refuses it as the monitoring server", async () => {
      const plan = await storagePlan(undefined, (p) => ({
        ...p,
        observability: {
          monitoring: { enabled: true, where: { kind: "server", server: "files" } },
        },
      }));
      expectIssue(checked(plan), "observability.monitoring.where.server", "storage server");
    });

    it("refuses it as the network's outside member, another plan's monitoring server", async () => {
      const plan = await storagePlan(undefined, (p) => ({
        ...p,
        observability: {
          monitoring: {
            enabled: true,
            where: { kind: "shared", owner: { plan: "ops", server: "files" } },
          },
        },
      }));
      expectIssue(checked(plan), "observability.monitoring.where.owner.server", "storage server");
    });

    it("refuses a service on it", async () => {
      const plan = await storagePlan(undefined, (p) => ({
        ...p,
        services: p.services.map((service, i) =>
          i === 0 ? { ...service, server: "files" } : service,
        ),
      }));
      expectIssue(issues(plan), "services.0.server", "storage server", "runs no service");
    });

    it("accepts a disabled service placed on it, which doesn't run", async () => {
      const plan = await storagePlan(undefined, (p) => ({
        ...p,
        services: p.services.map((service, i) =>
          i === 0 ? { ...service, server: "files", enabled: false } : service,
        ),
      }));
      expect(checked(plan)).toEqual([]);
    });

    it("refuses s3 without a Garage service", async () => {
      const plan = await storagePlan(
        [{ name: "files", target: OWN, storage: { ...SFTP_OWN, kind: "s3" } }],
        (p) => ({ ...p, storage: { ...p.storage, objectStorage } }),
      );
      expectIssue(checked(plan), "servers.0.storage.kind", "add the Garage service", '"files"');
    });

    it("accepts s3 with Garage on it and storage.objectStorage on Garage", async () => {
      const plan = await storagePlan(
        [{ name: "files", target: OWN, storage: { ...SFTP_OWN, kind: "s3" } }],
        (p) => ({
          ...p,
          services: [...p.services, { ...garage, server: "files" }],
          storage: { ...p.storage, objectStorage },
        }),
      );
      expect(issues(plan)).toEqual([]);
    });

    it("refuses s3 without storage.objectStorage on Garage", async () => {
      const plan = await storagePlan(
        [{ name: "files", target: OWN, storage: { ...SFTP_OWN, kind: "s3" } }],
        (p) => ({ ...p, services: [...p.services, { ...garage, server: "files" }] }),
      );
      expectIssue(
        issues(plan),
        "servers.0.storage.kind",
        'storage.objectStorage.provider "garage"',
      );
    });

    it("refuses s3 with Garage on another server", async () => {
      const plan = await storagePlan(
        [{ name: "files", target: OWN, storage: { ...SFTP_OWN, kind: "s3" } }],
        (p) => ({
          ...p,
          services: [...p.services, garage],
          storage: { ...p.storage, objectStorage },
        }),
      );
      expectIssue(issues(plan), "services.1.server", "files");
    });

    it("refuses a Garage on an sftp-links storage server", async () => {
      const plan = await storagePlan(undefined, (p) => ({
        ...p,
        services: [...p.services, { ...garage, server: "files" }],
        storage: { ...p.storage, objectStorage },
      }));
      expectIssue(issues(plan), "services.1.server", "sftp-links", "runs no service");
    });
  });

  describe("the hostname", () => {
    const named = (hostname: string, edit?: (plan: Plan) => Record<string, unknown>) =>
      storagePlan([{ name: "files", target: OWN, storage: { ...SFTP_OWN, hostname } }], edit);
    const at = "servers.0.storage.hostname";

    it("refuses one outside dns.zone", async () => {
      expectIssue(issues(await named("storage.example.org")), at, "inside example.com");
    });

    it("refuses the app's domain", async () => {
      expectIssue(issues(await named("app.example.com")), at, "app.example.com");
    });

    it("refuses the app's www", async () => {
      expectIssue(issues(await named("www.app.example.com")), at, "app.example.com", "www. alias");
    });

    it("refuses Gitea's hostname", async () => {
      const plan = await named("git.example.com", (p) => ({
        ...p,
        gitea: { enabled: true, hostname: "git.example.com" },
      }));
      expectIssue(checked(plan), at, "gitea.hostname");
    });

    it("refuses Headscale's hostname", async () => {
      const plan = await named("mesh.example.com", (p) => ({
        ...p,
        headscale: { enabled: true, hostname: "mesh.example.com" },
      }));
      expectIssue(checked(plan), at, "headscale.hostname");
    });

    it("refuses Portainer's hostname", async () => {
      const plan = await named("portainer.example.com", (p) => ({
        ...p,
        portainer: { enabled: true, access: "subdomain", hostname: "portainer.example.com" },
      }));
      expectIssue(checked(plan), at, "portainer.hostname");
    });

    it("refuses Beszel's hostname", async () => {
      const plan = await named("stats.example.com", (p) => ({
        ...p,
        observability: { beszel: { access: "subdomain", hostname: "stats.example.com" } },
      }));
      expectIssue(checked(plan), at, "observability.beszel.hostname");
    });

    it("refuses a plan without dns.domain", async () => {
      const plan = await named("storage.example.com", (p) => ({
        ...p,
        dns: { ...p.dns, domain: undefined },
      }));
      expectIssue(checked(plan), at, "dns.domain");
    });
  });
});
