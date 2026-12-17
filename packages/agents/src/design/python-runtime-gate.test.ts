// Feature 084 (T8407) with the release gate as it is: every Python runtime passed its smoke tests on
// amd64 and arm64 (`ENABLED_PYTHON_RUNTIMES` is all of `PYTHON_RUNTIMES`), so design takes each
// and proposes one, without ever switching the plan to it. The last tests empty the gate, to keep
// what design does for a release that takes none.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { listProjectFiles } from "@opscrew/detect";
import {
  type Architecture,
  ENABLED_PYTHON_RUNTIMES,
  PYTHON_RUNTIMES,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { setEnabledPythonRuntimesForTests } from "@opscrew/plan-schema/testing";
import { describe, expect, it, vi } from "vitest";
import {
  createTestPhaseDeps,
  euCatalog,
  makeFacts,
  makeRequirements,
  type TestPhaseDeps,
} from "../testing";
import { pythonSetFlags } from "./python-runtime";
import { runDesign } from "./run";

// The walks of the repository are counted; each still runs.
vi.mock("@opscrew/detect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opscrew/detect")>();
  return { ...actual, listProjectFiles: vi.fn(actual.listProjectFiles) };
});

/** A FastAPI app that installs Granian, analyzed and interviewed. */
function fastapiApp(): Promise<TestPhaseDeps> {
  return pythonApp("fastapi", {
    "requirements.txt": "fastapi\ngranian\n",
    "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
  });
}

/** A Python app of `framework` made of `files`, analyzed and interviewed. */
async function pythonApp(
  framework: "fastapi" | "django" | "flask",
  files: Record<string, string>,
): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps();
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(deps.paths.root, name)), { recursive: true });
    await writeFile(join(deps.paths.root, name), text);
  }
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-10-11T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: makeFacts({
      name: "api",
      languages: ["python"],
      packageManager: "pip",
      port: 8000,
      frameworks: [{ name: framework, path: "." }],
    }),
    summary: "An app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
  return deps;
}

const PROPOSAL = [
  "info: The app installs Granian: OpsCrew can run it in the image it writes for that server, as a non-root user under tini, with its workers sized from the container's CPUs and memory and the requests in flight finished before it stops. To do so, run `opscrew design --set build.pythonRuntime=granian` (add `--set build.pythonWorkers=<n>` for a fixed number of workers); opscrew/plan.yaml would change:",
  "info:   + app.build.pythonRuntime: granian",
  "info:   + app.build.pythonInterface: asgi",
].join("\n");

describe("design: Python runtimes through the release gate (084)", () => {
  it("has every runtime enabled", () => {
    expect(ENABLED_PYTHON_RUNTIMES).toEqual([...PYTHON_RUNTIMES]);
  });

  it("takes --set build.pythonRuntime for every runtime", () => {
    expect(pythonSetFlags(["build.pythonRuntime=uvicorn"])).toEqual({
      settings: { pythonRuntime: "uvicorn" },
      rest: [],
    });
    for (const runtime of PYTHON_RUNTIMES) {
      expect(pythonSetFlags([`build.pythonRuntime=${runtime}`]).settings).toEqual({
        pythonRuntime: runtime,
      });
    }
  });

  it("refuses a --set build.pythonRuntime that is no runtime, naming them all", () => {
    expect(() => pythonSetFlags(["build.pythonRuntime=waitress"])).toThrow(
      '--set build.pythonRuntime=waitress: build.pythonRuntime must be one of "gunicorn", "gunicorn-uvicorn", "uvicorn", "granian", "hypercorn", "daphne".',
    );
  });

  it("proposes a runtime with its plan diff, and never switches the plan by itself", async () => {
    const deps = await fastapiApp();
    const first = await runDesign(deps, { catalog: euCatalog() });
    expect(first.plan.app.build).toMatchObject({ builder: "generated-dockerfile" });
    expect(first.plan.app.build).not.toHaveProperty("pythonRuntime");
    expect(first.plan.app.build).not.toHaveProperty("pythonInterface");
    expect(deps.reporter.text()).toContain(PROPOSAL);
    // An app designed before the gate opened: its next design proposes again, and no more.
    const again = await runDesign(deps, { catalog: euCatalog() });
    expect(again.plan.app.build).toEqual(first.plan.app.build);
    const written = await readArtifact("plan", deps.paths.files.plan);
    expect(Object.keys(written.app.build ?? {}).filter((key) => key.startsWith("python"))).toEqual(
      [],
    );
    expect(deps.reporter.text().split(PROPOSAL)).toHaveLength(3);
  });

  it.each([
    [
      "Django",
      () =>
        pythonApp("django", {
          "requirements.txt": "Django\n",
          "manage.py":
            "import os\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')\n",
          "config/__init__.py": "",
          "config/settings.py": "ROOT_URLCONF = 'config.urls'\n",
          "config/wsgi.py":
            "from django.core.wsgi import get_wsgi_application\napplication = get_wsgi_application()\n",
        }),
    ],
    [
      "Flask",
      () =>
        pythonApp("flask", {
          "requirements.txt": "flask\n",
          "app.py": "from flask import Flask\napp = Flask(__name__)\n",
        }),
    ],
  ])("never switches a %s app's plan to a runtime by itself", async (_name, app) => {
    const deps = await app();
    const first = await runDesign(deps, { catalog: euCatalog() });
    // Design proposes a runtime for the app, and leaves the plan as it was.
    expect(deps.reporter.text()).toContain("run `opscrew design --set build.pythonRuntime=");
    expect(first.plan.app.build).not.toHaveProperty("pythonRuntime");
    const again = await runDesign(deps, { catalog: euCatalog() });
    expect(again.plan.app.build).toEqual(first.plan.app.build);
    const written = await readArtifact("plan", deps.paths.files.plan);
    expect(Object.keys(written.app.build ?? {}).filter((key) => key.startsWith("python"))).toEqual(
      [],
    );
  });

  it("takes --set build.pythonRuntime=uvicorn into the plan", async () => {
    const deps = await fastapiApp();
    const result = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.pythonRuntime=uvicorn"],
    });
    expect(result.plan.app.build).toMatchObject({
      builder: "generated-dockerfile",
      pythonRuntime: "uvicorn",
      pythonInterface: "asgi",
    });
    expect((await readArtifact("plan", deps.paths.files.plan)).app.build?.pythonRuntime).toBe(
      "uvicorn",
    );
  });

  it("walks the repository once for the Dockerfile of the runtime it proposes", async () => {
    expect(await walks()).toBe((await gated(walks)) + 1);
  });
});

/** How often one design of the FastAPI app reads the repository's file list. */
async function walks(): Promise<number> {
  const deps = await fastapiApp();
  vi.mocked(listProjectFiles).mockClear();
  await runDesign(deps, { catalog: euCatalog() });
  return vi.mocked(listProjectFiles).mock.calls.length;
}

/** `run` with no runtime in the release gate, which is put back afterwards. */
async function gated<T>(run: () => T | Promise<T>): Promise<T> {
  const restore = setEnabledPythonRuntimesForTests([]);
  try {
    return await run();
  } finally {
    restore();
  }
}

describe("design: a release gate with no Python runtime in it (084)", () => {
  it("refuses --set build.pythonRuntime with the schema's reason", async () => {
    await gated(() => {
      expect(() => pythonSetFlags(["build.pythonRuntime=granian"])).toThrow(
        "--set build.pythonRuntime=granian: build.pythonRuntime can't be set yet: no Python runtime is available in this release (none has passed its smoke tests on amd64 and arm64); remove pythonRuntime, and the app builds as it does today.",
      );
    });
  });

  it("proposes no runtime, and designs a Python app as before", async () => {
    await gated(async () => {
      const deps = await fastapiApp();
      const result = await runDesign(deps, { catalog: euCatalog() });
      expect(result.plan.app.build).toMatchObject({ builder: "generated-dockerfile" });
      expect(result.plan.app.build).not.toHaveProperty("pythonRuntime");
      expect(deps.reporter.text()).not.toContain("pythonRuntime");
      await expect(
        runDesign(deps, { catalog: euCatalog(), setFlags: ["build.pythonRuntime=granian"] }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    });
  });
});
