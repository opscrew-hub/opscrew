// Feature 084 (T8407): the Python runtime check design runs over the app's own files.
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AppBuild, DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, makeFacts } from "../testing";
import { checkPythonApp } from "./python-checks";

async function repo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-python-checks-"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

const python = (o: Partial<ProjectFacts> = {}) =>
  makeFacts({ name: "api", languages: ["python"], packageManager: "pip", port: 8000, ...o });

/** A plan's app as the check reads it; no schema, so a gated runtime can be set. */
function plan(build: Partial<AppBuild>, app: Partial<DeployPlan["app"]> = {}): DeployPlan {
  return {
    app: {
      dockerfile: "Dockerfile",
      env: [],
      build: {
        builder: "generated-dockerfile",
        chosen: "auto",
        reason: "The reason.",
        runtime: { language: "python", version: "3.14" },
        probe: "python",
        ...build,
      },
      ...app,
    },
  } as DeployPlan;
}

async function check(files: Record<string, string>, facts: ProjectFacts, checked: DeployPlan) {
  const deps = await createTestPhaseDeps({ root: await repo(files) });
  return checkPythonApp(deps, facts, checked);
}

const DJANGO = python({ frameworks: [{ name: "django", path: "." }] });
const FLASK = python({ frameworks: [{ name: "flask", path: "." }] });
const FASTAPI = python({ frameworks: [{ name: "fastapi", path: "." }] });

/** Settings that read the key from the environment, with no fallback. */
const SAFE_SETTINGS =
  'import os\nINSTALLED_APPS = []\nSECRET_KEY = os.environ["DJANGO_SECRET_KEY"]\nDEBUG = False\n';

describe("checkPythonApp", () => {
  it("does not run for a plan without a Python runtime", async () => {
    const found = await check(
      { "config/settings.py": "INSTALLED_APPS = []\nDEBUG = True\n" },
      DJANGO,
      plan({}),
    );
    expect(found).toEqual({ refused: [], warnings: [] });
  });

  it("refuses a Django SECRET_KEY with a fallback and DEBUG = True, each with what to do", async () => {
    const found = await check(
      {
        "config/settings.py":
          'import os\nINSTALLED_APPS = []\nSECRET_KEY = os.environ.get("DJANGO_SECRET_KEY", "not-for-production")\nDEBUG = True\n',
        // Development settings are no part of what production runs.
        "config/settings_dev.py": "INSTALLED_APPS = []\nDEBUG = True\n",
        "tests/settings.py": "INSTALLED_APPS = []\nDEBUG = True\n",
      },
      DJANGO,
      plan({ pythonRuntime: "gunicorn" }),
    );
    expect(found.warnings).toEqual([]);
    expect(found.refused).toEqual([
      'Django\'s SECRET_KEY has a fallback value (config/settings.py:3): config/settings.py gives SECRET_KEY a fallback value. When the variable is missing in production the app then starts with a key everyone who can read the repository knows, instead of stopping. Remove the value and read the key from the environment with no fallback, so the app stops when it is missing: SECRET_KEY = os.environ["DJANGO_SECRET_KEY"]. If the old value was ever used in production, set a new key there.',
      'Django DEBUG is on (config/settings.py:4): Django runs with DEBUG = True. Error pages then show source code, settings and request data to anyone who triggers an error. Read DEBUG from the environment and default to off, for example DEBUG = os.environ.get("DJANGO_DEBUG") == "1", and never set it in production.',
    ]);
  });

  it("shows a medium finding and refuses nothing for it", async () => {
    const found = await check(
      {
        "config/settings.py": `${SAFE_SETTINGS}SECURE_PROXY_SSL_HEADER = ("HTTP_X_SCHEME", "https")\n`,
      },
      DJANGO,
      plan({ pythonRuntime: "granian" }),
    );
    expect(found.refused).toEqual([]);
    expect(found.warnings).toHaveLength(1);
    expect(found.warnings[0]).toContain(
      "Django takes the request's scheme from a header any client can send (config/settings.py:5): config/settings.py sets SECURE_PROXY_SSL_HEADER to X-Scheme.",
    );
  });

  it("reads the app's root gunicorn.conf.py for Gunicorn only", async () => {
    const files = {
      "config/settings.py": SAFE_SETTINGS,
      "gunicorn.conf.py": 'reload = True\nforwarded_allow_ips = "*"\n',
      // Not the one Gunicorn reads from the folder it starts in.
      "deploy/gunicorn.conf.py": "reload = True\n",
    };
    const gunicorn = await check(files, DJANGO, plan({ pythonRuntime: "gunicorn-uvicorn" }));
    expect(gunicorn.refused).toHaveLength(1);
    expect(gunicorn.refused[0]).toContain(
      "The server restarts when the app's files change (gunicorn.conf.py:1): gunicorn.conf.py, which Gunicorn reads when it starts, sets reload = True.",
    );
    expect(gunicorn.warnings).toHaveLength(1);
    expect(gunicorn.warnings[0]).toContain(
      "The server trusts forwarded headers from any address (gunicorn.conf.py:2)",
    );
    expect(await check(files, DJANGO, plan({ pythonRuntime: "granian" }))).toEqual({
      refused: [],
      warnings: [],
    });
  });

  it("refuses Flask's debug mode in the app's code", async () => {
    const found = await check(
      {
        "app.py":
          'from flask import Flask\napp = Flask(__name__)\nif __name__ == "__main__":\n    app.run(debug=True)\n',
        "tests/test_app.py": "from flask import Flask\napp = Flask(__name__)\napp.debug = True\n",
      },
      FLASK,
      plan({ pythonRuntime: "gunicorn" }),
    );
    expect(found.refused).toHaveLength(1);
    expect(found.refused[0]).toContain(
      "Flask debug mode is on (app.py:4): Flask runs in debug mode.",
    );
  });

  it("checks the user's own Dockerfile and the start script it runs, not the other ones", async () => {
    const found = await check(
      {
        Dockerfile:
          'FROM python:3.14-slim\nENV DEBUG=1\nCOPY . .\nENTRYPOINT ["./docker/start.sh"]\n',
        "Dockerfile.dev": 'FROM python:3.14-slim\nCMD ["uvicorn", "main:app", "--reload"]\n',
        "docker/start.sh": "#!/bin/sh\nexec uvicorn main:app --host 0.0.0.0 --reload\n",
        "docker/dev.sh": "#!/bin/sh\nexec fastapi dev main.py\n",
        // The image is the user's: OpsCrew's own entrypoint doesn't start it.
        Procfile: "web: fastapi dev main.py\n",
      },
      FASTAPI,
      plan({ builder: "own-dockerfile", chosen: "auto", pythonRuntime: "uvicorn" }),
    );
    expect(found.warnings).toEqual([]);
    expect(found.refused).toHaveLength(2);
    expect(found.refused[0]).toContain(
      "DEBUG is on in production (Dockerfile:2): The container's environment turns DEBUG on.",
    );
    expect(found.refused[1]).toContain(
      "The server restarts when the app's files change (docker/start.sh:2): docker/start.sh runs Uvicorn with --reload.",
    );
  });

  it("checks the Procfile's web command for an image Railpack builds", async () => {
    const files = {
      Procfile: "release: python manage.py migrate\nweb: uvicorn main:app --reload\n",
    };
    const railpack = await check(
      files,
      FASTAPI,
      plan({ builder: "railpack", chosen: "user", pythonRuntime: "uvicorn" }),
    );
    expect(railpack.refused).toEqual([
      "The server restarts when the app's files change (Procfile:2): Procfile's web command runs Uvicorn with --reload. Reloading is a development setting: the server watches the app's files and restarts on a change, which costs CPU and drops the requests in flight, and Uvicorn runs one process with it whatever --workers says. Remove --reload from Procfile's web command.",
    ]);
    // OpsCrew's own image starts the server itself, never the Procfile's command.
    expect(await check(files, FASTAPI, plan({ pythonRuntime: "uvicorn" }))).toEqual({
      refused: [],
      warnings: [],
    });
  });

  it("reads the files of an app in a subfolder only", async () => {
    const found = await check(
      {
        "api/config/settings.py": "INSTALLED_APPS = []\nDEBUG = True\n",
        "other/config/settings.py": "INSTALLED_APPS = []\nDEBUG = True\n",
      },
      { ...DJANGO, appDir: "api" },
      plan({ pythonRuntime: "gunicorn" }),
    );
    expect(found.refused).toHaveLength(1);
    expect(found.refused[0]).toContain("Django DEBUG is on (api/config/settings.py:2)");
  });
});
