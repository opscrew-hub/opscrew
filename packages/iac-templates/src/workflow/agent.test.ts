// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax, not JavaScript templates.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { homePlan, testContext, testPlan } from "../__fixtures__/plans";
import * as root from "../index";
import { renderCompose, renderEdgeSite, renderRuntimeFiles } from "../runtime";
import { runtimeDir } from "../runtime-dir";
import type { RenderContext } from "../types";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { inEnvironment, NIGHTLY, ofApp, withPlan, withProcesses } from "./__fixtures__/plans";
import { scalingPlan } from "./__fixtures__/scaling";
import { COMPOSE_PROLOGUE, fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import {
  AGENT_TOKEN_SECRET,
  AGENT_URL_VARIABLE,
  agentReload,
  agentRemoval,
  agentRestart,
  agentUploadLines,
  progressFunctions,
  rollbackProgress,
} from "./agent";
import { snapshotRunning } from "./snapshots";
import { rollbackCommands, START_OUTCOME, switchCommands } from "./switch";

// The bundle's stub is empty, and the renderer refuses an empty script.
vi.mock("@opscrew/server-agent", () => ({
  AGENT_SCRIPT: "// OpsCrew's agent (test bundle)\n",
  AGENT_VERSION: "1.0.0",
}));

type Step = { id?: string; name?: string; run?: string; env?: Record<string, string> };

const ctx = (serverAgent?: RenderContext["serverAgent"]) => testContext({ serverAgent });
const content = (plan: DeployPlan, serverAgent?: RenderContext["serverAgent"]) =>
  workflowWithScripts(plan, ctx(serverAgent)).content;
const steps = (plan: DeployPlan, serverAgent?: RenderContext["serverAgent"]): Step[] =>
  parse(content(plan, serverAgent)).jobs.deploy.steps;
const stepOf = (plan: DeployPlan, serverAgent: RenderContext["serverAgent"], name: string) => {
  const found = steps(plan, serverAgent).find(
    (s) => s.id === name || s.name?.startsWith(name) === true,
  );
  if (found === undefined) throw new Error(`no step ${name}`);
  return found;
};
const uploadOf = (plan: DeployPlan, serverAgent?: RenderContext["serverAgent"]) =>
  steps(plan, serverAgent).find(
    (s) => s.name?.startsWith("Upload") === true || s.name?.startsWith("Copy the runtime") === true,
  ) ?? { run: "" };

/** The shared server plan: Hetzner, `shop.example.com`, Postgres, snapshots on. */
const server = testPlan({ domain: "shop.example.com" });
/** The same on a home server, deployed by the server's runner (the deploy in place). */
const inPlace = homePlan({ runner: "server" });
/** On a home server, deployed over SSH by a runner machine. */
const machine = homePlan({ runner: "host" });
/** With a release command, a worker and cron. */
const busy = withProcesses(withPlan(server, { releaseCommand: "npm run migrate" }), {
  workers: [{ name: "worker", command: "node worker.js" }],
  cron: [NIGHTLY],
});
const RUNNERS = [
  ["GitHub's runners", server],
  ["a runner machine", machine],
  ["the server's runner", inPlace],
] as const;

/** The value no output may hold: the agent's token as the deploy step gets it. */
const TOKEN = fakeSecret("generic-password", "agent-token");
const URL_VALUE = "wss://app.example.com/agent";

/** Every agent line the workflow has only with the agent. */
const AGENT_WORDS = [
  "agent.env",
  ".deploy-progress",
  ".deploy-output",
  "OPSCREW_AGENT",
  "progress_",
  "progress start",
  "progress switch",
  "progress release",
  "opscrew-agent",
  "runtime/agent",
];

describe("the deploy without OpsCrew's agent", () => {
  it("renders every workflow as before, with no agent line", () => {
    for (const plan of [
      server,
      inPlace,
      machine,
      busy,
      inEnvironment(server, { name: "staging" }),
    ]) {
      const plain = content(plan);
      expect(content(plan, undefined)).toBe(workflowWithScripts(plan, testContext()).content);
      for (const word of AGENT_WORDS) expect(plain).not.toContain(word);
    }
  });
});

describe("the deploy with the agent removed", () => {
  it("adds only the removal, after the start's checks and before the switch", () => {
    for (const plan of [server, inPlace, machine, busy]) {
      const removed = content(plan, "removed");
      const removal = agentRemoval(plan.app.name);
      const lines = removed.split("\n");
      const first = lines.findIndex((l) => l.trim() === removal[0]);
      expect(first).toBeGreaterThan(0);
      expect(lines.slice(first, first + removal.length).map((l) => l.trim())).toEqual(
        removal.map((l) => l.trim()),
      );
      // Without the removal's lines, the workflow is the one without the agent.
      lines.splice(first, removal.length);
      expect(lines.join("\n")).toBe(content(plan));
      expect(removed).not.toContain("docker compose rm");
      const start = stepOf(plan, "removed", "start").run ?? "";
      expect(start.indexOf(`echo started > ${START_OUTCOME}`)).toBeLessThan(
        start.indexOf(removal[0] ?? ""),
      );
      expect(start.indexOf(removal.at(-1) ?? "")).toBeLessThan(start.indexOf("kamal-proxy deploy"));
    }
  });
});

describe("the deploy with the agent", () => {
  it("names the environment's token secret and the repository's URL variable", () => {
    const staging = inEnvironment(server, { name: "staging" });
    const cases = [
      [server, "OPSCREW_AGENT_TOKEN"],
      [staging, "OPSCREW_STAGING_AGENT_TOKEN"],
      [ofApp(server, "docs"), "OPSCREW_DOCS_AGENT_TOKEN"],
      [ofApp(staging, "docs"), "OPSCREW_DOCS_STAGING_AGENT_TOKEN"],
    ] as const;
    for (const [plan, name] of cases) {
      const all = steps(plan, "on");
      const upload = all.find((s) => s.name?.startsWith("Upload") === true) ?? {};
      expect(upload.env?.[AGENT_TOKEN_SECRET]).toBe(`\${{ secrets.${name} }}`);
      expect(upload.env?.[AGENT_URL_VARIABLE]).toBe("${{ vars.OPSCREW_AGENT_URL }}");
      // No other step reads them.
      const others = all.filter((s) => s !== upload);
      expect(JSON.stringify(others)).not.toContain("AGENT_TOKEN");
      expect(JSON.stringify(others)).not.toContain("vars.OPSCREW_AGENT_URL");
    }
    expect(root.AGENT_TOKEN_SECRET).toBe("OPSCREW_AGENT_TOKEN");
    expect(root.AGENT_URL_VARIABLE).toBe("OPSCREW_AGENT_URL");
  });

  it.each(RUNNERS)("writes agent.env through stdin, owner-only, on %s", (_label, plan) => {
    const run = uploadOf(plan, "on").run ?? "";
    const named = run
      .split("\n")
      .filter((line) => line.includes(AGENT_TOKEN_SECRET) || line.includes(AGENT_URL_VARIABLE));
    // One line reads the values: printf (a shell builtin) into the stdin of a command there.
    expect(named).toHaveLength(1);
    expect(named[0]).toMatch(
      /^printf 'OPSCREW_AGENT_URL=%s\\nOPSCREW_AGENT_TOKEN=%s\\n' "\$\{OPSCREW_AGENT_URL:-\}" "\$\{OPSCREW_AGENT_TOKEN:-\}" \| .*umask 077 && cat > .*\/agent\.env/,
    );
    expect(run).not.toMatch(/echo[^\n]*OPSCREW_AGENT_(TOKEN|URL)/);
    expect(content(plan, "on")).not.toContain(TOKEN);
  });

  it.each(RUNNERS)("uploads the agent's folder and deploys on its change, on %s", (_l, plan) => {
    const dir = runtimeDir(plan);
    const run = uploadOf(plan, "on").run ?? "";
    expect(run).toMatch(new RegExp(` ${dir}/agent[ "]`));
    expect(uploadOf(plan).run).not.toContain(`${dir}/agent`);
    expect(parse(content(plan, "on")).on.push.paths).toContain(`${dir}/agent/**`);
  });

  it.each(RUNNERS)("writes the deploy user's ids before any Compose command, on %s", (_l, plan) => {
    // Every step that reaches the app's machine (the edge's check runs on the runner's own Docker).
    const job = steps(plan, "on")
      .filter((s) => s.name?.startsWith("Validate the edge") !== true)
      .map((s) => s.run ?? "")
      .join("\n");
    const ids = job.indexOf("OPSCREW_DEPLOY_UID=%s");
    expect(ids).toBeGreaterThan(0);
    expect(job.indexOf("docker compose")).toBeGreaterThan(ids);
    expect(job.indexOf("> .deploy-progress")).toBeGreaterThan(ids);
  });

  it("writes the progress at each step of the start script, and restarts the agent after the switch", () => {
    const start = stepOf(busy, "on", "start").run ?? "";
    const order = [
      "progress() {",
      "trap 'progress_exit; docker logout ghcr.io > /dev/null 2>&1' EXIT",
      "progress release running",
      "docker compose run --rm --no-deps -T release",
      "progress start running",
      "kamal-proxy deploy",
      "progress switch running",
      "docker compose up -d --no-deps --force-recreate opscrew-agent-proxy opscrew-agent",
      "docker compose up -d --no-deps worker cron",
      "echo finished > .start.outcome",
      "progress switch done",
    ];
    let cursor = 0;
    const at = order.map((line) => {
      const idx = start.indexOf(line, cursor);
      if (idx >= 0) cursor = idx + line.length;
      return idx;
    });
    expect(
      at.every((i) => i >= 0),
      JSON.stringify(at),
    ).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // Only with a release command.
    const noData = testPlan({ domain: "shop.example.com", postgres: false });
    expect(stepOf(noData, "on", "start").run).not.toContain("progress release running");
    // The run's id, passed in by the step (no GitHub expression), and the server's UTC time.
    expect(start).toContain(
      'printf \'%s\\t%s\\t%s\\t%s\\n\' "$OPSCREW_RUN_ID" "$1" "$2" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> .deploy-progress',
    );
    expect(start).toContain(
      'ssh "${ssh_opts[@]}" "deploy@${HOST}" env OPSCREW_RUN_ID="$GITHUB_RUN_ID" sh -s -- "$IMAGE" "$MODE" < "$RUNNER_TEMP/opscrew-start.sh"',
    );
  });

  it("passes the run's id to every script that writes progress, with no GitHub expression", () => {
    for (const [, plan] of RUNNERS) {
      for (const name of ["Upload", "Copy the runtime", "start", "Roll back"]) {
        const found = steps(plan, "on").find(
          (s) => s.id === name || s.name?.startsWith(name) === true,
        );
        if (found === undefined) continue;
        expect(found.run).not.toContain("${{");
      }
      const start = stepOf(plan, "on", "start").run ?? "";
      const rollback = stepOf(plan, "on", "Roll back").run ?? "";
      expect(start).toMatch(/env OPSCREW_RUN_ID="\$GITHUB_RUN_ID" sh -s -- "\$IMAGE" "\$MODE"/);
      expect(rollback).toContain(
        'env OPSCREW_RUN_ID="$GITHUB_RUN_ID" sh -s -- "$IMAGE" < "$RUNNER_TEMP/rollback.sh"',
      );
      expect(uploadOf(plan, "on").run).toContain(`printf '%s\\n' "$GITHUB_RUN_ID" | `);
    }
    // Without the agent, the scripts' shell is as before.
    expect(stepOf(server, undefined, "start").run).not.toContain("OPSCREW_RUN_ID");
  });

  it("gives the kept start script a run id when the controllers run it with none (#664)", () => {
    for (const [, plan] of RUNNERS) {
      const script = stepOf(plan, "on", "start").run ?? "";
      const at = script.indexOf(': "${OPSCREW_RUN_ID:=0}"');
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(script.indexOf("progress_line()"));
    }
  });

  it("keeps the progress and the ids in a recreate's hold and a rollback's database step", () => {
    const recreate = stepOf(withPlan(server, { deploy: { strategy: "recreate" } }), "on", "start");
    expect(recreate.run).toMatch(
      /trap '[^']*kamal-proxy resume shop[^']*; progress_exit; [^']*docker logout ghcr\.io > \/dev\/null 2>&1' EXIT/,
    );
    // The shared plan snapshots its database, so a rollback can restore it: that step is the
    // rollback's `release`.
    const start = stepOf(server, "on", "start").run ?? "";
    expect(start).toContain('if [ "$database" != keep ]; then\n  progress release running\n');
    expect(start.match(/OPSCREW_DEPLOY_UID=%s/g)?.length).toBeGreaterThan(0);
    expect(start).not.toMatch(/printf 'APP_IMAGE=%s\\n' "\$APP_IMAGE" > \.env/);
  });

  it("has the rollback step say the switch failed after a finished start, and keep the ids", () => {
    for (const plan of [server, inPlace, machine]) {
      const rollback = stepOf(plan, "on", "Roll back").run ?? "";
      expect(rollback).toContain(rollbackProgress(START_OUTCOME));
      expect(rollback).toContain("OPSCREW_DEPLOY_UID=%s");
      expect(rollback).not.toMatch(/printf 'APP_IMAGE=%s\\n' "\$APP_IMAGE" > \.env/);
    }
  });

  it("saves no previous version from a .env that names no image", () => {
    for (const [, plan] of RUNNERS) {
      const start = stepOf(plan, "on", "start").run ?? "";
      expect(start).toContain('if grep -qs "^APP_IMAGE=" .env; then cp .env .env.previous');
    }
  });
});

const RUN_ID = "4242";
/** A line of `.deploy-progress` (data-model 7). */
const LINE =
  /^4242\t(upload|release|start|switch)\t(running|done|failed)\t\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const IMAGE = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
/**
 * The run's id as the runner has it (`GITHUB_RUN_ID`) and as the deploy step passes it to the
 * start and rollback scripts (`OPSCREW_RUN_ID`).
 */
const asRun = (lines: readonly string[]) => [
  `GITHUB_RUN_ID=${RUN_ID} OPSCREW_RUN_ID=${RUN_ID}; export GITHUB_RUN_ID OPSCREW_RUN_ID`,
  ...lines,
];

/**
 * The fake `docker`: logs every call; an app project's containers live in $WORK/containers-<folder>;
 * kamal-proxy's deploy fails with UNHEALTHY; recreating the agent fails with AGENT_UP_FAIL; a
 * one-off container (the release command) fails with RELEASE_FAIL. `compose config --services`
 * lists compose.yaml's services but those with a profile, as Compose does; with AGENT_PULL_FAIL,
 * a `compose pull` that pulls the agent's image (named, or every service's) fails.
 */
const FAKE_DOCKER = [
  "#!/bin/sh",
  'echo "docker $*" >> "$WORK/docker.log"',
  ...COMPOSE_PROLOGUE,
  'case "$1 $2" in',
  '  "network inspect") test -f "$WORK/network-$3" ;;',
  '  "network create") touch "$WORK/network-$3" ;;',
  '  "compose ps") cut -d " " -f 1 "$state" ;;',
  `  "compose config") awk '/^services:/ { s = 1; next } /^[^ ]/ { s = 0 } s && /^  [^ ][^ ]*:$/ { n = substr($0, 3, length($0) - 3) } s && /^    profiles:/ { p[n] = 1 } s && n != "" { all[n] = 1 } END { for (n in all) if (!(n in p)) print n }' compose.yaml ;;`,
  '  "compose pull")',
  '    if [ -n "${AGENT_PULL_FAIL:-}" ]; then',
  '      case " $* " in *" opscrew-agent "* | " compose pull ") echo "toomanyrequests: pull rate limit" >&2; exit 1 ;; esac',
  "    fi ;;",
  '  "compose up")',
  '    if [ "$last" = opscrew-agent ] && [ -n "${AGENT_UP_FAIL:-}" ]; then echo "agent failed" >&2; exit 1; fi',
  '    if [ "$last" = app ]; then',
  '      n=$(( $(cat "$WORK/next" 2> /dev/null || echo 0) + 1 ))',
  '      echo "$n" > "$WORK/next"',
  '      echo "c$n $project-app-$n" >> "$state"',
  "    fi ;;",
  '  "compose run") cat > /dev/null; test -z "${RELEASE_FAIL:-}" ;;',
  '  "compose exec") if [ "$5 $6" = "kamal-proxy deploy" ]; then test -z "${UNHEALTHY:-}"; fi ;;',
  `  "inspect --format") cat "$WORK"/containers-* | awk -v id="$last" '$1 == id { print "/" $2 }' ;;`,
  // Old Compose v2 releases refuse a service the Compose file no longer has.
  '  "compose rm") echo "no such service: $last" >&2; exit 1 ;;',
  // By the Compose labels: the project's containers named <project>-<service>-<n>.
  '  "ps -aq")',
  '    p=""; s=""',
  '    for arg in "$@"; do',
  '      case "$arg" in',
  '        label=com.docker.compose.project=*) p="${arg##*=}" ;;',
  '        label=com.docker.compose.service=*) s="${arg##*=}" ;;',
  "      esac",
  "    done",
  '    touch "$WORK/containers-$p"',
  '    while read -r id name; do case "$name" in "$p-$s-"[0-9]*) echo "$id" ;; esac; done < "$WORK/containers-$p" ;;',
  '  "rm "*)',
  '    for id in "$@"; do',
  '      for f in "$WORK"/containers-*; do grep -v "^$id " "$f" > "$f.tmp" || true; mv "$f.tmp" "$f"; done',
  "    done ;;",
  "esac",
].join("\n");

describe.skipIf(!shWorks())("the agent's lines on the server", { timeout: 180_000 }, () => {
  let work = "";
  const apps = () => `${work}/srv/apps`;
  const app = (file: string) => `${apps()}/shop/${file}`;
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
  const progress = () => read(app(".deploy-progress")).split("\n").filter(Boolean);
  const steps = () => progress().map((line) => line.split("\t").slice(1, 3).join(" "));

  /** Every file the test's server holds, but agent.env, and what each run printed. */
  function leakCheck(outputs: readonly string[]): void {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (name !== "agent.env") files.push(readFileSync(path, "utf8"));
      }
    };
    walk(work);
    for (const text of [...files, ...outputs]) expect(text).not.toContain(TOKEN);
  }

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-agent-")).replaceAll("\\", "/");
    fakeBin(work, { docker: FAKE_DOCKER, flock: "#!/bin/sh" });
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  /** The upload's agent lines, `on` the machine through a fake ssh that logs its arguments. */
  function upload(plan?: DeployPlan) {
    const dir = app("").replace(/\/$/, "");
    const ssh = (command: string) => `fake_ssh '${command}'`;
    const script = [
      // As over SSH, the runner's environment stays on the runner: the run's id comes on stdin.
      'fake_ssh() { printf "%s\\n" "$*" >> "$WORK/ssh-args.log"; env -u GITHUB_RUN_ID -u OPSCREW_RUN_ID sh -c "$1"; }',
      "set -e",
      `mkdir -p ${dir}/.upload`,
      ...asRun(agentUploadLines(dir, ssh, plan)),
      `mv -f ${dir}/.upload/agent.env ${dir}/agent.env`,
    ];
    return runSh(script, [], {
      WORK: work,
      OPSCREW_AGENT_URL: URL_VALUE,
      OPSCREW_AGENT_TOKEN: TOKEN,
    });
  }

  it("keeps .env as it was when it can't write it whole", () => {
    const env = `APP_IMAGE=${IMAGE}\nOTHER=1\n`;
    write(app(".env"), env);
    fakeBin(work, { sed: "#!/bin/sh\necho APP_IMAGE=part; exit 4" });
    expect(upload().status).not.toBe(0);
    expect(read(app(".env"))).toBe(env);
  });

  it("writes agent.env, the ids in .env and the upload's progress, leaking nothing", () => {
    write(app(".env"), `APP_IMAGE=${IMAGE}\n`);
    write(app(".deploy-progress"), "1111\tswitch\tdone\t2026-11-20T10:00:00Z\n");
    for (const _ of [1, 2]) {
      const result = upload();
      expect(result.status, result.output).toBe(0);
      expect(read(app("agent.env"))).toBe(
        `OPSCREW_AGENT_URL=${URL_VALUE}\nOPSCREW_AGENT_TOKEN=${TOKEN}\n`,
      );
      if (process.platform !== "win32") {
        expect(statSync(app("agent.env")).mode & 0o777).toBe(0o600);
      }
      expect(read(app(".env"))).toMatch(
        new RegExp(`^APP_IMAGE=${IMAGE}\nOPSCREW_DEPLOY_UID=\\d+\nOPSCREW_DEPLOY_GID=\\d+\n$`),
      );
      // The earlier deploy's lines go.
      expect(progress()).toHaveLength(1);
      expect(progress()[0]).toMatch(LINE);
      expect(steps()).toEqual(["upload running"]);
      leakCheck([result.output, read(`${work}/ssh-args.log`)]);
    }
    // snapshot_running still reads the image's digest.
    const running = runSh(
      [`cd ${app("").replace(/\/$/, "")}`, ...snapshotRunning(testPlan()), "snapshot_running"],
      [],
      { WORK: work },
    );
    expect(running.stdout).toBe("b".repeat(64));
  });

  it("makes the folder of the workers' lists where a worker scales, and keeps what is in it", () => {
    const list = app(".controllers/active-workers/mailer");
    write(app("compose.yaml"), "services: {}\n");
    expect(upload(scalingPlan({ scaled: false })).status).toBe(0);
    expect(existsSync(app(".controllers"))).toBe(false);
    const first = upload(scalingPlan());
    expect(first.status, first.output).toBe(0);
    expect(readdirSync(app(".controllers/active-workers"))).toEqual([]);
    if (process.platform !== "win32") {
      expect(statSync(app(".controllers")).mode & 0o777).toBe(0o700);
    }
    write(list, "w-2\n");
    expect(upload(scalingPlan()).status).toBe(0);
    expect(read(list)).toBe("w-2\n");
    expect(steps()).toEqual(["upload running"]);
  });

  it("writes .env with the ids alone on a first deploy", () => {
    write(app("compose.yaml"), "services: {}\n");
    const result = upload();
    expect(result.status, result.output).toBe(0);
    expect(read(app(".env"))).toMatch(/^OPSCREW_DEPLOY_UID=\d+\nOPSCREW_DEPLOY_GID=\d+\n$/);
    leakCheck([result.output]);
  });

  /** The server after the upload: the app's runtime files with the agent, and its progress. */
  function uploaded(plan: DeployPlan): void {
    const files = [
      renderCompose(plan, { serverAgent: "on", opscrewVersion: "0.1.0" }),
      ...renderRuntimeFiles(plan),
      ...renderEdgeSite(plan, testContext()),
    ];
    const dir = runtimeDir(plan);
    for (const file of files) write(app(file.path.slice(dir.length + 1)), file.content);
    write(app(".deploy-progress"), `${RUN_ID}\tupload\trunning\t2026-11-26T10:00:00Z\n`);
  }

  const plain = withPlan(testPlan({ postgres: false }), { deploy: { snapshots: false } });
  const release = withPlan(plain, { releaseCommand: "npm run migrate" });
  function start(plan: DeployPlan, env: Record<string, string> = {}, mode = "deploy") {
    uploaded(plan);
    const script = asRun(
      switchCommands(plan, [], { originTls: false, additions: false }, { serverAgent: "on" }),
    );
    return runSh(script, [IMAGE, mode], {
      WORK: work,
      OPSCREW_APPS_DIR: apps(),
      OPSCREW_EDGE_DIR: `${work}/srv/edge`,
      ...env,
    });
  }

  it("writes each step running, then done, and restarts the agent after the switch", () => {
    const result = start(release);
    expect(result.status, result.output).toBe(0);
    for (const line of progress()) expect(line).toMatch(LINE);
    expect(steps()).toEqual([
      "upload running",
      "upload done",
      "release running",
      "release done",
      "start running",
      "start done",
      "switch running",
      "switch done",
    ]);
    const docker = read(`${work}/docker.log`);
    const restart =
      "docker compose up -d --no-deps --force-recreate opscrew-agent-proxy opscrew-agent";
    expect(docker.indexOf("kamal-proxy deploy")).toBeLessThan(docker.indexOf(restart));
    expect(read(app(".env"))).toMatch(
      new RegExp(`^APP_IMAGE=${IMAGE}\nOPSCREW_DEPLOY_UID=\\d+\nOPSCREW_DEPLOY_GID=\\d+\n$`),
    );
    leakCheck([result.output]);
  });

  it("writes the same lines in a rollback, without the release command", () => {
    const result = start(release, {}, "rollback");
    expect(result.status, result.output).toBe(0);
    expect(steps()).toEqual([
      "upload running",
      "upload done",
      "start running",
      "start done",
      "switch running",
      "switch done",
    ]);
  });

  it("writes the failed step at the exit, the steps before it done", () => {
    const failedRelease = start(release, { RELEASE_FAIL: "1" });
    expect(failedRelease.status).toBe(1);
    expect(steps()).toEqual(["upload running", "upload done", "release running", "release failed"]);
    const unhealthy = start(plain, { UNHEALTHY: "1" });
    expect(unhealthy.status).toBe(1);
    expect(steps()).toEqual(["upload running", "upload done", "start running", "start failed"]);
    for (const line of progress()) expect(line).toMatch(LINE);
  });

  it("warns when the agent does not restart, and the deploy still succeeds", () => {
    const result = start(plain, { AGENT_UP_FAIL: "1" });
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(
      `::warning::The new version serves, but OpsCrew's agent for the dashboard did not start again (the reason is above), so the dashboard can't show this app's logs and status. Deploy again; if it fails again, run docker compose logs opscrew-agent in ${apps()}/shop on the server.\n`,
    );
    expect(steps().at(-1)).toBe("switch done");
    const alone = runSh(['APPS_DIR="$WORK"', ...agentRestart('"$APPS_DIR"/shop')], [], {
      WORK: work,
      AGENT_UP_FAIL: "1",
    });
    expect(alone.status).toBe(0);
    expect(alone.output).toContain(`in ${work}/shop on the server.`);
  });

  it("pulls only the app's own images, so a failed pull of the agent's never fails the deploy", () => {
    const result = start(release, { AGENT_PULL_FAIL: "1" });
    expect(result.status, result.output).toBe(0);
    const pulls = read(`${work}/docker.log`)
      .split("\n")
      .filter((line) => line.startsWith("docker compose pull"));
    // Every service the pull without the agent pulls (none with a profile, such as the release),
    // but the agent's two.
    const compose = parse(
      renderCompose(release, { serverAgent: "on", opscrewVersion: "0.1.0" }).content,
    ) as { services: Record<string, { profiles?: string[] }> };
    expect(Object.keys(compose.services)).toEqual(
      expect.arrayContaining(["release", "opscrew-agent", "opscrew-agent-proxy"]),
    );
    expect(pulls).toEqual(["docker compose pull app-proxy app"]);
    expect(steps().at(-1)).toBe("switch done");
  });

  it("recreates the agent after an env file is replaced, only where the server's compose.yaml runs it", () => {
    const dir = app("").replace(/\/$/, "");
    const reload = (env: Record<string, string> = {}) =>
      runSh([`cd ${dir}`, ...agentReload(["echo 'the agent failed' >&2", "exit 3"])], [], {
        WORK: work,
        ...env,
      });
    const recreates = () =>
      read(`${work}/docker.log`)
        .split("\n")
        .filter((line) => line.includes("--force-recreate opscrew-agent-proxy opscrew-agent"));
    // No compose.yaml, and one without the agent: nothing.
    expect(reload().status).toBe(0);
    write(app("compose.yaml"), renderCompose(plain).content);
    expect(reload().status).toBe(0);
    expect(recreates()).toEqual([]);
    // With the agent: recreated as after a deploy; a failure runs the given lines.
    uploaded(plain);
    expect(reload().status).toBe(0);
    expect(recreates()).toEqual([
      "docker compose up -d --no-deps --force-recreate opscrew-agent-proxy opscrew-agent",
    ]);
    const failed = reload({ AGENT_UP_FAIL: "1" });
    expect(failed.status).toBe(3);
    expect(failed.output).toContain("the agent failed");
    // Compose's output goes to the log when one is given.
    const logged = runSh([`cd ${dir}`, ...agentReload(["exit 3"], "reload.log")], [], {
      WORK: work,
      AGENT_UP_FAIL: "1",
    });
    expect(logged.status).toBe(3);
    expect(logged.output).not.toContain("agent failed");
    expect(read(app("reload.log"))).toContain("agent failed");
  });

  it("has the rollback say the switch failed only after a start that finished", () => {
    const dir = app("").replace(/\/$/, "");
    const line = [`cd ${dir}`, ...asRun([rollbackProgress(START_OUTCOME)])];
    write(app(".deploy-progress"), `${RUN_ID}\tswitch\tdone\t2026-11-26T10:00:00Z\n`);
    write(app(START_OUTCOME), "kept\n");
    expect(runSh(line, [], { WORK: work }).status).toBe(0);
    expect(steps()).toEqual(["switch done"]);
    write(app(START_OUTCOME), "finished\n");
    expect(runSh(line, [], { WORK: work }).status).toBe(0);
    expect(steps()).toEqual(["switch done", "switch failed"]);
    expect(progress().at(-1)).toMatch(LINE);
    // The rollback script itself runs it with the agent, before it changes anything.
    const script = rollbackCommands(plain, undefined, { serverAgent: "on" });
    expect(script.indexOf(rollbackProgress(START_OUTCOME))).toBeLessThan(
      script.indexOf('RUN_IMAGE="$1"'),
    );
  });

  it("writes the progress's functions as POSIX sh that end with the current step", () => {
    const dir = app("").replace(/\/$/, "");
    write(app(".deploy-progress"), "");
    const ok = runSh(
      [`cd ${dir}`, ...asRun(progressFunctions("true")), "progress switch done", "exit 0"],
      [],
      { WORK: work },
    );
    expect(ok.status).toBe(0);
    expect(steps()).toEqual(["upload done", "switch done"]);
    write(app(".deploy-progress"), "");
    const failed = runSh([`cd ${dir}`, ...asRun(progressFunctions("true")), "false"], [], {
      WORK: work,
    });
    expect(failed.status).not.toBe(0);
    expect(steps()).toEqual(["upload failed"]);
  });

  it("keeps the start script's last 256 KiB of output in .deploy-output, whole before the failed line", () => {
    const dir = app("").replace(/\/$/, "");
    write(app(".deploy-progress"), "");
    const failed = runSh(
      [
        `cd ${dir}`,
        ...asRun(progressFunctions("true")),
        "echo to stdout",
        "echo to stderr >&2",
        // More than the file keeps, then the last line.
        "head -c 300000 /dev/zero | tr '\\0' x",
        "echo",
        "echo the end",
        // What the file holds as each progress line is written.
        `progress_line() { cp .deploy-output "$WORK/at-$2"; printf '%s\\t%s\\t%s\\t%s\\n' "$OPSCREW_RUN_ID" "$1" "$2" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> .deploy-progress; }`,
        "false",
      ],
      [],
      { WORK: work },
    );
    expect(failed.status).not.toBe(0);
    expect(steps()).toEqual(["upload failed"]);
    const kept = read(app(".deploy-output"));
    expect(Buffer.byteLength(kept)).toBe(262144);
    expect(kept.endsWith(`${"x".repeat(1000)}\nthe end\n`)).toBe(true);
    // The file was whole before the failed line.
    expect(read(`${work}/at-failed`)).toBe(kept);
    // The workflow's log still has all of it, stderr too.
    expect(failed.output).toContain("to stdout\nto stderr\n");
    expect(failed.output).toContain("the end\n");
    if (process.platform !== "win32") {
      expect(statSync(app(".deploy-output")).mode & 0o777).toBe(0o640);
    }

    write(app(".deploy-progress"), "");
    const ok = runSh(
      [`cd ${dir}`, ...asRun(progressFunctions("true")), "echo done here", "progress switch done"],
      [],
      { WORK: work },
    );
    expect(ok.status, ok.output).toBe(0);
    // Each run starts the file again.
    expect(read(app(".deploy-output"))).toBe("done here\n");
    expect(ok.output).toContain("done here\n");
  });

  it("writes .deploy-output where Docker had made an empty folder of it", () => {
    const dir = app("").replace(/\/$/, "");
    write(app(".deploy-progress"), "");
    mkdirSync(app(".deploy-output"));
    const ok = runSh(
      [`cd ${dir}`, ...asRun(progressFunctions("true")), "echo done here", "progress switch done"],
      [],
      { WORK: work },
    );
    expect(ok.status, ok.output).toBe(0);
    expect(read(app(".deploy-output"))).toBe("done here\n");
    expect(ok.output).not.toContain("Is a directory");
  });

  it("removes the agent's containers, its files and its folder, a no-op the second time", () => {
    const dir = app("").replace(/\/$/, "");
    write(app("agent.env"), `OPSCREW_AGENT_TOKEN=${TOKEN}\n`);
    write(app(".deploy-progress"), `${RUN_ID}\tswitch\tdone\t2026-11-26T10:00:00Z\n`);
    write(app(".deploy-output"), "the last deploy's output\n");
    write(app("agent/agent.mjs"), "// OpsCrew's agent\n");
    write(app("agent/Caddyfile"), "http:// {}\n");
    write(app("app.env"), "PORT=3000\n");
    write(
      `${work}/containers-shop`,
      "c1 shop-opscrew-agent-1\nc2 shop-app-1\nc3 shop-opscrew-agent-proxy-1\n",
    );
    // Another project's agent stays.
    write(`${work}/containers-docs`, "c4 docs-opscrew-agent-1\n");
    for (const _ of [1, 2]) {
      const result = runSh(["set -eu", `cd ${dir}`, ...agentRemoval("shop")], [], { WORK: work });
      expect(result.status, result.output).toBe(0);
      expect(existsSync(app("agent.env"))).toBe(false);
      expect(existsSync(app(".deploy-progress"))).toBe(false);
      expect(existsSync(app(".deploy-output"))).toBe(false);
      expect(existsSync(app("agent"))).toBe(false);
      expect(read(app("app.env"))).toBe("PORT=3000\n");
      expect(read(`${work}/containers-shop`)).toBe("c2 shop-app-1\n");
      expect(read(`${work}/containers-docs`)).toBe("c4 docs-opscrew-agent-1\n");
    }
    const calls = read(`${work}/docker.log`).split("\n").filter(Boolean);
    // The second run finds no container and removes none.
    expect(calls.filter((call) => call.startsWith("docker rm"))).toEqual([
      "docker rm -f c3",
      "docker rm -f c1",
    ]);
    expect(calls.filter((call) => call.startsWith("docker ps"))).toHaveLength(4);
    expect(calls).toContain(
      "docker ps -aq --filter label=com.docker.compose.project=shop --filter label=com.docker.compose.service=opscrew-agent",
    );
  });
});

describe("the reserved names", () => {
  it("refuse the agent's workflow for a plan service named as the agent", () => {
    const named = DeployPlanSchema.parse({
      ...server,
      services: server.services.map((s) => ({ ...s, name: "opscrew-agent" })),
    });
    for (const serverAgent of ["on", "removed"] as const) {
      expect(() => content(named, serverAgent)).toThrow(/OpsCrew's agent uses for itself/);
    }
  });
});
