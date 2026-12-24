// Feature 100 (T10006): the controller scales workers on their backlog, against a fake Docker and SSH.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { CONTROLLER_DECISION_SCRIPT, CONTROLLER_DECISION_SHA256 } from "@opscrew/controllers";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { applyApproved, provision, SH_AVAILABLE, shSyntax } from "./__fixtures__/helpers";
import {
  AUTOSCALE_SCRIPT_VERSION,
  AUTOSCALE_WORKERS_SCRIPT_VERSION,
  autoscaleRecipeText,
  autoscaleServiceDropInText,
  autoscaleStep,
  autoscaleStepScripts,
  FINISHING_COPIES_REL,
  parseAutoscaleFacts,
  planAutoscale,
  renderAutoscaleScript,
} from "./autoscale";
import { ALERT_LINE, backlogOverride } from "./autoscale-workers";
import { CHECK_KEY_COMMAND } from "./constants";
import { COPY_CONTROL_KNOWN_HOSTS_REL, COPY_CONTROL_PRIVATE_KEY_REL } from "./copy-control";
import {
  type DesiredAutoscale,
  DesiredAutoscaleSchema,
  type DesiredWebAutoscale,
  DesiredWorkerScalingSchema,
  type PlanCopies,
} from "./types";

const NODE_IMAGE = `node:24-alpine@sha256:${"1".repeat(64)}`;
const IMAGE = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;

const WEB: DesiredWebAutoscale = {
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

interface Entry {
  worker?: string;
  copies?: string[];
  minCopies?: number;
  cooldownSeconds?: number;
  sustainedSeconds?: number;
  allowScaleInRemoval?: boolean;
}

function workersOf(entries: Entry[] = [{}], monthlyTotal = 20) {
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

function workersOnly(entries?: Entry[], monthlyTotal?: number): DesiredAutoscale {
  return DesiredAutoscaleSchema.parse({
    environment: "prod",
    copyKeySha256: "e".repeat(64),
    nodeImage: NODE_IMAGE,
    workers: workersOf(entries, monthlyTotal),
  });
}

function posix(p: string): string {
  const flat = p.replaceAll("\\", "/");
  return /^[A-Za-z]:\//.test(flat) ? `/${flat[0]?.toLowerCase()}${flat.slice(2)}` : flat;
}

const T0 = 1_760_000_000;

/** The app's server with its copies: `on/<server>/<worker>` holds `<up> <exit code>`. */
class Fleet {
  private constructor(
    readonly root: string,
    readonly desired: DesiredAutoscale,
  ) {}

  static async create(desired: DesiredAutoscale): Promise<Fleet> {
    const fleet = new Fleet(await tempDir("opscrew-workers-"), desired);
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
    this.write("autoscale.sh", renderAutoscaleScript({ workers: true }));
    this.write("bundle.mjs", CONTROLLER_DECISION_SCRIPT);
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
    this.write("web-2", "false\n");
    this.shim(
      "date",
      `case "$*" in "-u +%s") exec /usr/bin/date "$@" ;; *+*%s) echo "2026-10-12T10:00:00Z $(cat "$R/now")" ;; *) exec /usr/bin/date "$@" ;; esac`,
    );
    this.shim("sleep", 'echo "sleep $1" >> "$R/events"');
    this.shim("flock", '[ ! -f "$R/locked" ]');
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
  run) if [ -f "$R/decision" ]; then cat "$R/decision"; else tee "$R/request" | '${posix(process.execPath)}' '${this.root.replaceAll("\\", "/")}/bundle.mjs'; fi ;;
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
    const servers = [
      ...(this.desired.workers?.servers ?? []),
      { name: "web-2", address: "10.99.0.12" },
    ];
    this.shim(
      "ssh",
      `case " $* " in *" -n "*) ;; *) cat > /dev/null ;; esac
for a do case "$a" in deploy@*) to=\${a#deploy@} ;; esac; cmd="$a"; done
case "$to" in ${servers.map((s) => `${s.address}) s=${s.name} ;;`).join(" ")} *) exit 9 ;; esac
if [ -f "$R/silent-$s" ]; then exit 255; fi
case "$cmd" in
  status) printf '{"app":"shop","running":%s}\\n' "$(cat "$R/web-2")"; exit ;;
  stats) echo '{"app":"shop","running":true,"cpuPercent":50,"memoryPercent":30}'; exit ;;
esac
w=\${cmd#* }
# A deploy at work there: "busy-<server>" holds how often it still says so.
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
  "start ${IMAGE}") echo "start web-2" >> "$R/events" ;;
  stop) echo "stop web-2" >> "$R/events" ;;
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

describe("a plan without scaled workers", () => {
  it("renders a controller without any worker's part, and its recipe and drop-in as before, byte for byte", () => {
    const script = renderAutoscaleScript();
    expect(script).toContain(`version ${AUTOSCALE_SCRIPT_VERSION}\n`);
    expect(script).not.toContain("worker-");
    expect(script).not.toContain("active-workers");
    // Hashes from before feature 100.
    const before = {
      ...WEB,
      triggers: [
        {
          metric: "cpu_percent" as const,
          scaleOutAbove: 70,
          scaleInBelow: 25,
          sustainedSeconds: 180,
        },
      ],
      drainSeconds: 30,
    };
    expect(sha256Hex(autoscaleRecipeText("shop", before))).toBe(
      "fcf12f2278cbdb4455308cb3baf1cf51ecc0726f2db156cdebb206cc3bfd8403",
    );
    expect(
      sha256Hex(
        autoscaleServiceDropInText({
          app: "shop",
          recipeSha256: "a".repeat(64),
          bundleSha256: "b".repeat(64),
          copyKeySha256: "c".repeat(64),
          nodeImage: NODE_IMAGE,
        }),
      ),
    ).toBe("0f605d437f07725e7fddf3a2f9bed44759a3ebcd681554340487230d256e26b7");
    expect(autoscaleStep(undefined, "shop", WEB)?.params).not.toHaveProperty("workersJson");
  });
});

it("takes the same autoscale actions for alerts as the check that reads the log", () => {
  const read = /act ~ \/\^\(([a-z|-]+)\)\$\//.exec(CHECK_KEY_COMMAND)?.[1]?.split("|") ?? [];
  const closed = [...ALERT_LINE.matchAll(/"action":"([a-z-]+)"/g)].map((match) => match[1]);
  // The other actions are the crash-loop controller's.
  expect(closed.sort()).toEqual(read.filter((a) => /^(refused-|recipe-)/.test(a)).sort());
  expect(closed).toHaveLength(3);
});

describe("the install step with workers", () => {
  it.skipIf(!SH_AVAILABLE)("is valid shell, for only workers and beside the web copies", () => {
    expect(shSyntax(renderAutoscaleScript({ workers: true }))).toEqual({ ok: true, stderr: "" });
    for (const desired of [workersOnly(), { ...WEB, workers: workersOf() }]) {
      const step = planAutoscale({ app: "shop", desired }).steps[0];
      if (step === undefined) throw new Error("no step");
      expect(step.title).toContain("worker mailer 1..2");
      expect(step.params).toMatchObject({ scriptVersion: AUTOSCALE_WORKERS_SCRIPT_VERSION });
      const scripts = autoscaleStepScripts(step);
      for (const script of [scripts.check, scripts.apply, scripts.verify]) {
        expect(shSyntax(script)).toEqual({ ok: true, stderr: "" });
      }
      const files = (scripts.payload ?? "").split("\n").map((l) => Buffer.from(l, "base64"));
      const recipe = files[6]?.toString("utf8");
      expect(recipe).toBe(autoscaleRecipeText("shop", desired));
      expect(sha256Hex(recipe ?? "")).toBe(step.params.recipeSha256);
      // A stop sent on `app` outlives the run that sent it.
      expect(files[4]?.toString("utf8")).toContain("\nKillMode=process\n");
    }
  });

  it("changes the approved hash with every bound, and refuses a step changed afterwards", () => {
    const hash = (e: Entry) =>
      planAutoscale({ app: "shop", desired: workersOnly([e]) }).steps[0]?.params.recipeSha256;
    const hashes = [{}, { minCopies: 0 }, { cooldownSeconds: 600 }, { copies: ["w-3"] }].map(hash);
    expect(new Set(hashes).size).toBe(hashes.length);
    const step = planAutoscale({ app: "shop", desired: workersOnly() }).steps[0];
    if (step === undefined) throw new Error("no step");
    const workersJson = String(step.params.workersJson).replace('"minCopies":1', '"minCopies":0');
    expect(() =>
      autoscaleStepScripts({ ...step, params: { ...step.params, workersJson } }),
    ).toThrow(/recipe SHA-256/);
  });

  it("lets the same CLI put the web-only controller back, but no older one over a newer", () => {
    const facts = (version: number) =>
      parseAutoscaleFacts(`version ${version}\nscript 755 root ${"9".repeat(64)}`);
    expect(autoscaleStep(facts(AUTOSCALE_WORKERS_SCRIPT_VERSION), "shop", WEB)?.state).toBe(
      "change",
    );
    expect(autoscaleStep(facts(AUTOSCALE_WORKERS_SCRIPT_VERSION + 1), "shop", WEB)?.state).toBe(
      "blocked",
    );
  });

  it("hands on what the script says it left undone", async () => {
    const fake = new FakeHost();
    await provision(fake);
    const run = fake.run.bind(fake);
    let exitCode = 0;
    fake.run = async (command, options) => {
      const script = /# opscrew-host: (autoscale\.install\.\w+)/.exec(command)?.[1];
      if (script === undefined) return run(command, options);
      const stdout = script.endsWith("check")
        ? "state=change\n"
        : script.endsWith("apply")
          ? "opscrew.note=Worker x wasn't started.\nother\n"
          : "";
      return { stdout, stderr: "", exitCode: script.endsWith("apply") ? exitCode : 0 };
    };
    const plan = planAutoscale({ app: "shop", desired: workersOnly() });
    expect(await applyApproved(fake, plan)).toMatchObject({
      applied: ["autoscale"],
      notes: ["Worker x wasn't started."],
    });
    // Also when a later part of the same step fails.
    exitCode = 1;
    await expect(applyApproved(fake, plan)).rejects.toMatchObject({
      name: "HostApplyError",
      notes: ["Worker x wasn't started."],
    });
  });

  it("keeps no log of what a backlog command prints", () => {
    const run = workersOf().runs[0];
    if (run === undefined) throw new Error("no run");
    expect(JSON.parse(backlogOverride({ ...run, entrypoint: ["/launcher"] }))).toEqual({
      services: {
        mailer: { entrypoint: ["/launcher"], command: run.command, logging: { driver: "none" } },
      },
    });
  });
});

const SLOW = 900_000;

/** Where the install step starts to write root-owned files. */
const INSTALL_WRITES = 'write_b64 "$SCRIPT" 0755';

const NOT_DEPLOYED =
  "The plan has no copy of worker mailer on w-2, and there was none to stop: the app isn't deployed there.";

/** Runs the autoscale step's apply script up to `until`: the part before its root-owned files. */
function applyPart(
  fleet: Fleet,
  desired: DesiredAutoscale | undefined,
  until: string,
  expectStatus = 0,
  planCopies?: PlanCopies,
): { events: string[]; notes: string[]; stderr: string } {
  fleet.shim(
    "systemctl",
    'case "$1" in is-*) [ -f "$R/timer-active" ] ;; *) echo "$*" >> "$R/systemctl" ;; esac',
  );
  const [step] = planAutoscale({
    app: "shop",
    desired,
    remove: desired === undefined,
    planCopies,
    facts: parseAutoscaleFacts(
      `version ${AUTOSCALE_WORKERS_SCRIPT_VERSION}\napp shop\napp shop recipe 644 root ${"9".repeat(64)}`,
    ),
  }).steps;
  if (step === undefined) throw new Error("no step");
  const script = autoscaleStepScripts(step).apply.replaceAll(
    "'/srv/apps",
    `'${posix(join(fleet.root, "apps"))}`,
  );
  const end = script.indexOf(until);
  expect(end).toBeGreaterThan(0);
  const path = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  expect(script).toContain(path);
  const before = fleet.events.length;
  const recipe = desired && Buffer.from(autoscaleRecipeText("shop", desired)).toString("base64");
  const res = spawnSync("sh", ["-s"], {
    input: script
      .slice(0, end)
      // Of the files it writes as root, only the recipe is there afterwards.
      .replace(
        /^write_b64 "\$RECIPE_FILE".*$/m,
        'printf %s "$RECIPE_B64" | base64 -d > "$RECIPE_FILE"',
      )
      .replace(/^ *write_b64 .*$/gm, ":")
      .replace(path, `PATH='${posix(join(fleet.root, "bin"))}':/usr/bin:/bin`)
      .replace(/^IFS= read -r RECIPE_B64$/m, `RECIPE_B64='${recipe}'`)
      .replace(/^IFS= read -r .*$/gm, "")
      .replace(/^install -d .*$/gm, ""),
    encoding: "utf8",
    env: { ...process.env, OPSCREW_UNLOCKED_DIR: posix(join(fleet.root, "unlocked")) },
  });
  expect({ status: res.status, stderr: expectStatus === 0 ? res.stderr : "" }).toEqual({
    status: expectStatus,
    stderr: "",
  });
  return {
    events: fleet.events.slice(before),
    notes: [...res.stdout.matchAll(/^opscrew\.note=(.+)$/gm)].map((match) => match[1] ?? ""),
    stderr: res.stderr,
  };
}

describe.skipIf(!SH_AVAILABLE)("the controller's run with workers", () => {
  it(
    "starts one copy once the queue is long enough for long enough, and never touches the edge",
    async () => {
      const fleet = await Fleet.create(workersOnly([{ sustainedSeconds: 60 }]));
      fleet.set("app", "mailer", 1);
      fleet.backlog("mailer", "echo 25");
      expect(fleet.run(0)).toEqual([]);
      expect(fleet.active()).toEqual(["app"]);
      expect(fleet.actions).toEqual([]);
      expect(fleet.state).toMatchObject({
        armed: true,
        workers: [{ worker: "mailer", activeCopies: ["app"], backlog: 25, side: "high" }],
      });
      expect(fleet.state).not.toHaveProperty("activeStatelessCopies");
      expect(JSON.parse(fleet.read("override.json")).services.mailer.logging).toEqual({
        driver: "none",
      });

      expect(fleet.run(60)).toEqual(["start w-2 mailer"]);
      expect(fleet.active()).toEqual(["app", "w-2"]);
      expect(fleet.actions).toMatchObject([
        { action: "scale-out", copies: ["app", "w-2"], holder: "run-60:mailer" },
      ]);
      // At its maximum: nothing more, however long the queue.
      expect(fleet.run(1000)).toEqual([]);
      expect(fleet.run(1060)).toEqual([]);
      expect(fleet.actions).toHaveLength(1);
      // The reading's container is removed before and after each reading.
      expect(fleet.events.filter((e) => e === "rm opscrew-backlog-shop-mailer")).toHaveLength(8);
    },
    SLOW,
  );

  it(
    "never scales on a reading that isn't one plain number, and writes nothing of it anywhere",
    async () => {
      const secret = fakeSecret("github-pat");
      const fleet = await Fleet.create(workersOnly());
      fleet.set("app", "mailer", 1);
      const bad = [
        `echo "${secret}"`,
        `echo 25; echo "${secret}" >&2; exit 1`,
        `echo "25 ${secret}"`,
        "echo 25; echo 26",
        "echo -5",
        "echo 1e3",
        "echo 007",
        ":",
        "printf '25%0100d' 0",
        "echo 12345678901",
        "/usr/bin/sleep 20; echo 25",
      ];
      bad.forEach((script, i) => {
        fleet.backlog("mailer", script);
        expect([script, fleet.run(i * 10)]).toEqual([script, []]);
        expect(fleet.state.workers[0]).not.toHaveProperty("backlog");
      });
      expect(fleet.actions).toEqual([]);
      // Alerted once it has lasted longer than the cooldown, and only once.
      fleet.backlog("mailer", bad[0] ?? "");
      fleet.run(300);
      fleet.run(360);
      expect(fleet.actions).toMatchObject([{ action: "refused-state", alertOwner: true }]);
      expect(fleet.everything()).not.toContain(secret);
      expect(fleet.everything()).not.toContain(secret.slice(0, 12));

      // A good one again closes the alert, and starts timing from there.
      fleet.backlog("mailer", "echo 5");
      fleet.run(420);
      expect(fleet.actions.at(-1)).toMatchObject({ action: "resumed" });
      expect(fleet.actions.at(-1)).not.toHaveProperty("alertOwner");
    },
    SLOW,
  );

  it(
    "stops a copy over several runs: sends the stop, waits for its job, then says how it ended",
    async () => {
      const fleet = await Fleet.create(workersOnly());
      fleet.set("app", "mailer", 1);
      fleet.set("w-2", "mailer", 1);
      fleet.backlog("mailer", "echo 0");
      // No list yet: its server hears that the copy counts, then takes the stop.
      expect(fleet.run(0)).toEqual(["start w-2 mailer", "stop w-2 mailer"]);
      expect(fleet.active()).toEqual(["app"]);
      expect(fleet.state.workers[0]).toMatchObject({ activeCopies: ["app"], draining: "w-2" });
      expect(fleet.actions).toMatchObject([{ action: "scale-in", copies: ["app"] }]);

      // Still on its job: no second stop, and no other change, even with a long queue.
      fleet.backlog("mailer", "echo 99");
      expect(fleet.run(60)).toEqual([]);
      expect(fleet.state.workers[0]).toMatchObject({ draining: "w-2" });
      // Past its grace period it is sent again, and the owner hears of it.
      expect(fleet.run(120)).toEqual(["stop w-2 mailer"]);
      expect(fleet.actions.at(-1)).toMatchObject({ action: "refused-state", alertOwner: true });

      fleet.set("w-2", "mailer", 0, 137);
      expect(fleet.run(180)).toEqual([]);
      expect(fleet.state.workers[0]).not.toHaveProperty("draining");
      expect(fleet.actions.at(-1)).toMatchObject({ action: "drained" });
      expect(String(fleet.actions.at(-1)?.reason)).toContain("still busy after its grace period");
      // Free again: the queue starts it after the cooldown.
      expect(fleet.run(300)).toEqual(["start w-2 mailer"]);
    },
    SLOW,
  );

  it(
    "with minCopies 0 stops app's copy too, still reads, and starts it on the first job",
    async () => {
      const fleet = await Fleet.create(workersOnly([{ minCopies: 0, cooldownSeconds: 3600 }]));
      fleet.set("app", "mailer", 1);
      fleet.backlog("mailer", "echo 0");
      fleet.run(0);
      for (let i = 0; i < 100 && !fleet.events.includes("stop app mailer"); i++) {
        await new Promise((done) => setTimeout(done, 200));
      }
      expect(fleet.events).toContain("stop app mailer");
      expect(fleet.active()).toEqual([]);
      fleet.set("app", "mailer", 0, 0);
      expect(fleet.run(60)).toEqual([]);
      expect(fleet.actions.at(-1)).toMatchObject({ action: "drained", copies: [] });
      // The cooldown its stop left doesn't hold back the first copy; a failed start's does.
      fleet.backlog("mailer", "echo 1");
      fleet.write("wont-start", "");
      expect(fleet.run(120)).toEqual(["start app mailer"]);
      expect(fleet.active()).toEqual([]);
      rmSync(join(fleet.root, "wont-start"));
      expect(fleet.run(180)).toEqual([]);
      // Its alert stays until the next attempt.
      expect(fleet.actions.at(-1)).toMatchObject({ action: "refused-state", alertOwner: true });
      expect(fleet.run(3720)).toEqual(["start app mailer"]);
      expect(fleet.active()).toEqual(["app"]);
    },
    SLOW,
  );

  it(
    "changes nothing while a server doesn't answer, alerts after the cooldown, and goes on alone for others",
    async () => {
      const fleet = await Fleet.create(
        workersOnly([{}, { worker: "reports", copies: ["r-2"], cooldownSeconds: 60 }]),
      );
      for (const worker of ["mailer", "reports"]) {
        fleet.set("app", worker, 1);
        fleet.backlog(worker, "echo 50");
      }
      fleet.write("silent-w-2", "");
      expect(fleet.run(0)).toEqual(["start r-2 reports"]);
      expect(fleet.active("mailer")).toBeUndefined();
      // It says what it saw, and which server it couldn't see.
      expect(fleet.state.workers[0]).toMatchObject({ activeCopies: ["app"], silent: "w-2" });
      expect(fleet.state.workers[1]).not.toHaveProperty("silent");
      expect(fleet.run(300)).toEqual([]);
      expect(fleet.actions.at(-1)).toMatchObject({ action: "refused-state", alertOwner: true });
      expect(String(fleet.actions.at(-1)?.reason)).toContain("w-2 doesn't answer");
      // The other worker's change doesn't hide the open alert.
      fleet.backlog("reports", "echo 0");
      expect(fleet.run(360)).toEqual(["stop r-2 reports"]);
      expect(fleet.actions.slice(-2)).toMatchObject([
        { action: "scale-in" },
        { action: "refused-state", alertOwner: true, holder: "run-360:mailer" },
      ]);
      rmSync(join(fleet.root, "silent-w-2"));
      expect(fleet.run(420)).toEqual(["start w-2 mailer"]);
      expect(fleet.state.workers[0]).not.toHaveProperty("silent");
    },
    SLOW,
  );

  it(
    "takes turns with the web copies: one change per run, and the worker after a web change",
    async () => {
      const fleet = await Fleet.create({ ...WEB, workers: workersOf() });
      fleet.set("app", "mailer", 1);
      fleet.backlog("mailer", "echo 50");
      fleet.write("web-cpu", "95\n");
      expect(fleet.run(0)).toEqual(["start web-2", "curl", "edge upstreams"]);
      expect(fleet.state).toMatchObject({
        activeStatelessCopies: ["web-2"],
        workers: [{ worker: "mailer", activeCopies: ["app"] }],
      });
      fleet.write("web-2", "true\n");
      expect(fleet.run(300)).toEqual(["start w-2 mailer"]);
      expect(fleet.state).toMatchObject({
        activeStatelessCopies: ["web-2"],
        lastScaleAtMs: T0 * 1000,
        workers: [{ worker: "mailer", activeCopies: ["app", "w-2"] }],
      });
      // A web copy that doesn't answer stops only the web's part.
      fleet.write("silent-web-2", "");
      fleet.backlog("mailer", "echo 0");
      expect(fleet.run(600)).toEqual(["stop w-2 mailer"]);
      expect(fleet.actions.map((a) => a.action)).toEqual([
        "scale-out",
        "scale-out",
        "refused-state",
        "scale-in",
      ]);
    },
    SLOW,
  );

  it(
    "refuses a decision outside the recipe, two at once, and a cost above the cap",
    async () => {
      const fleet = await Fleet.create(workersOnly([{ allowScaleInRemoval: false }]));
      fleet.set("app", "mailer", 1);
      fleet.backlog("mailer", "echo 5");
      const answers = [
        { action: "scale-out", worker: "mailer", ensureCopy: "db-1", reason: "x" },
        { action: "scale-out", worker: "mailer", ensureCopy: "app", reason: "x" },
        { action: "scale-in", worker: "mailer", removeCopy: "app", reason: "x" },
      ];
      answers.forEach((answer, i) => {
        fleet.write("decision", `${JSON.stringify(answer)}\n`);
        expect([answer, fleet.run(i * 60)]).toEqual([answer, []]);
        expect(fleet.actions).toHaveLength(i + 1);
        expect(fleet.actions.at(-1)).toMatchObject({ action: "refused-state", alertOwner: true });
      });
      const two = { action: "scale-out", worker: "mailer", ensureCopy: "w-2", reason: "x" };
      fleet.write("decision", `${JSON.stringify(two)}\n${JSON.stringify(two)}\n`);
      expect(fleet.run(240, 1)).toEqual([]);

      const dear = await Fleet.create(workersOnly([{}], 60));
      dear.set("app", "mailer", 1);
      dear.backlog("mailer", "echo 50");
      expect(dear.run(0)).toEqual([]);
      expect(dear.run(60)).toEqual([]);
      expect(dear.actions).toMatchObject([{ action: "refused-budget", alertOwner: true }]);
    },
    SLOW,
  );

  it(
    "decides nothing after a release that came during the reading, under a deploy's lock, or while stopped",
    async () => {
      const fleet = await Fleet.create(workersOnly());
      fleet.set("app", "mailer", 1);
      const env = posix(join(fleet.root, "apps/shop/.env"));
      fleet.backlog("mailer", `echo "APP_IMAGE=other@sha256:1" > '${env}'; echo 50`);
      expect(fleet.run(0)).toEqual([]);
      expect(fleet.read("apps/shop/.controllers/autoscale.state.json")).toBe("");
      fleet.backlog("mailer", "echo 50");
      fleet.write("locked", "");
      expect(fleet.run(60)).toEqual([]);
      rmSync(join(fleet.root, "locked"));
      fleet.write("apps/shop/.stopped", "{}");
      const before = fleet.events.length;
      expect(fleet.run(120)).toEqual([]);
      expect(fleet.events).toHaveLength(before);
      rmSync(join(fleet.root, "apps/shop/.stopped"));
      // A copy that won't start: said, tried again only after the cooldown.
      fleet.set("app", "mailer", 0, 1);
      fleet.write("wont-start", "");
      expect(fleet.run(180)).toEqual(["start app mailer"]);
      expect(fleet.actions).toMatchObject([{ action: "refused-state", alertOwner: true }]);
      expect(fleet.run(240)).toEqual([]);
    },
    SLOW,
  );

  it(
    "neither reads nor changes anything while the app is held, its data is locked or its deploys are paused",
    async () => {
      const holds = [
        { file: "apps/shop/.snapshots/.held", text: "restore\n" },
        { file: "apps/shop/.move.waiting", text: "switching\n" },
        { file: "apps/shop/.crypt/header", text: "x\n" },
        { file: "apps/shop/.controllers/paused", text: "{}\n" },
      ];
      for (const { file, text } of holds) {
        const fleet = await Fleet.create(workersOnly());
        fleet.set("app", "mailer", 1);
        fleet.backlog("mailer", "echo 50");
        fleet.write(file, text);
        expect([file, fleet.run(0), fleet.events]).toEqual([file, [], []]);
        rmSync(join(fleet.root, file.replace("/header", "")), { recursive: true });

        // It comes while the reading runs, so only the check under the lock sees it.
        const path = posix(join(fleet.root, file));
        fleet.backlog(
          "mailer",
          `mkdir -p "$(dirname '${path}')"; printf '%s' '${text.trim()}' > '${path}'; echo 50`,
        );
        expect([file, fleet.run(60)]).toEqual([file, []]);
        expect(fleet.events).toContain("backlog mailer");
        expect(fleet.read("apps/shop/.controllers/autoscale.state.json")).toBe("");
        expect(fleet.actions).toEqual([]);

        // Over: a finished move's file stays behind, and unlocked data is marked so.
        fleet.backlog("mailer", "echo 50");
        if (file.endsWith("waiting")) fleet.write(file, "copied\n");
        else if (file.includes(".crypt")) fleet.write("unlocked/shop", "");
        else rmSync(join(fleet.root, file));
        expect([file, fleet.run(120)]).toEqual([file, ["start w-2 mailer"]]);
      }
    },
    SLOW,
  );

  it(
    "asks a server where a deploy is at work again in the next run, without an alert or a cooldown",
    async () => {
      const fleet = await Fleet.create(workersOnly([{ sustainedSeconds: 60 }]));
      fleet.set("app", "mailer", 1);
      fleet.backlog("mailer", "echo 50");
      expect(fleet.run(0)).toEqual([]);
      fleet.write("busy-w-2", "1\n");
      expect(fleet.run(60)).toEqual(["busy w-2"]);
      expect(fleet.state.workers[0]).toMatchObject({ activeCopies: ["app"], side: "high" });
      expect(fleet.state.workers[0]).not.toHaveProperty("scaledAtMs");
      expect(fleet.run(120)).toEqual(["start w-2 mailer"]);

      fleet.backlog("mailer", "echo 0");
      expect(fleet.run(500)).toEqual([]);
      fleet.write("busy-w-2", "1\n");
      expect(fleet.run(560)).toEqual(["busy w-2"]);
      expect(fleet.active()).toEqual(["app", "w-2"]);
      expect(fleet.state.workers[0]).toMatchObject({ activeCopies: ["app", "w-2"], side: "low" });
      expect(fleet.state.workers[0]).not.toHaveProperty("draining");
      expect(fleet.run(620)).toEqual(["stop w-2 mailer"]);
      expect(fleet.actions.map((a) => a.action)).toEqual(["scale-out", "scale-in"]);

      // A stop that is due to be sent again waits for the deploy too.
      fleet.write("busy-w-2", "1\n");
      expect(fleet.run(800)).toEqual(["busy w-2"]);
      expect(fleet.actions).toHaveLength(2);
      expect(fleet.run(860)).toEqual(["stop w-2 mailer"]);
      expect(fleet.actions).toHaveLength(3);
    },
    SLOW,
  );

  it(
    "tells a copy's server again until it knows that someone started the copy",
    async () => {
      const fleet = await Fleet.create(workersOnly());
      fleet.set("app", "mailer", 1);
      fleet.backlog("mailer", "echo 5");
      expect(fleet.run(0)).toEqual([]);
      fleet.set("w-2", "mailer", 1);
      fleet.write("busy-w-2", "1\n");
      expect(fleet.run(60)).toEqual(["busy w-2"]);
      // It runs, so it counts; the list a deploy reads waits for its server.
      expect(fleet.state.workers[0]).toMatchObject({ activeCopies: ["app", "w-2"] });
      expect(fleet.active()).toEqual(["app"]);
      expect(fleet.run(120)).toEqual(["start w-2 mailer"]);
      expect(fleet.active()).toEqual(["app", "w-2"]);
      expect(fleet.run(180)).toEqual([]);
    },
    SLOW,
  );

  it(
    "tells every running copy's server in the first run without a list, and lists only those that know",
    async () => {
      const fleet = await Fleet.create(
        workersOnly([{ copies: ["w-2", "w-3"], cooldownSeconds: 60 }]),
      );
      for (const server of ["app", "w-2"]) fleet.set(server, "mailer", 1);
      fleet.backlog("mailer", "echo 50");
      // The same run starts another copy: that write leaves the untold server out too.
      fleet.write("busy-w-2", "1\n");
      expect(fleet.run(0)).toEqual(["busy w-2", "start w-3 mailer"]);
      expect(fleet.state.workers[0]).toMatchObject({ activeCopies: ["app", "w-2", "w-3"] });
      expect(fleet.active()).toEqual(["app", "w-3"]);
      fleet.backlog("mailer", "echo 5");
      expect(fleet.run(60)).toEqual(["start w-2 mailer"]);
      expect(fleet.active()).toEqual(["app", "w-2", "w-3"]);

      // And so do a stop that a server is too busy to take, and one that it takes.
      const list = "apps/shop/.controllers/active-workers/mailer";
      fleet.write(list, "app\nw-3\n");
      fleet.write("busy-w-2", "2\n");
      fleet.write("busy-w-3", "1\n");
      fleet.backlog("mailer", "echo 0");
      expect(fleet.run(200)).toEqual(["busy w-2", "busy w-3"]);
      expect(fleet.state.workers[0]).toMatchObject({ activeCopies: ["app", "w-2", "w-3"] });
      expect(fleet.active()).toEqual(["app", "w-3"]);
      expect(fleet.run(260)).toEqual(["busy w-2", "stop w-3 mailer"]);
      expect(fleet.state.workers[0]).toMatchObject({ activeCopies: ["app", "w-2"] });
      expect(fleet.active()).toEqual(["app"]);
    },
    SLOW,
  );

  it(
    "alerts on a damaged state file, starts a new one and waits a cooldown",
    async () => {
      const fleet = await Fleet.create(workersOnly());
      fleet.set("app", "mailer", 1);
      // A reading with a fraction is no damage.
      fleet.backlog("mailer", "echo 5.25");
      fleet.run(0);
      fleet.run(60);
      expect(fleet.state.workers[0]).toMatchObject({ backlog: 5.25 });
      expect(fleet.actions).toEqual([]);

      const good = fleet.read("apps/shop/.controllers/autoscale.state.json");
      fleet.backlog("mailer", "echo 50");
      const damaged = [
        "",
        "{}\n",
        good.slice(0, good.indexOf('"readAtMs"')),
        good.replace(/"readAtMs":[0-9]+/, '"readAtMs":-1'),
        good.replace(/"readAtMs":[0-9]+/, '"readAtMs":1e400'),
        good.replace(/"readAtMs":[0-9]+/, "$&,$&"),
        good.replace('"mailer"', '"mailer$(id)"'),
      ];
      damaged.forEach((text, i) => {
        expect(text).not.toBe(good);
        fleet.write("apps/shop/.controllers/autoscale.state.json", text);
        expect([text, fleet.run(1000 * (i + 1))]).toEqual([text, []]);
        expect(fleet.actions).toHaveLength(i + 1);
        expect(fleet.actions.at(-1)).toMatchObject({ action: "refused-state", alertOwner: true });
        expect(String(fleet.actions.at(-1)?.reason)).toContain("state file");
        expect(fleet.state).toMatchObject({ armed: true, workers: [{ activeCopies: ["app"] }] });
      });
      const last = 1000 * damaged.length;
      expect(fleet.run(last + 60)).toEqual([]);
      expect(fleet.actions).toHaveLength(damaged.length + 1);
      expect(fleet.actions.at(-1)).toMatchObject({ action: "resumed" });
      expect(fleet.run(last + 120)).toEqual([]);
      expect(fleet.actions).toHaveLength(damaged.length + 1);
      expect(fleet.run(last + 300)).toEqual(["start w-2 mailer"]);
    },
    SLOW,
  );

  it(
    "closes the web copies' alert while a worker is held back, which it says again, and a dropped worker's",
    async () => {
      const fleet = await Fleet.create({ ...WEB, workers: workersOf() });
      fleet.set("app", "mailer", 1);
      fleet.backlog("mailer", "exit 1");
      const said = (at: number) => {
        const before = fleet.actions.length;
        fleet.run(at);
        return fleet.actions.slice(before).map((a) => [a.action, String(a.holder)]);
      };
      expect(said(0)).toEqual([]);
      expect(said(300)).toEqual([["refused-state", "run-300:mailer"]]);
      expect(said(360)).toEqual([]);
      fleet.write("silent-web-2", "");
      expect(said(420)).toEqual([["refused-state", "run-420"]]);
      expect(said(480)).toEqual([["refused-state", "run-480"]]);
      rmSync(join(fleet.root, "silent-web-2"));
      expect(said(540)).toEqual([
        ["resumed", "run-540"],
        ["refused-state", "run-540:mailer"],
      ]);
      expect(said(600)).toEqual([]);
      fleet.backlog("mailer", "echo 5");
      expect(said(660)).toEqual([["resumed", "run-660:mailer"]]);
      expect(said(720)).toEqual([]);

      for (const desired of [workersOnly(), { ...WEB, workers: workersOf() }]) {
        const next = await Fleet.create(desired);
        next.set("app", "mailer", 1);
        next.backlog("mailer", "echo 5");
        const log = `{"time":"2026-10-12T09:00:00Z","controller":"autoscale","recipeHash":"${"e".repeat(64)}","action":"refused-state","reason":"x","holder":"i:reports","alertOwner":true}\n`;
        next.write("apps/shop/.controllers/actions.log", log);
        next.run(0);
        next.run(60);
        expect(next.actions.map((a) => a.action)).toEqual(["refused-state", "resumed"]);
        // One of a worker it still scales, whose recovery a run cut off after its state never said.
        next.write("apps/shop/.controllers/actions.log", log.replace("reports", "mailer"));
        next.run(120);
        next.run(180);
        expect(next.actions.map((a) => [a.action, a.holder])).toEqual([
          ["refused-state", "i:mailer"],
          ["resumed", "run-120:mailer"],
        ]);
      }
    },
    SLOW,
  );

  it(
    "keeps the alert of a worker that doesn't start until a start works or the queue is short",
    async () => {
      const failing = async (entry: Entry) => {
        const fleet = await Fleet.create(workersOnly([entry]));
        fleet.set("app", "mailer", 1);
        fleet.backlog("mailer", "echo 50");
        fleet.write("refuse-w-2", "opscrew-copy-control: refused release\n");
        return { fleet, said: () => fleet.actions.map((a) => a.action) };
      };
      const one = await failing({});
      one.fleet.run(0);
      expect(one.said()).toEqual(["refused-state"]);
      // In its cooldown: neither closed nor said again.
      one.fleet.run(60);
      one.fleet.run(240);
      expect(one.said()).toEqual(["refused-state"]);
      one.fleet.run(300);
      expect(one.said()).toEqual(["refused-state", "refused-state"]);
      one.fleet.run(360);
      rmSync(join(one.fleet.root, "refuse-w-2"));
      expect(one.fleet.run(600)).toEqual(["start w-2 mailer"]);
      one.fleet.run(660);
      expect(one.said()).toEqual(["refused-state", "refused-state", "scale-out"]);

      // After the cooldown the queue must be long for some time again, and nothing is decided.
      const two = await failing({ cooldownSeconds: 60, sustainedSeconds: 120 });
      for (const at of [0, 60, 120]) two.fleet.run(at);
      expect(two.said()).toEqual(["refused-state"]);
      two.fleet.run(180);
      two.fleet.run(240);
      expect(two.said()).toEqual(["refused-state"]);
      // Without a reading nobody knows, too.
      two.fleet.backlog("mailer", "exit 1");
      two.fleet.run(270);
      expect(two.said()).toEqual(["refused-state"]);
      // Its last copy keeps a small backlog: nothing more is due.
      two.fleet.backlog("mailer", "echo 1");
      two.fleet.run(300);
      two.fleet.run(360);
      expect(two.said()).toEqual(["refused-state", "resumed"]);
    },
    SLOW,
  );

  it(
    "keeps the alert of a stop that a server didn't take until the copy has stopped, or isn't the worker's",
    async () => {
      const steady = async (servers: string[]) => {
        const fleet = await Fleet.create(workersOnly([{ copies: servers }]));
        fleet.set("app", "mailer", 1);
        fleet.set("w-2", "mailer", 1);
        fleet.backlog("mailer", "echo 5");
        fleet.run(0);
        fleet.backlog("mailer", "echo 0");
        fleet.write("refuse-w-2", "opscrew-copy-control: refused release\n");
        fleet.run(60);
        expect(fleet.state.workers[0]).toMatchObject({ draining: "w-2" });
        fleet.backlog("mailer", "echo 5");
        const closed = () =>
          fleet.actions.map((a) => a.action).filter((action) => action !== "refused-state");
        return { fleet, closed };
      };
      const one = await steady(["w-2"]);
      one.fleet.run(120);
      one.fleet.run(180);
      expect(one.closed()).toEqual([]);
      rmSync(join(one.fleet.root, "refuse-w-2"));
      expect(one.fleet.run(240)).toEqual(["stop w-2 mailer"]);
      one.fleet.set("w-2", "mailer", 0);
      // A long queue in the cooldown doesn't bring the alert back.
      one.fleet.backlog("mailer", "echo 50");
      one.fleet.run(300);
      expect(one.closed()).toEqual(["drained"]);
      expect(one.fleet.actions.at(-1)).toMatchObject({ action: "drained" });

      const two = await steady(["w-2", "w-3"]);
      two.fleet.write(
        "apps/shop/.controllers/autoscale.json",
        autoscaleRecipeText("shop", workersOnly([{ copies: ["w-3"] }])),
      );
      two.fleet.run(120);
      expect(two.closed()).toEqual(["resumed"]);
      two.fleet.run(180);
      expect(two.closed()).toEqual(["resumed"]);
      expect(two.fleet.actions.at(-1)).toMatchObject({ holder: "run-120:mailer" });
    },
    SLOW,
  );

  it(
    "keeps a worker's alert while a deploy puts off the next start or stop",
    async () => {
      const refused = async (servers: string[]) => {
        const fleet = await Fleet.create(workersOnly([{ copies: servers }]));
        fleet.set("app", "mailer", 1);
        for (const server of servers.slice(0, -1)) fleet.set(server, "mailer", 1);
        const last = servers.at(-1);
        fleet.backlog("mailer", "echo 50");
        fleet.write(`refuse-${last}`, "opscrew-copy-control: refused release\n");
        fleet.run(0);
        rmSync(join(fleet.root, `refuse-${last}`));
        fleet.write("busy-w-2", "2\n");
        return { fleet, said: () => fleet.actions.map((a) => a.action) };
      };
      const start = await refused(["w-2"]);
      for (const at of [300, 360]) {
        expect(start.fleet.run(at)).toEqual(["busy w-2"]);
        expect(start.said()).toEqual(["refused-state"]);
      }
      expect(start.fleet.run(420)).toEqual(["start w-2 mailer"]);
      expect(start.said()).toEqual(["refused-state", "scale-out"]);

      const stop = await refused(["w-2", "w-3"]);
      stop.fleet.backlog("mailer", "echo 0");
      stop.fleet.run(60);
      for (const at of [300, 360]) {
        expect(stop.fleet.run(at)).toEqual(["busy w-2"]);
        expect(stop.said()).toEqual(["refused-state"]);
      }
      expect(stop.fleet.run(420)).toEqual(["stop w-2 mailer"]);
      expect(stop.said()).toEqual(["refused-state", "scale-in"]);
    },
    SLOW,
  );

  it(
    "runs every copy again when the controller goes, and when a new recipe has no workers",
    async () => {
      const fleet = await Fleet.create({
        ...WEB,
        workers: workersOf([{}, { worker: "reports", copies: ["r-2"] }]),
      });
      fleet.set("app", "mailer", 0);
      const stopped = () => {
        fleet.write("apps/shop/.controllers/active-workers/mailer", "");
        fleet.write("apps/shop/.controllers/active-workers/reports", "");
        fleet.write("apps/shop/.controllers/active-copies", "");
        fleet.write(
          "apps/shop/.controllers/autoscale.json",
          autoscaleRecipeText("shop", fleet.desired),
        );
      };
      const apply = (desired: DesiredAutoscale | undefined, until: string) =>
        applyPart(fleet, desired, until).events;
      stopped();
      expect(apply(undefined, 'if [ "$SHARED" = yes ]; then')).toEqual([
        "start web-2",
        "start app mailer",
        "start w-2 mailer",
        "start app reports",
        "start r-2 reports",
        "edge upstreams",
      ]);
      expect(fleet.active()).toBeUndefined();
      // The server agent's container mounts the folder until the next deploy.
      expect(readdirSync(join(fleet.ctrl, "active-workers"))).toEqual([]);
      expect(apply(undefined, 'if [ "$SHARED" = yes ]; then')).toEqual(["edge upstreams"]);
      expect(readdirSync(join(fleet.ctrl, "active-workers"))).toEqual([]);

      const install = INSTALL_WRITES;
      stopped();
      const all = [
        "start app mailer",
        "start w-2 mailer",
        "start app reports",
        "start r-2 reports",
      ];
      expect(apply(WEB, install)).toEqual(all);
      expect(fleet.active()).toBeUndefined();
      expect(fleet.active("reports")).toBeUndefined();
      expect(existsSync(join(fleet.ctrl, "active-copies"))).toBe(true);

      // Only the worker that left the recipe; the other stays as its queue has it.
      stopped();
      expect(apply({ ...WEB, workers: workersOf() }, install)).toEqual(all.slice(2));
      expect(fleet.active()).toEqual([]);
      expect(fleet.active("reports")).toBeUndefined();
      stopped();
      expect(apply(fleet.desired, install)).toEqual([]);
      expect(fleet.active("reports")).toEqual([]);

      stopped();
      const { workers } = fleet.desired;
      expect(apply(DesiredAutoscaleSchema.parse({ ...workersOnly(), workers }), install)).toEqual([
        "start web-2",
        "edge upstreams",
      ]);
      expect(fleet.active()).toEqual([]);
      expect(existsSync(join(fleet.ctrl, "active-copies"))).toBe(false);

      // The web copies wait for a deploy and a hold too, and only app's own release starts.
      const webGone = DesiredAutoscaleSchema.parse({ ...workersOnly(), workers });
      for (const file of [".snapshots/.held", ".stopped"]) {
        stopped();
        fleet.write(`apps/shop/${file}`, "");
        const { events, notes } = applyPart(fleet, webGone, install);
        expect([file, events]).toEqual([file, ["edge upstreams"]]);
        expect(notes).toEqual([
          "The web copies are no longer scaled, but the app is stopped, locked or held by a restore, a rotation, a move or a promotion, so the stopped ones weren't started. They start with the app or its next deploy.",
        ]);
        rmSync(join(fleet.root, "apps/shop", file));
      }
      stopped();
      fleet.write("locked", "");
      expect(applyPart(fleet, webGone, install).notes).toEqual([
        "The web copies are no longer scaled, but a deploy or a snapshot is at work, so the stopped ones weren't started. The next deploy starts them.",
      ]);
      rmSync(join(fleet.root, "locked"));
      stopped();
      fleet.write("refuse-web-2", "opscrew-copy-control: refused release\n");
      expect(applyPart(fleet, webGone, install).notes).toEqual([
        "The web copies are no longer scaled, but the one on web-2 wasn't started: it has another release than app. The next deploy starts it.",
      ]);
      rmSync(join(fleet.root, "refuse-web-2"));

      // A deploy at work on a server: asked again for a while, then left to that deploy.
      const busy = ["busy w-2", "sleep 5"];
      stopped();
      fleet.write("busy-w-2", "2\n");
      expect(apply(WEB, install)).toEqual([all[0], ...busy, ...busy, ...all.slice(1)]);
      stopped();
      fleet.write("busy-w-2", "99\n");
      expect(apply(WEB, install)).toEqual([
        all[0],
        ...Array.from({ length: 5 }, () => busy).flat(),
        "busy w-2",
        ...all.slice(2),
      ]);
      rmSync(join(fleet.root, "busy-w-2"));

      // The waits are counted over the web copies and the workers together: 12 in all.
      stopped();
      for (const server of ["web-2", "w-2", "r-2"]) fleet.write(`busy-${server}`, "99\n");
      const waits = apply(undefined, 'if [ "$SHARED" = yes ]; then');
      expect(waits.filter((event) => event === "sleep 5")).toHaveLength(12);
      for (const server of ["web-2", "w-2", "r-2"]) rmSync(join(fleet.root, `busy-${server}`));

      // Held, stopped or locked: no worker starts, and without their lists they start with the app.
      for (const file of [".snapshots/.held", ".move.waiting", ".stopped", ".crypt/header"]) {
        stopped();
        fleet.write(`apps/shop/${file}`, "x\n");
        const { events, notes } = applyPart(fleet, WEB, install);
        expect([file, events]).toEqual([file, []]);
        expect(notes.map((note) => note.split(" ")[1])).toEqual(["mailer", "reports"]);
        expect(notes[0]).toContain("They start with the app or its next deploy.");
        expect(fleet.active()).toBeUndefined();
        rmSync(join(fleet.root, "apps/shop", file));
        rmSync(join(fleet.root, "apps/shop/.crypt"), { recursive: true, force: true });
      }
    },
    SLOW,
  );

  it(
    "closes the last alert of what the new recipe no longer scales, and no other",
    async () => {
      const both = { ...WEB, workers: workersOf([{}, { worker: "reports", copies: ["r-2"] }]) };
      const webAndMailer = { ...WEB, workers: workersOf() };
      const { workers } = both;
      const noWeb = DesiredAutoscaleSchema.parse({ ...workersOnly(), workers });
      const line = (holder: string, action = "refused-state", alert = true) =>
        `{"time":"2026-10-12T10:00:00Z","controller":"autoscale","recipeHash":"${"e".repeat(64)}","action":"${action}","reason":"x","holder":"${holder}"${alert ? ',"alertOwner":true' : ""}}\n`;
      const other = `{"time":"2026-10-12T10:01:00Z","controller":"crash-loop","recipeHash":"${"f".repeat(64)}","action":"disarmed","reason":"x","alertOwner":true,"holder":"i"}\n`;
      const installed = 'docker image inspect "$NODE_IMAGE"';
      const removed = 'if [ "$SHARED" = yes ]; then';
      const cases: [string, string, DesiredAutoscale | undefined, string | undefined][] = [
        ["a dropped worker's", line("i:reports"), webAndMailer, "host-plan:reports"],
        ["all workers dropped", line("i:mailer"), WEB, "host-plan:mailer"],
        ["the web's", line("i"), noWeb, "host-plan"],
        ["the web's in its first cooldown", line("i", "refused-state", false), noWeb, "host-plan"],
        ["a changed recipe", line("i", "recipe-changed"), webAndMailer, "host-plan"],
        ["another worker's", line("i:mailer"), webAndMailer, undefined],
        ["the web's, still scaled", line("i"), webAndMailer, undefined],
        [
          "closed already",
          line("i:reports") + line("i:reports", "resumed", false),
          webAndMailer,
          undefined,
        ],
        ["everything goes", line("i:mailer"), undefined, "host-plan:mailer"],
      ];
      for (const [name, log, next, holder] of cases) {
        const fleet = await Fleet.create(both);
        fleet.write("apps/shop/.controllers/actions.log", log + other);
        applyPart(fleet, next, next === undefined ? removed : installed);
        const added = fleet.actions.slice(log.trimEnd().split("\n").length + 1);
        expect([name, added]).toEqual([
          name,
          holder === undefined
            ? []
            : [
                {
                  time: expect.any(String),
                  controller: "autoscale",
                  recipeHash: "e".repeat(64),
                  action: "resolved",
                  reason: expect.any(String),
                  holder,
                  alertOwner: false,
                },
              ],
        ]);
      }
      // Without a log there is nothing to close, and none is made.
      const fresh = await Fleet.create(both);
      applyPart(fresh, webAndMailer, installed);
      expect(existsSync(join(fresh.ctrl, "actions.log"))).toBe(false);
    },
    SLOW,
  );

  it(
    "restores a dropped worker only with the start lock, after its list is gone and the hold is checked again",
    async () => {
      const fleet = await Fleet.create({
        ...WEB,
        workers: workersOf([{}, { worker: "reports", copies: ["r-2"] }]),
      });
      const next = { ...WEB, workers: workersOf() };
      const list = "apps/shop/.controllers/active-workers/reports";
      fleet.write(list, "");
      fleet.write("locked", "");
      const locked = applyPart(fleet, next, INSTALL_WRITES);
      expect(locked.events).toEqual([]);
      expect(locked.notes).toEqual([
        "Worker reports is no longer scaled, but a deploy or a snapshot is at work, so its stopped copies weren't started. The next deploy starts them.",
      ]);
      expect(fleet.active("reports")).toBeUndefined();
      // Neither the timer nor a run it started goes on meanwhile.
      expect(fleet.read("systemctl").split("\n")).toEqual([
        "stop opscrew-autoscale@shop.timer",
        "stop opscrew-autoscale@shop.service",
        "",
      ]);
      rmSync(join(fleet.root, "locked"));

      // A restore that took hold while this one waited for the lock.
      fleet.write(list, "");
      fleet.shim(
        "flock",
        `[ ! -f "$R/${list}" ] || echo "listed" >> "$R/events"
mkdir -p "$R/apps/shop/.snapshots"; : > "$R/apps/shop/.snapshots/.held"`,
      );
      const held = applyPart(fleet, next, INSTALL_WRITES);
      expect(held.events).toEqual([]);
      expect(held.notes).toHaveLength(1);
      rmSync(join(fleet.root, "apps/shop/.snapshots"), { recursive: true });

      fleet.shim("flock", 'echo "lock $*" >> "$R/events"');
      fleet.set("app", "reports", 0);
      fleet.write("silent-r-2", "");
      const silent = applyPart(fleet, next, INSTALL_WRITES);
      expect(silent.events).toEqual(["lock -w 30 9", "start app reports"]);
      expect(silent.notes).toEqual([
        "Worker reports is no longer scaled, but its copy on r-2 wasn't started: the server doesn't answer. The next deploy starts it.",
      ]);
    },
    SLOW,
  );

  it(
    "stops a worker's copy on a server it no longer uses before the new recipe, or doesn't install",
    async () => {
      const entries = (mailer: string[], reports: string[]) =>
        workersOnly([{ copies: mailer }, { worker: "reports", copies: reports }]);
      const fleet = await Fleet.create(entries(["w-2", "w-3"], ["r-2"]));
      fleet.write("stops-at-once", "");
      const servers = ["w-2", "w-3", "r-2"];
      const workers = { mailer: ["w-3"], reports: ["r-2"] };
      const next = { ...entries(["w-3"], ["r-2"]), planCopies: { servers, workers } };
      fleet.set("w-2", "mailer", 1);
      const list = "apps/shop/.controllers/active-workers/mailer";
      const listed = () => fleet.write(list, "app\nw-2\nw-3\n");
      listed();
      const done = applyPart(fleet, next, INSTALL_WRITES);
      expect(done).toEqual({ events: ["stop w-2 mailer"], notes: [], stderr: "" });
      expect(fleet.active()).toEqual(["app", "w-3"]);
      expect(fleet.read("systemctl")).toContain("stop opscrew-autoscale@shop.service\n");
      expect(fleet.read("systemctl")).not.toContain("\nstart ");

      // A busy or silent server of the plan: the step fails, and the earlier controller goes on.
      fleet.write("timer-active", "");
      for (const [file, text, why] of [
        ["silent-w-2", "", "the server doesn't answer"],
        ["busy-w-2", "99\n", "a deploy, a restore or a rotation is at work there"],
      ] as const) {
        listed();
        fleet.write(file, text);
        fleet.write("systemctl", "");
        const failed = applyPart(fleet, next, INSTALL_WRITES, 1);
        expect(failed.stderr).toContain(
          `The plan has no copy of worker mailer on w-2, but the one there couldn't be stopped: ${why}. If w-2 is gone for good, take it out of \`servers\`; if it was recreated, put mailer back on it, run \`opscrew provision\`, then take mailer off again. The controller goes on with its earlier recipe`,
        );
        expect(failed.events).not.toContain("stop w-2 mailer");
        expect(fleet.active()).toEqual(["app", "w-2", "w-3"]);
        expect(fleet.read("systemctl")).toMatch(/\nstart opscrew-autoscale@shop\.timer\n$/);
        // One that left the plan may be gone: said, and it holds nothing up.
        const gone = applyPart(
          fleet,
          { ...next, planCopies: { servers: ["w-3", "r-2"], workers } },
          INSTALL_WRITES,
        );
        expect(gone.notes).toHaveLength(1);
        expect(gone.notes[0]).toContain(`which left the plan, and it wasn't stopped: ${why}.`);
        rmSync(join(fleet.root, file));
      }

      // Exit code 2 without the key's own refusal, such as a shell that can't write the marker.
      listed();
      fleet.write("refuse-w-2", "sh: 1: cannot create .start.lock: Read-only file system\n");
      const broken = applyPart(fleet, next, INSTALL_WRITES, 1);
      expect(broken.stderr).toContain("couldn't be stopped: its copy command failed.");
      expect(fleet.active()).toEqual(["app", "w-2", "w-3"]);
      fleet.write("refuse-w-2", "opscrew-copy-control: refused symlink\n");
      applyPart(fleet, next, INSTALL_WRITES, 1);

      // A key there that no longer names the worker: said, with how to stop it by hand.
      fleet.write("refuse-w-2", "opscrew-copy-control: refused worker\n");
      const refused = applyPart(fleet, next, INSTALL_WRITES);
      expect(refused.notes).toHaveLength(1);
      expect(refused.notes[0]).toMatch(/docker compose -p shop -f \S+compose\.yaml stop mailer$/);

      // The app never got there, so no copy runs: said, and it holds nothing up.
      for (const answer of ["app-dir", "compose-missing"]) {
        listed();
        fleet.write("refuse-w-2", `opscrew-copy-control: refused ${answer}\n`);
        expect([answer, applyPart(fleet, next, INSTALL_WRITES)]).toEqual([
          answer,
          { events: [], notes: [NOT_DEPLOYED], stderr: "" },
        ]);
        expect(fleet.active()).toEqual(["app", "w-3"]);
        // Only that answer on a line of its own.
        listed();
        fleet.write("refuse-w-2", `sh: opscrew-copy-control: refused ${answer}: not found\n`);
        expect(applyPart(fleet, next, INSTALL_WRITES, 1).stderr).toContain(
          "couldn't be stopped: its copy command failed.",
        );
      }
      rmSync(join(fleet.root, "refuse-w-2"));

      // Given to another scaled worker: its key line's own step stopped the copy before this one.
      listed();
      const given = {
        ...entries(["w-3"], ["r-2", "w-2"]),
        planCopies: { servers, workers: { ...workers, reports: ["r-2", "w-2"] } },
      };
      expect(applyPart(fleet, given, INSTALL_WRITES)).toEqual({
        events: [],
        notes: [],
        stderr: "",
      });
      expect(fleet.active()).toEqual(["app", "w-3"]);

      // When that edit then fails on another server, the earlier recipe can't scale mailer.
      const both = await Fleet.create(
        workersOnly([{ copies: ["w-2", "w-3"] }, { worker: "reports", copies: ["r-2", "r-3"] }]),
      );
      both.write("silent-r-3", "");
      const half = {
        ...entries(["w-3"], ["r-2", "w-2"]),
        planCopies: {
          servers: [...servers, "r-3"],
          workers: { mailer: ["w-3"], reports: ["r-2", "w-2"] },
        },
      };
      expect(applyPart(both, half, INSTALL_WRITES, 1).stderr).toContain(
        "The controller goes on with its earlier recipe, but doesn't scale these until this command finishes: mailer",
      );
    },
    SLOW,
  );

  it(
    "leaves a worker running exactly where the plan still has it, when it is no longer scaled",
    async () => {
      const servers = ["w-2", "w-3", "r-2"];
      const removed = 'if [ "$SHARED" = yes ]; then';
      const cases: {
        name: string;
        mailer?: string[];
        next?: DesiredAutoscale;
        /** The servers where mailer runs afterwards: the plan's, but for a key that changed before. */
        started: string[];
        stopped: string[];
      }[] = [
        // The autoscaler goes and w-2 leaves the worker's servers in one edit.
        { name: "off w-2", mailer: ["w-3"], started: ["app", "w-3"], stopped: ["w-2"] },
        { name: "one server", mailer: [], started: ["app"], stopped: ["w-2", "w-3"] },
        {
          name: "still everywhere",
          mailer: ["w-2", "w-3"],
          started: ["app", "w-2", "w-3"],
          stopped: [],
        },
        // Deleted, or turned off.
        { name: "gone", started: [], stopped: ["w-2", "w-3"] },
        {
          name: "gone, another scales",
          next: workersOnly([{ worker: "reports", copies: ["r-2"] }]),
          started: [],
          stopped: ["w-2", "w-3"],
        },
        // w-2 goes to another scaled worker: its key line's own step stopped mailer there.
        {
          name: "w-2 given away",
          mailer: ["w-3"],
          next: workersOnly([{ worker: "reports", copies: ["r-2", "w-2"] }]),
          started: ["app", "w-3"],
          stopped: [],
        },
        // The controller goes on for the web copies only.
        { name: "web only", mailer: ["w-3"], next: WEB, started: ["app", "w-3"], stopped: ["w-2"] },
      ];
      for (const parked of [true, false]) {
        for (const { name, mailer, next, started, stopped } of cases) {
          const fleet = await Fleet.create(
            workersOnly([{ copies: ["w-2", "w-3"] }, { worker: "reports", copies: ["r-2"] }]),
          );
          fleet.write("stops-at-once", "");
          for (const server of ["app", "w-2", "w-3"]) {
            fleet.set(server, "mailer", parked ? 0 : 1);
          }
          fleet.write(
            "apps/shop/.controllers/active-workers/mailer",
            parked ? "" : "app\nw-2\nw-3\n",
          );
          const reports = name === "w-2 given away" ? ["r-2", "w-2"] : ["r-2"];
          const planCopies = {
            servers,
            workers: { ...(mailer === undefined ? {} : { mailer }), reports },
          };
          const res = applyPart(
            fleet,
            next && DesiredAutoscaleSchema.parse({ ...next, planCopies }),
            next === undefined ? removed : INSTALL_WRITES,
            0,
            planCopies,
          );
          const of = (verb: string) =>
            res.events
              .filter((e) => e.startsWith(`${verb} `) && e.endsWith(" mailer"))
              .map((e) => e.split(" ")[1]);
          expect({
            name,
            parked,
            started: of("start"),
            stopped: of("stop"),
            notes: res.notes,
          }).toEqual({
            name,
            parked,
            started,
            stopped,
            notes: [],
          });
          // `opscrew restore` goes by the plan: nothing else runs on another server.
          for (const server of ["w-2", "w-3"]) {
            if (mailer?.includes(server) || name === "w-2 given away") continue;
            expect([name, server, fleet.read(`on/${server}/mailer`)]).toEqual([
              name,
              server,
              "0 0\n",
            ]);
          }
        }
      }
    },
    SLOW,
  );

  it(
    "keeps the controller when a copy that the plan dropped can't be stopped, and says when one still works",
    async () => {
      const fleet = await Fleet.create(workersOnly());
      fleet.set("app", "mailer", 1);
      fleet.set("w-2", "mailer", 1);
      fleet.write("timer-active", "");
      fleet.write("silent-w-2", "");
      const planCopies = { servers: ["w-2"], workers: { mailer: [] } };
      const until = 'if [ "$SHARED" = yes ]; then';
      const failed = applyPart(fleet, undefined, until, 1, planCopies);
      expect(failed.stderr).toContain("The plan has no copy of worker mailer on w-2");
      expect(failed.stderr).toContain("If w-2 is gone for good, take it out of `servers`;");
      expect(failed.events).toEqual([]);
      expect(fleet.read("systemctl")).toMatch(/\nstart opscrew-autoscale@shop\.timer\n$/);
      expect(fleet.read("systemctl")).not.toContain("disable");
      expect(existsSync(join(fleet.ctrl, "autoscale.json"))).toBe(true);

      rmSync(join(fleet.root, "silent-w-2"));
      const busy = applyPart(fleet, undefined, until, 0, planCopies);
      expect(busy.events).toEqual(["stop w-2 mailer", "sleep 2", "sleep 2", "start app mailer"]);
      expect(busy.notes).toHaveLength(1);
      expect(busy.notes[0]).toContain("still finishes its current job on w-2");
      expect(busy.notes[0]).toContain("Until then `opscrew restore` refuses.");
      // For `opscrew restore`: which copy, where, and when Docker ends it at the latest.
      const finishing = fleet.read(`apps/shop/${FINISHING_COPIES_REL}`);
      const [, end] = /^mailer w-2 (\d+)\n$/.exec(finishing) ?? [];
      const left = Number(end) - Date.now() / 1000;
      expect(left).toBeGreaterThan(0);
      expect(left).toBeLessThanOrEqual(90);
    },
    SLOW,
  );

  it.each(["app-dir", "compose-missing"])(
    "removes the controller when the copy command on a dropped server says %s: the app never got there",
    async (answer) => {
      const fleet = await Fleet.create(workersOnly());
      fleet.set("app", "mailer", 1);
      fleet.write("refuse-w-2", `opscrew-copy-control: refused ${answer}\n`);
      const planCopies = { servers: ["w-2"], workers: { mailer: [] } };
      const until = 'if [ "$SHARED" = yes ]; then';
      expect(applyPart(fleet, undefined, until, 0, planCopies)).toEqual({
        events: ["start app mailer"],
        notes: [NOT_DEPLOYED],
        stderr: "",
      });
      expect(existsSync(join(fleet.ctrl, "autoscale.json"))).toBe(false);
    },
    SLOW,
  );

  it(
    "counts as removed with the lists' folder empty, or gone as an earlier version left it",
    async () => {
      const fleet = await Fleet.create(workersOnly());
      fleet.shim("systemctl", "exit 1");
      const [step] = planAutoscale({
        app: "shop",
        remove: true,
        facts: parseAutoscaleFacts(
          `version ${AUTOSCALE_WORKERS_SCRIPT_VERSION}\napp shop\napp shop recipe 644 root ${"9".repeat(64)}`,
        ),
      }).steps;
      if (step === undefined) throw new Error("no step");
      const scripts = autoscaleStepScripts({ ...step, params: { ...step.params, shared: false } });
      const path = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
      const run = (script: string) => {
        expect(script).toContain(path);
        const res = spawnSync("sh", ["-s"], {
          input: script
            .replaceAll("'/srv/apps", `'${posix(join(fleet.root, "apps"))}`)
            .replace(path, `PATH='${posix(join(fleet.root, "bin"))}':/usr/bin:/bin`),
          encoding: "utf8",
        });
        return `${res.status} ${res.stdout}${res.stderr}`.trim();
      };
      const folder = join(fleet.ctrl, "active-workers");
      for (const file of ["autoscale.json", "autoscale.state.json", "active-copies"]) {
        rmSync(join(fleet.ctrl, file), { force: true });
      }
      rmSync(folder, { recursive: true, force: true });
      expect(run(scripts.check)).toBe("0 state=in-place");
      expect(run(scripts.verify)).toBe("0");
      mkdirSync(folder);
      expect(run(scripts.check)).toBe("0 state=in-place");
      expect(run(scripts.verify)).toBe("0");
      writeFileSync(join(folder, "mailer"), "");
      expect(run(scripts.check)).toBe("0 state=change");
      expect(run(scripts.verify)).toBe("5 active-workers for shop still holds a worker's list.");
    },
    SLOW,
  );

  it("speaks of a worker's copy only as an earlier plan's when the app may have none", () => {
    const [step] = planAutoscale({
      app: "shop",
      desired: undefined,
      remove: true,
      planCopies: { servers: ["web-2"], workers: {} },
      facts: parseAutoscaleFacts(`version 4\napp shop\napp shop recipe 644 root ${"9".repeat(64)}`),
    }).steps;
    expect(step?.reason).toContain("If an earlier plan scaled a worker, its copy stops");
    expect(step?.reason?.match(/worker/g)).toHaveLength(1);
  });
});
