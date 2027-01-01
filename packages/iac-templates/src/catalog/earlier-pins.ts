/**
 * The versions inside the catalog's images, by digest: those earlier releases of OpsCrew pinned, and
 * those of today's pins whose tag names a release line only. Data, without an import, so a script can
 * read and write it.
 */

/** An image as `pins.ts` pins or pinned it, with the version of the service inside. */
export interface VersionedPin {
  ref: string;
  /** The service's own version: PostgreSQL's for pgvector and PostGIS, whose tags don't show it. */
  version: string;
}

/**
 * Every image of the catalog's services that a release of OpsCrew pinned and a later one replaced,
 * read from the release tags (`git show v0.2.18:packages/iac-templates/src/pins.ts`). A repository
 * that still has one never got a newer image by itself, so `provision` writes this release's
 * (`keepNewerPins`). Before an image in `pins.ts` moves to another digest or tag, add the one it has
 * here (docs/releasing.md, "Refresh the pins"). Nothing looks for newer ones of these.
 */
export const EARLIER_PINS: readonly VersionedPin[] = [
  // 0.1.1 to 0.2.17.
  {
    ref: "postgres:17-alpine@sha256:eee6c6e1b0894fa4fe0075eb054af9fd1cf39a35321c2d4110626cfe506411fb",
    version: "17.11",
  },
  {
    ref: "mysql:8.4@sha256:76f0358884cb92d9a086d24e5671c38048d3fef40f2588703d73eb55392d6b69",
    version: "8.4.13",
  },
  {
    ref: "mariadb:12.3@sha256:99c125f103f5d081ebbc9ffe064e63daf7f688ac33a5f7f29af2d7260a96debf",
    version: "12.3.3",
  },
  {
    ref: "mongo:8.0@sha256:4a4ab5d4834207389e0d7270fac988e21ffedccecba77991a552f755df229907",
    version: "8.0.34",
  },
  {
    ref: "valkey/valkey:8-alpine@sha256:081c2f5cb575efc901aa80ff9cdbd1ec6a301682fd35e1ebb4b0990a4a4a8507",
    version: "8.1.10",
  },
  {
    ref: "redis:8.10.2-alpine@sha256:0bf6577d7774e592b29d093e3ac9390eb91e13d72c21e506afce736de5e0eeb0",
    version: "8.10.2",
  },
  {
    ref: "docker.dragonflydb.io/dragonflydb/dragonfly:v2.0.2@sha256:061f00b201b58e12f974e4e96c761a881ee1c05e9d8ee967466a604b7299753b",
    version: "2.0.2",
  },
  {
    ref: "rabbitmq:4.3@sha256:e0de43dbe7267e01284ea7d1b6fd8d1f92471dd9db7536c40ad7e9afb5284f6f",
    version: "4.3.7",
  },
  {
    ref: "nats:2.15-alpine@sha256:7ae34c25dfd6fe2e01c6483eabef20d796690fdcac6c4d94ca780a6cf9877fde",
    version: "2.15.1",
  },
  {
    ref: "apache/kafka:4.3.1@sha256:77e3df9054047a88b520d0cc46e16696d3b22022e1d580aeccd2632df6532837",
    version: "4.3.1",
  },
  {
    ref: "redpandadata/redpanda:v26.2.5@sha256:badca2d958f81da675c3055a9ecb6ebb590325582bcf16936148ffd65e96e920",
    version: "26.2.5",
  },
  {
    ref: "opensearchproject/opensearch:3.9.0@sha256:adfa61f85025d06b4aeb562e7e74fde7e31c437039c93c3862c17e9acebd6c7c",
    version: "3.9.0",
  },
  {
    ref: "elasticsearch:9.5.5@sha256:33cae13fc18ef105e960cdd32327d402fbd7c6d4376c0b879ad703ee289d45d8",
    version: "9.5.5",
  },
  {
    ref: "getmeili/meilisearch:v1.55.0@sha256:ff546679970126f8822e15d1b6a06bfbff1f2ce2e43f810cfb5258012f92de5c",
    version: "1.55.0",
  },
  {
    ref: "clickhouse:26.3@sha256:74ea7dc439d751248b2691a3d865af36ea5f2f16f28e0e6e2c8061224be147dd",
    version: "26.3.52.9",
  },
  // 0.2.12 to 0.2.14, and PostGIS to 0.2.17.
  {
    ref: "pgvector/pgvector:0.8.7-pg17-trixie@sha256:89947206f52eac3a9df9b663df7e76987cbdc623be6576b3a524953d568700d7",
    version: "17.12",
  },
  {
    ref: "postgis/postgis:17-3.7-alpine@sha256:357cbb8c459016596cd49539037c099128ff5bb07e382df283c5acb026c63d5a",
    version: "17.12",
  },
  // 0.2.18: the same images as now, under the tag of their release line.
  {
    ref: "postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325",
    version: "17.12",
  },
  {
    ref: "mysql:8.4@sha256:40cbe63f35f4ebcf8261d4bf3eceabce8a7d0043fef38b36315206a0c91a60ea",
    version: "8.4.13.1",
  },
  {
    ref: "mariadb:12.3@sha256:b34e1f2b9d369e43e98f3345357ad009bbbe05ccba97c83f1ee616b6f614d021",
    version: "12.3.4",
  },
  {
    ref: "mongo:8.0@sha256:409c6c0c62512e19f2b24460e17d5114ed147d555ef4b782d72c902cb816c81c",
    version: "8.0.40",
  },
  {
    ref: "valkey/valkey:8-alpine@sha256:082126f460d612af52b7266ca1b20e870a2f03487c680fabd1d6c053f6d2d6b1",
    version: "8.1.13",
  },
];

/** The version inside each of today's pins whose tag names only its release line, or not the service's. */
export const LINE_PINS: readonly VersionedPin[] = [
  {
    ref: "pgvector/pgvector:1.0.0-pg17-trixie@sha256:5b07d56d9dff59b4dcfa6bb385f1870c9c4a2f30389bab4444e8d361e0739061",
    version: "17.12",
  },
  {
    ref: "postgis/postgis:17-3.7-alpine@sha256:5e7de529a138ed368638dc22552de7e7de948789dee397ddf54587f64e4dedf0",
    version: "17.12",
  },
  {
    ref: "rabbitmq:4.3@sha256:c753a7f0ff877ef3239894284932331d120dc09845b02c452408dd3ce49c2a17",
    version: "4.3.9",
  },
  {
    ref: "nats:2.15-alpine@sha256:fa092d225d8f01cf6a2e8dd0cb51f2dc9457a4cabc47996c18eb1c0bd79aa523",
    version: "2.15.4",
  },
  {
    ref: "clickhouse:26.3@sha256:d27ad63880a9959939df2995f2172bfc7dbdd3ec25a77eef0ca1c88630e1c9a3",
    version: "26.3.77.6",
  },
  {
    ref: "neo4j:2026.09-community@sha256:d6269a020149934597c8c3df926d080a612796dbbb48861ca9d5b1109cabf0d8",
    version: "2026.09.0",
  },
];

/**
 * The stock PostgreSQL images earlier releases pinned, oldest first. Databases set up then can still run
 * them, and adding `vector` to such a database accepts them as OpsCrew's own. The last one can be
 * the image of today's pin under another tag.
 */
export const EARLIER_POSTGRES_PINS: readonly string[] = EARLIER_PINS.map(({ ref }) => ref).filter(
  (ref) => ref.startsWith("postgres:"),
);

/** The pgvector images earlier releases pinned: a database whose server was rebuilt then runs one. */
export const EARLIER_PGVECTOR_PINS: readonly string[] = EARLIER_PINS.map(({ ref }) => ref).filter(
  (ref) => ref.startsWith("pgvector/pgvector:"),
);
