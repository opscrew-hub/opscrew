/**
 * `opscrew db promote` (057, design 7., plan 19. and 20.): one approval with the lag, then in
 * order the pause, `fence`, `promote`, `proveWrite`, the env rewrite and restart, the health
 * check and the plan rewritten; the second approval for an unreachable old primary; refusals and
 * failed steps that change nothing more.
 */

import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type { ApprovalRequest } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { DEPLOY_PAUSED_VARIABLE, releaseVariables, workerVariables } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  type PlanService,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { appEnvText } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import { updateServerAddresses } from "../shared/server-record";
import { appEnvOf, dbOf, type SwitchWorld, switchWorld, teach } from "./__fixtures__/switch";
import { FakeDatabaseServer } from "./__fixtures__/world";
import { promoteReplica } from "./promote";
import { chooseReplica } from "./rebuild";

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof OpsCrewError)) throw new Error(`expected an OpsCrewError, got ${error}`);
  return error;
}

async function planOnDisk(w: SwitchWorld): Promise<DeployPlan> {
  return readArtifact("plan", w.deps.paths.files.plan);
}

/** Answers each approval with `answer` (approved ones type their name). */
function answering(w: SwitchWorld, answer: (request: ApprovalRequest) => boolean) {
  w.handler.request = async (request) => {
    w.handler.requests.push(request);
    const approved = answer(request);
    return {
      approved,
      approver: "test-user",
      decidedAt: "2026-10-11T12:00:00.000Z",
      ...(approved && request.confirmPhrase !== undefined
        ? { confirmation: request.confirmPhrase }
        : {}),
    };
  };
}

/** Nothing changed: no pause, nothing run but reads, the plan as it was. */
async function unchanged(w: SwitchWorld) {
  expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();
  expect(w.log).toEqual([]);
  expect((await planOnDisk(w)).deployment.replicas).toEqual({
    db: { server: "standby", major: 17 },
  });
}

describe("opscrew db promote with the old primary reachable", () => {
  it("asks one approval showing the lag, then runs each step in order and rewrites the plan", async () => {
    const w = await switchWorld();
    const plan = await promoteReplica(w.deps, { services: w.services });

    expect(w.handler.requests).toHaveLength(1);
    const [request] = w.handler.requests;
    expect(request).toMatchObject({
      kind: "remote-exec",
      title: "Promote the standby of db on server standby and switch shop (shop/prod) to it",
      allowDestroy: true,
      confirmPhrase: "standby",
    });
    expect(request?.planHash).toMatch(/^[0-9a-f]{64}$/);
    const details = request?.details ?? "";
    expect(details).toContain(
      "How far behind the standby was at its last reading: 1.0 KB (streaming, replay 0.3 s)",
    );
    expect(details).toContain("Writes it has not received are lost in the switch.");
    expect(details).toContain("docker update --restart=no");
    expect(details).toContain("pg_promote(wait => true, wait_seconds => 60)");
    expect(details).toContain(
      "On the app's server, as deploy: app.env (DATABASE_URL) get db's address on server standby",
    );
    expect(details).toContain(
      "cd /srv/apps/shop && docker compose up -d --no-deps --force-recreate app",
    );
    expect(details).toContain("a health check of http://app:3000/api/health.");
    expect(details).toContain(`Promotion hash: ${request?.planHash}`);
    expect(details).toContain("Typing standby approves it.");

    // In order: the pause, the holds, fence, promote, the write proven, the env and restart, the
    // health, and the holds removed, the app's own server last.
    expect(w.log).toEqual([
      "github: pause",
      "app: hold",
      "standby: hold",
      "data: hold",
      "data: fence",
      "standby: promote",
      "standby: proveWrite",
      "app: write app.env",
      "app: restart app",
      "app: health",
      "data: release",
      "standby: release",
      "app: release",
    ]);
    expect(details).toContain(
      "Then the app is held on the app's server, server standby and server data until the end (.snapshots/.held in its folder, and .stopped on the app's server)",
    );
    expect(w.state.data.restartOff).toBe(true);
    expect(w.servers.data.running.has("db")).toBe(false);
    expect(w.state.standby.inRecovery).toBe(false);
    // The app's settings name the new primary, as the deploy renders the promoted plan.
    const env = w.state.app.files.get("app.env") ?? "";
    expect(env).toBe(appEnvOf(plan, w.secrets));
    expect(env).toContain(`@${w.standbyAddress}:5432/app`);
    expect(env).toContain("SESSION_SECRET=kept-as-it-is");
    // The deploys stay paused until the next provision.
    expect(JSON.parse(w.github.variables.get(DEPLOY_PAUSED_VARIABLE) ?? "{}")).toMatchObject({
      "shop/prod": { reason: "promote", since: "2026-10-11T12:00:00.000Z" },
    });

    // Plan 20.
    const written = await planOnDisk(w);
    expect(dbOf(written)).toMatchObject({ server: "standby", replica: { server: "data" } });
    expect(written.deployment.replicas).toEqual({
      db: { server: "data", major: 17, fencedAt: "2026-10-11T12:00:00.000Z" },
    });
    expect(written.deployment.placement?.db).toBe("standby");
    expect(plan.deployment.replicas).toEqual(written.deployment.replicas);

    const actions = w.deps.audit.entries.map((entry) => entry.action);
    for (const action of [
      "pause the deploys of shop/prod",
      "fence the old primary db",
      "promote the standby db",
      "prove that db takes a write",
      "point the app at db on standby",
      "restart app",
      "check the app's health",
      "record the promotion of db",
    ]) {
      expect(actions).toContain(action);
    }
    const shown = [w.deps.reporter.text(), details, JSON.stringify(w.deps.audit.entries)].join(
      "\n",
    );
    expect(shown).not.toContain(w.secrets.db.password);
    expect(shown).not.toContain(w.secrets.db["replicator-password"]);
    expect(w.deps.reporter.text()).toContain("Run `npx opscrew provision`");
  });

  it("rewrites the release's and workers' env files, and restarts the pooler before the app", async () => {
    const w = await switchWorld();
    const db = dbOf(w.plan);
    const pooled = DeployPlanSchema.parse({
      ...w.plan,
      services: w.plan.services.map((s) =>
        s === db ? { ...s, options: { ...s.options, pooler: "pgbouncer", logins: "separate" } } : s,
      ),
    });
    await writeArtifact("plan", w.deps.paths.files.plan, pooled);
    const services = {
      db: {
        ...w.secrets.db,
        "runtime-password": randomBytes(16).toString("hex"),
        "owner-password": randomBytes(16).toString("hex"),
      },
    };
    await writeFile(
      generatedValuesFile(w.deps),
      JSON.stringify({ dbPassword: services.db.password, services }),
    );
    const secret = (_s: PlanService, name: string) => services.db[name as "password"] ?? "";
    w.state.app.files.set("app.env", appEnvOf(pooled, services));
    w.state.app.files.set("release.db.env", appEnvText(releaseVariables(pooled, secret)));
    w.state.app.files.set("worker.db.env", appEnvText(workerVariables(pooled, secret)));
    const plan = await promoteReplica(w.deps, { services: w.services });

    expect(w.log.filter((step) => !/: (hold|release)$/.test(step))).toEqual([
      "github: pause",
      "data: fence",
      "standby: promote",
      "standby: proveWrite",
      "standby: restart pooler",
      "app: write app.env",
      "app: write release.db.env",
      "app: write worker.db.env",
      "app: restart app",
      "app: health",
    ]);
    expect(w.state.app.files.get("app.env")).toBe(appEnvOf(plan, services));
    expect(w.state.app.files.get("release.db.env")).toBe(
      appEnvText(releaseVariables(plan, secret)),
    );
    expect(w.state.app.files.get("worker.db.env")).toBe(appEnvText(workerVariables(plan, secret)));
    expect(w.state.app.files.get("worker.db.env")).toContain(`@${w.standbyAddress}:5432/app`);
    const details = w.handler.requests[0]?.details ?? "";
    // Created again, so it reads the env file it has now (rotated values included).
    expect(details).toContain(
      "cd /srv/apps/shop && docker compose up -d --no-deps --force-recreate db-pooler",
    );
    expect(details).not.toContain("compose restart");
    expect(details).toContain("stops db and its pooler with the restart off");
    expect(details).not.toContain(services.db["owner-password"]);
  });
});

describe("opscrew db promote with the old primary unreachable", () => {
  it("asks a second approval naming the old server, and changes nothing until it is given", async () => {
    const w = await switchWorld();
    w.state.data.unreachable = true;
    answering(w, (request) => request.confirmPhrase !== "data");
    const error = await failure(promoteReplica(w.deps, { services: w.services }));

    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(w.handler.requests).toHaveLength(2);
    const [first, second] = w.handler.requests;
    expect(first?.details).toContain("OpsCrew can't reach server data over SSH");
    expect(first?.details).toContain("How far behind the standby is: unknown");
    expect(second).toMatchObject({
      title: "Confirm that server data is off before db is promoted",
      allowDestroy: true,
      confirmPhrase: "data",
      planHash: first?.planHash,
    });
    expect(error.message).toBe(
      "db was not promoted: server data was not confirmed off. Nothing was changed.",
    );
    expect(error.hint).toBe(
      `Run \`npx opscrew db promote\` again and type standby, then data (in a script: --confirm standby --confirm-off data --approve ${first?.planHash}).`,
    );
    await unchanged(w);
  });

  it("promotes once both names are typed, without the fence", async () => {
    const w = await switchWorld();
    w.state.data.unreachable = true;
    await promoteReplica(w.deps, { services: w.services });
    expect(w.handler.requests.map((r) => r.confirmPhrase)).toEqual(["standby", "data"]);
    // Nothing is held on the server that is off.
    expect(w.log).toEqual([
      "github: pause",
      "app: hold",
      "standby: hold",
      "standby: promote",
      "standby: proveWrite",
      "app: write app.env",
      "app: restart app",
      "app: health",
      "standby: release",
      "app: release",
    ]);
    const fenced = w.deps.audit.entries.find((e) => e.action === "fence the old primary db");
    expect(fenced?.detail).toBe("unreachable: confirmed off by the user");
    expect((await planOnDisk(w)).deployment.replicas?.db?.fencedAt).toBeDefined();
  });
});

describe("opscrew db promote when the app's own server failed with the primary on it", () => {
  /**
   * `db` on the app's server (the server `data` gone), its standby on `standby`; the app's server
   * unreachable.
   */
  async function appPrimaryWorld(): Promise<SwitchWorld> {
    const w = await switchWorld();
    const { server: _data, ...db } = dbOf(w.plan);
    const network = w.plan.network;
    const onApp = DeployPlanSchema.parse({
      ...w.plan,
      servers: w.plan.servers?.filter((s) => s.name !== "data"),
      network: network && {
        ...network,
        members: network.members.filter((m) => m.name !== "data"),
      },
      services: w.plan.services.map((s) => (s.name === "db" ? db : s)),
      deployment: { ...w.plan.deployment, placement: {} },
    });
    await writeArtifact("plan", w.deps.paths.files.plan, onApp);
    w.state.app.unreachable = true;
    return { ...w, plan: onApp };
  }

  it("promotes, skips the app's server, records the fence and says the app needs a server", async () => {
    const w = await appPrimaryWorld();
    const plan = await promoteReplica(w.deps, { services: w.services });

    expect(w.handler.requests.map((r) => r.confirmPhrase)).toEqual(["standby", "app"]);
    const details = w.handler.requests[0]?.details ?? "";
    expect(details).toContain(
      "The app's server, where db's old primary ran, can't be reached, so OpsCrew neither points the app there at db on server standby nor checks its health. The app has no server until you move it with `npx opscrew retarget` (https://docs.opscrew.dev/retarget/).",
    );
    expect(details).not.toContain("a health check of");
    expect(details).not.toContain("On the app's server, as deploy:");
    // Nothing reaches the app's server: no env rewrite, restart or health check.
    expect(w.log).toEqual([
      "github: pause",
      "standby: hold",
      "standby: promote",
      "standby: proveWrite",
      "standby: release",
    ]);

    const written = await planOnDisk(w);
    expect(dbOf(written)).toMatchObject({ server: "standby", replica: { server: "app" } });
    expect(written.deployment.replicas?.db).toEqual({
      server: "app",
      major: 17,
      fencedAt: "2026-10-11T12:00:00.000Z",
    });
    expect(plan.deployment.replicas).toEqual(written.deployment.replicas);
    expect(w.deps.audit.entries.map((e) => e.action)).toContain("record the promotion of db");
    const text = w.deps.reporter.text();
    expect(text).toContain(
      "db runs on server standby now. The app has no server: its own server, where db's old primary ran, is off. Move the app to a new server with `npx opscrew retarget` (https://docs.opscrew.dev/retarget/); it gets db's address on server standby there.",
    );
    expect(text).not.toContain("the app answers there");
  });
});

describe("opscrew db promote's hold of the app (100)", () => {
  const HELD_AT = "2026-10-11T12:00:00.000Z";
  const HELD = `promotion db:${HELD_AT}`;
  const holds = (w: SwitchWorld) => [
    w.state.app.held.line,
    w.state.standby.held.line,
    w.state.data.held.line,
  ];

  it("keeps every hold when a step fails after the fence began, and the same command ends them", async () => {
    const w = await switchWorld();
    w.servers.standby.fail = /pg_promote/;
    const error = await failure(promoteReplica(w.deps, { services: w.services }));
    expect(holds(w)).toEqual([HELD, HELD, HELD]);
    expect(error.message).toContain(
      "The app stays held until the promotion ends, so nothing else deploys, restores or scales it.",
    );
    expect(error.hint).toContain("run `npx opscrew db promote` again");

    w.servers.standby.fail = undefined;
    w.log.length = 0;
    await promoteReplica(w.deps, { services: w.services });
    // Its own holds are taken on, not taken again.
    expect(w.log).not.toContain("app: hold");
    expect(holds(w)).toEqual([undefined, undefined, undefined]);
    expect(dbOf(await planOnDisk(w)).server).toBe("standby");
  });

  it("tries an old primary that went off after it was held, and never fails for it", async () => {
    // It went off after an earlier run held the app there.
    const off = await stoppedWorld();
    off.state.data.held.line = EARLIER;
    off.state.data.unreachable = true;
    await promoteReplica(off.deps, { services: off.services });
    expect(dbOf(await planOnDisk(off)).server).toBe("standby");
    expect(holds(off)).toEqual([undefined, undefined, EARLIER]);
    const text = off.deps.reporter.text();
    expect(text).toContain("Could not end the hold of the app on server data");
    expect(text).toContain(
      "if server data comes back, deploys, restores and `opscrew start` refuse there until `npx opscrew db replica rebuild` makes it the standby of db again, which ends that hold.",
    );

    // It came back before the promotion ended.
    const back = await stoppedWorld();
    back.state.data.held.line = EARLIER;
    back.state.data.unreachable = true;
    const write = back.servers.app.run.bind(back.servers.app);
    back.servers.app.run = async (command, options) => {
      if (command.includes("--force-recreate app")) back.state.data.unreachable = false;
      return write(command, options);
    };
    await promoteReplica(back.deps, { services: back.services });
    expect(holds(back)).toEqual([undefined, undefined, undefined]);
    expect(back.deps.reporter.text()).not.toContain("An earlier run may have held the app");

    // A first run never held it.
    const first = await switchWorld();
    first.state.data.unreachable = true;
    await promoteReplica(first.deps, { services: first.services });
    expect(first.deps.reporter.text()).not.toContain("An earlier run may have held the app");
  });

  it("refuses while something else holds the app, and takes back what it held", async () => {
    for (const [line, who, end] of [
      ["", "A restore", "opscrew restore"],
      ["rotation 3f2a", "A credential rotation", "opscrew rotate"],
      ["move m1", "A move of the app", "opscrew status"],
      ["promotion other:2026-10-11T11:00:00.000Z", "A database promotion", "opscrew db promote"],
    ] as const) {
      const w = await switchWorld();
      w.state.data.held.line = line;
      const error = await failure(promoteReplica(w.deps, { services: w.services }));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(`${who} holds the app on server data`);
      expect(error.message).not.toContain("stays held");
      expect(error.hint).toContain(end);
      expect(holds(w)).toEqual([undefined, undefined, line]);
      expect(w.log).not.toContain("data: fence");
      expect(w.state.standby.inRecovery).toBe(true);
    }
  });

  const EARLIER_AT = "2026-10-11T10:00:00.000Z";
  const EARLIER = `promotion db:${EARLIER_AT}`;
  /** What a run that was stopped (Ctrl-C) after it held the app left: the holds and the pause. */
  async function stoppedWorld() {
    const w = await switchWorld();
    w.state.app.held.line = EARLIER;
    w.state.app.held.stopped = '{"stoppedAt":"2026-10-11T10:00:00Z","runId":"promotion-db"}';
    w.state.standby.held.line = EARLIER;
    w.github.variables.set(
      DEPLOY_PAUSED_VARIABLE,
      JSON.stringify({
        "shop/prod": { reason: "promote", since: EARLIER_AT, db: "db" },
        "blog/prod": { reason: "move", since: "2026-10-11T09:00:00.000Z" },
      }),
    );
    return w;
  }
  const paused = (w: SwitchWorld) =>
    Object.keys(JSON.parse(w.github.variables.get(DEPLOY_PAUSED_VARIABLE) ?? "{}"));
  /** The environment's own entry. */
  const pauseOf = (w: SwitchWorld) =>
    JSON.parse(w.github.variables.get(DEPLOY_PAUSED_VARIABLE) ?? "{}")["shop/prod"];

  it("puts back what it held when it stops before the fence, never what an earlier run left", async () => {
    const w = await stoppedWorld();
    w.state.data.held.line = "";
    const error = await failure(promoteReplica(w.deps, { services: w.services }));
    // Only the user ends an earlier run's: that run may still be at work.
    expect(holds(w)).toEqual([EARLIER, EARLIER, ""]);
    expect(w.state.app.held.stopped).toContain("promotion-db");
    expect(pauseOf(w)).toEqual({ reason: "promote", since: EARLIER_AT, db: "db" });
    expect(error.message).toContain("A restore holds the app on server data. Nothing was changed.");
    expect(error.message).toContain(
      "What an earlier run held or paused stays: run the command again and don't approve its plan to end that without promoting.",
    );

    // The holds this run took go: here on the server the earlier one had not come to.
    const more = await stoppedWorld();
    more.state.standby.held.line = undefined;
    more.state.data.held.line = "";
    await failure(promoteReplica(more.deps, { services: more.services }));
    expect(more.log).toContain("standby: hold");
    expect(holds(more)).toEqual([EARLIER, undefined, ""]);
  });

  it("resumes the deploys it paused when it stops before the fence, unless main has the database elsewhere", async () => {
    const w = await switchWorld();
    w.state.data.held.line = "";
    await failure(promoteReplica(w.deps, { services: w.services }));
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBeUndefined();

    // A finished promotion that was never published, and a rebuild since: the pause must stay.
    const other = await switchWorld();
    other.state.data.held.line = "";
    Object.assign(other.github, {
      fileText: async () => "services:\n  - name: db\n    server: standby\n",
    });
    await failure(promoteReplica(other.deps, { services: other.services }));
    expect(pauseOf(other)).toMatchObject({ reason: "promote", db: "db" });
    expect(other.deps.reporter.text()).toContain(
      "The deploys of shop/prod stay paused: main doesn't have",
    );
    expect(other.deps.reporter.text()).toContain("remove shop/prod from the repository variable");
    expect(holds(other)).toEqual([undefined, undefined, ""]);
  });

  it("takes nothing back when another run went on with the promotion meanwhile", async () => {
    // Before it held anything, and with its holds taken.
    const early = await switchWorld();
    early.github.listWorkflowRuns = async () => {
      early.state.data.restartOff = true;
      throw new OpsCrewError("COMMAND_FAILED", "GitHub does not answer");
    };
    await failure(promoteReplica(early.deps, { services: early.services }));
    expect(pauseOf(early)).toMatchObject({ reason: "promote", db: "db" });

    const late = await switchWorld();
    late.state.data.held.line = "";
    const run = late.servers.data.run.bind(late.servers.data);
    late.servers.data.run = async (command, options) => {
      if (options?.input?.includes("take the app's hold")) late.state.standby.inRecovery = false;
      return run(command, options);
    };
    const error = await failure(promoteReplica(late.deps, { services: late.services }));
    expect(holds(late)).toEqual([HELD, HELD, ""]);
    expect(pauseOf(late)).toMatchObject({ reason: "promote", db: "db" });
    expect(late.deps.reporter.text()).toContain(
      "OpsCrew leaves this run's hold and pause as they are",
    );
    expect(error.message).toContain("The app stays held until the promotion ends");
  });

  it("holds the app itself, and pauses the deploys, once the run that did ends", async () => {
    const w = await stoppedWorld();
    const run = w.servers.app.run.bind(w.servers.app);
    let ended = false;
    w.servers.app.run = async (command, options) => {
      const answer = await run(command, options);
      if (!ended && `${options?.input ?? ""}${command}`.includes("app-control.read")) {
        ended = true;
        w.state.app.held.line = undefined;
        w.github.variables.delete(DEPLOY_PAUSED_VARIABLE);
      }
      return answer;
    };
    await promoteReplica(w.deps, { services: w.services });
    expect(w.log.indexOf("app: hold")).toBeGreaterThanOrEqual(0);
    expect(w.log.indexOf("app: hold")).toBeLessThan(w.log.indexOf("data: fence"));
    expect(w.log.indexOf("github: pause")).toBeLessThan(w.log.indexOf("data: fence"));
    expect(pauseOf(w)).toEqual({ reason: "promote", since: HELD_AT, db: "db" });

    // A pause that went while the app was switched is set again before the holds go.
    const late = await switchWorld();
    const restart = late.servers.app.run.bind(late.servers.app);
    late.servers.app.run = async (command, options) => {
      if (command.includes("--force-recreate app")) {
        late.github.variables.delete(DEPLOY_PAUSED_VARIABLE);
      }
      return restart(command, options);
    };
    await promoteReplica(late.deps, { services: late.services });
    expect(pauseOf(late)).toEqual({ reason: "promote", since: HELD_AT, db: "db" });
    expect(late.log.lastIndexOf("github: pause")).toBeLessThan(late.log.indexOf("data: release"));
  });

  it("records a fence that is no older than the pause it leaves, so provision can end it", async () => {
    const w = await switchWorld();
    const since = "2026-10-11T12:30:00.000Z";
    w.github.variables.set(
      DEPLOY_PAUSED_VARIABLE,
      JSON.stringify({ "shop/prod": { reason: "promote", since, db: "db" } }),
    );
    const plan = await promoteReplica(w.deps, { services: w.services });
    expect(pauseOf(w)).toEqual({ reason: "promote", since, db: "db" });
    expect(plan.deployment.replicas?.db?.fencedAt).toBe(since);
    expect((await planOnDisk(w)).deployment.replicas?.db?.fencedAt).toBe(since);
  });

  it("offers to end what an earlier run left when its plan is not approved", async () => {
    const w = await stoppedWorld();
    answering(w, (request) => request.confirmPhrase === undefined);
    const plan = await promoteReplica(w.deps, { services: w.services });

    const [promotion, end] = w.handler.requests;
    expect(promotion?.details).toContain(
      "An earlier run of this command stopped before it changed db, and the app is still held on the app's server and server standby. To end that promotion without promoting db, don't approve this plan: OpsCrew then asks whether to end it.",
    );
    expect(end).toMatchObject({
      kind: "remote-exec",
      title: "End the promotion of db that stopped part way, without promoting it",
    });
    expect(end?.allowDestroy).toBeUndefined();
    expect(end?.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(end?.planHash).not.toBe(promotion?.planHash);
    expect(end?.details).toContain(`Ending hash: ${end?.planHash}`);
    expect(w.log.filter((step) => !step.startsWith("github"))).toEqual([
      "standby: release",
      "app: release",
    ]);
    expect(holds(w)).toEqual([undefined, undefined, undefined]);
    expect(w.state.app.held.stopped).toBeUndefined();
    expect(paused(w)).toEqual(["blog/prod"]);
    expect(dbOf(plan).server).toBe("data");
    expect(w.deps.reporter.text()).toContain("nothing was promoted");
    expect(w.deps.audit.entries.map((entry) => entry.action)).toContain(
      "end the hold of the promotion of db",
    );
  });

  it("ends nothing when another run stopped the old primary while it asked", async () => {
    const w = await stoppedWorld();
    answering(w, (request) => {
      if (request.confirmPhrase === undefined) w.state.data.restartOff = true;
      return request.confirmPhrase === undefined;
    });
    const error = await failure(promoteReplica(w.deps, { services: w.services }));
    expect(error.message).toContain("no longer runs as before");
    expect(holds(w)).toEqual([EARLIER, EARLIER, undefined]);
    expect(paused(w)).toContain("shop/prod");
  });

  it("ends nothing when the standby, a hold or the pause changed while it asked", async () => {
    const LATER_AT = "2026-10-11T11:30:00.000Z";
    for (const change of [
      (w: SwitchWorld) => {
        w.state.standby.inRecovery = false;
      },
      (w: SwitchWorld) => {
        w.state.standby.held.line = `promotion db:${LATER_AT}`;
      },
      (w: SwitchWorld) => {
        w.github.variables.set(
          DEPLOY_PAUSED_VARIABLE,
          JSON.stringify({ "shop/prod": { reason: "promote", since: LATER_AT, db: "db" } }),
        );
      },
    ]) {
      const w = await stoppedWorld();
      let left = "";
      answering(w, (request) => {
        if (request.confirmPhrase !== undefined) return false;
        change(w);
        left = JSON.stringify([holds(w), pauseOf(w)]);
        return true;
      });
      const error = await failure(promoteReplica(w.deps, { services: w.services }));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("Nothing was changed.");
      expect(JSON.stringify([holds(w), pauseOf(w)])).toBe(left);
      expect(w.log).toEqual([]);
    }
  });

  it("binds the ending to the pause and the holds it ends", async () => {
    const hashes: (string | undefined)[] = [];
    for (const change of [
      () => undefined,
      (w: SwitchWorld) => {
        w.github.variables.set(
          DEPLOY_PAUSED_VARIABLE,
          JSON.stringify({
            "shop/prod": { reason: "promote", since: "2026-10-11T10:00:01.000Z", db: "db" },
          }),
        );
      },
      (w: SwitchWorld) => {
        w.state.app.held.line = "promotion db:2026-10-11T10:00:01.000Z";
      },
    ]) {
      const w = await stoppedWorld();
      change(w);
      answering(w, () => false);
      await failure(promoteReplica(w.deps, { services: w.services }));
      hashes.push(w.handler.requests[1]?.planHash);
    }
    expect(hashes).not.toContain(undefined);
    expect(new Set(hashes).size).toBe(3);
  });

  it("says to start the app when it doesn't run once the promotion is ended", async () => {
    const start = "start it with `npx opscrew start`";
    const runs = await stoppedWorld();
    answering(runs, (request) => request.confirmPhrase === undefined);
    await promoteReplica(runs.deps, { services: runs.services });
    expect(runs.deps.reporter.text()).not.toContain(start);

    // A server that restarted meanwhile: an encrypted app's data opens, and the hold keeps it down.
    const down = await stoppedWorld();
    down.servers.app.running.delete("app");
    answering(down, (request) => request.confirmPhrase === undefined);
    await promoteReplica(down.deps, { services: down.services });
    expect(down.deps.reporter.text()).toContain(
      "shop does not run on the app's server: start it with `npx opscrew start`.",
    );
  });

  it("changes nothing without either approval, and names both hashes for a script", async () => {
    const w = await stoppedWorld();
    answering(w, () => false);
    const error = await failure(promoteReplica(w.deps, { services: w.services }));
    const [promotion, end] = w.handler.requests;
    expect(w.handler.requests).toHaveLength(2);
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(error.hint).toContain(`--approve ${promotion?.planHash}`);
    expect(error.hint).toContain(`(in a script: --approve ${end?.planHash})`);
    expect(w.log).toEqual([]);
    expect(holds(w)).toEqual([EARLIER, EARLIER, undefined]);
    expect(paused(w)).toEqual(["shop/prod", "blog/prod"]);
  });

  it("offers it for a run that stopped while it waited for the deploys, too", async () => {
    const w = await stoppedWorld();
    w.state.app.held.line = undefined;
    w.state.standby.held.line = undefined;
    answering(w, (request) => request.confirmPhrase === undefined);
    await promoteReplica(w.deps, { services: w.services });
    expect(w.handler.requests).toHaveLength(2);
    expect(paused(w)).toEqual(["blog/prod"]);
  });

  it("offers it, too, while main lacks a service this computer's plan has: no deploy starts it", async () => {
    const w = await stoppedWorld();
    w.state.app.held.line = undefined;
    w.state.standby.held.line = undefined;
    Object.assign(w.github, { fileText: async () => stringify({ ...w.plan, services: [] }) });
    answering(w, (request) => request.confirmPhrase === undefined);
    await promoteReplica(w.deps, { services: w.services });
    expect(paused(w)).toEqual(["blog/prod"]);
  });

  it("says why it doesn't offer to end a pause, and how to end it by hand", async () => {
    const w = await stoppedWorld();
    w.state.app.held.line = undefined;
    w.state.standby.held.line = undefined;
    const main = {
      ...w.plan,
      services: w.plan.services.map((s) => (s.name === "db" ? { ...s, server: "standby" } : s)),
    };
    Object.assign(w.github, { fileText: async () => stringify(main) });
    answering(w, () => false);
    await failure(promoteReplica(w.deps, { services: w.services }));
    expect(w.handler.requests).toHaveLength(1);
    const details = w.handler.requests[0]?.details ?? "";
    expect(details).toContain(
      "OpsCrew doesn't offer to end that pause without promoting: main doesn't have db on the same server as this computer's opscrew/plan.yaml.",
    );
    expect(details).toContain(
      "remove shop/prod from the repository variable OPSCREW_DEPLOY_PAUSED (Settings → Secrets and variables → Actions → Variables)",
    );
  });

  it("names a server it could not read, whose hold stays, and the command that ends it later", async () => {
    const w = await stoppedWorld();
    w.state.app.unreachable = true;
    answering(w, (request) => request.confirmPhrase === undefined);
    await promoteReplica(w.deps, { services: w.services });
    const [, end] = w.handler.requests;
    const said =
      "OpsCrew could not read the app's server, so a hold of that promotion there stays, and refuses every deploy on it. Once it answers, run `npx opscrew db promote` again and don't approve its plan: OpsCrew then asks whether to end that hold.";
    expect(end?.details).toContain(said);
    expect(w.deps.reporter.text()).toContain(said);
    expect(holds(w)).toEqual([EARLIER, undefined, undefined]);

    w.state.app.unreachable = false;
    await promoteReplica(w.deps, { services: w.services });
    expect(holds(w)).toEqual([undefined, undefined, undefined]);
  });

  it("offers nothing once the old primary was stopped, or OpsCrew can't tell", async () => {
    for (const change of [
      (w: SwitchWorld) => {
        w.state.data.restartOff = true;
      },
      (w: SwitchWorld) => {
        w.state.data.unreachable = true;
      },
      (w: SwitchWorld) => {
        w.state.standby.inRecovery = false;
      },
    ]) {
      const w = await stoppedWorld();
      change(w);
      answering(w, () => false);
      const error = await failure(promoteReplica(w.deps, { services: w.services }));
      expect(w.handler.requests).toHaveLength(1);
      expect(w.handler.requests[0]?.details).toContain(
        "so only running this command to its end ends its hold.",
      );
      expect(error.code).toBe("APPROVAL_REFUSED");
      expect(holds(w)).toEqual([EARLIER, EARLIER, undefined]);
      expect(paused(w)).toEqual(["shop/prod", "blog/prod"]);
    }
  });

  it("keeps an earlier run's hold when it stops before the fence with the old primary stopped", async () => {
    const w = await stoppedWorld();
    w.state.data.restartOff = true;
    w.state.data.held.line = "";
    const error = await failure(promoteReplica(w.deps, { services: w.services }));
    expect(holds(w)).toEqual([EARLIER, EARLIER, ""]);
    expect(w.state.app.held.stopped).toContain("promotion-db");
    expect(paused(w)).toContain("shop/prod");
    expect(error.message).toContain("The app stays held until the promotion ends");
  });

  it("says where a hold may stay when a server fails before the fence", async () => {
    const w = await switchWorld();
    w.servers.data.fail = /the app's hold/;
    const error = await failure(promoteReplica(w.deps, { services: w.services }));
    expect(error.message).toContain("Could not hold the app on server data");
    expect(holds(w)).toEqual([undefined, undefined, undefined]);
    expect(w.deps.reporter.text()).toContain("Could not end the hold of the app on server data");
    expect(w.deps.reporter.text()).toContain(
      "The app may be held there still: once it answers, run `npx opscrew db promote` again, which goes on or ends that hold.",
    );
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toContain("shop/prod");
    expect(w.log).not.toContain("data: fence");
  });

  it("ends the holds before it writes the plan, so a failed end is tried again", async () => {
    const w = await switchWorld();
    w.servers.app.fail = /release the app's hold/;
    const error = await failure(promoteReplica(w.deps, { services: w.services }));
    expect(error.message).toContain("Could not end the hold of the app");
    expect(holds(w)).toEqual([HELD, undefined, undefined]);
    expect(dbOf(await planOnDisk(w)).server).toBe("data");

    w.servers.app.fail = undefined;
    await promoteReplica(w.deps, { services: w.services });
    expect(holds(w)).toEqual([undefined, undefined, undefined]);
    expect(dbOf(await planOnDisk(w)).server).toBe("standby");
  });

  it("counts the app as stopped meanwhile, which controllers of earlier versions obey", async () => {
    const w = await switchWorld();
    w.servers.standby.fail = /pg_promote/;
    await failure(promoteReplica(w.deps, { services: w.services }));
    expect(w.state.app.held.stopped).toContain('"promotion-db"');
    expect(w.state.standby.held.stopped).toBeUndefined();

    w.servers.standby.fail = undefined;
    await promoteReplica(w.deps, { services: w.services });
    // The marker of the first run is no stop of the user's: the app starts and answers.
    expect(w.log).toContain("app: restart app");
    expect(w.log).toContain("app: health");
    expect(w.state.app.held.stopped).toBeUndefined();
  });

  it("leaves an app stopped that the user had stopped, with its marker", async () => {
    const w = await switchWorld();
    const stopped = '{"stoppedAt":"2026-10-11T09:00:00Z","runId":"local-0a1b2c3d"}';
    w.state.app.held.stopped = stopped;
    w.servers.app.running.delete("app");
    const plan = await promoteReplica(w.deps, { services: w.services });

    expect(w.log).toContain("app: recreate app");
    expect(w.log).not.toContain("app: restart app");
    expect(w.log).not.toContain("app: health");
    expect(w.servers.app.running.has("app")).toBe(false);
    expect(w.state.app.held.stopped).toBe(stopped);
    expect(holds(w)).toEqual([undefined, undefined, undefined]);
    expect(w.state.app.files.get("app.env")).toContain(`@${w.standbyAddress}:5432/app`);
    expect(dbOf(plan).server).toBe("standby");
    expect(w.handler.requests[0]?.details).toContain(
      "If you stopped the app on purpose (`npx opscrew stop`), it stays so",
    );
    const text = w.deps.reporter.text();
    expect(text).toContain(
      "shop stays stopped, as it was before: start it with `npx opscrew start`",
    );
    expect(text).not.toContain("the app answers there");
  });

  it("starts only what runs of an app the user had stopped, on every server", async () => {
    const w = await scaledWorld();
    w.state.app.held.stopped = '{"stoppedAt":"2026-10-11T09:00:00Z","runId":"local-0a1b2c3d"}';
    w.servers.app.running.delete("app");
    w.servers.app.running.add("mailer");
    await promoteReplica(w.deps, { services: w.services });
    for (const step of [
      "app: restart mailer",
      "app: recreate app",
      "web-2: recreate app",
      "w-2: recreate mailer",
    ]) {
      expect(w.log).toContain(step);
    }
    expect(w.log.filter((step) => /restart app/.test(step))).toEqual([]);
  });

  /** With a copy of the web process on `web-2` and one of `mailer` on `w-2`, both scaled. */
  async function scaledWorld() {
    const w = await switchWorld();
    const { network, servers = [] } = w.plan;
    const target = servers[0]?.target;
    if (network === undefined || target === undefined) throw new Error("no network");
    const names = ["web-2", "w-2"];
    const hosts = ["192.0.2.71", "192.0.2.72"];
    const member = (name: string, at: number) => ({
      name,
      address: (network.range ?? "").replace(/\.0\/\d+$/, `.${200 + at}`),
      port: 51820,
      publicKey: `${"XY"[at]?.repeat(42)}A=`,
    });
    const share = { amount: 10, currency: "EUR" };
    const plan = DeployPlanSchema.parse({
      ...w.plan,
      app: { ...w.plan.app, servers: ["web-2"] },
      servers: [...servers, ...names.map((name) => ({ name, target }))],
      network: { ...network, members: [...network.members, ...names.map(member)] },
      processes: {
        ...w.plan.processes,
        workers: [
          {
            name: "mailer",
            command: "node worker.js",
            enabled: true,
            source: "user",
            servers: ["w-2"],
          },
        ],
      },
      scaling: {
        loadBalancer: { kind: "edge" },
        autoscale: {
          app: w.plan.app.name,
          environment: "prod",
          statelessCopies: ["web-2"],
          minCopies: 1,
          maxCopies: 2,
          triggers: [{ metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 25 }],
          monthlyBudgetCap: share,
        },
        workerAutoscale: {
          monthlyBudgetCap: share,
          workers: [
            {
              worker: "mailer",
              copies: ["w-2"],
              minCopies: 0,
              maxCopies: 2,
              backlog: {
                command: "node queue.js",
                unit: "jobs",
                scaleOutAbove: 100,
                scaleInBelow: 5,
              },
              monthlyShare: share,
              allowScaleInRemoval: true,
            },
          ],
        },
      },
    });
    await writeArtifact("plan", w.deps.paths.files.plan, plan);
    await updateServerAddresses(w.deps.paths, (current) => ({
      ...current,
      servers: {
        ...current.servers,
        ...Object.fromEntries(names.map((name, i) => [name, { ipv4: hosts[i] ?? "" }])),
      },
    }));
    const copies = hosts.map((host) => new FakeDatabaseServer(host));
    const [web2, w2] = copies.map((server, i) => {
      const state = teach(server, names[i] ?? "", w.log);
      state.files.set("app.env", w.state.app.files.get("app.env") ?? "");
      return state;
    });
    if (web2 === undefined || w2 === undefined) throw new Error("no copies");
    const known = w.services.remote;
    if (known === undefined) throw new Error("no servers");
    const remote: typeof known = (host, ...rest) =>
      copies.find((server) => server.host === host) ?? known(host, ...rest);
    return { ...w, services: { ...w.services, remote }, web2, w2 };
  }

  it("creates the copies the autoscaler has stopped again without starting them", async () => {
    const w = await scaledWorld();
    w.state.app.held.active = { copies: [], workers: { mailer: ["app"] } };
    await promoteReplica(w.deps, { services: w.services });
    expect(w.log).toContain("app: restart app mailer");
    expect(w.log).toContain("web-2: recreate app");
    expect(w.log).toContain("w-2: recreate mailer");
    expect(w.log.filter((step) => /^w.*: restart/.test(step))).toEqual([]);
    const details = w.handler.requests[0]?.details ?? "";
    expect(details).toContain(
      "Those the autoscaler has stopped there are left out of it and stay stopped, created again with:\n  cd /srv/apps/shop && docker compose up --no-start --no-deps --force-recreate mailer",
    );
  });

  it("starts the copies that run, and all of them without a list", async () => {
    const some = await scaledWorld();
    some.state.app.held.active = { copies: ["web-2"], workers: { mailer: [] } };
    await promoteReplica(some.deps, { services: some.services });
    for (const step of [
      "app: restart app",
      "app: recreate mailer",
      "web-2: restart app",
      "w-2: recreate mailer",
    ]) {
      expect(some.log).toContain(step);
    }

    const none = await scaledWorld();
    await promoteReplica(none.deps, { services: none.services });
    for (const step of ["app: restart app mailer", "web-2: restart app", "w-2: restart mailer"]) {
      expect(none.log).toContain(step);
    }
  });

  it("goes on without a copy that is down, and holds it before it changes it", async () => {
    const w = await scaledWorld();
    w.w2.unreachable = true;
    const error = await failure(promoteReplica(w.deps, { services: w.services }));
    expect(w.deps.reporter.text()).toContain("server w-2 does not answer");
    expect(w.log).toContain("standby: promote");
    expect(w.log).toContain("web-2: restart app");
    expect(error.message).toContain("Could not hold the app on server w-2");
    expect([...holds(w), w.web2.held.line]).toEqual([HELD, HELD, HELD, HELD]);

    w.w2.unreachable = false;
    w.log.length = 0;
    await promoteReplica(w.deps, { services: w.services });
    expect(w.log.indexOf("w-2: hold")).toBeLessThan(w.log.indexOf("w-2: restart mailer"));
    expect([...holds(w), w.web2.held.line, w.w2.held.line]).toEqual(Array(5).fill(undefined));
  });
});

describe("opscrew db promote with two databases (100)", () => {
  const FIRST_AT = "2026-10-11T11:00:00.000Z";
  const FIRST = { reason: "promote", since: FIRST_AT, db: "db" };

  /**
   * `db` was promoted to `standby` and its pull request is not merged: this computer's plan has it
   * there, main's still on `data`, and the deploys wait (`pause`, unless `null`). `db2` runs on `data`, its standby
   * on `standby`.
   */
  async function twoDatabases(pause: object | null = FIRST) {
    const w = await switchWorld();
    const db = dbOf(w.plan);
    const standby = { server: "standby", major: 17 };
    const main = DeployPlanSchema.parse({
      ...w.plan,
      services: [...w.plan.services, { ...db, name: "db2" }],
      deployment: {
        ...w.plan.deployment,
        placement: { db: "data", db2: "data" },
        replicas: { db: standby, db2: standby },
      },
    });
    const plan = DeployPlanSchema.parse({
      ...main,
      services: main.services.map((s) =>
        s.name === "db" ? { ...s, server: "standby", replica: { server: "data" } } : s,
      ),
      deployment: {
        ...main.deployment,
        placement: { db: "standby", db2: "data" },
        replicas: { db: { server: "data", major: 17, fencedAt: FIRST_AT }, db2: standby },
      },
    });
    await writeArtifact("plan", w.deps.paths.files.plan, plan);
    await writeFile(
      generatedValuesFile(w.deps),
      JSON.stringify({
        dbPassword: w.secrets.db.password,
        services: { db: w.secrets.db, db2: w.secrets.db },
      }),
    );
    if (pause !== null) {
      w.github.variables.set(DEPLOY_PAUSED_VARIABLE, JSON.stringify({ "shop/prod": pause }));
    }
    Object.assign(w.github, { fileText: async () => stringify(main) });
    return { ...w, plan, main };
  }
  const pauseOf = (w: SwitchWorld) =>
    JSON.parse(w.github.variables.get(DEPLOY_PAUSED_VARIABLE) ?? "{}")["shop/prod"];
  const promoteDb2 = (w: SwitchWorld) =>
    promoteReplica(w.deps, { db: "db2", services: w.services });

  it("keeps the first one's pause when the second is not approved, or ended", async () => {
    const declined = await twoDatabases();
    declined.answers.approve = false;
    await failure(promoteDb2(declined));
    expect(declined.handler.requests).toHaveLength(1);
    expect(declined.handler.requests[0]?.details).toContain(
      `The app's deploys are paused already, since ${FIRST_AT} for the promotion of db`,
    );
    expect(pauseOf(declined)).toEqual(FIRST);

    const ended = await twoDatabases();
    ended.state.app.held.line = "promotion db2:2026-10-11T11:30:00.000Z";
    answering(ended, (request) => request.confirmPhrase === undefined);
    await promoteDb2(ended);
    expect(ended.state.app.held.line).toBeUndefined();
    expect(pauseOf(ended)).toEqual(FIRST);
    expect(ended.deps.reporter.text()).toContain(
      "The deploys of shop/prod stay paused, as they are since 2026-10-11T11:00:00.000Z for the promotion of db",
    );
  });

  it("keeps the first one's pause when the second fails before its fence", async () => {
    const w = await twoDatabases();
    w.state.data.held.line = "";
    await failure(promoteDb2(w));
    expect(pauseOf(w)).toEqual(FIRST);
    expect(w.log).not.toContain("github: pause");
    expect([w.state.app.held.line, w.state.standby.held.line]).toEqual([undefined, undefined]);

    // Its own pause, too, while main has the first database on its old server.
    const alone = await twoDatabases(null);
    alone.state.data.held.line = "";
    await failure(promoteDb2(alone));
    expect(pauseOf(alone)).toMatchObject({ reason: "promote", db: "db2" });
    expect(alone.deps.reporter.text()).toContain("main doesn't have db on the same server");
  });

  it("keeps the first one's pause when the second is promoted too", async () => {
    const w = await twoDatabases();
    const plan = await promoteDb2(w);
    expect(pauseOf(w)).toEqual(FIRST);
    expect(w.log).not.toContain("github: pause");
    expect(plan.services.filter((s) => s.server === "standby").map((s) => s.name)).toEqual(
      expect.arrayContaining(["db", "db2"]),
    );
  });

  it("counts a pause without a name as someone else's", async () => {
    const old = { reason: "promote", since: FIRST_AT };
    const failed = await twoDatabases(old);
    failed.state.data.held.line = "";
    await failure(promoteDb2(failed));
    expect(pauseOf(failed)).toEqual(old);
    expect(failed.deps.reporter.text()).toContain("The deploys of shop/prod stay paused");
    expect(failed.deps.reporter.text()).toContain("remove shop/prod from the repository variable");

    // Even of the only database, whose earlier run may have written it: nothing is offered for it.
    const one = await switchWorld();
    one.github.variables.set(DEPLOY_PAUSED_VARIABLE, JSON.stringify({ "shop/prod": old }));
    one.answers.approve = false;
    await failure(promoteReplica(one.deps, { services: one.services }));
    expect(one.handler.requests).toHaveLength(1);
    expect(one.handler.requests[0]?.details).toContain(
      "That pause doesn't name its database (OpsCrew 0.2.17 or earlier wrote it), so OpsCrew never offers to end it.",
    );
    expect(one.handler.requests[0]?.details).toContain(
      "remove shop/prod from the repository variable OPSCREW_DEPLOY_PAUSED",
    );
    expect(pauseOf(one)).toEqual(old);

    const done = await twoDatabases(old);
    await promoteDb2(done);
    expect(pauseOf(done)).toEqual(old);
  });

  it("keeps its own pause while another database's standby takes writes, promoted elsewhere", async () => {
    const w = await twoDatabases(null);
    // This computer's plan is main's: it knows of no promotion of db.
    await writeArtifact("plan", w.deps.paths.files.plan, w.main);
    w.state.data.held.line = "";
    const run = w.servers.standby.run.bind(w.servers.standby);
    w.servers.standby.run = async (command, options) =>
      options?.input?.includes("pg_last_xact_replay_timestamp") && !/\bdb2\b/.test(command)
        ? {
            exitCode: 0,
            stdout: `f\0${1_791_720_000}\n==opscrew-replica:recovery\n`,
            stderr: "",
          }
        : run(command, options);
    await failure(promoteDb2(w));
    expect(pauseOf(w)).toMatchObject({ reason: "promote", db: "db2" });
    expect(w.deps.reporter.text()).toContain("db on server standby takes writes");
  });

  it("says that a service stopped on its own is started again", async () => {
    const w = await switchWorld();
    await promoteReplica(w.deps, { services: w.services });
    expect(w.handler.requests[0]?.details).toContain(
      "A single service you stopped (`npx opscrew stop --service <name>`) is started again, as a deploy does.",
    );
  });
});

describe("opscrew db promote during a move to another Cloudflare account", () => {
  it("says in its approval and at its end what publishes the files then", async () => {
    const said =
      "example.com is moving to another Cloudflare account, and `opscrew provision` waits for that move. Before its switch, run `opscrew cloudflare move --abort` after this promotion, then `opscrew provision`, then start the move again.";
    const w = await switchWorld();
    await promoteReplica(w.deps, { services: w.services });
    expect(w.handler.requests[0]?.details).not.toContain("Cloudflare account");

    const moving = await switchWorld();
    await writeArtifact(
      "plan",
      moving.deps.paths.files.plan,
      DeployPlanSchema.parse({
        ...moving.plan,
        cloudflareMove: {
          zone: "example.com",
          from: { accountId: "a".repeat(32), zoneId: "b".repeat(32) },
          to: { accountId: "c".repeat(32), zoneId: "d".repeat(32) },
          dsAtStart: false,
          step: "prepared",
          startedAt: "2026-10-10T10:00:00.000Z",
          preparedAt: "2026-10-10T10:40:00.000Z",
        },
      }),
    );
    await promoteReplica(moving.deps, { services: moving.services });
    expect(moving.handler.requests[0]?.details).toContain(said);
    expect(moving.handler.requests[0]?.details).toContain(
      "While db still runs on server data, finish the move first.",
    );
    expect(moving.deps.reporter.text()).toContain(said);
  });
});

describe("opscrew db promote's failures", () => {
  it("changes nothing when the approval is refused", async () => {
    const w = await switchWorld();
    w.answers.approve = false;
    const error = await failure(promoteReplica(w.deps, { services: w.services }));
    expect(error.code).toBe("APPROVAL_REFUSED");
    expect(error.hint).toContain("npx opscrew db promote");
    await unchanged(w);
    expect(w.state.standby.inRecovery).toBe(true);
  });

  it("stops at a failed fence, saying what was done, and leaves the plan as it was", async () => {
    const w = await switchWorld();
    w.servers.data.fail = /docker update/;
    const error = await failure(promoteReplica(w.deps, { services: w.services }));
    expect(error.message).toContain(
      "The promotion of db stopped: Could not stop db on server data",
    );
    expect(error.message).toContain("Done so far: the app's deploys paused.");
    expect(error.hint).toContain("Then run `npx opscrew db promote` again: it goes on from there.");
    expect(w.state.standby.inRecovery).toBe(true);
    expect(w.log).toEqual(["github: pause", "app: hold", "standby: hold", "data: hold"]);
    expect((await planOnDisk(w)).deployment.replicas).toEqual({
      db: { server: "standby", major: 17 },
    });
  });

  it("stops at a failed promote, then goes on from there when run again", async () => {
    const w = await switchWorld();
    w.servers.standby.fail = /pg_promote/;
    const error = await failure(promoteReplica(w.deps, { services: w.services }));
    expect(error.message).toContain("Could not promote db on server standby");
    expect(error.message).toContain(
      "Done so far: the app's deploys paused; db on server data stopped for good.",
    );
    expect(dbOf(await planOnDisk(w)).server).toBe("data");

    w.servers.standby.fail = undefined;
    await promoteReplica(w.deps, { services: w.services });
    expect(dbOf(await planOnDisk(w)).server).toBe("standby");
  });

  it("refuses while a move's window pauses the deploys, and changes nothing", async () => {
    const w = await switchWorld();
    const move = JSON.stringify({
      "shop/prod": { reason: "move", since: "2026-10-11T11:00:00.000Z" },
    });
    w.github.variables.set(DEPLOY_PAUSED_VARIABLE, move);
    const error = await failure(promoteReplica(w.deps, { services: w.services }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("by another operation (move)");
    expect(w.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBe(move);
    expect(w.log).toEqual([]);
  });

  it("does not promote again a standby an earlier run promoted", async () => {
    const w = await switchWorld();
    w.servers.app.fail = /force-recreate/;
    await failure(promoteReplica(w.deps, { services: w.services }));
    expect(w.state.standby.inRecovery).toBe(false);

    w.servers.app.fail = undefined;
    w.log.length = 0;
    await promoteReplica(w.deps, { services: w.services });
    expect(w.handler.requests[1]?.details).toContain("an earlier run promoted it");
    expect(w.log).not.toContain("standby: promote");
    expect(w.log).toContain("standby: proveWrite");
  });

  it("refuses a fenced replica and one never copied, before anything is read", async () => {
    const fenced = await switchWorld({
      record: { server: "standby", major: 17, fencedAt: "2026-10-01T00:00:00.000Z" },
    });
    const error = await failure(promoteReplica(fenced.deps, { services: fenced.services }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.hint).toContain("npx opscrew db replica rebuild");
    expect(fenced.servers.standby.calls).toEqual([]);

    const fresh = await switchWorld();
    const { replicas: _none, ...deployment } = fresh.plan.deployment;
    await writeArtifact("plan", fresh.deps.paths.files.plan, { ...fresh.plan, deployment });
    const never = await failure(promoteReplica(fresh.deps, { services: fresh.services }));
    expect(never.message).toContain("has no standby that streams yet");
    expect(fresh.servers.standby.calls).toEqual([]);
  });

  it("promotes a standby for a no-web plan using waitAppReady and 'its process check' (FR-6812)", async () => {
    const w = await switchWorld();
    const { port: _port, healthPath: _healthPath, ...appRest } = w.plan.app;
    const noWeb = DeployPlanSchema.parse({
      ...w.plan,
      app: { ...appRest, healthCheck: { kind: "process" } },
      deploy: { ...w.plan.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false, www: false },
      security: { ...w.plan.security, httpAllowedFrom: "any" },
    });
    await writeArtifact("plan", w.deps.paths.files.plan, noWeb);
    const baseRun = w.servers.app.run.bind(w.servers.app);
    w.servers.app.run = async (command, options) => {
      if (command.includes("docker inspect") && !command.includes("app-control.read")) {
        w.servers.app.calls.push({ command });
        w.log.push("app: inspect");
        return {
          exitCode: 0,
          stdout: w.servers.app.running.has("app") ? "running false 0 \n" : "exited false 1 \n",
          stderr: "",
        };
      }
      return baseRun(command, options);
    };
    let clock = 0;
    const services = {
      ...w.services,
      sleep: async () => undefined,
      now: () => {
        clock += 15_000;
        return clock;
      },
    };

    const promoted = await promoteReplica(w.deps, { services });
    expect(promoted.deployment.placement?.db).toBe("standby");
    expect(w.handler.requests[0]?.details).toContain("its process check");
    expect(w.handler.requests[0]?.details).not.toContain("http://app:");
    expect(w.log).toContain("app: inspect");
    expect(w.log).not.toContain("app: health");
    expect(
      w.deps.audit.entries.some(
        (entry) =>
          entry.action === "check the app's health" && entry.detail === "its process check",
      ),
    ).toBe(true);
  });

  it("reports and honors the extended wait on replica promotion when startPeriodSeconds is 600 (#300)", async () => {
    const w = await switchWorld();
    const { port: _port, healthPath: _healthPath, ...appRest } = w.plan.app;
    const noWeb = DeployPlanSchema.parse({
      ...w.plan,
      app: {
        ...appRest,
        healthCheck: { kind: "command", command: "python -m bot.health", startPeriodSeconds: 600 },
      },
      deploy: { ...w.plan.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false, www: false },
      security: { ...w.plan.security, httpAllowedFrom: "any" },
    });
    await writeArtifact("plan", w.deps.paths.files.plan, noWeb);
    const steps: string[] = [];
    const origStep = w.deps.reporter.step.bind(w.deps.reporter);
    w.deps.reporter.step = (msg) => {
      steps.push(msg);
      origStep(msg);
    };
    let clock = 0;
    const baseRun = w.servers.app.run.bind(w.servers.app);
    w.servers.app.run = async (command, options) => {
      if (command.includes("docker inspect") && !command.includes("app-control.read")) {
        return {
          exitCode: 0,
          stdout: clock < 360_000 ? "running false 0 starting\n" : "running false 0 healthy\n",
          stderr: "",
        };
      }
      return baseRun(command, options);
    };
    const services = {
      ...w.services,
      sleep: async (ms: number) => {
        clock += ms;
      },
      now: () => clock,
    };

    const promoted = await promoteReplica(w.deps, { services });
    expect(promoted.deployment.placement?.db).toBe("standby");
    expect(steps).toContain("Checking that the app passes its process check (up to 12 minutes)");
    expect(clock).toBeGreaterThanOrEqual(390_000);
  });
});

describe("choosing the database", () => {
  it("infers the only one, needs a name with several, and refuses a name without a replica", async () => {
    const w = await switchWorld();
    expect(chooseReplica(w.plan, undefined).name).toBe("db");
    expect(chooseReplica(w.plan, "db").name).toBe("db");
    expect(() => chooseReplica(w.plan, "cache")).toThrow("cache is no PostgreSQL with a replica");
    const db = dbOf(w.plan);
    const two = { ...w.plan, services: [...w.plan.services, { ...db, name: "db2" }] } as DeployPlan;
    expect(() => chooseReplica(two, undefined)).toThrow(
      "More than one database has a replica (db, db2)",
    );
    expect(chooseReplica(two, "db2").name).toBe("db2");
    const none = { ...w.plan, services: w.plan.services.filter((s) => s !== db) } as DeployPlan;
    expect(() => chooseReplica(none, undefined)).toThrow(
      "No database in opscrew/plan.yaml has a replica",
    );
  });
});
