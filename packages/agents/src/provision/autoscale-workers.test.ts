// Feature 100 (T10006, T10007): the controller's worker recipe from plan to approval, and how
// design, status and drift show it.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  AUTOSCALE_ACTIVE_WORKERS_REL,
  AUTOSCALE_CREDENTIAL_DISCLOSURE,
  AUTOSCALE_V1_NO_SAVINGS_NOTICE,
  autoscaleRecipeText,
  COPY_CONTROL_IDLE_WORKERS_REL,
  copyControlKeyLine,
  copyControlPublicKeySha256,
  type HostPlan,
  parseAutoscaleFacts,
  planAutoscale,
  poolRecipeText,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { tempDir } from "@opscrew/core/testing";
import {
  ACTIVE_COPIES_NOTICE_PREFIX,
  ACTIVE_WORKERS_DIR,
  ACTIVE_WORKERS_NOTICE_PREFIX,
  IDLE_WORKERS_DIR,
  KEPT_START_SCRIPT,
} from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { autoscaleDesignLines, checkPoolSize } from "../design/scaling";
import { containerDifferences } from "../drift/host";
import { evaluateAutoscaleDecision } from "../scaling";
import { appMemoryLimits } from "../shared/memory";
import { readPoolRecord } from "../shared/pool-record";
import {
  CONTROLLERS_MARK,
  parseControllersOutput,
  readApprovedControllerHashes,
} from "../status/controllers";
import { controllerStatusLines } from "../status/controllers-report";
import { createProject, createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import { POOL_RECORD } from "../testing/created-servers";
import { withCreatedCopies } from "../testing/on-demand";
import {
  applyAutoscaleController,
  autoscaleApprovalDetails,
  autoscalePricingOf,
  buildCopyKeyMisplacedProbeCommand,
  buildCopyKeysProbeCommand,
  committedHasAutoscale,
  controlledCopies,
  desiredAutoscaleOf,
  desiredPoolOf,
  requireDeployWorkflowSupportsAutoscale,
  workerMonthlyCostsOf,
} from "./autoscale";

/** The install refuses servers on demand until T10008. */
const accepted = vi.hoisted(() => ({ onDemand: false }));
vi.mock("@opscrew/controllers", async (original) => {
  const real = await original<typeof import("@opscrew/controllers")>();
  return {
    ...real,
    controllerInstallIssues: (...args: Parameters<typeof real.controllerInstallIssues>) =>
      accepted.onDemand ? [] : real.controllerInstallIssues(...args),
  };
});

const PUB_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestCopyControlKey opscrew-copy-control:shop";
const PUB_KEY_SHA = copyControlPublicKeySha256(PUB_KEY);
const NOOP_REMOTE: RemoteExec = {
  host: "10.200.4.1",
  run: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
};
const CLEAN = {
  otherApps: [],
  sharedWithPreviews: false,
  otherAppRunner: false,
  copyKeyMisplaced: false,
  hasAlertPath: true,
};
const BOTH_NOTICES = `${KEPT_START_SCRIPT} ${ACTIVE_COPIES_NOTICE_PREFIX} ${ACTIVE_WORKERS_NOTICE_PREFIX}\n`;
const COMMAND = 'node queue.js --size "$QUEUE"';

function workersPlan(
  o: { web?: boolean; minCopies?: number; scaleIn?: boolean; priced?: boolean } = {},
): DeployPlan {
  const base = testPlan();
  const extra = (name: string) => ({
    name,
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "fsn1",
      serverType: "cx22",
      backups: false,
    },
  });
  const names = [...(o.web ? ["web-2"] : []), "w-2"];
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, ...(o.web ? { servers: ["web-2"] } : {}) },
    processes: {
      ...base.processes,
      workers: [
        {
          source: "user",
          name: "mailer",
          command: "node worker.js",
          count: 2,
          memoryMb: 300,
          stopGraceSeconds: 45,
          servers: ["w-2"],
        },
        { source: "user", name: "reports", command: "node reports.js", memoryMb: 700 },
      ],
    },
    servers: names.map(extra),
    network: {
      range: "10.200.4.0/24",
      members: ["app", ...names].map((name, i) => ({
        name,
        address: `10.200.4.${i + 1}`,
        port: 51820,
        publicKey: `${String.fromCharCode(65 + i).repeat(42)}A=`,
      })),
    },
    cost: {
      monthly: { amount: o.priced === false ? 5 : 12, currency: "EUR" },
      source: "static",
      pricesIncludeVat: false,
      asOf: "2026-10-12T00:00:00Z",
      breakdown: [
        { item: "Server cx22 (fsn1)", monthly: { amount: 5, currency: "EUR" } },
        ...(o.priced === false
          ? []
          : [{ item: "Server w-2 (cx22 in fsn1)", monthly: { amount: 7, currency: "EUR" } }]),
      ],
    },
    scaling: {
      ...(o.web
        ? {
            loadBalancer: { kind: "edge" },
            autoscale: {
              app: base.app.name,
              environment: "prod",
              statelessCopies: ["web-2"],
              minCopies: 1,
              maxCopies: 2,
              triggers: [{ metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 25 }],
              monthlyBudgetCap: { amount: 25, currency: "EUR" },
            },
          }
        : {}),
      workerAutoscale: {
        monthlyBudgetCap: { amount: 25, currency: "EUR" },
        workers: [
          {
            worker: "mailer",
            copies: ["w-2"],
            minCopies: o.minCopies ?? 1,
            maxCopies: 2,
            backlog: { command: COMMAND, unit: "jobs", scaleOutAbove: 100, scaleInBelow: 10 },
            monthlyShare: { amount: 10, currency: "EUR" },
            allowScaleInRemoval: o.scaleIn ?? false,
          },
        ],
      },
    },
  });
}

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text, "utf8");
}

describe("the worker recipe", () => {
  it("names the same folders as the copy command, the deploy scripts and the controller", () => {
    expect(AUTOSCALE_ACTIVE_WORKERS_REL).toBe(ACTIVE_WORKERS_DIR);
    expect(COPY_CONTROL_IDLE_WORKERS_REL).toBe(IDLE_WORKERS_DIR);
  });

  it("needs no web part for only workers, and leaves the web's own recipe as it was", () => {
    const desired = desiredAutoscaleOf(workersPlan(), { copyKeySha256: PUB_KEY_SHA });
    expect(desired).toMatchObject({
      environment: "prod",
      workers: {
        costs: { monthlyTotal: 12, workers: { mailer: 7 }, currency: "EUR" },
        servers: [{ name: "w-2", address: "10.200.4.2", sshPort: 22 }],
        // `$` is written `$$` for Compose, and the shell of the image reads it.
        runs: [
          {
            worker: "mailer",
            graceSeconds: 45,
            command: ["sh", "-c", 'node queue.js --size "$$QUEUE"'],
          },
        ],
      },
    });
    expect(desired).not.toHaveProperty("statelessCopies");

    const both = workersPlan({ web: true });
    const webOnly = { ...both, scaling: { ...both.scaling, workerAutoscale: undefined } };
    const recipe = (plan: DeployPlan) => {
      const d = desiredAutoscaleOf(plan, { copyKeySha256: PUB_KEY_SHA });
      if (d === undefined) throw new Error("no recipe");
      return JSON.parse(autoscaleRecipeText("shop", d));
    };
    const { workers, ...web } = recipe(both);
    expect(workers).toBeDefined();
    expect(web).toEqual(recipe(webOnly as DeployPlan));
  });

  it("takes each worker's cost from the plan's own server lines, and none for an unknown price", () => {
    expect(workerMonthlyCostsOf(workersPlan())).toEqual({ mailer: 7 });
    expect(workerMonthlyCostsOf(workersPlan({ priced: false }))).toEqual({});
  });

  it("says in the approval what may happen, what it costs and who can change the command", () => {
    const text = autoscaleApprovalDetails(workersPlan({ minCopies: 0, scaleIn: true })).join("\n");
    expect(text).toContain(AUTOSCALE_CREDENTIAL_DISCLOSURE);
    expect(text).toContain('Worker "mailer"');
    expect(text).toContain(
      "minCopies=0, maxCopies=2, each copy 2 containers (count: 2), so 0 to 4 in all, copies on [app, w-2]",
    );
    expect(text).toContain(COMMAND);
    expect(text).toContain("Whoever can change the app's image can change what the command does");
    expect(text).toContain("its jobs then wait until the next reading");
    expect(text).toContain("saves no money");
    expect(text).toContain("Destructive scale-in enabled");
    expect(text).not.toContain(AUTOSCALE_V1_NO_SAVINGS_NOTICE);
    const single = workersPlan();
    const [mailer, ...others] = single.processes.workers;
    if (mailer === undefined) throw new Error("no worker");
    single.processes.workers = [{ ...mailer, count: 1 }, ...others];
    expect(autoscaleApprovalDetails(single).join("\n")).toContain("maxCopies=2, copies on [");
    const kept = autoscaleApprovalDetails(workersPlan()).join("\n");
    expect(kept).not.toContain("Destructive");
    expect(kept).not.toContain("wait until the next reading");
  });
});

describe("installing it", () => {
  afterEach(() => {
    accepted.onDemand = false;
  });

  const install = async (
    plan: DeployPlan,
    workflow = `${ACTIVE_WORKERS_NOTICE_PREFIX}\n`,
    o: { installed?: boolean; decline?: string } = {},
  ) => {
    const project = await createProject();
    write(project.root, plan.cicd.workflowPath, workflow);
    const requests: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      root: project.root,
      approvalHandler: new ScriptedApprovalHandler((req) => {
        requests.push(req);
        if (o.decline !== undefined && req.title.includes(o.decline)) return { approved: false };
        return {
          approved: true,
          ...(req.confirmPhrase !== undefined ? { confirmation: req.confirmPhrase } : {}),
        };
      }),
    });
    const plans: HostPlan[] = [];
    const inspected: string[] = [];
    const outcome = applyAutoscaleController(deps, {
      plan,
      services: {},
      phase: "provision",
      command: "opscrew provision",
      host: {
        appRemote: async () => NOOP_REMOTE,
        copyRemote: async () => NOOP_REMOTE,
        inspectApp: async () => ({
          ...CLEAN,
          ...(o.installed === true
            ? {
                autoscaleFacts: parseAutoscaleFacts(
                  `version 5\napp shop\napp shop recipe 644 root ${"9".repeat(64)}`,
                ),
              }
            : {}),
        }),
        inspectCopy: async (_remote, _app, server) => {
          inspected.push(server);
          return { ...CLEAN };
        },
        ensureCopyKey: async () => ({ publicKey: PUB_KEY, sha256: PUB_KEY_SHA }),
        apply: async (_remote, p) => {
          plans.push(p);
          const notes = p.steps[0]?.id === "autoscale" ? ["Worker x wasn't started."] : [];
          const dropped = p.steps[0]?.id === "copy-control" ? { droppedWorkers: ["mailer"] } : {};
          return { applied: p.steps.map((s) => s.id), skipped: [], notes, ...dropped };
        },
      },
    });
    const error = await outcome.then(
      () => undefined,
      (e: unknown) => e,
    );
    if (error !== undefined && o.decline === undefined) throw error;
    return { plans, requests, inspected, deps, said: deps.reporter.text() };
  };

  it("has a pool on record with its recipe's hash once it is approved (T10021)", async () => {
    const plan = withCreatedCopies(
      { ...testPlan(), cost: workersPlan().cost },
      { worker: false, installed: true },
    );
    accepted.onDemand = true;
    const { deps } = await install(plan, BOTH_NOTICES);
    expect(await readPoolRecord(deps.paths)).toEqual({
      ...POOL_RECORD,
      servers: POOL_RECORD.servers.slice(0, 1),
    });
    const pool = desiredPoolOf(plan);
    if (pool === undefined) throw new Error("no pool");
    expect((await readApprovedControllerHashes(deps.paths)).pool).toBe(
      sha256Hex(poolRecipeText(plan.app.name, "prod", pool)),
    );

    const declined = await install(plan, BOTH_NOTICES, { decline: "autoscaling controller" });
    expect(await readPoolRecord(declined.deps.paths)).toBeUndefined();
    accepted.onDemand = false;
    const kept = await install(workersPlan());
    expect(await readPoolRecord(kept.deps.paths)).toBeUndefined();
  });

  it("inspects the worker's servers, limits the key there to the worker, and asks for one approval", async () => {
    const { plans, requests, inspected } = await install(workersPlan());
    expect(inspected).toEqual(["w-2"]);
    expect(plans.map((p) => p.steps.map((s) => s.id))).toEqual([["copy-control"], ["autoscale"]]);
    expect(plans[0]?.steps[0]?.params).toMatchObject({ workers: "mailer" });
    expect(requests[1]?.confirmPhrase).toBe("shop-prod");
    expect(requests[1]?.allowDestroy).toBeUndefined();
    expect((await install(workersPlan({ scaleIn: true }))).requests[1]?.allowDestroy).toBe(true);
  });

  it("hands every step where the plan has its workers, and passes on what was left", async () => {
    const { plans, said } = await install(workersPlan({ web: true }), BOTH_NOTICES);
    expect(plans.map((p) => p.steps[0]?.params)).toMatchObject([
      { planWorkers: "" },
      { workers: "mailer", planWorkers: "mailer" },
      { planServers: "web-2 w-2", planWorkers: "mailer:w-2 reports:" },
    ]);
    expect(said).toContain("Worker x wasn't started.");
    expect(said).not.toContain("scale until");

    // Without the autoscaler, with w-2 taken off the worker, and with the worker turned off.
    const plan = workersPlan();
    const [mailer, reports] = plan.processes.workers;
    if (mailer === undefined || reports === undefined) throw new Error("no worker");
    const removal = async (workers: typeof plan.processes.workers) => {
      const next = { ...plan, scaling: undefined, processes: { ...plan.processes, workers } };
      const res = await install(next as DeployPlan, "", { installed: true });
      return res.plans.map((p) => p.steps[0]?.params);
    };
    expect(await removal([{ ...mailer, servers: undefined }, reports])).toMatchObject([
      { remove: true, planServers: "w-2", planWorkers: "mailer: reports:" },
    ]);
    expect(await removal([{ ...mailer, enabled: false }, reports])).toMatchObject([
      { remove: true, planWorkers: "reports:" },
    ]);
  });

  it("says which worker doesn't scale when the keys changed and the controller's plan is declined", async () => {
    const { plans, said } = await install(workersPlan(), undefined, {
      decline: "bounded autoscaling controller",
    });
    expect(plans.map((p) => p.steps[0]?.id)).toEqual(["copy-control"]);
    expect(said).toContain(
      "so mailer doesn't scale until `opscrew provision` finishes: run it again.",
    );
  });

  it("keeps the web copy's key line as it was beside a worker's", () => {
    expect(controlledCopies(workersPlan({ web: true }))).toEqual([
      { name: "web-2" },
      { name: "w-2", workers: ["mailer"] },
    ]);
  });

  it("refuses a server with no known price", async () => {
    await expect(install(workersPlan({ priced: false }))).rejects.toThrow(/mailer/);
  });

  it("refuses a workflow that would start a stopped worker, and reads its moved scripts", async () => {
    await expect(install(workersPlan(), "name: Deploy\n")).rejects.toThrow(
      /copies and workers the controller stops/,
    );
    const { root } = await createProject();
    const both = workersPlan({ web: true });
    write(
      root,
      both.cicd.workflowPath,
      `${KEPT_START_SCRIPT}\n      exec bash -e "$GITHUB_WORKSPACE/opscrew/deploy-steps/deploy-start.sh"\n`,
    );
    const script = "opscrew/deploy-steps/deploy-start.sh";
    write(root, script, `echo ${ACTIVE_COPIES_NOTICE_PREFIX}\n`);
    await expect(requireDeployWorkflowSupportsAutoscale(root, both)).rejects.toThrow();
    write(root, script, `echo ${ACTIVE_COPIES_NOTICE_PREFIX} ${ACTIVE_WORKERS_NOTICE_PREFIX}\n`);
    await requireDeployWorkflowSupportsAutoscale(root, both);
  });

  describe("the controller's key on a server that runs no copies any more (T10014)", () => {
    /** Provision's step, with the key lines `keys` on each server, in the order things ran. */
    const provision = async (
      plan: DeployPlan,
      keys: Record<string, string[] | "silent">,
      o: { fail?: (id: string) => boolean; had?: boolean; made?: boolean; planOnly?: boolean } = {},
    ) => {
      const project = await createProject();
      write(project.root, plan.cicd.workflowPath, BOTH_NOTICES);
      const deps = await createTestPhaseDeps({
        root: project.root,
        approvalHandler: new ScriptedApprovalHandler((req) => ({
          approved: true,
          ...(req.confirmPhrase !== undefined ? { confirmation: req.confirmPhrase } : {}),
        })),
      });
      const trail: string[] = [];
      const shell = (server: string): RemoteExec => ({
        ...NOOP_REMOTE,
        host: server,
        run: async (command) => {
          const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
          if (command.includes("copy_key_made")) {
            trail.push("app: key made?");
            return ok(`copy_key_made:${o.made === false ? "no" : "yes"}\n`);
          }
          if (!command.includes("copy_keys:read")) return ok("");
          const on = keys[server] ?? [];
          if (on === "silent") return { exitCode: 255, stdout: "", stderr: "" };
          return ok([...on.map((app) => `copy_key:${app}`), "copy_keys:read", ""].join("\n"));
        },
      });
      const run = applyAutoscaleController(deps, {
        plan,
        services: {},
        phase: "provision",
        command: "opscrew provision",
        hadAutoscale: o.had ?? true,
        ...(o.planOnly === true ? { planOnly: true } : {}),
        host: {
          appRemote: async () => shell("app"),
          copyRemote: async (server) => shell(server),
          ...(o.had === false
            ? {}
            : {
                inspectApp: async () => ({
                  ...CLEAN,
                  autoscaleFacts: parseAutoscaleFacts(
                    `version 5\napp shop\napp shop recipe 644 root ${"9".repeat(64)}`,
                  ),
                }),
              }),
          inspectCopy: async () => ({ ...CLEAN }),
          ensureCopyKey: async () => ({ publicKey: PUB_KEY, sha256: PUB_KEY_SHA }),
          apply: async (remote, p) => {
            const [step] = p.steps;
            const id = `${remote.host}: ${step?.params.remove === true ? "remove " : ""}${step?.id}`;
            if (o.fail?.(id) === true) throw new Error("the connection was lost");
            trail.push(step?.params.removeScript === false ? `${id}, command stays` : id);
            return { applied: p.steps.map((s) => s.id), skipped: [] };
          },
        },
      });
      const error = await run.then(
        () => undefined,
        (e: unknown) => e,
      );
      return { trail, error, said: deps.reporter.text() };
    };
    const both = workersPlan({ web: true });
    const { scaling } = workersPlan();
    /** The web process scales no more; its server stays in the plan. */
    const webLeft = { ...both, scaling } as DeployPlan;
    const off = { ...both, scaling: undefined } as DeployPlan;

    it("goes once the new recipe is in place, and stays where copies still scale", async () => {
      const keys = { "web-2": ["shop"], "w-2": ["shop"] };
      expect((await provision(webLeft, keys)).trail).toEqual([
        "w-2: copy-control",
        "app: autoscale",
        "web-2: remove copy-control",
      ]);
      expect((await provision(both, keys)).trail.join()).not.toContain("remove");
      // Without any controller, every server loses it, and another app's key keeps its command.
      expect((await provision(off, { ...keys, "w-2": ["blog", "shop"] })).trail).toEqual([
        "app: remove autoscale",
        "web-2: remove copy-control",
        "w-2: remove copy-control, command stays",
      ]);
      expect((await provision(webLeft, { "web-2": ["blog"] })).trail).toHaveLength(2);
    });

    it("stays while the new recipe isn't there, so no controller wants a copy it can't command", async () => {
      const keys = { "web-2": ["shop"] };
      for (const plan of [webLeft, off]) {
        const { trail, error } = await provision(plan, keys, {
          fail: (id) => id.startsWith("app:"),
        });
        expect(error).toBeDefined();
        expect(trail.join()).not.toContain("remove copy-control");
      }
      expect((await provision(webLeft, keys, { planOnly: true })).trail).toEqual([]);
    });

    it("says a removal that failed, goes on, and tries again at the next run", async () => {
      const keys = { "web-2": ["shop"], "w-2": ["shop"] };
      const failed = await provision(off, keys, { fail: (id) => id.startsWith("web-2:") });
      expect(failed.error).toBeUndefined();
      expect(failed.trail).toEqual(["app: remove autoscale", "w-2: remove copy-control"]);
      expect(failed.said).toContain('Server "web-2" may still accept the autoscaling controller');
      expect(failed.said).toContain("`opscrew provision` tries again at its next run.");
      const silent = await provision(off, { ...keys, "web-2": "silent" });
      expect(silent.trail).toEqual(failed.trail);
      expect(silent.said).toContain("could not be read (exit 255)");
    });

    it("looks only where a controller's key was ever made, once the plan names no controller", async () => {
      const keys = { "web-2": ["shop"] };
      const none = await provision(off, keys, { had: false, made: false });
      expect(none.trail).toEqual(["app: key made?"]);
      expect(none.said).toBe("");
      const single = { ...off, servers: undefined } as DeployPlan;
      expect((await provision(single, {}, { had: false })).trail).toEqual([]);
    });
  });

  it("knows a committed plan with only workers, so taking them out removes the controller", async () => {
    const { root } = await createProject();
    write(root, "opscrew/plan.yaml", "scaling:\n  workerAutoscale:\n    workers: []\n");
    expect(await committedHasAutoscale(root, join(root, "opscrew/plan.yaml"))).toBe(true);
    write(root, "opscrew/plan.yaml", "scaling:\n  canary: {}\n");
    expect(await committedHasAutoscale(root, join(root, "opscrew/plan.yaml"))).toBe(false);
  });

  it("takes OpsCrew's own key lines for what they are, and still finds an open one", async () => {
    const home = await tempDir("opscrew-probe-");
    const posix = (p: string) =>
      p.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
    write(home, "bin/getent", `#!/bin/sh\necho 'deploy:x:1000:1000::${posix(home)}:/bin/sh'\n`);
    chmodSync(join(home, "bin/getent"), 0o755);
    const probe = (lines: string[], command = buildCopyKeyMisplacedProbeCommand()) => {
      write(home, ".ssh/authorized_keys", `${lines.join("\n")}\n`);
      return spawnSync("sh", ["-c", command], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${posix(join(home, "bin"))}:${process.env.PATH}` },
      }).stdout.trim();
    };
    const own = [
      copyControlKeyLine(PUB_KEY, "shop"),
      copyControlKeyLine(PUB_KEY, "shop", ["mailer"]),
    ];
    expect(probe(own)).toBe("copy_key_misplaced:no");
    expect(probe([...own, PUB_KEY])).toBe("copy_key_misplaced:yes");

    // Whose key lines are there, for the ones that are no longer needed.
    const others = [`${PUB_KEY} someone@laptop`, "# opscrew-copy-control:shop too"];
    const keys = (lines: string[]) => probe(lines, buildCopyKeysProbeCommand()).split("\n");
    expect(keys([...others, copyControlKeyLine(PUB_KEY, "blog"), own[1] ?? ""])).toEqual([
      "copy_key:blog",
      "copy_key:shop",
      "copy_keys:read",
    ]);
    expect(keys(others)).toEqual(["copy_keys:read"]);
  }, 120_000);
});

describe("design", () => {
  it("counts one more container on app, the largest scaled worker's", () => {
    const plan = workersPlan();
    const without = { ...plan, scaling: undefined };
    const added = appMemoryLimits(plan).filter(
      (limit) => !appMemoryLimits(without).some((l) => l.name === limit.name),
    );
    // `reports` is larger but doesn't scale.
    expect(added).toEqual([{ name: "the backlog reading", memoryMb: 300 }]);
  });

  it("says what scaling workers does, costs and who can go beyond it", () => {
    const text = autoscaleDesignLines(workersPlan({ minCopies: 0 })).join("\n");
    expect(text).toContain("Worker mailer runs 0 to 2 copies by its backlog in jobs");
    expect(text).toContain("its jobs wait until the next reading");
    expect(text).toContain("saves no money");
    expect(text).toContain("whoever can change the image can change what it does");
    expect(text).toContain(AUTOSCALE_CREDENTIAL_DISCLOSURE);
    expect(autoscaleDesignLines(testPlan())).toEqual([]);
  });

  it("checks the database's connections with every worker at its most copies (FR-10022)", () => {
    const plan = workersPlan({ minCopies: 0 });
    const pooled = (poolSize?: number, workers = plan.processes.workers) =>
      ({
        ...plan,
        processes: { ...plan.processes, workers },
        services: [
          {
            name: "db",
            kind: "postgres",
            enabled: true,
            version: "17",
            options: { pooler: "pgbouncer", logins: "separate", ...(poolSize && { poolSize }) },
          },
        ],
      }) as unknown as DeployPlan;
    const at = { planFile: "opscrew/plan.yaml", flags: "" };
    // 97 free, 2 copies of 2 mailer containers and 1 of reports.
    const free = 97 - 5 - (plan.app.releaseCommand === undefined ? 0 : 1);
    expect(() => checkPoolSize(pooled(free), at)).not.toThrow();
    expect(() => checkPoolSize(pooled(free + 1), at)).toThrow(/4 for worker mailer/);
    // Without poolSize, the default pool of 20 is held against them (decision 10).
    expect(() => checkPoolSize(pooled(), at)).not.toThrow();
    const many = plan.processes.workers.map((w) => ({ ...w, count: w.name === "mailer" ? 40 : 1 }));
    expect(() => checkPoolSize(pooled(undefined, many), at)).toThrow(
      /20 for PgBouncer \(the default poolSize\).*80 for worker mailer/,
    );
    const unscaled = { ...pooled(undefined, many), scaling: undefined };
    expect(() => checkPoolSize(unscaled, at)).not.toThrow();
    // Design says what it counts, and that it checks no other database.
    expect(autoscaleDesignLines(pooled()).join("\n")).toMatch(
      /one direct connection to PostgreSQL db for each worker container.*checks no other database/,
    );
    expect(autoscaleDesignLines({ ...plan, services: [] }).join("\n")).toMatch(
      /only of a PostgreSQL behind PgBouncer, and this plan has none/,
    );
  });
});

describe("status and drift", () => {
  const nowMs = Date.parse("2026-12-23T10:02:00Z");
  const state = {
    armed: true,
    workers: [
      {
        worker: "mailer",
        activeCopies: ["app"],
        draining: "w-2",
        drainingSinceMs: nowMs - 60_000,
        scaledAtMs: nowMs - 60_000,
        backlog: 3,
        readAtMs: nowMs - 60_000,
        side: "low",
        sideSinceMs: nowMs - 60_000,
      },
      { worker: "reports", activeCopies: [] },
    ],
  };
  const output = (section: Record<string, string>) =>
    [
      `${CONTROLLERS_MARK}present`,
      ...Object.entries(section).flatMap(([name, text]) => [`${CONTROLLERS_MARK}${name}`, text]),
    ].join("\n");

  it("shows each worker's copies, the one that is stopping, its reading and its cooldown", () => {
    const { controllers } = parseControllersOutput(
      output({
        "autoscale-state": JSON.stringify(state),
        "autoscale-recipe": JSON.stringify({
          workers: { policy: { workers: [{ worker: "mailer", cooldownSeconds: 300 }] } },
        }),
      }),
      { nowMs },
    );
    expect(controllers[0]).not.toHaveProperty("activeCopies");
    expect(controllers[0]?.workers).toEqual([
      {
        worker: "mailer",
        activeCopies: ["app"],
        draining: "w-2",
        backlog: 3,
        readAt: "2026-12-23T10:01:00.000Z",
        lastScaleAt: "2026-12-23T10:01:00.000Z",
        cooldownLeftSeconds: 240,
      },
      { worker: "reports", activeCopies: [] },
    ]);
    const lines = controllerStatusLines({ controllers, syncedAuditCount: 0 }, "").join("\n");
    expect(lines).toContain(
      "Worker mailer: running on: app; finishing its job on w-2; backlog 3 at",
    );
    expect(lines).toContain("cooldown left: 240s");
    expect(lines).toContain("Worker reports: running on: none; no valid backlog reading");
  });

  it("shows no cooldown for a sleeping worker, whose first job doesn't wait for it", () => {
    const left = (over: object) =>
      parseControllersOutput(
        output({
          "autoscale-state": JSON.stringify({
            armed: true,
            workers: [
              {
                worker: "mailer",
                activeCopies: [],
                scaledAtMs: nowMs,
                lastChange: "stop",
                ...over,
              },
            ],
          }),
          "autoscale-recipe": JSON.stringify({
            workers: { policy: { workers: [{ worker: "mailer", cooldownSeconds: 300 }] } },
          }),
        }),
        { nowMs },
      ).controllers[0]?.workers?.[0]?.cooldownLeftSeconds;
    expect(left({})).toBeUndefined();
    expect(left({ lastChange: "start" })).toBe(300);
    expect(left({ activeCopies: ["app"] })).toBe(300);
  });

  it("says which server doesn't answer, not that no copy runs", () => {
    const line = (activeCopies: string[]) => {
      const { controllers } = parseControllersOutput(
        output({
          "autoscale-state": JSON.stringify({
            armed: true,
            workers: [{ worker: "mailer", activeCopies, silent: "w-2" }],
          }),
        }),
        { nowMs },
      );
      return controllerStatusLines({ controllers, syncedAuditCount: 0 }, "").join("\n");
    };
    expect(line([])).toContain("Worker mailer: running on: not known; w-2 doesn't answer");
    expect(line(["app"])).toContain("Worker mailer: running on: app; w-2 doesn't answer");
  });

  it("doesn't call a worker the controller stopped a difference", () => {
    const stopped = (plan: DeployPlan) =>
      containerDifferences(plan, [{ name: "shop-mailer-1", running: false }], true, "w-2");
    expect(stopped(workersPlan())).toEqual([]);
    expect(stopped({ ...workersPlan(), scaling: undefined })).toHaveLength(1);
  });
});

describe("the most copies on demand can cost (100, T10017)", () => {
  const base = { ...testPlan(), cost: workersPlan().cost };

  it("is the environment's fixed cost and every slot's hourly price for 744 hours", () => {
    const plan = withCreatedCopies(base);
    // 12 + (0.01 + 0.02) x 744 = 34.32.
    expect(autoscalePricingOf(plan)).toEqual({
      pricing: {
        billing: "per-copy",
        provider: "hetzner",
        serverType: "cx23",
        unitMonthlyCost: 7.44,
        // All but the web copy: 12 and the worker's 14.88.
        fixedMonthlyCost: 26.88,
        currency: "EUR",
        asOf: "2026-10-12",
      },
      fullPoolMonthlyCost: { amount: 34.32, currency: "EUR" },
    });
    expect(workerMonthlyCostsOf(plan)).toEqual({ mailer: 14.88 });
  });

  it("is in the approval, which doesn't call created servers the user's to keep", () => {
    const text = autoscaleApprovalDetails(withCreatedCopies(base, { web: false })).join("\n");
    expect(text).toContain("the environment costs at most 26.88 EUR/mo");
    expect(text).not.toContain("saves no money");
  });

  it("converts what always runs, rounded up, and both approvals name the rate", () => {
    const usd = (plan: DeployPlan): DeployPlan => ({
      ...plan,
      cost: { ...plan.cost, monthly: { amount: 10, currency: "USD" } },
    });
    // 10 USD is 9.0909 EUR: 9.10 + 22.32 = 31.42.
    expect(autoscalePricingOf(usd(withCreatedCopies(base))).fullPoolMonthlyCost).toEqual({
      amount: 31.42,
      currency: "EUR",
    });
    const rate = /what always runs is .*10\.00.* converted at 1 EUR = 1\.10 USD/;
    for (const only of [{ web: false }, { worker: false }]) {
      const plan = withCreatedCopies(base, only);
      expect(autoscaleApprovalDetails(usd(plan)).join("\n")).toMatch(rate);
      expect(autoscaleApprovalDetails(plan).join("\n")).not.toContain("converted");
    }
  });

  it("starts every copy when the cap is exactly the most that design quotes", () => {
    const plan = withCreatedCopies(base, { worker: false });
    const { fullPoolMonthlyCost } = autoscalePricingOf(plan);
    const desired = desiredAutoscaleOf(plan, { copyKeySha256: PUB_KEY_SHA });
    if (desired === undefined) throw new Error("no recipe");
    // As the program on the server reads it.
    const { policy, pricing } = JSON.parse(autoscaleRecipeText(plan.app.name, desired));
    const lease = { holder: "run-1", expiresAtMs: 1_060_000 };
    const decided = (amount: number) =>
      evaluateAutoscaleDecision(
        { ...policy, monthlyBudgetCap: { amount, currency: "EUR" } },
        { activeStatelessCopies: [], lease },
        { cpu_percent: { value: 95, sustainedSeconds: 600 } },
        pricing,
        1_000_000,
        lease,
      );
    // 12 + 0.01 x 744 = 19.44.
    expect(fullPoolMonthlyCost.amount).toBe(19.44);
    expect(decided(19.44).action).toBe("scale-out");
    expect(decided(19.43).action).toBe("refused-budget");
  });

  it("stops without the pool's prices", () => {
    const plan = withCreatedCopies(base);
    const { pool: _none, ...scaling } = plan.scaling ?? {};
    expect(() => autoscalePricingOf({ ...plan, scaling })).toThrow(/no prices for the servers/);
    expect(workerMonthlyCostsOf({ ...plan, scaling })).toEqual({});
  });
});

describe("the servers on demand in what the install writes (100, T10019)", () => {
  const plan = withCreatedCopies({ ...testPlan(), cost: workersPlan().cost }, { installed: true });
  const price = (amount: number) => ({ amount, currency: "EUR" });

  it("are the plan's own, at its prices, with how the provider bills", () => {
    expect(desiredPoolOf(plan)).toEqual({
      provider: "hetzner",
      location: "nbg1",
      startedHours: true,
      apiPrices: true,
      slots: [
        { name: "web-9", serverType: "cx23", hourlyPrice: price(0.01) },
        { name: "job-9", serverType: "cx33", hourlyPrice: price(0.02) },
      ],
    });
    expect(desiredPoolOf(plan, false)?.apiPrices).toBe(false);
    expect(desiredPoolOf(workersPlan())).toBeUndefined();
  });

  it("have the addresses kept for them, before any of them exists", () => {
    const desired = desiredAutoscaleOf(plan, { copyKeySha256: PUB_KEY_SHA });
    expect(desired).toMatchObject({
      poolMode: "on-demand",
      pool: desiredPoolOf(plan),
      copies: [{ name: "web-9", address: "10.200.4.90", sshPort: 22 }],
      workers: { servers: [{ name: "job-9", address: "10.200.4.91", sshPort: 22 }] },
    });
    const kept = desiredAutoscaleOf(workersPlan({ web: true }), { copyKeySha256: PUB_KEY_SHA });
    expect(kept).not.toHaveProperty("pool");
    expect(kept).not.toHaveProperty("poolMode");
  });

  it("have a recipe of their own in the plan the user approves", () => {
    const web = withCreatedCopies(
      { ...testPlan(), cost: workersPlan().cost },
      { worker: false, installed: true },
    );
    const desired = desiredAutoscaleOf(web, { copyKeySha256: PUB_KEY_SHA });
    const pool = desiredPoolOf(web);
    if (desired === undefined || pool === undefined) throw new Error("no pool");
    const { steps } = planAutoscale({ app: web.app.name, desired });
    expect(steps.find((step) => step.id === "pool")?.params?.recipeSha256).toBe(
      sha256Hex(poolRecipeText(web.app.name, "prod", pool)),
    );
  });
});
