/**
 * An app's server with its copies, for the autoscaling controller's shell tests: a fake Docker, SSH and
 * clock around the real script and the real decision program.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { CONTROLLER_DECISION_SCRIPT, CONTROLLER_DECISION_SHA256 } from "@opscrew/controllers";
import { BOOT } from "@opscrew/controllers/testing";
import { sha256Hex } from "@opscrew/core";
import { tempDir } from "@opscrew/core/testing";
import { expect } from "vitest";
import {
  type AutoscaleScriptOptions,
  autoscaleRecipeText,
  renderAutoscaleScript,
} from "../autoscale";
import { COPY_CONTROL_KNOWN_HOSTS_REL, COPY_CONTROL_PRIVATE_KEY_REL } from "../copy-control";
import {
  type DesiredAutoscale,
  DesiredAutoscaleSchema,
  type DesiredWebAutoscale,
  DesiredWorkerScalingSchema,
} from "../types";

export const NODE_IMAGE = `node:24-alpine@sha256:${"1".repeat(64)}`;
export const IMAGE = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;

export const WEB: DesiredWebAutoscale = {
  environment: "prod",
  server: "app",
  billing: "kept",
  statelessCopies: ["web-2"],
  minCopies: 1,
  maxCopies: 2,
  cooldownSeconds: 300,
  triggers: [{ metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 25, sustainedSeconds: 0 }],
  monthlyBudgetCap: { amount: 50, currency: "EUR" },
  allowScaleInRemoval: true,
  pricing: {
    billing: "kept",
    monthlyTotal: 20,
    currency: "EUR",
    asOf: "2026-10-12",
    provider: "hetzner",
    serverType: "cx22",
  },
  copies: [{ name: "web-2", address: "10.99.0.12", sshPort: 22 }],
  drainSeconds: 0,
  healthCheckPath: "/healthz",
  healthCheckIntervalSeconds: 5,
  primaryHost: "app",
  copyKeySha256: "e".repeat(64),
  timerIntervalSec: 60,
  nodeImage: NODE_IMAGE,
};

export interface Entry {
  worker?: string;
  copies?: string[];
  minCopies?: number;
  cooldownSeconds?: number;
  sustainedSeconds?: number;
  allowScaleInRemoval?: boolean;
}

export function workersOf(entries: Entry[] = [{}], monthlyTotal = 20) {
  const policies = entries.map((e) => {
    const copies = e.copies ?? ["w-2"];
    return {
      worker: e.worker ?? "mailer",
      copies,
      minCopies: e.minCopies ?? 1,
      maxCopies: 1 + copies.length,
      cooldownSeconds: e.cooldownSeconds ?? 300,
      backlog: {
        // Braces and quotes a naive reader of the recipe would trip over.
        command: `node -e 'console.log({"worker": "x"}["worker"].length)' "}"`,
        unit: "jobs",
        scaleOutAbove: 10,
        scaleInBelow: 2,
        sustainedSeconds: e.sustainedSeconds ?? 0,
        timeoutSeconds: 5,
      },
      monthlyShare: { amount: 15, currency: "EUR" },
      allowScaleInRemoval: e.allowScaleInRemoval ?? true,
    };
  });
  const names = [...new Set(policies.flatMap((p) => p.copies))];
  return DesiredWorkerScalingSchema.parse({
    policy: { monthlyBudgetCap: { amount: 50, currency: "EUR" }, workers: policies },
    costs: {
      monthlyTotal,
      workers: Object.fromEntries(policies.map((p) => [p.worker, 10])),
      currency: "EUR",
    },
    costsAsOf: "2026-10-12",
    servers: names.map((name, i) => ({ name, address: `10.99.0.${20 + i}` })),
    runs: policies.map((p) => ({
      worker: p.worker,
      graceSeconds: 30,
      command: ["sh", "-c", p.backlog.command],
    })),
  });
}

export function workersOnly(entries?: Entry[], monthlyTotal?: number): DesiredAutoscale {
  return DesiredAutoscaleSchema.parse({
    environment: "prod",
    copyKeySha256: "e".repeat(64),
    nodeImage: NODE_IMAGE,
    workers: workersOf(entries, monthlyTotal),
  });
}

export function posix(p: string): string {
  const flat = p.replaceAll("\\", "/");
  return /^[A-Za-z]:\//.test(flat) ? `/${flat[0]?.toLowerCase()}${flat.slice(2)}` : flat;
}

export const T0 = 1_760_000_000;

/**
 * The app's server with its copies: `on/<server>/<worker>` holds `<up> <exit code>`, and `<server>`
 * whether a web copy runs there.
 */
export class Fleet {
  private constructor(
    readonly root: string,
    readonly desired: DesiredAutoscale,
    /** The script on the server, when another app there needs a higher version than this one. */
    private readonly shared?: AutoscaleScriptOptions,
  ) {}

  /** Whether the installed script is the one for servers on demand. */
  get pool(): boolean {
    return this.desired.pool !== undefined;
  }
  /** Which script the plan installs. */
  get script(): AutoscaleScriptOptions {
    return (
      this.shared ?? {
        workers: !this.pool || this.desired.workers !== undefined,
        pool: this.pool,
      }
    );
  }
  /** The web copies' servers. */
  get web(): { name: string; address: string }[] {
    return "copies" in this.desired ? this.desired.copies : WEB.copies;
  }

  static async create(desired: DesiredAutoscale, shared?: AutoscaleScriptOptions): Promise<Fleet> {
    const fleet = new Fleet(await tempDir("opscrew-workers-"), desired, shared);
    fleet.install();
    return fleet;
  }

  get ctrl(): string {
    return join(this.root, "apps/shop/.controllers");
  }
  write(path: string, text: string): void {
    const file = join(this.root, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, text, "utf8");
  }
  read(path: string): string {
    const file = join(this.root, path);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }
  set(server: string, worker: string, up: number, code = 0): void {
    this.write(`on/${server}/${worker}`, `${up} ${code}\n`);
  }
  /** What the worker's backlog command does: shell text. */
  backlog(worker: string, script: string): void {
    this.write(`backlog/${worker}.sh`, `${script}\n`);
  }
  active(worker = "mailer"): string[] | undefined {
    const file = join(this.ctrl, "active-workers", worker);
    return existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .filter((l) => l !== "")
      : undefined;
  }
  get events(): string[] {
    return this.read("events")
      .split("\n")
      .filter((l) => l !== "");
  }
  get actions(): Record<string, unknown>[] {
    return this.read("apps/shop/.controllers/actions.log")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }
  get state(): { workers: Record<string, unknown>[] } & Record<string, unknown> {
    return JSON.parse(this.read("apps/shop/.controllers/autoscale.state.json"));
  }

  shim(name: string, body: string): void {
    this.write(`bin/${name}`, `#!/bin/sh\nR='${posix(this.root)}'\n${body}\n`);
    chmodSync(join(this.root, "bin", name), 0o755);
  }

  private install(): void {
    this.write("autoscale.sh", renderAutoscaleScript(this.script));
    this.write("bundle.mjs", CONTROLLER_DECISION_SCRIPT);
    this.write("boot_id", `${BOOT}\n`);
    this.write("apps/shop/.controllers/autoscale.json", autoscaleRecipeText("shop", this.desired));
    this.write(`apps/shop/${COPY_CONTROL_PRIVATE_KEY_REL}`, "DUMMY-TEST-KEY\n");
    this.write(`apps/shop/${COPY_CONTROL_KNOWN_HOSTS_REL}`, "known\n");
    this.write("apps/shop/.env", `APP_IMAGE=${IMAGE}\n`);
    this.write("apps/shop/compose.yaml", "services: {}\n");
    this.write(
      "apps/shop/.controllers/start.sh",
      `echo "edge $*" >> '${posix(this.root)}/events'\n`,
    );
    this.write("web-cpu", "50\n");
    for (const { name } of this.web) this.write(name, "false\n");
    this.shim(
      "date",
      `case "$*" in "-u +%s") exec /usr/bin/date "$@" ;; *+*%s) echo "2026-10-12T10:00:00Z $(cat "$R/now")" ;; *) exec /usr/bin/date "$@" ;; esac`,
    );
    this.shim("sleep", 'echo "sleep $1" >> "$R/events"');
    // `at-work-<server>`: a deploy or a rotation brings the copy there along, under a lock of its own.
    this.shim(
      "flock",
      `if [ "$*" = "-n 7" ]; then
  one=$(readlink /proc/$$/fd/7)
  one=\${one##*/.created-}
  [ ! -f "$R/at-work-\${one%.lock}" ]
else [ ! -f "$R/locked" ]; fi`,
    );
    this.shim("curl", 'echo "curl" >> "$R/events"');
    this.shim(
      "docker",
      `case "$1" in
  ps)
    for a do case "$a" in label=com.docker.compose.service=*) w=\${a#*service=} ;; esac; done
    case "$*" in *oneoff=False*) ;; *) exit 9 ;; esac
    if [ -f "$R/on/app/$w" ]; then echo "$w"; fi ;;
  inspect)
    for a do id="$a"; done
    read -r up code < "$R/on/app/$id"
    if [ "$up" -gt 0 ]; then echo "true 0"; else echo "false $code"; fi ;;
  rm) echo "rm $3" >> "$R/events" ;;
  stats) echo "$(cat "$R/web-cpu")% 30%" ;;
  run)
    if [ -f "$R/meanwhile.sh" ]; then sh "$R/meanwhile.sh"; fi
    if [ -f "$R/decision" ]; then cat "$R/decision"; else tee "$R/request" | '${posix(process.execPath)}' '${this.root.replaceAll("\\", "/")}/bundle.mjs'; fi ;;
  compose)
    for a do last="$a"; done
    case " $* " in
      *" run "*)
        echo "backlog $last" >> "$R/events"
        cp "$7" "$R/override.json"
        sh "$R/backlog/$last.sh" ;;
      *" stop "*) echo "stop app $last" >> "$R/events" ;;
      *" up "*)
        echo "start app $last" >> "$R/events"
        if [ -f "$R/wont-start" ]; then exit 1; fi
        echo "1 0" > "$R/on/app/$last" ;;
      *" ps "*) echo web-id ;;
    esac ;;
esac`,
    );
    const servers = [...(this.desired.workers?.servers ?? []), ...this.web];
    if (this.pool) this.createdCopies();
    // A copy on demand runs from its start to its stop; the other tests say themselves what runs.
    const keep = (running: boolean) => (this.pool ? `; echo ${running} > "$R/$s"` : "");
    this.shim(
      "ssh",
      `case " $* " in *" -n "*) ;; *) cat > /dev/null ;; esac
for a do case "$a" in deploy@*) to=\${a#deploy@} ;; esac; cmd="$a"; done
case "$to" in ${servers.map((s) => `${s.address}) s=${s.name} ;;`).join(" ")} *) exit 9 ;; esac
if [ -f "$R/asked-ssh" ]; then echo "ssh $s \${cmd%% *}" >> "$R/asked-ssh"; fi
if [ -f "$R/silent-$s" ]; then exit 255; fi
case "$cmd" in
  status) printf '{"app":"shop","running":%s}\\n' "$(cat "$R/$s")"; exit ;;
  stats) printf '{"app":"shop","running":true,"cpuPercent":%s,"memoryPercent":30}\\n' "${this.pool ? '$(cat "$R/web-cpu")' : "50"}"; exit ;;
esac
w=\${cmd#* }
# A deploy at work there: "busy-<server>" holds how often it still says so.
case "$cmd" in start* | worker-start*)
  if [ ${this.pool ? "yes" : "no"} = yes ]; then echo "$cmd by ssh on $s" >> "$R/events"; exit 2; fi ;;
esac
case "$cmd" in start* | worker-start* | worker-stop*)
  if [ -f "$R/busy-$s" ]; then
    echo "busy $s" >> "$R/events"
    left=$(cat "$R/busy-$s")
    if [ "$left" -gt 1 ]; then echo $((left - 1)) > "$R/busy-$s"; else rm "$R/busy-$s"; fi
    printf '{"app":"shop","worker":"%s","action":"busy"}\\n' "$w"
    exit 75
  fi ;;
esac
case "$cmd" in start* | worker-st[ao][rp]*) if [ -f "$R/refuse-$s" ]; then cat "$R/refuse-$s" >&2; exit 2; fi ;; esac
case "$cmd" in
  "start ${IMAGE}") echo "start $s" >> "$R/events"${keep(true)} ;;
  stop) echo "stop $s" >> "$R/events"${keep(false)} ;;
  worker-status*)
    if [ -f "$R/on/$s/$w" ]; then read -r up code < "$R/on/$s/$w"; else up=0 code=null; fi
    printf '{"app":"shop","worker":"%s","containers":1,"running":%s,"exitCode":%s}\\n' "$w" "$up" "$code" ;;
  worker-start*) echo "start $s $w" >> "$R/events"; mkdir -p "$R/on/$s"; echo "1 0" > "$R/on/$s/$w" ;;
  worker-stop*)
    echo "stop $s $w" >> "$R/events"
    if [ -f "$R/stops-at-once" ]; then echo "0 0" > "$R/on/$s/$w"; fi ;;
  *) exit 2 ;;
esac`,
    );
  }

  /**
   * What `./created-copies` says and does here. A copy is on `app`'s release once it was started
   * (`stamped-<server>`), and another one is given up after three silent minutes. `found-<server>`
   * says something else of it. `start` ends with 3 while `unprepared-<server>` is there, and with 4 and
   * the text of `broken-<server>`.
   */
  private createdCopies(): void {
    const scaled = this.desired.workers?.policy.workers ?? [];
    const works = scaled.flatMap((w) => w.copies.map((name) => `${name}) w=${w.worker} ;;`));
    this.write(
      "created-copies.sh",
      `R='${posix(this.root)}'
C="$R/apps/$1/.controllers"
now=$(cat "$R/now")
case "$2" in
  round)
    echo "round $3" >> "$R/rounds"
    if [ -f "$R/in-round.sh" ]; then sh "$R/in-round.sh"; fi
    { echo "round $now"
      sed '1d; $d' "$C/pool.slots" 2>/dev/null | while read -r s state id rest; do
        case "$state" in ready | spare | down) ;; *) continue ;; esac
        up=$(cat "$R/$s" 2>/dev/null || echo false)
        for on in "$R/on/$s"/*; do if [ -f "$on" ] && [ "$(cut -d ' ' -f 1 "$on")" -gt 0 ]; then up=true; fi; done
        if [ -f "$R/found-$s" ]; then v=$(cat "$R/found-$s")
        elif [ ! -f "$R/silent-$s" ]; then
          rm -f "$R/mute-$s"
          if [ "$up" = true ]; then v=current; else v=stopped; fi
        elif [ -f "$R/stamped-$s" ]; then v=silent
        else
          [ -f "$R/mute-$s" ] || echo "$now" > "$R/mute-$s"
          v=silent
          if [ $((now - $(cat "$R/mute-$s"))) -ge 180 ]; then v=gone; fi
        fi
        echo "$s $id $v"
      done
      echo end
    } > "$C/created.round" ;;
  start)
    s=$3 w=""
    case "$s" in ${works.join(" ")} esac
    if [ -f "$R/busy-$s" ]; then
      echo "busy $s" >> "$R/events"
      left=$(cat "$R/busy-$s")
      if [ "$left" -gt 1 ]; then echo $((left - 1)) > "$R/busy-$s"; else rm "$R/busy-$s"; fi
      exit 75
    fi
    if [ -f "$R/refuse-$s" ]; then exit 1; fi
    if [ -f "$R/unprepared-$s" ]; then echo "unprepared $s" >> "$R/events"; exit 3; fi
    if [ -f "$R/broken-$s" ]; then cat "$R/broken-$s"; exit 4; fi
    echo "start $s\${w:+ $w}" >> "$R/events"
    : > "$R/stamped-$s"
    if [ -n "$w" ]; then mkdir -p "$R/on/$s"; echo "1 0" > "$R/on/$s/$w"; else echo true > "$R/$s"; fi ;;
esac
`,
    );
  }

  /** One run of the timer, `at` seconds after the first; returns the events it added. */
  run(at: number, expectStatus = 0): string[] {
    this.write("now", `${T0 + at}\n`);
    const before = this.events.length;
    const recipe = this.read("apps/shop/.controllers/autoscale.json");
    const res = spawnSync("sh", [posix(join(this.root, "autoscale.sh"))], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${posix(join(this.root, "bin"))}:${process.env.PATH ?? ""}`,
        INVOCATION_ID: `run-${at}`,
        OPSCREW_APP: "shop",
        OPSCREW_APPS_DIR: posix(join(this.root, "apps")),
        OPSCREW_UNLOCKED_DIR: posix(join(this.root, "unlocked")),
        OPSCREW_DECISION_BUNDLE: posix(join(this.root, "bundle.mjs")),
        OPSCREW_RECIPE_SHA256: sha256Hex(recipe),
        OPSCREW_BUNDLE_SHA256: CONTROLLER_DECISION_SHA256,
        OPSCREW_COPY_KEY_SHA256: this.desired.copyKeySha256,
        OPSCREW_NODE_IMAGE: NODE_IMAGE,
        OPSCREW_BOOT_ID_FILE: posix(join(this.root, "boot_id")),
        ...(this.pool
          ? {
              OPSCREW_POOL: "yes",
              OPSCREW_CREATED_COPIES: posix(join(this.root, "created-copies.sh")),
            }
          : {}),
      },
    });
    expect({ status: res.status, stderr: res.stderr, stdout: res.stdout }).toEqual({
      status: expectStatus,
      stderr: "",
      stdout: "",
    });
    // A stop on `app` is sent in the background.
    return this.events
      .slice(before)
      .filter((e) => !e.startsWith("backlog ") && !e.startsWith("rm ") && !e.startsWith("sleep "));
  }

  /** Every file under the app's folder, as one text. */
  everything(dir = join(this.root, "apps")): string {
    return readdirSync(dir)
      .map((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? this.everything(path) : readFileSync(path, "utf8");
      })
      .join("\n");
  }
}
