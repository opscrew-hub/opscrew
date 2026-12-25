/**
 * Real Docker test of the deploy's step on an extra server and the app's lock there (#592), with the
 * server's own `flock`, `snapshot.sh` and PostgreSQL:
 * - while a restore holds the lock with the database stopped, the step waits, and Compose starts the
 *   database only once the lock is free;
 * - a deploy that takes the release snapshot there, which needs the same lock, ends, and frees it.
 *
 * The container is a server's Ubuntu 24.04 with its own Docker. Runs only with
 * `OPSCREW_DOCKER_TESTS=1`.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { hasImage } from "../__fixtures__/docker";
import { initStepsFor, serviceSpec } from "../catalog";
import { renderRuntimeFiles, renderServerCompose } from "../runtime";
import { splitPlan } from "./__fixtures__/plans";
import { skipReason, write } from "./__fixtures__/sh";
import { snapshotScript } from "./snapshot-script";
import { serverCommands } from "./switch";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the extra server's lock on Docker: ${reason}`);

/** Ubuntu 24.04 (noble), the servers' release. */
const UBUNTU =
  "ubuntu:24.04@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac";
const OLD = "a".repeat(64);
const NEW = "b".repeat(64);

const DRIVER = `#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends docker.io docker-compose-v2 iptables iproute2 ca-certificates cron util-linux >/dev/null 2>&1
cat > /usr/local/bin/systemctl <<'P'
#!/bin/sh
exit 0
P
chmod 0755 /usr/local/bin/systemctl
# The server's address on the private network, where its services publish their ports.
ip address add 10.200.4.2/32 dev lo

# This container's own Docker. Its processes leave the root cgroup first, which cgroup v2 wants
# before containers get controllers of their own.
if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  mkdir -p /sys/fs/cgroup/init
  xargs -rn1 < /sys/fs/cgroup/cgroup.procs > /sys/fs/cgroup/init/cgroup.procs 2>/dev/null || true
  sed -e 's/ / +/g' -e 's/^/+/' < /sys/fs/cgroup/cgroup.controllers > /sys/fs/cgroup/cgroup.subtree_control
fi
dockerd > /tmp/dockerd.log 2>&1 &
app=/srv/apps/shop
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    tail -n 15 /tmp/dockerd.log >&2
    cat /tmp/step.log $app/.snapshots/snapshot.log >&2 || true
    docker ps -a >&2 || true
  fi
  docker compose --project-directory $app down -v >/dev/null 2>&1 || true
}
trap cleanup EXIT
tries=0
until docker info >/dev/null 2>&1; do
  tries=$((tries + 1)); [ "$tries" -lt 60 ] || { echo "dockerd did not start" >&2; exit 1; }
  sleep 1
done

useradd --create-home --groups docker deploy
install -d -o deploy -g deploy /srv/apps /srv/edge $app
# The test's files, for every user.
cp -r /t /w && chmod -R a+rX /w
cp -r /w/app/. $app/ && chown -R deploy:deploy $app

# as_deploy <command>
as_deploy() { su deploy -s /bin/bash -c "$1"; }
image() { echo "ghcr.io/acme/shop@sha256:$1"; }
# step <new> <running>: the deploy's step there, stopped when it hangs.
step() { as_deploy "timeout 300 sh -s -- $(image "$1") deploy \${2:+$(image "$2")} < /w/step.sh" > /tmp/step.log 2>&1; }
running() { docker compose --project-directory $app ps -q --status running db; }

step ${OLD} ""
[ -n "$(running)" ] && echo "FIRST started"

# A restore: it holds the lock, and the database is stopped while its files are replaced.
as_deploy "cd $app && exec 9> .start.lock && flock 9 && docker compose stop db && touch /tmp/held && while [ ! -e /tmp/go ]; do sleep 1; done" > /dev/null 2>&1 &
until [ -e /tmp/held ]; do sleep 1; done
( if step ${OLD} ${OLD}; then echo 0; else echo $?; fi ) > /tmp/step.status &
waiting=$!
sleep 20
if kill -0 "$waiting" 2>/dev/null; then echo "RESTORE step waits"; fi
if grep -q "this deploy waits until it ends" /tmp/step.log; then echo "RESTORE step says why"; fi
[ -n "$(running)" ] || echo "RESTORE database stopped"
touch /tmp/go
wait "$waiting"
echo "RESTORE step ended $(cat /tmp/step.status)"
[ -n "$(running)" ] && echo "RESTORE started after"

# The release snapshot in the step takes the lock only once.
if step ${NEW} ${OLD}; then echo "SNAPSHOT step ended 0"; else echo "SNAPSHOT step ended $?"; fi
[ -s $app/.snapshots/${OLD}/db.dump ] && echo "SNAPSHOT taken"
as_deploy "flock -n $app/.start.lock true" && echo "SNAPSHOT lock free"
exit 0
`;

describe.skipIf(reason !== undefined)(
  "the deploy's step on an extra server and the app's lock",
  () => {
    it("waits for a restore there, and takes its release snapshot without waiting for itself", {
      timeout: 900_000,
    }, () => {
      const split = splitPlan();
      const plan = DeployPlanSchema.parse({
        ...split,
        services: split.services.filter((service) => service.name !== "docs"),
      });
      const db = plan.services.find((service) => service.name === "db");
      if (db === undefined) throw new Error("The plan has no database.");
      const dir = mkdtempSync(join(tmpdir(), "opscrew-server-lock-"));
      const pulled = !hasImage(UBUNTU);
      try {
        write(join(dir, "app/compose.yaml"), renderServerCompose(plan, "data").content);
        for (const file of renderRuntimeFiles(plan)) {
          const at = file.path.indexOf("/services/db/");
          if (at !== -1) write(join(dir, "app", file.path.slice(at + 1)), file.content);
        }
        const secret = randomBytes(16).toString("hex");
        const env = serviceSpec(db.kind).environment({
          plan,
          service: db,
          secretRef: () => secret,
        });
        const lines = Object.entries(env).map(([name, value]) => `${name}=${value}`);
        write(join(dir, "app/db.env"), `${lines.join("\n")}\n`);
        write(join(dir, "app/snapshot.sh"), `${snapshotScript(plan, "data").join("\n")}\n`);
        const step = serverCommands(plan, "data", initStepsFor(plan, "data"));
        write(join(dir, "step.sh"), `${step.join("\n")}\n`);
        write(join(dir, "driver.sh"), DRIVER);
        // Pulled on its own, so its progress is not in the asserted run's output.
        if (pulled) {
          const pull = spawnSync("docker", ["pull", "-q", UBUNTU], { encoding: "utf8" });
          expect(pull.status, pull.stderr).toBe(0);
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
        expect(
          run.stdout.match(/^(?:FIRST|RESTORE|SNAPSHOT) .*$/gm),
          run.stderr.slice(-3000),
        ).toEqual([
          "FIRST started",
          "RESTORE step waits",
          "RESTORE step says why",
          "RESTORE database stopped",
          "RESTORE step ended 0",
          "RESTORE started after",
          "SNAPSHOT step ended 0",
          "SNAPSHOT taken",
          "SNAPSHOT lock free",
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
        if (pulled) spawnSync("docker", ["image", "rm", UBUNTU], { stdio: "ignore" });
      }
    });
  },
);
