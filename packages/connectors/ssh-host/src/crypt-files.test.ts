/**
 * Unit tests for T8103 (`crypt-files.ts`): constants, config validation, rendered scripts,
 * systemd unit, sudoers rule (with `visudo -cf` when available and SC-8103 matching rules),
 * tmpfiles line, and SHA-256 helpers.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import {
  CRYPT_CONFIG_DIR,
  CRYPT_DIR,
  CRYPT_FILE_DIR,
  CRYPT_FS_LABEL,
  CRYPT_LOG,
  CRYPT_LOG_LINE_RE,
  CRYPT_MARKER_FILE,
  CRYPT_MOUNT_OPTIONS,
  CRYPT_SCRIPT_VERSION,
  CRYPT_TMPFILES_LINE,
  CRYPT_TMPFILES_PATH,
  cryptConfigPath,
  cryptConfigSha256,
  cryptFilePath,
  cryptLockPath,
  cryptLogPath,
  cryptMapperName,
  cryptMapperPath,
  cryptMarkerText,
  cryptMountPoint,
  cryptSudoersAllows,
  cryptSudoersPath,
  cryptSudoersSha256,
  cryptTmpfilesSha256,
  cryptUnitName,
  cryptUnitPath,
  cryptUnitSha256,
  HEADER_SCRIPT,
  headerScriptSha256,
  renderCryptConfig,
  renderCryptSudoers,
  renderCryptUnit,
  renderHeaderScript,
  renderUnlockScript,
  UNLOCK_SCRIPT,
  UNLOCKED_BUT_HELD,
  UNLOCKED_DIR,
  unlockScriptSha256,
} from "./crypt-files";

const KEY_ID = "0123456789ab";
const SHA256_RE = /^[0-9a-f]{64}$/;

const VISUDO_AVAILABLE = spawnSync("visudo", ["-V"], { encoding: "utf8" }).status === 0;

describe("crypt-files constants and path helpers (T8103)", () => {
  it("exports the plan data-model paths, marker text, mapper name and unit name", () => {
    expect(CRYPT_DIR).toBe("/srv/crypt");
    expect(CRYPT_FILE_DIR).toBe("/srv/opscrew-crypt");
    expect(CRYPT_CONFIG_DIR).toBe("/etc/opscrew/crypt");
    expect(CRYPT_TMPFILES_PATH).toBe("/etc/tmpfiles.d/opscrew-crypt.conf");
    expect(UNLOCK_SCRIPT).toBe("/usr/local/sbin/opscrew-unlock");
    expect(HEADER_SCRIPT).toBe("/usr/local/sbin/opscrew-crypt-header");
    expect(UNLOCKED_DIR).toBe("/run/opscrew/unlocked");
    expect(CRYPT_LOG).toBe(".crypt/unlock.log");
    expect(CRYPT_MARKER_FILE).toBe(".opscrew-crypt");
    expect(CRYPT_FS_LABEL).toBe("opscrew-crypt");
    expect(CRYPT_MOUNT_OPTIONS).toBe("nodev,nosuid");
    expect(CRYPT_TMPFILES_LINE).toBe("d /run/opscrew/unlocked 0755 root root -");

    expect(cryptMountPoint("shop")).toBe("/srv/crypt/shop");
    expect(cryptFilePath("shop")).toBe("/srv/opscrew-crypt/shop.luks");
    expect(cryptConfigPath("shop")).toBe("/etc/opscrew/crypt/shop.conf");
    expect(cryptMapperName("shop")).toBe("opscrew-shop");
    expect(cryptMapperPath("shop")).toBe("/dev/mapper/opscrew-shop");
    expect(cryptUnitName("shop")).toBe("opscrew-crypt-shop.service");
    expect(cryptUnitPath("shop")).toBe("/etc/systemd/system/opscrew-crypt-shop.service");
    expect(cryptSudoersPath("shop")).toBe("/etc/sudoers.d/opscrew-crypt-shop");
    expect(cryptLockPath("shop")).toBe("/run/opscrew/crypt-shop.lock");
    expect(cryptLogPath("shop")).toBe("/srv/apps/shop/.crypt/unlock.log");
    expect(cryptMarkerText("shop")).toBe("opscrew-crypt 1 shop");
  });

  it("rejects invalid app names across path helpers", () => {
    for (const bad of ["", "../etc", "Shop", "a_b", "-shop", "a".repeat(42), "shop;id"]) {
      expect(() => cryptMountPoint(bad)).toThrow();
      expect(() => cryptUnitName(bad)).toThrow();
      expect(() => cryptMarkerText(bad)).toThrow();
    }
  });

  it("validates unlock log lines strictly", () => {
    expect(CRYPT_LOG_LINE_RE.test("2026-12-13T01:02:03Z check unlocked")).toBe(true);
    expect(CRYPT_LOG_LINE_RE.test("2026-12-13T01:02:03Z deploy already")).toBe(true);
    expect(CRYPT_LOG_LINE_RE.test("2026-12-13T01:02:03Z user wrong-key")).toBe(true);
    expect(CRYPT_LOG_LINE_RE.test("2026-12-13T01:02:03Z check wrong-volume")).toBe(true);
    expect(CRYPT_LOG_LINE_RE.test("2026-12-13T01:02:03Z deploy failed")).toBe(true);
    expect(CRYPT_LOG_LINE_RE.test("2026-12-13T01:02:03Z user unlocked extra")).toBe(false);
    expect(CRYPT_LOG_LINE_RE.test("2026-12-13T01:02:03Z root unlocked")).toBe(false);
    expect(CRYPT_LOG_LINE_RE.test("2026-12-13T01:02:03Z check secret=abc")).toBe(false);
  });
});

describe("renderCryptConfig and SHA-256 helpers", () => {
  it("renders file-backed and volume-backed configs deterministically with SHA-256 helpers", () => {
    const fileCfg = renderCryptConfig({ app: "shop", backing: "file", keyId: KEY_ID });
    expect(fileCfg).toBe(
      [
        "schemaVersion=1",
        "app=shop",
        "backing=file",
        "target=/srv/opscrew-crypt/shop.luks",
        "mapper=opscrew-shop",
        `keyId=${KEY_ID}`,
        "",
      ].join("\n"),
    );
    expect(cryptConfigSha256({ app: "shop", backing: "file", keyId: KEY_ID })).toMatch(SHA256_RE);

    const volCfg = renderCryptConfig({
      app: "shop-staging",
      backing: "volume",
      devicePath: "/dev/disk/by-id/scsi-0HC_Volume_12345",
      keyId: KEY_ID,
    });
    expect(volCfg).toBe(
      [
        "schemaVersion=1",
        "app=shop-staging",
        "backing=volume",
        "target=/dev/disk/by-id/scsi-0HC_Volume_12345",
        "mapper=opscrew-shop-staging",
        `keyId=${KEY_ID}`,
        "",
      ].join("\n"),
    );
    expect(
      cryptConfigSha256({
        app: "shop-staging",
        backing: "volume",
        devicePath: "/dev/disk/by-id/scsi-0HC_Volume_12345",
        keyId: KEY_ID,
      }),
    ).toMatch(SHA256_RE);
  });

  it("rejects non-by-id device paths, mismatched file paths and bad key ids", () => {
    expect(() =>
      renderCryptConfig({
        app: "shop",
        backing: "volume",
        devicePath: "/dev/sdb",
        keyId: KEY_ID,
      }),
    ).toThrow();
    expect(() =>
      renderCryptConfig({
        app: "shop",
        backing: "file",
        filePath: "/srv/opscrew-crypt/other.luks",
        keyId: KEY_ID,
      }),
    ).toThrow();
    expect(() =>
      renderCryptConfig({ app: "shop", backing: "file", keyId: "not-hex-1234" }),
    ).toThrow();
  });

  it("provides SHA-256 helpers for scripts, unit, sudoers and tmpfiles", () => {
    expect(unlockScriptSha256()).toMatch(SHA256_RE);
    expect(headerScriptSha256()).toMatch(SHA256_RE);
    expect(cryptUnitSha256("shop")).toMatch(SHA256_RE);
    expect(cryptSudoersSha256("shop", "deploy")).toMatch(SHA256_RE);
    expect(cryptTmpfilesSha256()).toMatch(SHA256_RE);
    expect(cryptUnitSha256("shop")).not.toBe(cryptUnitSha256("blog"));
    expect(cryptSudoersSha256("shop", "deploy")).not.toBe(cryptSudoersSha256("blog", "deploy"));
  });
});

describe("renderUnlockScript and renderHeaderScript", () => {
  it("renders valid POSIX sh with version on line 2, never uses set -x, and only passes --key-file=-", () => {
    const unlock = renderUnlockScript();
    const lines = unlock.split("\n");
    expect(lines[0]).toBe("#!/bin/sh");
    expect(lines[1]).toBe(`# opscrew-unlock version ${CRYPT_SCRIPT_VERSION}`);
    expect(unlock).not.toMatch(/\bset\s+-[a-z]*x/);
    expect(unlock).toContain("--key-file=-");
    expect(unlock).not.toMatch(/--key-file=(?!-)/);
    expect(unlock).toContain("nodev,nosuid");
    expect(unlock).not.toContain("discard");

    const header = renderHeaderScript();
    const hLines = header.split("\n");
    expect(hLines[0]).toBe("#!/bin/sh");
    expect(hLines[1]).toBe(`# opscrew-crypt-header version ${CRYPT_SCRIPT_VERSION}`);
    expect(header).not.toMatch(/\bset\s+-[a-z]*x/);
    expect(header).toContain("/run/opscrew");
    expect(header).toContain("umask 077");
    expect(header).toContain("luksHeaderBackup");
  });

  it("passes sh -n syntax checks for both scripts", () => {
    for (const [name, script] of [
      ["opscrew-unlock", renderUnlockScript()],
      ["opscrew-crypt-header", renderHeaderScript()],
    ] as const) {
      const check = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
      if (check.error) continue;
      expect(check.status, `${name}: ${check.stderr}`).toBe(0);
    }
  });
});

/** The unlock script on a server whose data is locked, or already `open`. */
function unlockServer(open: boolean) {
  const h = new ShellHarness();
  const config = renderCryptConfig({ app: "shop", backing: "file", keyId: KEY_ID });
  h.write("/etc/opscrew/crypt/shop.conf", h.rooted(config));
  h.write("/srv/opscrew-crypt/shop.luks", "");
  h.write("/srv/crypt/shop/.opscrew-crypt", `${cryptMarkerText("shop")}\n`);
  h.write("/srv/apps/shop/compose.yaml", "");
  h.write("/run/opscrew/unlocked/other", "");
  if (open) h.write("/run/opscrew/unlocked/shop", "");
  h.stub("stat", "echo '0 600'", { log: false });
  h.stub("losetup", 'case "$1" in -j) echo "/dev/loop1: x" ;; esac', { log: false });
  h.stub("cryptsetup", "cat > /dev/null", { log: false });
  h.stub("mountpoint", "exit 0", { log: false });
  h.stub("mount", "exit 0", { log: false });
  h.stub("systemctl", 'case "$1" in is-active) exit 3 ;; esac');
  const script = renderUnlockScript()
    .replaceAll('"/run/opscrew"', `"${h.posix("/run/opscrew")}"`)
    .replace('[ -e "$MAPPER_DEV" ]', open ? "true" : "false")
    .replace("set -eu\n", "set -eu\nset -- shop check\n");
  return {
    h,
    unlock: () => {
      h.clearCalls();
      const run = h.run(script, "key\n");
      expect(run).toMatchObject({ status: 0, stderr: "" });
      return { said: run.stdout, calls: h.calls() };
    },
  };
}

describe.skipIf(!BASH_AVAILABLE)("the unlock script while something holds the app (100)", () => {
  let harness: ShellHarness | undefined;
  afterEach(() => harness?.dispose());

  function server(open: boolean) {
    const made = unlockServer(open);
    harness = made.h;
    return made;
  }
  it.each([false, true])("opens the data and starts nothing (open already: %s)", (open) => {
    const { h, unlock } = server(open);
    for (const [line, who] of [
      ["", "A restore"],
      [`rotation ${"ab".repeat(32)}`, "A credential rotation"],
      ["move cloudflare:2026-12-23T10:00:00.000Z", "A move of the app"],
      ["promotion db:2026-12-23T10:00:00.000Z", "A database promotion"],
      ["x", "Something this version of OpsCrew doesn't know"],
    ] as const) {
      h.write("/srv/apps/shop/.snapshots/.held", `${line}\n`);
      const { said, calls } = unlock();
      expect(said).toContain(`The encrypted data of shop is unlocked. ${who}${UNLOCKED_BUT_HELD}`);
      expect(calls.filter((call) => call.includes("systemctl start"))).toEqual([]);
      expect(h.read("/srv/apps/shop/.crypt/unlock.log")).toMatch(
        open ? / check already\n$/ : / check unlocked\n$/,
      );
      expect(h.exists("/run/opscrew/unlocked/shop")).toBe(true);
      if (!open) rmSync(h.native("/run/opscrew/unlocked/shop"));
    }
    rmSync(h.native("/srv/apps/shop/.snapshots/.held"));
    expect(unlock()).toEqual({
      said: "",
      calls: expect.arrayContaining(["systemctl start opscrew-crypt-shop.service"]),
    });
  });
});

describe.skipIf(!BASH_AVAILABLE)("the unlock script before the encrypted deploy (#536)", () => {
  it.each([false, true])("starts the app, which uses the volume (open already: %s)", (open) => {
    const { h, unlock } = unlockServer(open);
    try {
      h.write("/srv/apps/shop/.snapshots/.held", "encryption 2026-12-24T10:00:00Z\n");
      expect(unlock()).toEqual({
        said: "",
        calls: expect.arrayContaining(["systemctl start opscrew-crypt-shop.service"]),
      });
    } finally {
      h.dispose();
    }
  });
});

describe("renderCryptUnit", () => {
  it("renders a oneshot RemainAfterExit unit requiring docker and /srv/crypt/<app>, with no [Install]", () => {
    const unit = renderCryptUnit("shop");
    expect(unit).toContain("Type=oneshot");
    expect(unit).toContain("RemainAfterExit=yes");
    expect(unit).toContain("Requires=docker.service");
    expect(unit).toContain("After=docker.service");
    expect(unit).toContain("RequiresMountsFor=/srv/crypt/shop");
    expect(unit).toContain("ExecStartPre=/usr/bin/mountpoint -q /srv/crypt/shop");
    expect(unit).toContain(
      "ExecStart=-/usr/bin/docker compose --project-directory /srv/apps/shop start",
    );
    expect(unit).toContain(
      "ExecStop=/usr/bin/docker compose --project-directory /srv/apps/shop stop",
    );
    expect(unit).not.toContain("[Install]");
  });
});

describe("renderCryptSudoers (SC-8103)", () => {
  it("renders exactly four fixed-argument command lines and refuses any other app, source or extra argument", () => {
    const sudoers = renderCryptSudoers("shop", "deploy");
    const ruleLines = sudoers
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    expect(ruleLines).toEqual([
      "Defaults!/usr/local/sbin/opscrew-unlock !log_input, !log_output",
      "deploy ALL=(root) NOPASSWD: /usr/local/sbin/opscrew-unlock shop check",
      "deploy ALL=(root) NOPASSWD: /usr/local/sbin/opscrew-unlock shop deploy",
      "deploy ALL=(root) NOPASSWD: /usr/local/sbin/opscrew-unlock shop user",
      "deploy ALL=(root) NOPASSWD: /usr/local/sbin/opscrew-crypt-header shop",
    ]);

    // Allowed exact invocations.
    expect(cryptSudoersAllows(sudoers, "deploy", [UNLOCK_SCRIPT, "shop", "check"])).toBe(true);
    expect(cryptSudoersAllows(sudoers, "deploy", [UNLOCK_SCRIPT, "shop", "deploy"])).toBe(true);
    expect(cryptSudoersAllows(sudoers, "deploy", [UNLOCK_SCRIPT, "shop", "user"])).toBe(true);
    expect(cryptSudoersAllows(sudoers, "deploy", [HEADER_SCRIPT, "shop"])).toBe(true);

    // Refused: another app, another source, extra argument, wrong user, another binary.
    expect(cryptSudoersAllows(sudoers, "deploy", [UNLOCK_SCRIPT, "blog", "check"])).toBe(false);
    expect(cryptSudoersAllows(sudoers, "deploy", [UNLOCK_SCRIPT, "shop", "other"])).toBe(false);
    expect(cryptSudoersAllows(sudoers, "deploy", [UNLOCK_SCRIPT, "shop", "check", "--extra"])).toBe(
      false,
    );
    expect(cryptSudoersAllows(sudoers, "deploy", [UNLOCK_SCRIPT, "shop"])).toBe(false);
    expect(cryptSudoersAllows(sudoers, "deploy", [HEADER_SCRIPT, "blog"])).toBe(false);
    expect(cryptSudoersAllows(sudoers, "deploy", [HEADER_SCRIPT, "shop", "--out"])).toBe(false);
    expect(cryptSudoersAllows(sudoers, "other", [UNLOCK_SCRIPT, "shop", "check"])).toBe(false);
    expect(cryptSudoersAllows(sudoers, "deploy", ["/bin/sh", "-c", "id"])).toBe(false);
  });

  it("rejects invalid deploy usernames", () => {
    for (const bad of ["", "root user", "Deploy", "deploy;id", "deploy\nroot"]) {
      expect(() => renderCryptSudoers("shop", bad)).toThrow();
    }
  });

  it("leaves only the logging settings out for sudo-rs", () => {
    const lines = renderCryptSudoers("shop", "deploy").split("\n");
    expect(renderCryptSudoers("shop", "deploy", { sudoRs: true }).split("\n")).toEqual(
      lines.filter((line) => !line.startsWith("Defaults!")),
    );
  });

  it.skipIf(!VISUDO_AVAILABLE)("is accepted by visudo -cf", () => {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-visudo-"));
    try {
      const file = join(dir, "opscrew-crypt-shop");
      const version = spawnSync("visudo", ["--version"], { encoding: "utf8" }).stdout;
      const sudoRs = version.startsWith("visudo-rs");
      writeFileSync(file, renderCryptSudoers("shop", "deploy", { sudoRs }), { mode: 0o440 });
      const res = spawnSync("visudo", ["-cf", file], { encoding: "utf8" });
      expect(res.status, res.stderr).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
