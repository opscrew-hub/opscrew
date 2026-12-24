// biome-ignore-all lint/suspicious/noTemplateCurlyInString: GitHub Actions syntax, not JavaScript templates.
// #557: a values-only rollout never puts back a release the server's crash-loop rollback took back.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { serverPlan, splitPlan } from "./__fixtures__/plans";
import { fakeBin, shWorks } from "./__fixtures__/sh";

type Step = { id?: string; env?: Record<string, string>; run?: string };

const image = (digit: string) => `ghcr.io/acme/shop@sha256:${digit.repeat(64)}`;
const withCrashLoop = (plan: DeployPlan): DeployPlan =>
  DeployPlanSchema.parse({
    ...plan,
    scaling: { ...plan.scaling, crashLoopRollback: { app: plan.app.name, environment: "prod" } },
  });
const content = (plan: DeployPlan) => workflowWithScripts(plan, testContext()).content;
/** The deploy job's first step on the app's server. */
const first = (plan: DeployPlan) =>
  (parse(content(plan)) as { jobs: { deploy: { steps: Step[] } } }).jobs.deploy.steps.find(
    (step) => step.id === "outgoing" || step.id === "upload",
  ) as Step;

let work = "";
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "opscrew-values-only-")).replaceAll("\\", "/");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function run(plan: DeployPlan, env: Record<string, string>) {
  fakeBin(work, {
    ssh: '#!/bin/sh\ncase "$*" in *.snapshots/.held*|*.controllers/paused*) ;; *APP_IMAGE*) echo "$RUNS" ;; *) echo ssh >> "$WORK/changed"; cat > /dev/null ;; esac',
    scp: '#!/bin/sh\necho scp >> "$WORK/changed"',
  });
  writeFileSync(`${work}/step.sh`, `${first(plan).run}\n`);
  const result = spawnSync(
    "bash",
    ["-c", 'PATH="$(cd "$WORK/bin" && pwd):$PATH"; export PATH; exec bash "$WORK/step.sh"'],
    {
      env: {
        ...process.env,
        WORK: work,
        RUNNER_TEMP: work,
        GITHUB_OUTPUT: `${work}/output`,
        GITHUB_STEP_SUMMARY: `${work}/summary`,
        HOST: "h",
        MODE: "deploy",
        VALUES_ONLY: "",
        IMAGE: image("b"),
        RUNS: image("a"),
        ...env,
      },
      encoding: "utf8",
    },
  );
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    changed: existsSync(`${work}/changed`),
  };
}

describe("a values-only rollout with the crash-loop rollback on", () => {
  it("knows one from every other run by the build it skipped", () => {
    for (const plan of [serverPlan(), splitPlan()]) {
      expect(first(withCrashLoop(plan)).env?.VALUES_ONLY).toBe(
        "${{ inputs.values_only && !inputs.digest && needs.build.result == 'skipped' }}",
      );
    }
  });

  it("leaves every other app's workflow as it was", () => {
    for (const plan of [serverPlan(), splitPlan()]) {
      expect(first(plan).env).not.toHaveProperty("VALUES_ONLY");
      expect(first(plan).run).not.toContain("VALUES_ONLY");
      expect(content(plan)).toContain("This environment runs the version built from");
    }
    expect(content(withCrashLoop(serverPlan()))).toContain(
      "The last healthy deploy here was built from",
    );
    expect(content(withCrashLoop(serverPlan()))).not.toContain(
      "This environment runs the version built from",
    );
  });

  describe.skipIf(!shWorks())("its first look at the server", () => {
    it("stops before any change when the server runs another image", () => {
      for (const plan of [serverPlan(), splitPlan()].map(withCrashLoop)) {
        const result = run(plan, { VALUES_ONLY: "true" });
        expect(result.status, result.output).toBe(1);
        expect(result.output).toContain("::error::");
        expect(result.output).toContain(image("a"));
        expect(result.output).toContain("OpsCrew changed nothing");
        expect(result.changed).toBe(false);
      }
    });

    it("goes on when it runs that image, has none yet, or the run is another deploy", () => {
      const plan = withCrashLoop(splitPlan());
      const runs: Record<string, string>[] = [
        { VALUES_ONLY: "true", RUNS: image("b") },
        { VALUES_ONLY: "true", RUNS: "" },
        { VALUES_ONLY: "false" },
      ];
      for (const env of runs) {
        const result = run(plan, env);
        expect(result.status, result.output).toBe(0);
      }
    });
  });
});
