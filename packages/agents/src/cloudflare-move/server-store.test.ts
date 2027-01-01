// #774: `cloudflare move` with the deploy secrets on the app's own server (T12213, D18 to D22).
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import { writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { publishWorkflow } from "../retarget/__fixtures__/stores";
import { MAINTENANCE_WINDOW_TITLE } from "../retarget/texts";
import { r2Endpoint } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import { setDeployPause } from "../shared/deploy-pause";
import { keptStoreVersions } from "../shared/secret-dates";
import {
  cliAnswer,
  FakeSecretStore,
  FIRST_STORE_VERSION,
  SERVER_IPV4,
  withServerSecrets,
} from "../testing";
import { writeAppValues } from "../values/record";
import { FINISH_STEPS, type FinishSteps, finishMove } from "./finish";
import { APP_KEY, serverPointWorld } from "./finish.fakes";
import { backToA, pointAtB } from "./finish-point";
import { moveFolder } from "./paths";
import { readAppProgress, recordWindowStop } from "./progress";
import { requireStoresToMove } from "./server-store";
import { environmentDeps } from "./texts";
import type { MoveSession } from "./types";

const APP_ENV = "OPSCREW_APP_ENV";
/** A secret of the app's that doesn't name the account. */
const KEPT = { OPSCREW_AGENT_URL: "https://dashboard.example.com" };

/** After the switch: the app's secrets on its server, one value set since the last deploy. */
async function storeWorld() {
  const w = await serverPointWorld();
  const { environment, session } = w;
  const plan = withServerSecrets(environment.plan);
  environment.plan = plan;
  const deps = environmentDeps(session, environment);
  const remote = session.services.remote;
  if (remote === undefined) throw new Error("the world has no shell");
  const store = new FakeSecretStore(
    { ...KEPT, [APP_ENV]: `${w.server.appEnv}LATER=set since\n`, OPSCREW_OFFSITE_ENV: "A=1\n" },
    remote(SERVER_IPV4),
  );
  await store.reach(deps);
  const { run } = store.remote();
  session.services.remote = (host) => ({ host, run });
  session.services.host = store.services.host as NonNullable<MoveSession["services"]["host"]>;
  const names = plan.app.env.map(({ name }) => name);
  await writeAppValues(deps, plan, {
    app: {
      ...Object.fromEntries(names.map((name) => [name, `the ${name}`])),
      APP_KEY,
      AWS_ENDPOINT_URL_S3: r2Endpoint(w.old.id),
      AWS_REGION: "auto",
      S3_BUCKET: "shop-uploads",
      LATER: "set since",
    },
    build: {},
  });
  // The database's own password, which a store's write never makes anew.
  const generated = generatedValuesFile(deps);
  await mkdir(dirname(generated), { recursive: true });
  const held = JSON.parse(await readFile(generated, "utf8").catch(() => "{}"));
  await writeFile(
    generated,
    JSON.stringify({ ...held, dbPassword: fakeSecret("generic-password", "db") }),
  );
  w.github.deploy = () => {
    w.server.appEnv = store.secrets?.[APP_ENV] ?? "";
    store.used = store.version;
  };
  await publishWorkflow({ ...w, deps, paths: environment.paths, plan });
  await writeArtifact("plan", environment.paths.files.plan, plan);
  return { ...w, store };
}
type StoreWorld = Awaited<ReturnType<typeof storeWorld>>;

/** The finish up to the snapshots' last copy, which stops it. */
const steps: FinishSteps = {
  ...FINISH_STEPS,
  planBShared: async () => undefined,
  lastCopyOnce: async () => ({ next: ["the rest"] }),
};
const finish = (w: StoreWorld, more: { approve?: string; allowDowntime?: true } = {}) =>
  finishMove(
    w.session.deps,
    {
      services: w.session.services,
      ...(more.approve === undefined ? {} : { approvePlanHash: more.approve }),
      ...(more.allowDowntime === undefined ? {} : { allowDowntime: true }),
    },
    steps,
  );

/** The app and its server's set are on New's bucket, and GitHub never got a secret. */
function onNew(w: StoreWorld) {
  const env = w.store.secrets?.[APP_ENV] ?? "";
  expect(env).toContain(`AWS_ENDPOINT_URL_S3=${r2Endpoint(w.fresh.id)}`);
  expect(env).toContain(`AWS_SECRET_ACCESS_KEY=${w.b.storage.secretAccessKey}`);
  expect(w.server.appEnv).toBe(env);
  expect([...w.github.secrets.keys()]).toEqual([]);
  expect(w.github.variables.has(DEPLOY_PAUSED_VARIABLE)).toBe(false);
  expect(w.leaks()).toBe(false);
}

/** What a run that is killed in the window leaves: its record and the deploys' pause. */
async function killedInWindow(w: StoreWorld) {
  await recordWindowStop(w.session.deps, "prod");
  await setDeployPause(w.session.deps, w.session.github, w.environment.plan, {
    reason: "move",
    since: "2026-11-21T09:00:00.000Z",
  });
}

const verbs = (w: StoreWorld) => w.r2?.runs.map(({ verb }) => verb) ?? [];

describe.skipIf(!findExecutable("git"))("cloudflare move with the secrets on the server", () => {
  it("asks for the store's plan before the window, keeps the other secrets and a value set since", async () => {
    const w = await storeWorld();
    expect((await finish(w)).next).toEqual(["the rest"]);
    expect(w.handler.requests.map(({ kind }) => kind)).toEqual(["host-apply", "remote-exec"]);
    expect(w.handler.requests[1]?.title.startsWith(MAINTENANCE_WINDOW_TITLE)).toBe(true);
    expect(w.handler.requests[0]?.details).toContain("the Cloudflare account New");
    expect(w.store.applied).toHaveLength(1);
    expect(Object.keys(w.store.applied[0]?.sent ?? {}).sort()).toEqual([
      APP_ENV,
      "OPSCREW_OFFSITE_ENV",
      "OPSCREW_ORIGIN_TLS",
    ]);
    expect(w.store.secrets).toMatchObject(KEPT);
    expect(w.store.secrets?.[APP_ENV]).toContain("LATER='set since'");
    onNew(w);
    expect(await keptStoreVersions(w.environment.paths)).toEqual([w.store.version]);
    // Another run asks and writes nothing, and deploys nothing again.
    await finish(w);
    expect(w.handler.requests).toHaveLength(2);
    expect(w.store.applied).toHaveLength(1);
    expect(w.github.dispatches).toHaveLength(1);
  });

  it("a script approves the store's plan by its hash, with the window's downtime, in one rerun", async () => {
    const w = await storeWorld();
    const cli: { approve?: string; allowDowntime?: boolean } = {};
    Object.assign(w.session.deps, { interactive: false });
    w.answers.approve = cliAnswer(() => cli);
    const stop = await finish(w);
    expect(stop.pendingPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stop.next[0]).toContain("--allow-downtime");
    expect(verbs(w)).not.toContain("sync");
    expect(w.store.applied).toEqual([]);
    Object.assign(cli, { approve: stop.pendingPlanHash, allowDowntime: true });
    await finish(w, { approve: stop.pendingPlanHash ?? "", allowDowntime: true });
    expect(w.store.applied).toHaveLength(1);
    onNew(w);
  });

  it("a write that fails starts the app on the current account again, with its set as it was", async () => {
    const w = await storeWorld();
    const before = { ...w.store.secrets };
    const appEnv = w.server.appEnv;
    w.store.onApply = () => {
      throw new OpsCrewError("COMMAND_FAILED", "The disk is full.");
    };
    await expect(finish(w)).rejects.toThrow("The disk is full.");
    expect(w.store.secrets).toEqual(before);
    expect(w.store.version).toBe(FIRST_STORE_VERSION);
    expect(w.server.appEnv).toBe(appEnv);
    expect((await readAppProgress(w.session.paths)).window).toBeUndefined();
    expect(w.github.variables.has(DEPLOY_PAUSED_VARIABLE)).toBe(false);
    expect([...w.github.secrets.keys()]).toEqual([]);
    w.store.onApply = () => {};
    await finish(w);
    onNew(w);
  });

  it("goes on when the connection broke once the set was written", async () => {
    const w = await storeWorld();
    const { host } = w.session.services;
    if (host === undefined) throw new Error("no host adapter");
    w.session.services.host = {
      ...host,
      apply: async (...args) => {
        await host.apply(...args);
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `ssh: connect to host ${SERVER_IPV4} port 22: broken pipe`,
        );
      },
    };
    await finish(w);
    expect(w.store.applied).toHaveLength(1);
    onNew(w);
    expect(w.deps.reporter.text()).toContain("but the server has them");
    expect(w.deps.reporter.text()).not.toContain(SERVER_IPV4);
  });

  it("killed right before the write, the next run starts the app on the current account, then repeats the window", async () => {
    const w = await storeWorld();
    await killedInWindow(w);
    await finish(w);
    expect(w.deps.reporter.text()).toContain(
      "runs again on the current Cloudflare account's bucket",
    );
    expect(verbs(w)).toContain("sync");
    onNew(w);
  });

  it("killed right after the write, the next run goes forward and never copies the old bucket over", async () => {
    const w = await storeWorld();
    const point = await pointAtB(w.session, w.environment);
    await point.approve();
    await point.secrets();
    // Nothing after the write was recorded.
    await rm(moveFolder(w.environment.paths, "finish-point.json"));
    await killedInWindow(w);
    await expect(backToA(w.session, w.environment)).rejects.toThrow("goes forward from here");
    await finish(w);
    expect(w.deps.reporter.text()).not.toContain("runs again on the current");
    expect(verbs(w)).not.toContain("sync");
    expect(w.store.applied).toHaveLength(1);
    expect((await readAppProgress(w.session.paths)).window?.endedAt).toBeDefined();
    onNew(w);
  });

  it("needs this computer's newest set, read by a deploy, at the start and at the finish", async () => {
    const cases: [(store: FakeSecretStore) => unknown, RegExp][] = [
      [(store) => Object.assign(store, { version: "z".repeat(16) }), /something else/],
      [(store) => Object.assign(store, { used: undefined }), /No deploy has read/],
      [(store) => Object.assign(store, { damaged: true }), /damaged/],
    ];
    for (const [change, why] of cases) {
      const w = await storeWorld();
      change(w.store);
      await expect(requireStoresToMove(w.session, [w.environment])).rejects.toThrow(why);
      await expect(finish(w)).rejects.toThrow(why);
      expect(w.handler.requests).toEqual([]);
      expect(w.store.applied).toEqual([]);
    }
    const w = await storeWorld();
    await expect(requireStoresToMove(w.session, [w.environment])).resolves.toBeUndefined();
  });
});
