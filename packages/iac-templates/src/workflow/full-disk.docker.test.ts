// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/**
 * The snapshots on a disk with no byte free for the deploy user (#786): the real `snapshot.sh` of a
 * server with databases and the rollback's script there, in the app's folder on a small ext4 disk
 * filled to the end, where not even a folder can be made. Each says that the disk is too full and
 * changes nothing; a release goes on from that (exit 2).
 *
 * The container is a server's Ubuntu 24.04, `--privileged` to mount that disk. Runs only with
 * OPSCREW_DOCKER_TESTS=1. It removes its container, and the image if it pulled it.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { splitPlan } from "./__fixtures__/plans";
import { skipReason, write } from "./__fixtures__/sh";
import { RESTORE_APPROVAL_FILE, restoreApprovalLine, snapshotScript } from "./snapshot-script";
import { RUNNING_FILE } from "./snapshots";
import { DATABASE_CHANGED, serverRollbackCommands } from "./switch";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the full disk on Docker: ${reason}`);

/** Ubuntu 24.04 (noble), the servers' release. */
const UBUNTU =
  "ubuntu:24.04@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac";
const TARGET = "a".repeat(64);
const RUNNING = "b".repeat(64);
const BY_HAND = "20261106T190000Z";
const image = (hex: string) => `ghcr.io/acme/shop@sha256:${hex}`;

const DRIVER = `#!/bin/bash
set -euo pipefail
command -v mkfs.ext4 > /dev/null || { apt-get update -qq && apt-get install -y -qq --no-install-recommends e2fsprogs; } > /dev/null 2>&1
app=/srv/apps/shop
mkdir -p "$app"
truncate -s 64M /disk.img
mkfs.ext4 -q /disk.img
loop="$(losetup -f)"
[ -b "$loop" ] || mknod "$loop" b 7 "\${loop#/dev/loop}"
mount -o loop /disk.img "$app"
trap 'cd / && umount "$app"' EXIT
useradd --create-home deploy
cp -r /t/app/. "$app"/
touch "$app/.start.lock"
chown -R deploy:deploy "$app"
printf '#!/bin/sh\\necho "$*" >> /tmp/docker.log\\n' > /usr/local/bin/docker
chmod 0755 /usr/local/bin/docker
cd "$app"
as_deploy() { setpriv --reuid deploy --regid deploy --clear-groups "$@"; }
as_deploy dd if=/dev/zero of=fill bs=4k 2> /dev/null || true
echo "free $(df -Pk . | awk 'NR == 2 { print $4 }')"
if as_deploy mkdir .snapshots/room 2> /dev/null; then echo "a folder fits"; fi
run() {
  name="$1"; shift
  rc=0; as_deploy "$@" > /tmp/out 2>&1 || rc=$?
  echo "$name ended $rc"
  sed "s/^/$name: /" /tmp/out
}
run manual sh snapshot.sh take manual
run release sh snapshot.sh take release
run restore sh snapshot.sh restore ${BY_HAND}
run change sh /t/rollback.sh change snapshot ${image(TARGET)} ${image(RUNNING)}
echo "docker calls: $(cat /tmp/docker.log 2> /dev/null | grep -c -E 'run|stop|up' || true)"
echo "snapshots: $(ls .snapshots | tr '\\n' ' ')"
[ -e ${DATABASE_CHANGED} ] || echo "no record left"
`;

describe.skipIf(reason !== undefined)("the snapshots on a full disk", () => {
  it("are refused as too full before anything changes", { timeout: 600_000 }, () => {
    const plan = splitPlan();
    const dir = mkdtempSync(join(tmpdir(), "opscrew-full-disk-"));
    const pulled = !hasImage(UBUNTU);
    try {
      write(join(dir, "app/snapshot.sh"), `${snapshotScript(plan, "data").join("\n")}\n`);
      write(join(dir, `app/${RUNNING_FILE}`), `${image(RUNNING)}\n`);
      for (const id of [TARGET, BY_HAND]) {
        const services = [
          { name: "db", kind: "postgres", file: "db.dump" },
          { name: "docs", kind: "mongodb", file: "docs.dump" },
        ];
        const folder = join(dir, `app/.snapshots/${id}`);
        write(join(folder, "taken"), "2026-11-06T19:00:00Z\n");
        write(join(folder, "about.json"), `${JSON.stringify({ id, services })}\n`);
        for (const { file } of services) write(join(folder, file), "rows\n");
      }
      const expiry = Math.floor(Date.now() / 1000) + 1800;
      write(
        join(dir, `app/${RESTORE_APPROVAL_FILE}`),
        `${restoreApprovalLine(BY_HAND, undefined, expiry)}\n`,
      );
      write(join(dir, "rollback.sh"), `${serverRollbackCommands(plan, "data").join("\n")}\n`);
      write(join(dir, "driver.sh"), DRIVER);
      if (pulled) docker(["pull", "-q", UBUNTU]);
      const said = docker([
        ...["run", "--rm", "--privileged", "-v", `${dir}:/t:ro`],
        ...[UBUNTU, "bash", "/t/driver.sh"],
      ]);
      const lines = said.split("\n");
      expect(lines, said).toEqual(
        expect.arrayContaining([
          "free 0",
          "manual ended 2",
          "release ended 2",
          "restore ended 1",
          "change ended 1",
          "docker calls: 0",
          `snapshots: ${BY_HAND} ${TARGET} `,
          "no record left",
        ]),
      );
      expect(said).not.toContain("a folder fits");
      expect(said).toMatch(
        /^manual: .*less than 1 GiB or 10% free, so OpsCrew took no snapshot\./m,
      );
      expect(said).toMatch(/^restore: .*too little free space .* so nothing was changed\./m);
      expect(said).toMatch(
        /^change: ::error::OpsCrew could not save the data on the server data .*so the rollback changed nothing there\./m,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (pulled) spawnSync("docker", ["image", "rm", UBUNTU], { stdio: "ignore" });
    }
  });
});
