/**
 * The runner's GnuPG key with the real gpg (feature 127, D3): made without a passphrase and with no
 * expiry date, usable from the folder alone, kept by a second run, and read by a file encrypted the
 * way git-secret does it. Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { scriptsFor } from "./__fixtures__/helpers";
import { inspectRunnersScript } from "./inspect";
import { parseRunnerGpgKey, parseRunnerKeys } from "./runner-keys";

const ENABLED =
  process.env.OPSCREW_DOCKER_TESTS === "1" && spawnSync("docker", ["info"]).status === 0;
if (!ENABLED) {
  console.warn(
    "[connector-ssh-host] skipping runner-keys.docker.test.ts: set OPSCREW_DOCKER_TESTS=1",
  );
}

/** Debian 12 has GnuPG 2.2, Ubuntu 24.04 and Debian 13 have 2.4. */
describe.runIf(ENABLED)("the runner's GnuPG key with real gpg", () => {
  it.each(["debian:12-slim", "debian:13-slim", "ubuntu:24.04"])(
    "on %s",
    (image) => {
      const params = { app: "shop", user: "deploy", kind: "gpg", install: true };
      const scripts = scriptsFor({ id: "runner-sops", params });
      const removal = scriptsFor({ id: "runner-sops", params: { app: "shop", remove: true } });
      const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
      const deploy = (script: string) => `runuser -u deploy -- sh -c ${quoted(script)}`;
      const script = `set -eu
useradd -m deploy
install -d -o deploy /srv/runners
sh -c ${quoted(scripts.preApply ?? "exit 1")}
echo "== check"; ${deploy(scripts.check)}
echo "== first"; ${deploy(scripts.apply)}
echo "== verify"; ${deploy(scripts.verify)}
echo "== second"; ${deploy(scripts.apply)}
echo "== inspect"; ${deploy(inspectRunnersScript())}
echo "== agents"; pgrep -u deploy -l gpg-agent || echo none
echo "== expiry"; ${deploy('gpg --homedir /srv/runners/shop/.sops/gpg --batch --with-colons -k 2>/dev/null | awk -F: \'$1 == "pub" || $1 == "sub" { print "[" $7 "]" }\'')}
export GNUPGHOME=/root/user; mkdir -m 0700 "$GNUPGHOME"
gpg --batch --quiet --import /srv/runners/shop/.sops/gpg.pub
mail=$(cut -d ' ' -f 2 /srv/runners/shop/.sops/gpg.id)
echo 'A=opened' | gpg --batch --quiet --no-tty --trust-model always --encrypt -r "$mail" > /home/deploy/file.secret
chmod 0644 /home/deploy/file.secret
echo "== open"; ${deploy("gpg --homedir /srv/runners/shop/.sops/gpg --batch --no-tty --quiet --decrypt /home/deploy/file.secret 2>/dev/null")}
echo "== remove"; ${deploy(removal.apply)}
echo "== left"; ls -A /srv/runners/shop; echo end`;
      const run = spawnSync("docker", ["run", "--rm", "-i", image, "sh"], {
        input: script,
        encoding: "utf8",
        timeout: 240_000,
      });
      expect(run.status, run.stderr.slice(-2000)).toBe(0);
      const part = (name: string) =>
        (run.stdout.split(`== ${name}\n`)[1] ?? "").split("\n== ")[0]?.replace(/^== .*$/ms, "") ??
        "";
      expect(part("check")).toContain("state=change");
      const key = parseRunnerGpgKey(part("first"));
      expect(key?.email).toMatch(/^opscrew-runner-[0-9a-f]{8}@shop\.invalid$/);
      expect(parseRunnerGpgKey(part("second"))).toEqual(key);
      expect(parseRunnerKeys(part("inspect")).get("shop")?.gpg).toEqual({
        whole: true,
        fingerprint: key?.fingerprint,
        email: key?.email,
      });
      expect(part("expiry").trim().split("\n")).toEqual(["[]", "[]"]);
      expect(part("open").trim()).toBe("A=opened");
      expect(part("remove")).toContain(`runner.removedKey=gpg ${key?.fingerprint} ${key?.email}`);
      expect(part("left").trim()).toBe("end");
      expect(run.stdout).not.toContain("PRIVATE KEY");
    },
    300_000,
  );
});
