/**
 * An admin page's ufw rules against a real ufw (feature 120, SC-12001): an `ubuntu:24.04` container
 * with NET_ADMIN stands for the game's server. Two network namespaces are two devices, linked by a
 * bridge named as the app's WireGuard interface, and a third is a visitor on another interface. A
 * web server on every address is the game's admin page. With the step applied, the granted device
 * reaches the page, and neither the other device nor the visitor does; after the removal nobody
 * does, and the user's own rules are as they were. The step refuses to open the page while ufw is
 * off, and still takes a device's rule away then. It
 * pulls the image and installs packages, so it runs only with OPSCREW_DOCKER_TESTS=1.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { networkFilterFields } from "./network-filter";
import { stepScripts } from "./steps";
import type { HostStep } from "./types";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  return info.status === 0 && info.stdout.trim() === "linux"
    ? undefined
    : "no Docker engine for Linux containers is running";
}

const reason = skipReason();
if (reason) {
  console.warn(`[connector-ssh-host] skipping the ufw check on ubuntu:24.04: ${reason}`);
}

const IFACE = "wg-opscrew0";

function scriptsOf(params: HostStep["params"]) {
  const step: HostStep = {
    id: "admin-ports",
    title: "Admin pages",
    state: "change",
    scope: "app",
    params,
  };
  return stepScripts(
    { schemaVersion: 1, purpose: "setup", app: "arena", steps: [step], findings: [] },
    step,
  );
}

const SCRIPT = `set -u
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends ufw iproute2 python3 curl >/dev/null 2>&1
# A device or visitor $1 with address $2, whose link to the server is $3.
namespace() {
  ip netns add "$1"
  ip link add "$3" type veth peer name eth0 netns "$1"
  ip -n "$1" addr add "$2/24" dev eth0
  ip -n "$1" link set eth0 up
  ip link set "$3" up
}
ip link add ${IFACE} type bridge
ip addr add 10.200.4.1/24 dev ${IFACE}
ip link set ${IFACE} up
namespace laptop 10.200.4.100 to-laptop
namespace desktop 10.200.4.101 to-desktop
ip link set to-laptop master ${IFACE}
ip link set to-desktop master ${IFACE}
namespace visitor 198.51.100.9 to-visitor
ip addr add 198.51.100.1/24 dev to-visitor
mkdir -p /page && echo 'admin page' > /page/index.html
python3 -m http.server 8080 --bind 0.0.0.0 --directory /page >/dev/null 2>&1 &
reaches() {
  if ip netns exec "$1" curl -s -o /dev/null --max-time 3 "http://$2:8080/"; then echo "$3: $1 yes"; else echo "$3: $1 no"; fi
}
everyone() {
  reaches laptop 10.200.4.1 "$1"
  reaches desktop 10.200.4.1 "$1"
  reaches visitor 198.51.100.1 "$1"
}
n=0
until curl -s -o /dev/null http://127.0.0.1:8080/ || [ "$n" -ge 20 ]; do n=$((n + 1)); sleep 0.5; done
everyone before
sh /t/apply.sh 2>/tmp/off; echo "ufw off: $?"
grep -o 'ufw is off on this server' /tmp/off
ufw default deny incoming >/dev/null
ufw allow 9443/tcp comment 'mine' >/dev/null
ufw allow in on ${IFACE} from 10.200.4.100 to any port 9000 proto tcp >/dev/null
ufw --force enable >/dev/null
ufw show added > /tmp/rules
everyone closed
echo "check: $(sh /t/check.sh | grep '^state=')"
sh /t/apply.sh && echo "apply: ok"
sh /t/verify.sh && echo "verify: ok"
everyone granted
echo "check again: $(sh /t/check.sh | grep '^state=')"
sh /t/apply.sh && echo "rules after twice: $(ufw show added | grep -c opscrew-admin-page)"
sh /t/remove-apply.sh && echo "remove: ok"
sh /t/remove-verify.sh && echo "removed: ok"
everyone revoked
ufw show added | cmp -s - /tmp/rules && echo "other rules: as they were"
sh /t/apply.sh && echo "apply again: ok"
ufw --force disable >/dev/null
sh /t/closing-apply.sh && echo "closed with ufw off: ok"
sh /t/closing-verify.sh && echo "verified with ufw off: ok"
ufw show added | cmp -s - /tmp/rules && echo "other rules with ufw off: as they were"
`;

describe.skipIf(reason !== undefined)("an admin page's rules on ubuntu:24.04 with ufw", () => {
  it("let only the granted device reach the page, and nobody once removed", {
    timeout: 300_000,
  }, () => {
    const setup = scriptsOf(
      networkFilterFields({
        interface: IFACE,
        address: "10.200.4.1",
        rules: [{ port: 8080, sources: ["10.200.4.100"] }],
      }),
    );
    const removal = scriptsOf({ interface: IFACE, remove: true });
    const closing = scriptsOf({
      interface: IFACE,
      address: "10.200.4.1",
      rules: "",
      closing: true,
    });
    const dir = mkdtempSync(join(tmpdir(), "opscrew-ufw-"));
    try {
      writeFileSync(join(dir, "check.sh"), setup.check);
      writeFileSync(join(dir, "apply.sh"), setup.apply);
      writeFileSync(join(dir, "verify.sh"), setup.verify);
      writeFileSync(join(dir, "remove-apply.sh"), removal.apply);
      writeFileSync(join(dir, "remove-verify.sh"), removal.verify);
      writeFileSync(join(dir, "closing-apply.sh"), closing.apply);
      writeFileSync(join(dir, "closing-verify.sh"), closing.verify);
      writeFileSync(join(dir, "run.sh"), SCRIPT);
      const run = spawnSync(
        "docker",
        [
          ...["run", "--rm", "--label", "opscrew-test=admin-ports"],
          // `ip netns` mounts each namespace, which needs SYS_ADMIN and no AppArmor profile.
          ...["--cap-add", "NET_ADMIN", "--cap-add", "SYS_ADMIN"],
          ...["--security-opt", "apparmor=unconfined"],
          ...["-v", `${dir}:/t:ro`, "ubuntu:24.04", "sh", "/t/run.sh"],
        ],
        { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } },
      );
      const out = run.stdout;
      expect(run.status, `${out}\n${run.stderr}`).toBe(0);
      // Without a firewall everyone reaches it, and the step refuses.
      for (const who of ["laptop", "desktop", "visitor"]) {
        expect(out).toContain(`before: ${who} yes`);
        expect(out).toContain(`closed: ${who} no`);
        expect(out).toContain(`revoked: ${who} no`);
      }
      expect(out).not.toContain("ufw off: 0");
      expect(out).toContain("ufw is off on this server");
      expect(out).toContain("check: state=change");
      expect(out).toContain("apply: ok");
      expect(out).toContain("verify: ok");
      expect(out).toContain("granted: laptop yes");
      expect(out).toContain("granted: desktop no");
      expect(out).toContain("granted: visitor no");
      expect(out).toContain("check again: state=in-place");
      expect(out).toContain("rules after twice: 1");
      expect(out).toContain("remove: ok");
      expect(out).toContain("removed: ok");
      expect(out).toContain("other rules: as they were");
      expect(out).toContain("apply again: ok");
      expect(out).toContain("closed with ufw off: ok");
      expect(out).toContain("verified with ufw off: ok");
      expect(out).toContain("other rules with ufw off: as they were");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
