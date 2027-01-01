// Feature 025 (T2509): a server-less site's own secrets rotated through its GitHub secrets and a
// deploy started and followed to its end (US4, FR-2501, FR-2502, FR-2512).
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CloudflareClient } from "@opscrew/connector-cloudflare";
import type { GitPlatformClient } from "@opscrew/contracts";
import { exists, OpsCrewError } from "@opscrew/core";
import { gitPlatform } from "@opscrew/git-platforms";
import { SITE_ARTIFACT } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { generatedValuesFile } from "../shared/app-secrets";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import { everythingShown } from "../snapshot/__fixtures__/world";
import {
  createTestPhaseDeps,
  DEPLOY_PAUSES,
  FakeDeployPause,
  FakeImageRegistry,
  FakeSecretStore,
  imageReads,
  PromotedWorkflow,
  ScriptedApprovalHandler,
  sitePlan,
  type TestPhaseDeps,
  testPlan,
  withServerSecrets,
} from "../testing";
import { rotateSiteAppSecrets, rotatesNativeRcon } from "./app-site";
import { dropPreviousNames } from "./app-values";
import { credentialsRecordFile } from "./record";
import { rotateServices } from "./server";
import { pendingRotationFile } from "./values-pending";

const hex = () => randomBytes(32).toString("hex");
const RUN_URL = "https://github.com/acme/docs/actions/runs/9";

/** The repository: its secrets and the deploy runs it was asked to start. */
class FakeGitHub extends FakeDeployPause {
  override deployJob = "Deploy to Cloudflare";
  readonly secrets = new Map<string, string>();
  readonly log: string[] = [];
  /** The inputs of each run started, in order. */
  readonly inputs: Record<string, string>[] = [];
  readonly registry = new FakeImageRegistry();
  /** Set for a promoted environment: what its workflow asks of each run. */
  promoted: PromotedWorkflow | undefined;
  /** How the next run ends. */
  conclusion: string | null = "success";
  status: "completed" | "waiting" = "completed";
  async setActionsSecret(_owner: string, _repo: string, name: string, value: string) {
    this.secrets.set(name, value);
    this.log.push(`secret ${name}`);
  }
  async deleteActionsSecret(_owner: string, _repo: string, name: string) {
    this.secrets.delete(name);
    this.log.push(`delete ${name}`);
  }
  async setEnvironmentSecret(): Promise<void> {
    throw new Error("A site's values are repository secrets.");
  }
  async dispatchWorkflow(
    _owner: string,
    _repo: string,
    workflowFile: string,
    ref: string,
    inputs: Record<string, string>,
    onAccepted?: () => Promise<void>,
  ) {
    this.promoted?.check(ref, inputs);
    this.inputs.push(inputs);
    this.log.push(`dispatch ${workflowFile} ${ref}`);
    await onAccepted?.();
    return { runId: 9, url: RUN_URL };
  }
  async waitForWorkflowRun() {
    return {
      id: 9,
      status: this.status,
      conclusion: this.conclusion,
      htmlUrl: RUN_URL,
      headSha: "0".repeat(40),
    };
  }
}

/**
 * A Cloudflare site rendered on the server (Astro), with an app key, Better Auth's and a session
 * secret.
 */
function plan(o: { promotedFrom?: string; render?: "static" | "ssr" } = {}): DeployPlan {
  const base = sitePlan({ render: "ssr", deployed: true, ...o });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      env: [
        { name: "APP_KEY", secret: true, source: "generated" },
        { name: "BETTER_AUTH_SECRET", secret: true, source: "generated" },
        { name: "SESSION_SECRET", secret: true, source: "generated" },
      ],
    },
  });
}

interface World {
  deps: TestPhaseDeps;
  handler: ScriptedApprovalHandler;
  github: FakeGitHub;
  plan: DeployPlan;
  old: Record<string, string>;
  /** The Worker's running version, by the message its upload gave it. */
  worker: { message: string };
  run(names: readonly string[], undo?: boolean): ReturnType<typeof rotateSiteAppSecrets>;
}

const ACCOUNT = "a".repeat(32);

async function world(p = plan(), more: Record<string, string> = {}): Promise<World> {
  const handler = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({ approvalHandler: handler });
  await writeArtifact("plan", deps.paths.files.plan, p);
  const old = {
    APP_KEY: `base64:${randomBytes(32).toString("base64")}`,
    BETTER_AUTH_SECRET: hex(),
    SESSION_SECRET: hex(),
    ...more,
  };
  await mkdir(dirname(generatedValuesFile(deps)), { recursive: true });
  await writeFile(generatedValuesFile(deps), `${JSON.stringify({ env: old })}\n`);
  const github = new FakeGitHub();
  const api = Object.assign(github, imageReads(github.registry));
  const worker = { message: "" };
  const cloudflare = {
    listWorkerVersions: async (account: string) =>
      account === ACCOUNT
        ? [{ id: "v1", createdOn: "2026-11-01T10:00:00Z", message: worker.message }]
        : undefined,
    listWorkerDeployments: async () => [
      { id: "d1", createdOn: "2026-11-01T10:00:00Z", versions: [{ id: "v1", percentage: 100 }] },
    ],
  } as unknown as CloudflareClient;
  return {
    deps,
    handler,
    github,
    plan: p,
    old,
    worker,
    run: (names, undo) =>
      rotateSiteAppSecrets(deps, p, names, {
        services: { sharedCloudflare: cloudflare },
        github: { api, owner: "acme", repo: "docs", defaultBranch: "main" },
        ...(undo === true ? { undo } : {}),
      }),
  };
}

async function generatedEnv(deps: TestPhaseDeps): Promise<Record<string, string>> {
  return JSON.parse(await readFile(generatedValuesFile(deps), "utf8")).env ?? {};
}

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

describe("rotateSiteAppSecrets", () => {
  it("keeps the old app key in APP_PREVIOUS_KEYS and Better Auth's as version 1 and its fallback, once the app's name is typed; a drop removes them", async () => {
    const w = await world();
    const result = await w.run(["app:APP_KEY", "app:BETTER_AUTH_SECRET"]);

    const env = await generatedEnv(w.deps);
    expect(env.APP_KEY).not.toBe(w.old.APP_KEY);
    expect(env.APP_PREVIOUS_KEYS).toBe(w.old.APP_KEY);
    // Better Auth's new secret is first in BETTER_AUTH_SECRETS; BETTER_AUTH_SECRET stays the old.
    expect(env.BETTER_AUTH_SECRET).toBe(w.old.BETTER_AUTH_SECRET);
    const [current = "", ...earlier] = (env.BETTER_AUTH_SECRETS ?? "").split(",");
    const fresh = current.slice("2:".length);
    expect(current).toBe(`2:${fresh}`);
    expect(fresh).not.toBe("");
    expect(fresh).not.toBe(w.old.BETTER_AUTH_SECRET);
    expect(earlier).toEqual([`1:${w.old.BETTER_AUTH_SECRET}`]);
    // Each in its own secret, which the site's workflow reads.
    for (const name of [
      "APP_KEY",
      "APP_PREVIOUS_KEYS",
      "BETTER_AUTH_SECRET",
      "BETTER_AUTH_SECRETS",
    ]) {
      expect(w.github.secrets.get(`OPSCREW_ENV_${name}`)).toBe(env[name]);
    }
    expect(w.github.log.at(-1)).toBe("dispatch opscrew-deploy.yml main");
    const [request, ...others] = w.handler.requests;
    expect(others).toEqual([]);
    expect(request?.kind).toBe("remote-exec");
    expect(request?.planHash).toBe(result.hash);
    // Better Auth checks sessions with the current secret alone: its users are logged out.
    expect(request?.confirmPhrase).toBe(w.plan.app.name);
    expect(request?.allowDestroy).toBe(true);
    expect(request?.details.split("\n")[0]).toBe(
      `Every user of ${w.plan.app.name} is logged out, or the tokens it issued stop working (app:BETTER_AUTH_SECRET). To go ahead, type the app's name, ${w.plan.app.name}.`,
    );
    const record = await readArtifact("credentials", credentialsRecordFile(w.deps.paths));
    expect(Object.keys(record.environments.prod ?? {}).sort()).toEqual([
      "app:APP_KEY",
      "app:BETTER_AUTH_SECRET",
    ]);
    expect(await exists(pendingRotationFile(w.deps))).toBe(false);
    const said = everythingShown(w);
    for (const value of [...Object.values(w.old), ...Object.values(env)]) {
      expect(said).not.toContain(value);
    }

    // The drop: the app's name typed, APP_PREVIOUS_KEYS's secret deleted, Better Auth's current
    // version alone and BETTER_AUTH_SECRET its value.
    const dates = join(w.deps.paths.projectHomeDir, "secret_dates.json");
    const date = { updatedAt: "2026-10-01T10:00:00Z", sha256: "a".repeat(64) };
    await writeFile(
      dates,
      JSON.stringify({ "acme/docs": { OPSCREW_ENV_APP_PREVIOUS_KEYS: date } }),
    );
    await w.run(await dropPreviousNames(w.deps, w.plan));
    expect(await readFile(dates, "utf8")).not.toContain("OPSCREW_ENV_APP_PREVIOUS_KEYS");
    expect(w.handler.requests[1]?.confirmPhrase).toBe(w.plan.app.name);
    expect(w.github.secrets.has("OPSCREW_ENV_APP_PREVIOUS_KEYS")).toBe(false);
    expect(w.github.log).toContain("delete OPSCREW_ENV_APP_PREVIOUS_KEYS");
    const dropped = await generatedEnv(w.deps);
    expect(dropped.APP_PREVIOUS_KEYS).toBeUndefined();
    expect(dropped.BETTER_AUTH_SECRETS).toBe(current);
    expect(dropped.BETTER_AUTH_SECRET).toBe(fresh);
    expect(w.github.secrets.get("OPSCREW_ENV_BETTER_AUTH_SECRETS")).toBe(current);
    expect(w.github.secrets.get("OPSCREW_ENV_BETTER_AUTH_SECRET")).toBe(fresh);
  });

  it("stops when GitHub got the secret from elsewhere since (#580)", async () => {
    const w = await world();
    const name = "OPSCREW_ENV_SESSION_SECRET";
    const [mine, theirs] = ["2026-10-11T13:00:01Z", "2026-10-11T13:00:02Z"];
    await writeFile(
      join(w.deps.paths.projectHomeDir, "secret_dates.json"),
      JSON.stringify({ "acme/docs": { [name]: { updatedAt: mine, sha256: "a".repeat(64) } } }),
    );
    Object.assign(w.github, {
      actionsSecretUpdatedAt: async (_owner: string, _repo: string, secret: string) =>
        secret === name ? theirs : undefined,
    });
    const error = await failure(w.run(["app:SESSION_SECRET"]));
    expect(error.message).toMatch(new RegExp(`${name}.*Nothing was changed`, "s"));
    expect(w.github.log).toEqual([]);
    expect(await generatedEnv(w.deps)).toEqual(w.old);
  });

  it("logs the site's users out of a session secret only after the typed app name", async () => {
    const w = await world();
    await w.run(["app:SESSION_SECRET"]);
    const [request] = w.handler.requests;
    expect(request?.confirmPhrase).toBe(w.plan.app.name);
    expect(request?.allowDestroy).toBe(true);
    expect(request?.details.split("\n")[0]).toBe(
      `Every user of ${w.plan.app.name} is logged out, or the tokens it issued stop working (app:SESSION_SECRET). To go ahead, type the app's name, ${w.plan.app.name}.`,
    );
    expect(w.github.secrets.get("OPSCREW_ENV_SESSION_SECRET")).toBe(
      (await generatedEnv(w.deps)).SESSION_SECRET,
    );
  });

  it("rotates Better Auth's secret as any other when the plan names BETTER_AUTH_SECRETS as the user's", async () => {
    const base = plan();
    const theirs = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [...base.app.env, { name: "BETTER_AUTH_SECRETS", secret: true, source: "user" }],
      },
    });
    const w = await world(theirs);
    await w.run(["app:BETTER_AUTH_SECRET"]);
    const [request] = w.handler.requests;
    // Their value stays theirs: no previous value of OpsCrew's goes into it, so users are logged
    // out and the app's name is typed.
    expect(request?.confirmPhrase).toBe(theirs.app.name);
    expect(request?.details.split("\n")[0]).toContain("(app:BETTER_AUTH_SECRET)");
    const env = await generatedEnv(w.deps);
    expect(env.BETTER_AUTH_SECRETS).toBeUndefined();
    expect(w.github.log).toEqual([
      "secret OPSCREW_ENV_BETTER_AUTH_SECRET",
      "dispatch opscrew-deploy.yml main",
    ]);
  });

  it("keeps the values after a failed deploy, goes on with the same ones, or puts the old ones back", async () => {
    const w = await world();
    w.github.conclusion = "failure";
    const error = await failure(w.run(["app:SESSION_SECRET"]));
    expect(error.message).toContain("The old and the new values stay on this computer");
    expect(error.hint).toContain("`opscrew rotate app:SESSION_SECRET --undo`");
    const fresh = w.github.secrets.get("OPSCREW_ENV_SESSION_SECRET");
    expect((await generatedEnv(w.deps)).SESSION_SECRET).toBe(w.old.SESSION_SECRET);

    // Run again: the same values, approved by the same hash.
    w.github.conclusion = "success";
    const again = await w.run(["app:SESSION_SECRET"]);
    expect(w.handler.requests[1]?.planHash).toBe(again.hash);
    expect(w.handler.requests[0]?.planHash).toBe(again.hash);
    expect((await generatedEnv(w.deps)).SESSION_SECRET).toBe(fresh);

    // An undo of a stopped rotation: the old values back, with a deploy.
    const u = await world();
    u.github.conclusion = "failure";
    await failure(u.run(["app:SESSION_SECRET"]));
    u.github.conclusion = "success";
    await u.run(["app:SESSION_SECRET"], true);
    expect(u.github.secrets.get("OPSCREW_ENV_SESSION_SECRET")).toBe(u.old.SESSION_SECRET);
    expect(u.github.log.at(-1)).toBe("dispatch opscrew-deploy.yml main");
    expect(await generatedEnv(u.deps)).toEqual(u.old);
    expect(await exists(pendingRotationFile(u.deps))).toBe(false);

    // Undone, a previous value the rotation added is deleted again.
    const k = await world();
    k.github.conclusion = "failure";
    await failure(k.run(["app:APP_KEY"]));
    expect(k.github.secrets.get("OPSCREW_ENV_APP_PREVIOUS_KEYS")).toBe(k.old.APP_KEY);
    k.github.conclusion = "success";
    await k.run(["app:APP_KEY"], true);
    expect(k.github.secrets.get("OPSCREW_ENV_APP_KEY")).toBe(k.old.APP_KEY);
    expect(k.github.secrets.has("OPSCREW_ENV_APP_PREVIOUS_KEYS")).toBe(false);
  });

  it.each(DEPLOY_PAUSES)(
    "keeps and changes nothing while the deploys are paused: %o",
    async (entry, command) => {
      const w = await world();
      w.github.pause(`${w.plan.app.name}/prod`, entry);
      const error = await failure(w.run(["app:SESSION_SECRET"]));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("Nothing was changed.");
      expect(`${error.message} ${error.hint}`).toContain(command);
      expect(error.hint).toContain("`opscrew rotate app:SESSION_SECRET`");
      expect(await exists(pendingRotationFile(w.deps))).toBe(false);
      expect(w.handler.requests).toEqual([]);
      expect(w.github.log).toEqual([]);
    },
  );

  it("isn't done, nor undone, by a run whose deploy job a pause skipped", async () => {
    const w = await world();
    w.github.skipsDeploy = true;
    const error = await failure(w.run(["app:SESSION_SECRET"]));
    expect(error.message).toContain(`skipped its deploy job (${RUN_URL})`);
    expect(error.message).toContain("The old and the new values stay on this computer");
    expect(error.hint).toContain("`opscrew rotate app:SESSION_SECRET --undo`");
    expect(await generatedEnv(w.deps)).toEqual(w.old);
    await failure(w.run(["app:SESSION_SECRET"], true));
    expect(await exists(pendingRotationFile(w.deps))).toBe(true);

    // An undo is refused by a pause it can read, too, naming itself.
    w.github.pause(`${w.plan.app.name}/prod`, DEPLOY_PAUSES[0]?.[0]);
    const dispatches = w.github.inputs.length;
    expect((await failure(w.run(["app:SESSION_SECRET"], true))).hint).toContain(
      "`opscrew rotate app:SESSION_SECRET --undo`",
    );
    expect(w.github.inputs).toHaveLength(dispatches);

    w.github.pause(`${w.plan.app.name}/prod`);
    w.github.skipsDeploy = false;
    await w.run(["app:SESSION_SECRET"], true);
    expect(w.github.secrets.get("OPSCREW_ENV_SESSION_SECRET")).toBe(w.old.SESSION_SECRET);
    expect(await exists(pendingRotationFile(w.deps))).toBe(false);
  });

  it("refuses a service's name, and a promoted environment whose workflow reads none of its own values", async () => {
    const w = await world();
    const named = await failure(w.run(["db"]));
    expect(named.code).toBe("INVALID_INPUT");
    expect(named.message).toContain("db is not among the credentials of the site");

    // A static site promoted from staging is built there, with staging's values.
    const promoted = await world(plan({ promotedFrom: "staging", render: "static" }));
    const error = await failure(promoted.run(["app"]));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(
      "deploys the site built for the environment it is promoted from",
    );
    expect(promoted.github.log).toEqual([]);
  });
});

describe("a site that takes only promotions and reads its own values (server-rendered)", () => {
  const RUNNING = "5".repeat(64);
  async function promoted() {
    const base = plan({ promotedFrom: "staging" });
    const w = await world({ ...base, cicd: { ...base.cicd, branch: "release" } });
    w.github.promoted = new PromotedWorkflow(`${w.plan.app.name}/prod`, ["run", "sha256"]);
    const tfvars = join(w.deps.paths.root, w.plan.infra.dir, "terraform.tfvars.json");
    await mkdir(dirname(tfvars), { recursive: true });
    await writeFile(tfvars, JSON.stringify({ cloudflare_account_id: ACCOUNT }));
    return w;
  }

  it("deploys the build its Worker runs, and changes nothing when it can't tell which", async () => {
    const w = await promoted();
    for (const [message, says] of [
      ["", "not uploaded by OpsCrew's deploy workflow"],
      [`opscrew 501 ${RUNNING}`, "run 501"],
    ] as const) {
      w.worker.message = message;
      const error = await failure(w.run(["app:SESSION_SECRET"]));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(says);
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain("`opscrew promote --to prod`");
    }
    expect(w.handler.requests).toEqual([]);
    expect(w.github.log).toEqual([]);

    w.github.registry.artifacts.set(501, [{ name: SITE_ARTIFACT, expired: false }]);
    await w.run(["app:SESSION_SECRET"]);
    expect(w.github.inputs).toEqual([{ run: "501", sha256: RUNNING }]);
    expect(w.github.log.at(-1)).toBe("dispatch opscrew-deploy.yml main");
    const details = w.handler.requests[0]?.details;
    expect(details).toContain("(opscrew-deploy.yml on main, with the version it runs now)");
    expect(details).not.toContain("release");
    expect((await generatedEnv(w.deps)).SESSION_SECRET).not.toBe(w.old.SESSION_SECRET);
  });

  it("puts the old values back with --undo after a failed deploy, with the same build", async () => {
    const w = await promoted();
    w.worker.message = `opscrew 501 ${RUNNING}`;
    w.github.registry.artifacts.set(501, [{ name: SITE_ARTIFACT, expired: false }]);
    w.github.conclusion = "failure";
    await failure(w.run(["app:SESSION_SECRET"]));
    w.github.conclusion = "success";
    await w.run(["app:SESSION_SECRET"], true);
    expect(w.github.secrets.get("OPSCREW_ENV_SESSION_SECRET")).toBe(w.old.SESSION_SECRET);
    expect(w.github.inputs).toEqual(Array(2).fill({ run: "501", sha256: RUNNING }));
  });
});

describe("a native game's RCON password (feature 091)", () => {
  /** A LinuxGSM game on the server whose agent has RCON, with `more` app variables. */
  function native(more: object[] = []): DeployPlan {
    const base = testPlan({ deployed: true, userSecret: false });
    const raw = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [{ name: "RCON_PASSWORD", secret: true, source: "generated" }, ...more],
      },
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
        agent: {
          enabled: true,
          console: "linuxgsm",
          allowedActions: ["status", "world-backup"],
          worldDir: "world",
          backupLimits: { dir: "copies", maxCount: 3, minFreeDiskMb: 1024 },
          rcon: {
            port: 19999,
            passwordVar: "RCON_PASSWORD",
            protocol: "bercon",
            dialect: "arma-reforger",
          },
          controls: [{ id: "players.list", version: 1, handler: "players.list" }],
        },
      },
    });
    return DeployPlanSchema.parse({
      ...raw,
      deployment: {
        ...raw.deployment,
        provisionedPlanSha256: provisionedPlanSha256(raw, "0.2.18"),
        provisionedBy: "0.2.18",
        gameRuntime: "linuxgsm",
      },
    });
  }
  const SESSION = { name: "SESSION_SECRET", secret: true, source: "generated" };
  const NAME = "app:RCON_PASSWORD";

  it("replaces the agent's own deploy secret, deploys, and says to restart the game; nobody is logged out", async () => {
    const password = hex();
    const w = await world(native(), { RCON_PASSWORD: password });
    w.github.deployJob = "Check the LinuxGSM service";
    expect(rotatesNativeRcon(w.plan, [NAME])).toBe(true);
    const result = await w.run([NAME]);

    const env = await generatedEnv(w.deps);
    expect(env.RCON_PASSWORD).toMatch(/^[A-Za-z0-9]{24,128}$/);
    expect(env.RCON_PASSWORD).not.toBe(password);
    expect(w.github.secrets).toEqual(new Map([["OPSCREW_GAME_RCON_PASSWORD", env.RCON_PASSWORD]]));
    expect(w.github.log).toEqual([
      "secret OPSCREW_GAME_RCON_PASSWORD",
      `dispatch ${w.plan.cicd.workflowPath.split("/").at(-1)} ${w.plan.cicd.branch}`,
    ]);
    const [request, ...others] = w.handler.requests;
    expect(others).toEqual([]);
    expect(request?.planHash).toBe(result.hash);
    expect(request?.confirmPhrase).toBeUndefined();
    expect(request?.details).not.toMatch(/logged out|the site/i);
    expect(request?.details).toContain("Restart the game to use it");
    const said = everythingShown(w);
    expect(said).not.toContain(password);
    expect(said).not.toContain(env.RCON_PASSWORD);
    expect(said).toContain("until then its RCON controls answer restart-needed");
  });

  it("says when a game's own config takes the new password (#600)", async () => {
    const over = (serverScript: string, port: number): DeployPlan => {
      const plan = native();
      const agent = {
        ...plan.gameServer?.agent,
        console: "rcon",
        rcon: { port, passwordVar: "RCON_PASSWORD", protocol: "source" },
        controls: undefined,
      };
      const updated = DeployPlanSchema.parse({
        ...plan,
        gameServer: { ...plan.gameServer, linuxgsm: { serverScript }, agent },
      });
      return DeployPlanSchema.parse({
        ...updated,
        deployment: {
          ...updated.deployment,
          provisionedPlanSha256: provisionedPlanSha256(updated, "0.2.18"),
          provisionedBy: "0.2.18",
        },
      });
    };
    for (const [plan, words] of [
      [over("cssserver", 27015), "Restart the game to use it: until then console commands answer"],
      [over("ceserver", 25575), "stop the game, wait half a minute and start it again"],
    ] as const) {
      const password = hex();
      const w = await world(plan, { RCON_PASSWORD: password });
      w.github.deployJob = "Check the LinuxGSM service";
      await w.run([NAME]);
      expect((await generatedEnv(w.deps)).RCON_PASSWORD).not.toBe(password);
      expect(w.handler.requests[0]?.details).toContain(words);
      expect(everythingShown(w)).not.toContain(password);
    }
  });

  it("changes it on the app's own server where the plan keeps the deploy secrets there (122)", async () => {
    const password = hex();
    const p = withServerSecrets(native());
    const w = await world(p, { RCON_PASSWORD: password });
    const store = new FakeSecretStore({
      OPSCREW_APP_ENV: "",
      OPSCREW_GAME_RCON_PASSWORD: password,
    });
    await store.reach(w.deps);
    w.github.deployJob = "Check the LinuxGSM service";
    const rotate = (undo = false) =>
      rotateSiteAppSecrets(w.deps, p, [NAME], {
        github: {
          api: Object.assign(w.github, imageReads(w.github.registry)),
          owner: "acme",
          repo: "docs",
          defaultBranch: "main",
        },
        store: store.services,
        undo,
      });
    w.github.conclusion = "failure";
    await failure(rotate());
    const fresh = store.secrets?.OPSCREW_GAME_RCON_PASSWORD;
    expect(fresh).not.toBe(password);
    await rotate(true).catch(() => undefined);
    expect(store.secrets?.OPSCREW_GAME_RCON_PASSWORD).toBe(password);
    w.github.conclusion = "success";
    await rotate(true);
    await rotate();
    expect(store.secrets?.OPSCREW_GAME_RCON_PASSWORD).toBe(
      (await generatedEnv(w.deps)).RCON_PASSWORD,
    );
    expect(store.secrets).toHaveProperty("OPSCREW_APP_ENV");
    expect([...w.github.secrets.keys()]).toEqual([]);
    const said = everythingShown(w);
    expect(said).toContain("deploy secrets on its server");
    expect(said).not.toContain(password);
  });

  it("puts the old password back with --undo after a failed deploy", async () => {
    const password = hex();
    const w = await world(native(), { RCON_PASSWORD: password });
    w.github.deployJob = "Check the LinuxGSM service";
    w.github.conclusion = "failure";
    await failure(w.run([NAME]));
    expect(w.github.secrets.get("OPSCREW_GAME_RCON_PASSWORD")).not.toBe(password);
    w.github.conclusion = "success";
    await w.run([NAME], true);
    expect(w.github.secrets.get("OPSCREW_GAME_RCON_PASSWORD")).toBe(password);
    expect((await generatedEnv(w.deps)).RCON_PASSWORD).toBe(password);
  });

  describe("outside GitHub (#637)", () => {
    /** The game deployed from GitLab or Azure DevOps, with a host that `fails` to start a run. */
    async function elsewhere(id: "gitlab" | "azure-devops", fails = false) {
      const base = native();
      const { workflowPath: _path, ...cicd } = base.cicd;
      const plan = DeployPlanSchema.parse({
        ...base,
        cicd: {
          ...cicd,
          ...(id === "gitlab"
            ? { provider: "gitlab-ci", registry: "gitlab-registry" }
            : {
                provider: "azure-pipelines",
                registry: "acr",
                registryHost: "acmeshop.azurecr.io",
              }),
        },
      });
      const password = hex();
      const w = await world(plan, { RCON_PASSWORD: password });
      const calls: unknown[] = [];
      const host = { fails, calls, stored: "" };
      const client = {
        environmentCapability: async () => ({
          available: true,
          protectedAvailable: true,
          branchProtected: true,
        }),
        ...(id === "gitlab"
          ? { restrictPipelineVariables: async () => void calls.push("restrict") }
          : {}),
        setSecret: async (_remote: unknown, name: string, value: string, options: unknown) => {
          host.stored = value;
          calls.push([name, options]);
          return { masked: true };
        },
        triggerPipeline: async (_remote: unknown, input: unknown) => {
          if (host.fails) throw new OpsCrewError("PROVIDER_ERROR", "The host didn't answer.");
          calls.push(input);
          return { id: 7, status: "queued", url: "https://git.example.com/run/7" };
        },
      } as unknown as GitPlatformClient;
      const run = (names: readonly string[], undo = false) =>
        rotateSiteAppSecrets(w.deps, plan, names, {
          platform: {
            platform: gitPlatform(id),
            remote: { host: "git.example.com", owner: "acme", repo: "shop", fullPath: "acme/shop" },
            client,
            defaultBranch: "main",
            containerImage: "",
          },
          undo,
        });
      return { w, host, run, password, plan };
    }

    it("stores the new password where the pipeline reads it, starts the deploy and doesn't claim its end", async () => {
      for (const id of ["gitlab", "azure-devops"] as const) {
        const { w, host, run, password, plan } = await elsewhere(id);
        const result = await run([NAME]);
        const fresh = (await generatedEnv(w.deps)).RCON_PASSWORD as string;
        expect(fresh).toMatch(/^[A-Za-z0-9]{24,128}$/);
        expect(fresh).not.toBe(password);
        expect(host.stored).toBe(fresh);
        expect(host.calls).toEqual([
          ...(id === "gitlab" ? ["restrict"] : []),
          ["OPSCREW_GAME_RCON_PASSWORD", { environment: "production", protected: true }],
          {
            ref: "main",
            workflowFile: plan.cicd.workflowPath,
            // GitLab's one file deploys every environment of the branch.
            ...(id === "gitlab" ? { inputs: { target: "production" } } : {}),
          },
        ]);
        const [request, ...others] = w.handler.requests;
        expect(others).toEqual([]);
        expect(request?.planHash).toBe(result.hash);
        expect(request?.details).toContain("doesn't wait for its end");
        expect(request?.details.includes("Pipeline variables stay turned off")).toBe(
          id === "gitlab",
        );
        expect(request?.details).not.toContain("GitHub");
        const said = everythingShown(w);
        expect(said).toContain("https://git.example.com/run/7");
        expect(said).toContain("once the deploy passed, the game's agent writes the new password");
        expect(said).toContain("Restart the game to use it");
        expect(said).not.toContain(password);
        expect(said).not.toContain(fresh);
        expect(await exists(pendingRotationFile(w.deps))).toBe(false);
      }
    });

    it("keeps both passwords when the deploy can't be started, goes on with the same one, or undoes", async () => {
      const { w, host, run, password } = await elsewhere("gitlab", true);
      const error = await failure(run([NAME]));
      expect(error.hint).toContain("--undo");
      expect((await generatedEnv(w.deps)).RCON_PASSWORD).toBe(password);
      const fresh = host.stored;
      expect(fresh).not.toBe(password);
      await failure(run([NAME]));
      expect(host.stored).toBe(fresh);
      host.fails = false;
      await run([NAME], true);
      expect(host.stored).toBe(password);
      expect((await generatedEnv(w.deps)).RCON_PASSWORD).toBe(password);
      expect(await exists(pendingRotationFile(w.deps))).toBe(false);
    });

    it("changes nothing when the plan isn't approved, and rotates nothing else", async () => {
      const { w, host, run } = await elsewhere("gitlab");
      Object.assign(w.deps, { approvals: { request: async () => ({ approved: false }) } });
      const error = await failure(run([NAME]));
      expect(error.message).toContain("Nothing in GitLab was changed.");
      await expect(run(["app:SESSION_SECRET"])).rejects.toThrow();
      expect(host.calls).toEqual([]);
    });
  });

  it("goes this way alone or as the game's only generated secret, never for Docker or beside others", async () => {
    expect(rotatesNativeRcon(native(), ["app"])).toBe(true);
    expect(rotatesNativeRcon(native([SESSION]), ["app"])).toBe(false);
    expect(rotatesNativeRcon(native([SESSION]), [NAME])).toBe(true);
    expect(rotatesNativeRcon(native(), [NAME, "db"])).toBe(false);
    expect(rotatesNativeRcon(native(), [])).toBe(false);
    const docker = native();
    expect(rotatesNativeRcon({ ...docker, gameServer: undefined }, [NAME])).toBe(false);

    // The services' rotation would leave the agent's own secret behind, so it refuses.
    const w = await world(native([SESSION]), { RCON_PASSWORD: hex() });
    const error = await failure(
      rotateServices(w.deps, w.plan, ["app"], {
        github: { api: w.github, owner: "acme", repo: "docs", defaultBranch: "main" },
      } as unknown as Parameters<typeof rotateServices>[3]),
    );
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.hint).toContain("`opscrew rotate app:RCON_PASSWORD`");
    expect(w.github.log).toEqual([]);
  });
});
