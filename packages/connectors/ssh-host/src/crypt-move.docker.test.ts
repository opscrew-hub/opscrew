/**
 * Docker test for T8106 (`crypt-move.ts`):
 * Starts a real PostgreSQL 17 container on a host data folder, inserts rows into a table, moves
 * the data folder into an encrypted-target mount directory with `renderCryptMoveInScript`, verifies
 * PostgreSQL 17 starts and preserves every row, then moves it back out with
 * `renderCryptMoveOutScript` and verifies PostgreSQL 17 starts and preserves every row.
 *
 * The scripts run as on a server: in a privileged Ubuntu 24.04 container (a server's util-linux and
 * coreutils, not BusyBox's) with its own Docker, so the folders and volumes they move are the ones
 * that Docker mounts, on a real LUKS2 file that the move out closes and removes.
 *
 * Runs only when `OPSCREW_DOCKER_TESTS=1` and a Linux Docker engine is available.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CRYPT_PBKDF_MEMORY_KB } from "./crypt";
import { cryptFilePath, cryptMapperName, cryptMarkerText, cryptMountPoint } from "./crypt-files";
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

/** Ubuntu 24.04 (noble), the servers' release. */
const UBUNTU =
  "ubuntu:24.04@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac";

const MOUNT = cryptMountPoint("shop");
const MAPPER = cryptMapperName("shop");
const LUKS_FILE = cryptFilePath("shop");

const reason = skipReason();
if (reason) {
  console.warn(`[connector-ssh-host] skipping crypt-move.docker.test.ts: ${reason}`);
}

describe.skipIf(reason !== undefined)("crypt-move with PostgreSQL 17 in Docker (T8106)", () => {
  it("moves a PostgreSQL 17 data folder in and out while keeping a table's rows", {
    timeout: 900_000,
  }, () => {
    let pulled = false;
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
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends docker.io docker-compose-v2 iptables ca-certificates cryptsetup-bin dmsetup e2fsprogs util-linux >/dev/null 2>&1
# The unit's own work is crypt.docker.test.ts's: without systemd as PID 1, systemctl only answers.
printf '#!/bin/sh\\nexit 0\\n' > /usr/local/bin/systemctl
chmod 0755 /usr/local/bin/systemctl

# This container's own Docker. Its processes leave the root cgroup first, which cgroup v2 wants
# before containers get controllers of their own.
if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  mkdir -p /sys/fs/cgroup/init
  xargs -rn1 < /sys/fs/cgroup/cgroup.procs > /sys/fs/cgroup/init/cgroup.procs 2>/dev/null || true
  sed -e 's/ / +/g' -e 's/^/+/' < /sys/fs/cgroup/cgroup.controllers > /sys/fs/cgroup/cgroup.subtree_control
fi
dockerd > /tmp/dockerd.log 2>&1 &
LOOP=''
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then tail -n 40 /tmp/dockerd.log >&2; docker ps -a >&2 || true; fi
  docker compose --project-directory /srv/apps/shop down -v >/dev/null 2>&1 || true
  umount ${MOUNT} 2>/dev/null || true
  cryptsetup close ${MAPPER} 2>/dev/null || true
  [ -z "$LOOP" ] || losetup -d "$LOOP" 2>/dev/null || true
}
trap cleanup EXIT
tries=0
until docker info >/dev/null 2>&1; do
  tries=$((tries + 1)); [ "$tries" -lt 60 ] || { echo "dockerd did not start" >&2; exit 1; }
  sleep 1
done
docker pull -q postgres:17-alpine

# The app's encrypted data, as \`apply\` leaves it: a LUKS2 file, opened and mounted with its marker.
mkdir -p /srv/apps/shop /srv/data/shop/db ${MOUNT} "$(dirname ${LUKS_FILE})"
head -c 32 /dev/urandom | base64 > /root/key
fallocate -l 1G ${LUKS_FILE}
LOOP=$(losetup --find --show --nooverlap ${LUKS_FILE})
cryptsetup luksFormat --type luks2 --pbkdf argon2id --pbkdf-memory ${CRYPT_PBKDF_MEMORY_KB} --batch-mode --key-file=- "$LOOP" < /root/key
cryptsetup open --type luks2 --key-file=- "$LOOP" ${MAPPER} < /root/key
mkfs.ext4 -q /dev/mapper/${MAPPER}
mount -o nodev,nosuid /dev/mapper/${MAPPER} ${MOUNT}
mkdir -p ${MOUNT}/volumes/uploads
printf '%s\\n' '${cryptMarkerText("shop")}' > ${MOUNT}/.opscrew-crypt

cp /t/old.yaml /srv/apps/shop/compose.yaml
docker compose --project-directory /srv/apps/shop up -d --wait --wait-timeout 120
docker compose --project-directory /srv/apps/shop exec -T db psql -U postgres -d shop -c "CREATE TABLE items (id int primary key, label text); INSERT INTO items VALUES (1, 'alpha'), (2, 'beta');"
docker compose --project-directory /srv/apps/shop exec -T db sh -c "printf 'named-vol-ok' > /var/lib/uploads/hello.txt"
base64 /t/new.yaml | tr -d '\\n' | sh /t/move-in.sh
ROWS_IN=$(docker compose --project-directory /srv/apps/shop exec -T db psql -U postgres -d shop -tAc "SELECT count(*) FROM items;")
VOL_IN=$(docker compose --project-directory /srv/apps/shop exec -T db cat /var/lib/uploads/hello.txt)
echo "ROWS_IN=$ROWS_IN VOL_IN=$VOL_IN"
[ -f ${MOUNT}/data/db/PG_VERSION ] && [ ! -e /srv/data/shop/db ] && echo "MOVED_IN=yes"
base64 /t/old.yaml | tr -d '\\n' | sh /t/move-out.sh
ROWS_OUT=$(docker compose --project-directory /srv/apps/shop exec -T db psql -U postgres -d shop -tAc "SELECT count(*) FROM items;")
VOL_OUT=$(docker compose --project-directory /srv/apps/shop exec -T db cat /var/lib/uploads/hello.txt)
echo "ROWS_OUT=$ROWS_OUT VOL_OUT=$VOL_OUT"
[ -f /srv/data/shop/db/PG_VERSION ] && [ ! -e ${LUKS_FILE} ] && [ ! -e /dev/mapper/${MAPPER} ] && echo "MOVED_OUT=yes"
`;
      writeFileSync(join(dir, "driver.sh"), driver);
      // Pulled on its own, so its progress is not in the asserted run's output.
      if (spawnSync("docker", ["image", "inspect", UBUNTU], { stdio: "ignore" }).status !== 0) {
        const pull = spawnSync("docker", ["pull", "-q", UBUNTU], { encoding: "utf8" });
        expect(pull.status, pull.stderr).toBe(0);
        pulled = true;
      }
      const run = spawnSync(
        "docker",
        [
          "run",
          "--rm",
          "--privileged",
          // The inner Docker's storage: a volume, since overlayfs can't sit on overlayfs.
          "-v",
          "/var/lib/docker",
          "-v",
          `${dir}:/t:ro`,
          UBUNTU,
          "sh",
          "/t/driver.sh",
        ],
        { encoding: "utf8", timeout: 840_000, maxBuffer: 64 * 1024 * 1024 },
      );
      expect(run.status, `${run.stdout.slice(-3000)}\n${run.stderr.slice(-6000)}`).toBe(0);
      expect(run.stdout).toContain("ROWS_IN=2 VOL_IN=named-vol-ok");
      expect(run.stdout).toContain("MOVED_IN=yes");
      expect(run.stdout).toContain("ROWS_OUT=2 VOL_OUT=named-vol-ok");
      expect(run.stdout).toContain("MOVED_OUT=yes");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (pulled) spawnSync("docker", ["image", "rm", UBUNTU], { stdio: "ignore" });
    }
  });
});
