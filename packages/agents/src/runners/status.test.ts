import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CheckResult, FetchLike, RemoteExec } from "@opscrew/contracts";
import { findExecutable, generateAgeIdentity, resolveProjectPaths } from "@opscrew/core";
import {
  ageArmor,
  dotenvxKeyPair,
  sealDotenvx,
  sopsDotenv,
  sopsValue,
} from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { localPlan } from "../localhost/__fixtures__/computer";
import {
  createProject,
  createTestPhaseDeps,
  FakeRunnerGitHub,
  listedRunner,
  ownPlan,
  ScriptedRunner,
} from "../testing";
import { runnerChecks, runnerStatus, runnerStatusLines } from "./status";

/** What git-secret writes, as far as its form shows. */
const PGP_MESSAGE = `-----BEGIN PGP MESSAGE-----\n\n${"A".repeat(64)}\n-----END PGP MESSAGE-----\n`;

const NOW = "2026-10-22T12:00:00.000Z";

/** GitHub's runner releases: 2.338.0 on 2026-10-06, 2.337.0 on 2026-09-10, a pre-release. */
const RELEASES = [
  {
    tag_name: "v2.339.0-rc1",
    published_at: "2026-10-20T00:00:00Z",
    draft: false,
    prerelease: true,
  },
  { tag_name: "v2.338.0", published_at: "2026-10-06T00:00:00Z", draft: false, prerelease: false },
  { tag_name: "v2.337.0", published_at: "2026-09-10T00:00:00Z", draft: false, prerelease: false },
];

const releases: FetchLike = async (input) => {
  expect(String(input)).toBe("https://api.github.com/repos/actions/runner/releases?per_page=30");
  return new Response(JSON.stringify(RELEASES));
};

function withRunner(plan: DeployPlan, runner: "server" | "local"): DeployPlan {
  return DeployPlanSchema.parse({ ...plan, environment: { ...plan.environment, runner } });
}

const server = withRunner(ownPlan(), "server");
const LABEL = "opscrew-shop-prod";

async function deps(now = NOW) {
  return createTestPhaseDeps({
    fetch: releases,
    clock: { now: () => new Date(now) },
    runner: new ScriptedRunner((_command, args) => ({
      exitCode: 0,
      stdout: args.includes("get-url") ? "https://github.com/acme/shop.git\n" : "",
      stderr: "",
    })),
  });
}

const statusOf = (checks: CheckResult[], id: string) => checks.find((check) => check.id === id);

describe("runnerStatus", () => {
  it("reads the runner by its label, its version against GitHub's releases, and the repository", async () => {
    const api = new FakeRunnerGitHub();
    api.runners = [
      listedRunner(1, "server-shop-staging", "opscrew-shop-staging", { version: "2.300.0" }),
      listedRunner(2, "server-shop-prod", LABEL, { version: "2.338.0" }),
    ];
    const repository = { api, owner: "acme", repo: "shop" };
    expect(await runnerStatus(await deps(), repository, server)).toEqual({
      registered: true,
      online: true,
      version: "2.338.0",
      behind: false,
      latest: "2.338.0",
      visibility: "private",
    });
    // 2.337.0 is fine for 21 days after 2.338.0, then behind.
    api.runners = [listedRunner(2, "server-shop-prod", LABEL, { version: "2.337.0" })];
    expect((await runnerStatus(await deps(), repository, server)).behind).toBe(false);
    expect(
      (await runnerStatus(await deps("2026-10-28T12:00:00.000Z"), repository, server)).behind,
    ).toBe(true);
    api.runners = [];
    expect(await runnerStatus(await deps(), repository, server)).toEqual({
      registered: false,
      visibility: "private",
    });
  });
});

describe("runnerChecks", () => {
  it("is empty for a deploy job on GitHub's machines", async () => {
    const api = new FakeRunnerGitHub();
    expect(await runnerChecks(await deps(), ownPlan(), { runnerGitHub: api })).toEqual([]);
    expect(api.calls).toEqual([]);
  });

  it("warns about an offline runner and one over 21 days behind a release", async () => {
    const api = new FakeRunnerGitHub();
    api.runners = [
      listedRunner(2, "server-shop-prod", LABEL, { status: "offline", version: "2.337.0" }),
    ];
    const checks = await runnerChecks(await deps("2026-10-28T12:00:00.000Z"), server, {
      runnerGitHub: api,
    });
    expect(statusOf(checks, "runner-online")).toMatchObject({ status: "warn", severity: "medium" });
    expect(statusOf(checks, "runner-version")).toMatchObject({
      status: "warn",
      severity: "medium",
    });
    expect(statusOf(checks, "runner-version")?.message).toContain("2.337.0");
    expect(statusOf(checks, "runner-public-repository")).toBeUndefined();

    api.runners = [listedRunner(2, "server-shop-prod", LABEL)];
    const healthy = await runnerChecks(await deps(), server, { runnerGitHub: api });
    expect(healthy.map((check) => `${check.id} ${check.status}`)).toEqual(["runner-online pass"]);
  });

  it("fails as high for a public repository whose outside contributors' runs need no approval", async () => {
    const api = new FakeRunnerGitHub();
    api.visibility = "public";
    api.runners = [listedRunner(2, "server-shop-prod", LABEL)];
    const open = await runnerChecks(await deps(), server, { runnerGitHub: api });
    expect(statusOf(open, "runner-public-repository")).toMatchObject({
      status: "fail",
      severity: "high",
    });
    api.policy = "all_external_contributors";
    const approved = await runnerChecks(await deps(), server, { runnerGitHub: api });
    expect(statusOf(approved, "runner-public-repository")?.status).toBe("pass");
  });

  it("passes a local runner that is not running, and warns about a server runner GitHub does not list", async () => {
    const api = new FakeRunnerGitHub();
    const local = withRunner(localPlan({ image: "registry" }), "local");
    const [idle] = await runnerChecks(await deps(), local, { runnerGitHub: api });
    expect(idle).toMatchObject({ id: "runner-online", status: "pass" });
    expect(idle?.message).toContain("opscrew runner start --env prod");
    const [missing] = await runnerChecks(await deps(), server, { runnerGitHub: api });
    expect(missing).toMatchObject({ id: "runner-online", status: "warn" });
    expect(missing?.remediation).toContain("opscrew provision");
  });
});

describe("runnerStatusLines", () => {
  it("shows the runner's state, version and the repository's visibility", async () => {
    const api = new FakeRunnerGitHub();
    api.runners = [listedRunner(2, "server-shop-prod", LABEL, { status: "offline" })];
    expect(await runnerStatusLines(await deps(), server, { runnerGitHub: api })).toEqual([
      "Self-hosted runner (opscrew-shop-prod, on the server):",
      "  offline (check the server, then run `opscrew provision`)",
      "  version 2.338.0 (GitHub's newest: 2.338.0)",
      "  repository: private",
    ]);
    expect(await runnerStatusLines(await deps(), ownPlan(), { runnerGitHub: api })).toEqual([]);
  });

  it("shows the runner's age public key from age.pub when environment.encryptedEnvFile is set (116, L2)", async () => {
    const api = new FakeRunnerGitHub();
    api.runners = [listedRunner(2, "server-shop-prod", LABEL, { status: "online" })];
    const key = generateAgeIdentity(undefined, { postQuantum: false });
    const commands: string[] = [];
    const runnerShell: RemoteExec = {
      host: "10.0.0.1",
      run: async (command) => {
        commands.push(command);
        return { exitCode: 0, stdout: `runner.ageRecipient=${key.recipient}\n`, stderr: "" };
      },
    };
    const encryptedServer = DeployPlanSchema.parse({
      ...server,
      environment: { ...server.environment, encryptedEnvFile: ".env.production" },
    });
    const lines = await runnerStatusLines(await deps(), encryptedServer, {
      runnerGitHub: api,
      runnerShell,
    });
    // The file isn't on this computer, so nothing says what encrypted it.
    expect(lines).toContain("  encrypted values: .env.production (decrypted on the runner)");
    expect(lines).toContain(`  runner age public key: ${key.recipient}`);
    expect(lines.join("\n")).not.toContain(key.identity);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("/srv/runners/shop/.sops/age.pub");
    expect(commands[0]).not.toContain("age.key");
  });
});

describe("a runner on a runner machine", () => {
  const machine = DeployPlanSchema.parse({
    ...ownPlan(),
    environment: { runner: "host", runnerHost: { name: "home", arch: "amd64" } },
  });

  it("is named as the runner machine's in status and secure", async () => {
    const api = new FakeRunnerGitHub();
    api.visibility = "public";
    api.runners = [listedRunner(2, "1a2b3c4d-shop-prod", LABEL, { status: "offline" })];
    expect(await runnerStatusLines(await deps(), machine, { runnerGitHub: api })).toEqual([
      "Self-hosted runner (opscrew-shop-prod, on the runner machine home):",
      "  offline (check the runner machine home, then run `opscrew provision`)",
      "  version 2.338.0 (GitHub's newest: 2.338.0)",
      "  repository: public, and outside contributors' workflow runs need no approval: run `opscrew provision` to require it",
    ]);
    const checks = await runnerChecks(await deps(), machine, { runnerGitHub: api });
    expect(statusOf(checks, "runner-online")).toMatchObject({
      status: "warn",
      message:
        "GitHub lists the runner on the runner machine home as offline, so the environment's deploy jobs wait.",
      remediation:
        "Check that the runner machine home is up, then run `opscrew provision`, which starts it again.",
    });
    expect(statusOf(checks, "runner-public-repository")?.message).toContain(
      "could run its own code on the runner machine home.",
    );
  });

  it("names --env prod in its commands while the app has other environments", async () => {
    const d = await deps();
    await writeArtifact("plan", d.paths.files.plan, machine);
    const staging = resolveProjectPaths(d.paths.root, { env: d.env, environment: "staging" });
    await writeArtifact(
      "plan",
      staging.files.plan,
      DeployPlanSchema.parse({
        ...machine,
        app: { ...machine.app, name: "shop-staging" },
        environment: { ...machine.environment, name: "staging" },
      }),
    );
    const [missing] = await runnerChecks(d, machine, { runnerGitHub: new FakeRunnerGitHub() });
    expect(missing?.remediation).toBe(
      "Run `opscrew provision --env prod`, which installs it again.",
    );
  });
});

describe.skipIf(!findExecutable("git"))("the encrypted files and their key in status (127)", () => {
  /** The lines and checks of an environment whose repository has `files`, encrypted. */
  async function statusOfFiles(
    environment: object,
    files: Record<string, string | Buffer>,
    answer: string,
    visibility: "private" | "public" = "private",
  ) {
    const plan = DeployPlanSchema.parse({
      ...server,
      environment: { ...server.environment, ...environment },
    });
    const made = await createProject(plan);
    for (const [file, content] of Object.entries(files)) {
      await mkdir(dirname(join(made.root, file)), { recursive: true });
      await writeFile(join(made.root, file), content);
      await made.git(made.root, "add", "-f", file);
    }
    await made.git(made.root, "commit", "-q", "-m", "files");
    const api = new FakeRunnerGitHub();
    api.visibility = visibility;
    api.runners = [listedRunner(2, "server-shop-prod", LABEL, { status: "online" })];
    const commands: string[] = [];
    const runnerShell: RemoteExec = {
      host: "10.0.0.1",
      run: async (command) => {
        commands.push(command);
        return { exitCode: 0, stdout: answer, stderr: "" };
      },
    };
    const phase = {
      ...(await deps()),
      paths: (await createTestPhaseDeps({ root: made.root })).paths,
    };
    return {
      lines: await runnerStatusLines(phase, plan, { runnerGitHub: api, runnerShell }),
      checks: await runnerChecks(phase, plan, { runnerGitHub: api }),
      commands,
    };
  }

  it("shows the GnuPG key a runner made, and the commands that open the file to it", async () => {
    const fingerprint = "0123456789ABCDEF0123456789ABCDEF01234567";
    const email = "opscrew-runner-0a1b2c3d@shop-prod.invalid";
    const block = [
      "-----BEGIN PGP PUBLIC KEY BLOCK-----",
      "",
      Buffer.from("the public half").toString("base64"),
      "-----END PGP PUBLIC KEY BLOCK-----",
    ];
    const answer = `runner.gpgKey=${fingerprint} ${email} ${Buffer.from(block.join("\n")).toString("base64")}\n`;
    const { lines, commands } = await statusOfFiles(
      { encryptedEnvFile: ".env.secret" },
      { ".env.secret": PGP_MESSAGE },
      answer,
    );
    const at = lines.indexOf(`  runner GnuPG public key (${email}, fingerprint ${fingerprint}):`);
    expect(lines.slice(at + 1, at + 1 + block.length)).toEqual(block);
    expect(lines[at + 1 + block.length]).toBe(
      `  if it can't open .env.secret yet: import its public key with \`gpg --import\`, then run \`git secret tell ${email}\` and \`git secret hide\`, which writes .env.secret again.`,
    );
    expect(lines.join("\n")).toContain(
      "encrypted values: .env.secret (git-secret, decrypted on the runner; change them in .env after `git secret reveal`, then run `git secret hide`)",
    );
    expect(commands.join("\n")).not.toContain("private-keys");
  });

  it("names each file the app reads with its tool, and how every one gets open to the age key", async () => {
    const { recipient } = generateAgeIdentity(undefined, { postQuantum: false });
    const { lines } = await statusOfFiles(
      {
        encryptedEnvFile: ".env.production",
        encryptedFiles: [{ file: "keys/app.p12.age", mountPath: "/run/secrets/app.p12" }],
      },
      {
        ".env.production": sopsDotenv({ A: sopsValue("a") }),
        "keys/app.p12.age": ageArmor("p12"),
      },
      `runner.ageRecipient=${recipient}\n`,
    );
    expect(lines).toContain(
      "  encrypted values: .env.production (SOPS, decrypted on the runner; change them with `sops edit .env.production`)",
    );
    expect(lines).toContain(
      "  encrypted file: keys/app.p12.age, which the app reads at /run/secrets/app.p12 (age, decrypted on the runner)",
    );
    expect(lines).toContain(`  runner age public key: ${recipient}`);
    expect(lines).toContain(
      "  if it can't open .env.production yet: add its public key to .sops.yaml and run `sops updatekeys .env.production`. Do it for keys/app.p12.age too, each the way its tool does.",
    );
  });

  it("says that a shared key is a copy, without reading it, and what a public repository risks", async () => {
    const { privateKey, publicKey } = dotenvxKeyPair();
    const { lines, checks, commands } = await statusOfFiles(
      { encryptedEnvFile: ".env.production" },
      {
        ".env.production": `DOTENV_PUBLIC_KEY_PRODUCTION="${publicKey}"\nA="${sealDotenvx(privateKey, "a")}"\n`,
      },
      "",
      "public",
    );
    expect(lines).toContain(
      "  the runner opens it with a copy of the dotenvx private key, which you gave `opscrew provision`",
    );
    expect(lines.join("\n")).not.toContain("sops");
    expect(commands).toEqual([]);
    const finding = statusOf(checks, "runner-public-repository");
    expect(finding).toMatchObject({ status: "fail", severity: "high" });
    expect(finding?.message).toContain("could read its copy of the dotenvx private key");
    expect(finding?.remediation).toContain("dotenvx encrypt -f .env.production");
  });

  it("fails a repository that isn't private for the files the app reads alone", async () => {
    const { lines, checks } = await statusOfFiles(
      { encryptedFiles: [{ file: "app.age", mountPath: "/run/secrets/app" }] },
      { "app.age": ageArmor("app") },
      "",
      "public",
    );
    const finding = statusOf(checks, "runner-public-repository");
    expect(finding).toMatchObject({ status: "fail", severity: "high" });
    expect(finding?.message).toContain("decrypts app.age on ");
    expect(finding?.remediation).toContain("clear environment.encryptedFiles");
    expect(lines.join("\n")).toContain("must be private when the runner decrypts app.age");
  });
});
