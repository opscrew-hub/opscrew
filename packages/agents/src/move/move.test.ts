import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { OpsCrewError } from "@opscrew/core";
import { sopsDotenv, sopsValue } from "@opscrew/core/testing";
import { agentReload, CHECK_PAUSED_VARIABLE, DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import {
  ADDON_MEMORY_DEFAULTS,
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { MONITORING_VERSIONS } from "../monitoring/settings";
import { appEnvText } from "../shared/app-env";
import { writePoolRecord } from "../shared/pool-record";
import { POOL_RECORD } from "../testing/created-servers";
import { readAppValues, writeAppValues } from "../values/record";
import { moveWorld, READ_ENCRYPTED_NAMES } from "./__fixtures__/world";
import { recordSwitchedMove, requireMovable, runMove } from "./index";

type World = Awaited<ReturnType<typeof moveWorld>>;

async function planOnDisk(w: World) {
  return readArtifact("plan", w.deps.paths.files.plan);
}

/**
 * What GitHub held when the app's server first ran a command matching `re`: the deploy pause and
 * the status of the deploy runs.
 */
function whenRun(w: World, re: RegExp) {
  const seen: { paused?: string; runs?: string[] } = {};
  const server = w.servers.app;
  const run = server.run.bind(server);
  server.run = async (command, options) => {
    if (re.test(command) && seen.runs === undefined) {
      seen.paused = w.github.variables.get(DEPLOY_PAUSED_VARIABLE);
      seen.runs = w.github.workflowRuns.map((r) => r.status);
    }
    return run(command, options);
  };
  return seen;
}

/** A run of the app's deploy workflow with `status`. */
function deployRun(status: string) {
  return {
    id: 42,
    status,
    conclusion: null,
    htmlUrl: "https://github.com/acme/shop/actions/runs/42",
    headSha: "a".repeat(40),
    createdAt: "2026-10-11T11:55:00Z",
  };
}

/** The pause entries the scheduled check saw, and whether one is left. */
function checkPauses(w: World): string[] {
  return w.deps.audit.entries
    .filter((e) => e.kind === "provider-call" && /scheduled check/.test(e.action))
    .map((e) => e.action);
}

/** The app's server runs the app on the old copy with its old settings, here and in GitHub. */
function backOnOldCopy(w: World) {
  expect(w.servers.app.running.has("app")).toBe(true);
  expect(w.servers.app.env?.replace(/\n+$/, "\n")).toBe(w.env.before);
  expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(w.env.before);
  expect(w.servers.app.dump).toBeUndefined();
  expect(w.servers.data.dump).toBeUndefined();
  expect(w.github.variables.get(CHECK_PAUSED_VARIABLE)).toBeUndefined();
  expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
}

describe("runMove", () => {
  it("keeps OpsCrew's record of the app's values with the settings it stores (048)", async () => {
    const w = await moveWorld({ step: "started" });
    w.servers.data.running.add("db");
    await writeAppValues(w.deps, { app: { env: [] } }, { app: { STALE: "x" }, build: {} });
    await runMove(w.deps, { plan: w.plan, services: w.services });
    const record = await readAppValues(w.deps);
    expect(appEnvText(record?.app ?? {})).toBe(w.github.secrets.get("OPSCREW_APP_ENV"));
  });

  it("waits for the deploy to start the new copy, changing nothing", async () => {
    const w = await moveWorld({ step: "started" });
    const plan = await runMove(w.deps, { plan: w.plan, services: w.services });

    expect(plan.move?.step).toBe("started");
    expect((await planOnDisk(w)).move?.step).toBe("started");
    expect(w.handler.requests).toEqual([]);
    expect(w.deps.reporter.text()).toContain(
      "db moves to server data once the deploy has started its new copy there: merge the pull request with the deployment files, wait for the deploy to succeed, then run `opscrew provision` again.",
    );
  });

  it("moves Postgres with its data in one approved window, and keeps the old copy stopped", async () => {
    const w = await moveWorld({ step: "started" });
    w.servers.data.running.add("db");
    const stopped = whenRun(w, /docker compose stop app$/);
    const plan = await runMove(w.deps, { plan: w.plan, services: w.services });

    // The app's deploys were paused while the app was stopped, and resumed afterwards.
    expect(stopped.paused).toContain('"shop/prod"');
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
    // The data is on data, and the app uses it there.
    expect(w.servers.data.data.get("db")).toBe("rows of the shop");
    expect(w.servers.app.env).toBe(w.env.after);
    expect(w.env.after).toContain(`@${w.dataAddress}:5432/app`);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(w.env.after);
    expect(w.servers.app.running.has("app")).toBe(true);
    // The old copy stays, stopped, with its data.
    expect(w.servers.app.running.has("db")).toBe(false);
    expect(w.servers.app.data.get("db")).toBe("rows of the shop");
    expect(w.servers.app.dump).toBeUndefined();
    expect(w.servers.data.dump).toBeUndefined();

    const size = "rows of the shop".length;
    expect(plan.move).toEqual({
      service: "db",
      from: "app",
      to: "data",
      step: "switched",
      copy: "dump",
      sizeBytes: size,
    });
    expect((await planOnDisk(w)).move).toEqual(plan.move);
    expect(plan.deployment.placement).toEqual({ db: "app" });

    // One approval for the window, listing its steps, which also covers the check's pause.
    expect(w.handler.requests).toHaveLength(1);
    const [window] = w.handler.requests;
    expect(window?.kind).toBe("remote-exec");
    expect(window?.title).toBe(
      "Maintenance window: stop shop and move db from the app's server to server data (its database of 16 bytes, about 3 minutes of downtime)",
    );
    expect(window?.details).toContain(
      "scp -3 deploy@203.0.113.10:/srv/apps/shop/opscrew-move.dump deploy@203.0.113.30:/srv/apps/shop/opscrew-move.dump",
    );
    expect(window?.details).toContain("the GitHub secret OPSCREW_APP_ENV");
    expect(checkPauses(w)).toEqual([
      "pause the scheduled check for shop/prod",
      "resume the scheduled check for shop/prod",
    ]);
    expect(w.github.variables.get(CHECK_PAUSED_VARIABLE)).toBeUndefined();

    // The order on the servers: stop the app, copy, switch, start, stop the old copy.
    const app = w.servers.app.calls.filter((c) => !c.includes("ps --status"));
    expect(app.map((c) => c.replace(/^cd \S+ && /, ""))).toEqual([
      // Whether it is closed for maintenance (107), asked again right before it stops and starts.
      expect.stringContaining(".maintenance"),
      "cat /srv/apps/shop/app.env",
      READ_ENCRYPTED_NAMES,
      expect.stringContaining("pg_database_size"),
      expect.stringContaining(".maintenance"),
      "docker compose stop app",
      expect.stringContaining("pg_dump"),
      expect.stringContaining("pg_restore --list"),
      "rm -f /srv/apps/shop/opscrew-move.dump",
      expect.stringContaining(".maintenance"),
      expect.stringContaining("cat > /srv/apps/shop/app.env.opscrew"),
      // OpsCrew's agent created again where it runs, so it masks the new settings.
      expect.stringContaining(
        "docker compose up -d --no-deps --force-recreate opscrew-agent-proxy opscrew-agent",
      ),
      "if [ -f .maintenance ]; then exit 79; fi && docker compose up -d app",
      expect.stringContaining("wget"),
      "cat /srv/apps/shop/app.env",
      "docker compose stop db",
    ]);
    expect(w.deps.reporter.text()).toContain(
      "Then `opscrew provision --finish-move` deletes the old copy's data on the app's server, after you type db.",
    );
    // No password reaches the approval, the audit log or the output.
    const text = `${window?.details}\n${JSON.stringify(w.deps.audit.entries)}\n${w.deps.reporter.text()}`;
    expect(text).not.toContain(w.passwords.db);
  });

  it("047: moves Postgres with two logins, loading it owned by app_owner and switching the release's settings too", async () => {
    const w = await moveWorld({ step: "deployed", logins: true });
    const run = w.servers.data.run.bind(w.servers.data);
    const note =
      "OpsCrew left out of the database in PostgreSQL db: the settings app.tenant (every login). They belong to a login other than app_owner and app_runtime, or PostgreSQL did not let these two make them. If the app needs them, make them again as the superuser.";
    w.servers.data.run = async (command, options) => {
      const result = await run(command, options);
      return command.includes("pg_restore -h db -U app_owner ")
        ? { ...result, stderr: `ERROR: a row of data\n${note}\n` }
        : result;
    };
    await runMove(w.deps, { plan: w.plan, services: w.services });

    // What the load left out of the database is shown, and nothing else it said.
    expect(w.deps.reporter.lines).toContainEqual({ level: "warn", message: note });
    expect(w.deps.reporter.text()).not.toContain("a row of data");
    expect(w.servers.data.data.get("db")).toBe("rows of the shop");
    expect(w.servers.app.env).toBe(w.env.after);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(w.env.after);
    // The release command's own settings follow the database, here and in GitHub.
    expect(w.release.after).toContain(`app_owner:${w.passwords.owner}@${w.dataAddress}:5432/app`);
    expect(w.servers.app.release).toBe(w.release.after);
    expect(w.github.secrets.get("OPSCREW_RELEASE_DB_ENV")).toBe(w.release.after);
    // One load in the database's container: never emptied and restored apart.
    const data = w.servers.data.calls;
    expect(data.filter((c) => /pg_restore -h db -U app_owner /.test(c))).toHaveLength(1);
    expect(data.some((c) => c.includes("pg_restore -U app") || c.includes("OWNER app'"))).toBe(
      false,
    );

    const [window] = w.handler.requests;
    expect(window?.details).toContain(
      "which makes the database anew owned by app_owner, restores the dump with its owners and grants (pg_restore --single-transaction) and grants again what the dump lacks",
    );
    expect(window?.details).toContain(
      "and the release command's settings (/srv/apps/shop/release.db.env on the app's server, and the GitHub secret OPSCREW_RELEASE_DB_ENV).",
    );
    const text = `${window?.details}\n${JSON.stringify(w.deps.audit.entries)}\n${w.deps.reporter.text()}`;
    for (const password of [w.passwords.db, w.passwords.owner, w.passwords.runtime]) {
      expect(text).not.toContain(password);
    }
  });

  it("050: moves Postgres with its pooler, switching the workers' direct settings too", async () => {
    const w = await moveWorld({ step: "deployed", pooler: true });
    await runMove(w.deps, { plan: w.plan, services: w.services });

    expect(w.servers.data.data.get("db")).toBe("rows of the shop");
    // The web process and cron reach the pooler beside the new copy, on its server's address.
    expect(w.env.after).toContain(`app_runtime:${w.passwords.runtime}@${w.dataAddress}:6432/app`);
    expect(w.servers.app.env).toBe(w.env.after);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(w.env.after);
    // The workers' and the release's own settings follow PostgreSQL itself, here and in GitHub.
    expect(w.workers.after).toContain(
      `app_runtime:${w.passwords.runtime}@${w.dataAddress}:5432/app`,
    );
    expect(w.servers.app.workers).toBe(w.workers.after);
    expect(w.github.secrets.get("OPSCREW_WORKER_DB_ENV")).toBe(w.workers.after);
    expect(w.servers.app.release).toBe(w.release.after);

    const [window] = w.handler.requests;
    expect(window?.details).toContain(
      "and the release command's settings (/srv/apps/shop/release.db.env on the app's server, and the GitHub secret OPSCREW_RELEASE_DB_ENV); and the workers' settings (/srv/apps/shop/worker.db.env on the app's server, and the GitHub secret OPSCREW_WORKER_DB_ENV).",
    );
    const text = `${window?.details}\n${JSON.stringify(w.deps.audit.entries)}\n${w.deps.reporter.text()}`;
    for (const password of [w.passwords.db, w.passwords.owner, w.passwords.runtime]) {
      expect(text).not.toContain(password);
    }
  });

  it("050: puts the workers' settings back with the app's when the window fails", async () => {
    const w = await moveWorld({ step: "deployed", pooler: true, grafana: true });
    w.servers.app.fail = /^bash -s$/;
    await expect(runMove(w.deps, { plan: w.plan, services: w.services })).rejects.toThrow();
    expect(w.servers.app.env?.replace(/\n+$/, "\n")).toBe(w.env.before);
    expect(w.servers.app.workers).toBe(w.workers.before);
    expect(w.github.secrets.get("OPSCREW_WORKER_DB_ENV")).toBe(w.workers.before);
  });

  it("047: puts the release's settings back with the app's when the window fails", async () => {
    const w = await moveWorld({ step: "deployed", logins: true, grafana: true });
    // Grafana Alloy's masking file can't be rewritten after the settings were switched.
    w.servers.app.fail = /^bash -s$/;
    await expect(runMove(w.deps, { plan: w.plan, services: w.services })).rejects.toThrow();
    expect(w.servers.app.env?.replace(/\n+$/, "\n")).toBe(w.env.before);
    expect(w.servers.app.release).toBe(w.release.before);
    expect(w.github.secrets.get("OPSCREW_RELEASE_DB_ENV")).toBe(w.release.before);
  });

  it("starts Valkey empty on its new server, copying nothing", async () => {
    const w = await moveWorld({ service: "cache", step: "deployed" });
    const plan = await runMove(w.deps, { plan: w.plan, services: w.services });

    expect(plan.move?.step).toBe("switched");
    expect(plan.move?.sizeBytes).toBeUndefined();
    expect(w.servers.app.env).toBe(w.env.after);
    expect(w.env.after).toContain(`@${w.dataAddress}:6379`);
    expect(w.servers.app.running.has("cache")).toBe(false);
    expect(w.servers.data.calls.some((c) => /pg_|DROP/.test(c))).toBe(false);
    expect(w.handler.requests[0]?.details).toContain("cache starts empty on server data");
  });

  describe("a failure in the window puts the app back on the old copy", () => {
    const steps: {
      step: string;
      on: "app" | "data" | "scp" | "settings" | "github";
      fail?: RegExp;
    }[] = [
      { step: "stopping the app", on: "app", fail: /docker compose stop app/ },
      { step: "the dump", on: "app", fail: /pg_dump/ },
      { step: "the copy", on: "scp" },
      { step: "checking the copy", on: "data", fail: /pg_restore --list/ },
      { step: "emptying the new database", on: "data", fail: /DROP DATABASE/ },
      { step: "the restore", on: "data", fail: /pg_restore -U app/ },
      { step: "writing the app's settings", on: "settings" },
      { step: "storing the settings in GitHub", on: "github" },
    ];
    it.each(steps)("$step", async ({ on, fail }) => {
      const w = await moveWorld({ step: "deployed" });
      if (on === "scp") w.scp.fail = true;
      else if (on === "settings") {
        // Only the new settings fail to write; putting the old ones back works.
        const server = w.servers.app;
        const run = server.run.bind(server);
        server.run = async (command, options) =>
          options?.input === w.env.after
            ? { exitCode: 1, stdout: "", stderr: "No space left on device" }
            : run(command, options);
      } else if (on === "github") {
        const set = w.github.setActionsSecret.bind(w.github);
        w.github.setActionsSecret = async (owner, repo, name, value) => {
          if (value === w.env.after) throw new Error("GitHub refused the secret");
          await set(owner, repo, name, value);
        };
      } else {
        w.servers[on].fail = fail;
      }

      const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({
        message: expect.stringMatching(
          /^The maintenance window failed: .+\. The app runs again on the old copy of db on the app's server; the new copy on server data is not used\.$/,
        ),
        hint: expect.stringContaining(
          "Then run `opscrew provision` again: it repeats the maintenance window.",
        ),
      });
      backOnOldCopy(w);
      expect(w.servers.app.data.get("db")).toBe("rows of the shop");
      expect((await planOnDisk(w)).move?.step).toBe("deployed");
      expect(w.deps.audit.entries).toContainEqual(
        expect.objectContaining({ action: "maintenance window", decision: "refused" }),
      );
    });
  });

  it("only goes forward once the app has started on the new copy", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.servers.app.fail = /wget/;
    const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      message: expect.stringMatching(
        /^The maintenance window failed: .+\. The app's settings use db on server data, where its data was copied, so OpsCrew does not go back to the old copy\.$/,
      ),
      hint: expect.stringContaining("Then run `opscrew provision` again: it finishes the switch."),
    });
    // The settings and the new copy stay; the old copy runs on, untouched.
    expect(w.servers.app.env).toBe(w.env.after);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(w.env.after);
    expect(w.servers.data.data.get("db")).toBe("rows of the shop");
    expect(w.servers.app.running.has("db")).toBe(true);
    expect(w.github.variables.get(CHECK_PAUSED_VARIABLE)).toBeUndefined();
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
    expect((await planOnDisk(w)).move?.step).toBe("deployed");
  });

  it("goes back to the old copy when the app started again during the window", async () => {
    const w = await moveWorld({ step: "deployed" });
    // A deploy (or someone on the server) starts the app while the copy is restored.
    const data = w.servers.data;
    const run = data.run.bind(data);
    data.run = async (command, options) => {
      if (command.includes("pg_restore -U app")) w.servers.app.running.add("app");
      return run(command, options);
    };
    const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      message: expect.stringContaining(
        "The maintenance window failed: shop started again on the app's server during the window",
      ),
    });
    expect(w.servers.app.calls.some((c) => c.includes("app.env.opscrew"))).toBe(false);
    backOnOldCopy(w);
  });

  it("records nothing and keeps the old copy running when app.env changed before the switch is recorded", async () => {
    const w = await moveWorld({ step: "deployed" });
    const server = w.servers.app;
    const run = server.run.bind(server);
    server.run = async (command, options) => {
      const result = await run(command, options);
      // Something writes the old settings back while the app comes up.
      if (command.includes("wget")) server.env = w.env.before;
      return result;
    };
    const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      message:
        "The app answers, but its settings (app.env) on the app's server no longer use db on server data: something wrote them during the window. OpsCrew recorded nothing and keeps the old copy running.",
    });
    expect(w.servers.app.running.has("db")).toBe(true);
    // The secret follows the server's settings again.
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(w.env.before);
    expect((await planOnDisk(w)).move?.step).toBe("deployed");
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();

    // When even that fails, the error says the secret and the server may disagree.
    const again = await moveWorld({ step: "deployed" });
    const runAgain = again.servers.app.run.bind(again.servers.app);
    again.servers.app.run = async (command, options) => {
      const result = await runAgain(command, options);
      if (command.includes("wget")) again.servers.app.env = again.env.before;
      return result;
    };
    const set = again.github.setActionsSecret.bind(again.github);
    again.github.setActionsSecret = async (owner, repo, name, value) => {
      if (value === again.env.before) throw new Error("GitHub is down");
      await set(owner, repo, name, value);
    };
    const failed = await runMove(again.deps, { plan: again.plan, services: again.services }).catch(
      (e: unknown) => e,
    );
    expect(failed).toMatchObject({
      message: expect.stringContaining(
        "OpsCrew could not store them in the GitHub secret OPSCREW_APP_ENV either (unexpected error), so the secret and the server may disagree.",
      ),
    });
  });

  it("changes nothing at switched when app.env uses the old copy again: both copies may hold writes", async () => {
    const w = await moveWorld({ step: "switched" });
    // The world's app.env uses the old copy, as a deploy of the old settings would leave it.
    const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "db moved to server data, but the app's settings (app.env) on the app's server use its old copy on the app's server again: both copies may now hold writes the other lacks, so OpsCrew changes nothing.",
      hint: "To keep db on server data, put the app's settings back on it (a deploy writes them from the GitHub secret OPSCREW_APP_ENV, which holds its address), then run `opscrew provision` again.",
    });
    expect(w.servers.app.calls).toEqual(["cat /srv/apps/shop/app.env"]);
    expect(w.servers.data.calls).toEqual([]);
    expect(w.handler.requests).toEqual([]);
    expect((await planOnDisk(w)).move?.step).toBe("switched");
  });

  it("clears a deploy pause an interrupted window left once the app answers on the new copy", async () => {
    const w = await moveWorld({ step: "switched" });
    w.servers.app.env = w.env.after;
    const staging = { "shop/staging": { reason: "move", since: "2026-10-11T10:00:00.000Z" } };
    w.github.variables.set(
      DEPLOY_PAUSED_VARIABLE,
      JSON.stringify({
        ...staging,
        "shop/prod": { reason: "move", since: "2026-10-11T11:00:00Z" },
      }),
    );
    await runMove(w.deps, { plan: w.plan, services: w.services });
    expect(JSON.parse(w.github.variables.get(DEPLOY_PAUSED_VARIABLE) ?? "")).toEqual(staging);
    expect(w.deps.audit.entries.map((e) => e.action)).toContain("resume the deploys of shop/prod");
  });

  it("never clears a rollback's pause of the environment", async () => {
    const w = await moveWorld({ step: "switched" });
    w.servers.app.env = w.env.after;
    const pinned = JSON.stringify({
      "shop/prod": {
        reason: "rollback",
        since: "2026-10-11T11:00:00.000Z",
        image: `sha256:${"ab".repeat(32)}`,
        commit: "c".repeat(40),
      },
    });
    w.github.variables.set(DEPLOY_PAUSED_VARIABLE, pinned);
    await runMove(w.deps, { plan: w.plan, services: w.services });
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBe(pinned);
    expect(w.deps.audit.entries.map((e) => e.action)).not.toContain(
      "resume the deploys of shop/prod",
    );
  });

  describe("a change that fails half way is undone too", () => {
    it("app.env written, then the connection lost", async () => {
      const w = await moveWorld({ step: "deployed" });
      const server = w.servers.app;
      const run = server.run.bind(server);
      server.run = async (command, options) => {
        const result = await run(command, options);
        return command.includes("app.env.opscrew") && options?.input === w.env.after
          ? { exitCode: 255, stdout: "", stderr: "Connection reset" }
          : result;
      };
      await expect(runMove(w.deps, { plan: w.plan, services: w.services })).rejects.toThrow(
        /^The maintenance window failed/,
      );
      backOnOldCopy(w);
    });

    it("the secret stored, then GitHub's answer lost", async () => {
      const w = await moveWorld({ step: "deployed" });
      const set = w.github.setActionsSecret.bind(w.github);
      w.github.setActionsSecret = async (owner, repo, name, value) => {
        await set(owner, repo, name, value);
        if (value === w.env.after) throw new Error("socket hang up");
      };
      await expect(runMove(w.deps, { plan: w.plan, services: w.services })).rejects.toThrow(
        /^The maintenance window failed/,
      );
      backOnOldCopy(w);
    });
  });

  it("keeps the new settings when the secret can't be put back, for the next provision to go on", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.github.setActionsSecret = async () => {
      throw new Error("GitHub is down");
    };
    const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      message: expect.stringContaining(
        "OpsCrew could not put the GitHub secret with the app's settings back: unexpected error. The app's settings on its server stay on db's copy on server data",
      ),
      hint: "Run `opscrew provision` again: it finishes the move on the new copy.",
    });
    expect(w.servers.app.env).toBe(w.env.after);
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
    expect((await planOnDisk(w)).move?.step).toBe("deployed");
  });

  describe("the app's deploys during the window", () => {
    it("waits for a deploy that runs before it stops the app", async () => {
      const w = await moveWorld({ step: "deployed" });
      w.github.workflowRuns = [deployRun("in_progress")];
      // The first sleep is the wait before the first look; the run ends during the second.
      let sleeps = 0;
      w.services.sleep = async () => {
        sleeps += 1;
        if (sleeps === 2) w.github.workflowRuns = [deployRun("completed")];
      };
      const stopped = whenRun(w, /docker compose stop app$/);
      const plan = await runMove(w.deps, { plan: w.plan, services: w.services });
      expect(plan.move?.step).toBe("switched");
      expect(stopped.runs).toEqual(["completed"]);
      expect(stopped.paused).toContain('"shop/prod"');
      expect(w.deps.reporter.text()).toContain("Waiting for the running deploy of shop to end");
    });

    it("stops without a change when a deploy still runs after 30 minutes, deploys resumed", async () => {
      const w = await moveWorld({ step: "deployed" });
      w.github.workflowRuns = [deployRun("queued")];
      const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({
        code: "COMMAND_FAILED",
        message:
          "A deploy of shop (opscrew-deploy.yml) still runs after 30 minutes, so the maintenance window did not start. Nothing was changed on the servers.",
      });
      expect(w.servers.app.running.has("app")).toBe(true);
      expect(w.servers.app.calls.some((c) => c.endsWith("docker compose stop app"))).toBe(false);
      expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
      expect(w.github.variables.get(CHECK_PAUSED_VARIABLE)).toBeUndefined();
      expect(w.deps.audit.entries.map((e) => e.action)).toEqual(
        expect.arrayContaining([
          "pause the deploys of shop/prod",
          "resume the deploys of shop/prod",
        ]),
      );
    });

    it("keeps other environments' pauses", async () => {
      const w = await moveWorld({ step: "deployed" });
      const staging = { "shop/staging": { reason: "move", since: "2026-10-11T10:00:00.000Z" } };
      w.github.variables.set(DEPLOY_PAUSED_VARIABLE, JSON.stringify(staging));
      await runMove(w.deps, { plan: w.plan, services: w.services });
      expect(JSON.parse(w.github.variables.get(DEPLOY_PAUSED_VARIABLE) ?? "")).toEqual(staging);
    });
  });

  it("finishes the switch of a move recorded as switched whose app does not answer", async () => {
    const w = await moveWorld({ step: "switched" });
    w.servers.data.data.set("db", "rows of the shop");
    w.servers.app.env = w.env.after;
    w.servers.app.running.delete("app");
    const plan = await runMove(w.deps, { plan: w.plan, services: w.services });
    expect(plan.move?.step).toBe("switched");
    expect(w.servers.app.running.has("app")).toBe(true);
    expect(w.servers.app.running.has("db")).toBe(false);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(w.env.after);
    expect(w.servers.data.calls.some((c) => /DROP|pg_restore/.test(c))).toBe(false);
  });

  it("finishes a window that stopped after switching the app's settings, without copying again", async () => {
    const w = await moveWorld({ step: "deployed" });
    // An earlier run copied the data, switched app.env and was stopped before the app started.
    w.servers.data.data.set("db", "rows of the shop");
    w.servers.app.env = w.env.after;
    w.servers.app.running.delete("app");

    const plan = await runMove(w.deps, { plan: w.plan, services: w.services });
    expect(plan.move?.step).toBe("switched");
    expect(w.servers.app.running.has("app")).toBe(true);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(w.env.after);
    expect(w.servers.app.calls.some((c) => c.includes("pg_dump"))).toBe(false);
    expect(w.servers.data.calls.some((c) => c.includes("pg_restore"))).toBe(false);
    expect(w.handler.requests[0]?.title).toBe(
      "Maintenance window: finish moving db to server data and start shop against it",
    );
  });

  describe("a window that stopped after the switch of the settings only goes forward", () => {
    /** An earlier run copied the data, switched app.env and was stopped before the app started. */
    async function interrupted() {
      const w = await moveWorld({ step: "deployed" });
      w.servers.data.data.set("db", "rows of the shop");
      w.servers.app.env = w.env.after;
      w.servers.app.running.delete("app");
      return w;
    }

    it("writes nothing when the window is refused", async () => {
      const w = await interrupted();
      w.answers.approve = false;
      const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ code: "APPROVAL_REFUSED" });
      expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(w.env.before);
      expect(w.github.variables.size).toBe(0);
      expect(w.servers.app.env).toBe(w.env.after);
      expect((await planOnDisk(w)).move?.step).toBe("deployed");
    });

    it("keeps the new settings and the new copy when the app does not come up", async () => {
      const w = await interrupted();
      w.servers.app.fail = /wget/;
      const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({
        message: expect.stringMatching(
          /^The maintenance window failed: .+\. The app's settings use db on server data, where its data was copied, so OpsCrew does not go back to the old copy\.$/,
        ),
        hint: expect.stringContaining(
          "Then run `opscrew provision` again: it finishes the switch.",
        ),
      });
      expect(w.servers.app.env).toBe(w.env.after);
      expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(w.env.after);
      expect(w.servers.data.data.get("db")).toBe("rows of the shop");
      expect(w.servers.data.calls.some((c) => /DROP|pg_restore|rm -f/.test(c))).toBe(false);
      expect(w.servers.app.calls.some((c) => c.includes("app.env.opscrew"))).toBe(false);
      expect(w.github.variables.get(CHECK_PAUSED_VARIABLE)).toBeUndefined();
      expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
      expect((await planOnDisk(w)).move?.step).toBe("deployed");
    });
  });

  it("refuses a copy when app.env doesn't hold the database's address as OpsCrew writes it", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.servers.app.env = "DATABASE_URL=postgresql://someone:else@elsewhere:5432/app\n";
    const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "The app's settings (app.env) on the app's server don't hold db's address as OpsCrew writes it, so OpsCrew can't point the app at its copy on server data. Nothing was changed.",
    });
    expect(w.handler.requests).toEqual([]);
    expect(w.servers.app.calls).toEqual([
      expect.stringContaining(".maintenance"),
      "cat /srv/apps/shop/app.env",
    ]);
    expect(w.servers.data.calls).toEqual([]);
  });

  it("rewrites Grafana Alloy's masking file with the app's settings, and again when they go back", async () => {
    const w = await moveWorld({ step: "deployed", grafana: true });
    await runMove(w.deps, { plan: w.plan, services: w.services });
    expect(w.servers.app.masks).toEqual([w.env.after]);
    expect(w.handler.requests[0]?.details).toContain(
      "Grafana Alloy's masking file (/srv/apps/shop/mask.re) is rewritten from the new app.env.",
    );

    const failed = await moveWorld({ step: "deployed", grafana: true });
    const set = failed.github.setActionsSecret.bind(failed.github);
    failed.github.setActionsSecret = async (owner, repo, name, value) => {
      if (value === failed.env.after) throw new Error("GitHub refused the secret");
      await set(owner, repo, name, value);
    };
    await runMove(failed.deps, { plan: failed.plan, services: failed.services }).catch(() => {});
    expect(failed.servers.app.masks).toEqual([failed.env.after, failed.env.before]);
  });

  it("creates OpsCrew's agent again after the app's settings change, and again when they go back", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.servers.app.agent = true;
    await runMove(w.deps, { plan: w.plan, services: w.services });
    expect(w.servers.app.agentEnvs).toEqual([w.env.after]);
    expect(w.handler.requests[0]?.details).toContain(
      "Where the app's server runs OpsCrew's agent for the dashboard (its compose.yaml there says so), the agent is created again with the new app.env, so it masks its values: docker compose up -d --no-deps --force-recreate opscrew-agent-proxy opscrew-agent",
    );
    // Where the server's compose.yaml runs the agent, as the deploy last copied it there.
    const reload = w.servers.app.calls.find((call) => call.includes("--force-recreate"));
    expect(reload).toBe(`cd /srv/apps/shop && ${agentReload(["exit 1"]).join("\n")}`);

    const failed = await moveWorld({ step: "deployed" });
    failed.servers.app.agent = true;
    const set = failed.github.setActionsSecret.bind(failed.github);
    failed.github.setActionsSecret = async (owner, repo, name, value) => {
      if (value === failed.env.after) throw new Error("GitHub refused the secret");
      await set(owner, repo, name, value);
    };
    await runMove(failed.deps, { plan: failed.plan, services: failed.services }).catch(() => {});
    expect(failed.servers.app.agentEnvs).toEqual([failed.env.after, failed.env.before]);
  });

  it("only warns when OpsCrew's agent doesn't start again, and the window goes on", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.servers.app.fail = /--force-recreate opscrew-agent-proxy opscrew-agent/;
    const plan = await runMove(w.deps, { plan: w.plan, services: w.services });
    expect(plan.move?.step).toBe("switched");
    expect(w.servers.app.running.has("app")).toBe(true);
    expect(w.deps.reporter.lines.filter((line) => line.level === "warn")).toContainEqual(
      expect.objectContaining({
        message:
          "OpsCrew's agent for the dashboard did not start again on the app's server after the app's settings changed: something broke, so the dashboard can't show the app's logs and status until the next deploy starts it.",
      }),
    );
  });

  it("rewrites the masking file with self-hosted monitoring on and Grafana Cloud off, and says so", async () => {
    const w = await moveWorld({ step: "deployed" });
    const plan = DeployPlanSchema.parse({
      ...w.plan,
      observability: {
        ...w.plan.observability,
        monitoring: {
          enabled: true,
          where: { kind: "app" },
          versions: MONITORING_VERSIONS,
          retention: { metricsDays: 15, logsDays: 7, metricsMaxGb: 10 },
          memoryMb: { ...ADDON_MEMORY_DEFAULTS.monitoring },
        },
      },
    });
    await runMove(w.deps, { plan, services: w.services });
    expect(w.servers.app.masks).toEqual([w.env.after]);
    expect(w.handler.requests[0]?.details).toContain(
      "Grafana Alloy's masking file (/srv/apps/shop/mask.re) is rewritten from the new app.env.",
    );

    // Without either, nothing masks the logs: the window neither rewrites nor names it.
    const plain = await moveWorld({ step: "deployed" });
    await runMove(plain.deps, { plan: plain.plan, services: plain.services });
    expect(plain.servers.app.masks).toEqual([]);
    expect(plain.handler.requests[0]?.details).not.toContain("mask.re");
  });

  it("keeps the app stopped on its old settings when the masking file can't follow them back", async () => {
    const w = await moveWorld({ step: "deployed", grafana: true });
    const set = w.github.setActionsSecret.bind(w.github);
    w.github.setActionsSecret = async (owner, repo, name, value) => {
      if (value === w.env.after) throw new Error("GitHub refused the secret");
      await set(owner, repo, name, value);
    };
    const server = w.servers.app;
    const run = server.run.bind(server);
    server.run = async (command, options) =>
      command === "bash -s" && server.env === w.env.before
        ? { exitCode: 1, stdout: "", stderr: "No space left on device" }
        : run(command, options);
    const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      message: expect.stringContaining(
        "The app's settings are back on the old copy of db on the app's server, but OpsCrew could not rewrite Grafana Alloy's masking file for them",
      ),
      hint: "Run `opscrew provision` again: it starts the app on the old copy and repeats the maintenance window.",
    });
    expect(server.env).toBe(w.env.before);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(w.env.before);
    expect(server.running.has("app")).toBe(false);
  });

  it("starts the app on the old copy first after a window that stopped before the switch", async () => {
    const w = await moveWorld({ step: "deployed" });
    // An earlier run stopped the app and was interrupted during the copy.
    w.servers.app.running.delete("app");
    w.servers.data.data.set("db", "half a copy");
    w.answers.approve = false;

    // Refused this time: the app runs again on the old copy, and nothing else changed.
    const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(w.servers.app.running.has("app")).toBe(true);
    expect(w.servers.app.env?.replace(/\n+$/, "\n")).toBe(w.env.before);
    expect(w.deps.reporter.text()).toContain(
      "An earlier run stopped during the maintenance window, before the app's settings were switched. OpsCrew starts the app on the old copy again first",
    );
    expect((await planOnDisk(w)).move?.step).toBe("deployed");

    // Approved at the next run: the window is repeated from a fresh dump.
    w.answers.approve = true;
    const plan = await runMove(w.deps, { plan: await planOnDisk(w), services: w.services });
    expect(plan.move?.step).toBe("switched");
    expect(w.servers.data.data.get("db")).toBe("rows of the shop");
  });

  describe("an app that is closed for maintenance (107)", () => {
    const refusal = {
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("closed for maintenance"),
      hint: expect.stringContaining("opscrew maintenance off"),
    };
    /** A closed app: its web, workers and cron are stopped, as after an interrupted window. */
    async function closed(step: "deployed" | "switched", settings: "before" | "after") {
      const w = await moveWorld({ step });
      w.servers.app.env = w.env[settings];
      w.servers.app.running.delete("app");
      w.servers.app.closed = true;
      return w;
    }

    it.each([
      ["before its window", "deployed", "before"],
      ["when a window switched the settings already", "deployed", "after"],
      ["when the switch is recorded already", "switched", "after"],
    ] as const)("starts nothing and asks nothing %s", async (_when, step, settings) => {
      const w = await closed(step, settings);
      const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject(refusal);
      expect(w.servers.app.running.has("app")).toBe(false);
      expect(w.handler.requests).toEqual([]);
      expect(w.github.variables.size).toBe(0);
      expect(w.servers.app.env).toBe(w.env[settings]);
      expect((await planOnDisk(w)).move?.step).toBe(step);
    });

    it.each(["before", "after"] as const)(
      "changes nothing when it was closed while the window waited for its approval, the settings as %s the switch",
      async (settings) => {
        const w = await moveWorld({ step: "deployed" });
        w.servers.app.env = w.env[settings];
        w.answers.onAsk = () => {
          w.servers.app.closed = true;
        };
        const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
          (e: unknown) => e,
        );
        expect(error).toMatchObject(refusal);
        expect(w.handler.requests).toHaveLength(1);
        expect(w.servers.app.calls.some((c) => /docker compose (stop|up)/.test(c))).toBe(false);
        expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
        expect(w.github.variables.get(CHECK_PAUSED_VARIABLE)).toBeUndefined();
      },
    );

    it("goes back without starting it when it was closed during the window", async () => {
      const w = await moveWorld({ step: "deployed" });
      const { app } = w.servers;
      const run = app.run.bind(app);
      app.run = async (command, options) => {
        const result = await run(command, options);
        if (command.includes("docker compose stop app")) app.closed = true;
        return result;
      };
      const error = (await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
        (e: unknown) => e,
      )) as OpsCrewError;
      expect(error.message).toContain("The maintenance window failed");
      expect(error.message).toContain("still closed for maintenance");
      expect(error.message).not.toContain("runs again");
      expect(error.hint).toContain("opscrew maintenance off");
      expect(app.running.has("app")).toBe(false);
      expect(app.running.has("db")).toBe(true);
      expect(app.env).toBe(`${w.env.before}\n`);
      expect((await planOnDisk(w)).move?.step).toBe("deployed");
    });
  });

  describe("an app that closes, or a server that doesn't say so, right before a start (107)", () => {
    /** Runs `then` on the app's server after its first command that matches `when`. */
    function after(w: Awaited<ReturnType<typeof moveWorld>>, when: RegExp, then: () => void) {
      const { app } = w.servers;
      const run = app.run.bind(app);
      let armed = true;
      app.run = async (command, options) => {
        const result = await run(command, options);
        if (armed && when.test(command)) {
          armed = false;
          then();
        }
        return result;
      };
    }
    const failed = async (w: Awaited<ReturnType<typeof moveWorld>>) =>
      (await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
        (e: unknown) => e,
      )) as OpsCrewError;
    const LOOK = /OPSCREW-CLOSED-PRESENT/;

    it("goes back, closed, when it closes after the last look", async () => {
      const w = await moveWorld({ step: "deployed" });
      const { app } = w.servers;
      after(w, /cat > \/srv\/apps\/shop\/app\.env/, () => {
        app.closed = true;
      });
      const error = await failed(w);
      expect(error.message).toContain("still closed for maintenance");
      expect(error.message).not.toContain("does not go back");
      expect(error.hint).toContain("opscrew maintenance off");
      expect(app.running.has("app")).toBe(false);
      expect(app.env?.trimEnd()).toBe(w.env.before.trimEnd());
      expect((await planOnDisk(w)).move?.step).toBe("deployed");
    });

    it("stays closed when it closes while a failed window goes back", async () => {
      const w = await moveWorld({ step: "deployed" });
      const { app } = w.servers;
      w.servers.data.fail = /pg_restore/;
      after(w, /docker compose stop app/, () => {
        let looks = 0;
        const run = app.run.bind(app);
        app.run = async (command, options) => {
          const result = await run(command, options);
          if (LOOK.test(command) && ++looks === 1) app.closed = true;
          return result;
        };
      });
      const error = await failed(w);
      expect(error.message).toContain("still closed for maintenance");
      expect(error.message).not.toContain("runs again");
      expect(app.running.has("app")).toBe(false);
    });

    it("does not finish an interrupted window's switch, and says how it opens", async () => {
      const w = await moveWorld({ step: "deployed" });
      const { app } = w.servers;
      app.env = w.env.after;
      app.running.delete("app");
      w.answers.onAsk = () =>
        after(w, LOOK, () => {
          app.closed = true;
        });
      const error = await failed(w);
      expect(error.message).toContain("closed for maintenance");
      expect(error.hint).toContain("opscrew maintenance off");
      expect(app.running.has("app")).toBe(false);
      expect(app.env).toBe(w.env.after);
    });

    it("does not start it on the old copy before a repeated window", async () => {
      const w = await moveWorld({ step: "deployed" });
      const { app } = w.servers;
      app.running.delete("app");
      after(w, /ps --status running/, () => {
        app.closed = true;
      });
      expect(await failed(w)).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("closed for maintenance"),
        hint: expect.stringContaining("opscrew maintenance off"),
      });
      expect(app.running.has("app")).toBe(false);
      expect(w.handler.requests).toEqual([]);
    });

    it("begins no window when the server doesn't say whether it is closed", async () => {
      const w = await moveWorld({ step: "deployed" });
      w.servers.app.fail = LOOK;
      const error = await failed(w);
      expect(error.message).toContain("did not say whether the app is closed for maintenance");
      expect(error.message).toContain("Nothing was changed");
      expect(w.handler.requests).toEqual([]);
      expect(w.servers.app.running.has("app")).toBe(true);
    });

    it("fails the window when the server doesn't say so before the switch, and goes back", async () => {
      const w = await moveWorld({ step: "deployed" });
      const { app } = w.servers;
      after(w, /docker compose stop app/, () => {
        app.fail = LOOK;
      });
      const error = await failed(w);
      expect(error.message).toContain("did not say whether the app is closed for maintenance");
      expect(error.message).toContain("runs again on the old copy");
      expect(app.running.has("app")).toBe(true);
      expect(app.env?.trimEnd()).toBe(w.env.before.trimEnd());
    });

    it("asks again after a missed answer", async () => {
      const w = await moveWorld({ step: "deployed" });
      const { app } = w.servers;
      const run = app.run.bind(app);
      let missed = 0;
      app.run = async (command, options) => {
        if (LOOK.test(command) && missed < 2) {
          missed++;
          throw new Error("ssh: connection timed out");
        }
        return run(command, options);
      };
      const plan = await runMove(w.deps, { plan: w.plan, services: w.services });
      expect(plan.move?.step).toBe("switched");
      expect(missed).toBe(2);
    });
  });

  it("changes nothing while the last deploy decrypted other values than this checkout knows (116)", async () => {
    // A plan without the setting: an older checkout, or no deploy ran since the setting went.
    const w = await moveWorld({ step: "deployed" });
    w.servers.app.encryptedNames = "STRIPE_SECRET_KEY\n";
    const before = new Map(w.github.secrets);
    const env = w.servers.app.env;
    await expect(runMove(w.deps, { plan: w.plan, services: w.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("has no environment.encryptedEnvFile"),
    });
    // The file here has other names than the last deploy decrypted.
    const plan = DeployPlanSchema.parse({
      ...w.plan,
      environment: { ...w.plan.environment, runner: "server", encryptedEnvFile: ".env.production" },
    });
    await writeFile(
      join(w.deps.paths.root, ".env.production"),
      sopsDotenv({ SENDGRID_KEY: sopsValue("move-names") }),
    );
    await expect(runMove(w.deps, { plan, services: w.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("(STRIPE_SECRET_KEY is gone)"),
    });
    expect(w.handler.requests).toEqual([]);
    expect(w.github.secrets).toEqual(before);
    expect(w.servers.app.env).toBe(env);
  });

  it("lets provision go on when the encrypted file's setting changed during a move (116)", async () => {
    // Taken away: the server still has the names, the plan no setting.
    const gone = await moveWorld({ step: "deployed" });
    gone.servers.app.encryptedNames = "STRIPE_SECRET_KEY\n";
    expect(await recordSwitchedMove(gone.deps, gone.plan, gone.services)).toEqual(gone.plan);
    gone.servers.app.env = gone.env.after;
    const recorded = await recordSwitchedMove(gone.deps, gone.plan, gone.services);
    expect(recorded.move?.step).toBe("switched");

    // Turned on: no deploy wrote the names yet.
    const on = await moveWorld({ step: "deployed" });
    const plan = DeployPlanSchema.parse({
      ...on.plan,
      environment: {
        ...on.plan.environment,
        runner: "server",
        encryptedEnvFile: ".env.production",
      },
    });
    expect(await recordSwitchedMove(on.deps, plan, on.services)).toEqual(plan);

    // Once switched, with the app up, nothing goes to the Git host, so the names don't matter.
    const switched = await moveWorld({ step: "switched" });
    switched.servers.app.env = switched.env.after;
    switched.servers.app.encryptedNames = "STRIPE_SECRET_KEY\n";
    const { plan: same, services } = switched;
    expect(await runMove(switched.deps, { plan: same, services })).toEqual(same);
  });

  it("asks for the setting back, never for a deploy, when it finishes a switch (116)", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.servers.data.data.set("db", "rows of the shop");
    w.servers.app.env = w.env.after;
    w.servers.app.running.delete("app");
    w.servers.app.encryptedNames = "STRIPE_SECRET_KEY\n";
    const before = new Map(w.github.secrets);
    await expect(runMove(w.deps, { plan: w.plan, services: w.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining(
        "put it and its file back until the move of db is finished, and don't deploy before that",
      ),
    });
    expect(w.handler.requests).toEqual([]);
    expect(w.github.secrets).toEqual(before);
  });

  it("only says what is left once switched", async () => {
    const w = await moveWorld({ step: "switched" });
    w.servers.app.env = w.env.after;
    const plan = await runMove(w.deps, { plan: w.plan, services: w.services });
    expect(plan).toEqual(w.plan);
    // Only the app's settings and the health check, to see that it answers on the new copy.
    expect(w.servers.app.calls).toEqual([
      "cat /srv/apps/shop/app.env",
      expect.stringContaining("wget"),
    ]);
    expect(w.handler.requests).toEqual([]);
    expect(w.deps.reporter.text()).toContain(
      "Run `opscrew provision --finish-move` to delete it, after you type db.",
    );
  });

  it("refuses to copy between servers whose SSH ports differ, before any change", async () => {
    const w = await moveWorld({ step: "deployed", dataPort: 2222 });
    const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("but theirs differ (22 and 2222). Nothing was changed."),
    });
    expect(w.handler.requests).toEqual([]);
    expect(w.servers.app.running.has("app")).toBe(true);
  });

  it("moves a database for a no-web plan using waitAppReady and 'its process check' (FR-6812)", async () => {
    const w = await moveWorld({ step: "deployed" });
    const { port: _port, healthPath: _healthPath, ...appRest } = w.plan.app;
    const noWeb = DeployPlanSchema.parse({
      ...w.plan,
      app: { ...appRest, healthCheck: { kind: "command", command: "python -m bot.health" } },
      deploy: { ...w.plan.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false, www: false },
      security: { ...w.plan.security, httpAllowedFrom: "any" },
    });
    const baseRun = w.servers.app.run.bind(w.servers.app);
    w.servers.app.run = async (command, options) => {
      if (command.includes("docker inspect")) {
        w.servers.app.calls.push(command);
        return {
          exitCode: 0,
          stdout: w.servers.app.running.has("app")
            ? "running false 0 healthy\n"
            : "exited false 1 \n",
          stderr: "",
        };
      }
      return baseRun(command, options);
    };

    const plan = await runMove(w.deps, { plan: noWeb, services: w.services });
    expect(plan.move?.step).toBe("switched");
    expect(w.handler.requests[0]?.details).toContain("its process check");
    expect(w.handler.requests[0]?.details).not.toContain("http://app:");
    expect(w.servers.app.calls.some((c) => c.includes("docker inspect"))).toBe(true);
    expect(w.servers.app.calls.some((c) => c.includes("wget"))).toBe(false);

    // At step "switched", runMove checks isAppReady (docker inspect), never wget.
    w.servers.app.calls.length = 0;
    const done = await runMove(w.deps, { plan, services: w.services });
    expect(done).toEqual(plan);
    expect(w.servers.app.calls).toEqual([
      "cat /srv/apps/shop/app.env",
      expect.stringContaining("docker inspect"),
    ]);
  });
});

/** `plan` with a copy of the web process, or of the worker `mailer`, on the server `data`. */
function withCopy(plan: DeployPlan, kind: "web" | "worker"): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, ...(kind === "web" ? { servers: ["data"] } : {}) },
    processes: {
      ...plan.processes,
      workers:
        kind === "worker"
          ? [{ name: "mailer", command: "node mailer.js", source: "user", servers: ["data"] }]
          : plan.processes.workers,
    },
  });
}

describe("a service's move while the app has copies on other servers (100, decision 11)", () => {
  const refused = {
    code: "PHASE_PRECONDITION",
    message:
      "shop also runs on server data, and moving db to server data stops the app on its own server only: the copies there would keep writing while the data is copied, and those writes would be lost. Nothing was changed.",
    hint: "Scale back to one server: in opscrew/plan.yaml, remove app.servers, each worker's servers, scaling.autoscale and scaling.workerAutoscale, and take each server that then runs nothing out of servers. Run `opscrew design`, then `opscrew provision`, merge its pull request and wait for the deploy to succeed. Then run `opscrew provision` again; add the copies back after the move.",
  };

  it.each(["web", "worker"] as const)("does not start with a %s copy", async (kind) => {
    const w = await moveWorld({ step: "started" });
    await expect(requireMovable(w.deps, withCopy(w.plan, kind))).rejects.toMatchObject(refused);
    await requireMovable(w.deps, w.plan);
    expect(w.servers.app.calls).toEqual([]);
    // Further on, runMove decides: it may have to start the app, or finish the switch, first.
    const later = await moveWorld({ step: "deployed" });
    await requireMovable(later.deps, withCopy(later.plan, kind));
  });

  const atWindow = {
    ...refused,
    message: refused.message.replace(
      "Nothing was changed.",
      "The window did not start, and the app keeps using db on the app's server.",
    ),
  };

  it.each(["web", "worker"] as const)("refuses the window with a %s copy", async (kind) => {
    const w = await moveWorld({ step: "deployed" });
    const plan = withCopy(w.plan, kind);
    await expect(runMove(w.deps, { plan, services: w.services })).rejects.toMatchObject(atWindow);
    expect(w.handler.requests).toEqual([]);
    backOnOldCopy(w);
  });

  it("starts an app an earlier window left stopped before it refuses", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.servers.app.running.delete("app");
    const plan = withCopy(w.plan, "web");
    await expect(runMove(w.deps, { plan, services: w.services })).rejects.toMatchObject(atWindow);
    backOnOldCopy(w);
  });

  it("lets provision delete servers on demand that left the plan first, and has no window before (T10021)", async () => {
    // Provision deletes them on its way to the window, so it isn't told to run provision first.
    const w = await moveWorld({ step: "started" });
    await writePoolRecord(w.deps.paths, POOL_RECORD);
    await requireMovable(w.deps, w.plan);

    const later = await moveWorld({ step: "deployed" });
    await writePoolRecord(later.deps.paths, POOL_RECORD);
    await expect(
      runMove(later.deps, { plan: later.plan, services: later.services }),
    ).rejects.toThrow("servers OpsCrew created on demand (web-9 and job-9)");
    expect(later.handler.requests).toEqual([]);
    backOnOldCopy(later);
  });

  it("finishes a switch an earlier window began, copies or not", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.servers.app.env = w.env.after;
    w.servers.app.running.delete("app");
    const plan = await runMove(w.deps, { plan: withCopy(w.plan, "web"), services: w.services });
    expect(plan.move?.step).toBe("switched");
    expect(w.servers.app.running.has("app")).toBe(true);
  });

  it("refuses while a copy the plan no longer has still runs, until the deploy removes it", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.servers.data.running.add("app");
    await expect(runMove(w.deps, { plan: w.plan, services: w.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "shop still runs on other servers (app on server data). The copies there would keep writing while the data is copied, and those writes would be lost. OpsCrew did not start the maintenance window, and the app keeps running.",
      hint: "If the deploy that removes them has not run yet, merge its pull request and wait for it to succeed. Otherwise stop them by hand, as deploy: on server data, run `cd /srv/apps/shop && docker compose stop app`. Then run `opscrew provision` again.",
    });
    expect(w.handler.requests).toEqual([]);
    backOnOldCopy(w);

    w.servers.data.running.delete("app");
    expect((await runMove(w.deps, { plan: w.plan, services: w.services })).move?.step).toBe(
      "switched",
    );
  });

  it.each([
    [1, "OpsCrew could not see what of shop runs on server data"],
    [255, "OpsCrew could not reach server data over SSH"],
  ])("does not start the window when server data answers with exit code %i", async (code, says) => {
    const w = await moveWorld({ step: "deployed" });
    const run = w.servers.data.run.bind(w.servers.data);
    w.servers.data.run = async (command, options) =>
      command.includes("docker ps --filter")
        ? { exitCode: code, stdout: "", stderr: "" }
        : run(command, options);
    await expect(runMove(w.deps, { plan: w.plan, services: w.services })).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining(says),
    });
    expect(w.handler.requests).toEqual([]);
    backOnOldCopy(w);
  });

  it("goes back to the old copy when Docker can't say the app is still stopped in the window", async () => {
    const w = await moveWorld({ step: "deployed" });
    w.servers.app.fail = /docker ps --filter/;
    const error = await runMove(w.deps, { plan: w.plan, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(String(error)).toContain("could not see what of shop runs on");
    expect((await planOnDisk(w)).move?.step).toBe("deployed");
    backOnOldCopy(w);
  });

  it("names the environment in its commands when the app has several", async () => {
    const w = await moveWorld({ step: "deployed" });
    const staging = join(w.deps.paths.artefactsDir, "environments", "staging");
    await mkdir(staging, { recursive: true });
    // JSON is YAML too.
    const other = JSON.stringify({ ...w.plan, environment: { name: "staging" } });
    await writeFile(join(staging, "plan.yaml"), other);
    const plan = withCopy(w.plan, "web");
    await expect(runMove(w.deps, { plan, services: w.services })).rejects.toMatchObject({
      hint: expect.stringMatching(
        /`opscrew design --env prod`, then `opscrew provision --env prod`, .* Then run `opscrew provision --env prod` again;/,
      ),
    });
    w.servers.data.running.add("app");
    await expect(runMove(w.deps, { plan: w.plan, services: w.services })).rejects.toMatchObject({
      hint: expect.stringContaining("Then run `opscrew provision --env prod` again."),
    });
  });

  it("looks again once the deploys are paused: one that ended since may have started a copy", async () => {
    const w = await moveWorld({ step: "deployed" });
    const run = w.servers.data.run.bind(w.servers.data);
    let looks = 0;
    w.servers.data.run = async (command, options) => {
      if (command.includes("docker ps --filter") && ++looks === 2)
        w.servers.data.running.add("app");
      return run(command, options);
    };
    await expect(runMove(w.deps, { plan: w.plan, services: w.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("shop still runs on other servers (app on server data)."),
    });
    expect(looks).toBe(2);
    expect(w.servers.app.calls.some((c) => c.endsWith("docker compose stop app"))).toBe(false);
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
    expect(w.github.variables.get(CHECK_PAUSED_VARIABLE)).toBeUndefined();
    backOnOldCopy(w);
  });

  it("finds a copy on a server of the user's own", async () => {
    const w = await moveWorld({ step: "deployed", dataPort: 22 });
    w.servers.data.running.add("app");
    await expect(runMove(w.deps, { plan: w.plan, services: w.services })).rejects.toMatchObject({
      message: expect.stringContaining("shop still runs on other servers (app on server data)."),
    });
    backOnOldCopy(w);
  });

  it.each(["db", "cache"] as const)(
    "goes back to the old copy of %s when a copy was started elsewhere during the window",
    async (service) => {
      const w = await moveWorld({ step: "deployed", service });
      const run = w.servers.data.run.bind(w.servers.data);
      let looks = 0;
      w.servers.data.run = async (command, options) => {
        if (command.includes("docker ps --filter") && ++looks === 3) {
          w.servers.data.running.add("app");
        }
        return run(command, options);
      };
      await expect(runMove(w.deps, { plan: w.plan, services: w.services })).rejects.toMatchObject({
        message: expect.stringContaining(
          "shop started again on other servers during the window (app on server data), so what it wrote there may be missing from the copy",
        ),
      });
      expect(looks).toBe(3);
      expect(w.servers.app.calls.some((c) => c.endsWith("docker compose stop app"))).toBe(true);
      expect((await planOnDisk(w)).move?.step).toBe("deployed");
      backOnOldCopy(w);
    },
  );
});
