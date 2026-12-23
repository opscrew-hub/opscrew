// Feature 084 (T8407): adapt gives the Dockerfile's renderer the entrypoint of the interface the
// plan's Python runtime calls the app over, and stops when the renderer refuses it. Every runtime
// is let through the release gate, whatever the release's own gate holds.
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FakeAgentRuntime, fakeSecret } from "@opscrew/core/testing";
import {
  type AppBuild,
  type DeployPlan,
  type ProjectFacts,
  PYTHON_RUNTIMES,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { setEnabledPythonRuntimesForTests } from "@opscrew/plan-schema/testing";
import { describe, expect, it } from "vitest";
import type { CodeChange } from "../design/code-changes";
import { makeFacts, ScriptedApprovalHandler } from "../testing";
import { createTestRepo, FakeGitHub, GIT, git, makePlan, nextChanges } from "./__fixtures__/repo";
import { renderDockerFiles } from "./build-files";
import { runAdapt } from "./run";

setEnabledPythonRuntimesForTests(PYTHON_RUNTIMES);

async function repo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-python-image-"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

const python = (o: Partial<ProjectFacts>) =>
  makeFacts({ name: "api", languages: ["python"], packageManager: "pip", port: 8000, ...o });

function plan(build: Partial<AppBuild>): DeployPlan {
  const base = makePlan([]);
  return {
    ...base,
    app: {
      ...base.app,
      port: 8000,
      build: {
        builder: "generated-dockerfile",
        chosen: "auto",
        reason: "The reason.",
        runtime: { language: "python", version: "3.14" },
        probe: "python",
        ...build,
      },
    },
  };
}

/** The Dockerfile adapt renders, with the registry out of reach. */
async function dockerfile(
  facts: ProjectFacts,
  build: Partial<AppBuild>,
  root: string | undefined,
): Promise<string> {
  const fetch = async () => {
    throw new Error("offline");
  };
  const files = await renderDockerFiles({ fetch }, facts, plan(build), {
    dockerfile: true,
    warn: () => undefined,
    ...(root === undefined ? {} : { root }),
  });
  return files.find((file) => file.path === "Dockerfile")?.content ?? "";
}

const DJANGO = python({ frameworks: [{ name: "django", path: "." }] });
const DJANGO_FILES = {
  "requirements.txt": "django==5.2\n",
  "manage.py": "import django\n",
  "config/__init__.py": "",
  "config/settings.py": 'INSTALLED_APPS = []\nWSGI_APPLICATION = "config.wsgi.application"\n',
  "config/asgi.py": "application = None\n",
  "config/wsgi.py": "application = None\n",
};

describe("renderDockerFiles: a Python app's .dockerignore", () => {
  it("keeps a settings file with a package registry's token out of the image", async () => {
    const files = {
      "requirements.txt": "fastapi\n",
      "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
      "web/.npmrc": `//npm.example.com/:_authToken=${fakeSecret("generic-password", "npm")}\n`,
      "web/.yarnrc.yml": "nodeLinker: node-modules\n",
    };
    const facts = python({ frameworks: [{ name: "fastapi", path: "." }] });
    const fetch = async () => {
      throw new Error("offline");
    };
    const lines = async (root: string, build: Partial<AppBuild>) => {
      const rendered = await renderDockerFiles({ fetch }, facts, plan(build), {
        dockerfile: true,
        warn: () => undefined,
        root,
      });
      const text = rendered.find((file) => file.path === ".dockerignore")?.content ?? "";
      return text.split("\n");
    };
    for (const build of [{}, { pythonRuntime: "uvicorn" }] as Partial<AppBuild>[]) {
      const ignore = await lines(await repo(files), build);
      expect(ignore).toContain("web/.npmrc");
      const { "web/.npmrc": _, ...others } = files;
      const without = await lines(await repo(others), build);
      expect(ignore.filter((line) => !/web\/\.npmrc|registry's token/.test(line))).toEqual(without);
    }
  });
});

describe("renderDockerFiles: a Python runtime's Dockerfile (084)", () => {
  it("starts the server with the entrypoint detection finds in the repository", async () => {
    const root = await repo({
      "requirements.txt": "fastapi\n",
      "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
    });
    const facts = python({ frameworks: [{ name: "fastapi", path: "." }] });
    const text = await dockerfile(facts, { pythonRuntime: "granian", pythonWorkers: 2 }, root);
    expect(text).toContain('(pythonRuntime "granian" in opscrew/plan.yaml)');
    expect(text).toMatch(/granian .*--interface=asgi .* main:app/);
    expect(text).toContain("OPSCREW_PYTHON_FIXED_WORKERS=2");
  });

  it("gives a Django app the entrypoint of the plan's interface, never the other one", async () => {
    const root = await repo(DJANGO_FILES);
    const wsgi = await dockerfile(
      DJANGO,
      { pythonRuntime: "granian", pythonInterface: "wsgi" },
      root,
    );
    expect(wsgi).toMatch(/granian .*--interface=wsgi .* config\.wsgi:application/);
    expect(wsgi).not.toContain("config.asgi");
    // Without pythonInterface, Granian serves Django over ASGI: the ASGI application.
    const unset = await dockerfile(DJANGO, { pythonRuntime: "granian" }, root);
    expect(unset).toMatch(/granian .*--interface=asgi .* config\.asgi:application/);
    expect(unset).not.toContain("config.wsgi");
  });

  it("leaves a plan without a Python runtime as it was", async () => {
    const root = await repo(DJANGO_FILES);
    expect(await dockerfile(DJANGO, {}, root)).toBe(await dockerfile(DJANGO, {}, undefined));
  });

  it("refuses in plain words when the app has no entrypoint", async () => {
    const root = await repo({ "requirements.txt": "requests\n" });
    await expect(dockerfile(python({}), { pythonRuntime: "granian" }, root)).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("without the app's entrypoint (module:callable)"),
    });
  });
});

describe.skipIf(GIT === undefined)("runAdapt: a Python runtime's Dockerfile (084)", () => {
  const FASTAPI = python({ frameworks: [{ name: "fastapi", path: "." }], envVars: [] });
  const GRANIAN = {
    builder: "generated-dockerfile",
    chosen: "auto",
    reason: "OpsCrew has a Dockerfile for FastAPI.",
    runtime: { language: "python", version: "3.14" },
    probe: "python",
    pythonRuntime: "granian",
    pythonInterface: "asgi",
  } as const;

  /** A committed FastAPI app of `files`, planned with Granian, its Dockerfile still to write. */
  async function setup(files: Record<string, string>, kind: CodeChange["kind"] = "dockerfile") {
    const handler = new ScriptedApprovalHandler(() => true);
    const runtime = new FakeAgentRuntime({
      phases: { adapt: async () => ({ costUsd: 0, model: "none", output: { changes: [] } }) },
    });
    const changes = nextChanges().filter((change) => change.kind === kind);
    const repo = await createTestRepo({
      facts: FASTAPI,
      changes,
      files: { "requirements.txt": "fastapi\n", ...files },
      depsOptions: { approvalHandler: handler, runtime },
    });
    const before = await readArtifact("plan", repo.deps.paths.files.plan);
    await writeArtifact("plan", repo.deps.paths.files.plan, {
      ...before,
      app: { ...before.app, port: 8000, healthPath: "/", env: [], build: GRANIAN },
    });
    return { ...repo, handler, runtime };
  }

  it("stops before it touches anything when OpsCrew can't write the runtime's Dockerfile", async () => {
    // A folder Python can't import: the renderer refuses "my-api.main:app".
    const repo = await setup({
      "my-api/main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
    });
    await expect(runAdapt(repo.deps, { github: new FakeGitHub() })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        'opscrew/plan.yaml sets pythonRuntime "granian", and OpsCrew can\'t write its Dockerfile for this app: The app\'s entrypoint "my-api.main:app" is not a Python module and callable (module:callable). OpsCrew did not touch anything.',
      hint: "Run `opscrew design` again: it says what to change in the app's code. Or build the image with your own Dockerfile (app.build.builder own-dockerfile).",
    });
    // Nothing is left to the Code-change agent, and no branch is made.
    expect(repo.runtime.requests).toHaveLength(0);
    expect(repo.handler.requests).toHaveLength(0);
    expect(await git(repo.env, repo.root, "branch", "--show-current")).toBe("main");
    expect(await git(repo.env, repo.root, "status", "--porcelain", "--", "Dockerfile")).toBe("");
  });

  it("stops as early when only another file OpsCrew writes itself is pending", async () => {
    // The Dockerfile is rendered with the .dockerignore, so its refusal must come first too.
    const repo = await setup(
      { "my-api/main.py": "from fastapi import FastAPI\napp = FastAPI()\n" },
      "dockerignore",
    );
    await expect(runAdapt(repo.deps, { github: new FakeGitHub() })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/"my-api\.main:app" .* OpsCrew did not touch anything\.$/),
    });
    expect(repo.runtime.requests).toHaveLength(0);
    expect(await git(repo.env, repo.root, "branch", "--show-current")).toBe("main");
    expect(await git(repo.env, repo.root, "branch", "--list")).toBe("* main");
    expect(await git(repo.env, repo.root, "status", "--porcelain", "--", ".dockerignore")).toBe("");
  });

  it("writes the runtime's Dockerfile itself for an app the renderer takes", async () => {
    const repo = await setup({ "main.py": "from fastapi import FastAPI\napp = FastAPI()\n" });
    await runAdapt(repo.deps, { github: new FakeGitHub(), push: false });
    const dockerfile = await readFile(join(repo.root, "Dockerfile"), "utf8");
    expect(dockerfile).toContain('(pythonRuntime "granian" in opscrew/plan.yaml)');
    expect(dockerfile).toMatch(/granian .*--interface=asgi .* main:app/);
    expect(repo.runtime.requests).toHaveLength(0);
  });
});
