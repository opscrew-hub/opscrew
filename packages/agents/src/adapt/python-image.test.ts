// Feature 084 (T8407): adapt gives the Dockerfile's renderer the entrypoint of the interface the
// plan's Python runtime calls the app over. The plan schema takes no Python runtime yet, so the
// tests set `pythonRuntime` on a parsed plan.
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AppBuild, DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { makeFacts } from "../testing";
import { makePlan } from "./__fixtures__/repo";
import { renderDockerFiles } from "./build-files";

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
