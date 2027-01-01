// Feature 048 (T4802): `opscrew values` changes an environment's app values in GitHub's secrets,
// OpsCrew's record and the plan, and nothing else; no value is ever shown.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { GitPlatformClient, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { gitPlatform } from "@opscrew/git-platforms";
import { CREATED_ENV_SECRETS, copyServerEnvSecrets } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { hostingTestPlan } from "../hosting/__fixtures__/account";
import { networked, splitPlan } from "../network/__fixtures__/plans";
import { setSecretAt } from "../provision/secrets";
import { STORAGE_KEY_VARS } from "../provision/storage";
import { keepPendingRotation } from "../rotate/values-pending";
import { recordServerAddress } from "../shared";
import { CrashLoopServer, withCrashLoop } from "../shared/__fixtures__/crash-loop-server";
import { appEnvText, buildLinesText, readDotenvLine } from "../shared/app-env";
import { generatedValuesFile } from "../shared/app-secrets";
import {
  createTestPhaseDeps,
  FakeGitHub,
  movingPlan,
  ScriptedApprovalHandler,
  SERVER_IPV4,
  type TestPhaseDeps,
  testPlan,
  withBucket,
} from "../testing";
import { withCreatedCopies } from "../testing/on-demand";
import { sitePlan } from "../testing/serverless";
import {
  appValueRows,
  changeAppValues,
  changePlatformAppValues,
  checkValueChange,
  formatPlainAppValue,
  recordedSecretValues,
} from "./index";
import { readAppValues, writeAppValues } from "./record";

const KEY = fakeSecret("stripe-live-key", "values-key");
const NEW_KEY = fakeSecret("stripe-live-key", "values-new");
const DB_URL = `postgres://app:${fakeSecret("generic-password", "values-db")}@db:5432/app`;
const SESSION = fakeSecret("generic-password", "values-session");
const PEM = fakeSecret("private-key-pem", "values-pem");

/** What provision recorded for testPlan's prod. */
const RECORDED = {
  app: { DATABASE_URL: DB_URL, SESSION_SECRET: SESSION, STRIPE_SECRET_KEY: KEY },
  build: {},
};

/** A change as a test gives it: the values to set, the names to remove and the flags. */
interface Input {
  set?: Record<string, string>;
  unset?: string[];
  plain?: boolean;
  redeploy?: boolean;
  redeployNow?: boolean;
}

/** `input`'s names, as `checkValueChange` takes them. */
function namesOf(input: Input) {
  return {
    set: Object.keys(input.set ?? {}),
    unset: input.unset ?? [],
    ...(input.plain === undefined ? {} : { plain: input.plain }),
    ...(input.redeploy === undefined ? {} : { redeploy: input.redeploy }),
    ...(input.redeployNow === undefined ? {} : { redeployNow: input.redeployNow }),
  };
}

/** The deps of a deployed environment with `plan` written and `record` kept, and GitHub faked. */
async function world(
  plan: DeployPlan = testPlan({ deployed: true }),
  options: {
    record?: { app: Record<string, string>; build: Record<string, string> } | null;
    approve?: boolean;
    environment?: string;
    /** The plan on disk, when `plan` isn't one the schema takes. */
    onDisk?: DeployPlan;
    env?: Record<string, string>;
  } = {},
) {
  const deps = await createTestPhaseDeps({
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.env === undefined ? {} : { env: options.env }),
    approvalHandler: new ScriptedApprovalHandler(() => options.approve ?? true),
  });
  await writeArtifact("plan", deps.paths.files.plan, options.onDisk ?? plan);
  if (options.record !== null) await writeAppValues(deps, plan, options.record ?? RECORDED);
  const github = new FakeGitHub();
  const check = (input: Input) => checkValueChange(deps, plan, namesOf(input));
  const change = async (input: Input, remote?: (host: string) => RemoteExec) =>
    changeAppValues(
      deps,
      plan,
      await check(input),
      input.set ?? {},
      { api: github, owner: "acme", repo: "shop", defaultBranch: "main" },
      remote === undefined ? {} : { remote },
    );
  return { deps, github, plan, check, change };
}

/**
 * Records the inputs of each of `github`'s workflow dispatches, throwing `refusals` in turn first
 * as GitHub's refusal would (before the dispatch counts).
 */
function dispatchedInputs(github: FakeGitHub, refusals: Error[] = []): Record<string, string>[] {
  const inputs: Record<string, string>[] = [];
  const dispatch = github.dispatchWorkflow.bind(github);
  github.dispatchWorkflow = async (owner, repo, file, ref, given = {}, onAccepted) => {
    inputs.push(given);
    const refusal = refusals.shift();
    if (refusal !== undefined) throw refusal;
    return dispatch(owner, repo, file, ref, given, onAccepted);
  };
  return inputs;
}

/** Everything a run wrote that a person or a log could read. */
function said(deps: TestPhaseDeps): string {
  const handler = deps.approvalHandler as ScriptedApprovalHandler;
  return [
    deps.reporter.text(),
    JSON.stringify(deps.audit.entries),
    JSON.stringify(handler.requests),
  ].join("\n");
}

/** The value `name` in the app env text `text`. */
function valueIn(text: string | undefined, name: string): string | undefined {
  for (const line of (text ?? "").split("\n")) {
    const pair = readDotenvLine(line);
    if (pair?.[0] === name) return pair[1];
  }
  return undefined;
}

describe("changeAppValues on a server", () => {
  it("stores one value in the app's env secret, keeping the others, and never shows it", async () => {
    const w = await world();
    const result = await w.change({ set: { STRIPE_SECRET_KEY: NEW_KEY } });
    const appEnv = w.github.secrets.get("OPSCREW_APP_ENV");
    expect(appEnv).toBe(appEnvText({ ...RECORDED.app, STRIPE_SECRET_KEY: NEW_KEY }));
    expect([...w.github.secrets.keys()]).toEqual(["OPSCREW_APP_ENV"]);
    expect(await readAppValues(w.deps)).toEqual({
      app: { ...RECORDED.app, STRIPE_SECRET_KEY: NEW_KEY },
      build: {},
    });
    expect(result.planChanged).toBe(false);
    const [request] = (w.deps.approvalHandler as ScriptedApprovalHandler).requests;
    expect(request?.kind).toBe("github-secrets");
    expect(request?.details).toContain("Set: STRIPE_SECRET_KEY.");
    expect(request?.details).toContain("  OPSCREW_APP_ENV");
    expect(request?.details).toContain("No infrastructure, Cloudflare, DNS or server change.");
    for (const value of [NEW_KEY, KEY, DB_URL, SESSION]) expect(said(w.deps)).not.toContain(value);
    expect(w.deps.reporter.text()).toContain(
      "The app gets the new values at its next deploy: a push to main that changes the app, or `opscrew values set --redeploy` next time.",
    );
    expect(w.github.dispatches).toEqual([]);
  });

  it("stores it in the settings of the copies on other servers too, with their own addresses", async () => {
    const base = testPlan({ deployed: true });
    const split = networked(splitPlan()).plan;
    // A web copy beside the database, and two copies on servers a pool creates (100).
    const plan = withCreatedCopies({
      ...split,
      app: { ...split.app, servers: ["data"] },
      deployment: base.deployment,
    });
    const w = await world(plan, { onDisk: base });
    const change = () => w.change({ set: { STRIPE_SECRET_KEY: NEW_KEY } });
    await expect(change()).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect([...w.github.secrets.keys()]).toEqual([]);

    const values = generatedValuesFile(w.deps);
    await mkdir(dirname(values), { recursive: true });
    await writeFile(values, JSON.stringify({ dbPassword: fakeSecret("generic-password", "db") }));
    await change();
    const beside = copyServerEnvSecrets("data").appEnv;
    expect([...w.github.secrets.keys()]).toEqual([
      "OPSCREW_APP_ENV",
      beside,
      CREATED_ENV_SECRETS.appEnv,
    ]);
    for (const text of w.github.secrets.values()) {
      expect(valueIn(text, "STRIPE_SECRET_KEY")).toBe(NEW_KEY);
    }
    expect(valueIn(w.github.secrets.get(beside), "DATABASE_URL")).toContain("@db:");
    const address = split.network?.members.find((member) => member.name === "data")?.address;
    expect(valueIn(w.github.secrets.get(CREATED_ENV_SECRETS.appEnv), "DATABASE_URL")).toContain(
      `@${address}:`,
    );
  });

  it("keeps a multi-line PEM exactly", async () => {
    const w = await world();
    await w.change({ set: { TLS_KEY: PEM } });
    expect(valueIn(w.github.secrets.get("OPSCREW_APP_ENV"), "TLS_KEY")).toBe(PEM);
    expect(said(w.deps)).not.toContain(PEM.split("\n")[1]);
  });

  it("adds a new name to the plan as a secret, or plain with --plain", async () => {
    const w = await world();
    const result = await w.change({ set: { TLS_KEY: PEM } });
    expect(result.planChanged).toBe(true);
    const plan = await readArtifact("plan", w.deps.paths.files.plan);
    expect(plan.app.env.at(-1)).toEqual({ name: "TLS_KEY", secret: true, source: "user" });
    expect(JSON.stringify(plan)).not.toContain(PEM.split("\n")[1]);
    const plain = await world();
    await plain.change({ set: { FEATURE_FLAG: "on" }, plain: true });
    const after = await readArtifact("plan", plain.deps.paths.files.plan);
    expect(after.app.env.at(-1)).toEqual({ name: "FEATURE_FLAG", secret: false, source: "user" });
  });

  it("removes a value and its name from the plan", async () => {
    const w = await world();
    await w.change({ unset: ["STRIPE_SECRET_KEY"] });
    const { STRIPE_SECRET_KEY: _gone, ...rest } = RECORDED.app;
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(appEnvText(rest));
    const plan = await readArtifact("plan", w.deps.paths.files.plan);
    expect(plan.app.env.map((v) => v.name)).not.toContain("STRIPE_SECRET_KEY");
  });

  it("stores a build value in the build's secret, split as the plan marks it", async () => {
    const base = testPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [...base.app.env, { name: "VITE_API_URL", secret: false, source: "user" }],
      },
    });
    const w = await world(plan, { record: { ...RECORDED, build: { VITE_API_URL: "https://a" } } });
    await w.change({ set: { VITE_API_URL: "https://b" } });
    expect(w.github.secrets.get("OPSCREW_BUILD_ENV")).toBe(
      buildLinesText({ VITE_API_URL: "https://b" }),
    );
    expect(w.github.secrets.has("OPSCREW_APP_ENV")).toBe(false);
    expect(w.github.secrets.has("OPSCREW_BUILD_SECRETS")).toBe(false);
  });

  it("stores a variable marked as a build secret in the build's secrets only, without saying its value", async () => {
    const base = testPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [
          ...base.app.env,
          { name: "COMPOSER_AUTH", secret: true, source: "user", buildSecret: true },
        ],
      },
    });
    const auth = JSON.stringify({ "github-oauth": { "github.com": NEW_KEY } });
    const w = await world(plan);
    await w.change({ set: { COMPOSER_AUTH: auth } });
    expect(w.github.secrets.get("OPSCREW_BUILD_SECRETS")).toBe(
      buildLinesText({ COMPOSER_AUTH: auth }),
    );
    expect(w.github.secrets.has("OPSCREW_BUILD_ENV")).toBe(false);
    expect(w.github.secrets.has("OPSCREW_APP_ENV")).toBe(false);
    expect(said(w.deps)).not.toContain(NEW_KEY);
    expect(said(w.deps)).not.toContain(auth);
  });

  describe("a variable whose build mark changed since its value was stored", () => {
    const OLD = JSON.stringify({ "github-oauth": { "github.com": KEY } });
    const NEW = JSON.stringify({ "github-oauth": { "github.com": NEW_KEY } });
    const planWith = (variable: object) => {
      const base = testPlan({ deployed: true });
      return DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, env: [...base.app.env, variable] },
      });
    };

    it("marked as a build secret since: the new value goes to the build, and the old one leaves the app's values", async () => {
      const plan = planWith({
        name: "COMPOSER_AUTH",
        secret: true,
        source: "user",
        buildSecret: true,
      });
      // Stored before the mark: among the app's values, which the running app gets.
      const w = await world(plan, {
        record: { app: { ...RECORDED.app, COMPOSER_AUTH: OLD }, build: {} },
      });
      await w.change({ set: { COMPOSER_AUTH: NEW } });
      expect(w.github.secrets.get("OPSCREW_BUILD_SECRETS")).toBe(
        buildLinesText({ COMPOSER_AUTH: NEW }),
      );
      // The app's env file is stored again, without the variable.
      const appEnv = w.github.secrets.get("OPSCREW_APP_ENV");
      expect(appEnv).toBe(appEnvText(RECORDED.app));
      expect(appEnv).not.toContain("COMPOSER_AUTH");
      expect(await readAppValues(w.deps)).toEqual({
        app: RECORDED.app,
        build: { COMPOSER_AUTH: NEW },
      });
    });

    it("no longer marked: the new value goes to the app, and the old one leaves the build's secrets", async () => {
      const plan = planWith({ name: "COMPOSER_AUTH", secret: true, source: "user" });
      // Stored while it was marked: among the build's values.
      const w = await world(plan, {
        record: { app: RECORDED.app, build: { COMPOSER_AUTH: OLD } },
      });
      await w.change({ set: { COMPOSER_AUTH: NEW } });
      expect(valueIn(w.github.secrets.get("OPSCREW_APP_ENV"), "COMPOSER_AUTH")).toBe(NEW);
      // The build's secrets are stored again, without the variable.
      const buildSecrets = w.github.secrets.get("OPSCREW_BUILD_SECRETS");
      expect(buildSecrets).toBe(buildLinesText({}));
      expect(buildSecrets).not.toContain("COMPOSER_AUTH");
      expect(await readAppValues(w.deps)).toEqual({
        app: { ...RECORDED.app, COMPOSER_AUTH: NEW },
        build: {},
      });
    });

    it("removed with unset: its value leaves both sides, wherever it was stored", async () => {
      const plan = planWith({
        name: "COMPOSER_AUTH",
        secret: true,
        source: "user",
        buildSecret: true,
      });
      const w = await world(plan, {
        record: { app: { ...RECORDED.app, COMPOSER_AUTH: OLD }, build: { COMPOSER_AUTH: OLD } },
      });
      await w.change({ unset: ["COMPOSER_AUTH"] });
      expect(w.github.secrets.get("OPSCREW_APP_ENV")).toBe(appEnvText(RECORDED.app));
      expect(w.github.secrets.get("OPSCREW_BUILD_SECRETS")).toBe(buildLinesText({}));
      expect(await readAppValues(w.deps)).toEqual({ app: RECORDED.app, build: {} });
    });
  });

  it("puts a named environment's values in its GitHub environment", async () => {
    const base = testPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: "shop-staging" },
      environment: { name: "staging", secrets: "environment" },
    });
    const w = await world(plan, { environment: "staging" });
    w.github.environments.set("staging", new Map());
    await w.change({ set: { STRIPE_SECRET_KEY: NEW_KEY } });
    const appEnv = w.github.environments.get("staging")?.get("OPSCREW_STAGING_APP_ENV");
    expect(valueIn(appEnv, "STRIPE_SECRET_KEY")).toBe(NEW_KEY);
    expect(w.github.secrets.size).toBe(0);
  });

  it("starts the deploy workflow with --redeploy, as a values-only rollout", async () => {
    const w = await world();
    const inputs = dispatchedInputs(w.github);
    const result = await w.change({ set: { STRIPE_SECRET_KEY: NEW_KEY }, redeploy: true });
    expect(w.github.dispatches).toEqual([{ workflowFile: "opscrew-deploy.yml", ref: "main" }]);
    expect(inputs).toEqual([{ values_only: "true" }]);
    expect(result.runUrl).toBe("https://github.com/acme/shop/actions/runs/42");
    expect(w.deps.audit.entries.map((e) => e.action)).toContain("dispatch workflow");
    const [request] = (w.deps.approvalHandler as ScriptedApprovalHandler).requests;
    expect(request?.details).toContain(
      "Then opscrew-deploy.yml is started on main, which rolls out the new values with the image the server runs, or builds a new one if the code changed since.",
    );
  });

  describe("--redeploy with a crash-loop rollback on the server (#557)", () => {
    const LABELLED = `sha256:${"a".repeat(64)}`;
    const EARLIER = `sha256:${"b".repeat(64)}`;
    async function crashed() {
      const w = await world(withCrashLoop(testPlan({ deployed: true })));
      await recordServerAddress(w.deps.paths, { ipv4: SERVER_IPV4 });
      w.github.taggedDigest = async () => LABELLED;
      return { w, server: new CrashLoopServer(LABELLED) };
    }
    const change = { set: { STRIPE_SECRET_KEY: NEW_KEY }, redeploy: true };

    it("starts when the server runs the labelled image", async () => {
      const { w, server } = await crashed();
      const inputs = dispatchedInputs(w.github);
      await w.change(change, server.remote);
      expect(inputs).toEqual([{ values_only: "true" }]);
    });

    it("refuses before any change when it would deploy a release that was taken back", async () => {
      for (const unread of [false, true]) {
        const { w, server } = await crashed();
        server.goBack(LABELLED, EARLIER);
        if (unread) server.exitCode = 255;
        const error = await w.change(change, server.remote).then(
          () => undefined,
          (thrown: unknown) => thrown as OpsCrewError,
        );
        expect(error?.code).toBe("PHASE_PRECONDITION");
        expect(error?.message).toContain(
          unread ? "couldn't ask prod's server" : "prod's crash-loop rollback went back from",
        );
        expect(error?.message).toMatch(/Nothing was changed\.$/);
        expect(error?.hint).toContain("Leave --redeploy out");
        expect(w.github.secrets.size).toBe(0);
        expect(w.github.dispatches).toEqual([]);
      }
    });

    it("asks nothing without --redeploy, and skips crash-loop check when waiting for a PR (FR-12109)", async () => {
      const { w, server } = await crashed();
      await w.change({ set: change.set }, server.remote);
      expect(server.commands).toEqual([]);

      const waiting = await crashed();
      waiting.server.goBack(LABELLED, EARLIER);
      const res = await waiting.w.change(
        { set: { NEW_VAR: NEW_KEY }, redeploy: true },
        waiting.server.remote,
      );
      expect(waiting.server.commands).toEqual([]);
      expect(waiting.w.github.dispatches).toEqual([]);
      expect(res.waitingForPr).toBe(true);
    });
  });

  it("starts a full build with --redeploy when a set build value changes, waits when a build value is removed unless --redeploy-now is passed", async () => {
    const base = testPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [...base.app.env, { name: "VITE_API_URL", secret: false, source: "user" }],
      },
    });
    const record = { ...RECORDED, build: { VITE_API_URL: "https://a" } };
    // Existing build value changed -> deploys right away with full build.
    const wSet = await world(plan, { record });
    const setInputs = dispatchedInputs(wSet.github);
    await wSet.change({ set: { VITE_API_URL: "https://b" }, redeploy: true });
    expect(setInputs).toEqual([{}]);
    const [setReq] = (wSet.deps.approvalHandler as ScriptedApprovalHandler).requests;
    expect(setReq?.details).toContain(
      "Then opscrew-deploy.yml is started on main, which deploys the app with them.",
    );

    // Declared build value removed -> waits for PR under --redeploy, warns about early removal.
    const wWait = await world(plan, { record });
    const waitInputs = dispatchedInputs(wWait.github);
    const waitResult = await wWait.change({
      set: { STRIPE_SECRET_KEY: NEW_KEY },
      unset: ["VITE_API_URL"],
      redeploy: true,
    });
    expect(waitInputs).toEqual([]);
    expect(waitResult.waitingForPr).toBe(true);
    const [waitReq] = (wWait.deps.approvalHandler as ScriptedApprovalHandler).requests;
    expect(waitReq?.details).toContain("No deploy starts now");
    expect(waitReq?.details).toContain("Warning:");

    // Declared build value removed with --redeploy-now -> starts full build right away without PR.
    const wForce = await world(plan, { record });
    const forceInputs = dispatchedInputs(wForce.github);
    await wForce.change({
      set: { STRIPE_SECRET_KEY: NEW_KEY },
      unset: ["VITE_API_URL"],
      redeployNow: true,
    });
    expect(forceInputs).toEqual([{}]);
    const [forceReq] = (wForce.deps.approvalHandler as ScriptedApprovalHandler).requests;
    expect(forceReq?.details).toContain("deploying current main without the pull request");
    expect(forceReq?.details).toContain("Warning:");
  });

  it("starts the deploy again without values_only when the workflow is older, and says so", async () => {
    const w = await world();
    const inputs = dispatchedInputs(w.github, [
      new OpsCrewError(
        "PHASE_PRECONDITION",
        'GitHub cannot start the workflow opscrew-deploy.yml on main: Unexpected inputs provided: ["values_only"].',
      ),
    ]);
    const result = await w.change({ set: { STRIPE_SECRET_KEY: NEW_KEY }, redeploy: true });
    expect(inputs).toEqual([{ values_only: "true" }, {}]);
    expect(result.runUrl).toBe("https://github.com/acme/shop/actions/runs/42");
    expect(w.deps.reporter.text()).toContain(
      "opscrew-deploy.yml on main is older than this OpsCrew and can't roll out values with the running image, so this run builds a new image. Run `opscrew provision`, which updates the workflow.",
    );
    // Only the dispatch GitHub accepted is audited.
    expect(w.deps.audit.entries.filter((e) => e.action === "dispatch workflow")).toHaveLength(1);
  });

  it("starts nothing more when GitHub refuses the dispatch for another reason", async () => {
    const w = await world();
    const refusal = new OpsCrewError(
      "PHASE_PRECONDITION",
      "GitHub cannot start the workflow opscrew-deploy.yml on main: Not Found.",
    );
    const inputs = dispatchedInputs(w.github, [refusal]);
    await expect(
      w.change({ set: { STRIPE_SECRET_KEY: NEW_KEY }, redeploy: true }),
    ).rejects.toMatchObject({
      code: refusal.code,
      // The values are stored by then, and the error says so (#781).
      message: expect.stringMatching(
        /^The change to STRIPE_SECRET_KEY in prod is stored already.*Not Found\.$/,
      ),
      hint: expect.stringContaining("Start opscrew-deploy.yml on main at GitHub"),
      cause: refusal,
    });
    expect(inputs).toEqual([{ values_only: "true" }]);
  });

  it("changes nothing when the approval is refused", async () => {
    const w = await world(undefined, { approve: false });
    await expect(w.change({ set: { TLS_KEY: PEM } })).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    expect(w.github.secrets.size).toBe(0);
    expect(await readAppValues(w.deps)).toEqual(RECORDED);
    const plan = await readArtifact("plan", w.deps.paths.files.plan);
    expect(plan.app.env.map((v) => v.name)).not.toContain("TLS_KEY");
  });

  it("changes nothing and asks nothing when the values are the same", async () => {
    const w = await world();
    const { requests } = w.deps.approvalHandler as ScriptedApprovalHandler;
    // Nothing says yet that GitHub has them, so the first time they are stored (#580).
    await w.change({ set: { STRIPE_SECRET_KEY: KEY } });
    expect(valueIn(w.github.secrets.get("OPSCREW_APP_ENV"), "STRIPE_SECRET_KEY")).toBe(KEY);
    requests.length = 0;
    const dates = new Map(w.github.secretDates);
    await w.change({ set: { STRIPE_SECRET_KEY: KEY } });
    expect(requests).toEqual([]);
    expect(w.github.secretDates).toEqual(dates);
  });
});

describe("the token of a game's own console (#601)", () => {
  it("goes to the secret its agent's deploy step reads, and leaves it with unset", async () => {
    const base = testPlan({ deployed: true });
    const plan = {
      ...base,
      app: {
        ...base.app,
        env: [
          ...base.app.env,
          { name: "RCON_PASSWORD", secret: true, source: "user", optional: true },
        ],
      },
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "sfserver" },
        agent: {
          enabled: true,
          console: "rcon",
          rcon: { port: 7777, passwordVar: "RCON_PASSWORD", protocol: "satisfactory" },
          allowedActions: ["status", "console-command", "world-backup"],
          worldDir: "world",
          backupLimits: { dir: "copies", maxCount: 3, minFreeDiskMb: 1024 },
        },
      },
    } as unknown as DeployPlan;
    const w = await world(plan);
    const token = fakeSecret("generic-password", "values-game-token");
    await w.change({ set: { RCON_PASSWORD: token } });
    expect(w.github.secrets.get("OPSCREW_GAME_RCON_PASSWORD")).toBe(token);
    expect(valueIn(w.github.secrets.get("OPSCREW_APP_ENV"), "RCON_PASSWORD")).toBe(token);
    expect(said(w.deps)).not.toContain(token);
    await w.change({ unset: ["RCON_PASSWORD"] });
    expect(w.github.secrets.has("OPSCREW_GAME_RCON_PASSWORD")).toBe(false);
  });
});

describe("changePlatformAppValues", () => {
  /** A deployed server plan on Forgejo Actions, its values recorded, with a fake Forgejo. */
  async function forgejo(stored: readonly string[] = ["OPSCREW_APP_ENV"]) {
    const base = testPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      cicd: {
        ...base.cicd,
        workflowPath: undefined,
        provider: "forgejo-actions",
        registry: "forgejo-registry",
      },
    });
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await writeAppValues(deps, plan, RECORDED);
    await writeFile(
      deps.paths.files.deploySecrets,
      JSON.stringify({ repo: "acme/shop", names: stored }),
    );
    const triggered: unknown[] = [];
    const written: string[] = [];
    const client = {
      secretExists: async () => true,
      environmentCapability: async () => ({ available: false, protectedAvailable: false }),
      setSecret: async (_remote: unknown, name: string) => void written.push(name),
      deleteSecret: async () => {},
      triggerPipeline: async (_remote: unknown, options: unknown) => {
        triggered.push(options);
        return undefined;
      },
    } as unknown as GitPlatformClient;
    const change = async (input: Input) =>
      changePlatformAppValues(
        deps,
        plan,
        await checkValueChange(deps, plan, namesOf(input)),
        input.set ?? {},
        {
          platform: gitPlatform("forgejo"),
          remote: { host: "codeberg.org", owner: "acme", repo: "shop", fullPath: "acme/shop" },
          client,
          defaultBranch: "main",
        },
      );
    return { deps, triggered, written, change };
  }

  it("says a push that changes the app, or --redeploy, gives the app the new values", async () => {
    const f = await forgejo();
    await f.change({ set: { STRIPE_SECRET_KEY: NEW_KEY } });
    expect(f.deps.reporter.text()).toContain(
      "The app gets the new values at its next deploy: a push to main that changes the app, or `opscrew values set --redeploy` next time.",
    );
    expect(f.triggered).toEqual([]);
  });

  it("asks first on a computer that never stored the app's other values there (#580)", async () => {
    const f = await forgejo(["OPSCREW_HOST"]);
    f.deps.interactive = false;
    const change = f.change({ set: { STRIPE_SECRET_KEY: NEW_KEY } });
    await expect(change).rejects.toThrow(/SESSION_SECRET may be older ones.*Nothing was changed/s);
    expect(f.written).toEqual([]);
    expect(await readAppValues(f.deps)).toEqual(RECORDED);
  });

  it("starts the whole pipeline with --redeploy, waits when plan changes, and deploys with --redeploy-now", async () => {
    const f = await forgejo();
    await f.change({ set: { STRIPE_SECRET_KEY: NEW_KEY }, redeploy: true });
    expect(f.triggered).toEqual([
      { ref: "main", workflowFile: ".forgejo/workflows/opscrew-deploy.yml" },
    ]);

    const fWait = await forgejo();
    const waited = await fWait.change({ set: { NEW_VAR: NEW_KEY }, redeploy: true });
    expect(waited.waitingForPr).toBe(true);
    expect(fWait.triggered).toEqual([]);

    const fForce = await forgejo();
    await fForce.change({ set: { NEW_VAR: NEW_KEY }, redeployNow: true });
    expect(fForce.triggered).toEqual([
      { ref: "main", workflowFile: ".forgejo/workflows/opscrew-deploy.yml" },
    ]);
  });
});

describe("changeAppValues on a site", () => {
  it("sets and deletes the site's own secret per variable", async () => {
    const plan = sitePlan({ env: ["API_KEY", "OLD_KEY"], deployed: true });
    const w = await world(plan, { record: null });
    await w.change({ set: { API_KEY: NEW_KEY } });
    expect(w.github.secrets.get("OPSCREW_ENV_API_KEY")).toBe(NEW_KEY);
    w.github.secrets.set("OPSCREW_ENV_OLD_KEY", KEY);
    await w.change({ unset: ["OLD_KEY"] });
    expect(w.github.secrets.has("OPSCREW_ENV_OLD_KEY")).toBe(false);
    expect(said(w.deps)).not.toContain(NEW_KEY);
  });

  it("stops only for a secret this change writes, stored elsewhere since (#580)", async () => {
    const base = sitePlan({ env: ["API_KEY", "OTHER_KEY"], deployed: true });
    const session = { name: "SESSION_SECRET", secret: true, source: "generated" as const };
    const plan = { ...base, app: { ...base.app, env: [...base.app.env, session] } };
    const w = await world(plan, { record: null });
    const at = { api: w.github, owner: "acme", repo: "shop" };
    for (const name of ["OPSCREW_ENV_OTHER_KEY", "OPSCREW_ENV_SESSION_SECRET"]) {
      await setSecretAt(w.deps, at, { name }, "here");
      await w.github.setActionsSecret("acme", "shop", name, "elsewhere");
    }
    await w.change({ set: { API_KEY: NEW_KEY } });
    expect(w.github.secrets.get("OPSCREW_ENV_API_KEY")).toBe(NEW_KEY);
    expect(w.github.secrets.get("OPSCREW_ENV_SESSION_SECRET")).toBe("elsewhere");
  });

  it("starts a site's deploy with --redeploy without values_only, which its workflow doesn't take", async () => {
    const plan = sitePlan({ env: ["API_KEY"], deployed: true });
    const w = await world(plan, { record: null });
    const inputs = dispatchedInputs(w.github);
    await w.change({ set: { API_KEY: NEW_KEY }, redeploy: true });
    expect(inputs).toEqual([{}]);
  });
});

describe("checkValueChange's refusals", () => {
  const deployed = testPlan({ deployed: true });
  /** Refuses `input` on `plan` with `message`, and changes nothing. */
  const refused = async (
    plan: DeployPlan,
    input: Input,
    message: string,
    options: Parameters<typeof world>[1] = {},
  ) => {
    const w = await world(plan, options);
    const before = await readAppValues(w.deps);
    await expect(w.change(input)).rejects.toMatchObject({
      message: expect.stringContaining(message),
    });
    expect(w.github.secrets.size).toBe(0);
    expect((w.deps.approvalHandler as ScriptedApprovalHandler).requests).toEqual([]);
    expect(await readAppValues(w.deps)).toEqual(before);
    const onDisk = await readArtifact("plan", w.deps.paths.files.plan);
    expect(onDisk.app.env).toEqual(plan.app.env);
    return w;
  };

  it("refuses a target whose values don't live in GitHub, naming provision", async () => {
    const plan = DeployPlanSchema.parse({
      ...hostingTestPlan(),
      deployment: { lastApplyAt: "2026-10-11T11:00:00.000Z" },
    });
    const w = await refused(
      plan,
      { set: { A: "b" } },
      "on the hosting account, not in GitHub's secrets",
    );
    await expect(w.check({ set: { A: "b" } })).rejects.toMatchObject({
      hint: expect.stringContaining("opscrew provision"),
    });
  });

  it("refuses an environment not set up, and a server without a record", async () => {
    await refused(testPlan(), { set: { A: "b" } }, "isn't set up yet");
    await refused(deployed, { set: { A: "b" } }, "no record of the app's values", { record: null });
  });

  it("refuses while a rotation is unfinished", async () => {
    const w = await world(deployed);
    const value = (seed: string) => fakeSecret("generic-password", seed);
    await keepPendingRotation(w.deps, {
      names: ["db"],
      services: { db: { password: { old: value("values-db-2"), new: value("values-db-3") } } },
      hash: "a".repeat(64),
      step: "started",
    });
    await expect(w.change({ set: { STRIPE_SECRET_KEY: NEW_KEY } })).rejects.toMatchObject({
      message: expect.stringContaining("The rotation of db in prod is unfinished"),
    });
    expect(w.github.secrets.size).toBe(0);
    expect(await readAppValues(w.deps)).toEqual(RECORDED);
  });

  it("refuses during a service's move and a move to another provider", async () => {
    const moving = {
      ...deployed,
      move: { service: "db", from: "app", to: "data", step: "started", copy: "dump" },
    } as DeployPlan;
    await refused(moving, { set: { STRIPE_SECRET_KEY: NEW_KEY } }, "A move of db", {
      onDisk: deployed,
    });
    await refused(movingPlan(), { set: { STRIPE_SECRET_KEY: NEW_KEY } }, "is in progress");
  });

  it("refuses generated names, the ones provision fills, and a name that isn't one", async () => {
    await refused(deployed, { set: { SESSION_SECRET: "x" } }, "OpsCrew generates SESSION_SECRET");
    await refused(deployed, { unset: ["DATABASE_URL"] }, "OpsCrew fills DATABASE_URL");
    // Provision fills it from the running Postgres, whatever the plan says of it.
    const mine = DeployPlanSchema.parse({
      ...deployed,
      app: {
        ...deployed.app,
        env: deployed.app.env.map((v) =>
          v.name === "DATABASE_URL" ? { ...v, source: "user" } : v,
        ),
      },
    });
    await refused(mine, { set: { DATABASE_URL: "x" } }, "OpsCrew fills DATABASE_URL");
    await refused(deployed, { set: { "NOT-A-NAME": "x" } }, "isn't a variable name");
  });

  it("refuses a new build-time name and a new name of a site, naming provision", async () => {
    await refused(deployed, { set: { NEXT_PUBLIC_X: "x" } }, "only provision can add it");
    await refused(
      sitePlan({ deployed: true }),
      { set: { NEW_ONE: "x" } },
      "the site's deploy workflow reads each of its values by name",
    );
  });

  it("refuses --plain on a declared name, and removing what has no value", async () => {
    await refused(deployed, { set: { STRIPE_SECRET_KEY: "x" }, plain: true }, "--plain goes only");
    await refused(deployed, { unset: ["NOTHING_HERE"] }, "has no value");
  });

  it("refuses --redeploy, a value and a removal in a promoted environment", async () => {
    const plan = sitePlan({
      deployed: true,
      environment: "prod2",
      promotedFrom: "staging",
      env: ["API_KEY"],
    });
    const options = { record: null };
    await refused(
      plan,
      { set: { API_KEY: "x" }, redeploy: true },
      "--redeploy can't start",
      options,
    );
    await refused(
      plan,
      { set: { API_KEY: "x" }, redeployNow: true },
      "--redeploy-now can't start",
      options,
    );
    await refused(plan, { set: { API_KEY: "x" } }, "its own value would change nothing", options);
    await refused(plan, { unset: ["API_KEY"] }, "its own value would change nothing", options);
  });

  it("refuses a multi-line build value", async () => {
    const plan = DeployPlanSchema.parse({
      ...deployed,
      app: {
        ...deployed.app,
        env: [...deployed.app.env, { name: "VITE_API_URL", secret: false, source: "user" }],
      },
    });
    await refused(plan, { set: { VITE_API_URL: "a\nb" } }, "must be a single line");
  });
});

describe("the bucket's key (FR-1318)", () => {
  const ACCESS = fakeSecret("aws-access-key-id", "values-bucket");
  const SECRET = fakeSecret("aws-secret-access-key", "values-bucket");
  const plan = withBucket(testPlan({ deployed: true }), "hetzner");

  it("leaves a value of the user's own under a bucket key's name as it is", async () => {
    const own = fakeSecret("aws-secret-access-key", "values-own");
    const mine = DeployPlanSchema.parse({
      ...plan,
      app: {
        ...plan.app,
        env: plan.app.env.map((v) =>
          v.name === "AWS_SECRET_ACCESS_KEY" ? { ...v, source: "user" } : v,
        ),
      },
    });
    const w = await world(mine, {
      record: { ...RECORDED, app: { ...RECORDED.app, AWS_SECRET_ACCESS_KEY: own } },
      env: { [STORAGE_KEY_VARS.accessKeyId]: ACCESS, [STORAGE_KEY_VARS.secretAccessKey]: SECRET },
    });
    expect((await readAppValues(w.deps))?.app.AWS_SECRET_ACCESS_KEY).toBe(own);
    await w.change({ set: { STRIPE_SECRET_KEY: NEW_KEY } });
    const appEnv = w.github.secrets.get("OPSCREW_APP_ENV");
    expect(valueIn(appEnv, "AWS_SECRET_ACCESS_KEY")).toBe(own);
    expect(valueIn(appEnv, "AWS_ACCESS_KEY_ID")).toBe(ACCESS);
    expect((await readAppValues(w.deps))?.app.AWS_SECRET_ACCESS_KEY).toBe(own);
  });

  it("is refused before anything is read when provision's source of it is missing", async () => {
    const w = await world(plan);
    await expect(w.check({ set: { STRIPE_SECRET_KEY: NEW_KEY } })).rejects.toMatchObject({
      code: "CREDENTIALS_MISSING",
      hint: expect.stringContaining(STORAGE_KEY_VARS.secretAccessKey),
    });
  });

  it("comes from provision's source into the app's settings, never into the record", async () => {
    const w = await world(plan, {
      env: { [STORAGE_KEY_VARS.accessKeyId]: ACCESS, [STORAGE_KEY_VARS.secretAccessKey]: SECRET },
    });
    await w.change({ set: { STRIPE_SECRET_KEY: NEW_KEY } });
    const appEnv = w.github.secrets.get("OPSCREW_APP_ENV");
    expect(valueIn(appEnv, "AWS_ACCESS_KEY_ID")).toBe(ACCESS);
    expect(valueIn(appEnv, "AWS_SECRET_ACCESS_KEY")).toBe(SECRET);
    expect(valueIn(appEnv, "STRIPE_SECRET_KEY")).toBe(NEW_KEY);
    const record = JSON.stringify(await readAppValues(w.deps));
    expect(record).not.toContain(ACCESS);
    expect(record).not.toContain(SECRET);
    expect(record).not.toContain("AWS_SECRET_ACCESS_KEY");
    for (const value of [ACCESS, SECRET]) expect(said(w.deps)).not.toContain(value);
  });
});

describe("appValueRows", () => {
  it("lists the plan's variables and what OpsCrew fills, with secret and source", () => {
    expect(appValueRows(testPlan())).toEqual([
      { name: "DATABASE_URL", secret: true, source: "derived" },
      { name: "SESSION_SECRET", secret: true, source: "generated" },
      { name: "STRIPE_SECRET_KEY", secret: true, source: "user" },
    ]);
  });

  it("reports set/unset status and exposes values ONLY for secret: false variables (#175)", () => {
    const base = testPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [
          ...base.app.env,
          { name: "FEATURE_FLAG", secret: false, source: "user" },
          { name: "OPTIONAL_MODE", secret: false, source: "user" },
          { name: "VITE_API_URL", secret: false, source: "user" },
        ],
      },
    });
    const rows = appValueRows(plan, {
      app: {
        SESSION_SECRET: SESSION,
        STRIPE_SECRET_KEY: KEY,
        FEATURE_FLAG: "enabled",
      },
      build: {
        VITE_API_URL: "https://api.example.com",
      },
    });
    expect(rows).toEqual([
      { name: "DATABASE_URL", secret: true, source: "derived", set: false },
      { name: "FEATURE_FLAG", secret: false, source: "user", set: true, value: "enabled" },
      { name: "OPTIONAL_MODE", secret: false, source: "user", set: false },
      { name: "SESSION_SECRET", secret: true, source: "generated", set: true },
      { name: "STRIPE_SECRET_KEY", secret: true, source: "user", set: true },
      {
        name: "VITE_API_URL",
        secret: false,
        source: "user",
        set: true,
        value: "https://api.example.com",
      },
    ]);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain(SESSION);
    expect(serialized).not.toContain(KEY);
  });

  it("never returns value for derived or generated non-secret rows, extracts recorded secrets, and escapes control chars (#175)", () => {
    const base = testPlan({ deployed: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [
          ...base.app.env,
          { name: "APP_URL", secret: false, source: "derived" },
          { name: "DB_HOST", secret: false, source: "derived" },
          { name: "FEATURE_FLAG", secret: false, source: "user" },
        ],
      },
    });
    const record = {
      app: {
        SESSION_SECRET: SESSION,
        STRIPE_SECRET_KEY: KEY,
        APP_URL: "http://198.51.100.42",
        DB_HOST: "10.0.0.5",
        FEATURE_FLAG: "on",
      },
      build: {},
    };
    const rows = appValueRows(plan, record);
    expect(rows.find((r) => r.name === "APP_URL")).toEqual({
      name: "APP_URL",
      secret: false,
      source: "derived",
      set: true,
    });
    expect(rows.find((r) => r.name === "DB_HOST")).toEqual({
      name: "DB_HOST",
      secret: false,
      source: "derived",
      set: true,
    });
    expect(rows.find((r) => r.name === "FEATURE_FLAG")).toEqual({
      name: "FEATURE_FLAG",
      secret: false,
      source: "user",
      set: true,
      value: "on",
    });
    expect(JSON.stringify(rows)).not.toContain("198.51.100.42");
    expect(JSON.stringify(rows)).not.toContain("10.0.0.5");

    const secrets = recordedSecretValues(plan, record);
    expect(secrets).toContain(SESSION);
    expect(secrets).toContain(KEY);
    expect(secrets).not.toContain("on");

    expect(formatPlainAppValue("a\r\nb\tc\x1b[31mred")).toBe("a\\nb\\tc\\x1b[31mred");
  });
});
