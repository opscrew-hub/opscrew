import type { ManagedCloudAppServices } from "@opscrew/contracts";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { MANAGED_BUCKET } from "./cloud-bucket";
import {
  atManagedAddress,
  cacheTlsNote,
  databaseTakesTls,
  databaseTlsQuery,
  MANAGED_APP_HOST,
  managedAddresses,
  managedPlanServices,
  mysqlSignInNote,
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

  it("gives the app the name of its bucket once the outputs have it (109)", () => {
    const rules = { managed: {} };
    const known = managedAddresses({ files: { bucket: "opscrew-files-1", since: "2026-12-25" } });
    expect(known).toEqual({ bucket: "opscrew-files-1" });
    expect(atManagedAddress("S3_BUCKET", MANAGED_BUCKET, known, rules)).toBe("opscrew-files-1");
    expect(atManagedAddress("S3_BUCKET", MANAGED_BUCKET, {}, rules)).toBeUndefined();
    // A name of the user's own stays.
    expect(atManagedAddress("S3_BUCKET", "acme-uploads", known, rules)).toBe("acme-uploads");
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
    ["postgres", ["dependency:pg", "dependency:@prisma/client"], "?sslmode=no-verify"],
    // Neither value suits both, so each connects as it does by itself.
    ["postgres", ["dependency:pg", "dependency:postgres"], ""],
    ["postgres", ["dependency:postgres"], "?sslmode=require"],
    ["postgres", ["dependency:asyncpg"], ""],
    ["postgres", ["dependency:asyncpg", "dependency:psycopg2"], "?sslmode=require"],
    ["mysql", [], ""],
    ["mysql", ["dependency:mysql2"], "?ssl=%7B%22rejectUnauthorized%22%3Afalse%7D"],
  ] as const)("asks %s for TLS as the driver of %j reads it", (engine, evidence, query) => {
    const facts = { services: [{ kind: engine, evidence: [...evidence] }] };
    expect(databaseTlsQuery(engine, facts)).toBe(query);
  });

  it("connects to the one member of a MongoDB of the app's own, whose set knows it by another name", () => {
    expect(databaseTlsQuery("mongodb", undefined, "ec2-ebs")).toBe(
      "?authSource=admin&replicaSet=rs0&directConnection=true&tls=true&tlsAllowInvalidCertificates=true",
    );
    expect(databaseTlsQuery("mongodb", undefined, "mongodb-atlas")).toBe(
      "?authSource=admin&tls=true",
    );
  });

  it("knows Ruby's pg, which reads libpq's own values, from Node's", () => {
    const ruby = { ...services("dependency:pg"), languages: ["ruby", "javascript"] };
    expect(databaseTlsQuery("postgres", ruby)).toBe("?sslmode=require");
  });

  const app = (engine: "postgres" | "mysql", drivers: string[], reads: string[], lang = "") => ({
    services: [{ kind: engine, evidence: drivers.map((name) => `dependency:${name}`) }],
    envVars: reads.map((name) => ({ name, files: [], clientExposed: false, secretLikely: true })),
    languages: lang === "" ? ["typescript"] : [lang],
  });
  it.each([
    ["postgres", ["pg"], ["DATABASE_URL"], "", true],
    ["postgres", ["postgres"], ["DATABASE_URL"], "", true],
    ["postgres", ["@prisma/client"], ["DATABASE_URL"], "", true],
    ["postgres", ["pg", "postgres"], ["DATABASE_URL"], "", false],
    // The driver's own setting turns TLS on there, and OpsCrew has no variable for it.
    ["postgres", ["pg"], ["DB_HOST", "DB_PASSWORD"], "", false],
    ["postgres", ["psycopg2"], ["DB_HOST"], "python", true],
    ["postgres", ["asyncpg"], ["DATABASE_URL"], "python", true],
    ["postgres", ["ext-pdo_pgsql"], ["DB_HOST"], "php", true],
    ["postgres", ["pg"], ["DB_HOST"], "ruby", true],
    ["postgres", ["github.com/lib/pq"], ["DATABASE_URL"], "go", true],
    ["postgres", ["github.com/lib/pq"], ["DB_HOST"], "go", false],
    ["postgres", ["npgsql"], ["DATABASE_URL"], "csharp", false],
    ["mysql", ["mysql2"], ["DATABASE_URL"], "", true],
    ["mysql", ["mysql2"], ["DB_HOST"], "", false],
    ["mysql", ["mysql"], ["DATABASE_URL"], "", false],
    ["mysql", ["pymysql"], ["DATABASE_URL"], "python", false],
    ["mysql", ["ext-pdo_mysql"], ["DB_HOST"], "php", false],
    ["mysql", ["github.com/go-sql-driver/mysql"], ["DATABASE_URL"], "go", false],
  ] as const)(
    "says whether %s's driver %j, given %j, connects with TLS",
    (engine, drivers, reads, lang, takes) => {
      expect(databaseTakesTls(engine, app(engine, [...drivers], [...reads], lang))).toBe(takes);
    },
  );

  it("names what an app that reads only the cache's host has to do", () => {
    const note = (reads: string[], from: ManagedCloudAppServices = managed) =>
      cacheTlsNote(from, app("postgres", [], reads));
    expect(note(["REDIS_HOST"])).toMatch(/turn TLS on in the app's Redis client.*REDIS_URL/);
    expect(note(["REDIS_HOST", "REDIS_URL"])).toBeUndefined();
    expect(note(["REDIS_URL"])).toBeUndefined();
    expect(note(["REDIS_HOST"], { cache: { tls: false } })).toBeUndefined();
  });

  it("is no service of the plan's without one at the cloud", () => {
    expect(managedPlanServices({}, services())).toEqual([]);
    expect(managedPlanServices(managed, undefined).map(({ kind, name }) => [kind, name])).toEqual([
      ["postgres", "database"],
      ["valkey", "cache"],
    ]);
  });
});

describe("the sign-in of MySQL 8.4 (#540)", () => {
  const note = (...drivers: string[]) =>
    mysqlSignInNote({
      services: [{ kind: "mysql", evidence: drivers.map((name) => `dependency:${name}`) }],
    });

  it("needs nothing of the drivers that ask for the server's key, or use TLS", () => {
    for (const driver of [
      "mysql2",
      "ext-pdo_mysql",
      "ext-mysqli",
      "mysqlclient",
      "mysql-connector-python",
      "github.com/go-sql-driver/mysql",
      "com.mysql:mysql-connector-j",
      "mysqlconnector",
      "trilogy",
      "myxql",
    ]) {
      expect(note(driver)).toBeUndefined();
    }
  });

  it("is said to an app whose driver can't do it by itself", () => {
    expect(note("mysql")).toMatch(/can't sign in to MySQL 8\.4 at all.*mysql2/);
    expect(note("mysql", "mysql2")).toBeUndefined();
    expect(note("pymysql")).toMatch(/^PyMySQL .*cryptography/);
    expect(note("aiomysql")).toMatch(/^aiomysql .*cryptography/);
  });
});
