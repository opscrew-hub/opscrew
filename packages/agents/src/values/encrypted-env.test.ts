// Feature 116: values, provision, status & secure with environment.encryptedEnvFile (T11610, FR-11610, FR-11611, D6, SC-11602).
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ageArmor,
  dotenvxKeyPair,
  fakeSecret,
  sealDotenvx,
  sopsDotenv,
  sopsValue,
} from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { buildAppEnvironment, requireReadableValues } from "../provision/secrets";
import { SAFE_FORK_PR_POLICY } from "../runners/github";
import { runnerChecks, runnerStatusLines } from "../runners/status";
import { requireDeployedEncryptedNames, stripEncryptedEnvText } from "../shared/app-env";
import { readEncryptedEnvNames } from "../shared/values-file";
import {
  createProject,
  createTestPhaseDeps,
  FakeRunnerGitHub,
  listedRunner,
  ScriptedRunner,
  testPlan,
} from "../testing";
import { appValueRows, checkValueChange, encryptedValuesNote } from "./index";
import { writeAppValues } from "./record";

function encryptedPlan(
  overrides: {
    file?: string;
    env?: DeployPlan["app"]["env"];
    withPostgres?: boolean;
    deployed?: boolean;
  } = {},
): DeployPlan {
  const base = testPlan({ deployed: overrides.deployed === true });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      env: overrides.env ?? [
        { name: "STRIPE_SECRET_KEY", secret: true, source: "user" },
        { name: "EXTRA_TOKEN", secret: true, source: "user" },
        ...(overrides.withPostgres === true
          ? [{ name: "DATABASE_URL", secret: true, source: "derived" as const }]
          : []),
      ],
    },
    services:
      overrides.withPostgres === true
        ? [
            {
              name: "db",
              kind: "postgres",
              version: "17",
              memoryMb: 512,
              enabled: true,
              options: {},
              reason: "App uses Postgres",
              licence: "PostgreSQL",
            },
          ]
        : [],
    environment: {
      ...base.environment,
      runner: "server",
      encryptedEnvFile: overrides.file ?? ".env.production",
    },
  });
}

describe("provision, values, and status with environment.encryptedEnvFile (T11610)", () => {
  it("readEncryptedEnvNames reads SOPS dotenv names without decrypting and refuses missing, non-SOPS, or plain-value files", async () => {
    const plan = encryptedPlan();
    const project = await createProject(plan);
    const deps = await createTestPhaseDeps({ root: project.root });

    await expect(readEncryptedEnvNames(deps, plan)).rejects.toThrow(
      ".env.production does not exist",
    );

    await writeFile(join(project.root, ".env.production"), "STRIPE_SECRET_KEY=plain-value\n");
    await expect(readEncryptedEnvNames(deps, plan)).rejects.toThrow(
      ".env.production is not a dotenv file encrypted with SOPS",
    );

    const leaked = fakeSecret("stripe-live-key", "plain-in-enc");
    await writeFile(
      join(project.root, ".env.production"),
      sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("ok"), LEAKED_KEY: leaked }),
    );
    await expect(readEncryptedEnvNames(deps, plan)).rejects.toThrow("LEAKED_KEY");
    try {
      await readEncryptedEnvNames(deps, plan);
    } catch (error) {
      expect(String(error)).not.toContain(leaked);
    }

    await writeFile(
      join(project.root, ".env.production"),
      sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("ok") }),
    );
    const found = await readEncryptedEnvNames(deps, plan);
    expect(found?.file).toBe(".env.production");
    expect([...(found?.names ?? [])]).toEqual(["STRIPE_SECRET_KEY"]);
  });

  it("provision skips asking for or uploading variables in encryptedEnvFile, allows .env as encryptedEnvFile, and refuses collisions with OpsCrew-managed vars (FR-11610, D6, SC-11602)", async () => {
    const plan = encryptedPlan({ file: ".env", withPostgres: true });
    const project = await createProject(plan);
    await writeFile(
      join(project.root, ".env"),
      sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("stripe") }),
    );
    const extraVal = fakeSecret("generic-password", "extra-token");
    const asked: string[] = [];
    const infoLines: string[] = [];
    const deps = await createTestPhaseDeps({
      root: project.root,
      interactive: true,
    });
    const origInfo = deps.reporter.info.bind(deps.reporter);
    deps.reporter.info = (msg: string) => {
      infoLines.push(msg);
      origInfo(msg);
    };
    const services = {
      askEnv: async (q: { name: string }) => {
        asked.push(q.name);
        return { value: extraVal };
      },
    };

    // Wave 1 refusal does NOT block `.env` when `environment.encryptedEnvFile === ".env"`.
    await expect(requireReadableValues(deps, services, plan)).resolves.toBeUndefined();

    const env = await buildAppEnvironment(deps, plan, services);
    // Asked ONLY for EXTRA_TOKEN — NEVER for STRIPE_SECRET_KEY!
    expect(asked).toEqual(["EXTRA_TOKEN"]);
    expect(env.values.app.STRIPE_SECRET_KEY).toBeUndefined();
    expect(env.appEnv).not.toContain("STRIPE_SECRET_KEY");
    expect(env.values.app.EXTRA_TOKEN).toBe(extraVal);
    expect(env.values.app.DATABASE_URL).toBeDefined();
    expect(env.encryptedEnvNames).toEqual(["STRIPE_SECRET_KEY"]);
    expect(infoLines.some((l) => l.includes("sops edit .env"))).toBe(true);

    // D6: collision with OpsCrew-managed DATABASE_URL stops before changing anything!
    await writeFile(
      join(project.root, ".env"),
      sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("stripe"), DATABASE_URL: sopsValue("dup") }),
    );
    await expect(buildAppEnvironment(deps, plan, services)).rejects.toThrow("DATABASE_URL");

    // L1: Compose-reserved `PORT` stops both requireReadableValues and buildAppEnvironment!
    await writeFile(
      join(project.root, ".env"),
      sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("stripe"), PORT: sopsValue("port") }),
    );
    await expect(requireReadableValues(deps, services, plan)).rejects.toThrow("PORT");
    await expect(buildAppEnvironment(deps, plan, services)).rejects.toThrow("PORT");
  });

  it("never guesses what a file encrypted as a whole has (127, FR-12705)", async () => {
    const plan = encryptedPlan({ withPostgres: true });
    const { root } = await createProject(plan);
    await writeFile(join(root, ".env.production"), ageArmor("values"));
    const typed = fakeSecret("generic-password", "whole-file");
    await writeFile(join(root, ".env"), `EXTRA_TOKEN=${typed}-development\n`);
    await writeFile(join(root, "given.env"), `EXTRA_TOKEN=${typed}\n`);

    // A terminal isn't asked for what may be in the file, and its development values stay out.
    const terminal = await createTestPhaseDeps({ root, interactive: true });
    const asked: string[] = [];
    const askEnv = async ({ name }: { name: string }) => {
      asked.push(name);
      return { value: typed };
    };
    await expect(requireReadableValues(terminal, { askEnv }, plan)).resolves.toBeUndefined();
    const open = await buildAppEnvironment(terminal, plan, { askEnv });
    expect(asked).toEqual([]);
    expect(Object.keys(open.values.app)).toEqual(["DATABASE_URL"]);
    expect(open.notes?.join(" ")).toContain(
      "OpsCrew has no value for EXTRA_TOKEN and STRIPE_SECRET_KEY, so they have to be in .env.production.",
    );

    // What a script's file gives is OpsCrew's, and the rest doesn't stop it.
    const script = await createTestPhaseDeps({ root, env: { OPSCREW_APP_ENV_FILE: "given.env" } });
    const given = await buildAppEnvironment(script, plan, {});
    expect(given.values.app.EXTRA_TOKEN).toBe(typed);
    expect(given.notes?.join(" ")).toContain("OpsCrew has no value for STRIPE_SECRET_KEY, so it");

    // The server's names are then the only ones known.
    const server = new Set(["EXTRA_TOKEN"]);
    const text = `DATABASE_URL=postgres://db\nEXTRA_TOKEN=${typed}\n`;
    expect(await stripEncryptedEnvText(script, plan, text, undefined, server)).toBe(
      "DATABASE_URL=postgres://db\n",
    );
    const local = await readEncryptedEnvNames(script, plan);
    expect(() =>
      requireDeployedEncryptedNames(plan, local, { names: server, appEnv: text }),
    ).not.toThrow();
  });

  it("stripEncryptedEnvText removes encrypted-file keys and aborts when encryptedEnvFile is unreadable (116, B1)", async () => {
    const plan = encryptedPlan();
    const project = await createProject(plan);
    const deps = await createTestPhaseDeps({ root: project.root });
    const stripeVal = fakeSecret("stripe-live-key", "strip-b1");
    const combined = `DATABASE_URL=postgres://app:pass@db:5432/app\nSTRIPE_SECRET_KEY=${stripeVal}\n`;

    // Missing file aborts rather than storing decrypted values!
    await expect(stripEncryptedEnvText(deps, plan, combined)).rejects.toThrow(
      ".env.production does not exist",
    );

    await writeFile(
      join(project.root, ".env.production"),
      sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("strip-enc") }),
    );
    const stripped = await stripEncryptedEnvText(deps, plan, combined);
    expect(stripped).toContain("DATABASE_URL=postgres://app:pass@db:5432/app");
    expect(stripped).not.toContain("STRIPE_SECRET_KEY");
    expect(stripped).not.toContain(stripeVal);
  });

  it("values set/unset refuses variables owned by encryptedEnvFile and values list shows encrypted rows and FR-11611 note", async () => {
    const plan = encryptedPlan({ deployed: true, withPostgres: true });
    const project = await createProject(plan);
    await writeFile(
      join(project.root, ".env.production"),
      sopsDotenv({ STRIPE_SECRET_KEY: sopsValue("stripe") }),
    );
    const deps = await createTestPhaseDeps({ root: project.root });
    await writeAppValues(deps, plan, { app: { EXTRA_TOKEN: "val" }, build: {} });

    // Refuses setting OR unsetting STRIPE_SECRET_KEY, telling user to use `sops edit .env.production`.
    await expect(
      checkValueChange(deps, plan, { set: ["STRIPE_SECRET_KEY"], unset: [] }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("STRIPE_SECRET_KEY comes from .env.production"),
      hint: expect.stringContaining("sops edit .env.production"),
    });
    await expect(
      checkValueChange(deps, plan, { set: [], unset: ["STRIPE_SECRET_KEY"] }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("STRIPE_SECRET_KEY comes from .env.production"),
      hint: expect.stringContaining("sops edit .env.production"),
    });

    // Non-encrypted user variable is still allowed.
    const ok = await checkValueChange(deps, plan, { set: ["EXTRA_TOKEN"], unset: [] });
    expect(ok.names.set).toEqual(["EXTRA_TOKEN"]);

    // appValueRows marks STRIPE_SECRET_KEY as coming from .env.production (no value exposed).
    const enc = await readEncryptedEnvNames(deps, plan);
    const rows = appValueRows(plan, { app: { EXTRA_TOKEN: "val" }, build: {} }, enc);
    const stripeRow = rows.find((r) => r.name === "STRIPE_SECRET_KEY");
    expect(stripeRow).toEqual({
      name: "STRIPE_SECRET_KEY",
      secret: true,
      source: "user",
      set: true,
      encryptedFile: ".env.production",
    });

    const note = encryptedValuesNote(plan, enc);
    expect(note).toContain("sops edit .env.production");
    expect(note).toContain("Git host's secrets");
  });

  it("names the tool the file really uses, and says that a whole file's names aren't known (127, FR-12705)", async () => {
    const { privateKey, publicKey } = dotenvxKeyPair();
    const plan = encryptedPlan({ deployed: true });
    const values = async (content: string) => {
      const project = await createProject(plan);
      await writeFile(join(project.root, ".env.production"), content);
      const deps = await createTestPhaseDeps({ root: project.root });
      await writeAppValues(deps, plan, { app: { EXTRA_TOKEN: "val" }, build: {} });
      return { deps, note: encryptedValuesNote(plan, await readEncryptedEnvNames(deps, plan)) };
    };

    const dotenvx = await values(
      `DOTENV_PUBLIC_KEY_PRODUCTION="${publicKey}"\nSTRIPE_SECRET_KEY="${sealDotenvx(privateKey, "s")}"\n`,
    );
    expect(dotenvx.note).toContain(
      "change them with `dotenvx set <name> <value> -f .env.production`",
    );
    await expect(
      checkValueChange(dotenvx.deps, plan, { set: ["STRIPE_SECRET_KEY"], unset: [] }),
    ).rejects.toMatchObject({ hint: expect.stringContaining("Change it with `dotenvx set") });
    expect(dotenvx.deps.reporter.text()).not.toContain("encrypted as a whole");

    const age = await values(ageArmor("values"));
    expect(age.note).toContain("can't tell which variables it has");
    expect(age.note).not.toContain("sops");
    await checkValueChange(age.deps, plan, { set: ["STRIPE_SECRET_KEY"], unset: [] });
    expect(age.deps.reporter.text()).toContain(
      ".env.production is encrypted as a whole, so OpsCrew can't tell whether it has STRIPE_SECRET_KEY. If it does, the next deploy stops and names it",
    );
  });

  it("names the files the app reads beside the values (127, FR-12707)", () => {
    const base = encryptedPlan({ deployed: true });
    const { encryptedEnvFile: _values, ...environment } = base.environment ?? {};
    const plan = DeployPlanSchema.parse({
      ...base,
      environment: {
        ...environment,
        encryptedFiles: [{ file: "app.age", mountPath: "/run/secrets/app" }],
      },
    });
    expect(encryptedValuesNote(plan)).toBe(
      "The app also reads app.age at /run/secrets/app, which the runner decrypts at deploy time; `opscrew values` doesn't change it.",
    );
  });

  it("status and secure enforce private repository (even on GitHub with safe fork-PR policy) and display encryptedEnvFile", async () => {
    const plan = encryptedPlan();
    const project = await createProject(plan);
    const deps = await createTestPhaseDeps({
      root: project.root,
      runner: new ScriptedRunner((_command, args) => ({
        exitCode: 0,
        stdout: args.includes("get-url") ? "https://github.com/acme/shop.git\n" : "",
        stderr: "",
      })),
    });
    const online = listedRunner(1, "server-shop-prod", "opscrew-shop-prod", { status: "online" });

    // Public repo with SAFE_FORK_PR_POLICY still FAILS high when encryptedEnvFile is set!
    const publicGh = new FakeRunnerGitHub();
    publicGh.visibility = "public";
    publicGh.policy = SAFE_FORK_PR_POLICY;
    publicGh.runners = [online];
    const publicChecks = await runnerChecks(deps, plan, { runnerGitHub: publicGh });
    const pubFinding = publicChecks.find((c) => c.id === "runner-public-repository");
    expect(pubFinding?.status).toBe("fail");
    expect(pubFinding?.severity).toBe("high");
    expect(pubFinding?.message).toContain(".env.production");

    const publicLines = await runnerStatusLines(deps, plan, { runnerGitHub: publicGh });
    expect(publicLines.some((l) => l.includes("encrypted values: .env.production"))).toBe(true);
    expect(publicLines.some((l) => l.includes("must be private"))).toBe(true);

    // Internal repo also fails high!
    const internalGh = new FakeRunnerGitHub();
    internalGh.visibility = "internal";
    internalGh.runners = [online];
    const internalChecks = await runnerChecks(deps, plan, { runnerGitHub: internalGh });
    expect(internalChecks.find((c) => c.id === "runner-public-repository")?.status).toBe("fail");

    // Private repo passes and shows encrypted values line!
    const privateGh = new FakeRunnerGitHub();
    privateGh.visibility = "private";
    privateGh.runners = [online];
    const privateChecks = await runnerChecks(deps, plan, { runnerGitHub: privateGh });
    expect(privateChecks.find((c) => c.id === "runner-public-repository")?.status).toBe("pass");
    const privateLines = await runnerStatusLines(deps, plan, { runnerGitHub: privateGh });
    expect(privateLines.some((l) => l.includes("encrypted values: .env.production"))).toBe(true);
    expect(privateLines.some((l) => l.includes("repository: private"))).toBe(true);
  });
});

describe("the encrypted file against the names of the last deploy (116, review of #712)", () => {
  const local = (...names: string[]) => ({ file: ".env.production", names: new Set(names) });
  type Args = Parameters<typeof requireDeployedEncryptedNames>;
  const planWith = (environment?: object) => ({ app: {}, environment }) as unknown as Args[0];
  const PUSHED = planWith();
  /** `deployed`: the names the last deploy decrypted; `appEnv`: the server's settings. */
  const stop = (
    local: Args[1],
    deployed: string[] | undefined,
    { appEnv = "", stopped = undefined as string | undefined, plan = PUSHED } = {},
  ) => {
    const names = deployed === undefined ? undefined : new Set(deployed);
    try {
      requireDeployedEncryptedNames(plan, local, { names, appEnv }, stopped);
    } catch (error) {
      return error as { code: string; message: string; hint?: string };
    }
    return undefined;
  };

  it("goes on with the same names, and when either side has no list", () => {
    expect(stop(local("A", "B"), ["B", "A"])).toBeUndefined();
    expect(stop(undefined, ["A"])).toBeUndefined();
    expect(stop(local("A"), undefined)).toBeUndefined();
  });

  it("goes on with a name that is only new in the file: the server has no value to lose", () => {
    expect(stop(local("A", "NEW_KEY"), ["A"], { appEnv: "A=1\nDB=2\n" })).toBeUndefined();
  });

  it("asks for a promotion where pushes don't deploy the environment", () => {
    const plan = planWith({ name: "staging", deploySource: { from: "promote", source: "dev" } });
    const error = stop(local("A"), ["A", "OLD_KEY"], { plan });
    expect(error?.hint).toContain("bring it here with `opscrew promote --to staging`");
    expect(error?.hint).not.toContain("let its deploy finish");
  });

  it("names what is new and what is gone, and asks for a deploy", () => {
    const error = stop(local("A", "NEW_KEY"), ["A", "C", "OLD_KEY"], {
      appEnv: "A=1\nNEW_KEY=set in OpsCrew\n",
      stopped: "OpsCrew stopped.",
    });
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(error?.message).toContain("(NEW_KEY is new, and C and OLD_KEY are gone)");
    expect(error?.message).toMatch(/OpsCrew stopped\.$/);
    expect(error?.hint).toContain("Push .env.production and let its deploy finish");
  });
});
