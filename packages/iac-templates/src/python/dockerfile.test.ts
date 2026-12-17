// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell variables in the rendered Dockerfile, not JavaScript.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AppBuild,
  type ProjectFacts,
  PYTHON_INTERFACES,
  PYTHON_RUNTIME_MATRIX,
  PYTHON_RUNTIMES,
  type PythonFramework,
  type PythonInterface,
} from "@opscrew/plan-schema";
import { checkPythonRuntimeConfig } from "@opscrew/secops";
import { describe, expect, it, vi } from "vitest";
import { renderDockerAssets } from "../docker";
import { pythonImage } from "../docker/images";
import { UVICORN_FORWARDED_ALLOW_IPS } from "../docker/stacks";
import { IMAGES, PYPI_PACKAGES, TOOLS, toolDownloadUrl } from "../pins";
import {
  type PythonImageBuild,
  type PythonImageOptions,
  type PythonServedApp,
  pythonRuntimeDockerfile,
  pythonWebCommand,
} from "./dockerfile";
import { PYTHON_ENTRYPOINT_PATH, pythonEntrypointSh } from "./entrypoint";
import { pythonSizerEnv } from "./sizer";

// OpsCrew's Python runtime check, spied on: no input of the renderer's own makes it find a problem
// in the image it renders.
vi.mock("@opscrew/secops", async (importOriginal) => {
  const secops = await importOriginal<typeof import("@opscrew/secops")>();
  return { ...secops, checkPythonRuntimeConfig: vi.fn(secops.checkPythonRuntimeConfig) };
});

function facts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return {
    name: "shop",
    languages: ["python"],
    packageManager: "pip",
    frameworks: [],
    appKind: "api",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: { python: "3.14" },
    envVars: [],
    services: [],
    docker: {},
    monorepo: false,
    appDir: ".",
    git: {},
    port: 8000,
    ...overrides,
  };
}

const DJANGO = facts({ frameworks: [{ name: "django", path: "." }], appKind: "fullstack" });
const FASTAPI = facts({ frameworks: [{ name: "fastapi", path: "." }] });
const FLASK = facts({ frameworks: [{ name: "flask", path: "." }], appKind: "fullstack" });

/** Django in a `src/` layout, as detection reads it: `src/manage.py`, `src/config/wsgi.py`. */
const DJANGO_SRC_WSGI: PythonServedApp = {
  target: "src.config.wsgi:application",
  framework: "django",
  managePyFolder: "src",
};
const DJANGO_SRC_ASGI: PythonServedApp = {
  ...DJANGO_SRC_WSGI,
  target: "src.config.asgi:application",
};
const FASTAPI_APP: PythonServedApp = { target: "app.main:api", framework: "fastapi" };
const FLASK_FACTORY: PythonServedApp = { target: "app:create_app()", framework: "flask" };

const WSGI_AT_ROOT = { target: "a:b", folder: ".", interface: "wsgi" } as const;

function render(
  f: ProjectFacts,
  build: PythonImageBuild,
  app: PythonServedApp,
  extra: Partial<PythonImageOptions> = {},
): string {
  return pythonRuntimeDockerfile(f, {
    build,
    app,
    port: 8000,
    base: pythonImage("3.14"),
    planFile: "opscrew/plan.yaml",
    ...extra,
  });
}

/** The web command the entrypoint in `dockerfile` execs, as its last line. */
function execLine(dockerfile: string): string {
  const line = dockerfile.split("\n").find((l) => l.startsWith("exec "));
  if (line === undefined) throw new Error("no exec line");
  return line;
}

describe("the Gunicorn image (pythonRuntime gunicorn)", () => {
  const dockerfile = render(DJANGO, { pythonRuntime: "gunicorn" }, DJANGO_SRC_WSGI);

  it("runs Gunicorn's sized WSGI workers with the drain as its graceful timeout and its heartbeat in /tmp", () => {
    expect(execLine(dockerfile)).toBe(
      `exec gunicorn --bind=0.0.0.0:8000 "--workers=\${OPSCREW_PYTHON_WORKERS}" --worker-tmp-dir=/tmp "--graceful-timeout=\${OPSCREW_PYTHON_DRAIN_SECONDS}" --forwarded-allow-ips=${UVICORN_FORWARDED_ALLOW_IPS} --chdir=/app/src config.wsgi:application`,
    );
  });

  it("runs a Django app in a src/ layout from manage.py's folder, with the settings' module name", () => {
    expect(dockerfile).toContain("--chdir=/app/src config.wsgi:application");
    expect(dockerfile).not.toContain("src.config.wsgi");
    // collectstatic runs where manage.py is.
    expect(dockerfile).toMatch(
      /^RUN cd src && export SECRET_KEY=.* python manage\.py collectstatic/m,
    );
  });

  it("trusts forwarded headers only from private and loopback networks", () => {
    expect(UVICORN_FORWARDED_ALLOW_IPS).toBe(
      "127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7",
    );
    expect(dockerfile).not.toMatch(/forwarded-allow-ips=\*/);
  });

  it("adds the pinned Gunicorn when the app lacks it, and fails the build below 23.0", () => {
    expect(dockerfile).toContain(
      `RUN python -c "import gunicorn" 2>/dev/null || pip install gunicorn==${PYPI_PACKAGES.gunicorn}`,
    );
    expect(dockerfile).toMatch(/m\.version\('gunicorn'\).*>= \(23, 0\)/);
    expect(dockerfile).toContain("require gunicorn>=23.0 in the app dependencies");
  });

  it("starts tini without -g and the entrypoint, with no CMD, as uid 10001", () => {
    expect(dockerfile).toContain(
      'ENTRYPOINT ["/usr/local/bin/tini", "--", "/usr/local/bin/opscrew-python-entrypoint"]',
    );
    expect(dockerfile).not.toMatch(/^CMD /m);
    expect(dockerfile).toMatch(/^USER 10001:10001$/m);
    expect(dockerfile).toContain("STOPSIGNAL SIGTERM");
  });

  it("pins tini by SHA-256 for both architectures and takes the build's own", () => {
    for (const arch of ["amd64", "arm64"] as const) {
      expect(dockerfile).toContain(
        `FROM scratch AS opscrew-tini-${arch}\nADD --checksum=sha256:${TOOLS.tini.sha256[arch]} --chmod=755 ${toolDownloadUrl("tini", arch)} /tini`,
      );
    }
    expect(dockerfile).toContain("FROM opscrew-tini-${TARGETARCH} AS opscrew-tini");
    expect(dockerfile).toContain("COPY --from=opscrew-tini /tini /usr/local/bin/tini");
  });

  it("writes T8403's entrypoint into the image, executable", () => {
    const script = pythonEntrypointSh({
      runtime: "gunicorn",
      webCommand: pythonWebCommand(
        "gunicorn",
        {},
        { target: "config.wsgi:application", folder: "src", interface: "wsgi" },
        8000,
      ),
    });
    expect(dockerfile).toContain(
      `COPY --chmod=755 <<'OPSCREW_EOF' ${PYTHON_ENTRYPOINT_PATH}\n${script.trimEnd()}\nOPSCREW_EOF\n`,
    );
  });

  it("sets the sizer's budget for Gunicorn in the image", () => {
    const env = pythonSizerEnv("gunicorn", {});
    expect(env).toEqual({
      OPSCREW_PYTHON_CPU_MULTIPLIER: "2",
      OPSCREW_PYTHON_RESERVE_MB: "96",
      OPSCREW_PYTHON_PER_WORKER_MB: "64",
    });
    expect(dockerfile).toContain(
      "ENV OPSCREW_PYTHON_CPU_MULTIPLIER=2 OPSCREW_PYTHON_RESERVE_MB=96 OPSCREW_PYTHON_PER_WORKER_MB=64\n",
    );
  });

  it("keeps the app's files root's and the Python settings of the generated image", () => {
    expect(dockerfile).toMatch(/^COPY \. \.$/m);
    expect(dockerfile).not.toContain("--chown");
    expect(dockerfile).toContain("ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1");
    expect(dockerfile).toContain(`FROM ${IMAGES.python.ref}`);
  });

  it("serves a Flask app factory", () => {
    const flask = render(FLASK, { pythonRuntime: "gunicorn" }, FLASK_FACTORY);
    expect(execLine(flask)).toMatch(/ 'app:create_app\(\)'$/);
    expect(flask).not.toContain("--chdir");
    expect(flask).not.toContain("collectstatic");
  });
});

describe("pythonMaxRequests", () => {
  it("replaces a Gunicorn worker after that many requests, with a tenth of it as jitter", () => {
    const line = execLine(
      render(FLASK, { pythonRuntime: "gunicorn", pythonMaxRequests: 1000 }, FLASK_FACTORY),
    );
    expect(line).toContain(" --max-requests=1000 --max-requests-jitter=100 ");
  });

  it("gives a small maximum a jitter of 1, and 0 or absent means never", () => {
    expect(pythonWebCommand("gunicorn", { pythonMaxRequests: 5 }, WSGI_AT_ROOT, 1)).toContain(
      "--max-requests-jitter=1",
    );
    for (const pythonMaxRequests of [0, undefined]) {
      const words = pythonWebCommand(
        "uvicorn",
        pythonMaxRequests === undefined ? {} : { pythonMaxRequests },
        { ...WSGI_AT_ROOT, interface: "asgi" },
        1,
      );
      expect(words.join(" ")).not.toMatch(/max-requests/);
    }
  });

  it("uses Uvicorn's limit and jitter, and needs Uvicorn 0.41 for the jitter", () => {
    const dockerfile = render(
      FASTAPI,
      { pythonRuntime: "uvicorn", pythonMaxRequests: 500 },
      FASTAPI_APP,
    );
    expect(execLine(dockerfile)).toContain(
      " --limit-max-requests=500 --limit-max-requests-jitter=50 ",
    );
    expect(dockerfile).toMatch(/m\.version\('uvicorn'\).*>= \(0, 41\)/);
  });
});

describe("the Gunicorn image with Uvicorn's workers (pythonRuntime gunicorn-uvicorn)", () => {
  const dockerfile = render(FASTAPI, { pythonRuntime: "gunicorn-uvicorn" }, FASTAPI_APP);

  it("runs uvicorn-worker's class, Uvicorn's worker for Gunicorn", () => {
    expect(execLine(dockerfile)).toBe(
      `exec gunicorn --bind=0.0.0.0:8000 "--workers=\${OPSCREW_PYTHON_WORKERS}" --worker-class=uvicorn_worker.UvicornWorker --worker-tmp-dir=/tmp "--graceful-timeout=\${OPSCREW_PYTHON_DRAIN_SECONDS}" --forwarded-allow-ips=${UVICORN_FORWARDED_ALLOW_IPS} app.main:api`,
    );
  });

  it("adds the pinned Gunicorn and uvicorn-worker when the app lacks them", () => {
    expect(dockerfile).toContain(`pip install gunicorn==${PYPI_PACKAGES.gunicorn}`);
    expect(dockerfile).toContain(
      `RUN python -c "import uvicorn_worker" 2>/dev/null || pip install uvicorn_worker==${PYPI_PACKAGES.uvicorn_worker}`,
    );
    expect(dockerfile).toMatch(/m\.version\('gunicorn'\).*>= \(23, 0\)/);
  });

  it("fails the build below Uvicorn 0.31, whose proxy headers take Gunicorn's network ranges", () => {
    expect(dockerfile).toMatch(/m\.version\('uvicorn'\).*>= \(0, 31\)/);
    expect(dockerfile).toContain("require uvicorn>=0.31 in the app dependencies");
  });

  it("sets the ASGI budget", () => {
    expect(dockerfile).toContain(
      "ENV OPSCREW_PYTHON_CPU_MULTIPLIER=1 OPSCREW_PYTHON_RESERVE_MB=96 OPSCREW_PYTHON_PER_WORKER_MB=80\n",
    );
  });

  it("runs Django's ASGI app from manage.py's folder", () => {
    const django = render(DJANGO, { pythonRuntime: "gunicorn-uvicorn" }, DJANGO_SRC_ASGI);
    expect(execLine(django)).toMatch(/ --chdir=\/app\/src config\.asgi:application$/);
  });
});

describe("the Uvicorn image (pythonRuntime uvicorn)", () => {
  const dockerfile = render(FASTAPI, { pythonRuntime: "uvicorn" }, FASTAPI_APP);

  it("runs Uvicorn's sized workers with the drain as its graceful shutdown", () => {
    expect(execLine(dockerfile)).toBe(
      `exec uvicorn --host=0.0.0.0 --port=8000 "--workers=\${OPSCREW_PYTHON_WORKERS}" "--timeout-graceful-shutdown=\${OPSCREW_PYTHON_DRAIN_SECONDS}" --proxy-headers --forwarded-allow-ips=${UVICORN_FORWARDED_ALLOW_IPS} app.main:api`,
    );
  });

  it("adds the pinned Uvicorn when the app lacks it, and fails the build below 0.31", () => {
    expect(dockerfile).toContain(`pip install uvicorn==${PYPI_PACKAGES.uvicorn}`);
    expect(dockerfile).toMatch(/m\.version\('uvicorn'\).*>= \(0, 31\)/);
    expect(dockerfile).not.toContain("gunicorn");
  });

  it("imports Django's ASGI app from manage.py's folder (--app-dir)", () => {
    const django = render(DJANGO, { pythonRuntime: "uvicorn" }, DJANGO_SRC_ASGI);
    expect(execLine(django)).toMatch(/ --app-dir=\/app\/src config\.asgi:application$/);
  });

  it("sets a fixed worker count and a worker's memory in the image", () => {
    const fixed = render(
      FASTAPI,
      { pythonRuntime: "uvicorn", pythonWorkers: 3, pythonWorkerMemoryMb: 200 },
      FASTAPI_APP,
    );
    expect(fixed).toContain(
      "ENV OPSCREW_PYTHON_CPU_MULTIPLIER=1 OPSCREW_PYTHON_RESERVE_MB=96 OPSCREW_PYTHON_PER_WORKER_MB=200 OPSCREW_PYTHON_FIXED_WORKERS=3\n",
    );
  });
});

describe("the Granian image (pythonRuntime granian)", () => {
  const dockerfile = render(FASTAPI, { pythonRuntime: "granian" }, FASTAPI_APP);

  it("runs Granian's sized workers over the app's interface, killing a worker only after the drain", () => {
    expect(execLine(dockerfile)).toBe(
      `exec granian --host=0.0.0.0 --port=8000 --interface=asgi "--workers=\${OPSCREW_PYTHON_WORKERS}" "--workers-kill-timeout=\${OPSCREW_PYTHON_DRAIN_SECONDS}" --respawn-failed-workers app.main:api`,
    );
  });

  it("respawns a worker that dies, instead of stopping every worker and exiting", () => {
    expect(execLine(dockerfile)).toContain(" --respawn-failed-workers ");
  });

  it("trusts no forwarded header itself: Granian has no setting for it, so the app's framework decides", () => {
    expect(dockerfile).not.toMatch(/forwarded|proxy-headers/);
  });

  it("adds the pinned Granian when the app lacks it, and fails the build below 2.8.5", () => {
    expect(dockerfile).toContain(
      `RUN python -c "import granian" 2>/dev/null || pip install granian==${PYPI_PACKAGES.granian}`,
    );
    expect(dockerfile).toMatch(/m\.version\('granian'\).*\[:3\]\) >= \(2, 8, 5\)/);
    expect(dockerfile).toContain("require granian>=2.8.5 in the app dependencies");
    expect(dockerfile).not.toMatch(/gunicorn|uvicorn/);
  });

  it("sets Granian's budget", () => {
    expect(dockerfile).toContain(
      "ENV OPSCREW_PYTHON_CPU_MULTIPLIER=1 OPSCREW_PYTHON_RESERVE_MB=64 OPSCREW_PYTHON_PER_WORKER_MB=64\n",
    );
  });

  it("serves Flask's app factory over WSGI (--factory, without the parentheses)", () => {
    const flask = render(FLASK, { pythonRuntime: "granian" }, FLASK_FACTORY);
    expect(execLine(flask)).toMatch(/ --interface=wsgi .* --factory app:create_app$/);
  });

  it("runs Django from manage.py's folder (--working-dir), over ASGI unless the plan says WSGI", () => {
    const asgi = render(DJANGO, { pythonRuntime: "granian" }, DJANGO_SRC_ASGI);
    expect(execLine(asgi)).toMatch(
      / --interface=asgi .* --working-dir=\/app\/src config\.asgi:application$/,
    );
    const wsgi = render(
      DJANGO,
      { pythonRuntime: "granian", pythonInterface: "wsgi" },
      DJANGO_SRC_WSGI,
    );
    expect(execLine(wsgi)).toMatch(/ --interface=wsgi .* config\.wsgi:application$/);
  });

  it("serves a plain RSGI app when the plan says so", () => {
    const rsgi = render(
      FASTAPI,
      { pythonRuntime: "granian", pythonInterface: "rsgi" },
      { target: "app:rsgi", framework: "python" },
    );
    expect(execLine(rsgi)).toContain(" --interface=rsgi ");
  });
});

describe("the Hypercorn image (pythonRuntime hypercorn)", () => {
  const dockerfile = render(FASTAPI, { pythonRuntime: "hypercorn" }, FASTAPI_APP);

  it("runs one Hypercorn worker with the drain as its graceful timeout", () => {
    expect(execLine(dockerfile)).toBe(
      `exec hypercorn --bind=0.0.0.0:8000 --workers=1 "--graceful-timeout=\${OPSCREW_PYTHON_DRAIN_SECONDS}" app.main:api`,
    );
    expect(dockerfile).not.toMatch(/forwarded|proxy-headers/);
  });

  it("always runs one worker, whatever pythonWorkers says, and sizes none (pgjones/hypercorn#386)", () => {
    for (const pythonWorkers of [undefined, "auto", 4] as const) {
      const fixed = render(
        FASTAPI,
        pythonWorkers === undefined
          ? { pythonRuntime: "hypercorn" }
          : { pythonRuntime: "hypercorn", pythonWorkers },
        FASTAPI_APP,
      );
      expect(execLine(fixed)).toContain(" --workers=1 ");
      expect(fixed).not.toContain("OPSCREW_PYTHON_WORKERS");
      expect(fixed).not.toContain("opscrew_python_size");
      expect(fixed).toContain("# Hypercorn runs one worker: pgjones/hypercorn#386");
    }
  });

  it("serves Flask's app factory over WSGI", () => {
    const flask = render(FLASK, { pythonRuntime: "hypercorn" }, FLASK_FACTORY);
    expect(execLine(flask)).toMatch(/ 'app:create_app\(\)'$/);
  });

  it("replaces a worker after pythonMaxRequests, with a tenth as jitter, and needs 0.16 for it", () => {
    const limited = render(
      FASTAPI,
      { pythonRuntime: "hypercorn", pythonMaxRequests: 1000 },
      FASTAPI_APP,
    );
    expect(execLine(limited)).toContain(" --max-requests=1000 --max-requests-jitter=100 ");
    expect(limited).toMatch(/m\.version\('hypercorn'\).*>= \(0, 16\)/);
  });

  it("adds the pinned Hypercorn when the app lacks it, and fails the build below 0.14", () => {
    expect(dockerfile).toContain(
      `RUN python -c "import hypercorn" 2>/dev/null || pip install hypercorn==${PYPI_PACKAGES.hypercorn}`,
    );
    expect(dockerfile).toMatch(/m\.version\('hypercorn'\).*>= \(0, 14\)/);
  });

  it("runs Django from manage.py's folder (env --chdir, Hypercorn has no setting for it)", () => {
    const django = render(DJANGO, { pythonRuntime: "hypercorn" }, DJANGO_SRC_ASGI);
    expect(execLine(django)).toMatch(
      /^exec env --chdir=\/app\/src hypercorn .* config\.asgi:application$/,
    );
  });
});

describe("the Daphne image (pythonRuntime daphne)", () => {
  const dockerfile = render(DJANGO, { pythonRuntime: "daphne" }, DJANGO_SRC_ASGI);

  it("runs Daphne's one process from manage.py's folder, with no workers and no sizer budget", () => {
    expect(execLine(dockerfile)).toBe(
      "exec env --chdir=/app/src daphne --bind=0.0.0.0 --port=8000 config.asgi:application",
    );
    expect(dockerfile).not.toContain("OPSCREW_PYTHON_CPU_MULTIPLIER");
    expect(dockerfile).not.toContain("opscrew_python_size");
  });

  it("trusts no forwarded header: Daphne's --proxy-headers would take them from any address", () => {
    expect(dockerfile).not.toContain("--proxy-headers");
  });

  it("adds the pinned Daphne when the app lacks it, and fails the build below 4.2.2", () => {
    expect(dockerfile).toContain(
      `RUN python -c "import daphne" 2>/dev/null || pip install daphne==${PYPI_PACKAGES.daphne}`,
    );
    expect(dockerfile).toMatch(/m\.version\('daphne'\).*>= \(4, 2, 2\)/);
  });

  it("runs Django with manage.py at the app's root as it is", () => {
    const root = render(
      DJANGO,
      { pythonRuntime: "daphne" },
      { target: "config.asgi:application", framework: "django" },
    );
    expect(execLine(root)).toBe("exec daphne --bind=0.0.0.0 --port=8000 config.asgi:application");
  });
});

describe("the images' snapshots", () => {
  it.each([
    ["gunicorn, Django in src/, cron and a kept folder", DJANGO, "gunicorn", DJANGO_SRC_WSGI],
    ["gunicorn-uvicorn, FastAPI", FASTAPI, "gunicorn-uvicorn", FASTAPI_APP],
    ["uvicorn, FastAPI", FASTAPI, "uvicorn", FASTAPI_APP],
    ["granian, Flask's app factory over WSGI", FLASK, "granian", FLASK_FACTORY],
    ["hypercorn, Django in src/ over ASGI", DJANGO, "hypercorn", DJANGO_SRC_ASGI],
    ["daphne, Django Channels in src/", DJANGO, "daphne", DJANGO_SRC_ASGI],
  ] as const)("%s", (name, f, runtime, app) => {
    const extra: Partial<PythonImageOptions> = name.includes("cron")
      ? { cron: "amd64", kept: { files: "/app/media" } }
      : {};
    const maxRequests = PYTHON_RUNTIME_MATRIX[runtime].maxRequests
      ? { pythonMaxRequests: 1000 }
      : {};
    expect(render(f, { pythonRuntime: runtime, ...maxRequests }, app, extra)).toMatchSnapshot();
  });
});

describe("what the renderer refuses", () => {
  it("writes an image for every Python runtime", () => {
    for (const runtime of PYTHON_RUNTIMES) {
      const app =
        runtime === "daphne"
          ? DJANGO_SRC_ASGI
          : runtime === "gunicorn"
            ? FLASK_FACTORY
            : FASTAPI_APP;
      expect(() => render(FASTAPI, { pythonRuntime: runtime }, app), runtime).not.toThrow();
    }
  });

  it("refuses a framework other than Django on Daphne, Django Channels' server", () => {
    expect(() => render(FASTAPI, { pythonRuntime: "daphne" }, FASTAPI_APP)).toThrow(
      /pythonRuntime "daphne" can't serve this fastapi app: Daphne serves only Django apps/,
    );
  });

  it("refuses an interface the framework doesn't speak or the runtime doesn't serve", () => {
    expect(() =>
      render(FASTAPI, { pythonRuntime: "granian", pythonInterface: "rsgi" }, FASTAPI_APP),
    ).toThrow(/this fastapi app is an ASGI app, not RSGI; set pythonInterface to "asgi"/);
    expect(() =>
      render(FLASK, { pythonRuntime: "granian", pythonInterface: "asgi" }, FLASK_FACTORY),
    ).toThrow(/this flask app is a WSGI app, not ASGI; set pythonInterface to "wsgi"/);
    expect(() =>
      render(DJANGO, { pythonRuntime: "daphne", pythonInterface: "wsgi" }, DJANGO_SRC_WSGI),
    ).toThrow(/pythonRuntime "daphne" can't serve this django app over WSGI: it serves only ASGI/);
  });

  it("refuses an ASGI framework on Gunicorn's WSGI workers", () => {
    expect(() => render(FASTAPI, { pythonRuntime: "gunicorn" }, FASTAPI_APP)).toThrow(
      /Gunicorn's own workers serve only WSGI apps/,
    );
    expect(() =>
      render(FASTAPI, { pythonRuntime: "gunicorn" }, { target: "a:app", framework: "starlette" }),
    ).toThrow(/serve only WSGI apps/);
    expect(() =>
      render(FASTAPI, { pythonRuntime: "uvicorn" }, { target: "a:app", framework: "starlette" }),
    ).not.toThrow();
  });

  it("refuses Flask on an ASGI runtime", () => {
    expect(() => render(FLASK, { pythonRuntime: "uvicorn" }, FLASK_FACTORY)).toThrow(
      /it serves only ASGI apps/,
    );
  });

  it("refuses an entrypoint that isn't module:callable", () => {
    for (const target of ["app", "app:api; rm -rf /", "app.main:api$(x)", "../app:api", ":api"]) {
      expect(() =>
        render(FASTAPI, { pythonRuntime: "uvicorn" }, { ...FASTAPI_APP, target }),
      ).toThrow(/is not a Python module and callable/);
    }
  });

  it("refuses a Django entrypoint outside manage.py's folder, or a folder with . or ..", () => {
    expect(() =>
      render(DJANGO, { pythonRuntime: "gunicorn" }, { ...DJANGO_SRC_WSGI, managePyFolder: "web" }),
    ).toThrow(/is not in the folder of manage\.py \(web\)/);
    for (const managePyFolder of ["..", "./src", "src/../src"]) {
      expect(() =>
        render(DJANGO, { pythonRuntime: "gunicorn" }, { ...DJANGO_SRC_WSGI, managePyFolder }),
      ).toThrow(/is not in the folder of manage\.py/);
    }
  });

  it("runs a Django app with manage.py at the app's root from there", () => {
    const line = execLine(
      render(
        DJANGO,
        { pythonRuntime: "gunicorn" },
        { target: "mysite.wsgi:application", framework: "django" },
      ),
    );
    expect(line).toMatch(/ mysite\.wsgi:application$/);
    expect(line).not.toContain("--chdir");
  });
});

describe("renderDockerAssets with a Python runtime", () => {
  const build = (pythonRuntime?: AppBuild["pythonRuntime"]): AppBuild =>
    ({
      builder: "generated-dockerfile",
      chosen: "auto",
      reason: "test",
      runtime: { language: "python", version: "3.14" },
      probe: "python",
      ...(pythonRuntime === undefined ? {} : { pythonRuntime }),
    }) as AppBuild;

  it("writes the runtime's image when the plan sets pythonRuntime", () => {
    const [file] = renderDockerAssets(FASTAPI, {
      appPort: 8000,
      healthPath: "/health",
      app: { build: build("uvicorn") },
      pythonApp: FASTAPI_APP,
    });
    expect(file?.path).toBe("Dockerfile");
    expect(file?.content).toBe(render(FASTAPI, { pythonRuntime: "uvicorn" }, FASTAPI_APP));
  });

  it("writes the stack's image when it doesn't", () => {
    const [file] = renderDockerAssets(FASTAPI, {
      appPort: 8000,
      healthPath: "/health",
      app: { build: build() },
      pythonApp: FASTAPI_APP,
    });
    expect(file?.content).not.toContain("tini");
  });

  it("needs the app's entrypoint for a Python runtime", () => {
    expect(() =>
      renderDockerAssets(FASTAPI, {
        appPort: 8000,
        healthPath: "/",
        app: { build: build("uvicorn") },
      }),
    ).toThrow(/without the app's entrypoint/);
  });

  it("refuses pythonRuntime on an app that isn't a Python stack", () => {
    const node: ProjectFacts = { ...FASTAPI, languages: ["javascript"], frameworks: [] };
    expect(() =>
      renderDockerAssets(
        { ...node, build: { startCommand: "node server.js" } },
        {
          appPort: 3000,
          healthPath: "/",
          app: { build: build("uvicorn") },
          pythonApp: FASTAPI_APP,
        },
      ),
    ).toThrow(/pythonRuntime "uvicorn" is only for a Python app/);
  });
});

describe("the folders a volume keeps", () => {
  it("are made and given to uid 10001 after the app's root-owned files, so a folder in the repository is the app's", () => {
    const dockerfile = render(FLASK, { pythonRuntime: "gunicorn" }, FLASK_FACTORY, {
      kept: {
        sqlite: "/app/data",
        files: "/app/media",
        volumes: [{ name: "uploads", folder: "/srv/uploads" }],
      },
    });
    const lines = dockerfile.split("\n");
    const chown =
      "RUN mkdir -p /app/data /app/media /srv/uploads && chown -R 10001:10001 /app/data /app/media /srv/uploads";
    expect(lines).toContain(chown);
    expect(lines.indexOf(chown)).toBeGreaterThan(lines.indexOf("COPY . ."));
    expect(lines.indexOf(chown)).toBeLessThan(lines.indexOf("USER 10001:10001"));
  });

  it("adds nothing without one", () => {
    expect(render(FLASK, { pythonRuntime: "gunicorn" }, FLASK_FACTORY)).not.toContain("chown");
  });
});

/** A fixture app's Python files, with paths relative to the app. */
function fixtureFiles(name: string): { path: string; content: string }[] {
  const root = fileURLToPath(new URL(`./__fixtures__/${name}`, import.meta.url));
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".py"))
    .map((path) => ({
      path: path.replaceAll("\\", "/"),
      content: readFileSync(join(root, path), "utf8"),
    }));
}

describe("OpsCrew's Python runtime check (T8406)", () => {
  interface CheckedApp {
    framework: PythonFramework;
    facts: ProjectFacts;
    wsgi?: PythonServedApp;
    asgi?: PythonServedApp;
    rsgi?: PythonServedApp;
  }

  /** How each fixture app under `__fixtures__` is served; a new fixture needs its entry here. */
  const SERVED: Readonly<Record<string, CheckedApp>> = {
    "django-src": {
      framework: "django",
      facts: DJANGO,
      wsgi: DJANGO_SRC_WSGI,
      asgi: DJANGO_SRC_ASGI,
    },
    "django-channels": { framework: "django", facts: DJANGO, asgi: DJANGO_SRC_ASGI },
    fastapi: {
      framework: "fastapi",
      facts: FASTAPI,
      asgi: { target: "main:app", framework: "fastapi" },
    },
    flask: { framework: "flask", facts: FLASK, wsgi: FLASK_FACTORY },
  };

  const FIXTURE_NAMES = readdirSync(new URL("./__fixtures__/", import.meta.url), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  /** No fixture is an RSGI app, which only Granian serves: a plain one, with no files to read. */
  const RSGI_APP: CheckedApp = {
    framework: "python",
    facts: facts(),
    rsgi: { target: "app:rsgi", framework: "python" },
  };

  /** Every runtime that serves an app, over each interface the app has. */
  const CASES = [
    ...FIXTURE_NAMES.map((name) => ({ name, fixture: true, served: SERVED[name] })),
    { name: "plain RSGI", fixture: false, served: RSGI_APP },
  ].flatMap(({ name, fixture, served }) =>
    served === undefined
      ? []
      : PYTHON_RUNTIMES.flatMap((runtime) => {
          const row = PYTHON_RUNTIME_MATRIX[runtime];
          const frameworks: readonly PythonFramework[] = row.frameworks;
          if (!frameworks.includes(served.framework)) return [];
          const interfaces: readonly PythonInterface[] = row.interfaces;
          return PYTHON_INTERFACES.flatMap((pythonInterface) => {
            const app = served[pythonInterface];
            if (app === undefined || !interfaces.includes(pythonInterface)) return [];
            return [
              {
                name,
                fixture,
                framework: served.framework,
                facts: served.facts,
                runtime,
                pythonInterface,
                app,
              },
            ];
          });
        }),
  );

  it("covers every fixture app, every runtime and every interface", () => {
    expect(FIXTURE_NAMES).toEqual(Object.keys(SERVED).sort());
    expect(new Set(CASES.filter((c) => c.fixture).map((c) => c.name))).toEqual(
      new Set(FIXTURE_NAMES),
    );
    expect(new Set(CASES.map((c) => c.runtime))).toEqual(new Set(PYTHON_RUNTIMES));
    expect(new Set(CASES.map((c) => c.pythonInterface))).toEqual(new Set(PYTHON_INTERFACES));
    expect(CASES.filter((c) => c.pythonInterface === "rsgi").map((c) => c.runtime)).toEqual([
      "granian",
    ]);
  });

  it.each(CASES.map((c) => [c.name, c.runtime, c.pythonInterface, c] as const))(
    "passes the %s app on %s over %s: the image, its entrypoint and the app's files",
    (_n, runtime, pythonInterface, c) => {
      vi.mocked(checkPythonRuntimeConfig).mockClear();
      const build = {
        pythonRuntime: runtime,
        ...(runtime === "granian" ? { pythonInterface } : {}),
      };
      const dockerfile = render(c.facts, build, c.app);
      // The renderer checked the image it wrote, entrypoint included.
      expect(vi.mocked(checkPythonRuntimeConfig).mock.calls).toEqual([
        [{ framework: c.framework, files: [{ path: "Dockerfile", content: dockerfile }] }],
      ]);
      expect(execLine(dockerfile)).toMatch(/^exec /);
      if (runtime === "granian") {
        expect(execLine(dockerfile)).toContain(` --interface=${pythonInterface} `);
      }
      const app = c.fixture ? fixtureFiles(c.name) : [];
      expect(app.length > 0).toBe(c.fixture);
      const files = [{ path: "Dockerfile", content: dockerfile }, ...app];
      expect(checkPythonRuntimeConfig({ framework: c.framework, files })).toEqual([]);
    },
  );

  it("reads the server's command in the image's entrypoint", () => {
    const uvicorn = render(FASTAPI, { pythonRuntime: "uvicorn" }, FASTAPI_APP);
    const trusted = `--forwarded-allow-ips=${UVICORN_FORWARDED_ALLOW_IPS}`;
    expect(uvicorn).toContain(trusted);
    const open = uvicorn.replace(trusted, "--forwarded-allow-ips=*");
    const findings = checkPythonRuntimeConfig({
      framework: "fastapi",
      files: [{ path: "Dockerfile", content: open }],
    });
    expect(findings.map((f) => `${f.severity} ${f.ruleId}`)).toEqual([
      "medium python-runtime/forwarded-allow-ips",
    ]);
    expect(findings[0]?.line).toBe(open.split("\n").findIndex((l) => l.startsWith("exec ")) + 1);

    const daphne = render(DJANGO, { pythonRuntime: "daphne" }, DJANGO_SRC_ASGI);
    const trusting = daphne.replace(" daphne --bind", " daphne --proxy-headers --bind");
    expect(trusting).not.toBe(daphne);
    expect(
      checkPythonRuntimeConfig({
        framework: "django",
        files: [{ path: "Dockerfile", content: trusting }],
      }).map((f) => f.ruleId),
    ).toEqual(["python-runtime/daphne-proxy-headers"]);
  });

  it("refuses the image when the check finds anything in it, a warning included", () => {
    vi.mocked(checkPythonRuntimeConfig).mockReturnValueOnce([
      {
        id: "medium",
        ruleId: "python-runtime/forwarded-allow-ips",
        title: "A finding",
        severity: "medium",
        category: "config",
        file: "Dockerfile",
        line: 3,
        description: "What is wrong.",
        remediation: "What to do.",
        source: "opscrew-python-runtime",
      },
    ]);
    expect(() => render(FASTAPI, { pythonRuntime: "uvicorn" }, FASTAPI_APP)).toThrow(
      /OpsCrew refused the Uvicorn image it rendered[\s\S]*This is a fault in OpsCrew, not in your app: please report it as a bug \(opscrew bug-report\)\.[\s\S]*A finding \(Dockerfile:3\): What is wrong\. What to do\./,
    );
  });
});
