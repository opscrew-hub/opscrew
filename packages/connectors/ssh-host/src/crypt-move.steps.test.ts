/**
 * Every point where a move of an app's data into its encrypted volume, of its snapshots alone, or
 * out of the volume can stop (#536): the real scripts run against a stand-in server that stops them
 * at step N, for all N, by killing the script (a dead connection, a restarted server), by killing
 * it half way through a copy or a removal, or by failing that one command. From each of those
 * points, whatever the user runs next finishes, and what the app had and wrote is all there.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { cryptMarkerText } from "./crypt-files";
import {
  type CryptMoveInventory,
  parseCryptMoveInventory,
  planCryptMoveIn,
  planCryptMoveOut,
  renderCryptMoveInScript,
  renderCryptMoveInventoryScript,
  renderCryptMoveOutScript,
} from "./crypt-move";

const LINUX = process.platform === "linux";
if (!LINUX) console.warn("[connector-ssh-host] skipping crypt-move.steps.test.ts: needs Linux");

const PLAIN = `services:
  db:
    volumes:
      - /srv/data/shop/db:/data
      - uploads:/uploads
`;
const CRYPT = `services:
  db:
    volumes:
      - /srv/crypt/shop/data/db:/data
      - /srv/crypt/shop/volumes/uploads:/uploads
`;
const MOUNT = "srv/crypt/shop";
const DISK = {
  db: "srv/data/shop/db",
  uploads: "var/lib/docker/volumes/shop_uploads/_data",
} as const;
const VOLUME = { db: `${MOUNT}/data/db`, uploads: `${MOUNT}/volumes/uploads` } as const;
const SNAPSHOTS = "srv/apps/shop/.snapshots";
const LUKS = "srv/opscrew-crypt/shop.luks";
const ROOTED =
  /\/(?:srv\/(?:apps|data|crypt|opscrew-crypt)|etc\/(?:opscrew|systemd\/system|sudoers\.d|tmpfiles\.d)|run\/opscrew|var\/lib\/docker)/g;

type Direction = "in" | "out";
type Mode = "cut" | "half" | "fail";

/** One server in a folder: its disk, its volume (hidden while locked) and its containers. */
class Server {
  readonly #base = mkdtempSync(join(tmpdir(), "opscrew-crypt-steps-"));
  readonly root = join(this.#base, "s");
  readonly #saved = join(this.#base, "saved");

  constructor() {
    mkdirSync(this.root);
    for (const dir of ["bin", "state", "run/opscrew", "srv/apps/shop", MOUNT]) this.#mkdir(dir);
    this.write("state/steps", "0");
    this.write(LUKS, "LUKS");
    this.write("etc/opscrew/crypt/shop.conf", "schemaVersion=1\n");
    this.write("srv/apps/shop/.crypt/unlock.log", "");
    this.write("state/mounted", "1");
    this.#stubs();
    this.#setUpVolume();
  }

  dispose(): void {
    rmSync(this.#base, { recursive: true, force: true });
  }
  #at(rel: string): string {
    return join(this.root, rel);
  }
  #mkdir(rel: string): void {
    mkdirSync(this.#at(rel), { recursive: true });
  }
  write(rel: string, text: string): void {
    mkdirSync(dirname(this.#at(rel)), { recursive: true });
    writeFileSync(this.#at(rel), text);
  }
  read(rel: string): string | undefined {
    return existsSync(this.#at(rel)) ? readFileSync(this.#at(rel), "utf8") : undefined;
  }
  has(rel: string): boolean {
    return existsSync(this.#at(rel));
  }
  isLink(rel: string): boolean {
    return lstatSync(this.#at(rel), { throwIfNoEntry: false })?.isSymbolicLink() === true;
  }
  /** `<side> <running|stopped>`, or nothing. */
  get containers(): string {
    return this.read("state/containers") ?? "";
  }
  get mounted(): boolean {
    return this.has("state/mounted");
  }

  fill(side: { db: string; uploads: string }): void {
    for (const name of ["rows.dat", "wal.dat"]) this.write(`${side.db}/${name}`, `db ${name}`);
    for (const name of ["a.bin", "b.bin"]) this.write(`${side.uploads}/${name}`, `up ${name}`);
  }
  snapshotsIn(dir: string): void {
    this.write(`${dir}/20261213T000000Z/about.json`, "{}");
    this.write(`${dir}/20261213T000000Z/db.gz`, "dump");
  }
  linkSnapshots(): void {
    symlinkSync(this.#at(`${MOUNT}/snapshots`), this.#at(SNAPSHOTS));
  }

  /** What `data-crypt` leaves on every run: an open volume with its folders, and the link. */
  #setUpVolume(): void {
    this.write(`${MOUNT}/.opscrew-crypt`, `${cryptMarkerText("shop")}\n`);
    for (const dir of ["data", "volumes", "snapshots", "drill"]) this.#mkdir(`${MOUNT}/${dir}`);
  }
  #dataCrypt(): void {
    if (!this.has(LUKS)) {
      this.write(LUKS, "LUKS");
      this.write("etc/opscrew/crypt/shop.conf", "schemaVersion=1\n");
      this.write("srv/apps/shop/.crypt/unlock.log", "");
      rmSync(this.#at("state/volume"), { recursive: true, force: true });
      this.#mkdir("state/volume");
    }
    this.open();
    this.#setUpVolume();
    if (!this.isLink(SNAPSHOTS) && files(this.#at(SNAPSHOTS)).length === 0) {
      rmSync(this.#at(SNAPSHOTS), { recursive: true, force: true });
      this.linkSnapshots();
    }
  }
  /**
   * A restart: the volume is locked and the containers on it wait for their unit. Docker starts
   * those on the disk again itself, unless they were stopped (`restart: unless-stopped`).
   */
  restart(): void {
    if (this.mounted) {
      rmSync(this.#at("state/volume"), { recursive: true, force: true });
      renameSync(this.#at(MOUNT), this.#at("state/volume"));
      this.#mkdir(MOUNT);
      rmSync(this.#at("state/mounted"));
    }
    rmSync(this.#at("state/unit"), { force: true });
    if (this.containers.startsWith("crypt")) {
      this.write("state/containers", this.containers.replace("running", "stopped"));
    }
  }
  open(): void {
    if (this.mounted || !this.has("state/volume") || !this.has(LUKS)) return;
    rmSync(this.#at(MOUNT), { recursive: true, force: true });
    renameSync(this.#at("state/volume"), this.#at(MOUNT));
    this.write("state/mounted", "1");
  }
  /** The scheduled unlock: it opens the volume and starts the containers that are there. */
  unlock(): void {
    this.open();
    if (!this.mounted || this.containers === "") return;
    this.write("state/unit", "1");
    this.write("state/containers", this.containers.replace("stopped", "running"));
  }
  /** The running app writes to the side its containers mount. */
  appWrites(): boolean {
    if (!this.containers.endsWith("running")) return false;
    const side = this.containers.startsWith("crypt") ? VOLUME : DISK;
    this.write(`${side.db}/written.dat`, "written since");
    return true;
  }

  async save(): Promise<void> {
    rmSync(this.#saved, { recursive: true, force: true });
    await exec("cp", ["-a", this.root, this.#saved]);
  }
  async restore(): Promise<void> {
    rmSync(this.root, { recursive: true, force: true });
    await exec("cp", ["-a", this.#saved, this.root]);
  }

  /** Stops the next script at its step `at`. */
  stopAt(at: number, mode: Mode): void {
    this.write("state/steps", "0");
    this.write("state/stop", `${at} ${mode}`);
  }
  runOn(): void {
    rmSync(this.#at("state/stop"), { force: true });
    this.write("state/steps", "0");
  }

  #stubs(): void {
    const stub = (name: string, body: string) => {
      this.write(`bin/${name}`, `#!/bin/sh\nPATH=/usr/bin:/bin\nR='${this.root}'\n${body}\n`);
      spawnChmod(this.#at(`bin/${name}`));
    };
    // Counts the step, then stops there: `kill` ends the script itself, not this command's shell.
    const counted = (name: string, half: string) => `
n=$(($(cat "$R/state/steps") + 1)); echo "$n" > "$R/state/steps"
printf '%s\\n' "$n ${name} $*" >> "$R/state/log"
if [ -f "$R/state/stop" ]; then
  read -r at mode < "$R/state/stop"
  if [ "$n" = "$at" ]; then
    case "$mode" in
      half) ${half}
        kill -9 "$(cat "$R/state/pid")"; exit 137 ;;
      cut) kill -9 "$(cat "$R/state/pid")"; exit 137 ;;
      fail) echo "I/O error" >&2; exit 1 ;;
    esac
  fi
fi`;
    const removeOne = (folders: string) =>
      `echo 1 > "$R/state/halved"; for a in ${folders}; do [ -d "$a" ] && [ ! -L "$a" ] || continue; find "$a" -type f | sort | head -n 1 | while read -r f; do rm -f "$f"; done; break; done`;
    stub(
      "cp",
      `${counted("cp", 'case "$2" in */.) echo 1 > "$R/state/halved"; find "$2" -type f | sort | head -n 1 | while read -r f; do cp "$f" "$3/"; done ;; esac')}
exec cp "$@"`,
    );
    stub(
      "rm",
      `case "$*" in "-f "*.crypt-move.*) exec rm "$@" ;; esac
${counted("rm", `case "$1" in -rf) ${removeOne('"$@"')} ;; esac`)}
exec rm "$@"`,
    );
    stub(
      "find",
      `case "$*" in *"-exec rm"*) ;; *) exec find "$@" ;; esac
${counted("find", removeOne('"$1"'))}
exec find "$@"`,
    );
    for (const name of ["mv", "ln"]) stub(name, `${counted(name, "")}\nexec ${name} "$@"`);
    stub("sync", "exit 0");
    stub("fstrim", "exit 0");
    stub("chattr", "exit 0");
    stub("mountpoint", '[ -f "$R/state/mounted" ]');
    // The locks: each names the file it is taken on, and whoever touches the app looks for both.
    stub("flock", 'for a do :; done; readlink "/proc/$$/fd/$a" >> "$R/state/locks"');
    stub(
      "docker",
      `C="$R/state/containers"
now() { cat "$C" 2>/dev/null; }
side() { case "$(cat "$R/srv/apps/shop/compose.yaml" 2>/dev/null)" in */srv/crypt/shop/*) echo crypt ;; *) echo plain ;; esac; }
held() {
  for l in start crypt; do
    ls -l "/proc/$$/fd" | grep -q "$l.*lock" || echo "docker $*: no $l lock" >> "$R/state/unlocked"
  done
}
V="$R/var/lib/docker/volumes"
case "$1 $2" in
  "ps "*) case "$2 $(now)" in "-aq "?*|"-q "*running) echo c1 ;; esac; exit 0 ;;
  "volume ls") [ ! -d "$V/shop_uploads" ] || echo shop_uploads; exit 0 ;;
  "volume inspect") for a do :; done; [ -d "$V/$a" ] || exit 1; printf 'uploads\\t%s\\n' "$V/$a/_data"; exit 0 ;;
esac
${counted("docker", "")}
case "$1 $2" in
  "volume rm")
    # As Docker does: not while a container, running or not, mounts it.
    case "$3 $(now)" in "shop_uploads plain"*) exit 1 ;; esac
    rm -rf "$V/$3"; exit 0 ;;
  "rm "*) held "$@"; rm -f "$C"; exit 0 ;;
  "stop "*) held "$@"; now | sed s/running/stopped/ > "$C.n"; mv "$C.n" "$C"; exit 0 ;;
esac
[ "$1" = compose ] || exit 9
held "$@"
case "$*" in
  *" up "*)
    s=$(side)
    [ "$s" = plain ] || [ -f "$R/state/mounted" ] || exit 1
    case "$*" in *--no-start*) echo "$s stopped" > "$C"; exit 0 ;; esac
    echo "$s running" > "$C"
    [ "$(cat "$R/state/unhealthy" 2>/dev/null)" != "$s" ] || exit 1 ;;
  *" stop"*) [ ! -f "$C" ] || { now | sed s/running/stopped/ > "$C.n"; mv "$C.n" "$C"; } ;;
  *" start"*) [ ! -f "$C" ] || { now | sed s/stopped/running/ > "$C.n"; mv "$C.n" "$C"; } ;;
  *" rm "*) rm -f "$C" ;;
esac
exit 0`,
    );
    stub(
      "systemctl",
      `[ "$1" != daemon-reload ] || exit 0
if [ "$1" = is-active ]; then [ -f "$R/state/unit" ]; exit; fi
${counted("systemctl", "")}
C="$R/state/containers"
case "$1" in
  stop) [ ! -f "$R/state/unit" ] || { rm -f "$R/state/unit"; [ ! -f "$C" ] || sed -i s/running/stopped/ "$C"; } ;;
  start) : > "$R/state/unit"; [ ! -f "$C" ] || sed -i s/stopped/running/ "$C" ;;
esac
exit 0`,
    );
    stub(
      "umount",
      `${counted("umount", "")}
[ -f "$R/state/mounted" ] || exit 1
rm -rf "$R/state/volume"; mv "$1" "$R/state/volume"; mkdir "$1"; rm -f "$R/state/mounted"`,
    );
    stub(
      "cryptsetup",
      `[ "$1" != status ] || { [ -f "$R/state/mounted" ] || [ -f "$R/state/mapped" ]; exit; }
${counted("cryptsetup", "")}
[ ! -f "$R/state/mounted" ]`,
    );
    stub(
      "losetup",
      `[ "$1" != -j ] || { [ ! -f "$2" ] || echo "/dev/loop5: ($2)"; exit 0; }
${counted("losetup", "")}
exit 0`,
    );
  }

  async #script(script: string, input: string): Promise<Ran> {
    this.write(
      "state/script.sh",
      `echo $$ > '${this.root}/state/pid'\n${script
        .replace(/^PATH=.*$/m, `PATH=${this.root}/bin:/usr/bin:/bin`)
        .replace(ROOTED, `${this.root}$&`)}`,
    );
    return exec("sh", [this.#at("state/script.sh")], input);
  }
  async inventory(direction: Direction): Promise<CryptMoveInventory> {
    const ran = await this.#script(renderCryptMoveInventoryScript("shop", direction), "");
    expect(ran.code, ran.stderr).toBe(0);
    return parseCryptMoveInventory(ran.stdout.replaceAll(this.root, ""));
  }

  /**
   * What `opscrew provision` does with encryption on (`in`) or off (`out`): it reads both sides,
   * stops when nobody can say which one counts, and otherwise runs the approved move.
   */
  async provision(direction: Direction): Promise<Ran> {
    if (direction === "in") this.#dataCrypt();
    else if (!this.#present()) return { code: 0, stdout: "", stderr: "nothing to do" };
    let [plain, inside] = [await this.inventory("in"), await this.inventory("out")];
    if (
      direction === "out" &&
      !this.mounted &&
      (inside.items.length === 0 || this.#needsVolume())
    ) {
      this.unlock(); // `opscrew unlock`, as the message says.
      [plain, inside] = [await this.inventory("in"), await this.inventory("out")];
    }
    const data = ({ items, filled }: CryptMoveInventory) =>
      items.filter(({ sourcePath }) => filled.includes(sourcePath));
    if (data(plain).length > 0 && data(inside).length > 0) {
      return { code: 1, stdout: "", stderr: "the data is in two places" };
    }
    const from = direction === "in" ? plain : inside;
    if (direction === "in" && !unfinished(plain)) return { code: 0, stdout: "", stderr: "done" };
    const input = {
      app: "shop",
      backing: "file" as const,
      items: from.items,
      snapshotsBytes: from.snapshotsBytes,
      composeYaml: direction === "in" ? CRYPT : PLAIN,
    };
    const script =
      direction === "in"
        ? renderCryptMoveInScript(planCryptMoveIn(input).plan)
        : renderCryptMoveOutScript(planCryptMoveOut(input).plan);
    return this.#script(script, `${Buffer.from(input.composeYaml).toString("base64")}\n`);
  }
  #present(): boolean {
    return (
      this.has("srv/apps/shop/.crypt") ||
      this.has("srv/apps/shop/.crypt-move") ||
      this.has("etc/opscrew/crypt/shop.conf")
    );
  }
  #needsVolume(): boolean {
    return this.isLink(SNAPSHOTS);
  }

  /** What is wrong with the server once a move `direction` is done; nothing when all is well. */
  problems(direction: Direction, written: boolean): string[] {
    const found: string[] = [];
    const [live, old] = direction === "in" ? [VOLUME, DISK] : [DISK, VOLUME];
    const wants: [string, string][] = [
      [`${live.db}/rows.dat`, "db rows.dat"],
      [`${live.db}/wal.dat`, "db wal.dat"],
      [`${live.uploads}/a.bin`, "up a.bin"],
      [`${live.uploads}/b.bin`, "up b.bin"],
      [`${SNAPSHOTS}/20261213T000000Z/about.json`, "{}"],
      [`${SNAPSHOTS}/20261213T000000Z/db.gz`, "dump"],
      ...(written ? [[`${live.db}/written.dat`, "written since"] as [string, string]] : []),
    ];
    for (const [path, text] of wants) if (this.read(path) !== text) found.push(`lost ${path}`);
    if (this.isLink(SNAPSHOTS) !== (direction === "in")) found.push("snapshots on the wrong side");
    for (const folder of Object.values(old)) {
      if (files(this.#at(folder)).length > 0) found.push(`${folder} still holds data`);
    }
    if (direction === "out" && (this.has(LUKS) || this.#present())) found.push("volume left");
    const side = direction === "in" ? "crypt" : "plain";
    if (this.containers.trim() !== `${side} running`) found.push(`app: ${this.containers || "no"}`);
    for (const left of readdirSync(this.#at("srv/apps/shop"))) {
      if (/crypt-|\.bak$/.test(left)) found.push(`left ${left}`);
    }
    return found;
  }
}

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

function exec(command: string, args: string[], input = ""): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "pipe" });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdin.on("error", () => {});
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 137, stdout, stderr }));
    child.stdin.end(input);
  });
}
function spawnChmod(path: string): void {
  const text = readFileSync(path);
  rmSync(path);
  writeFileSync(path, text, { mode: 0o755 });
}
/** Every file below `dir`; none when it isn't there. */
function files(dir: string): string[] {
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
}
/** Something on the server's disk that a move in still has to bring in or clear away. */
function unfinished(plain: CryptMoveInventory): boolean {
  return plain.filled.length > 0 || (plain.stale ?? []).length > 0 || plain.marker !== undefined;
}

const START = {
  "the move in": {
    direction: "in",
    prepare(s: Server) {
      s.fill(DISK);
      s.write("srv/data/shop/cache/.keep", "");
      rmSync(join(s.root, "srv/data/shop/cache/.keep"));
      s.snapshotsIn(SNAPSHOTS);
      s.write("srv/apps/shop/compose.yaml", PLAIN);
      s.write("state/containers", "plain running");
    },
  },
  "the move of snapshots alone": {
    direction: "in",
    prepare(s: Server) {
      s.fill(VOLUME);
      // A folder an earlier version left behind, with nothing in it.
      s.write(`${DISK.db}/.keep`, "");
      rmSync(join(s.root, `${DISK.db}/.keep`));
      s.snapshotsIn(SNAPSHOTS);
      s.write("srv/apps/shop/compose.yaml", CRYPT);
      s.write("state/containers", "crypt running");
    },
  },
  "the move out": {
    direction: "out",
    prepare(s: Server) {
      s.fill(VOLUME);
      s.snapshotsIn(`${MOUNT}/snapshots`);
      s.linkSnapshots();
      s.write("srv/apps/shop/compose.yaml", CRYPT);
      s.write("state/containers", "crypt running");
      s.write("state/unit", "1");
    },
  },
} as const;
type Move = keyof typeof START;

const NEXT = {
  "the same command": { restart: false, other: false },
  "the same command after a restart": { restart: true, other: false },
  "the other direction": { restart: false, other: true },
  "the other direction after a restart": { restart: true, other: true },
} as const;

/** Stops `move` at step `at`, then tries each way on. Undefined once the move has no such step. */
async function stopped(move: Move, at: number, mode: Mode): Promise<string[] | undefined> {
  const server = new Server();
  const { direction, prepare } = START[move];
  try {
    prepare(server);
    server.stopAt(at, mode);
    const first = await server.provision(direction);
    const log = (server.read("state/log") ?? "").trim().split("\n");
    if (log.length < at) return undefined;
    if (mode === "half" && !server.has("state/halved")) return [];
    const step = `step ${log[at - 1]?.replaceAll(server.root, "")}`;
    server.runOn();
    const found: string[] = [];
    if (first.code === 0) {
      // A failure that only cost some tidying up: the move is done all the same.
      found.push(...server.problems(direction, false).map((problem) => `${step}: ${problem}`));
    }
    await server.save();
    for (const [name, { restart, other }] of Object.entries(NEXT)) {
      await server.restore();
      if (restart) {
        server.restart();
        server.unlock();
      }
      const written = server.appWrites();
      const next = other ? (direction === "in" ? "out" : "in") : direction;
      const ran = await server.provision(next);
      const problems = [
        ...(ran.code === 0 ? [] : [`stopped: ${ran.stderr.trim().split("\n").at(-1)}`]),
        ...server.problems(next, written),
      ];
      found.push(...problems.map((p) => `${step}, then ${name}: ${p.replaceAll(server.root, "")}`));
    }
    return found;
  } finally {
    server.dispose();
  }
}

/** {@link stopped} for every step there is, a few servers at a time. */
async function everyStep(move: Move, mode: Mode): Promise<{ steps: number; problems: string[] }> {
  const problems: string[][] = [];
  let next = 1;
  let last = Number.POSITIVE_INFINITY;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < last) {
        const at = next++;
        const found = await stopped(move, at, mode);
        if (found === undefined) last = Math.min(last, at);
        else problems[at] = found;
      }
    }),
  );
  return { steps: last - 1, problems: problems.flat() };
}

describe.skipIf(!LINUX)("a move that stops at any step (#536)", () => {
  for (const move of Object.keys(START) as Move[]) {
    it(`${move} finishes, with both locks held throughout`, async () => {
      const server = new Server();
      try {
        const { direction, prepare } = START[move];
        prepare(server);
        const ran = await server.provision(direction);
        expect(ran.code, ran.stderr).toBe(0);
        expect(server.problems(direction, false)).toEqual([]);
        const locks = server.read("state/locks") ?? "";
        expect(locks).toContain("/srv/apps/shop/.start.lock");
        expect(locks).toContain("/run/opscrew/crypt-shop.lock");
        expect(server.read("state/unlocked")).toBeUndefined();
      } finally {
        server.dispose();
      }
    });

    for (const [mode, how] of [
      ["cut", "is cut off before"],
      ["half", "is cut off half way through"],
      ["fail", "fails at"],
    ] as const) {
      it(`${move} loses nothing and has a way on when it ${how} any step`, {
        timeout: 600_000,
      }, async () => {
        const { steps, problems } = await everyStep(move, mode);
        expect(steps).toBeGreaterThan(5);
        expect(problems).toEqual([]);
      });
    }
  }

  it("leaves the app stopped when it can't start on the volume its copy was set aside in", async () => {
    // The commands OpsCrew prints for data in two places moved the volume's copy aside, then the
    // app can't start on the new copy. Its Compose file is the volume's, now and before.
    const server = new Server();
    try {
      server.fill(DISK);
      server.linkSnapshots();
      server.snapshotsIn(`${MOUNT}/snapshots`);
      server.write("srv/apps/shop/compose.yaml", CRYPT);
      server.write("state/containers", "crypt stopped");
      server.write("state/unhealthy", "crypt");
      const ran = await server.provision("in");
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toContain("stays stopped");
      expect(server.containers).not.toContain("running");
      expect(server.read(`${DISK.db}/rows.dat`)).toBe("db rows.dat");

      rmSync(join(server.root, "state/unhealthy"));
      const again = await server.provision("in");
      expect(again.code, again.stderr).toBe(0);
      expect(server.problems("in", false)).toEqual([]);
    } finally {
      server.dispose();
    }
  });

  it("goes back to the disk when the app can't start on the volume, and the other way round", async () => {
    for (const move of ["the move in", "the move out"] as const) {
      const server = new Server();
      try {
        const { direction, prepare } = START[move];
        prepare(server);
        const [from, to] = direction === "in" ? ["plain", "crypt"] : ["crypt", "plain"];
        server.write("state/unhealthy", to);
        expect((await server.provision(direction)).code).not.toBe(0);
        expect(server.containers.trim(), move).toBe(`${from} running`);
        const side = direction === "in" ? VOLUME : DISK;
        expect(files(join(server.root, side.db)), move).toEqual([]);

        const written = server.appWrites();
        rmSync(join(server.root, "state/unhealthy"));
        const again = await server.provision(direction);
        expect(again.code, again.stderr).toBe(0);
        expect(server.problems(direction, written), move).toEqual([]);
      } finally {
        server.dispose();
      }
    }
  });
});
