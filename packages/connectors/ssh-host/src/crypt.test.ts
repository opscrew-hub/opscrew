/**
 * Tests for T8104 (`data-crypt` host step):
 * - zod-checked inputs, plan hash (key never in plan), read-only `inspectDataCrypt` / `parseCryptFacts`;
 * - real-shell execution with stubbed system tools covering:
 *   - all 9 never-reformat cases (SC-8104): empty device, empty file, our LUKS2 with marker (reused),
 *     another LUKS, ext4, another filesystem, partition table, wrong size, missing path;
 *   - file backing: free space check (< sizeGb + 2 GiB refused), fallocate failure refused (no sparse
 *     fallback), 0600 in 0700 folder;
 *   - swap handling: created server turns off unsafe swap & comments fstab with `# opscrew-crypt:`,
 *     leaves zram and random-key dm-crypt; own server refuses without `unencryptedSwap`, leaves on with it;
 *   - immutable mount point (`chattr +i`) and refused attribute error;
 *   - `nodev,nosuid` mount, marker write/check, subdirs, `.snapshots` symlink, non-empty `.snapshots` refusal;
 *   - scripts, unit (not enabled), tmpfiles, config, `visudo -cf`-checked sudoers;
 *   - base64 header backup between markers on stdout, tmpfs cleaned up;
 *   - online growth (`fallocate`, `losetup -c`, `cryptsetup resize`, `resize2fs`);
 *   - key security: no `set -x`, key only on stdin -> `cryptsetup … --key-file=-`, never in plan/argv/env/logs;
 *   - end-to-end `applyHostPlan` with `cryptDataKey` returning `cryptHeaderBackup`.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { BASH_AVAILABLE } from "./__fixtures__/shell-harness";
import { applyHostPlan } from "./apply";
import {
  applyCryptRotateAdd,
  applyCryptRotateKill,
  applyCryptRotateTest,
  CRYPT_HEADER_BEGIN,
  CRYPT_HEADER_END,
  CRYPT_ROTATE_BACKUP_NOTE,
  type CryptFacts,
  cryptInspectScript,
  cryptKeyId,
  DataCryptInputSchema,
  dataCryptStepScripts,
  parseCryptFacts,
  parseCryptHeaderBackup,
  planCryptDataKeyRotate,
  planDataCrypt,
  renderCryptRotateAddScript,
  renderCryptRotateKillScript,
  renderCryptRotateTestScript,
} from "./crypt";
import { cryptMarkerText, renderCryptSudoers } from "./crypt-files";
import { GIB } from "./data-volume";
import { hostPlanHash } from "./hash";
import { inspectDataCrypt, inspectSwap } from "./inspect";

const SH_OK =
  BASH_AVAILABLE &&
  spawnSync("sh", ["-c", "command -v awk sed base64 sha256sum mktemp"]).status === 0;
if (!SH_OK) {
  console.warn("[connector-ssh-host] skipping data-crypt shell tests: POSIX sh tools missing");
}

function toPosix(dir: string): string {
  if (process.platform === "win32") {
    return dir
      .replace(/\\/g, "/")
      .replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
  }
  return dir;
}

const ROOTS: string[] = [];
afterEach(() => {
  while (ROOTS.length > 0) {
    const dir = ROOTS.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const EMPTY_FACTS: CryptFacts = {
  backing: null,
  backingPresent: false,
  unlockedMarker: null,
  mounted: false,
  marker: null,
  unitState: null,
  sizeBytes: null,
  usedBytes: null,
  diskBytes: null,
  filesystemBytes: null,
  unlockLog: [],
  swap: [],
};

const DEVICE_BY_ID = "/dev/disk/by-id/scsi-0HC_Volume_100";

function rootCryptScript(script: string, root: string): string {
  const paths = [
    "/srv/opscrew-crypt",
    "/srv/crypt",
    "/srv/apps",
    "/etc/opscrew",
    "/etc/systemd/system",
    "/etc/sudoers.d",
    "/etc/tmpfiles.d",
    "/etc/fstab",
    "/etc/crypttab",
    "/usr/local/sbin",
    "/run/opscrew",
    "/dev/mapper",
    "/dev/disk/by-id",
    "/sys/block",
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
    .replaceAll("mktemp /etc/.fstab.opscrew.XXXXXX", `mktemp ${root}/etc/.fstab.opscrew.XXXXXX`)
    .replace(re, `${root}$1`);
}

interface StepHarness {
  readonly dir: string;
  readonly root: string;
  write(rel: string, content: string): void;
  read(rel: string): string | undefined;
  exists(rel: string): boolean;
  calls(): string[];
  stub(name: string, body: string, opts?: { log?: boolean }): void;
  runScript(
    script: string,
    stdin?: string,
  ): { status: number | null; stdout: string; stderr: string };
}

interface HarnessOptions {
  /** Free bytes reported by `df -P -B1` (default 20 GiB). */
  freeBytes?: number;
  /** Disk bytes reported by `lsblk -bdnro SIZE` for backing device (default 5 GiB). */
  diskBytes?: number;
  /** Mapper bytes reported by `lsblk -bdnro SIZE` for `/dev/mapper/*` (default = diskBytes). */
  mapperBytes?: number;
  /** Ext4 bytes reported by `dumpe2fs` (default = mapperBytes). */
  fsBytes?: number;
  /** Existing `blkid -p -o export` output on the backing device (undefined => empty, exit 2). */
  blkidDevice?: { rc: number; output: string };
  /** Existing `blkid -p -o export` output on the mapper (undefined => empty, exit 2). */
  blkidMapper?: { rc: number; output: string };
  /** Whether `cryptsetup open` fails (e.g. wrong key or foreign LUKS). */
  openFail?: boolean;
  /** Whether `fallocate` fails. */
  fallocateFail?: boolean;
  /** Whether `chattr +i` fails. */
  chattrFail?: boolean;
  /** Whether `visudo -cf` fails. */
  visudoFail?: boolean;
  /** The server has sudo-rs (Ubuntu 26.04), whose `visudo` refuses the I/O logging settings. */
  sudoRs?: boolean;
  /** Marker pre-existing inside an already-formatted LUKS volume. */
  existingVolumeMarker?: string | null;
  /** Active swap lines: `NAME\tTYPE`. */
  swaps?: { name: string; type: string }[];
  /** Existing `/etc/fstab` content. */
  fstab?: string;
  /** Existing `/etc/crypttab` content. */
  crypttab?: string;
  /** Extra lsblk lines for the volume device (e.g., partitions). */
  lsblkTree?: string;
  /** Existing file size (bytes) reported by `stat -c %s` for `.luks` file. */
  existingFileSize?: number;
  /** Whether backing file already exists. */
  existingFile?: boolean;
  /** Already attached loop device. */
  existingLoop?: string;
  /** Already mounted at `/srv/crypt/<app>`. */
  alreadyMounted?: boolean;
  /** Skip pre-creating `/srv/apps/shop` (to test Finding 12 missing app dir refusal). */
  omitAppDir?: boolean;
}

function createHarness(opts: HarnessOptions = {}): StepHarness {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-datacrypt-"));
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
  mkdirSync(join(dir, "etc/sudoers.d"), { recursive: true });
  mkdirSync(join(dir, "etc/systemd/system"), { recursive: true });
  mkdirSync(join(dir, "etc/tmpfiles.d"), { recursive: true });
  mkdirSync(join(dir, "usr/local/sbin"), { recursive: true });
  mkdirSync(join(dir, "run/opscrew/unlocked"), { recursive: true });
  mkdirSync(join(dir, "dev/mapper"), { recursive: true });
  mkdirSync(join(dir, "dev/disk/by-id"), { recursive: true });
  mkdirSync(join(dir, "srv/apps"), { recursive: true });
  if (!opts.omitAppDir) {
    mkdirSync(join(dir, "srv/apps/shop"), { recursive: true });
    if (process.platform !== "win32") {
      chmodSync(join(dir, "srv/apps/shop"), 0o750);
    }
  }
  mkdirSync(join(dir, "srv/crypt"), { recursive: true });

  const diskBytes = opts.diskBytes ?? 5 * GIB;
  const mapperBytes = opts.mapperBytes ?? diskBytes;
  const fsBytes = opts.fsBytes ?? mapperBytes;
  const freeBytes = opts.freeBytes ?? 20 * GIB;

  write("/state/disk-bytes", String(diskBytes));
  write("/state/mapper-bytes", String(mapperBytes));
  write("/state/fs-bytes", String(fsBytes));
  write("/state/free-bytes", String(freeBytes));
  if (opts.blkidDevice !== undefined) {
    write("/state/blkid-dev-rc", String(opts.blkidDevice.rc));
    write("/state/blkid-dev-out", opts.blkidDevice.output);
  }
  if (opts.blkidMapper !== undefined) {
    write("/state/blkid-map-rc", String(opts.blkidMapper.rc));
    write("/state/blkid-map-out", opts.blkidMapper.output);
  }
  if (opts.existingVolumeMarker !== undefined && opts.existingVolumeMarker !== null) {
    write("/state/existing-marker", `${opts.existingVolumeMarker}\n`);
  }
  if (opts.fstab !== undefined) write("/etc/fstab", opts.fstab);
  if (opts.crypttab !== undefined) write("/etc/crypttab", opts.crypttab);
  if (opts.existingLoop !== undefined) write("/state/loop", opts.existingLoop);
  if (opts.existingFile) {
    write("/srv/opscrew-crypt/shop.luks", "EXISTING-LUKS");
    write("/state/file-size", String(opts.existingFileSize ?? diskBytes));
  }
  if (opts.alreadyMounted) {
    write("/state/mounted-shop", "1");
    write("/dev/mapper/opscrew-shop", "mapped");
    mkdirSync(join(dir, "srv/crypt/shop"), { recursive: true });
    if (opts.existingVolumeMarker) {
      write("/srv/crypt/shop/.opscrew-crypt", `${opts.existingVolumeMarker}\n`);
    }
  }

  // `install` wrapper dropping -o/-g on Windows.
  const realInstall = spawnSync("bash", ["-c", "command -v install"], {
    encoding: "utf8",
  }).stdout.trim();
  const dropped = process.platform === "win32" ? "-o|-g|-m" : "-o|-g";
  stub(
    "install",
    `skip=no
for a do
  shift
  if [ "$skip" = yes ]; then skip=no; continue; fi
  case "$a" in ${dropped}) skip=yes; continue ;; esac
  set -- "$@" "$a"
done
exec '${realInstall}' "$@"`,
    { log: false },
  );
  stub("chown", "exit 0", { log: false });

  // `stat`: returns fake file size for `.luks` when overridden.
  stub(
    "stat",
    `if [ "$1" = "-c" ] && [ "$2" = "%s" ] && [ -f "$S/file-size" ]; then
  case "$3" in *.luks) cat "$S/file-size"; exit 0 ;; esac
fi
exec /usr/bin/stat "$@"`,
    { log: false },
  );

  // `df`: returns freeBytes.
  stub(
    "df",
    `free=$(cat "$S/free-bytes")
printf 'Filesystem 1-blocks Used Available Capacity Mounted on\\n/dev/vda1 %s 1000 %s 1%% /\\n' "$((free + 1000))" "$free"`,
    { log: false },
  );

  // `fallocate`: creates file and records virtual size in $S/file-size (no 5 GiB write on disk!).
  stub(
    "fallocate",
    opts.fallocateFail
      ? `echo "fallocate: operation not supported" >&2; exit 1`
      : `sz="$2"; target="$3"
touch "$target"
echo "$sz" > "$S/file-size"
echo "$sz" > "$S/disk-bytes"
exit 0`,
  );

  // `losetup`: manages $S/loop and handles -c resize.
  stub(
    "losetup",
    `case "$1" in
  -j) [ -f "$S/loop" ] && echo "$(cat "$S/loop"): ($2)"; exit 0 ;;
  --find) echo /dev/loop9 > "$S/loop"; echo /dev/loop9; exit 0 ;;
  -c) exit 0 ;;
  -d) rm -f "$S/loop"; exit 0 ;;
esac
exit 1`,
  );

  // `lsblk`: returns disk tree or sizes.
  const defaultTree = `${root}${DEVICE_BY_ID} disk`;
  stub(
    "lsblk",
    `if [ "$1" = "-bdnro" ] && [ "$2" = "SIZE" ]; then
  case "$3" in
    */dev/mapper/*) cat "$S/mapper-bytes" ;;
    *) cat "$S/disk-bytes" ;;
  esac
  exit 0
fi
if [ "$1" = "-nrpo" ]; then
  printf '%s\\n' '${opts.lsblkTree ?? defaultTree}'
  exit 0
fi
exit 1`,
    { log: false },
  );

  // `blkid`: distinguishes backing device vs mapper.
  stub(
    "blkid",
    `target=""
for a do target="$a"; done
case "$target" in
  */dev/mapper/*)
    if [ -f "$S/blkid-map-rc" ]; then
      rc=$(cat "$S/blkid-map-rc")
      [ -f "$S/blkid-map-out" ] && cat "$S/blkid-map-out"
      exit "$rc"
    fi
    exit 2 ;;
  *)
    if [ -f "$S/blkid-dev-rc" ]; then
      rc=$(cat "$S/blkid-dev-rc")
      [ -f "$S/blkid-dev-out" ] && cat "$S/blkid-dev-out"
      exit "$rc"
    fi
    exit 2 ;;
esac`,
    { log: false },
  );

  // `cryptsetup`: records stdin/argv/env for every key-bearing subcommand.
  stub(
    "cryptsetup",
    `case "$1" in
  luksFormat)
    printf '%s\\n' "$@" >> "$S/cryptsetup.argv"
    env > "$S/cryptsetup.env"
    cat > "$S/cryptsetup.format.stdin"
    echo 0 > "$S/blkid-dev-rc"
    printf 'TYPE=crypto_LUKS\\n' > "$S/blkid-dev-out"
    exit 0 ;;
  isLuks)
    exit 0 ;;
  open)
    printf '%s\\n' "$@" >> "$S/cryptsetup.argv"
    env > "$S/cryptsetup.env"
    cat > "$S/cryptsetup.open.stdin"
    ${opts.openFail ? "exit 2" : ""}
    mapper=""
    for a do mapper="$a"; done
    touch "$R/dev/mapper/$mapper"
    exit 0 ;;
  close)
    rm -f "$R/dev/mapper/$2"
    exit 0 ;;
  resize)
    cat > "$S/cryptsetup.resize.stdin"
    cp "$S/disk-bytes" "$S/mapper-bytes"
    exit 0 ;;
  luksHeaderBackup)
    out=""
    prev=""
    for a do
      if [ "$prev" = "--header-backup-file" ]; then out="$a"; fi
      prev="$a"
    done
    [ -n "$out" ] && [ ! -e "$out" ] || exit 1
    printf 'FAKE-LUKS2-HEADER-BYTES' > "$out"
    exit 0 ;;
esac
exit 1`,
  );

  // `mkfs.ext4`
  stub(
    "mkfs.ext4",
    `echo 0 > "$S/blkid-map-rc"
printf 'TYPE=ext4\\nLABEL=opscrew-crypt\\n' > "$S/blkid-map-out"
cp "$S/mapper-bytes" "$S/fs-bytes"
exit 0`,
  );

  // `dumpe2fs`
  stub(
    "dumpe2fs",
    `b=$(cat "$S/fs-bytes")
printf 'Block count:              %s\\nBlock size:               4096\\n' "$((b / 4096))"`,
    { log: false },
  );

  // `resize2fs`
  stub("resize2fs", `cp "$S/mapper-bytes" "$S/fs-bytes"; exit 0`);

  // `chattr`
  stub("chattr", opts.chattrFail ? `echo "chattr: Operation not supported" >&2; exit 1` : `exit 0`);

  // `mount` / `umount` / `mountpoint`
  stub(
    "mount",
    `target=""
for a do target="$a"; done
name="\${target##*/}"
touch "$S/mounted-$name"
if [ -f "$S/existing-marker" ]; then
  cp "$S/existing-marker" "$target/.opscrew-crypt"
fi
exit 0`,
  );
  stub(
    "umount",
    `name="\${1##*/}"
rm -f "$S/mounted-$name"
exit 0`,
  );
  stub("mountpoint", `name="\${2##*/}"; [ -f "$S/mounted-$name" ]`, { log: false });

  // `swapon` / `swapoff`
  const swapLines = (opts.swaps ?? []).map((s) => `${s.name} ${s.type}`).join("\n");
  write("/state/swaps", swapLines ? `${swapLines}\n` : "");
  stub(
    "swapon",
    `case "$*" in
  *NAME,TYPE*) cat "$S/swaps" ;;
  *) awk '{ print $1 }' "$S/swaps" ;;
esac`,
    { log: false },
  );
  stub(
    "swapoff",
    `awk -v sw="$1" '$1 != sw { print }' "$S/swaps" > "$S/swaps.tmp" && mv -f "$S/swaps.tmp" "$S/swaps"
exit 0`,
  );

  // `visudo`
  stub(
    "visudo",
    opts.sudoRs
      ? `if [ "$1" = --version ]; then echo "visudo-rs 0.2.13"; exit 0; fi
if grep -q '^Defaults!' "$2"; then echo "unknown setting: 'log_input'" >&2; exit 1; fi`
      : opts.visudoFail
        ? `echo "syntax error" >&2; exit 1`
        : `if [ "$1" = --version ]; then echo "visudo version 1.9.15p5"; fi`,
  );

  // `systemctl` / `systemd-tmpfiles`
  stub(
    "systemctl",
    `case "$1" in
  is-enabled) exit 1 ;;
  show) echo "inactive"; exit 0 ;;
  *) exit 0 ;;
esac`,
  );
  stub("systemd-tmpfiles", `exit 0`);

  const runScript = (script: string, stdin = "") => {
    const file = join(dir, "step.sh");
    writeFileSync(file, rootCryptScript(script, root));
    const res = spawnSync("sh", [`${root}/step.sh`], {
      input: stdin,
      encoding: "utf8",
      env: { ...process.env, MSYS: "winsymlinks:lnk" },
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  };

  return {
    dir,
    root,
    write,
    read,
    exists,
    calls: () => (read("/calls.log") ?? "").split("\n").filter(Boolean),
    stub,
    runScript,
  };
}

function firstStep(plan: ReturnType<typeof planDataCrypt>) {
  const step = plan.steps[0];
  if (step === undefined) throw new Error("expected a data-crypt step");
  return step;
}

describe("planDataCrypt, schemas and read-only facts (T8104)", () => {
  it("validates inputs strictly, keeps key out of the plan, and refuses bad backing/swap combos", () => {
    const key = randomBytes(32).toString("base64");
    const keyId = cryptKeyId(key);
    expect(keyId).toMatch(/^[0-9a-f]{12}$/);

    const plan = planDataCrypt(EMPTY_FACTS, {
      app: "shop",
      serverKind: "created",
      backing: "file",
      sizeGb: 5,
      keyId,
    });
    expect(plan.findings).toEqual([]);
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.id).toBe("data-crypt");
    expect(plan.steps[0]?.state).toBe("change");
    // Key never enters the plan JSON.
    expect(JSON.stringify(plan)).not.toContain(key);
    expect(JSON.stringify(plan)).not.toContain(Buffer.from(key, "base64").toString("hex"));

    // Invalid inputs refused by zod.
    expect(() =>
      DataCryptInputSchema.parse({
        app: "shop",
        serverKind: "created",
        backing: "volume",
        devicePath: "/dev/sdb",
        sizeGb: 10,
        keyId,
      }),
    ).toThrow();
    expect(() =>
      DataCryptInputSchema.parse({
        app: "shop",
        serverKind: "created",
        backing: "file",
        sizeGb: 10,
        keyId,
        unencryptedSwap: "accepted",
      }),
    ).toThrow();
  });

  it("blocks own server with active unencrypted swap unless unencryptedSwap: accepted", () => {
    const keyId = cryptKeyId(randomBytes(32).toString("base64"));
    const factsWithSwap: CryptFacts = {
      ...EMPTY_FACTS,
      swap: [
        { name: "/dev/zram0", type: "partition", safe: true },
        { name: "/swapfile", type: "file", safe: false },
      ],
    };
    const blocked = planDataCrypt(factsWithSwap, {
      app: "shop",
      serverKind: "own",
      backing: "file",
      sizeGb: 5,
      keyId,
    });
    expect(blocked.steps[0]?.state).toBe("blocked");
    expect(blocked.findings[0]?.message).toContain("/swapfile");

    const accepted = planDataCrypt(factsWithSwap, {
      app: "shop",
      serverKind: "own",
      backing: "file",
      sizeGb: 5,
      keyId,
      unencryptedSwap: "accepted",
    });
    expect(accepted.steps[0]?.state).toBe("change");
    expect(accepted.findings).toEqual([]);
  });

  it("parses read-only crypt facts including backing, marker, unit, use, last 5 unlock log lines and swap", () => {
    const parsed = parseCryptFacts(
      [
        "backing=file",
        "backingPresent=yes",
        "unlocked=2026-12-13T01:00:00Z check",
        "mounted=yes",
        "marker=opscrew-crypt 1 shop",
        "size=5368709120",
        "used=1073741824",
        "disk=5368709120",
        "filesystem=5368709120",
        "unit=active",
        "log=2026-12-13T01:00:00Z check unlocked",
        "log=not-a-valid-line-ignored",
        "log=2026-12-13T01:15:00Z deploy already",
        "swap=/dev/zram0\tpartition\tsafe",
        "swap=/swapfile\tfile\tunsafe",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      backing: "file",
      backingPresent: true,
      unlockedMarker: "2026-12-13T01:00:00Z check",
      mounted: true,
      marker: "opscrew-crypt 1 shop",
      unitState: "active",
      sizeBytes: 5368709120,
      usedBytes: 1073741824,
      diskBytes: 5368709120,
      filesystemBytes: 5368709120,
      unlockLog: ["2026-12-13T01:00:00Z check unlocked", "2026-12-13T01:15:00Z deploy already"],
      swap: [
        { name: "/dev/zram0", type: "partition", safe: true },
        { name: "/swapfile", type: "file", safe: false },
      ],
    });
  });

  it("runs inspectDataCrypt over a remote shell and checks script has no set -x", async () => {
    const key = randomBytes(32).toString("base64");
    const plan = planDataCrypt(EMPTY_FACTS, {
      app: "shop",
      serverKind: "created",
      backing: "file",
      sizeGb: 5,
      keyId: cryptKeyId(key),
    });
    const scripts = dataCryptStepScripts(firstStep(plan));
    expect(scripts.apply).not.toMatch(/\bset\s+-[a-z]*x/);
    expect(scripts.apply).toContain("--key-file=-");
    expect(scripts.apply).not.toMatch(/--key-file=(?!-)/);

    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run(cmd) {
        if (cmd.includes("id -u")) return { exitCode: 0, stdout: "root\n", stderr: "" };
        return {
          exitCode: 0,
          stdout: "backing=file\nbackingPresent=yes\nmounted=no\nunit=inactive\n",
          stderr: "",
        };
      },
    };
    const facts = await inspectDataCrypt(remote, "shop");
    expect(facts.backing).toBe("file");
    expect(facts.backingPresent).toBe(true);
    expect(facts.mounted).toBe(false);
    expect(facts.unitState).toBe("inactive");
  });
});

describe.skipIf(!SH_OK)("data-crypt real-shell execution (T8104)", () => {
  it("formats an empty file, sets immutable mount point, installs files, links .snapshots, emits header backup and passes verify", () => {
    const key = randomBytes(32).toString("base64");
    const keyId = cryptKeyId(key);
    const plan = planDataCrypt(EMPTY_FACTS, {
      app: "shop",
      serverKind: "created",
      backing: "file",
      sizeGb: 5,
      keyId,
    });
    const scripts = dataCryptStepScripts(firstStep(plan));
    const h = createHarness({ diskBytes: 5 * GIB, freeBytes: 20 * GIB });

    const stdin = `${key}\n${scripts.payload ?? ""}`;
    const res = h.runScript(scripts.apply, stdin);
    expect(res.status, res.stderr).toBe(0);

    // Key only passed on stdin to cryptsetup, never in argv/env/stdout/stderr.
    expect(h.read("/state/cryptsetup.format.stdin")).toBe(`${key}\n`);
    expect(h.read("/state/cryptsetup.open.stdin")).toBe(`${key}\n`);
    expect(h.read("/state/cryptsetup.argv")).not.toContain(key);
    expect(h.read("/state/cryptsetup.env")).not.toContain(key);
    expect(res.stdout).not.toContain(key);
    expect(res.stderr).not.toContain(key);

    // Immutable mount point, nodev,nosuid, marker, subdirs, .snapshots symlink.
    expect(h.calls().some((c) => c.startsWith("chattr +i "))).toBe(true);
    expect(h.calls().some((c) => c.startsWith("mount -o nodev,nosuid "))).toBe(true);
    expect(h.read("/srv/crypt/shop/.opscrew-crypt")?.trim()).toBe(cryptMarkerText("shop"));
    for (const sub of ["data", "volumes", "snapshots", "drill"]) {
      expect(h.exists(`/srv/crypt/shop/${sub}`)).toBe(true);
    }
    if (process.platform !== "win32") {
      const snapPath = join(h.dir, "srv/apps/shop/.snapshots");
      expect(lstatSync(snapPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(snapPath)).toContain("/srv/crypt/shop/snapshots");
    }

    // Installed files + unit NOT enabled + visudo -cf called before installing sudoers.
    expect(h.exists("/usr/local/sbin/opscrew-unlock")).toBe(true);
    expect(h.exists("/usr/local/sbin/opscrew-crypt-header")).toBe(true);
    expect(h.exists("/etc/systemd/system/opscrew-crypt-shop.service")).toBe(true);
    expect(h.exists("/etc/opscrew/crypt/shop.conf")).toBe(true);
    expect(h.exists("/etc/sudoers.d/opscrew-crypt-shop")).toBe(true);
    expect(h.exists("/etc/tmpfiles.d/opscrew-crypt.conf")).toBe(true);
    expect(h.calls().some((c) => c.startsWith("visudo -cf "))).toBe(true);
    expect(h.calls().some((c) => c.startsWith("systemctl enable"))).toBe(false);

    // Header backup returned base64 between markers; tmpfs dir removed.
    const hdr = parseCryptHeaderBackup(res.stdout);
    expect(hdr).toBeDefined();
    expect(Buffer.from(hdr ?? "", "base64").toString("utf8")).toBe("FAKE-LUKS2-HEADER-BYTES");
    expect(
      readdirSync(join(h.dir, "run/opscrew")).filter((n) => n.startsWith("crypt-header.")),
    ).toEqual([]);

    // File permissions on non-Windows (including preserving /srv/apps/shop 0750, Finding 12).
    if (process.platform !== "win32") {
      expect(statSync(join(h.dir, "srv/opscrew-crypt")).mode & 0o777).toBe(0o700);
      expect(statSync(join(h.dir, "srv/opscrew-crypt/shop.luks")).mode & 0o777).toBe(0o600);
      expect(statSync(join(h.dir, "srv/apps/shop")).mode & 0o777).toBe(0o750);
    }

    // Verify script passes.
    const verify = h.runScript(scripts.verify);
    expect(verify.status, verify.stderr).toBe(0);
  });

  it("refuses when /srv/apps/<app> does not exist (Finding 12) or .crypt/unlock.log is a symlink (Finding 13)", () => {
    const key = randomBytes(32).toString("base64");
    const plan = planDataCrypt(EMPTY_FACTS, {
      app: "shop",
      serverKind: "created",
      backing: "file",
      sizeGb: 5,
      keyId: cryptKeyId(key),
    });
    const scripts = dataCryptStepScripts(firstStep(plan));
    const stdin = `${key}\n${scripts.payload ?? ""}`;

    // Missing /srv/apps/shop -> refused.
    {
      const h = createHarness({ omitAppDir: true });
      const res = h.runScript(scripts.apply, stdin);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("does not exist");
    }

    // Symlink /srv/apps/shop/.crypt -> refused.
    {
      const h = createHarness();
      const victim = join(h.dir, "victim-dir");
      mkdirSync(victim, { recursive: true });
      const ln = spawnSync(
        "sh",
        ["-c", `ln -s '${h.root}/victim-dir' '${h.root}/srv/apps/shop/.crypt'`],
        { env: { ...process.env, MSYS: "winsymlinks:lnk" } },
      );
      if (ln.status === 0) {
        const res = h.runScript(scripts.apply, stdin);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain("symbolic link");
      }
    }
  });

  describe("never reformats (SC-8104)", () => {
    const makeVol = () => {
      const key = randomBytes(32).toString("base64");
      const keyId = cryptKeyId(key);
      const volPlan = planDataCrypt(EMPTY_FACTS, {
        app: "shop",
        serverKind: "created",
        backing: "volume",
        devicePath: DEVICE_BY_ID,
        sizeGb: 5,
        keyId,
      });
      const volScripts = dataCryptStepScripts(firstStep(volPlan));
      return { volScripts, stdin: `${key}\n${volScripts.payload ?? ""}` };
    };

    it("formats and mounts an empty volume device", () => {
      const { volScripts, stdin } = makeVol();
      const h = createHarness({ diskBytes: 5 * GIB });
      h.write(DEVICE_BY_ID, "block-placeholder");
      const res = h.runScript(volScripts.apply, stdin);
      expect(res.status, res.stderr).toBe(0);
      expect(h.calls().some((c) => c.startsWith("cryptsetup luksFormat"))).toBe(true);
    });

    it("reuses our LUKS2 container with our marker without reformatting", () => {
      const { volScripts, stdin } = makeVol();
      const h = createHarness({
        diskBytes: 5 * GIB,
        blkidDevice: { rc: 0, output: "TYPE=crypto_LUKS\n" },
        blkidMapper: { rc: 0, output: "TYPE=ext4\nLABEL=opscrew-crypt\n" },
        existingVolumeMarker: cryptMarkerText("shop"),
      });
      h.write(DEVICE_BY_ID, "block-placeholder");
      const res = h.runScript(volScripts.apply, stdin);
      expect(res.status, res.stderr).toBe(0);
      expect(h.calls().some((c) => c.startsWith("cryptsetup luksFormat"))).toBe(false);
      expect(h.calls().some((c) => c.startsWith("mkfs.ext4"))).toBe(false);
    });

    it("refuses another LUKS container whose key fails or whose marker belongs to another app", () => {
      const { volScripts, stdin } = makeVol();
      {
        const h = createHarness({
          diskBytes: 5 * GIB,
          blkidDevice: { rc: 0, output: "TYPE=crypto_LUKS\n" },
          openFail: true,
        });
        h.write(DEVICE_BY_ID, "block-placeholder");
        const res = h.runScript(volScripts.apply, stdin);
        expect(res.status).not.toBe(0);
        expect(h.calls().some((c) => c.startsWith("cryptsetup luksFormat"))).toBe(false);
      }
      {
        const h = createHarness({
          diskBytes: 5 * GIB,
          blkidDevice: { rc: 0, output: "TYPE=crypto_LUKS\n" },
          blkidMapper: { rc: 0, output: "TYPE=ext4\nLABEL=opscrew-crypt\n" },
          existingVolumeMarker: cryptMarkerText("other-app"),
        });
        h.write(DEVICE_BY_ID, "block-placeholder");
        const res = h.runScript(volScripts.apply, stdin);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain("belongs to another app");
        expect(h.calls().some((c) => c.startsWith("cryptsetup luksFormat"))).toBe(false);
      }
    });

    it("refuses existing ext4, xfs, or partition table without reformatting", () => {
      const { volScripts, stdin } = makeVol();
      for (const [output, needle] of [
        ["TYPE=ext4\nLABEL=something\n", "ext4 file system"],
        ["TYPE=xfs\n", "xfs file system"],
        ["PTTYPE=gpt\n", "gpt partition table"],
      ] as const) {
        const h = createHarness({
          diskBytes: 5 * GIB,
          blkidDevice: { rc: 0, output },
        });
        h.write(DEVICE_BY_ID, "block-placeholder");
        const res = h.runScript(volScripts.apply, stdin);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain(needle);
        expect(h.calls().some((c) => c.startsWith("cryptsetup luksFormat"))).toBe(false);
      }
    });

    it("refuses wrong size and missing device path without reformatting", () => {
      const { volScripts, stdin } = makeVol();
      {
        const h = createHarness({ diskBytes: 20 * GIB });
        h.write(DEVICE_BY_ID, "block-placeholder");
        const res = h.runScript(volScripts.apply, stdin);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain("not the planned");
        expect(h.calls().some((c) => c.startsWith("cryptsetup luksFormat"))).toBe(false);
      }
      {
        const h = createHarness({ diskBytes: 5 * GIB });
        const res = h.runScript(volScripts.apply, stdin);
        expect(res.status).not.toBe(0);
        expect(res.stderr).toContain("is not on the server");
        expect(h.calls().some((c) => c.startsWith("cryptsetup luksFormat"))).toBe(false);
      }
    });
  });

  it("refuses file creation below sizeGb + 2 GiB free, refuses fallocate failure, refuses chattr +i failure and visudo failure", () => {
    const key = randomBytes(32).toString("base64");
    const plan = planDataCrypt(EMPTY_FACTS, {
      app: "shop",
      serverKind: "created",
      backing: "file",
      sizeGb: 5,
      keyId: cryptKeyId(key),
    });
    const scripts = dataCryptStepScripts(firstStep(plan));
    const stdin = `${key}\n${scripts.payload ?? ""}`;

    // Free space < 5 + 2 = 7 GiB.
    {
      const h = createHarness({ freeBytes: 6 * GIB });
      const res = h.runScript(scripts.apply, stdin);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("less than the container size plus 2 GiB");
      expect(h.calls().some((c) => c.startsWith("fallocate"))).toBe(false);
    }

    // fallocate failure (no sparse fallback).
    {
      const h = createHarness({ fallocateFail: true });
      const res = h.runScript(scripts.apply, stdin);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("no sparse fallback");
      expect(h.exists("/srv/opscrew-crypt/shop.luks")).toBe(false);
    }

    // chattr +i refused.
    {
      const h = createHarness({ chattrFail: true });
      const res = h.runScript(scripts.apply, stdin);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("immutable (chattr +i)");
    }

    // visudo -cf rejects sudoers -> never installed.
    {
      const h = createHarness({ visudoFail: true });
      const res = h.runScript(scripts.apply, stdin);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("visudo -cf rejected");
      expect(h.exists("/etc/sudoers.d/opscrew-crypt-shop")).toBe(false);
    }
  });

  it("sets the container up beside snapshots on the server's disk, and leaves them to the move (#536)", () => {
    const key = randomBytes(32).toString("base64");
    const plan = planDataCrypt(EMPTY_FACTS, {
      app: "shop",
      serverKind: "created",
      backing: "file",
      sizeGb: 5,
      keyId: cryptKeyId(key),
    });
    const scripts = dataCryptStepScripts(firstStep(plan));
    const h = createHarness();
    const snapshot = "/srv/apps/shop/.snapshots/20261213T000000Z/about.json";
    h.write(snapshot, "{}");
    const res = h.runScript(scripts.apply, `${key}\n${scripts.payload ?? ""}`);
    expect(res.status, res.stderr).toBe(0);
    expect(h.read(snapshot)).toBe("{}");
    expect(h.exists("/etc/opscrew/crypt/shop.conf")).toBe(true);
    const verify = h.runScript(scripts.verify);
    expect(verify.status, verify.stderr).toBe(0);
    expect(h.runScript(scripts.check).stdout).toContain("state=in-place");
  });

  it("installs the sudoers rule without sudo's logging settings on a server with sudo-rs, and with them elsewhere", () => {
    const key = randomBytes(32).toString("base64");
    const plan = planDataCrypt(EMPTY_FACTS, {
      app: "shop",
      serverKind: "created",
      backing: "file",
      sizeGb: 5,
      keyId: cryptKeyId(key),
    });
    const scripts = dataCryptStepScripts(firstStep(plan));
    const path = "/etc/sudoers.d/opscrew-crypt-shop";
    for (const sudoRs of [true, false]) {
      const h = createHarness({ diskBytes: 5 * GIB, freeBytes: 20 * GIB, sudoRs });
      const res = h.runScript(scripts.apply, `${key}\n${scripts.payload ?? ""}`);
      expect(res.status, res.stderr).toBe(0);
      expect(h.read(path)).toBe(renderCryptSudoers("shop", "deploy", { sudoRs }));
      expect(h.read(path)?.includes("!log_input")).toBe(!sudoRs);
      // Only the finished file stays in the folder.
      expect(readdirSync(join(h.dir, "etc/sudoers.d"))).toEqual(["opscrew-crypt-shop"]);
    }
  });

  it("handles swap: created server turns off unsafe swap & comments fstab while leaving zram/random dm-crypt; own server refuses without acceptance and leaves on with acceptance", () => {
    const key = randomBytes(32).toString("base64");
    const keyId = cryptKeyId(key);

    // Created server: turns off /swapfile, comments fstab with `# opscrew-crypt:`, leaves /dev/zram0 and random-key dm-crypt.
    {
      const plan = planDataCrypt(EMPTY_FACTS, {
        app: "shop",
        serverKind: "created",
        backing: "file",
        sizeGb: 5,
        keyId,
      });
      const scripts = dataCryptStepScripts(firstStep(plan));
      const h = createHarness({
        swaps: [
          { name: "/dev/zram0", type: "partition" },
          { name: "/dev/dm-0", type: "partition" },
          { name: "/swapfile", type: "file" },
        ],
        fstab:
          "/dev/vda1 / ext4 defaults 0 1\n/swapfile none swap sw 0 0\n/dev/mapper/cryptswap none swap sw 0 0\n",
        crypttab: "cryptswap /dev/vdb /dev/urandom swap,cipher=aes-xts-plain64\n",
      });
      h.write("/sys/block/dm-0/dm/uuid", "CRYPT-PLAIN-cryptswap\n");
      h.write("/sys/block/dm-0/dm/name", "cryptswap\n");

      const res = h.runScript(scripts.apply, `${key}\n${scripts.payload ?? ""}`);
      expect(res.status, res.stderr).toBe(0);
      expect(h.calls()).toContain("swapoff /swapfile");
      expect(h.calls()).not.toContain("swapoff /dev/zram0");
      expect(h.calls()).not.toContain("swapoff /dev/dm-0");
      const fstabAfter = h.read("/etc/fstab") ?? "";
      expect(fstabAfter).toContain("# opscrew-crypt: /swapfile none swap sw 0 0");
      expect(fstabAfter).toContain("\n/dev/mapper/cryptswap none swap sw 0 0\n");
      expect(fstabAfter).not.toContain("# opscrew-crypt: /dev/mapper/cryptswap");
    }

    // Own server without acceptance -> refused at apply even if swap appeared after inspect.
    {
      const plan = planDataCrypt(EMPTY_FACTS, {
        app: "shop",
        serverKind: "own",
        backing: "file",
        sizeGb: 5,
        keyId,
      });
      const scripts = dataCryptStepScripts(firstStep(plan));
      const h = createHarness({ swaps: [{ name: "/swapfile", type: "file" }] });
      const res = h.runScript(scripts.apply, `${key}\n${scripts.payload ?? ""}`);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("/swapfile");
      expect(h.calls().some((c) => c.startsWith("swapoff"))).toBe(false);
    }

    // Own server with unencryptedSwap: accepted -> leaves swap on.
    {
      const plan = planDataCrypt(EMPTY_FACTS, {
        app: "shop",
        serverKind: "own",
        backing: "file",
        sizeGb: 5,
        keyId,
        unencryptedSwap: "accepted",
      });
      const scripts = dataCryptStepScripts(firstStep(plan));
      const h = createHarness({ swaps: [{ name: "/swapfile", type: "file" }] });
      const res = h.runScript(scripts.apply, `${key}\n${scripts.payload ?? ""}`);
      expect(res.status, res.stderr).toBe(0);
      expect(h.calls().some((c) => c.startsWith("swapoff"))).toBe(false);
    }
  });

  it("grows an existing mounted file container online: fallocate, losetup -c, cryptsetup resize, resize2fs", () => {
    const key = randomBytes(32).toString("base64");
    const plan = planDataCrypt(EMPTY_FACTS, {
      app: "shop",
      serverKind: "created",
      backing: "file",
      sizeGb: 10,
      keyId: cryptKeyId(key),
    });
    const scripts = dataCryptStepScripts(firstStep(plan));
    const h = createHarness({
      existingFile: true,
      existingFileSize: 5 * GIB,
      existingLoop: "/dev/loop9",
      alreadyMounted: true,
      existingVolumeMarker: cryptMarkerText("shop"),
      diskBytes: 5 * GIB,
      mapperBytes: 5 * GIB,
      fsBytes: 5 * GIB,
      blkidDevice: { rc: 0, output: "TYPE=crypto_LUKS\n" },
      blkidMapper: { rc: 0, output: "TYPE=ext4\nLABEL=opscrew-crypt\n" },
    });

    const res = h.runScript(scripts.apply, `${key}\n${scripts.payload ?? ""}`);
    expect(res.status, res.stderr).toBe(0);
    expect(h.calls().some((c) => c.startsWith(`fallocate -l ${10 * GIB}`))).toBe(true);
    expect(h.calls()).toContain("losetup -c /dev/loop9");
    expect(h.calls()).toContain("cryptsetup resize --key-file=- opscrew-shop");
    expect(h.calls().some((c) => c.startsWith("resize2fs "))).toBe(true);
    expect(h.read("/state/cryptsetup.resize.stdin")).toBe(`${key}\n`);
  });

  it("plans the growth of a container whose volume or file is larger than what is open (#536)", () => {
    for (const backing of ["volume", "file"] as const) {
      const key = randomBytes(32).toString("base64");
      const scriptsFor = (sizeGb: number) => {
        const common = { app: "shop", serverKind: "created" as const, sizeGb };
        const keyId = cryptKeyId(key);
        return dataCryptStepScripts(
          firstStep(
            planDataCrypt(
              EMPTY_FACTS,
              backing === "volume"
                ? { ...common, backing, devicePath: DEVICE_BY_ID, keyId }
                : { ...common, backing, keyId },
            ),
          ),
        );
      };
      const h = createHarness({ diskBytes: 5 * GIB });
      if (backing === "volume") h.write(DEVICE_BY_ID, "block-placeholder");
      const small = scriptsFor(5);
      const made = h.runScript(small.apply, `${key}\n${small.payload ?? ""}`);
      expect(made.status, made.stderr).toBe(0);
      expect(h.runScript(small.check).stdout).toContain("state=in-place");

      // The volume grew with the infrastructure; the file in a run that stopped after that.
      const bytes = String(10 * GIB);
      h.write(backing === "volume" ? "/state/disk-bytes" : "/state/file-size", bytes);
      const large = scriptsFor(10);
      expect(h.runScript(large.check).stdout, backing).toContain("state=change");

      // Resizing the loop device makes the grown file's size its own.
      h.stub(
        "losetup",
        `case "$1" in
  -j) echo "$(cat "$S/loop"): ($2)" ;;
  -c) cp "$S/file-size" "$S/disk-bytes" ;;
esac
exit 0`,
      );
      const grown = h.runScript(large.apply, `${key}\n${large.payload ?? ""}`);
      expect(grown.status, grown.stderr).toBe(0);
      expect(h.calls()).toContain("cryptsetup resize --key-file=- opscrew-shop");
      expect(h.runScript(large.check).stdout, backing).toContain("state=in-place");
    }
  });

  it("applies end-to-end through applyHostPlan, requiring cryptDataKey and returning cryptHeaderBackup", async () => {
    const key = randomBytes(32).toString("base64");
    const plan = planDataCrypt(EMPTY_FACTS, {
      app: "shop",
      serverKind: "created",
      backing: "file",
      sizeGb: 5,
      keyId: cryptKeyId(key),
    });
    const hash = hostPlanHash(plan);
    const headerB64 = Buffer.from("HEADER-OK", "utf8").toString("base64");
    const seenInputs: string[] = [];

    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run(command, options) {
        if (options?.input) seenInputs.push(options.input);
        if (command.includes("id -u")) return { exitCode: 0, stdout: "root\n", stderr: "" };
        if (command.includes("data-crypt.check")) {
          return { exitCode: 0, stdout: "state=change\n", stderr: "" };
        }
        if (command.includes("data-crypt.apply")) {
          return {
            exitCode: 0,
            stdout: `${CRYPT_HEADER_BEGIN}\n${headerB64}\n${CRYPT_HEADER_END}\n`,
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    // Missing secret is refused before touching the server.
    await expect(
      applyHostPlan(remote, plan, {
        approvedHash: hash,
        command: "opscrew provision",
        verifyLogin: async () => true,
      }),
    ).rejects.toThrow(/data encryption key/);

    // With cryptDataKey, apply succeeds and returns cryptHeaderBackup.
    const result = await applyHostPlan(remote, plan, {
      approvedHash: hash,
      command: "opscrew provision",
      secrets: { cryptDataKey: key },
      verifyLogin: async () => true,
    });
    expect(result.applied).toEqual(["data-crypt"]);
    expect(result.cryptHeaderBackup).toBe(headerB64);
    expect(seenInputs.some((i) => i.startsWith(`${key}\n`))).toBe(true);
  });

  it("runs cryptInspectScript in a real shell and parses swap + unlocked facts", () => {
    const h = createHarness({
      existingFile: true,
      alreadyMounted: true,
      existingVolumeMarker: cryptMarkerText("shop"),
      swaps: [
        { name: "/dev/zram0", type: "partition" },
        { name: "/swapfile", type: "file" },
      ],
    });
    h.write("/run/opscrew/unlocked/shop", "2026-12-13T01:00:00Z check\n");
    h.write("/srv/apps/shop/.crypt/unlock.log", "2026-12-13T01:00:00Z check unlocked\n");

    const script = cryptInspectScript("shop", {
      backing: "file",
      target: "/srv/opscrew-crypt/shop.luks",
    });
    const res = h.runScript(script);
    expect(res.status, res.stderr).toBe(0);
    const facts = parseCryptFacts(res.stdout);
    expect(facts.backing).toBe("file");
    expect(facts.backingPresent).toBe(true);
    expect(facts.mounted).toBe(true);
    expect(facts.marker).toBe(cryptMarkerText("shop"));
    expect(facts.unlockedMarker).toBe("2026-12-13T01:00:00Z check");
    expect(facts.unlockLog).toEqual(["2026-12-13T01:00:00Z check unlocked"]);
    expect(facts.swap).toEqual([
      { name: "/dev/zram0", type: "partition", safe: true },
      { name: "/swapfile", type: "file", safe: false },
    ]);
  });
});

describe("data-crypt key rotation (T8117)", () => {
  const newDataKey = () => randomBytes(32).toString("base64");

  it("plans rotation with the required old-backups disclosure and no key material", () => {
    const oldKey = newDataKey();
    const newKey = newDataKey();
    const oldKeyId = cryptKeyId(oldKey);
    const newKeyId = cryptKeyId(newKey);

    const { plan, planHash } = planCryptDataKeyRotate({
      target: { app: "shop", backing: "file" },
      oldKeyId,
      newKeyId,
      stage: "rotate",
      activeSlots: [0],
    });
    expect(planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.summary).toContain(CRYPT_ROTATE_BACKUP_NOTE);
    expect(JSON.stringify(plan)).not.toContain(oldKey);
    expect(JSON.stringify(plan)).not.toContain(newKey);

    const finish = planCryptDataKeyRotate({
      target: { app: "shop", backing: "file" },
      oldKeyId,
      newKeyId,
      stage: "finish",
      activeSlots: [0, 1],
    });
    expect(finish.plan.summary).toContain("Finish rotating");
    expect(finish.plan.summary).toContain(CRYPT_ROTATE_BACKUP_NOTE);
  });

  it.skipIf(!BASH_AVAILABLE)(
    "runs add (fd 3 & 4), test, and kill in a real shell without stopping the app or leaking keys",
    async () => {
      const oldKey = newDataKey();
      const newKey = newDataKey();
      const oldKeyId = cryptKeyId(oldKey);
      const newKeyId = cryptKeyId(newKey);

      const dir = mkdtempSync(join(tmpdir(), "opscrew-crypt-rot-"));
      try {
        const root = join(dir, "root");
        const bin = join(dir, "bin");
        const state = join(dir, "state");
        mkdirSync(join(root, "srv/opscrew-crypt"), { recursive: true });
        mkdirSync(join(root, "etc/opscrew/crypt"), { recursive: true });
        mkdirSync(join(root, "run/opscrew"), { recursive: true });
        mkdirSync(bin, { recursive: true });
        mkdirSync(state, { recursive: true });

        writeFileSync(join(root, "srv/opscrew-crypt/shop.luks"), "luks-placeholder");
        writeFileSync(
          join(root, "etc/opscrew/crypt/shop.conf"),
          `schemaVersion=1\napp=shop\nbacking=file\ntarget=/srv/opscrew-crypt/shop.luks\nmapper=opscrew-shop\nkeyId=${oldKeyId}\n`,
        );
        // Initial slot 0 holds oldKey.
        writeFileSync(join(state, "slot-0"), `${oldKey}\n`);

        const toPosix = (p: string) =>
          p.replace(/\\/g, "/").replace(/^([A-Za-z]):\//, (_, d: string) => `/${d.toLowerCase()}/`);
        const sPosix = toPosix(state);
        const writeStub = (name: string, body: string) => {
          const p = join(bin, name);
          writeFileSync(p, `#!/bin/sh\nset -eu\nS=${JSON.stringify(sPosix)}\n${body}\n`);
          chmodSync(p, 0o755);
        };

        writeStub(
          "losetup",
          `case "$1" in
  -j) echo "/dev/loop7"; exit 0 ;;
  --find) echo "/dev/loop7"; exit 0 ;;
  -d) exit 0 ;;
esac
exit 1`,
        );

        // Stateful fake cryptsetup that enforces fd-3/fd-4 luksAddKey, test-passphrase, luksDump,
        // luksKillSlot, and luksHeaderBackup, and records argv + env for key-leak assertions.
        writeStub(
          "cryptsetup",
          `printf '%s\\n' "$*" >> "$S/cryptsetup.argv"
env >> "$S/cryptsetup.env"
cmd="$1"; shift
case "$cmd" in
  isLuks) exit 0 ;;
  luksDump)
    echo "LUKS header information"
    echo "Keyslots:"
    for f in "$S"/slot-*; do
      [ -f "$f" ] || continue
      n=$(basename "$f" | sed 's/slot-//')
      echo "  $n: luks2"
    done
    echo "Tokens:"
    exit 0 ;;
  luksAddKey)
    kf=""
    newf=""
    for a do
      case "$a" in
        --key-file=*) kf="\${a#--key-file=}" ;;
        /dev/fd/*) newf="$a" ;;
      esac
    done
    [ "$kf" = "/dev/fd/3" ] && [ "$newf" = "/dev/fd/4" ] || { echo "expected fd 3 and fd 4" >&2; exit 2; }
    old_in=$(cat <&3)
    new_in=$(cat <&4)
    matched=no
    for f in "$S"/slot-*; do
      [ -f "$f" ] || continue
      if [ "$(cat "$f")" = "$old_in" ]; then matched=yes; break; fi
    done
    [ "$matched" = yes ] || { echo "old key did not match" >&2; exit 2; }
    printf '%s\\n' "$new_in" > "$S/slot-1"
    exit 0 ;;
  open)
    slot=""
    for a do
      if [ "$slot" = "__NEXT__" ]; then slot="$a"; continue; fi
      if [ "$a" = "--key-slot" ]; then slot="__NEXT__"; fi
    done
    k=$(cat)
    if [ -n "$slot" ] && [ "$slot" != "__NEXT__" ]; then
      [ -f "$S/slot-$slot" ] && [ "$(cat "$S/slot-$slot")" = "$k" ] && exit 0 || exit 2
    fi
    for f in "$S"/slot-*; do
      [ -f "$f" ] || continue
      if [ "$(cat "$f")" = "$k" ]; then exit 0; fi
    done
    exit 2 ;;
  luksKillSlot)
    k=$(cat)
    kill_n=""
    for a do kill_n="$a"; done
    ok=no
    for f in "$S"/slot-*; do
      [ -f "$f" ] || continue
      if [ "$(cat "$f")" = "$k" ]; then ok=yes; break; fi
    done
    [ "$ok" = yes ] || exit 2
    rm -f "$S/slot-$kill_n"
    exit 0 ;;
  luksHeaderBackup)
    out=""
    prev=""
    for a do
      if [ "$prev" = "--header-backup-file" ]; then out="$a"; fi
      prev="$a"
    done
    printf 'ROTATED-HEADER-BACKUP' > "$out"
    exit 0 ;;
esac
exit 1`,
        );

        const rPosix = toPosix(root);
        const binPosix = toPosix(bin);
        const rewrite = (script: string) =>
          script
            .replace(/^PATH=.*$/m, (line) => `${line}\nPATH=${JSON.stringify(binPosix)}:"$PATH"`)
            .replace(/(?<![A-Za-z0-9_])\/srv\//g, `${rPosix}/srv/`)
            .replace(/(?<![A-Za-z0-9_])\/etc\//g, `${rPosix}/etc/`)
            .replace(/(?<![A-Za-z0-9_])\/run\//g, `${rPosix}/run/`);

        const remote: RemoteExec = {
          host: "127.0.0.1",
          run: async (command, opts) => {
            if (command.includes("sudo-password")) {
              return { exitCode: 0, stdout: "root\n", stderr: "" };
            }
            expect(command).not.toContain("docker compose stop");
            expect(command).not.toContain("umount");
            expect(command).not.toContain(oldKey);
            expect(command).not.toContain(newKey);
            const run = spawnSync("sh", ["-c", rewrite(command)], {
              input: opts?.input ?? "",
              encoding: "utf8",
              env: {
                PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
              },
            });
            return {
              exitCode: run.status ?? 1,
              stdout: run.stdout ?? "",
              stderr: run.stderr ?? "",
            };
          },
        };

        const target = { app: "shop", backing: "file" as const };

        // 1. Before rotation: 1 slot (0) matching oldKey.
        const before = await applyCryptRotateTest(remote, target, oldKey);
        expect(before).toEqual({ slots: [0], opens: true, matchedSlot: 0 });

        // 2. Add newKey via fd 3 & fd 4 and verify with open --test-passphrase.
        const added = await applyCryptRotateAdd(remote, target, { oldKey, newKey });
        expect(added).toEqual({ slots: [0, 1], oldSlot: 0, newSlot: 1 });

        // 3. Interrupted-rotation check: BOTH oldKey and newKey open their respective slots!
        expect(await applyCryptRotateTest(remote, target, oldKey)).toEqual({
          slots: [0, 1],
          opens: true,
          matchedSlot: 0,
        });
        expect(await applyCryptRotateTest(remote, target, newKey)).toEqual({
          slots: [0, 1],
          opens: true,
          matchedSlot: 1,
        });

        // 4. Safety guard: refuses to kill slot 1 (which belongs to surviving newKey).
        await expect(
          applyCryptRotateKill(remote, { ...target, killSlot: 1, newKeyId }, newKey),
        ).rejects.toThrow(/surviving key/);

        // 5. Kill old slot 0 with surviving newKey, update keyId, and return header backup.
        const killed = await applyCryptRotateKill(
          remote,
          { ...target, killSlot: 0, newKeyId },
          newKey,
        );
        expect(killed.killedSlot).toBe(0);
        expect(Buffer.from(killed.headerBackup, "base64").toString("utf8")).toBe(
          "ROTATED-HEADER-BACKUP",
        );

        // 6. After kill: only slot 1 remains; oldKey fails; newKey opens; config keyId updated.
        expect(await applyCryptRotateTest(remote, target, oldKey)).toEqual({
          slots: [1],
          opens: false,
          matchedSlot: undefined,
        });
        expect(await applyCryptRotateTest(remote, target, newKey)).toEqual({
          slots: [1],
          opens: true,
          matchedSlot: 1,
        });
        expect(readFileSync(join(root, "etc/opscrew/crypt/shop.conf"), "utf8")).toContain(
          `keyId=${newKeyId}\n`,
        );

        // 7. Zero key leaks in argv, env, or rendered scripts.
        const argvLog = readFileSync(join(state, "cryptsetup.argv"), "utf8");
        const envLog = readFileSync(join(state, "cryptsetup.env"), "utf8");
        for (const secret of [oldKey, newKey]) {
          expect(argvLog).not.toContain(secret);
          expect(envLog).not.toContain(secret);
        }
        expect(renderCryptRotateAddScript(target)).not.toContain("set -x");
        expect(renderCryptRotateTestScript(target)).not.toContain("set -x");
        expect(renderCryptRotateKillScript({ ...target, killSlot: 0, newKeyId })).not.toContain(
          "set -x",
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("inspects active swap devices via inspectSwap without naming an app (Finding 26)", async () => {
    const seen: string[] = [];
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run(command) {
        seen.push(command);
        if (command.includes("sudo-password")) {
          return { exitCode: 0, stdout: "root\n", stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: "swap=/dev/zram0\tpartition\tsafe\nswap=/swapfile\tfile\tunsafe\n",
          stderr: "",
        };
      },
    };
    const swaps = await inspectSwap(remote);
    expect(swaps).toEqual(
      [
        { name: "/dev/zram0", type: "partition", safe: true },
        { name: "/swapfile", type: "file", unsafe: undefined, safe: false },
      ].map(({ name, type, safe }) => ({ name, type, safe })),
    );
    expect(seen.some((c) => c.includes("swap-inspect"))).toBe(true);
    expect(seen.some((c) => c.includes("/etc/opscrew/crypt/"))).toBe(false);
  });
});
