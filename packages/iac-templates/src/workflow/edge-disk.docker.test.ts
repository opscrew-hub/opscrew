// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/**
 * The deploy's edge step on a disk that fills up (#789): the real step of each proxy, with the apps'
 * folder and the shared edge on a small ext4 disk. It runs with no room, then with 4 KiB more, and
 * so on until it fits. Until then the edge's Compose file, the sites and the certificates stay as
 * they were, byte for byte. Then the new proxy doesn't start and the disk is full at that moment:
 * the earlier files go back.
 *
 * The container is a server's Ubuntu 24.04, `--privileged` to mount that disk; Docker in it is a
 * script. Runs only with OPSCREW_DOCKER_TESTS=1. It removes its container, and the image if it
 * pulled it.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { EDGE_CASES, edgeStep, writeEdgeCase } from "./__fixtures__/edge-disk";
import { skipReason, write } from "./__fixtures__/sh";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the edge on a full disk on Docker: ${reason}`);

/** Ubuntu 24.04 (noble), the servers' release. */
const UBUNTU =
  "ubuntu:24.04@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac";

const DRIVER = `#!/bin/bash
set -euo pipefail
command -v mkfs.ext4 > /dev/null || { apt-get update -qq && apt-get install -y -qq --no-install-recommends e2fsprogs; } > /dev/null 2>&1
useradd --create-home deploy
truncate -s 64M /disk.img
loop="$(losetup -f)"
[ -b "$loop" ] || mknod "$loop" b 7 "\${loop#/dev/loop}"
trap 'cd / && { mountpoint -q /srv && umount /srv; } || true' EXIT
cat > /usr/local/bin/docker <<'DOCKER'
#!/bin/sh
case "$*" in *" up -d "*) if [ -e /tmp/refuse ]; then dd if=/dev/zero of=/srv/fill bs=4k 2> /dev/null; exit 1; fi ;; esac
exit 0
DOCKER
chmod 0755 /usr/local/bin/docker
as_deploy() { setpriv --reuid deploy --regid deploy --clear-groups "$@"; }
# The edge's files: each with its mode, owner and text.
sums() { (cd /srv/edge && find . -type f ! -name .lock ! -name .env "$@" -exec stat -c '%n %a %U' {} + -exec sha256sum {} + | sort); }
for case in /t/*/; do
  name="$(basename "$case")"
  mkfs.ext4 -q -F /disk.img
  mount -o loop /disk.img /srv
  rmdir /srv/lost+found
  chown deploy:deploy /srv
  before() { rm -rf /srv/edge /srv/apps; as_deploy cp -r "$case/edge" "$case/apps" /srv/; as_deploy mkdir -p /srv/edge/tls; }
  step() { as_deploy sh "$case/step.sh" > /tmp/out 2>&1; }

  before
  kept=(! -name '*.new')
  [ -e "$case/switches" ] || kept+=(! -name compose.yaml)
  was="$(sums "\${kept[@]}")"
  touch /tmp/refuse
  if step; then echo "$name: started"; fi
  rm -f /tmp/refuse
  if [ "$(sums "\${kept[@]}")" = "$was" ]; then echo "$name: back as it was"; else diff <(echo "$was") <(sums "\${kept[@]}") || true; cat /tmp/out; fi
  rm -f /srv/fill

  before
  was="$(sums)"
  as_deploy dd if=/dev/zero of=/srv/fill bs=4k 2> /dev/null || true
  sync
  failed=0; changed=0; silent=0
  for free in $(seq 0 400); do
    truncate -s "$(( $(stat -c %s /srv/fill) - (free > 0 ? 4096 : 0) ))" /srv/fill
    sync
    if step; then break; fi
    failed=$((failed + 1))
    [ "$(sums)" = "$was" ] || { changed=$((changed + 1)); diff <(echo "$was") <(sums) | head -5; }
    grep -q "The server's disk is full, so its shared edge" /tmp/out || { silent=$((silent + 1)); cat /tmp/out; }
  done
  echo "$name: changed $changed, without the message $silent"
  [ "$failed" -ge 5 ] && echo "$name: failed often enough" || echo "$name: failed only $failed times"
  if [ "$free" -lt 400 ]; then echo "$name: fits in the end"; else cat /tmp/out; fi
  if grep -rl '^# old ' /srv/edge; then echo "$name: old text"; fi
  umount /srv
done
`;

describe.skipIf(reason !== undefined)("the edge step on a disk that fills up", () => {
  let dir = "";
  let said = "";
  const pulled = reason === undefined && !hasImage(UBUNTU);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "opscrew-edge-disk-"));
    for (const one of EDGE_CASES) {
      const at = join(dir, "t", one.name);
      writeEdgeCase(at, one);
      write(join(at, "step.sh"), `${edgeStep(one).join("\n")}\n`);
      if (one.from !== one.proxy) write(join(at, "switches"), "");
    }
    write(join(dir, "driver.sh"), DRIVER);
    if (pulled) docker(["pull", "-q", UBUNTU]);
    said = docker([
      ...["run", "--rm", "--privileged", "-v", `${join(dir, "t")}:/t:ro`],
      ...["-v", `${join(dir, "driver.sh")}:/driver.sh:ro`, UBUNTU, "bash", "/driver.sh"],
    ]);
  }, 900_000);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    if (pulled) spawnSync("docker", ["image", "rm", UBUNTU], { stdio: "ignore" });
  });

  it.each(EDGE_CASES)("keeps the edge's files whole: $name", ({ name }) => {
    expect(
      said.split("\n").filter((line) => line.startsWith(`${name}: `)),
      said,
    ).toEqual([
      `${name}: back as it was`,
      `${name}: changed 0, without the message 0`,
      `${name}: failed often enough`,
      `${name}: fits in the end`,
    ]);
  });
});
