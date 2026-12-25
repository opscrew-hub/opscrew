// Feature 100 (T10005): the copy command's worker commands, and the key line that allows them.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { FakeHost } from "./__fixtures__/fake-host";
import { applyApproved, desiredFor, ed25519PublicKey, provision } from "./__fixtures__/helpers";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import {
  COPY_CONTROL_BUSY_EXIT,
  COPY_CONTROL_IDLE_WORKERS_REL,
  COPY_CONTROL_KEY_LINE_RE,
  COPY_CONTROL_SCRIPT,
  COPY_CONTROL_WORKERS_VERSION,
  CopyControlWorkerStatusSchema,
  copyControlKeyIsolationIssues,
  copyControlKeyLine,
  copyControlScriptSha256,
  copyControlStepScripts,
  planCopyControl,
  renderCopyControlScript,
} from "./copy-control";
import { hostPlanHash } from "./hash";
import { inspectHost } from "./inspect";
import { planHost } from "./plan";

const IMAGE = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
const IDLE = `/srv/apps/shop/${COPY_CONTROL_IDLE_WORKERS_REL}/mailer`;

describe("a plan without scaled workers", () => {
  it("installs a script without worker commands, and the same key line as before", () => {
    expect(renderCopyControlScript()).not.toContain("worker-");
    const key = ed25519PublicKey();
    const bare = key.split(" ").slice(0, 2).join(" ");
    expect(copyControlKeyLine(key, "shop")).toBe(
      `restrict,command="/usr/local/sbin/opscrew-copy-control shop" ${bare} opscrew-copy-control:shop`,
    );
    const [step] = planCopyControl({ app: "shop", enabled: true, publicKey: key }).steps;
    expect(Object.keys(step?.params ?? {})).toEqual([
      "app",
      "scriptVersion",
      "scriptSha256",
      "publicKey",
      "publicKeySha256",
    ]);
  });
});

function harnessForTest(): ShellHarness {
  const harness = new ShellHarness();
  onTestFinished(() => harness.dispose());
  return harness;
}

/** The copy server's app folder, the script, and a `docker` with `containers` of `mailer`. */
function copyServer(harness: ShellHarness, containers: readonly string[] = ["true 0"]) {
  harness.write(COPY_CONTROL_SCRIPT, harness.rooted(renderCopyControlScript({ workers: true })));
  chmodSync(harness.native(COPY_CONTROL_SCRIPT), 0o755);
  harness.write("/srv/apps/shop/compose.yaml", "services: {}\n");
  harness.write("/srv/apps/shop/.env", `APP_IMAGE=${IMAGE}\n`);
  containers.forEach((state, i) => {
    harness.write(`/state/c${i}`, `${state}\n`);
  });
  harness.write("/state/ids", containers.map((_, i) => `c${i}\n`).join(""));
  harness.stub(
    "docker",
    `if [ -f "$S/broken" ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi
case "$1" in
  ps)
    printf '%s\\n' "$*" >> "$S/ps.log"
    cat "$S/ids" ;;
  inspect)
    for a do id="$a"; done
    cat "$S/$id" ;;
  image) [ ! -f "$S/no-image" ] ;;
  compose) printf '%s image=%s\\n' "$*" "\${APP_IMAGE:-}" >> "$S/compose.log" ;;
  *) exit 9 ;;
esac`,
  );
  return (command: string, args: readonly string[] = ["shop", "--workers", "mailer,reports"]) => {
    const res = spawnSync(
      "sh",
      [
        "-c",
        'PATH="$1/bin:/usr/bin:/bin"; export PATH; shift; exec sh "$@"',
        "_",
        harness.root,
        harness.posix(COPY_CONTROL_SCRIPT),
        ...args,
      ],
      {
        cwd: join(harness.dir, "work"),
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", SSH_ORIGINAL_COMMAND: command },
      },
    );
    return { status: res.status, stdout: res.stdout.trim(), stderr: res.stderr.trim() };
  };
}

describe.skipIf(!BASH_AVAILABLE)("opscrew-copy-control <app> --workers <names>", () => {
  it("accepts only the worker commands, for only the named workers", async () => {
    const harness = harnessForTest();
    const run = copyServer(harness);
    for (const command of [
      "status",
      "stats",
      "start",
      "stop",
      `rollback sha256:${"a".repeat(64)}`,
      "worker-status app",
      "worker-stop billing",
      "worker-stop mail",
      "worker-stop mailer,reports",
      "worker-stop -mailer",
      "worker-status",
      "worker-start mailer reports",
      "worker-stop mailer;id",
      "worker-remove mailer",
    ]) {
      const res = run(command);
      expect([command, res.status]).toEqual([command, 2]);
      expect(res.stderr).toMatch(/^opscrew-copy-control: refused /);
    }
    expect(harness.exists("/state/compose.log")).toBe(false);
  });

  it("refuses worker commands without the names, and a malformed list", async () => {
    const harness = harnessForTest();
    const run = copyServer(harness);
    expect(run("worker-stop mailer", ["shop"])).toMatchObject({ status: 2 });
    for (const names of ["", ",", "mailer,", "mailer reports", "Mailer", "1st"]) {
      expect([names, run("worker-stop mailer", ["shop", "--workers", names]).status]).toEqual([
        names,
        2,
      ]);
    }
    expect(harness.exists("/state/compose.log")).toBe(false);
  });

  it("counts the worker's own containers, without a reading's, and says how they ended", async () => {
    const harness = harnessForTest();
    const run = copyServer(harness, ["true 0", "false 137", "false 0"]);
    const res = run("worker-status mailer");
    expect(CopyControlWorkerStatusSchema.parse(JSON.parse(res.stdout))).toEqual({
      app: "shop",
      worker: "mailer",
      containers: 3,
      running: 1,
      exitCode: 137,
    });
    expect(harness.read("/state/ps.log")).toContain("label=com.docker.compose.oneoff=False");
    expect(harness.read("/state/ps.log")).toContain("label=com.docker.compose.project=shop");
  });

  it("never reports a worker as stopped when Docker doesn't answer", async () => {
    const harness = harnessForTest();
    const run = copyServer(harness);
    harness.write("/state/broken", "");
    expect(run("worker-status mailer")).toEqual({
      status: 3,
      stdout: "",
      stderr: "opscrew-copy-control: refused docker",
    });
  });

  it("starts a worker on the version in .env and forgets it was stopped", async () => {
    const harness = harnessForTest();
    const run = copyServer(harness);
    harness.write(IDLE, "");
    expect(run("worker-start mailer").status).toBe(0);
    expect(harness.read("/state/compose.log")).toMatch(
      new RegExp(`up -d --no-deps --pull never mailer image=${IMAGE}`),
    );
    expect(harness.exists(IDLE)).toBe(false);

    harness.write("/state/no-image", "");
    expect(run("worker-start mailer").stderr).toContain("refused image-missing");
    harness.write("/srv/apps/shop/.env", "APP_IMAGE=ghcr.io/acme/shop:latest\n");
    expect(run("worker-start mailer").stderr).toContain("refused env-invalid");
  });

  it("marks a worker as stopped and sends Docker's own stop, without a shorter time", async () => {
    const harness = harnessForTest();
    const run = copyServer(harness);
    expect(JSON.parse(run("worker-stop mailer").stdout)).toEqual({
      app: "shop",
      worker: "mailer",
      action: "stop",
    });
    expect(harness.exists(IDLE)).toBe(true);
    // The stop goes on after the answer.
    expect(await until(harness, "/state/compose.log")).toMatch(/ stop mailer image=\n$/);
  });
});

/** Waits for what a command left running in the background. */
async function until(harness: ShellHarness, path: string): Promise<string | undefined> {
  // The shell makes the file before the command writes its line.
  const written = () => harness.exists(path) && harness.read(path)?.endsWith("\n");
  for (let i = 0; i < 100 && !written(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return harness.read(path);
}

describe.skipIf(!BASH_AVAILABLE)("a worker command while something else is at work there", () => {
  it.each(["worker-start", "worker-stop"])("%s says so and changes nothing", (command) => {
    const harness = harnessForTest();
    const run = copyServer(harness);
    const busy = {
      status: COPY_CONTROL_BUSY_EXIT,
      stdout: '{"app":"shop","worker":"mailer","action":"busy"}',
      stderr: "",
    };
    if (command === "worker-start") harness.write(IDLE, "");
    const idle = harness.exists(IDLE);
    harness.stub("flock", '[ ! -f "$S/deploying" ]', { log: false });
    harness.write("/state/deploying", "");
    expect(run(`${command} mailer`)).toEqual(busy);
    // Reading never waits for a deploy.
    expect(run("worker-status mailer").status).toBe(0);
    harness.stub("flock", "exit 0", { log: false });
    harness.write("/srv/apps/shop/.snapshots/.held", "restore\n");
    expect(run(`${command} mailer`)).toEqual(busy);
    rmSync(harness.native("/srv/apps/shop/.snapshots/.held"));
    harness.write("/srv/apps/shop/.maintenance", "{}\n");
    expect(run(`${command} mailer`)).toEqual(busy);
    expect(harness.exists("/state/compose.log")).toBe(false);
    expect(harness.exists(IDLE)).toBe(idle);
  });

  it.skipIf(!existsSync("/usr/bin/flock"))(
    "holds the deploy's lock while it starts one, and leaves none to a stop that goes on",
    async () => {
      const harness = harnessForTest();
      const run = copyServer(harness);
      harness.stub("flock", 'exec /usr/bin/flock "$@"', { log: false });
      const lock = harness.posix("/srv/apps/shop/.start.lock");
      // The stop waits for the command that started it to exit and free the lock; one that holds the
      // lock itself waits in vain, and says "held" well within `until`'s 20 seconds.
      harness.stub(
        "docker",
        `case "$*" in
  *" up "*) if /usr/bin/flock -n '${lock}' true; then echo free; else echo held; fi > "$S/up" ;;
  *" stop "*) if /usr/bin/flock -w 10 '${lock}' true; then echo free; else echo held; fi > "$S/.stop"; mv "$S/.stop" "$S/stop" ;;
esac`,
      );
      expect(run("worker-start mailer").status).toBe(0);
      expect(harness.read("/state/up")).toBe("held\n");
      expect(run("worker-stop mailer").status).toBe(0);
      expect(await until(harness, "/state/stop")).toBe("free\n");
    },
  );
});

describe.skipIf(!BASH_AVAILABLE)("a worker this server no longer has", () => {
  const KEY = ed25519PublicKey();
  const KEYS = "/home/deploy/.ssh/authorized_keys";

  /** The key line allows mailer and reports; the plan now has only `workers` here. */
  function rekey(harness: ShellHarness, workers: string[] | undefined, planWorkers?: string[]) {
    harness.write(KEYS, `${copyControlKeyLine(KEY, "shop", ["mailer", "reports"])}\n`);
    harness.stub("getent", `echo "deploy:x:1000:1000::${harness.posix("/home/deploy")}:/bin/sh"`);
    harness.stub("runuser", 'shift 3; exec "$@"');
    const [step] = planCopyControl({
      app: "shop",
      enabled: true,
      publicKey: KEY,
      workers,
      planWorkers,
    }).steps;
    if (step === undefined) throw new Error("no step");
    const dir = "SCRIPT_DIR='/usr/local/sbin'";
    const { apply } = copyControlStepScripts(step);
    expect(apply).toContain(dir);
    return () =>
      harness.run(apply.replace(dir, `SCRIPT_DIR='${harness.posix("/usr/local/sbin")}'`));
  }

  it("is stopped with the old key line's command before the line changes", async () => {
    // A worker that left the plan, that is on other servers only, or whose server is a web copy now.
    for (const [workers, planWorkers] of [
      [["reports"], ["reports"]],
      [undefined, []],
    ] as const) {
      const harness = harnessForTest();
      copyServer(harness);
      const res = rekey(harness, workers && [...workers], [...planWorkers])();
      expect(res).toMatchObject({ status: 0, stderr: "" });
      expect(res.stdout).toContain("copy-control.dropped=mailer\n");
      // The fake's container goes on after its stop: on its way out, so only that is said.
      expect(res.stdout).toMatch(/^opscrew\.note=Worker mailer still finishes its current job/m);
      expect(harness.exists(IDLE)).toBe(true);
      expect(await until(harness, "/state/compose.log")).toMatch(/ stop mailer image=\n/);
      expect(harness.read(KEYS)).not.toContain("mailer");
    }
  });

  it("keeps the line, so the next run tries again, when a deploy is at work or the stop fails", () => {
    const harness = harnessForTest();
    copyServer(harness);
    const apply = rekey(harness, ["reports"], ["reports"]);
    const before = harness.read(KEYS);
    harness.stub("flock", "exit 1", { log: false });
    const busy = apply();
    expect(busy.status).not.toBe(0);
    expect(busy.stderr).toMatch(
      /^opscrew: This plan has no copy of worker "mailer" .*a deploy, a restore or a rotation/,
    );
    harness.stub("flock", "exit 0", { log: false });
    harness.write(COPY_CONTROL_SCRIPT, "exit 3\n");
    const failed = apply();
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("compose.yaml stop mailer");
    expect(harness.read(KEYS)).toBe(before);
    // Stopped by hand: nothing is left to hold the step up.
    harness.write("/state/ids", "");
    expect(apply().status).toBe(0);
    expect(harness.read(KEYS)).toContain("--workers reports");
  });

  it("gets its stop once more after the change, and is named when it was started in between", () => {
    const harness = harnessForTest();
    copyServer(harness);
    // The earlier controller's start comes right before the line changes.
    harness.stub("base64", `rm -f '${harness.posix(IDLE)}'; exec /usr/bin/base64 "$@"`);
    const again = rekey(harness, ["reports"], ["reports"])();
    expect(again).toMatchObject({ status: 0, stderr: "" });
    expect(harness.exists(IDLE)).toBe(true);
    expect(again.stdout).toContain("still finishes its current job");

    const other = harnessForTest();
    copyServer(other);
    other.stub("flock", '[ ! -f "$S/deploying" ]', { log: false });
    other.stub(
      "base64",
      `rm -f '${other.posix(IDLE)}'; : > "$S/deploying"; exec /usr/bin/base64 "$@"`,
    );
    const lost = rekey(other, ["reports"], ["reports"])();
    expect(lost.status).toBe(0);
    expect(lost.stdout).toMatch(
      /^opscrew\.note=.*started again there.*compose\.yaml stop mailer$/m,
    );
  });

  it("goes on running when the plan just stops scaling it", () => {
    const harness = harnessForTest();
    copyServer(harness);
    const res = rekey(harness, ["reports"], ["mailer", "reports"])();
    expect(res).toMatchObject({ status: 0, stdout: "copy-control.dropped=mailer\n" });
    expect(harness.exists(IDLE)).toBe(false);
    expect(harness.read(KEYS)).toContain("--workers reports");
  });

  it("stops by its containers once a release's compose.yaml has no such worker", async () => {
    const harness = harnessForTest();
    const run = copyServer(harness);
    harness.stub(
      "docker",
      `case "$1" in
  compose) echo "no such service: mailer" >&2; exit 1 ;;
  ps) echo c0 ;;
  stop) echo "$*" > "$S/stopping"; mv "$S/stopping" "$S/stopped" ;;
esac`,
    );
    expect(run("worker-stop mailer").status).toBe(0);
    expect(await until(harness, "/state/stopped")).toBe("stop c0\n");
  });
});

describe("the copy-control step with workers", () => {
  const KEY = ed25519PublicKey();

  it("binds the workers' names into the plan's hash and the key line", () => {
    const plan = (workers?: string[]) =>
      planCopyControl({ app: "shop", enabled: true, publicKey: KEY, workers });
    const hashes = [plan(), plan(["mailer"]), plan(["mailer", "reports"])].map(hostPlanHash);
    expect(new Set(hashes).size).toBe(3);
    expect(plan(["mailer", "reports"]).steps[0]?.params).toMatchObject({
      workers: "mailer,reports",
      scriptVersion: COPY_CONTROL_WORKERS_VERSION,
      scriptSha256: copyControlScriptSha256({ workers: true }),
    });
    const [moved] = planCopyControl({
      app: "shop",
      enabled: true,
      publicKey: KEY,
      workers: ["reports"],
      planWorkers: ["reports"],
    }).steps;
    expect(moved?.params).toMatchObject({ workers: "reports", planWorkers: "reports" });
    expect(moved?.reason).toBe(
      "If an earlier plan scaled a worker here that this plan no longer has on this server, its copy stops after its current job.",
    );
    const line = copyControlKeyLine(KEY, "shop", ["mailer", "reports"]);
    expect(line).toMatch(/^restrict,command="[^"]+ shop --workers mailer,reports" ssh-ed25519 /);
    expect(line).toMatch(new RegExp(COPY_CONTROL_KEY_LINE_RE));
    for (const bad of [[], ["a b"], ['x" evil'], ["Mailer"], ["mailer", "mailer"]]) {
      expect(() => copyControlKeyLine(KEY, "shop", bad)).toThrow();
    }
  });

  it("installs, settles, and changes when the names change", async () => {
    const fake = new FakeHost();
    const desired = desiredFor(fake);
    await provision(fake, desired);
    const { app } = desired;
    const install = async (workers?: string[]) =>
      planCopyControl({
        app,
        enabled: true,
        publicKey: KEY,
        workers,
        facts: await inspectHost(fake),
      });
    const first = await install(["mailer"]);
    expect(first.steps[0]?.state).toBe("change");
    await applyApproved(fake, first);
    const facts = await inspectHost(fake);
    expect(facts.copyControl?.version).toBe(COPY_CONTROL_WORKERS_VERSION);
    expect(facts.deployUser?.copyControlKeys).toEqual([copyControlKeyLine(KEY, app, ["mailer"])]);
    // The deploy key's step keeps the line.
    expect(planHost(facts, desired, "x").steps.find((s) => s.id === "deploy-key")?.state).toBe(
      "in-place",
    );
    expect((await install(["mailer"])).steps[0]?.state).toBe("in-place");

    // Its own older line is replaced, not taken for a misplaced key.
    const wider = await install(["mailer", "reports"]);
    expect(wider.findings).toEqual([]);
    expect(wider.steps[0]?.state).toBe("change");
    await applyApproved(fake, wider);
    expect((await inspectHost(fake)).deployUser?.copyControlKeys).toEqual([
      copyControlKeyLine(KEY, app, ["mailer", "reports"]),
    ]);
    const web = await install();
    expect(web.findings).toEqual([]);
    await applyApproved(fake, web);
    expect((await inspectHost(fake)).deployUser?.copyControlKeys).toEqual([
      copyControlKeyLine(KEY, app),
    ]);

    const issues = (lines: string[], workers?: string[]) =>
      copyControlKeyIsolationIssues({
        app,
        publicKey: KEY,
        servers: [
          {
            name: "w-2",
            role: "copy",
            workers,
            facts: {
              apps: [],
              previews: [],
              runners: [],
              deployUser: { ...facts.deployUser, copyControlKeys: lines },
            } as never,
          },
        ],
      });
    expect(issues([copyControlKeyLine(KEY, app, ["mailer"])], ["mailer"])).toEqual([]);
    expect(issues([copyControlKeyLine(KEY, app, ["mailer"])], ["reports"])).toHaveLength(1);
  });
});
