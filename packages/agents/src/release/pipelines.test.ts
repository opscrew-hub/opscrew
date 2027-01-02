/**
 * Every place that starts or follows a deploy pipeline, or asks the Git host about its runs, with
 * what it does where there is none because the user releases the app (`environment.runner: none`,
 * feature 123, T12305). A new caller, a caller whose guard is gone, or a new method of a Git host's
 * connector about its runs fails the test until it is decided here. A run is started in one place
 * only, which refuses where there is no pipeline (`shared/start-run.ts`).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import * as startRun from "../shared/start-run";
import { createTestPhaseDeps } from "../testing";

const packages = join(import.meta.dirname, "../../..");

/** The Git hosts' connectors and their contract, which are what the rest of the code calls. */
const CONNECTORS = ["connectors/github", "contracts", "git-platforms"];

/** The connectors' methods that start a run, which only `shared/start-run.ts` calls. */
const STARTS = ["dispatchWorkflow", "rerunWorkflowRun", "retryPipelineRun", "triggerPipeline"];

/** Who starts a workflow that deploys nothing, which needs no look at who releases the app. */
const CHECKS = ["agents/home/outside-check.ts", "agents/rotate/keys.ts"];

/** What starts, follows or lists the runs of a pipeline, by the connectors' names. */
const METHODS = [
  "cancelWorkflowRun",
  "dispatchWorkflow",
  "getPipelineRun",
  "getWorkflowRun",
  "listPipelineJobs",
  "listPipelineRuns",
  "listWorkflowRuns",
  "rerunWorkflowRun",
  "retryPipelineRun",
  "runAttemptJobs",
  "triggerPipeline",
  "waitForWorkflowRun",
  "workflowRun",
];

/** The connectors' other methods whose names say "run", "job", "pipeline" or "workflow". */
const NOT_RUNS = [
  // The workflow's own state, file, access or artifacts: nothing starts and nothing is waited for.
  "checkWorkflowState",
  "ensurePipeline",
  "listCheckRuns",
  "pagesRuns",
  "pipelineAccess",
  "restrictPipelineVariables",
  "runArtifacts",
  // The runners themselves, which the plan decides.
  "addRunnerLabel",
  "createRunnerToken",
  "deleteRunner",
  "listRunners",
  "removeRunnerLabel",
  "runnerRegistrationToken",
  "runnerRemoveToken",
];

/** The shared code that does it for a command: whoever uses one is a caller too. */
const HELPERS = [
  "dispatchAndFollow",
  "followDeploy",
  "hostDeploy",
  "previewsEnded",
  "requireDeploysGo",
  "requireNoDeployOrMove",
  "requireNoOtherPause",
  "resumeDeploys",
  "runDeployWorkflow",
  "runningDeploy",
  "startCheckWorkflow",
  "startDeployBranch",
  "startPipeline",
  "startWorkflow",
  "startWorkflowRunAgain",
  "waitForDeploys",
  "withDeploysHeld",
  "withDeploysPaused",
  "withDeploysPausedUntilDone",
];

/**
 * - `own`: another way without a pipeline, which the guard's file takes.
 * - `refused`: stopped by name before anything changes, by the guard's file.
 * - `plan`: the plan can't have it beside `environment.runner: none` (`noRunnerRefusals`).
 * - `part`: a function, type or export the callers use; each of them is in this table.
 * - `beside`: has nothing to do with the app's deploys.
 */
type Handled =
  | { own: string }
  | { refused: string }
  | { plan: string }
  | { part: true }
  | { beside: string };

const part = { part: true } as const;
const SNAPSHOTS = { own: "snapshot/run.ts" };
const RETARGET = { refused: "retarget/run.ts" };
const CLOUDFLARE_MOVE = { refused: "cloudflare-move/prepare.ts" };
const REBUILD = { refused: "provision/postgres-rebuild-stage.ts" };
const SERVICES = { own: "rotate/services-host.ts" };
const CLOUD = { plan: "a managed cloud" };
const SITE = { plan: "a site without a server" };

const CALLERS: Record<string, Handled> = {
  "agents/app-control/cloud.ts": CLOUD,
  "agents/app-control/maintenance.ts": SNAPSHOTS,
  "agents/app-control/run.ts": SNAPSHOTS,
  "agents/cloudflare-move/buckets.ts": CLOUDFLARE_MOVE,
  "agents/cloudflare-move/deploy-secrets.ts": CLOUDFLARE_MOVE,
  "agents/cloudflare-move/finish-point.ts": CLOUDFLARE_MOVE,
  "agents/game-migrate/run.ts": { refused: "game-migrate/run.ts" },
  "agents/home/outside-check.ts": {
    beside: "a workflow without a login, which asks the app's address from outside the home",
  },
  "agents/hosting/rollback.ts": { plan: "a shared hosting account" },
  "agents/index.ts": part,
  "agents/logs/sites.ts": SITE,
  "agents/move/deploys.ts": part,
  "agents/move/index.ts": part,
  "agents/move/window.ts": RETARGET,
  "agents/promote/image.ts": { plan: "a promotion" },
  "agents/promote/run.ts": { plan: "a promotion" },
  "agents/promote/site.ts": { plan: "a promotion" },
  "agents/promote/types.ts": part,
  "agents/provision/bitbucket-run.ts": { plan: "a pool of servers" },
  "agents/provision/deploy-branch.ts": part,
  // The runs of the pipeline that goes: no deploy may run, and the last one says what the server runs.
  "agents/provision/off-pipeline-runs.ts": { own: "provision/off-pipeline-runs.ts" },
  "agents/provision/origin-tls.ts": { own: "provision/origin-tls.ts" },
  "agents/provision/portainer-flow.ts": { plan: "a Portainer" },
  "agents/provision/postgres-rebuild-activate.ts": REBUILD,
  "agents/provision/postgres-rebuild-cancel.ts": REBUILD,
  "agents/provision/postgres-rebuild-stage.ts": REBUILD,
  // After a standby's promotion, which needs a second server.
  "agents/provision/steps.ts": { plan: "a database replica" },
  "agents/provision/types.ts": part,
  "agents/reboot/run.ts": SNAPSHOTS,
  "agents/replica/promote.ts": { plan: "a database replica" },
  "agents/retarget/lost-leftovers.ts": RETARGET,
  "agents/retarget/lost-restore.ts": RETARGET,
  "agents/retarget/managed-back-window.ts": CLOUD,
  "agents/retarget/managed-back.ts": CLOUD,
  "agents/retarget/managed-switch.ts": RETARGET,
  "agents/retarget/managed.ts": RETARGET,
  "agents/retarget/runner.ts": RETARGET,
  "agents/retarget/site-steps.ts": RETARGET,
  "agents/retarget/start.ts": RETARGET,
  "agents/retarget/steps.ts": RETARGET,
  "agents/retarget/types.ts": part,
  "agents/retarget/window.ts": RETARGET,
  "agents/rollback/index.ts": { own: "rollback/index.ts" },
  "agents/rollback/kubernetes.ts": { plan: "a Kubernetes cluster" },
  "agents/rollback/resume.ts": { own: "rollback/index.ts" },
  "agents/rollback/server.ts": { own: "rollback/run.ts" },
  "agents/rollback/site.ts": SITE,
  "agents/rollback/types.ts": part,
  "agents/rollback/versions.ts": { own: "rollback/run.ts" },
  "agents/rotate/app-site.ts": SITE,
  "agents/rotate/cloud-email.ts": CLOUD,
  "agents/rotate/cloud-storage.ts": CLOUD,
  "agents/rotate/deploys.ts": { own: "rotate/keys.ts" },
  "agents/rotate/edge-origin-token.ts": { own: "rotate/edge-origin-token.ts" },
  "agents/rotate/infra.ts": SERVICES,
  "agents/rotate/keys.ts": { own: "rotate/keys.ts" },
  "agents/rotate/platform-host.ts": { own: "rotate/on-platform.ts" },
  "agents/rotate/portainer.ts": { plan: "a Portainer" },
  "agents/rotate/server.ts": { own: "rotate/server.ts" },
  "agents/rotate/services-host.ts": SERVICES,
  "agents/rotate/storage.ts": { plan: "a storage server" },
  "agents/scaling/canary.ts": { plan: "a canary" },
  "agents/shared/deploy-pause.ts": part,
  "agents/shared/deploy-run.ts": part,
  "agents/shared/host-deploy.ts": part,
  "agents/shared/start-run.ts": part,
  "agents/snapshot/cloud-restore.ts": CLOUD,
  "agents/snapshot/delete.ts": SNAPSHOTS,
  "agents/snapshot/drill.ts": SNAPSHOTS,
  "agents/snapshot/restore.ts": SNAPSHOTS,
  "agents/snapshot/run.ts": SNAPSHOTS,
  // A snapshot from before a rotation needs the deploy secrets on the Git host: refused.
  "agents/snapshot/server.ts": { own: "snapshot/server.ts" },
  "agents/snapshot/take.ts": SNAPSHOTS,
  "agents/snapshot/types.ts": part,
  "agents/status/site.ts": SITE,
  "agents/values/index.ts": { own: "values/index.ts" },
  "agents/verify/run.ts": { own: "verify/run.ts" },
  "agents/wordpress/install.ts": SNAPSHOTS,
  "cli/commands/game.ts": { refused: "game-migrate/run.ts" },
  "cli/commands/rotate.ts": { own: "../../cli/src/commands/rotate.ts" },
};

const withoutComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");

/** Every package's folder, also inside the folders that only group some (`connectors/…`). */
function packageFolders(folder = ""): string[] {
  return readdirSync(join(packages, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
    if (!entry.isDirectory() || entry.name === "node_modules") return [];
    return existsSync(join(packages, path, "package.json")) ? [path] : packageFolders(path);
  });
}

/** Each source file outside the connectors, by its package and path, without its comments. */
const sources = packageFolders()
  .filter((name) => !CONNECTORS.some((own) => name === own || name.startsWith(`${own}/`)))
  .filter((name) => existsSync(join(packages, name, "src")))
  .flatMap((name) => {
    const src = join(packages, name, "src");
    return readdirSync(src, { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll("\\", "/"))
      .filter(
        (file) =>
          /\.tsx?$/.test(file) &&
          !/\.test\.tsx?$/.test(file) &&
          !/(?:^|\/)(?:testing|__[a-z]+__)\//.test(file),
      )
      .map((file) => ({
        file: `${name}/${file}`,
        source: withoutComments(readFileSync(join(src, file), "utf8")),
      }));
  });

/** The files that name one of `names`. */
function callers(names: readonly string[]): string[] {
  const named = new RegExp(`\\b(?:${names.join("|")})\\b`);
  return sources
    .filter(({ source }) => named.test(source))
    .map(({ file }) => file)
    .sort();
}

/** The methods of a connector's source whose name is about runs, jobs, pipelines or workflows. */
function runMethods(file: string): string[] {
  const source = withoutComments(readFileSync(join(packages, file), "utf8"));
  return [...source.matchAll(/^ {2}(?:async )?([a-zA-Z]+)\??\(/gm)]
    .map(([, name = ""]) => name)
    .filter((name) => /run|job|pipeline|workflow/i.test(name));
}

describe("what starts or follows a pipeline", () => {
  it("knows every caller, and no caller that is gone", () => {
    expect(callers([...METHODS, ...HELPERS])).toEqual(Object.keys(CALLERS).sort());
  });

  it("starts a run in one place only, which refuses where the user releases the app", () => {
    // A type may name a method ("dispatchWorkflow" in quotes); only the one helper may use it.
    const uses = new RegExp(`(?<!["'])\\b(?:${STARTS.join("|")})\\b(?!["'])`);
    const found = sources.filter(({ source }) => uses.test(source)).map(({ file }) => file);
    // `opscrew game` only looks whether the client it was given has the method.
    expect(found.sort()).toEqual(["agents/shared/start-run.ts", "cli/commands/game.ts"]);
    const game = sources.find(({ file }) => file === "cli/commands/game.ts")?.source ?? "";
    expect(game).not.toMatch(new RegExp(`\\b(?:${STARTS.join("|")})\\s*(?:\\?\\.)?\\(`));
    expect(
      callers(["startCheckWorkflow"]).filter((file) => file !== "agents/shared/start-run.ts"),
    ).toEqual(CHECKS);
  });

  it.each([
    ["startWorkflow", { dispatchWorkflow: vi.fn() }],
    ["startWorkflowRunAgain", { rerunWorkflowRun: vi.fn() }],
    ["startPipeline", { triggerPipeline: vi.fn() }],
  ] as const)("%s starts nothing where there is no pipeline", async (name, client) => {
    const deps = await createTestPhaseDeps();
    const start = (plan: Pick<DeployPlan, "environment">) =>
      (startRun[name] as (...input: unknown[]) => Promise<unknown>)(deps, plan, client, "input");
    await expect(
      start({ environment: { name: "prod", runner: "none", secrets: "server" } as never }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("No run was started."),
      hint: "Release it with `opscrew release`.",
    });
    const [method] = Object.values(client);
    expect(method).not.toHaveBeenCalled();
    await start({});
    expect(method).toHaveBeenCalledExactlyOnceWith("input");
  });

  it("knows every method of the Git hosts' connectors about runs", () => {
    const found = ["contracts/src/git-platform.ts", "connectors/github/src/github.ts"].flatMap(
      runMethods,
    );
    expect(found.length).toBeGreaterThan(10);
    expect(found.filter((name) => ![...METHODS, ...NOT_RUNS].includes(name))).toEqual([]);
  });

  it("has the guard where the table says it is", () => {
    for (const [file, handled] of Object.entries(CALLERS)) {
      const guard = "own" in handled ? handled.own : "refused" in handled ? handled.refused : "";
      if (guard === "") continue;
      const source = withoutComments(readFileSync(join(packages, "agents/src", guard), "utf8"));
      expect(source, `${file}: ${guard}`).toMatch(
        "refused" in handled ? /requirePipeline\(/ : /releasedByUser\(|usesGitHost\(/,
      );
    }
  });
});
