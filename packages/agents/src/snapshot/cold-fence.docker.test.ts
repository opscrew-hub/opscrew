import { spawnSync } from "node:child_process";
import { postgresColdFencePlan, postgresColdFenceScripts } from "@opscrew/connector-ssh-host";
import { sha256Hex } from "@opscrew/core";
import { IMAGES, shellQuote } from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, expect, it } from "vitest";
import { stagingPlan } from "./__fixtures__/world";
import { coldPostgresScript } from "./cold-postgres";

/** Whether this file pulled the image its containers run (they have no network and pull nothing). */
let pulled = false;

beforeAll(() => {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return;
  const ref = IMAGES.python.ref;
  if (spawnSync("docker", ["image", "inspect", ref], { stdio: "ignore" }).status === 0) return;
  const pull = spawnSync("docker", ["pull", "-q", ref], { encoding: "utf8" });
  if (pull.status !== 0) throw new Error(`docker pull ${ref} failed:\n${pull.stderr}`);
  pulled = true;
}, 300_000);

afterAll(() => {
  if (pulled) spawnSync("docker", ["image", "rm", IMAGES.python.ref], { stdio: "ignore" });
}, 60_000);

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
it.skipIf(process.env.OPSCREW_DOCKER_TESTS !== "1")(
  "the deploy login can prepare an absent or owned stock parent, and stops at the offline database image",
  () => {
    const machineText = "6".repeat(32) + "\n";
    const generation = "private-" + "7".repeat(64);
    const source = stagingPlan([{ kind: "postgres", name: "db" }]);
    const plan = DeployPlanSchema.parse({
      ...source,
      services: source.services.map((service) => ({
        ...service,
        version: "17",
        options: { logins: "separate", extensions: ["vector"] },
      })),
      deployment: { ...source.deployment, postgresDataGenerations: { db: generation } },
    });
    const app = plan.app.name;
    const prefix = `/srv/data/${app}`;
    const slot = `/srv/data/.opscrew-rebuild.${app}.db`;
    const project = `/srv/apps/${app}`;
    const common = {
      service: "db",
      generation,
      machine: sha256Hex(machineText),
      compose: sha256Hex("runtime\n"),
      archive: sha256Hex("dump\n"),
    };
    const dataRoot = "1:14:1001:755",
      existing = "1:15:1001:700";
    const render = (parent: string) =>
      coldPostgresScript(plan, "backup17", {
        ...common,
        fence: { authority: "deploy", ready: false, uid: "1001", dataRoot, parent },
      })
        .replace(shellQuote(dataRoot), '"$TEST_DATA"')
        .replace(shellQuote(existing), '"$TEST_PARENT"');
    const script = [
      "set -eu; umask 022",
      "groupadd -g 1001 deploy; useradd -u 1001 -g deploy deploy",
      `mkdir -p /srv/data ${project}/.snapshots/backup17; chown deploy /srv/data`,
      `printf '%s\\n' ${machineText.trim()} > /etc/machine-id; printf 'runtime\\n' > ${project}/compose.yaml; printf 'dump\\n' > ${project}/.snapshots/backup17/db.dump; chown -R deploy ${project}`,
      `cat >/usr/bin/docker <<'INVENTORY'
#!/bin/sh
case "$1" in
ps) exit 0 ;;
pull) touch /tmp/reached-image; exit 42 ;;
*) exit 1 ;;
esac
INVENTORY
chmod 755 /usr/bin/docker`,
      `cd ${project}; export TEST_DATA="$(stat -c %d:%i:%u:%a /srv/data)"`,
      ...["absent", existing].flatMap((parent, index) => [
        `cat > /tmp/restore <<'CHECK_DEPLOY'\n${render(parent)}\nCHECK_DEPLOY`,
        ...(index === 1 ? [`export TEST_PARENT="$(stat -c %d:%i:%u:%a ${prefix})"`] : []),
        "if runuser -u deploy --preserve-environment -- sh /tmp/restore; then exit 1; fi",
        "test -f /tmp/reached-image; rm /tmp/reached-image",
        `test "$(stat -c %u:%a ${prefix})" = 1001:700; test "$(stat -c %u:%a:%h ${prefix}/db)" = 1001:444:1`,
        `printf '%s\\n' 'opscrew:cold-generation:${generation}' | cmp - ${prefix}/db; test "$(stat -c %u:%a ${slot})" = 1001:700`,
        `test ! -e ${slot}/live-${generation.slice(8)}`,
        ...(index === 0 ? [`unlink ${prefix}/db`] : []),
      ]),
      "echo verified",
    ].join("\n");
    const run = spawnSync(
      "docker",
      ["run", "--rm", "-i", "--pull=never", "--network", "none", IMAGES.python.ref, "sh", "-s"],
      { input: script, encoding: "utf8", timeout: 60000 },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim()).toBe("verified");
  },
);
