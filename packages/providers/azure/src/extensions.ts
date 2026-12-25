/** PostgreSQL's extensions on Azure, which a server allows only by name (issue #540). */
import type { AzureTarget } from "@opscrew/plan-schema";
import { AzureProviderError } from "./connector";

/**
 * The extensions of OpsCrew's own list that Azure has for PostgreSQL 16 and 17, each with the one it is
 * built on. https://learn.microsoft.com/azure/postgresql/extensions/concepts-extensions-versions
 */
const EXTENSIONS: Readonly<Record<string, string | undefined>> = {
  bloom: undefined,
  btree_gin: undefined,
  btree_gist: undefined,
  citext: undefined,
  cube: undefined,
  earthdistance: "cube",
  fuzzystrmatch: undefined,
  hstore: undefined,
  intarray: undefined,
  isn: undefined,
  lo: undefined,
  ltree: undefined,
  pg_trgm: undefined,
  pgcrypto: undefined,
  postgis: undefined,
  postgis_raster: "postgis",
  postgis_sfcgal: "postgis",
  postgis_topology: "postgis",
  tablefunc: undefined,
  unaccent: undefined,
  "uuid-ossp": undefined,
  vector: undefined,
};

/**
 * What the app's server has to allow: the names of the plan's `database.extensions`, sorted.
 * @throws AzureProviderError for one that OpsCrew can't turn on at Azure, before anything is made.
 */
export function azurePostgresExtensions(target: AzureTarget): string[] {
  const { database } = target.components;
  const names = String(database?.config.extensions ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== "");
  if (names.length === 0) return [];
  if (database?.service !== "flexible-postgres") {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `database.extensions names ${names.join(", ")}, and only PostgreSQL has extensions: this app's database is ${database?.service}. Leave the setting out and run opscrew design again.`,
    );
  }
  const unknown = names.filter((name) => !Object.hasOwn(EXTENSIONS, name));
  if (unknown.length > 0) {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `OpsCrew can't turn on ${unknown.join(", ")} for PostgreSQL on Azure. Leave ${unknown.length === 1 ? "it" : "them"} out of database.extensions and run opscrew design again. It can turn on ${Object.keys(EXTENSIONS).join(", ")}.`,
    );
  }
  return [...new Set(names.flatMap((name) => [EXTENSIONS[name] ?? name, name]))].sort();
}
