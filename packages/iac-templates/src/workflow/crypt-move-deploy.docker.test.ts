// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax in the test's programs.
/**
 * Real Docker test of the deploys around a move into an app's encrypted volume and out of it
 * (#536). The moves run as root, as in `opscrew provision`. The deploys run as the `deploy` user:
 * the workflow's own upload step, then its start script, before the first move, after a move that
 * was taken back, after each direction, and once more after the first encrypted deploy. Once over
 * SSH and once on the server's own runner. Neither the app nor its worker has a health check.
 *
 * The container is a server's Ubuntu 24.04 with its own Docker. `ssh` and `scp` run their commands
 * there, and a memory folder stands for the opened volume (`crypt-move.docker.test.ts` in the SSH
 * connector has the real one). Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cryptMarkerText,
  cryptMountPoint,
  cryptMoveInput,
  planCryptMoveIn,
  planCryptMoveOut,
  renderCryptMoveInScript,
  renderCryptMoveOutScript,
} from "@opscrew/connector-ssh-host";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { noWebProcessPlan, testContext } from "../__fixtures__/plans";
import { renderCompose, renderRuntimeFiles } from "../runtime";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { skipReason, write } from "./__fixtures__/sh";
import { snapshotScript } from "./snapshot-script";
import { switchCommands } from "./switch";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the deploys around a move on Docker: ${reason}`);

/** Ubuntu 24.04 (noble), the servers' release. */
const UBUNTU =
  "ubuntu:24.04@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac";
const MOUNT = cryptMountPoint("shop");
const WAYS = ["ssh", "server"] as const;

function plansOf(way: (typeof WAYS)[number]): { plain: DeployPlan; crypt: DeployPlan } {
  const base = noWebProcessPlan({ builder: "generated-dockerfile" });
  const plain = DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, name: "shop" },
    storage: { sqlite: { dir: "data" } },
    processes: { workers: [{ name: "worker", command: "/loop", source: "user" }] },
    ...(way === "server" ? { environment: { runner: "server" } } : {}),
  });
  return {
    plain,
    crypt: DeployPlanSchema.parse({ ...plain, dataEncryption: { backing: "file", sizeGb: 20 } }),
  };
}

/** The repository of `plan` in `dir`, with the upload step and the start script to run there. */
function writeVersion(dir: string, plan: DeployPlan): void {
  for (const file of [renderCompose(plan), ...renderRuntimeFiles(plan)]) {
    write(join(dir, file.path), file.content);
  }
  const doc = parse(workflowWithScripts(plan, testContext()).content) as {
    jobs: Record<string, { steps: { id?: string; env?: Record<string, string>; run?: string }[] }>;
  };
  const step = doc.jobs.deploy?.steps.find(({ id }) => id === "upload");
  if (step?.run === undefined) throw new Error("The workflow has no upload step.");
  const known: Record<string, string> = { HOST: "server", MODE: "deploy" };
  const env = Object.keys(step.env ?? {}).map((name) => `export ${name}='${known[name] ?? "A=1"}'`);
  write(
    join(dir, "upload.sh"),
    [...env, "export GITHUB_RUN_ID=1 GITHUB_STEP_SUMMARY=/tmp/summary", step.run, ""].join("\n"),
  );
  // The upload's last part alone, as in a run that checked and sent its files before the move.
  const lines = step.run.split("\n");
  const from = lines.findIndex((line) => line.includes("<<'PLACE'"));
  if (from < 0) throw new Error("The upload puts nothing in place.");
  const place = lines.slice(from, lines.indexOf("PLACE", from) + 1);
  const opts = lines.filter((line) => line.startsWith("ssh_opts=") || line.startsWith("dir="));
  write(
    join(dir, "place.sh"),
    [...env, "upload_failed() { exit 1; }", ...opts, ...place, ""].join("\n"),
  );
  write(join(dir, "start.sh"), `${switchCommands(plan, []).join("\n")}\n`);
}

/** The scripts of the moves between the two versions, each with what it reads on standard input. */
function writeMoves(dir: string, { plain, crypt }: ReturnType<typeof plansOf>): void {
  const disk = "/var/lib/docker/volumes/shop_sqlite/_data";
  const volume = `${MOUNT}/volumes/sqlite`;
  const files = (plan: DeployPlan) => ({
    composeYaml: renderCompose(plan).content,
    snapshotScript: `${snapshotScript(plan).join("\n")}\n`,
  });
  const app = { app: "shop", backing: "file" as const };
  const item = { kind: "volume" as const, name: "sqlite", bytes: 9000 };
  const into = [{ ...item, sourcePath: disk, destPath: volume, dockerVolume: "shop_sqlite" }];
  const out = [{ ...item, sourcePath: volume, destPath: disk, dockerVolume: "shop_crypt_sqlite" }];
  const good = files(crypt);
  // The app can't start: this image is nowhere.
  const bad = {
    ...good,
    composeYaml: good.composeYaml.replace(/image: .*/, "image: shop-test:no"),
  };
  for (const [name, moved] of [
    ["in", good],
    ["bad", bad],
  ] as const) {
    const { plan } = planCryptMoveIn({ ...app, ...moved, items: into });
    write(join(dir, `${name}.sh`), renderCryptMoveInScript(plan));
    write(join(dir, `${name}.in`), cryptMoveInput(moved));
  }
  const old = files(plain);
  const { plan } = planCryptMoveOut({ ...app, ...old, items: out });
  write(join(dir, "out.sh"), renderCryptMoveOutScript(plan));
  write(join(dir, "out.in"), cryptMoveInput(old));
}

const DRIVER = `#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends docker.io docker-compose-v2 iptables ca-certificates cron cryptsetup-bin e2fsprogs sqlite3 util-linux >/dev/null 2>&1
# The repository's files, for every user.
cp -r /t /w && chmod -R a+rX /w

program() { cat > "/usr/local/bin/$1"; chmod 0755 "/usr/local/bin/$1"; }
program systemctl <<'P'
#!/bin/sh
exit 0
P
# The test's image is only here, and nobody is logged in.
program docker <<'P'
#!/bin/sh
case "$1 \${2:-}" in "compose pull" | "logout "*) exit 0 ;; esac
exec /usr/bin/docker "$@"
P
program sleep <<'P'
#!/bin/sh
[ "$1" != 30 ] || set -- 2
exec /usr/bin/sleep "$@"
P
# This machine is the server: its commands run here, as the user who called.
program ssh <<'P'
#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in deploy@server) shift; exec sh -c "$*" ;; esac
  shift
done
exit 255
P
program scp <<'P'
#!/bin/bash
files=()
while [ "$#" -gt 1 ]; do
  case "$1" in -r) ;; -*) shift ;; *) files+=("$1") ;; esac
  shift
done
exec cp -r "\${files[@]}" "\${1#deploy@server:}"
P

# This container's own Docker. Its processes leave the root cgroup first, which cgroup v2 wants
# before containers get controllers of their own.
if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  mkdir -p /sys/fs/cgroup/init
  xargs -rn1 < /sys/fs/cgroup/cgroup.procs > /sys/fs/cgroup/init/cgroup.procs 2>/dev/null || true
  sed -e 's/ / +/g' -e 's/^/+/' < /sys/fs/cgroup/cgroup.controllers > /sys/fs/cgroup/cgroup.subtree_control
fi
dockerd > /tmp/dockerd.log 2>&1 &
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    tail -n 15 /tmp/dockerd.log >&2
    ls -la /srv/apps/shop /srv/apps/shop/.snapshots/ >&2 || true
    docker ps -a >&2 || true
  fi
  docker compose --project-directory /srv/apps/shop down -v >/dev/null 2>&1 || true
  umount ${MOUNT} 2>/dev/null || true
}
trap cleanup EXIT
tries=0
until docker info >/dev/null 2>&1; do
  tries=$((tries + 1)); [ "$tries" -lt 60 ] || { echo "dockerd did not start" >&2; exit 1; }
  sleep 1
done
mkdir /tmp/image
printf '#!/bin/sh\\ntrap exit TERM\\nwhile :; do sleep 1; done\\n' > /tmp/image/loop
chmod 0755 /tmp/image/loop
printf 'FROM busybox:1.37\\nCOPY loop /loop\\nCMD ["/loop"]\\n' > /tmp/image/Dockerfile
docker build -q -t shop-test:v1 /tmp/image >/dev/null

useradd --create-home --groups docker deploy
install -d -o deploy -g deploy /srv/apps /srv/edge

# as_deploy <command>
as_deploy() { su deploy -s /bin/bash -c "$1"; }
upload() { as_deploy "cd /w/$1 && bash upload.sh" > /tmp/upload.log 2>&1; }
row() { docker compose --project-directory /srv/apps/shop exec -T app cat /app/data/row.txt; }
# deploy <version> <when>
deploy() {
  upload "$1" || { echo "$2: the upload failed" >&2; cat /tmp/upload.log >&2; exit 1; }
  as_deploy "sh -s -- shop-test:v1 deploy < /w/$1/start.sh" > /tmp/start.log 2>&1 || {
    echo "$2: the start failed" >&2; cat /tmp/start.log >&2; exit 1
  }
  if [ "$2" != first ]; then echo "$way DEPLOYED $2: $(row)"; fi
}
move() { sh "/w/moves-$way/$1.sh" < "/w/moves-$way/$1.in" > /tmp/move.log 2>&1; }
# must <what> <command...>
must() { what=$1; shift; "$@" || { echo "$way $what failed" >&2; cat /tmp/move.log >&2; exit 1; }; }
# What \`data-crypt\` leaves: the open volume, with its folders for the deploy user.
open_volume() {
  mkdir -p ${MOUNT} /run/opscrew/unlocked
  mount -t tmpfs -o nodev,nosuid tmpfs ${MOUNT}
  printf '%s\\n' '${cryptMarkerText("shop")}' > ${MOUNT}/.opscrew-crypt
  install -d -o deploy -g deploy ${MOUNT}/data ${MOUNT}/volumes ${MOUNT}/snapshots ${MOUNT}/drill
  install -d ${MOUNT}/volumes/sqlite
  : > /run/opscrew/unlocked/shop
}
owners() { stat -c '%U' "$@" | sort -u | tr '\\n' ' ' | sed 's/ $//'; }

for way in ${WAYS.join(" ")}; do
  deploy "plain-$way" first
  data=/var/lib/docker/volumes/shop_sqlite/_data
  [ -e "$data/row.txt" ] || { echo kept > "$data/row.txt"; sqlite3 "$data/app.db" 'create table t (a); insert into t values (1);'; }

  open_volume
  if move bad; then echo "the bad move went through" >&2; exit 1; fi
  deploy "plain-$way" "after a take-back"

  must "the move in" move in
  # The older version's files don't land any more, whatever its upload has checked and sent already:
  # for the move's hold, and without it for the file's owner.
  sum="$(sha256sum /srv/apps/shop/compose.yaml)"
  for guard in hold owner; do
    as_deploy "mkdir -p /srv/apps/shop/.upload && cp /w/plain-$way/opscrew/runtime/compose.yaml /srv/apps/shop/.upload/"
    if [ "$guard" = owner ]; then mv /srv/apps/shop/.snapshots/.held /tmp/held; fi
    if as_deploy "cd /w/plain-$way && bash place.sh" > /tmp/place.log 2>&1; then
      echo "$way: the older compose.yaml went over the new one" >&2; exit 1
    fi
    if [ "$guard" = owner ]; then mv /tmp/held /srv/apps/shop/.snapshots/.held; fi
    [ "$sum" = "$(sha256sum /srv/apps/shop/compose.yaml)" ] || { echo "$way: compose.yaml changed" >&2; exit 1; }
    case "$guard:$(cat /tmp/place.log)" in
      hold:*"moved into its encrypted volume"* | owner:*"is not the deploy user's"*) echo "$way STOPPED by the $guard" ;;
      *) cat /tmp/place.log >&2; exit 1 ;;
    esac
  done
  if upload "plain-$way"; then echo "$way: the older version's upload wasn't held" >&2; exit 1; fi
  echo "$way HELD $(cut -d ' ' -f 1 /srv/apps/shop/.snapshots/.held)"
  deploy "crypt-$way" "after the move in"
  [ ! -e /srv/apps/shop/.snapshots/.held ] || { echo "$way: still held" >&2; exit 1; }
  deploy "crypt-$way" "once more"

  must "the move out" move out
  echo "$way OWNERS $(owners /srv/apps/shop/compose.yaml /srv/apps/shop/snapshot.sh /srv/apps/shop/.snapshots /srv/apps/shop/.start.lock)"
  deploy "plain-$way" "after the move out"
  as_deploy "cd /srv/apps/shop && sh snapshot.sh take manual" > /tmp/snapshot.log 2>&1 || {
    echo "$way: no snapshot after the move out" >&2; cat /tmp/snapshot.log /srv/apps/shop/.snapshots/snapshot.log >&2; exit 1
  }
  echo "$way SNAPSHOT"
  # The next way starts without any, as this one did.
  as_deploy "rm -rf /srv/apps/shop/.snapshots"
done
`;

describe.skipIf(reason !== undefined)("the deploys around a move into the encrypted volume", () => {
  it("upload and start as the deploy user after a take-back and after each direction", {
    timeout: 900_000,
  }, () => {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-move-deploy-"));
    let pulled = false;
    try {
      for (const way of WAYS) {
        const plans = plansOf(way);
        writeVersion(join(dir, `plain-${way}`), plans.plain);
        writeVersion(join(dir, `crypt-${way}`), plans.crypt);
        writeMoves(join(dir, `moves-${way}`), plans);
      }
      write(join(dir, "driver.sh"), DRIVER);
      // Pulled on its own, so its progress is not in the asserted run's output.
      if (spawnSync("docker", ["image", "inspect", UBUNTU], { stdio: "ignore" }).status !== 0) {
        const pull = spawnSync("docker", ["pull", "-q", UBUNTU], { encoding: "utf8" });
        expect(pull.status, pull.stderr).toBe(0);
        pulled = true;
      }
      const run = spawnSync(
        "docker",
        [
          ...["run", "--rm", "--privileged"],
          // The inner Docker's storage: a volume, since overlayfs can't sit on overlayfs.
          ...["-v", "/var/lib/docker", "-v", `${dir}:/t:ro`],
          ...[UBUNTU, "bash", "/t/driver.sh"],
        ],
        { encoding: "utf8", timeout: 840_000, maxBuffer: 64 * 1024 * 1024 },
      );
      expect(run.status, `${run.stdout.slice(-3000)}\n${run.stderr.slice(-6000)}`).toBe(0);
      expect(run.stdout.match(/^(?:ssh|server) .*$/gm)).toEqual(
        WAYS.flatMap((way) =>
          [
            "DEPLOYED after a take-back: kept",
            "STOPPED by the hold",
            "STOPPED by the owner",
            "HELD encryption",
            "DEPLOYED after the move in: kept",
            "DEPLOYED once more: kept",
            "OWNERS deploy",
            "DEPLOYED after the move out: kept",
            "SNAPSHOT",
          ].map((line) => `${way} ${line}`),
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (pulled) spawnSync("docker", ["image", "rm", UBUNTU], { stdio: "ignore" });
    }
  });
});
