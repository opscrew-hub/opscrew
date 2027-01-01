// Feature 127: the key a runner opens the encrypted file with (T12703, FR-12703, FR-12706, D5).
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import { type HostPlan, hostPlanHash, type RunnerFact } from "@opscrew/connector-ssh-host";
import type { ApprovalRequest } from "@opscrew/contracts";
import { canonicalJson, findExecutable, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  ageArmor,
  dotenvxKeyPair,
  fakeSecret,
  gitCryptKey,
  sealDotenvx,
  sealGitCrypt,
  sopsDotenv,
  sopsValue,
} from "@opscrew/core/testing";
import { LOCAL_TOOLS } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runProvision } from "../provision/run";
import type { ProvisionServices } from "../provision/types";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  FakeRunnerGitHub,
  fakeSharedCloudflare,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  testPlan,
} from "../testing";
import { FakeCloudRunnerHost } from "./__fixtures__/cloud-host";
import { requireKeyOpensFile, runnerKey, runnerKeySecret } from "./keys";
import { reportRunnerSopsOutcome } from "./server";

const FILE = ".env.production";

function keyedPlan(file = FILE): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    environment: { ...base.environment, runner: "server", encryptedEnvFile: file },
  });
}

/** A file dotenvx encrypted to a new key, and that key. */
function dotenvxEnv(value = "v") {
  const { privateKey, publicKey } = dotenvxKeyPair();
  const text = `DOTENV_PUBLIC_KEY_PRODUCTION="${publicKey}"\nSTRIPE_SECRET_KEY="${sealDotenvx(privateKey, value)}"\n`;
  return { privateKey, publicKey, text };
}

const GIT = findExecutable("git") !== undefined;

describe.skipIf(!GIT)("the runner's key for the encrypted file (127, FR-12703)", () => {
  async function project(content: string | Buffer, env: Record<string, string> = {}, file = FILE) {
    const plan = keyedPlan(file);
    const made = await createProject(plan);
    await writeFile(join(made.root, file), content);
    await made.git(made.root, "add", "-f", file);
    await made.git(made.root, "commit", "-q", "-m", "values");
    const deps = await createTestPhaseDeps({ root: made.root, env });
    const ask = async (services = {}, found?: RunnerFact) =>
      runnerKey(deps, plan, { arch: "amd64", found, ask: services });
    return { ...made, plan, deps, ask };
  }

  const holding = (given: { tool: "dotenvx" | "git-crypt"; id: string; whole: boolean }[]) =>
    ({
      app: "shop",
      sops: { keyPresent: false, keyMode: null, recipient: null, sopsSha256: null, given },
    }) as unknown as RunnerFact;

  it("has the runner make its own key for SOPS, age and git-secret", async () => {
    const sops = await project(sopsDotenv({ A: sopsValue("a") }));
    expect(await sops.ask()).toEqual({
      desired: expect.objectContaining({ version: LOCAL_TOOLS.sops.version, arch: "amd64" }),
    });
    const age = await project(ageArmor("values"));
    expect(await age.ask()).toEqual({ desired: { kind: "age" } });
    const message = `-----BEGIN PGP MESSAGE-----\n\n${"A".repeat(64)}\n-----END PGP MESSAGE-----\n`;
    const gpg = await project(message, {}, ".env.production.secret");
    expect(await gpg.ask()).toEqual({ desired: { kind: "gpg" } });
  });

  it("takes a dotenvx key from the variable dotenvx reads, or from the file a variable names", async () => {
    const { privateKey, publicKey, text } = dotenvxEnv();
    const expected = {
      desired: { kind: "given", tool: "dotenvx", id: publicKey },
      secret: Buffer.from(`${privateKey}\n`).toString("base64"),
    };
    const own = await project(text, { DOTENV_PRIVATE_KEY_PRODUCTION: privateKey });
    expect(await own.ask()).toEqual(expected);
    expect(own.deps.redactor.redact(`${privateKey} ${expected.secret}`)).not.toMatch(
      new RegExp(`${privateKey}|${expected.secret}`),
    );

    const named = await project(text, { OPSCREW_APP_ENV_KEY_FILE: ".env.keys" });
    const other = dotenvxKeyPair().privateKey;
    await writeFile(
      join(named.root, ".env.keys"),
      `DOTENV_PRIVATE_KEY_DEV=${other}\nDOTENV_PRIVATE_KEY_PRODUCTION="${privateKey}"\n`,
    );
    // Only the key of this file goes to the runner.
    expect(await named.ask()).toEqual(expected);
  });

  it("takes a git-crypt key file, and checks it against what Git stores", async () => {
    const key = gitCryptKey();
    const s = await project(sealGitCrypt(key, Buffer.from("A=b\n")), {
      OPSCREW_APP_ENV_KEY_FILE: "app.key",
    });
    await writeFile(join(s.root, "app.key"), key.file);
    // `git-crypt unlock` opened it on this computer.
    await writeFile(join(s.root, FILE), "A=b\n");
    const made = await s.ask();
    expect(made?.desired).toMatchObject({ kind: "given", tool: "git-crypt" });
    await writeFile(join(s.root, "app.key"), gitCryptKey().file);
    await expect(s.ask()).rejects.toMatchObject({ code: "SECRETS_KEY_REJECTED" });
  });

  it("refuses a key that doesn't open the file, without showing it", async () => {
    const { text } = dotenvxEnv();
    const wrong = dotenvxKeyPair().privateKey;
    const s = await project(text, { DOTENV_PRIVATE_KEY_PRODUCTION: wrong });
    for (const run of [() => s.ask(), () => requireKeyOpensFile(s.deps, s.plan)]) {
      const error = await run().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(OpsCrewError);
      const { code, message, hint } = error as OpsCrewError;
      expect(code).toBe("SECRETS_KEY_REJECTED");
      expect(message).toContain("Nothing was changed.");
      expect(`${message}${hint}`).not.toContain(wrong);
    }
  });

  it("says that the change isn't committed when the key opens only the file in the folder", async () => {
    const s = await project(dotenvxEnv().text);
    const next = dotenvxEnv();
    await writeFile(join(s.root, FILE), next.text);
    s.deps.env.DOTENV_PRIVATE_KEY_PRODUCTION = next.privateKey;
    await expect(s.ask()).rejects.toMatchObject({
      hint: expect.stringContaining("commit your change first"),
    });
  });

  it("never waits at a prompt in a script, and says where the key can come from", async () => {
    const s = await project(dotenvxEnv().text);
    const asked: unknown[] = [];
    const askEncryptedKey = async (question: unknown) => {
      asked.push(question);
      return "";
    };
    await expect(s.ask({ askEncryptedKey })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringMatching(/DOTENV_PRIVATE_KEY_PRODUCTION.*OPSCREW_APP_ENV_KEY_FILE/),
    });
    expect(asked).toEqual([]);
  });

  it("asks in a terminal for the key or its file, and not for one the runner has", async () => {
    const { privateKey, publicKey, text } = dotenvxEnv();
    const s = await project(text);
    s.deps.interactive = true;
    await writeFile(join(s.root, "my.keys"), `DOTENV_PRIVATE_KEY=${privateKey}\n`);
    for (const answer of [privateKey, "my.keys", '"my.keys"']) {
      const made = await s.ask({ askEncryptedKey: async () => answer });
      expect(made?.desired).toEqual({ kind: "given", tool: "dotenvx", id: publicKey });
      expect(made?.secret).toBeDefined();
    }
    const never = {
      askEncryptedKey: async () => {
        throw new Error("asked");
      },
    };
    const there = holding([{ tool: "dotenvx", id: publicKey, whole: true }]);
    expect(await s.ask(never, there)).toEqual({
      desired: { kind: "given", tool: "dotenvx", id: publicKey },
    });
    // A copy that isn't whole, or another file's key, doesn't count.
    await expect(
      s.ask(never, holding([{ tool: "dotenvx", id: publicKey, whole: false }])),
    ).rejects.toThrow("asked");
  });

  it("doesn't repeat an answer that is neither a key file nor a key", async () => {
    const s = await project(sealGitCrypt(gitCryptKey(), Buffer.from("A=b\n")));
    s.deps.interactive = true;
    const typed = fakeSecret("generic-password", "typed-by-mistake");
    const error = await s.ask({ askEncryptedKey: async () => typed }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "INVALID_INPUT" });
    expect(JSON.stringify([(error as Error).message, (error as OpsCrewError).hint])).not.toContain(
      typed,
    );
    expect(s.deps.redactor.redact(typed)).not.toContain(typed);
  });

  it("leaves the runner's keys alone where nobody is to be asked", async () => {
    const s = await project(dotenvxEnv().text, { DOTENV_PRIVATE_KEY: "not read" });
    expect(await runnerKey(s.deps, s.plan, { arch: "amd64", found: undefined })).toEqual({
      desired: { kind: "keep" },
    });
    const age = await project(ageArmor("values"));
    expect(await runnerKey(age.deps, age.plan, { arch: "amd64", found: undefined })).toEqual({
      desired: { kind: "age" },
    });
  });

  it("stops for a missing key before the server it is for is created (T12704)", async () => {
    const { privateKey, text } = dotenvxEnv();
    const s = await project(text);
    // The server is there: its own plan says what its runner has.
    await expect(requireKeyOpensFile(s.deps, s.plan)).resolves.toBeUndefined();
    await expect(requireKeyOpensFile(s.deps, s.plan, {})).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Nothing was changed."),
    });
    // A terminal asks for it once the server runs.
    s.deps.interactive = true;
    const askEncryptedKey = async () => privateKey;
    await expect(requireKeyOpensFile(s.deps, s.plan, { askEncryptedKey })).resolves.toBeUndefined();
    // A key the runner makes itself is never missing.
    const age = await project(ageArmor("values"));
    await expect(requireKeyOpensFile(age.deps, age.plan, {})).resolves.toBeUndefined();
  });

  it("sends the key only when the plan writes one", () => {
    const key = { desired: { kind: "keep" as const }, secret: "c2VjcmV0" };
    const step = (params: Record<string, string>) => [{ id: "runner-sops", params }];
    expect(runnerKeySecret(key, step({ kind: "given" }))).toEqual({ runnerKey: "c2VjcmV0" });
    expect(runnerKeySecret(key, step({ kind: "age" }))).toEqual({});
    expect(runnerKeySecret(undefined, step({ kind: "given" }))).toEqual({});
  });
});

/** The runner's host that also keeps the keys it is given. */
class KeyedHost extends FakeCloudRunnerHost {
  constructor() {
    super();
    const install = this.apply;
    this.apply = async (remote, plan, options) => {
      const result = await install(remote, plan, options);
      const step = plan.steps.find((s) => s.id === "runner-sops" && s.state === "change");
      if (step === undefined) return result;
      const { tool, id } = step.params;
      this.facts = {
        ...this.facts,
        runners: this.facts.runners.map((runner) => ({
          ...runner,
          sops: {
            ...{ keyPresent: false, keyMode: null, recipient: null, sopsSha256: null },
            given: [
              ...(runner.sops?.given ?? []),
              { tool: tool as "dotenvx", id: String(id), whole: true },
            ],
          },
        })),
      };
      return { ...result, applied: [...result.applied, "runner-sops" as const] };
    };
  }
}

describe.skipIf(!GIT)("a provision with a shared key (127, FR-12703, D5)", () => {
  async function allFiles(dir: string): Promise<string> {
    const out: string[] = [];
    for (const entry of await readdir(dir)) {
      if (entry === ".git") continue;
      const path = join(dir, entry);
      if ((await stat(path)).isDirectory()) out.push(await allFiles(path));
      else out.push(await readFile(path, "latin1"));
    }
    return out.join("\n");
  }

  async function setup(text: string, env: Record<string, string>) {
    const project = await createProject(keyedPlan());
    await writeFile(join(project.root, FILE), text);
    await project.git(project.root, "add", "-f", FILE);
    await project.git(project.root, "commit", "-q", "-m", "values");
    await project.git(project.root, "push", "-q", "origin", "main");
    const engine = new FakeEngine();
    const host = new KeyedHost();
    const handler = new ScriptedApprovalHandler((_: ApprovalRequest) => true);
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: {
        ...process.env,
        OPSCREW_HOME: join(project.root, ".home-opscrew"),
        HCLOUD_TOKEN: fakeSecret("hcloud-token"),
        ...env,
      },
      runner: projectRunner(),
      approvalHandler: handler,
    });
    const services: ProvisionServices = {
      engine: async () => engine,
      provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
      github: new FakeGitHub(),
      tcpConnect: async () => true,
      remote: readyRemote,
      sleep: async () => undefined,
      sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
      runnerHost: host,
      runnerGitHub: new FakeRunnerGitHub(),
    };
    return { ...project, deps, engine, handler, host, services };
  }

  it("refuses a missing and a wrong key before the server is created, and writes the right one nowhere but to the runner", async () => {
    const { privateKey, publicKey, text } = dotenvxEnv();
    const wrong = dotenvxKeyPair().privateKey;
    const s = await setup(text, {});
    // A script can't be asked for it later. Without the app's secrets to store it is the same.
    for (const options of [{}, { secrets: false as const }]) {
      await expect(
        runProvision(s.deps, { ...options, services: s.services }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        hint: expect.stringContaining("DOTENV_PRIVATE_KEY_PRODUCTION"),
      });
    }
    s.deps.env.DOTENV_PRIVATE_KEY_PRODUCTION = wrong;
    await expect(runProvision(s.deps, { services: s.services })).rejects.toMatchObject({
      code: "SECRETS_KEY_REJECTED",
    });
    expect(s.engine.calls).toEqual([]);
    expect(s.engine.applied).toHaveLength(0);
    expect(s.handler.requests).toEqual([]);

    s.deps.env.DOTENV_PRIVATE_KEY_PRODUCTION = privateKey;
    await runProvision(s.deps, { services: s.services });
    const [apply] = s.host.applies;
    const secret = Buffer.from(`${privateKey}\n`).toString("base64");
    expect(apply?.options.secrets).toMatchObject({ runnerKey: secret });
    expect(apply?.plan.steps.find((step) => step.id === "runner-sops")?.params).toMatchObject({
      kind: "given",
      tool: "dotenvx",
      id: publicKey,
    });

    const plan = apply?.plan as HostPlan;
    const places = {
      "the plan and its hash's input": canonicalJson(plan),
      "the audit log": JSON.stringify(s.deps.audit.entries),
      "the approvals": JSON.stringify(s.handler.requests),
      "the printed lines": s.deps.reporter.text(),
      "every file of the project and OpsCrew's folder": await allFiles(s.root),
      "the commits": await s.git(s.root, "log", "--all", "-p", "--format=%B"),
    };
    expect(hostPlanHash(plan)).toBe(sha256Hex(places["the plan and its hash's input"]));
    for (const [place, seen] of Object.entries(places)) {
      for (const key of [privateKey, wrong]) {
        for (const form of [
          key,
          Buffer.from(key).toString("hex"),
          Buffer.from(key).toString("base64").replace(/=+$/, ""),
          Buffer.from(key, "hex").toString("base64"),
        ]) {
          expect(seen.includes(form), place).toBe(false);
        }
      }
    }
    // The saved plan is there to be searched.
    expect(places["every file of the project and OpsCrew's folder"]).toContain(publicKey);

    // The same key again changes nothing.
    await s.git(s.root, "checkout", "-q", "main");
    await s.git(s.root, "merge", "-q", "--ff-only", "opscrew/deploy-setup");
    await s.git(s.root, "push", "-q", "origin", "main");
    s.handler.requests.length = 0;
    await runProvision(s.deps, { services: s.services });
    expect(s.host.applies).toHaveLength(1);
    expect(s.handler.requests.map(({ kind }) => kind)).not.toContain("host-apply");
  });
});

describe("what OpsCrew says of a runner's key (127, FR-12703, FR-12706)", () => {
  const said = (
    outcome: Parameters<typeof reportRunnerSopsOutcome>[1],
    file: string | undefined = FILE,
    plan = keyedPlan(),
  ) => {
    const lines: string[] = [];
    const push = (line: string) => lines.push(line);
    reportRunnerSopsOutcome(
      { reporter: { step: push, info: push, warn: push, error: push, success: push } },
      outcome,
      file === undefined ? undefined : plan,
    );
    return lines.join("\n");
  };

  it("prints a made key's public half and the command that adds it", () => {
    const publicKey =
      "-----BEGIN PGP PUBLIC KEY BLOCK-----\n\nabc\n-----END PGP PUBLIC KEY BLOCK-----";
    const email = "opscrew-runner-0a1b2c3d@shop.invalid";
    const gpg = said({
      runnerGpgKeys: { shop: { fingerprint: "A".repeat(40), email, publicKey } },
    });
    expect(gpg).toContain(publicKey);
    expect(gpg).toContain(`git secret tell ${email}`);

    const recipient = `age1${"q".repeat(58)}`;
    const plan = {
      steps: [{ id: "runner-sops", params: { app: "shop", kind: "age" } }],
    } as unknown as HostPlan;
    const age = said({ plan, runnerAgeRecipients: { shop: recipient } });
    expect(age).toContain(recipient);
    expect(age).toContain(`Encrypt ${FILE} again`);
    expect(age).not.toContain("sops");
  });

  it("says for each removed key how to close the file to it and to replace the values", () => {
    const email = "opscrew-runner-0a1b2c3d@shop.invalid";
    const text = said({
      removedRunnerKeys: {
        shop: [
          { kind: "age", id: `age1${"q".repeat(58)}` },
          { kind: "gpg", id: "A".repeat(40), email },
          { kind: "given", tool: "dotenvx", id: `02${"b".repeat(64)}` },
        ],
      },
    });
    expect(text).toContain(`git secret removeperson ${email}`);
    expect(text).toContain("only encrypting the file again with a new one replaces it");
    expect(text.match(/Then replace every value it could open\./g)).toHaveLength(3);
  });

  it("names the folder of the app's plain files once the plan has none and the key went (D8)", () => {
    const id = `age1${"q".repeat(58)}`;
    const folder = "/srv/apps/shop/.files";
    for (const removed of [
      { removedRunnerKeys: { shop: [{ kind: "age" as const, id }] } },
      { removedRunnerAgeRecipients: { shop: id } },
    ]) {
      const text = said(removed);
      expect(text.split(folder)).toHaveLength(2);
      expect(text).toContain("delete that folder on each server");
      // The app still reads such files, or its folder goes with the app.
      const plan = keyedPlan();
      const encryptedFiles = [{ file: "config/a.enc.json", mountPath: "/app/a.json" }];
      Object.assign(plan.environment ?? {}, { encryptedFiles });
      expect(said(removed, FILE, plan)).not.toContain(folder);
      const teardown = { purpose: "teardown", steps: [] } as unknown as HostPlan;
      expect(said({ ...removed, plan: teardown })).not.toContain(folder);
    }
    // No key of this app went.
    expect(said({ removedRunnerAgeRecipients: { other: id } })).not.toContain(".files");
    expect(said({ runnerAgeRecipients: { shop: id } })).not.toContain(".files");
  });
});
