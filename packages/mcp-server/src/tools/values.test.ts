import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import type { CallToolResult, ElicitResult } from "@modelcontextprotocol/server";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import {
  createProject,
  FAKE_SOPS,
  FakeGitHub,
  FakeSecretStore,
  FakeSops,
  forbiddenFetch,
  projectRunner,
  releasedPlan,
  testPlan,
} from "@opscrew/agents/testing";
import type { GitPlatformClient } from "@opscrew/contracts";
import {
  claimLocalState,
  findExecutable,
  generateAgeIdentity,
  OpsCrewError,
  prepareProjectHome,
  Redactor,
  resolveProjectPaths,
} from "@opscrew/core";
import { fakeSecret, sopsDotenv, sopsValue } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, setCurrentOpscrewVersion } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { resolveMcpDeps } from "../deps";
import { createOpscrewMcpServer } from "../server";
import { auditText } from "./__fixtures__/audit";
import { registerValuesTools } from "./values";

const SESSION = fakeSecret("generic-password", "mcp-values-session");
const STRIPE_KEY = fakeSecret("stripe-live-key", "mcp-values-stripe");
const LEAKED_KEY = fakeSecret("stripe-live-key", "mcp-values-leaked");

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  setCurrentOpscrewVersion(undefined);
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

/** An age key in `opscrew/.sops.yaml` that this computer's record knows as the user's own. */
async function writeOwnKey(root: string): Promise<void> {
  const recipient = generateAgeIdentity(undefined, { postQuantum: false }).recipient;
  await writeFile(
    path.join(root, "opscrew", ".sops.yaml"),
    `creation_rules:\n  - path_regex: 'secrets\\.sops\\.json$'\n    age: ${recipient}\n`,
  );
  await mkdir(path.join(root, ".opscrew"), { recursive: true });
  await writeFile(
    path.join(root, ".opscrew", "recovery.json"),
    `${JSON.stringify({ confirmedRecipients: [recipient] })}\n`,
  );
}

const textOf = (result: CallToolResult) =>
  result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
// biome-ignore lint/suspicious/noExplicitAny: structured content is loosely typed JSON.
const dataOf = (result: CallToolResult) => result.structuredContent as Record<string, any>;

function valuesPlan(overrides?: {
  extraEnv?: DeployPlan["app"]["env"];
  planMutator?: (base: DeployPlan) => DeployPlan;
}) {
  const base = testPlan({ deployed: true });
  const withEnv = DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      env: [
        ...base.app.env,
        { name: "FEATURE_FLAG", secret: false, source: "user" },
        { name: "OPTIONAL_MODE", secret: false, source: "user" },
        { name: "VITE_API_URL", secret: false, source: "user" },
        ...(overrides?.extraEnv ?? []),
      ],
    },
  });
  return overrides?.planMutator ? overrides.planMutator(withEnv) : withEnv;
}

async function connect(
  options: {
    plan?: DeployPlan;
    dialogs?: boolean;
    approve?: boolean;
    record?: { app: Record<string, string>; build: Record<string, string> } | null;
    gitPlatform?: GitPlatformClient;
    remoteUrl?: string;
    extraEnv?: Record<string, string>;
    sops?: boolean;
    /** The app's server, which keeps its deploy secrets. */
    store?: FakeSecretStore;
  } = {},
) {
  const plan = options.plan ?? valuesPlan();
  const project = await createProject(plan);
  cleanups.push(() => rm(project.root, { recursive: true, force: true, maxRetries: 3 }));
  cleanups.push(() => rm(project.bare, { recursive: true, force: true, maxRetries: 3 }));
  const runner = options.sops === true ? new FakeSops().runner(projectRunner()) : projectRunner();
  if (options.remoteUrl !== undefined) {
    await project.git(project.root, "remote", "set-url", "origin", options.remoteUrl);
  }
  const env = {
    ...process.env,
    GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    OPSCREW_HOME: await tempDir("opscrew-mcp-values-home-"),
    ...(options.sops === true ? { OPSCREW_SOPS_BIN: FAKE_SOPS } : {}),
    ...options.extraEnv,
  };
  // createProject cached the GitHub origin while recording the server. Resolve the
  // current remote before seeding values, just as the tool will at command entry.
  const ids = prepareProjectHome(project.root, { env });
  const paths = resolveProjectPaths(project.root, { env, ...ids });
  // The records in `.opscrew/` are this computer's.
  claimLocalState(paths, true);
  const home = paths.projectHomeDir;
  const recordPath = path.join(home, "app_values.json");
  if (options.record !== null) {
    await mkdir(home, { recursive: true });
    await writeFile(
      recordPath,
      `${JSON.stringify(
        options.record ?? {
          app: {
            SESSION_SECRET: SESSION,
            STRIPE_SECRET_KEY: STRIPE_KEY,
            FEATURE_FLAG: "off",
          },
          build: { VITE_API_URL: "https://api.example.com" },
        },
      )}\n`,
    );
    // What provision stored where the deploys read it.
    await writeFile(
      path.join(home, "deploy_secrets.json"),
      JSON.stringify({
        repo: "acme/shop",
        names: options.store === undefined ? ["OPSCREW_APP_ENV"] : [],
      }),
    );
    if (options.store !== undefined) {
      await writeFile(
        path.join(home, "generated_values.json"),
        JSON.stringify({ dbPassword: SESSION, env: { SESSION_SECRET: SESSION } }),
      );
    }
  }
  const deps = resolveMcpDeps({
    version: "0.2.15",
    env,
    fetch: forbiddenFetch,
    runner,
    clock: { now: () => new Date("2026-12-05T12:00:00.000Z") },
    cwd: project.root,
  });
  const { store } = options;
  await store?.reach({ paths, redactor: new Redactor() } as Parameters<typeof store.reach>[0]);
  const github = new FakeGitHub();
  const server = new McpServer({ name: "opscrew", version: "0.2.15" });
  registerValuesTools(server, deps, {
    provisionServices: {
      github,
      ...(store === undefined ? {} : { remote: store.remote, host: store.services.host }),
      ...(options.gitPlatform !== undefined ? { gitPlatform: options.gitPlatform } : {}),
    },
  });
  const client = new Client(
    { name: "opscrew-test-client", version: "0.0.0" },
    options.dialogs === true ? { capabilities: { elicitation: { form: {} } } } : {},
  );
  const elicited: unknown[] = [];
  if (options.dialogs === true) {
    client.setRequestHandler("elicitation/create", async (request) => {
      elicited.push(request.params);
      const reply: ElicitResult =
        options.approve === false
          ? { action: "decline" }
          : { action: "accept", content: { approve: true } };
      return reply;
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  return {
    root: project.root,
    bare: project.bare,
    git: project.git,
    recordPath,
    env,
    github,
    client,
    elicited,
    call: (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }) as Promise<CallToolResult>,
  };
}

describe.skipIf(!findExecutable("git"))("app values MCP tools (#175)", () => {
  it("lists both tools with read-only vs user-gated annotations", async () => {
    const h = await connect();
    const { tools } = await h.client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("opscrew_values_list")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("opscrew_values_list")?.annotations?.openWorldHint).toBe(false);
    expect(byName.get("opscrew_values_set")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("opscrew_values_set")?._meta).toMatchObject({
      "anthropic/requiresUserInteraction": true,
    });
  });

  it("opscrew_values_list reports set/unset and plain values ONLY for user-sourced secret: false, never secrets or server addresses", async () => {
    const ownServerNoDomain = valuesPlan({
      extraEnv: [
        { name: "APP_URL", secret: false, source: "derived" },
        { name: "DB_HOST", secret: false, source: "derived" },
        { name: "LEAKY_PLAIN", secret: false, source: "user" },
      ],
      planMutator: (base) =>
        DeployPlanSchema.parse({
          ...base,
          target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
          dns: { provider: "none", proxied: false, www: false },
          security: { ...base.security, wafCustomRules: false, httpAllowedFrom: "any" },
        }),
    });
    const h = await connect({
      plan: ownServerNoDomain,
      record: {
        app: {
          SESSION_SECRET: SESSION,
          STRIPE_SECRET_KEY: STRIPE_KEY,
          APP_URL: "http://198.51.100.42",
          DB_HOST: "10.0.0.5",
          FEATURE_FLAG: "off",
          LEAKY_PLAIN: `copied-${SESSION}`,
        },
        build: { VITE_API_URL: "https://api.example.com" },
      },
    });
    const result = await h.call("opscrew_values_list");
    expect(result.isError, textOf(result)).toBeFalsy();
    const data = dataOf(result);
    expect(data.hasRecord).toBe(true);
    expect(data.values).toEqual([
      { name: "APP_URL", secret: false, source: "derived", set: true },
      { name: "DATABASE_URL", secret: true, source: "derived", set: false },
      { name: "DB_HOST", secret: false, source: "derived", set: true },
      { name: "FEATURE_FLAG", secret: false, source: "user", set: true, value: "off" },
      {
        name: "LEAKY_PLAIN",
        secret: false,
        source: "user",
        set: true,
        value: "copied-[REDACTED:app-env]",
      },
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
    const serialized = `${textOf(result)}\n${JSON.stringify(data)}`;
    expect(serialized).toContain("FEATURE_FLAG");
    expect(serialized).toContain("value: off");
    expect(serialized).not.toContain("198.51.100.42");
    expect(serialized).not.toContain("10.0.0.5");
    expect(serialized).not.toContain(SESSION);
    expect(serialized).not.toContain(STRIPE_KEY);
  });

  it("opscrew_values_list reports unknown set state cleanly when no local record exists", async () => {
    const h = await connect({ record: null });
    const result = await h.call("opscrew_values_list");
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(dataOf(result).hasRecord).toBe(false);
    expect(textOf(result)).toContain("set: unknown");
    expect(textOf(result)).toContain("opscrew secrets restore");
  });

  it("says which values come from the encrypted file, and sends nobody to set them elsewhere (127)", async () => {
    const plan = valuesPlan({
      planMutator: (base) =>
        DeployPlanSchema.parse({
          ...base,
          environment: {
            ...(base.environment ?? { deploySource: { from: "main" } }),
            runner: "server",
            encryptedEnvFile: ".env.production",
          },
        }),
    });
    const h = await connect({ plan, dialogs: true });
    await writeFile(
      path.join(h.root, ".env.production"),
      sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("stripe") }),
    );
    const listed = textOf(await h.call("opscrew_values_list"));
    expect(listed).toContain("- STRIPE_SECRET_KEY (secret, encrypted in .env.production)");
    expect(listed).toContain("change them with `sops edit .env.production`");
    const refused = await h.call("opscrew_values_set", {
      values: { STRIPE_SECRET_KEY: fakeSecret("stripe-live-key", "mcp-values-file") },
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Its value is in .env.production, encrypted");
    expect(textOf(refused)).not.toContain("npx opscrew values set");
    expect(h.elicited).toEqual([]);
  });

  it("opscrew_values_set updates declared runtime & build-time secret: false keys after dialog approval without wiping secrets", async () => {
    const h = await connect({ dialogs: true });
    const result = await h.call("opscrew_values_set", {
      values: {
        FEATURE_FLAG: "on",
        OPTIONAL_MODE: "canary",
        VITE_API_URL: "https://v2.example.com",
      },
      redeploy: true,
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(h.elicited).toHaveLength(1);
    const appEnv = h.github.secrets.get("OPSCREW_APP_ENV") ?? "";
    expect(appEnv).toContain(`SESSION_SECRET=${SESSION}`);
    expect(appEnv).toContain(`STRIPE_SECRET_KEY=${STRIPE_KEY}`);
    expect(appEnv).toContain("FEATURE_FLAG=on");
    expect(appEnv).toContain("OPTIONAL_MODE=canary");
    expect(h.github.secrets.get("OPSCREW_BUILD_ENV")).toBe("VITE_API_URL=https://v2.example.com\n");
    expect(h.github.dispatches).toEqual([{ workflowFile: "opscrew-deploy.yml", ref: "main" }]);
    expect(dataOf(result)).toMatchObject({
      environment: "prod",
      updated: ["FEATURE_FLAG", "OPTIONAL_MODE", "VITE_API_URL"],
      runUrl: "https://github.com/acme/shop/actions/runs/42",
    });

    // Follow-up list reflects the updated plain values, still never exposing secrets.
    const listed = await h.call("opscrew_values_list");
    expect(dataOf(listed).values).toContainEqual({
      name: "FEATURE_FLAG",
      secret: false,
      source: "user",
      set: true,
      value: "on",
    });
    expect(dataOf(listed).values).toContainEqual({
      name: "VITE_API_URL",
      secret: false,
      source: "user",
      set: true,
      value: "https://v2.example.com",
    });
    const combined = `${textOf(result)}\n${textOf(listed)}\n${await auditText(h.root, h.env)}`;
    expect(combined).not.toContain(SESSION);
    expect(combined).not.toContain(STRIPE_KEY);
  });

  it("opscrew_values_set updates non-GitHub git platform (GitLab) secrets cleanly through MCP", async () => {
    const setCalls: Array<{ name: string; value: string }> = [];
    let triggered = false;
    const gitlabClient = {
      whoAmI: async () => "acme",
      getRepo: async () => ({
        defaultBranch: "main",
        visibility: "private",
        fullPath: "acme/shop",
      }),
      findOpenChangeRequest: async () => undefined,
      createChangeRequest: async () => ({
        number: 7,
        url: "https://gitlab.com/acme/shop/-/merge_requests/7",
      }),
      updateChangeRequest: async () => ({
        number: 7,
        url: "https://gitlab.com/acme/shop/-/merge_requests/7",
      }),
      environmentCapability: async () => ({ supported: true, environments: [] }),
      ensureEnvironment: async () => {},
      deleteEnvironment: async () => {},
      restrictPipelineVariables: async () => {},
      isBranchProtected: async () => true,
      setSecret: async (_remote: unknown, name: string, value: string) => {
        setCalls.push({ name, value });
        return { masked: true };
      },
      deleteSecret: async () => {},
      triggerPipeline: async () => {
        triggered = true;
        return { id: 99, status: "running", url: "https://gitlab.com/acme/shop/-/pipelines/99" };
      },
    } as unknown as GitPlatformClient;

    const gitlabPlan = valuesPlan({
      planMutator: (base) =>
        DeployPlanSchema.parse({
          ...base,
          cicd: {
            provider: "gitlab-ci",
            registry: "gitlab-registry",
            branch: "main",
            workflowPath: ".gitlab-ci.yml",
          },
        }),
    });
    const h = await connect({
      plan: gitlabPlan,
      dialogs: true,
      gitPlatform: gitlabClient,
      remoteUrl: "https://gitlab.com/acme/shop.git",
      extraEnv: { GITLAB_TOKEN: fakeSecret("gitlab-token", "mcp-values-gl") },
    });
    const result = await h.call("opscrew_values_set", {
      values: { FEATURE_FLAG: "gitlab-on" },
      redeploy: true,
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    // 1: store CI secret only — neither plan.yaml nor a recovery copy changed (#717), so no MR is opened.
    expect(h.elicited).toHaveLength(1);
    expect(
      setCalls.some(
        (c) => c.name === "OPSCREW_APP_ENV" && c.value.includes("FEATURE_FLAG=gitlab-on"),
      ),
    ).toBe(true);
    expect(triggered).toBe(true);
    expect(textOf(result)).not.toContain("Merge request:");
    expect(dataOf(result)).toMatchObject({
      environment: "prod",
      updated: ["FEATURE_FLAG"],
      runUrl: "https://gitlab.com/acme/shop/-/pipelines/99",
    });
    expect(dataOf(result).prUrl).toBeUndefined();
  });

  it.each([
    [
      "azure-pipelines",
      "https://dev.azure.com/acme/Shop/_git/web",
      { registry: "acr", registryHost: "acmeshop.azurecr.io" },
      "production",
    ],
    [
      "bitbucket-pipelines",
      "https://bitbucket.org/acme/shop.git",
      { registry: "bitbucket-packages" },
      "opscrew-production",
    ],
  ])(
    "opscrew_values_set stores them on %s itself, not on GitHub",
    async (provider, remoteUrl, registry, environment) => {
      const stored: string[] = [];
      const h = await connect({
        plan: valuesPlan({
          planMutator: (base) =>
            DeployPlanSchema.parse({
              ...base,
              dns: { provider: "none", proxied: false },
              cicd: { provider, branch: "main", ...registry },
            }),
        }),
        dialogs: true,
        remoteUrl,
        gitPlatform: {
          getRepo: async () => ({ defaultBranch: "main", private: true }),
          environmentCapability: async () => ({ available: true, protectedAvailable: false }),
          secretExists: async () => false,
          ensureEnvironment: async () => {},
          setSecret: async (
            _remote: unknown,
            name: string,
            value: string,
            options?: { environment?: string },
          ) => {
            if (value.includes("FEATURE_FLAG=on")) stored.push(`${name}@${options?.environment}`);
          },
          findOpenChangeRequest: async () => undefined,
          createChangeRequest: async () => ({ number: 7, url: "https://git.example.com/7" }),
        } as unknown as GitPlatformClient,
      });
      const result = await h.call("opscrew_values_set", { values: { FEATURE_FLAG: "on" } });
      expect(result.isError, textOf(result)).toBeFalsy();
      expect(stored).toEqual([`OPSCREW_APP_ENV@${environment}`]);
      expect(h.github.secrets.size).toBe(0);
    },
  );

  it("refuses invalid names, secret: true, undeclared, secret-shaped, recorded secrets, multi-line build values, mixed maps, empty, declined, and headless calls without touching CI", async () => {
    // Headless client (no dialog capability) is refused with terminal command.
    const headless = await connect({ dialogs: false });
    const noDialog = await headless.call("opscrew_values_set", { values: { FEATURE_FLAG: "on" } });
    expect(noDialog.isError).toBe(true);
    expect(textOf(noDialog)).toContain("npx opscrew values set --from-file <file>");
    expect(headless.github.secrets.size).toBe(0);

    const h = await connect({ dialogs: true });

    // Refuses invalid env var name without echoing it.
    const badName = `BAD\`NAME=${LEAKED_KEY}`;
    const invalidKey = await h.call("opscrew_values_set", {
      values: { [badName]: "plain" },
    });
    expect(invalidKey.isError).toBe(true);
    expect(textOf(invalidKey)).toContain("not a valid environment variable name");
    expect(textOf(invalidKey)).not.toContain(badName);
    expect(textOf(invalidKey)).not.toContain(LEAKED_KEY);

    // Refuses secret: true key and never echoes the passed value.
    const secretRefused = await h.call("opscrew_values_set", {
      values: { STRIPE_SECRET_KEY: LEAKED_KEY },
    });
    expect(secretRefused.isError).toBe(true);
    expect(textOf(secretRefused)).toContain("marked secret");
    expect(textOf(secretRefused)).toContain("npx opscrew values set STRIPE_SECRET_KEY");
    expect(textOf(secretRefused)).not.toContain(LEAKED_KEY);

    // Refuses a game's Steam login (#636) without echoing it.
    const steamRefused = await h.call("opscrew_values_set", {
      values: { OPSCREW_GAME_STEAM_PASSWORD: LEAKED_KEY },
    });
    expect(steamRefused.isError).toBe(true);
    expect(textOf(steamRefused)).toContain(
      "npx opscrew values set OPSCREW_GAME_STEAM_PASSWORD` in your own terminal",
    );
    expect(textOf(steamRefused)).not.toContain(LEAKED_KEY);

    // Refuses undeclared key with plain value without polluting the shared session redactor.
    const undeclaredPlain = await h.call("opscrew_values_set", {
      values: { UNDECLARED_VAR: "off" },
    });
    expect(undeclaredPlain.isError).toBe(true);
    expect(textOf(undeclaredPlain)).toContain("not declared in app.env");
    const afterUndeclared = await h.call("opscrew_values_list");
    expect(textOf(afterUndeclared)).toContain("value: off");

    // Refuses undeclared key with secret-shaped value without echoing it.
    const undeclaredSecret = await h.call("opscrew_values_set", {
      values: { UNDECLARED_VAR: LEAKED_KEY },
    });
    expect(undeclaredSecret.isError).toBe(true);
    expect(textOf(undeclaredSecret)).not.toContain(LEAKED_KEY);

    // Refuses secret-shaped value passed to a secret: false key.
    const secretShaped = await h.call("opscrew_values_set", {
      values: { FEATURE_FLAG: LEAKED_KEY },
    });
    expect(secretShaped.isError).toBe(true);
    expect(textOf(secretShaped)).toContain("looks like a secret");
    expect(textOf(secretShaped)).not.toContain(LEAKED_KEY);

    // Refuses copy of a recorded secret (even without a standard token prefix) passed to a plain key.
    const recordedSecretCopy = await h.call("opscrew_values_set", {
      values: { FEATURE_FLAG: SESSION },
    });
    expect(recordedSecretCopy.isError).toBe(true);
    expect(textOf(recordedSecretCopy)).toContain("looks like a secret");
    expect(textOf(recordedSecretCopy)).not.toContain(SESSION);

    // Refuses multi-line build-time value BEFORE reaching GitHub/CI or dialog.
    const multilineBuild = await h.call("opscrew_values_set", {
      values: { VITE_API_URL: "https://a.example.com\nhttps://b.example.com" },
    });
    expect(multilineBuild.isError).toBe(true);
    expect(textOf(multilineBuild)).toContain("build-time variable");

    // Refuses mixed maps (valid + secret, valid + undeclared, valid + secret-shaped) before dialog/CI.
    const mixedSecret = await h.call("opscrew_values_set", {
      values: { FEATURE_FLAG: "on", STRIPE_SECRET_KEY: LEAKED_KEY },
      redeploy: true,
    });
    expect(mixedSecret.isError).toBe(true);
    expect(textOf(mixedSecret)).not.toContain(LEAKED_KEY);
    const mixedUndeclared = await h.call("opscrew_values_set", {
      values: { FEATURE_FLAG: "on", NOT_IN_PLAN: "val" },
      redeploy: true,
    });
    expect(mixedUndeclared.isError).toBe(true);

    // Refuses empty values map.
    const empty = await h.call("opscrew_values_set", { values: {} });
    expect(empty.isError).toBe(true);
    expect(textOf(empty)).toContain("at least one declared non-secret variable");

    expect(h.elicited).toHaveLength(0);
    expect(h.github.secrets.size).toBe(0);
    expect(h.github.dispatches).toHaveLength(0);

    // Declined dialog changes nothing: no dispatch, no record/plan write, value not echoed.
    const declined = await connect({ dialogs: true, approve: false });
    const recordBefore = await readFile(declined.recordPath, "utf8");
    const planBefore = await readFile(path.join(declined.root, "opscrew", "plan.yaml"), "utf8");
    const res = await declined.call("opscrew_values_set", {
      values: { FEATURE_FLAG: "declined-sentinel-value" },
      redeploy: true,
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).not.toContain("declined-sentinel-value");
    expect(declined.elicited).toHaveLength(1);
    expect(declined.github.secrets.size).toBe(0);
    expect(declined.github.dispatches).toHaveLength(0);
    expect(await readFile(declined.recordPath, "utf8")).toBe(recordBefore);
    expect(await readFile(path.join(declined.root, "opscrew", "plan.yaml"), "utf8")).toBe(
      planBefore,
    );
  });

  it("surfaces CLI-vs-plan version mismatch guidance when reading a newer plan.yaml via MCP (#175)", async () => {
    const dir = await tempDir("opscrew-mcp-newer-plan-");
    await mkdir(path.join(dir, "opscrew"), { recursive: true });
    await writeFile(
      path.join(dir, "opscrew", "plan.yaml"),
      [
        "schemaVersion: 1",
        "app:",
        "  name: shop",
        "  port: 3000",
        "  futureField: true",
        "deployment:",
        "  generatedBy: 0.2.99",
        "",
      ].join("\n"),
    );
    const server = createOpscrewMcpServer({
      version: "0.2.13",
      env: { OPSCREW_HOME: await tempDir("opscrew-mcp-ver-home-") },
      fetch: forbiddenFetch,
      runner: projectRunner(),
      cwd: dir,
    });
    const client = new Client({ name: "opscrew-test-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });
    const result = (await client.callTool({
      name: "opscrew_values_list",
      arguments: { projectDir: dir },
    })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("generated by OpsCrew 0.2.99");
    expect(textOf(result)).toContain("newer than this OpsCrew (0.2.13)");
    expect(textOf(result)).toContain("npm i -g opscrew@latest");
  });

  it("rejects APP_KEY, APP_KEYS and APP_PREVIOUS_KEYS as secrets while allowing DB_FOREIGN_KEYS as plain (#487)", async () => {
    const appKeyMarker = "synthetic-app-key-marker-00";
    const appKeysMarker = "synthetic-app-keys-marker-01";
    const previousKeysMarker = "synthetic-prev-keys-marker-02";
    const plan = valuesPlan({
      extraEnv: [
        { name: "APP_KEY", secret: true, source: "user" },
        { name: "APP_KEYS", secret: true, source: "user" },
        { name: "APP_PREVIOUS_KEYS", secret: true, source: "user" },
        { name: "DB_FOREIGN_KEYS", secret: false, source: "user" },
      ],
    });
    const h = await connect({
      plan,
      dialogs: true,
      record: {
        app: {
          SESSION_SECRET: SESSION,
          STRIPE_SECRET_KEY: STRIPE_KEY,
          APP_KEY: appKeyMarker,
          APP_KEYS: appKeysMarker,
          APP_PREVIOUS_KEYS: previousKeysMarker,
          DB_FOREIGN_KEYS: "true",
        },
        build: { VITE_API_URL: "https://api.example.com" },
      },
    });
    const recordBefore = await readFile(h.recordPath, "utf8");

    const listed = await h.call("opscrew_values_list");
    expect(listed.isError, textOf(listed)).toBeFalsy();
    expect(textOf(listed)).toContain("APP_KEY (secret, from user, set)");
    expect(textOf(listed)).toContain("APP_KEYS (secret, from user, set)");
    expect(textOf(listed)).toContain("APP_PREVIOUS_KEYS (secret, from user, set)");
    expect(textOf(listed)).toContain("DB_FOREIGN_KEYS (plain, from user, set, value: true)");
    expect(textOf(listed)).not.toContain(appKeyMarker);
    expect(textOf(listed)).not.toContain(appKeysMarker);
    expect(textOf(listed)).not.toContain(previousKeysMarker);

    const appKeyRefused = await h.call("opscrew_values_set", {
      values: { APP_KEY: "synthetic-next-app-key-marker-05" },
    });
    expect(appKeyRefused.isError).toBe(true);
    expect(textOf(appKeyRefused)).toContain("marked secret");
    expect(textOf(appKeyRefused)).not.toContain("synthetic-next-app-key-marker-05");

    const appKeysRefused = await h.call("opscrew_values_set", {
      values: { APP_KEYS: "synthetic-next-app-keys-marker-03" },
    });
    expect(appKeysRefused.isError).toBe(true);
    expect(textOf(appKeysRefused)).toContain("marked secret");
    expect(textOf(appKeysRefused)).not.toContain("synthetic-next-app-keys-marker-03");

    const prevKeysRefused = await h.call("opscrew_values_set", {
      values: { APP_PREVIOUS_KEYS: "synthetic-next-prev-keys-marker-04" },
    });
    expect(prevKeysRefused.isError).toBe(true);
    expect(textOf(prevKeysRefused)).toContain("marked secret");
    expect(textOf(prevKeysRefused)).not.toContain("synthetic-next-prev-keys-marker-04");

    expect(h.elicited).toHaveLength(0);
    expect(h.github.secrets.size).toBe(0);
    expect(await readFile(h.recordPath, "utf8")).toBe(recordBefore);
  });

  it("checks git with an `opscrew_values_set` hint and opens a copy-only PR when a recovery copy is configured (#717)", async () => {
    const h = await connect({ dialogs: true, sops: true });
    await writeOwnKey(h.root);
    await h.git(h.root, "add", "opscrew/.sops.yaml");
    await h.git(h.root, "commit", "-q", "-m", "add sops config");
    await h.git(h.root, "push", "-q", "origin", "main");
    const ahead = await h.git(h.root, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "upstream");
    await h.git(h.root, "push", "-q", "origin", `${ahead}:refs/heads/main`);

    const blocked = await h.call("opscrew_values_set", { values: { FEATURE_FLAG: "on" } });
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked)).toContain("This clone's main is behind GitHub");
    expect(textOf(blocked)).toContain("Run `git pull`, then run `opscrew_values_set` again.");
    expect(h.github.secrets.size).toBe(0);

    await h.git(h.root, "pull", "-q", "--ff-only", h.bare, "main");
    const ok = await h.call("opscrew_values_set", { values: { FEATURE_FLAG: "on" } });
    expect(ok.isError, textOf(ok)).toBeFalsy();
    expect(h.github.secrets.get("OPSCREW_APP_ENV")).toContain("FEATURE_FLAG=on");
    expect(h.github.pulls).toHaveLength(1);
    expect(textOf(ok)).toContain("Pull request:");
    const committed = (await h.git(h.root, "show", "--name-only", "--format=", "HEAD")).split("\n");
    expect(committed).toContain("opscrew/secrets.sops.json");
    expect(committed).not.toContain("opscrew/plan.yaml");
  });

  it("stores no value while the recovery copy would go to a key this computer doesn't know", async () => {
    const h = await connect({ dialogs: true, sops: true });
    await writeOwnKey(h.root);
    await rm(path.join(h.root, ".opscrew", "recovery.json"));
    await h.git(h.root, "add", "opscrew/.sops.yaml");
    await h.git(h.root, "commit", "-q", "-m", "add sops config");
    await h.git(h.root, "push", "-q", "origin", "main");
    const stopped = await h.call("opscrew_values_set", { values: { FEATURE_FLAG: "on" } });
    expect(stopped.isError).toBe(true);
    expect(textOf(stopped)).toContain("nothing on this computer says it is yours");
    expect(h.github.secrets.size).toBe(0);
    expect(h.github.pulls).toEqual([]);
  });

  it("says the value is stored when the pull request fails after it, and how to finish it (#781)", async () => {
    const h = await connect({ dialogs: true, sops: true });
    await writeOwnKey(h.root);
    await h.git(h.root, "add", "opscrew/.sops.yaml");
    await h.git(h.root, "commit", "-q", "-m", "add sops config");
    await h.git(h.root, "push", "-q", "origin", "main");
    h.github.createPullRequest = async () => {
      throw new OpsCrewError("PROVIDER_ERROR", "GitHub didn't open the pull request.", {
        hint: "Wait a minute.",
      });
    };
    const failed = await h.call("opscrew_values_set", { values: { FEATURE_FLAG: "on" } });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain("The change to FEATURE_FLAG in prod is stored already");
    expect(textOf(failed)).toContain("GitHub didn't open the pull request.");
    expect(textOf(failed)).toContain("Wait a minute. Once that is fixed, finish it from");
    expect(textOf(failed)).toContain("open a pull request from it into main if none is open");
    expect(h.github.secrets.get("OPSCREW_APP_ENV")).toContain("FEATURE_FLAG=on");
    // What it says to finish is there: the branch this clone is on has the copy, and is pushed.
    const branch = await h.git(h.root, "branch", "--show-current");
    expect(textOf(failed)).toContain(`finish it from ${branch},`);
    expect(await h.git(h.bare, "show", "--name-only", "--format=", branch)).toContain(
      "opscrew/secrets.sops.json",
    );
  });

  it("proposes the recovery copy when the values are there already but no copy has them", async () => {
    const h = await connect({ dialogs: true, sops: true });
    const first = await h.call("opscrew_values_set", { values: { FEATURE_FLAG: "on" } });
    expect(first.isError, textOf(first)).toBeFalsy();
    expect(h.github.pulls).toHaveLength(0);
    h.github.secrets.set("OPSCREW_APP_ENV", "not sent again");

    await writeOwnKey(h.root);
    await h.git(h.root, "add", "opscrew/.sops.yaml");
    await h.git(h.root, "commit", "-q", "-m", "add sops config");
    await h.git(h.root, "push", "-q", "origin", "main");
    const again = await h.call("opscrew_values_set", { values: { FEATURE_FLAG: "on" } });
    expect(again.isError, textOf(again)).toBeFalsy();
    expect(h.github.secrets.get("OPSCREW_APP_ENV")).toBe("not sent again");
    expect(h.github.pulls).toHaveLength(1);
    expect(textOf(again)).toContain("Pull request:");
  });

  describe("Feature 121: open PR wait mode, redeployNow, requireDialogs fallback, and server instructions (T12105)", () => {
    it("lists redeploy and redeployNow as user-choice-only inputs in server instructions and reflects --redeploy-now in requireDialogs fallback", async () => {
      const h = await connect({ dialogs: false });
      const mcp = createOpscrewMcpServer({
        version: "0.2.15",
        env: h.env,
        fetch: forbiddenFetch,
        runner: projectRunner(),
        clock: { now: () => new Date("2026-12-05T12:00:00.000Z") },
        cwd: h.root,
      });
      const client = new Client({ name: "inst-client", version: "0.0.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(ct), mcp.connect(st)]);
      const instructions = client.getInstructions() ?? "";
      await client.close();
      await mcp.close();
      expect(instructions).toContain("redeploy, redeployNow");

      const noDialogNow = await h.call("opscrew_values_set", {
        values: { FEATURE_FLAG: "on" },
        redeployNow: true,
      });
      expect(noDialogNow.isError).toBe(true);
      expect(textOf(noDialogNow)).toContain("--redeploy-now");

      const noDialogRed = await h.call("opscrew_values_set", {
        values: { FEATURE_FLAG: "on" },
        redeploy: true,
      });
      expect(noDialogRed.isError).toBe(true);
      expect(textOf(noDialogRed)).toContain("--redeploy");
      expect(textOf(noDialogRed)).not.toContain("--redeploy-now");
    });

    it("waits when an open OpsCrew PR has non-recovery changes, returns waitingForPr + deployAfterMergeCommand, and deploys on redeployNow: true", async () => {
      const h = await connect({ dialogs: true });
      // Commit an older workflow skipping plan.yaml on main.
      const wfDir = path.join(h.root, ".github", "workflows");
      await mkdir(wfDir, { recursive: true });
      await writeFile(
        path.join(wfDir, "opscrew-deploy.yml"),
        [
          "name: OpsCrew deploy",
          "on:",
          "  push:",
          '    branches: ["main"]',
          "    paths:",
          '      - "**"',
          '      - "!opscrew/**"',
          '      - ".github/workflows/opscrew-deploy.yml"',
          "jobs: {}",
          "",
        ].join("\n"),
      );
      await h.git(h.root, "add", ".github/workflows/opscrew-deploy.yml", "opscrew/plan.yaml");
      await h.git(h.root, "commit", "-q", "-m", "old workflow");
      await h.git(h.root, "push", "-q", "origin", "main");

      // Open OpsCrew PR changing only opscrew/plan.yaml.
      await h.git(h.root, "checkout", "-q", "-b", "opscrew/deploy-setup");
      await writeFile(
        path.join(h.root, "opscrew", "plan.yaml"),
        `${await readFile(path.join(h.root, "opscrew", "plan.yaml"), "utf8")}# change\n`,
      );
      await h.git(h.root, "add", "opscrew/plan.yaml");
      await h.git(h.root, "commit", "-q", "-m", "plan update");
      await h.git(h.root, "push", "-q", "origin", "opscrew/deploy-setup");
      await h.git(h.root, "checkout", "-q", "main");
      h.github.openPulls.set("opscrew/deploy-setup", {
        number: 14,
        url: "https://github.com/acme/shop/pull/14",
        head: "opscrew/deploy-setup",
        base: "main",
      });

      // 1. redeploy: true -> waits for PR, does not dispatch, evaluates waiting PR diff against old workflow.
      const waited = await h.call("opscrew_values_set", {
        values: { FEATURE_FLAG: "on" },
        redeploy: true,
      });
      expect(waited.isError, textOf(waited)).toBeFalsy();
      expect(h.github.dispatches).toEqual([]);
      expect(dataOf(waited)).toMatchObject({
        waitingForPr: true,
        prUrl: "https://github.com/acme/shop/pull/14",
        deployAfterMergeCommand: "gh workflow run opscrew-deploy.yml --ref main",
      });
      expect(textOf(waited)).toContain(
        "at the merge or the next deploy of main, whichever comes first",
      );
      expect(textOf(waited)).toContain("gh workflow run opscrew-deploy.yml --ref main");

      // 2. redeployNow: true -> approval says deploying without PR, dispatches immediately!
      h.elicited.length = 0;
      const forced = await h.call("opscrew_values_set", {
        values: { FEATURE_FLAG: "off" },
        redeployNow: true,
      });
      expect(forced.isError, textOf(forced)).toBeFalsy();
      expect(h.github.dispatches).toHaveLength(1);
      expect(JSON.stringify(h.elicited)).toContain(
        "deploying current main without the pull request",
      );
      expect(dataOf(forced)).toMatchObject({
        waitingForPr: false,
        runUrl: "https://github.com/acme/shop/actions/runs/42",
      });
    });

    it("deploys right away with redeploy: true when only a recovery-copy PR (including .gitattributes) is open", async () => {
      const h = await connect({ dialogs: true });
      await h.git(h.root, "checkout", "-q", "-b", "opscrew/deploy-setup");
      await writeFile(path.join(h.root, "opscrew", "secrets.sops.json"), '{"sops":{}}\n');
      await writeFile(path.join(h.root, "opscrew", ".sops.yaml"), "creation_rules: []\n");
      await writeFile(path.join(h.root, ".gitattributes"), "opscrew/secrets.sops.json -text\n");
      await h.git(
        h.root,
        "add",
        "-f",
        "--",
        "opscrew/secrets.sops.json",
        "opscrew/.sops.yaml",
        ".gitattributes",
      );
      await h.git(h.root, "commit", "-q", "-m", "recovery only");
      await h.git(h.root, "push", "-q", "origin", "opscrew/deploy-setup");
      await h.git(h.root, "checkout", "-q", "main");
      h.github.openPulls.set("opscrew/deploy-setup", {
        number: 15,
        url: "https://github.com/acme/shop/pull/15",
        head: "opscrew/deploy-setup",
        base: "main",
      });

      const res = await h.call("opscrew_values_set", {
        values: { FEATURE_FLAG: "on" },
        redeploy: true,
      });
      expect(res.isError, textOf(res)).toBeFalsy();
      expect(h.github.dispatches).toHaveLength(1);
      expect(dataOf(res)).toMatchObject({
        waitingForPr: false,
        runUrl: "https://github.com/acme/shop/actions/runs/42",
      });
    });
  });

  it("opscrew_values_set stores the value on the server where the user releases the app (123)", async () => {
    const env = (flag: string) =>
      `FEATURE_FLAG=${flag}\nSESSION_SECRET=${SESSION}\nSTRIPE_SECRET_KEY=${STRIPE_KEY}\n`;
    const store = new FakeSecretStore({ OPSCREW_APP_ENV: env("off") });
    const h = await connect({
      dialogs: true,
      store,
      plan: valuesPlan({ planMutator: (base) => releasedPlan(base) }),
    });
    const result = await h.call("opscrew_values_set", { values: { FEATURE_FLAG: "on" } });
    expect(textOf(result)).toContain("Updated FEATURE_FLAG");
    expect(textOf(result)).toContain("npx opscrew release --again");
    expect(textOf(result)).not.toMatch(/push|pull request/i);
    expect(dataOf(result)).toMatchObject({ updated: ["FEATURE_FLAG"], waitingForPr: false });
    expect(store.secrets?.OPSCREW_APP_ENV).toContain("FEATURE_FLAG=on");
    expect([...h.github.secrets.keys()]).toEqual([]);
    expect(h.github.pulls).toEqual([]);
    expect(h.elicited).toHaveLength(1);
  });
});
