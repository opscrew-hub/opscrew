/**
 * The catalog's service images for the pin scripts: where each says which version is inside, and the
 * edits of `src/catalog/earlier-pins.ts` when one moves. Pure; tested in `src/outdated-pins.test.ts`.
 *
 * Uses only erasable TypeScript syntax and no workspace imports, so plain `node` runs the scripts.
 */
import type { VersionedPin } from "../src/catalog/earlier-pins.ts";

/** What a script needs to know of a service's image. */
export interface ServicePin {
  /**
   * Where the image has the service's version: a variable of its environment, its version label, or a
   * variable of its build. Without it, the tag is the version.
   */
  inside?: { env: string } | "label" | { build: string };
  /** How many of the version's numbers name its release line, when not all but the last of three. */
  line?: number;
}

/** Every image of the catalog's services, by its key in `IMAGES` (a test compares them). */
export const SERVICE_PINS: Readonly<Record<string, ServicePin>> = {
  // PostgreSQL's versions have two numbers, and MySQL's sometimes four.
  postgres: { inside: { env: "PG_VERSION" }, line: 1 },
  pgvector: { inside: { env: "PG_VERSION" } },
  postgis: { inside: { env: "PG_VERSION" } },
  mysql: { inside: { env: "MYSQL_VERSION" }, line: 2 },
  mariadb: { inside: { env: "MARIADB_VERSION" } },
  mongodb: { inside: { env: "MONGO_VERSION" } },
  valkey: { inside: { env: "VALKEY_VERSION" } },
  redis: { inside: { env: "REDIS_VERSION" } },
  dragonfly: { inside: "label" },
  rabbitmq: { inside: { env: "RABBITMQ_VERSION" } },
  nats: { inside: "label" },
  kafka: {},
  redpanda: {},
  garage: {},
  opensearch: { inside: { build: "VERSION" } },
  elasticsearch: { inside: "label" },
  meilisearch: { inside: "label" },
  typesense: {},
  clickhouse: { inside: { build: "VERSION" } },
  neo4j: { inside: { env: "NEO4J_TARBALL" } },
};

interface ImageConfig {
  config?: { Env?: string[]; Labels?: Record<string, string> };
  history?: { created_by?: string }[];
}

/** The version inside the image `key` with the tag `tag`, read from its configuration. */
export function versionInside(key: string, tag: string, config: ImageConfig): string {
  const { inside } = SERVICE_PINS[key] ?? {};
  const said =
    inside === undefined
      ? tag
      : inside === "label"
        ? config.config?.Labels?.["org.opencontainers.image.version"]
        : "env" in inside
          ? config.config?.Env?.find((each) => each.startsWith(`${inside.env}=`))
          : config.history
              ?.map((step) => step.created_by?.split(`${inside.build}=`)[1])
              .find((value) => value !== undefined);
  const version = /\d+(?:\.\d+)+/.exec(said ?? "")?.[0];
  if (version === undefined)
    throw new Error(`The image of ${key} (${tag}) doesn't say its version.`);
  return version;
}

/**
 * The first reference of `repo` in `source`, a text of pins.ts, with `digest` when given. In the last
 * committed text it has the tag of an image that moves: a tag changed by hand since stands beside the
 * digest of the image it is about to replace.
 */
export function pinnedAs(source: string, repo: string, digest?: string): string | undefined {
  return [...source.matchAll(/"([^"\s]+)@sha256:([0-9a-f]{64})"/g)]
    .filter(([, name = "", hex]) => name.startsWith(`${repo}:`) && hex === (digest ?? hex))
    .map(([, name = "", hex]) => `${name}@sha256:${hex}`)[0];
}

const entry = ({ ref, version }: VersionedPin) =>
  `  {\n    ref: ${JSON.stringify(ref)},\n    version: ${JSON.stringify(version)},\n  },\n`;

/** `source` (earlier-pins.ts) with `pins` on `EARLIER_PINS`, but for those whose digest is there. */
export function addEarlierPins(
  source: string,
  pins: readonly VersionedPin[],
  date: string,
): string {
  const start = source.indexOf("export const EARLIER_PINS");
  const end = source.indexOf("\n];", start) + 1;
  if (start < 0 || end === 0) throw new Error("earlier-pins.ts has no EARLIER_PINS.");
  const list = source.slice(start, end);
  const added = pins.filter(({ ref }) => !list.includes(ref.slice(ref.indexOf("@"))));
  if (added.length === 0) return source;
  return `${source.slice(0, end)}  // Replaced on ${date}.\n${added.map(entry).join("")}${source.slice(end)}`;
}

/** `source` with `pin` in place of `LINE_PINS`' entry of the same image; none there: unchanged. */
export function setLinePin(source: string, pin: VersionedPin): string {
  const start = source.indexOf("export const LINE_PINS");
  const end = source.indexOf("\n];", start);
  if (start < 0 || end < 0) throw new Error("earlier-pins.ts has no LINE_PINS.");
  const at = source.indexOf(`  {\n    ref: "${pin.ref.replace(/:[^:]+@.*$/, "")}:`, start);
  if (at < 0 || at > end) return source;
  return `${source.slice(0, at)}${entry(pin)}${source.slice(source.indexOf("  },\n", at) + 5)}`;
}
