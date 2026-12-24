/**
 * An app on a server of its cloud's with Docker Compose, with the database and cache the cloud runs
 * (issue #540): its settings go with its deploy, as a server's do, so provision sets the database's
 * password and gives the deploy workflow their addresses. The cloud and GitHub are fakes.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedCloudAppServices, ManagedCloudConnector } from "@opscrew/contracts";
import { DEPLOY_SECRETS } from "@opscrew/iac-templates";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { AwsProvisionResult } from "./aws/provision";
import { storeEc2ComposeDeploySecrets } from "./aws/server";
import { rotateCloudAppSecrets } from "./rotate/cloud";
import { FakeGitHub, HOST_KEY } from "./testing";
import type { ScriptedApprovalHandler } from "./testing/deps";
import {
  type ManagedCloudProjectOptions,
  managedCloudProject,
  provisionWithValues,
  writeManagedState,
} from "./testing/managed-cloud";
import { readAppValues, writeAppValues } from "./values/record";

const HOST = "203.0.113.10";
const APP_SECRET = "the-users-own-value";

/** The servers, with how the design is asked for one. */
const HOSTS = [{ id: "aws", set: "compute.service=ec2-compose" }] as const;

const variable = (name: string) => ({
  name,
  files: ["src/app.ts"],
  clientExposed: false,
  secretLikely: true,
});

const OUTPUTS = {
  instance_public_ip: HOST,
  database_host: "db.internal",
  database_port: 5432,
  database_name: "app",
  database_user: "opscrew",
  database_instance: "shop-api-prod-db",
  cache_host: "cache.internal",
  cache_port: 6379,
};

async function project(
  { id, set }: (typeof HOSTS)[number],
  options: ManagedCloudProjectOptions = {},
) {
  const passwords: string[] = [];
  let fails = false;
  const cloud: Partial<ManagedCloudConnector> = {
    storedSecrets: async () => {
      throw new Error("a server's app has nothing in the cloud's secret store");
    },
    storedValues: async () => [],
    setDatabasePassword: async ({ password }) => {
      if (fails) throw new Error("the database is not ready");
      passwords.push(password);
    },
  };
  const made = await managedCloudProject(id, {
    deployed: false,
    setFlags: [set],
    facts: {
      envVars: ["APP_SECRET", "AUTH_SECRET", "DATABASE_URL", "REDIS_URL"].map(variable),
      services: [
        { kind: "postgres", evidence: ["dependency:prisma"], variable: "DATABASE_URL" },
        { kind: "redis", evidence: ["dependency:ioredis"], variable: "REDIS_URL" },
      ],
    },
    appServices: { database: { engine: "postgres" }, cache: { tls: true } },
    outputs: OUTPUTS,
    env: { APP_SECRET },
    cloud,
    ...options,
  });
  const { deps, engine } = made;
  engine.pending = [
    { address: "example.app", type: "example", name: "app", action: "create", destroys: false },
  ] as unknown as typeof engine.pending;
  const github = new FakeGitHub();
  const readPlan = (): Promise<DeployPlan> => readArtifact("plan", deps.paths.files.plan);
  /** `opscrew provision`: the cloud's part, then the deploy's secrets unless the terminal closes. */
  const provision = async (input: { planOnly?: boolean; closes?: true } = {}) => {
    const { closes, ...rest } = input;
    const plan = await readPlan();
    const result = await provisionWithValues(id, deps, { plan, engine, ...rest });
    if (result.applied) {
      engine.pending = [];
      await writeManagedState(deps, plan);
    }
    const { appEnvironment: environment } = result as Pick<AwsProvisionResult, "appEnvironment">;
    if (rest.planOnly !== true && closes !== true) {
      await storeEc2ComposeDeploySecrets(deps, {
        plan,
        github: { api: github, owner: "acme", repo: "shop", defaultBranch: "main" },
        host: HOST,
        knownHosts: `${HOST} ${HOST_KEY}\n`,
        services: {},
        ...(environment === undefined ? {} : { environment }),
      });
    }
    return result;
  };
  /** The settings GitHub holds for the deploy. */
  const settings = () => github.secrets.get(DEPLOY_SECRETS.appEnv) ?? "";
  return {
    ...made,
    passwords,
    settings,
    provision,
    readPlan,
    fail: (now: boolean) => {
      fails = now;
    },
  };
}

describe.each(HOSTS)("an app on a server of $id's with its database there (#540)", (host) => {
  it("sets the password in the approved apply, and deploys with the real addresses", async () => {
    const { deps, passwords, settings, provision, cloud } = await project(host);
    expect((await provision()).applied).toBe(true);
    const [password = "?"] = passwords;
    expect(password).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(settings()).toContain(
      `postgresql://opscrew:${password}@db.internal:5432/app?sslmode=require`,
    );
    expect(settings()).toContain("rediss://cache.internal:6379");
    expect(settings()).toContain(APP_SECRET);
    expect(settings()).toMatch(/^AUTH_SECRET=\S{32,}/m);
    expect(cloud.calls.map(({ method }) => method)).not.toContain("writeSecrets");
    const { requests } = deps.approvalHandler as ScriptedApprovalHandler;
    const apply = JSON.stringify(requests.filter(({ kind }) => kind === "iac-apply"));
    expect(apply).toContain("OpsCrew sets a password of its own for the database's user");
    const texts = JSON.stringify([requests, deps.audit.entries, deps.reporter.text()]);
    for (const value of [password, APP_SECRET]) expect(texts).not.toContain(value);
  });

  it("sets nothing again when nothing changed", async () => {
    const { engine, passwords, settings, provision } = await project(host);
    await provision();
    const before = settings();
    expect((await provision()).applied).toBe(false);
    expect(engine.applied).toBe(1);
    expect(passwords).toHaveLength(1);
    expect(settings()).toBe(before);
  });

  it("names a value it makes in the approval of the deploy's settings, with no change of the infrastructure", async () => {
    const envVars = [
      ...["APP_SECRET", "AUTH_SECRET"].map(variable),
      { ...variable("PAGE_SIZE"), secretLikely: false, hasDefault: true },
    ];
    const { deps, provision, readPlan } = await project(host, {
      facts: { envVars, services: [] },
      appServices: {},
    });
    await provision();
    const { AUTH_SECRET: _lost, ...app } = (await readAppValues(deps))?.app ?? {};
    await writeAppValues(deps, await readPlan(), { app, build: {} });
    const handler = deps.approvalHandler as ScriptedApprovalHandler;
    handler.requests.length = 0;
    await provision();
    const [secrets, ...others] = handler.requests;
    expect([secrets?.kind, others]).toEqual(["github-secrets", []]);
    expect(secrets?.details).toMatch(/OpsCrew makes AUTH_SECRET.*opscrew secrets restore/);
    expect(secrets?.details).toMatch(/PAGE_SIZE has no value here.*opscrew secrets restore/);
  });

  it("stops before the plan when a value is missing, naming it", async () => {
    const { engine, provision } = await project(host, { env: {} });
    await expect(provision()).rejects.toMatchObject({
      message: expect.stringContaining("APP_SECRET has no value"),
    });
    expect(engine.planned).toEqual([]);
  });

  it("finishes a first run that stopped at the password, with no change of the infrastructure", async () => {
    const { deps, engine, passwords, settings, provision, readPlan, fail } = await project(host);
    fail(true);
    await expect(provision()).rejects.toMatchObject({ code: "COMMAND_FAILED" });
    expect(settings()).toBe("");
    // The apply went through, so its state is there and the next plan finds nothing to change.
    engine.pending = [];
    await writeManagedState(deps, await readPlan());
    fail(false);
    await provision();
    expect(passwords).toHaveLength(1);
    expect(settings()).toContain(`:${passwords[0]}@db.internal`);
  });

  it("finishes a run whose terminal closed before the deploy had its settings", async () => {
    const { passwords, settings, provision } = await project(host);
    await provision({ closes: true });
    expect(settings()).toBe("");
    await provision();
    expect(new Set(passwords).size).toBe(1);
    expect(settings()).toContain(`:${passwords[0]}@db.internal`);
  });

  it("refuses a computer without the database's password, before anything", async () => {
    const { deps, engine, passwords, provision, readPlan } = await project(host);
    await writeManagedState(deps, await readPlan());
    await expect(provision()).rejects.toMatchObject({
      message: expect.stringMatching(/doesn't have the password.*Nothing was changed\./),
      hint: expect.stringContaining("opscrew rotate database"),
    });
    expect(engine.planned).toEqual([]);
    expect(passwords).toEqual([]);
  });

  describe("whose database is the user's own", () => {
    const OWN = "postgresql://me@db.example.com/shop";
    const before = { instance_public_ip: HOST };
    /** As OpsCrew 0.2.17 left it: with its record, and no address of the plan's database. */
    const earlier = async (record: Record<string, string> | undefined, env = {}) => {
      const made = await project(host, { env: { APP_SECRET, ...env } });
      const { deps, engine } = made;
      await writeManagedState(deps, await made.readPlan());
      engine.outputs = before;
      if (record !== undefined) {
        await writeAppValues(deps, { app: { env: [] } }, { app: record, build: {} });
      }
      return made;
    };
    const approval = (deps: { approvalHandler: unknown }) =>
      (deps.approvalHandler as ScriptedApprovalHandler).requests
        .filter(({ kind }) => kind === "iac-apply")
        .map(({ details = "" }) => details)
        .join();

    it("keeps it, and the approval names it", async () => {
      const { deps, engine, passwords, settings, provision } = await earlier({
        APP_SECRET,
        DATABASE_URL: OWN,
      });
      await provision();
      expect(settings()).toContain(OWN);
      expect(passwords).toEqual([]);
      expect(approval(deps)).toMatch(/DATABASE_URL stays as it is/);
      // Nothing was the app's Redis, so it gets the plan's cache, and the approval says so.
      expect(approval(deps)).toMatch(/gives the next deploy REDIS_URL/);
      // The plan's database is made now, and this computer has no password for it.
      engine.outputs = OUTPUTS;
      await provision();
      expect(settings()).toContain(OWN);
    });

    it("doesn't replace it from a computer without the record", async () => {
      const { engine, provision } = await earlier(undefined);
      await expect(provision()).rejects.toMatchObject({
        message: expect.stringMatching(/can't tell.*DATABASE_URL.*Nothing was changed/s),
        hint: expect.stringContaining("opscrew secrets restore"),
      });
      expect(engine.planned).toEqual([]);
    });

    it("keeps the one that computer's terminal names", async () => {
      const { settings, provision } = await earlier(undefined, {
        AUTH_SECRET: "signed-with-before",
        DATABASE_URL: OWN,
        REDIS_URL: "redis://queue.example.com",
      });
      await provision();
      expect(settings()).toContain(OWN);
      expect(settings()).toContain("redis://queue.example.com");
    });

    it("keeps what that terminal named in a run that only planned", async () => {
      const { deps, settings, provision } = await earlier(undefined, {
        AUTH_SECRET: "signed-with-before",
        DATABASE_URL: OWN,
        REDIS_URL: "redis://queue.example.com",
      });
      await provision({ planOnly: true });
      expect(deps.reporter.text()).not.toContain("example.com");
      const { DATABASE_URL: _url, REDIS_URL: _redis, ...env } = deps.env;
      Object.assign(deps, { env });
      await provision();
      expect(settings()).toContain(OWN);
      expect(settings()).toContain("redis://queue.example.com");
    });

    it("gives no new password to it", async () => {
      const { deps, engine, provision, readPlan } = await earlier({
        APP_SECRET,
        DATABASE_URL: OWN,
      });
      await provision();
      engine.outputs = OUTPUTS;
      await expect(
        rotateCloudAppSecrets(deps, await readPlan(), ["database"], { engine }),
      ).rejects.toMatchObject({ message: expect.stringContaining("of your own") });
    });
  });

  describe.each<[string, ManagedCloudAppServices]>([
    ["no database there", {}],
    ["its database there", { database: { engine: "postgres" } }],
  ])("that has %s and comes from ECS", (_title, appServices) => {
    const before = { instance_public_ip: HOST };
    const SET = { AUTH_SECRET: "signed-by-hand", SENTRY_DSN: "set-by-hand" };
    /** The app on ECS, with `SET` put there outside OpsCrew. */
    const moving = async () => {
      const made = await project(host, {
        facts: { envVars: Object.keys(SET).map(variable), services: [] },
        appServices,
        outputs: {},
        env: {},
      });
      const { deps, cloud, engine } = made;
      await writeManagedState(deps, await made.readPlan());
      engine.resources = ["aws_ecs_service.app"];
      cloud.runningVariables = async () =>
        Object.keys(SET).map((name) => ({ name, state: "only-there" as const }));
      cloud.earlierSecrets = async ({ names }) =>
        Object.entries(SET).flatMap(([name, value]) =>
          names.includes(name) ? [{ name, value }] : [],
        );
      /** The apply deletes the ECS service, and what was set there with it. */
      const { apply } = engine;
      const deletes = (run: typeof apply): typeof apply => {
        return async (...input) => {
          engine.outputs = appServices.database === undefined ? before : OUTPUTS;
          engine.resources = [];
          cloud.earlierSecrets = async () => [];
          return run(...input);
        };
      };
      engine.apply = deletes(apply);
      const said = () =>
        JSON.stringify([
          (deps.approvalHandler as ScriptedApprovalHandler).requests,
          deps.audit.entries,
          deps.reporter.text(),
        ]);
      return { ...made, apply, deletes, said };
    };

    it("keeps what was set there by hand, also in place of a generated value", async () => {
      const { settings, provision, said } = await moving();
      await provision();
      for (const [name, value] of Object.entries(SET)) {
        expect(settings()).toContain(`${name}=${value}`);
        expect(said()).not.toContain(value);
      }
      // The next run has them from this computer alone.
      const before = settings();
      await provision();
      expect(settings()).toBe(before);
    });

    it("keeps it when the apply stops halfway, or the terminal closes after it", async () => {
      const { engine, settings, provision, apply, deletes } = await moving();
      engine.apply = deletes(async () => ({ ok: false, outputs: {}, log: "the line dropped" }));
      await expect(provision()).rejects.toThrow(/the line dropped/);
      engine.apply = apply;
      await provision({ closes: true });
      expect(settings()).toBe("");
      await provision();
      expect(settings()).toContain(`AUTH_SECRET=${SET.AUTH_SECRET}`);
      expect(settings()).toContain(`SENTRY_DSN=${SET.SENTRY_DSN}`);
    });

    it("takes what the service has over this computer's older values", async () => {
      const { deps, settings, provision, readPlan } = await moving();
      const older = { AUTH_SECRET: "an-older-one", SENTRY_DSN: "an-older-one" };
      await writeAppValues(deps, await readPlan(), { app: older, build: {} });
      await writeFile(
        join(deps.paths.projectHomeDir, "generated_values.json"),
        JSON.stringify({ env: { AUTH_SECRET: older.AUTH_SECRET } }),
      );
      for (const _run of ["first", "second", "third"]) {
        await provision();
        for (const [name, value] of Object.entries(SET)) {
          expect(settings()).toContain(`${name}=${value}`);
        }
      }
    });

    it("keeps nothing on this computer before the approval", async () => {
      const { deps, provision } = await moving();
      await provision({ planOnly: true });
      expect(await readAppValues(deps)).toBeUndefined();
    });
  });

  it("moves to the plan's cache only with an approval", async () => {
    const { deps, engine, settings, provision, readPlan } = await project(host);
    const plan = await readPlan();
    await writeAppValues(deps, plan, {
      app: { REDIS_URL: "redis://queue.example.com" },
      build: {},
    });
    await provision();
    expect(settings()).toContain("redis://queue.example.com");
    const target = plan.target as { components: Record<string, { config: object }> };
    const cache = { ...target.components.cache, config: { connect: true } };
    const components = { ...target.components, cache };
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      target: { ...target, components },
    } as unknown as DeployPlan);
    await provision();
    expect(engine.applied).toBe(2);
    expect(settings()).toContain("rediss://cache.internal:6379");
  });

  it("rotates the password: the next provision sets it, and gives it to the deploy", async () => {
    const { deps, engine, passwords, settings, provision, readPlan } = await project(host);
    await provision();
    const { names, hash, next } = await rotateCloudAppSecrets(
      deps,
      await readPlan(),
      ["database"],
      { engine },
    );
    expect({ names, hash }).toEqual({ names: [] });
    expect(next).toContain("opscrew provision");
    expect(passwords).toHaveLength(1);
    await provision();
    expect(passwords).toHaveLength(2);
    expect(passwords[1]).not.toBe(passwords[0]);
    expect(settings()).toContain(`:${passwords[1]}@db.internal`);
  });
});
