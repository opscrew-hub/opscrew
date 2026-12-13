import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AppControlServices } from "@opscrew/agents";
import { firstAppLook, noOtherApps, ScriptedRunner, testPlan } from "@opscrew/agents/testing";
import type { FetchLike } from "@opscrew/contracts";
import { RunReportSchema, resolveProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { createTestContext } from "../test-context";
import { projectContext, run } from "../ui/__fixtures__/harness";
import { stagingProjects } from "../ui/__fixtures__/snapshots";

const projects = stagingProjects();
const { project } = projects;

async function setup(env: Record<string, string>) {
  await projects.setup({ env });
  const { root, env: projEnv } = project();
  await firstAppLook(resolveProjectPaths(root, { env: projEnv, environment: "staging" }));
}

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-app-control-report-"));
  dirs.push(dir);
  return dir;
}

function gitRemote(): ScriptedRunner {
  return new ScriptedRunner((_command, args) =>
    args.includes("get-url")
      ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
      : { exitCode: 1, stdout: "", stderr: "not scripted" },
  );
}

interface FakeContainer {
  id: string;
  service: string;
  state: string;
  startedAt: string;
  image: string;
}

function fakeControl(initial: FakeContainer[]) {
  let containers = initial.map((c) => ({ ...c }));
  let applyCount = 0;
  const fetch: FetchLike = async () => new Response("ok", { status: 200 });

  const remote = (host: string) => ({
    host,
    async run(command: string) {
      if (command.includes("app-control.read")) {
        return {
          exitCode: 0,
          stdout: [
            "===CONTAINERS===",
            ...containers.map((c) => `${c.id}|${c.service}|${c.state}|${c.startedAt}|${c.image}`),
            "===MARKER===",
            "absent",
            "===LOCK===",
            "free",
            "===HELD===",
            "none",
            "===ACTIVE_COPIES===",
            "absent",
            "===POOL_COPIES===",
            "===CONTROLLERS===",
            "===END===",
            "",
          ].join("\n"),
          stderr: "",
          timedOut: false,
        };
      }
      if (command.includes("app-control.apply")) {
        applyCount += 1;
        if (command.includes("docker compose stop")) {
          containers = containers.map((c) => ({ ...c, state: "exited" }));
        }
        if (command.includes("docker compose start")) {
          containers = containers.map((c) => ({
            ...c,
            state: "running",
            startedAt: `2026-12-11T12:0${applyCount}:00Z`,
          }));
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  });

  const services: AppControlServices = {
    remote,
    github: { listWorkflowRuns: async () => [] } as never,
    otherApps: { remote, inspect: async () => noOtherApps() },
    randomHex: () => "abcdef012345",
    sleep: async () => {},
  };

  return {
    services,
    fetch,
    get applyCount() {
      return applyCount;
    },
    simulateDeploy() {
      containers = containers.map((c) => ({
        ...c,
        id: c.service === "app" ? "dddddddddddd999999999999" : c.id,
        image: c.service === "app" ? "sha256:999999999999" : c.image,
      }));
    },
  };
}

async function readReport(file: string) {
  const raw = await readFile(file, "utf8");
  return { raw, report: RunReportSchema.parse(JSON.parse(raw)) };
}

describe("Feature 079 T7906: two-run Actions operate and report.json", () => {
  const running: FakeContainer[] = [
    {
      id: "aaaaaaaaaaaa111111111111",
      service: "app",
      state: "running",
      startedAt: "2026-12-11T09:00:00Z",
      image: "sha256:111111111111",
    },
    {
      id: "bbbbbbbbbbbb222222222222",
      service: "db",
      state: "running",
      startedAt: "2026-12-11T09:00:00Z",
      image: "sha256:222222222222",
    },
  ];

  it("run 1 (--plan-only) -> needs-approval, run 2 (--approve + --confirm) -> ok, replay -> PLAN_HASH_MISMATCH, and no secret leaks", async () => {
    const secret = fakeSecret("hcloud-token");
    await setup({
      OPSCREW_ACTIONS_RUN: "1",
      GITHUB_RUN_ID: "501",
      GITHUB_RUN_ATTEMPT: "1",
      HCLOUD_TOKEN: secret,
    });
    const outDir = await tempDir();
    const fake = fakeControl(running);

    const actionsCtx = () =>
      withServices(projectContext(project(), { interactive: false }), {
        runner: gitRemote(),
        fetch: fake.fetch,
        appControl: fake.services,
      });

    // Run 1: stop --plan-only -> needs-approval with needsConfirm: true and confirmPhrase.
    const r1File = path.join(outDir, "r1-stop.json");
    expect(
      await run(actionsCtx(), "--report", r1File, "stop", "--env", "staging", "--plan-only"),
    ).toBe(0);
    const { raw: r1Raw, report: r1 } = await readReport(r1File);
    expect(r1.status).toBe("needs-approval");
    expect(r1.plans).toHaveLength(1);
    expect(r1.plans[0]?.kind).toBe("remote-exec");
    expect(r1.plans[0]?.needsConfirm).toBe(true);
    expect(r1.plans[0]?.confirmPhrase).toBe("shop-staging");
    expect(r1Raw).not.toContain(secret);
    expect(fake.applyCount).toBe(0);

    const stopHash = r1.plans[0]?.planHash as string;

    // Run 2: stop --approve <hash> --confirm shop-staging -> ok.
    const r2File = path.join(outDir, "r2-stop.json");
    expect(
      await run(
        actionsCtx(),
        "--report",
        r2File,
        "stop",
        "--env",
        "staging",
        "--approve",
        stopHash,
        "--confirm",
        "shop-staging",
      ),
    ).toBe(0);
    const { raw: r2Raw, report: r2 } = await readReport(r2File);
    expect(r2.status).toBe("ok");
    expect(r2.changes.length).toBeGreaterThan(0);
    expect(r2.nextSteps.join("\n")).toContain("opscrew start");
    expect(r2Raw).not.toContain(secret);
    expect(fake.applyCount).toBe(1);

    // Run 1 for start -> needs-approval with needsConfirm: false.
    const r3File = path.join(outDir, "r3-start-plan.json");
    expect(
      await run(actionsCtx(), "--report", r3File, "start", "--env", "staging", "--plan-only"),
    ).toBe(0);
    const { report: r3 } = await readReport(r3File);
    expect(r3.status).toBe("needs-approval");
    expect(r3.plans[0]?.needsConfirm).toBe(false);
    expect(r3.plans[0]?.confirmPhrase).toBeUndefined();
    const startHash = r3.plans[0]?.planHash as string;

    // Run 2 for start -> ok.
    const r4File = path.join(outDir, "r4-start-apply.json");
    expect(
      await run(
        actionsCtx(),
        "--report",
        r4File,
        "start",
        "--env",
        "staging",
        "--approve",
        startHash,
      ),
    ).toBe(0);
    const { report: r4 } = await readReport(r4File);
    expect(r4.status).toBe("ok");
    expect(fake.applyCount).toBe(2);

    // Run 2 twice with the SAME command and hash -> PLAN_HASH_MISMATCH (exit 1, US3-4).
    const r5File = path.join(outDir, "r5-replay.json");
    expect(
      await run(
        actionsCtx(),
        "--report",
        r5File,
        "start",
        "--env",
        "staging",
        "--approve",
        startHash,
      ),
    ).toBe(1);
    const { report: r5 } = await readReport(r5File);
    expect(r5.status).toBe("failed");
    expect(r5.failure?.code).toBe("PLAN_HASH_MISMATCH");
    expect(fake.applyCount).toBe(2);

    // Also verify stop Run 2 replayed with the same stop hash + --confirm -> PLAN_HASH_MISMATCH.
    const r5bFile = path.join(outDir, "r5b-stop-replay.json");
    expect(
      await run(
        actionsCtx(),
        "--report",
        r5bFile,
        "stop",
        "--env",
        "staging",
        "--approve",
        stopHash,
        "--confirm",
        "shop-staging",
      ),
    ).toBe(1);
    const { report: r5b } = await readReport(r5bFile);
    expect(r5b.status).toBe("failed");
    expect(r5b.failure?.code).toBe("PLAN_HASH_MISMATCH");
    expect(fake.applyCount).toBe(2);

    // Run 1 for restart, then a fake deploy between runs -> PLAN_HASH_MISMATCH.
    const r6File = path.join(outDir, "r6-restart-plan.json");
    expect(
      await run(actionsCtx(), "--report", r6File, "restart", "--env", "staging", "--plan-only"),
    ).toBe(0);
    const { report: r6 } = await readReport(r6File);
    expect(r6.status).toBe("needs-approval");
    expect(r6.plans[0]?.needsConfirm).toBe(false);
    const restartHash = r6.plans[0]?.planHash as string;

    fake.simulateDeploy();

    const r7File = path.join(outDir, "r7-drift.json");
    expect(
      await run(
        actionsCtx(),
        "--report",
        r7File,
        "restart",
        "--env",
        "staging",
        "--approve",
        restartHash,
      ),
    ).toBe(1);
    const { report: r7 } = await readReport(r7File);
    expect(r7.status).toBe("failed");
    expect(r7.failure?.code).toBe("PLAN_HASH_MISMATCH");
    expect(r7.failure?.firstLine).toContain("app changed");
    expect(fake.applyCount).toBe(2);
  });

  it("records data-service refusal and local-only (localhost & home) refusals in report.json", async () => {
    const token = fakeSecret("hcloud-token");
    await setup({ OPSCREW_ACTIONS_RUN: "1", HCLOUD_TOKEN: token });
    const outDir = await tempDir();
    const fake = fakeControl(running);

    const stagingCtx = () =>
      withServices(projectContext(project(), { interactive: false }), {
        runner: gitRemote(),
        fetch: fake.fetch,
        appControl: fake.services,
      });

    // --service db with stop -> failed with data-service refusal (PHASE_PRECONDITION -> exit 1).
    const dbFile = path.join(outDir, "db-refusal.json");
    expect(
      await run(
        stagingCtx(),
        "--report",
        dbFile,
        "stop",
        "--env",
        "staging",
        "--service",
        "db",
        "--plan-only",
      ),
    ).toBe(1);
    const { report: dbRep } = await readReport(dbFile);
    expect(dbRep.status).toBe("failed");
    expect(dbRep.failure?.firstLine).toContain("keeps the app's data");

    const standaloneCtx = (cwd: string) =>
      withServices(
        createTestContext({
          cwd,
          env: { OPSCREW_ACTIONS_RUN: "1", HCLOUD_TOKEN: token },
          isInteractive: false,
        }),
        { runner: gitRemote(), fetch: fake.fetch, appControl: fake.services },
      );

    // Localhost plan refused in Actions before running.
    const localDir = await tempDir();
    const base = testPlan();
    const zeroCost = {
      monthly: { amount: 0, currency: "EUR" as const },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static" as const,
      asOf: "2026-12-04T10:00:00.000Z",
    };
    const local = DeployPlanSchema.parse({
      ...base,
      target: {
        provider: "localhost",
        mode: "local-compose",
        arch: "amd64",
        ports: { https: 443, http: 80 },
        image: "local-build",
      },
      dns: { provider: "none", proxied: false },
      cost: zeroCost,
    });
    await writeArtifact("plan", path.join(localDir, "opscrew", "plan.yaml"), local);
    const localReport = path.join(outDir, "local.json");
    expect(await run(standaloneCtx(localDir), "--report", localReport, "stop", "--plan-only")).toBe(
      1,
    );
    const { report: localRep } = await readReport(localReport);
    expect(localRep.status).toBe("failed");

    // Home server plan refused in Actions before running.
    const homeDir = await tempDir();
    const home = DeployPlanSchema.parse({
      ...base,
      environment: { runner: "server" },
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: false },
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "arm64",
        access: "public",
        home: { ipv4: true },
      },
      cost: zeroCost,
    });
    await writeArtifact("plan", path.join(homeDir, "opscrew", "plan.yaml"), home);
    const homeReport = path.join(outDir, "home.json");
    expect(await run(standaloneCtx(homeDir), "--report", homeReport, "stop", "--plan-only")).toBe(
      1,
    );
    const { report: homeRep } = await readReport(homeReport);
    expect(homeRep.status).toBe("failed");
  });
});
