import { join } from "node:path";
import { readTextIfExists } from "@opscrew/core";
import { normalizeAppDir } from "./app-dir";
import { listProjectFiles } from "./files";
import { type Dependency, readUnits } from "./manifests";
import { basenameRel, depthOf, dirnameRel, isWithin, relativeTo } from "./paths";
import { isAppCodeFile, pythonModule } from "./sources";
import { DJANGO_SETTINGS, MAX_SOURCE_FILES, stripComments } from "./trusted-proxy";

/** A production ASGI/WSGI server an app can install (feature 084). */
export type PythonServer = "daphne" | "granian" | "gunicorn" | "hypercorn" | "uvicorn";

/** A web framework whose entrypoint {@link detectPythonRuntime} finds. */
export type PythonWebFramework =
  | "django"
  | "fastapi"
  | "flask"
  | "litestar"
  | "quart"
  | "starlette";

/** An app's ASGI or WSGI callable, as a server is given it. */
export interface PythonEntrypoint {
  /** `module:variable`, the module relative to the app's folder (`config.asgi:application`). */
  target: string;
  /** The file it is in, repo-relative. */
  file: string;
  framework: PythonWebFramework;
}

/**
 * What decides which server runs a Python app (feature 084): the servers its production
 * dependencies install, Django Channels, its ASGI and WSGI entrypoints and the interface it needs.
 * Paths are repo-relative.
 */
export interface PythonRuntimeSignals {
  /** The servers the app installs, an extra's included (`fastapi[standard]`, `channels[daphne]`), sorted. */
  servers: PythonServer[];
  /** True when gunicorn and Uvicorn's worker class (`uvicorn` or `uvicorn-worker`) are both installed. */
  gunicornUvicorn: boolean;
  /** True when Django Channels (`channels`) is installed. */
  channels: boolean;
  /** Django's `ASGI_APPLICATION` or `asgi.py`, else a FastAPI, Starlette, Litestar or Quart app object. */
  asgi?: PythonEntrypoint;
  /** Django's `WSGI_APPLICATION` or `wsgi.py`, else a Flask app object. */
  wsgi?: PythonEntrypoint;
  /**
   * The interface the app is served over: `asgi` for Django with Channels and the ASGI-only
   * frameworks, `wsgi` for Django without Channels and Flask; absent when no entrypoint is found.
   */
  interface?: "asgi" | "wsgi";
}

const SERVERS: readonly PythonServer[] = ["daphne", "granian", "gunicorn", "hypercorn", "uvicorn"];

/** Servers an extra of another package installs. */
const EXTRA_SERVERS: Record<string, Record<string, PythonServer>> = {
  fastapi: { standard: "uvicorn", all: "uvicorn" },
  channels: { daphne: "daphne" },
};

/** An app object of a framework: `app = FastAPI()`, `app: Litestar = litestar.Litestar(...)`. */
const APP_OBJECT =
  /^([A-Za-z_]\w*)\s*(?::\s*[\w.]+\s*)?=\s*(?:[\w.]+\.)?(FastAPI|Starlette|Litestar|Quart|Flask)\(/gm;
const APP_FRAMEWORKS: Record<string, PythonWebFramework> = {
  FastAPI: "fastapi",
  Starlette: "starlette",
  Litestar: "litestar",
  Quart: "quart",
  Flask: "flask",
};
const ASGI_FRAMEWORKS: ReadonlySet<PythonWebFramework> = new Set([
  "fastapi",
  "starlette",
  "litestar",
  "quart",
]);

/** The shallowest path first, then by name. */
const byDepth = (a: string, b: string) => depthOf(a) - depthOf(b) || (a < b ? -1 : 1);

/**
 * The Python runtime signals ({@link PythonRuntimeSignals}) of the app in `appDir` (repo-relative,
 * default the repository root): its dependencies from the folder of its Python manifests (the
 * app's folder, else the repository root), its entrypoints from the code in the app's folder.
 */
export async function detectPythonRuntime(
  root: string,
  appDir = ".",
): Promise<PythonRuntimeSignals> {
  const dir = normalizeAppDir(appDir);
  const { files } = await listProjectFiles(root);
  const read = (file: string) => readTextIfExists(join(root, ...file.split("/")));

  let dependencies: Dependency[] = [];
  for (const folder of dir === "." ? ["."] : [dir, "."]) {
    const [unit] = await readUnits(
      files.filter((file) => dirnameRel(file) === folder),
      read,
    );
    if (unit?.python !== undefined) {
      dependencies = unit.dependencies.filter((dep) => dep.ecosystem === "pypi" && !dep.dev);
      break;
    }
  }
  const installed = new Set(dependencies.map((dep) => dep.name));
  const servers = new Set(SERVERS.filter((server) => installed.has(server)));
  // The uvicorn-worker package (Uvicorn's worker class for gunicorn, moved out of Uvicorn) requires uvicorn.
  if (installed.has("uvicorn-worker")) servers.add("uvicorn");
  for (const dep of dependencies) {
    for (const extra of dep.extras) {
      const server = EXTRA_SERVERS[dep.name]?.[extra];
      if (server !== undefined) servers.add(server);
    }
  }

  const signals: PythonRuntimeSignals = {
    servers: SERVERS.filter((server) => servers.has(server)),
    gunicornUvicorn: servers.has("gunicorn") && servers.has("uvicorn"),
    channels: installed.has("channels"),
  };
  if (installed.size === 0) return signals;

  const code = files
    .filter((file) => file.endsWith(".py") && isWithin(dir, file) && isAppCodeFile(file))
    .sort(byDepth)
    .slice(0, MAX_SOURCE_FILES);
  const entrypoint = (
    file: string,
    variable: string,
    framework: PythonWebFramework,
  ): PythonEntrypoint => ({
    target: `${pythonModule(relativeTo(dir, file))}:${variable}`,
    file,
    framework,
  });

  if (installed.has("django")) {
    for (const kind of ["asgi", "wsgi"] as const) {
      const found = await djangoEntrypoint(kind, code, read);
      if (found !== undefined) signals[kind] = entrypoint(found.file, found.variable, "django");
    }
    if (signals.asgi !== undefined || signals.wsgi !== undefined) {
      signals.interface = signals.channels ? "asgi" : "wsgi";
      return signals;
    }
  }

  for (const file of code) {
    const text = await read(file);
    for (const match of text?.matchAll(APP_OBJECT) ?? []) {
      const framework = APP_FRAMEWORKS[match[2] ?? ""];
      if (match[1] === undefined || framework === undefined || !installed.has(framework)) continue;
      const kind = ASGI_FRAMEWORKS.has(framework) ? "asgi" : "wsgi";
      signals[kind] = entrypoint(file, match[1], framework);
      signals.interface = kind;
      return signals;
    }
  }
  return signals;
}

/**
 * Django's ASGI or WSGI application: the module `ASGI_APPLICATION` or `WSGI_APPLICATION` names in
 * its settings, when its file is among `code`, else the shallowest `asgi.py` or `wsgi.py`.
 */
async function djangoEntrypoint(
  kind: "asgi" | "wsgi",
  code: readonly string[],
  read: (file: string) => Promise<string | undefined>,
): Promise<{ file: string; variable: string } | undefined> {
  const setting = new RegExp(
    `^\\s*${kind.toUpperCase()}_APPLICATION\\s*=\\s*["']([\\w.]+)\\.(\\w+)["']`,
    "m",
  );
  for (const file of code.filter((f) => DJANGO_SETTINGS.test(f))) {
    const match = setting.exec(stripComments((await read(file)) ?? "", "hash"));
    if (match?.[1] === undefined || match[2] === undefined) continue;
    const path = `${match[1].split(".").join("/")}.py`;
    const module = code.find((f) => f === path || f.endsWith(`/${path}`));
    if (module !== undefined) return { file: module, variable: match[2] };
  }
  const file = code.find((f) => basenameRel(f) === `${kind}.py`);
  return file === undefined ? undefined : { file, variable: "application" };
}
