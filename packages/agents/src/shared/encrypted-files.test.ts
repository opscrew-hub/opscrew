// Feature 127, T12705: the encrypted files the app reads, checked before anything changes, and the
// runner's one key for every file of the plan (FR-12703, FR-12707).
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import {
  ageArmor,
  dotenvxFile,
  dotenvxValue,
  gitCryptKey,
  openPgpMessage,
  sealGitCrypt,
  sopsDotenv,
  sopsSection,
  sopsValue,
} from "@opscrew/core/testing";
import { MAX_ENCRYPTED_FILE_BYTES } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { encryptedEnvSummary } from "../design/encrypted-env";
import { requireKeyOpensFile, runnerKey } from "../runners/keys";
import { createProject, createTestPhaseDeps, testPlan } from "../testing";
import {
  decryptedFilesOf,
  decryptedFilesSetting,
  decryptedFileTools,
  firstBootPackages,
  readAppFiles,
  requireAppFiles,
  runnerKeyTool,
} from "./encrypted-files";

const SECRET = "config/service.enc.json";
const sopsJson = JSON.stringify({ token: sopsValue("token"), sops: sopsSection() }, null, 2);

function planOf(
  files: Record<string, string>,
  encryptedEnvFile?: string,
  runner: "server" | "github" = "server",
): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    environment: {
      ...base.environment,
      runner,
      ...(encryptedEnvFile === undefined ? {} : { encryptedEnvFile }),
      ...(Object.keys(files).length === 0
        ? {}
        : {
            encryptedFiles: Object.entries(files).map(([file, mountPath]) => ({ file, mountPath })),
          }),
    },
  });
}

describe("which files a deploy decrypts (T12705)", () => {
  it("names the values file and the app's files, and the settings they are in", () => {
    expect(decryptedFilesOf(testPlan())).toEqual([]);
    expect(decryptedFilesSetting(testPlan())).toBeUndefined();
    const both = planOf({ [SECRET]: "/app/service.json" }, ".env.production");
    expect(decryptedFilesOf(both)).toEqual([".env.production", SECRET]);
    expect(decryptedFilesSetting(both)).toBe(
      "environment.encryptedEnvFile and environment.encryptedFiles",
    );
  });

  it("gives the runner one key: SOPS and age share theirs, others don't", () => {
    expect(runnerKeyTool([])).toBeUndefined();
    expect(runnerKeyTool(["git-crypt"])).toBe("git-crypt");
    expect(runnerKeyTool(["age", "SOPS"])).toBe("SOPS");
    expect(runnerKeyTool(["dotenvx", "age"])).toBe("mixed");
  });
});

describe.skipIf(findExecutable("git") === undefined)("the files the app reads (T12705)", () => {
  async function project(
    plan: DeployPlan,
    files: Record<string, string | Buffer>,
    env: Record<string, string> = {},
  ) {
    const made = await createProject(plan);
    for (const [file, content] of Object.entries(files)) {
      await mkdir(dirname(join(made.root, file)), { recursive: true });
      await writeFile(join(made.root, file), content);
      await made.git(made.root, "add", "-f", file);
    }
    await made.git(made.root, "commit", "-q", "--allow-empty", "-m", "files");
    return { ...made, plan, deps: await createTestPhaseDeps({ root: made.root, env }) };
  }

  const refusal = async (made: Awaited<ReturnType<typeof project>>) => {
    const error = await requireAppFiles(made.deps, made.plan).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(OpsCrewError);
    const { code, message, hint } = error as OpsCrewError;
    expect(code).toBe("INVALID_INPUT");
    expect(message).toContain("Nothing was changed.");
    return `${message} ${hint}`;
  };

  it("takes a file of each tool that encrypts any file", async () => {
    const files = {
      [SECRET]: sopsJson,
      "keys/app.pem": sealGitCrypt(gitCryptKey(), Buffer.from("pem")),
      "keys/app.p12.secret": openPgpMessage(),
      "keys/token.age": ageArmor("token"),
    };
    const plan = planOf(
      Object.fromEntries(Object.keys(files).map((file, at) => [file, `/app/keys/${at}`])),
    );
    const made = await project(plan, files);
    await expect(requireAppFiles(made.deps, plan)).resolves.toBeUndefined();
    expect(readAppFiles(made.deps, plan).map(({ found }) => found?.tool)).toEqual([
      "SOPS",
      "git-crypt",
      "git-secret",
      "age",
    ]);
  });

  it("refuses one that isn't there, isn't committed, or is plain, too large or cut off", async () => {
    const plan = planOf({ [SECRET]: "/app/service.json" });
    expect(await refusal(await project(plan, {}))).toContain(`${SECRET} does not exist`);

    const uncommitted = await project(plan, {});
    await mkdir(join(uncommitted.root, "config"), { recursive: true });
    await writeFile(join(uncommitted.root, SECRET), sopsJson);
    expect(await refusal(uncommitted)).toContain("isn't committed");

    expect(await refusal(await project(plan, { [SECRET]: '{"token":"plain"}' }))).toContain(
      "replace every secret that was in it",
    );
    const large = Buffer.concat([
      sealGitCrypt(gitCryptKey(), Buffer.from("x")),
      Buffer.alloc(MAX_ENCRYPTED_FILE_BYTES),
    ]);
    expect(await refusal(await project(plan, { [SECRET]: large }))).toContain("larger than 1 MiB");
    const cut = ageArmor("token").slice(0, 80);
    expect(await refusal(await project(plan, { [SECRET]: cut }))).toContain("is damaged");
  });

  it("refuses dotenvx, whose encrypted values the app could not read as a file", async () => {
    const file = ".env.app";
    const plan = planOf({ [file]: "/app/.env" });
    const made = await project(plan, { [file]: dotenvxFile([`A=${dotenvxValue("a")}`]) });
    expect(await refusal(made)).toContain(`--encrypted-env-file ${file}`);
  });

  it("names a value that somebody left plain beside the encrypted ones, not its content", async () => {
    const plan = planOf({ [SECRET]: "/app/service.json" });
    const text = JSON.stringify({ a: sopsValue("a"), key: "left-plain", sops: sopsSection() });
    const said = await refusal(await project(plan, { [SECRET]: text }));
    expect(said).toContain("plain (unencrypted) values for key");
    expect(said).not.toContain("left-plain");
  });

  it.skipIf(process.platform === "win32")("refuses a symbolic link", async () => {
    const plan = planOf({ [SECRET]: "/app/service.json" });
    const made = await project(plan, { "other.json": sopsJson });
    await mkdir(join(made.root, "config"), { recursive: true });
    await symlink("../other.json", join(made.root, SECRET));
    await made.git(made.root, "add", "-f", SECRET);
    await made.git(made.root, "commit", "-q", "-m", "link");
    expect(await refusal(made)).toContain("is a symbolic link");
  });

  it("has the runner make or get the one key that opens them all", async () => {
    const age = await project(planOf({ "token.age": "/app/token" }), {
      "token.age": ageArmor("token"),
    });
    const ask = (made: typeof age) =>
      runnerKey(made.deps, made.plan, { arch: "amd64", found: undefined, ask: {} });
    expect(await ask(age)).toEqual({ desired: { kind: "age" } });
    expect(await decryptedFileTools(age.deps, age.plan)).toEqual(["age"]);

    const env = ".env.production";
    const withSops = await project(planOf({ "token.age": "/app/token" }, env), {
      "token.age": ageArmor("token"),
      [env]: sopsDotenv({ A: sopsValue("a") }),
    });
    expect(await ask(withSops)).toEqual({
      desired: expect.objectContaining({ arch: "amd64", version: expect.any(String) }),
    });

    const mixed = await project(planOf({ "token.age": "/app/token" }, env), {
      "token.age": ageArmor("token"),
      [env]: dotenvxFile([`A=${dotenvxValue("a")}`]),
    });
    for (const run of [() => ask(mixed), () => requireKeyOpensFile(mixed.deps, mixed.plan)]) {
      await expect(run()).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: expect.stringContaining("dotenvx and age"),
      });
    }
    // Drift and status change nothing, so they leave the runner's keys as they are.
    expect(await runnerKey(mixed.deps, mixed.plan, { arch: "amd64", found: undefined })).toEqual({
      desired: { kind: "keep" },
    });
  });

  it("checks a key the user gives against every file", async () => {
    const [key, other] = [gitCryptKey(), gitCryptKey()];
    const plan = planOf({ "one.pem": "/app/one.pem", "two.pem": "/app/two.pem" });
    const env = { OPSCREW_APP_ENV_KEY_FILE: "app.key" };
    const one = sealGitCrypt(key, Buffer.from("one"));
    const good = await project(
      plan,
      { "one.pem": one, "two.pem": sealGitCrypt(key, Buffer.from("two")) },
      env,
    );
    await writeFile(join(good.root, "app.key"), key.file);
    await expect(requireKeyOpensFile(good.deps, plan)).resolves.toBeUndefined();
    const bad = await project(
      plan,
      { "one.pem": one, "two.pem": sealGitCrypt(other, Buffer.from("two")) },
      env,
    );
    await writeFile(join(bad.root, "app.key"), key.file);
    await expect(requireKeyOpensFile(bad.deps, plan)).rejects.toMatchObject({
      code: "SECRETS_KEY_REJECTED",
      message: expect.stringContaining("two.pem"),
    });
  });

  it("installs on a new server what opens them", async () => {
    const plan = planOf({ "app.p12.secret": "/app/app.p12" });
    const made = await project(plan, { "app.p12.secret": openPgpMessage() });
    expect(await firstBootPackages(made.deps, plan)).toEqual(["gnupg"]);
  });

  it("says in the design where the app reads them, and that they are plain on the server", async () => {
    const plan = planOf({ [SECRET]: "/app/service.json" });
    const made = await project(plan, { [SECRET]: sopsJson });
    const { lines, warnings } = encryptedEnvSummary(plan, {
      isPublic: true,
      appFiles: readAppFiles(made.deps, plan),
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`${SECRET} at /app/service.json`);
    expect(lines[0]).toContain("its own age key");
    expect(lines[0]).toContain("they are plain files");
    expect(warnings[0]).toContain("requires a private repository");
  });
});
