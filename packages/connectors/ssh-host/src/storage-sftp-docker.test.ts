/**
 * The `storage` step's SFTP login, checked by a real OpenSSH (feature 076, plan design 7): in the
 * pinned `ubuntu:24.04` with `openssh-server`, the step's own setup and drop-in scripts run, then
 * sshd serves the login on a private address. It also settles research R4's open point 6: whether
 * sshd takes `%u` in `AuthorizedKeysFile`, and which `sftp-server -Q requests` names the `-P` list
 * needs. It pulls the image and installs packages, so it runs only with OPSCREW_DOCKER_TESTS=1.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { planStorage } from "./plan";
import { stepScripts } from "./steps";
import { SFTP_DENIED_REQUESTS, STORAGE_KEYS_FILE, storageSftpDropIn } from "./storage";

/** The image the CLI's end-to-end tests pin, so `sftp-server -Q requests` reads one OpenSSH. */
const UBUNTU =
  "ubuntu:24.04@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  return info.status === 0 && info.stdout.trim() === "linux"
    ? undefined
    : "no Docker engine for Linux containers is running";
}

const reason = skipReason();
if (reason) console.warn(`[connector-ssh-host] skipping the SFTP login on ubuntu:24.04: ${reason}`);

/** The private network: the container's loopback carries an address in it. */
const RANGE = "10.77.0.0/24";
const ADDRESS = "10.77.0.1";

const docker = (args: string[]) =>
  spawnSync("docker", args, {
    encoding: "utf8",
    env: { ...process.env, MSYS_NO_PATHCONV: "1" },
  });

/** The server before the step: OpenSSH, the deploy user, the marked volume, the keys. */
const PREPARE = `set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends openssh-server openssh-client procps iproute2 >/dev/null
install -d -m 0755 /run/sshd
useradd --create-home --shell /bin/bash deploy
install -d -m 0755 /srv/storage
printf 'opscrew-volume 1 shop files\\n' > /srv/storage/.opscrew-volume
# No systemd in the container: sshd is started by hand below.
printf '#!/bin/sh\\ncase "$1" in is-active) exit 3 ;; esac\\nexit 0\\n' > /usr/local/sbin/systemctl
chmod 0755 /usr/local/sbin/systemctl
ip addr add ${ADDRESS}/24 dev lo
ssh-keygen -q -t ed25519 -N '' -C '' -f /root/app
ssh-keygen -q -t ed25519 -N '' -C '' -f /root/other
`;

const O = `-o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR`;

/** The step's scripts, then sshd and what each client sees. */
const CHECK = `set -u
sh /t/setup.sh && echo "setup: ok"
sh /t/apply.sh && echo "apply: ok"
echo "requests: $(/usr/lib/openssh/sftp-server -Q requests | tr '\\n' ' ')"
# sshd forks before it listens: wait for the port.
listening() { for _ in $(seq 50); do ss -Hltn "sport = :$1" | grep -q . && return 0; sleep 0.1; done; return 1; }
/usr/sbin/sshd -p 2222
listening 2222
app="-i /root/app ${O} -o Port=2222 -o BindAddress=${ADDRESS}"
sftp_as() { sftp $app -b - opscrew-sftp@${ADDRESS} 2>&1; }
printf 'hello\\n' > /root/up.txt
chmod 0644 /root/up.txt
printf 'pwd\\nput /root/up.txt up.txt\\nmkdir sub\\nget up.txt /root/down.txt\\n' | sftp_as | sed 's/^/upload: /'
echo "read back: $(cat /root/down.txt 2>/dev/null)"
echo "file: $(stat -c '%a %G' /srv/storage/shop/files/up.txt)"
echo "folder: $(stat -c '%a %G' /srv/storage/shop/files/sub)"
if printf 'symlink up.txt link\\n' | sftp_as >/dev/null; then echo "symlink: allowed"; else echo "symlink: refused"; fi
if printf 'ln up.txt hard\\n' | sftp_as >/dev/null; then echo "hard link: allowed"; else echo "hard link: refused"; fi
echo "links on disk: $(ls /srv/storage/shop/files | tr '\\n' ' ')"
printf 'cd /..\\nls -1 /\\n' | sftp_as | sed 's/^/root: /'
if printf 'get /etc/passwd /root/leak\\n' | sftp_as >/dev/null; then echo "escape: allowed"; else echo "escape: refused"; fi
[ ! -e /root/leak ] && echo "leak: none"
ssh -o PreferredAuthentications=password -o PubkeyAuthentication=no ${O} -p 2222 opscrew-sftp@${ADDRESS} true 2>&1 | sed 's/^/password: /'
ssh -i /root/other ${O} -p 2222 -o BindAddress=${ADDRESS} opscrew-sftp@${ADDRESS} true 2>&1 | sed 's/^/other key: /'
ssh $app -tt opscrew-sftp@${ADDRESS} </dev/null 2>&1 | sed 's/^/tty: /'
if ssh $app -W 127.0.0.1:2222 opscrew-sftp@${ADDRESS} </dev/null >/root/fwd 2>&1; then echo "forwarding: allowed"; else echo "forwarding: refused"; fi
sed 's/^/fwd: /' /root/fwd
ssh $app opscrew-sftp@${ADDRESS} 'id; cat /etc/passwd' </dev/null 2>&1 | sed 's/^/cmd: /'
ssh -i /root/app ${O} -p 2222 opscrew-sftp@127.0.0.1 true 2>&1 | sed 's/^/elsewhere: /'
# Research R4, open point 6: %u in AuthorizedKeysFile, and the key file under /etc/opscrew.
variant() {
  install -m 0644 "/t/$1.conf" /etc/ssh/sshd_config.d/20-opscrew-storage.conf
  if sshd -t; then echo "$1 sshd -t: ok"; else echo "$1 sshd -t: refused"; fi
  /usr/sbin/sshd -p "$2"
  listening "$2"
  if echo pwd | sftp -i /root/app ${O} -o Port="$2" -o BindAddress=${ADDRESS} -b - opscrew-sftp@${ADDRESS} >/dev/null 2>&1; then echo "$1 login: ok"; else echo "$1 login: refused"; fi
}
cp ${STORAGE_KEYS_FILE} /etc/ssh/opscrew-storage/opscrew-sftp
variant percent-u 2223
install -d -m 0755 /etc/opscrew/storage
cp ${STORAGE_KEYS_FILE} /etc/opscrew/storage/authorized_keys
variant opscrew-dir 2224
`;

describe.skipIf(reason !== undefined)("the storage server's SFTP login on ubuntu:24.04", () => {
  it("lets only the app's key from the private network upload into /files, and nothing else", {
    timeout: 600_000,
  }, () => {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-storage-sftp-"));
    const name = `opscrew-storage-sftp-${process.pid}`;
    try {
      writeFileSync(join(dir, "prepare.sh"), PREPARE);
      const started = docker([
        "run",
        "-d",
        "--rm",
        "--name",
        name,
        "--label",
        "opscrew-test=storage-sftp",
        "--cap-add",
        "NET_ADMIN",
        "-v",
        `${dir}:/t:ro`,
        UBUNTU,
        "sleep",
        "600",
      ]);
      expect(started.status, started.stderr).toBe(0);
      const prepared = docker(["exec", name, "sh", "/t/prepare.sh"]);
      expect(prepared.status, `${prepared.stdout}\n${prepared.stderr}`).toBe(0);
      const publicKey = docker([
        "exec",
        name,
        "cut",
        "-d",
        " ",
        "-f",
        "1,2",
        "/root/app.pub",
      ]).stdout.trim();

      // The step as OpsCrew plans it for this server.
      const plan = planStorage(
        {
          owner: null,
          user: false,
          edge: false,
          group: { gid: 997, exists: false },
          deploy: { uid: 1000, gid: 1000 },
          allowUsers: [],
          allowGroups: [],
        },
        {
          kind: "sftp-links",
          app: "shop",
          server: "files",
          root: "/srv/storage",
          hostname: "files.example.com",
          networkRange: RANGE,
          publicKey,
          files: [{ path: "compose.yaml", content: "name: opscrew-storage\n" }],
        },
      );
      const [step] = plan.steps;
      if (step === undefined) throw new Error("no step");
      const scripts = stepScripts(plan, step);
      writeFileSync(join(dir, "setup.sh"), scripts.preApply ?? "");
      writeFileSync(join(dir, "apply.sh"), scripts.apply);
      const dropIn = storageSftpDropIn("/srv/storage", "shop");
      const keysAt = (path: string) =>
        dropIn.replace(`AuthorizedKeysFile ${STORAGE_KEYS_FILE}`, `AuthorizedKeysFile ${path}`);
      writeFileSync(join(dir, "percent-u.conf"), keysAt("/etc/ssh/opscrew-storage/%u"));
      writeFileSync(join(dir, "opscrew-dir.conf"), keysAt("/etc/opscrew/storage/authorized_keys"));
      writeFileSync(join(dir, "check.sh"), CHECK);

      const run = docker(["exec", name, "sh", "/t/check.sh"]);
      // ssh ends its own messages with CR LF.
      const out = run.stdout.replaceAll("\r", "");
      expect(run.status, `${out}\n${run.stderr}`).toBe(0);
      // The step's own scripts: sshd -t passes, and sshd -T shows the drop-in's settings in effect.
      expect(out, run.stderr).toContain("setup: ok\napply: ok\n");

      // Open point 6: the requests sftp-server names, and the ones the drop-in refuses.
      const requests = (/^requests: (.*)$/m.exec(out)?.[1] ?? "").trim().split(" ");
      expect(requests).toContain("open");
      expect(
        requests.filter((request) => /link/.test(request) && request !== "readlink").sort(),
      ).toEqual(SFTP_DENIED_REQUESTS.split(",").sort());

      // The app's key from the private network: in /files, upload and read back.
      expect(out).toMatch(/upload: Remote working directory: \/files\n/);
      expect(out).toContain("read back: hello\n");
      // New files 0640 and new folders 0750, in the group Caddy reads through.
      expect(out).toContain("file: 640 opscrew-storage\n");
      expect(out).toContain("folder: 750 opscrew-storage\n");
      expect(out).toContain("symlink: refused\n");
      expect(out).toContain("hard link: refused\n");
      expect(out).toContain("links on disk: sub up.txt \n");
      // The chroot: its root holds only files/, and nothing outside it can be read.
      expect(out).toMatch(/root: sftp> ls -1 \/\nroot: \/files\n/);
      expect(out).toContain("escape: refused\n");
      expect(out).toContain("leak: none\n");
      // No password is even offered; another key, a terminal, forwarding and commands are refused.
      expect(out).toContain("password: opscrew-sftp@10.77.0.1: Permission denied (publickey).");
      expect(out).toContain("other key: opscrew-sftp@10.77.0.1: Permission denied (publickey).");
      expect(out).toContain("tty: PTY allocation request failed");
      expect(out).toContain("forwarding: refused\n");
      // The server refuses the channel ssh -W opens (its open-failure callback).
      expect(out).toContain("fwd: stdio forwarding failed\n");
      expect(out).toContain("cmd: This service allows sftp connections only.\n");
      expect(out).not.toMatch(/uid=\d+|root:x:0:0/);
      // The same key from an address outside the private network (from=).
      expect(out).toContain("elsewhere: opscrew-sftp@127.0.0.1: Permission denied (publickey).");

      // %u is accepted; the drop-in keeps the literal path. Under /etc/opscrew (root-only),
      // sshd can't read the key file as the user, so the login is refused.
      expect(out).toContain("percent-u sshd -t: ok\npercent-u login: ok\n");
      expect(out).toContain("opscrew-dir sshd -t: ok\nopscrew-dir login: refused\n");
    } finally {
      docker(["rm", "-f", "-v", name]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
