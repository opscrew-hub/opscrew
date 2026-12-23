import type { ManagedCloudAppServices } from "@opscrew/contracts";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  atManagedAddress,
  databaseTlsQuery,
  MANAGED_APP_HOST,
  managedAddresses,
  managedPlanServices,
} from "./managed-services";

const OUTPUTS = {
  database_host: "db.internal",
  database_port: 5432,
  database_name: "app",
  database_user: "opscrew",
  database_instance: "shop-prod-db",
  cache_host: "cache.internal",
  cache_port: 6380,
};
const services = (...evidence: string[]): Pick<ProjectFacts, "services"> => ({
  services: [{ kind: "postgres", evidence }],
});
const managed: ManagedCloudAppServices = { database: { engine: "postgres" }, cache: { tls: true } };
const at = managedAddresses(OUTPUTS);

describe("the cloud's database and cache as the app's services (#540)", () => {
  it("reads an address only when it is whole", () => {
    expect(at.database).toEqual({
      host: "db.internal",
      port: "5432",
      name: "app",
      user: "opscrew",
      instance: "shop-prod-db",
    });
    expect(managedAddresses({ ...OUTPUTS, database_host: "" }).database).toBeUndefined();
    expect(managedAddresses({ cache_host: "x" })).toEqual({});
  });

  it("puts the address, the user and TLS in the place of the stand-in", () => {
    const rules = { managed, facts: { ...services(), languages: [] } };
    expect(
      atManagedAddress("DATABASE_URL", "postgresql://app:pw1@database:5432/app", at, rules),
    ).toBe("postgresql://opscrew:pw1@db.internal:5432/app?sslmode=require");
    expect(atManagedAddress("REDIS_URL", "redis://cache:6379/1", at, rules)).toBe(
      "rediss://cache.internal:6380/1",
    );
    expect(atManagedAddress("DB_HOST", "database", at, rules)).toBe("db.internal");
    expect(atManagedAddress("DB_PASSWORD", "pw1", at, rules)).toBe("pw1");
    // Nothing of an address of the user's own changes.
    const own = "postgresql://me:pw@elsewhere.example.com:5432/shop";
    expect(atManagedAddress("REPORTS_URL", own, at, rules)).toBe(own);
  });

  it("knows no address before the infrastructure is there", () => {
    const rules = { managed };
    for (const [name, value] of [
      ["DATABASE_URL", "postgresql://app:pw1@database:5432/app"],
      ["DB_HOST", "database"],
      ["REDIS_URL", "redis://cache:6379"],
      ["APP_URL", `http://${MANAGED_APP_HOST}`],
    ] as const) {
      expect(atManagedAddress(name, value, {}, rules), name).toBeUndefined();
    }
  });

  it("gives the app its own address, with the scheme the cloud serves", () => {
    const known = { appUrl: "https://shop.a.run.app" };
    const place = (name: string, value: string) =>
      atManagedAddress(name, value, known, { managed });
    expect(place("APP_URL", `http://${MANAGED_APP_HOST}`)).toBe("https://shop.a.run.app");
    expect(place("ALLOWED_HOSTS", MANAGED_APP_HOST)).toBe("shop.a.run.app");
  });

  it("leaves out a password that the cache doesn't have", () => {
    const rules = { managed };
    expect(atManagedAddress("REDIS_PASSWORD", "", at, rules)).toBeNull();
    const cache = { host: "c", port: "10000", password: "k+/=" };
    expect(atManagedAddress("REDIS_PASSWORD", "", { cache }, rules)).toBe("k+/=");
    expect(atManagedAddress("REDIS_URL", "redis://cache:6379", { cache }, rules)).toBe(
      "rediss://:k%2B%2F%3D@c:10000",
    );
  });

  it.each([
    ["postgres", [], "?sslmode=require"],
    ["postgres", ["dependency:prisma"], "?sslmode=require"],
    ["postgres", ["dependency:pg"], "?sslmode=no-verify"],
    ["postgres", ["dependency:asyncpg"], ""],
    ["postgres", ["dependency:asyncpg", "dependency:psycopg2"], "?sslmode=require"],
    ["mysql", [], ""],
    ["mysql", ["dependency:mysql2"], "?ssl=%7B%22rejectUnauthorized%22%3Afalse%7D"],
  ] as const)("asks %s for TLS as the driver of %j reads it", (engine, evidence, query) => {
    expect(databaseTlsQuery(engine, services(...evidence))).toBe(query);
  });

  it("is no service of the plan's without one at the cloud", () => {
    expect(managedPlanServices({}, services())).toEqual([]);
    expect(managedPlanServices(managed, undefined).map(({ kind, name }) => [kind, name])).toEqual([
      ["postgres", "database"],
      ["valkey", "cache"],
    ]);
  });
});
