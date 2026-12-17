// Feature 084 (T8407): `opscrew design` for a Python app with a Python runtime: --set build.python*,
// the settings kept from plan.yaml, the proposal, the notes and the check of the app's own files.
// Every runtime is let through the release gate; python-runtime-gate.test.ts runs with the
// release's own.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type Architecture,
  type ProjectFacts,
  PYTHON_RUNTIMES,
  writeArtifact,
} from "@opscrew/plan-schema";
import { setEnabledPythonRuntimesForTests } from "@opscrew/plan-schema/testing";
import { describe, expect, it } from "vitest";
import { plannedPythonDockerfile } from "../adapt/build-files";
import {
  createTestPhaseDeps,
  euCatalog,
  makeFacts,
  makeRequirements,
  type TestPhaseDeps,
} from "../testing";
import { runDesign } from "./run";

setEnabledPythonRuntimesForTests(PYTHON_RUNTIMES);

/** A repository of `files`, analyzed as `facts`. */
async function setup(facts: ProjectFacts, files: Record<string, string>): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps();
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(deps.paths.root, path)), { recursive: true });
    await writeFile(join(deps.paths.root, path), text);
  }
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-10-11T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts,
    summary: "An app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
  return deps;
}

const python = (o: Partial<ProjectFacts> = {}) =>
  makeFacts({ name: "api", languages: ["python"], packageManager: "pip", port: 8000, ...o });
const fastapi = () => python({ frameworks: [{ name: "fastapi", path: "." }] });
const django = () => python({ frameworks: [{ name: "django", path: "." }] });

const FASTAPI_FILES = {
  "requirements.txt": "fastapi==0.115.0\ngranian==2.8.5\n",
  "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
};

/** Django settings that pass the check. */
const SETTINGS =
  'import os\nINSTALLED_APPS = []\nSECRET_KEY = os.environ["DJANGO_SECRET_KEY"]\nWSGI_APPLICATION = "config.wsgi.application"\n';
const djangoFiles = (settings: string) => ({
  "requirements.txt": "django==5.2\n",
  "manage.py": "import django\n",
  "config/__init__.py": "",
  "config/settings.py": settings,
  "config/asgi.py": "application = None\n",
  "config/wsgi.py": "application = None\n",
});

describe("design: Python runtimes (084)", () => {
  it("serves the app with the runtime and workers --set names, and keeps them", async () => {
    const deps = await setup(fastapi(), FASTAPI_FILES);
    const first = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.pythonRuntime=granian", "build.pythonWorkers=2"],
    });
    expect(first.plan.app.build).toMatchObject({
      builder: "generated-dockerfile",
      chosen: "auto",
      probe: "python",
      pythonRuntime: "granian",
      pythonInterface: "asgi",
      pythonWorkers: 2,
    });

    // plan.yaml keeps them: the next design without --set changes nothing.
    const again = await runDesign(deps, { catalog: euCatalog() });
    expect(again.plan.app.build).toEqual(first.plan.app.build);
    expect(deps.reporter.text()).not.toContain("The Python build changes");

    // A change is said with its plan diff.
    const changed = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.pythonWorkers=3"],
    });
    expect(changed.plan.app.build?.pythonWorkers).toBe(3);
    expect(deps.reporter.text()).toContain(
      "info: The Python build changes in opscrew/plan.yaml:\ninfo:   app.build.pythonWorkers: 2 → 3",
    );
  });

  it("proposes the server the app installs with its plan diff, and changes nothing by itself", async () => {
    const deps = await setup(fastapi(), FASTAPI_FILES);
    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.app.build?.builder).toBe("generated-dockerfile");
    expect(result.plan.app.build).not.toHaveProperty("pythonRuntime");
    expect(result.plan.app.build).not.toHaveProperty("pythonInterface");
    expect(deps.reporter.text()).toContain(
      [
        "info: The app installs Granian: OpsCrew can run it in the image it writes for that server, as a non-root user under tini, with its workers sized from the container's CPUs and memory and the requests in flight finished before it stops. To do so, run `opscrew design --set build.pythonRuntime=granian` (add `--set build.pythonWorkers=<n>` for a fixed number of workers); opscrew/plan.yaml would change:",
        "info:   + app.build.pythonRuntime: granian",
        "info:   + app.build.pythonInterface: asgi",
      ].join("\n"),
    );
  });

  it("does not take a server only another requirements file lists for installed", async () => {
    const deps = await setup(fastapi(), {
      ...FASTAPI_FILES,
      "requirements.txt": "fastapi==0.115.0\n",
      "requirements-prod.txt": "granian==2.8.5\n",
    });
    await runDesign(deps, { catalog: euCatalog() });
    expect(deps.reporter.text()).not.toContain("installs Granian");
    expect(deps.reporter.text()).toContain("info:   + app.build.pythonRuntime: uvicorn");
  });

  it("warns when the workers' budget is more than the app's memory", async () => {
    const deps = await setup(fastapi(), FASTAPI_FILES);
    const result = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.pythonRuntime=granian", "build.pythonWorkers=16"],
    });
    const memoryMb = result.plan.app.memoryMb;
    expect(result.warnings.join("\n")).toContain(
      `16 Python workers at 64 MiB each, plus 64 MiB for the server, need 1088 MiB, more than the ${memoryMb} MiB the container has`,
    );
  });

  it("notes that Hypercorn runs one worker, and proposes Granian or Uvicorn for more", async () => {
    const deps = await setup(fastapi(), FASTAPI_FILES);
    await runDesign(deps, { catalog: euCatalog(), setFlags: ["build.pythonRuntime=hypercorn"] });
    expect(deps.reporter.text()).toContain(
      "info: Hypercorn runs one worker in OpsCrew's image: with more, the Hypercorn release OpsCrew pins loses the requests in flight when the app stops. For more workers, choose Granian or Uvicorn:",
    );
  });

  it("refuses a high finding of the app's own settings before plan.yaml is written", async () => {
    const deps = await setup(
      django(),
      djangoFiles('INSTALLED_APPS = []\nSECRET_KEY = "written-in-the-settings"\nDEBUG = True\n'),
    );
    // Without a Python runtime the app designs as it did before 084.
    await runDesign(deps, { catalog: euCatalog() });
    const before = await readFile(deps.paths.files.plan, "utf8");
    await expect(
      runDesign(deps, { catalog: euCatalog(), setFlags: ["build.pythonRuntime=gunicorn"] }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringMatching(
        /^OpsCrew can't plan pythonRuntime "gunicorn" for this app: its check of the app's Python settings found 2 problems that would put production at risk\. Nothing was written\.\n- Django's SECRET_KEY is written in the settings \(config\/settings\.py:2\): .*\n- Django DEBUG is on \(config\/settings\.py:3\): /,
      ),
      hint: "Make those changes in the app's code, then run `opscrew design` again.",
    });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("shows a medium finding and plans the runtime", async () => {
    const deps = await setup(
      django(),
      djangoFiles(`${SETTINGS}SECURE_PROXY_SSL_HEADER = ("HTTP_X_SCHEME", "https")\n`),
    );
    const result = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.pythonRuntime=gunicorn"],
    });
    expect(result.plan.app.build).toMatchObject({
      pythonRuntime: "gunicorn",
      pythonInterface: "wsgi",
    });
    expect(result.warnings.join("\n")).toContain(
      "Django takes the request's scheme from a header any client can send (config/settings.py:5)",
    );
  });

  it("says when the Dockerfile in the repository was written for other Python settings", async () => {
    const deps = await setup(fastapi(), FASTAPI_FILES);
    await runDesign(deps, { catalog: euCatalog() });
    // The Dockerfile adapt wrote before the plan had a Python runtime.
    await writeFile(join(deps.paths.root, "Dockerfile"), "FROM python:3.14-slim\n");
    const result = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.pythonRuntime=granian"],
    });
    expect(result.warnings.join("\n")).toContain(
      "Dockerfile was written for other Python settings than the plan's: app.build.pythonRuntime (not set in the Dockerfile, granian in the plan). `opscrew adapt` leaves a Dockerfile that exists as it is, so the image would not run as the plan says. Delete Dockerfile, then run `opscrew analyze`, `opscrew design` and `opscrew adapt`: adapt writes the Dockerfile for the plan.",
    );
  });

  it("names the tuning setting the Dockerfile lacks, on the run that changes it and on every run after", async () => {
    const deps = await setup(fastapi(), FASTAPI_FILES);
    const first = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.pythonRuntime=granian"],
    });
    // The Dockerfile adapt writes for that plan.
    const written = await plannedPythonDockerfile(deps.paths.root, fastapi(), first.plan);
    await writeFile(join(deps.paths.root, "Dockerfile"), written ?? "");
    const same = await runDesign(deps, { catalog: euCatalog() });
    expect(same.warnings.join("\n")).not.toContain("was written for other Python settings");

    const stale =
      "Dockerfile was written for other Python settings than the plan's: app.build.pythonWorkers (not set in the Dockerfile, 3 in the plan). `opscrew adapt` leaves a Dockerfile that exists as it is";
    const changed = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.pythonWorkers=3"],
    });
    expect(changed.warnings.join("\n")).toContain(stale);
    // The plan now holds the setting and nothing changes, and the Dockerfile is still the old one.
    const after = await runDesign(deps, { catalog: euCatalog() });
    expect(after.plan.app.build?.pythonWorkers).toBe(3);
    expect(after.warnings.join("\n")).toContain(stale);
  });

  it("refuses an entrypoint OpsCrew's Dockerfile can't start, and proposes no runtime for it", async () => {
    // A folder Python can't import: the renderer refuses "my-api.main:app".
    const deps = await setup(fastapi(), {
      "requirements.txt": "fastapi==0.115.0\ngranian==2.8.5\n",
      "my-api/main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
    });
    await runDesign(deps, { catalog: euCatalog() });
    expect(deps.reporter.text()).not.toContain("build.pythonRuntime=");
    const before = await readFile(deps.paths.files.plan, "utf8");
    await expect(
      runDesign(deps, { catalog: euCatalog(), setFlags: ["build.pythonRuntime=granian"] }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message:
        'OpsCrew can\'t write its Dockerfile for pythonRuntime "granian" (--set build.pythonRuntime). The app\'s entrypoint "my-api.main:app" is not a Python module and callable (module:callable).',
      hint: "Change that in the app's code, or build the image with your own Dockerfile (app.build.builder own-dockerfile), then run opscrew design again.",
    });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("warns when plan.yaml keeps an interface the app's code no longer asks for", async () => {
    const deps = await setup(django(), djangoFiles(SETTINGS));
    const first = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.pythonRuntime=granian"],
    });
    expect(first.plan.app.build?.pythonInterface).toBe("wsgi");
    // Django Channels is added: its websockets need ASGI.
    await writeFile(join(deps.paths.root, "requirements.txt"), "django==5.2\nchannels==4.2\n");
    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.app.build?.pythonInterface).toBe("wsgi");
    expect(result.warnings.join("\n")).toContain(
      'app.build.pythonInterface in opscrew/plan.yaml is "wsgi", and OpsCrew now reads this app as served over ASGI (it uses Django Channels, whose websockets need ASGI). The plan keeps "wsgi". To serve it over ASGI, remove the line app.build.pythonInterface from opscrew/plan.yaml, then run `opscrew design` again',
    );
  });

  it("refuses --set build.python* for an app that is not Python", async () => {
    const deps = await setup(
      makeFacts({ frameworks: [{ name: "express", path: "." }], port: 3000 }),
      { "package.json": "{}" },
    );
    await expect(
      runDesign(deps, { catalog: euCatalog(), setFlags: ["build.pythonRuntime=granian"] }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message:
        "--set build.pythonRuntime is only for a Python app whose image OpsCrew builds, and OpsCrew doesn't read this app as one. Nothing was written.",
    });
    await expect(readFile(deps.paths.files.plan, "utf8")).rejects.toThrow();
  });
});
