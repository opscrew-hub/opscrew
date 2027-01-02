/**
 * The private network's interface step against a real netplan, systemd-networkd and systemd timer
 * (feature 126, D12): an `ubuntu:24.04` container that runs systemd, whose public interface is set
 * up by a netplan file as a cloud's first boot writes it. A second interface appears while it runs,
 * as a provider's private network does. The step gives it its address and nothing else: the public
 * interface keeps its address and its default route and no name server is added. Without a cancel,
 * the undo runs on its own by the real timer: it takes the file and the address away, and also
 * brings back a public address that was lost meanwhile. An interface that carries the default
 * route is never touched.
 *
 * One thing differs from a server: a container's virtual interfaces have no permanent MAC address,
 * which is what netplan matches, so a wrapper around netplan makes it match the current one. What
 * a provider's network itself does is not proven here. It pulls the image and installs packages,
 * so it runs only with OPSCREW_DOCKER_TESTS=1.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { DEAD_MAN_DIR } from "./constants";
import { inspectHost } from "./inspect";
import { planPrivateInterface } from "./plan";
import { armScript, cancelScript, stepScripts } from "./steps";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  return info.status === 0 && info.stdout.trim() === "linux"
    ? undefined
    : "no Docker engine for Linux containers is running";
}

const reason = skipReason();
if (reason) console.warn(`[connector-ssh-host] skipping the private interface check: ${reason}`);

const MAC = "fa:16:3e:00:00:01";
const ADDRESS = "10.126.1.10/24";

/** Installs systemd and netplan, writes the public interface's settings, then becomes systemd. */
const BOOT = `set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends systemd systemd-sysv dbus netplan.io iproute2 >/dev/null 2>&1
mac=$(cat /sys/class/net/eth0/address)
address=$(ip -4 -o addr show dev eth0 | awk '{ print $4 }')
gateway=$(ip -4 route show default | awk '{ print $3 }')
umask 077
cat > /etc/netplan/50-cloud-init.yaml <<YAML
network:
  version: 2
  ethernets:
    eth0:
      match:
        macaddress: "$mac"
      addresses: ["$address"]
      routes: [{to: default, via: "$gateway"}]
      nameservers: {addresses: [192.0.2.53]}
YAML
umask 022
cat > /usr/local/sbin/netplan <<'STUB'
#!/bin/sh
/usr/sbin/netplan generate || exit
sed -i 's/^PermanentMACAddress=/MACAddress=/' /run/systemd/network/*.network
case "$1" in apply) networkctl reload && networkctl reconfigure eth0 ;; esac
STUB
chmod 0755 /usr/local/sbin/netplan
mount -o remount,ro /sys
rm -f /usr/sbin/policy-rc.d
mkdir -p /etc/systemd/system/multi-user.target.wants
ln -sf /usr/lib/systemd/system/systemd-networkd.service /etc/systemd/system/multi-user.target.wants/
touch /booted
exec /usr/lib/systemd/systemd
`;

const SCRIPT = `set -u
public() { ip -4 -o addr show dev eth0 | awk '{ print $4 }'; ip -4 route show default; }
netplan generate; networkctl reload
sleep 3
networkctl list --no-legend | grep eth0
before=$(public)
echo "default routes before: $(ip route show default | grep -c .)"
# The provider's private network, connected while the server runs.
ip link add priv0 address ${MAC} type veth peer name far0
ip link set far0 up
echo "check: $(sh /t/check.sh | grep '^state=')"
sh /t/arm.sh
sh /t/apply.sh && echo "apply: ok"
echo "cancel: $(sh /t/cancel.sh)"
sh /t/verify.sh && echo "verify: ok"
echo "check again: $(sh /t/check.sh | grep '^state=')"
echo "private: $(ip -4 -o addr show dev priv0 | awk '{ print $4 }')"
[ "$(public)" = "$before" ] && echo "public: unchanged"
echo "default routes: $(ip route show default | grep -c .)"
echo "file mode: $(stat -c %a /etc/netplan/60-opscrew-private.yaml)"
echo "dns on private: $(grep -l '${MAC}' /run/systemd/network/*.network | xargs grep -c '^DNS=')"
# The same after everything is set up again, as at a boot.
netplan apply; systemctl restart systemd-networkd; sleep 3
[ "$(public)" = "$before" ] && echo "public after a restart: unchanged"
sh /t/verify.sh && echo "verify after a restart: ok"
# No cancel: the timer itself undoes it, also when the public address is gone by then.
rm -f /etc/netplan/60-opscrew-private.yaml; netplan generate; networkctl reload
ip addr flush dev priv0
sh /t/arm-short.sh >/dev/null
sh /t/apply.sh && echo "applied again: $(ip -4 -o addr show dev priv0 | awk '{ print $4 }')"
ip addr flush dev eth0
echo "public lost: $(public | grep -c .)"
tries=0
while [ ! -e ${DEAD_MAN_DIR}/private-interface.fired ] && [ "$tries" -lt 40 ]; do tries=$((tries + 1)); sleep 1; done
sleep 5
[ ! -e /etc/netplan/60-opscrew-private.yaml ] && echo "undo file: gone"
echo "private after the undo: [$(ip -4 -o addr show dev priv0 | awk '{ print $4 }')]"
[ "$(public)" = "$before" ] && echo "public after the undo: back"
# The interface with the default route is refused, and nothing is written.
sh /t/wrong-apply.sh 2>/tmp/wrong; echo "wrong interface: $?"
grep -o 'carries this server.s default route' /tmp/wrong
[ ! -e /etc/netplan/60-opscrew-private.yaml ] && echo "wrong file: none"
`;

describe.skipIf(reason !== undefined)("the private interface on ubuntu:24.04", () => {
  it("adds the address only, keeps the public way in, and undoes itself by the timer", {
    timeout: 300_000,
  }, async () => {
    const facts = await inspectHost(new FakeHost({ login: "root" }));
    const scriptsFor = (mac: string) => {
      const plan = planPrivateInterface(facts, { app: "shop", mac, address: ADDRESS }, "opscrew");
      const step = plan.steps[0];
      if (step === undefined) throw new Error("no step");
      return stepScripts(plan, step);
    };
    const step = scriptsFor(MAC);
    if (step.deadMan === undefined) throw new Error("no automatic undo");
    const dir = mkdtempSync(join(tmpdir(), "opscrew-private-"));
    const name = `opscrew-private-${process.pid}`;
    const docker = (...args: string[]) =>
      spawnSync("docker", args, {
        encoding: "utf8",
        env: { ...process.env, MSYS_NO_PATHCONV: "1" },
      });
    try {
      writeFileSync(join(dir, "check.sh"), step.check);
      writeFileSync(join(dir, "apply.sh"), step.apply);
      writeFileSync(join(dir, "verify.sh"), step.verify);
      writeFileSync(join(dir, "arm.sh"), armScript(step.deadMan, 120));
      writeFileSync(join(dir, "arm-short.sh"), armScript(step.deadMan, 15));
      writeFileSync(join(dir, "cancel.sh"), cancelScript(step.deadMan.step));
      writeFileSync(join(dir, "boot.sh"), BOOT);
      writeFileSync(join(dir, "run.sh"), SCRIPT);
      const started = docker(
        ...["run", "-d", "--name", name, "--label", "opscrew-test=private-interface"],
        ...["--privileged", "--cgroupns=private", "-e", "container=docker"],
        ...["--tmpfs", "/run", "--tmpfs", "/run/lock", "-v", `${dir}:/t`],
        ...["ubuntu:24.04", "sh", "/t/boot.sh"],
      );
      expect(started.status, started.stderr).toBe(0);
      const ready = docker(
        ...["exec", name, "sh", "-c"],
        "for i in $(seq 1 150); do [ -e /booted ] && systemctl is-active --quiet systemd-networkd && exit 0; sleep 1; done; exit 1",
      );
      expect(ready.status, `${docker("logs", name).stderr}`).toBe(0);
      const mac = docker("exec", name, "cat", "/sys/class/net/eth0/address").stdout.trim();
      writeFileSync(join(dir, "wrong-apply.sh"), scriptsFor(mac).apply);

      const run = docker("exec", name, "sh", "/t/run.sh");
      const out = run.stdout;
      const said = `${out}\n${run.stderr}`;
      for (const line of [
        "default routes before: 1",
        "check: state=change",
        "apply: ok",
        "cancel: cancelled",
        "verify: ok",
        "check again: state=in-place",
        `private: ${ADDRESS}`,
        "public: unchanged",
        "default routes: 1",
        "file mode: 600",
        "dns on private: 0",
        "public after a restart: unchanged",
        "verify after a restart: ok",
        `applied again: ${ADDRESS}`,
        "public lost: 0",
        "undo file: gone",
        "private after the undo: []",
        "public after the undo: back",
        "carries this server's default route",
        "wrong file: none",
      ]) {
        expect(out, said).toContain(line);
      }
      expect(out, said).not.toContain("wrong interface: 0");
    } finally {
      docker("rm", "-f", name);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
