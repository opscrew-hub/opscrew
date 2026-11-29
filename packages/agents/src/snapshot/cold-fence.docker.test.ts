import { spawnSync } from "node:child_process";
import { postgresColdFencePlan, postgresColdFenceScripts } from "@opscrew/connector-ssh-host";
import { sha256Hex } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { expect, it } from "vitest";

it.skipIf(process.env.OPSCREW_DOCKER_TESTS !== "1")(
  "installs the fence as root without overwriting existing data or following links",
  () => {
    const sampleMachine = "a".repeat(32) + "\n";
    const p = {
      app: "shop",
      service: "db",
      snapshot: "snapshot17",
      rehearsal: "b".repeat(64),
      machine: sha256Hex(sampleMachine),
      compose: sha256Hex("compose\n"),
      archive: sha256Hex("backup\n"),
      dataRoot: "1:2:1001:755",
      parent: "1:3:0:755",
      uid: "1001",
    };
    const plan = postgresColdFencePlan(p);
    const step = plan.steps[0];
    if (!step) throw new Error("missing cold-fence step");
    const scripts = postgresColdFenceScripts(plan, step);
    // Only these two stat values depend on which filesystem backs the disposable container.
    const useActualInodes = (body: string) =>
      body.replace(p.dataRoot, '"$data_id"').replace(p.parent, '"$parent_id"');
    const input = [
      "set -eu",
      "umask 022",
      "groupadd -g 1001 deploy; useradd -u 1001 -g deploy deploy",
      "mkdir -p /srv/data/shop /srv/apps/shop/.snapshots/snapshot17",
      "chown deploy /srv/data; chown -R deploy /srv/apps/shop",
      "printf 'compose\\n' > /srv/apps/shop/compose.yaml; printf 'backup\\n' > /srv/apps/shop/.snapshots/snapshot17/db.dump",
      "chown deploy /srv/apps/shop/compose.yaml /srv/apps/shop/.snapshots/snapshot17/db.dump",
      `printf '%s\\n' ${sampleMachine.trim()} > /etc/machine-id`,
      // The Docker API is simulated. Its only responses are the fixed project/container inventory.
      `cat >/usr/bin/docker <<'FAKE_DOCKER'
#!/bin/sh
set -eu
case "$1" in
 ps) if [ -f /tmp/inventory ]; then echo abc; fi ;;
 inspect) cat /tmp/inventory ;;
 *) exit 1 ;;
esac
FAKE_DOCKER
chmod 755 /usr/bin/docker`,
      'data_id="$(stat -c %d:%i:%u:%a /srv/data)"; parent_id="$(stat -c %d:%i:%u:%a /srv/data/shop)"',
      `apply() {\n${useActualInodes(scripts.apply)}\n}`,
      `inspect() {\n${useActualInodes(scripts.check)}\n}`,
      `verify() {\n${useActualInodes(scripts.verify)}\n}`,
      'test "$(inspect)" = state=change; test ! -e /srv/data/shop/db',
      "mkdir /srv/data/shop/db; if apply; then exit 11; fi; rmdir /srv/data/shop/db",
      "ln -s /tmp/other /srv/data/shop/db; if apply; then exit 12; fi; test ! -e /tmp/other; unlink /srv/data/shop/db",
      "chmod 777 /srv/data/shop; if apply; then exit 13; fi; chmod 755 /srv/data/shop",
      'printf wrong > /srv/apps/shop/.snapshots/snapshot17/db.dump; if apply; then exit 14; fi; printf "backup\\n" > /srv/apps/shop/.snapshots/snapshot17/db.dump',
      `echo '{"project":"other","status":"running","restart":"no","mounts":[{"Type":"bind","RW":true,"Source":"/srv/data/shop"}]}' >/tmp/inventory; if apply; then exit 15; fi; rm /tmp/inventory`,
      "test ! -e /srv/data/shop/db; test ! -e /srv/data/.opscrew-rebuild.shop.db",
      'apply; verify; test "$(inspect)" = state=in-place',
      'before="$(stat -c %i /srv/data/shop/db)"; apply; test "$(stat -c %i /srv/data/shop/db)" = "$before"',
      `printf '%s\\n' 'opscrew:cold-generation:private-${p.rehearsal}' | cmp - /srv/data/shop/db`,
      'test "$(stat -c %u:%a:%h /srv/data/shop/db)" = 0:444:1; test "$(stat -c %u:%a /srv/data/.opscrew-rebuild.shop.db)" = 1001:700',
      "echo verified",
    ].join("\n");
    const run = spawnSync(
      "docker",
      ["run", "--rm", "-i", "--pull=never", "--network", "none", IMAGES.python.ref, "sh", "-s"],
      {
        input,
        encoding: "utf8",
        timeout: 60000,
      },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim()).toBe("verified");
  },
);
