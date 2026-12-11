import { createHash } from "node:crypto";
import {
  type DeployPlan,
  DeployPlanSchema,
  REDIS_PROTOCOL_KINDS,
  type SelfHostedServiceKind,
} from "@opscrew/plan-schema";
import { testPlan, type TestPlanOptions } from "../../__fixtures__/plans";
import { serviceSpec } from "../index";


/** A service entry for {@link withServices}: its kind and any plan fields to set. */
export type ServiceEntry = { kind: SelfHostedServiceKind } & Record<string, unknown>;

/**
 * `testPlan(options)` (Hetzner, `shop` on port 3000) with exactly `services`, each at the
 * catalog's version and default memory unless the entry says otherwise, and `fields` on top.
 */
export function withServices(
  services: ServiceEntry[],
  fields: Record<string, unknown> = {},
  options: TestPlanOptions = {},
): DeployPlan {
  const base = testPlan({ ...options, postgres: false });
  return DeployPlanSchema.parse({
    ...base,
    externalServices: [],
    ...fields,
    services: services.map((service) => {
      const spec = serviceSpec(service.kind);
      return {
        version: spec.defaultVersion,
        memoryMb: spec.memory.defaultMb,
        options: (REDIS_PROTOCOL_KINDS as readonly string[]).includes(service.kind) ? { mode: "cache" } : {},
        reason: "The app uses it.",
        licence: spec.licence.id,
        ...service,
      };
    }),
  });
}

/**
 * `plan` with each PostgreSQL's own logins for the app and its migrations (`logins: separate`,
 * 047), as design writes it for a new database.
 */
export function withLogins(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    services: plan.services.map((service) =>
      service.kind === "postgres" ? { ...service, options: { logins: "separate" } } : service,
    ),
  });
}

/**
 * `plan` with each PostgreSQL's own logins and PgBouncer beside it (`pooler: pgbouncer`, 050), as
 * design writes it for a new PHP app.
 */
export function withPooler(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    services: plan.services.map((service) =>
      service.kind === "postgres"
        ? { ...service, options: { logins: "separate", pooler: "pgbouncer" } }
        : service,
    ),
  });
}

/** `plan` with `app.env` declaring each of `names`, derived (a password's a secret). */
export function withAppEnv(plan: DeployPlan, names: readonly string[]): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    app: {
      ...plan.app,
      env: names.map((name) => ({ name, secret: name.includes("PASS"), source: "derived" })),
    },
  });
}

/** A WireGuard public key made at runtime from `seed` (the base64 of its SHA-256), never a literal. */
function wireGuardKey(seed: string): string {
  return createHash("sha256").update(seed).digest("base64");
}

/** Where {@link withPlacement} puts the app's services, its devices and their grants. */
export interface Placement {
  /** Extra servers by name: Hetzner in the app's location, or `own`. */
  servers?: Record<string, "hetzner" | "own">;
  /** Service name → the extra server it runs on. */
  placed?: Record<string, string>;
  /** Devices on the network, from `.100`. */
  devices?: string[];
  grants?: { device: string; service: string; access: "read-only" | "full" }[];
}

/**
 * `plan` with extra servers, its services placed on them, and the private network `10.200.4.0/24`:
 * the app's server `.1`, each extra server from `.2` in order, each device from `.100`.
 */
export function withPlacement(plan: DeployPlan, o: Placement): DeployPlan {
  const servers = Object.entries(o.servers ?? {});
  const members = ["app", ...servers.map(([name]) => name)];
  return DeployPlanSchema.parse({
    ...plan,
    ...(servers.length > 0
      ? {
          servers: servers.map(([name, provider]) => ({
            name,
            target:
              provider === "own"
                ? { provider, mode: "vps-compose", arch: "amd64" }
                : {
                    provider,
                    mode: "vps-compose",
                    location: "nbg1",
                    serverType: "cx33",
                    backups: true,
                  },
          })),
        }
      : {}),
    services: plan.services.map((service) => {
      const server = o.placed?.[service.name];
      return server === undefined ? service : { ...service, server };
    }),
    network: {
      range: "10.200.4.0/24",
      members: members.map((name, i) => ({
        name,
        address: `10.200.4.${i + 1}`,
        port: 51820,
        publicKey: wireGuardKey(name),
      })),
      devices: (o.devices ?? []).map((name, i) => ({
        name,
        address: `10.200.4.${100 + i}`,
        publicKey: wireGuardKey(`device ${name}`),
        addedAt: "2026-10-30T12:00:00.000Z",
      })),
      grants: o.grants ?? [],
    },
  });
}

/** `storage.objectStorage` for a Garage bucket `shop-uploads`. */
export const GARAGE_STORAGE = {
  objectStorage: {
    provider: "garage",
    bucket: "shop-uploads",
    region: "garage",
    expected: { storageGb: 10, egressGbPerMonth: 50 },
    price: { monthly: 0, currency: "USD", source: "the server's own disk", checkedOn: "2026-10-19" },
  },
} as const;

/** The storage server's name and hostname in {@link garageStoragePlan}. */
export const STORAGE_SERVER = "files";
export const STORAGE_HOSTNAME = "storage.shop.example.com";

/**
 * The app `shop` at shop.example.com with its bucket ({@link GARAGE_STORAGE}) in Garage (`bucket`)
 * on the storage server `files` (10.200.4.2) of kind `s3`: on the user's own server in `own.dir`
 * (a mount point with `own.mount`), or without `own` on a Hetzner server with a 50 GB volume. No
 * provider declares a volume yet (wave 5), so plan-schema refuses that one: it is the parsed plan
 * with Garage on a plain Hetzner server, its `storage` put in afterwards.
 */
export function garageStoragePlan(own?: { dir: string; mount?: boolean }): DeployPlan {
  const placed = withPlacement(
    withServices(
      [{ kind: "garage", name: "bucket" }],
      { storage: GARAGE_STORAGE },
      { domain: "shop.example.com" },
    ),
    {
      servers: { [STORAGE_SERVER]: own === undefined ? "hetzner" : "own" },
      placed: { bucket: STORAGE_SERVER },
    },
  );
  const storage = { kind: "s3", hostname: STORAGE_HOSTNAME } as const;
  if (own === undefined) {
    return {
      ...placed,
      servers: placed.servers?.map((server) => ({
        ...server,
        storage: { ...storage, volumeGb: 50 },
      })),
    };
  }
  return DeployPlanSchema.parse({
    ...placed,
    servers: placed.servers?.map((server) => ({ ...server, storage: { ...storage, ...own } })),
  });
}
