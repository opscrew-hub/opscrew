// Feature 122, T12206: an environment's deploy secrets move to the app's own server and back, and the
// commands say where they are (FR-12210, FR-12211, FR-12213, SC-12202, D7, D9).
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { gitPlatform } from "@opscrew/git-platforms";
import type { RuntimeContext } from "@opscrew/iac-templates";
import { type DeployPlan, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordTeardown, removeDeploySecrets } from "../destroy/common";
import { environmentPaths } from "../environments/paths";
import { generatedValuesFile } from "../shared/app-secrets";
import { keptStoreVersion } from "../shared/secret-dates";
import {
  deploySecretsDrift,
  deploySecretsStatusLines,
  hostCopiesCheck,
} from "../status/server-secrets";
import {
  createTestPhaseDeps,
  FakeGitHub,
  FakeSecretStore,
  FIRST_STORE_VERSION,
  ScriptedApprovalHandler,
  ScriptedRunner,
  storeServerSecrets,
  testPlan,
  withServerSecrets,
  writeStagingPlan,
} from "../testing";
import { changeAppValues, checkValueChange, serverSecretsNote } from "../values";
import { writeAppValues } from "../values/record";
import { changeAgentValues } from "./agent-values";
import { setDeploySecrets } from "./secrets";
import { movingBack, requireMovedBack } from "./server-secrets";
import {
  endMoveBack,
  removeHostCopies,
  requireAgentsAtHost,
  secretsLeftAtHost,
} from "./server-secrets-move";
import { provisionServerSecrets, REST_ON_SERVER } from "./server-secrets-provision";

const atHost = testPlan({ deployed: true });
const plan = withServerSecrets(atHost);
const KEY = fakeSecret("stripe-live-key", "move-key");
const NEW_KEY = fakeSecret("stripe-live-key", "move-new");
const PASSWORD = fakeSecret("generic-password", "move-db");
const SSH_KEY = fakeSecret("private-key-pem", "move-deploy");
const TOKEN = fakeSecret("github-token", "move-agent");
const RECORDED = {
  app: {
    DATABASE_URL: `postgres://app:${PASSWORD}@db:5432/app`,
    SESSION_SECRET: PASSWORD,
    STRIPE_SECRET_KEY: KEY,
  },
  build: {},
};
const ENV = Object.entries(RECORDED.app)
  .map(([name, value]) => `${name}=${value}\n`)
  .join("");
const SECRETS = {
  OPSCREW_APP_ENV: ENV,
  OPSCREW_BUILD_ENV: "PUBLIC_URL=https://shop.example.com\n",
  OPSCREW_HOST: "203.0.113.10",
  OPSCREW_SSH_PRIVATE_KEY: SSH_KEY,
  OPSCREW_SSH_KNOWN_HOSTS: "203.0.113.10 ssh-ed25519 key",
};
const MOVED = Object.keys(SECRETS).filter((name) => name !== "OPSCREW_BUILD_ENV");

/** An app at GitHub, its server, and the deploy branch as GitHub has it. */
async function world(options: { approve?: (title: string) => boolean } = {}) {
  const handler = new ScriptedApprovalHandler(({ title }) => options.approve?.(title) ?? true);
  /** The pipeline on the deploy branch; `null`: none there; `undefined`: the branch can't be fetched. */
  const branch: { pipeline: string | null | undefined } = { pipeline: "secrets.OPSCREW_APP_ENV" };
  const runner = new ScriptedRunner((_command, args) => {
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
    if (args.includes("fetch"))
      return { ...ok(""), exitCode: branch.pipeline === undefined ? 1 : 0 };
    if (args.includes("rev-parse")) return ok("c".repeat(40));
    if (args.includes("show")) {
      return branch.pipeline !== null && String(args.at(-1)).endsWith(plan.cicd.workflowPath)
        ? ok(branch.pipeline ?? "")
        : { ...ok(""), exitCode: 1 };
    }
    return ok("");
  });
  const deps = await createTestPhaseDeps({ approvalHandler: handler, runner });
  await writeArtifact("plan", deps.paths.files.plan, plan);
  await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
  await writeFile(
    generatedValuesFile(deps),
    JSON.stringify({ dbPassword: PASSWORD, env: { SESSION_SECRET: PASSWORD } }),
  );
  await writeAppValues(deps, plan, RECORDED);
  const store = new FakeSecretStore();
  await store.reach(deps);
  const api = new FakeGitHub();
  const github = { api, owner: "acme", repo: "shop", defaultBranch: "main" };
  const move = {
    command: "opscrew provision",
    phase: "provision" as const,
    services: store.services,
  };
  /** `opscrew provision`'s steps for the deploy secrets of `p`. */
  const provision = async (p: DeployPlan) => {
    const set = (rest: object) =>
      setDeploySecrets(deps, github as never, p, SECRETS, [], "provision", rest);
    if (p === atHost) {
      await set({});
      await endMoveBack(deps, p, github, move);
      return;
    }
    await provisionServerSecrets(deps, p, {
      ctx: {} as RuntimeContext,
      secrets: SECRETS,
      variableNames: [],
      atHost: () => set({ restOnServer: true, about: REST_ON_SERVER }),
      ...move,
    });
    await removeHostCopies(deps, p, github as never, move);
  };
  /** The pull request is merged, and a deploy with its pipeline works. */
  const deploy = (p: DeployPlan) => {
    branch.pipeline = p === atHost ? "secrets.OPSCREW_APP_ENV" : "cd .deploy-secrets";
    if (p !== atHost) store.used = store.version;
  };
  const change = async (p: DeployPlan, value: string) => {
    const names = { set: ["STRIPE_SECRET_KEY"], unset: [] };
    const checked = await checkValueChange(deps, p, names);
    const services = store.services as { remote: never; host: never };
    return changeAppValues(deps, p, checked, { STRIPE_SECRET_KEY: value }, github, services);
  };
  /** Everything a person, the audit or a log sees. */
  const seen = () =>
    JSON.stringify([
      handler.requests,
      deps.reporter.lines,
      deps.audit.entries,
      store.commands,
      store.applied.map((each) => each.plan),
    ]);
  const said = () => deps.reporter.lines.map((line) => JSON.stringify(line)).join("\n");
  const titles = () => handler.requests.map(({ title }) => title);
  return {
    deps,
    handler,
    branch,
    store,
    api,
    github,
    move,
    provision,
    deploy,
    change,
    seen,
    said,
    titles,
  };
}

async function failure(work: Promise<unknown>): Promise<OpsCrewError> {
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

const DELETES = "Delete 4 deploy secrets from GitHub for acme/shop";

describe("moving to the app's own server (122, FR-12210, SC-12202)", () => {
  it("keeps GitHub's until a deploy read the server's, then deletes them by their names", async () => {
    const w = await world();
    await w.provision(atHost);
    expect([...w.api.secrets.keys()].sort()).toEqual(Object.keys(SECRETS).sort());

    await w.provision(plan);
    expect(w.store.secrets?.OPSCREW_APP_ENV).toBe(ENV);
    expect([...w.api.secrets.keys()].sort()).toEqual(Object.keys(SECRETS).sort());
    expect(w.said()).toContain("they stay until a deploy has read the server's");

    w.deploy(plan);
    await w.provision(plan);
    expect([...w.api.secrets.keys()]).toEqual(["OPSCREW_BUILD_ENV"]);
    const asked = w.handler.requests.at(-1);
    expect(asked?.title).toBe(DELETES);
    for (const name of MOVED) expect(asked?.details).toContain(name);
    expect(asked?.details).not.toContain("OPSCREW_BUILD_ENV");
    for (const value of [KEY, PASSWORD, SSH_KEY]) expect(w.seen()).not.toContain(value);
    const record = JSON.parse(await readFile(w.deps.paths.files.deploySecrets, "utf8"));
    expect(record.names).toEqual(["OPSCREW_BUILD_ENV"]);

    // Nothing is left to ask for, and a change of a value goes to the server alone.
    await w.provision(plan);
    expect(w.titles().filter((title) => title === DELETES)).toHaveLength(1);
    await w.change(plan, NEW_KEY);
    expect(w.store.secrets?.OPSCREW_APP_ENV).toContain(NEW_KEY);
    expect([...w.api.secrets.values()].join()).not.toContain(NEW_KEY);
  });

  it("names what rotate replaces and what only the user can, without a value", async () => {
    const w = await world();
    await w.provision(atHost);
    await w.provision(plan);
    w.deploy(plan);
    await w.provision(plan);
    expect(w.said()).toContain("still knows their values");
    expect(w.said()).toMatch(/OpsCrew replaces [^:]*\bdb\b/);
    expect(w.said()).toMatch(/OpsCrew replaces [^:]*deploy-key/);
    expect(w.said()).toMatch(/Only you can replace [^:]*STRIPE_SECRET_KEY/);
  });

  it("keeps them when the user refuses, before a deploy, and while the branch has the old pipeline or can't be read", async () => {
    for (const how of ["refused", "no deploy", "old pipeline", "no branch"]) {
      const w = await world({ approve: (title) => how !== "refused" || title !== DELETES });
      await w.provision(atHost);
      await w.provision(plan);
      w.deploy(plan);
      // Merged, and its deploy failed or hasn't run.
      if (how === "no deploy") w.store.used = undefined;
      if (how === "old pipeline") w.branch.pipeline = "secrets.OPSCREW_APP_ENV";
      if (how === "no branch") w.branch.pipeline = undefined;
      await w.provision(plan);
      expect([...w.api.secrets.keys()].sort()).toEqual(Object.keys(SECRETS).sort());
      expect(w.titles().includes(DELETES)).toBe(how === "refused");
      if (how === "refused") expect(w.said()).toContain("still has the app's");
    }
  });

  it("keeps one that another environment also reads, and deletes the rest", async () => {
    const w = await world();
    await w.provision(atHost);
    await w.provision(plan);
    w.deploy(plan);
    await writeStagingPlan(w.deps.paths.root, atHost);
    const staging = environmentPaths(w.deps.paths, "staging").files.deploySecrets;
    await mkdir(dirname(staging), { recursive: true });
    await writeFile(staging, JSON.stringify({ repo: "acme/shop", names: ["OPSCREW_HOST"] }));
    await w.provision(plan);
    expect([...w.api.secrets.keys()].sort()).toEqual(["OPSCREW_BUILD_ENV", "OPSCREW_HOST"]);
    expect(w.said()).toContain("another app or environment also reads it");
    const asked = w.handler.requests.at(-1);
    expect(asked?.title).toBe("Delete 3 deploy secrets from GitHub for acme/shop");
    expect(asked?.details).not.toContain("OPSCREW_HOST");
  });

  it("finds them in a GitHub environment, and the agent's token", async () => {
    const w = await world();
    const names = new Map([
      ["OPSCREW_APP_ENV", ENV],
      ["OPSCREW_AGENT_TOKEN", TOKEN],
    ]);
    w.api.environments.set("production", names);
    await writeFile(
      w.deps.paths.files.deploySecrets,
      JSON.stringify({
        repo: "acme/shop",
        names: ["OPSCREW_APP_ENV"],
        environment: "production",
        createdEnvironment: true,
      }),
    );
    await w.provision(plan);
    w.deploy(plan);
    await w.provision(plan);
    expect([...names.keys()]).toEqual([]);
    expect(w.said()).toContain("the token of the dashboard's agent");
    // `destroy` still knows the environment OpsCrew made.
    const record = JSON.parse(await readFile(w.deps.paths.files.deploySecrets, "utf8"));
    expect(record).toMatchObject({ environment: "production", createdEnvironment: true });
  });

  it("does the same at another Git host, where rotate replaces nothing yet", async () => {
    const w = await world();
    const gitlab: DeployPlan = {
      ...plan,
      cicd: {
        provider: "gitlab-ci",
        workflowPath: plan.cicd.workflowPath,
        registry: "gitlab-registry",
      } as DeployPlan["cicd"],
    };
    const held = new Set(Object.keys(SECRETS));
    const host = {
      platform: gitPlatform("gitlab"),
      remote: { host: "gitlab.com", owner: "acme", repo: "shop", fullPath: "acme/shop" },
      defaultBranch: "main",
      client: {
        secretExists: async (_remote: unknown, name: string) => held.has(name),
        deleteSecret: async (_remote: unknown, name: string) => held.delete(name),
      },
    };
    await storeServerSecrets(w.deps, gitlab, {
      values: { OPSCREW_APP_ENV: ENV, OPSCREW_SSH_PRIVATE_KEY: SSH_KEY },
      remove: "others",
      ...w.move,
    });
    await removeHostCopies(w.deps, gitlab, host as never, w.move);
    expect([...held].sort()).toEqual(Object.keys(SECRETS).sort());

    w.deploy(gitlab);
    await removeHostCopies(w.deps, gitlab, host as never, w.move);
    expect([...held]).toEqual(["OPSCREW_BUILD_ENV"]);
    expect(w.titles()).toContain("Delete 4 deploy secrets from GitLab for acme/shop");
    expect(w.said()).not.toContain("OpsCrew replaces");
    expect(w.said()).toMatch(/can't replace [^.]*\bdb\b[^.]* for a repository on GitLab yet/);
    expect(w.said()).toMatch(/Only you can replace [^:]*SESSION_SECRET/);
    for (const value of [KEY, PASSWORD, SSH_KEY]) expect(w.seen()).not.toContain(value);
  });

  it("lets no command change one value while a deploy may still read GitHub's", async () => {
    const w = await world();
    await w.provision(atHost);
    await w.provision(plan);
    const error = await failure(w.change(plan, NEW_KEY));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("No deploy has read");
    expect(w.store.secrets?.OPSCREW_APP_ENV).toBe(ENV);
    // The agents' own connection was never OpsCrew's there.
    await changeAgentValues(w.deps, plan, {
      set: { OPSCREW_AGENT_TOKEN: TOKEN },
      unset: [],
      services: w.store.services,
    });
    expect(w.store.secrets?.OPSCREW_AGENT_TOKEN).toBe(TOKEN);
    w.deploy(plan);
    await w.change(plan, NEW_KEY);
    expect(w.store.secrets?.OPSCREW_APP_ENV).toContain(NEW_KEY);
  });

  it("changes none on a computer without a record while the branch reads GitHub's", async () => {
    const w = await world();
    await w.provision(atHost);
    await rm(w.deps.paths.files.deploySecrets);
    await w.provision(plan);
    const error = await failure(w.change(plan, NEW_KEY));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("still reads the Git host's");
    expect(w.store.secrets?.OPSCREW_APP_ENV).toBe(ENV);
    // Merged: the next deploy reads the server's, though none has yet.
    w.branch.pipeline = "cd .deploy-secrets";
    await w.change(plan, NEW_KEY);
    expect(w.store.secrets?.OPSCREW_APP_ENV).toContain(NEW_KEY);
  });

  it("changes one of an app that never had any at GitHub before its first deploy", async () => {
    for (const pipeline of [null, undefined]) {
      const w = await world();
      w.branch.pipeline = pipeline;
      await w.provision(plan);
      await w.change(plan, NEW_KEY);
      expect(w.store.secrets?.OPSCREW_APP_ENV).toContain(NEW_KEY);
    }
  });
});

describe("moving back to the Git host (122, FR-12210)", () => {
  async function moved(options: Parameters<typeof world>[0] = {}) {
    const w = await world(options);
    await w.provision(atHost);
    await w.provision(plan);
    w.deploy(plan);
    await w.provision(plan);
    return w;
  }

  it("stores them at GitHub first, and removes the server's once no deploy reads them", async () => {
    const w = await moved();
    await w.provision(atHost);
    expect([...w.api.secrets.keys()].sort()).toEqual(Object.keys(SECRETS).sort());
    expect(w.store.secrets?.OPSCREW_APP_ENV).toBe(ENV);
    expect(w.said()).toContain("keeps its deploy secrets until the deploys read them");
    expect(await movingBack(w.deps, atHost)).toBe(true);

    const error = await failure(w.change(atHost, NEW_KEY));
    expect(error.message).toContain("isn't finished");
    expect(w.api.secrets.get("OPSCREW_APP_ENV")).toBe(ENV);

    w.deploy(atHost);
    await w.provision(atHost);
    expect(w.store.secrets).toBeUndefined();
    expect(w.handler.requests.at(-1)).toMatchObject({
      kind: "host-apply",
      title: "Remove the app's deploy secrets from its own server",
    });
    expect(await keptStoreVersion(w.deps.paths)).toBeUndefined();
    await requireMovedBack(w.deps, atHost);
    for (const value of [KEY, PASSWORD, SSH_KEY]) expect(w.seen()).not.toContain(value);
  });

  it("changes no value over an old mark while the deploy branch reads GitHub's again", async () => {
    const w = await moved();
    await w.provision(atHost);
    w.deploy(atHost);
    // Back on the server without the last provision, and without a merge: the mark is the old one.
    await w.provision(plan);
    expect(w.store.used).toBe(w.store.version);
    expect(w.api.secrets.get("OPSCREW_APP_ENV")).toBe(ENV);
    for (const [pipeline, why] of [
      ["secrets.OPSCREW_APP_ENV", "still reads the Git host's"],
      [null, "has no pipeline"],
      [undefined, "couldn't read the deploy branch"],
    ] as const) {
      w.branch.pipeline = pipeline;
      const error = await failure(w.change(plan, NEW_KEY));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(why);
    }
    expect(w.store.secrets?.OPSCREW_APP_ENV).toBe(ENV);
    // Merged: the next deploy reads the server's.
    w.deploy(plan);
    await w.change(plan, NEW_KEY);
    expect(w.store.secrets?.OPSCREW_APP_ENV).toContain(NEW_KEY);
  });

  it("changes none with the record of an earlier move while the branch reads GitHub's again", async () => {
    const w = await moved();
    const record = await readFile(w.deps.paths.files.deploySecrets, "utf8");
    // Another computer moves it back, deploys and moves it over once more, without a merge.
    await w.provision(atHost);
    w.deploy(atHost);
    await w.provision(plan);
    await writeFile(w.deps.paths.files.deploySecrets, record);
    const error = await failure(w.change(plan, NEW_KEY));
    expect(error.message).toContain("still reads the Git host's");
    expect(w.store.secrets?.OPSCREW_APP_ENV).toBe(ENV);
  });

  it("keeps the server's when the user refuses, and says how to go on", async () => {
    const w = await moved({ approve: (title) => !title.startsWith("Remove the app's") });
    await w.provision(atHost);
    w.deploy(atHost);
    await w.provision(atHost);
    expect(w.store.secrets?.OPSCREW_APP_ENV).toBe(ENV);
    expect(await movingBack(w.deps, atHost)).toBe(true);
    expect(w.said()).toContain("again to remove them");
  });

  it("stops while an agent's connection is on the server alone", async () => {
    const w = await moved();
    await changeAgentValues(w.deps, plan, {
      set: { OPSCREW_AGENT_TOKEN: TOKEN, OPSCREW_AGENT_URL: "wss://app.example.com/agent" },
      unset: [],
      services: w.store.services,
    });
    const check = (p: DeployPlan, serverAgent: "on" | undefined) =>
      requireAgentsAtHost(w.deps, p, w.github as never, { serverAgent });
    const error = await failure(check(atHost, undefined));
    expect(error.hint).toContain("OPSCREW_AGENT_TOKEN");
    expect(`${error.message} ${error.hint}`).not.toContain(TOKEN);
    await check(atHost, "on");
    await check(plan, undefined);
  });
});

describe("where the deploy secrets are (122, FR-12211, FR-12213)", () => {
  const status = (w: Awaited<ReturnType<typeof world>>, p = plan) =>
    deploySecretsStatusLines(w.deps, p, w.store.services).then((lines) => lines.join("\n"));
  const check = (w: Awaited<ReturnType<typeof world>>, p = plan) =>
    hostCopiesCheck(w.deps, p, { client: w.api, repo: { owner: "acme", repo: "shop" } });

  it("is said by status and values list, and verify warns of GitHub's copies", async () => {
    const w = await world();
    await w.provision(atHost);
    expect(await status(w, atHost)).toBe("");
    expect(await check(w, atHost)).toBeUndefined();
    await w.provision(plan);
    expect(await status(w)).toContain("on your server");
    expect(await status(w)).toContain("No deploy has read them yet");
    expect(await status(w)).toContain("still has 4 of them");
    const left = await check(w);
    expect(left?.status).toBe("warn");
    for (const name of MOVED) expect(left?.message).toContain(name);
    w.deploy(plan);
    await w.provision(plan);
    expect(await status(w)).not.toContain("still has");
    expect((await check(w))?.status).toBe("pass");
    expect((await hostCopiesCheck(w.deps, plan, {}))?.status).toBe("warn");
    expect(serverSecretsNote(plan)).toContain("on your server");
    expect(serverSecretsNote(atHost)).toBeUndefined();
    await w.provision(atHost);
    expect(await status(w, atHost)).toContain("still on your server");
  });

  it("is compared by drift: gone, open to others, or another computer's", async () => {
    const w = await world();
    const notes: string[] = [];
    const drift = (p = plan) => deploySecretsDrift(w.deps, p, w.store.services, notes);
    expect(await drift()).toEqual([]);
    await w.provision(plan);
    expect(await drift()).toEqual([]);
    const { version } = w.store;
    w.store.version = FIRST_STORE_VERSION;
    expect(await drift()).toMatchObject([{ area: "deploy-secrets", restoredByProvision: false }]);
    w.store.version = version;
    w.store.damaged = true;
    expect(await drift()).toMatchObject([{ restoredByProvision: true }]);
    w.store.damaged = false;
    w.store.left = true;
    expect(await drift()).toMatchObject([{ restoredByProvision: true }]);
    await w.provision(plan);
    expect(w.store.left).toBe(false);
    expect(await drift()).toEqual([]);
    w.store.secrets = undefined;
    expect((await drift())[0]?.detail).toContain("is gone");
    expect(notes).toEqual([]);
    expect(await drift(atHost)).toEqual([]);
    expect(notes).toHaveLength(1);
  });

  it("goes with the app, what GitHub still had before the move included", async () => {
    const w = await world();
    await w.provision(atHost);
    await w.provision(plan);
    expect((await secretsLeftAtHost(w.deps, plan, w.github as never)).places).toHaveLength(4);
    await removeDeploySecrets(w.deps, w.github as never, {
      plan,
      done: "The app is gone.",
      reach: "the server",
    });
    expect([...w.api.secrets.keys()]).toEqual([]);
    await recordTeardown(w.deps, plan, [], { summary: "gone", forgetAddress: true });
    expect(await keptStoreVersion(w.deps.paths)).toBeUndefined();
  });
});
