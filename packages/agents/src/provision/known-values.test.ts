// The app's values on a second computer (#580): OpsCrew never gives a running app new values, or
// older ones, because the computer it runs on doesn't know the ones the app has.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostFacts } from "@opscrew/connector-ssh-host";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import { recordOwnServer } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  FakeGitHub,
  FakeHostServer,
  freshFacts,
  OWN_IPV4,
  OwnEngine,
  ownCloudflare,
  ownPlan,
  ownRunner,
  PUBLIC_CHANGES,
  publicOutputs,
  ScriptedApprovalHandler,
  type TestPhaseDeps,
} from "../testing";
import { changeAppValues, checkValueChange } from "../values";
import { runProvision } from "./run";
import { setSecretAt } from "./secrets";
import type { ProvisionOptions } from "./types";

const APP_ENV = "OPSCREW_APP_ENV";
const DB_ENV = "OPSCREW_SERVICE_DB_ENV";
const VALUES = [APP_ENV, DB_ENV];

interface WorldOptions {
  plan?: DeployPlan;
  /** The server has the app's env files: a deploy ran there. */
  deployed?: boolean;
}

/** The `shop` app on the user's own server without a domain, and the computers that provision it. */
async function world(o: WorldOptions = {}) {
  const project = await createProject(o.plan ?? ownPlan({ domain: null }));
  const host = new FakeHostServer(freshFacts());
  const github = new FakeGitHub();
  const homes = await mkdtemp(join(tmpdir(), "opscrew-computers-"));
  /** One computer: OpsCrew's folder of the checkout and its home, apart from the other ones'. */
  const computer = async (name: string, env: Record<string, string> = {}) => {
    const state = join(project.root, ".opscrew");
    const kept = join(homes, name, "state");
    const handler = new ScriptedApprovalHandler(() => true);
    const engine = new OwnEngine(PUBLIC_CHANGES, publicOutputs());
    const services = {
      engine: async () => engine,
      github,
      cloudflare: ownCloudflare(),
      tcpConnect: async () => true,
      sleep: async () => undefined,
      own: { host, homeDir: homes },
    };
    /** Runs `work` with this computer's folder in the checkout. */
    const here = async <T>(work: (deps: PhaseDeps) => Promise<T>): Promise<T> => {
      await rm(state, { recursive: true, force: true });
      await cp(kept, state, { recursive: true }).catch(() => undefined);
      const deps = await createTestPhaseDeps({
        root: project.root,
        env: { ...process.env, OPSCREW_HOME: join(homes, name, "home"), ...env },
        runner: ownRunner(),
        approvalHandler: handler,
      });
      computers[name] = deps;
      await recordOwnServer(deps.paths, {
        host: OWN_IPV4,
        port: 22,
        user: "root",
        agent: true,
        reachable: true,
      });
      try {
        return await work(deps);
      } finally {
        await rm(kept, { recursive: true, force: true });
        await cp(state, kept, { recursive: true });
      }
    };
    return {
      handler,
      here,
      provision: (options: ProvisionOptions = {}) =>
        here((deps) => runProvision(deps, { services, hostKey: ED25519_FINGERPRINT, ...options })),
      /** A file of this computer's private folder for the app. */
      file: async (file: string) => join((await here(async (d) => d.paths)).projectHomeDir, file),
      /** What the last run said. */
      said: () => computers[name]?.reporter.text() ?? "",
    };
  };
  const computers: Record<string, TestPhaseDeps> = {};
  /** The deploy ran: the server has the app's settings now. */
  const deploy = () => {
    const file = (name: string) =>
      ({ app: "shop", name, kind: "file", sha256: null }) as HostFacts["runtimeFiles"][number];
    host.facts = { ...host.facts, runtimeFiles: [file("app.env"), file("db.env")] };
  };
  const values = () => Object.fromEntries(VALUES.map((name) => [name, github.secrets.get(name)]));
  return { ...project, host, github, computer, deploy, values };
}

type World = Awaited<ReturnType<typeof world>>;
type Computer = Awaited<ReturnType<World["computer"]>>;

/** What `work` stops with, once nothing was asked, stored or changed on the server. */
async function stops(w: World, c: Computer, work: () => Promise<unknown>): Promise<OpsCrewError> {
  const [before, applies, asked] = [w.values(), w.host.applies.length, c.handler.requests.length];
  const error = await work().then(
    () => new Error("it went on"),
    (e: unknown) => e as Error,
  );
  expect(error.message).toContain("Nothing was changed");
  expect(error).toBeInstanceOf(OpsCrewError);
  expect(w.values()).toEqual(before);
  expect(w.host.applies).toHaveLength(applies);
  expect(c.handler.requests).toHaveLength(asked);
  return error as OpsCrewError;
}

const secretOf = (text: string | undefined) => /^SESSION_SECRET=(.+)$/m.exec(text ?? "")?.[1] ?? "";

describe.skipIf(!findExecutable("git"))("provision on a second computer (#580)", () => {
  it.each(["the deploy ran", "it is only set up"])(
    "stops before any change when the app is there and this computer has no record (%s)",
    async (state) => {
      const w = await world();
      const [first, second] = [await w.computer("first"), await w.computer("second")];
      await first.provision();
      if (state === "the deploy ran") w.deploy();
      const kept = secretOf(w.values()[APP_ENV]);
      const error = await stops(w, second, () => second.provision());
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toMatch(/SESSION_SECRET/);
      expect(error.message).toMatch(/password of db/);
      expect(`${error.message}${error.hint}`).not.toContain(kept);
      await stops(w, second, () => second.provision({ planOnly: true }));
    },
  );

  it("names the restore only where a recovery copy can be restored", async () => {
    const w = await world();
    const [first, second] = [await w.computer("first"), await w.computer("second")];
    await first.provision();
    // The first computer made a copy, which this checkout doesn't have.
    await rm(join(w.root, "opscrew", "secrets.sops.json"), { force: true });
    const without = await stops(w, second, () => second.provision());
    expect(without.hint).not.toContain("secrets restore");
    expect(without.hint).toMatch(/on the computer that set the app up/);
  });

  it("goes on where the plan was never applied, and with a first run that was cut", async () => {
    const w = await world();
    const first = await w.computer("first");
    // The secrets are stored, and the run stops before the pull request.
    const create = w.github.createPullRequest.bind(w.github);
    w.github.createPullRequest = async () => {
      throw new Error("the terminal closed");
    };
    await expect(first.provision()).rejects.toThrow("the terminal closed");
    w.github.createPullRequest = create;
    const before = w.values();
    await first.provision();
    expect(w.values()).toEqual(before);
  });

  it("goes on for an app whose only values are the user's own", async () => {
    const base = ownPlan({ domain: null, postgres: false });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, env: [{ name: "STRIPE_KEY", secret: true, source: "user" }] },
    });
    const w = await world({ plan });
    await writeFile(join(w.root, ".env"), "STRIPE_KEY=mine\n");
    const env = { OPSCREW_APP_ENV_FILE: ".env" };
    await (await w.computer("first", env)).provision();
    w.deploy();
    await (await w.computer("second", env)).provision();
    expect(w.github.secrets.get(APP_ENV)).toContain("STRIPE_KEY=");
  });

  it("goes on with the generated value the values file gives, where no service has a password", async () => {
    const w = await world({ plan: ownPlan({ domain: null, postgres: false }) });
    await (await w.computer("first")).provision();
    w.deploy();
    const kept = secretOf(w.github.secrets.get(APP_ENV));
    const bare = await w.computer("second");
    expect((await stops(w, bare, () => bare.provision())).hint).toContain("OPSCREW_APP_ENV_FILE");
    await writeFile(join(w.root, ".env"), `SESSION_SECRET=${kept}\n`);
    await (await w.computer("second", { OPSCREW_APP_ENV_FILE: ".env" })).provision();
    expect(secretOf(w.github.secrets.get(APP_ENV))).toBe(kept);
  });

  it("changes no deploy secret with --no-secrets, so it goes on there", async () => {
    const w = await world();
    await (await w.computer("first")).provision();
    const before = w.values();
    await (await w.computer("second")).provision({ secrets: false });
    expect(w.values()).toEqual(before);
  });
});

/** Another computer, with the app's record, stores the same secrets anew. */
async function storedElsewhere(w: World, names: readonly string[] = [APP_ENV]) {
  for (const name of names) {
    await w.github.setActionsSecret(
      "acme",
      "shop",
      name,
      `${w.github.secrets.get(name)}CHANGED=1\n`,
    );
  }
}

describe.skipIf(!findExecutable("git"))("provision with older values than GitHub's (#580)", () => {
  it.each([
    [APP_ENV, "SESSION_SECRET"],
    [DB_ENV, "the password of db"],
  ])("stops before any change when %s was stored elsewhere since", async (secret, named) => {
    const w = await world();
    const first = await w.computer("first");
    await first.provision();
    await first.provision();
    await storedElsewhere(w, [secret]);
    const error = await stops(w, first, () => first.provision());
    expect(error.message).toContain(secret);
    expect(error.message).toContain(named);
    expect(error.hint).not.toContain("secrets restore");
    await stops(w, first, () => first.provision({ planOnly: true }));
  });

  it("compares GitHub's own times, whatever this computer's clock says", async () => {
    const w = await world();
    const first = await w.computer("first");
    await first.provision();
    const dates = JSON.parse(await readFile(await first.file("secret_dates.json"), "utf8"));
    expect(dates.dates[APP_ENV]).toBe(w.github.secretDates.get(APP_ENV));
    // Names and dates, never a value.
    expect(JSON.stringify(dates)).not.toContain(secretOf(w.values()[APP_ENV]));
  });

  it("goes on once the values file has every value the secret holds", async () => {
    const w = await world({ plan: ownPlan({ domain: null, postgres: false }) });
    const first = await w.computer("first");
    await first.provision();
    await w.github.setActionsSecret("acme", "shop", APP_ENV, "SESSION_SECRET=newer\n");
    expect((await stops(w, first, () => first.provision())).hint).toContain("OPSCREW_APP_ENV_FILE");
    await writeFile(join(w.root, ".env"), "SESSION_SECRET=newer\n");
    await (await w.computer("first", { OPSCREW_APP_ENV_FILE: ".env" })).provision();
    expect(secretOf(w.github.secrets.get(APP_ENV))).toBe("newer");
  });

  it("goes on after its own writes: another command's, and one cut in the middle", async () => {
    const w = await world();
    const first = await w.computer("first");
    await first.provision();
    const github = { api: w.github, owner: "acme", repo: "shop" };
    const text = w.github.secrets.get(APP_ENV) ?? "";
    await first.here((deps) => setSecretAt(deps, github, { name: APP_ENV }, text));
    await first.provision();
    // GitHub has the secret, and the run ends before it says when.
    const read = w.github.actionsSecretUpdatedAt.bind(w.github);
    w.github.actionsSecretUpdatedAt = async () => {
      throw new Error("the terminal closed");
    };
    await first
      .here((deps) => setSecretAt(deps, github, { name: APP_ENV }, text))
      .catch(() => undefined);
    w.github.actionsSecretUpdatedAt = read;
    await first.provision();
  });

  it("goes on with a record from before OpsCrew kept the dates, and says so once", async () => {
    const w = await world();
    const first = await w.computer("first");
    await first.provision();
    await rm(await first.file("secret_dates.json"));
    await first.provision();
    const note = /can't tell whether another computer/;
    expect(first.said()).toMatch(note);
    await first.provision();
    expect(first.said()).not.toMatch(note);
  });

  it("stops `opscrew values set` the same way, before its approval", async () => {
    const plan = ownPlan({ domain: null });
    const w = await world({
      plan: DeployPlanSchema.parse({
        ...plan,
        app: {
          ...plan.app,
          env: [...plan.app.env, { name: "STRIPE_KEY", secret: true, source: "user" }],
        },
      }),
    });
    await writeFile(join(w.root, ".env"), "STRIPE_KEY=mine\n");
    const first = await w.computer("first", { OPSCREW_APP_ENV_FILE: ".env" });
    await first.provision();
    const github = { api: w.github, owner: "acme", repo: "shop", defaultBranch: "main" };
    const set = (value: string) =>
      first.here(async (deps) => {
        const now = await readArtifact("plan", deps.paths.files.plan);
        const checked = await checkValueChange(deps, now, { set: ["STRIPE_KEY"], unset: [] });
        return changeAppValues(deps, now, checked, { STRIPE_KEY: value }, github);
      });
    await set("second");
    await set("third");
    await storedElsewhere(w);
    const error = await stops(w, first, () => set("fourth"));
    expect(error.message).toContain("SESSION_SECRET");
  });

  it("reads the date where the environment's secrets are: its GitHub environment", async () => {
    const base = ownPlan({ domain: null });
    const w = await world({ plan: base });
    const first = await w.computer("first");
    await first.provision();
    const plan = await readArtifact("plan", join(w.root, "opscrew", "plan.yaml"));
    await writeArtifact("plan", join(w.root, "opscrew", "plan.yaml"), {
      ...plan,
      environment: { name: "prod", secrets: "environment" },
    });
    await first.provision();
    const [env] = [...w.github.environments.keys()];
    expect(w.github.environments.get(env ?? "")?.has(APP_ENV)).toBe(true);
    await first.provision();
    await w.github.setEnvironmentSecret("acme", "shop", env ?? "", APP_ENV, "SESSION_SECRET=newer");
    const error = await first.provision().catch((e: unknown) => e as OpsCrewError);
    expect((error as OpsCrewError).message).toContain("SESSION_SECRET");
  });
});
