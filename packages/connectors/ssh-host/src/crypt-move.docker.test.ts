/**
 * Docker test for T8106 (`crypt-move.ts`):
 * Starts a real PostgreSQL 17 container on a host data folder, inserts rows into a table, moves
 * the data folder into an encrypted-target mount directory with `renderCryptMoveInScript`, verifies
 * PostgreSQL 17 starts and preserves every row, then moves it back out with
 * `renderCryptMoveOutScript` and verifies PostgreSQL 17 starts and preserves every row. Each move is
 * killed on the way first (#536): both half way through the database's copy, and the move out once
 * more after it switched the app over. The app runs on and writes a row before each next run. The
 * app's own proxy is in front, and sends its requests to `shop-app-2`, as after a deploy: it has to
 * find the app after every move, and the next deploy has to work.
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
import {
  cryptFilePath,
  cryptLockPath,
  cryptMapperName,
  cryptMarkerText,
  cryptMountPoint,
} from "./crypt-files";
import {
  type CryptMoveItem,
  cryptMoveInput,
  planCryptMoveIn,
  planCryptMoveOut,
  renderCryptMoveInScript,
  renderCryptMoveInventoryScript,
  renderCryptMoveOutScript,
} from "./crypt-move";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  return info.status === 0 && info.stdout.trim() === "linux"
    ? undefined
    : "no Docker engine for Linux containers is running";
}

/** The pinned images of an app's proxy and, for an app that answers, of BusyBox. */
const KAMAL_PROXY =
  "basecamp/kamal-proxy:v0.10.5@sha256:c148dadc4ff3dd24059421f0daa437c0aa2c963a3c532d205f989714cc4ee881";
const BUSYBOX = "busybox:1.37";

/** Ubuntu 24.04 (noble), the servers' release. */
const UBUNTU =
  "ubuntu:24.04@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac";

const MOUNT = cryptMountPoint("shop");
const MAPPER = cryptMapperName("shop");
const LUKS_FILE = cryptFilePath("shop");

/** On the driver's stderr, what follows is Docker's own state and log. */
const DOCKER_STATE = "--- docker ---";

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
  app:
    image: ${BUSYBOX}
    command: ["sh", "-c", "mkdir -p /www && echo served > /www/index.html && exec httpd -f -p 3000 -h /www"]
    # As the first process of a container, httpd ignores the usual signal: 120 seconds for each stop.
    stop_signal: SIGKILL
  app-proxy:
    image: ${KAMAL_PROXY}
    volumes:
      - kamal-proxy-config:/home/kamal-proxy/.config/kamal-proxy
volumes:
  kamal-proxy-config: {}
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
      // The two versions' `snapshot.sh`, by what `resume` does with the hold.
      const oldScript = "rm -f .snapshots/.held && echo resumed\n";
      const newScript = "echo 'merge the pull request first' >&2; exit 1\n";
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
        snapshotScript: newScript,
      });
      const outItems: CryptMoveItem[] = [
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
      ];
      const moveOut = (items: CryptMoveItem[]) =>
        renderCryptMoveOutScript(
          planCryptMoveOut({
            app: "shop",
            backing: "file",
            items,
            composeYaml: oldCompose,
            snapshotScript: oldScript,
          }).plan,
        );

      // The move is taken back: this database is never healthy.
      const badCompose = newCompose.replace(/test: .*\n/, 'test: ["CMD", "false"]\n');
      const badNew = badCompose.replace("retries: 30", "retries: 2");
      const bad = planCryptMoveIn({
        app: "shop",
        backing: "file",
        items: inPlan.items,
        composeYaml: badNew,
        snapshotScript: newScript,
      });
      // What each move reads on standard input.
      for (const [name, composeYaml, snapshotScript] of [
        ["bad", badNew, newScript],
        ["new", newCompose, newScript],
        ["old", oldCompose, oldScript],
      ] as const) {
        writeFileSync(join(dir, `${name}.in`), cryptMoveInput({ composeYaml, snapshotScript }));
      }
      writeFileSync(join(dir, "old-snapshot.sh"), oldScript);
      writeFileSync(join(dir, "bad-in.sh"), renderCryptMoveInScript(bad.plan));
      writeFileSync(join(dir, "old.yaml"), oldCompose);
      writeFileSync(join(dir, "move-in.sh"), renderCryptMoveInScript(inPlan));
      writeFileSync(join(dir, "move-out.sh"), moveOut(outItems));
      // What the inventory makes of the volume's copies once the app was switched to the disk.
      const older = outItems.map((item) => ({ ...item, finish: true as const }));
      writeFileSync(join(dir, "finish-out.sh"), moveOut(older));
      for (const side of ["in", "out"] as const) {
        writeFileSync(join(dir, `see-${side}.sh`), renderCryptMoveInventoryScript("shop", side));
      }

      const driver = `set -eu
# Every command with its line, for the message of a run that fails.
exec 9> /tmp/trace
BASH_XTRACEFD=9
PS4='line $LINENO: '
set -x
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
  set +x
  if [ "$status" -ne 0 ]; then
    {
      echo "driver.sh ended with $status after:"
      tail -n 8 /tmp/trace
      echo '${DOCKER_STATE}'
      docker ps -a || true
      tail -n 40 /tmp/dockerd.log
    } >&2
  fi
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
docker pull -q ${BUSYBOX}
docker pull -q ${KAMAL_PROXY}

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

# Commands that kill the move that runs them, once, where a file in /stop asks for it: with all it
# runs (its process group), as a restarted server does. A move that loses only its first shell goes on.
mkdir -p /stop/bin
cat > /stop/bin/cp <<'STOP'
#!/bin/sh
case "$*" in
  "-a "*"/db/. "*)
    if [ -f /stop/copy ]; then
      rm /stop/copy
      /usr/bin/cp -a "$2/base" "$3/"
      kill -9 "-$(cat /stop/pid)"
      exit 137
    fi ;;
esac
exec /usr/bin/cp "$@"
STOP
cat > /stop/bin/docker <<'STOP'
#!/bin/sh
case "$*" in
  *" up "*)
    if [ -f /stop/start ]; then
      rm /stop/start
      kill -9 "-$(cat /stop/pid)"
      exit 137
    fi ;;
esac
exec /usr/bin/docker "$@"
STOP
chmod 0755 /stop/bin/cp /stop/bin/docker
# cut <script> <its input> <copy|start>: the move is killed there.
cut_move() {
  { echo 'echo $$ > /stop/pid'; sed 's|^PATH=|PATH=/stop/bin:|' "/t/$1"; } > /stop/move.sh
  : > "/stop/$3"
  if setsid -w sh /stop/move.sh < "/t/$2"; then echo "$1 was not cut" >&2; exit 1; fi
  [ ! -e "/stop/$3" ] || { echo "$1 never came to its $3" >&2; exit 1; }
  # A move holds both locks to its end, and taking one back takes longer than this.
  flock -w 2 /srv/apps/shop/.start.lock flock -w 2 ${cryptLockPath("shop")} true || { echo "$1 went on after it was cut" >&2; exit 1; }
}
# see <name> <in|out>: what the inventory says of the interrupted move.
see() {
  sh "/t/see-$2.sh" | { grep -E '^(marker|stale|finish)' || true; } | tr '\\t' ' ' | sed "s/^/$1: /"
}
app() {
  docker compose --project-directory /srv/apps/shop "$@"
}
# reach <name>: a request through the app's proxy.
reach() {
  tries=0
  until [ "$(app exec -T db wget -q -T 3 -O - http://app-proxy/ 2>/dev/null)" = served ]; do
    tries=$((tries + 1)); [ "$tries" -lt 20 ] || { echo "$1: the proxy found no app" >&2; app logs app-proxy >&2; exit 1; }
    sleep 1
  done
  echo "REACHED $1 $(docker ps --filter label=com.docker.compose.service=app --format '{{.Names}}')"
}
# roll: a deploy starts a second copy, sends the requests there and removes the first.
roll() {
  old=$(docker ps --filter label=com.docker.compose.service=app --format '{{.Names}}')
  app up -d --no-deps --no-recreate --scale app=2 app
  new=$(docker ps --filter label=com.docker.compose.service=app --format '{{.Names}}' | grep -vxF "$old")
  app exec -T app-proxy kamal-proxy deploy shop --target "$new:3000" --health-check-path /
  docker rm -f "$old"
}
add_row() {
  app up -d --wait --wait-timeout 120
  app exec -T db psql -U postgres -d shop -c "INSERT INTO items VALUES ($1, 'written since');"
}

# script <name>: which snapshot.sh is in the app's folder, whose it is, and what \`resume\` does.
script() {
  echo "SCRIPT $1 $(stat -c %U:%a /srv/apps/shop/snapshot.sh) $(su deploy -s /bin/sh -c 'cd /srv/apps/shop && sh snapshot.sh resume' 2>&1 || true)"
}

useradd --create-home deploy
# upload <name>: whether the deploy user can put its compose.yaml over the one there.
upload() {
  if su deploy -s /bin/sh -c 'cat /srv/upload.yaml > /srv/apps/shop/compose.yaml' 2>/dev/null; then echo "UPLOAD $1 yes"; else echo "UPLOAD $1 no"; fi
}
cp /t/old.yaml /srv/upload.yaml && chmod 0644 /srv/upload.yaml
chown deploy:deploy /srv/apps/shop
cp /t/old-snapshot.sh /srv/apps/shop/snapshot.sh
chown deploy:deploy /srv/apps/shop/snapshot.sh
chmod 0600 /srv/apps/shop/snapshot.sh
cp /t/old.yaml /srv/apps/shop/compose.yaml
chown deploy:deploy /srv/apps/shop/compose.yaml
docker compose --project-directory /srv/apps/shop up -d --wait --wait-timeout 120
docker compose --project-directory /srv/apps/shop exec -T db psql -U postgres -d shop -c "CREATE TABLE items (id int primary key, label text); INSERT INTO items VALUES (1, 'alpha'), (2, 'beta');"
docker compose --project-directory /srv/apps/shop exec -T db sh -c "printf 'named-vol-ok' > /var/lib/uploads/hello.txt"
app exec -T app-proxy kamal-proxy deploy shop --target shop-app-1:3000 --health-check-path /
roll
reach BEFORE
if sh /t/bad-in.sh < /t/bad.in; then echo "the bad move went through" >&2; exit 1; fi
reach TAKEN_BACK
[ ! -e /srv/apps/shop/.snapshots/.held ] && echo "NOT_HELD=yes"
script TAKEN_BACK
upload TAKEN_BACK
roll
cut_move move-in.sh new.in copy
see CUT_IN out
add_row 3
sh /t/move-in.sh < /t/new.in
ROWS_IN=$(docker compose --project-directory /srv/apps/shop exec -T db psql -U postgres -d shop -tAc "SELECT count(*) FROM items;")
VOL_IN=$(docker compose --project-directory /srv/apps/shop exec -T db cat /var/lib/uploads/hello.txt)
echo "ROWS_IN=$ROWS_IN VOL_IN=$VOL_IN"
[ -f ${MOUNT}/data/db/PG_VERSION ] && [ ! -e /srv/data/shop/db ] && echo "MOVED_IN=yes"
reach MOVED_IN
script MOVED_IN
upload MOVED_IN
echo "HELD $(cut -d ' ' -f 1 /srv/apps/shop/.snapshots/.held)"
# Below the volume, where a deploy looks while it is locked.
mkdir /mnt/below && mount --bind "$(dirname ${MOUNT})" /mnt/below
echo "HELD_BELOW $(cat /mnt/below/shop/snapshots/.held)"
if touch /mnt/below/shop/file 2>/dev/null; then echo "the mount point can be written" >&2; exit 1; fi
umount /mnt/below
roll
reach DEPLOYED
cut_move move-out.sh old.in copy
see CUT_OUT in
add_row 4
cut_move move-out.sh old.in start
see CUT_SWITCHED out
add_row 5
sh /t/finish-out.sh < /t/old.in
ROWS_OUT=$(docker compose --project-directory /srv/apps/shop exec -T db psql -U postgres -d shop -tAc "SELECT count(*) FROM items;")
VOL_OUT=$(docker compose --project-directory /srv/apps/shop exec -T db cat /var/lib/uploads/hello.txt)
echo "ROWS_OUT=$ROWS_OUT VOL_OUT=$VOL_OUT"
[ -f /srv/data/shop/db/PG_VERSION ] && [ ! -e ${LUKS_FILE} ] && [ ! -e /dev/mapper/${MAPPER} ] && [ ! -e /srv/apps/shop/.crypt-move ] && [ ! -e ${MOUNT} ] && [ ! -e /srv/apps/shop/.snapshots/.held ] && echo "MOVED_OUT=yes"
reach MOVED_OUT
script MOVED_OUT
upload MOVED_OUT
echo "OWNERS $(stat -c %U /srv/apps/shop/.snapshots /srv/apps/shop/.start.lock | sort -u)"
roll
reach DEPLOYED_OUT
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
          "bash",
          "/t/driver.sh",
        ],
        { encoding: "utf8", timeout: 840_000, maxBuffer: 64 * 1024 * 1024 },
      );
      // Docker's log is long: cut on its own, it leaves what the scripts said.
      const [said = "", docker = ""] = run.stderr.split(DOCKER_STATE);
      expect(
        run.status,
        [run.stdout.slice(-3000), said.slice(-6000), docker.slice(-4000)].join("\n"),
      ).toBe(0);
      // Half a copy each time, in the place the data was to go to.
      expect(run.stdout).toContain("CUT_IN: marker in copying");
      expect(run.stdout).toContain("CUT_IN: stale /srv/crypt/shop/data/db partial");
      expect(run.stdout).toContain("CUT_OUT: marker out copying");
      expect(run.stdout).toContain("CUT_OUT: stale /srv/data/shop/db partial");
      // Then the older of two whole ones.
      expect(run.stdout).toContain("CUT_SWITCHED: marker out switching");
      expect(run.stdout).toContain("CUT_SWITCHED: stale /srv/crypt/shop/data/db old");
      expect(run.stdout).toContain("CUT_SWITCHED: finish /srv/crypt/shop/data/db");
      expect(run.stdout).toContain("ROWS_IN=3 VOL_IN=named-vol-ok");
      expect(run.stdout).toContain("MOVED_IN=yes");
      expect(run.stdout.match(/^REACHED .*$/gm)).toEqual([
        "REACHED BEFORE shop-app-2",
        "REACHED TAKEN_BACK shop-app-1",
        "REACHED MOVED_IN shop-app-1",
        "REACHED DEPLOYED shop-app-2",
        "REACHED MOVED_OUT shop-app-1",
        "REACHED DEPLOYED_OUT shop-app-2",
      ]);
      // The one that ends no hold came and went with the data, for the deploy user to run.
      expect(run.stdout.match(/^SCRIPT .*$/gm)).toEqual([
        "SCRIPT TAKEN_BACK deploy:600 resumed",
        "SCRIPT MOVED_IN deploy:600 merge the pull request first",
        "SCRIPT MOVED_OUT deploy:600 resumed",
      ]);
      // An older version's upload that has passed its checks already still can't land after the
      // move in; the encrypted plan's takes the file over first.
      expect(run.stdout.match(/^UPLOAD .*$/gm)).toEqual([
        "UPLOAD TAKEN_BACK yes",
        "UPLOAD MOVED_IN no",
        "UPLOAD MOVED_OUT yes",
      ]);
      expect(run.stdout).toContain("OWNERS deploy\n");
      expect(run.stdout).toContain("NOT_HELD=yes");
      expect(run.stdout).toContain("HELD encryption\n");
      expect(run.stdout).toContain("HELD_BELOW encryption locked\n");
      expect(run.stdout).toContain("ROWS_OUT=5 VOL_OUT=named-vol-ok");
      expect(run.stdout).toContain("MOVED_OUT=yes");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (pulled) spawnSync("docker", ["image", "rm", UBUNTU], { stdio: "ignore" });
    }
  });
});
