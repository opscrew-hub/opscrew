// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell text, not templates
/** One of an app's servers, on which a rendered script runs in a real shell with a fake `docker`. */
import { spawnSync } from "node:child_process";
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
import { dirname, join } from "node:path";
import { renderCopyControlScript } from "@opscrew/connector-ssh-host";
import { onTestFinished } from "vitest";
import { renderEdgeSite } from "../../runtime";
import { scalingPlan } from "./scaling";

export const OLD = `ghcr.io/acme/shop@sha256:${"0".repeat(64)}`;
export const NEW = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;

export type Container = { state: "running" | "created" | "exited"; image: string };

/**
 * A folder of the app and a `docker` that keeps one container per service in files. `up -d` and
 * `up --no-start` create it again on `$APP_IMAGE`; a one-off container of `mailer` (a backlog
 * reading, so only where it scales: `withoutReading`) exists, which only a list that leaves one-offs
 * out may miss.
 */
export class Host {
  readonly root = mkdtempSync(
    join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "opscrew-active-workers-"),
  );
  readonly app = join(this.root, "apps", "shop");
  private readonly containers = join(this.root, "containers");

  constructor(containers: Record<string, Container>) {
    onTestFinished(() => rmSync(this.root, { recursive: true, force: true }));
    const bin = join(this.root, "bin");
    for (const dir of [bin, this.app, join(this.root, "edge", "sites"), this.containers]) {
      mkdirSync(dir, { recursive: true });
    }
    for (const [name, c] of Object.entries(containers)) {
      writeFileSync(join(this.containers, name), `${c.state} ${c.image}\n`);
    }
    this.write(".env", `APP_IMAGE=${OLD}\n`);
    this.write("edge/compose.yaml", "x-opscrew-edge-version: 10\nservices: {}\n");
    for (const file of renderEdgeSite(scalingPlan(), { originTls: { hostnames: ["shop.example.com"] } })) {
      this.write(`edge/sites/${file.path.split("/").at(-1)}`, file.content);
    }
    const shims: Record<string, string> = {
      flock: "exit 0",
      sleep: "exit 0",
      curl: "exit 0",
      ip: "for n in 10 11 12; do echo \"2: eth1 inet 10.10.1.$n/24 scope global\"; done",
      docker: `
D="$FAKE_CONTAINERS"
printf '%s\\n' "$*" >> "$D/../docker.log"
# FAKE_KILL ends the script with a signal once docker is asked what it says; FAKE_UNHEALTHY fails checks,
# and FAKE_STUCK every stop of a service.
if [ -n "\${FAKE_KILL:-}" ]; then case "$*" in *"$FAKE_KILL"*) kill -TERM "$PPID" ;; esac; fi
if [ -n "\${FAKE_UNHEALTHY:-}" ]; then case "$*" in *"kamal-proxy deploy"*) exit 1 ;; esac; fi
running() { [ -f "$D/$1" ] && grep -q '^running ' "$D/$1"; }
if [ "$1" = ps ]; then
  case "$*" in *name=*) exit 0 ;; esac
  for word in "$@"; do case "$word" in label=com.docker.compose.service=*) s="\${word##*=}" ;; esac; done
  case "$*" in *label=com.docker.compose.oneoff=False*) ;; *) echo "$s-oneoff" ;; esac
  if [ -f "$D/$s" ]; then echo "$s"; fi
  exit 0
fi
if [ "$1" = inspect ]; then
  for id in "$@"; do :; done
  st=exited
  if running "$id"; then st=running; fi
  case "$3" in
    *State.Status*) echo "$st:0" ;;
    *RestartCount*) echo 0 ;;
    *Name*) echo "/shop-$id-1" ;;
    *) echo running ;;
  esac
  exit 0
fi
# Behind a load balancer the proxy has a second address, and Compose names only the first.
if [ "$1" = port ]; then printf '%s\\n' \${FAKE_BALANCER_ADDRESS:-} "$FAKE_COPY_ADDRESS"; exit 0; fi
[ "$1" = compose ] || exit 0
shift
while [ $# -gt 0 ]; do case "$1" in -p | -f | --profile) shift 2 ;; *) break ;; esac; done
cmd="$1"; shift
case "$cmd" in
  ps)
    flag="$1"; s="$2"
    [ "$flag" = -aq ] && [ "$s" = mailer ] && [ ! -f "$D/../no-oneoff" ] && echo mailer-oneoff
    if [ "$flag" = -aq ]; then [ -f "$D/$s" ] && echo "$s"; exit 0; fi
    if running "$s"; then echo "$s"; fi ;;
  up)
    st=running
    for s in "$@"; do
      case "$s" in
        --no-start) st=created ;;
        -* | *=* | [0-9]*) ;;
        *) echo "$st $APP_IMAGE" > "$D/$s" ;;
      esac
    done ;;
  stop)
    if [ -n "\${FAKE_STUCK:-}" ]; then exit 1; fi
    for s in "$@"; do if running "$s"; then sed -i 's/^running /exited /' "$D/$s"; fi; done ;;
  exec)
    case "$*" in
      *"kamal-proxy list --json"*) echo '{"shop":{"rollout":{"enabled":false,"percentage":0,"targets":[]}}}' ;;
      *"kamal-proxy list"*) echo "shop shop-app-1:3000 running" ;;
    esac ;;
  port) echo "\${FAKE_BALANCER_ADDRESS:-$FAKE_COPY_ADDRESS}" ;;
esac
exit 0`,
    };
    for (const [name, body] of Object.entries(shims)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
  }

  write(path: string, text: string): void {
    const file = join(this.app, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }

  read(path: string): string {
    return readFileSync(join(this.app, path), "utf8");
  }

  container(name: string): string {
    const file = join(this.containers, name);
    if (!existsSync(file)) return "none";
    const [state, image] = readFileSync(file, "utf8").trim().split(" ");
    return `${state} ${image === NEW ? "new" : image === OLD ? "old" : image}`;
  }

  setContainer(name: string, c: Container): void {
    writeFileSync(join(this.containers, name), `${c.state} ${c.image}\n`);
  }

  withoutReading(): void {
    writeFileSync(join(this.root, "no-oneoff"), "");
  }

  /** Has every check that a started worker keeps running send `commands` to the copy command. */
  controlDuringWatch(commands: readonly string[]): void {
    const at = (path: string) => join(this.root, path).replaceAll("\\", "/");
    writeFileSync(
      at("copy-control.sh"),
      renderCopyControlScript({ workers: true }).replaceAll("/srv/apps", at("apps")),
    );
    this.write("compose.yaml", "services: {}\n");
    // The deploy takes the lock first and keeps it.
    writeFileSync(at("bin/flock"), `#!/bin/sh\n[ ! -f "${at("lock")}" ] && : > "${at("lock")}"\n`);
    const asked = commands.map(
      (command) =>
        `SSH_ORIGINAL_COMMAND="${command}" sh "${at("copy-control.sh")}" shop --workers mailer; echo "exit $?"`,
    );
    writeFileSync(
      at("bin/sleep"),
      `#!/bin/sh\n[ "$1" = 30 ] || exit 0\n{ ${asked.join("\n")}\n} > "${at("asked.log")}" 2>&1\n`,
    );
  }

  /** Every call of `docker`, in order. */
  calls(): string[] {
    const file = join(this.root, "docker.log");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  }

  asked(): string[] {
    return readFileSync(join(this.root, "asked.log"), "utf8").trim().split("\n");
  }

  run(lines: readonly string[], args: readonly string[], env: Record<string, string> = {}) {
    const posix = (path: string) => path.replaceAll("\\", "/");
    const res = spawnSync("sh", ["-s", "--", ...args], {
      input: lines.join("\n"),
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${join(this.root, "bin")}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
        OPSCREW_APPS_DIR: posix(join(this.root, "apps")),
        OPSCREW_EDGE_DIR: posix(join(this.root, "edge")),
        FAKE_CONTAINERS: posix(this.containers),
        FAKE_COPY_ADDRESS: "10.200.4.2:18090",
        ...env,
      },
    });
    return { ...res, notice: res.stdout.split("\n").find((l) => l.startsWith("opscrew-active-w")) };
  }
}

export const running = (image = OLD): Container => ({ state: "running", image });
export const exited = (image = OLD): Container => ({ state: "exited", image });
