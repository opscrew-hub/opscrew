import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpsCrewError } from "@opscrew/core";
import { materializeFixture } from "@opscrew/core/testing";
import { gameAgentControlsLine } from "@opscrew/iac-templates";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runAnalyze } from "../analyze";
import { createTestPhaseDeps, euCatalog, makeRequirements, type TestPhaseDeps } from "../testing";
import { runDesign } from "./run";

const examples = fileURLToPath(new URL("../../../../examples/", import.meta.url));

/** How the summary's line starts (spec FR-9180): with the controls, or with RCON without a list. */
const LINE = /(?:Game controls|RCON) \(ADR 0043, 2026-12-17 amendment, #/;
const GENERATED = { name: "RCON_PASSWORD", secret: true, source: "generated" };
const BERCON = {
  port: 19999,
  passwordVar: "RCON_PASSWORD",
  protocol: "bercon",
  dialect: "arma-reforger",
} as const;
const CONTROLS = [
  { id: "gamesrv.restart-now", version: 1, handler: "restart" },
  { id: "players.list", version: 1, handler: "players.list" },
  {
    id: "players.ban-temporary",
    version: 2,
    handler: "players.ban",
    params: { durationSeconds: { type: "integer", min: 300, max: 604800 } },
  },
] as const;

/**
 * A native Arma Reforger game with an agent of `agent`'s fields (`game.agent`). `world-backup`
 * brings the helper that writes RCON's settings, which `rcon` needs.
 */
const nativeGame = (agent: Record<string, unknown> = {}) => ({
  runtime: "linuxgsm",
  linuxgsm: { serverScript: "armarserver" },
  agent: {
    enabled: true,
    allowedActions: ["status", "restart", "world-backup"],
    worldDir: "world",
    backupLimits: { dir: "copies", maxCount: 3, minFreeDiskMb: 1024 },
    ...agent,
  },
});

async function setup(): Promise<TestPhaseDeps> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-design-game-rcon-"));
  await materializeFixture(join(examples, "express-api"), root);
  const deps = await createTestPhaseDeps({ root });
  await runAnalyze(deps, { ai: false });
  await writeArtifact(
    "requirements",
    deps.paths.files.requirements,
    makeRequirements({ provider: "hetzner" }),
  );
  return deps;
}

const declare = (deps: TestPhaseDeps, declared: Record<string, unknown>) =>
  writeArtifact("declared", deps.paths.files.declared, { schemaVersion: 1, ...declared });

const design = (deps: TestPhaseDeps) => runDesign(deps, { catalog: euCatalog() });

const passwords = (plan: DeployPlan) =>
  plan.app.env.filter((variable) => variable.name === "RCON_PASSWORD");

/** The summary's line for controls and RCON, without its level, or `undefined`. */
const controlsLine = (deps: TestPhaseDeps) =>
  deps.reporter
    .text()
    .split("\n")
    .find((line) => LINE.test(line))
    ?.replace(/^info: /, "");

/** A design's plan.yaml with a Docker game whose agent has `agent`'s fields. */
async function dockerPlan(agent: Record<string, unknown>): Promise<TestPhaseDeps> {
  const deps = await setup();
  const { plan } = await design(deps);
  await writeArtifact("plan", deps.paths.files.plan, {
    ...plan,
    deploy: { ...plan.deploy, strategy: "recreate" },
    gameServer: {
      agent: {
        enabled: true,
        dataDir: "data",
        appDataPath: "/data",
        allowedActions: ["status", "restart", "console-command"],
        ...agent,
      },
    } as DeployPlan["gameServer"],
  });
  return deps;
}

describe("design with RCON protocols, dialects and controls (feature 091, T9113)", () => {
  describe("natively", () => {
    it("copies game.agent's rcon and controls into the plan unchanged, with the password generated, and keeps them on a re-design", async () => {
      const deps = await setup();
      await declare(deps, { game: nativeGame({ rcon: BERCON, controls: CONTROLS }) });
      const first = await design(deps);
      const agent = first.plan.gameServer?.agent;
      expect(agent?.rcon).toEqual(BERCON);
      expect(agent?.controls).toEqual(CONTROLS);
      expect(agent?.console).toBe("linuxgsm");
      expect(passwords(first.plan)).toEqual([GENERATED]);
      const saved = await readArtifact("plan", deps.paths.files.plan);
      expect(saved.gameServer).toEqual(first.plan.gameServer);
      expect(passwords(saved)).toEqual([GENERATED]);

      const second = await design(deps);
      expect(second.plan.gameServer).toEqual(first.plan.gameServer);
      expect(passwords(second.plan)).toEqual([GENERATED]);
    });

    it("keeps console: rcon for a game OpsCrew sets RCON up for, also on a re-design, and nowhere else (#600)", async () => {
      const deps = await setup();
      const rcon = { port: 27015, passwordVar: "RCON_PASSWORD", protocol: "source" };
      const css = (agent: object) => ({
        ...nativeGame({
          allowedActions: ["status", "console-command", "world-backup"],
          worldDir: "cstrike",
          ...agent,
        }),
        linuxgsm: { serverScript: "cssserver" },
      });
      await declare(deps, { game: css({ console: "rcon", rcon }) });
      const first = await design(deps);
      expect(first.plan.gameServer?.agent).toMatchObject({ console: "rcon", rcon });
      expect(passwords(first.plan)).toEqual([GENERATED]);
      const second = await design(deps);
      expect(second.plan.gameServer).toEqual(first.plan.gameServer);

      // Taken back, the console is the game's own again, and RCON goes.
      await declare(deps, { game: css({}) });
      const dropped = await design(deps);
      expect(dropped.plan.gameServer?.agent?.console).toBe("linuxgsm");
      expect(dropped.plan.gameServer?.agent).not.toHaveProperty("rcon");
    });

    it("says that a console is on the game's public port, and leaves a game's own token to its owner (#601)", async () => {
      const deps = await setup();
      const game = (serverScript: string, rcon: object) => ({
        ...nativeGame({
          allowedActions: ["status", "console-command", "world-backup"],
          console: "rcon",
          rcon: { passwordVar: "RCON_PASSWORD", ...rcon },
        }),
        linuxgsm: { serverScript },
      });
      await declare(deps, { game: game("csserver", { port: 27015, protocol: "goldsrc" }) });
      const cs = await design(deps);
      expect(passwords(cs.plan)).toEqual([GENERATED]);
      expect(deps.reporter.text()).toContain(gameAgentControlsLine(cs.plan));
      expect(deps.reporter.text()).toContain(
        "The console listens on the game's own public port, 27015/UDP, which players reach from the internet",
      );

      await declare(deps, { game: game("cod4server", { port: 28960, protocol: "source" }) });
      await design(deps);
      expect(deps.reporter.text()).toContain(
        "takes the same password over UDP on its own public port, 28960/UDP",
      );

      const own = { name: "RCON_PASSWORD", secret: true, source: "user", optional: true };
      await declare(deps, { game: game("sfserver", { port: 7777, protocol: "satisfactory" }) });
      for (const plan of [(await design(deps)).plan, (await design(deps)).plan]) {
        expect(passwords(plan)).toEqual([own]);
      }
    });

    it("adds no control of its own", async () => {
      const deps = await setup();
      await declare(deps, { game: nativeGame({ rcon: BERCON }) });
      const { plan } = await design(deps);
      expect(plan.gameServer?.agent?.rcon).toEqual(BERCON);
      expect(plan.gameServer?.agent).not.toHaveProperty("controls");
      expect(passwords(plan)).toEqual([GENERATED]);
    });

    it("refuses rcon without the helper that writes its settings, saying what to add", async () => {
      const deps = await setup();
      await declare(deps, {
        game: nativeGame({ rcon: BERCON, allowedActions: ["status", "restart"] }),
      });
      await expect(design(deps)).rejects.toThrow(
        "gameServer.agent.rcon needs world-backup or config-edit in gameServer.agent.allowedActions",
      );
    });

    it("refuses a template that declares the password variable itself", async () => {
      const deps = await setup();
      await declare(deps, {
        app: { env: [{ name: "RCON_PASSWORD", secret: true }] },
        game: nativeGame({ rcon: BERCON }),
      });
      const error = await design(deps).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(OpsCrewError);
      expect(error).toMatchObject({
        code: "INVALID_INPUT",
        message: expect.stringContaining(
          "opscrew/declared.yaml declares RCON_PASSWORD in app.env, but OpsCrew generates RCON's password in it",
        ),
      });
    });

    it("refuses a declared app that sets both game.rcon and game.agent.rcon, saying to keep game.agent.rcon, leaving plan.yaml as it was", async () => {
      const deps = await setup();
      await declare(deps, { game: nativeGame({ rcon: BERCON }) });
      await design(deps);
      const before = await readFile(deps.paths.files.plan, "utf8");
      await declare(deps, { game: { ...nativeGame({ rcon: BERCON }), rcon: BERCON } });
      const error = await design(deps).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(OpsCrewError);
      expect(error).toMatchObject({
        code: "INVALID_INPUT",
        message:
          "Declared app sets both game.rcon and game.agent.rcon. The native agent takes RCON only from game.agent.rcon. plan.yaml was not changed.",
        hint: "Keep game.agent.rcon and remove game.rcon from opscrew/declared.yaml, then run `opscrew design` again.",
      });
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
    });

    it("says on a line of its own what the approval says: the controls, RCON and what they widen", async () => {
      const deps = await setup();
      await declare(deps, { game: nativeGame({ rcon: BERCON, controls: CONTROLS }) });
      const { plan } = await design(deps);
      const line = controlsLine(deps);
      expect(line).toBe(gameAgentControlsLine(plan));
      for (const part of [
        "gamesrv.restart-now version 1 (restart); players.list version 1 (players.list); players.ban-temporary version 2 (players.ban: ",
        // The handler's built-in limits beside the plan's own.
        "playerId from 0 to 2147483647",
        "durationSeconds from 300 to 604800",
        "bercon over UDP on port 19999 with the arma-reforger dialect, reached only on the server's loopback address",
        "RCON permission to admin: whoever holds RCON's password can run any RCON command",
        "a leaked agent token can run players.ban within the granted controls and their limits, and read players' names and game ids",
        "players' names and game ids leave the server",
        "RCON's password is in the game's config and in the deploy user's game-agent.env",
      ]) {
        expect(line).toContain(part);
      }
      // The disclosure stays its own line.
      expect(controlsLine(deps)).not.toContain("can exceed those limits");
      expect(deps.reporter.text()).toContain("can exceed those limits");
    });

    it("prints no such line for an agent without the new fields", async () => {
      const deps = await setup();
      await declare(deps, { game: nativeGame() });
      await design(deps);
      expect(deps.reporter.text()).toContain("can exceed those limits");
      expect(controlsLine(deps)).toBeUndefined();
    });
  });

  describe("in Docker", () => {
    it("takes game.rcon's new fields unchanged with another console, keeps that console, adds no control and generates the password", async () => {
      const deps = await dockerPlan({ console: "attach" });
      await declare(deps, { game: { console: "attach", rcon: BERCON } });
      const { plan } = await design(deps);
      expect(plan.gameServer?.agent?.console).toBe("attach");
      expect(plan.gameServer?.agent?.rcon).toEqual(BERCON);
      expect(plan.gameServer?.agent).not.toHaveProperty("controls");
      expect(passwords(plan)).toEqual([GENERATED]);
      expect(controlsLine(deps)).toBe(gameAgentControlsLine(plan));
      expect(controlsLine(deps)).toMatch(/^RCON \(ADR 0043.*bercon over UDP on port 19999/);
    });

    it("keeps plan.yaml's console and controls when the declared app names no console, and takes a declared console as today", async () => {
      const source = { port: 25575, passwordVar: "RCON_PASSWORD" };
      const controls = [{ id: "gamesrv.restart-now", version: 1, handler: "restart" }];
      const deps = await dockerPlan({ console: "rcon", rcon: source, controls });
      await declare(deps, {});
      const kept = await design(deps);
      expect(kept.plan.gameServer?.agent).toMatchObject({
        console: "rcon",
        rcon: source,
        controls,
      });
      expect(passwords(kept.plan)).toEqual([GENERATED]);
      expect(controlsLine(deps)).toBe(gameAgentControlsLine(kept.plan));
      expect(controlsLine(deps)).toMatch(
        /^Game controls \(ADR 0043.*gamesrv\.restart-now version 1 \(restart\)\..*source over TCP on port 25575/,
      );

      await declare(deps, { game: { console: "attach" } });
      const switched = await design(deps);
      expect(switched.plan.gameServer?.agent?.console).toBe("attach");
      expect(switched.plan.gameServer?.agent).not.toHaveProperty("rcon");
      expect(passwords(switched.plan)).toEqual([]);
    });

    it("takes rcon.commands beside console: linuxgsm, keeps it on a re-design, and says when a declared console drops it (#666)", async () => {
      const rcon = { port: 27015, passwordVar: "RCON_PASSWORD", commands: true };
      const deps = await dockerPlan({ console: "linuxgsm" });
      await declare(deps, { game: { console: "linuxgsm", rcon } });
      const first = await design(deps);
      expect(first.plan.gameServer?.agent).toMatchObject({ console: "linuxgsm", rcon });
      expect(passwords(first.plan)).toEqual([GENERATED]);
      expect(controlsLine(deps)).toContain("Console commands go over this RCON");
      await declare(deps, {});
      const kept = await design(deps);
      expect(kept.plan.gameServer?.agent?.rcon).toEqual(rcon);
      expect(passwords(kept.plan)).toEqual([GENERATED]);
      expect(deps.reporter.text()).not.toContain("Left out gameServer.agent.rcon.commands");

      await declare(deps, { game: { console: "linuxgsm" } });
      const dropped = await design(deps);
      expect(dropped.plan.gameServer?.agent).not.toHaveProperty("rcon");
      expect(deps.reporter.text()).toContain(
        "Left out gameServer.agent.rcon.commands, so console commands go through the game's tmux session again",
      );
    });

    it("leaves rcon.commands out of a plan that moves to bare metal, keeping a dialect's RCON (#666)", async () => {
      for (const [rcon, left] of [
        [{ port: 27015, passwordVar: "RCON_PASSWORD", commands: true }, undefined],
        [{ ...BERCON, commands: true }, BERCON],
      ] as const) {
        const deps = await dockerPlan({
          console: "linuxgsm",
          rcon,
          allowedActions: ["status", "console-command", "world-backup"],
          worldDir: "serverfiles/world",
          backupLimits: { dir: "backups", maxCount: 5, minFreeDiskMb: 1024 },
        });
        await declare(deps, {
          game: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
        });
        const { plan } = await design(deps);
        expect(plan.gameServer?.agent?.rcon).toEqual(left);
        expect(deps.reporter.text()).toContain("it works only in Docker");
      }
    });

    it("never picks RCON by itself", async () => {
      const deps = await dockerPlan({});
      await declare(deps, {});
      const { plan } = await design(deps);
      expect(plan.gameServer?.agent).not.toHaveProperty("console");
      expect(plan.gameServer?.agent).not.toHaveProperty("rcon");
      expect(passwords(plan)).toEqual([]);
    });

    it("prints no such line for console: rcon without the new fields", async () => {
      const deps = await dockerPlan({
        console: "rcon",
        rcon: { port: 25575, passwordVar: "RCON_PASSWORD" },
      });
      await design(deps);
      expect(passwords(await readArtifact("plan", deps.paths.files.plan))).toEqual([GENERATED]);
      expect(controlsLine(deps)).toBeUndefined();
    });
  });
});
