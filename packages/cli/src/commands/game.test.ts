import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AbortGameMigrationOptions,
  AbortGameMigrationResult,
  DiscardGameMigrationOptions,
  DiscardGameMigrationResult,
  FinishGameMigrationOptions,
  FinishGameMigrationResult,
  GameMigrationEndPlanEntry,
  GameMigrationPlanEntry,
  PhaseDeps,
  RunGameMigrationOptions,
  RunGameMigrationResult,
} from "@opscrew/agents";
import { APP, firstAppLook, testPlan } from "@opscrew/agents/testing";
import { appDirs, type HostPlan } from "@opscrew/connector-ssh-host";
import { OpsCrewError, RunReportSchema, resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPhaseDeps, withServices } from "../deps";
import { main } from "../program";
import { createTestContext } from "../test-context";
import { flagProblems, resolveGitHubWiring } from "./game";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);

const argv = (...args: string[]) => ["node", "opscrew", ...args];

function fakeHostPlan(app = APP): HostPlan {
  return {
    schemaVersion: 1,
    purpose: "setup",
    app,
    findings: [],
    steps: [
      {
        id: "game-migrate",
        title: "Game migration step",
        state: "change",
        scope: "app",
        params: { app },
      },
    ],
  };
}

function planEntry(
  role: GameMigrationPlanEntry["role"],
  hash: string,
  hasChanges = true,
): GameMigrationPlanEntry {
  return {
    role,
    title: `Game migration (${role})`,
    plan: fakeHostPlan(),
    hash,
    hasChanges,
  };
}

function endPlanEntry(
  role: GameMigrationEndPlanEntry["role"],
  hash: string,
  hasChanges = true,
): GameMigrationEndPlanEntry {
  return {
    role,
    title: `Game migration (${role})`,
    plan: fakeHostPlan(),
    hash,
    hasChanges,
  };
}

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempProject(options: { envs?: string[] } = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-game-cmd-"));
  dirs.push(dir);
  await mkdir(path.join(dir, "opscrew"), { recursive: true });
  await writeArtifact(
    "plan",
    path.join(dir, "opscrew", "plan.yaml"),
    testPlan({ deployed: true, httpAllowedFrom: "any", userSecret: false }),
  );
  for (const env of options.envs ?? []) {
    await mkdir(path.join(dir, "opscrew", "environments", env), { recursive: true });
    const base = testPlan({ deployed: true, httpAllowedFrom: "any", userSecret: false });
    await writeArtifact("plan", path.join(dir, "opscrew", "environments", env, "plan.yaml"), {
      ...base,
      app: { ...base.app, name: `${base.app.name}-${env}` },
      environment: { name: env, deploySource: { from: "main" }, runner: "github" },
    });
  }
  return dir;
}

describe("opscrew game migrate --help", () => {
  it("explains migrate, --finish, --abort, and --discard in plain English and lists all required flags", async () => {
    const dir = await tempProject();
    const parentCtx = createTestContext({ cwd: dir });
    expect(await main(argv("game", "--help"), parentCtx)).toBe(0);
    expect(parentCtx.output).toContain("migrate");

    const ctx = createTestContext({ cwd: dir });
    expect(await main(argv("game", "migrate", "--help"), ctx)).toBe(0);
    for (const flag of [
      "--plan-only",
      "--approve <hash>",
      "--finish",
      "--abort",
      "--discard",
      "--confirm <app>",
      "--app <key>",
      "--env <name>",
    ]) {
      expect(ctx.output, flag).toContain(flag);
    }
    // FR-9280: no blanket --yes flag.
    expect(ctx.output).not.toMatch(/\s--yes\b/);
    // Explains each form in plain English.
    expect(ctx.output).toMatch(/opscrew game migrate\b/);
    expect(ctx.output).toMatch(/opscrew game migrate --finish\b/);
    expect(ctx.output).toMatch(/opscrew game migrate --abort\b/);
    expect(ctx.output).toMatch(/opscrew game migrate --discard\b/);
    expect(ctx.output.toLowerCase()).toContain("docker");
    expect(ctx.output.toLowerCase()).toContain("linuxgsm");
  });
});

describe("opscrew game migrate flag validation", () => {
  it("detects every mutually exclusive mix of --finish, --abort, and --discard", () => {
    expect(flagProblems({})).toEqual([]);
    expect(flagProblems({ finish: true })).toEqual([]);
    expect(flagProblems({ abort: true })).toEqual([]);
    expect(flagProblems({ discard: true })).toEqual([]);

    for (const bad of [
      { finish: true, abort: true },
      { abort: true, discard: true },
      { finish: true, discard: true },
      { finish: true, abort: true, discard: true },
    ]) {
      const problems = flagProblems(bad);
      expect(problems.length).toBeGreaterThan(0);
      expect(problems.join(" ")).toMatch(/one of/i);
    }
  });

  it("refuses any mix of --finish, --abort, and --discard with INVALID_INPUT (exit 2) before any action runs", async () => {
    const dir = await tempProject();
    const runSpy = vi.fn();
    const finishSpy = vi.fn();
    const abortSpy = vi.fn();
    const discardSpy = vi.fn();

    for (const flags of [
      ["--finish", "--abort"],
      ["--abort", "--discard"],
      ["--finish", "--discard"],
      ["--finish", "--abort", "--discard"],
    ]) {
      const reportFile = path.join(dir, `report-${flags.join("_").replaceAll("--", "")}.json`);
      const ctx = withServices(createTestContext({ cwd: dir }), {
        gameMigrate: {
          owner: "acme",
          repo: "armar",
          github: { fileText: async () => undefined },
          runGameMigration: runSpy,
          finishGameMigration: finishSpy,
          abortGameMigration: abortSpy,
          discardGameMigration: discardSpy,
        },
      });
      const code = await main(argv("--report", reportFile, "game", "migrate", ...flags), ctx);
      expect(code, flags.join(" ")).toBe(2);
      expect(ctx.errors).toMatch(/one of/i);
      const rep = RunReportSchema.parse(JSON.parse(await readFile(reportFile, "utf8")));
      expect(rep.status).toBe("failed");
      expect(rep.failure?.code).toBe("INVALID_INPUT");
    }

    expect(runSpy).not.toHaveBeenCalled();
    expect(finishSpy).not.toHaveBeenCalled();
    expect(abortSpy).not.toHaveBeenCalled();
    expect(discardSpy).not.toHaveBeenCalled();
  });

  it("refuses --plan-only paired with --approve and invalid --approve hashes with INVALID_INPUT (exit 2)", async () => {
    const dir = await tempProject();
    const runSpy = vi.fn();

    const ctx1 = withServices(createTestContext({ cwd: dir }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        runGameMigration: runSpy,
      },
    });
    expect(await main(argv("game", "migrate", "--plan-only", "--approve", HASH_A), ctx1)).toBe(2);
    expect(ctx1.errors).toContain("Use either --plan-only or --approve");

    const ctx2 = withServices(createTestContext({ cwd: dir }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        runGameMigration: runSpy,
      },
    });
    expect(await main(argv("game", "migrate", "--approve", "not-a-hash"), ctx2)).toBe(2);
    expect(ctx2.errors).toContain("64-character SHA-256");

    const ctx3 = withServices(createTestContext({ cwd: dir }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        runGameMigration: runSpy,
      },
    });
    expect(await main(argv("game", "migrate", "--finish", "--confirm", "   "), ctx3)).toBe(2);
    expect(ctx3.errors).toContain("--confirm");

    // --confirm is refused on non-destructive `migrate` and `--abort`.
    for (const args of [
      ["game", "migrate", "--confirm", APP],
      ["game", "migrate", "--abort", "--confirm", APP],
    ]) {
      const ctxConfirm = withServices(createTestContext({ cwd: dir }), {
        gameMigrate: {
          owner: "acme",
          repo: "armar",
          github: { fileText: async () => undefined },
          runGameMigration: runSpy,
        },
      });
      expect(await main(argv(...args), ctxConfirm), args.join(" ")).toBe(2);
      expect(ctxConfirm.errors).toContain("--confirm only applies to --finish and --discard");
    }

    expect(runSpy).not.toHaveBeenCalled();
  });
});

describe("opscrew game migrate non-interactive approvals", () => {
  it("accepts repeatable --approve <hash> and requires each plan's own hash without a terminal", async () => {
    const dir = await tempProject();
    const seenHashes: (readonly string[] | undefined)[] = [];

    const makeRunner =
      () =>
      async (
        deps: PhaseDeps,
        options: RunGameMigrationOptions,
      ): Promise<RunGameMigrationResult> => {
        seenHashes.push(options.approveHashes);
        const plans = [
          planEntry("cutover", HASH_A),
          planEntry("settle", HASH_B),
          planEntry("rollback", HASH_C),
        ];
        for (const entry of plans) {
          const rec = await deps.approvals.request({
            kind: "host-apply",
            title: entry.title,
            details: `Plan hash: ${entry.hash}`,
            planHash: entry.hash,
          });
          if (!rec.approved) {
            throw new OpsCrewError(
              "APPROVAL_REFUSED",
              `Plan ${entry.role} (${entry.hash}) was not approved: ${rec.reason ?? "refused"}`,
            );
          }
        }
        return {
          outcome: "cut-over",
          done: true,
          step: "cut-over",
          migrationId: "m-20261220-abcdef",
          plans,
          next: ["Run `opscrew game migrate --finish` once verified."],
        };
      };

    // Missing one of the three hashes -> refused (exit 1).
    const missingCtx = withServices(createTestContext({ cwd: dir, isInteractive: false }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        githubApi: {
          getRepoVariable: async () => undefined,
          taggedDigest: async () => undefined,
          imageFacts: async () => undefined,
          workflowRun: async () => undefined,
          dispatchWorkflow: async () => ({
            runId: 1,
            url: "https://github.com/acme/armar/actions/runs/1",
          }),
          waitForWorkflowRun: async () => ({
            id: 1,
            status: "completed",
            conclusion: "success",
            htmlUrl: "https://github.com/acme/armar/actions/runs/1",
            headSha: "1".repeat(40),
            createdAt: "2026-12-20T00:00:00Z",
          }),
        },
        runGameMigration: makeRunner(),
      },
    });
    expect(
      await main(argv("game", "migrate", "--approve", HASH_A, "--approve", HASH_B), missingCtx),
    ).toBe(1);
    expect(missingCtx.errors).toContain(HASH_C);

    // Passing all three hashes -> approved and exits 0.
    const okCtx = withServices(createTestContext({ cwd: dir, isInteractive: false }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        githubApi: {
          getRepoVariable: async () => undefined,
          taggedDigest: async () => undefined,
          imageFacts: async () => undefined,
          workflowRun: async () => undefined,
          dispatchWorkflow: async () => ({
            runId: 1,
            url: "https://github.com/acme/armar/actions/runs/1",
          }),
          waitForWorkflowRun: async () => ({
            id: 1,
            status: "completed",
            conclusion: "success",
            htmlUrl: "https://github.com/acme/armar/actions/runs/1",
            headSha: "1".repeat(40),
            createdAt: "2026-12-20T00:00:00Z",
          }),
        },
        runGameMigration: makeRunner(),
      },
    });
    expect(
      await main(
        argv("game", "migrate", "--approve", HASH_A, "--approve", HASH_B, "--approve", HASH_C),
        okCtx,
      ),
    ).toBe(0);
    expect(seenHashes).toEqual([
      [HASH_A, HASH_B],
      [HASH_A, HASH_B, HASH_C],
    ]);
  });

  it("requires both --approve <hash> and --confirm <app> for non-interactive --finish and --discard", async () => {
    const dir = await tempProject();

    const makeFinish =
      () =>
      async (
        deps: PhaseDeps,
        options?: FinishGameMigrationOptions,
      ): Promise<FinishGameMigrationResult> => {
        const entry = endPlanEntry("finish", HASH_A);
        const rec = await deps.approvals.request({
          kind: "host-apply",
          title: entry.title,
          details: `Delete old data for ${APP}`,
          planHash: entry.hash,
          allowDestroy: true,
          confirmPhrase: APP,
        });
        if (!rec.approved) {
          throw new OpsCrewError(
            "APPROVAL_REFUSED",
            `Finish plan was not approved: ${rec.reason ?? "refused"}`,
          );
        }
        await deps.approvals.assertApprovedHostPlan(entry.hash, { allowDestroy: true });
        expect(options?.confirm).toBe(APP);
        return {
          outcome: "finished",
          done: true,
          migrationId: "m-20261220-abcdef",
          plans: [entry],
          deletedFolders: [],
          next: ["Migration finished."],
        };
      };

    const makeDiscard =
      () =>
      async (
        deps: PhaseDeps,
        options?: DiscardGameMigrationOptions,
      ): Promise<DiscardGameMigrationResult> => {
        const entry = endPlanEntry("discard", HASH_B);
        const rec = await deps.approvals.request({
          kind: "host-apply",
          title: entry.title,
          details: `Discard attempt for ${APP}`,
          planHash: entry.hash,
          allowDestroy: true,
          confirmPhrase: APP,
        });
        if (!rec.approved) {
          throw new OpsCrewError(
            "APPROVAL_REFUSED",
            `Discard plan was not approved: ${rec.reason ?? "refused"}`,
          );
        }
        await deps.approvals.assertApprovedHostPlan(entry.hash, { allowDestroy: true });
        expect(options?.confirm).toBe(APP);
        return {
          outcome: "discarded",
          done: true,
          migrationId: "m-20261220-abcdef",
          plans: [entry],
          deletedFolders: [],
          next: ["Discarded leftover copy."],
        };
      };

    // --finish without --confirm -> refused (exit 1).
    const noConfirmCtx = withServices(createTestContext({ cwd: dir, isInteractive: false }), {
      gameMigrate: { finishGameMigration: makeFinish() },
    });
    expect(await main(argv("game", "migrate", "--finish", "--approve", HASH_A), noConfirmCtx)).toBe(
      1,
    );
    expect(noConfirmCtx.errors).toContain(`--confirm ${APP}`);

    // --finish with wrong --confirm -> refused (exit 1).
    const wrongConfirmCtx = withServices(createTestContext({ cwd: dir, isInteractive: false }), {
      gameMigrate: { finishGameMigration: makeFinish() },
    });
    expect(
      await main(
        argv("game", "migrate", "--finish", "--approve", HASH_A, "--confirm", "other-app"),
        wrongConfirmCtx,
      ),
    ).toBe(1);

    // --finish with --confirm but wrong --approve -> refused (exit 1).
    const wrongHashCtx = withServices(createTestContext({ cwd: dir, isInteractive: false }), {
      gameMigrate: { finishGameMigration: makeFinish() },
    });
    expect(
      await main(
        argv("game", "migrate", "--finish", "--approve", HASH_B, "--confirm", APP),
        wrongHashCtx,
      ),
    ).toBe(1);

    // --finish with --confirm <app> and exact --approve <hash> -> approved and exits 0.
    const okFinishCtx = withServices(createTestContext({ cwd: dir, isInteractive: false }), {
      gameMigrate: { finishGameMigration: makeFinish() },
    });
    expect(
      await main(
        argv("game", "migrate", "--finish", "--approve", HASH_A, "--confirm", APP),
        okFinishCtx,
      ),
    ).toBe(0);

    // --discard without --confirm -> refused (exit 1).
    const noConfirmDiscardCtx = withServices(
      createTestContext({ cwd: dir, isInteractive: false }),
      {
        gameMigrate: { discardGameMigration: makeDiscard() },
      },
    );
    expect(
      await main(argv("game", "migrate", "--discard", "--approve", HASH_B), noConfirmDiscardCtx),
    ).toBe(1);

    // --discard with --confirm <app> and exact --approve <hash> -> approved and exits 0.
    const okDiscardCtx = withServices(createTestContext({ cwd: dir, isInteractive: false }), {
      gameMigrate: { discardGameMigration: makeDiscard() },
    });
    expect(
      await main(
        argv("game", "migrate", "--discard", "--approve", HASH_B, "--confirm", APP),
        okDiscardCtx,
      ),
    ).toBe(0);
  });

  it("uses the unmodified non-interactive approval handler for run and --abort (no FlagConfirmation / no --confirm)", async () => {
    const dir = await tempProject();

    // 1. `run` mode: approves multiple host-apply plans by --approve <hash> alone, and refuses
    //    any destructive host-apply request (proving FlagConfirmation is NOT attached on `run`).
    const runCtx = withServices(createTestContext({ cwd: dir, isInteractive: false }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        runGameMigration: async (deps) => {
          const cutover = await deps.approvals.request({
            kind: "host-apply",
            title: "Cutover host plan",
            details: `Plan hash: ${HASH_A}`,
            planHash: HASH_A,
          });
          expect(cutover.approved).toBe(true);
          await deps.approvals.assertApprovedHostPlan(HASH_A, { allowDestroy: false });

          const rollback = await deps.approvals.request({
            kind: "host-apply",
            title: "Rollback host plan",
            details: `Plan hash: ${HASH_B}`,
            planHash: HASH_B,
          });
          expect(rollback.approved).toBe(true);
          await deps.approvals.assertApprovedHostPlan(HASH_B, { allowDestroy: false });

          const unexpectedDestroy = await deps.approvals.request({
            kind: "host-apply",
            title: "Unexpected destroy",
            details: "Should never be approved in run mode",
            planHash: HASH_A,
            allowDestroy: true,
            confirmPhrase: APP,
          });
          expect(unexpectedDestroy.approved).toBe(false);

          return {
            outcome: "cut-over",
            done: true,
            step: "cut-over",
            migrationId: "m-20261220-abcdef",
            plans: [planEntry("cutover", HASH_A), planEntry("rollback", HASH_B)],
            next: ["Cutover complete."],
          };
        },
      },
    });
    expect(
      await main(argv("game", "migrate", "--approve", HASH_A, "--approve", HASH_B), runCtx),
    ).toBe(0);

    // 2. `--abort` mode: approves release host-apply by --approve <hash> alone (no --confirm),
    //    and refuses any destructive host-apply request (proving FlagConfirmation is NOT attached).
    const abortCtx = withServices(createTestContext({ cwd: dir, isInteractive: false }), {
      gameMigrate: {
        abortGameMigration: async (deps) => {
          const release = await deps.approvals.request({
            kind: "host-apply",
            title: "Release destination and start source",
            details: `Plan hash: ${HASH_C}`,
            planHash: HASH_C,
          });
          expect(release.approved).toBe(true);
          await deps.approvals.assertApprovedHostPlan(HASH_C, { allowDestroy: false });

          const unexpectedDestroy = await deps.approvals.request({
            kind: "host-apply",
            title: "Unexpected destroy",
            details: "Should never be approved in abort mode",
            planHash: HASH_C,
            allowDestroy: true,
            confirmPhrase: APP,
          });
          expect(unexpectedDestroy.approved).toBe(false);

          return {
            outcome: "aborted",
            done: true,
            migrationId: "m-20261220-abcdef",
            plans: [endPlanEntry("abort", HASH_C)],
            next: ["Migration aborted."],
          };
        },
      },
    });
    expect(await main(argv("game", "migrate", "--abort", "--approve", HASH_C), abortCtx)).toBe(0);
  });

  it("allows non-interactive --abort with --approve <hash> alone (non-destructive)", async () => {
    const dir = await tempProject();
    const abortMock = vi.fn(
      async (
        deps: PhaseDeps,
        _options?: AbortGameMigrationOptions,
      ): Promise<AbortGameMigrationResult> => {
        const entry = endPlanEntry("abort", HASH_C);
        const rec = await deps.approvals.request({
          kind: "host-apply",
          title: entry.title,
          details: "Release destination and start source",
          planHash: entry.hash,
        });
        if (!rec.approved) {
          throw new OpsCrewError("APPROVAL_REFUSED", rec.reason ?? "refused");
        }
        return {
          outcome: "aborted",
          done: true,
          migrationId: "m-20261220-abcdef",
          plans: [entry],
          next: ["Migration aborted."],
        };
      },
    );

    const ctx = withServices(createTestContext({ cwd: dir, isInteractive: false }), {
      gameMigrate: { abortGameMigration: abortMock },
    });
    expect(await main(argv("game", "migrate", "--abort", "--approve", HASH_C), ctx)).toBe(0);
    expect(abortMock).toHaveBeenCalledTimes(1);
  });
});

describe("opscrew game migrate GitHub wiring, --env, --plan-only, exit codes, and redaction", () => {
  it("wires services.githubApi from GITHUB_TOKEN (redacted) into runGameMigration and github/findOpenPullRequest into end flows", async () => {
    const dir = await tempProject();
    const fakeToken = fakeSecret("github-pat");

    let capturedRunOptions: RunGameMigrationOptions | undefined;
    const runCtx = withServices(createTestContext({ cwd: dir, env: { GITHUB_TOKEN: fakeToken } }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        runGameMigration: async (_deps, options) => {
          capturedRunOptions = options;
          return {
            outcome: "cut-over",
            done: true,
            step: "cut-over",
            migrationId: "m-20261220-abcdef",
            plans: [],
            next: [`Done (token check ${fakeToken})`],
          };
        },
      },
    });
    expect(await main(argv("game", "migrate"), runCtx)).toBe(0);
    expect(capturedRunOptions?.github).toBeDefined();
    expect(typeof capturedRunOptions?.github.fileText).toBe("function");
    expect(capturedRunOptions?.services?.githubApi).toBeDefined();
    expect(typeof capturedRunOptions?.services?.githubApi?.dispatchWorkflow).toBe("function");
    expect(typeof capturedRunOptions?.services?.githubApi?.waitForWorkflowRun).toBe("function");
    // Secret must never appear in user-visible output.
    expect(runCtx.output).not.toContain(fakeToken);
    expect(runCtx.errors).not.toContain(fakeToken);

    let capturedFinishOptions: FinishGameMigrationOptions | undefined;
    const finishCtx = withServices(
      createTestContext({ cwd: dir, env: { GITHUB_TOKEN: fakeToken } }),
      {
        gameMigrate: {
          owner: "acme",
          repo: "armar",
          finishGameMigration: async (_deps, options) => {
            capturedFinishOptions = options;
            return {
              outcome: "finished",
              done: true,
              migrationId: "m-20261220-abcdef",
              plans: [],
              deletedFolders: [],
              next: ["Finished."],
            };
          },
        },
      },
    );
    expect(await main(argv("game", "migrate", "--finish"), finishCtx)).toBe(0);
    expect(capturedFinishOptions?.github).toBeDefined();
    expect(typeof capturedFinishOptions?.services?.findOpenPullRequest).toBe("function");

    let capturedAbortOptions: AbortGameMigrationOptions | undefined;
    const abortCtx = withServices(
      createTestContext({ cwd: dir, env: { GITHUB_TOKEN: fakeToken } }),
      {
        gameMigrate: {
          owner: "acme",
          repo: "armar",
          abortGameMigration: async (_deps, options) => {
            capturedAbortOptions = options;
            return {
              outcome: "no-migration",
              done: true,
              plans: [],
              next: ["No game migration is recorded."],
            };
          },
        },
      },
    );
    expect(await main(argv("game", "migrate", "--abort"), abortCtx)).toBe(0);
    expect(capturedAbortOptions?.github).toBeDefined();
    expect(typeof capturedAbortOptions?.services?.findOpenPullRequest).toBe("function");

    let capturedDiscardOptions: DiscardGameMigrationOptions | undefined;
    const discardCtx = withServices(
      createTestContext({ cwd: dir, env: { GITHUB_TOKEN: fakeToken } }),
      {
        gameMigrate: {
          owner: "acme",
          repo: "armar",
          discardGameMigration: async (_deps, options) => {
            capturedDiscardOptions = options;
            return {
              outcome: "discarded",
              done: true,
              migrationId: "m-20261220-abcdef",
              plans: [],
              deletedFolders: [],
              next: ["Discarded."],
            };
          },
        },
      },
    );
    expect(await main(argv("game", "migrate", "--discard"), discardCtx)).toBe(0);
    expect(capturedDiscardOptions?.github).toBeDefined();
  });

  it("matches retarget exit codes for every outcome (0 done/plan-only/no-migration, 1 stopped/refused, 2 error)", async () => {
    const dir = await tempProject();

    // 0: plan-only (records hashes in report.json with needs-approval)
    const reportFile = path.join(dir, "plan-only-report.json");
    const planOnlyCtx = withServices(createTestContext({ cwd: dir }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        runGameMigration: async (_deps, options) => {
          expect(options.planOnly).toBe(true);
          return {
            outcome: "plan-only",
            done: true,
            step: "preview",
            migrationId: "m-20261220-abcdef",
            plans: [planEntry("cutover", HASH_A), planEntry("rollback", HASH_B)],
            next: [`Run \`opscrew game migrate --approve ${HASH_A} --approve ${HASH_B}\`.`],
          };
        },
      },
    });
    expect(
      await main(argv("--report", reportFile, "game", "migrate", "--plan-only"), planOnlyCtx),
    ).toBe(0);
    expect(planOnlyCtx.output).toContain(HASH_A);
    expect(planOnlyCtx.output).toContain(HASH_B);
    const rep = RunReportSchema.parse(JSON.parse(await readFile(reportFile, "utf8")));
    expect(rep.status).toBe("needs-approval");
    expect(rep.plans.map((p) => p.planHash)).toEqual([HASH_A, HASH_B]);

    // 1: pr-pending (done: false)
    const prPendingCtx = withServices(createTestContext({ cwd: dir }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        runGameMigration: async () => ({
          outcome: "pr-pending",
          done: false,
          step: "started",
          migrationId: "m-20261220-abcdef",
          plans: [planEntry("prepare", HASH_A)],
          next: ["Merge the Docker pull request, then run `opscrew game migrate` again."],
        }),
      },
    });
    expect(await main(argv("game", "migrate"), prPendingCtx)).toBe(1);

    // 1: rolled-back (done: false)
    const rolledBackCtx = withServices(createTestContext({ cwd: dir }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        runGameMigration: async () => ({
          outcome: "rolled-back",
          done: false,
          step: "rolled-back",
          migrationId: "m-20261220-abcdef",
          plans: [],
          next: ["Rolled back to source."],
        }),
      },
    });
    expect(await main(argv("game", "migrate"), rolledBackCtx)).toBe(1);

    // 1: marker-workflow-stop (done: false)
    const markerStopCtx = withServices(createTestContext({ cwd: dir }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        runGameMigration: async () => ({
          outcome: "marker-workflow-stop",
          done: false,
          step: "preview",
          plans: [],
          next: ["Update the deploy workflow first."],
        }),
      },
    });
    expect(await main(argv("game", "migrate"), markerStopCtx)).toBe(1);

    // 1: resumed-rollback on --finish (done: false)
    const resumedFinishCtx = withServices(createTestContext({ cwd: dir }), {
      gameMigrate: {
        finishGameMigration: async () => ({
          outcome: "resumed-rollback",
          done: false,
          migrationId: "m-20261220-abcdef",
          plans: [],
          deletedFolders: [],
          next: ["Finished interrupted rollback first."],
        }),
      },
    });
    expect(await main(argv("game", "migrate", "--finish"), resumedFinishCtx)).toBe(1);

    // 1: PHASE_PRECONDITION refusal
    const refusedCtx = withServices(createTestContext({ cwd: dir }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        runGameMigration: async () => {
          throw new OpsCrewError("PHASE_PRECONDITION", "Not enough disk space.");
        },
      },
    });
    expect(await main(argv("game", "migrate"), refusedCtx)).toBe(1);

    // 2: CREDENTIALS_MISSING / COMMAND_FAILED error
    const credsCtx = withServices(createTestContext({ cwd: dir }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        runGameMigration: async () => {
          throw new OpsCrewError("CREDENTIALS_MISSING", "No GitHub token.");
        },
      },
    });
    expect(await main(argv("game", "migrate"), credsCtx)).toBe(2);

    // 0: --abort when no migration recorded
    const noMigCtx = withServices(createTestContext({ cwd: dir }), {
      gameMigrate: {
        abortGameMigration: async () => ({
          outcome: "no-migration",
          done: true,
          plans: [],
          next: ["No game migration is recorded."],
        }),
      },
    });
    expect(await main(argv("game", "migrate", "--abort"), noMigCtx)).toBe(0);
  });

  it("resolves exact deploy-setup PR head branches via resolveGitHubWiring for default app, named app, non-prod env, and branch override", async () => {
    const dir = await tempProject();
    const fakeToken = fakeSecret("github-pat");

    const makeWiring = async (
      environment: { app: string | undefined; name: string; flag: string },
      pullsByHead: Record<
        string,
        {
          number: number;
          html_url: string;
          title: string;
          head: { ref: string };
          base: { ref: string };
        }[]
      >,
    ) => {
      const requestedHeads: string[] = [];
      const ctx = withServices(createTestContext({ cwd: dir, env: { GITHUB_TOKEN: fakeToken } }), {
        fetch: async (input) => {
          const url = new URL(String(input));
          const headParam = url.searchParams.get("head") ?? "";
          requestedHeads.push(headParam);
          const body = pullsByHead[headParam] ?? [];
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });
      const deps = createPhaseDeps(ctx, {
        ai: false,
        app: environment.app,
        environment: environment.name,
      });
      const wired = await resolveGitHubWiring(deps, "finish", environment, {
        owner: "acme",
        repo: "armar",
      });
      return { wired, requestedHeads };
    };

    // 1. Default app (`prod`, base `main`) -> queries `acme:opscrew/deploy-setup`.
    const def = await makeWiring(
      { app: undefined, name: "prod", flag: "" },
      {
        "acme:opscrew/deploy-setup": [
          {
            number: 11,
            html_url: "https://github.com/acme/armar/pull/11",
            title: "Deploy files",
            head: { ref: "opscrew/deploy-setup" },
            base: { ref: "main" },
          },
        ],
      },
    );
    const defPr = await def.wired.findOpenPullRequest?.({
      owner: "acme",
      repo: "armar",
      branch: "main",
    });
    expect(def.requestedHeads).toEqual(["acme:opscrew/deploy-setup"]);
    expect(defPr).toEqual({
      number: 11,
      url: "https://github.com/acme/armar/pull/11",
      title: "Deploy files",
    });

    // 2. Named further app (`game`, base `main`) -> queries `acme:opscrew/deploy-setup-game`.
    const named = await makeWiring(
      { app: "game", name: "prod", flag: " --app game" },
      {
        "acme:opscrew/deploy-setup-game": [
          {
            number: 12,
            html_url: "https://github.com/acme/armar/pull/12",
            title: "Game deploy files",
            head: { ref: "opscrew/deploy-setup-game" },
            base: { ref: "main" },
          },
        ],
      },
    );
    const namedPr = await named.wired.findOpenPullRequest?.({
      owner: "acme",
      repo: "armar",
      branch: "main",
    });
    expect(named.requestedHeads).toEqual(["acme:opscrew/deploy-setup-game"]);
    expect(namedPr).toEqual({
      number: 12,
      url: "https://github.com/acme/armar/pull/12",
      title: "Game deploy files",
    });

    // 3. Non-prod env (`staging`, base `staging`) when `opscrew/deploy-setup` holds an open PR
    //    targeting `main` and `opscrew/deploy-setup-2` targets `staging` -> skips `main`, finds `-2`.
    const staging = await makeWiring(
      { app: undefined, name: "staging", flag: " --env staging" },
      {
        "acme:opscrew/deploy-setup": [
          {
            number: 11,
            html_url: "https://github.com/acme/armar/pull/11",
            title: "Prod deploy files",
            head: { ref: "opscrew/deploy-setup" },
            base: { ref: "main" },
          },
        ],
        "acme:opscrew/deploy-setup-2": [
          {
            number: 13,
            html_url: "https://github.com/acme/armar/pull/13",
            title: "Staging deploy files",
            head: { ref: "opscrew/deploy-setup-2" },
            base: { ref: "staging" },
          },
        ],
      },
    );
    const stagingPr = await staging.wired.findOpenPullRequest?.({
      owner: "acme",
      repo: "armar",
      branch: "staging",
    });
    expect(staging.requestedHeads).toEqual([
      "acme:opscrew/deploy-setup",
      "acme:opscrew/deploy-setup-2",
    ]);
    expect(stagingPr).toEqual({
      number: 13,
      url: "https://github.com/acme/armar/pull/13",
      title: "Staging deploy files",
    });

    // 4. Custom branch override (`release/v2`) on a named further app (`game`) uses `_2` numbering.
    const custom = await makeWiring(
      { app: "game", name: "staging", flag: " --app game --env staging" },
      {
        "acme:opscrew/deploy-setup-game": [
          {
            number: 20,
            html_url: "https://github.com/acme/armar/pull/20",
            title: "Game prod PR",
            head: { ref: "opscrew/deploy-setup-game" },
            base: { ref: "main" },
          },
        ],
        "acme:opscrew/deploy-setup-game_2": [
          {
            number: 21,
            html_url: "https://github.com/acme/armar/pull/21",
            title: "Game release/v2 PR",
            head: { ref: "opscrew/deploy-setup-game_2" },
            base: { ref: "release/v2" },
          },
        ],
      },
    );
    const customPr = await custom.wired.findOpenPullRequest?.({
      owner: "acme",
      repo: "armar",
      branch: "release/v2",
    });
    expect(custom.requestedHeads).toEqual([
      "acme:opscrew/deploy-setup-game",
      "acme:opscrew/deploy-setup-game_2",
    ]);
    expect(customPr).toEqual({
      number: 21,
      url: "https://github.com/acme/armar/pull/21",
      title: "Game release/v2 PR",
    });
  });

  it("prints --confirm <app> placeholder in --finish --plan-only when opscrew/plan.yaml is unreadable", async () => {
    const emptyDir = await mkdtemp(path.join(tmpdir(), "opscrew-game-empty-"));
    dirs.push(emptyDir);
    const ctx = withServices(createTestContext({ cwd: emptyDir }), {
      gameMigrate: {
        finishGameMigration: async () => ({
          outcome: "plan-only",
          done: true,
          migrationId: "m-20261220-abcdef",
          plans: [endPlanEntry("finish", HASH_A)],
          deletedFolders: [],
          next: ["Review the finish plan above."],
        }),
      },
    });
    expect(await main(argv("game", "migrate", "--finish", "--plan-only"), ctx)).toBe(0);
    expect(ctx.output).toContain(
      `opscrew game migrate --finish --confirm <app> --approve ${HASH_A}`,
    );
  });

  it("forwards --env and redacts secrets in errors and next steps", async () => {
    const dir = await tempProject({ envs: ["staging"] });
    const secret = fakeSecret("generic-password");
    let seenEnv: string | undefined;

    const ctx = withServices(createTestContext({ cwd: dir, env: { GAME_SECRET: secret } }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        runGameMigration: async (deps) => {
          seenEnv = deps.paths.environment;
          throw new OpsCrewError("PHASE_PRECONDITION", `Failed with leaked ${secret}`);
        },
      },
    });

    expect(await main(argv("game", "migrate", "--app", ".", "--env", "staging"), ctx)).toBe(1);
    expect(seenEnv).toBe("staging");
    expect(ctx.errors).not.toContain(secret);
    expect(ctx.output).not.toContain(secret);
  });

  it("reads other OpsCrew apps from the server when migrating to native LinuxGSM and passes them to runGameMigration (issue #632 item 4)", async () => {
    const dir = await tempProject();
    const base = testPlan({ provider: "hetzner", deployed: true, httpAllowedFrom: "any" });
    const nativeDest = DeployPlanSchema.parse({
      ...base,
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
        agent: {
          enabled: true,
          console: "linuxgsm",
          allowedActions: ["status", "restart"],
          query: { protocol: "a2s", port: 17777 },
        },
      },
    });
    await writeArtifact("plan", path.join(dir, "opscrew", "plan.yaml"), nativeDest);
    const home = await mkdtemp(path.join(tmpdir(), "opscrew-game-other-apps-home-"));
    dirs.push(home);
    const paths = resolveProjectPaths(dir, { env: { OPSCREW_HOME: home } });
    const otherAppsServices = await firstAppLook(paths, [
      {
        schemaVersion: 1,
        app: "blog",
        projectId: "proj-blog",
        state: "active",
        access: null,
        hostnames: [],
        folders: appDirs("blog"),
        composeProject: "blog",
        services: [],
        memoryMb: 256,
        deployKey: "ssh-ed25519 AAAA blog",
      },
    ]);

    let receivedOtherApps: readonly string[] | undefined;
    const ctx = withServices(createTestContext({ cwd: dir, env: { OPSCREW_HOME: home } }), {
      gameMigrate: {
        owner: "acme",
        repo: "armar",
        github: { fileText: async () => undefined },
        otherAppsServices,
        runGameMigration: async (_deps, opts) => {
          receivedOtherApps = opts.otherApps;
          return {
            outcome: "plan-only",
            done: true,
            step: "preview",
            migrationId: "m-20261226-123456",
            plans: [],
            next: ["Previewed."],
          };
        },
      },
    });

    expect(await main(argv("game", "migrate", "--plan-only"), ctx)).toBe(0);
    expect(receivedOtherApps).toEqual(["blog"]);
  });
});
