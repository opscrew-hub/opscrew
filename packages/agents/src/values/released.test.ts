// Feature 123: a changed value where the user releases the app (T12305, FR-12307): one approval for the
// change and the start, or the command that gives the app the value is named; never a Git host.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { generatedValuesFile } from "../shared/app-secrets";
import {
  FakeSecretStore,
  releasedPlan,
  releaseWorld,
  type ScriptedApprovalHandler,
} from "../testing";
import { checkValueChange } from "./index";
import { readAppValues, writeAppValues } from "./record";
import { changeReleasedValues, type ReleasedValuesOptions } from "./released";

const made: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const remove of made.splice(0)) await remove();
});

const OLD = fakeSecret("stripe-live-key", "released-old");
const NEW = fakeSecret("stripe-live-key", "released-new");
const PASSWORD = fakeSecret("generic-password", "released-db");
const RECORDED = {
  app: {
    DATABASE_URL: `postgres://app:${PASSWORD}@db:5432/app`,
    SESSION_SECRET: PASSWORD,
    STRIPE_SECRET_KEY: OLD,
  },
  build: { NEXT_PUBLIC_URL: "https://old.example.com" },
};
const envOf = (values: Record<string, string>) =>
  Object.entries(values)
    .map(([name, value]) => `${name}=${value}\n`)
    .join("");

/** A released app, its version `first` running, and its secrets in the store on the server. */
async function world() {
  const base = releasedPlan();
  const plan = DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      env: [...base.app.env, { name: "NEXT_PUBLIC_URL", secret: false, source: "user" }],
    },
  });
  const w = await releaseWorld({ plan });
  made.push(w.remove);
  w.fakes.files = { commit: w.first, script: "5".repeat(64) };
  w.fakes.versions = [{ digit: "b", commit: w.first, subject: "The app" }];
  w.fakes.runs("b", w.first);
  const store = new FakeSecretStore({ OPSCREW_APP_ENV: envOf(RECORDED.app) });
  await store.reach(w.deps);
  await writeAppValues(w.deps, plan, RECORDED);
  await mkdir(dirname(generatedValuesFile(w.deps)), { recursive: true });
  await writeFile(
    generatedValuesFile(w.deps),
    JSON.stringify({ dbPassword: PASSWORD, env: { SESSION_SECRET: PASSWORD } }),
  );
  const handler = w.deps.approvalHandler as ScriptedApprovalHandler;
  const set = async (
    values: Record<string, string>,
    redeploy: boolean,
    options: ReleasedValuesOptions = {},
  ) => {
    const names = { set: Object.keys(values), unset: [], ...(redeploy ? { redeploy } : {}) };
    const checked = await checkValueChange(w.deps, plan, names);
    return changeReleasedValues(w.deps, plan, checked, values, {
      services: store.services,
      ...options,
    });
  };
  const failure = async (work: Promise<unknown>) => {
    const error = await work.then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(OpsCrewError);
    return error as OpsCrewError;
  };
  const stored = () => store.secrets?.OPSCREW_APP_ENV ?? "";
  return { ...w, plan, store, requests: handler.requests, handler, set, failure, stored };
}

describe("opscrew values where the user releases the app (123)", () => {
  it("stores the value and starts the app with it, under one approval", async () => {
    const w = await world();
    await w.set({ STRIPE_SECRET_KEY: NEW }, true);
    expect(w.requests).toHaveLength(1);
    const [request] = w.requests;
    expect(request?.kind).toBe("host-apply");
    expect(request?.title).toBe("Change STRIPE_SECRET_KEY of prod, and start the app with it");
    expect(JSON.stringify(w.requests)).not.toContain(NEW);
    expect(w.stored()).toContain(NEW);
    expect(w.fakes.started).toHaveLength(1);
    expect(w.fakes.pushes).toEqual([]);
    expect(w.deps.reporter.text()).not.toMatch(/push|workflow/i);
  });

  it("without --redeploy, names the command that gives the app the value", async () => {
    const w = await world();
    await w.set({ STRIPE_SECRET_KEY: NEW }, false);
    expect(w.stored()).toContain(NEW);
    expect(w.fakes.started).toEqual([]);
    expect(w.deps.reporter.text()).toContain("keeps the values from before");
    expect(w.deps.reporter.text()).toContain("`opscrew release --again`");
  });

  it("names the commit to build again for a build value, and still succeeds when nobody says it", async () => {
    const w = await world();
    await w.set({ NEXT_PUBLIC_URL: "https://new.example.com" }, false);
    expect(w.deps.reporter.text()).toContain(`\`opscrew release ${w.first.slice(0, 12)}\``);
    w.fakes.before = () => {
      throw new Error("the server is off");
    };
    await w.set({ NEXT_PUBLIC_URL: "https://newer.example.com" }, false);
    expect(w.deps.reporter.text()).toContain("`opscrew release <commit>`");
  });

  it("names both ways out on a computer that can't see whether the old pipeline is gone", async () => {
    const w = await world();
    await rm(w.deps.paths.files.deploySecrets);
    const error = await w.failure(w.set({ STRIPE_SECRET_KEY: NEW }, true));
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toContain("on the computer that made the move off the pipeline");
    expect(error.hint).toContain("`git fetch` has to work");
    expect(w.stored()).toContain(OLD);
    expect(w.requests).toEqual([]);
  });

  it("changes nothing when it is refused", async () => {
    const w = await world();
    const ask = w.handler.request.bind(w.handler);
    w.handler.request = async (request) => ({ ...(await ask(request)), approved: false });
    expect((await w.failure(w.set({ STRIPE_SECRET_KEY: NEW }, true))).code).toBe(
      "APPROVAL_REFUSED",
    );
    expect(w.stored()).toContain(OLD);
    expect((await readAppValues(w.deps))?.app.STRIPE_SECRET_KEY).toBe(OLD);
    expect(w.fakes.started).toEqual([]);
  });

  it("says that the value is stored and what finishes it when the start fails", async () => {
    const w = await world();
    w.fakes.outcome = "1";
    const error = await w.failure(w.set({ STRIPE_SECRET_KEY: NEW }, true));
    expect(w.stored()).toContain(NEW);
    expect(error.message).toContain("is stored already");
    expect(error.message).toContain("the app runs with the values from before");
    expect(error.hint).toContain("`opscrew release --again`");
  });

  it("shows the plan of both and changes nothing for --plan-only", async () => {
    const w = await world();
    // The command line's own handler for it: it shows the plan and never approves one.
    const ask = w.handler.request.bind(w.handler);
    w.handler.request = async (request) => {
      w.deps.reporter.info(`${request.title}\n${request.details}`);
      return { ...(await ask(request)), approved: false };
    };
    await w.failure(w.set({ STRIPE_SECRET_KEY: NEW }, true, { planOnly: true }));
    expect((await readAppValues(w.deps))?.app.STRIPE_SECRET_KEY).toBe(OLD);
    expect(w.stored()).toContain(OLD);
    expect(w.fakes.started).toEqual([]);
    expect(w.deps.reporter.text()).toContain("Change STRIPE_SECRET_KEY of prod");
  });

  it("builds the running commit again for a value that is in the image", async () => {
    const w = await world();
    await w.set({ NEXT_PUBLIC_URL: "https://new.example.com" }, true);
    expect(w.requests).toHaveLength(1);
    const [started] = w.fakes.started;
    expect(started?.script).toContain(w.first);
    expect(started?.rest).toContain("https://new.example.com");
    expect((await readAppValues(w.deps))?.build.NEXT_PUBLIC_URL).toBe("https://new.example.com");
  });

  it("stops before it changes anything when nobody knows which commit to build again", async () => {
    const w = await world();
    w.fakes.facts.running = "";
    const error = await w.failure(w.set({ NEXT_PUBLIC_URL: "https://new.example.com" }, true));
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toContain("opscrew release <commit>");
    expect(w.requests).toEqual([]);
    expect((await readAppValues(w.deps))?.build.NEXT_PUBLIC_URL).toBe("https://old.example.com");
  });
});
