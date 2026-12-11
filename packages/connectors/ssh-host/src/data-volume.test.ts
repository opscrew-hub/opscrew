/**
 * The `data-volume` step (feature 076, SC-7604): its plan, and its scripts in a real POSIX shell
 * with every disk tool stubbed (`lsblk`, `blkid`, `mkfs.ext4`, `mount`, `mountpoint`, `findmnt`,
 * `chattr`, `dumpe2fs`, `resize2fs`, `df`, `stat`), against files under a temporary root.
 */
import { rmSync, symlinkSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import { type DataVolumeFacts, type DataVolumeInput, dataVolumeMarker } from "./data-volume";
import { dataVolumeInspectScript } from "./inspect";
import { parseDataVolume } from "./parse";
import { planDataVolume } from "./plan";
import { stepScripts } from "./steps";
import type { HostPlan } from "./types";

const GIB = 1024 ** 3;
const DEVICE = "/dev/disk/by-id/scsi-0HC_Volume_1001";
const UUID = "3e6be9de-8139-4b8e-9c1a-0a1b2c3d4e5f";
const OPTIONS = "defaults,nofail,x-systemd.device-timeout=30s";
const MARKER = dataVolumeMarker("shop", "storage");
const VOLUME: DataVolumeInput = { app: "shop", server: "storage", devicePath: DEVICE, sizeGb: 20 };
const FOLDER: DataVolumeInput = { app: "shop", server: "storage", dir: "/srv/files" };
const NOTHING: DataVolumeFacts = {
  mounted: false,
  marker: null,
  sizeBytes: null,
  usedBytes: null,
  diskBytes: null,
  filesystemBytes: null,
};

/**
 * The paths the harness leaves where they are, moved under its root here: `/etc/fstab` and the
 * volume's `/dev/disk/by-id/` path (under `/srv`, which the harness moves).
 */
const REDIRECTS = [
  ["/etc/fstab", "/srv/.test-etc/fstab"],
  ["/dev/disk/", "/srv/.test-dev/disk/"],
] as const;
const FSTAB = "/srv/.test-etc/fstab";
const DEVICE_FILE = "/srv/.test-dev/disk/by-id/scsi-0HC_Volume_1001";

/** `script` with the real fstab and disk paths redirected; it fails rather than keep either. */
function redirected(script: string): string {
  let out = script;
  for (const [from, to] of REDIRECTS) out = out.replaceAll(from, to);
  if (/\/etc\/fstab|\/dev\/disk/.test(out)) throw new Error("a real disk path was not redirected");
  return out;
}

const STUBS: Record<string, string> = {
  lsblk: `case "$*" in *SIZE*) cat "$S/disk-bytes" ;; *) cat "$S/tree" ;; esac`,
  blkid: `[ -e "$S/blkid" ] || exit 2
cat "$S/blkid"
exit "$(cat "$S/blkid-rc" 2>/dev/null || echo 0)"`,
  "mkfs.ext4": `printf 'UUID=${UUID}\\nBLOCK_SIZE=4096\\nTYPE=ext4\\nLABEL=opscrew-data\\n' > "$S/blkid"
cp "$S/disk-bytes" "$S/fs-bytes"`,
  dumpe2fs: `[ -e "$S/fs-bytes" ] || exit 1
fs=$(cat "$S/fs-bytes")
echo "Block count:              $((fs / 4096))"
echo "Block size:               4096"`,
  resize2fs: `cp "$S/disk-bytes" "$S/fs-bytes"`,
  // The volume's own files appear at the mount point only once it is mounted.
  mount: `if [ -e "$S/mount-fails" ]; then echo "mount: wrong fs type, bad option, bad superblock" >&2; exit 32; fi
[ -e "$S/immutable" ] || touch "$S/mounted-mutable"
[ ! -e "$1/.opscrew-volume" ] || touch "$S/marker-before-mount"
[ ! -e "$S/volume-marker" ] || cp "$S/volume-marker" "$1/.opscrew-volume"
touch "$S/mounted"`,
  mountpoint: `[ -e "$S/mounted" ]`,
  findmnt: `[ -e "$S/mounted" ] && cat "$S/source"`,
  chattr: `if [ -e "$S/chattr-fails" ]; then echo "chattr: Operation not supported" >&2; exit 1; fi
touch "$S/immutable"`,
  systemctl: "exit 0",
  df: `set -- $(cat "$S/df" 2>/dev/null || echo "21474836480 1048576 21473787904")
printf 'Filesystem 1-blocks Used Available Capacity Mounted on\\n/dev/sdb %s %s %s 1%% /srv/storage\\n' "$1" "$2" "$3"`,
  // stat -c '%u %a' <path>: root's and 755 unless the state file says otherwise.
  stat: `o=$(awk -v p="$3" '$1 == p { print $2 " " $3 }' "$S/stat" 2>/dev/null)
if [ -n "$o" ]; then echo "$o"; else echo "0 755"; fi`,
};

/** Commands that change a disk or a mount; a refused step runs none of them. */
const CHANGES = /^(mkfs\.ext4|mount|chattr|resize2fs) /;

function planFor(input: DataVolumeInput, facts: DataVolumeFacts = NOTHING): HostPlan {
  return planDataVolume(facts, input);
}

/** Runs the plan's one step as the apply does: check, then apply and verify unless in place. */
function runStep(h: ShellHarness, plan: HostPlan) {
  const [step] = plan.steps;
  if (step === undefined) throw new Error("no step");
  const scripts = stepScripts(plan, step);
  const check = h.run(redirected(scripts.check));
  if (/^state=in-place$/m.test(check.stdout)) return { state: "in-place", stderr: "" };
  const apply = h.run(redirected(scripts.apply));
  if (apply.status !== 0) return { state: "failed", stderr: apply.stderr };
  const verify = h.run(redirected(scripts.verify));
  return { state: verify.status === 0 ? "changed" : "unverified", stderr: verify.stderr };
}

describe("planDataVolume", () => {
  it("puts the device path, the size in bytes, the mount point and the marker in the plan", () => {
    const plan = planFor(VOLUME);
    expect(plan.purpose).toBe("setup");
    expect(plan.app).toBe("shop");
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]).toMatchObject({
      id: "data-volume",
      scope: "app",
      state: "change",
      params: {
        app: "shop",
        server: "storage",
        devicePath: DEVICE,
        sizeBytes: 20 * GIB,
        mountPoint: "/srv/storage",
        marker: "opscrew-volume 1 shop storage",
      },
    });
  });

  it("puts the folder and whether it is a mount on an own server's plan", () => {
    const plan = planFor({ ...FOLDER, mount: true });
    expect(plan.steps[0]?.params).toEqual({
      app: "shop",
      server: "storage",
      dir: "/srv/files",
      mount: true,
      marker: MARKER,
    });
    expect(planFor(FOLDER).steps[0]?.params.mount).toBe(false);
  });

  it("refuses a device path that is not a /dev/disk/by-id/ path, and a folder with ..", () => {
    expect(() => planFor({ ...VOLUME, devicePath: "/dev/sdb" })).toThrow(/by-id/);
    expect(() => planFor({ ...FOLDER, dir: "/srv/../etc" })).toThrow(/\.\. segment/);
    expect(() => planFor({ ...FOLDER, dir: "/" })).toThrow(/absolute folder/);
  });

  it("is in place on a mounted, marked volume whose file system fills its disk", () => {
    const facts = {
      ...NOTHING,
      mounted: true,
      marker: MARKER,
      diskBytes: 20 * GIB,
      filesystemBytes: 20 * GIB,
    };
    expect(planFor(VOLUME, facts).steps[0]?.state).toBe("in-place");
    expect(planFor(VOLUME, { ...facts, mounted: false }).steps[0]?.state).toBe("change");
    expect(planFor({ ...FOLDER, mount: true }, facts).steps[0]?.state).toBe("in-place");
    expect(planFor({ ...FOLDER, mount: true }, { ...facts, mounted: false }).steps[0]?.state).toBe(
      "change",
    );
  });

  it("plans a grow when the disk is larger than its file system", () => {
    const facts = {
      ...NOTHING,
      mounted: true,
      marker: MARKER,
      diskBytes: 20 * GIB,
      filesystemBytes: 10 * GIB,
    };
    const [step] = planFor(VOLUME, facts).steps;
    expect(step?.state).toBe("change");
    expect(step?.title).toMatch(/^Grow the storage volume's file system to 20 GB/);
  });

  it("blocks the step when the marker names another app or server", () => {
    const plan = planFor(VOLUME, {
      ...NOTHING,
      mounted: true,
      marker: "opscrew-volume 1 blog storage",
    });
    expect(plan.steps[0]?.state).toBe("blocked");
    expect(plan.findings[0]?.code).toBe("data-volume-foreign");
    expect(plan.findings[0]?.message).toContain('"opscrew-volume 1 blog storage"');
  });

  it("never passes a force flag to mkfs.ext4, and formats only after blkid found nothing", () => {
    const [step] = planFor(VOLUME).steps;
    if (step === undefined) throw new Error("no step");
    const scripts = stepScripts(planFor(VOLUME), step);
    for (const script of [scripts.check, scripts.apply, scripts.verify]) {
      for (const [line] of script.matchAll(/^.*(mkfs|mke2fs).*$/gm)) {
        expect(line).not.toMatch(/\s-[A-Za-z]*[Ff]\b/);
      }
    }
    expect([...scripts.apply.matchAll(/mkfs\.ext4 [^\n]*/g)].map(([line]) => line)).toEqual([
      'mkfs.ext4 -q -L "$LABEL" "$dev" 2>&1 </dev/null) || fail "mkfs.ext4 could not format $DEVICE ($dev): $(printf \'%s\\n\' "$out" | tail -n 1)"',
    ]);
    expect(scripts.check).not.toContain("mkfs");
    expect(scripts.verify).not.toContain("mkfs");
  });
});

describe.skipIf(!BASH_AVAILABLE)(
  "the data-volume step in a real shell",
  { timeout: 60_000 },
  () => {
    let h: ShellHarness | undefined;
    afterEach(() => h?.dispose());

    /** A harness with the disk tools stubbed, the volume's device present and an fstab. */
    function harness(): ShellHarness {
      const made = new ShellHarness();
      for (const [name, body] of Object.entries(STUBS)) made.stub(name, body);
      made.write(DEVICE_FILE, "");
      made.write(FSTAB, "UUID=0f0f0f0f-0000-4000-8000-000000000001 / ext4 defaults 0 1\n");
      made.write("/state/disk-bytes", `${20 * GIB}\n`);
      made.write("/state/tree", "/dev/sdb disk\n");
      made.write("/state/source", `${made.posix(DEVICE_FILE)}\n`);
      h = made;
      return made;
    }

    /** The disk as OpsCrew left it: ext4 labelled opscrew-data, of `fsBytes`. */
    function ours(s: ShellHarness, fsBytes = 20 * GIB): void {
      s.write("/state/blkid", `UUID=${UUID}\nBLOCK_SIZE=4096\nTYPE=ext4\nLABEL=opscrew-data\n`);
      s.write("/state/fs-bytes", `${fsBytes}\n`);
    }

    /** A volume mounted and marked as a first run leaves it. */
    function mounted(s: ShellHarness, fsBytes = 20 * GIB): void {
      ours(s, fsBytes);
      s.write("/state/tree", `/dev/sdb disk ${s.posix("/srv/storage")}\n`);
      s.write("/state/mounted", "");
      s.write("/srv/storage/.opscrew-volume", `${MARKER}\n`);
      s.write(
        FSTAB,
        `${s.read(FSTAB)}UUID=${UUID} ${s.posix("/srv/storage")} ext4 ${OPTIONS} 0 2\n`,
      );
    }

    /** fstab's lines, with the harness's root taken out of the paths. */
    const fstabLines = (s: ShellHarness) =>
      (s.read(FSTAB) ?? "").replaceAll(s.root, "").split("\n").filter(Boolean);

    const changes = (s: ShellHarness) => s.calls().filter((call) => CHANGES.test(call));

    it("formats an empty disk once, mounts it by UUID after making the mount point immutable, then marks it", () => {
      const s = harness();
      const first = runStep(s, planFor(VOLUME));
      expect(first, first.stderr).toMatchObject({ state: "changed" });
      const dev = s.posix(DEVICE_FILE);
      expect(changes(s)).toEqual([
        `mkfs.ext4 -q -L opscrew-data ${dev}`,
        `chattr +i ${s.posix("/srv/storage")}`,
        `mount ${s.posix("/srv/storage")}`,
      ]);
      expect(fstabLines(s)).toEqual([
        "UUID=0f0f0f0f-0000-4000-8000-000000000001 / ext4 defaults 0 1",
        `UUID=${UUID} /srv/storage ext4 defaults,nofail,x-systemd.device-timeout=30s 0 2`,
      ]);
      expect(s.exists("/state/mounted-mutable")).toBe(false);
      expect(s.exists("/state/marker-before-mount")).toBe(false);
      expect(s.read("/srv/storage/.opscrew-volume")).toBe(`${MARKER}\n`);
      expect(s.calls()).toContain("systemctl daemon-reload");

      // A second run finds it in place and changes nothing.
      s.clearCalls();
      expect(runStep(s, planFor(VOLUME))).toMatchObject({ state: "in-place" });
      expect(changes(s)).toEqual([]);
      // Even the apply alone, run again, adds no fstab line and formats nothing.
      s.write("/state/tree", `/dev/sdb disk ${s.posix("/srv/storage")}\n`);
      const [step] = planFor(VOLUME).steps;
      if (step === undefined) throw new Error("no step");
      const again = s.run(redirected(stepScripts(planFor(VOLUME), step).apply));
      expect(again.status, again.stderr).toBe(0);
      expect(changes(s)).toEqual([]);
      expect(fstabLines(s)).toHaveLength(2);
    });

    it("mounts ext4 labelled opscrew-data without formatting it", () => {
      const s = harness();
      ours(s);
      s.write("/state/volume-marker", `${MARKER}\n`);
      const result = runStep(s, planFor(VOLUME));
      expect(result, result.stderr).toMatchObject({ state: "changed" });
      expect(changes(s)).toEqual([
        `chattr +i ${s.posix("/srv/storage")}`,
        `mount ${s.posix("/srv/storage")}`,
      ]);
      expect(fstabLines(s)).toContain(`UUID=${UUID} /srv/storage ext4 ${OPTIONS} 0 2`);
    });

    /** Each disk OpsCrew must never format: what blkid or lsblk say, and the message's words. */
    const refused: [string, (s: ShellHarness) => void, RegExp][] = [
      [
        "another ext4",
        (s) => s.write("/state/blkid", `UUID=${UUID}\nTYPE=ext4\nLABEL=backup\n`),
        /holds an ext4 file system labelled "backup", not opscrew-data/,
      ],
      [
        "another file system",
        (s) => s.write("/state/blkid", "UUID=1234\nTYPE=xfs\n"),
        /holds a xfs file system/,
      ],
      [
        "a partition table",
        (s) => s.write("/state/blkid", "PTUUID=0a1b2c3d\nPTTYPE=gpt\n"),
        /holds a gpt partition table/,
      ],
      [
        "something blkid can't settle",
        (s) => {
          s.write("/state/blkid", "");
          s.write("/state/blkid-rc", "8\n");
        },
        /blkid could not tell what is on .* \(exit code 8\)/,
      ],
      [
        "a disk with children",
        (s) => s.write("/state/tree", "/dev/sdb disk\n/dev/sdb1 part\n"),
        /has partitions or other devices on it \(\/dev\/sdb1\)/,
      ],
      [
        "a mounted disk",
        (s) => s.write("/state/tree", "/dev/sdb disk /mnt/old\n"),
        /is mounted at \/mnt\/old/,
      ],
      [
        "the root disk",
        (s) => s.write("/state/tree", "/dev/sda disk\n/dev/sda1 part /\n"),
        /holds the server's root file system/,
      ],
      [
        "a size more than 1 GiB over",
        (s) => s.write("/state/disk-bytes", `${20 * GIB + GIB + 1}\n`),
        new RegExp(`is ${20 * GIB + GIB + 1} bytes, but the plan's volume is ${20 * GIB} bytes`),
      ],
      [
        "a size more than 1 GiB under",
        (s) => s.write("/state/disk-bytes", `${20 * GIB - GIB - 1}\n`),
        new RegExp(`is ${20 * GIB - GIB - 1} bytes, but the plan's volume is ${20 * GIB} bytes`),
      ],
      ["a missing path", (s) => rmSync(s.native(DEVICE_FILE)), /is not on the server/],
      [
        "a partition, not a disk",
        (s) => s.write("/state/tree", "/dev/sdb1 part\n"),
        /is a part, not a whole disk/,
      ],
      [
        "another disk mounted at the mount point",
        (s) => s.write("/state/mounted", ""),
        /Another disk is mounted at/,
      ],
      [
        "files on the root disk's mount point",
        (s) => s.write("/srv/storage/stray.txt", "x"),
        /already holds files on the root disk/,
      ],
    ];

    it.each(refused)(
      "stops on %s and names it, with no mkfs, no mount and no chattr",
      (_, set, message) => {
        const s = harness();
        set(s);
        const before = s.read(FSTAB);
        const result = runStep(s, planFor(VOLUME));
        expect(result.state).toBe("failed");
        expect(result.stderr).toMatch(message);
        expect(changes(s)).toEqual([]);
        expect(s.read(FSTAB)).toBe(before);
      },
    );

    it("stops on a marker naming another app or server, and writes nothing to the volume", () => {
      const s = harness();
      ours(s);
      s.write("/state/volume-marker", "opscrew-volume 1 blog storage\n");
      const result = runStep(s, planFor(VOLUME));
      expect(result.state).toBe("failed");
      expect(result.stderr).toContain(
        'is marked "opscrew-volume 1 blog storage", not "opscrew-volume 1 shop storage"',
      );
      expect(s.read("/srv/storage/.opscrew-volume")).toBe("opscrew-volume 1 blog storage\n");
      expect(
        s.calls().filter((call) => call.startsWith("mkfs") || call.startsWith("resize2fs")),
      ).toEqual([]);
    });

    it("grows the file system while mounted when the disk is larger than it", () => {
      const s = harness();
      mounted(s, 10 * GIB);
      const result = runStep(s, planFor(VOLUME));
      expect(result, result.stderr).toMatchObject({ state: "changed" });
      expect(changes(s)).toEqual([`resize2fs ${s.posix(DEVICE_FILE)}`]);
      expect(fstabLines(s)).toHaveLength(2);
    });

    it("leaves a mounted, marked volume of its full size in place", () => {
      const s = harness();
      mounted(s);
      expect(runStep(s, planFor(VOLUME))).toMatchObject({ state: "in-place" });
      expect(changes(s)).toEqual([]);
    });

    it("refuses a second fstab line for the mount point", () => {
      const s = harness();
      s.write(
        FSTAB,
        `${s.read(FSTAB)}UUID=99999999-0000-4000-8000-000000000009 ${s.posix("/srv/storage")} ext4 defaults 0 2\n`,
      );
      const result = runStep(s, planFor(VOLUME));
      expect(result.state).toBe("failed");
      expect(result.stderr).toMatch(/already has a line for .*\/srv\/storage/);
      expect(changes(s)).toEqual([]);
    });

    it("refuses another fstab line for the mount point on a disk OpsCrew already formatted", () => {
      const s = harness();
      ours(s);
      s.write("/state/volume-marker", `${MARKER}\n`);
      s.write(
        FSTAB,
        `${s.read(FSTAB)}UUID=99999999-0000-4000-8000-000000000009 ${s.posix("/srv/storage")} ext4 defaults 0 2\n`,
      );
      const before = s.read(FSTAB);
      const result = runStep(s, planFor(VOLUME));
      expect(result.state).toBe("failed");
      expect(result.stderr).toMatch(
        /already has a line for .*\/srv\/storage .* that is not this volume's/,
      );
      expect(changes(s)).toEqual([]);
      expect(s.read(FSTAB)).toBe(before);
    });

    /** The check's verdict on the step, as the apply reads it. */
    function checkState(s: ShellHarness): string | undefined {
      const [step] = planFor(VOLUME).steps;
      if (step === undefined) throw new Error("no step");
      const check = s.run(redirected(stepScripts(planFor(VOLUME), step).check));
      return /^state=(.*)$/m.exec(check.stdout)?.[1];
    }

    it("sees another disk mounted at the mount point of a marked volume, and stops", () => {
      const s = harness();
      mounted(s);
      // The volume's disk is not mounted; another device is, holding the same marker.
      s.write("/state/tree", "/dev/sdb disk\n");
      s.write("/state/source", "/dev/sdc\n");
      expect(checkState(s)).toBe("change");
      const result = runStep(s, planFor(VOLUME));
      expect(result.state).toBe("failed");
      expect(result.stderr).toMatch(/Another disk is mounted at .*\/srv\/storage/);
      expect(changes(s)).toEqual([]);
    });

    it("sees a removed fstab line, and adds exactly one back", () => {
      const s = harness();
      mounted(s);
      s.write(FSTAB, "UUID=0f0f0f0f-0000-4000-8000-000000000001 / ext4 defaults 0 1\n");
      expect(checkState(s)).toBe("change");
      const result = runStep(s, planFor(VOLUME));
      expect(result, result.stderr).toMatchObject({ state: "changed" });
      expect(fstabLines(s)).toEqual([
        "UUID=0f0f0f0f-0000-4000-8000-000000000001 / ext4 defaults 0 1",
        `UUID=${UUID} /srv/storage ext4 ${OPTIONS} 0 2`,
      ]);
      expect(changes(s)).toEqual([]);
    });

    it.each([
      [
        "chattr",
        "/state/chattr-fails",
        /could not make the empty folder .*\/srv\/storage immutable \(chattr \+i\), so it did not mount the volume\. Check that the root file system supports file attributes/,
        1,
      ],
      [
        "mount",
        "/state/mount-fails",
        /The volume did not mount at .*\/srv\/storage\. Check the server's log for the mount error/,
        2,
      ],
    ])("stops with a plain message when %s fails", (_, flag, message, calls) => {
      const s = harness();
      ours(s);
      s.write("/state/volume-marker", `${MARKER}\n`);
      s.write(flag, "");
      const result = runStep(s, planFor(VOLUME));
      expect(result.state).toBe("failed");
      expect(result.stderr).toMatch(message);
      // chattr stops before the mount; nothing is marked either way.
      expect(changes(s)).toHaveLength(calls);
      expect(s.exists("/state/mounted")).toBe(false);
    });

    it("reads the mount, the marker, the size and the use without changing anything", () => {
      const s = harness();
      mounted(s, 10 * GIB);
      s.write("/state/df", "10000000000 2500000000 7500000000\n");
      const before = s.read(FSTAB);
      const result = s.run(redirected(dataVolumeInspectScript("/srv/storage")));
      expect(result.status, result.stderr).toBe(0);
      expect(parseDataVolume(result.stdout)).toEqual({
        mounted: true,
        marker: MARKER,
        sizeBytes: 10_000_000_000,
        usedBytes: 2_500_000_000,
        diskBytes: 20 * GIB,
        filesystemBytes: 10 * GIB,
      });
      expect(changes(s)).toEqual([]);
      expect(s.read(FSTAB)).toBe(before);
      expect(s.read("/srv/storage/.opscrew-volume")).toBe(`${MARKER}\n`);
    });

    describe("on a server the user owns", () => {
      function folder(): ShellHarness {
        const s = harness();
        s.write("/srv/files/report.pdf", "%PDF");
        return s;
      }

      it("checks the folder and marks it, with no format, no mount and no chattr", () => {
        const s = folder();
        const result = runStep(s, planFor(FOLDER));
        expect(result, result.stderr).toMatchObject({ state: "changed" });
        expect(s.read("/srv/files/.opscrew-volume")).toBe(`${MARKER}\n`);
        expect(changes(s)).toEqual([]);
        expect(runStep(s, planFor(FOLDER))).toMatchObject({ state: "in-place" });
      });

      it("accepts a mount point when the plan says mount: true", () => {
        const s = folder();
        s.write("/state/mounted", "");
        const result = runStep(s, planFor({ ...FOLDER, mount: true }));
        expect(result, result.stderr).toMatchObject({ state: "changed" });
        expect(changes(s)).toEqual([]);
      });

      const refusedFolder: [string, (s: ShellHarness) => void, DataVolumeInput, RegExp][] = [
        [
          "a missing folder",
          () => undefined,
          { ...FOLDER, dir: "/srv/none" },
          /\/srv\/none does not exist on the server/,
        ],
        [
          "a folder above it that is not root's",
          (s) => s.write("/state/stat", `${s.posix("/srv")} 1000 755\n`),
          FOLDER,
          /\/srv belongs to user id 1000, not root\. Run chown root:root .*\/srv/,
        ],
        [
          "a folder its group can write to",
          (s) => s.write("/state/stat", `${s.posix("/srv/files")} 0 775\n`),
          FOLDER,
          /\/srv\/files can be written by its group or by others \(mode 775\)\. Run chmod go-w/,
        ],
        [
          "a folder others can write to",
          (s) => s.write("/state/stat", `${s.posix("/srv")} 0 1777\n`),
          FOLDER,
          /\/srv can be written by its group or by others \(mode 1777\)/,
        ],
        [
          "no mount point with mount: true",
          () => undefined,
          { ...FOLDER, mount: true },
          /\/srv\/files is not a mount point, and the plan says mount: true/,
        ],
        [
          "less than 1 GiB free",
          (s) => s.write("/state/df", "2000000000 1999000000 1000000\n"),
          FOLDER,
          /has 1000000 bytes free, and the storage folder needs at least 1 GiB/,
        ],
        [
          "a folder that goes through a symbolic link",
          (s) => symlinkSync("files", s.native("/srv/link")),
          { ...FOLDER, dir: "/srv/link" },
          /\/srv\/link goes through a symbolic link \(it is .*\/srv\/files\)/,
        ],
        [
          "a marker naming another app",
          (s) => s.write("/srv/files/.opscrew-volume", "opscrew-volume 1 blog storage\n"),
          FOLDER,
          /is marked "opscrew-volume 1 blog storage"/,
        ],
      ];

      it.each(refusedFolder)("stops on %s with the fix", (_, set, input, message) => {
        const s = folder();
        set(s);
        const result = runStep(s, planFor(input));
        expect(result.state).toBe("failed");
        expect(result.stderr).toMatch(message);
        expect(changes(s)).toEqual([]);
        if (!/marker/.test(_)) expect(s.exists("/srv/files/.opscrew-volume")).toBe(false);
      });
    });
  },
);
