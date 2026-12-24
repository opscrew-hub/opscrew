/**
 * Privileged Docker verification for Feature 081 design 14 (T8103):
 * - Point 1: `chattr +i` on an empty folder stops root's `mkdir` in it, and a mount over it works.
 * - Point 4: `cryptsetup open --key-file=-` gets the key through `sudo -n` in an OpenSSH `restrict`
 *   session with no pty, and `visudo -cf` + `sudo -l` refuses any other app, source or extra arg (SC-8103).
 * - Point 5: `dmsetup table` shows no key material after open (kernel keyring `:64:logon:...`).
 * - Point 7: `luksAddKey` with both keys on file descriptors, `open --test-passphrase`, `luksKillSlot`.
 * - Point 8: peak RSS memory of `cryptsetup open` with argon2id capped at 64 MiB.
 * - Point 10 (header size): `opscrew-crypt-header <app>` prints a valid LUKS2 header backup and
 *   measures its size in bytes.
 *
 * Runs only when `OPSCREW_DOCKER_TESTS=1` and a privileged Linux container with loop devices and
 * device-mapper is available; skips with a clear message otherwise.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CRYPT_PBKDF_MEMORY_KB } from "./crypt";
import {
  cryptMarkerText,
  renderCryptConfig,
  renderCryptSudoers,
  renderHeaderScript,
  renderUnlockScript,
} from "./crypt-files";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  if (info.status !== 0 || info.stdout.trim() !== "linux") {
    return "no Docker engine for Linux containers is running";
  }
  const probe = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--privileged",
      "debian:12-slim",
      "sh",
      "-c",
      "test -e /dev/loop-control && test -e /dev/mapper/control",
    ],
    { encoding: "utf8" },
  );
  if (probe.status !== 0) {
    return "privileged Linux container lacks /dev/loop-control or /dev/mapper/control";
  }
  return undefined;
}

const reason = skipReason();
if (reason) {
  console.warn(`[connector-ssh-host] skipping crypt.docker.test.ts: ${reason}`);
}

const PROBE_SCRIPT = `set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends cryptsetup dmsetup e2fsprogs util-linux sudo openssh-server openssh-client time procps >/dev/null 2>&1

APP=shop
MAPPER="opscrew-$APP"
MNT="/srv/crypt/$APP"
FILE="/srv/opscrew-crypt/$APP.luks"

mkdir -p /srv/opscrew-crypt "$MNT" "/srv/apps/$APP" /etc/opscrew/crypt /run/opscrew/unlocked /run/sshd
chmod 0700 /srv/opscrew-crypt
install -m 0755 /t/opscrew-unlock /usr/local/sbin/opscrew-unlock
install -m 0755 /t/opscrew-crypt-header /usr/local/sbin/opscrew-crypt-header
install -m 0600 /t/shop.conf /etc/opscrew/crypt/shop.conf
install -m 0440 /t/sudoers /etc/sudoers.d/opscrew-crypt-shop
visudo -cf /etc/sudoers.d/opscrew-crypt-shop >/dev/null
echo "VISUDO=ok"

useradd -m -s /bin/sh deploy
su -s /bin/sh deploy -c 'sudo -n /usr/local/sbin/opscrew-unlock blog check </dev/null' >/dev/null 2>&1 && echo "SUDO_OTHER_APP=allowed" || echo "SUDO_OTHER_APP=refused"
su -s /bin/sh deploy -c 'sudo -n /usr/local/sbin/opscrew-unlock shop other </dev/null' >/dev/null 2>&1 && echo "SUDO_OTHER_SRC=allowed" || echo "SUDO_OTHER_SRC=refused"
su -s /bin/sh deploy -c 'sudo -n /usr/local/sbin/opscrew-unlock shop check extra </dev/null' >/dev/null 2>&1 && echo "SUDO_EXTRA_ARG=allowed" || echo "SUDO_EXTRA_ARG=refused"

# Create a 64 MiB pre-allocated LUKS2 file and ext4 with marker.
fallocate -l 64M "$FILE"
chmod 0600 "$FILE"
LOOP=$(losetup --find --show --nooverlap "$FILE")
cleanup() {
  umount "$MNT" 2>/dev/null || true
  cryptsetup close "$MAPPER" 2>/dev/null || true
  losetup -d "$LOOP" 2>/dev/null || true
  chattr -i "$MNT" 2>/dev/null || true
}
trap cleanup EXIT

cryptsetup luksFormat --type luks2 --pbkdf argon2id --pbkdf-memory ${CRYPT_PBKDF_MEMORY_KB} --batch-mode --key-file=- "$LOOP" < /t/key1
cryptsetup open --type luks2 --key-file=- "$LOOP" "$MAPPER" < /t/key1
mkfs.ext4 -q -L opscrew-crypt "/dev/mapper/$MAPPER"

# Point 1: chattr +i on empty folder stops root mkdir, and mount over it works.
chattr +i "$MNT"
if mkdir "$MNT/should-fail" 2>/dev/null; then echo "CHATTR_MKDIR=allowed"; else echo "CHATTR_MKDIR=blocked"; fi
mount -o nodev,nosuid "/dev/mapper/$MAPPER" "$MNT"
printf '%s\\n' '${cryptMarkerText("shop")}' > "$MNT/.opscrew-crypt"
echo "MOUNT_OVER_IMMUTABLE=ok"

# Point 5: dmsetup table shows no hex key material (uses kernel keyring).
TABLE=$(dmsetup table --showkeys "$MAPPER")
KEY1_HEX=$(od -An -tx1 -v /t/key1 | tr -d ' \\n')
case "$TABLE" in
  *":logon:"*) echo "DMSETUP_KEYRING=yes" ;;
  *) echo "DMSETUP_KEYRING=no" ;;
esac
case "$TABLE" in
  *"$KEY1_HEX"*) echo "DMSETUP_LEAKS_KEY=yes" ;;
  *) echo "DMSETUP_LEAKS_KEY=no" ;;
esac

# Point 7: luksAddKey with both keys on file descriptors, open --test-passphrase, luksKillSlot. The
# new slot needs the memory cap too: it is the one every later unlock opens.
exec 3</t/key1 4</t/key2
cryptsetup luksAddKey --pbkdf argon2id --pbkdf-memory ${CRYPT_PBKDF_MEMORY_KB} --batch-mode --key-file=/dev/fd/3 "$LOOP" /dev/fd/4
exec 3<&- 4<&-
cryptsetup open --test-passphrase --key-file=- "$LOOP" < /t/key2
echo "TEST_PASSPHRASE_KEY2=ok"
cryptsetup luksKillSlot --key-file=- "$LOOP" 0 < /t/key2
if cryptsetup open --test-passphrase --key-file=- "$LOOP" < /t/key1 2>/dev/null; then
  echo "KEY1_AFTER_KILL=accepted"
else
  echo "KEY1_AFTER_KILL=refused"
fi

# Point 10: header backup size via opscrew-crypt-header.
HDR_BYTES=$(/usr/local/sbin/opscrew-crypt-header shop | wc -c)
echo "HEADER_BYTES=$HDR_BYTES"

# Close everything so we can measure unlock memory (Point 8) and test sshd restrict + sudo -n (Point 4).
umount "$MNT"
cryptsetup close "$MAPPER"
losetup -d "$LOOP"
rm -f /run/opscrew/unlocked/shop

# Point 8: peak RSS (kbytes) of cryptsetup open with argon2id 64 MiB.
LOOP=$(losetup --find --show --nooverlap "$FILE")
RSS_KB=$(/usr/bin/time -f '%M' cryptsetup open --type luks2 --key-file=- "$LOOP" "$MAPPER" < /t/key2 2>&1 >/dev/null | tail -n 1)
echo "UNLOCK_MAX_RSS_KB=$RSS_KB"
cryptsetup close "$MAPPER"
losetup -d "$LOOP"

# Point 4: sshd restrict,command="sudo -n /usr/local/sbin/opscrew-unlock shop check" with no pty.
# /t is mounted read-only, so the login's key lives in root's home.
ssh-keygen -t ed25519 -N '' -f /root/unlock_id >/dev/null
ssh-keygen -A >/dev/null
mkdir -p /home/deploy/.ssh
printf 'restrict,command="sudo -n /usr/local/sbin/opscrew-unlock shop check" %s opscrew-unlock:acme/shop:shop\\n' "$(cat /root/unlock_id.pub)" > /home/deploy/.ssh/authorized_keys
chown -R deploy:deploy /home/deploy/.ssh
chmod 0700 /home/deploy/.ssh
chmod 0600 /home/deploy/.ssh/authorized_keys
# Stub systemctl so the unlock script finishes without PID 1 systemd in a container.
printf '#!/bin/sh\\nexit 0\\n' > /usr/local/bin/systemctl
chmod 0755 /usr/local/bin/systemctl
/usr/sbin/sshd -p 2222
ssh -T -i /root/unlock_id -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -p 2222 deploy@127.0.0.1 < /t/key2
mountpoint -q "$MNT" && echo "SSH_RESTRICT_UNLOCK=ok" || echo "SSH_RESTRICT_UNLOCK=failed"
`;

describe.skipIf(reason !== undefined)(
  "LUKS2 unlock, chattr +i, keyring, rotation and sshd restrict (design 14)",
  () => {
    it("proves design 14 points 1, 4, 5, 7, 8 and 10 in a privileged Debian 12 container", {
      timeout: 300_000,
    }, () => {
      const dir = mkdtempSync(join(tmpdir(), "opscrew-crypt-docker-"));
      try {
        const key1 = randomBytes(32).toString("base64");
        const key2 = randomBytes(32).toString("base64");
        writeFileSync(join(dir, "key1"), `${key1}\n`);
        writeFileSync(join(dir, "key2"), `${key2}\n`);
        writeFileSync(join(dir, "opscrew-unlock"), renderUnlockScript());
        writeFileSync(join(dir, "opscrew-crypt-header"), renderHeaderScript());
        writeFileSync(
          join(dir, "shop.conf"),
          renderCryptConfig({ app: "shop", backing: "file", keyId: "0123456789ab" }),
        );
        writeFileSync(join(dir, "sudoers"), renderCryptSudoers("shop", "deploy"));
        writeFileSync(join(dir, "probe.sh"), PROBE_SCRIPT);

        const run = spawnSync(
          "docker",
          [
            "run",
            "--rm",
            "--privileged",
            "-v",
            `${dir}:/t:ro`,
            "debian:12-slim",
            "sh",
            "/t/probe.sh",
          ],
          { encoding: "utf8" },
        );
        expect(run.status, `stderr:\n${run.stderr}\nstdout:\n${run.stdout}`).toBe(0);

        const out = new Map(
          run.stdout
            .split("\n")
            .filter((line) => line.includes("="))
            .map((line) => {
              const i = line.indexOf("=");
              return [line.slice(0, i), line.slice(i + 1).trim()];
            }),
        );

        // SC-8103: visudo accepts the sudoers file and sudo refuses any other app, source or arg.
        expect(out.get("VISUDO")).toBe("ok");
        expect(out.get("SUDO_OTHER_APP")).toBe("refused");
        expect(out.get("SUDO_OTHER_SRC")).toBe("refused");
        expect(out.get("SUDO_EXTRA_ARG")).toBe("refused");

        // Design 14 point 1: chattr +i blocks root mkdir and allows mount over the empty folder.
        expect(out.get("CHATTR_MKDIR")).toBe("blocked");
        expect(out.get("MOUNT_OVER_IMMUTABLE")).toBe("ok");

        // Design 14 point 4: sshd restrict + sudo -n pipes stdin key with no pty and mounts.
        expect(out.get("SSH_RESTRICT_UNLOCK")).toBe("ok");

        // Design 14 point 5: dmsetup table uses kernel keyring (:logon:) and shows no raw key.
        expect(out.get("DMSETUP_KEYRING")).toBe("yes");
        expect(out.get("DMSETUP_LEAKS_KEY")).toBe("no");

        // Design 14 point 7: luksAddKey via /dev/fd/3 + /dev/fd/4, test-passphrase, luksKillSlot.
        expect(out.get("TEST_PASSPHRASE_KEY2")).toBe("ok");
        expect(out.get("KEY1_AFTER_KILL")).toBe("refused");

        // Design 14 point 8: argon2id capped at 64 MiB keeps peak RSS well under 256 MiB.
        const rssKb = Number(out.get("UNLOCK_MAX_RSS_KB"));
        expect(Number.isFinite(rssKb) && rssKb > 0 && rssKb < 256 * 1024).toBe(true);

        // Design 14 point 10: LUKS2 default header backup is non-empty (~16 MiB).
        const headerBytes = Number(out.get("HEADER_BYTES"));
        expect(Number.isFinite(headerBytes) && headerBytes >= 1024 * 1024).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);
