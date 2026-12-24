// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax in test stubs.
/**
 * Feature 081 (T8111): encrypted snapshots (`crypt-header` gzipped part in `about.json`,
 * locked skip for scheduled snapshots, manual refusal while locked, no-op restore of
 * `crypt-header`), encrypted drills (locked skip, free-space check on `/srv/crypt/<app>/drill`),
 * and byte-for-byte parity for plans without `dataEncryption` (SC-8106).
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { NodeCommandRunner } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { withServices } from "../catalog/__fixtures__/plans";
import { DRILL_APPROVAL_FILE, drillApprovalLine } from "../drill/record";
import { drillCommand } from "../drill/script";
import { HEADER_SCRIPT } from "../runtime/crypt-paths";
import { RESTORE_APPROVAL_FILE, restoreApprovalLine, snapshotScript } from "./snapshot-script";
import { CRYPT_HEADER_FILE, CRYPT_HEADER_PART, snapshotParts } from "./snapshots";

const runner = new NodeCommandRunner();

function encryptedSnapshotPlan() {
  return DeployPlanSchema.parse(
    withServices(
      [{ name: "db", kind: "postgres" }],
      {
        dataEncryption: { backing: "file", sizeGb: 20 },
        snapshots: {
          schedule: { every: "daily", keep: 7 },
          drills: { schedule: "weekly" },
        },
      },
      { provider: "hetzner", domain: "shop.example.com" },
    ),
  );
}

describe("encrypted snapshots and drills (081, T8111)", () => {
  it("adds crypt-header part only for encrypted plans and leaves unencrypted scripts byte for byte unchanged (SC-8106)", () => {
    const plain = DeployPlanSchema.parse(
      withServices(
        [{ name: "db", kind: "postgres" }],
        {
          snapshots: {
            schedule: { every: "daily", keep: 7 },
            drills: { schedule: "weekly" },
          },
        },
        { provider: "hetzner", domain: "shop.example.com" },
      ),
    );
    expect(snapshotParts(plain).map((p) => p.name)).toEqual(["db"]);
    const plainScript = snapshotScript(plain).join("\n");
    expect(plainScript).not.toContain(CRYPT_HEADER_PART);
    expect(plainScript).not.toContain("the data is locked");
    expect(plainScript).not.toContain("/run/opscrew/unlocked");
    expect(drillCommand(plain).join("\n")).not.toContain("crypt_locked");

    const encrypted = encryptedSnapshotPlan();
    expect(snapshotParts(encrypted).map((p) => p.name)).toEqual(["db", CRYPT_HEADER_PART]);
    expect(snapshotScript(encrypted).join("\n")).toContain(HEADER_SCRIPT);
  });

  it("skips scheduled snapshots silently while locked, refuses manual/restore while locked, and captures gzipped crypt-header in manifest when unlocked", async () => {
    const plan = encryptedSnapshotPlan();
    const script = snapshotScript(plan).join("\n");
    const work = mkdtempSync(join(tmpdir(), "opscrew-crypt-snap-"));
    try {
      const appDir = join(work, "apps", "shop");
      const unlockedDir = join(work, "unlocked");
      const binDir = join(work, "bin");
      mkdirSync(appDir, { recursive: true });
      mkdirSync(unlockedDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });

      const scriptPath = join(appDir, "snapshot.sh");
      writeFileSync(scriptPath, script);

      const headerPayload = "LUKS2-FAKE-HEADER-BYTES-FOR-TEST-0123456789";
      const sudoArgsFile = join(work, "sudo-args.txt");
      // Stub `sudo` for `sudo -n /usr/local/sbin/opscrew-crypt-header shop`.
      writeFileSync(
        join(binDir, "sudo"),
        [
          "#!/bin/sh",
          `printf '%s\\n' "$*" > "${sudoArgsFile.replaceAll("\\", "/")}"`,
          `printf '%s' '${headerPayload}'`,
          "",
        ].join("\n"),
      );
      chmodSync(join(binDir, "sudo"), 0o755);

      // Stub `docker` for postgres dump (`snapshot_run`) and `df` for free space check.
      writeFileSync(
        join(binDir, "docker"),
        [
          "#!/bin/sh",
          // If called with `run ... -v <host>:/snapshot ...`, write a dummy db.dump file.
          'snap_dir=""',
          'for arg in "$@"; do',
          '  case "$arg" in',
          '    *:/snapshot | *:/snapshot:*) snap_dir="${arg%:/snapshot*}" ;;',
          "  esac",
          "done",
          'if [ -n "$snap_dir" ]; then printf "PGDMP-FAKE" > "$snap_dir/db.dump"; fi',
          "exit 0",
          "",
        ].join("\n"),
      );
      chmodSync(join(binDir, "docker"), 0o755);

      writeFileSync(
        join(binDir, "df"),
        [
          "#!/bin/sh",
          "echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'",
          "echo '/dev/mapper/opscrew-shop 20971520 1048576 19922944 5% /srv/crypt/shop'",
          "",
        ].join("\n"),
      );
      chmodSync(join(binDir, "df"), 0o755);
      writeFileSync(join(binDir, "flock"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(binDir, "flock"), 0o755);

      const pathSep = process.platform === "win32" ? ";" : ":";
      const baseEnv = {
        ...process.env,
        PATH: `${binDir}${pathSep}${process.env.PATH ?? ""}`,
        OPSCREW_APPS_DIR: join(work, "apps").replaceAll("\\", "/"),
        OPSCREW_EDGE_DIR: join(work, "edge").replaceAll("\\", "/"),
        OPSCREW_UNLOCKED_DIR: unlockedDir.replaceAll("\\", "/"),
        OPSCREW_CRYPT_DIR: join(work, "crypt").replaceAll("\\", "/"),
      };

      // 1. Locked: scheduled snapshot exits 0 writing nothing.
      const lockedScheduled = await runner.run("sh", [scriptPath, "take", "scheduled"], {
        cwd: appDir,
        env: baseEnv,
      });
      expect(lockedScheduled.exitCode, lockedScheduled.stderr).toBe(0);
      expect(lockedScheduled.stdout).toBe("");
      expect(lockedScheduled.stderr).toBe("");
      expect(existsSync(join(appDir, ".snapshots"))).toBe(false);

      // 2. Locked: manual snapshot fails with "the data is locked; run opscrew unlock".
      const lockedManual = await runner.run("sh", [scriptPath, "take", "manual"], {
        cwd: appDir,
        env: baseEnv,
      });
      expect(lockedManual.exitCode).toBe(1);
      expect(lockedManual.stderr).toContain("the data is locked; run opscrew unlock");

      // 3. Locked: restore fails with "the data is locked; run opscrew unlock".
      const lockedRestore = await runner.run("sh", [scriptPath, "restore", "20261213T000000Z"], {
        cwd: appDir,
        env: baseEnv,
      });
      expect(lockedRestore.exitCode).toBe(1);
      expect(lockedRestore.stderr).toContain("the data is locked; run opscrew unlock");

      // 4. Unlocked: manual snapshot captures both db and gzipped crypt-header in about.json.
      writeFileSync(join(unlockedDir, "shop"), "2026-12-13T00:00:00Z user\n");
      const unlockedManual = await runner.run(
        "sh",
        [scriptPath, "take", "manual", "--id", "20261213T010203Z"],
        { cwd: appDir, env: baseEnv },
      );
      expect(unlockedManual.exitCode, unlockedManual.stdout + unlockedManual.stderr).toBe(0);
      expect(unlockedManual.stdout.trim()).toBe("20261213T010203Z");

      const snapDir = join(appDir, ".snapshots", "20261213T010203Z");
      const gzPath = join(snapDir, CRYPT_HEADER_FILE);
      expect(existsSync(gzPath)).toBe(true);
      expect(gunzipSync(readFileSync(gzPath)).toString("utf8")).toBe(headerPayload);
      expect(readFileSync(sudoArgsFile, "utf8").trim()).toBe(`-n ${HEADER_SCRIPT} shop`);

      const manifest = JSON.parse(readFileSync(join(snapDir, "about.json"), "utf8")) as {
        services: Array<{ name: string; kind: string; file?: string; size?: number }>;
      };
      const headerEntry = manifest.services.find((s) => s.name === CRYPT_HEADER_PART);
      expect(headerEntry).toEqual({
        name: CRYPT_HEADER_PART,
        kind: "crypt-header",
        file: CRYPT_HEADER_FILE,
        size: readFileSync(gzPath).length,
      });

      // Offsite copy discovers files via `"file":"..."` in about.json -> crypt-header is carried automatically.
      const aboutRaw = readFileSync(join(snapDir, "about.json"), "utf8");
      const offsiteFiles = [...aboutRaw.matchAll(/"file":"([^"]*)"/g)].map((m) => m[1]);
      expect(offsiteFiles).toContain(CRYPT_HEADER_FILE);

      // 5. Restoring crypt-header is a no-op (never runs luksHeaderRestore).
      const noop = await runner.run(
        "sh",
        [
          "-c",
          `OPSCREW_SNAPSHOT_FUNCTIONS=1 . ./snapshot.sh && part_restore ${CRYPT_HEADER_PART} 20261213T010203Z`,
        ],
        { cwd: appDir, env: baseEnv },
      );
      expect(noop.exitCode, noop.stderr).toBe(0);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("ends no hold of a move into the encrypted volume, and takes no snapshot while it is there (#536)", async () => {
    const work = mkdtempSync(join(tmpdir(), "opscrew-crypt-held-"));
    try {
      const appDir = join(work, "apps", "shop");
      const [binDir, unlockedDir] = [join(work, "bin"), join(work, "unlocked")];
      for (const dir of [join(appDir, ".snapshots"), binDir, unlockedDir]) {
        mkdirSync(dir, { recursive: true });
      }
      const at = (path: string) => join(work, path).replaceAll("\\", "/");
      writeFileSync(join(unlockedDir, "shop"), "2026-12-13T00:00:00Z user\n");
      writeFileSync(
        join(appDir, "snapshot.sh"),
        snapshotScript(encryptedSnapshotPlan()).join("\n"),
      );
      writeFileSync(join(binDir, "flock"), "#!/bin/sh\nexit 0\n");
      // Nothing may stop, start or read a container.
      writeFileSync(join(binDir, "docker"), `#!/bin/sh\necho "$*" >> "${at("docker.log")}"\n`);
      for (const name of ["flock", "docker"]) chmodSync(join(binDir, name), 0o755);
      const held = join(appDir, ".snapshots", ".held");
      const run = (...args: string[]) =>
        runner.run("sh", ["snapshot.sh", ...args], {
          cwd: appDir,
          env: {
            ...process.env,
            PATH: `${binDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
            OPSCREW_APPS_DIR: at("apps"),
            OPSCREW_EDGE_DIR: at("edge"),
            OPSCREW_UNLOCKED_DIR: at("unlocked"),
            OPSCREW_CRYPT_DIR: at("crypt"),
          },
        });
      const commands = [["hold"], ["resume"], ["restore", "20261213T000000Z"], ["take", "manual"]];
      for (const [line, said] of [
        ["encryption 2026-12-24T10:00:00Z\n", "merge the pull request that turns encryption on"],
        ["encryption locked\n", "opscrew unlock"],
      ] as const) {
        writeFileSync(held, line);
        for (const command of commands) {
          const until = Math.floor(Date.now() / 1000) + 1800;
          const approval = restoreApprovalLine("20261213T000000Z", undefined, until);
          writeFileSync(join(appDir, RESTORE_APPROVAL_FILE), `${approval}\n`);
          const ran = await run(...command);
          expect(ran.exitCode, `${command.join(" ")}: ${ran.stdout}${ran.stderr}`).not.toBe(0);
          expect(ran.stderr, command.join(" ")).toContain(said);
          expect(readFileSync(held, "utf8"), command.join(" ")).toBe(line);
        }
      }
      writeFileSync(held, "encryption 2026-12-24T10:00:00Z\n");
      // Midnight: a daily snapshot's time.
      writeFileSync(
        join(binDir, "date"),
        '#!/bin/sh\nPATH=/usr/bin:/bin\n[ "$*" != +%s ] || { echo 1766534400; exit; }\nexec date "$@"\n',
      );
      chmodSync(join(binDir, "date"), 0o755);
      const scheduled = await run("take", "scheduled");
      expect(scheduled.exitCode, scheduled.stderr).toBe(0);
      expect(readFileSync(join(appDir, ".snapshots", "scheduled.log"), "utf8")).toMatch(
        /skipped this scheduled snapshot: .*merge the pull request/,
      );
      expect(existsSync(join(work, "docker.log"))).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("records a drill skip ('the data is locked') while locked and checks df on /srv/crypt/<app>/drill when unlocked", async () => {
    const plan = encryptedSnapshotPlan();
    const script = snapshotScript(plan).join("\n");
    const work = mkdtempSync(join(tmpdir(), "opscrew-crypt-drill-"));
    try {
      const appDir = join(work, "apps", "shop");
      const unlockedDir = join(work, "unlocked");
      const cryptDir = join(work, "crypt");
      const binDir = join(work, "bin");
      mkdirSync(appDir, { recursive: true });
      mkdirSync(unlockedDir, { recursive: true });
      mkdirSync(join(cryptDir, "shop", "drill"), { recursive: true });
      mkdirSync(binDir, { recursive: true });

      const scriptPath = join(appDir, "snapshot.sh");
      writeFileSync(scriptPath, script);

      // Write a valid manual drill approval so the drill reaches the locked check.
      const expires = Math.floor(Date.now() / 1000) + 300;
      const approval = `${drillApprovalLine({ id: "20261213T010203Z", action: "drill", expiresAt: expires })}\n`;
      writeFileSync(join(appDir, DRILL_APPROVAL_FILE), approval);
      writeFileSync(join(binDir, "flock"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(binDir, "flock"), 0o755);

      const pathSep = process.platform === "win32" ? ";" : ":";
      const baseEnv = {
        ...process.env,
        PATH: `${binDir}${pathSep}${process.env.PATH ?? ""}`,
        OPSCREW_APPS_DIR: join(work, "apps").replaceAll("\\", "/"),
        OPSCREW_EDGE_DIR: join(work, "edge").replaceAll("\\", "/"),
        OPSCREW_UNLOCKED_DIR: unlockedDir.replaceAll("\\", "/"),
        OPSCREW_CRYPT_DIR: cryptDir.replaceAll("\\", "/"),
      };

      // 1. Locked: manual drill exits 3 (skipped), prints "the data is locked", records skipped.
      const lockedDrill = await runner.run("sh", [scriptPath, "drill", "20261213T010203Z"], {
        cwd: appDir,
        env: baseEnv,
      });
      expect(lockedDrill.exitCode, lockedDrill.stdout + lockedDrill.stderr).toBe(3);
      expect(lockedDrill.stderr).toContain("the data is locked");
      expect(lockedDrill.stdout).toContain("drill-record ");
      expect(lockedDrill.stdout).toContain(" skipped ");
      expect(lockedDrill.stdout).toContain("reason=crypt_locked");

      // 2. Unlocked: verify drill checks df -Pk on /srv/crypt/<app>/drill (returns low disk to stop right after df).
      writeFileSync(join(unlockedDir, "shop"), "2026-12-13T00:00:00Z user\n");
      const snapDir = join(appDir, ".snapshots", "20261213T010203Z");
      mkdirSync(snapDir, { recursive: true });
      writeFileSync(join(snapDir, "db.dump"), "fake");
      writeFileSync(join(snapDir, "taken"), "2026-12-13T01:02:03Z\n");
      writeFileSync(
        join(snapDir, "about.json"),
        JSON.stringify({
          id: "20261213T010203Z",
          kind: "manual",
          taken: "2026-12-13T01:02:03Z",
          version: `sha256:${"a".repeat(64)}`,
          services: [{ name: "db", kind: "postgres", file: "db.dump", size: 4 }],
        }),
      );
      const dfArgsFile = join(work, "df-args.txt");
      writeFileSync(
        join(binDir, "df"),
        [
          "#!/bin/sh",
          `printf '%s\\n' "$*" > "${dfArgsFile.replaceAll("\\", "/")}"`,
          "echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'",
          "echo '/dev/mapper/opscrew-shop 10000 9999 1 99% /srv/crypt/shop'",
          "",
        ].join("\n"),
      );
      chmodSync(join(binDir, "df"), 0o755);
      writeFileSync(join(binDir, "docker"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(binDir, "docker"), 0o755);
      writeFileSync(join(appDir, DRILL_APPROVAL_FILE), approval);

      const unlockedDrill = await runner.run("sh", [scriptPath, "drill", "20261213T010203Z"], {
        cwd: appDir,
        env: baseEnv,
      });
      expect(unlockedDrill.exitCode).toBe(3);
      expect(unlockedDrill.stdout).toContain("reason=disk");
      expect(readFileSync(dfArgsFile, "utf8").trim()).toBe(
        `-Pk ${join(cryptDir, "shop", "drill").replaceAll("\\", "/")}`,
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
