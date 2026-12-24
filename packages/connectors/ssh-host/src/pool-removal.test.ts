// Feature 100 (T10021): taking the servers on demand away, with a fake systemd and program.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newPoolSlots } from "@opscrew/controllers";
import { BOOT } from "@opscrew/controllers/testing";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { posix, WEB, workersOf } from "./__fixtures__/fleet";
import { SH_AVAILABLE, shSyntax } from "./__fixtures__/helpers";
import { autoscaleRecipeText, parseAutoscaleFacts } from "./autoscale";
import {
  CREATED_COPIES_SCRIPT,
  createdSlotsText,
  renderCreatedCopiesScript,
} from "./created-copies";
import { hostPlanHash } from "./hash";
import {
  POOL_CONTROLLER_PROGRAM,
  POOL_CONTROLLER_SCRIPT,
  POOL_SERVICE_UNIT,
  POOL_TIMER_UNIT,
  poolControllerStep,
  poolDropInPath,
  poolRecipePath,
  poolRecipeText,
} from "./pool-controller";
import {
  hasPoolProgram,
  planPoolRemoval,
  poolRemovalStep,
  poolRemovalStepScripts,
  poolUndoStep,
} from "./pool-removal";
import { stepScripts } from "./steps";
import {
  DesiredAutoscaleSchema,
  type DesiredPool,
  DesiredPoolSchema,
  HOST_PLAN_SCHEMA_VERSION,
  type HostPlan,
  type HostStep,
} from "./types";

const NODE_IMAGE = `node:24-alpine@sha256:${"1".repeat(64)}`;
const HASH = "a".repeat(64);
const SHARED = [
  POOL_CONTROLLER_SCRIPT,
  POOL_CONTROLLER_PROGRAM,
  POOL_SERVICE_UNIT,
  POOL_TIMER_UNIT,
  CREATED_COPIES_SCRIPT,
];

const pool = (names: string[], place: Partial<DesiredPool> = {}): DesiredPool =>
  DesiredPoolSchema.parse({
    provider: "hetzner",
    location: "nbg1",
    startedHours: true,
    apiPrices: true,
    slots: names.map((name) => ({
      name,
      serverType: "cpx22",
      hourlyPrice: { amount: 0.0136, currency: "EUR" },
    })),
    created: {
      interface: "wg-opscrew4",
      firstBoot: "#cloud-config\n",
      servers: names.map((name, i) => ({ name, address: `10.99.0.${i + 12}`, service: "app" })),
    },
    ...place,
  });

/** The facts of a server where these apps have the program. */
const facts = (apps: string[], more: string[] = []) =>
  parseAutoscaleFacts(
    [
      ...SHARED.map((path) => `pool ${path} 644 root ${HASH}`),
      ...apps.flatMap((app) => [
        `pool ${poolDropInPath(app)} 644 root ${HASH}`,
        `pool ${poolRecipePath(app)} 644 root ${HASH}`,
        `pool-timer ${app}`,
        `pool-token ${app}`,
        `pool-recipe ${app} hetzner nbg1 web-2 web-3`,
      ]),
      ...more,
    ].join("\n"),
  );

/** The scaling controller's recipe: the web copy web-2 and the worker's copy job-9. */
const SCALING = autoscaleRecipeText(
  "shop",
  DesiredAutoscaleSchema.parse({ ...WEB, workers: workersOf([{ copies: ["job-9"] }]) }),
);
const ALERT = `{"time":"2026-12-23T10:00:00Z","controller":"pool","recipeHash":"${HASH}","action":"refused-state","reason":"The server of web-2 couldn't be deleted.","holder":"run-1","alertOwner":true}\n`;

const WANTED = `wanted 1 ${BOOT}\nweb-2 used\njob-9 used\nend\n`;
const [WEB_2, JOB_9] = ["10.99.0.12", "10.99.0.13"];
/** What `app` has of the servers its pool may create. */
const TABLE = createdSlotsText([
  { name: "web-2", address: WEB_2, service: "app", boot: HASH },
  { name: "job-9", address: JOB_9, service: "mailer", boot: HASH },
]);

/**
 * `app` with the program, whose runs write one `pool.slots` of `runs` after the other, and with the
 * real script that stops the created copies, over a fake ssh.
 */
class Host {
  private constructor(readonly root: string) {}

  static async create(runs: (string | undefined)[]): Promise<Host> {
    const host = new Host(await tempDir("opscrew-pool-removal-"));
    for (const [i, text] of runs.entries()) {
      if (text !== undefined) host.write(`run-${i + 1}`, text);
    }
    host.write("runs", `${runs.length}`);
    for (const path of [...SHARED, poolDropInPath("shop")]) host.write(`fs${path}`, "x\n");
    host.write(`fs${CREATED_COPIES_SCRIPT}`, renderCreatedCopiesScript());
    host.put("created.slots", TABLE);
    host.write("fs/etc/opscrew/controllers/shop/controller-token", "{}\n");
    host.put("pool.json", poolRecipeText("shop", "prod", pool(["web-2", "job-9"])));
    host.put("pool.run", "1 ok 1\n");
    host.write("boot_id", `${BOOT}\n`);
    host.put("pool.wanted", WANTED);
    host.put(
      "pool.slots",
      `slots 1 2 ${BOOT} 2\nweb-2 ready 101 used 1 2 - 0\njob-9 ready 102 used 1 2 - 0\nend\n`,
    );
    host.put("autoscale.json", SCALING);
    host.put("active-copies", "web-2\n");
    host.put("copy-control.key", "KEY\n");
    host.put(
      "start.sh",
      `[ ! -f "$R/front-down" ] || exit 1
echo "start.sh $1 $(tr '\\n' ' ' < "$R/fs/srv/apps/shop/.controllers/active-copies")" >> "$R/log"\n`,
    );
    host.shim("runuser", 'shift 3; exec "$@"');
    host.shim("chown", ":");
    host.shim("flock", '[ ! -f "$R/locked" ]');
    host.shim("docker", ":");
    host.shim("install", 'for a in "$@"; do case "$a" in /*) mkdir -p "$a" ;; esac; done');
    host.shim("sleep", ":");
    // Every look at the clock is a minute later, so a wait ends.
    host.shim(
      "date",
      `case "$*" in *%s) n=$(($(cat "$R/clock" 2>/dev/null || echo 1760000000) + 60)); echo "$n" > "$R/clock"; echo "$n" ;; *) echo 2026-12-24T10:00:00Z ;; esac`,
    );
    host.shim("timeout", 'if [ "$1" = -k ]; then shift 2; fi; shift; exec "$@"');
    host.shim(
      "systemctl",
      `case "$*" in
  "is-active --quiet opscrew-autoscale@shop.timer") [ ! -f "$R/scaling-stopped" ] ;;
  "is-enabled --quiet opscrew-autoscale@shop.timer") exit 0 ;;
  is-*) exit 1 ;;
  "start opscrew-pool@shop.service")
    n=$(($(cat "$R/n" 2>/dev/null || echo 0) + 1)); echo "$n" > "$R/n"
    c="$R/fs/srv/apps/shop/.controllers"
    echo "pool run, wanted $(tr '\\n' ' ' < "$c/pool.wanted")" >> "$R/log"
    [ "$n" -le "$(cat "$R/runs")" ] || n=$(cat "$R/runs")
    if [ -f "$R/run-$n" ]; then cp "$R/run-$n" "$c/.new"; mv -f "$c/.new" "$c/pool.slots"; else exit 1; fi ;;
  *) echo "systemctl $*" >> "$R/log" ;;
esac`,
    );
    host.shim(
      "ssh",
      `for a in "$@"; do last=$a; case "$a" in deploy@*) at=\${a#deploy@} ;; esac; done
echo "ssh $at $last" >> "$R/log"
[ ! -f "$R/silent" ] || exit 255
is=$(cat "$R/copy-$at" 2>/dev/null || echo running)
case "$last" in
  stop) echo stopped > "$R/copy-$at" ;;
  worker-stop*) if [ -f "$R/long" ]; then echo ending; else echo stopped; fi > "$R/copy-$at" ;;
  about) echo "created 1 ${HASH} ${HASH} $is no" ;;
esac`,
    );
    return host;
  }

  write(path: string, text: string): void {
    const file = join(this.root, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, text, "utf8");
  }
  shim(name: string, body: string): void {
    this.write(`bin/${name}`, `#!/bin/sh\nR='${posix(this.root)}'\n${body}\n`);
    chmodSync(join(this.root, "bin", name), 0o755);
  }
  put(name: string, text: string): void {
    this.write(`fs/srv/apps/shop/.controllers/${name}`, text);
  }
  has(path: string): boolean {
    return existsSync(join(this.root, "fs", path));
  }
  get(name: string): string {
    const file = join(this.root, "fs/srv/apps/shop/.controllers", name);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }
  get log(): string[] {
    const file = join(this.root, "log");
    return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n") : [];
  }

  run(step: HostStep, which: "check" | "apply" | "verify" = "apply") {
    const fs = posix(join(this.root, "fs"));
    const script = scriptsOf(step)
      [which].replace(
        /^PATH=/m,
        `R='${posix(this.root)}'; export R; PATH='${posix(join(this.root, "bin"))}':`,
      )
      .replaceAll(/(['" ])\/(srv|etc|run|usr\/local\/lib)\//g, `$1${fs}/$2/`)
      .replaceAll("'/srv/apps'", `'${fs}/srv/apps'`);
    const res = spawnSync("sh", ["-c", script], {
      encoding: "utf8",
      timeout: 60_000,
      env: this.env,
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  }
  private get env() {
    const fs = posix(join(this.root, "fs"));
    return {
      ...process.env,
      OPSCREW_BOOT_ID_FILE: posix(join(this.root, "boot_id")),
      OPSCREW_APPS_DIR: `${fs}/srv/apps`,
      OPSCREW_TUNNEL_DIR: `${fs}/run/opscrew/tunnel`,
    };
  }
  /** What a deploy, or whoever holds the app, has `app` do for its created copies. */
  bringAll(env: Record<string, string> = {}): { status: number | null; calls: string[] } {
    const before = this.log.length;
    const res = spawnSync(
      "sh",
      [
        "-c",
        'R=$1; export R; PATH="$R/bin:$PATH"; export PATH; exec sh "$2" shop bring-all 900 out-first',
        "_",
        posix(this.root),
        posix(join(this.root, "fs", CREATED_COPIES_SCRIPT)),
      ],
      { encoding: "utf8", timeout: 60_000, env: { ...this.env, ...env } },
    );
    return { status: res.status, calls: this.log.slice(before) };
  }
}

/** The scripts of `step` alone in a plan. */
const scriptsOf = (step: HostStep) =>
  stepScripts(
    {
      schemaVersion: HOST_PLAN_SCHEMA_VERSION,
      purpose: "setup",
      app: "shop",
      findings: [],
      steps: [step],
    },
    step,
  );

const removal = (): HostStep => {
  const step = poolRemovalStep(facts(["shop"]), "shop");
  if (step === undefined) throw new Error("no step");
  return step;
};
/** `pool.slots` after a run on this start of `app`, or on `boot`. */
const gone = (boot: string) =>
  `slots 1 0 ${boot} 2\nweb-2 waiting 101 used 1 2 3 0\njob-9 none - new - 2 - 0\nend\n`;
const GONE = gone(BOOT);
const LEFT = `slots 1 1 ${BOOT} 2\nweb-2 deleting 101 used 1 2 - 0\njob-9 none - new - 2 - 0\nend\n`;
/** Another start of `app`. */
const OTHER_BOOT = BOOT.replace(/.$/, (last) => (last === "0" ? "1" : "0"));
const REMOVE = `remove 1 ${BOOT}\nend\n`;
/** The copies looked at and stopped, one after the other. */
const STOPS = [
  ...["about", "stop", "about"].map((command) => `ssh ${WEB_2} ${command}`),
  ...["about", "worker-stop mailer", "about"].map((command) => `ssh ${JOB_9} ${command}`),
];

describe("planPoolRemoval", () => {
  it("is a plan of its own, with the shared files only for the last app", () => {
    const plan = planPoolRemoval({ app: "shop", facts: facts(["shop"]) });
    expect(plan?.steps).toHaveLength(1);
    expect(plan?.steps[0]).toMatchObject({
      id: "pool",
      state: "change",
      params: { remove: true, app: "shop", shared: true },
      reason: expect.stringContaining("web-2, web-3"),
    });
    const other = planPoolRemoval({ app: "shop", facts: facts(["shop", "blog"]) });
    expect(other?.steps[0]?.params).toEqual({ remove: true, app: "shop", shared: false });
    expect(hostPlanHash(plan as HostPlan)).not.toBe(hostPlanHash(other as HostPlan));
  });

  it("is nothing for an app without a pool", () => {
    expect(planPoolRemoval({ app: "shop", facts: undefined })).toBeUndefined();
    expect(planPoolRemoval({ app: "shop", facts: facts(["blog"]) })).toBeUndefined();
    expect(hasPoolProgram(facts(["blog"]), "shop")).toBe(false);
    expect(hasPoolProgram(facts(["shop"]), "shop")).toBe(true);
  });

  it("deletes the credential that 0.2.17 could put there without a program", () => {
    const old = parseAutoscaleFacts("pool-token shop");
    expect(old.pool).toEqual({ files: {}, timers: {}, tokens: ["shop"] });
    expect(poolRemovalStep(old, "shop")).toMatchObject({
      title: expect.stringContaining("credential"),
      params: { remove: true, app: "shop", shared: false },
    });
  });

  it("removes the shared files with --undo-host only when no app has a pool", () => {
    expect(poolUndoStep(undefined)).toBeUndefined();
    expect(poolUndoStep(facts(["shop"]))).toBeUndefined();
    const left = poolUndoStep(facts([]));
    expect(left?.params).toEqual({ remove: true, shared: true });
    const scripts = scriptsOf(left as HostStep);
    if (SH_AVAILABLE) {
      for (const text of [scripts.check, scripts.apply, scripts.verify]) {
        expect(shSyntax(text)).toEqual({ ok: true, stderr: "" });
      }
    }
  });

  it("refuses a step it didn't make", () => {
    const step = removal();
    const wrong: NonNullable<HostStep["params"]>[] = [
      { remove: true, app: "shop" },
      { ...step.params, app: "../x" },
    ];
    for (const params of wrong) {
      expect(() => poolRemovalStepScripts({ ...step, params })).toThrow();
    }
  });
});

describe.runIf(SH_AVAILABLE)("the removal on app", () => {
  it("is plain sh", () => {
    const { check, apply, verify } = scriptsOf(removal());
    for (const text of [check, apply, verify]) {
      expect(shSyntax(text)).toEqual({ ok: true, stderr: "" });
    }
  });

  it("stops the copies, has everything deleted, and removes the credential once the list is empty", async () => {
    const host = await Host.create([LEFT, GONE]);
    host.put("actions.log", ALERT);
    // What is kept for the created copies: their settings, and each server's key.
    const files = ["created/app.env", "created.round", "created.hosts/101", ".created-web-2.lock"];
    for (const name of files) host.put(name, "x\n");
    const created = [...files, "created.slots", "created.seen", "front.due"];
    host.write("fs/run/opscrew/tunnel/shop", "x\n");
    const secrets = ["slot-web-2.key", "slot-old-9.key", "first-boot-web-2", "first-boot.template"];
    for (const name of secrets) host.write(`fs/etc/opscrew/controllers/shop/${name}`, "x\n");
    expect(host.run(removal(), "check").stdout).toContain("state=change");
    expect(host.run(removal())).toEqual({ status: 0, stdout: "", stderr: "" });
    expect(host.log).toEqual([
      "systemctl stop opscrew-autoscale@shop.timer",
      "systemctl stop opscrew-autoscale@shop.service",
      "start.sh upstreams ",
      ...STOPS,
      `pool run, wanted remove 1 ${BOOT} end `,
      `pool run, wanted remove 1 ${BOOT} end `,
      "systemctl disable --now --quiet opscrew-pool@shop.timer",
      "systemctl stop opscrew-pool@shop.service",
      "systemctl daemon-reload",
      "systemctl start opscrew-autoscale@shop.timer",
    ]);
    for (const path of [
      ...SHARED,
      poolDropInPath("shop"),
      poolRecipePath("shop"),
      "/etc/opscrew/controllers/shop",
      "/run/opscrew/tunnel/shop",
    ]) {
      expect([path, host.has(path)]).toEqual([path, false]);
    }
    for (const name of ["created", ...created]) {
      expect([name, host.has(`/srv/apps/shop/.controllers/${name}`)]).toEqual([name, false]);
    }
    // The paid hour of web-2 isn't over, and the scaling controller asks for nothing until it goes.
    expect(host.get("pool.slots")).toBe(GONE);
    expect(host.get("pool.wanted")).toBe(REMOVE);
    // Another computer whose record still names the pool sees that its list was empty.
    expect(host.has("/srv/apps/shop/.controllers/pool.gone")).toBe(true);
    const last = JSON.parse(host.get("actions.log").trimEnd().split("\n").at(-1) ?? "{}");
    expect(last).toMatchObject({ controller: "pool", action: "resolved", alertOwner: false });
    expect(host.run(removal(), "verify").status).toBe(0);
    expect(host.run(removal(), "check").stdout).toContain("state=in-place");
  });

  it("keeps the credential and the program while anything is left, and says what and why", async () => {
    const host = await Host.create([LEFT]);
    host.put("pool.trouble", "1 delete:web-2 refused-state The token can only read.\n");
    const res = host.run(removal());
    expect(res.status).toBe(1);
    // The provider's reason is last: OpsCrew cuts a long message at its end.
    expect(res.stderr).toContain("aren't all gone: web-2. Their program and credential stay");
    expect(res.stderr.trimEnd()).toMatch(/every minute\. The token can only read$/);
    expect(host.has("/srv/apps/shop/.controllers/pool.gone")).toBe(false);
    for (const path of [...SHARED, poolDropInPath("shop"), poolRecipePath("shop")]) {
      expect([path, host.has(path)]).toEqual([path, true]);
    }
    expect(host.has("/etc/opscrew/controllers/shop/controller-token")).toBe(true);
    expect(host.get("created.slots")).toBe(TABLE);
    expect(host.get("pool.wanted")).toBe(REMOVE);
    expect(host.log.at(-1)).toBe("systemctl start opscrew-autoscale@shop.timer");
    // A deploy comes in between: it brings no copy along, and the removal still goes on.
    host.put("created/image", `ghcr.io/acme/shop@sha256:${HASH}\n`);
    expect(host.bringAll()).toEqual({ status: 0, calls: [] });
    expect(host.get("pool.wanted")).toBe(REMOVE);
    // The next try goes on and finishes.
    host.write("run-1", GONE);
    expect(host.run(removal()).status).toBe(0);
    expect(host.has("/etc/opscrew/controllers/shop")).toBe(false);
  });

  it("goes on while a hold lasts, whose holder then starts and serves none of the copies", async () => {
    const host = await Host.create([LEFT]);
    host.write("fs/srv/apps/shop/.snapshots/.held", "rotation 1\n");
    host.put("active-copies", "app\nweb-2\n");
    expect(host.run(removal()).status).toBe(1);
    expect(host.log.filter((line) => line.startsWith("ssh"))).toEqual(STOPS);
    const files = () => [host.get("active-copies"), host.get("pool.wanted")];
    expect(files()).toEqual(["app\n", REMOVE]);
    // The rotation brings its new settings to every created copy, and finds the pool half gone.
    const holder = { OPSCREW_CREATED_HELD: "1" };
    host.put("created/image", `ghcr.io/acme/shop@sha256:${HASH}\n`);
    expect(host.bringAll(holder)).toEqual({ status: 0, calls: [] });
    expect(files()).toEqual(["app\n", REMOVE]);
    host.write("run-1", GONE);
    expect(host.run(removal()).status).toBe(0);
    // The script stays where another app has a pool.
    host.write(`fs${CREATED_COPIES_SCRIPT}`, renderCreatedCopiesScript());
    expect(host.bringAll(holder)).toEqual({ status: 0, calls: [] });
    expect(files()).toEqual(["app\n", REMOVE]);
    expect(host.has("/srv/apps/shop/.snapshots/.held")).toBe(true);
  });

  it("waits for a worker's last job, but not longer than its grace period", async () => {
    const host = await Host.create([GONE]);
    host.write("long", "");
    host.put("autoscale.json", SCALING.replace('"graceSeconds": 30', '"graceSeconds": 300'));
    const res = host.run(removal());
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(
      "opscrew.note=mailer on job-9 still finishes what it was doing. Its server is deleted all the same.",
    );
    const looks = host.log.filter((line) => line === `ssh ${JOB_9} about`).length;
    expect(looks).toBeGreaterThan(2);
    expect(looks).toBeLessThan(30);
    // The web copy had stopped, so it let that server go, and isn't asked again.
    expect(host.log.filter((line) => line === `ssh ${WEB_2} stop`)).toHaveLength(1);
  });

  it("tells the front proxy again when the run that changed its list couldn't", async () => {
    const host = await Host.create([LEFT]);
    host.write("front-down", "");
    const res = host.run(removal());
    expect(res.stdout).toContain("couldn't be taken out of the traffic first");
    expect(host.has("/srv/apps/shop/.controllers/front.due")).toBe(true);
    rmSync(join(host.root, "front-down"));
    host.write("run-1", GONE);
    expect(host.run(removal()).status).toBe(0);
    expect(host.log.filter((line) => line.startsWith("start.sh"))).toEqual(["start.sh upstreams "]);
    expect(host.has("/srv/apps/shop/.controllers/front.due")).toBe(false);
  });

  it("deletes the servers all the same where the script that stops their copies isn't there", async () => {
    const host = await Host.create([GONE]);
    rmSync(join(host.root, "fs", CREATED_COPIES_SCRIPT));
    const res = host.run(removal());
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("opscrew.note=The copies on servers made on demand couldn't be");
    // Nor its table: then no copy was ever started there, and there is nothing to say.
    const older = await Host.create([GONE]);
    rmSync(join(older.root, "fs", CREATED_COPIES_SCRIPT));
    rmSync(join(older.root, "fs/srv/apps/shop/.controllers/created.slots"));
    expect(older.run(removal())).toEqual({ status: 0, stdout: "", stderr: "" });
  });

  it("goes on after app restarted in the middle: the rerun says for this start that the pool goes", async () => {
    const host = await Host.create([LEFT]);
    expect(host.run(removal()).status).toBe(1);
    host.write("boot_id", `${OTHER_BOOT}\n`);
    // What the program wrote before the restart is no word on now.
    host.write("run-1", GONE);
    expect(host.run(removal()).status).toBe(1);
    expect(host.has("/etc/opscrew/controllers/shop/controller-token")).toBe(true);
    host.write("run-1", gone(OTHER_BOOT));
    expect(host.run(removal()).status).toBe(0);
    expect(host.get("pool.wanted")).toBe(`remove 1 ${OTHER_BOOT}\nend\n`);
    expect(host.has("/etc/opscrew/controllers/shop")).toBe(false);
  });

  it("doesn't take a list from before for an empty one when the provider can't be asked", async () => {
    const host = await Host.create([undefined]);
    host.put("pool.slots", newPoolSlots(BOOT));
    const res = host.run(removal());
    expect(res.status).toBe(1);
    expect(host.has("/etc/opscrew/controllers/shop/controller-token")).toBe(true);
  });

  it.each(["asked run-1 new - 2 - 0", "unsure - new - 2 3 1", "making 101 new 1 2 - 0"])(
    "doesn't take a slot that may have a server for a free one: %s",
    async (slot) => {
      const host = await Host.create([`slots 1 0 ${BOOT} 2\nweb-2 ${slot}\nend\n`]);
      expect(host.run(removal()).status).toBe(1);
      expect(host.has("/etc/opscrew/controllers/shop/controller-token")).toBe(true);
    },
  );

  it("deletes the servers of copies that don't answer all the same", async () => {
    const host = await Host.create([GONE]);
    host.write("silent", "");
    const res = host.run(removal());
    expect(res.status).toBe(0);
    for (const name of ["web-2", "job-9"]) {
      expect(res.stdout).toContain(
        `opscrew.note=The server ${name} doesn't answer, so it isn't known to have stopped. It is deleted all the same.`,
      );
    }
    // Nothing is waited for there.
    expect(host.log.filter((line) => line === `ssh ${WEB_2} about`)).toHaveLength(1);
  });

  it.each([
    ["no record", undefined],
    ["a damaged record", `slots 1 2 ${BOOT} 2\nweb-2 none - new - 2 - 0\n`],
    ["a record from before a restart", gone(OTHER_BOOT)],
  ])("stops every copy first with %s of the slots", async (_what, slots) => {
    const host = await Host.create([GONE]);
    if (slots === undefined) rmSync(join(host.root, "fs/srv/apps/shop/.controllers/pool.slots"));
    else host.put("pool.slots", slots);
    expect(host.run(removal()).status).toBe(0);
    expect(host.log.filter((line) => line.startsWith("ssh"))).toEqual(STOPS);
  });

  it("asks no copy whose slot has no server, and starts none", async () => {
    const host = await Host.create([GONE]);
    host.put("pool.slots", GONE);
    expect(host.run(removal()).status).toBe(0);
    expect(host.log.filter((line) => line.startsWith("ssh"))).toEqual([]);
  });

  it("starts the scaling timer again after an earlier run was cut while it was stopped", async () => {
    const host = await Host.create([GONE]);
    host.write("scaling-stopped", "");
    expect(host.run(removal()).status).toBe(0);
    expect(host.log.at(-1)).toBe("systemctl start opscrew-autoscale@shop.timer");
  });

  it("has time for every copy's calls, the longest job and its margin, and the empty list", () => {
    const calls = 50 * 2 * 30;
    // The last look for a job may begin right before the end of the wait for it.
    const again = calls / 2;
    expect(scriptsOf(removal()).timeoutMs).toBeGreaterThanOrEqual(
      (calls + 600 + 30 + again + 600) * 1000,
    );
  });

  it("changes nothing while a deploy is at work", async () => {
    const host = await Host.create([GONE]);
    host.write("locked", "");
    const res = host.run(removal());
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("no server was deleted");
    expect(host.get("pool.wanted")).toBe(WANTED);
    expect(host.get("active-copies")).toBe("web-2\n");
  });

  it("never forgets servers whose program is gone", async () => {
    const host = await Host.create([GONE]);
    const token = poolRemovalStep(parseAutoscaleFacts("pool-token shop"), "shop") as HostStep;
    spawnSync("sh", [
      "-c",
      `rm -rf '${posix(join(host.root, "fs", poolDropInPath("shop"), ".."))}'`,
    ]);
    const res = host.run(token);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("servers may exist");
    expect(host.has("/etc/opscrew/controllers/shop/controller-token")).toBe(true);
    host.put("pool.slots", GONE);
    expect(host.run(token).status).toBe(0);
    expect(host.has("/etc/opscrew/controllers/shop")).toBe(false);
    // Another app may use the shared files.
    expect(host.has(POOL_CONTROLLER_SCRIPT)).toBe(true);
  });
});

describe.runIf(SH_AVAILABLE)("the install over another pool", () => {
  const install = (desired: DesiredPool) =>
    poolControllerStep(undefined, {
      app: "shop",
      environment: "prod",
      nodeImage: NODE_IMAGE,
      desired,
    });
  const refused = "servers that the new plan doesn't";

  it.each([
    ["fewer slots", pool(["web-2"])],
    ["another location", pool(["web-2", "job-9"], { location: "fsn1" })],
    ["another provider", pool(["web-2", "job-9"], { provider: "scaleway" })],
  ])("refuses %s while the old servers exist", async (_what, desired) => {
    const host = await Host.create([]);
    const res = host.run(install(desired));
    expect([res.status, res.stderr.includes(refused)]).toEqual([1, true]);
    host.put("pool.slots", GONE);
    expect(host.run(install(desired)).stderr).not.toContain(refused);
    // One that came back with an image of app may be from before a server was made.
    host.put("pool.slots", gone(OTHER_BOOT));
    expect(host.run(install(desired)).stderr).toContain(refused);
  });

  it("takes more slots as they come, and clears an earlier removal", async () => {
    const host = await Host.create([]);
    host.put("pool.wanted", REMOVE);
    host.put("pool.gone", "gone\n");
    const res = host.run(install(pool(["web-2", "web-3", "job-9"])));
    expect(res.stderr).not.toContain(refused);
    expect(host.get("pool.wanted")).toBe("");
    expect(host.has("/srv/apps/shop/.controllers/pool.gone")).toBe(false);
  });
});
