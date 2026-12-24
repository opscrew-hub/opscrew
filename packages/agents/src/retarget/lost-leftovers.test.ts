/**
 * What an earlier command left unfinished when the server was lost (feature 105, decision 13): each
 * is ended by the move, as its first approval says, or refused with a way on that works without the
 * lost server. The world's old side throws on every call.
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import type { CommandResult } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments/paths";
import { inEnvironment } from "../promote/__fixtures__/world";
import { readPromotion } from "../promote/record";
import { pendingPostgresFile } from "../provision/postgres-rebuild-stage";
import {
  ADDON_ROTATION_HASH,
  keepPendingRotation,
  type PendingRotation,
  pendingRotationFile,
} from "../rotate/values-pending";
import { generatedValuesFile } from "../shared/app-secrets";
import type { DeployPause } from "../shared/deploy-pause";
import { PromotedWorkflow } from "../testing";
import { caught } from "./__fixtures__/assert";
import {
  abort,
  broken,
  DATA_IPV4,
  expectUntouched,
  type LostWorld,
  lostWorld,
  planOf,
  snapshot,
  withCrashLoopRollback,
} from "./__fixtures__/lost";
import { DB_PASSWORD } from "./__fixtures__/pairs";
import { isServerLostRequest } from "./lost";

const git = findExecutable("git");
const HASH = "e".repeat(64);
const SINCE = "2026-10-13T09:00:00.000Z";
const NEW_PASSWORD = "n3w".repeat(8);
const PINNED = `sha256:${"a".repeat(64)}`;

const rotation = (change: Partial<PendingRotation> = {}): PendingRotation => ({
  names: ["db"],
  services: { db: { password: { old: DB_PASSWORD, new: NEW_PASSWORD } } },
  hash: HASH,
  step: "started",
  ...change,
});
const pauses = (w: LostWorld, pause: DeployPause) =>
  w.github.variables.set(DEPLOY_PAUSED_VARIABLE, JSON.stringify({ "shop/prod": pause }));
const password = async (w: LostWorld) =>
  JSON.parse(await readFile(generatedValuesFile(w.deps), "utf8")).dbPassword as string;
const lostAsk = (w: LostWorld) => w.handler.requests.find((r) => isServerLostRequest(r))?.details;

/** Plays `rotate.sh` on the server that still runs, and lists its runs (`begin`, `finish`). */
function rotates(
  w: LostWorld,
  answer: (run: string) => CommandResult | undefined = () => undefined,
) {
  const runs: string[] = [];
  const { remote } = w.services;
  if (remote === undefined) throw new Error("no shells");
  w.services.remote = (host) => {
    const shell = remote(host);
    if (host !== DATA_IPV4) return shell;
    return {
      ...shell,
      run: async (command, options) => {
        if (!command.includes("rotate")) return shell.run(command, options);
        const run = /rotate\.sh (\w+) ([0-9a-f]{64})/.exec(command);
        if (run !== null) {
          runs.push(`${run[1]} ${run[2] === HASH ? "of it" : "of another"}`);
          const said = answer(run[1] as string);
          if (said !== undefined) return said;
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
  };
  return runs;
}

describe.skipIf(!git)("a rotation that never finished before the server was lost", () => {
  it("is finished by the move: the new server starts with the new values", async () => {
    const w = await lostWorld();
    await keepPendingRotation(w.deps, rotation({ step: "switched" }));
    pauses(w, { reason: "rotation", since: SINCE, hash: HASH });
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    expect(lostAsk(w)).toContain("The rotation of db never finished. The move finishes it");
    expect(lostAsk(w)).not.toContain(NEW_PASSWORD);
    expect(await password(w)).toBe(NEW_PASSWORD);
    const stored = [...w.github.secrets.values()].join("\n");
    expect(stored).toContain(`POSTGRES_PASSWORD=${NEW_PASSWORD}`);
    // The app's own SESSION_SECRET has the old one's value here, and stays.
    expect(stored).not.toContain(`POSTGRES_PASSWORD=${DB_PASSWORD}`);
    expect(stored).not.toContain(`:${DB_PASSWORD}@`);
    expect(w.github.variables.has(DEPLOY_PAUSED_VARIABLE)).toBe(false);
    expect(existsSync(pendingRotationFile(w.deps))).toBe(false);
    expect(w.touched).toEqual([]);
  });

  it("is finished on the server that still runs, and goes on after a failure there", async () => {
    const w = await lostWorld({ db: "promoted" });
    await w.merge();
    await keepPendingRotation(w.deps, rotation());
    pauses(w, { reason: "rotation", since: SINCE, hash: HASH });
    let works = false;
    const runs = rotates(w, () =>
      works ? undefined : { exitCode: 1, stdout: "", stderr: "db is not running" },
    );
    const stopped = await broken(w, w.lose);
    expect(stopped).toContain("db is not running");
    expect(stopped).toContain("`opscrew retarget` again");
    expect(lostAsk(w)).toMatch(/OpsCrew gives them to .*data.* too/);
    // Nothing is stored or deployed until it ended there, and both values are still here.
    expect(w.github.runs).toEqual([]);
    expect(await password(w)).toBe(DB_PASSWORD);
    expect(existsSync(pendingRotationFile(w.deps))).toBe(true);
    expect(w.github.variables.has(DEPLOY_PAUSED_VARIABLE)).toBe(true);

    works = true;
    runs.length = 0;
    expect(await w.settle({})).toMatchObject({ step: "switched", done: true });
    expect(runs).toEqual(["begin of it", "finish of it"]);
    expect(await password(w)).toBe(NEW_PASSWORD);
    expect(w.github.variables.has(DEPLOY_PAUSED_VARIABLE)).toBe(false);
    expect(w.touched).toEqual([]);
  });

  it("stays as it was when the move is undone before the new server exists", async () => {
    const w = await lostWorld();
    await keepPendingRotation(w.deps, rotation());
    pauses(w, { reason: "rotation", since: SINCE, hash: HASH });
    w.handler.answer = (request) => request.kind !== "iac-apply";
    await broken(w, w.lose);
    w.handler.answer = () => true;
    expect(await abort(w)).toMatchObject({ done: true });
    expect(await password(w)).toBe(DB_PASSWORD);
    expect(existsSync(pendingRotationFile(w.deps))).toBe(true);
    expect(w.github.variables.has(DEPLOY_PAUSED_VARIABLE)).toBe(true);
  });

  it.each([
    ["only planned", rotation({ step: "planned" }), "was planned but never approved"],
    [
      "an add-on's",
      rotation({
        names: ["monitoring"],
        services: {
          monitoring: { grafanaAdminPassword: { old: "o".repeat(9), new: NEW_PASSWORD } },
        },
        hash: ADDON_ROTATION_HASH,
        step: "switched",
      }),
      "`opscrew rotate monitoring` makes new ones",
    ],
  ])("is forgotten when it was %s", async (_what, pending, says) => {
    const w = await lostWorld();
    await keepPendingRotation(w.deps, pending);
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    expect(lostAsk(w)).toContain(says);
    expect(await password(w)).toBe(DB_PASSWORD);
    expect(existsSync(pendingRotationFile(w.deps))).toBe(false);
  });

  it("is refused where another computer began it, and works once its pause is taken out", async () => {
    const w = await lostWorld();
    pauses(w, { reason: "rotation", since: SINCE, hash: HASH });
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("began on another computer");
    expect(error.hint).toContain("on that computer");
    expect(error.hint).toContain(
      `shop/prod from the repository variable ${DEPLOY_PAUSED_VARIABLE}`,
    );
    expect(error.hint).not.toContain("opscrew rotate");
    await expectUntouched(w, before);
    w.github.variables.delete(DEPLOY_PAUSED_VARIABLE);
    expect(await w.settle()).toMatchObject({ done: true });
  });
});

describe.skipIf(!git)("a restore of the whole server that never finished", () => {
  const pause: DeployPause = {
    reason: "rotation",
    since: SINCE,
    hash: HASH,
    restore: { server: "987654" },
  };

  it("ends with the move", async () => {
    const w = await lostWorld();
    pauses(w, pause);
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    expect(lostAsk(w)).toContain("from the snapshot 987654 never finished. It ends here");
    expect(w.github.variables.has(DEPLOY_PAUSED_VARIABLE)).toBe(false);
  });

  it("is refused where it may be another server's", async () => {
    const w = await lostWorld({ db: "promoted" });
    await w.merge();
    pauses(w, pause);
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("can't tell which of the app's servers");
    expect(error.hint).toContain("If it was the lost server");
    await expectUntouched(w, before);
  });
});

describe.skipIf(!git)("a rollback before the server was lost", () => {
  const pause: DeployPause = {
    reason: "rollback",
    since: SINCE,
    image: PINNED,
    commit: "1".repeat(40),
  };

  it("holds the new server at the same version, until --resume", async () => {
    const w = await lostWorld();
    w.github.registry.build(PINNED, { runId: 501, commit: "1".repeat(40) });
    pauses(w, pause);
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    expect(lostAsk(w)).toContain("rolled back to 1111111 on 2026-10-13");
    expect(lostAsk(w)).toContain(PINNED);
    expect(lostAsk(w)).toContain("`opscrew rollback --resume` ends that");
    expect(w.github.runs[0]?.inputs).toEqual({ digest: PINNED });
    expect(w.hosts.host(w.newServer.ipv4).image).toContain(PINNED);
    const kept = JSON.parse(w.github.variables.get(DEPLOY_PAUSED_VARIABLE) ?? "{}");
    expect(kept["shop/prod"]).toMatchObject({ reason: "rollback", image: PINNED });
    expect(w.touched).toEqual([]);
  });

  it.each([true, false])(
    "may be one the lost server went back from, which the approval says (crash-loop rollback: %s)",
    async (goesBack) => {
      const w = await lostWorld({
        change: goesBack ? withCrashLoopRollback : (plan) => plan,
      });
      w.github.registry.build(PINNED, { runId: 501, commit: "1".repeat(40) });
      pauses(w, pause);
      w.handler.answer = () => false;
      await broken(w, w.lose);
      const details = lostAsk(w) ?? "";
      expect(details).toContain("the version it was rolled back to: ");
      expect(details.includes("may have gone back from that version by itself")).toBe(goesBack);
    },
  );

  it("is refused before anything is created when that version can't run on the new server", async () => {
    const w = await lostWorld();
    w.github.registry.build(PINNED, {
      runId: 501,
      commit: "1".repeat(40),
      architecture: "arm64",
    });
    pauses(w, pause);
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("is built for arm64 only");
    expect(error.hint).toContain("processor of the lost server");
    await expectUntouched(w, before);
  });

  it("ends in an environment that takes only promotions, which starts with that version", async () => {
    const w = await lostWorld({
      change: (plan) => ({
        ...plan,
        environment: {
          ...plan.environment,
          runner: "github",
          deploySource: { from: "promote", source: "staging" },
        },
        cicd: { ...plan.cicd, branch: "release" },
      }),
    });
    await writeArtifact(
      "plan",
      environmentPaths(w.paths, "staging").files.plan,
      // The branch that builds the images prod is promoted with.
      { ...inEnvironment(w.plan, "staging"), cicd: { ...w.plan.cicd, branch: "main" } },
    );
    w.github.promoted = new PromotedWorkflow("shop/prod");
    w.github.registry.build(PINNED, { runId: 501, commit: "1".repeat(40) });
    pauses(w, pause);
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    expect(lostAsk(w)).toContain("Its deploys go on with the new server.");
    expect(w.github.runs[0]?.inputs).toMatchObject({ digest: PINNED });
    expect(w.github.variables.has(DEPLOY_PAUSED_VARIABLE)).toBe(false);
    expect(await readPromotion(w.paths)).toMatchObject({ digest: PINNED, source: "staging" });
  });
});

describe.skipIf(!git)("a PostgreSQL maintenance that never finished", () => {
  const BASE = "b".repeat(40);
  const digest = (of: string) => of.repeat(64);
  const pending = {
    app: "shop",
    environment: "prod",
    service: "db",
    branch: "main",
    stage: HASH,
    rehearsal: digest("1"),
    archive: digest("2"),
    sourceCompose: digest("3"),
    targetCompose: digest("4"),
    targetPlan: digest("5"),
    workflow: digest("6"),
    sourceWorkflow: digest("7"),
    snapshot: { source: digest("8"), target: digest("9") },
    workflowChanges: [
      { path: ".github/workflows/opscrew-deploy.yml", source: digest("a"), target: digest("b") },
    ],
    base: BASE,
    source: {
      container: digest("c"),
      image: `sha256:${digest("d")}`,
      digests: [],
      arch: "amd64",
      mounts: [],
      dataVersion: "17",
      serverVersionNum: 170_006,
      encoding: "UTF8",
      collate: "C",
      ctype: "C",
      localeProvider: "c",
      collationVersion: "",
      roles: [],
      otherRoles: 0,
      otherDatabases: 0,
      postgresObjects: 0,
      templateObjects: 0,
      roleSettings: 0,
      tablespaces: 0,
      slots: 0,
      senders: 0,
      prepared: 0,
      subscriptions: 0,
      publications: 0,
      eventTriggers: 0,
      extensions: [],
      databaseOwner: "app",
      publicOwner: "app",
      sizeBytes: 1,
      freeBytes: 1,
      candidate: "absent",
      dump: "absent",
      clients: {},
    },
  };

  it("is refused with what undoes it by hand, and the move works after that", async () => {
    const w = await lostWorld();
    const record = pendingPostgresFile(w.deps);
    await writeFile(record, JSON.stringify(pending));
    pauses(w, { reason: "postgres-rebuild", since: SINCE, hash: HASH });
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("The PostgreSQL maintenance of db never finished");
    expect(error.hint).toContain(`git checkout ${"b".repeat(12)} -- opscrew/plan.yaml`);
    expect(error.hint).toContain(".github/workflows/opscrew-deploy.yml");
    expect(error.hint).toContain(DEPLOY_PAUSED_VARIABLE);
    expect(error.hint).toContain(record);
    expect(error.hint).not.toContain("opscrew provision");
    await expectUntouched(w, before);

    await writeFile(record, JSON.stringify({ ...pending, completed: true }));
    expect((await caught(w.move(w.lose))).hint).toContain(`Delete ${record}`);
  });

  it("is refused where another computer began it", async () => {
    const w = await lostWorld();
    pauses(w, { reason: "postgres-rebuild", since: SINCE, hash: HASH });
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("another computer began");
    expect(error.hint).toContain(
      `shop/prod from the repository variable ${DEPLOY_PAUSED_VARIABLE}`,
    );
    await expectUntouched(w, before);
    w.github.variables.delete(DEPLOY_PAUSED_VARIABLE);
    expect(await w.settle()).toMatchObject({ done: true });
    expect((await planOf(w)).retarget?.step).toBe("switched");
  });
});
