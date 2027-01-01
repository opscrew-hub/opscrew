// Feature 122, T12204: the commands that write deploy secrets write a server plan's on the app's own
// server, each after every approval it needs, and stop over values newer than this computer's
// (FR-12207, FR-12209, FR-12212, D4).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import type { RuntimeContext } from "@opscrew/iac-templates";
import { type DeployPlan, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { generatedValuesFile } from "../shared/app-secrets";
import { keptStoreVersion } from "../shared/secret-dates";
import {
  createTestPhaseDeps,
  FakeGitHub,
  FakeSecretStore,
  ScriptedApprovalHandler,
  testPlan,
  withServerSecrets,
} from "../testing";
import { changeAppValues, checkValueChange } from "../values";
import { readAppValues, writeAppValues } from "../values/record";
import { requireKeyOffGitHost } from "./git-platform";
import { requireNewestStore } from "./known-values";
import { atGitHost, setDeploySecrets } from "./secrets";
import { provisionServerSecrets, REST_ON_SERVER } from "./server-secrets-provision";

const CTX = {} as RuntimeContext;
const plan = withServerSecrets(testPlan({ deployed: true }));
const KEY = fakeSecret("stripe-live-key", "server-key");
const NEW_KEY = fakeSecret("stripe-live-key", "server-new");
const PASSWORD = fakeSecret("generic-password", "server-db");
const SESSION = fakeSecret("generic-password", "server-session");
const RECORDED = {
  app: {
    DATABASE_URL: `postgres://app:${PASSWORD}@db:5432/app`,
    SESSION_SECRET: SESSION,
    STRIPE_SECRET_KEY: KEY,
  },
  build: {},
};
const ENV = Object.entries(RECORDED.app)
  .map(([name, value]) => `${name}=${value}\n`)
  .join("");

async function world(
  store: FakeSecretStore,
  options: { approve?: (title: string) => boolean; byOther?: true; plan?: DeployPlan } = {},
) {
  const handler = new ScriptedApprovalHandler(({ title }) => options.approve?.(title) ?? true);
  const deps = await createTestPhaseDeps({ approvalHandler: handler });
  const p = options.plan ?? plan;
  await writeArtifact("plan", deps.paths.files.plan, p);
  await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
  await writeFile(
    generatedValuesFile(deps),
    JSON.stringify({ dbPassword: PASSWORD, env: { SESSION_SECRET: SESSION } }),
  );
  await writeAppValues(deps, p, RECORDED);
  await store.reach(deps, options);
  const api = new FakeGitHub();
  const github = { api, owner: "acme", repo: "shop", defaultBranch: "main" };
  /** Everything a person, the audit or GitHub sees. */
  const seen = () =>
    JSON.stringify([
      handler.requests,
      deps.reporter.lines,
      deps.audit.entries,
      store.commands,
      [...api.secrets.values()],
      api.pulls,
    ]);
  return { deps, handler, api, github, seen };
}

async function failure(work: Promise<unknown>): Promise<OpsCrewError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

describe("provision's step (122, FR-12207)", () => {
  const secrets = {
    OPSCREW_APP_ENV: ENV,
    OPSCREW_BUILD_ENV: "PUBLIC_URL=https://shop.example.com\n",
    OPSCREW_SSH_KEY: fakeSecret("private-key-pem", "server-deploy"),
  };
  const step = (w: Awaited<ReturnType<typeof world>>, store: FakeSecretStore) =>
    provisionServerSecrets(w.deps, plan, {
      ctx: CTX,
      secrets,
      variableNames: Object.keys(RECORDED.app),
      atHost: () =>
        setDeploySecrets(w.deps, w.github as never, plan, secrets, [], "provision", {
          restOnServer: true,
          about: REST_ON_SERVER,
        }),
      command: "opscrew provision",
      phase: "provision",
      services: store.services,
    });

  it("writes them on the server, and at GitHub only what the build reads", async () => {
    const store = new FakeSecretStore();
    const w = await world(store);
    await step(w, store);
    expect(store.secrets?.OPSCREW_APP_ENV).toBe(ENV);
    // The deploy key has no use on the server, and a secret without a value is there, empty.
    expect(store.secrets).not.toHaveProperty("OPSCREW_SSH_KEY");
    expect(Object.values(store.secrets ?? {})).toContain("");
    expect([...w.api.secrets.keys()]).toEqual(["OPSCREW_BUILD_ENV"]);
    expect(w.handler.requests.map(({ kind }) => kind)).toEqual(["host-apply", "github-secrets"]);
    for (const value of [KEY, PASSWORD, SESSION]) expect(w.seen()).not.toContain(value);
    expect(await keptStoreVersion(w.deps.paths)).toBe(store.version);
    expect((await readAppValues(w.deps))?.app.STRIPE_SECRET_KEY).toBe(KEY);
  });

  it("stores nothing anywhere when either approval is refused", async () => {
    for (const refused of ["on its own server", "GitHub Actions"]) {
      const store = new FakeSecretStore();
      const w = await world(store, { approve: (title) => !title.includes(refused) });
      expect((await failure(step(w, store))).code).toBe("APPROVAL_REFUSED");
      expect(store.secrets).toBeUndefined();
      expect([...w.api.secrets.keys()]).toEqual([]);
    }
  });

  it("leaves what GitHub had before, and remembers where", async () => {
    const store = new FakeSecretStore();
    const w = await world(store);
    w.api.secrets.set("OPSCREW_APP_ENV", ENV);
    await writeFile(
      w.deps.paths.files.deploySecrets,
      JSON.stringify({
        host: "x",
        repo: "acme/shop",
        names: ["OPSCREW_APP_ENV", "OPSCREW_BUILD_ENV"],
        environment: "production",
      }),
    );
    await step(w, store);
    expect([...w.api.secrets.keys()].sort()).toEqual(["OPSCREW_APP_ENV", "OPSCREW_BUILD_ENV"]);
    const record = JSON.parse(await readFile(w.deps.paths.files.deploySecrets, "utf8"));
    expect(record).toMatchObject({
      names: ["OPSCREW_APP_ENV", "OPSCREW_BUILD_ENV"],
      environment: "production",
    });
    expect((await atGitHost(w.deps, plan)).environment?.secrets).toBe("environment");
  });
});

describe("opscrew values (122, FR-12207, FR-12209)", () => {
  async function change(
    w: Awaited<ReturnType<typeof world>>,
    store: FakeSecretStore,
    input: { set?: Record<string, string>; unset?: string[] },
  ) {
    const names = { set: Object.keys(input.set ?? {}), unset: input.unset ?? [] };
    const checked = await checkValueChange(w.deps, plan, names);
    return changeAppValues(w.deps, plan, checked, input.set ?? {}, w.github, {
      ...(store.services as { remote: never; host: never }),
    });
  }
  const before = () => ({ OPSCREW_APP_ENV: ENV, OPSCREW_RELEASE_DB_ENV: "" });

  it("changes the value on the server alone, by its name", async () => {
    const store = new FakeSecretStore(before());
    const w = await world(store);
    await change(w, store, { set: { STRIPE_SECRET_KEY: NEW_KEY } });
    expect(store.secrets?.OPSCREW_APP_ENV).toContain(NEW_KEY);
    expect(store.secrets).toHaveProperty("OPSCREW_RELEASE_DB_ENV");
    expect([...w.api.secrets.keys()]).toEqual([]);
    const [first, second] = w.handler.requests;
    expect(first?.title).toContain("on its server");
    expect(first?.details).toContain("OPSCREW_APP_ENV");
    expect(second?.kind).toBe("host-apply");
    expect(w.seen()).not.toContain(NEW_KEY);
    expect((await readAppValues(w.deps))?.app.STRIPE_SECRET_KEY).toBe(NEW_KEY);
  });

  it("changes nothing when the server's plan is refused", async () => {
    const store = new FakeSecretStore(before());
    const w = await world(store, { approve: (title) => !title.includes("on its own server") });
    await failure(change(w, store, { set: { STRIPE_SECRET_KEY: NEW_KEY } }));
    expect(store.secrets).toEqual(before());
    expect((await readAppValues(w.deps))?.app.STRIPE_SECRET_KEY).toBe(KEY);
  });

  it("stops when another computer wrote the server's set since", async () => {
    const store = new FakeSecretStore(before());
    const w = await world(store);
    store.version = "z".repeat(16);
    const error = await failure(change(w, store, { set: { STRIPE_SECRET_KEY: NEW_KEY } }));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("after this computer last did");
    expect(w.handler.requests).toEqual([]);
    expect(store.secrets).toEqual(before());
  });
});

describe("what a computer knows of the server's set (122, FR-12209, FR-12212)", () => {
  const look = (
    w: Awaited<ReturnType<typeof world>>,
    store: FakeSecretStore,
    more: { mayMiss?: true } = {},
  ) =>
    requireNewestStore(w.deps, plan, {
      again: "opscrew provision",
      services: store.services,
      ...more,
    });

  it("goes on with its own set, and with none there leaves the answer to the Git host", async () => {
    const own = new FakeSecretStore({ OPSCREW_APP_ENV: ENV });
    expect(await look(await world(own), own)).toBe(true);
    const none = new FakeSecretStore();
    expect(await look(await world(none), none)).toBe(false);
  });

  it("stops a computer that never wrote it, naming the values and none of them", async () => {
    const store = new FakeSecretStore({ OPSCREW_APP_ENV: ENV });
    const error = await failure(look(await world(store, { byOther: true }), store));
    expect(error.message).toContain("no record that it ever wrote them");
    expect(error.message).toContain("SESSION_SECRET");
    expect(`${error.message} ${error.hint}`).not.toContain(SESSION);
  });

  it("stops one that lost a value the app has, before a new one is made", async () => {
    const store = new FakeSecretStore({ OPSCREW_APP_ENV: ENV });
    const w = await world(store);
    await writeFile(generatedValuesFile(w.deps), "{}");
    await writeAppValues(w.deps, plan, { app: { STRIPE_SECRET_KEY: KEY }, build: {} });
    expect((await failure(look(w, store))).code).toBe("PHASE_PRECONDITION");
  });

  it("lets only provision go on to a server it can't read yet", async () => {
    const store = new FakeSecretStore();
    const w = await world(store);
    const services = {
      remote: () => ({
        run: async () => {
          throw new Error("no route");
        },
      }),
    } as never;
    const ask = (more: { mayMiss?: true }) =>
      requireNewestStore(w.deps, plan, { again: "opscrew provision", services, ...more });
    expect((await failure(ask({}))).code).toBe("COMMAND_FAILED");
    expect(await ask({ mayMiss: true })).toBe(false);
  });
});

describe("the recovery copy's first key (122, FR-12202)", () => {
  it("is never made by a run that would store it at the Git host", async () => {
    const { deps } = await world(new FakeSecretStore());
    const recovery = { sealFirstKey: async () => undefined };
    const error = await failure(requireKeyOffGitHost(deps, plan, recovery, true));
    expect(error.message).toContain("OPSCREW_RECOVERY_KEY");
    await requireKeyOffGitHost(deps, plan, {}, true);
    await requireKeyOffGitHost(deps, testPlan(), recovery, true);
  });
});
