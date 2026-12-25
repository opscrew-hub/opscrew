/**
 * Real-shell tests of `/usr/local/sbin/opscrew-unlock` and `/usr/local/sbin/opscrew-crypt-header`
 * (T8103, SC-8105) against fake `cryptsetup`, `losetup`, `mount`, `umount`, `mountpoint`,
 * `systemctl`, `stat` and `flock` stubs on `PATH`.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BASH_AVAILABLE } from "./__fixtures__/shell-harness";
import {
  CRYPT_LOG_LINE_RE,
  cryptMarkerText,
  renderCryptConfig,
  renderHeaderScript,
  renderUnlockScript,
} from "./crypt-files";

const KEY_ID = "0123456789ab";
const APP = "shop";

const SH_OK = BASH_AVAILABLE && spawnSync("sh", ["-c", "command -v awk date mktemp"]).status === 0;
if (!SH_OK) {
  console.warn("[connector-ssh-host] skipping crypt-script shell tests: POSIX sh tools missing");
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

interface CryptFixture {
  readonly dir: string;
  readonly root: string;
  write(rel: string, content: string): void;
  read(rel: string): string | undefined;
  exists(rel: string): boolean;
  stub(name: string, body: string, opts?: { log?: boolean }): void;
  calls(): string[];
  clearCalls(): void;
  unlockScriptPath: string;
  headerScriptPath: string;
  runUnlock(
    args: string[],
    stdin?: string,
  ): { status: number | null; stdout: string; stderr: string };
  runHeader(args: string[]): { status: number | null; stdout: string; stderr: string };
  spawnUnlock(
    args: string[],
    stdin: string,
  ): Promise<{ status: number | null; stdout: string; stderr: string }>;
}

/** Rewrites absolute server paths inside the rendered scripts to sit under `root`. */
function rootScript(script: string, root: string): string {
  const paths = [
    "/etc/opscrew/crypt",
    "/srv/opscrew-crypt",
    "/srv/crypt",
    "/srv/apps",
    "/run/opscrew",
    "/dev/mapper",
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

function createFixture(
  opts: {
    app?: string;
    backing?: "file" | "volume";
    statMeta?: string;
    marker?: string | null;
    alreadyUnlocked?: boolean;
    cryptsetupExit?: number;
    unitActive?: boolean;
  } = {},
): CryptFixture {
  const app = opts.app ?? APP;
  const backing = opts.backing ?? "file";
  const dir = mkdtempSync(join(tmpdir(), "opscrew-crypt-sh-"));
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
  mkdirSync(join(dir, `srv/crypt/${app}`), { recursive: true });
  mkdirSync(join(dir, `srv/apps/${app}`), { recursive: true });
  mkdirSync(join(dir, "run/opscrew/unlocked"), { recursive: true });
  mkdirSync(join(dir, "dev/mapper"), { recursive: true });

  // Config & backing fixture.
  if (backing === "file") {
    write(`/srv/opscrew-crypt/${app}.luks`, "FAKE-LUKS-CONTAINER");
    write(
      `/etc/opscrew/crypt/${app}.conf`,
      rootScript(renderCryptConfig({ app, backing: "file", keyId: KEY_ID }), root),
    );
  } else {
    write(
      `/etc/opscrew/crypt/${app}.conf`,
      renderCryptConfig({
        app,
        backing: "volume",
        devicePath: "/dev/disk/by-id/scsi-0HC_Volume_42",
        keyId: KEY_ID,
      }),
    );
  }
  // Default state files for stubs.
  if (opts.marker !== null) {
    write("/state/volume-marker", `${opts.marker ?? cryptMarkerText(app)}\n`);
  }
  if (opts.alreadyUnlocked) {
    write(`/run/opscrew/unlocked/${app}`, "2026-12-13T00:00:00Z check\n");
    write(`/dev/mapper/opscrew-${app}`, "mapped");
    write(`/state/mounted-${app}`, "1");
  }
  if (opts.unitActive !== false && opts.alreadyUnlocked) {
    write(`/state/unit-active-${app}`, "1");
  }

  // `stat`: reports `0 600` for root-owned 0600 configs by default (Windows has no real uid 0).
  const statMeta = opts.statMeta ?? "0 600";
  stub(
    "stat",
    `if [ "$1" = "-c" ] && [ "$2" = "%u %a" ]; then echo '${statMeta}'; exit 0; fi
exec /usr/bin/stat "$@"`,
    { log: false },
  );

  // `flock`: uses a mkdir-based spinlock in $S/flock.d so concurrent test runs genuinely block
  // even on Git Bash for Windows where util-linux flock is absent!
  stub(
    "flock",
    `wait_sec=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    -w) wait_sec="$2"; shift 2 ;;
    *) shift ;;
  esac
done
deadline=$(( $(date +%s) + wait_sec ))
while ! mkdir "$S/flock.lock" 2>/dev/null; do
  if [ "$(date +%s)" -ge "$deadline" ]; then exit 1; fi
  sleep 0.05
done
# Hold until marker removed or parent exits (simulated via $S/hold-lock for concurrency tests).
if [ -f "$S/hold-lock" ]; then
  while [ -f "$S/hold-lock" ]; do sleep 0.05; done
fi
rmdir "$S/flock.lock" 2>/dev/null || true
exit 0`,
    { log: false },
  );

  // `losetup`: tracks loop attachment in $S/loop.
  stub(
    "losetup",
    `case "$1" in
  -j)
    if [ -f "$S/loop" ]; then echo "$(cat "$S/loop"): ($2)"; fi
    exit 0 ;;
  --find)
    echo /dev/loop7 > "$S/loop"
    echo /dev/loop7
    exit 0 ;;
  -d)
    rm -f "$S/loop"
    exit 0 ;;
esac
exit 1`,
  );

  // `cryptsetup`: records argv, env, and exact fd 0 bytes (never through a shell variable!).
  const cryptExit = opts.cryptsetupExit ?? 0;
  stub(
    "cryptsetup",
    `case "$1" in
  open)
    printf '%s\\n' "$@" > "$S/cryptsetup.argv"
    env > "$S/cryptsetup.env"
    cat > "$S/cryptsetup.stdin"
    if [ -f "$S/cryptsetup-barrier" ]; then
      touch "$S/p1-in-cryptsetup"
      _w=0
      while [ ! -f "$S/p2-waiting-flock" ] && [ "$_w" -lt 400 ]; do
        _w=$((_w + 1))
        sleep 0.05
      done
    elif [ -f "$S/cryptsetup-delay" ]; then
      sleep "$(cat "$S/cryptsetup-delay")"
    fi
    rc=${cryptExit}
    if [ "$rc" -ne 0 ]; then exit "$rc"; fi
    mapper=""
    for a do mapper="$a"; done
    touch "$R/dev/mapper/$mapper"
    exit 0 ;;
  close)
    rm -f "$R/dev/mapper/$2"
    exit 0 ;;
  luksHeaderBackup)
    out=""
    prev=""
    for a do
      if [ "$prev" = "--header-backup-file" ]; then out="$a"; fi
      prev="$a"
    done
    [ -n "$out" ] || exit 1
    if [ -e "$out" ]; then echo "Header backup file already exists" >&2; exit 1; fi
    printf 'FAKE-LUKS2-HEADER-BACKUP' > "$out"
    exit 0 ;;
esac
exit 1`,
  );

  // `mountpoint`: checks $S/mounted-<app>.
  stub(
    "mountpoint",
    `target="$2"
name="\${target##*/}"
[ -f "$S/mounted-$name" ]`,
    { log: false },
  );

  // `mount`: marks mounted and places the fixture marker inside the mount point.
  stub(
    "mount",
    `target=""
for a do target="$a"; done
name="\${target##*/}"
touch "$S/mounted-$name"
if [ -f "$S/volume-marker" ]; then
  cp "$S/volume-marker" "$target/.opscrew-crypt"
fi
exit 0`,
  );

  // `umount`: removes mount flag and marker.
  stub(
    "umount",
    `target="$1"
name="\${target##*/}"
rm -f "$S/mounted-$name" "$target/.opscrew-crypt"
exit 0`,
  );

  // `systemctl`: tracks active state for is-active and start.
  stub(
    "systemctl",
    `case "$1" in
  is-active)
    unit="$3"
    name="\${unit#opscrew-crypt-}"
    name="\${name%.service}"
    [ -f "$S/unit-active-$name" ] ;;
  start)
    unit="$2"
    name="\${unit#opscrew-crypt-}"
    name="\${name%.service}"
    touch "$S/unit-active-$name"
    exit 0 ;;
  *) exit 0 ;;
esac`,
  );

  const unlockScriptPath = join(dir, "opscrew-unlock.sh");
  const headerScriptPath = join(dir, "opscrew-crypt-header.sh");
  writeFileSync(unlockScriptPath, rootScript(renderUnlockScript(), root));
  writeFileSync(headerScriptPath, rootScript(renderHeaderScript(), root));
  chmodSync(unlockScriptPath, 0o755);
  chmodSync(headerScriptPath, 0o755);

  const runUnlock = (args: string[], stdin = "") => {
    const res = spawnSync("sh", [`${root}/opscrew-unlock.sh`, ...args], {
      input: stdin,
      encoding: "utf8",
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  };

  const runHeader = (args: string[]) => {
    const res = spawnSync("sh", [`${root}/opscrew-crypt-header.sh`, ...args], {
      encoding: "utf8",
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  };

  const spawnUnlock = (args: string[], stdin: string) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn("sh", [`${root}/opscrew-unlock.sh`, ...args], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
      child.stdin.end(stdin);
    });

  return {
    dir,
    root,
    write,
    read,
    exists,
    stub,
    calls: () => (read("/calls.log") ?? "").split("\n").filter(Boolean),
    clearCalls: () => rmSync(join(dir, "calls.log"), { force: true }),
    unlockScriptPath,
    headerScriptPath,
    runUnlock,
    runHeader,
    spawnUnlock,
  };
}

describe.skipIf(!SH_OK)("opscrew-unlock in a real POSIX shell (T8103)", () => {
  it("opens, mounts, verifies marker, writes tmpfs marker, starts unit and logs one unlocked line; key only on fd 0", () => {
    const key = randomBytes(32).toString("base64");
    for (const [label, payload] of [
      ["no newline", key],
      ["with trailing newline", `${key}\n`],
    ] as const) {
      const fx = createFixture();
      const res = fx.runUnlock([APP, "check"], payload);
      expect(res.status, `${label}: ${res.stderr}`).toBe(0);

      // Key arrived untouched on cryptsetup's stdin (fd 0), never in argv, env, stdout, stderr, marker or log.
      expect(fx.read("/state/cryptsetup.stdin")).toBe(payload);
      expect(fx.read("/state/cryptsetup.argv")).not.toContain(key);
      expect(fx.read("/state/cryptsetup.env")).not.toContain(key);
      expect(res.stdout).not.toContain(key);
      expect(res.stderr).not.toContain(key);

      // Tmpfs marker written with "<UTC> <source>".
      const marker = fx.read(`/run/opscrew/unlocked/${APP}`)?.trim() ?? "";
      expect(marker).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z check$/);
      expect(marker).not.toContain(key);

      // Exactly one valid unlock log line.
      const logLines = (fx.read(`/srv/apps/${APP}/.crypt/unlock.log`) ?? "")
        .split("\n")
        .filter(Boolean);
      expect(logLines).toHaveLength(1);
      expect(logLines[0]).toMatch(CRYPT_LOG_LINE_RE);
      expect(logLines[0]).toMatch(/ check unlocked$/);

      // Unit was started, mount used nodev,nosuid.
      expect(fx.calls()).toContain("systemctl start opscrew-crypt-shop.service");
      expect(fx.calls().some((c) => c.startsWith("mount -o nodev,nosuid "))).toBe(true);

      // No unexpected files written under /run/opscrew/unlocked.
      expect(readdirSync(join(fx.dir, "run/opscrew/unlocked"))).toEqual([APP]);
    }
  });

  it("handles already unlocked: drains stdin, runs nothing else, logs already and exits 0", () => {
    const key = randomBytes(32).toString("base64");
    const fx = createFixture({ alreadyUnlocked: true, unitActive: true });
    const res = fx.runUnlock([APP, "deploy"], `${key}\n`);
    expect(res.status, res.stderr).toBe(0);
    expect(fx.calls().filter((c) => !c.startsWith("systemctl is-active"))).toEqual([]);
    expect(fx.exists("/state/cryptsetup.stdin")).toBe(false);
    const logLines = (fx.read(`/srv/apps/${APP}/.crypt/unlock.log`) ?? "")
      .split("\n")
      .filter(Boolean);
    expect(logLines).toHaveLength(1);
    expect(logLines[0]).toMatch(CRYPT_LOG_LINE_RE);
    expect(logLines[0]).toMatch(/ deploy already$/);
  });

  it("handles wrong key (cryptsetup exit 2): no mount, detaches loop it attached, logs wrong-key, exits 2", () => {
    const key = randomBytes(32).toString("base64");
    const fx = createFixture({ cryptsetupExit: 2 });
    const res = fx.runUnlock([APP, "user"], `${key}\n`);
    expect(res.status).toBe(2);
    expect(fx.exists(`/state/mounted-${APP}`)).toBe(false);
    expect(fx.exists("/state/loop")).toBe(false);
    expect(fx.calls()).toContain("losetup -d /dev/loop7");
    expect(fx.calls().some((c) => c.startsWith("mount "))).toBe(false);
    expect(fx.calls().some((c) => c.startsWith("systemctl start"))).toBe(false);
    expect(fx.exists(`/run/opscrew/unlocked/${APP}`)).toBe(false);

    const logLines = (fx.read(`/srv/apps/${APP}/.crypt/unlock.log`) ?? "")
      .split("\n")
      .filter(Boolean);
    expect(logLines).toHaveLength(1);
    expect(logLines[0]).toMatch(CRYPT_LOG_LINE_RE);
    expect(logLines[0]).toMatch(/ user wrong-key$/);
  });

  it("handles wrong or missing marker: unmounts, closes mapper, detaches loop, logs wrong-volume, exits 3", () => {
    for (const marker of ["opscrew-crypt 1 other-app", null] as const) {
      const key = randomBytes(32).toString("base64");
      const fx = createFixture({ marker });
      const res = fx.runUnlock([APP, "check"], `${key}\n`);
      expect(res.status).toBe(3);
      expect(fx.exists(`/state/mounted-${APP}`)).toBe(false);
      expect(fx.exists(`/dev/mapper/opscrew-${APP}`)).toBe(false);
      expect(fx.exists("/state/loop")).toBe(false);
      expect(fx.calls().some((c) => c.startsWith("umount "))).toBe(true);
      expect(fx.calls()).toContain("cryptsetup close opscrew-shop");
      expect(fx.calls()).toContain("losetup -d /dev/loop7");
      expect(fx.calls().some((c) => c.startsWith("systemctl start"))).toBe(false);
      expect(fx.exists(`/run/opscrew/unlocked/${APP}`)).toBe(false);

      const logLines = (fx.read(`/srv/apps/${APP}/.crypt/unlock.log`) ?? "")
        .split("\n")
        .filter(Boolean);
      expect(logLines).toHaveLength(1);
      expect(logLines[0]).toMatch(CRYPT_LOG_LINE_RE);
      expect(logLines[0]).toMatch(/ check wrong-volume$/);
    }
  });

  it.each([
    [".stopped", "{}"],
    [".maintenance", "{}"],
  ])(
    "mounts and writes tmpfs marker without starting the unit when %s is present",
    (marker, text) => {
      const key = randomBytes(32).toString("base64");
      const fx = createFixture();
      fx.write(`/srv/apps/${APP}/${marker}`, text);
      const res = fx.runUnlock([APP, "check"], `${key}\n`);
      expect(res.status, res.stderr).toBe(0);
      expect(fx.exists(`/state/mounted-${APP}`)).toBe(true);
      expect(fx.exists(`/run/opscrew/unlocked/${APP}`)).toBe(true);
      expect(fx.calls().some((c) => c.startsWith("systemctl start"))).toBe(false);
      const logLines = (fx.read(`/srv/apps/${APP}/.crypt/unlock.log`) ?? "")
        .split("\n")
        .filter(Boolean);
      expect(logLines[0]).toMatch(/ check unlocked$/);
    },
  );

  it("starts a closed app's databases, and nothing that closing it stopped", () => {
    const marker = JSON.stringify({
      closedAt: "2026-12-24T10:00:00Z",
      runId: "local-0123456789ab",
      reason: 'The "db" move',
      services: ["app", "mailer"],
    });
    for (const alreadyUnlocked of [false, true]) {
      const fx = createFixture({ alreadyUnlocked });
      fx.write(`/srv/apps/${APP}/.maintenance`, marker);
      fx.stub(
        "docker",
        'case "$*" in *" ps -a --services") printf "%s\\n" app app-proxy db mailer ;; esac',
      );
      const res = fx.runUnlock([APP, "user"], `${randomBytes(32).toString("base64")}\n`);
      expect(res.status, res.stderr).toBe(0);
      const started = fx.calls().flatMap((call) => / start (\S+)$/.exec(call)?.[1] ?? []);
      expect(started).toEqual(["app-proxy", "db"]);
      expect(fx.calls().some((call) => call.startsWith("systemctl start"))).toBe(false);
    }
  });

  it("serializes two concurrent unlocks on the lock: the second waits and then records already", async () => {
    const key = randomBytes(32).toString("base64");
    const fx = createFixture();
    // Atomic mkdir-based lock stub + file barrier (no time-based head start, Finding 22).
    fx.stub(
      "flock",
      `if mkdir "$S/flock.held" 2>/dev/null; then
  exit 0
fi
touch "$S/p2-waiting-flock"
i=0
while ! grep -q ' unlocked$' "$R/srv/apps/${APP}/.crypt/unlock.log" 2>/dev/null && [ "$i" -lt 400 ]; do
  i=$((i + 1))
  sleep 0.05
done
exit 0`,
      { log: false },
    );
    fx.write("/state/cryptsetup-barrier", "1");

    const p1 = fx.spawnUnlock([APP, "check"], `${key}\n`);
    const deadline = Date.now() + 15_000;
    while (!fx.exists("/state/p1-in-cryptsetup") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(fx.exists("/state/p1-in-cryptsetup")).toBe(true);
    const p2 = fx.spawnUnlock([APP, "deploy"], `${key}\n`);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status, r1.stderr).toBe(0);
    expect(r2.status, r2.stderr).toBe(0);

    const logLines = (fx.read(`/srv/apps/${APP}/.crypt/unlock.log`) ?? "")
      .split("\n")
      .filter(Boolean);
    expect(logLines).toHaveLength(2);
    expect(logLines[0]).toMatch(/ check unlocked$/);
    expect(logLines[1]).toMatch(/ deploy already$/);
  });

  it("refuses symlink .crypt or unlock.log before root writes there (Finding 13)", () => {
    const key = randomBytes(32).toString("base64");
    const fx = createFixture({ alreadyUnlocked: true });
    const victim = join(fx.dir, "victim.txt");
    writeFileSync(victim, "untouched");
    const resLink = spawnSync(
      "sh",
      [
        "-c",
        `mkdir -p '${fx.root}/srv/apps/${APP}/.crypt' && ln -s '${fx.root}/victim.txt' '${fx.root}/srv/apps/${APP}/.crypt/unlock.log'`,
      ],
      { env: { ...process.env, MSYS: "winsymlinks:lnk" } },
    );
    if (resLink.status === 0) {
      const res = fx.runUnlock([APP, "check"], `${key}\n`);
      expect(res.status).not.toBe(0);
      expect(readFileSync(victim, "utf8")).toBe("untouched");
    }
  });

  it("refuses bad app name, unknown source, missing config and non-root/wrong-mode config before any tool runs", () => {
    const key = randomBytes(32).toString("base64");

    // Bad app name.
    {
      const fx = createFixture();
      const res = fx.runUnlock(["../evil", "check"], `${key}\n`);
      expect(res.status).not.toBe(0);
      expect(fx.calls()).toEqual([]);
    }
    // Unknown source.
    {
      const fx = createFixture();
      const res = fx.runUnlock([APP, "cron"], `${key}\n`);
      expect(res.status).not.toBe(0);
      expect(fx.calls()).toEqual([]);
    }
    // Extra argument.
    {
      const fx = createFixture();
      const res = fx.runUnlock([APP, "check", "extra"], `${key}\n`);
      expect(res.status).not.toBe(0);
      expect(fx.calls()).toEqual([]);
    }
    // Missing config.
    {
      const fx = createFixture();
      rmSync(join(fx.dir, `etc/opscrew/crypt/${APP}.conf`));
      const res = fx.runUnlock([APP, "check"], `${key}\n`);
      expect(res.status).not.toBe(0);
      expect(fx.calls()).toEqual([]);
    }
    // Non-root or wrong-mode config (e.g. uid 1000 or mode 644).
    for (const badMeta of ["1000 600", "0 644"]) {
      const fx = createFixture({ statMeta: badMeta });
      const res = fx.runUnlock([APP, "check"], `${key}\n`);
      expect(res.status).not.toBe(0);
      expect(fx.calls()).toEqual([]);
    }
  });
});

describe.skipIf(!SH_OK)("opscrew-crypt-header in a real POSIX shell (T8103)", () => {
  it("validates app and config, backs up header only under /run/opscrew, prints it and removes temp dir", () => {
    const fx = createFixture();
    const res = fx.runHeader([APP]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toBe("FAKE-LUKS2-HEADER-BACKUP");
    // Temporary directory under /run/opscrew was cleaned up.
    expect(
      readdirSync(join(fx.dir, "run/opscrew")).filter((name) => name.startsWith("crypt-header.")),
    ).toEqual([]);
  });

  it("refuses bad app name or non-root config before calling cryptsetup", () => {
    const fx = createFixture({ statMeta: "1000 600" });
    expect(fx.runHeader([APP]).status).not.toBe(0);
    expect(fx.calls()).toEqual([]);

    const fx2 = createFixture();
    expect(fx2.runHeader(["../bad"]).status).not.toBe(0);
    expect(fx2.calls()).toEqual([]);
  });
});
