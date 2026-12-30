/**
 * `opscrew provision` with a database's promotion made while the app's zone moves to another
 * Cloudflare account (057, 100, T10022): it publishes the promoted files, stores the deploy
 * secrets the promotion changed and ends the pause, in that order, and nothing else; no call to
 * Cloudflare or a server provider; a run that stopped goes on when run again.
 */

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { sopsDotenv, sopsValue } from "@opscrew/core/testing";
import {
  DEPLOY_PAUSED_VARIABLE,
  releaseVariables,
  renderServerCompose,
  workerVariables,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { appEnvOf } from "../replica/__fixtures__/switch";
import { credentialsRecordFile, keepValueGenerations } from "../rotate/record";
import { appEnvText, copyServerAppEnv, parseDotenv } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import { testPlan } from "../testing";
import { withCreatedCopies } from "../testing/on-demand";
import { readAppValues, writeAppValues } from "../values/record";
import { type MovingWorld, movingWorld, pauseOf, RANGE, SETUP } from "./__fixtures__/promotion";
import { promotionNotRecorded } from "./promotion";

const PLAN = "opscrew/plan.yaml";
const EDGE = "opscrew/runtime/edge/compose.yaml";
const COPY_APP_ENV = "OPSCREW_SERVER_WEB_2_APP_ENV";

type World = MovingWorld;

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

  it("puts the whole pipeline in the pull request when one file of it changes (#749)", async () => {
    const w = await movingWorld();
    await w.promote();
    await w.provision({ planOnly: true });
    const said = w.deps.reporter.text();
    expect(said).toContain(`${w.plan.cicd.workflowPath} (written again)`);
    // The promotion changes nothing in this one, which stands with the workflow's scripts.
    expect(said).toMatch(/^ {2}opscrew\/deploy-steps\/\.gitattributes$/m);
  });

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
    expect(secrets.message).toContain("No GitHub secret was changed");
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
      COPY_APP_ENV,
      "OPSCREW_SERVER_W_2_APP_ENV",
    ]);
  });

  it("stores the one set of settings of the copies on servers created on demand", async () => {
    const w = await movingWorld({
      pooled: true,
      change: (plan) => withCreatedCopies(plan, { installed: true }),
    });
    const promoted = await w.promote();
    await w.provision();
    const asked = w.handler.requests.at(-1)?.details ?? "";
    expect(asked).toContain("OPSCREW_POOL_APP_ENV: DATABASE_URL");
    expect(asked).toContain("OPSCREW_POOL_WORKER_DB_ENV: DATABASE_URL");
    const app = Object.fromEntries(parseDotenv(w.github.secrets.get("OPSCREW_APP_ENV") ?? ""));
    expect(app.DATABASE_URL).toContain(w.standbyAddress);
    const stored = Object.fromEntries(
      parseDotenv(w.github.secrets.get("OPSCREW_POOL_APP_ENV") ?? ""),
    );
    expect(stored).toMatchObject({
      SESSION_SECRET: "kept-as-it-is",
      DATABASE_URL: expect.stringContaining(w.standbyAddress),
    });
    expect(w.github.secrets.get("OPSCREW_POOL_WORKER_DB_ENV")).toBe(
      appEnvText(workerVariables(promoted, w.secret, "job-9")),
    );
  });

  /** The app's settings on GitHub after the promotion was published, by name. */
  const stored = (w: World) =>
    Object.fromEntries(parseDotenv(w.github.secrets.get("OPSCREW_APP_ENV") ?? ""));

  it("puts this computer's own values over the server's, by name, without saying which is newer", async () => {
    const w = await movingWorld({ values: { STRIPE_SECRET_KEY: "on-the-server" } });
    await w.promote();
    await writeAppValues(w.deps, w.plan, {
      app: { STRIPE_SECRET_KEY: "recorded-here", SESSION_SECRET: "kept-as-it-is" },
      build: {},
    });
    await w.provision();
    expect(stored(w)).toMatchObject({
      STRIPE_SECRET_KEY: "recorded-here",
      SESSION_SECRET: "kept-as-it-is",
      DATABASE_URL: expect.stringContaining(`@${w.standbyAddress}:5432/app`),
    });
    const details = w.handler.requests.at(-1)?.details ?? "";
    expect(details).toContain(
      "This computer's value replaces the server's for STRIPE_SECRET_KEY: they differ, and OpsCrew can't tell which is newer.",
    );
    expect(details).not.toContain("since the last deploy");
    expect(details).not.toContain("recorded-here");
    expect(details).not.toContain("on-the-server");
    // The same again: the record it wrote changes nothing.
    await w.merge();
    w.handler.requests.length = 0;
    expect((await w.provision()).promotion?.resumed).toBe(true);
    expect(kinds(w)).toEqual([]);
  });

  it("takes no service address nor generated key from a second computer's old record", async () => {
    const w = await movingWorld({
      env: [
        { name: "REDIS_URL", secret: true, source: "derived" },
        { name: "PUBLIC_NAME", secret: false, source: "user" },
      ],
      values: {
        SESSION_SECRET: "rotated-since",
        REDIS_URL: "redis://moved.example.com:6379",
        STRIPE_SECRET_KEY: "same-on-both",
      },
    });
    await w.promote();
    const old = appEnvOf(w.plan, w.services);
    await writeAppValues(w.deps, w.plan, {
      app: {
        DATABASE_URL: Object.fromEntries(parseDotenv(old)).DATABASE_URL ?? "",
        SESSION_SECRET: "from-before-the-rotation",
        REDIS_URL: "redis://before-the-move.example.com:6379",
        STRIPE_SECRET_KEY: "same-on-both",
      },
      build: {},
    });
    await w.provision();
    expect(stored(w)).toMatchObject({
      SESSION_SECRET: "rotated-since",
      REDIS_URL: "redis://moved.example.com:6379",
      STRIPE_SECRET_KEY: "same-on-both",
      DATABASE_URL: expect.stringContaining(`@${w.standbyAddress}:5432/app`),
    });
    const details = w.handler.requests.at(-1)?.details ?? "";
    expect(details).not.toContain("This computer's value replaces");
    expect(details).not.toContain("REDIS_URL");
    expect(details).not.toContain("SESSION_SECRET");
    // The record holds what is stored now.
    expect((await readAppValues(w.deps))?.app).toMatchObject({ SESSION_SECRET: "rotated-since" });
  });

  it("leaves out a value removed since the last deploy, and says so", async () => {
    const values = { OLD_FLAG: "removed-with-unset", STRIPE_SECRET_KEY: "on-the-server" };
    const w = await movingWorld({ values });
    await w.promote();
    // `opscrew values unset OLD_FLAG` took it out of the plan and the record; the record of
    // STRIPE_SECRET_KEY, which the plan lists, is missing here.
    await writeAppValues(w.deps, w.plan, { app: { SESSION_SECRET: "kept-as-it-is" }, build: {} });
    await w.provision();
    expect(stored(w)).toHaveProperty("STRIPE_SECRET_KEY", "on-the-server");
    expect(stored(w)).not.toHaveProperty("OLD_FLAG");
    const details = w.handler.requests.at(-1)?.details ?? "";
    expect(details).toContain(
      "OLD_FLAG is on the server, but neither in the plan nor in this computer's record of the app's values, so OpsCrew leaves it out: the app no longer has it from the next deploy on.",
    );
    expect(details).not.toContain("STRIPE_SECRET_KEY");
    expect(`${details}${w.deps.reporter.text()}`).not.toContain("removed-with-unset");
  });

  it("keeps a value the record has though the plan here lacks it, and a rotation's previous one", async () => {
    const values = { NEW_FLAG: "set-here", APP_KEY: "current", APP_PREVIOUS_KEYS: "before" };
    const w = await movingWorld({
      values,
      env: [{ name: "APP_KEY", secret: true, source: "generated" }],
    });
    await w.promote();
    await writeAppValues(w.deps, w.plan, { app: { NEW_FLAG: "set-here" }, build: {} });
    await w.provision();
    expect(stored(w)).toMatchObject(values);
    expect(w.handler.requests.at(-1)?.details).not.toContain("leaves");
  });

  /** Gives `db` new passwords on the servers, as a rotation on another computer does. */
  async function rotatedElsewhere(w: World) {
    const old = await readFile(generatedValuesFile(w.deps), "utf8");
    const swap = (text: string) =>
      Object.values(w.services.db).reduce(
        (now, value) => now.replaceAll(value, [...value].reverse().join("")),
        text,
      );
    w.state.app.files.set("app.env", swap(w.state.app.files.get("app.env") ?? ""));
    /** What `opscrew secrets restore` brings here. */
    const restore = async () => {
      await writeFile(generatedValuesFile(w.deps), swap(old));
      await keepValueGenerations(w.deps, { db: 2 });
    };
    /** The rotation's record, as the pulled commit has it. */
    const pull = () =>
      writeArtifact("credentials", credentialsRecordFile(w.deps.paths), {
        schemaVersion: 1,
        environments: { prod: { db: { rotatedAt: "2026-10-12T08:00:00.000Z", generation: 2 } } },
      });
    const oldValues = Object.values(w.services.db);
    return { restore, pull, oldValues };
  }

  it.each([
    { what: "separate logins", options: { pooled: true } },
    { what: "copies on other servers", options: { scaled: true } },
    { what: "separate logins and a worker's server", options: { scaled: true, pooled: true } },
  ])("stores no password another computer has replaced since, with $what", async ({ options }) => {
    const w = await movingWorld(options);
    await w.promote();
    const { restore, pull, oldValues } = await rotatedElsewhere(w);
    await pull();
    const secrets = new Map(w.github.secrets);
    const paused = pauseOf(w);
    for (const planOnly of [true, false]) {
      const error = await failure(w.provision({ planOnly }));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("This computer has older values of db");
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain("opscrew secrets restore");
    }
    await expectUntouched(w, secrets);
    expect(pauseOf(w)).toEqual(paused);

    // With the current passwords here, every secret of the change has them.
    await restore();
    await w.provision();
    const stored = [...w.github.secrets].filter(([name, value]) => secrets.get(name) !== value);
    expect(stored.length).toBeGreaterThan(1);
    for (const [name, value] of stored) {
      for (const old of oldValues) expect(value, name).not.toContain(old);
    }
  });

  it("stops when a setting on the server names neither primary as this computer knows them", async () => {
    // The rotation's commit isn't pulled here, so the record can't tell.
    const w = await movingWorld({ pooled: true });
    await w.promote();
    const { oldValues } = await rotatedElsewhere(w);
    const secrets = new Map(w.github.secrets);
    const error = await failure(w.provision());
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("DATABASE_URL");
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toContain("opscrew secrets restore");
    for (const value of oldValues) expect(`${error.message}${error.hint}`).not.toContain(value);
    await expectUntouched(w, secrets);
  });

  it("gives a planned value the server doesn't have yet, and only names one OpsCrew fills in", async () => {
    const made = "made-by-the-provision-before";
    const w = await movingWorld({
      values: { STRIPE_SECRET_KEY: "on-the-server" },
      generated: { env: { CSRF_SECRET: made } },
      env: [
        { name: "CSRF_SECRET", secret: true, source: "generated" },
        { name: "MAIL_HOST", secret: false, source: "derived" },
        { name: "SITE_NAME", secret: false, source: "user" },
        { name: "OPTIONAL_NAME", secret: false, source: "user", optional: true },
        { name: "NEXT_PUBLIC_NAME", secret: false, source: "user" },
      ],
    });
    await w.promote();
    await writeAppValues(w.deps, w.plan, {
      app: { SESSION_SECRET: "kept-as-it-is", MAIL_HOST: "mail.old.example.com" },
      build: {},
    });
    await w.provision();
    expect(stored(w)).toHaveProperty("CSRF_SECRET", made);
    for (const name of ["MAIL_HOST", "SITE_NAME", "OPTIONAL_NAME", "NEXT_PUBLIC_NAME"]) {
      expect(stored(w)).not.toHaveProperty(name);
    }
    const details = w.handler.requests.at(-1)?.details ?? "";
    expect(details).toContain(
      "The app's server doesn't have CSRF_SECRET yet, so this computer's value goes there.",
    );
    expect(details).toContain(
      "MAIL_HOST and SITE_NAME are in the plan, but the app's server doesn't have them yet",
    );
    expect(details).not.toContain("OPTIONAL_NAME");
    expect(details).not.toContain("NEXT_PUBLIC_NAME");
    expect(`${details}${w.deps.reporter.text()}`).not.toContain(made);
  });

  it("stores a value that left the encrypted file from this computer's record, and none still in it (116)", async () => {
    const w = await movingWorld({
      values: { STRIPE_SECRET_KEY: "decrypted-before", SENDGRID_KEY: "decrypted" },
      env: [
        { name: "STRIPE_SECRET_KEY", secret: true, source: "user" },
        { name: "SENDGRID_KEY", secret: true, source: "user" },
      ],
      change: (plan) =>
        DeployPlanSchema.parse({
          ...plan,
          environment: {
            ...plan.environment,
            deploySource: plan.environment?.deploySource ?? { from: "main" },
            runner: "server",
            encryptedEnvFile: ".env.production",
          },
        }),
    });
    await writeFile(
      join(w.root, ".env.production"),
      sopsDotenv({ SENDGRID_KEY: sopsValue("promotion") }),
    );
    w.state.app.files.set(".encrypted-env-names", "SENDGRID_KEY\nSTRIPE_SECRET_KEY\n");
    await w.promote();
    await writeAppValues(w.deps, w.plan, {
      app: { SESSION_SECRET: "kept-as-it-is", STRIPE_SECRET_KEY: "set-in-opscrew" },
      build: {},
    });
    await w.provision();
    expect(stored(w)).toHaveProperty("STRIPE_SECRET_KEY", "set-in-opscrew");
    expect(stored(w)).not.toHaveProperty("SENDGRID_KEY");
    expect(stored(w).DATABASE_URL).toContain(w.standbyAddress);
  });

  it("asks for the encrypted file's setting back when it went during a promotion (116)", async () => {
    const w = await movingWorld();
    w.state.app.files.set(".encrypted-env-names", "SENDGRID_KEY\n");
    await w.promote();
    await expect(w.provision()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringMatching(
        /put it and its file back until the promotion is published, and don't deploy before that/,
      ),
    });
  });

  it("names a value it keeps that the plan no longer has, and what it can't read on GitHub", async () => {
    const w = await movingWorld({ values: { OLD_FLAG: "unset-elsewhere" } });
    await w.promote();
    await writeAppValues(w.deps, w.plan, {
      app: { OLD_FLAG: "unset-elsewhere", SESSION_SECRET: "kept-as-it-is" },
      build: {},
    });
    await w.provision();
    expect(stored(w)).toHaveProperty("OLD_FLAG", "unset-elsewhere");
    const details = w.handler.requests.at(-1)?.details ?? "";
    expect(details).toContain(
      "OLD_FLAG stays: it is on the server and in this computer's record of the app's values, but not in the plan.",
    );
    expect(details).toContain("GitHub's secrets can't be read back");
    expect(details).not.toContain("unset-elsewhere");
  });

  it("publishes two databases promoted under one pause together", async () => {
    const w = await movingWorld({ second: true });
    await w.promote("db");
    const since = (pauseOf(w) as { since: string }).since;
    const promoted = await w.promoteSecond();
    expect(pauseOf(w)).toMatchObject({ reason: "promote", db: "db", since });
    await w.provision();
    const asked = w.handler.requests.at(-1);
    expect(asked?.title).toContain("the new address of db and db2");
    expect(asked?.details).toContain("OPSCREW_APP_ENV: DATABASE_URL, REPORTS_URL");
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(appEnvOf(promoted, w.services));
    const standby2 = w.plan.network?.members.find((member) => member.name === "standby-2");
    expect(stored(w).DATABASE_URL).toContain(`@${w.standbyAddress}:`);
    expect(stored(w).REPORTS_URL).toContain(`@${standby2?.address}:`);
    expect(w.github.pulls.at(-1)?.body).toContain("db and db2");
    await w.merge();
    expect((await w.provision()).promotion?.resumed).toBe(true);
    expect(pauseOf(w)).toBeUndefined();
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
    expect(w.deps.reporter.text()).toContain("may still hold the old primary's address");
  });

  it("ends the pause without storing secrets once an earlier run stored this change", async () => {
    const w = await movingWorld();
    await w.promote();
    await w.provision();
    await w.merge();
    w.handler.requests.length = 0;
    w.deps.reporter.lines.length = 0;
    expect((await w.provision({ secrets: false })).promotion?.resumed).toBe(true);
    expect(kinds(w)).toEqual([]);
    expect(pauseOf(w)).toBeUndefined();
    expect(w.deps.reporter.text()).not.toContain("old primary's address");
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

  it("names the branch a promoted environment's workflow runs on, not the one its plan keeps", async () => {
    const plan = testPlan({ deployed: true });
    const pause = { reason: "promote", since: "2026-10-11T11:00:00.000Z" } as const;
    const o = { rerun: "opscrew provision", flags: "", defaultBranch: "main" };
    const release: DeployPlan = { ...plan, cicd: { ...plan.cicd, branch: "release" } };
    expect(promotionNotRecorded(release, pause, o).hint).toContain("and release holds");
    const promoted: DeployPlan = {
      ...release,
      environment: { deploySource: { from: "promote", source: "staging" }, runner: "github" },
    };
    const { hint } = promotionNotRecorded(promoted, pause, o);
    expect(hint).toContain("and main holds this computer's files");
    expect(hint).not.toContain("release");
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
