import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext } from "./__fixtures__/plans";
import { EARLIER_PINS, LINE_PINS } from "./catalog/earlier-pins";
import {
  IMAGES,
  keepNewerPins,
  pinnedVersion,
  renderPortainerStack,
  SERVICE_SPECS,
  serviceImageChanges,
  serviceImagesOf,
  withServiceImages,
} from "./index";
import { portainerTestPlan } from "./portainer-target/__fixtures__/plans";

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const sha = (c: string) => c.repeat(40);

describe("keepNewerPins", () => {
  it("keeps the committed digest of the same tag (a Dependabot update)", () => {
    const committed = `FROM node:24-alpine@${digest("b")} AS build\nFROM node:24-alpine@${digest("b")}\n`;
    const rendered = `FROM node:24-alpine@${digest("a")} AS build\nFROM node:24-alpine@${digest("a")}\n`;
    expect(keepNewerPins(committed, rendered)).toBe(committed);
  });

  it("keeps a higher committed tag, and replaces an older one", () => {
    const rendered = [
      `    image: caddy:2.11.7-alpine@${digest("a")}`,
      `    image: postgres:17.6-alpine@${digest("a")}`,
      `    image: basecamp/kamal-proxy:v0.10.2@${digest("a")}`,
      `    image: cloudflare/cloudflared:2026.5.1@${digest("a")}`,
      "",
    ].join("\n");
    const committed = [
      `    image: caddy:2.11.10-alpine@${digest("b")}`,
      `    image: postgres:17.2-alpine@${digest("b")}`,
      `    image: basecamp/kamal-proxy:v0.10.10@${digest("b")}`,
      `    image: cloudflare/cloudflared:2026.4.0@${digest("b")}`,
      "",
    ].join("\n");
    expect(keepNewerPins(committed, rendered)).toBe(
      [
        `    image: caddy:2.11.10-alpine@${digest("b")}`,
        `    image: postgres:17.6-alpine@${digest("a")}`,
        `    image: basecamp/kamal-proxy:v0.10.10@${digest("b")}`,
        `    image: cloudflare/cloudflared:2026.5.1@${digest("a")}`,
        "",
      ].join("\n"),
    );
  });

  it("keeps the committed major of the images Dependabot keeps on their major", () => {
    // OpsCrew's pins moved to new majors; the committed majors stay, older or newer.
    const rendered = [
      `    image: postgres:18-alpine@${digest("a")}`,
      `    image: caddy:3.0.1-alpine@${digest("a")}`,
      `FROM node:24-alpine@${digest("a")}`,
      `FROM python:4.0-slim@${digest("a")}`,
      `    image: valkey/valkey:9-alpine@${digest("a")}`,
      "",
    ].join("\n");
    const committed = [
      `    image: postgres:17-alpine@${digest("b")}`,
      `    image: caddy:2.11.10-alpine@${digest("b")}`,
      `FROM node:26-alpine@${digest("b")}`,
      `FROM python:3.15-slim@${digest("b")}`,
      // Not one of them: the higher tag wins, as before.
      `    image: valkey/valkey:8-alpine@${digest("b")}`,
      "",
    ].join("\n");
    expect(keepNewerPins(committed, rendered)).toBe(
      [...committed.split("\n").slice(0, 4), ...rendered.split("\n").slice(4)].join("\n"),
    );
    // Within the major the higher tag still wins (Python 3.14 to 3.15 is a minor update).
    expect(
      keepNewerPins(
        `FROM python:3.14-slim@${digest("b")}\n`,
        `FROM python:3.15-slim@${digest("a")}\n`,
      ),
    ).toBe(`FROM python:3.15-slim@${digest("a")}\n`);
  });

  it("keeps the committed minor of the images Dependabot keeps on their minor (Meilisearch)", () => {
    const pin = (tag: string, c: string) => `    image: getmeili/meilisearch:${tag}@${digest(c)}\n`;
    // A new OpsCrew minor, newer or older, leaves the committed one alone.
    expect(keepNewerPins(pin("v1.55.0", "b"), pin("v1.56.0", "a"))).toBe(pin("v1.55.0", "b"));
    expect(keepNewerPins(pin("v1.56.0", "b"), pin("v1.55.0", "a"))).toBe(pin("v1.56.0", "b"));
    // Within the minor the higher patch still wins.
    expect(keepNewerPins(pin("v1.55.0", "b"), pin("v1.55.1", "a"))).toBe(pin("v1.55.1", "a"));
    // Typesense keeps only its major.
    expect(
      keepNewerPins(
        `    image: typesense/typesense:30.2@${digest("b")}\n`,
        `    image: typesense/typesense:30.3@${digest("a")}\n`,
      ),
    ).toBe(`    image: typesense/typesense:30.3@${digest("a")}\n`);
  });

  it("keeps OpsCrew's image when the committed one is another variant or not comparable", () => {
    const rendered = `FROM node:24-alpine@${digest("a")}\nFROM python:3.14-slim@${digest("a")}\n`;
    for (const committed of [
      `FROM node:26-slim@${digest("b")}\nFROM python:3.15-bookworm@${digest("b")}\n`,
      `FROM node:lts-alpine@${digest("b")}\nFROM python:latest@${digest("b")}\n`,
      // Pinned by tag only: nothing to carry over.
      "FROM node:26-alpine\nFROM python:3.15-slim\n",
      "",
    ]) {
      expect(keepNewerPins(committed, rendered)).toBe(rendered);
    }
  });

  it("carries images on registries other than Docker Hub", () => {
    const rendered = `BUILDKIT_SYNTAX=ghcr.io/railwayapp/railpack-frontend:v0.42.0@${digest("a")}\n`;
    const committed = `BUILDKIT_SYNTAX=ghcr.io/railwayapp/railpack-frontend:v0.43.1@${digest("b")}\n`;
    expect(keepNewerPins(committed, rendered)).toBe(committed);
  });

  it("keeps newer action pins and their tag comments", () => {
    const rendered = [
      `      - uses: actions/checkout@${sha("1")} # v7.0.1`,
      `      - uses: docker/build-push-action@${sha("1")} # v7.4.0`,
      `      - uses: buildpacks/github-actions/setup-pack@${sha("1")} # v6.2.0`,
      `      - uses: sigstore/cosign-installer@${sha("1")} # v4.1.2`,
      "",
    ].join("\n");
    const committed = [
      // Same tag, other commit: the committed one stays.
      `      - uses: actions/checkout@${sha("2")} # v7.0.1`,
      // A newer release.
      `      - uses: docker/build-push-action@${sha("2")} # v7.5.0`,
      `      - uses: buildpacks/github-actions/setup-pack@${sha("2")} # v6.10.0`,
      // An older release is replaced.
      `      - uses: sigstore/cosign-installer@${sha("2")} # v4.0.0`,
      "",
    ].join("\n");
    expect(keepNewerPins(committed, rendered)).toBe(
      [
        `      - uses: actions/checkout@${sha("2")} # v7.0.1`,
        `      - uses: docker/build-push-action@${sha("2")} # v7.5.0`,
        `      - uses: buildpacks/github-actions/setup-pack@${sha("2")} # v6.10.0`,
        `      - uses: sigstore/cosign-installer@${sha("1")} # v4.1.2`,
        "",
      ].join("\n"),
    );
  });

  it("keeps an action pinned by commit without a tag comment as OpsCrew renders it", () => {
    const rendered = `      - uses: actions/checkout@${sha("1")} # v7.0.1\n`;
    expect(keepNewerPins(`      - uses: actions/checkout@${sha("2")}\n`, rendered)).toBe(rendered);
    expect(keepNewerPins("      - uses: actions/checkout@v8\n", rendered)).toBe(rendered);
  });

  it("matches each variant of an image on its own", () => {
    const rendered = `FROM node:24-alpine@${digest("a")}\nFROM node:24-slim@${digest("a")}\n`;
    // The higher slim pin must not hide the alpine one Dependabot refreshed, nor the other way round.
    const committed = `FROM node:24-alpine@${digest("b")}\nFROM node:24.3-slim@${digest("c")}\n`;
    expect(keepNewerPins(committed, rendered)).toBe(committed);
    expect(keepNewerPins(`FROM node:24.3-slim@${digest("c")}\n`, rendered)).toBe(
      `FROM node:24-alpine@${digest("a")}\nFROM node:24.3-slim@${digest("c")}\n`,
    );
  });

  it("uses the highest committed pin when the committed file names an image twice", () => {
    const committed = `FROM node:24-alpine@${digest("b")}\nFROM node:24.2-alpine@${digest("c")}\n`;
    const rendered = `FROM node:24-alpine@${digest("a")}\n`;
    expect(keepNewerPins(committed, rendered)).toBe(`FROM node:24.2-alpine@${digest("c")}\n`);
  });

  it("never carries a postgres pin over to pgvector or postgis, while keeping their own committed majors", () => {
    const pgCommitted = `    image: postgres:17-alpine@${digest("b")}\n`;
    const vecRendered = `    image: pgvector/pgvector:0.8.7-pg17-trixie@${digest("a")}\n`;
    const geoRendered = `    image: postgis/postgis:17-3.7-alpine@${digest("a")}\n`;
    expect(keepNewerPins(pgCommitted, vecRendered)).toBe(vecRendered);
    expect(keepNewerPins(pgCommitted, geoRendered)).toBe(geoRendered);
    expect(keepNewerPins(vecRendered, pgCommitted)).toBe(pgCommitted);

    // Within postgis/postgis, committed PG 17 stays if OpsCrew renders PG 18.
    const geo17 = `    image: postgis/postgis:17-3.7-alpine@${digest("b")}\n`;
    const geo18 = `    image: postgis/postgis:18-3.7-alpine@${digest("a")}\n`;
    expect(keepNewerPins(geo17, geo18)).toBe(geo17);
  });
});

/** Each database image a plan can have; `line` is the tag 0.2.18 and the releases before it pinned. */
const DATABASES = [
  {
    image: "postgres",
    line: "postgres:17-alpine",
    newer: "postgres:17.13-alpine",
    major: "postgres:16.15-alpine",
  },
  { image: "mysql", line: "mysql:8.4", newer: "mysql:8.4.14", major: "mysql:9.7.1" },
  { image: "mariadb", line: "mariadb:12.3", newer: "mariadb:12.3.5", major: "mariadb:11.8.9" },
  { image: "mongodb", line: "mongo:8.0", newer: "mongo:8.0.41", major: "mongo:7.0.40" },
  {
    image: "valkey",
    line: "valkey/valkey:8-alpine",
    newer: "valkey/valkey:8.1.14-alpine",
    major: undefined,
  },
  {
    image: "pgvector",
    line: undefined,
    newer: "pgvector/pgvector:1.0.1-pg17-trixie",
    major: "pgvector/pgvector:1.0.1-pg16-trixie",
  },
  {
    image: "postgis",
    line: undefined,
    newer: "postgis/postgis:17-3.8-alpine",
    major: "postgis/postgis:16-3.7-alpine",
  },
] as const;

const repoOf = (ref: string) => ref.slice(0, ref.lastIndexOf(":", ref.indexOf("@")));
const digestOf = (ref: string) => ref.slice(ref.indexOf("@") + 1);
const file = (ref: string) => `services:\n  db:\n    image: ${ref}\n    restart: always\n`;

/** The rule 0.2.18 and the releases before it have for these images: the same or a higher tag stays. */
function earlierRule(committed: string, rendered: string): string {
  const numbers = (ref: string) => (/:v?([\d.]+)/.exec(ref)?.[1] ?? "").split(".").map(Number);
  const [a, b] = [numbers(committed), numbers(rendered)];
  const at = [0, 1, 2, 3].find((i) => (a[i] ?? 0) !== (b[i] ?? 0));
  return at === undefined || (a[at] ?? 0) > (b[at] ?? 0) ? committed : rendered;
}

describe.each(DATABASES)("keepNewerPins for $image", ({ image, line, newer, major }) => {
  const ours = IMAGES[image].ref;
  const tag = ours.slice(0, ours.indexOf("@"));
  const earlier = EARLIER_PINS.map(({ ref }) => ref).filter((ref) => repoOf(ref) === repoOf(ours));
  const older = earlier.filter((ref) => digestOf(ref) !== digestOf(ours));
  /** What `provision` writes over a file with `committed`. */
  const written = (committed: string, rendered: string = ours) =>
    keepNewerPins(file(committed), file(rendered));

  it("leaves our digest under any tag as the repository has it", () => {
    for (const other of [line, newer, `${repoOf(ours)}:latest`, tag]) {
      if (other === undefined) continue;
      expect(written(`${other}@${digestOf(ours)}`)).toBe(file(`${other}@${digestOf(ours)}`));
    }
  });

  it("moves every image an earlier release pinned to ours, whatever tag names it", () => {
    expect(older.length).toBeGreaterThan(0);
    for (const ref of older) {
      expect(written(ref)).toBe(file(ours));
      expect(written(`${tag}@${digestOf(ref)}`)).toBe(file(ours));
    }
  });

  it.runIf(line !== undefined)("keeps an unknown digest of a tag that names our line only", () => {
    expect(written(`${line}@${digest("b")}`)).toBe(file(`${line}@${digest("b")}`));
  });

  it("keeps an unknown digest of our tag", () => {
    expect(written(`${tag}@${digest("b")}`)).toBe(file(`${tag}@${digest("b")}`));
  });

  it("keeps a higher version, and replaces a lower one", () => {
    expect(written(`${newer}@${digest("b")}`)).toBe(file(`${newer}@${digest("b")}`));
    expect(written(ours, `${newer}@${digest("a")}`)).toBe(file(`${newer}@${digest("a")}`));
  });

  it.runIf(major !== undefined)("never crosses the major, up or down", () => {
    const other = `${major}@${digest("b")}`;
    expect(written(other)).toBe(file(other));
    for (const ref of [ours, ...earlier]) expect(written(ref, other)).toBe(file(ref));
  });

  it("is never taken down by an older OpsCrew", () => {
    for (const ref of earlier) expect(earlierRule(ours, ref)).toBe(ours);
  });
});

describe("keepNewerPins for two databases of one image", () => {
  const ours = IMAGES.postgres.ref;
  const two = (a: string, b: string) =>
    `${file(a)}  orders:\n    image: ${b}\n    restart: always\n`;
  const listed = EARLIER_PINS[0]?.ref as string;

  it("takes neither down when one has an image OpsCrew doesn't know", () => {
    const unknown = `postgres:17-alpine@${digest("b")}`;
    for (const other of [listed, ours]) {
      expect(keepNewerPins(two(other, unknown), two(ours, ours))).toBe(two(ours, unknown));
      expect(keepNewerPins(two(unknown, other), two(ours, ours))).toBe(two(unknown, ours));
    }
  });

  it("keeps each on its own major, as a companion beside the app's database can have another", () => {
    const other = `postgres:16.9-alpine@${digest("c")}`;
    for (const database of [listed, ours]) {
      expect(keepNewerPins(two(database, other), two(ours, other))).toBe(two(ours, other));
      expect(keepNewerPins(two(other, database), two(other, ours))).toBe(two(other, ours));
    }
  });

  it("leaves the one the user took to another major there, whatever the other has (#773)", () => {
    const raised = `postgres:18.1-alpine@${digest("c")}`;
    for (const other of [listed, ours]) {
      expect(keepNewerPins(two(raised, other), two(ours, ours))).toBe(two(raised, ours));
      expect(keepNewerPins(two(other, raised), two(ours, ours))).toBe(two(ours, raised));
    }
  });

  it("gives a database no companion's image (#773)", () => {
    const companion = `postgres:17-alpine@${digest("d")}`;
    expect(keepNewerPins(two(listed, companion), two(ours, companion))).toBe(two(ours, companion));
    expect(keepNewerPins(two(companion, listed), two(companion, ours))).toBe(two(companion, ours));
  });

  it("gives each one's jobs its image (#773)", () => {
    const raised = `postgres:18.1-alpine@${digest("c")}`;
    const job = (name: string, ref: string) => `  ${name}:\n    image: ${ref}\n    restart: "no"\n`;
    const all = (db: string, orders: string) =>
      `${two(db, orders)}${job("db-init", db)}${job("snapshot-orders", orders)}${job("drill-orders", orders)}`;
    // The user changed the services' lines only, and the last job is new.
    const committed = `${two(listed, raised)}${job("db-init", listed)}${job("snapshot-orders", listed)}`;
    expect(keepNewerPins(committed, all(ours, ours))).toBe(all(ours, raised));
  });

  it("finds a service the file doesn't have by its image", () => {
    const newer = `postgres:17.13-alpine@${digest("c")}`;
    expect(keepNewerPins(file(newer).replace("db:", "database:"), file(ours))).toBe(file(newer));
  });

  it("moves both when both have an earlier release's", () => {
    expect(keepNewerPins(two(listed, listed), two(ours, ours))).toBe(two(ours, ours));
  });
});

describe("keepNewerPins for an image the user wrote (#773)", () => {
  const ours = IMAGES.postgres.ref;
  const unknown = `@${digest("c")}`;
  const kept = [
    `postgres:17.13-alpine3.23${unknown}`,
    `postgres:17.13-bookworm${unknown}`,
    `postgres:18.1-bookworm${unknown}`,
    `postgres:16.15-bookworm${unknown}`,
    `docker.io/library/postgres:17.13-alpine${unknown}`,
    `docker.io/postgres:18-alpine${unknown}`,
    "docker.io/library/postgres:18.1",
    "postgres:18-alpine",
    "postgres:17.13-alpine",
    "postgres:17-alpine",
    "postgres:17",
    "postgres",
    `postgres${unknown}`,
    `postgres:latest${unknown}`,
  ];

  it.each(kept)("leaves %s as it is", (image) => {
    expect(keepNewerPins(file(image), file(ours))).toBe(file(image));
    expect(serviceImageChanges({ db: image }, { db: image }).moved).toEqual([]);
  });

  it.each([
    [`postgres:17.9-bookworm${unknown}`, "17.9", "17.12"],
    ["postgres:17.9-alpine", "17.9", "17.12"],
    ["docker.io/library/postgres:17.9", "17.9", "17.12"],
    [`postgres:17.12-bookworm${unknown}`, "17.12-bookworm", "17.12-alpine"],
    ["ghcr.io/acme/postgres:18", "ghcr.io/acme/postgres:18", "17.12"],
    ["$DATABASE_IMAGE", "$DATABASE_IMAGE", "17.12"],
  ])("replaces %s, and says so", (image, from, to) => {
    const before = file(image);
    const after = keepNewerPins(before, file(ours));
    expect(after).toBe(file(ours));
    expect(serviceImageChanges(serviceImagesOf(before), serviceImagesOf(after)).moved).toEqual([
      { service: "db", title: "PostgreSQL", from, to },
    ]);
  });

  it("says which image without a full version it keeps", () => {
    for (const image of ["postgres:17-alpine", "postgres", `postgres:17-bookworm${unknown}`]) {
      const { kept: said } = serviceImageChanges({ db: image }, { db: image });
      expect(said).toEqual([{ service: "db", title: "PostgreSQL", image, ours, version: "17.12" }]);
    }
  });
});

describe("withServiceImages", () => {
  const ours = IMAGES.postgres.ref;
  it("gives each service and its jobs the image by its name, and leaves the rest", () => {
    const stack = (db: string, orders: string) =>
      `services:\n  db:\n    image: ${db}\n  orders:\n    image: ${orders}\n  orders-init:\n    image: ${orders}\n  other:\n    image: ${ours}\n`;
    const pins = { db: ours, orders: ours, other: ours };
    expect(withServiceImages(stack(ours, ours), pins, { db: "a:1", orders: "b:2" })).toBe(
      stack("a:1", "b:2"),
    );
    // A stage without the service itself.
    expect(
      withServiceImages(`services:\n  orders-init:\n    image: ${ours}\n`, pins, { orders: "b:2" }),
    ).toBe("services:\n  orders-init:\n    image: b:2\n");
  });
});

describe("keepNewerPins for every catalog image whose major is the user's", () => {
  // The lists name an image as Dependabot does, without its registry (Dragonfly's is its own).
  it("keeps the committed major, whatever registry it comes from", () => {
    for (const { image } of SERVICE_SPECS.filter((spec) => spec.majorLocked)) {
      const ours = IMAGES[image].ref;
      const other = ours
        .replace(/:(v?)(\d+)/, (_, v: string, major: string) => `:${v}${Number(major) - 1}`)
        .replace(/@.*$/, `@${digest("c")}`);
      expect(other).not.toBe(ours);
      expect(keepNewerPins(file(other), file(ours))).toBe(file(other));
    }
  });
});

describe("the versions inside the images", () => {
  it("has each earlier image once, with the version its tag starts, and provision moves it", () => {
    const refs = EARLIER_PINS.map(({ ref }) => ref);
    expect(new Set(refs.map(digestOf)).size).toBe(refs.length);
    for (const { ref, version } of EARLIER_PINS) {
      const tag = /:v?([\d.]+)[^:@]*@sha256:[0-9a-f]{64}$/.exec(ref)?.[1];
      if (repoOf(ref) !== "pgvector/pgvector") {
        expect(`${version}.`.startsWith(`${tag}.`), ref).toBe(true);
      }
      const ours = Object.values(IMAGES).find((pin) => repoOf(pin.ref) === repoOf(ref))?.ref ?? "";
      const same = digestOf(ours) === digestOf(ref);
      expect(keepNewerPins(file(ref), file(ours)), ref).toBe(file(same ? ref : ours));
    }
  });

  it("knows the version of each of today's pins whose tag names a line only", () => {
    // Typesense's versions have two numbers.
    const lines = SERVICE_SPECS.filter(
      (spec) => spec.kind !== "typesense" && pinnedVersion(spec) === spec.defaultVersion,
    ).map((spec) => IMAGES[spec.image].ref);
    expect(LINE_PINS.map(({ ref }) => ref).sort()).toEqual(
      [...lines, IMAGES.pgvector.ref, IMAGES.postgis.ref].sort(),
    );
  });
});

describe("serviceImagesOf", () => {
  it("has the services that keep running, without the jobs on a database's image", () => {
    const ref = IMAGES.postgres.ref;
    const plan = DeployPlanSchema.parse({
      ...portainerTestPlan({ postgres: true }),
      snapshots: { schedule: { every: "6h", keep: 2 }, drills: { schedule: "weekly" } },
    });
    const stack = renderPortainerStack(plan, testContext()).content;
    expect(stack.split(ref).length).toBeGreaterThan(3);
    const images = Object.entries(serviceImagesOf(stack));
    expect(images.filter(([, image]) => image === ref)).toEqual([["db", ref]]);
  });

  it("leaves out a Swarm's one-time and scheduled copies", () => {
    const service = (condition: string) => ({
      image: IMAGES.mysql.ref,
      deploy: { restart_policy: { condition } },
    });
    const stack = JSON.stringify({
      services: { db: service("any"), setup: service("none"), copies: service("on-failure") },
    });
    expect(serviceImagesOf(stack)).toEqual({ db: IMAGES.mysql.ref });
  });

  it("is empty for a text that is no Compose file", () => {
    for (const text of ["", "a: [", "name: deploy\n", "services: 3\n", "services:\n  db:\n"]) {
      expect(serviceImagesOf(text)).toEqual({});
    }
  });
});

describe("serviceImageChanges", () => {
  const was = (repo: string) => EARLIER_PINS.find(({ ref }) => repoOf(ref) === repo)?.ref as string;
  const unknown = `postgres:17-alpine@${digest("b")}`;
  const changes = (before: string, after: string) =>
    serviceImageChanges({ db: before }, { db: after });

  it("names the versions inside, from the lists or the tag", () => {
    const moved = (before: string, after: string) => changes(before, after).moved;
    expect(moved(was("postgres"), IMAGES.postgres.ref)).toEqual([
      { service: "db", title: "PostgreSQL", from: "17.11", to: "17.12" },
    ]);
    expect(moved(was("rabbitmq"), IMAGES.rabbitmq.ref)).toEqual([
      { service: "db", title: "RabbitMQ", from: "4.3.7", to: "4.3.9" },
    ]);
    expect(moved(`postgres:17.9-alpine@${digest("b")}`, IMAGES.postgres.ref)).toEqual([
      { service: "db", title: "PostgreSQL", from: "17.9", to: "17.12" },
    ]);
  });

  it("names an extension with its own version, and when that changes", () => {
    expect(changes(was("pgvector/pgvector"), IMAGES.pgvector.ref).moved).toEqual([
      {
        service: "db",
        title: "PostgreSQL",
        from: "17.12 with pgvector 0.8.7",
        to: "17.12 with pgvector 1.0.0",
        extension: "pgvector",
      },
    ]);
    expect(changes(was("postgis/postgis"), IMAGES.postgis.ref).moved).toEqual([
      {
        service: "db",
        title: "PostgreSQL",
        from: "17.12 with PostGIS 3.7",
        to: "17.12 with PostGIS 3.7",
      },
    ]);
  });

  it("names a database kept on an image OpsCrew doesn't know, and no other kept one", () => {
    expect(changes(unknown, unknown)).toEqual({
      moved: [],
      kept: [
        {
          service: "db",
          title: "PostgreSQL",
          image: unknown,
          ours: IMAGES.postgres.ref,
          version: "17.12",
        },
      ],
    });
    for (const same of [
      IMAGES.postgres.ref,
      `postgres:17-alpine@${digestOf(IMAGES.postgres.ref)}`,
      `postgres:17.13-alpine@${digest("b")}`,
      `postgres:17.12-alpine@${digest("b")}`,
      `postgres:16-alpine@${digest("b")}`,
      `caddy:2-alpine@${digest("b")}`,
    ]) {
      expect(changes(same, same), same).toEqual({ moved: [], kept: [] });
    }
  });

  it("names a database that gets an extension's image", () => {
    expect(changes(IMAGES.postgres.ref, IMAGES.pgvector.ref).moved).toEqual([
      { service: "db", title: "PostgreSQL", from: "17.12", to: "17.12 with pgvector 1.0.0" },
    ]);
  });

  it("says nothing of a new service, a removed one or a change of the tag only", () => {
    const ours = IMAGES.postgres.ref;
    const none = { moved: [], kept: [] };
    expect(serviceImageChanges({}, { db: ours })).toEqual(none);
    expect(serviceImageChanges({ db: ours }, {})).toEqual(none);
    expect(changes(`postgres:17-alpine@${digestOf(ours)}`, ours)).toEqual(none);
    expect(changes(`caddy:2.10.0@${digest("a")}`, `caddy:2.11.7@${digest("b")}`)).toEqual(none);
  });
});
