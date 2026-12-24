import type { HostFacts, HostPlan, LinuxGsmFacts } from "@opscrew/connector-ssh-host";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ownPlan, SERVER_IPV4, testPlan } from "../testing";
import { ownProject, provisionOwn } from "./__fixtures__/own-project";
import { gameMigrationDriftNote } from "./game-migrate";
import { hostDifferences } from "./host";
import { linuxGsmDifferences, linuxGsmDrift } from "./linuxgsm";
import { renderDriftReport } from "./render";
import { runDrift } from "./run";
import type { DriftReport } from "./types";

function migratingPlan(step: "started" | "cut-over" = "started"): DeployPlan {
  const base = testPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    processes: { workers: [], cron: [] },
    services: [],
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "armarserver" },
      agent: {
        enabled: true,
        console: "linuxgsm",
        allowedActions: ["status", "restart"],
      },
      migration: {
        id: "m-20261218-1a2b3c",
        startedAt: "2026-12-18T14:30:00Z",
        step,
        from: {
          runtime: "docker",
          agent: {
            enabled: true,
            console: "linuxgsm",
            appDataPath: "/data",
            allowedActions: ["status", "restart"],
          },
        },
        ...(step === "cut-over"
          ? { archive: { sha256: "c".repeat(64), bytes: 1024 * 1024, files: 12 } }
          : {}),
      },
    },
  });
}

describe("game-migrate drift (T9213, FR-9270)", () => {
  it("returns no note without an active migration and a clear note with one", () => {
    const plain = testPlan({ deployed: true });
    expect(gameMigrationDriftNote(plain, "")).toBeUndefined();

    const secret = fakeSecret("generic-password");
    const note = gameMigrationDriftNote(migratingPlan("cut-over"), " --env prod");
    expect(note).toBeDefined();
    expect(note).toContain("m-20261218-1a2b3c");
    expect(note).toContain("cut-over");
    expect(note).toContain("opscrew game migrate --env prod");
    expect(note).toContain("opscrew game migrate --finish --env prod");
    expect(note).toContain("opscrew game migrate --abort --env prod");
    expect(note).not.toContain(secret);
  });

  it("proposes no changes to linuxgsm or game-agent in linuxGsmDifferences and linuxGsmDrift while migrating", async () => {
    const plan = migratingPlan("started");
    const brokenServer: LinuxGsmFacts = {
      userPresent: false,
      homePresent: false,
      tmuxDirPresent: false,
      serverScriptPresent: false,
      unitActive: false,
    };

    // Even when the server has nothing installed yet, drift proposes no changes to the game's steps.
    expect(linuxGsmDifferences(plan, brokenServer)).toEqual([]);

    const deps = await createTestPhaseDeps({});
    const notes: string[] = [];
    let sshCalls = 0;
    const diffs = await linuxGsmDrift(
      deps,
      plan,
      {
        remote: () => ({
          host: SERVER_IPV4,
          async run() {
            sshCalls += 1;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        }),
      },
      notes,
    );
    expect(diffs).toEqual([]);
    expect(sshCalls).toBe(0);
    expect(notes).toEqual([]);
  });

  it("skips game-agent, linuxgsm, and game-migrate host steps in hostDifferences while migrating, keeping unrelated steps", () => {
    const plan = migratingPlan("started");
    const facts = {
      recordDamaged: false,
      record: { version: 1, apps: [plan.app.name], changes: [] },
      apps: [{ name: plan.app.name, environment: "prod", firstSetupAt: "2026-12-01T00:00:00Z" }],
      ready: true,
      dirs: [],
      runtimeFiles: [],
      containers: [],
      firewall: { ufw: "active", ufwRules: [], ufwDefaults: null },
      packages: { fail2ban: false, unattendedUpgrades: true },
      fail2ban: { active: false },
      autoUpgrades: true,
      autoUpgradesService: true,
      pendingUndo: { sshd: false, ufw: false },
      deployUser: { groups: ["docker"], keys: [] },
      docker: {
        kind: "engine",
        version: "27.0.0",
        composePlugin: true,
        buildxPlugin: true,
        running: true,
      },
      sshd: null,
      webFilter: {
        files: { script: null, dropIn: null, nftDropIn: null },
        rules4: { chain: null, dockerUser: { leading: [] } },
        enabled: false,
        active: false,
      },
      portainer: { installed: false, composeSha256: null, running: false, secretFile: false },
    } as unknown as HostFacts;

    const setup: HostPlan = {
      schemaVersion: 1,
      app: plan.app.name,
      purpose: "setup",
      steps: [
        {
          id: "fail2ban",
          title: "Install fail2ban",
          state: "change",
          scope: "shared",
          params: {},
          reason: "fail2ban is missing",
        },
        {
          id: "game-agent",
          title: "Install game agent",
          state: "change",
          scope: "app",
          params: { app: plan.app.name },
          reason: "bounds differ",
        },
        {
          id: "linuxgsm",
          title: "Install linuxgsm",
          state: "change",
          scope: "app",
          params: { app: plan.app.name },
          reason: "linuxgsm missing",
        },
        {
          id: "game-migrate",
          title: "Migrate game",
          state: "change",
          scope: "app",
          params: { app: plan.app.name },
          reason: "in progress",
        },
      ],
      findings: [],
    };

    const diffs = hostDifferences(facts, setup, {
      name: plan.app.name,
      deployed: true,
      web: true,
      plan,
    });
    expect(diffs.map((d) => d.area)).toEqual(["fail2ban"]);
    expect(
      diffs.some(
        (d) => d.area === "game-agent" || d.area === "linuxgsm" || d.area === "game-migrate",
      ),
    ).toBe(false);
  });

  it("renders the active game migration note in renderDriftReport", () => {
    const plan = migratingPlan("started");
    const note = gameMigrationDriftNote(plan, "") as string;
    const report: DriftReport = {
      drift: [],
      pending: [],
      files: { changed: [], created: [] },
      foreignDnsRecords: [],
      clean: true,
      checkedAt: "2026-12-18T15:00:00Z",
      provider: "hetzner",
      notes: [note],
    };
    const rendered = renderDriftReport(report, plan);
    expect(rendered).toContain("Note:");
    expect(rendered).toContain("m-20261218-1a2b3c");
    expect(rendered).toContain("opscrew game migrate");
  });

  it.skipIf(!findExecutable("git"))(
    "runDrift reports an active game migration note and proposes no game step changes",
    async () => {
      const base = ownPlan({ access: "public" });
      const { port: _port, healthPath: _healthPath, ...appRest } = base.app;
      const initialPlan = DeployPlanSchema.parse({
        ...base,
        app: { ...appRest, env: [], healthCheck: { kind: "process" } },
        deploy: { ...base.deploy, strategy: "recreate" },
        dns: { provider: "none", proxied: false, www: false },
        security: { ...base.security, httpAllowedFrom: "any" },
        processes: { workers: [], cron: [] },
        services: [],
        gameServer: {
          runtime: "docker",
          agent: {
            enabled: true,
            console: "linuxgsm",
            appDataPath: "/data",
            allowedActions: ["status", "restart"],
          },
        },
      });
      const s = await ownProject({ plan: initialPlan });
      await provisionOwn(s);

      // Record an active Docker -> native migration in opscrew/plan.yaml.
      const provisioned = await readArtifact("plan", s.deps.paths.files.plan);
      const recorded = DeployPlanSchema.parse({
        ...provisioned,
        deployment: {
          ...provisioned.deployment,
          firstDeployAt: "2026-12-01T10:05:00.000Z",
        },
        gameServer: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "armarserver" },
          agent: {
            enabled: true,
            console: "linuxgsm",
            allowedActions: ["status", "restart"],
          },
          migration: {
            id: "m-20261218-1a2b3c",
            startedAt: "2026-12-18T14:30:00Z",
            step: "started",
            from: {
              runtime: "docker",
              agent: {
                enabled: true,
                console: "linuxgsm",
                appDataPath: "/data",
                allowedActions: ["status", "restart"],
              },
            },
          },
        },
      });
      await writeArtifact("plan", s.deps.paths.files.plan, recorded);

      const report = await runDrift(s.deps, { services: s.services });
      const notesText = (report.notes ?? []).join("\n");
      expect(notesText).toContain("m-20261218-1a2b3c");
      expect(notesText).toContain("opscrew game migrate");
      expect(notesText).toContain("--finish");
      expect(notesText).toContain("--abort");
      const areas = (report.host?.differences ?? []).map((d) => d.area);
      expect(areas).not.toContain("linuxgsm");
      expect(areas).not.toContain("game-agent");
      expect(areas).not.toContain("game-migrate");
      expect(areas).not.toContain("app");
    },
  );
});
