// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { portainerImageVersion } from "../portainer-target";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderWorkflow } from "./index";

/*
 * The deploy workflow's wait on a Portainer Swarm: the stack's stamp serves `failed <state>
 * <version>` once Swarm paused or rolled back the update to that version, and the wait fails at
 * once, so the rollback step runs. Runs the wait in bash with a fake `curl` and `sleep`.
 */

type Step = { id?: string; name?: string; run?: string; env?: Record<string, string> };
type Workflow = { jobs: Record<string, { steps: Step[] }> };

const ctx = testContext();
const NEW = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
const OLD = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const want = portainerImageVersion(NEW);
const previous = portainerImageVersion(OLD);

const onSwarm = (plan: DeployPlan): DeployPlan =>
  DeployPlanSchema.parse({
    ...plan,
    target: { ...plan.target, swarm: true },
    deploy: { ...plan.deploy, snapshots: false },
  });

const standalonePlan = portainerTestPlan({ redeploy: "cloudflare", web: { mode: "caddy" } });
const swarmPlan = onSwarm(standalonePlan);
const workflow = (plan: DeployPlan) => parse(renderWorkflow(plan, ctx).content) as Workflow;
const health = (plan: DeployPlan) =>
  workflow(plan).jobs.deploy?.steps.find((step) => step.id === "health") ?? {};

/** The lines the Swarm's wait adds to a standalone stack's. */
const FAILED = [
  '  elif [[ "$seen" == "failed "*" $want" ]]; then',
  '    failure="${seen#failed }"',
  '    echo "::error::The new version did not become healthy, so Docker Swarm stopped its update of the app (update state: ${failure% *}). Portainer shows why under Stacks → opscrew-shop."',
  "    exit 1",
];

/** The standalone-only hint reminding the user to start a stopped stack before deploying (079). */
const STANDALONE_STOPPED_HINT =
  " If the app was stopped with \\`opscrew stop\\`, run \\`opscrew start\\` first.";

describe("the Swarm's deploy wait", () => {
  it("adds only the failed branch (and omits the standalone stopped hint) relative to the standalone wait", () => {
    const standalone = workflow(standalonePlan);
    const swarm = workflow(swarmPlan);
    const lines = (health(swarmPlan).run ?? "").split("\n");
    const at = lines.indexOf(FAILED[0] ?? "");
    expect(lines.slice(at, at + FAILED.length)).toEqual(FAILED);
    lines.splice(at, FAILED.length);
    const standaloneRun = health(standalonePlan).run ?? "";
    expect(standaloneRun).toContain(STANDALONE_STOPPED_HINT);
    expect(lines.join("\n")).toBe(standaloneRun.replace(STANDALONE_STOPPED_HINT, ""));
    expect({ ...health(swarmPlan), run: "" }).toEqual({ ...health(standalonePlan), run: "" });
    const others = (doc: Workflow) => ({
      ...doc,
      jobs: {
        ...doc.jobs,
        deploy: { steps: doc.jobs.deploy?.steps.filter((step) => step.id !== "health") },
      },
    });
    expect(others(swarm)).toEqual(others(standalone));
    // No standalone wait has it, in either redeploy mode.
    for (const plan of [standalonePlan, portainerTestPlan({ redeploy: "updater" })]) {
      expect(health(plan).run).not.toContain("failed ");
    }
  });
});

const FAKES = [
  // curl: the version URL answers the next line of $WORK/versions per call (the last repeating;
  // `down` fails), the health route `HEALTH` (`down` fails). Each call is counted.
  "curl() {",
  '  local url="${*: -1}" n answer',
  '  if [[ "$url" == */.well-known/opscrew-version ]]; then',
  '    n=$(( $(cat "$WORK/version-count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$WORK/version-count"',
  '    answer="$(sed -n "${n}p" "$WORK/versions")"',
  '    [[ -n "$answer" ]] || answer="$(tail -n 1 "$WORK/versions")"',
  '    [[ "$answer" == down ]] && return 22',
  "    printf '%s' \"$answer\"",
  "  else",
  '    echo x >> "$WORK/health-calls"',
  '    [[ "${HEALTH:-ok}" == down ]] && return 22',
  "  fi",
  "  return 0",
  "}",
  "sleep() { :; }",
].join("\n");

function bashWorks(): boolean {
  try {
    const probe = spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8" });
    return probe.status === 0 && probe.stdout.trim() === "ok";
  } catch {
    return false;
  }
}

let work = "";

/** Runs the wait of `plan` with the version URL answering `versions` in turn. */
function wait(plan: DeployPlan, versions: string[], env: Record<string, string> = {}) {
  writeFileSync(join(work, "versions"), `${versions.join("\n")}\n`);
  for (const name of ["version-count", "health-calls"]) rmSync(join(work, name), { force: true });
  const result = spawnSync("bash", ["-c", `${FAKES}\n${health(plan).run}`], {
    env: {
      ...process.env,
      WORK: work.replaceAll("\\", "/"),
      URL: "https://shop.example.com/api/health",
      VERSION_URL: "https://shop.example.com/.well-known/opscrew-version",
      IMAGE: NEW,
      ...env,
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  const count = (name: string, lines: boolean) => {
    const file = join(work, name);
    if (!existsSync(file)) return 0;
    const text = readFileSync(file, "utf8").trim();
    return lines ? text.split("\n").length : Number(text);
  };
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    versionCalls: count("version-count", false),
    healthCalls: count("health-calls", true),
  };
}

describe.skipIf(!bashWorks())("the Swarm's deploy wait (bash, fake curl)", () => {
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-portainer-swarm-wait-"));
  });
  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  it("fails at once, in plain words, when Swarm stopped the update to this version", () => {
    for (const state of ["rollback_started", "rollback_completed", "paused"]) {
      const run = wait(swarmPlan, [previous, `failed ${state} ${want}`, want]);
      expect(run.status, run.output).toBe(1);
      expect(run.output).toContain(
        `::error::The new version did not become healthy, so Docker Swarm stopped its update of the app (update state: ${state}). Portainer shows why under Stacks → opscrew-shop.`,
      );
      // It stopped at the failure: no further look, and the health route never asked.
      expect([run.versionCalls, run.healthCalls]).toEqual([2, 0]);
    }
  });

  it("counts an earlier deploy's failure as the previous version, and still times out on it", () => {
    const stale = wait(swarmPlan, [`failed rollback_completed ${previous}`]);
    expect(stale.status).toBe(1);
    expect(stale.output).toContain("still runs the previous version");
    expect(stale.output).not.toContain("Docker Swarm stopped");
    expect([stale.versionCalls, stale.healthCalls]).toEqual([30, 0]);

    // Then the new stamp serves this version, and the wait goes on to the health route.
    const ok = wait(swarmPlan, [`failed rollback_completed ${previous}`, "down", want]);
    expect(ok.status, ok.output).toBe(0);
    expect(ok.output).toContain("The new version answers after 3 attempt(s).");
  });

  it("still times out on the previous version, and still waits for the health route", () => {
    const stale = wait(swarmPlan, [previous]);
    expect(stale.status).toBe(1);
    expect(stale.output).toContain("still runs the previous version");
    expect([stale.versionCalls, stale.healthCalls]).toEqual([30, 0]);

    const down = wait(swarmPlan, [want], { HEALTH: "down" });
    expect(down.status).toBe(1);
    expect(down.output).toContain(
      "The new version did not answer at https://shop.example.com/api/health",
    );
    expect(down.healthCalls).toBe(30);
  });
});
