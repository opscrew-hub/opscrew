/**
 * How a deploy, a rollback and a rotation wait for the game in LinuxGSM's image (#650): the switch's
 * own lines in a real shell, with a fake Docker that goes through a container's life and a fake clock.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { noWebPlan, testContext } from "../__fixtures__/plans";
import { fakeBin, runSh, shWorks } from "./__fixtures__/sh";
import { renderWorkflowFiles } from "./index";
import { linuxgsmFailed, linuxgsmImageCheck } from "./linuxgsm-wait";
import { rollbackCommands, switchApp, switchCommands } from "./switch";

const linuxgsm = (installSeconds?: number, healthTimeoutSeconds?: number) => {
  const plan = noWebPlan({
    builder: "own-dockerfile",
    healthCheck: { kind: "linuxgsm", ...(installSeconds === undefined ? {} : { installSeconds }) },
  });
  return DeployPlanSchema.parse({
    ...plan,
    deploy: { ...plan.deploy, ...(healthTimeoutSeconds ? { healthTimeoutSeconds } : {}) },
  });
};

/** What the container is from `at` seconds after the switch on. */
interface Moment {
  at: number;
  status?: string;
  restarts?: number;
  /** When the container's program started, in seconds after the switch. */
  started?: number;
  error?: boolean;
  /** The health log's words, each with its second after the switch. */
  log?: readonly (readonly [number, string])[];
}

const BEGIN = Date.UTC(2026, 11, 26, 10, 0, 0);
const iso = (seconds: number) => new Date(BEGIN + seconds * 1000).toISOString();
const digits = (seconds: number) => iso(seconds).replace(/\D/g, "").slice(0, 14);

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "opscrew-lgsm-wait-")).replaceAll("\\", "/");
  writeFileSync(join(work, "clock"), "0");
  fakeBin(work, {
    date: `#!/bin/sh\nif [ "$*" = +%s ]; then echo $((1000 + $(cat "$WORK/clock"))); else echo now; fi`,
    sleep: `#!/bin/sh\necho $(($(cat "$WORK/clock") + $1)) > "$WORK/clock"`,
    docker: [
      "#!/bin/sh",
      'echo "$*" >> "$WORK/run/docker.log"',
      'case "$1 $2" in',
      '  "compose ps") echo c1 ;;',
      '  "image inspect") cat "$WORK/image-env" ;;',
      '  "inspect --format")',
      // Before the switch: Docker's health of the container that is there, and what its check printed.
      '    case "$3" in *.State.Health.Status*) cat "$WORK/run/before"; exit 0 ;; esac',
      '    now="$(cat "$WORK/clock")"; i=0; file=""',
      '    while [ -f "$WORK/run/at-$i" ]; do',
      '      if [ "$(head -n 1 "$WORK/run/at-$i")" -le "$now" ]; then file="$WORK/run/at-$i"; fi',
      "      i=$((i + 1))",
      "    done",
      '    tail -n +2 "$file" ;;',
      "esac",
    ].join("\n"),
  });
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** Runs the switch over `moments`; `mode` is the start script's, none for a rollback or a rotation. */
function run(moments: readonly Moment[], { plan = linuxgsm(), mode = "deploy", before = "" } = {}) {
  rmSync(join(work, "run"), { recursive: true, force: true });
  mkdirSync(join(work, "run"));
  writeFileSync(join(work, "clock"), "0");
  writeFileSync(join(work, "run", "before"), before);
  moments.forEach(({ at, status = "running", restarts = 0, started = 0, error, log = [] }, i) => {
    const head = [status, restarts, iso(started), ...(error ? ["error"] : [])].join(" ");
    const lines = log.map(([second, word]) => `${digits(second)} ${word}`);
    writeFileSync(join(work, "run", `at-${i}`), `${[at, head, ...lines].join("\n")}\n`);
  });
  const script = [
    "set -eu",
    'cd "$WORK"',
    // Vitest's own MODE is in the environment.
    mode === "" ? "unset MODE" : `MODE=${mode}`,
    'keep_failed() { echo "kept $1 $3"; }',
    ...switchApp(plan, "", ['keep_failed app "$id" health', ...linuxgsmFailed(plan, "LOGS")], [], {
      writeEnv: ":",
    }),
    "echo switched",
  ];
  const { status, output } = runSh(script, [], { WORK: work });
  const calls = readFileSync(join(work, "run", "docker.log"), "utf8");
  return {
    status,
    output,
    removed: calls.includes("rm -f c1"),
    recreated: calls.includes("--force-recreate"),
    seconds: Number(readFileSync(join(work, "clock"), "utf8")),
  };
}
const checks = (from: number, to: number, word: string): [number, string][] =>
  Array.from({ length: Math.floor((to - from) / 5) + 1 }, (_, i) => [from + i * 5, word]);

describe.skipIf(!shWorks())("the wait for a game in LinuxGSM's image", () => {
  it("lets an install take its time, then wants the game up for 30 seconds", () => {
    const result = run([
      { at: 0 },
      { at: 5, log: [[5, "working"]] },
      { at: 1200, log: [[1200, "running"]] },
    ]);
    expect(result).toMatchObject({ status: 0, removed: false, seconds: 1230 });
    expect(result.output).toContain("LinuxGSM is still installing or updating the game (10 of at");
    expect(result.output).toContain("switched");
  });

  it("fails and removes a version whose game never starts, and says so", () => {
    const result = run([{ at: 0 }, { at: 5, log: [[5, "down"]] }]);
    expect(result).toMatchObject({ status: 1, removed: true, seconds: 120 });
    expect(result.output).toContain("kept app health");
    expect(result.output).toContain("::error::The game did not start");
    expect(result.output).toContain("120 seconds");
    expect(result.output).not.toContain("Restarts of the container");
    expect(result.output).not.toContain("switched");
  });

  it("takes a game that LinuxGSM stopped, or a check that prints nothing, for one that is down", () => {
    expect(run([{ at: 0, log: [[5, "stopped"]] }])).toMatchObject({ status: 1, seconds: 120 });
    const odd = [
      [5, "running"],
      [15, "Health check exceeded timeout (10s)"],
    ] as const;
    expect(run([{ at: 0, log: odd }]).status).toBe(1);
  });

  it("passes when the first start fails and the second runs the game", () => {
    const result = run([
      { at: 0 },
      { at: 5, log: [[5, "working"]] },
      { at: 40, log: [[40, "down"]] },
      { at: 60, status: "restarting", restarts: 1, log: [[40, "down"]] },
      { at: 65, restarts: 1, started: 63, log: [[40, "down"]] },
      { at: 70, restarts: 1, started: 63, log: [[70, "working"]] },
      { at: 100, restarts: 1, started: 63, log: [[100, "running"]] },
    ]);
    expect(result).toMatchObject({ status: 0, removed: false, seconds: 130 });
    expect(result.output).toContain("Docker started it again (restarts so far: 1)");
  });

  it("fails a game that restarts for ever once its idle seconds add up, with the number", () => {
    const moments: Moment[] = [];
    for (let i = 0; i < 40; i += 1) {
      const started = i * 60;
      const at = (second: number, log: Moment["log"]) =>
        moments.push({ at: started + second, restarts: i, started, log });
      at(0, []);
      at(10, [[started + 10, "working"]]);
      at(30, [[started + 30, "down"]]);
    }
    const result = run(moments);
    expect(result).toMatchObject({ status: 1, removed: true });
    // 40 idle seconds of each 60: the limit of 120 is reached in the third or fourth round.
    expect(result.seconds).toBeGreaterThan(150);
    expect(result.seconds).toBeLessThan(240);
    expect(result.output).toMatch(/Restarts of the container while OpsCrew waited: [23]\./);
  });

  it("starts a new container in a deploy when the game in the one that is there is down", () => {
    const up: Moment[] = [{ at: 0, log: [[5, "running"]] }];
    for (const before of [
      "unhealthy\nrunning\ndown\n",
      "unhealthy\nstopped\n\n",
      "starting\ndown\n",
    ]) {
      expect(run(up, { before })).toMatchObject({ status: 0, recreated: true });
      for (const mode of ["rollback", ""]) {
        expect(run(up, { before, mode })).toMatchObject({ status: 0, recreated: false });
      }
    }
    // The game runs, LinuxGSM works on it, nothing is known yet, or there is no container or check.
    for (const before of [
      "healthy\nrunning\n",
      "healthy\ndown\n",
      "unhealthy\ndown\nworking\n",
      "unhealthy\nworking\nHealth check exceeded timeout (10s)\n",
      "starting\nworking\n",
      "starting\n",
      "\n",
      "",
    ]) {
      expect(run(up, { before })).toMatchObject({ status: 0, recreated: false });
    }
  });

  /** `tries` tries of `seconds` each: LinuxGSM works for `work` seconds, then the game is down. */
  const failing = (tries: number, seconds: number, work: number): Moment[] =>
    Array.from({ length: tries }, (_, restarts) => {
      const started = restarts * seconds;
      const at = (second: number, log: Moment["log"]): Moment => ({
        at: started + second,
        restarts,
        started,
        log,
      });
      return [at(0, []), at(5, [[started + 5, "working"]]), at(work, [[started + work, "down"]])];
    }).flat();

  it("ends a start that fails again and again at its idle seconds, and says how often it failed", () => {
    // LinuxGSM fetches its files anew in each try, and the container ends 75 seconds after the start.
    const result = run(failing(20, 115, 40));
    expect(result).toMatchObject({ status: 1, removed: true });
    // 80 idle seconds in the first try, the rest in the second: the work in between resets nothing.
    expect(result.seconds).toBeGreaterThan(180);
    expect(result.seconds).toBeLessThan(230);
    expect(result.output).toContain("::error::The game failed to start 2 times");
    expect(result.output).toContain("`LOGS`");
    expect(result.output).not.toContain("installed or updated nothing");
  });

  it("never calls it an install when the last of many failed tries is at work at the limit", () => {
    const result = run(failing(40, 100, 85), { plan: linuxgsm(350) });
    expect(result).toMatchObject({ status: 1, removed: true, seconds: 350 });
    expect(result.output).toContain("::error::The game failed to start 3 times");
    expect(result.output).not.toContain("still installing or updating the game after");
    expect(result.output).toContain("LinuxGSM works on the game again after 2 failed starts");
    expect(result.output).toContain("installSeconds");
  });

  it("counts no try as failed that ended while LinuxGSM still worked on the game", () => {
    // Downloads that break off, or restarts by hand: the container ends in the middle of the work.
    const broken = failing(3, 100, 300).filter(({ log = [] }) => log[0]?.[1] !== "down");
    const result = run(broken, { plan: linuxgsm(600) });
    expect(result).toMatchObject({ status: 1, removed: false, seconds: 600 });
    expect(result.output).toContain("still installing or updating the game after 10 minutes");
    expect(result.output).toContain("Restarts of the container while OpsCrew waited: 2.");
    expect(result.output).not.toContain("failed start");
    // A wait before the work, such as a start script's own, is no failed try either.
    const waits = broken.flatMap((moment) =>
      moment.log?.length === 0
        ? [moment, { ...moment, at: moment.at + 2, log: [[moment.at + 2, "down"]] as const }]
        : [{ ...moment, at: moment.at + 10, log: [[moment.at + 10, "working"]] as const }],
    );
    const later = run(waits, { plan: linuxgsm(600) });
    expect(later).toMatchObject({ status: 1, removed: false, seconds: 600 });
    expect(later.output).not.toContain("failed start");
  });

  it("counts an install's time on across a restart in the middle of it", () => {
    const moments: Moment[] = [
      { at: 0, log: [[5, "working"]] },
      { at: 600, status: "restarting", restarts: 1, log: [[595, "working"]] },
      { at: 610, restarts: 1, started: 605, log: [[595, "working"]] },
      { at: 615, restarts: 1, started: 605, log: [[615, "working"]] },
    ];
    const passes = run([
      ...moments,
      { at: 1000, restarts: 1, started: 605, log: [[1000, "running"]] },
    ]);
    expect(passes).toMatchObject({ status: 0, seconds: 1030 });
    const late = run(moments);
    expect(late).toMatchObject({ status: 1, removed: false, seconds: 1800 });
    expect(late.output).toContain("still installing or updating the game after 30 minutes");
    expect(late.output).toContain("Restarts of the container while OpsCrew waited: 1.");
  });

  it("never reads an earlier start's word as the new container's", () => {
    const old = { restarts: 1, started: 50 };
    const result = run([
      { at: 0, log: [[5, "down"]] },
      { at: 45, status: "restarting", restarts: 1, log: [[40, "running"]] },
      { at: 50, ...old, log: checks(10, 50, "running") },
    ]);
    expect(result).toMatchObject({ status: 1, seconds: 120 });
  });

  it("fails at once when the container restarts within the 30 seconds after the game came up", () => {
    const result = run([
      { at: 0, log: [[5, "running"]] },
      { at: 20, restarts: 1, started: 18, log: [[15, "running"]] },
    ]);
    expect(result).toMatchObject({ status: 1, removed: true, seconds: 20 });
    expect(result.output).toContain("did not keep running for 30 seconds");
  });

  it("starts the 30 seconds again when the game goes down in between", () => {
    const result = run([
      { at: 0, log: [[5, "running"]] },
      { at: 15, log: [[15, "down"]] },
      { at: 25, log: [[25, "running"]] },
    ]);
    expect(result).toMatchObject({ status: 0, seconds: 55 });
  });

  it("warns, and does not fail, when someone stopped the container meanwhile", () => {
    const result = run([
      { at: 0, log: [[5, "working"]] },
      { at: 30, status: "exited" },
    ]);
    expect(result).toMatchObject({ status: 0, removed: false, seconds: 35 });
    expect(result.output).toContain("::warning::");
    const refused = run([{ at: 0, status: "exited", error: true }]);
    expect(refused.status).toBe(1);
  });

  it("waits less in a rollback or a rotation, and leaves the container there", () => {
    for (const mode of ["rollback", ""]) {
      const result = run([{ at: 0, log: [[5, "working"]] }], { mode });
      expect(result).toMatchObject({ status: 1, removed: false, seconds: 420 });
      expect(result.output).toContain("after 7 minutes");
      expect(result.output).toContain("deploy.healthTimeoutSeconds");
      expect(result.output).not.toContain("installSeconds");
      expect(result.output).not.toMatch(/first deploy|previous version/);
      const down = run([{ at: 0, log: [[5, "down"]] }], { mode });
      expect(down.output).not.toContain("previous version");
      expect(down.output).toContain("puts the version that ran before it back, if it can.");
      const again = run(failing(40, 100, 85), { mode });
      expect(again).toMatchObject({ status: 1, removed: false });
      expect(again.output).toMatch(/The game failed to start \d times/);
      expect(again.output).not.toContain("installSeconds");
      expect(down).toMatchObject({ status: 1, removed: false, seconds: 120 });
    }
  });

  it("follows the plan's own times", () => {
    const plan = linuxgsm(600, 300);
    expect(run([{ at: 0, log: [[5, "working"]] }], { plan }).seconds).toBe(600);
    expect(run([{ at: 0, log: [[5, "down"]] }], { plan }).seconds).toBe(300);
  });

  it("refuses an image that isn't LinuxGSM's before the switch, but never in a rollback", () => {
    mkdirSync(join(work, "run"));
    const check = (env: string, mode: string) => {
      writeFileSync(join(work, "image-env"), env);
      return runSh(
        ["set -eu", `MODE=${mode}`, "APP_IMAGE=i", ...linuxgsmImageCheck(linuxgsm())],
        [],
        { WORK: work },
      );
    };
    expect(check("PATH=/bin\nGAMESERVER=vhserver\n", "deploy").status).toBe(0);
    const refused = check("PATH=/bin\nGAMESERVER=\n", "deploy");
    expect(refused.status).toBe(1);
    expect(refused.output).toContain("LinuxGSM");
    expect(check("PATH=/bin\n", "rollback").status).toBe(0);
  });
});

describe("the scripts and jobs of a game in LinuxGSM's image", () => {
  it("are POSIX sh, and refuse the image between the pull and the switch", () => {
    const start = switchCommands(linuxgsm(), []).join("\n");
    const back = rollbackCommands(linuxgsm()).join("\n");
    for (const input of [start, back]) {
      expect(spawnSync("sh", ["-n"], { input }).stderr?.toString()).toBe("");
      expect(input).toContain("linuxgsm_wait");
    }
    const at = (text: string) => start.indexOf(text);
    expect(at("docker compose pull")).toBeLessThan(at("GAMESERVER="));
    expect(at("GAMESERVER=")).toBeLessThan(
      at("docker compose up -d --no-deps --remove-orphans $_recreate app"),
    );
    // An app with another check starts as before.
    const other = switchCommands(noWebPlan({ healthCheck: { kind: "process" } }), []).join("\n");
    expect(other).toContain("docker compose up -d --no-deps --remove-orphans app");
    expect(other).not.toContain("_recreate");
    expect(back).not.toContain("GAMESERVER=");
  });

  it("let the step after a cancelled deploy wait for the install, and a job run two hours, or three for the longest one", () => {
    const files = (provider: string, registry: string, more = {}, install = 5400) => {
      const plan = linuxgsm(install);
      const cicd = { ...plan.cicd, provider, registry, ...more };
      return renderWorkflowFiles(DeployPlanSchema.parse({ ...plan, cicd }), {
        ...testContext(),
        pinnedTarget: { host: "198.51.100.10", knownHosts: "198.51.100.10 ssh-ed25519 AAAA" },
      })
        .map((file) => file.content)
        .join("\n");
    };
    expect(files("github-actions", "ghcr")).toContain("flock -w 6300 7");
    expect(files("azure-pipelines", "ghcr", { registryHost: "ghcr.io/acme" })).toContain(
      "timeoutInMinutes: 120",
    );
    expect(files("gitlab-ci", "gitlab-registry")).toMatch(/timeout: "?2 hours/);
    const bitbucket = { registryHost: "ghcr.io/acme" };
    expect(files("bitbucket-pipelines", "ghcr", bitbucket)).not.toContain("max-time:");
    // Counter-Strike 2 is 60 GB (#650): the longest install fits in the job too.
    expect(files("github-actions", "ghcr", {}, 7200)).toContain("flock -w 8100 7");
    expect(files("azure-pipelines", "ghcr", bitbucket, 7200)).toContain("timeoutInMinutes: 180");
    expect(files("gitlab-ci", "gitlab-registry", {}, 7200)).toMatch(/timeout: "?3 hours/);
    expect(files("bitbucket-pipelines", "ghcr", bitbucket, 7200)).toContain("max-time: 180");
  });
});
