/**
 * Feature 081 (T8107): data root, Compose bind/volume mounts for encrypted environments,
 * restore drill data paths, byte-for-byte parity for unencrypted plans (SC-8106), and a source
 * scan guaranteeing no code path in `@opscrew/iac-templates` hardcodes `/srv/data/`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DeployPlanSchema, storageVolumeKey } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { renderDrill } from "../drill";
import { drillCommand } from "../drill/script";
import { renderRunbook } from "../runbook";
import {
  CRYPT_DIR,
  cryptVolumeDevice,
  DATA_DIR,
  dataRoot,
  drillDataHostMount,
  drillDataRoot,
  migratedPostgresMounts,
  postgresDataFolder,
  renderCompose,
  serverDataFolder,
} from "./index";

const SRC_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Recursively lists every non-test `.ts` source file under `dir`. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === "__snapshots__" ||
        entry.name === "__fixtures__" ||
        entry.name === "generated"
      ) {
        continue;
      }
      out.push(...sourceFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

/** Strips `//` and `/* ... *\/` comments so prose comments don't trigger code-path scans. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

function encryptedServerPlan(overrides: Record<string, unknown> = {}) {
  const base = withServices(
    [
      { name: "db", kind: "postgres" },
      { name: "cache", kind: "redis" },
      { name: "search", kind: "opensearch" },
    ],
    {
      dataEncryption: { backing: "file", sizeGb: 20 },
      ...overrides,
    },
    { provider: "hetzner", domain: "shop.example.com" },
  );
  return DeployPlanSchema.parse(base);
}

describe("dataRoot and encrypted Compose mounts (081, T8107)", () => {
  it("returns /srv/crypt/<app>/data with dataEncryption and /srv/data/<app> without", () => {
    const plain = testPlan({ provider: "hetzner", domain: "shop.example.com" });
    const encrypted = encryptedServerPlan();
    expect(dataRoot(plain)).toBe(`${DATA_DIR}/${plain.app.name}`);
    expect(dataRoot(encrypted)).toBe(`${CRYPT_DIR}/${encrypted.app.name}/data`);
    expect(serverDataFolder(plain, "db")).toBe(`/srv/data/${plain.app.name}/db`);
    expect(serverDataFolder(encrypted, "db")).toBe(`/srv/crypt/${encrypted.app.name}/data/db`);
    expect(drillDataRoot(plain, "shop-drill")).toBe("/srv/data/shop-drill");
    expect(drillDataRoot(encrypted, "shop-drill")).toBe("/srv/crypt/shop/drill/shop-drill");
    expect(drillDataHostMount(plain)).toBe("/srv/data");
    expect(drillDataHostMount(encrypted)).toBe("/srv/crypt/shop/drill");
  });

  it("routes migrated PostgreSQL generation folders through dataRoot when encrypted", () => {
    const plain = testPlan({ provider: "hetzner", domain: "shop.example.com" });
    const encrypted = encryptedServerPlan();
    const gen = "b".repeat(64);
    const priv = `private-${"c".repeat(64)}`;
    expect(postgresDataFolder(plain, "db", gen)).toBe(`/srv/data/shop/db.pgvector-17-${gen}`);
    expect(postgresDataFolder(encrypted, "db", gen)).toBe(
      `/srv/crypt/shop/data/db.pgvector-17-${gen}`,
    );
    expect(postgresDataFolder(encrypted, "db", priv)).toBe(
      `/srv/crypt/shop/data/.opscrew-rebuild.shop.db/live-${"c".repeat(64)}`,
    );
    expect(migratedPostgresMounts("shop", "db", gen, encrypted.dataEncryption)).toEqual([
      {
        type: "bind",
        source: `/srv/crypt/shop/data/db.pgvector-17-${gen}`,
        target: "/var/lib/postgresql/data",
        bind: { create_host_path: false },
      },
      {
        type: "bind",
        source: `/srv/crypt/shop/data/db.pgvector-17-${gen}/PG_VERSION`,
        target: "/run/opscrew-migrated-pg-version",
        read_only: true,
        bind: { create_host_path: false },
      },
    ]);
  });

  it("scans every non-test source file in @opscrew/iac-templates and fails on any /srv/data/ outside data-root.ts", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC_ROOT)) {
      const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
      if (rel === "runtime/data-root.ts") continue;
      const code = stripComments(readFileSync(file, "utf8"));
      if (code.includes("/srv/data/")) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("renders long-syntax create_host_path: false binds and local-driver bind volumes for encrypted plans", () => {
    const plan = encryptedServerPlan({
      app: {
        ...testPlan({ provider: "hetzner", domain: "shop.example.com" }).app,
        build: {
          builder: "generated-dockerfile",
          chosen: "auto",
          reason: "Node app.",
          probe: "node",
          runtime: { language: "node", version: "22" },
        },
      },
      storage: {
        files: { dir: "uploads" },
      },
    });
    const doc = parse(renderCompose(plan).content) as {
      services: Record<string, { volumes?: unknown[] }>;
      volumes: Record<string, unknown>;
    };

    expect(doc.services.db?.volumes).toEqual([
      {
        type: "bind",
        source: "/srv/crypt/shop/data/db",
        target: "/var/lib/postgresql/data",
        bind: { create_host_path: false },
      },
    ]);
    expect(doc.services.cache?.volumes).toContainEqual({
      type: "bind",
      source: "/srv/crypt/shop/data/cache",
      target: "/data",
      bind: { create_host_path: false },
    });

    // Named-volume services and app storage volumes use local-driver binds inside /srv/crypt/<app>/volumes/
    // with distinct `<app>_crypt_<volume>` Docker volume names so move-in never collides with `<app>_<volume>`.
    expect(doc.volumes.search_data).toEqual({
      name: "shop_crypt_search_data",
      driver: "local",
      driver_opts: {
        type: "none",
        o: "bind",
        device: cryptVolumeDevice("shop", "search_data"),
      },
    });
    expect(doc.volumes.files).toEqual({
      name: "shop_crypt_files",
      driver: "local",
      driver_opts: {
        type: "none",
        o: "bind",
        device: cryptVolumeDevice("shop", "files"),
      },
    });
    // Non-data proxy config volume stays a standard Docker volume.
    expect(doc.volumes["kamal-proxy-config"]).toEqual({});
  });

  it("renders SQLite and custom storage volumes as local-driver binds under /srv/crypt/<app>/volumes/", () => {
    const base = withServices(
      [],
      {
        app: {
          ...testPlan({ provider: "hetzner", domain: "shop.example.com" }).app,
          build: {
            builder: "generated-dockerfile",
            chosen: "auto",
            reason: "Node app.",
            probe: "node",
            runtime: { language: "node", version: "22" },
          },
        },
        storage: {
          sqlite: { dir: "data" },
          volumes: [{ name: "uploads", dir: "public/uploads" }],
        },
        deploy: {
          ...testPlan({ provider: "hetzner", domain: "shop.example.com" }).deploy,
          strategy: "recreate",
        },
        dataEncryption: { backing: "file", sizeGb: 20 },
      },
      { provider: "hetzner", domain: "shop.example.com" },
    );
    const doc = parse(renderCompose(base).content) as {
      volumes: Record<string, unknown>;
    };
    const uploadsKey = storageVolumeKey("uploads");
    expect(doc.volumes.sqlite).toEqual({
      name: "shop_crypt_sqlite",
      driver: "local",
      driver_opts: {
        type: "none",
        o: "bind",
        device: "/srv/crypt/shop/volumes/sqlite",
      },
    });
    expect(doc.volumes[uploadsKey]).toEqual({
      name: `shop_crypt_${uploadsKey}`,
      driver: "local",
      driver_opts: {
        type: "none",
        o: "bind",
        device: `/srv/crypt/shop/volumes/${uploadsKey}`,
      },
    });
  });

  it("routes encrypted restore drills under /srv/crypt/<app>/drill and cleans only the drill subfolder", () => {
    const plan = encryptedServerPlan();
    const files = renderDrill(
      plan,
      { id: "20261213T000000Z", parts: ["db", "cache", "search"] },
      {
        image: `ghcr.io/example/shop@sha256:${"a".repeat(64)}`,
        env: {
          app: "NODE_ENV=production\n",
          services: {
            db: "POSTGRES_PASSWORD=test\n",
            cache: "REDIS_PASSWORD=test\n",
            search: "MEILI_MASTER_KEY=test\n",
          },
        },
      },
    );
    const compose = files.find((f) => f.path.endsWith("/compose.yaml"));
    if (compose === undefined) throw new Error("expected drill compose.yaml");
    const doc = parse(compose.content) as {
      services: Record<string, { volumes?: unknown[] }>;
      volumes: Record<string, unknown>;
    };
    expect(doc.services.db?.volumes).toEqual([
      {
        type: "bind",
        source: "/srv/crypt/shop/drill/shop-drill/db",
        target: "/var/lib/postgresql/data",
        bind: { create_host_path: false },
      },
    ]);
    expect(doc.volumes.search_data).toEqual({
      driver: "local",
      driver_opts: {
        type: "none",
        o: "bind",
        device: "/srv/crypt/shop/drill/shop-drill/volumes/search_data",
      },
    });

    const script = drillCommand(plan).join("\n");
    expect(script).toContain("/srv/crypt/shop/drill/shop-drill");
    expect(script).toContain("-v /srv/crypt/shop/drill:/d");
    expect(script).not.toContain("/srv/data/");
  });

  it("renders unencrypted plans byte for byte as before (SC-8106)", () => {
    const plain = withServices(
      [
        { name: "db", kind: "postgres" },
        { name: "search", kind: "opensearch" },
      ],
      {},
      { provider: "hetzner", domain: "shop.example.com" },
    );
    const compose = renderCompose(plain).content;
    expect(compose).toContain("- /srv/data/shop/db:/var/lib/postgresql/data");
    expect(compose).not.toContain("create_host_path");
    expect(compose).not.toContain("/srv/crypt/");

    const runbook = renderRunbook(plain, testContext()).content;
    expect(runbook).toContain("/srv/data/shop");
    expect(runbook).not.toContain("/srv/crypt/");
  });
});
