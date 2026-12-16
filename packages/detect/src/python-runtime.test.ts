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
