/**
 * Every point where a move of an app's data into its encrypted volume, of its snapshots alone, or
 * out of the volume can stop (#536): the real scripts run against a stand-in server that stops them
 * at step N, for all N, by killing the script (a restarted server), by killing
 * it half way through a copy or a removal, or by failing that one command. From each of those
 * points, whatever the user runs next finishes, and what the app had and wrote is all there. At none
 * of them would a deploy of the version before the encryption start the app without its data.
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
  cryptMoveInput,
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
/** The two versions' `snapshot.sh`, by what `resume` does with the hold of the encryption. */
const PLAIN_SCRIPT = "rm -f .snapshots/.held\n";
const ENCRYPTED_SCRIPT = "echo 'merge the pull request first' >&2; exit 1\n";
const MOUNT = "srv/crypt/shop";
const DISK = {
  db: "srv/data/shop/db",
  uploads: "var/lib/docker/volumes/shop_uploads/_data",
} as const;
const VOLUME = { db: `${MOUNT}/data/db`, uploads: `${MOUNT}/volumes/uploads` } as const;
const SNAPSHOTS = "srv/apps/shop/.snapshots";
const LUKS = "srv/opscrew-crypt/shop.luks";
const SCRIPT = "srv/apps/shop/snapshot.sh";
const RECORD = "srv/apps/shop/.crypt-move";
/** The hold that the older version's deploy finds. */
const HOLD = `${SNAPSHOTS}/.held`;
const PROXY_STATE = "var/lib/docker/volumes/shop_kamal-proxy-config/_data/kamal-proxy.state";
const ROOTED =
  /\/(?:srv\/(?:apps|data|crypt|opscrew-crypt)|etc\/(?:opscrew|systemd\/system|sudoers\.d|tmpfiles\.d)|run\/opscrew|var\/lib\/docker)/g;

type Direction = "in" | "out";
/** `signal`: the end of the connection reaches the script, which goes on. */
type Mode = "cut" | "half" | "fail" | "signal";

/** One server in a folder: its disk, its volume (hidden while locked) and its containers. */
class Server {
  readonly #base = mkdtempSync(join(tmpdir(), "opscrew-crypt-steps-"));
  readonly root = join(this.#base, "s");
  readonly #saved = join(this.#base, "saved");
  /** The Compose file of the plan with encryption. */
  readonly composeOf = { crypt: CRYPT };
  /** Root's, on the server. */
  umask = "022";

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

  /** The app's own proxy sends its requests to the container of this name. */
  rolledTo(name: string): void {
    this.write("state/name", `${name}\n`);
    this.write(PROXY_STATE, `{"shop":{"active_targets":["${name}:3000"],"active_readers":[]}}`);
  }
  /** What a deploy of the version without encryption would do now, unless it is held. */
  get oldDeploy(): string | undefined {
    const whole =
      this.read(`${DISK.db}/rows.dat`) !== undefined &&
      this.read(`${DISK.db}/wal.dat`) !== undefined &&
      this.read(`${DISK.uploads}/a.bin`) !== undefined &&
      this.read(`${DISK.uploads}/b.bin`) !== undefined;
    if (whole) return undefined;
    if (this.read(HOLD)?.startsWith("encryption ") !== true) {
      return "a deploy of the version before starts the app without its data";
    }
    // That deploy says to run `snapshot.sh resume`.
    if (this.read(SCRIPT) === ENCRYPTED_SCRIPT) return undefined;
    return "the command that the version before prints ends the hold";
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
      this.#mkdir("state/under/shop");
      renameSync(this.#at("state/under/shop"), this.#at(MOUNT));
      rmSync(this.#at("state/mounted"));
    }
    rmSync(this.#at("state/unit"), { force: true });
    if (this.containers.startsWith("crypt")) {
      this.write("state/containers", this.containers.replace("running", "stopped"));
    }
  }
  open(): void {
    if (this.mounted || !this.has("state/volume") || !this.has(LUKS)) return;
    this.#mkdir("state/under");
    this.#mkdir(MOUNT);
    rmSync(this.#at("state/under/shop"), { recursive: true, force: true });
    renameSync(this.#at(MOUNT), this.#at("state/under/shop"));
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
    // Counts the step, then stops there: `kill -9` ends the script with all it runs (its process
    // group), as a restarted server does. A lost connection's PIPE reaches the shell that writes.
    const counted = (name: string, half: string) => `
n=$(($(cat "$R/state/steps") + 1)); echo "$n" > "$R/state/steps"
printf '%s\\n' "$n ${name} $*" >> "$R/state/log"
if [ -f "$R/state/stop" ]; then
  read -r at mode < "$R/state/stop"
  if [ "$n" = "$at" ]; then
    case "$mode" in
      half) ${half}
        kill -9 "-$(cat "$R/state/pid")"; exit 137 ;;
      cut) kill -9 "-$(cat "$R/state/pid")"; exit 137 ;;
      fail) echo "I/O error" >&2; exit 1 ;;
      signal) kill -HUP "$(cat "$R/state/pid")"; kill -PIPE "$PPID" ;;
    esac
  fi
fi`;
    const removeOne = (folders: string) =>
      `echo 1 > "$R/state/halved"; for a in ${folders}; do [ -d "$a" ] && [ ! -L "$a" ] || continue; find "$a" -type f | sort | head -n 1 | while read -r f; do rm -f "$f"; done; break; done`;
    stub(
      "cp",
      `${counted("cp", 'case "$2" in */.) echo 1 > "$R/state/halved"; find "$2" -type f | sort | head -n 1 | while read -r f; do cp "$f" "$3/"; done ;; esac')}
# A copy that isn't whole, though cp says it is: a file cut short, or an empty one left out.
if [ -f "$R/state/spoil" ] && case "$2" in */db/.) ;; *) false ;; esac; then
  how=$(cat "$R/state/spoil"); rm "$R/state/spoil"
  cp "$@" || exit 1
  case "$how" in
    short) f=$(find "$3" -type f -size +0 | sort | head -n 1); : > "$f" ;;
    lost) rm "$(find "$3" -type f -size 0 | head -n 1)" ;;
  esac
  exit 0
fi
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
      `case "$1" in */crypt/*) [ ! -f "$R/state/unreadable" ] || { echo "Input/output error" >&2; exit 1; } ;; esac
case "$*" in *"-exec rm"*) ;; *) exec find "$@" ;; esac
${counted("find", removeOne('"$1"'))}
exec find "$@"`,
    );
    stub("ln", `${counted("ln", "")}\nexec ln "$@"`);
    stub("mv", `echo "mv $*" >> "$R/state/order"\n${counted("mv", "")}\nexec mv "$@"`);
    stub("sync", 'echo sync >> "$R/state/order"');
    stub(
      "mount",
      `[ "$1" = --bind ] || exit 9
${counted("mount", "")}
mkdir -p "$R/state/under/shop"; rmdir "$3" && ln -s "$R/state/under" "$3"`,
    );
    stub("fstrim", "exit 0");
    stub("sleep", "exit 0");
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
case "$*" in
  "ps "*"service=canary"*)
    [ ! -f "$R/state/docker-silent" ] || exit 1
    [ ! -f "$R/state/canary" ] || echo canary1
    exit 0 ;;
  "ps "*"service=app-proxy"*) exit 0 ;;
  "ps "*.State*)
    echo look >> "$R/state/looks"
    [ "$(now)" = "$(side) running" ] || exit 0
    if [ -s "$R/state/starting" ]; then
      sed -i 1d "$R/state/starting"
      echo "db running Up 1 second (health: starting)"
    elif grep -qw "$(side)" "$R/state/unhealthy" 2>/dev/null; then
      echo "db running Up 9 seconds (unhealthy)"
    else
      echo "db running Up 2 seconds (healthy)"
    fi
    cat "$R/state/others" 2>/dev/null
    exit 0 ;;
  "compose "*" config --services") printf 'db\\nsettings\\nworker\\n'; exit 0 ;;
  "ps "*.Names*) [ ! -f "$C" ] || cat "$R/state/name"; exit 0 ;;
  "inspect "*StartedAt*)
    [ ! -s "$R/state/crashes" ] || { wc -l < "$R/state/crashes"; sed -i 1d "$R/state/crashes"; }
    exit 0 ;;
  "inspect "*) cat "$R/state/mounts" 2>/dev/null; exit 0 ;;
  "volume inspect "*.Mountpoint*_kamal-proxy-config) [ -d "$V/shop_kamal-proxy-config" ] || exit 1; echo "$V/shop_kamal-proxy-config/_data"; exit 0 ;;
esac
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
    [ -f "$C" ] || echo shop-app-1 > "$R/state/name"
    [ "$s" = plain ] || [ -f "$R/state/mounted" ] || exit 1
    case "$*" in *--no-start*) echo "$s stopped" > "$C"; exit 0 ;; esac
    echo "$s running" > "$C"
    # An older deploy that had passed its checks before the move uploads its script now.
    [ ! -f "$R/state/late" ] || cp "$R/state/late" "$R/srv/apps/shop/snapshot.sh"
    # Compose before 5.1 does so for a service whose health check is turned off.
    case "$*" in *" --wait"*) echo "container shop-worker-1 has no healthcheck configured" >&2; exit 1 ;; esac ;;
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
      `case "$1" in *.below) [ -L "$1" ] || exit 1 ;; esac
${counted("umount", "")}
case "$1" in *.below) rm "$1"; mkdir "$1"; exit 0 ;; esac
[ -f "$R/state/mounted" ] || exit 1
rm -rf "$R/state/volume"; mv "$1" "$R/state/volume"; mkdir -p "$R/state/under/shop"
mv "$R/state/under/shop" "$1"; rm -f "$R/state/mounted"`,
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
      `echo $$ > '${this.root}/state/pid'\numask ${this.umask}\n${script
        .replace(/^PATH=.*$/m, `PATH=${this.root}/bin:/usr/bin:/bin`)
        .replace(ROOTED, `${this.root}$&`)}`,
    );
    return exec("sh", [this.#at("state/script.sh")], input);
  }
  look(direction: Direction): Promise<Ran> {
    return this.#script(renderCryptMoveInventoryScript("shop", direction), "");
  }
  async inventory(direction: Direction): Promise<CryptMoveInventory> {
    const ran = await this.look(direction);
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
    return this.move(direction, from);
  }
  /** The approved move of what `from` says, whatever is on the server by then. */
  move(direction: Direction, from: CryptMoveInventory): Promise<Ran> {
    const input = {
      app: "shop",
      backing: "file" as const,
      items: from.items,
      snapshotsBytes: from.snapshotsBytes,
      composeYaml: direction === "in" ? this.composeOf.crypt : PLAIN,
      snapshotScript: direction === "in" ? ENCRYPTED_SCRIPT : PLAIN_SCRIPT,
    };
    const script =
      direction === "in"
        ? renderCryptMoveInScript(planCryptMoveIn(input).plan)
        : renderCryptMoveOutScript(planCryptMoveOut(input).plan);
    return this.#script(script, cryptMoveInput(input));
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
    const name = this.read("state/name")?.trim();
    if (this.has(PROXY_STATE) && this.read(PROXY_STATE)?.includes(`"${name}:3000"`) !== true) {
      found.push(`the proxy looks for another container than ${name}`);
    }
    if (direction === "out" && this.has(HOLD)) found.push("still held");
    if (this.read(SCRIPT) !== (direction === "in" ? ENCRYPTED_SCRIPT : PLAIN_SCRIPT)) {
      found.push("another version's snapshot.sh");
    }
    if (direction === "in" && this.oldDeploy !== undefined) found.push(this.oldDeploy);
    if (this.has("run/opscrew/crypt-shop.below")) found.push("the volume's mount point is bound");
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
    // A process group of its own, which a cut-off ends as a whole.
    const child = spawn(command, args, { stdio: "pipe", detached: true });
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
      s.write(SCRIPT, PLAIN_SCRIPT);
      s.write("srv/apps/shop/compose.yaml", PLAIN);
      s.write("state/containers", "plain running");
      s.rolledTo("shop-app-2");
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
      s.write(HOLD, "encryption 2026-12-24T10:00:00Z\n");
      s.write("state/under/shop/snapshots/.held", "encryption locked\n");
      s.write(SCRIPT, ENCRYPTED_SCRIPT);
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
      s.write(SCRIPT, ENCRYPTED_SCRIPT);
      s.write("srv/apps/shop/compose.yaml", CRYPT);
      s.write("state/containers", "crypt running");
      s.write("state/unit", "1");
      s.rolledTo("shop-app-3");
      // The deploy that knows the encryption never came.
      s.write(`${MOUNT}/snapshots/.held`, "encryption 2026-12-24T10:00:00Z\n");
      s.write("state/under/shop/snapshots/.held", "encryption locked\n");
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
async function stopped(
  move: Move,
  at: number,
  mode: Mode,
  again?: number,
): Promise<string[] | undefined> {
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
    if (server.oldDeploy !== undefined) found.push(`${step}: ${server.oldDeploy}`);
    await server.save();
    for (const [name, { restart, other }] of Object.entries(NEXT)) {
      await server.restore();
      if (restart) {
        server.restart();
        if (server.oldDeploy !== undefined) found.push(`${step}, locked: ${server.oldDeploy}`);
        server.unlock();
      }
      const written = server.appWrites();
      const next = other ? (direction === "in" ? "out" : "in") : direction;
      if (again !== undefined) {
        // That run is cut off too.
        server.stopAt(again, "cut");
        await server.provision(next);
        server.runOn();
        if (server.oldDeploy !== undefined) found.push(`${step}, twice: ${server.oldDeploy}`);
      }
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
async function everyStep(
  move: Move,
  mode: Mode,
  again?: (at: number) => number,
): Promise<{ steps: number; problems: string[] }> {
  const problems: string[][] = [];
  let next = 1;
  let last = Number.POSITIVE_INFINITY;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < last) {
        const at = next++;
        const found = await stopped(move, at, mode, again?.(at));
        if (found === undefined) last = Math.min(last, at);
        else problems[at] = found;
      }
    }),
  );
  return { steps: last - 1, problems: problems.flat() };
}

describe.skipIf(!LINUX)("a move that stops at any step (#536)", () => {
  /** A server as `prepare` leaves it, for `run`. */
  async function on(prepare: (server: Server) => void, run: (server: Server) => Promise<void>) {
    const server = new Server();
    try {
      prepare(server);
      await run(server);
    } finally {
      server.dispose();
    }
  }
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

  for (const move of ["the move in", "the move out"] as const) {
    it(`${move} loses nothing when the run that goes on is cut off too`, {
      timeout: 600_000,
    }, async () => {
      // Each first stop with another second one, spread over all of the steps.
      const { problems } = await everyStep(move, "cut", (at) => 1 + ((at * 7) % 31));
      expect(problems).toEqual([]);
    });
  }

  it("goes on when the connection that started it ends", async () => {
    for (const move of ["the move in", "the move out"] as const) {
      const server = new Server();
      try {
        const { direction, prepare } = START[move];
        prepare(server);
        server.stopAt(5, "signal");
        const ran = await server.provision(direction);
        expect(ran.code, ran.stderr).toBe(0);
        expect(server.problems(direction, false), move).toEqual([]);
      } finally {
        server.dispose();
      }
    }
  });

  it("puts its record on the disk before it takes the old one's place, and after", async () => {
    const server = new Server();
    try {
      START["the move in"].prepare(server);
      expect((await server.provision("in")).code).toBe(0);
      const order = (server.read("state/order") ?? "").trim().split("\n");
      const records = order.flatMap((line, at) => (/\.crypt\/move /.test(line) ? [at] : []));
      expect(records.length).toBeGreaterThan(3);
      for (const at of records) {
        expect(order[at - 1]).toBe("sync");
        expect(order[at + 1]).toBe("sync");
      }
    } finally {
      server.dispose();
    }
  });

  it.each(["short", "lost"])("takes no copy that isn't whole (%s)", async (how) => {
    await on(START["the move in"].prepare, async (server) => {
      server.write(`${DISK.db}/empty.dat`, "");
      server.write("state/spoil", how);
      const ran = await server.provision("in");
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toContain("Failed to copy or verify");
      expect(server.has("state/spoil")).toBe(false);
      expect(server.containers.trim()).toBe("plain running");
      expect(server.read(`${DISK.db}/rows.dat`)).toBe("db rows.dat");
      expect(files(join(server.root, VOLUME.db))).toEqual([]);
    });
  });

  it("waits for each service: a worker without a health check only has to run", async () => {
    const server = new Server();
    try {
      server.fill(DISK);
      server.write("srv/apps/shop/compose.yaml", PLAIN);
      server.write("state/containers", "plain running");
      server.write("state/starting", "1\n2\n");
      // The last one isn't a service of this Compose file.
      const others = [
        "worker running Up 1 second",
        "settings exited Exited (0) 1 second ago",
        "canary exited Exited (137) 2 hours ago",
      ];
      server.write("state/others", `${others.join("\n")}\n`);
      const ran = await server.provision("in");
      expect(ran.code, ran.stderr).toBe(0);
      expect(server.read("state/starting")).toBe("");
      expect(server.containers.trim()).toBe("crypt running");
    } finally {
      server.dispose();
    }
  });

  it("takes several looks in a row, and starts over when a container started again", async () => {
    for (const [crashes, looks] of [
      ["", 5],
      ["1\n2\n3\n", 8],
    ] as const) {
      const server = new Server();
      try {
        server.fill(DISK);
        server.write("srv/apps/shop/compose.yaml", PLAIN);
        server.write("state/containers", "plain running");
        server.write("state/crashes", crashes);
        const ran = await server.provision("in");
        expect(ran.code, ran.stderr).toBe(0);
        expect(server.read("state/looks")?.trim().split("\n")).toHaveLength(looks);
      } finally {
        server.dispose();
      }
    }
  });

  it("takes the move back when an app keeps crashing a few seconds after each start", async () => {
    const server = new Server();
    try {
      server.fill(DISK);
      server.write("srv/apps/shop/compose.yaml", PLAIN);
      server.write("state/containers", "plain running");
      // As many as the looks at the new version: the app it goes back to runs.
      server.write("state/crashes", "x\n".repeat(120));
      const ran = await server.provision("in");
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toContain("did not become healthy");
      expect(server.containers.trim()).toBe("plain running");
    } finally {
      server.dispose();
    }
  });

  it("leaves a record that the deploy user can read, whatever root's umask is", async () => {
    const server = new Server();
    server.umask = "077";
    try {
      server.fill(DISK);
      server.write("srv/apps/shop/compose.yaml", PLAIN);
      server.write("state/containers", "plain running");
      for (let at = 1; at < 20 && !server.has(RECORD); at += 1) {
        server.stopAt(at, "cut");
        await server.provision("in");
      }
      expect(server.read(RECORD)).toContain("opscrew-crypt-move 1 in");
      expect(statSync(join(server.root, RECORD)).mode & 0o777).toBe(0o644);
    } finally {
      server.dispose();
    }
  });

  it("takes the move back when a worker stops with an error", async () => {
    const server = new Server();
    try {
      server.fill(DISK);
      server.write("srv/apps/shop/compose.yaml", PLAIN);
      server.write("state/containers", "plain running");
      server.write("state/others", "worker exited Exited (1) 1 second ago\n");
      const ran = await server.provision("in");
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toContain("worker did not start properly: Exited (1)");
      expect(server.containers.trim()).toBe("plain running");
      expect(server.read(`${DISK.db}/rows.dat`)).toBe("db rows.dat");
    } finally {
      server.dispose();
    }
  });

  it("leaves the app stopped when it can't start on the volume its copy was set aside in", async () => {
    // The commands OpsCrew prints for data in two places moved the volume's copy aside, then the
    // app can't start on the new copy. Its Compose file is the volume's, now and before.
    const server = new Server();
    try {
      server.fill(DISK);
      server.linkSnapshots();
      server.snapshotsIn(`${MOUNT}/snapshots`);
      server.write(HOLD, "encryption 2026-12-24T10:00:00Z\n");
      server.write(SCRIPT, ENCRYPTED_SCRIPT);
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
        const ran = await server.provision(direction);
        expect(ran.code).not.toBe(0);
        expect(ran.stderr).toContain("the app is as it was before");
        expect(server.containers.trim(), move).toBe(`${from} running`);
        expect(server.read(SCRIPT), move).toBe(
          direction === "in" ? PLAIN_SCRIPT : ENCRYPTED_SCRIPT,
        );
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

  /** The app's files on both sides, by path. */
  const everything = (server: Server) =>
    ["srv/data", MOUNT, "var/lib/docker/volumes", SNAPSHOTS].map((dir) =>
      files(join(server.root, dir)).sort(),
    );

  it("holds the app until the encrypted deploy, also one without snapshots", async () => {
    await on(START["the move in"].prepare, async (server) => {
      expect((await server.provision("in")).code).toBe(0);
      expect(server.read(HOLD)).toMatch(/^encryption \d{4}-\d\d-\d\dT[\d:]+Z\n$/);
      // A server that restarted: the link leads below the mount point.
      server.restart();
      expect(server.read(HOLD)).toBe("encryption locked\n");
      server.unlock();
      expect(server.read(HOLD)).toMatch(/^encryption 2/);
      expect((await server.provision("out")).code).toBe(0);
      expect(server.has(HOLD)).toBe(false);
      expect(server.has(MOUNT)).toBe(false);
    });
    await on(
      (server) => {
        server.fill(DISK);
        server.write("srv/apps/shop/compose.yaml", PLAIN);
        server.write("state/containers", "plain running");
      },
      async (server) => {
        server.write("state/unhealthy", "crypt");
        expect((await server.provision("in")).code).not.toBe(0);
        // Taken back: nothing holds the app, open or locked.
        expect(server.has(HOLD)).toBe(false);
        server.restart();
        expect(server.has(HOLD)).toBe(false);
        rmSync(join(server.root, "state/unhealthy"));
        expect((await server.provision("in")).code).toBe(0);
        expect(server.read(HOLD)).toMatch(/^encryption 2/);
        server.restart();
        expect(server.read(HOLD)).toBe("encryption locked\n");
      },
    );
  });

  it("replaces the script whose resume ends the hold, and puts it back with the rest", async () => {
    const resume = (server: Server) =>
      exec("sh", [
        "-c",
        'cd "$1" && sh ./snapshot.sh resume',
        "sh",
        join(server.root, "srv/apps/shop"),
      ]);
    await on(START["the move in"].prepare, async (server) => {
      server.write("state/unhealthy", "crypt");
      expect((await server.provision("in")).code).not.toBe(0);
      expect(server.read(SCRIPT)).toBe(PLAIN_SCRIPT);

      rmSync(join(server.root, "state/unhealthy"));
      expect((await server.provision("in")).code).toBe(0);
      const refused = await resume(server);
      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toContain("merge");
      expect(server.read(HOLD)).toMatch(/^encryption 2/);
      // As a deploy's upload leaves it: for its owner alone, who is the app folder's.
      const [script, folder] = [SCRIPT, "srv/apps/shop"].map((p) => statSync(join(server.root, p)));
      expect((script?.mode ?? 0) & 0o777).toBe(0o600);
      expect(script?.uid).toBe(folder?.uid);
    });
    // An app that had none has none again.
    await on(
      (server) => {
        START["the move in"].prepare(server);
        rmSync(join(server.root, SCRIPT));
        server.write("state/unhealthy", "crypt");
      },
      async (server) => {
        expect((await server.provision("in")).code).not.toBe(0);
        expect(server.has(SCRIPT)).toBe(false);
        expect(readdirSync(join(server.root, "srv/apps/shop")).join(" ")).not.toMatch(/\.bak/);
      },
    );
  });

  it("ends with its own script when an older deploy uploads one meanwhile", async () => {
    await on(START["the move in"].prepare, async (server) => {
      server.write("state/late", PLAIN_SCRIPT);
      const ran = await server.provision("in");
      expect(ran.code, ran.stderr).toBe(0);
      expect(server.read(SCRIPT)).toBe(ENCRYPTED_SCRIPT);
    });
  });

  it("changes nothing when the new version mounts a file that only a deploy brings", async () => {
    await on(START["the move in"].prepare, async (server) => {
      server.composeOf.crypt = `${CRYPT}      - ./crontab:/etc/crontab:ro\n`;
      const before = everything(server);
      const ran = await server.move("in", await server.inventory("in"));
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toContain("crontab");
      expect(ran.stderr).toContain("deploy it once");
      expect(everything(server)).toEqual(before);
      expect(server.containers).toBe("plain running");
      expect(server.has(RECORD)).toBe(false);

      server.write("srv/apps/shop/crontab", "");
      const again = await server.provision("in");
      expect(again.code, again.stderr).toBe(0);
    });
  });

  it("doesn't say that all is as before when the app doesn't start again either", async () => {
    await on(START["the move in"].prepare, async (server) => {
      server.write("state/unhealthy", "crypt plain");
      const ran = await server.provision("in");
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).not.toContain("as it was before");
      expect(ran.stderr).toContain("opscrew status");
      expect(server.read(`${DISK.db}/rows.dat`)).toBe("db rows.dat");
      expect(server.has(HOLD)).toBe(false);
    });
  });

  it("changes nothing while the app is behind the server's shared proxy", async () => {
    const proxied = `${CRYPT}  app-proxy:\n    image: proxy\n`;
    await on(START["the move in"].prepare, async (server) => {
      server.composeOf.crypt = proxied;
      const plain = await server.inventory("in");
      expect(plain.sharedProxy).toBe(true);
      const before = everything(server);
      const ran = await server.move("in", plain);
      expect(ran.code).not.toBe(0);
      expect(ran.stderr).toContain("deploy it once");
      expect(everything(server)).toEqual(before);
      expect(server.containers).toBe("plain running");
      expect(server.has(RECORD)).toBe(false);

      server.write("srv/apps/shop/compose.yaml", `${PLAIN}  app-proxy:\n    image: proxy\n`);
      expect((await server.inventory("in")).sharedProxy).toBeUndefined();
      const again = await server.provision("in");
      expect(again.code, again.stderr).toBe(0);
    });
  });

  it("changes nothing while something else holds the app, or a canary runs", async () => {
    for (const [file, text, said] of [
      [HOLD, "", "nothing was changed"],
      [HOLD, "rotation abc\n", "nothing was changed"],
      ["state/canary", "1", "opscrew canary abort"],
      ["state/docker-silent", "1", "or Docker could not say, so nothing was changed"],
    ] as const) {
      await on(START["the move in"].prepare, async (server) => {
        const plain = await server.inventory("in");
        server.write(file, text);
        const before = everything(server);
        const ran = await server.move("in", plain);
        expect(ran.code).not.toBe(0);
        expect(ran.stderr).toContain(said);
        expect(everything(server)).toEqual(before);
        expect(server.containers).toBe("plain running");
      });
    }
  });

  it("takes no half copy for the app's data, and no snapshots over others", async () => {
    const refuses = async (direction: Direction, prepare: (server: Server) => void, said: string) =>
      on(prepare, async (server) => {
        const before = everything(server);
        const ran = await server.move(direction, await server.inventory(direction));
        expect(ran.code).not.toBe(0);
        expect(ran.stderr).toContain(said);
        expect(everything(server)).toEqual(before);
      });
    const half = (server: Server) => {
      server.write(`${VOLUME.db}/rows.dat`, "db rows.dat");
      server.write("srv/apps/shop/compose.yaml", PLAIN);
      server.write(RECORD, "opscrew-crypt-move 1 in copying\ndata/db\n");
      server.write(`${DISK.db}/.keep`, "");
      rmSync(join(server.root, `${DISK.db}/.keep`));
    };
    await refuses("in", half, "is an incomplete copy, and");
    await refuses("out", half, "is an incomplete copy, and");
    await refuses(
      "in",
      (server) => {
        server.fill(DISK);
        server.write("srv/apps/shop/compose.yaml", PLAIN);
        server.snapshotsIn(SNAPSHOTS);
        server.snapshotsIn(`${MOUNT}/snapshots`);
      },
      "copies over neither",
    );
  });

  it.each(["", "\0\0\0\0", "opscrew-crypt-move 1 in cop", "nonsense\n"])(
    "lets a damaged record say nothing (%j)",
    async (record) => {
      // Half a copy in the volume: nobody can say so any more, so both count.
      await on(
        (server) => {
          START["the move in"].prepare(server);
          server.write(`${VOLUME.db}/rows.dat`, "db rows.dat");
          server.write(RECORD, record);
        },
        async (server) => {
          expect((await server.provision("in")).stderr).toBe("the data is in two places");
          expect((await server.inventory("out")).marker).toBeUndefined();
        },
      );
      // With one copy there is nothing to ask.
      await on(
        (server) => {
          START["the move in"].prepare(server);
          server.write(RECORD, record);
        },
        async (server) => {
          const ran = await server.provision("in");
          expect(ran.code, ran.stderr).toBe(0);
          expect(server.problems("in", false)).toEqual([]);
        },
      );
    },
  );

  it("says that a newer version began the move", async () => {
    await on(
      (server) => {
        START["the move in"].prepare(server);
        server.write(RECORD, "opscrew-crypt-move 2 in copying\n");
      },
      async (server) => {
        const ran = await server.look("in");
        expect(ran.code).not.toBe(0);
        expect(ran.stderr).toContain("opscrew: A newer version of OpsCrew");
      },
    );
  });

  it("never takes a volume that can't be read for an empty one", async () => {
    for (const [file, text] of [
      ["state/unreadable", "1"],
      ["etc/opscrew/crypt/shop.conf", "schemaVersion=1\ntarget=/dev/disk/by-id/detached\n"],
      [`${MOUNT}/.opscrew-crypt`, ""],
    ] as const) {
      await on(START["the move out"].prepare, async (server) => {
        const inside = await server.inventory("out");
        server.write(file, text);
        for (const ran of [await server.look("out"), await server.move("out", inside)]) {
          expect(ran.code, file).not.toBe(0);
          expect(ran.stderr, file).toContain("opscrew: OpsCrew could not read");
        }
        expect(server.has(LUKS)).toBe(true);
        expect(server.containers).toBe("crypt running");
      });
    }
  });

  it("clears away the old snapshots that OpsCrew 0.2.17 left beside the link", async () => {
    await on(
      (server) => {
        server.fill(VOLUME);
        server.snapshotsIn(`${MOUNT}/snapshots`);
        server.linkSnapshots();
        server.snapshotsIn(`${SNAPSHOTS}.crypt-move.bak`);
        server.write(HOLD, "encryption 2026-12-24T10:00:00Z\n");
        server.write(SCRIPT, ENCRYPTED_SCRIPT);
        server.write("srv/apps/shop/compose.yaml", CRYPT);
        server.write("state/containers", "crypt running");
      },
      async (server) => {
        expect((await server.inventory("in")).stale).toEqual([
          { path: `/${SNAPSHOTS}.crypt-move.bak`, why: "old" },
        ]);
        expect((await server.provision("in")).code).toBe(0);
        expect(server.problems("in", false)).toEqual([]);
      },
    );
  });

  it("names the volumes without a name that hold files", async () => {
    await on(START["the move in"].prepare, async (server) => {
      const [full, empty] = ["a".repeat(64), "b".repeat(64)];
      const at = (name: string) => `${server.root}/var/lib/docker/volumes/${name}/_data`;
      server.write(`var/lib/docker/volumes/${full}/_data/kept`, "x");
      mkdirSync(at(empty), { recursive: true });
      server.write(
        "state/mounts",
        [
          `${full} db ${at(full)} /var/cache/db`,
          `${empty} db ${at(empty)} /var/empty`,
          `shop_uploads db ${at("shop_uploads")} /uploads`,
          "",
        ].join("\n"),
      );
      const { anonymous } = await server.inventory("in");
      expect(anonymous).toEqual([{ service: "db", path: "/var/cache/db" }]);
    });
  });
});
