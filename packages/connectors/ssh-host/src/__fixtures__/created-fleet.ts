/**
 * An app's server with the servers its pool created, for the shell tests of what `app` runs there: the
 * real program of `app` and the real command of each created server, over a fake ssh and Docker.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { BOOT as APP_BOOT } from "@opscrew/controllers/testing";
import {
  COPY_CONTROL_PRIVATE_KEY_REL,
  COPY_CONTROL_SCRIPT,
  renderCopyControlScript,
} from "../copy-control";
import {
  CREATED_COPIES_SCRIPT,
  type CreatedSlot,
  createdSlotsText,
  renderCreatedCopiesScript,
  TUNNEL_DIR,
} from "../created-copies";
import {
  CREATED_BOOT_FILE,
  CREATED_COPY_SCRIPT,
  CREATED_RUN_DIR,
  renderCreatedCopyScript,
} from "../created-copy";
import { ShellHarness } from "./shell-harness";

const BOOT = "b".repeat(64);
const CTRL = "/srv/apps/shop/.controllers";
/** What a created copy's start script does here: it notes what it runs with, or fails. */
const START = `if [ -f ../../../state/broken ]; then
  echo "a line of Docker's that quotes $(head -n 1 app.env)"
  echo "why: The new version did not pass its health check on @@OPSCREW_SERVER@@."
  exit 1
fi
{ echo "$1"; cat app.env; echo "@@OPSCREW_SERVER@@ @@OPSCREW_ADDRESS@@"; } > ../../../state/runs-with
echo c1 > ../../../state/up
`;

/** One created server. */
class Created {
  readonly h = new ShellHarness();

  constructor(readonly slot: CreatedSlot) {
    this.h.write(CREATED_COPY_SCRIPT, this.h.rooted(renderCreatedCopyScript()));
    this.h.write(COPY_CONTROL_SCRIPT, this.h.rooted(renderCopyControlScript({ workers: true })));
    chmodSync(this.h.native(COPY_CONTROL_SCRIPT), 0o755);
    this.h.write("/srv/apps/shop/.keep", "");
    this.h.write(`${CREATED_RUN_DIR}/.keep`, "");
    this.h.write(CREATED_BOOT_FILE, `${slot.boot}\n`);
    this.h.write("/var/lib/opscrew-ready", "");
    this.h.write("/state/images", "");
    this.h.stub(
      "docker",
      `case "$1" in
  ps) cat "$S/up" 2>/dev/null || true ;;
  image) grep -qxF "$3" "$S/images" ;;
  images) cat "$S/images" ;;
  rmi) grep -vxF "$2" "$S/images" > "$S/images.new"; mv "$S/images.new" "$S/images" ;;
  load) [ ! -f "$S/full" ] && sed -n 's/^image //p' >> "$S/images" ;;
  inspect) echo "true 0" ;;
  stop) [ -f "$S/long" ] || rm -f "$S/up" ;;
  compose) case " $* " in *" stop "*) [ -f "$S/long" ] || rm -f "$S/up" ;; esac ;;
esac`,
      { log: false },
    );
  }

  /** The last image and settings its copy got healthy on. */
  get runs(): string[] {
    if (!this.h.exists("/state/up")) return [];
    return (this.h.read("/state/runs-with") ?? "").split("\n").filter(Boolean);
  }
  is(what: "broken" | "full" | "long", yes = true): void {
    if (yes) this.h.write(`/state/${what}`, "");
    else rmSync(this.h.native(`/state/${what}`), { force: true });
  }
  /** A restart: its containers don't start by themselves, and what lay in /run is gone. */
  restart(): void {
    rmSync(this.h.native("/state/up"), { force: true });
    rmSync(this.h.native(CREATED_RUN_DIR), { recursive: true, force: true });
    this.h.write(`${CREATED_RUN_DIR}/.keep`, "");
  }
}

export class CreatedFleet {
  readonly app = new ShellHarness();
  readonly servers: Record<string, Created> = {};
  private time = 1_760_000_000;

  /** Slots by name, as `<service>` each: `web-8: "app"`, `job-8: "mailer"`. */
  constructor(slots: Record<string, string>) {
    let last = 17;
    for (const [name, service] of Object.entries(slots)) {
      last += 1;
      this.servers[name] = new Created({ name, service, address: `10.200.4.${last}`, boot: BOOT });
    }
    const all = Object.values(this.servers);
    this.app.write(CREATED_COPIES_SCRIPT, this.app.rooted(renderCreatedCopiesScript()));
    this.app.write(`${CTRL}/created.slots`, createdSlotsText(all.map((s) => s.slot)));
    this.app.write("/state/boot_id", `${APP_BOOT}\n`);
    this.app.write(`/srv/apps/shop/${COPY_CONTROL_PRIVATE_KEY_REL}`, "DUMMY-TEST-KEY\n");
    this.app.write(
      `${CTRL}/start.sh`,
      `[ "$1" = upstreams ] && [ "$OPSCREW_CONTROLLER_LOCKED" = 1 ] || exit 9
if [ -f '${this.app.root}/state/front-cut' ]; then rm '${this.app.root}/state/front-cut'; kill -9 "$PPID"; exit 1; fi
if [ -f '${this.app.root}/state/front-down' ]; then exit 1; fi
echo "front: $(tr '\\n' ' ' < '${this.app.root}${CTRL}/active-copies')" >> '${this.app.root}/calls.log'
`,
    );
    this.slots(Object.fromEntries(all.map((s, i) => [s.slot.name, `ready ${12 + i}`])));
    this.wanted(...all.map((s) => `${s.slot.name} used`));
    this.active(...all.filter((s) => s.slot.service === "app").map((s) => s.slot.name));
    this.tunnel();
    this.app.stub("date", 'cat "$S/now"', { log: false });
    this.app.stub("flock", 'for a do fd=$a; done; [ ! -f "$S/locked" ] && [ ! -f "$S/locked-$fd" ]', {
      log: false,
    });
    this.app.stub(
      "docker",
      `case "$1" in tag) echo "$2 $3" > "$S/tag" ;; save) [ -f "$S/tag" ] && echo "image $2" ;; rmi) rm -f "$S/tag" ;; esac`,
      { log: false },
    );
    this.app.stub(
      "ssh",
      `for a do case "$a" in deploy@*) to=\${a#deploy@} ;; UserKnownHostsFile=*) hosts=\${a#*=} ;; esac; cmd="$a"; done
case "$to" in
${all.map(({ slot, h }) => `  ${slot.address}) name=${slot.name} service=${slot.service} root='${h.root}' ;;`).join("\n")}
  *) exit 9 ;;
esac
printf '%s\\n' "$*" >> "$S/arguments"
set -- $cmd
echo "$name $1\${4:+ $4}" >> '${this.app.root}/calls.log'
if [ -f "$S/silent-$name" ]; then exit 255; fi
echo "key of $name" > "$hosts"
if [ -f "$S/then-$1.sh" ]; then sh "$S/then-$1.sh"; rm "$S/then-$1.sh"; fi
PATH="$root/bin:/usr/bin:/bin" SSH_ORIGINAL_COMMAND="$cmd" exec sh "$root${CREATED_COPY_SCRIPT}" shop "$service"`,
      { log: false },
    );
    this.pass(0);
  }

  dispose(): void {
    this.app.dispose();
    for (const { h } of Object.values(this.servers)) h.dispose();
  }

  server(name: string): Created {
    const server = this.servers[name];
    if (server === undefined) throw new Error(`no server ${name}`);
    return server;
  }

  /** What `app` runs now: the set the created servers follow. */
  release(digit: string, env = "KEY=one"): void {
    const set = `${CTRL}/created`;
    rmSync(this.app.native(set), { recursive: true, force: true });
    for (const service of new Set(Object.values(this.servers).map((s) => s.slot.service))) {
      this.app.write(`${set}/${service}.compose.yaml`, "services: {}\n");
      this.app.write(`${set}/${service}.start.sh`, START);
    }
    this.app.write(`${set}/app.env`, `${env}\n`);
    this.app.write(`${set}/image`, `ghcr.io/acme/shop@sha256:${digit.repeat(64)}\n`);
  }
  noRelease(): void {
    rmSync(this.app.native(`${CTRL}/created`), { recursive: true, force: true });
  }
  /** The first-boot file of a slot is another one from now on. */
  boots(name: string, letter: string): void {
    const slots = Object.values(this.servers).map(({ slot }) =>
      slot.name === name ? { ...slot, boot: letter.repeat(64) } : slot,
    );
    this.app.write(`${CTRL}/created.slots`, createdSlotsText(slots));
  }
  /** The run that has the next copy started is killed right before it tells the front proxy. */
  cutBeforeFront(): void {
    this.app.write("/state/then-use.sh", `: > '${this.app.root}/state/front-cut'\n`);
  }
  /** What the front proxy was told in `run`. */
  fronts(run: () => unknown = () => this.run(["round"])): string[] {
    return this.calls(run).filter((call) => call.startsWith("front"));
  }
  /** Whether the front proxy takes a new list. */
  front(works: boolean): void {
    if (works) rmSync(this.app.native("/state/front-down"), { force: true });
    else this.app.write("/state/front-down", "");
  }
  pass(seconds: number): void {
    this.time += seconds;
    this.app.write("/state/now", `${this.time}\n`);
  }
  /** `pool.slots`: a state and a server's id by name. */
  slots(slots: Record<string, string>): void {
    const lines = Object.entries(slots).map(([name, text]) => `${name} ${text} used 1 2 - 0\n`);
    this.app.write(`${CTRL}/pool.slots`, `slots 1 ${lines.length} ${APP_BOOT} 5\n${lines.join("")}end\n`);
  }
  wanted(...lines: string[]): void {
    this.app.write(`${CTRL}/pool.wanted`, `wanted 1 ${APP_BOOT}\n${lines.map((l) => `${l}\n`).join("")}end\n`);
  }
  active(...names: string[]): void {
    this.app.write(`${CTRL}/active-copies`, names.map((n) => `${n}\n`).join(""));
  }
  /** The pool is being taken away: its removal said so for this start of `app`. */
  removing(): void {
    this.app.write(`${CTRL}/pool.wanted`, `remove 1 ${APP_BOOT}\nend\n`);
  }
  /** Another run is at a server's copy, and nothing waits long enough for it. */
  busy(yes: boolean): void {
    if (yes) this.app.write("/state/locked-7", "");
    else rmSync(this.app.native("/state/locked-7"), { force: true });
  }
  /**
   * What root's part says of the private network: peers with their last handshake's age. One that is
   * neither a created server nor one of the user's `devices` is a kept server.
   */
  tunnel(peers: Record<string, number> = {}, up = true, devices: readonly string[] = []): void {
    const others = [...devices, ...Object.values(this.servers).map((s) => s.slot.address)];
    const lines = Object.entries(peers).map(
      ([ip, age]) => `${ip} ${this.time - age} ${others.includes(ip) ? "-" : "kept"}\n`,
    );
    this.app.write(
      `${TUNNEL_DIR}/shop`,
      `tunnel 1 ${this.time} ${up ? "up" : "down"}\n${lines.join("")}end\n`,
    );
  }
  silent(name: string, yes = true): void {
    if (yes) this.app.write(`/state/silent-${name}`, "");
    else rmSync(this.app.native(`/state/silent-${name}`), { force: true });
  }

  /** Runs `app`'s program; returns its lines, or what it refused with. */
  run(args: string[], env: Record<string, string> = {}): { status: number | null; said: string[] } {
    const run = spawnSync(
      "sh",
      [
        "-c",
        'PATH="$1/bin:/usr/bin:/bin"; export PATH; shift; exec sh "$@"',
        "_",
        this.app.root,
        this.app.posix(CREATED_COPIES_SCRIPT),
        "shop",
        ...args,
      ],
      {
        cwd: join(this.app.dir, "work"),
        encoding: "utf8",
        env: {
          ...process.env,
          OPSCREW_BOOT_ID_FILE: `${this.app.root}/state/boot_id`,
          ...env,
        },
      },
    );
    if (run.stderr !== "") throw new Error(run.stderr);
    return { status: run.status, said: run.stdout.split("\n").filter(Boolean) };
  }
  /** The calls that `run` made: `<server> <command>`, and the front proxy's list. */
  calls(run: () => unknown): string[] {
    this.app.clearCalls();
    run();
    return this.app.calls().map((line) => line.trimEnd());
  }
  /** What the last `round` said, by server. */
  get round(): Record<string, string> {
    const lines = (this.app.read(`${CTRL}/created.round`) ?? "").split("\n").slice(1, -2);
    return Object.fromEntries(lines.map((l) => [l.split(" ")[0], l.split(" ").slice(2).join(" ").trim()]));
  }
  file(name: string): string | undefined {
    return this.app.read(`${CTRL}/${name}`);
  }
  hostKeys(): string[] {
    const dir = this.app.native(`${CTRL}/created.hosts`);
    return existsSync(dir) ? readdirSync(dir) : [];
  }
}
