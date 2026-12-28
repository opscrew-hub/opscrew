/**
 * Tests for T8106 (`crypt-move.ts`):
 * - `planCryptMoveIn` & `planCryptMoveOut`: lists every folder & volume with bytes, downtime
 *   estimate (bytes / 100 MB/s, >= 1 min, called an estimate), typed name (`<app>-encrypt` /
 *   `allowDestroy` + `<app>-encryption`), and unencrypted-backups notice;
 * - real-shell move-in: lock, stop, copy & verify counts/bytes, switch compose & `.snapshots`,
 *   start & health check, then remove old data & volumes & `fstrim`; rollback on failure at copy,
 *   verify, compose, or health check restores previous compose & restarts on old data;
 * - real-shell move-out: reverse copy & verify, replace `.snapshots` symlink with folder, switch
 *   compose, start & health check, then stop unit, unmount, close, detach, remove file/config/unit/
 *   sudoers, remove tmpfiles only when no other app has `.crypt/`, `chattr -i`, `rmdir` mount point;
 * - stopped app (079 `.stopped`) stays stopped after both move-in and move-out;
 * - `applyCryptMoveIn` & `applyCryptMoveOut` enforce plan hash, typed confirmation, `allowDestroy`,
 *   and compose SHA-256.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { LOST_OUTPUT } from "./__fixtures__/lost-output";
import { BASH_AVAILABLE } from "./__fixtures__/shell-harness";
import { cryptMarkerText } from "./crypt-files";
import {
  applyCryptMoveIn,
  applyCryptMoveOut,
  CRYPT_MOVE_BACKUP_NOTICE,
  cryptMoveInput,
  estimateCryptMoveMinutes,
  parseCryptMoveInventory,
  planCryptMoveIn,
  planCryptMoveOut,
  renderCryptMoveInScript,
  renderCryptMoveInventoryScript,
  renderCryptMoveOutScript,
} from "./crypt-move";

const SH_OK =
  BASH_AVAILABLE &&
  spawnSync("sh", ["-c", "command -v awk base64 sha256sum find mktemp"]).status === 0;
if (!SH_OK) {
  console.warn("[connector-ssh-host] skipping crypt-move shell tests: POSIX sh tools missing");
}

function toPosix(dir: string): string {
  const res = spawnSync("bash", ["-c", 'cd "$1" && pwd', "_", dir], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`bash pwd failed: ${res.stderr}`);
  return res.stdout.trim();
}

const ROOTS: string[] = [];
afterEach(() => {
  while (ROOTS.length > 0) {
    const dir = ROOTS.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const SCRIPT = "# snapshot.sh\n";
const OLD_COMPOSE =
  "services:\n  db:\n    volumes:\n      - /srv/data/shop/db:/var/lib/postgresql/data\n";
const NEW_COMPOSE =
  "services:\n  db:\n    volumes:\n      - /srv/crypt/shop/data/db:/var/lib/postgresql/data\n";

function rootMoveScript(script: string, root: string): string {
  const paths = [
    "/srv/apps",
    "/srv/data",
    "/srv/crypt",
    "/srv/opscrew-crypt",
    "/etc/opscrew",
    "/etc/systemd/system",
    "/etc/sudoers.d",
    "/etc/tmpfiles.d",
    "/run/opscrew",
  ];
  const re = new RegExp(
    `(${paths.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
    "g",
  );
  return script
    .replace(
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      `PATH=${root}/bin:/usr/bin:/bin`,
    )
    .replace(re, `${root}$1`);
}

interface MoveHarness {
  readonly dir: string;
  readonly root: string;
  write(rel: string, content: string): void;
  read(rel: string): string | undefined;
  exists(rel: string): boolean;
  calls(): string[];
  stub(name: string, body: string, opts?: { log?: boolean }): void;
  run(
    script: string,
    composeYaml: string,
  ): { status: number | null; stdout: string; stderr: string };
  /** {@link run} over a connection that is lost; the exit code. */
  runLost(script: string, composeYaml: string): number | null;
}

function createMoveHarness(
  opts: { failUpOnEncrypted?: boolean; failUpOnUnencrypted?: boolean; failCopyOn?: string } = {},
): MoveHarness {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-crypt-move-"));
  ROOTS.push(dir);
  const root = toPosix(dir);

  const write = (rel: string, content: string): void => {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  const read = (rel: string): string | undefined => {
    const full = join(dir, rel);
    return existsSync(full) ? readFileSync(full, "utf8") : undefined;
  };
  const exists = (rel: string): boolean => existsSync(join(dir, rel));
  const stub = (name: string, body: string, options: { log?: boolean } = {}): void => {
    const file = join(dir, "bin", name);
    mkdirSync(dirname(file), { recursive: true });
    const log = options.log === false ? "" : `printf '%s\\n' "${name} $*" >> '${root}/calls.log'\n`;
    writeFileSync(file, `#!/bin/sh\nR='${root}'\nS='${root}/state'\n${log}${body}\n`);
    chmodSync(file, 0o755);
  };

  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "state"), { recursive: true });
  mkdirSync(join(dir, "srv/crypt/shop"), { recursive: true });
  write("/srv/crypt/shop/.opscrew-crypt", `${cryptMarkerText("shop")}\n`);
  write("/state/mounted-shop", "1");

  stub("flock", "exit 0", { log: false });
  stub("sleep", "exit 0", { log: false });
  // The real one writes out every disk of the test machine, and can wait for a busy one for minutes.
  stub("sync", "exit 0", { log: false });
  stub("mountpoint", `name="\${2##*/}"; [ -f "$S/mounted-$name" ]`, { log: false });
  stub(
    "docker",
    `if [ "$1" = "compose" ] && [ "$4" = "up" ]; then
  c=$(cat "$3/compose.yaml" 2>/dev/null || true)
  ${opts.failUpOnEncrypted ? 'case "$c" in */srv/crypt/*) echo "health check failed" >&2; exit 1 ;; esac' : ""}
  ${opts.failUpOnUnencrypted ? 'case "$c" in */srv/data/*) echo "health check failed" >&2; exit 1 ;; esac' : ""}
  exit 0
fi
exit 0`,
  );
  stub("fstrim", "exit 0");
  stub("systemctl", "exit 0");
  // What is below the volume's mount point, for the hold there.
  stub("mount", `mkdir -p "$3/shop"`);
  stub(
    "umount",
    `case "$1" in *.below) rm -rf "$1/shop"; exit 0 ;; esac
name="\${1##*/}"; rm -f "$S/mounted-$name" "$1/.opscrew-crypt"; exit 0`,
  );
  stub("cryptsetup", "exit 0");
  stub(
    "losetup",
    `case "$1" in
  -j) echo "/dev/loop5: ($2)"; exit 0 ;;
  -d) exit 0 ;;
esac
exit 0`,
  );
  stub("chattr", "exit 0");

  if (opts.failCopyOn !== undefined) {
    const realCp = spawnSync("bash", ["-c", "command -v cp"], { encoding: "utf8" }).stdout.trim();
    stub(
      "cp",
      `case "$*" in *${opts.failCopyOn}*) echo "cp I/O error" >&2; exit 1 ;; esac
exec '${realCp}' "$@"`,
      { log: false },
    );
  }

  const run = (script: string, composeYaml: string) => {
    const file = join(dir, "move.sh");
    writeFileSync(file, rootMoveScript(script, root));
    const res = spawnSync("sh", [`${root}/move.sh`], {
      input: cryptMoveInput({ composeYaml, snapshotScript: SCRIPT }),
      encoding: "utf8",
      env: { ...process.env, MSYS: "winsymlinks:lnk" },
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  };

  /** {@link run} over a connection that is lost before the script writes anything. */
  const runLost = (script: string, composeYaml: string) => {
    writeFileSync(join(dir, "move.sh"), rootMoveScript(script, root));
    const res = spawnSync("sh", ["-c", LOST_OUTPUT, `${root}/move.sh`], {
      input: cryptMoveInput({ composeYaml, snapshotScript: SCRIPT }),
      encoding: "utf8",
      env: { ...process.env, MSYS: "winsymlinks:lnk" },
    });
    return res.status;
  };

  return {
    dir,
    root,
    write,
    read,
    exists,
    calls: () => (read("/calls.log") ?? "").split("\n").filter(Boolean),
    stub,
    run,
    runLost,
  };
}

describe("planCryptMoveIn and planCryptMoveOut (T8106)", () => {
  it("lists every folder and volume with bytes, downtime estimate, typed confirmation and backup notice", () => {
    expect(estimateCryptMoveMinutes(0)).toBe(1);
    expect(estimateCryptMoveMinutes(100 * 1024 * 1024 * 60 * 3)).toBe(3);

    const { plan: inPlan, planHash: inHash } = planCryptMoveIn({
      app: "shop",
      backing: "file",
      items: [
        {
          kind: "data",
          name: "db",
          sourcePath: "/srv/data/shop/db",
          destPath: "/srv/crypt/shop/data/db",
          bytes: 12_000_000_000,
        },
        {
          kind: "volume",
          name: "redis_data",
          sourcePath: "/var/lib/docker/volumes/shop_redis/_data",
          destPath: "/srv/crypt/shop/volumes/redis_data",
          dockerVolume: "shop_redis",
          bytes: 500_000_000,
        },
      ],
      snapshotsBytes: 1_000_000_000,
      composeYaml: NEW_COMPOSE,
      snapshotScript: SCRIPT,
    });
    expect(inHash).toMatch(/^[0-9a-f]{64}$/);
    expect(inPlan.allowDestroy).toBe(false);
    expect(inPlan.confirmPhrase).toBe("shop-encrypt");
    expect(inPlan.downtimeEstimateMinutes).toBe(3);
    expect(inPlan.backupNotice).toBe(CRYPT_MOVE_BACKUP_NOTICE);
    expect(inPlan.summary).toContain("/srv/data/shop/db");
    expect(inPlan.summary).toContain("about 11.2 GB");
    expect(inPlan.summary).toContain("estimate");
    expect(inPlan.summary).toContain(CRYPT_MOVE_BACKUP_NOTICE);

    const { plan: outPlan } = planCryptMoveOut({
      app: "shop",
      backing: "file",
      items: [
        {
          kind: "data",
          name: "db",
          sourcePath: "/srv/crypt/shop/data/db",
          destPath: "/srv/data/shop/db",
          bytes: 12_000_000_000,
        },
      ],
      composeYaml: OLD_COMPOSE,
      snapshotScript: SCRIPT,
    });
    expect(outPlan.allowDestroy).toBe(true);
    expect(outPlan.confirmPhrase).toBe("shop-encryption");
    expect(outPlan.summary).toContain("allowDestroy");
    expect(outPlan.summary).toContain(CRYPT_MOVE_BACKUP_NOTICE);
  });

  it("binds the approval to what moves where, not to sizes that change while the app runs", () => {
    const db = {
      kind: "data" as const,
      name: "db",
      sourcePath: "/srv/data/shop/db",
      destPath: "/srv/crypt/shop/data/db",
      bytes: 12_000_000_000,
    };
    const hashOf = (over: Partial<Parameters<typeof planCryptMoveIn>[0]> = {}) =>
      planCryptMoveIn({
        app: "shop",
        backing: "file",
        items: [db],
        snapshotsBytes: 1_000_000,
        composeYaml: NEW_COMPOSE,
        snapshotScript: SCRIPT,
        ...over,
      }).planHash;
    expect(hashOf({ items: [{ ...db, bytes: 99_000_000_000 }] })).toBe(hashOf());
    expect(hashOf({ snapshotsBytes: 2_000_000 })).toBe(hashOf());

    expect(hashOf({ snapshotsBytes: 0 })).not.toBe(hashOf());
    expect(hashOf({ items: [{ ...db, destPath: "/srv/crypt/shop/data/db2" }] })).not.toBe(hashOf());
    expect(hashOf({ items: [db, { ...db, name: "cache" }] })).not.toBe(hashOf());
    expect(hashOf({ composeYaml: OLD_COMPOSE })).not.toBe(hashOf());
    expect(hashOf({ snapshotScript: "# another\n" })).not.toBe(hashOf());
    // What the move leaves behind is approved too.
    const anonymous = [{ service: "db", path: "/var/cache/db" }];
    expect(hashOf({ anonymous })).not.toBe(hashOf());
  });

  it("names the volumes without a name that it leaves behind", () => {
    const input = {
      app: "shop",
      backing: "file" as const,
      items: [],
      anonymous: [{ service: "db", path: "/var/cache/db" }],
      composeYaml: NEW_COMPOSE,
      snapshotScript: SCRIPT,
    };
    for (const { plan } of [planCryptMoveIn(input), planCryptMoveOut(input)]) {
      expect(plan.summary).toMatch(/NOT moved: what db keeps in \/var\/cache\/db.*empty/);
    }
  });

  it("enforces hash, typed confirmation, allowDestroy and compose SHA-256 in apply helpers", async () => {
    const { plan: inPlan, planHash: inHash } = planCryptMoveIn({
      app: "shop",
      backing: "file",
      items: [],
      composeYaml: NEW_COMPOSE,
      snapshotScript: SCRIPT,
    });
    const { plan: outPlan, planHash: outHash } = planCryptMoveOut({
      app: "shop",
      backing: "file",
      items: [],
      composeYaml: OLD_COMPOSE,
      snapshotScript: SCRIPT,
    });
    const seenCommands: string[] = [];
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run(command) {
        seenCommands.push(command);
        if (command.includes("sudo-password")) {
          return { exitCode: 0, stdout: "root\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    await expect(
      applyCryptMoveIn(remote, inPlan, {
        approvedHash: "0".repeat(64),
        confirmPhrase: "shop-encrypt",
        composeYaml: NEW_COMPOSE,
        snapshotScript: SCRIPT,
      }),
    ).rejects.toThrow(/not the one that was approved/);

    await expect(
      applyCryptMoveIn(remote, inPlan, {
        approvedHash: inHash,
        confirmPhrase: "wrong",
        composeYaml: NEW_COMPOSE,
        snapshotScript: SCRIPT,
      }),
    ).rejects.toThrow(/shop-encrypt/);

    await expect(
      applyCryptMoveIn(remote, inPlan, {
        approvedHash: inHash,
        confirmPhrase: "shop-encrypt",
        composeYaml: "different compose",
        snapshotScript: SCRIPT,
      }),
    ).rejects.toThrow(/compose\.yaml/);

    await expect(
      applyCryptMoveIn(remote, inPlan, {
        approvedHash: inHash,
        confirmPhrase: "shop-encrypt",
        composeYaml: NEW_COMPOSE,
        snapshotScript: "# another\n",
      }),
    ).rejects.toThrow(/snapshot\.sh/);

    await expect(
      applyCryptMoveOut(remote, outPlan, {
        approvedHash: outHash,
        confirmPhrase: "shop-encryption",
        composeYaml: OLD_COMPOSE,
        snapshotScript: SCRIPT,
      }),
    ).rejects.toThrow(/allowDestroy/);

    await expect(
      applyCryptMoveOut(remote, outPlan, {
        approvedHash: outHash,
        confirmPhrase: "shop-encryption",
        allowDestroy: true,
        composeYaml: OLD_COMPOSE,
        snapshotScript: SCRIPT,
      }),
    ).resolves.toBeUndefined();
    expect(seenCommands.some((c) => c.includes("sudo-password"))).toBe(true);

    // Docker-group privilege routes move through the pinned root nsenter container (Finding 2).
    const dockerCommands: string[] = [];
    const dockerRemote: RemoteExec = {
      host: "198.51.100.10",
      async run(command) {
        dockerCommands.push(command);
        if (command.includes("sudo-password")) {
          return { exitCode: 0, stdout: "docker\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const rootImage = `caddy:2.10-alpine@sha256:${"a".repeat(64)}`;
    await expect(
      applyCryptMoveIn(dockerRemote, inPlan, {
        approvedHash: inHash,
        confirmPhrase: "shop-encrypt",
        composeYaml: NEW_COMPOSE,
        snapshotScript: SCRIPT,
        rootImage,
      }),
    ).resolves.toBeUndefined();
    expect(dockerCommands.some((c) => c.includes("nsenter") && c.includes(rootImage))).toBe(true);

    // No root privilege is refused cleanly.
    const noPrivRemote: RemoteExec = {
      host: "198.51.100.10",
      async run() {
        return { exitCode: 0, stdout: "none\n", stderr: "" };
      },
    };
    await expect(
      applyCryptMoveIn(noPrivRemote, inPlan, {
        approvedHash: inHash,
        confirmPhrase: "shop-encrypt",
        composeYaml: NEW_COMPOSE,
        snapshotScript: SCRIPT,
      }),
    ).rejects.toThrow(/cannot become root/);
  });
});

describe.skipIf(!SH_OK)("crypt-move real-shell execution (T8106)", () => {
  it("moves data and .snapshots into /srv/crypt/<app>, verifies counts/bytes, switches compose, starts, then cleans up and runs fstrim", () => {
    const { plan } = planCryptMoveIn({
      app: "shop",
      backing: "file",
      items: [
        {
          kind: "data",
          name: "db",
          sourcePath: "/srv/data/shop/db",
          destPath: "/srv/crypt/shop/data/db",
          bytes: 16,
        },
        {
          kind: "volume",
          name: "cache_data",
          sourcePath: "/srv/data/shop/vol-cache",
          destPath: "/srv/crypt/shop/volumes/cache_data",
          dockerVolume: "shop_cache",
          bytes: 8,
        },
      ],
      composeYaml: NEW_COMPOSE,
      snapshotScript: SCRIPT,
    });
    const h = createMoveHarness();
    h.write("/srv/apps/shop/compose.yaml", OLD_COMPOSE);
    h.write("/srv/data/shop/db/PG_VERSION", "17\n");
    h.write("/srv/data/shop/db/rows.dat", "hello encrypted");
    h.write("/srv/data/shop/vol-cache/k.bin", "12345678");
    h.write("/srv/apps/shop/.snapshots/20261213T000000Z/about.json", '{"id":"1"}\n');

    const res = h.run(renderCryptMoveInScript(plan), NEW_COMPOSE);
    expect(res.status, res.stderr).toBe(0);

    // The same over a connection that is lost: the move goes on to its end (#671).
    const lost = createMoveHarness();
    lost.write("/srv/apps/shop/compose.yaml", OLD_COMPOSE);
    lost.write("/srv/data/shop/db/PG_VERSION", "17\n");
    lost.write("/srv/data/shop/db/rows.dat", "hello encrypted");
    lost.write("/srv/data/shop/vol-cache/k.bin", "12345678");
    expect(lost.runLost(renderCryptMoveInScript(plan), NEW_COMPOSE)).toBe(0);
    expect(lost.read("/srv/crypt/shop/data/db/rows.dat")).toBe("hello encrypted");
    expect(lost.read("/srv/apps/shop/compose.yaml")).toBe(NEW_COMPOSE);
    expect(lost.calls().some((c) => c.startsWith("docker compose") && c.includes(" up "))).toBe(
      true,
    );

    // Data copied & verified into /srv/crypt/shop, old data removed, compose updated, fstrim ran.
    expect(h.read("/srv/crypt/shop/data/db/rows.dat")).toBe("hello encrypted");
    expect(h.read("/srv/crypt/shop/volumes/cache_data/k.bin")).toBe("12345678");
    expect(h.read("/srv/crypt/shop/snapshots/20261213T000000Z/about.json")).toBe('{"id":"1"}\n');
    expect(h.read("/srv/apps/shop/compose.yaml")).toBe(NEW_COMPOSE);
    expect(h.exists("/srv/data/shop/db")).toBe(false);
    expect(h.calls()).toContain("docker volume rm shop_cache");
    expect(h.calls()).toContain("fstrim -v /");
  });

  it("rolls back compose.yaml and restarts on old data if copy fails or health check fails before removal", () => {
    const { plan } = planCryptMoveIn({
      app: "shop",
      backing: "file",
      items: [
        {
          kind: "data",
          name: "db",
          sourcePath: "/srv/data/shop/db",
          destPath: "/srv/crypt/shop/data/db",
          bytes: 15,
        },
      ],
      composeYaml: NEW_COMPOSE,
      snapshotScript: SCRIPT,
    });

    // Failing copy step.
    {
      const h = createMoveHarness({ failCopyOn: "/srv/data/shop/db" });
      h.write("/srv/apps/shop/compose.yaml", OLD_COMPOSE);
      h.write("/srv/data/shop/db/rows.dat", "keep me");
      const res = h.run(renderCryptMoveInScript(plan), NEW_COMPOSE);
      expect(res.status).not.toBe(0);
      expect(h.read("/srv/apps/shop/compose.yaml")).toBe(OLD_COMPOSE);
      expect(h.read("/srv/data/shop/db/rows.dat")).toBe("keep me");
      expect(h.calls().some((c) => c.startsWith("docker compose") && c.includes(" up "))).toBe(
        true,
      );
    }

    // Failing health check after switch.
    {
      const h = createMoveHarness({ failUpOnEncrypted: true });
      h.write("/srv/apps/shop/compose.yaml", OLD_COMPOSE);
      h.write("/srv/data/shop/db/rows.dat", "keep me");
      h.write("/srv/apps/shop/.snapshots/20261213T000000Z/about.json", "{}");
      const res = h.run(renderCryptMoveInScript(plan), NEW_COMPOSE);
      expect(res.status).not.toBe(0);
      expect(h.read("/srv/apps/shop/compose.yaml")).toBe(OLD_COMPOSE);
      expect(h.read("/srv/data/shop/db/rows.dat")).toBe("keep me");
      expect(h.exists("/srv/apps/shop/.snapshots/20261213T000000Z/about.json")).toBe(true);
      expect(h.calls().some((c) => c.startsWith("fstrim"))).toBe(false);
    }
  });

  it("moves data out, replaces .snapshots symlink with folder, tears down LUKS artifacts, and keeps tmpfiles when another app has .crypt/", () => {
    const { plan } = planCryptMoveOut({
      app: "shop",
      backing: "file",
      items: [
        {
          kind: "data",
          name: "db",
          sourcePath: "/srv/crypt/shop/data/db",
          destPath: "/srv/data/shop/db",
          bytes: 15,
        },
      ],
      composeYaml: OLD_COMPOSE,
      snapshotScript: SCRIPT,
    });

    // Case 1: last encrypted app -> tmpfiles removed too.
    {
      const h = createMoveHarness();
      h.write("/srv/apps/shop/compose.yaml", NEW_COMPOSE);
      h.write("/srv/crypt/shop/data/db/rows.dat", "decrypted rows");
      h.write("/srv/crypt/shop/snapshots/snap1/about.json", "{}");
      h.write("/srv/opscrew-crypt/shop.luks", "LUKS");
      h.write("/etc/opscrew/crypt/shop.conf", "schemaVersion=1\n");
      h.write("/etc/systemd/system/opscrew-crypt-shop.service", "[Unit]\n");
      h.write("/etc/sudoers.d/opscrew-crypt-shop", "deploy ALL=(root) NOPASSWD: /bin/true\n");
      h.write("/etc/tmpfiles.d/opscrew-crypt.conf", "d /run/opscrew/unlocked 0755 root root -\n");
      h.write("/run/opscrew/unlocked/shop", "2026-12-13T00:00:00Z user\n");
      h.write("/srv/apps/shop/.crypt/unlock.log", "2026-12-13T00:00:00Z user unlocked\n");
      // Create .snapshots symlink via sh (with winsymlinks:lnk).
      spawnSync(
        "sh",
        ["-c", `ln -s '${h.root}/srv/crypt/shop/snapshots' '${h.root}/srv/apps/shop/.snapshots'`],
        {
          env: { ...process.env, MSYS: "winsymlinks:lnk" },
        },
      );

      const res = h.run(renderCryptMoveOutScript(plan), OLD_COMPOSE);
      expect(res.status, res.stderr).toBe(0);

      // The same over a connection that is lost: the move goes on to its end (#671).
      const lost = createMoveHarness();
      lost.write("/srv/apps/shop/compose.yaml", NEW_COMPOSE);
      lost.write("/srv/crypt/shop/data/db/rows.dat", "decrypted rows");
      lost.write("/srv/opscrew-crypt/shop.luks", "LUKS");
      lost.write("/etc/opscrew/crypt/shop.conf", "schemaVersion=1\n");
      expect(lost.runLost(renderCryptMoveOutScript(plan), OLD_COMPOSE)).toBe(0);
      expect(lost.read("/srv/data/shop/db/rows.dat")).toBe("decrypted rows");
      expect(lost.read("/srv/apps/shop/compose.yaml")).toBe(OLD_COMPOSE);
      expect(lost.calls().some((c) => c.startsWith("docker compose") && c.includes(" up "))).toBe(
        true,
      );

      expect(h.read("/srv/data/shop/db/rows.dat")).toBe("decrypted rows");
      expect(h.read("/srv/apps/shop/compose.yaml")).toBe(OLD_COMPOSE);
      expect(h.exists("/srv/apps/shop/.snapshots/snap1/about.json")).toBe(true);
      if (process.platform !== "win32") {
        expect(lstatSync(join(h.dir, "srv/apps/shop/.snapshots")).isSymbolicLink()).toBe(false);
      }
      const calls = h.calls();
      const stopIdx = calls.indexOf("systemctl stop opscrew-crypt-shop.service");
      const upIdx = calls.findIndex((c) => c.startsWith("docker compose") && c.includes(" up "));
      expect(stopIdx).toBeGreaterThanOrEqual(0);
      expect(upIdx).toBeGreaterThan(stopIdx);
      expect(calls.slice(upIdx + 1)).not.toContain("systemctl stop opscrew-crypt-shop.service");
      expect(calls.some((c) => c.startsWith("umount "))).toBe(true);
      expect(h.calls()).toContain("cryptsetup close opscrew-shop");
      expect(h.calls()).toContain("losetup -d /dev/loop5");
      expect(h.calls().some((c) => c.startsWith("chattr -i "))).toBe(true);
      expect(h.exists("/srv/opscrew-crypt/shop.luks")).toBe(false);
      expect(h.exists("/etc/opscrew/crypt/shop.conf")).toBe(false);
      expect(h.exists("/etc/systemd/system/opscrew-crypt-shop.service")).toBe(false);
      expect(h.exists("/etc/sudoers.d/opscrew-crypt-shop")).toBe(false);
      expect(h.exists("/etc/tmpfiles.d/opscrew-crypt.conf")).toBe(false);
      expect(h.exists("/srv/apps/shop/.crypt")).toBe(false);
    }

    // Case 2: another app still has `.crypt/` -> `/etc/tmpfiles.d/opscrew-crypt.conf` stays.
    {
      const h = createMoveHarness();
      h.write("/srv/apps/shop/compose.yaml", NEW_COMPOSE);
      h.write("/srv/crypt/shop/data/db/rows.dat", "decrypted rows");
      h.write("/srv/apps/other/.crypt/unlock.log", "2026-12-13T00:00:00Z user unlocked\n");
      h.write("/etc/tmpfiles.d/opscrew-crypt.conf", "d /run/opscrew/unlocked 0755 root root -\n");

      const res = h.run(renderCryptMoveOutScript(plan), OLD_COMPOSE);
      expect(res.status, res.stderr).toBe(0);
      expect(h.exists("/etc/tmpfiles.d/opscrew-crypt.conf")).toBe(true);
    }

    // Case 3 (Finding 1): rollback_out restarts the systemd unit if unencrypted compose fails health.
    {
      const h = createMoveHarness({ failUpOnEncrypted: false });
      h.write("/srv/apps/shop/compose.yaml", NEW_COMPOSE);
      h.write("/srv/crypt/shop/data/db/rows.dat", "decrypted rows");
      // Make `docker compose ... up` fail only on the unencrypted compose (no /srv/crypt/).
      const dockerBin = join(h.dir, "bin/docker");
      writeFileSync(
        dockerBin,
        `#!/bin/sh
printf '%s\\n' "docker $*" >> '${h.root}/calls.log'
if [ "$1" = "compose" ]; then
  case "$*" in
    *" up "*)
      if ! grep -q '/srv/crypt/' '${h.root}/srv/apps/shop/compose.yaml'; then
        exit 1
      fi
      ;;
  esac
fi
exit 0
`,
      );
      chmodSync(dockerBin, 0o755);

      const res = h.run(renderCryptMoveOutScript(plan), OLD_COMPOSE);
      expect(res.status).not.toBe(0);
      expect(h.read("/srv/apps/shop/compose.yaml")).toBe(NEW_COMPOSE);
      expect(h.calls()).toContain("systemctl stop opscrew-crypt-shop.service");
      expect(h.calls()).toContain("systemctl start opscrew-crypt-shop.service");
    }
  });

  const dbIn = () =>
    planCryptMoveIn({
      app: "shop",
      backing: "file",
      items: [
        {
          kind: "data",
          name: "db",
          sourcePath: "/srv/data/shop/db",
          destPath: "/srv/crypt/shop/data/db",
          bytes: 15,
        },
      ],
      composeYaml: NEW_COMPOSE,
      snapshotScript: SCRIPT,
    }).plan;
  const dbOut = () =>
    planCryptMoveOut({
      app: "shop",
      backing: "file",
      items: [
        {
          kind: "data",
          name: "db",
          sourcePath: "/srv/crypt/shop/data/db",
          destPath: "/srv/data/shop/db",
          bytes: 15,
        },
      ],
      composeYaml: OLD_COMPOSE,
      snapshotScript: SCRIPT,
    }).plan;

  it("never copies over a destination that holds data, in either direction (#536)", () => {
    for (const [script, compose] of [
      [renderCryptMoveInScript(dbIn()), NEW_COMPOSE],
      [renderCryptMoveOutScript(dbOut()), OLD_COMPOSE],
    ] as const) {
      const h = createMoveHarness();
      h.write("/srv/apps/shop/compose.yaml", "services: {}\n");
      h.write("/srv/data/shop/db/rows.dat", "the older rows");
      h.write("/srv/crypt/shop/data/db/rows.dat", "the newer rows");

      const res = h.run(script, compose);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("already holds data");
      expect(h.read("/srv/data/shop/db/rows.dat")).toBe("the older rows");
      expect(h.read("/srv/crypt/shop/data/db/rows.dat")).toBe("the newer rows");
      expect(h.read("/srv/apps/shop/compose.yaml")).toBe("services: {}\n");
      // The app was never stopped.
      expect(h.calls().filter((call) => !call.startsWith("docker ps "))).toEqual([]);
    }
  });

  it("keeps the unencrypted data when an encrypted app that never held any is turned back (#536)", () => {
    const h = createMoveHarness();
    h.write("/srv/apps/shop/compose.yaml", OLD_COMPOSE);
    h.write("/srv/data/shop/db/rows.dat", "keep me");
    mkdirSync(join(h.dir, "srv/crypt/shop/data/db"), { recursive: true });

    const res = h.run(renderCryptMoveOutScript(dbOut()), OLD_COMPOSE);
    expect(res.status, res.stderr).toBe(0);
    expect(h.read("/srv/data/shop/db/rows.dat")).toBe("keep me");
  });

  it("takes back what a failed move copied, so the next one can run (#536)", () => {
    const h = createMoveHarness({ failUpOnEncrypted: true });
    h.write("/srv/apps/shop/compose.yaml", OLD_COMPOSE);
    h.write("/srv/data/shop/db/rows.dat", "keep me");
    h.write("/srv/apps/shop/.snapshots/20261213T000000Z/about.json", "{}");
    expect(h.run(renderCryptMoveInScript(dbIn()), NEW_COMPOSE).status).not.toBe(0);
    expect(h.read("/srv/data/shop/db/rows.dat")).toBe("keep me");
    expect(h.exists("/srv/crypt/shop/data/db/rows.dat")).toBe(false);
    expect(h.exists("/srv/crypt/shop/snapshots/20261213T000000Z")).toBe(false);
    expect(h.exists("/srv/apps/shop/.crypt-move")).toBe(false);

    h.stub("docker", "exit 0");
    const again = h.run(renderCryptMoveInScript(dbIn()), NEW_COMPOSE);
    expect(again.status, again.stderr).toBe(0);
    expect(h.read("/srv/crypt/shop/data/db/rows.dat")).toBe("keep me");
    expect(h.exists("/srv/apps/shop/.crypt-move")).toBe(false);
  });

  it("lists what holds data, and counts no half-finished copy in the volume (#536)", () => {
    const h = createMoveHarness();
    h.stub("docker", "exit 0", { log: false });
    h.write("/srv/data/shop/db/rows.dat", "rows");
    mkdirSync(join(h.dir, "srv/data/shop/cache"), { recursive: true });
    h.write("/srv/apps/shop/.snapshots/20261213T000000Z/about.json", "{}");
    h.write("/srv/crypt/shop/data/db/rows.dat", "rows");
    mkdirSync(join(h.dir, "srv/crypt/shop/snapshots"), { recursive: true });
    // The harness puts the server's paths under its own folder.
    const filled = (direction: "in" | "out") => {
      const res = h.run(renderCryptMoveInventoryScript("shop", direction), "");
      expect(res.status, res.stderr).toBe(0);
      return parseCryptMoveInventory(res.stdout).filled.map((path) => path.replace(h.root, ""));
    };
    expect(filled("in")).toEqual(["/srv/data/shop/db", "/srv/apps/shop/.snapshots"]);
    expect(filled("out")).toEqual(["/srv/crypt/shop/data/db"]);
    h.write("/srv/apps/shop/.crypt-move", "opscrew-crypt-move 1 in copying\ndata/db\n");
    expect(filled("out")).toEqual([]);
    // Only what the interrupted move was copying.
    h.write("/srv/apps/shop/.crypt-move", "opscrew-crypt-move 1 in copying\nsnapshots\n");
    expect(filled("out")).toEqual(["/srv/crypt/shop/data/db"]);
  });

  it("stops at an item it can't read instead of leaving it out (#536)", () => {
    const name = "x".repeat(65);
    expect(() =>
      parseCryptMoveInventory(
        `data\t${name}\t/srv/data/shop/${name}\t/srv/crypt/shop/data/${name}\t1\n`,
      ),
    ).toThrow(name);
    expect(() => parseCryptMoveInventory("volume\tuploads\t/srv/x\n")).toThrow(/uploads/);
  });

  it("changes nothing when what is on the server isn't what the plan says (#536)", () => {
    const h = createMoveHarness();
    h.write("/srv/apps/shop/compose.yaml", NEW_COMPOSE);
    h.write("/srv/apps/shop/.crypt-move", "opscrew-crypt-move 1 in switched\ndata/db\n");
    h.write("/srv/data/shop/db/rows.dat", "the older rows");
    h.write("/srv/crypt/shop/data/db/rows.dat", "the newer rows");
    // Approved as a copy, and by now the copy in the volume is the one the app uses.
    const res = h.run(renderCryptMoveInScript(dbIn()), NEW_COMPOSE);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("changed since");
    expect(h.read("/srv/crypt/shop/data/db/rows.dat")).toBe("the newer rows");
    expect(h.calls().filter((call) => !call.startsWith("docker ps "))).toEqual([]);

    // Data nobody planned to move out would go with the volume.
    h.write("/srv/apps/shop/.crypt-move", "opscrew-crypt-move 1 out copying\ndata/db\n");
    h.write("/srv/crypt/shop/data/search/index", "new");
    const out = h.run(renderCryptMoveOutScript(dbOut()), OLD_COMPOSE);
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain("/srv/crypt/shop/data/search");
    expect(h.calls().filter((call) => !call.startsWith("docker ps "))).toEqual([]);
  });

  it("empties what an interrupted move left in the destination, so its retry succeeds (Finding 23)", () => {
    const plan = dbIn();
    const h = createMoveHarness();
    h.write("/srv/apps/shop/.crypt-move", "opscrew-crypt-move 1 in copying\ndata/db\n");
    h.write("/srv/apps/shop/compose.yaml", OLD_COMPOSE);
    h.write("/srv/data/shop/db/rows.dat", "fresh data");
    // Leftover stale files (including a dotfile) from a previous aborted attempt.
    h.write("/srv/crypt/shop/data/db/stale.tmp", "should be wiped");
    h.write("/srv/crypt/shop/data/db/.partial", "dotfile stale");

    const res = h.run(renderCryptMoveInScript(plan), NEW_COMPOSE);
    expect(res.status, res.stderr).toBe(0);
    expect(h.read("/srv/crypt/shop/data/db/rows.dat")).toBe("fresh data");
    expect(h.exists("/srv/crypt/shop/data/db/stale.tmp")).toBe(false);
    expect(h.exists("/srv/crypt/shop/data/db/.partial")).toBe(false);
  });

  it("keeps a stopped app (079 .stopped) stopped after both move-in and move-out", () => {
    // Move-in while stopped.
    {
      const { plan } = planCryptMoveIn({
        app: "shop",
        backing: "file",
        items: [
          {
            kind: "data",
            name: "db",
            sourcePath: "/srv/data/shop/db",
            destPath: "/srv/crypt/shop/data/db",
            bytes: 4,
          },
        ],
        composeYaml: NEW_COMPOSE,
        snapshotScript: SCRIPT,
      });
      const h = createMoveHarness();
      h.write("/srv/apps/shop/compose.yaml", OLD_COMPOSE);
      h.write(
        "/srv/apps/shop/.stopped",
        '{"stoppedAt":"2026-12-13T00:00:00Z","runId":"local-1"}\n',
      );
      h.write("/srv/data/shop/db/x", "data");
      const res = h.run(renderCryptMoveInScript(plan), NEW_COMPOSE);
      expect(res.status, res.stderr).toBe(0);
      // Its containers are made again for the new place, for `opscrew start` to start.
      expect(h.calls().filter((c) => c.startsWith("docker compose"))).toEqual([
        `docker compose --project-directory ${h.root}/srv/apps/shop up --no-start`,
      ]);
      expect(h.exists("/srv/apps/shop/.stopped")).toBe(true);
    }

    // Move-out while stopped.
    {
      const { plan } = planCryptMoveOut({
        app: "shop",
        backing: "file",
        items: [
          {
            kind: "data",
            name: "db",
            sourcePath: "/srv/crypt/shop/data/db",
            destPath: "/srv/data/shop/db",
            bytes: 4,
          },
        ],
        composeYaml: OLD_COMPOSE,
        snapshotScript: SCRIPT,
      });
      const h = createMoveHarness();
      h.write("/srv/apps/shop/compose.yaml", NEW_COMPOSE);
      h.write(
        "/srv/apps/shop/.stopped",
        '{"stoppedAt":"2026-12-13T00:00:00Z","runId":"local-1"}\n',
      );
      h.write("/srv/crypt/shop/data/db/x", "data");
      const res = h.run(renderCryptMoveOutScript(plan), OLD_COMPOSE);
      expect(res.status, res.stderr).toBe(0);
      // Its containers are made again for the new place, for `opscrew start` to start.
      expect(h.calls().filter((c) => c.startsWith("docker compose"))).toEqual([
        `docker compose --project-directory ${h.root}/srv/apps/shop up --no-start`,
      ]);
      expect(h.exists("/srv/apps/shop/.stopped")).toBe(true);
    }
  });
});
