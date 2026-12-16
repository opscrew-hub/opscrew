import { afterEach, describe, expect, it } from "vitest";
import { detectPythonRuntime } from "./index";
import { makeTree, removeTree } from "./test-helpers";

const roots: string[] = [];
async function runtimeOf(files: Record<string, string>, appDir?: string) {
  const root = await makeTree(files, "python-runtime");
  roots.push(root);
  return detectPythonRuntime(root, appDir);
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(removeTree));
});

const DJANGO_SETTINGS = [
  "INSTALLED_APPS = ['daphne', 'channels', 'shop']",
  "# WSGI_APPLICATION = 'old.wsgi.application'",
  'WSGI_APPLICATION = "config.wsgi.application"',
  "ASGI_APPLICATION = 'config.asgi.application'",
  "",
].join("\n");

describe("the Python servers an app installs", () => {
  it("lists granian, hypercorn, daphne, gunicorn and uvicorn from requirements.txt, sorted", async () => {
    const signals = await runtimeOf({
      "requirements.txt": [
        "Granian[reload]==2.5.0",
        "hypercorn>=0.17",
        "daphne",
        "gunicorn==23.0.0",
        "uvicorn[standard]>=0.32",
        "requests",
        "",
      ].join("\n"),
    });
    expect(signals.servers).toEqual(["daphne", "granian", "gunicorn", "hypercorn", "uvicorn"]);
    expect(signals.gunicornUvicorn).toBe(true);
  });

  it("reads pyproject.toml and Poetry, and skips development dependencies", async () => {
    const pep621 = await runtimeOf({
      "pyproject.toml": [
        "[project]",
        'name = "api"',
        'dependencies = ["fastapi>=0.115", "granian>=2"]',
        "[project.optional-dependencies]",
        'dev = ["hypercorn"]',
        "",
      ].join("\n"),
    });
    expect(pep621.servers).toContain("granian");

    const poetry = await runtimeOf({
      "pyproject.toml": [
        "[tool.poetry]",
        'name = "api"',
        "[tool.poetry.dependencies]",
        'python = "^3.12"',
        'gunicorn = "^23.0"',
        "[tool.poetry.group.dev.dependencies]",
        'uvicorn = "^0.32"',
        "",
      ].join("\n"),
    });
    expect(poetry.servers).toEqual(["gunicorn"]);
    expect(poetry.gunicornUvicorn).toBe(false);
  });

  it("counts the servers an extra brings: fastapi[standard] and channels[daphne]", async () => {
    const signals = await runtimeOf({
      "requirements.txt": "fastapi[standard]>=0.115\nchannels[daphne]>=4\ndjango>=5\n",
    });
    expect(signals.servers).toEqual(["daphne", "uvicorn"]);
    expect(signals.channels).toBe(true);
  });

  it("takes gunicorn with the uvicorn-worker package as gunicorn with Uvicorn's workers", async () => {
    const signals = await runtimeOf({
      "requirements.txt": "gunicorn\nuvicorn-worker\nfastapi\n",
    });
    expect(signals.servers).toEqual(["gunicorn", "uvicorn"]);
    expect(signals.gunicornUvicorn).toBe(true);
  });

  it("reports nothing for an app with no Python manifest", async () => {
    const signals = await runtimeOf({ "package.json": "{}\n", "main.py": "app = FastAPI()\n" });
    expect(signals).toEqual({ servers: [], gunicornUvicorn: false, channels: false });
  });
});

describe("the ASGI and WSGI entrypoints of an app", () => {
  it("reads Django's from its settings, with Channels making it an ASGI app", async () => {
    const signals = await runtimeOf({
      "requirements.txt": "django>=5\nchannels>=4\ndaphne>=4\n",
      "config/settings.py": DJANGO_SETTINGS,
      "config/asgi.py": "application = ProtocolTypeRouter({})\n",
      "config/wsgi.py": "application = get_wsgi_application()\n",
      "manage.py": "",
    });
    expect(signals.channels).toBe(true);
    expect(signals.asgi).toEqual({
      target: "config.asgi:application",
      file: "config/asgi.py",
      framework: "django",
    });
    expect(signals.wsgi).toEqual({
      target: "config.wsgi:application",
      file: "config/wsgi.py",
      framework: "django",
    });
    expect(signals.interface).toBe("asgi");
  });

  it("finds Django's asgi.py and wsgi.py without settings naming them, and serves WSGI without Channels", async () => {
    const signals = await runtimeOf({
      "requirements.txt": "Django==5.1\ngunicorn\n",
      "shop/settings/base.py": "DEBUG = False\n",
      "shop/asgi.py": "application = get_asgi_application()\n",
      "shop/wsgi.py": "application = get_wsgi_application()\n",
      "shop/legacy/wsgi.py": "application = None\n",
    });
    expect(signals.channels).toBe(false);
    expect(signals.asgi?.target).toBe("shop.asgi:application");
    expect(signals.wsgi).toEqual({
      target: "shop.wsgi:application",
      file: "shop/wsgi.py",
      framework: "django",
    });
    expect(signals.interface).toBe("wsgi");
  });

  it("finds an ASGI app object of FastAPI, Starlette, Litestar or Quart", async () => {
    for (const [dependency, code, framework] of [
      ["fastapi", "app: FastAPI = FastAPI(title='api')", "fastapi"],
      ["starlette", "api = Starlette(routes=routes)", "starlette"],
      ["litestar", "app = litestar.Litestar(route_handlers=[index])", "litestar"],
      ["quart", "app = Quart(__name__)", "quart"],
    ] as const) {
      const signals = await runtimeOf({
        "requirements.txt": `${dependency}\nuvicorn\n`,
        "src/api/main.py": `import x\n\n${code}\n`,
      });
      const variable = code.split(/[\s:]/)[0];
      expect(signals.asgi, framework).toEqual({
        target: `src.api.main:${variable}`,
        file: "src/api/main.py",
        framework,
      });
      expect(signals.wsgi, framework).toBeUndefined();
      expect(signals.interface, framework).toBe("asgi");
    }
  });

  it("finds a Flask app as a WSGI entrypoint, the shallowest first", async () => {
    const signals = await runtimeOf({
      "requirements.txt": "flask\ngunicorn\n",
      "app.py": "from flask import Flask\napp = Flask(__name__)\n",
      "admin/app.py": "admin = Flask(__name__)\n",
    });
    expect(signals.wsgi).toEqual({ target: "app:app", file: "app.py", framework: "flask" });
    expect(signals.asgi).toBeUndefined();
    expect(signals.interface).toBe("wsgi");
  });

  it("ignores an app object of a framework the app doesn't install, and test files", async () => {
    const signals = await runtimeOf({
      "requirements.txt": "flask\n",
      "tests/test_app.py": "app = Flask(__name__)\n",
      "example.py": "app = FastAPI()\n",
    });
    expect(signals.asgi).toBeUndefined();
    expect(signals.wsgi).toBeUndefined();
    expect(signals.interface).toBeUndefined();
  });

  it("reads an app in a folder, with module paths from that folder", async () => {
    const signals = await runtimeOf(
      {
        "services/api/requirements.txt": "fastapi\ngranian\n",
        "services/api/app/main.py": "app = FastAPI()\n",
        "requirements.txt": "flask\ngunicorn\n",
        "web.py": "app = Flask(__name__)\n",
      },
      "services/api",
    );
    expect(signals.servers).toEqual(["granian"]);
    expect(signals.asgi).toEqual({
      target: "app.main:app",
      file: "services/api/app/main.py",
      framework: "fastapi",
    });
    expect(signals.wsgi).toBeUndefined();
  });

  it("falls back to the repository root's manifest for an app folder without one, reading the code in the app's folder", async () => {
    const signals = await runtimeOf(
      {
        "requirements.txt": "django\nhypercorn\n",
        "backend/proj/asgi.py": "application = get_asgi_application()\n",
      },
      "backend",
    );
    expect(signals.servers).toEqual(["hypercorn"]);
    expect(signals.asgi?.target).toBe("proj.asgi:application");
  });
});

describe("the dependencies it reads (review of #404)", () => {
  it("skips a Pipfile's dev-packages", async () => {
    const signals = await runtimeOf({
      Pipfile: '[packages]\ndjango = "*"\ngunicorn = "*"\n\n[dev-packages]\nuvicorn = "*"\n',
    });
    expect(signals.servers).toEqual(["gunicorn"]);
    expect(signals.gunicornUvicorn).toBe(false);
  });

  it("reads requirements with comments, markers and hash continuations", async () => {
    const hash = `sha256:${"0".repeat(64)}`;
    const signals = await runtimeOf({
      "requirements.txt": [
        "# uvicorn is only for development",
        "# uvicorn==0.32.0",
        `gunicorn==23.0.0 \\`,
        `    --hash=${hash}`,
        'granian==2.5.0 ; python_version >= "3.10"  # the server',
        "",
      ].join("\n"),
    });
    expect(signals.servers).toEqual(["granian", "gunicorn"]);
  });
});

describe("Django's settings and entrypoints (review of #404)", () => {
  it("reads a settings file of many blank lines in linear time", async () => {
    const settings = `${"\n".repeat(200_000)}WSGI_APPLICATION = "proj.wsgi.application"\n`;
    const started = performance.now();
    const signals = await runtimeOf({
      "requirements.txt": "django\n",
      "proj/settings.py": settings,
      "proj/wsgi.py": "application = get_wsgi_application()\n",
    });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(signals.wsgi?.target).toBe("proj.wsgi:application");
  });

  it("reads an app file of many blank lines in linear time, with LF and CRLF", async () => {
    for (const newline of ["\n", "\r\n"]) {
      const root = await makeTree(
        {
          "requirements.txt": "fastapi\n",
          "main.py": `${newline.repeat(200_000)}app = FastAPI()${newline}`,
        },
        "python-runtime",
      );
      roots.push(root);
      const started = performance.now();
      const signals = await detectPythonRuntime(root);
      expect(performance.now() - started, JSON.stringify(newline)).toBeLessThan(5_000);
      expect(signals.asgi, JSON.stringify(newline)).toEqual({
        target: "main:app",
        file: "main.py",
        framework: "fastapi",
      });
      expect(signals.interface).toBe("asgi");
    }
  });

  it("reads a parenthesised value split over lines", async () => {
    const signals = await runtimeOf({
      "requirements.txt": "django\n",
      "config/settings.py": 'WSGI_APPLICATION = (\n    "config.wsgi.application"\n)\n',
      "config/wsgi.py": "application = get_wsgi_application()\n",
      "app/wsgi.py": "application = None\n",
    });
    expect(signals.wsgi?.file).toBe("config/wsgi.py");
  });

  it("ignores a setting inside a triple-quoted string", async () => {
    const signals = await runtimeOf({
      "requirements.txt": "django\n",
      "config/settings.py": [
        '"""Settings.',
        "",
        "WSGI_APPLICATION = 'decoy.wsgi.application'",
        '"""',
        "NOTE = '''",
        "WSGI_APPLICATION = 'decoy.wsgi.application'",
        "'''",
        "WSGI_APPLICATION = 'config.wsgi.application'",
        "",
      ].join("\n"),
      "config/wsgi.py": "application = get_wsgi_application()\n",
      "decoy/wsgi.py": "application = None\n",
    });
    expect(signals.wsgi?.file).toBe("config/wsgi.py");
  });

  it("prefers the asgi.py and wsgi.py beside the settings over the alphabetically first", async () => {
    const flat = await runtimeOf({
      "requirements.txt": "django\n",
      "proj/settings.py": "DEBUG = False\n",
      "proj/wsgi.py": "application = get_wsgi_application()\n",
      "proj/asgi.py": "application = get_asgi_application()\n",
      "bad/wsgi.py": "application = None\n",
      "bad/asgi.py": "application = None\n",
    });
    expect(flat.wsgi?.file).toBe("proj/wsgi.py");
    expect(flat.asgi?.file).toBe("proj/asgi.py");

    const settingsPackage = await runtimeOf({
      "requirements.txt": "django\n",
      "proj/settings/production.py": "DEBUG = False\n",
      "proj/wsgi.py": "application = get_wsgi_application()\n",
      "bad/wsgi.py": "application = None\n",
    });
    expect(settingsPackage.wsgi?.file).toBe("proj/wsgi.py");
  });

  it("names the interface only from an entrypoint it found, not from Channels alone", async () => {
    const channelsWsgiOnly = await runtimeOf({
      "requirements.txt": "django\nchannels\n",
      "proj/wsgi.py": "application = get_wsgi_application()\n",
    });
    expect(channelsWsgiOnly.wsgi?.file).toBe("proj/wsgi.py");
    expect(channelsWsgiOnly.interface).toBeUndefined();

    const asgiOnly = await runtimeOf({
      "requirements.txt": "django\n",
      "proj/asgi.py": "application = get_asgi_application()\n",
    });
    expect(asgiOnly.asgi?.file).toBe("proj/asgi.py");
    expect(asgiOnly.interface).toBeUndefined();
  });
});

describe("app objects (review of #404)", () => {
  it("skips docs, fixtures, migrations and examples", async () => {
    const signals = await runtimeOf({
      "requirements.txt": "fastapi\nuvicorn\n",
      "docs/tutorial/app.py": "app = FastAPI()\n",
      "fixtures/app.py": "app = FastAPI()\n",
      "migrations/app.py": "app = FastAPI()\n",
      "examples/basic.py": "app = FastAPI()\n",
      "example/app.py": "app = FastAPI()\n",
      "src/svc/main.py": "app = FastAPI()\n",
    });
    expect(signals.asgi?.file).toBe("src/svc/main.py");
  });

  it("reads a file that starts with a UTF-8 byte order mark", async () => {
    const signals = await runtimeOf({
      "requirements.txt": "flask\n",
      "app.py": "\uFEFFapp = Flask(__name__)\n",
    });
    expect(signals.wsgi?.target).toBe("app:app");
  });
});
