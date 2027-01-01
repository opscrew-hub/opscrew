// Feature 048 (T4803): `opscrew values set|unset|list`.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setRecoveryFolder } from "@opscrew/agents";
import {
  FAKE_SOPS,
  FakeGitHub,
  FakeSops,
  testPlan,
  withServerSecrets,
} from "@opscrew/agents/testing";
import type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalRequest,
  GitPlatformClient,
} from "@opscrew/contracts";
import { generateAgeIdentity, OpsCrewError, resolveProjectPaths } from "@opscrew/core";
import {
  dotenvxValue,
  fakeSecret,
  gitCryptBlob,
  sopsDotenv,
  sopsValue,
} from "@opscrew/core/testing";
import {
  DeployPlanSchema,
  readArtifact,
  setCurrentOpscrewVersion,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { type DeployProject, DeployRunner, deployProject } from "../ui/__fixtures__/deploy";
import {
  auditText,
  CANCEL,
  GIT,
  git,
  projectContext,
  run,
  ScriptedPrompts,
} from "../ui/__fixtures__/harness";

let project: DeployProject | undefined;
/** Further projects of a test that needs several. */
const more: DeployProject[] = [];
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
  for (const other of more.splice(0)) await other.cleanup();
});

/** Approves everything, and keeps what it was asked. */
class ApproveAll implements ApprovalHandler {
  readonly requests: ApprovalRequest[] = [];
  async request(request: ApprovalRequest): Promise<ApprovalDecision> {
    this.requests.push(request);
    return { approved: true, approver: "test", decidedAt: "2026-11-25T12:00:00.000Z" };
  }
}

const KEY = fakeSecret("stripe-live-key", "cli-values-key");
const NEW_KEY = fakeSecret("stripe-live-key", "cli-values-new");
const SESSION = fakeSecret("generic-password", "cli-values-session");
const PEM = fakeSecret("private-key-pem", "cli-values-pem");

/** A deployed Hetzner app with STRIPE_SECRET_KEY, and the record provision leaves for it. */
async function setup() {
  project = await deployProject(testPlan({ deployed: true }));
  project.env.OPSCREW_SOPS_BIN = FAKE_SOPS;
  const home = resolveProjectPaths(project.root, { env: project.env }).projectHomeDir;
  await mkdir(home, { recursive: true });
  await writeFile(
    path.join(home, "app_values.json"),
    `${JSON.stringify({ app: { SESSION_SECRET: SESSION, STRIPE_SECRET_KEY: KEY }, build: {} })}\n`,
  );
  return project;
}

/** An age key in `opscrew/.sops.yaml` that this computer's record knows as the user's own. */
async function commitOwnKey(p: DeployProject): Promise<void> {
  const recipient = generateAgeIdentity(undefined, { postQuantum: false }).recipient;
  await writeFile(
    path.join(p.root, "opscrew", ".sops.yaml"),
    `creation_rules:\n  - path_regex: 'secrets\\.sops\\.json$'\n    age: ${recipient}\n`,
  );
  const { stateDir } = resolveProjectPaths(p.root, { env: p.env });
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    path.join(stateDir, "recovery.json"),
    `${JSON.stringify({ confirmedRecipients: [recipient] })}\n`,
  );
}

/** A script's run with `stdin` piped in (a terminal's prompt with `prompts`). */
function context(
  p: DeployProject,
  options: { stdin?: string; prompts?: ScriptedPrompts; gitPlatform?: GitPlatformClient } = {},
) {
  const github = new FakeGitHub();
  const approvals = new ApproveAll();
  const ctx = projectContext(p, {
    services: {
      runner: new FakeSops().runner(new DeployRunner()),
      approvalHandler: approvals,
      provision: {
        github,
        ...(options.gitPlatform !== undefined ? { gitPlatform: options.gitPlatform } : {}),
      },
      valueInput:
        options.prompts === undefined
          ? { isTTY: false, read: async () => options.stdin ?? "" }
          : { isTTY: true, read: async () => "" },
      ...(options.prompts === undefined ? {} : { prompts: options.prompts }),
    },
  });
  return { ctx, github, approvals };
}

/** Everything the run showed or recorded: output, errors, the audit log and the approvals. */
async function everything(p: DeployProject, c: ReturnType<typeof context>): Promise<string> {
  return [
    c.ctx.output,
    c.ctx.errors,
    await auditText(p),
    JSON.stringify(c.approvals.requests),
    await readFile(path.join(p.root, "opscrew", "plan.yaml"), "utf8"),
  ].join("\n");
}

describe.skipIf(!GIT)("opscrew values", () => {
  it("sets a value piped in, dropping the line end, and shows it nowhere", async () => {
    const p = await setup();
    const c = context(p, { stdin: `${NEW_KEY}\n` });
    expect(await run(c.ctx, "values", "set", "STRIPE_SECRET_KEY"), c.ctx.errors).toBe(0);
    expect(c.github.secrets.get("OPSCREW_APP_ENV")).toBe(
      `SESSION_SECRET=${SESSION}\nSTRIPE_SECRET_KEY=${NEW_KEY}\n`,
    );
    const all = await everything(p, c);
    for (const value of [NEW_KEY, KEY, SESSION]) expect(all).not.toContain(value);
    expect(c.ctx.output).toContain("The app gets the new values at its next deploy");
  });

  it("keeps a multi-line PEM exactly, and adds its new name to the plan", async () => {
    const p = await setup();
    const c = context(p, { stdin: PEM });
    expect(await run(c.ctx, "values", "set", "TLS_KEY"), c.ctx.errors).toBe(0);
    const appEnv = c.github.secrets.get("OPSCREW_APP_ENV") ?? "";
    expect(appEnv).toContain(`TLS_KEY="${PEM.replace(/\n/g, "\\n")}"`);
    const plan = await readArtifact("plan", path.join(p.root, "opscrew", "plan.yaml"));
    expect(plan.app.env.at(-1)).toEqual({ name: "TLS_KEY", secret: true, source: "user" });
    // The plan's change goes in the deploy pull request.
    expect(c.github.pulls).toHaveLength(1);
    expect(c.ctx.output).toContain("Pull request: ");
    expect(await everything(p, c)).not.toContain(PEM.split("\n")[1]);
  });

  it("asks a terminal for the value without showing it", async () => {
    const p = await setup();
    const prompts = new ScriptedPrompts([NEW_KEY]);
    const c = context(p, { prompts });
    expect(await run(c.ctx, "values", "set", "STRIPE_SECRET_KEY"), c.ctx.errors).toBe(0);
    expect(prompts.calls).toEqual([
      {
        kind: "password",
        message:
          "The value of STRIPE_SECRET_KEY for prod (it isn't shown; pipe a value with line ends in instead)",
      },
    ]);
    expect(c.github.secrets.get("OPSCREW_APP_ENV")).toContain(NEW_KEY);
    expect(c.ctx.output).not.toContain(NEW_KEY);
  });

  it("changes nothing when the terminal's prompt is cancelled", async () => {
    const p = await setup();
    const c = context(p, { prompts: new ScriptedPrompts([CANCEL]) });
    expect(await run(c.ctx, "values", "set", "STRIPE_SECRET_KEY")).toBe(1);
    expect(c.github.secrets.size).toBe(0);
  });

  it("refuses NAME=value on the command line without echoing it", async () => {
    const p = await setup();
    const c = context(p);
    expect(await run(c.ctx, "values", "set", `STRIPE_SECRET_KEY=${NEW_KEY}`)).toBe(2);
    expect(c.ctx.errors).toContain(
      "A value never goes on the command line, where your shell's history keeps it, so OpsCrew took none of STRIPE_SECRET_KEY's. Nothing was changed.",
    );
    expect(c.ctx.errors).not.toContain(NEW_KEY);
    expect(c.github.secrets.size).toBe(0);
  });

  it("sets every value of a dotenv file, a quoted multi-line one too", async () => {
    const p = await setup();
    const file = path.join(p.root, "staging-values.env");
    await writeFile(file, `STRIPE_SECRET_KEY=${NEW_KEY}\nTLS_KEY="${PEM.replace(/\n/g, "\\n")}"\n`);
    const c = context(p);
    expect(
      await run(c.ctx, "values", "set", "--from-file", "staging-values.env"),
      c.ctx.errors,
    ).toBe(0);
    const appEnv = c.github.secrets.get("OPSCREW_APP_ENV") ?? "";
    expect(appEnv).toContain(`STRIPE_SECRET_KEY=${NEW_KEY}`);
    expect(appEnv).toContain(`TLS_KEY="${PEM.replace(/\n/g, "\\n")}"`);
    const all = await everything(p, c);
    for (const value of [NEW_KEY, PEM.split("\n")[1] as string]) expect(all).not.toContain(value);
  });

  it("refuses an empty value, and names with --from-file", async () => {
    const p = await setup();
    const empty = context(p, { stdin: "\n" });
    expect(await run(empty.ctx, "values", "set", "STRIPE_SECRET_KEY")).toBe(2);
    expect(empty.ctx.errors).toContain("The value of STRIPE_SECRET_KEY is empty.");
    const both = context(p);
    expect(await run(both.ctx, "values", "set", "A", "--from-file", "x.env")).toBe(2);
    expect(both.ctx.errors).toContain("--from-file sets every value of its file");
    await writeFile(path.join(p.root, "blank.env"), `STRIPE_SECRET_KEY=${NEW_KEY}\nOTHER=\n`);
    const blank = context(p);
    expect(await run(blank.ctx, "values", "set", "--from-file", "blank.env")).toBe(2);
    expect(blank.ctx.errors).toContain("gives OTHER an empty value.");
    expect(blank.ctx.errors).not.toContain(NEW_KEY);
    expect(blank.github.secrets.size).toBe(0);
  });

  it("refuses a value that is still encrypted, by name and without showing it (116)", async () => {
    const p = await setup();
    for (const value of [sopsValue("stripe"), dotenvxValue("stripe")]) {
      const c = context(p, { stdin: `${value}\n` });
      expect(await run(c.ctx, "values", "set", "STRIPE_SECRET_KEY")).toBe(2);
      expect(c.ctx.errors).toContain("The app would get STRIPE_SECRET_KEY still encrypted");
      expect(await everything(p, c)).not.toContain(value);
      expect(c.github.secrets.size).toBe(0);
    }
    const value = dotenvxValue("tls");
    await writeFile(
      path.join(p.root, "mixed.env"),
      `STRIPE_SECRET_KEY=${NEW_KEY}\nTLS_KEY=${value}\n`,
    );
    const mixed = context(p);
    expect(await run(mixed.ctx, "values", "set", "--from-file", "mixed.env")).toBe(2);
    expect(mixed.ctx.errors).toContain("The app would get TLS_KEY still encrypted");
    for (const each of [value, NEW_KEY]) expect(await everything(p, mixed)).not.toContain(each);
    expect(mixed.github.secrets.size).toBe(0);
    await writeFile(path.join(p.root, "closed.env"), gitCryptBlob());
    const closed = context(p);
    expect(await run(closed.ctx, "values", "set", "--from-file", "closed.env")).toBe(2);
    expect(closed.ctx.errors).toContain("closed.env is encrypted with git-crypt");
    expect(closed.github.secrets.size).toBe(0);
  });

  it("sets an ordinary value that only looks like an encrypted one (116)", async () => {
    const p = await setup();
    const c = context(p, { stdin: "encrypted:yes\n" });
    expect(await run(c.ctx, "values", "set", "STRIPE_SECRET_KEY"), c.ctx.errors).toBe(0);
    expect(c.github.secrets.get("OPSCREW_APP_ENV")).toContain("STRIPE_SECRET_KEY=encrypted:yes");
  });

  it("refuses unset NAME=value without echoing it", async () => {
    const p = await setup();
    const c = context(p);
    expect(await run(c.ctx, "values", "unset", `STRIPE_SECRET_KEY=${NEW_KEY}`)).toBe(2);
    expect(c.ctx.errors).toContain("A value never goes on the command line");
    expect(c.ctx.errors).toContain(
      "Give the names alone: `opscrew values unset STRIPE_SECRET_KEY`.",
    );
    expect(await everything(p, c)).not.toContain(NEW_KEY);
    expect(c.github.secrets.size).toBe(0);
  });

  it("checks the name before a terminal asks for the value", async () => {
    const p = await setup();
    const prompts = new ScriptedPrompts([]);
    const c = context(p, { prompts });
    expect(await run(c.ctx, "values", "set", "SESSION_SECRET")).toBe(2);
    expect(c.ctx.errors).toContain("OpsCrew generates SESSION_SECRET");
    expect(prompts.calls).toEqual([]);
  });

  it("removes a value and its name, and lists names without values", async () => {
    const p = await setup();
    const c = context(p);
    expect(await run(c.ctx, "values", "unset", "STRIPE_SECRET_KEY"), c.ctx.errors).toBe(0);
    expect(c.github.secrets.get("OPSCREW_APP_ENV")).toBe(`SESSION_SECRET=${SESSION}\n`);
    const listed = context(p);
    expect(await run(listed.ctx, "values", "list"), listed.ctx.errors).toBe(0);
    expect(listed.ctx.output).toBe(
      [
        "Name            Secret  From       Set  Value",
        "DATABASE_URL    yes     derived    no   —",
        "SESSION_SECRET  yes     generated  yes  —",
        "",
      ].join("\n"),
    );
    expect(listed.ctx.output).not.toContain(SESSION);
  });

  it("shows set/unset status and plain values for secret: false entries, never secret values (#175)", async () => {
    const base = testPlan({ deployed: true });
    const plan = {
      ...base,
      app: {
        ...base.app,
        env: [
          ...base.app.env,
          { name: "APP_URL", secret: false, source: "derived" as const },
          { name: "FEATURE_FLAG", secret: false, source: "user" as const },
          { name: "LEAKY_PLAIN", secret: false, source: "user" as const },
          { name: "OPTIONAL_URL", secret: false, source: "user" as const },
        ],
      },
    };
    project = await deployProject(plan);
    project.env.OPSCREW_SOPS_BIN = FAKE_SOPS;
    const home = resolveProjectPaths(project.root, { env: project.env }).projectHomeDir;
    await mkdir(home, { recursive: true });
    await writeFile(
      path.join(home, "app_values.json"),
      `${JSON.stringify({
        app: {
          SESSION_SECRET: SESSION,
          STRIPE_SECRET_KEY: KEY,
          APP_URL: "http://198.51.100.42",
          FEATURE_FLAG: "on\x1b[31m",
          LEAKY_PLAIN: `prefix-${SESSION}`,
        },
        build: {},
      })}\n`,
    );
    const listed = context(project);
    expect(await run(listed.ctx, "values", "list"), listed.ctx.errors).toBe(0);
    expect(listed.ctx.output).toBe(
      [
        "Name               Secret  From       Set  Value",
        "APP_URL            no      derived    yes  —",
        "DATABASE_URL       yes     derived    no   —",
        "FEATURE_FLAG       no      user       yes  on\\x1b[31m",
        "LEAKY_PLAIN        no      user       yes  prefix-[REDACTED:app-env]",
        "OPTIONAL_URL       no      user       no   —",
        "SESSION_SECRET     yes     generated  yes  —",
        "STRIPE_SECRET_KEY  yes     user       yes  —",
        "",
      ].join("\n"),
    );
    expect(listed.ctx.output).not.toContain(SESSION);
    expect(listed.ctx.output).not.toContain(KEY);
    expect(listed.ctx.output).not.toContain("198.51.100.42");

    // Missing or damaged app_values.json degrades cleanly and preserves --env flags in hint.
    await writeFile(path.join(home, "app_values.json"), "{not-json", "utf8");
    const damaged = context(project);
    expect(await run(damaged.ctx, "values", "list", "--env", "prod"), damaged.ctx.errors).toBe(0);
    expect(damaged.ctx.output).toContain("opscrew provision --env prod");
    expect(damaged.ctx.output).toContain("opscrew secrets restore --env prod");
  });

  it("explains CLI-vs-plan version mismatch before schema errors when plan.yaml is newer (#175)", async () => {
    const p = await setup();
    await writeFile(
      path.join(p.root, "opscrew", "plan.yaml"),
      [
        "schemaVersion: 1",
        "app:",
        "  name: shop",
        "  port: 3000",
        "  futureFeature: true",
        "deployment:",
        "  generatedBy: 0.2.99",
        "",
      ].join("\n"),
    );
    const c = context(p);
    c.ctx.version = "0.2.13";
    try {
      expect(await run(c.ctx, "values", "list")).toBe(2);
      expect(c.ctx.errors).toContain("generated by OpsCrew 0.2.99");
      expect(c.ctx.errors).toContain("newer than this OpsCrew (0.2.13)");
      expect(c.ctx.errors).toContain("npm i -g opscrew@latest");
    } finally {
      setCurrentOpscrewVersion(undefined);
    }
  });

  it("starts the deploy with --redeploy", async () => {
    const p = await setup();
    const c = context(p, { stdin: NEW_KEY });
    expect(await run(c.ctx, "values", "set", "STRIPE_SECRET_KEY", "--redeploy"), c.ctx.errors).toBe(
      0,
    );
    expect(c.github.dispatches).toEqual([{ workflowFile: "opscrew-deploy.yml", ref: "main" }]);
    expect(c.ctx.output).toContain("https://github.com/acme/shop/actions/runs/42");
  });

  it("supports `opscrew vars` as an alias for `opscrew values` while still refusing inline values (#202)", async () => {
    const p = await setup();
    const listCtx = context(p);
    expect(await run(listCtx.ctx, "vars", "list"), listCtx.ctx.errors).toBe(0);
    expect(listCtx.ctx.output).toContain("STRIPE_SECRET_KEY");

    const setCtx = context(p, { stdin: NEW_KEY });
    expect(await run(setCtx.ctx, "vars", "set", "STRIPE_SECRET_KEY"), setCtx.ctx.errors).toBe(0);
    expect(setCtx.github.secrets.get("OPSCREW_APP_ENV")).toBe(
      `SESSION_SECRET=${SESSION}\nSTRIPE_SECRET_KEY=${NEW_KEY}\n`,
    );

    const inlineCtx = context(p);
    expect(await run(inlineCtx.ctx, "vars", "set", `STRIPE_SECRET_KEY=${NEW_KEY}`)).toBe(2);
    expect(inlineCtx.ctx.errors).toContain("A value never goes on the command line");
    expect(inlineCtx.ctx.errors).not.toContain(NEW_KEY);
  });

  it("refuses --plain and masks values for APP_KEYS and APP_PREVIOUS_KEYS while keeping DB_FOREIGN_KEYS plain (#487)", async () => {
    const appKeysMarker = "synthetic-app-keys-marker-01";
    const previousKeysMarker = "synthetic-prev-keys-marker-02";
    const base = testPlan({ deployed: true });
    const plan = {
      ...base,
      app: {
        ...base.app,
        env: [
          ...base.app.env,
          { name: "APP_KEYS", secret: true, source: "user" as const },
          { name: "APP_PREVIOUS_KEYS", secret: true, source: "user" as const },
          { name: "DB_FOREIGN_KEYS", secret: false, source: "user" as const },
        ],
      },
    };
    project = await deployProject(plan);
    project.env.OPSCREW_SOPS_BIN = FAKE_SOPS;
    const home = resolveProjectPaths(project.root, { env: project.env }).projectHomeDir;
    await mkdir(home, { recursive: true });
    await writeFile(
      path.join(home, "app_values.json"),
      `${JSON.stringify({
        app: {
          SESSION_SECRET: SESSION,
          STRIPE_SECRET_KEY: KEY,
          DB_FOREIGN_KEYS: "true",
        },
        build: {},
      })}\n`,
    );

    const plainAppKeys = context(project, { stdin: `${appKeysMarker}\n` });
    expect(await run(plainAppKeys.ctx, "values", "set", "--plain", "APP_KEYS")).toBe(2);
    expect(plainAppKeys.ctx.errors).toContain("is in the plan already, as a secret value");

    const plainPrevKeys = context(project, { stdin: `${previousKeysMarker}\n` });
    expect(await run(plainPrevKeys.ctx, "values", "set", "--plain", "APP_PREVIOUS_KEYS")).toBe(2);
    expect(plainPrevKeys.ctx.errors).toContain("is in the plan already, as a secret value");

    const prompts = new ScriptedPrompts([appKeysMarker]);
    const setAppKeys = context(project, { prompts });
    expect(await run(setAppKeys.ctx, "values", "set", "APP_KEYS"), setAppKeys.ctx.errors).toBe(0);
    expect(prompts.calls[0]?.kind).toBe("password");
    expect(await everything(project, setAppKeys)).not.toContain(appKeysMarker);

    const prevPrompts = new ScriptedPrompts([previousKeysMarker]);
    const setPrevKeys = context(project, { prompts: prevPrompts });
    expect(
      await run(setPrevKeys.ctx, "values", "set", "APP_PREVIOUS_KEYS"),
      setPrevKeys.ctx.errors,
    ).toBe(0);
    expect(prevPrompts.calls[0]?.kind).toBe("password");
    expect(await everything(project, setPrevKeys)).not.toContain(previousKeysMarker);

    const listed = context(project);
    expect(await run(listed.ctx, "values", "list"), listed.ctx.errors).toBe(0);
    expect(listed.ctx.output).toMatch(/APP_KEYS\s+yes\s+user\s+yes\s+—/);
    expect(listed.ctx.output).toMatch(/APP_PREVIOUS_KEYS\s+yes\s+user\s+yes\s+—/);
    expect(listed.ctx.output).toMatch(/DB_FOREIGN_KEYS\s+no\s+user\s+yes\s+true/);
    expect(listed.ctx.output).not.toContain(appKeysMarker);
    expect(listed.ctx.output).not.toContain(previousKeysMarker);
  });

  it("takes the token of the dashboard's agent where the deploy secrets are on the server (122)", async () => {
    const token = fakeSecret("github-token", "cli-agent");
    project = await deployProject(withServerSecrets(testPlan({ deployed: true })));
    // Never as an argument.
    const argument = context(project);
    expect(await run(argument.ctx, "values", "set", `OPSCREW_AGENT_TOKEN=${token}`)).toBe(2);
    expect(argument.ctx.errors).not.toContain(token);
    const prompts = new ScriptedPrompts([token]);
    const c = context(project, { prompts });
    expect(await run(c.ctx, "values", "set", "OPSCREW_AGENT_TOKEN"), c.ctx.errors).toBe(0);
    expect(prompts.calls[0]?.kind).toBe("password");
    expect(c.ctx.output).toContain("run `opscrew values set OPSCREW_AGENT_URL`");
    const url = context(project, { stdin: "wss://app.example.com/agent\n" });
    expect(await run(url.ctx, "values", "set", "OPSCREW_AGENT_URL"), url.ctx.errors).toBe(0);
    expect(c.github.secrets.size + url.github.secrets.size).toBe(0);
    expect(await everything(project, c)).not.toContain(token);
    const listed = context(project);
    expect(await run(listed.ctx, "values", "list"), listed.ctx.errors).toBe(0);
    expect(listed.ctx.output).toMatch(/^OPSCREW_AGENT_TOKEN +yes +user +yes +—$/m);
    expect(listed.ctx.output).not.toContain(token);
  });

  it("keeps a native game's Steam login on this computer, not on GitHub (#636)", async () => {
    const password = fakeSecret("generic-password", "cli-steam");
    const base = testPlan({ deployed: true });
    project = await deployProject({
      ...base,
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "arma3server" } },
    });
    const name = context(project, { stdin: "opscrew_games\n" });
    expect(await run(name.ctx, "values", "set", "OPSCREW_GAME_STEAM_USER"), name.ctx.errors).toBe(
      0,
    );
    const secret = context(project, { stdin: `${password}\n` });
    expect(
      await run(secret.ctx, "values", "set", "OPSCREW_GAME_STEAM_PASSWORD"),
      secret.ctx.errors,
    ).toBe(0);
    expect(secret.ctx.output).toContain("It isn't sent to GitHub.");
    expect(secret.ctx.output).toContain("opscrew provision");
    expect(secret.github.secrets.size).toBe(0);
    expect(secret.github.pulls).toHaveLength(0);
    expect(await everything(project, secret)).not.toContain(password);

    const listed = context(project);
    expect(await run(listed.ctx, "values", "list"), listed.ctx.errors).toBe(0);
    expect(listed.ctx.output).toMatch(/^OPSCREW_GAME_STEAM_PASSWORD +yes +user +yes +—$/m);
    expect(listed.ctx.output).toMatch(/^OPSCREW_GAME_STEAM_USER +yes +user +yes +—$/m);
    expect(listed.ctx.output).not.toContain(password);

    // A script has nobody to type Steam's code: it gets the command for a terminal.
    const guard = context(project);
    expect(await run(guard.ctx, "game", "steam-guard")).not.toBe(0);
    expect(guard.ctx.errors).toContain("Run `opscrew game steam-guard` in a terminal.");

    // Not with the app's own values, which go to GitHub: refused before a value is asked for.
    const prompts = new ScriptedPrompts([]);
    const flagged = context(project, { prompts });
    expect(await run(flagged.ctx, "values", "set", "OPSCREW_GAME_STEAM_USER", "--redeploy")).toBe(
      2,
    );
    expect(prompts.calls).toEqual([]);
  });

  it("refuses values set/unset for variables in environment.encryptedEnvFile and shows encrypted source in values list (116, T11610)", async () => {
    const base = testPlan({ deployed: true });
    project = await deployProject({
      ...base,
      environment: {
        deploySource: { from: "main" },
        ...base.environment,
        runner: "server",
        encryptedEnvFile: ".env.production",
      },
    });
    await writeFile(
      path.join(project.root, ".env.production"),
      sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("cli-enc") }),
    );
    const home = resolveProjectPaths(project.root, { env: project.env }).projectHomeDir;
    await mkdir(home, { recursive: true });
    await writeFile(
      path.join(home, "app_values.json"),
      `${JSON.stringify({ app: { SESSION_SECRET: SESSION }, build: {} })}\n`,
    );

    const listed = context(project);
    expect(await run(listed.ctx, "values", "list"), listed.ctx.errors).toBe(0);
    expect(listed.ctx.output).toContain("encrypted (.env.production)");
    expect(listed.ctx.output).toContain("sops edit .env.production");
    expect(listed.ctx.output).toContain("Git host's secrets");

    const prompts = new ScriptedPrompts([]);
    const refused = context(project, { prompts });
    expect(await run(refused.ctx, "values", "set", "STRIPE_SECRET_KEY")).toBe(2);
    expect(refused.ctx.errors).toContain("sops edit .env.production");
    expect(prompts.calls).toEqual([]);
  });

  describe("git base-branch UX (#717)", () => {
    /** Pushes `main` to `p.bare` and adds one upstream commit so local `main` is behind `origin/main`. */
    async function putMainBehindOrigin(p: DeployProject): Promise<void> {
      await git(p.env, p.root, "push", "-q", "origin", "main");
      const ahead = await git(
        p.env,
        p.root,
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        "HEAD",
        "-m",
        "upstream",
      );
      await git(p.env, p.root, "push", "-q", "origin", `${ahead}:refs/heads/main`);
    }

    it("updates an already-declared variable even when local main is behind origin/main, without opening a PR", async () => {
      const p = await setup();
      await putMainBehindOrigin(p);
      const c = context(p, { stdin: `${NEW_KEY}\n` });

      expect(await run(c.ctx, "values", "set", "STRIPE_SECRET_KEY"), c.ctx.errors).toBe(0);
      expect(c.github.secrets.get("OPSCREW_APP_ENV")).toBe(
        `SESSION_SECRET=${SESSION}\nSTRIPE_SECRET_KEY=${NEW_KEY}\n`,
      );
      expect(c.github.pulls).toEqual([]);
      expect(c.ctx.output).not.toContain("Pull request:");
    });

    it("stops before prompting for a brand-new variable when local main is behind origin/main, with an `opscrew values set` hint", async () => {
      const p = await setup();
      await putMainBehindOrigin(p);
      const prompts = new ScriptedPrompts([]);
      const c = context(p, { prompts });

      expect(await run(c.ctx, "values", "set", "NEW_API_KEY")).toBe(1);
      expect(prompts.calls).toEqual([]);
      expect(c.ctx.errors).toContain("This clone's main is behind GitHub");
      expect(c.ctx.errors).toContain("Run `git pull`, then run `opscrew values set` again.");
      expect(c.ctx.errors).not.toContain("opscrew provision");
      expect(c.github.secrets.size).toBe(0);
    });

    it("gives an `opscrew values unset` hint when unsetting a declared variable with local main behind origin/main", async () => {
      const p = await setup();
      await putMainBehindOrigin(p);
      const c = context(p);

      expect(await run(c.ctx, "values", "unset", "STRIPE_SECRET_KEY")).toBe(1);
      expect(c.ctx.errors).toContain("This clone's main is behind GitHub");
      expect(c.ctx.errors).toContain("Run `git pull`, then run `opscrew values unset` again.");
      expect(c.ctx.errors).not.toContain("opscrew provision");
      expect(c.github.secrets.size).toBe(0);
    });

    it("refreshes the encrypted recovery copy and checks git before prompting when a recovery copy is configured", async () => {
      const p = await setup();
      await commitOwnKey(p);
      await git(p.env, p.root, "add", "opscrew/.sops.yaml");
      await git(p.env, p.root, "commit", "-q", "-m", "add sops config");

      // When local main is behind origin/main, even an already-declared variable stops before prompting
      // because updating app_values.json refreshes opscrew/secrets.sops.json.
      await putMainBehindOrigin(p);
      const prompts = new ScriptedPrompts([]);
      const blocked = context(p, { prompts });
      expect(await run(blocked.ctx, "values", "set", "STRIPE_SECRET_KEY")).toBe(1);
      expect(prompts.calls).toEqual([]);
      expect(blocked.ctx.errors).toContain("This clone's main is behind GitHub");
      expect(blocked.ctx.errors).toContain("Run `git pull`, then run `opscrew values set` again.");
      expect(blocked.github.secrets.size).toBe(0);

      // Once local main is up to date, updating the declared variable proposes a recovery-copy-only PR.
      await git(p.env, p.root, "pull", "-q", "--ff-only", p.bare, "main");
      const ok = context(p, { stdin: `${NEW_KEY}\n` });
      expect(await run(ok.ctx, "values", "set", "STRIPE_SECRET_KEY"), ok.ctx.errors).toBe(0);
      expect(ok.github.secrets.get("OPSCREW_APP_ENV")).toBe(
        `SESSION_SECRET=${SESSION}\nSTRIPE_SECRET_KEY=${NEW_KEY}\n`,
      );
      expect(ok.github.pulls).toHaveLength(1);
      expect(ok.ctx.output).toContain("Pull request: ");
      const committed = (
        await git(p.env, p.root, "show", "--name-only", "--format=", "HEAD")
      ).split("\n");
      expect(committed).toContain("opscrew/secrets.sops.json");
      expect(committed).not.toContain("opscrew/plan.yaml");
    });

    it("checks whose keys the recovery copy goes to, and whose copy it is, before it asks for the value", async () => {
      const p = await setup();
      const [known, other] = [1, 2].map(
        () => generateAgeIdentity(undefined, { postQuantum: false }).recipient,
      );
      const rule = path.join(p.root, "opscrew", ".sops.yaml");
      await commitOwnKey(p);
      const own = await readFile(rule, "utf8");
      await writeFile(rule, own.replace(/age: .*/, `age: ${known},${other}`));
      const home = resolveProjectPaths(p.root, { env: p.env }).projectHomeDir;
      const before = await readFile(path.join(home, "app_values.json"), "utf8");
      const stops = async (command: "set" | "unset", ...says: string[]) => {
        const prompts = new ScriptedPrompts([]);
        const c = context(p, { prompts });
        expect(await run(c.ctx, "values", command, "STRIPE_SECRET_KEY")).not.toBe(0);
        expect(prompts.calls).toEqual([]);
        for (const text of says) expect(c.ctx.errors).toContain(text);
        expect(c.github.secrets.size).toBe(0);
        expect(c.approvals.requests).toEqual([]);
        expect(await readFile(path.join(home, "app_values.json"), "utf8")).toBe(before);
      };
      const key = ["`opscrew provision --recipient <key>` once", "then run this command again"];
      await stops("set", ...key);
      await stops("unset", ...key);
      // A plan alone neither asks nor stops.
      const planned = context(p, { stdin: `${NEW_KEY}\n` });
      expect(await run(planned.ctx, "values", "set", "STRIPE_SECRET_KEY", "--plan-only")).toBe(0);

      await writeFile(rule, own);
      await writeFile(path.join(p.root, "opscrew", "secrets.sops.json"), "{}\n");
      const elsewhere = ["has no record of writing or restoring it", "opscrew secrets restore"];
      await stops("set", ...elsewhere, "Nothing was stored or changed.");
    });

    it("refreshes a folder-only recovery copy (publicConfirmed: false) without requiring a fresh git base (B1)", async () => {
      const p = await setup();
      const recipient = generateAgeIdentity(undefined, { postQuantum: false }).recipient;
      const paths = resolveProjectPaths(p.root, { env: p.env });
      const folder = path.join(p.dir, "recovery-folder");
      await setRecoveryFolder({ paths }, folder);
      await mkdir(paths.stateDir, { recursive: true });
      await writeFile(
        path.join(paths.stateDir, "recovery.json"),
        `${JSON.stringify({ publicConfirmed: false, recipients: [recipient] })}\n`,
      );
      await putMainBehindOrigin(p);

      const c = context(p, { stdin: `${NEW_KEY}\n` });
      expect(await run(c.ctx, "values", "set", "STRIPE_SECRET_KEY"), c.ctx.errors).toBe(0);
      expect(c.github.secrets.get("OPSCREW_APP_ENV")).toContain(`STRIPE_SECRET_KEY=${NEW_KEY}`);
      expect(c.github.pulls).toEqual([]);
      const files = await readdir(folder);
      expect(files.some((file) => file.endsWith(".sops.json"))).toBe(true);
    });

    it("asks whose key a folder-only copy goes to before the value is stored", async () => {
      const p = await setup();
      const recipient = generateAgeIdentity(undefined, { postQuantum: false }).recipient;
      const paths = resolveProjectPaths(p.root, { env: p.env });
      await setRecoveryFolder({ paths }, path.join(p.dir, "recovery-folder"));
      await mkdir(paths.stateDir, { recursive: true });
      await writeFile(
        path.join(paths.stateDir, "recovery.json"),
        `${JSON.stringify({ publicConfirmed: false })}\n`,
      );
      await writeFile(
        path.join(p.root, "opscrew", ".sops.yaml"),
        `creation_rules:\n  - path_regex: 'secrets\\.sops\\.json$'\n    age: ${recipient}\n`,
      );
      const c = context(p, { stdin: `${NEW_KEY}\n` });
      expect(await run(c.ctx, "values", "set", "STRIPE_SECRET_KEY")).not.toBe(0);
      expect(c.ctx.errors).toContain("`opscrew provision --recipient <key>` once");
      expect(c.github.secrets.size).toBe(0);
    });

    it("handles an unchanged recovery copy cleanly even when unrelated files are staged (B2)", async () => {
      const p = await setup();
      await commitOwnKey(p);
      await git(p.env, p.root, "add", "opscrew/.sops.yaml");
      await git(p.env, p.root, "commit", "-q", "-m", "add sops config");
      await git(p.env, p.root, "push", "-q", "origin", "main");

      // First run creates and commits opscrew/secrets.sops.json; merge it back to main.
      const first = context(p, { stdin: `${NEW_KEY}\n` });
      expect(await run(first.ctx, "values", "set", "STRIPE_SECRET_KEY"), first.ctx.errors).toBe(0);
      expect(first.github.pulls).toHaveLength(1);
      await git(p.env, p.root, "checkout", "-q", "main");
      await git(p.env, p.root, "merge", "-q", "opscrew/deploy-setup");
      await git(p.env, p.root, "branch", "-q", "-D", "opscrew/deploy-setup");
      await git(p.env, p.root, "push", "-q", "origin", "main");

      // Stage an unrelated user file and re-set STRIPE_SECRET_KEY to the exact same value.
      const headBefore = await git(p.env, p.root, "rev-parse", "HEAD");
      await writeFile(path.join(p.root, "draft.txt"), "user draft\n");
      await git(p.env, p.root, "add", "draft.txt");

      const second = context(p, { stdin: `${NEW_KEY}\n` });
      expect(await run(second.ctx, "values", "set", "STRIPE_SECRET_KEY"), second.ctx.errors).toBe(
        0,
      );
      expect(second.github.pulls).toEqual([]);
      expect(await git(p.env, p.root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
      expect(await git(p.env, p.root, "rev-parse", "HEAD")).toBe(headBefore);
      expect(await git(p.env, p.root, "diff", "--cached", "--name-only")).toBe("draft.txt");
    });

    it("brings a recovery copy in a folder up to date when the value is there already", async () => {
      const p = await setup();
      const recipient = generateAgeIdentity(undefined, { postQuantum: false }).recipient;
      // Set while the app had no recovery copy, so no copy ever got the value.
      const first = context(p, { stdin: `${NEW_KEY}\n` });
      expect(await run(first.ctx, "values", "set", "STRIPE_SECRET_KEY"), first.ctx.errors).toBe(0);

      const paths = resolveProjectPaths(p.root, { env: p.env });
      const folder = path.join(p.dir, "recovery-folder");
      await setRecoveryFolder({ paths }, folder);
      await mkdir(paths.stateDir, { recursive: true });
      await writeFile(
        path.join(paths.stateDir, "recovery.json"),
        `${JSON.stringify({ publicConfirmed: false, recipients: [recipient] })}\n`,
      );
      const inFolder = context(p, { stdin: `${NEW_KEY}\n` });
      expect(await run(inFolder.ctx, "values", "set", "STRIPE_SECRET_KEY")).toBe(0);
      expect(inFolder.ctx.output).toContain("has these values already; nothing was changed");
      expect(inFolder.github.secrets.size).toBe(0);
      expect((await readdir(folder)).some((file) => file.endsWith(".sops.json"))).toBe(true);
    });

    it("proposes a recovery copy in the repository when the value is there already", async () => {
      const p = await setup();
      const first = context(p, { stdin: `${NEW_KEY}\n` });
      expect(await run(first.ctx, "values", "set", "STRIPE_SECRET_KEY"), first.ctx.errors).toBe(0);
      expect(first.github.pulls).toEqual([]);

      await commitOwnKey(p);
      await git(p.env, p.root, "add", "opscrew/.sops.yaml");
      await git(p.env, p.root, "commit", "-q", "-m", "add sops config");
      await git(p.env, p.root, "push", "-q", "origin", "main");
      const inRepo = context(p, { stdin: `${NEW_KEY}\n` });
      expect(await run(inRepo.ctx, "values", "set", "STRIPE_SECRET_KEY"), inRepo.ctx.errors).toBe(
        0,
      );
      expect(inRepo.ctx.output).toContain("has these values already; nothing was changed");
      expect(inRepo.ctx.output).not.toContain("The app gets the new values");
      expect(inRepo.github.secrets.size).toBe(0);
      expect(inRepo.github.pulls).toHaveLength(1);
      expect(inRepo.ctx.output).toContain("Pull request: ");
      const committed = (
        await git(p.env, p.root, "show", "--name-only", "--format=", "HEAD")
      ).split("\n");
      expect(committed).toContain("opscrew/secrets.sops.json");
      expect(committed).not.toContain("opscrew/plan.yaml");
    });

    it("looks at the open pull requests before it asks for the value, with nothing to publish too (FR-12100)", async () => {
      const p = await setup();
      await git(p.env, p.root, "push", "-q", "origin", "HEAD:refs/heads/opscrew/deploy-setup");
      const prompts = new ScriptedPrompts([]);
      const c = context(p, { prompts });
      c.github.findOpenPullRequest = () =>
        Promise.reject(new OpsCrewError("PROVIDER_ERROR", "GitHub refused the pull request list."));
      expect(await run(c.ctx, "values", "set", "STRIPE_SECRET_KEY")).toBe(2);
      expect(c.ctx.errors).toContain("GitHub refused the pull request list.");
      expect(prompts.calls).toEqual([]);
      expect(c.github.secrets.size).toBe(0);
    });

    it("refreshes the recovery copy on `values unset` of a declared variable (L3)", async () => {
      const p = await setup();
      await commitOwnKey(p);
      await git(p.env, p.root, "add", "opscrew/.sops.yaml");
      await git(p.env, p.root, "commit", "-q", "-m", "add sops config");
      await git(p.env, p.root, "push", "-q", "origin", "main");

      const c = context(p);
      expect(await run(c.ctx, "values", "unset", "STRIPE_SECRET_KEY"), c.ctx.errors).toBe(0);
      expect(c.github.pulls).toHaveLength(1);
      const committed = (
        await git(p.env, p.root, "show", "--name-only", "--format=", "HEAD")
      ).split("\n");
      expect(committed).toContain("opscrew/plan.yaml");
      expect(committed).toContain("opscrew/secrets.sops.json");
    });

    it("checks git before prompting and opens an MR on the chosen branch for GitLab when a recovery copy is configured (L1/L3)", async () => {
      const base = testPlan({ deployed: true });
      const gitlabPlan = DeployPlanSchema.parse({
        ...base,
        cicd: {
          provider: "gitlab-ci",
          registry: "gitlab-registry",
          branch: "main",
          workflowPath: ".gitlab-ci.yml",
        },
      });
      project = await deployProject(gitlabPlan, "https://gitlab.com/acme/shop.git");
      project.env.OPSCREW_SOPS_BIN = FAKE_SOPS;
      project.env.GITLAB_TOKEN = fakeSecret("gitlab-token", "cli-values-gl");
      const home = resolveProjectPaths(project.root, { env: project.env }).projectHomeDir;
      await mkdir(home, { recursive: true });
      await writeFile(
        path.join(home, "app_values.json"),
        `${JSON.stringify({ app: { SESSION_SECRET: SESSION, STRIPE_SECRET_KEY: KEY }, build: {} })}\n`,
      );
      await writeFile(
        path.join(home, "deploy_secrets.json"),
        JSON.stringify({ repo: "acme/shop", names: ["OPSCREW_APP_ENV"] }),
      );
      await commitOwnKey(project);
      await git(project.env, project.root, "add", "opscrew/.sops.yaml");
      await git(project.env, project.root, "commit", "-q", "-m", "add sops config");

      const createdMrs: Array<{ head: string; base: string }> = [];
      const setCalls: Array<{ name: string; value: string }> = [];
      const gitlabClient = {
        getRepo: async () => ({ defaultBranch: "main", private: true }),
        environmentCapability: async () => ({ available: true, protectedAvailable: true }),
        secretExists: async () => true,
        ensureEnvironment: async () => {},
        setSecret: async (_remote: unknown, name: string, value: string) => {
          setCalls.push({ name, value });
        },
        findOpenChangeRequest: async () => undefined,
        createChangeRequest: async (_remote: unknown, req: { head: string; base: string }) => {
          createdMrs.push({ head: req.head, base: req.base });
          return { number: 7, url: "https://gitlab.com/acme/shop/-/merge_requests/7" };
        },
      } as unknown as GitPlatformClient;

      // Behind origin/main: stops BEFORE prompting with `opscrew values set` hint.
      await putMainBehindOrigin(project);
      const prompts = new ScriptedPrompts([]);
      const blocked = context(project, { prompts, gitPlatform: gitlabClient });
      expect(await run(blocked.ctx, "values", "set", "STRIPE_SECRET_KEY")).toBe(1);
      expect(prompts.calls).toEqual([]);
      expect(blocked.ctx.errors).toContain("This clone's main is behind GitLab");
      expect(blocked.ctx.errors).toContain("Run `git pull`, then run `opscrew values set` again.");
      expect(setCalls).toEqual([]);

      // Up to date with a stale local deploy-setup branch: chooses -2 and opens MR on -2.
      await git(project.env, project.root, "pull", "-q", "--ff-only", project.bare, "main");
      await git(project.env, project.root, "branch", "opscrew/deploy-setup");
      const ok = context(project, { stdin: `${NEW_KEY}\n`, gitPlatform: gitlabClient });
      expect(await run(ok.ctx, "values", "set", "STRIPE_SECRET_KEY"), ok.ctx.errors).toBe(0);
      expect(setCalls.some((c) => c.name === "OPSCREW_APP_ENV" && c.value.includes(NEW_KEY))).toBe(
        true,
      );
      expect(createdMrs).toEqual([{ head: "opscrew/deploy-setup-2", base: "main" }]);
    });
  });

  describe("Feature 121: values set/unset --redeploy with open PRs and --redeploy-now (SC-12101)", () => {
    const OLD_WORKFLOW = [
      "name: OpsCrew deploy",
      "on:",
      "  push:",
      '    branches: ["main"]',
      "    paths:",
      '      - "**"',
      '      - "!opscrew/**"',
      '      - ".github/workflows/opscrew-deploy.yml"',
      '      - "opscrew/secrets.sops.json"',
      "jobs:",
      "  deploy:",
      "    runs-on: ubuntu-latest",
      "    steps: []",
      "",
    ].join("\n");

    const NEW_WORKFLOW = OLD_WORKFLOW.replace(
      '      - ".github/workflows/opscrew-deploy.yml"\n',
      '      - "opscrew/plan.yaml"\n      - ".github/workflows/opscrew-deploy.yml"\n',
    );

    async function commitPlanOnMain(p: DeployProject) {
      await git(p.env, p.root, "add", "opscrew/plan.yaml");
      await git(p.env, p.root, "commit", "-q", "-m", "commit plan");
      await git(p.env, p.root, "push", "-q", "origin", "main");
    }

    async function writeWorkflow(
      p: DeployProject,
      content: string,
      rel = ".github/workflows/opscrew-deploy.yml",
    ) {
      const full = path.join(p.root, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content);
      await git(p.env, p.root, "add", rel);
      await git(p.env, p.root, "commit", "-q", "-m", "add workflow");
      await git(p.env, p.root, "push", "-q", "origin", "main");
    }

    async function enableSops(p: DeployProject) {
      await commitOwnKey(p);
      await git(p.env, p.root, "add", "opscrew/.sops.yaml");
      await git(p.env, p.root, "commit", "-q", "-m", "add sops");
      await git(p.env, p.root, "push", "-q", "origin", "main");
    }

    it("(a) new variable name with --redeploy waits, opens PR, does not dispatch, and states honest merge/next-deploy timing", async () => {
      const p = await setup();
      await writeWorkflow(p, NEW_WORKFLOW);
      const c = context(p, { stdin: `${NEW_KEY}\n` });
      expect(await run(c.ctx, "values", "set", "NEW_API_KEY", "--redeploy"), c.ctx.errors).toBe(0);
      expect(c.github.dispatches).toEqual([]);
      expect(c.github.pulls).toHaveLength(1);
      expect(c.approvals.requests[0]?.details).toContain("No deploy starts now");
      expect(c.approvals.requests[0]?.details).toContain(
        "at the merge or the next deploy of main, whichever comes first",
      );
      expect(c.ctx.output).toContain(
        "No deploy was started now. Merge this pull request to deploy them:",
      );
      expect(c.ctx.output).toContain(
        "at the merge or the next deploy of main, whichever comes first",
      );
      expect(await everything(p, c)).not.toContain(NEW_KEY);
    });

    it("(b) removed variable name with --redeploy waits, opens PR, and includes early-removal warning", async () => {
      const p = await setup();
      await writeWorkflow(p, NEW_WORKFLOW);
      const c = context(p);
      expect(
        await run(c.ctx, "values", "unset", "STRIPE_SECRET_KEY", "--redeploy"),
        c.ctx.errors,
      ).toBe(0);
      expect(c.github.dispatches).toEqual([]);
      expect(c.github.pulls).toHaveLength(1);
      expect(c.approvals.requests[0]?.details).toContain("Warning:");
      expect(c.approvals.requests[0]?.details).toContain("STRIPE_SECRET_KEY");
      expect(c.approvals.requests[0]?.details).toContain("No deploy starts now");
      expect(c.ctx.output).toContain("No deploy was started now");
    });

    it("(c) existing name with --redeploy deploys right away; with recovery copy notes [skip ci]", async () => {
      const p = await setup();
      await enableSops(p);
      const c = context(p, { stdin: `${NEW_KEY}\n` });
      expect(
        await run(c.ctx, "values", "set", "STRIPE_SECRET_KEY", "--redeploy"),
        c.ctx.errors,
      ).toBe(0);
      expect(c.github.dispatches).toEqual([{ workflowFile: "opscrew-deploy.yml", ref: "main" }]);
      expect(c.github.pulls).toHaveLength(1);
      expect(c.ctx.output).toContain("holds only the encrypted recovery copy");
      expect(c.ctx.output).toContain("[skip ci]");
      expect(await everything(p, c)).not.toContain(NEW_KEY);
    });

    it("(d) open PR with recovery copy alone (including .gitattributes) deploys right away; non-recovery PR waits", async () => {
      const p = await setup();
      await writeWorkflow(p, NEW_WORKFLOW);
      await git(p.env, p.root, "checkout", "-q", "-b", "opscrew/deploy-setup");
      await writeFile(path.join(p.root, "opscrew", "secrets.sops.json"), '{"sops":{}}\n');
      await writeFile(path.join(p.root, "opscrew", ".sops.yaml"), "creation_rules: []\n");
      await writeFile(path.join(p.root, ".gitattributes"), "opscrew/secrets.sops.json -text\n");
      await git(
        p.env,
        p.root,
        "add",
        "-f",
        "--",
        "opscrew/secrets.sops.json",
        "opscrew/.sops.yaml",
        ".gitattributes",
      );
      await git(p.env, p.root, "commit", "-q", "-m", "recovery only");
      await git(p.env, p.root, "push", "-q", "origin", "opscrew/deploy-setup");
      await git(p.env, p.root, "checkout", "-q", "main");

      // Recovery-copy-only PR -> deploys right away.
      const c1 = context(p, { stdin: `${NEW_KEY}\n` });
      c1.github.openPulls.set("opscrew/deploy-setup", {
        number: 1,
        url: "https://github.com/acme/shop/pull/1",
        head: "opscrew/deploy-setup",
        base: "main",
      });
      expect(
        await run(c1.ctx, "values", "set", "STRIPE_SECRET_KEY", "--redeploy"),
        c1.ctx.errors,
      ).toBe(0);
      expect(c1.github.dispatches).toHaveLength(1);

      // Add a non-recovery file to the open PR -> waits!
      await git(p.env, p.root, "checkout", "-q", "opscrew/deploy-setup");
      await writeFile(path.join(p.root, "src-change.txt"), "x\n");
      await git(p.env, p.root, "add", "--", "src-change.txt");
      await git(p.env, p.root, "commit", "-q", "-m", "code");
      await git(p.env, p.root, "push", "-q", "origin", "opscrew/deploy-setup");
      await git(p.env, p.root, "checkout", "-q", "main");

      const c2 = context(p, { stdin: `${KEY}\n` });
      c2.github.openPulls.set("opscrew/deploy-setup", {
        number: 1,
        url: "https://github.com/acme/shop/pull/1",
        head: "opscrew/deploy-setup",
        base: "main",
      });
      expect(
        await run(c2.ctx, "values", "set", "STRIPE_SECRET_KEY", "--redeploy"),
        c2.ctx.errors,
      ).toBe(0);
      expect(c2.github.dispatches).toEqual([]);
      expect(c2.ctx.output).toContain("No deploy was started now");
      expect(c2.ctx.output).toContain("https://github.com/acme/shop/pull/1");
    });

    it("(e) multiple open PRs and unfetched open PR wait with URLs and unblock hint", async () => {
      const p = await setup();
      await git(p.env, p.root, "checkout", "-q", "-b", "opscrew/deploy-setup");
      await writeFile(path.join(p.root, "a.txt"), "a\n");
      await git(p.env, p.root, "add", "--", "a.txt");
      await git(p.env, p.root, "commit", "-q", "-m", "a");
      await git(p.env, p.root, "push", "-q", "origin", "opscrew/deploy-setup");
      await git(p.env, p.root, "checkout", "-q", "main");

      // Remote-only commit on opscrew/deploy-setup so it is unfetched here.
      const remoteTip = await git(
        p.env,
        p.bare,
        "commit-tree",
        "opscrew/deploy-setup^{tree}",
        "-p",
        "opscrew/deploy-setup",
        "-m",
        "remote commit",
      );
      await git(p.env, p.bare, "update-ref", "refs/heads/opscrew/deploy-setup", remoteTip);

      const c1 = context(p, { stdin: `${NEW_KEY}\n` });
      c1.github.openPulls.set("opscrew/deploy-setup", {
        number: 1,
        url: "https://github.com/acme/shop/pull/1",
        head: "opscrew/deploy-setup",
        base: "main",
      });
      expect(
        await run(c1.ctx, "values", "set", "STRIPE_SECRET_KEY", "--redeploy"),
        c1.ctx.errors,
      ).toBe(0);
      expect(c1.github.dispatches).toEqual([]);
      expect(c1.ctx.output).toContain(
        "could not inspect the files in https://github.com/acme/shop/pull/1",
      );
      expect(c1.ctx.output).toContain("git fetch origin opscrew/deploy-setup");
      expect(c1.ctx.output).toContain("--redeploy-now");

      // Add a second open PR targeting main -> lists both URLs.
      await git(p.env, p.root, "checkout", "-q", "-b", "opscrew/deploy-setup-2");
      await writeFile(path.join(p.root, "b.txt"), "b\n");
      await git(p.env, p.root, "add", "--", "b.txt");
      await git(p.env, p.root, "commit", "-q", "-m", "b");
      await git(p.env, p.root, "push", "-q", "origin", "opscrew/deploy-setup-2");
      await git(p.env, p.root, "checkout", "-q", "main");

      const c2 = context(p, { stdin: `${KEY}\n` });
      c2.github.openPulls.set("opscrew/deploy-setup", {
        number: 1,
        url: "https://github.com/acme/shop/pull/1",
        head: "opscrew/deploy-setup",
        base: "main",
      });
      c2.github.openPulls.set("opscrew/deploy-setup-2", {
        number: 2,
        url: "https://github.com/acme/shop/pull/2",
        head: "opscrew/deploy-setup-2",
        base: "main",
      });
      expect(
        await run(c2.ctx, "values", "set", "STRIPE_SECRET_KEY", "--redeploy"),
        c2.ctx.errors,
      ).toBe(0);
      expect(c2.github.dispatches).toEqual([]);
      expect(c2.ctx.output).toContain("https://github.com/acme/shop/pull/1");
      expect(c2.ctx.output).toContain("https://github.com/acme/shop/pull/2");
    });

    it("(f) ignores another environment's PR (different base) and another app's deploy-setup-<key> branch", async () => {
      const p = await setup();
      await git(p.env, p.root, "checkout", "-q", "-b", "opscrew/deploy-setup");
      await writeFile(path.join(p.root, "staging.txt"), "staging\n");
      await git(p.env, p.root, "add", "--", "staging.txt");
      await git(p.env, p.root, "commit", "-q", "-m", "staging PR");
      await git(p.env, p.root, "push", "-q", "origin", "opscrew/deploy-setup");
      await git(p.env, p.root, "checkout", "-q", "main");

      await git(p.env, p.root, "checkout", "-q", "-b", "opscrew/deploy-setup-api");
      await writeFile(path.join(p.root, "api.txt"), "api\n");
      await git(p.env, p.root, "add", "--", "api.txt");
      await git(p.env, p.root, "commit", "-q", "-m", "api app PR");
      await git(p.env, p.root, "push", "-q", "origin", "opscrew/deploy-setup-api");
      await git(p.env, p.root, "checkout", "-q", "main");

      const c = context(p, { stdin: `${NEW_KEY}\n` });
      c.github.openPulls.set("opscrew/deploy-setup", {
        number: 1,
        url: "https://github.com/acme/shop/pull/1",
        head: "opscrew/deploy-setup",
        base: "deploy/staging",
      });
      c.github.openPulls.set("opscrew/deploy-setup-api", {
        number: 2,
        url: "https://github.com/acme/shop/pull/2",
        head: "opscrew/deploy-setup-api",
        base: "main",
      });
      // Existing name -> deploys right away (both PRs ignored!).
      expect(
        await run(c.ctx, "values", "set", "STRIPE_SECRET_KEY", "--redeploy"),
        c.ctx.errors,
      ).toBe(0);
      expect(c.github.dispatches).toHaveLength(1);

      // New name -> picks next free branch opscrew/deploy-setup-2 (skipping staging PR on deploy-setup).
      const c2 = context(p, { stdin: `${NEW_KEY}\n` });
      c2.github.openPulls.set("opscrew/deploy-setup", {
        number: 1,
        url: "https://github.com/acme/shop/pull/1",
        head: "opscrew/deploy-setup",
        base: "deploy/staging",
      });
      expect(await run(c2.ctx, "values", "set", "NEW_KEY_2", "--redeploy"), c2.ctx.errors).toBe(0);
      expect(c2.github.pulls[0]?.head).toBe("opscrew/deploy-setup-2");
    });

    it("(g) --redeploy-now deploys current branch without PR on set/unset (with warning) and is refused for Steam login", async () => {
      const p = await setup();
      await commitPlanOnMain(p);
      const cSet = context(p, { stdin: `${NEW_KEY}\n` });
      expect(
        await run(cSet.ctx, "values", "set", "EXTRA_KEY", "--redeploy-now"),
        cSet.ctx.errors,
      ).toBe(0);
      expect(cSet.github.dispatches).toEqual([{ workflowFile: "opscrew-deploy.yml", ref: "main" }]);
      expect(cSet.github.pulls).toHaveLength(1);
      expect(cSet.approvals.requests[0]?.details).toContain(
        "deploying current main without the pull request",
      );
      expect(cSet.ctx.output).toContain("[skip ci]");

      // Switch back to main and test unset --redeploy-now.
      await git(p.env, p.root, "checkout", "-q", "main");
      const cUnset = context(p);
      expect(
        await run(cUnset.ctx, "values", "unset", "STRIPE_SECRET_KEY", "--redeploy-now"),
        cUnset.ctx.errors,
      ).toBe(0);
      expect(cUnset.github.dispatches).toEqual([
        { workflowFile: "opscrew-deploy.yml", ref: "main" },
      ]);
      expect(cUnset.approvals.requests[0]?.details).toContain("Warning:");
      expect(cUnset.approvals.requests[0]?.details).toContain("STRIPE_SECRET_KEY");

      // Steam login refuses --redeploy-now.
      const cSteam = context(p);
      expect(
        await run(cSteam.ctx, "values", "set", "OPSCREW_GAME_STEAM_USER", "--redeploy-now"),
      ).toBe(2);
      expect(cSteam.ctx.errors).toContain("--redeploy-now");
    });

    it("(h) --plan-only prints exact wait-mode approval text and changes nothing; --yes still waits under --redeploy", async () => {
      const p = await setup();
      await writeWorkflow(p, NEW_WORKFLOW);
      const cPlan = context(p, { stdin: `${NEW_KEY}\n` });
      expect(
        await run(cPlan.ctx, "values", "set", "PLAN_ONLY_KEY", "--redeploy", "--plan-only"),
        cPlan.ctx.errors,
      ).toBe(0);
      expect(cPlan.github.secrets.size).toBe(0);
      expect(cPlan.github.dispatches).toEqual([]);
      expect(cPlan.github.pulls).toEqual([]);
      expect(cPlan.ctx.output).toContain("No deploy starts now");
      expect(cPlan.ctx.output).toContain("Stopped after planning (--plan-only)");

      // --yes in a script still waits when plan.yaml changes!
      const cYes = context(p, { stdin: `${NEW_KEY}\n` });
      expect(
        await run(cYes.ctx, "values", "set", "SCRIPT_KEY", "--redeploy", "--yes"),
        cYes.ctx.errors,
      ).toBe(0);
      expect(cYes.github.dispatches).toEqual([]);
      expect(cYes.github.pulls).toHaveLength(1);
    });

    it("(i, k) older workflow skipping plan.yaml prints gh workflow run + Run workflow + workflows update, both published and waiting without publishing, and without --redeploy", async () => {
      const p = await setup();
      await commitPlanOnMain(p);
      await writeWorkflow(p, OLD_WORKFLOW);

      // 1. New variable without --redeploy on older workflow -> post-PR hint with exact manual deploy command.
      const cNoRed = context(p, { stdin: `${NEW_KEY}\n` });
      expect(await run(cNoRed.ctx, "values", "set", "NEW_KEY_OLD"), cNoRed.ctx.errors).toBe(0);
      expect(cNoRed.ctx.output).toContain("gh workflow run opscrew-deploy.yml --ref main");
      expect(cNoRed.ctx.output).toContain("Run workflow");
      expect(cNoRed.ctx.output).toContain("opscrew workflows update");
      expect(cNoRed.ctx.output).toContain("Pull request: ");

      // 2. Waiting without publishing on an open plan.yaml-only PR with older workflow.
      await git(p.env, p.root, "checkout", "-q", "main");
      const cWait = context(p, { stdin: `${NEW_KEY}\n` });
      cWait.github.openPulls.set("opscrew/deploy-setup", {
        number: 1,
        url: "https://github.com/acme/shop/pull/1",
        head: "opscrew/deploy-setup",
        base: "main",
      });
      expect(
        await run(cWait.ctx, "values", "set", "STRIPE_SECRET_KEY", "--redeploy"),
        cWait.ctx.errors,
      ).toBe(0);
      expect(cWait.github.dispatches).toEqual([]);
      expect(cWait.ctx.output).toContain("gh workflow run opscrew-deploy.yml --ref main");
      expect(cWait.ctx.output).toContain("Run workflow");
      expect(cWait.ctx.output).toContain("opscrew workflows update");
    });

    it("(j) promoted environment refuses --redeploy-now and instructs merge + opscrew promote without it", async () => {
      const base = testPlan({ deployed: true });
      const promotedPlan = DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, name: `${base.app.name}-staging` },
        environment: {
          name: "staging",
          deploySource: { from: "promote", source: "prod" },
          secrets: "prefixed",
        },
      });
      project = await deployProject(base);
      const envDir = path.join(project.root, "opscrew", "environments", "staging");
      await mkdir(envDir, { recursive: true });
      await writeArtifact("plan", path.join(envDir, "plan.yaml"), promotedPlan);
      await git(
        project.env,
        project.root,
        "add",
        "opscrew/plan.yaml",
        "opscrew/environments/staging/plan.yaml",
      );
      await git(project.env, project.root, "commit", "-q", "-m", "staging plan");
      await git(project.env, project.root, "push", "-q", "origin", "main");
      const home = resolveProjectPaths(project.root, {
        env: project.env,
        environment: "staging",
      }).projectHomeDir;
      await mkdir(home, { recursive: true });
      await writeFile(
        path.join(home, "app_values.json"),
        `${JSON.stringify({ app: { SESSION_SECRET: SESSION, STRIPE_SECRET_KEY: KEY }, build: {} })}\n`,
      );

      const cRefuse = context(project, { stdin: `${NEW_KEY}\n` });
      expect(
        await run(
          cRefuse.ctx,
          "values",
          "set",
          "--env",
          "staging",
          "NEW_PROMO_KEY",
          "--redeploy-now",
        ),
      ).toBe(2);
      expect(cRefuse.ctx.errors).toContain("--redeploy-now can't start");

      const cOk = context(project, { stdin: `${NEW_KEY}\n` });
      expect(
        await run(cOk.ctx, "values", "set", "--env", "staging", "NEW_PROMO_KEY"),
        cOk.ctx.errors,
      ).toBe(0);
      expect(cOk.github.pulls).toHaveLength(1);
      expect(cOk.ctx.output).toContain("opscrew promote --to staging");
    });

    it("(l) non-GitHub platform (GitLab) waits for merge request on new name and deploys with --redeploy-now", async () => {
      const base = testPlan({ deployed: true });
      const gitlabPlan = DeployPlanSchema.parse({
        ...base,
        cicd: {
          provider: "gitlab-ci",
          registry: "gitlab-registry",
          branch: "main",
          workflowPath: ".gitlab-ci.yml",
        },
      });
      project = await deployProject(gitlabPlan, "https://gitlab.com/acme/shop.git");
      await commitPlanOnMain(project);
      project.env.GITLAB_TOKEN = fakeSecret("gitlab-token", "cli-values-gl-121");
      const home = resolveProjectPaths(project.root, { env: project.env }).projectHomeDir;
      await mkdir(home, { recursive: true });
      await writeFile(
        path.join(home, "app_values.json"),
        `${JSON.stringify({ app: { SESSION_SECRET: SESSION, STRIPE_SECRET_KEY: KEY }, build: {} })}\n`,
      );
      await writeFile(
        path.join(home, "deploy_secrets.json"),
        JSON.stringify({ repo: "acme/shop", names: ["OPSCREW_APP_ENV"] }),
      );
      const triggered: unknown[] = [];
      const gitlabClient = {
        getRepo: async () => ({ defaultBranch: "main", private: true }),
        environmentCapability: async () => ({ available: true, protectedAvailable: true }),
        secretExists: async () => true,
        ensureEnvironment: async () => {},
        setSecret: async () => {},
        findOpenChangeRequest: async () => undefined,
        createChangeRequest: async (_remote: unknown, req: { head: string; base: string }) => ({
          number: 9,
          url: "https://gitlab.com/acme/shop/-/merge_requests/9",
          head: req.head,
          base: req.base,
        }),
        triggerPipeline: async (_remote: unknown, opts: unknown) => {
          triggered.push(opts);
          return { url: "https://gitlab.com/acme/shop/-/pipelines/99" };
        },
      } as unknown as GitPlatformClient;

      // --redeploy with new variable waits and uses "merge request" noun.
      const cWait = context(project, { stdin: `${NEW_KEY}\n`, gitPlatform: gitlabClient });
      expect(
        await run(cWait.ctx, "values", "set", "GL_NEW_KEY", "--redeploy"),
        cWait.ctx.errors,
      ).toBe(0);
      expect(triggered).toEqual([]);
      expect(cWait.ctx.output).toContain("Merge this merge request to deploy them:");
      expect(cWait.ctx.output).toContain(
        "Merge request: https://gitlab.com/acme/shop/-/merge_requests/9",
      );

      // --redeploy-now triggers pipeline immediately!
      await git(project.env, project.root, "checkout", "-q", "main");
      const cForce = context(project, { stdin: `${NEW_KEY}\n`, gitPlatform: gitlabClient });
      expect(
        await run(cForce.ctx, "values", "set", "GL_FORCE_KEY", "--redeploy-now"),
        cForce.ctx.errors,
      ).toBe(0);
      expect(triggered).toHaveLength(1);
    });

    it("(l2) non-GitHub platforms: Forgejo old workflow (Run workflow hint, no dispatch), Azure Pipelines, and Bitbucket Pipelines (B2)", async () => {
      // 1. Forgejo Actions with an old workflow that skips opscrew/plan.yaml
      const base = testPlan({ deployed: true });
      const forgejoPlan = DeployPlanSchema.parse({
        ...base,
        cicd: {
          provider: "forgejo-actions",
          registry: "forgejo-registry",
          branch: "main",
          workflowPath: ".forgejo/workflows/opscrew-deploy.yml",
        },
      });
      project = await deployProject(forgejoPlan, "https://codeberg.org/acme/shop.git");
      await commitPlanOnMain(project);
      await mkdir(path.join(project.root, ".forgejo", "workflows"), { recursive: true });
      await writeFile(
        path.join(project.root, ".forgejo", "workflows", "opscrew-deploy.yml"),
        "on:\n  push:\n    branches: [main]\n    paths:\n      - 'src/**'\n  workflow_dispatch:\n",
      );
      await git(project.env, project.root, "add", ".forgejo/workflows/opscrew-deploy.yml");
      await git(project.env, project.root, "commit", "-q", "-m", "old forgejo workflow");
      await git(project.env, project.root, "push", "-q", "origin", "main");
      project.env.FORGEJO_TOKEN = fakeSecret("forgejo-token", "cli-values-fg-121");
      const fgHome = resolveProjectPaths(project.root, { env: project.env }).projectHomeDir;
      await mkdir(fgHome, { recursive: true });
      await writeFile(
        path.join(fgHome, "app_values.json"),
        `${JSON.stringify({ app: { SESSION_SECRET: SESSION, STRIPE_SECRET_KEY: KEY }, build: {} })}\n`,
      );
      await writeFile(
        path.join(fgHome, "deploy_secrets.json"),
        JSON.stringify({ repo: "acme/shop", names: ["OPSCREW_APP_ENV"] }),
      );
      const fgTriggered: unknown[] = [];
      const makePlatformClient = (prUrl: string, triggered: unknown[]) =>
        ({
          getRepo: async () => ({ defaultBranch: "main", private: true }),
          environmentCapability: async () => ({ available: true, protectedAvailable: true }),
          secretExists: async () => true,
          ensureEnvironment: async () => {},
          setSecret: async () => {},
          findOpenChangeRequest: async () => undefined,
          createChangeRequest: async (_remote: unknown, req: { head: string; base: string }) => ({
            number: 11,
            url: prUrl,
            head: req.head,
            base: req.base,
          }),
          triggerPipeline: async (_remote: unknown, opts: unknown) => {
            triggered.push(opts);
            return { url: `${prUrl}/run/1` };
          },
        }) as unknown as GitPlatformClient;

      const cFg = context(project, {
        stdin: `${NEW_KEY}\n`,
        gitPlatform: makePlatformClient("https://codeberg.org/acme/shop/pulls/11", fgTriggered),
      });
      expect(await run(cFg.ctx, "values", "set", "FG_NEW_KEY", "--redeploy"), cFg.ctx.errors).toBe(
        0,
      );
      expect(fgTriggered).toEqual([]);
      expect(cFg.ctx.output).toContain("Forgejo Actions (Run workflow)");
      expect(cFg.ctx.output).toContain("opscrew workflows update");

      // 2. Azure Pipelines & Bitbucket Pipelines: wait on --redeploy, trigger on --redeploy-now
      for (const spec of [
        {
          provider: "azure-pipelines" as const,
          registry: "acr" as const,
          registryHost: "acmeshop.azurecr.io",
          workflowPath: "azure-pipelines.yml",
          remoteUrl: "https://dev.azure.com/acme/shop/_git/shop",
          tokenEnv: "AZURE_DEVOPS_TOKEN",
          tokenKind: "azure-devops-token" as const,
          prUrl: "https://dev.azure.com/acme/shop/_git/shop/pullrequest/11",
        },
        {
          provider: "bitbucket-pipelines" as const,
          registry: "docker-hub" as const,
          registryHost: "docker.io/acme",
          workflowPath: "bitbucket-pipelines.yml",
          remoteUrl: "https://bitbucket.org/acme/shop.git",
          tokenEnv: "BITBUCKET_TOKEN",
          tokenKind: "bitbucket-token" as const,
          prUrl: "https://bitbucket.org/acme/shop/pull-requests/11",
        },
      ]) {
        const pPlan = DeployPlanSchema.parse({
          ...base,
          cicd: {
            provider: spec.provider,
            registry: spec.registry,
            registryHost: spec.registryHost,
            branch: "main",
            workflowPath: spec.workflowPath,
          },
        });
        const pProj = await deployProject(pPlan, spec.remoteUrl);
        more.push(pProj);
        await commitPlanOnMain(pProj);
        pProj.env[spec.tokenEnv] = fakeSecret(spec.tokenKind, `cli-values-${spec.provider}-121`);
        const pHome = resolveProjectPaths(pProj.root, { env: pProj.env }).projectHomeDir;
        await mkdir(pHome, { recursive: true });
        await writeFile(
          path.join(pHome, "app_values.json"),
          `${JSON.stringify({ app: { SESSION_SECRET: SESSION, STRIPE_SECRET_KEY: KEY }, build: {} })}\n`,
        );
        await writeFile(
          path.join(pHome, "deploy_secrets.json"),
          JSON.stringify({ repo: "acme/shop", names: ["OPSCREW_APP_ENV"] }),
        );
        const trig: unknown[] = [];
        const client = makePlatformClient(spec.prUrl, trig);
        const cW = context(pProj, { stdin: `${NEW_KEY}\n`, gitPlatform: client });
        expect(
          await run(cW.ctx, "values", "set", "PLAT_NEW_KEY", "--redeploy"),
          `${spec.provider}: ${cW.ctx.errors}`,
        ).toBe(0);
        expect(trig, spec.provider).toEqual([]);
        expect(cW.ctx.output, spec.provider).toContain("Merge this pull request to deploy them:");

        await git(pProj.env, pProj.root, "checkout", "-q", "main");
        const cF = context(pProj, { stdin: `${NEW_KEY}\n`, gitPlatform: client });
        expect(
          await run(cF.ctx, "values", "set", "PLAT_FORCE_KEY", "--redeploy-now"),
          `${spec.provider}: ${cF.ctx.errors}`,
        ).toBe(0);
        expect(trig, spec.provider).toHaveLength(1);
      }
    });

    it("(n) --redeploy-now on a checked-out PR containing a non-recovery file does not suggest [skip ci] (B1)", async () => {
      const p = await setup();
      await commitPlanOnMain(p);
      await writeWorkflow(p, NEW_WORKFLOW);
      const branch = "opscrew/deploy-setup";
      await git(p.env, p.root, "checkout", "-q", "-b", branch);
      await writeFile(path.join(p.root, "app.ts"), "export const v = 2;\n");
      await git(p.env, p.root, "add", "app.ts");
      await git(p.env, p.root, "commit", "-q", "-m", "non-recovery change");
      await git(p.env, p.root, "push", "-q", "origin", branch);

      const c = context(p, { stdin: `${NEW_KEY}\n` });
      c.github.openPulls.set(branch, {
        number: 7,
        url: "https://github.com/acme/shop/pull/7",
        head: branch,
        base: "main",
      });
      expect(
        await run(c.ctx, "values", "set", "FORCED_ON_DIRTY_PR", "--redeploy-now"),
        c.ctx.errors,
      ).toBe(0);
      expect(c.github.dispatches).toHaveLength(1);
      expect(c.ctx.output).not.toContain("[skip ci]");
      expect(c.ctx.output).toContain("pull request's other changes");
    });

    it("(m) declined git push still says no deploy was started and what to push/merge", async () => {
      const p = await setup();
      await commitPlanOnMain(p);
      await writeWorkflow(p, NEW_WORKFLOW);
      const github = new FakeGitHub();
      const approvals: ApprovalHandler = {
        async request(request) {
          return {
            approved: request.kind !== "git-push",
            approver: "test",
            decidedAt: "2026-11-25T12:00:00.000Z",
          };
        },
      };
      const ctx = projectContext(p, {
        services: {
          runner: new FakeSops().runner(new DeployRunner()),
          approvalHandler: approvals,
          provision: { github },
          valueInput: { isTTY: false, read: async () => `${NEW_KEY}\n` },
        },
      });
      expect(await run(ctx, "values", "set", "DECLINED_PUSH_KEY", "--redeploy"), ctx.errors).toBe(
        0,
      );
      expect(github.dispatches).toEqual([]);
      expect(github.pulls).toEqual([]);
      expect(ctx.output).toContain("No deploy was started now. Push branch");
      expect(ctx.output).toContain(
        "at the merge or the next deploy of main, whichever comes first",
      );
    });
  });
});
