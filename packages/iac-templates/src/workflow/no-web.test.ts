/**
 * T6804: start script, rollback, hold scripts, CI workflows (all 5 providers) and runbook for
 * apps without a web process (FR-6807, FR-6808, FR-6809).
 */
import { spawnSync } from "node:child_process";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { noWebCommandPlan, noWebProcessPlan, testContext } from "../__fixtures__/plans";
import { renderDeployment } from "../render";
import { renderRunbook } from "../runbook";
import { renderWorkflow, renderWorkflowFiles } from "./index";
import { snapshotScript } from "./snapshot-script";
import {
  appHoldCommands,
  holdApp,
  holdRequests,
  pauseRequests,
  resumeApp,
  resumeRequests,
  rollbackCommands,
  switchCommands,
} from "./switch";

const CI_PROVIDERS = [
  {
    provider: "github-actions",
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    registry: "ghcr",
  },
  {
    provider: "gitlab-ci",
    workflowPath: ".gitlab-ci.yml",
    registry: "gitlab-registry",
  },
  {
    provider: "forgejo-actions",
    workflowPath: ".forgejo/workflows/opscrew-deploy.yml",
    registry: "forgejo-registry",
  },
  {
    provider: "bitbucket-pipelines",
    workflowPath: "bitbucket-pipelines.yml",
    registry: "ghcr",
    registryHost: "ghcr.io/acme",
  },
  {
    provider: "azure-pipelines",
    workflowPath: "azure-pipelines.yml",
    registry: "ghcr",
    registryHost: "ghcr.io/acme",
  },
] as const;

describe("apps without a web process: start, rollback, hold scripts (FR-6807, FR-6808)", () => {
  it("renders start, rollback and hold scripts for a process-checked app", () => {
    const plan = noWebProcessPlan();
    const start = switchCommands(plan, []).join("\n");
    const rollback = rollbackCommands(plan).join("\n");

    expect(start).not.toContain("install_edge");
    expect(start).not.toContain("app-proxy");
    expect(start).toContain("docker compose up -d --no-deps --remove-orphans app");
    expect(start).toContain("The app container did not keep running for 30 seconds");
    // FR-6808: earlier site removal when a web deploy preceded this plan
    expect(start).toContain("caddy conf vhconf vhost map additions");
    expect(start).toMatchSnapshot("start-process");
    expect(rollback).toMatchSnapshot("rollback-process");

    expect(holdRequests(plan, ["echo bye"])).toEqual([]);
    expect(pauseRequests(plan)).toBe("");
    expect(resumeRequests(plan)).toBe("");
    expect(holdApp(plan)).toEqual(["docker compose stop app"]);
    expect(resumeApp(plan)).toEqual(["docker compose start app"]);
  });

  it("renders start and rollback scripts for a command-checked app", () => {
    const plan = noWebCommandPlan("python -m bot.health");
    const start = switchCommands(plan, []).join("\n");
    const rollback = rollbackCommands(plan).join("\n");

    expect(start).not.toContain("install_edge");
    expect(start).not.toContain("app-proxy");
    expect(start).toContain("{{.State.Health.Status}}");
    expect(start).toContain("python -m bot.health");
    expect(start).toContain("did not pass its health check");
    expect(start).toContain("_deadline=$(( $(date +%s) + 150 ))");
    expect(start).toContain("within 150 seconds");
    expect(rollback).toContain("_deadline=$(( $(date +%s) + 150 ))");
    expect(start).toMatchSnapshot("start-command");
    expect(rollback).toMatchSnapshot("rollback-command");
  });

  it("sizes the deploy and rollback health wait to startPeriodSeconds + interval * retries (#300)", () => {
    for (const [startPeriodSeconds, expectedWait] of [
      [undefined, 150],
      [0, 90],
      [300, 390],
      [900, 990],
    ] as const) {
      const plan = noWebCommandPlan("python -m bot.health", { startPeriodSeconds });
      const start = switchCommands(plan, []).join("\n");
      const rollback = rollbackCommands(plan).join("\n");
      expect(start).toContain(`_deadline=$(( $(date +%s) + ${expectedWait} ))`);
      expect(start).toContain(`within ${expectedWait} seconds`);
      expect(rollback).toContain(`_deadline=$(( $(date +%s) + ${expectedWait} ))`);
    }
  });
});

describe("apps without a web process: CI workflows (FR-6809)", () => {
  for (const cfg of CI_PROVIDERS) {
    const { provider, workflowPath } = cfg;
    it(`checks native LinuxGSM without building a game image on ${provider}`, () => {
      const base = noWebProcessPlan();
      const plan = DeployPlanSchema.parse({
        ...base,
        gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
        cicd: { ...base.cicd, ...cfg },
      });
      const file = renderWorkflow(plan, {
        ...testContext(),
        pinnedTarget: {
          host: "198.51.100.10",
          knownHosts:
            "198.51.100.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKeyForBitbucket062",
        },
      });
      expect(file.path).toBe(workflowPath);
      expect(file.content).toContain("opscrew-gamesrv-bot.service");
      expect(file.content).toContain("TasksCurrent");
      expect(file.content).not.toMatch(
        /docker (?:build|login|compose|pull|push)|APP_IMAGE|OPSCREW_REGISTRY_TOKEN/,
      );
      expect(file.content).toContain("StrictHostKeyChecking=yes");
    });
    for (const [label, base] of [
      ["process", noWebProcessPlan()],
      ["command", noWebCommandPlan("python -m bot.health")],
    ] as const) {
      it(`renders ${provider} (${label}) with no HTTP health step and no edge check`, () => {
        const plan = DeployPlanSchema.parse({
          ...base,
          cicd: { ...base.cicd, ...cfg },
        });
        const file = renderWorkflow(plan, testContext());
        expect(file.path).toBe(workflowPath);
        expect(file.content).not.toContain("Validate the edge");
        expect(file.content).not.toContain("id: health");
        expect(file.content).not.toContain("curl -fsS");
        expect(file.content).not.toContain("wget -qO");
        if (
          provider === "gitlab-ci" ||
          provider === "bitbucket-pipelines" ||
          provider === "azure-pipelines"
        ) {
          expect(file.content).toContain(
            "The app has no web process: the start step checked it on the server.",
          );
        }
        expect(file.content).toMatchSnapshot(`${provider}-${label}`);
      });
    }
  }

  it("renders split workflow files and full deployment without edge or site files", () => {
    const plan = noWebProcessPlan();
    const files = renderWorkflowFiles(plan, testContext());
    expect(files.length).toBeGreaterThanOrEqual(1);
    const all = renderDeployment(plan, testContext());
    expect(all.filter((f) => f.kind === "runtime").map((f) => f.path)).toEqual([
      "opscrew/runtime/compose.yaml",
    ]);
  });
});

describe("apps without a web process: runbook", () => {
  it("names no URL and describes the process or command health check", () => {
    const ctx = testContext({ serverIpv4: "203.0.113.10" });
    const procRunbook = renderRunbook(noWebProcessPlan(), ctx);
    expect(procRunbook.content).not.toMatch(/https?:\/\/(203\.0\.113\.10|<server>)/);
    expect(procRunbook.content).not.toContain("## The shared edge");
    expect(procRunbook.content).toContain("no web process");
    expect(procRunbook.content).toMatchSnapshot("runbook-process");

    const cmdRunbook = renderRunbook(noWebCommandPlan("python -m bot.health"), ctx);
    expect(cmdRunbook.content).not.toMatch(/https?:\/\/(203\.0\.113\.10|<server>)/);
    expect(cmdRunbook.content).toContain("python -m bot.health");
    expect(cmdRunbook.content).toMatchSnapshot("runbook-command");

    const ownRunbook = renderRunbook(noWebProcessPlan({ provider: "own" }), ctx);
    expect(ownRunbook.content).not.toContain("http://<server>");
    expect(ownRunbook.content).not.toContain("## The shared edge");
    expect(ownRunbook.content).not.toContain("only the edge (below) takes web traffic");
  });

  it("SC-6803: no generated file names a domain, site check, PORT, or kamal-proxy (except FR-6808 cleanup)", () => {
    const ctx = testContext({ serverIpv4: "203.0.113.10" });
    for (const plan of [noWebProcessPlan(), noWebCommandPlan("python -m bot.health")]) {
      const files = [
        ...renderDeployment(plan, ctx),
        ...renderWorkflowFiles(plan, ctx),
        renderRunbook(plan, ctx),
      ];
      for (const file of files) {
        const text = file.content
          .split("\n")
          // Allow only the FR-6808 cleanup lines that drop an earlier web deploy's route and site.
          .filter((line) => !line.includes("kamal-proxy remove ") && !line.includes("/sites/"))
          .join("\n");
        expect(text, `${file.path}: PORT`).not.toMatch(/\bPORT=/);
        expect(text, `${file.path}: kamal-proxy`).not.toContain("kamal-proxy");
        expect(text, `${file.path}: app-proxy`).not.toContain("app-proxy");
        expect(text, `${file.path}: move domain notice`).not.toContain("its domain still leads");
        expect(text, `${file.path}: Check the site`).not.toContain("Check the site");
        expect(text, `${file.path}: edge traffic`).not.toContain(
          "only the edge (below) takes web traffic",
        );
      }
    }
  });

  it("writes OPSCREW_DEPLOY_UID/GID when gameServer agent is on, breaks ${{ in command checks, and keeps rollback from overwriting .failed-deploy", () => {
    const plan = DeployPlanSchema.parse({
      ...noWebCommandPlan("test -n '${{ secrets.GITHUB_TOKEN }}'"),
      gameServer: {
        agent: {
          enabled: true,
          worldDir: "world",
          allowedActions: ["restart"],
        },
      },
    });
    const start = switchCommands(plan, []).join("\n");
    expect(start).toContain("OPSCREW_DEPLOY_UID=");
    expect(start).not.toContain("${{");
    expect(start).not.toContain('""$EDGE_DIR"');
    const rollback = rollbackCommands(plan).join("\n");
    expect(rollback).not.toContain('keep_failed app "$id" health');
    expect(rollback).not.toContain('keep_failed app "$id" process');
  });
});

describe("apps without a web process: every script on the server is one a shell can read", () => {
  // An app that is one process beside its SQLite database, such as a chat bot, has nothing to
  // record or hold before a restore. A block without a command is a syntax error, so no snapshot
  // could be taken or put back.
  it.each([
    ["alone", { workers: [], cron: [] }],
    [
      "with a worker",
      {
        workers: [
          {
            name: "jobs",
            command: "node worker.js",
            source: "procfile",
            enabled: true,
            count: 1,
            memoryMb: 256,
          },
        ],
        cron: [],
      },
    ],
  ])("for an app %s", (_name, processes) => {
    const plan = DeployPlanSchema.parse({
      ...noWebProcessPlan(),
      processes,
      storage: { sqlite: { dir: "data" } },
    });
    const scripts = {
      snapshot: snapshotScript(plan),
      start: switchCommands(plan, []),
      rollback: rollbackCommands(plan),
      hold: appHoldCommands(plan),
    };
    expect(scripts.snapshot).toContain("snapshot_cmd_restore() {");
    for (const [name, lines] of Object.entries(scripts)) {
      const parsed = spawnSync("sh", ["-n"], { input: `${lines.join("\n")}\n`, encoding: "utf8" });
      expect(parsed, name).toMatchObject({ status: 0, stderr: "" });
    }
  });
});
