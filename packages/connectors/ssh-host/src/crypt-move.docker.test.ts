/**
 * Docker test for T8106 (`crypt-move.ts`):
 * Starts a real PostgreSQL 17 container on a host data folder, inserts rows into a table, moves
 * the data folder into an encrypted-target mount directory with `renderCryptMoveInScript`, verifies
 * PostgreSQL 17 starts and preserves every row, then moves it back out with
 * `renderCryptMoveOutScript` and verifies PostgreSQL 17 starts and preserves every row.
 *
 * Runs only when `OPSCREW_DOCKER_TESTS=1` and a Linux Docker engine is available.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cryptMarkerText } from "./crypt-files";
import {
  planCryptMoveIn,
  planCryptMoveOut,
  renderCryptMoveInScript,
  renderCryptMoveOutScript,
} from "./crypt-move";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  return info.status === 0 && info.stdout.trim() === "linux"
    ? undefined
    : "no Docker engine for Linux containers is running";
}

const reason = skipReason();
if (reason) {
  console.warn(`[connector-ssh-host] skipping crypt-move.docker.test.ts: ${reason}`);
}

describe.skipIf(reason !== undefined)("crypt-move with PostgreSQL 17 in Docker (T8106)", () => {
  it("moves a PostgreSQL 17 data folder in and out while keeping a table's rows", {
    timeout: 300_000,
  }, () => {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-pg-move-"));
    try {
      const pgCompose = (hostDir: string, encrypted: boolean) => `services:
  db:
    image: postgres:17-alpine
    environment:
      POSTGRES_PASSWORD: test-only-password
      POSTGRES_DB: shop
    volumes:
      - ${hostDir}:/var/lib/postgresql/data
      - uploads:/var/lib/uploads
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d shop"]
      interval: 2s
      timeout: 5s
      retries: 30
volumes:
  uploads:${
    encrypted
      ? `
    name: shop_crypt_uploads
    driver: local
    driver_opts:
      type: none
      o: bind
      device: /srv/crypt/shop/volumes/uploads`
      : " {}"
  }
`;
      const oldCompose = pgCompose("/srv/data/shop/db", false);
      const newCompose = pgCompose("/srv/crypt/shop/data/db", true);
      const { plan: inPlan } = planCryptMoveIn({
        app: "shop",
        backing: "file",
        items: [
          {
            kind: "data",
            name: "db",
            sourcePath: "/srv/data/shop/db",
            destPath: "/srv/crypt/shop/data/db",
            bytes: 1024,
          },
          {
            kind: "volume",
            name: "uploads",
            sourcePath: "/var/lib/docker/volumes/shop_uploads/_data",
            destPath: "/srv/crypt/shop/volumes/uploads",
            dockerVolume: "shop_uploads",
            bytes: 32,
          },
        ],
        composeYaml: newCompose,
      });
      const { plan: outPlan } = planCryptMoveOut({
        app: "shop",
        backing: "file",
        items: [
          {
            kind: "data",
            name: "db",
            sourcePath: "/srv/crypt/shop/data/db",
            destPath: "/srv/data/shop/db",
            bytes: 1024,
          },
          {
            kind: "volume",
            name: "uploads",
            sourcePath: "/srv/crypt/shop/volumes/uploads",
            destPath: "/var/lib/docker/volumes/shop_uploads/_data",
            dockerVolume: "shop_crypt_uploads",
            bytes: 32,
          },
        ],
        composeYaml: oldCompose,
      });

      writeFileSync(join(dir, "old.yaml"), oldCompose);
      writeFileSync(join(dir, "new.yaml"), newCompose);
      writeFileSync(join(dir, "move-in.sh"), renderCryptMoveInScript(inPlan));
      writeFileSync(join(dir, "move-out.sh"), renderCryptMoveOutScript(outPlan));

      const driver = `set -eu
mkdir -p /srv/apps/shop /srv/data/shop/db /srv/crypt/shop /srv/crypt/shop/volumes/uploads
printf '%s\\n' '${cryptMarkerText("shop")}' > /srv/crypt/shop/.opscrew-crypt
cp /t/old.yaml /srv/apps/shop/compose.yaml
docker compose --project-directory /srv/apps/shop up -d --wait --wait-timeout 120
docker compose --project-directory /srv/apps/shop exec -T db psql -U postgres -d shop -c "CREATE TABLE items (id int primary key, label text); INSERT INTO items VALUES (1, 'alpha'), (2, 'beta');"
docker compose --project-directory /srv/apps/shop exec -T db sh -c "printf 'named-vol-ok' > /var/lib/uploads/hello.txt"
base64 /t/new.yaml | tr -d '\\n' | sh /t/move-in.sh
ROWS_IN=$(docker compose --project-directory /srv/apps/shop exec -T db psql -U postgres -d shop -tAc "SELECT count(*) FROM items;")
VOL_IN=$(docker compose --project-directory /srv/apps/shop exec -T db cat /var/lib/uploads/hello.txt)
echo "ROWS_IN=$ROWS_IN VOL_IN=$VOL_IN"
base64 /t/old.yaml | tr -d '\\n' | sh /t/move-out.sh
ROWS_OUT=$(docker compose --project-directory /srv/apps/shop exec -T db psql -U postgres -d shop -tAc "SELECT count(*) FROM items;")
VOL_OUT=$(docker compose --project-directory /srv/apps/shop exec -T db cat /var/lib/uploads/hello.txt)
echo "ROWS_OUT=$ROWS_OUT VOL_OUT=$VOL_OUT"
docker compose --project-directory /srv/apps/shop down -v
`;
      writeFileSync(join(dir, "driver.sh"), driver);
      const run = spawnSync(
        "docker",
        [
          "run",
          "--rm",
          "-v",
          "/var/run/docker.sock:/var/run/docker.sock",
          "-v",
          `${dir}:/t:ro`,
          "docker:27-cli",
          "sh",
          "/t/driver.sh",
        ],
        { encoding: "utf8" },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("ROWS_IN=2 VOL_IN=named-vol-ok");
      expect(run.stdout).toContain("ROWS_OUT=2 VOL_OUT=named-vol-ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
