/**
 * `opscrew provision` with a database's promotion made while the app's zone moves to another
 * Cloudflare account (057, 100, T10022): it publishes the promoted files, stores the deploy
 * secrets the promotion changed and ends the pause, in that order, and nothing else; no call to
 * Cloudflare or a server provider; a run that stopped goes on when run again.
 */

import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import {
  DEPLOY_PAUSED_VARIABLE,
  releaseVariables,
  renderServerCompose,
  workerVariables,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  type PlanService,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { appEnvOf, scaledWorld, switchWorld } from "../replica/__fixtures__/switch";
import { promoteReplica } from "../replica/promote";
import { appEnvText, copyServerAppEnv, writeRenderedFiles } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import { writeAppValues } from "../values/record";
import { deploymentFiles, recordedRenderContext } from "./render";
import { type RunProvisionOptions, runProvision } from "./run";

const PLAN = "opscrew/plan.yaml";
const EDGE = "opscrew/runtime/edge/compose.yaml";
const SETUP = "opscrew/deploy-setup";
const COPY_APP_ENV = "OPSCREW_SERVER_WEB_2_APP_ENV";
/** What the disk's edge files hold that a render without Cloudflare can't know. */
const RANGE = "192.0.2.0/24";

type World = Awaited<ReturnType<typeof movingWorld>>;

/**
 * The app `shop` with `db`'s standby, whose zone is on its way to another Cloudflare account
 * (`step`), as its last provision left it: the files committed and on `main`, the deploy secrets
 * on GitHub. `scaled` adds copies on other servers, `pooled` a pooler and separate logins.
 */
async function movingWorld(
  o: { step?: "prepared" | "adopted"; scaled?: boolean; pooled?: boolean; moving?: boolean } = {},
) {
  const w = o.scaled === true ? await scaledWorld() : await switchWorld();
  const { step = "prepared" } = o;
  const current = await readArtifact("plan", w.deps.paths.files.plan);
  const plan = DeployPlanSchema.parse({
    ...current,
    dns: {
      provider: "cloudflare",
      domain: "shop.example.com",
      proxied: true,
      www: false,
      zone: "example.com",
    },
    services: current.services.map((s) =>
      s.name === "db" && o.pooled === true
        ? { ...s, options: { ...s.options, pooler: "pgbouncer", logins: "separate" } }
        : s,
    ),
    ...(o.moving === false
      ? {}
      : {
          cloudflareMove: {
            zone: "example.com",
            from: { accountId: "a".repeat(32), zoneId: "b".repeat(32) },
            to: { accountId: "c".repeat(32), zoneId: "d".repeat(32) },
            dsAtStart: false,
            step,
            startedAt: "2026-10-10T10:00:00.000Z",
            preparedAt: "2026-10-10T10:40:00.000Z",
          },
        }),
  });
  await writeArtifact("plan", w.deps.paths.files.plan, plan);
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
  const secret = (_service: PlanService, name: string) => services.db[name as "password"] ?? "";
  const env = appEnvOf(plan, services);
  w.state.app.files.set("app.env", env);
  if (o.pooled === true) {
    w.state.app.files.set("release.db.env", appEnvText(releaseVariables(plan, secret)));
    w.state.app.files.set("worker.db.env", appEnvText(workerVariables(plan, secret)));
  }
  w.github.secrets.set("OPSCREW_APP_ENV", env);

  // The files as provision wrote them, with Cloudflare's ranges in the edge's.
  const { context, values } = await recordedRenderContext(w.deps, plan, {
    github: { owner: "acme", repo: "shop" },
  });
  await writeRenderedFiles(
    w.root,
    deploymentFiles(
      plan,
      { ...context, cloudflare: { zoneId: "b".repeat(32) }, cloudflareRanges: [RANGE] },
      values,
    ),
    { version: w.deps.version },
  );
  await w.git(w.root, "add", "-A", "opscrew", ".github");
  await w.git(w.root, "commit", "-q", "-m", "deployment");
  await w.git(w.root, "push", "-q", "origin", "main");

  /** What `main` holds on GitHub, by path. */
  const onMain = new Map<string, string>();
  const readMain = async () => {
    onMain.clear();
    for (const path of (await w.git(w.root, "ls-files", "opscrew", ".github")).split("\n")) {
      onMain.set(path, await readFile(join(w.root, path), "utf8"));
    }
  };
  await readMain();
  const { github } = w;
  const create = github.createPullRequest.bind(github);
  Object.assign(github, {
    fileText: async (_owner: string, _repo: string, path: string, ref: string) =>
      ref === "main" ? onMain.get(path) : undefined,
    createPullRequest: async (input: Parameters<typeof create>[0]) => {
      const pull = await create(input);
      github.openPulls.set(input.head, pull);
      return pull;
    },
  });
  /** Merges the pull request, and pulls `main` here. */
  const merge = async () => {
    await w.git(w.root, "checkout", "-q", "main");
    await w.git(w.root, "merge", "-q", "--ff-only", SETUP);
    await w.git(w.root, "push", "-q", "origin", "main");
    github.openPulls.clear();
    await readMain();
  };
  const refused = (what: string) => async () => {
    throw new Error(`${what} was reached.`);
  };
  /** The primary's server is gone, and its standby promoted. */
  const promote = async () => {
    w.state.data.unreachable = true;
    const promoted = await promoteReplica(w.deps, { services: w.services });
    w.handler.requests.length = 0;
    w.log.length = 0;
    w.deps.reporter.lines.length = 0;
    return promoted;
  };
  const provision = (options: RunProvisionOptions = {}) =>
    runProvision(w.deps, {
      ...options,
      services: {
        ...w.services,
        engine: refused("The engine"),
        provider: { configured: true, verify: refused("The server provider") },
        ...options.services,
      },
    });
  return { ...w, plan, services, secret, onMain, merge, promote, provision };
}

const pauseOf = (w: World) =>
  (JSON.parse(w.github.variables.get(DEPLOY_PAUSED_VARIABLE) ?? "{}") as Record<string, unknown>)[
    "shop/prod"
  ];
const kinds = (w: World) => w.handler.requests.map((request) => request.kind);
const onDisk = (w: World, path: string) => readFile(join(w.root, path), "utf8");

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof OpsCrewError)) throw new Error(`Not refused: ${String(error)}`);
  return error;
}

/** Nothing was asked, stored, pushed or changed on GitHub or a server. */
async function expectUntouched(w: World, secrets: ReadonlyMap<string, string>): Promise<void> {
  expect(w.handler.requests).toEqual([]);
  expect(w.log).toEqual([]);
  expect(w.github.pulls).toEqual([]);
  expect(w.github.dispatches).toEqual([]);
  expect(new Map(w.github.secrets)).toEqual(new Map(secrets));
  expect(await w.git(w.root, "branch", "--show-current")).toBe("main");
}

describe.skipIf(!findExecutable("git"))("publishing a promotion during a Cloudflare move", () => {
  it.each(["prepared", "adopted"] as const)(
    "publishes the files, stores the secret and ends the pause once merged (%s)",
    async (step) => {
      const w = await movingWorld({ step });
      const edge = await onDisk(w, EDGE);
      expect(edge).toContain(RANGE);
      const promoted = await w.promote();
      expect(pauseOf(w)).toMatchObject({ reason: "promote", db: "db" });

      const first = await w.provision();
      // The files first, then the secret, each with its own approval.
      expect(kinds(w)).toEqual(["repo-write", "git-push", "pull-request", "github-secrets"]);
      expect(first).toMatchObject({
        applied: false,
        prUrl: "https://github.com/acme/shop/pull/7",
        promotion: { resumed: false },
      });
      const asked = w.handler.requests.at(-1);
      expect(asked?.planHash).toBe(first.promotion?.secretsHash);
      expect(asked?.planHash).toMatch(/^[0-9a-f]{64}$/);
      expect(asked?.details).toContain("OPSCREW_APP_ENV: DATABASE_URL");
      expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(appEnvOf(promoted, w.services));
      expect([...w.github.secrets.keys()]).toEqual(["OPSCREW_APP_ENV"]);
      // The promoted plan and the files that follow from it; the edge keeps Cloudflare's ranges.
      const changed = (await w.git(w.root, "diff", "--name-only", "main", SETUP)).split("\n");
      expect(changed).toContain(PLAN);
      expect(changed).toContain("opscrew/runtime/servers/standby/compose.yaml");
      expect(changed.filter((path) => /\.tf|tfvars|\/edge\//.test(path))).toEqual([]);
      expect(await onDisk(w, EDGE)).toBe(edge);
      // Not merged: the deploys stay paused.
      expect(pauseOf(w)).toMatchObject({ reason: "promote" });
      expect(w.github.dispatches).toEqual([]);
      expect(w.deps.reporter.text()).toContain("Merge the pull request, then run");

      await w.merge();
      w.handler.requests.length = 0;
      const second = await w.provision();
      expect(kinds(w)).toEqual([]);
      expect(second.promotion).toEqual({ resumed: true });
      expect(pauseOf(w)).toBeUndefined();
      expect(w.github.dispatches).toEqual([{ workflowFile: "opscrew-deploy.yml", ref: "main" }]);
      expect(w.deps.reporter.text()).toContain("`opscrew cloudflare move --finish`");

      // The move goes on: provision waits for it again, and nothing of its record changed.
      const plan = await readArtifact("plan", w.deps.paths.files.plan);
      expect(plan.cloudflareMove).toEqual(w.plan.cloudflareMove);
      const waits = await failure(w.provision());
      expect(waits.message).toContain(
        "A move of example.com to another Cloudflare account is in progress",
      );

      const shown = [
        w.deps.reporter.text(),
        JSON.stringify(w.deps.audit.entries),
        JSON.stringify(w.handler.requests),
        asked?.details,
      ].join("\n");
      for (const value of Object.values(w.services.db)) expect(shown).not.toContain(value);
      expect(shown).not.toContain("kept-as-it-is");
    },
  );

  it("shows all of it with --plan-only and changes nothing", async () => {
    const w = await movingWorld();
    await w.promote();
    const before = new Map(w.github.secrets);
    const files = await w.git(w.root, "status", "--porcelain", "opscrew", ".github");
    const planned = await w.provision({ planOnly: true });
    await expectUntouched(w, before);
    expect(await w.git(w.root, "status", "--porcelain", "opscrew", ".github")).toBe(files);
    expect(pauseOf(w)).toMatchObject({ reason: "promote" });
    const said = w.deps.reporter.text();
    expect(said).toContain("opscrew/runtime/servers/standby/compose.yaml");
    expect(said).toContain("OPSCREW_APP_ENV: DATABASE_URL");
    expect(said).toContain("Nothing was changed.");
    const hash = planned.promotion?.secretsHash;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    // The run after it asks for the same change.
    await w.provision();
    expect(w.handler.requests.at(-1)?.planHash).toBe(hash);
  });

  it("goes on from each approval that was not given", async () => {
    const w = await movingWorld();
    await w.promote();
    const old = w.github.secrets.get("OPSCREW_APP_ENV");
    const refuse = async (kind: string) => {
      const request = w.deps.approvals.request.bind(w.deps.approvals);
      const { answers } = w;
      w.deps.approvals.request = async (asked) => {
        answers.approve = asked.kind !== kind;
        return request(asked);
      };
      const error = await failure(w.provision());
      w.deps.approvals.request = request;
      answers.approve = true;
      return error;
    };
    expect((await refuse("repo-write")).code).toBe("APPROVAL_REFUSED");
    expect(w.github.pulls).toEqual([]);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(old);

    const secrets = await refuse("github-secrets");
    expect(secrets.code).toBe("APPROVAL_REFUSED");
    expect(secrets.message).toContain("No GitHub secret was changed.");
    expect(w.github.pulls).toHaveLength(1);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(old);

    // Merged without the secret: the deploys stay paused until it is stored.
    await w.merge();
    expect((await refuse("github-secrets")).code).toBe("APPROVAL_REFUSED");
    expect(pauseOf(w)).toMatchObject({ reason: "promote" });
    expect(w.github.dispatches).toEqual([]);

    const done = await w.provision();
    expect(done.promotion?.resumed).toBe(true);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).not.toBe(old);
    expect(pauseOf(w)).toBeUndefined();
  });

  it("asks again for the secrets when a write of them stopped part way", async () => {
    const w = await movingWorld({ pooled: true });
    await w.promote();
    const set = w.github.setActionsSecret.bind(w.github);
    let left = 1;
    w.github.setActionsSecret = async (...args) => {
      if (left-- <= 0) throw new OpsCrewError("PROVIDER_ERROR", "GitHub did not answer.");
      return set(...args);
    };
    await failure(w.provision());
    w.github.setActionsSecret = set;
    await w.merge();
    w.handler.requests.length = 0;
    const done = await w.provision();
    expect(kinds(w)).toEqual(["github-secrets"]);
    expect(done.promotion?.resumed).toBe(true);
    const plan = await readArtifact("plan", w.deps.paths.files.plan);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(appEnvOf(plan, w.services));
    expect(w.github.secrets.get("OPSCREW_RELEASE_DB_ENV")).toBe(
      appEnvText(releaseVariables(plan, w.secret)),
    );
    expect(w.github.secrets.get("OPSCREW_WORKER_DB_ENV")).toBe(
      appEnvText(workerVariables(plan, w.secret)),
    );
  });

  it("stores the secrets of the copies on other servers too", async () => {
    const w = await movingWorld({ scaled: true });
    const promoted = await w.promote();
    await w.provision();
    const asked = w.handler.requests.at(-1)?.details ?? "";
    expect(asked).toContain(`${COPY_APP_ENV}: DATABASE_URL`);
    const app = { SESSION_SECRET: "kept-as-it-is" };
    expect(w.github.secrets.get(COPY_APP_ENV)).toBe(
      copyServerAppEnv(promoted, { values: { app, build: {}, services: w.services } }, "web-2"),
    );
    expect([...w.github.secrets.keys()].sort()).toEqual([
      "OPSCREW_APP_ENV",
      "OPSCREW_SERVER_W_2_APP_ENV",
      COPY_APP_ENV,
    ]);
  });

  it("keeps a value changed since the last deploy, and says which", async () => {
    const w = await movingWorld();
    await w.promote();
    const old = appEnvOf(w.plan, w.services);
    const url = /^DATABASE_URL=(.*)$/m.exec(old)?.[1] ?? "";
    await writeAppValues(w.deps, w.plan, {
      app: { DATABASE_URL: url.replace(/^"|"$/g, ""), SESSION_SECRET: "set-after-the-deploy" },
      build: {},
    });
    await w.provision();
    const stored = w.github.secrets.get("OPSCREW_APP_ENV") ?? "";
    expect(stored).toContain("SESSION_SECRET=set-after-the-deploy");
    expect(stored).toContain(`@${w.standbyAddress}:5432/app`);
    const details = w.handler.requests.at(-1)?.details ?? "";
    expect(details).toContain("SESSION_SECRET");
    expect(details).not.toContain("set-after-the-deploy");
    // The same again: the record it wrote changes nothing.
    await w.merge();
    w.handler.requests.length = 0;
    expect((await w.provision()).promotion?.resumed).toBe(true);
    expect(kinds(w)).toEqual([]);
  });

  it("changes nothing while the app's own server doesn't answer", async () => {
    const w = await movingWorld();
    await w.promote();
    w.state.app.unreachable = true;
    const before = new Map(w.github.secrets);
    const error = await failure(w.provision());
    expect(error.message).toContain("could not read the app's settings on the app's server");
    expect(error.message).toContain("Nothing was changed.");
    await expectUntouched(w, before);
    expect(pauseOf(w)).toMatchObject({ reason: "promote" });
  });

  it("keeps the deploys paused while main has another copy of a promoted file", async () => {
    const w = await movingWorld();
    await w.promote();
    await w.provision();
    await w.merge();
    const path = "opscrew/runtime/servers/standby/compose.yaml";
    // The user declined OpsCrew's copy of a file they edited: main has the one from before.
    w.onMain.set(path, renderServerCompose(w.plan, "standby").content);
    const stays = await w.provision();
    expect(stays.promotion?.resumed).toBe(false);
    expect(pauseOf(w)).toMatchObject({ reason: "promote" });
    expect(w.github.dispatches).toEqual([]);
    expect(w.deps.reporter.text()).toContain(`main doesn't have ${path} as OpsCrew writes it`);
  });

  it("stores nothing and ends nothing with --no-secrets or --no-push", async () => {
    const w = await movingWorld();
    await w.promote();
    const before = new Map(w.github.secrets);
    const kept = await w.provision({ secrets: false, push: false });
    expect(kept.promotion?.resumed).toBe(false);
    expect(new Map(w.github.secrets)).toEqual(before);
    expect(w.github.pulls).toEqual([]);
    expect(pauseOf(w)).toMatchObject({ reason: "promote" });
    await w.git(w.root, "push", "-q", "origin", SETUP);
    await w.merge();
    expect((await w.provision({ secrets: false })).promotion?.resumed).toBe(false);
    expect(pauseOf(w)).toMatchObject({ reason: "promote" });
    expect(w.deps.reporter.text()).toContain("The deploys of shop/prod stay paused");
  });

  it("refuses a plan that doesn't record the promotion", async () => {
    const w = await movingWorld();
    const old: DeployPlan = await readArtifact("plan", w.deps.paths.files.plan);
    await w.promote();
    await writeArtifact("plan", w.deps.paths.files.plan, old);
    const before = new Map(w.github.secrets);
    const error = await failure(w.provision());
    expect(error.message).toContain("does not record it");
    await expectUntouched(w, before);
  });

  it("waits for the move as before without a promotion's pause", async () => {
    const w = await movingWorld();
    const before = new Map(w.github.secrets);
    for (const pause of [undefined, { reason: "move", since: "2026-10-11T11:00:00.000Z" }]) {
      if (pause !== undefined) {
        w.github.variables.set(DEPLOY_PAUSED_VARIABLE, JSON.stringify({ "shop/prod": pause }));
      }
      const error = await failure(w.provision());
      expect(error.message).toBe(
        "A move of example.com to another Cloudflare account is in progress. Nothing was changed.",
      );
      expect(error.hint).toMatch(/Then run this command again\.$/);
      await expectUntouched(w, before);
    }
  });
});
