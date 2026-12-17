// Feature 084 (T8407): the Python runtime check design runs over the app's own files.
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detectPythonRuntime } from "@opscrew/detect";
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

  it("refuses Flask's debug mode in the code the server imports", async () => {
    const found = await check(
      {
        "app.py": "from flask import Flask\napp = Flask(__name__)\napp.debug = True\n",
        "tests/test_app.py": "from flask import Flask\napp = Flask(__name__)\napp.debug = True\n",
      },
      FLASK,
      plan({ pythonRuntime: "gunicorn" }),
    );
    expect(found.warnings).toEqual([]);
    expect(found.refused).toHaveLength(1);
    expect(found.refused[0]).toContain(
      "Flask debug mode is on (app.py:3): Flask runs in debug mode.",
    );
  });

  describe('Flask\'s app.run(debug=True) under if __name__ == "__main__":', () => {
    const GUARDED = {
      "app.py":
        'from flask import Flask\napp = Flask(__name__)\n\n@app.route("/")\ndef home():\n    return "ok"\n\nif __name__ == "__main__":\n    # Local runs only.\n    app.run(\n        debug=True,\n    )\n',
    };

    it("warns with OpsCrew's Dockerfile, whose server never runs that block", async () => {
      const found = await check(GUARDED, FLASK, plan({ pythonRuntime: "gunicorn" }));
      expect(found.refused).toEqual([]);
      expect(found.warnings).toHaveLength(1);
      expect(found.warnings[0]).toMatch(
        /^Flask debug mode is on \(app\.py:1[01]\): Flask runs in debug mode\. .* OpsCrew's image never runs this block, which is under `if __name__ == "__main__":`; running the file by hand does\.$/,
      );
    });

    it("refuses with the user's own Dockerfile or another builder, which may run the file itself", async () => {
      const own = await check(
        { ...GUARDED, Dockerfile: 'FROM python:3.14-slim\nCOPY . .\nCMD ["python", "app.py"]\n' },
        FLASK,
        plan({ builder: "own-dockerfile", pythonRuntime: "gunicorn" }),
      );
      expect(own.refused.join("\n")).toContain("Flask debug mode is on (app.py:1");
      const railpack = await check(
        GUARDED,
        FLASK,
        plan({ builder: "railpack", pythonRuntime: "gunicorn" }),
      );
      expect(railpack.warnings).toEqual([]);
      expect(railpack.refused).toHaveLength(1);
      expect(railpack.refused[0]).not.toContain("never runs this block");
    });

    it("warns for the guard and the call on one line", async () => {
      const found = await check(
        {
          "app.py":
            'from flask import Flask\napp = Flask(__name__)\nif __name__ == "__main__": app.run(debug=True)\n',
        },
        FLASK,
        plan({ pythonRuntime: "gunicorn" }),
      );
      expect(found.refused).toEqual([]);
      expect(found.warnings).toHaveLength(1);
      expect(found.warnings[0]).toContain("Flask debug mode is on (app.py:3)");
      expect(found.warnings[0]).toContain("OpsCrew's image never runs this block");
    });

    it("still refuses the guard written the other way round, which it does not read", async () => {
      const found = await check(
        {
          "app.py":
            'from flask import Flask\napp = Flask(__name__)\nif "__main__" == __name__:\n    app.run(debug=True)\n',
        },
        FLASK,
        plan({ pythonRuntime: "gunicorn" }),
      );
      expect(found.warnings).toEqual([]);
      expect(found.refused).toHaveLength(1);
    });

    it("refuses debug mode outside the guard, and in a block that only looks like it", async () => {
      const nested = await check(
        {
          "app.py":
            'from flask import Flask\napp = Flask(__name__)\n\ndef main():\n    if __name__ == "__main__":\n        pass\n    app.run(debug=True)\n\nif __name__ == "__main__":\n    main()\n',
        },
        FLASK,
        plan({ pythonRuntime: "gunicorn" }),
      );
      expect(nested.warnings).toEqual([]);
      expect(nested.refused).toHaveLength(1);
      expect(nested.refused[0]).toContain("Flask debug mode is on (app.py:7)");
      const after = await check(
        {
          "app.py":
            'from flask import Flask\napp = Flask(__name__)\nif __name__ == "__main__":\n    print("local")\napp.run(debug=True)\n',
        },
        FLASK,
        plan({ pythonRuntime: "gunicorn" }),
      );
      expect(after.refused).toHaveLength(1);
      expect(after.refused[0]).toContain("Flask debug mode is on (app.py:5)");
    });
  });

  it("leaves out the debug findings opscrew/scan.yaml ignores, as `opscrew scan` does", async () => {
    const ignore = (path: string, rule: string) =>
      `ignore:\n  - paths: ["${path}"]\n    rules: ["${rule}"]\n    reason: The environment turns debug off in production.\n`;
    const flask = {
      "app.py": "from flask import Flask\napp = Flask(__name__)\napp.debug = True\n",
    };
    const none = { refused: [], warnings: [] };
    expect(
      await check(
        { ...flask, "opscrew/scan.yaml": ignore("app.py", "config/flask-debug") },
        FLASK,
        plan({ pythonRuntime: "gunicorn" }),
      ),
    ).toEqual(none);
    const django = { "config/settings.py": `${SAFE_SETTINGS}DEBUG = True\n` };
    expect(
      await check(
        { ...django, "opscrew/scan.yaml": ignore("config/", "config/django-debug") },
        DJANGO,
        plan({ pythonRuntime: "gunicorn" }),
      ),
    ).toEqual(none);
    // An ignore of another rule, or of another path, hides nothing.
    const other = await check(
      { ...django, "opscrew/scan.yaml": ignore("config/", "config/flask-debug") },
      DJANGO,
      plan({ pythonRuntime: "gunicorn" }),
    );
    expect(other.refused).toHaveLength(1);
    expect(other.refused[0]).toContain("Django DEBUG is on (config/settings.py:5)");
  });

  it("lets the check choose Django's settings among the app's Python files", async () => {
    const found = await check(
      {
        "config/settings_production.py":
          'import os\nINSTALLED_APPS = []\nSECRET_KEY = os.environ.get("DJANGO_SECRET_KEY", "not-for-production")\n',
        // No "settings" in its name: its INSTALLED_APPS makes it a settings module.
        "config/prod.py": `${SAFE_SETTINGS}SECURE_PROXY_SSL_HEADER = ("HTTP_X_SCHEME", "https")\n`,
        // Development settings, tests and other code are no settings production runs.
        "config/settings_dev.py": 'INSTALLED_APPS = []\nSECRET_KEY = "written-for-development"\n',
        "tests/settings.py": 'INSTALLED_APPS = []\nSECRET_KEY = "written-for-tests"\n',
        "shop/keys.py": 'SECRET_KEY = "not-django-settings"\n',
      },
      DJANGO,
      plan({ pythonRuntime: "gunicorn" }),
    );
    expect(found.refused).toHaveLength(1);
    expect(found.refused[0]).toContain(
      "Django's SECRET_KEY has a fallback value (config/settings_production.py:3)",
    );
    expect(found.warnings).toHaveLength(1);
    expect(found.warnings[0]).toContain(
      "Django takes the request's scheme from a header any client can send (config/prod.py:5)",
    );
  });

  it("reads the files named settings first, and warns when the app has more Python files than it reads", async () => {
    const FALLBACK =
      'import os\nINSTALLED_APPS = []\nSECRET_KEY = os.environ.get("DJANGO_SECRET_KEY", "not-for-production")\n';
    const root = await repo({
      "config/settings_production.py": FALLBACK,
      // A settings module by another name, which only its text shows.
      "zz/conf.py": FALLBACK,
    });
    const deps = await createTestPhaseDeps({ root });
    const signals = await detectPythonRuntime(root, ".");
    const modules = (count: number) => Array.from({ length: count }, (_, at) => `pkg/m${at}.py`);
    // The file list design has, not another walk: the files of pkg/ are only in the list.
    const within = await checkPythonApp(deps, DJANGO, plan({ pythonRuntime: "gunicorn" }), {
      signals,
      files: [...modules(10), "zz/conf.py", "config/settings_production.py"],
    });
    expect(within.warnings).toEqual([]);
    expect(within.refused.map((line) => line.slice(0, line.indexOf(")") + 1))).toEqual([
      "Django's SECRET_KEY has a fallback value (config/settings_production.py:3)",
      "Django's SECRET_KEY has a fallback value (zz/conf.py:3)",
    ]);
    // 5,002 Python files: the one named settings is read first, zz/conf.py is past the 5,000th.
    const cut = await checkPythonApp(deps, DJANGO, plan({ pythonRuntime: "gunicorn" }), {
      signals,
      files: [...modules(5000), "zz/conf.py", "config/settings_production.py"],
    });
    expect(cut.refused).toHaveLength(1);
    expect(cut.refused[0]).toContain("(config/settings_production.py:3)");
    expect(cut.warnings).toEqual([
      "This app has 5,002 Python files, and OpsCrew's check of Django's settings read 5,000 of them, those with `settings` in their path first. A settings module with another name among the 2 it did not read was not checked.",
    ]);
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
      plan({ builder: "own-dockerfile", pythonRuntime: "uvicorn" }),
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

  it("checks the user's Dockerfile whatever its name, and names it as it is", async () => {
    for (const name of ["Dockerfile-prod", "docker/prod", "deploy/image.txt"]) {
      const found = await check(
        {
          [name]: 'FROM python:3.14-slim\nENV DEBUG=1\nCMD ["uvicorn", "main:app", "--reload"]\n',
        },
        FASTAPI,
        plan({ builder: "own-dockerfile", pythonRuntime: "uvicorn" }, { dockerfile: name }),
      );
      expect(found.warnings, name).toEqual([]);
      expect(found.refused, name).toHaveLength(2);
      expect(found.refused[0]).toContain(`DEBUG is on in production (${name}:2)`);
      expect(found.refused[1]).toContain(
        `The server restarts when the app's files change (${name}:3): ${name} runs Uvicorn with --reload.`,
      );
      expect(found.refused.join("\n")).not.toContain(`${name}.dockerfile`);
    }
  });

  describe("the start script of the user's Dockerfile", () => {
    const own = (app: Partial<DeployPlan["app"]> = {}) =>
      plan({ builder: "own-dockerfile", pythonRuntime: "uvicorn" }, app);
    const RELOAD = "#!/bin/sh\nexec uvicorn main:app --host 0.0.0.0 --reload\n";
    const PLAIN = "#!/bin/sh\nexec uvicorn main:app --host 0.0.0.0\n";
    const none = { refused: [], warnings: [] };
    const reload = (script: string) =>
      `The server restarts when the app's files change (${script}:2): ${script} runs Uvicorn with --reload.`;

    it("is the one the Dockerfile copies, not another of the same name", async () => {
      const dockerfile =
        'FROM python:3.14-slim\nWORKDIR /srv\nCOPY --chmod=755 docker/prod/start.sh /usr/local/bin/start.sh\nCOPY . .\nENTRYPOINT ["/usr/local/bin/start.sh"]\n';
      expect(
        await check(
          { Dockerfile: dockerfile, "docker/prod/start.sh": PLAIN, "docker/dev/start.sh": RELOAD },
          FASTAPI,
          own(),
        ),
      ).toEqual(none);
      const found = await check(
        { Dockerfile: dockerfile, "docker/prod/start.sh": RELOAD, "docker/dev/start.sh": PLAIN },
        FASTAPI,
        own(),
      );
      expect(found.refused).toHaveLength(1);
      expect(found.refused[0]).toContain(reload("docker/prod/start.sh"));
    });

    it("is found through COPY . ., a copied folder and WORKDIR", async () => {
      const files = { "docker/prod/start.sh": RELOAD, "docker/dev/start.sh": PLAIN };
      for (const dockerfile of [
        'FROM python:3.14-slim\nWORKDIR /app\nCOPY . .\nCMD ["./docker/prod/start.sh"]\n',
        'FROM python:3.14-slim\nWORKDIR /app\nCOPY . /app/\nCMD ["sh", "/app/docker/prod/start.sh"]\n',
        "FROM python:3.14-slim\nCOPY docker/prod /opt/run\nWORKDIR /opt\nCMD exec run/start.sh\n",
        "FROM python:3.14-slim\nCOPY docker/prod/*.sh /opt/\nENTRYPOINT /opt/start.sh\n",
        // An earlier stage's files are not the image's.
        'FROM python:3.14-slim AS dev\nCOPY docker/dev/start.sh /start.sh\nFROM python:3.14-slim\nCOPY docker/prod/start.sh /start.sh\nCMD ["/start.sh"]\n',
      ]) {
        const found = await check({ ...files, Dockerfile: dockerfile }, FASTAPI, own());
        expect(found.refused, dockerfile).toHaveLength(1);
        expect(found.refused[0]).toContain(reload("docker/prod/start.sh"));
      }
    });

    it("is found when it is copied into a folder named without a slash at its end", async () => {
      // A second start.sh, so the script is not found by its name alone.
      const files = { "docker/prod/start.sh": RELOAD, "docker/dev/start.sh": PLAIN };
      for (const dockerfile of [
        // "." is the working folder.
        'FROM python:3.14-slim\nWORKDIR /app\nCOPY docker/prod/start.sh .\nCMD ["./start.sh"]\n',
        // /app is the working folder, so the script goes into it.
        'FROM python:3.14-slim\nWORKDIR /app\nCOPY docker/prod/start.sh /app\nCMD ["/app/start.sh"]\n',
        // ".." is the folder above the working folder.
        'FROM python:3.14-slim\nWORKDIR /app/bin\nCOPY docker/prod/start.sh ..\nCMD ["/app/start.sh"]\n',
        // A folder an earlier WORKDIR made.
        'FROM python:3.14-slim\nWORKDIR /srv/bin\nWORKDIR /app\nCOPY docker/prod/start.sh /srv/bin\nCMD ["/srv/bin/start.sh"]\n',
        // A folder an earlier COPY made.
        'FROM python:3.14-slim\nCOPY docker/dev /opt/run\nCOPY docker/prod/start.sh /opt/run\nCMD ["/opt/run/start.sh"]\n',
      ]) {
        const found = await check({ ...files, Dockerfile: dockerfile }, FASTAPI, own());
        expect(found.refused, dockerfile).toHaveLength(1);
        expect(found.refused[0]).toContain(reload("docker/prod/start.sh"));
      }
      // A folder of the base image: the Dockerfile alone doesn't say it is one.
      const base = await check(
        {
          ...files,
          Dockerfile:
            'FROM python:3.14-slim\nCOPY docker/prod/start.sh /usr/local/bin\nENTRYPOINT ["/usr/local/bin/start.sh"]\n',
        },
        FASTAPI,
        own(),
      );
      expect(base.refused).toHaveLength(1);
      expect(base.refused[0]).toContain(reload("docker/prod/start.sh"));
      // A folder an earlier COPY of a whole folder made, some levels above its files.
      const above = await check(
        {
          ...files,
          Dockerfile:
            'FROM python:3.14-slim\nCOPY docker /opt\nCOPY docker/prod/start.sh /opt\nCMD ["/opt/start.sh"]\n',
        },
        FASTAPI,
        own(),
      );
      expect(above.refused).toHaveLength(1);
      expect(above.refused[0]).toContain(reload("docker/prod/start.sh"));
      // A file copied to a path of its own is not a folder that holds a script of another name.
      expect(
        await check(
          {
            "docker/prod/run.sh": RELOAD,
            "docker/prod/start.sh": PLAIN,
            "docker/dev/start.sh": PLAIN,
            Dockerfile:
              'FROM python:3.14-slim\nCOPY docker/prod/run.sh /opt/bin\nCMD ["/opt/bin/start.sh"]\n',
          },
          FASTAPI,
          own(),
        ),
      ).toEqual(none);
      // A destination that is no folder is the script's own path in the image.
      expect(
        await check(
          {
            ...files,
            Dockerfile:
              'FROM python:3.14-slim\nWORKDIR /app\nCOPY docker/dev/start.sh /opt/run.sh\nCMD ["/opt/run.sh"]\n',
          },
          FASTAPI,
          own(),
        ),
      ).toEqual(none);
    });

    it("is read from the build context, by its path as written when nothing copies it", async () => {
      const found = await check(
        {
          "services/api/Dockerfile":
            'FROM python:3.14-slim\nCOPY start.sh /start.sh\nCMD ["/start.sh"]\n',
          "services/api/start.sh": RELOAD,
          "start.sh": PLAIN,
        },
        FASTAPI,
        own({ dockerfile: "services/api/Dockerfile", buildContext: "services/api" }),
      );
      expect(found.refused).toHaveLength(1);
      expect(found.refused[0]).toContain(reload("services/api/start.sh"));
      // The files come from another stage: the path the Dockerfile writes, in the context.
      const written = await check(
        {
          Dockerfile:
            'FROM python:3.14-slim\nCOPY --from=build /src /\nCMD ["/docker/prod/start.sh"]\n',
          "docker/prod/start.sh": RELOAD,
          "docker/dev/start.sh": PLAIN,
        },
        FASTAPI,
        own(),
      );
      expect(written.refused).toHaveLength(1);
      expect(written.refused[0]).toContain(reload("docker/prod/start.sh"));
    });

    it("is the one file of its name when nothing else finds it, and none when several share the name", async () => {
      const dockerfile =
        'FROM python:3.14-slim\nCOPY --from=build /out /srv\nCMD ["/srv/bin/start.sh"]\n';
      const one = await check(
        { Dockerfile: dockerfile, "docker/start.sh": RELOAD, "docker/dev.sh": RELOAD },
        FASTAPI,
        own(),
      );
      expect(one.refused).toHaveLength(1);
      expect(one.refused[0]).toContain(reload("docker/start.sh"));
      // Which of the two the image runs is not known: neither refuses the plan.
      expect(
        await check(
          { Dockerfile: dockerfile, "docker/dev/start.sh": RELOAD, "docker/prod/start.sh": PLAIN },
          FASTAPI,
          own(),
        ),
      ).toEqual(none);
    });
  });

  it("checks railpack.json's start command, which Railpack runs before the Procfile's", async () => {
    const files = {
      "railpack.json":
        '{\n  "deploy": {\n    "startCommand": "uvicorn main:app --reload"\n  }\n}\n',
      Procfile: "web: uvicorn main:app\n",
    };
    const railpack = await check(
      files,
      FASTAPI,
      plan({ builder: "railpack", pythonRuntime: "uvicorn" }),
    );
    expect(railpack.refused).toHaveLength(1);
    expect(railpack.refused[0]).toContain(
      "The server restarts when the app's files change (railpack.json:3): railpack.json's deploy.startCommand runs Uvicorn with --reload.",
    );
    // Buildpacks reads no railpack.json, and OpsCrew's own image neither file.
    for (const builder of ["buildpacks", "generated-dockerfile"] as const) {
      expect(await check(files, FASTAPI, plan({ builder, pythonRuntime: "uvicorn" }))).toEqual({
        refused: [],
        warnings: [],
      });
    }
  });

  it("checks the Procfile's web command for an image Railpack builds", async () => {
    const files = {
      Procfile: "release: python manage.py migrate\nweb: uvicorn main:app --reload\n",
    };
    const railpack = await check(
      files,
      FASTAPI,
      plan({ builder: "railpack", pythonRuntime: "uvicorn" }),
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
