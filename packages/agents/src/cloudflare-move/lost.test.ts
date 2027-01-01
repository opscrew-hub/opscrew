/**
 * `opscrew cloudflare move --finish --server-lost app` (feature 105, US5): the finish's real steps
 * on an app whose server never answers. Nothing after the look for it reaches that server.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { exists, findExecutable, OpsCrewError } from "@opscrew/core";
import { DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { SERVER_LOST_TITLE } from "../retarget/lost-refusals";
import { r2Endpoint } from "../shared";
import { setDeployPause } from "../shared/deploy-pause";
import { keepStoreVersion } from "../shared/secret-dates";
import { FIRST_STORE_VERSION, withServerSecrets } from "../testing";
import { bucketKeyVariable, readAppValues, writeAppValues } from "../values/record";
import { APP_BUCKET, BACKUPS_BUCKET, COPY_HOST } from "./buckets.fakes";
import { finishMove } from "./finish";
import { portainerFinishWorld, serverPointWorld, withOriginCertificate } from "./finish.fakes";
import { pointAtB } from "./finish-point";
import { type FinishWorld, finishWorld } from "./finish-removal.fakes";
import { withoutServer } from "./lost.fakes";
import { appProgressFile, markWindow, readAppProgress, recordWindowStop } from "./progress";
import { ZONE } from "./session.fakes";
import { shadowFiles } from "./shadow";
import { addressState, SERVER_ADDRESSES } from "./shadow.fakes";
import { environmentDeps } from "./texts";
import type { FinishMoveOptions } from "./types";

const RECORD = `module.dns.cloudflare_dns_record.this["shop.${ZONE}"]`;
const BUCKET = "cloudflare_r2_bucket.this";
const LOST: FinishMoveOptions = { serverLost: "app" };

type World = Pick<
  FinishWorld,
  "session" | "environment" | "rootOf" | "seedShadow" | "handler" | "r2"
>;

/**
 * The app after the switch, prepared, its server gone: this computer's record holds the app's
 * values, Old's states are where provision left them and New's in the move's folder.
 */
async function lose<W extends World>(w: W, others: readonly string[] = []) {
  const { environment, session } = w;
  const { plan } = environment;
  const deps = environmentDeps(session, environment);
  const names = plan.app.env
    .map((variable) => variable.name)
    .filter((name) => !bucketKeyVariable(plan, name));
  await writeAppValues(deps, plan, {
    app: {
      ...Object.fromEntries(names.map((name) => [name, `the ${name}`])),
      S3_BUCKET: APP_BUCKET,
    },
    build: {},
  });
  const seed = async (name: "main" | "storage" | "backups", addresses: string[], b: string[]) => {
    const { environmentState } = shadowFiles(w.rootOf(name));
    await mkdir(dirname(environmentState), { recursive: true });
    await writeFile(environmentState, addressState(addresses));
    await w.seedShadow(name, b);
  };
  await seed("main", [...SERVER_ADDRESSES, RECORD], [...SERVER_ADDRESSES, RECORD]);
  if (w.r2 !== undefined) {
    await seed("storage", [BUCKET], [BUCKET]);
    await seed("backups", [BUCKET], [BUCKET]);
  }
  const without = withoutServer(session.deps, session.services, plan, { r2: w.r2, others });
  const finish = (options: FinishMoveOptions = {}) =>
    finishMove(without.deps, { services: without.services, ...options });
  return { ...w, lost: without.lost, finish };
}

async function caught(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.catch((e: unknown) => e);
  if (!(error instanceof OpsCrewError)) throw new Error(`expected a stop, got ${String(error)}`);
  return error;
}

const moveOf = async (w: World) =>
  (await readArtifact("plan", w.environment.paths.files.plan)).cloudflareMove;

const givenUp = (w: World) =>
  w.handler.requests.filter((request) => request.title.startsWith(SERVER_LOST_TITLE));

describe.skipIf(!findExecutable("git"))("cloudflare move --finish --server-lost app", () => {
  it("ends the move of an app with its buckets on R2, copied from this computer", async () => {
    const w = await lose(await serverPointWorld());
    const { r2 } = w;
    if (r2 === undefined) throw new Error("the world has buckets");
    const files = new Map(r2.objects(w.old.id, APP_BUCKET));
    const copies = new Map(r2.objects(w.old.id, BACKUPS_BUCKET));

    expect(await w.finish(LOST)).toMatchObject({ step: "finished", done: true });
    expect(w.lost.touched).toEqual([]);
    // One approval gives the server up, before every other, with `app` typed.
    expect(givenUp(w)).toHaveLength(1);
    expect(w.handler.requests[0]).toMatchObject({ allowDestroy: true, confirmPhrase: "app" });
    expect(w.handler.requests[0]?.details).toContain(
      "opscrew retarget --to <target> --server-lost app",
    );
    // Everything of both buckets is in New, and Old's are emptied, all from this computer.
    expect(r2.objects(w.fresh.id, APP_BUCKET)).toEqual(files);
    expect(r2.objects(w.fresh.id, BACKUPS_BUCKET)).toEqual(copies);
    expect(r2.objects(w.old.id, APP_BUCKET).size).toBe(0);
    expect(r2.runs.length).toBeGreaterThan(0);
    expect(r2.runs.every((run) => run.where === "docker")).toBe(true);
    // The deploy's settings are the recorded ones, with New's bucket; nothing is deployed.
    const env = w.github.secrets.get("OPSCREW_APP_ENV") ?? "";
    expect(env).toContain("SESSION_SECRET=");
    expect(env).toContain(r2Endpoint(w.fresh.id));
    expect(env).toContain(w.b.storage.secretAccessKey);
    expect(env).not.toContain(w.a.storage.secretAccessKey);
    expect(w.github.dispatches).toEqual([]);
    expect(w.github.variables.has(DEPLOY_PAUSED_VARIABLE)).toBe(false);
    // Plans go by the state alone, so none makes the server again.
    expect(w.engine.planOptions.length).toBeGreaterThan(0);
    for (const options of w.engine.planOptions) {
      expect(options?.env?.TF_CLI_ARGS_plan).toBe("-refresh=false");
    }
    // Nothing is left of the move, so `retarget --server-lost app` can start.
    expect(await moveOf(w)).toBeUndefined();
    expect(await exists(appProgressFile(w.environment.paths))).toBe(false);
    expect(w.leaks(...w.lost.commands)).toBe(false);
  });

  it("writes the values of an app that keeps its secrets on that server to this computer alone (#774)", async () => {
    const w = await serverPointWorld();
    const { paths } = w.environment;
    w.environment.plan = withServerSecrets(w.environment.plan);
    await writeArtifact("plan", paths.files.plan, w.environment.plan);
    await keepStoreVersion(paths, {
      version: FIRST_STORE_VERSION,
      updatedAt: "2026-11-20T09:00:00.000Z",
    });
    const lost = await lose(w);
    expect(await lost.finish(LOST)).toMatchObject({ step: "finished", done: true });
    expect(w.github.secrets.size).toBe(0);
    expect(lost.lost.touched).toEqual([]);
    expect(w.handler.requests.map(({ kind }) => kind)).not.toContain("host-apply");
    const record = await readAppValues({ paths });
    expect(record?.app).toMatchObject({
      AWS_ENDPOINT_URL_S3: r2Endpoint(w.fresh.id),
      SESSION_SECRET: "the SESSION_SECRET",
    });
  });

  it("ends the move of an app without a bucket, with nothing to copy", async () => {
    const w = await lose(await finishWorld("cloud", { step: "prepared" }));
    expect(await w.finish(LOST)).toMatchObject({ step: "finished", done: true });
    expect(w.lost.touched).toEqual([]);
    expect(w.lost.commands).toEqual([]);
    expect(w.github.dispatches).toEqual([]);
    expect(await moveOf(w)).toBeUndefined();
  });

  it("stores New's origin certificate for the new server, and deploys nothing", async () => {
    const w = await lose(await finishWorld("cloud", { step: "prepared" }));
    await withOriginCertificate(w);
    expect(await w.finish(LOST)).toMatchObject({ step: "finished", done: true });
    expect(w.github.secrets.get("OPSCREW_ORIGIN_TLS")).toBeDefined();
    expect(w.github.dispatches).toEqual([]);
    expect(w.lost.touched).toEqual([]);
  });

  it("refuses while the app still answers, with nothing changed", async () => {
    const w = await lose(await serverPointWorld());
    w.lost.domain.status = 200;
    const error = await caught(w.finish(LOST));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(`still answers at shop.${ZONE}`);
    expect(error.hint).toContain("`opscrew cloudflare move --finish` without --server-lost");
    expect(w.handler.requests).toEqual([]);
    expect(w.r2?.runs).toEqual([]);
    expect(await readAppProgress(w.environment.paths)).toEqual({});
    expect((await moveOf(w))?.step).toBe("prepared");
    expect(w.lost.touched).toEqual([]);
  });

  it("refuses another name, and --confirm-off without a lost server", async () => {
    const w = await lose(await finishWorld("cloud", { step: "prepared" }));
    expect((await caught(w.finish({ serverLost: "worker1" }))).code).toBe("INVALID_INPUT");
    expect((await caught(w.finish({ confirmOff: "app" }))).code).toBe("INVALID_INPUT");
    expect(w.handler.requests).toEqual([]);
  });

  it("refuses an app behind a tunnel, whose connector ran on the lost server", async () => {
    const w = await lose(await finishWorld("own", { step: "prepared" }));
    const error = await caught(w.finish(LOST));
    expect(error.message).toContain("Cloudflare Tunnel");
    expect(error.message).toContain("Nothing was changed.");
    expect(w.handler.requests).toEqual([]);
    expect((await moveOf(w))?.step).toBe("prepared");
  });

  it("names the values only the server had, before anything changes", async () => {
    const w = await lose(await serverPointWorld());
    const deps = environmentDeps(w.session, w.environment);
    await writeAppValues(deps, w.environment.plan, { app: { SESSION_SECRET: "x" }, build: {} });
    const error = await caught(w.finish(LOST));
    expect(error.message).toContain("STRIPE_SECRET_KEY");
    expect(error.message).not.toContain("SESSION_SECRET");
    expect(error.hint).toContain("opscrew secrets restore");
    expect(w.handler.requests).toEqual([]);
  });

  it("goes on after a stop without giving the server up again", async () => {
    const w = await lose(await serverPointWorld());
    w.answers.approve = (request) => !request.title.startsWith("Copy what changed");
    expect((await caught(w.finish(LOST))).code).toBe("APPROVAL_REFUSED");
    expect((await readAppProgress(w.environment.paths)).serverLost).toEqual(["prod"]);
    w.answers.approve = () => true;
    // The next run needs no flag: it asks the server once more, and nobody else.
    expect(await w.finish()).toMatchObject({ step: "finished", done: true });
    expect(givenUp(w)).toHaveLength(1);
    expect(w.lost.touched).toEqual([]);
  });

  it("goes on with a server that answers again", async () => {
    const w = await lose(await serverPointWorld());
    w.answers.approve = (request) => !request.title.startsWith("Copy what changed");
    await caught(w.finish(LOST));
    w.answers.approve = () => true;
    w.lost.domain.status = 200;
    // The ordinary finish reads the server's settings, which this test's server never gives.
    await expect(w.finish()).rejects.toThrow();
    expect(w.lost.touched.length).toBeGreaterThan(0);
    expect((await readAppProgress(w.environment.paths)).serverLost).toBeUndefined();
    expect(w.deps.reporter.text()).toContain("answers again");
  });

  it("goes on from a window that had stopped the app when the server went", async () => {
    const w = await lose(await serverPointWorld());
    await recordWindowStop(w.session.deps, "prod");
    await setDeployPause(w.session.deps, w.session.github, w.environment.plan, {
      reason: "move",
      since: "2026-11-21T09:00:00.000Z",
    });
    expect(await w.finish(LOST)).toMatchObject({ step: "finished", done: true });
    expect(w.github.variables.has(DEPLOY_PAUSED_VARIABLE)).toBe(false);
    expect(await exists(appProgressFile(w.environment.paths))).toBe(false);
    expect(w.lost.touched).toEqual([]);
  });

  it("forgets that window as soon as it is over, should the finish stop later", async () => {
    const w = await lose(await serverPointWorld());
    await recordWindowStop(w.session.deps, "prod");
    // The first approval after the app's own bucket and settings is the last one of this run.
    w.answers.approve = () => w.github.secrets.size === 0;
    await caught(w.finish(LOST));
    expect(w.github.secrets.size).toBeGreaterThan(0);
    expect((await readAppProgress(w.environment.paths)).window).toBeUndefined();
    w.answers.approve = () => true;
    expect(await w.finish()).toMatchObject({ step: "finished", done: true });
    expect(w.lost.touched).toEqual([]);
  });

  it("copies nothing over New's bucket once the app may have used it", async () => {
    const w = await lose(await serverPointWorld());
    const { r2 } = w;
    if (r2 === undefined) throw new Error("the world has buckets");
    for (const [name, data] of r2.objects(w.old.id, APP_BUCKET)) {
      r2.objects(w.fresh.id, APP_BUCKET).set(name, data);
    }
    r2.objects(w.fresh.id, APP_BUCKET).set("new.png", "after the window");
    await recordWindowStop(w.session.deps, "prod");
    await markWindow(w.session.deps, "pointingAt");
    expect(await w.finish(LOST)).toMatchObject({ step: "finished", done: true });
    const copied = r2.runs.filter(({ verb }) => verb === "copy" || verb === "sync");
    expect(copied.some(({ args }) => args.includes(`a:${APP_BUCKET}`))).toBe(false);
    expect(r2.objects(w.fresh.id, APP_BUCKET).get("new.png")).toBe("after the window");
  });

  it("refuses while a worker on another server still writes to Old's bucket", async () => {
    const w = await lose(
      await finishWorld("cloud", { step: "prepared", buckets: true, copies: "worker" }),
      [COPY_HOST],
    );
    const error = await caught(w.finish(LOST));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(`${error.message} ${error.hint}`).toContain("web-2");
    expect(error.hint).toContain("--finish --server-lost app");
    expect(w.r2?.runs.filter(({ verb }) => verb === "copy")).toEqual([]);
    expect(w.lost.touched).toEqual([]);
  });

  it("without the flag, a server that never answers stops the finish with the command that ends it", async () => {
    const w = await lose(await serverPointWorld());
    const error = await caught(w.finish());
    expect(error.hint).toContain("`opscrew cloudflare move --finish --server-lost app`");
    expect(w.github.secrets.size).toBe(0);
  });
});

describe.skipIf(!findExecutable("git"))("step 1 without the user's Portainer", () => {
  it("records the move's step and asks Portainer nothing", async () => {
    const w = await portainerFinishWorld();
    const stacks = await readStacks(w);
    w.environment.lost = true;
    const point = await pointAtB(w.session, w.environment);
    expect(point).toMatchObject({ done: false, pointing: true });
    expect(point.asks).toBeUndefined();
    await point.secrets();
    await point.deploy();
    expect((await pointAtB(w.session, w.environment)).done).toBe(true);
    expect(w.handler.requests).toEqual([]);
    expect(await readStacks(w)).toBe(stacks);
  });
});

const readStacks = async (w: Awaited<ReturnType<typeof portainerFinishWorld>>) =>
  JSON.stringify([w.portainer.stacks, await readFile(w.environment.paths.files.plan, "utf8")]);
