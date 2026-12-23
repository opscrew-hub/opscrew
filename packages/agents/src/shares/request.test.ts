import { mkdtemp, readdir, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type ProjectPaths, RunReportJoinRequestSchema } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type Architecture,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import { repositoryUrl, runnerPlace } from "../runners";
import { recordOwnServer } from "../shared/server-record";
import {
  createTestPhaseDeps,
  ED25519,
  ED25519_FINGERPRINT,
  ScriptedRunner,
  SERVER_IPV4,
  type SharedServerProject,
  sharedServerProject,
  staticSpaFacts,
  testPlan,
} from "../testing";
import { exportFacts } from "./facts";
import { type JoinRequest, joinRequest, writeRequestFile } from "./request";

type Refusal = { code: string; message: string; hint?: string };

/** The `ssh-ed25519 <base64>` the report's schema takes for `publicKey`. */
const PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,3}$/;

const ORIGIN = "https://github.com/example/inventory.git";

/** `runner`, with the second app's `origin` remote at `origin` ("": it has none). */
function withOrigin(runner: PhaseDeps["runner"], origin = ORIGIN): ScriptedRunner {
  return new ScriptedRunner(async (command, args, options) =>
    command === "git" && args.includes("get-url")
      ? { exitCode: origin === "" ? 2 : 0, stdout: `${origin}\n`, stderr: "" }
      : runner.run(command, args, options),
  );
}

/** What detection found in the second app's project (a static site named `landing`). */
async function writeArchitecture(paths: ProjectPaths): Promise<void> {
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-11-19T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: staticSpaFacts(),
    summary: "A test app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", paths.files.architecture, architecture);
}

/** The second app of `project`, its remote at `origin`, as detection left it before design. */
async function secondApp(project: SharedServerProject, origin = ORIGIN): Promise<PhaseDeps> {
  const deps = { ...project.deps, runner: withOrigin(project.deps.runner, origin) };
  await writeArchitecture(deps.paths);
  return deps;
}

/** The second app of `project`, which knows the first app only by the server's facts. */
async function withFacts(project: SharedServerProject, app?: string) {
  const exported = await exportFacts({ ...project.deps, paths: project.first });
  const facts = app === undefined ? exported : { ...exported, app };
  // A second app with the server's facts is joined from the start, its host key pinned.
  await recordOwnServer(project.deps.paths, {
    ...project.own,
    shares: { facts },
    hostKey: ED25519_FINGERPRINT,
    joined: true,
  });
  return facts;
}

/** The second app's deploy key's public half as written on this computer, without its comment. */
async function publicKeyOf(paths: ProjectPaths): Promise<string> {
  const line = (await readFile(paths.files.deployKeyPub, "utf8")).trim();
  expect(line).toMatch(/^ssh-ed25519 \S+ opscrew-deploy@/);
  return line.split(" ").slice(0, 2).join(" ");
}

describe("joinRequest", () => {
  it("refuses an app with no own.shares, before making its deploy key", async () => {
    const deps = await createTestPhaseDeps();
    deps.runner = withOrigin(deps.runner);
    await writeArchitecture(deps.paths);
    const error = await joinRequest(deps).then(
      () => undefined,
      (thrown: unknown) => thrown as Refusal,
    );
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("does not run on the server of another app"),
    });
    expect(error?.message).toMatch(/Nothing was changed\.$/);
    expect(error?.hint).toContain("opscrew shares export");
    await expect(stat(deps.paths.files.deployKeyPub)).rejects.toThrow();
  });

  it("returns the request from the server's facts, with the app's own deploy key, type and key only", async () => {
    const project = await sharedServerProject();
    const facts = await withFacts(project);
    const deps = await secondApp(project);

    const request = await joinRequest(deps);
    const publicKey = await publicKeyOf(deps.paths);
    expect(request).toEqual({
      schemaVersion: 1,
      kind: "opscrew-join-request",
      app: "landing",
      environment: "prod",
      repository: "example/inventory",
      publicKey,
      first: { environment: "prod", name: facts.plan.app.name },
    } satisfies JoinRequest);
    expect(request.publicKey).toMatch(PUBLIC_KEY);

    // A second run reuses the key it made.
    expect(await joinRequest(deps)).toEqual(request);
    expect(await publicKeyOf(deps.paths)).toBe(publicKey);
  });

  it("names the first app's key from the server's facts", async () => {
    const project = await sharedServerProject();
    const facts = await withFacts(project, "api");
    const request = await joinRequest(await secondApp(project));
    expect(request.first).toEqual({ app: "api", environment: "prod", name: facts.plan.app.name });
  });

  it("names the first app from its folder", async () => {
    const project = await sharedServerProject();
    const first = await readArtifact("plan", project.first.files.plan);
    const request = await joinRequest(await secondApp(project));
    expect(request.first).toEqual({ environment: "prod", name: first.app.name });
    expect(request.app).toBe("landing");
  });

  it("names the app as its plan does once it was designed", async () => {
    const project = await sharedServerProject();
    await withFacts(project);
    const deps = await secondApp(project);
    const base = testPlan();
    const plan = DeployPlanSchema.parse({ ...base, app: { ...base.app, name: "inventory" } });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    expect((await joinRequest(deps)).app).toBe("inventory");
  });

  it("holds no secret of the fixture and no address", async () => {
    for (const route of ["facts", "folder"] as const) {
      const project = await sharedServerProject();
      if (route === "facts") await withFacts(project);
      const deps = await secondApp(project);
      const text = JSON.stringify(await joinRequest(deps));
      const ownPrivate = await readFile(deps.paths.files.deployKey, "utf8");
      for (const leak of [
        project.firstKey,
        ownPrivate.trim(),
        project.first.files.deployKey,
        deps.paths.files.deployKey,
        SERVER_IPV4,
        ED25519,
      ]) {
        expect(text).not.toContain(leak);
      }
    }
  });
});

describe("joinRequest with origin on any Git host (102)", () => {
  const token = fakeSecret("gitlab-token");
  /** The host of the user's own instance, with the port its https address has. */
  const own = "git.example.com:8443";

  it.each<[string, string, Record<string, string>]>([
    ["Example/inventory", "https://github.com/Example/inventory", {}],
    ["example/inventory", `https://oauth2:${token}@github.com/example/inventory.git`, {}],
    ["example/inventory", "git@github.com:example/inventory.git", {}],
    ["https://gitlab.com/example/inventory", "https://gitlab.com/example/inventory.git", {}],
    [
      "https://gitlab.com/example/games/inventory",
      `https://oauth2:${token}@gitlab.com/example/games/inventory.git`,
      {},
    ],
    [
      "https://gitlab.com/example/games/inventory",
      "git@gitlab.com:example/games/inventory.git",
      {},
    ],
    [
      `https://${own}/Example/inventory`,
      `https://${token}@${own}/Example/inventory.git`,
      { GITLAB_HOST: own },
    ],
    [
      `https://${own}/example/inventory`,
      "ssh://git@git.example.com:2222/example/inventory.git",
      { GITEA_HOST: own },
    ],
    [
      `https://${own}/example/inventory`,
      `https://ana:${token}@${own}/example/inventory`,
      { FORGEJO_HOST: own },
    ],
    [
      "https://codeberg.org/example/inventory",
      `https://ana:${token}@codeberg.org/example/inventory.git`,
      {},
    ],
    [
      "https://bitbucket.org/example/inventory",
      `https://x-token-auth:${token}@bitbucket.org/example/inventory.git`,
      {},
    ],
    [
      "https://dev.azure.com/example/web/inventory",
      `https://ana:${token}@dev.azure.com/example/web/_git/inventory`,
      {},
    ],
    [
      "https://dev.azure.com/example/My%20Project/My%20Repo",
      `https://ana:${token}@dev.azure.com/example/My%20Project/_git/My%20Repo`,
      {},
    ],
    [
      "https://dev.azure.com/example/My%20Project/My%20Repo",
      "git@ssh.dev.azure.com:v3/example/My%20Project/My%20Repo",
      {},
    ],
    [
      "https://dev.azure.com/example/web/Caf%C3%A9",
      "https://example.visualstudio.com/web/_git/Caf%C3%A9",
      {},
    ],
    [
      "https://dev.azure.com/example/web/Caf%C3%A9",
      "git@ssh.dev.azure.com:v3/example/web/Caf%c3%a9",
      {},
    ],
  ])("names it %s, as its provision records it", async (repository, origin, env) => {
    const project = await sharedServerProject();
    await withFacts(project);
    const second = await secondApp(project, origin);
    const deps = { ...second, env: { ...second.env, ...env } };
    const request = await joinRequest(deps);
    expect(request.repository).toBe(repository);
    // The host record's repository comes from the same reader.
    const recorded = repositoryUrl(await runnerPlace(deps));
    expect(recorded).toBe(
      repository.startsWith("https://") ? repository : `https://github.com/${repository}`,
    );
    expect(RunReportJoinRequestSchema.parse(request)).toEqual(request);
    const said = [JSON.stringify(request), project.deps.reporter.text()].join("\n");
    expect(said).not.toContain(token);
  });

  it.each([
    ["a token after its path", `https://gitlab.com/example/inventory?private_token=${token}`],
    ["a token after GitHub's path", `https://github.com/example/inventory?token=${token}`],
    ["a password with an @ in it", `https://ana:x@${token}@my.gitlab.com/example/inventory.git`],
    ["an escaped backslash in a name", "https://dev.azure.com/example/web/_git/inventory%5Cx"],
    ["an escaped line break in a name", "https://dev.azure.com/example/web/_git/inventory%0Ax"],
    ["an escaped quote in a name", "https://dev.azure.com/example/web/_git/inventory%27"],
    ["an escaped percent sign", "https://dev.azure.com/example/My%2520Project/_git/inventory"],
    ["brackets in a name", "https://dev.azure.com/example/web%20(old)/_git/inventory"],
    ["a space at a name's end", "https://dev.azure.com/example/web%20/_git/inventory"],
  ])(
    "refuses an origin with %s, before making the deploy key, and never repeats it",
    async (_, origin) => {
      const project = await sharedServerProject();
      await withFacts(project);
      const deps = await secondApp(project, origin);
      const error = await joinRequest(deps).then(
        () => undefined,
        (thrown: unknown) => thrown as Refusal,
      );
      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(/origin.*Nothing was changed\.$/),
        hint: expect.stringContaining("git remote set-url origin"),
      });
      const said = `${JSON.stringify(error)}\n${error?.message}\n${error?.hint}\n${project.deps.reporter.text()}`;
      expect(said.toLowerCase()).not.toContain(token.toLowerCase());
      await expect(stat(deps.paths.files.deployKeyPub)).rejects.toThrow();
    },
  );

  it.each([
    ["no origin", ""],
    ["an origin on a host OpsCrew doesn't know", `https://ana:${token}@code.example.org/a/b.git`],
  ])("refuses %s naming every platform, before making the deploy key", async (_, origin) => {
    const project = await sharedServerProject();
    await withFacts(project);
    const deps = await secondApp(project, origin);
    const error = await joinRequest(deps).then(
      () => undefined,
      (thrown: unknown) => thrown as Refusal,
    );
    expect(error?.code).toBe("PHASE_PRECONDITION");
    for (const name of ["GitHub", "GitLab", "Forgejo", "Gitea", "Bitbucket", "Azure DevOps"]) {
      expect(error?.message).toContain(name);
    }
    expect(`${error?.message}${error?.hint}`).not.toContain(token);
    await expect(stat(deps.paths.files.deployKeyPub)).rejects.toThrow();
  });
});

describe("writeRequestFile", () => {
  const request: JoinRequest = {
    schemaVersion: 1,
    kind: "opscrew-join-request",
    app: "inventory",
    environment: "prod",
    repository: "example/inventory",
    publicKey: `ssh-ed25519 ${ED25519}`,
    first: { environment: "prod", name: "shop" },
  };

  it("writes the request outside the repository folder, mode 0600", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-request-repo-"));
    const out = await mkdtemp(join(tmpdir(), "opscrew-request-out-"));
    const file = join(out, "inventory.request.json");
    expect(await writeRequestFile({ root }, file, request)).toBe(file);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(request);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    // A relative path is taken from the repository folder, and may leave it.
    const relative = join("..", basename(out), "relative.request.json");
    expect(await writeRequestFile({ root }, relative, request)).toBe(
      join(out, "relative.request.json"),
    );
    expect(await readdir(root)).toEqual([]);
  });

  it.each([
    ["a file in it", (root: string) => join(root, "request.json")],
    ["a file in a folder of it", (root: string) => join(root, "opscrew", "request.json")],
    ["a relative file", () => "request.json"],
    ["the folder itself", (root: string) => root],
  ])("refuses %s inside the repository folder, writing nothing", async (_, path) => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-request-repo-"));
    const error = await writeRequestFile({ root }, path(root), request).then(
      () => undefined,
      (thrown: unknown) => thrown as Refusal,
    );
    expect(error).toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("inside the repository folder"),
    });
    expect(error?.message).toMatch(/Nothing was changed\.$/);
    expect(error?.hint).toMatch(/outside the repository folder/);
    expect(await readdir(root)).toEqual([]);
  });
});
