/**
 * Feature 084's hardened images for the Python servers: Gunicorn with its WSGI workers
 * (`gunicorn`), Gunicorn with Uvicorn's ASGI workers (`gunicorn-uvicorn`, the `uvicorn-worker`
 * package's `uvicorn_worker.UvicornWorker`, which Uvicorn 0.54's deprecated `uvicorn.workers`
 * points to) and Uvicorn's own workers (`uvicorn`) (T8404); Granian over ASGI, WSGI or RSGI
 * (`granian`), Hypercorn (`hypercorn`) and Daphne, Django Channels' one-process server (`daphne`)
 * (T8405).
 *
 * The image is the generated Python image (the app's dependencies, supercronic for cron, Django's
 * static files), with the app's files root's, the pinned tini as PID 1 without `-g` and T8403's
 * entrypoint ({@link pythonEntrypointSh}), which sizes the workers and `exec`s the server, as uid
 * 10001. The server's flags:
 * - its workers, `${OPSCREW_PYTHON_WORKERS}`, from the sizer, whose budget the image sets
 *   ({@link pythonSizerEnv}); Daphne runs one process, and Hypercorn one worker until a release
 *   fixes pgjones/hypercorn#386 (with more, its main process terminates the busy workers on
 *   SIGTERM, losing the requests in flight);
 * - the drain, `${OPSCREW_PYTHON_DRAIN_SECONDS}`, which the Compose file sets, as the graceful
 *   shutdown (`--graceful-timeout`, `--timeout-graceful-shutdown`, Granian's
 *   `--workers-kill-timeout`); Daphne has no such setting: on SIGTERM it cancels the requests in
 *   flight, so only kamal-proxy's drain in front of it lets them finish;
 * - Gunicorn's heartbeat files in the `/tmp` tmpfs (`--worker-tmp-dir`), never on the image's
 *   overlay;
 * - forwarded headers trusted from private and loopback networks only, never `*`
 *   (`--forwarded-allow-ips`, network ranges need Gunicorn 23 and Uvicorn 0.31, which the build
 *   checks); Granian and Hypercorn have no setting for it and Daphne's `--proxy-headers` trusts
 *   any address, so those three trust none and pass the headers on to the app, whose framework
 *   decides (Django's `SECURE_PROXY_SSL_HEADER`);
 * - `pythonMaxRequests` with a tenth of it as jitter, so workers aren't replaced all at once
 *   (Gunicorn, Uvicorn, Hypercorn; Granian and Daphne have no such setting);
 * - for Django with `manage.py` in a subfolder, the server runs from there (`--chdir`, Uvicorn's
 *   `--app-dir`, Granian's `--working-dir`, `env --chdir` for Hypercorn and Daphne, which add
 *   the folder they start in to Python's path), with the module name the settings use;
 * - Granian's `--interface` from `pythonInterface`, else the framework's (FastAPI and other ASGI
 *   frameworks ASGI, Flask WSGI, Django ASGI), and an app factory as `--factory`.
 */
import { OpsCrewError, orText } from "@opscrew/core";
import {
  type ProjectFacts,
  PYTHON_RUNTIME_MATRIX,
  PYTHON_RUNTIMES,
  type PythonFramework,
  type PythonInterface,
  type PythonRuntime,
} from "@opscrew/plan-schema";
import { checkPythonRuntimeConfig } from "@opscrew/secops";
import type { BaseImage } from "../docker/images";
import {
  appDirectory,
  copy,
  DJANGO_BUILD_KEY,
  DJANGO_COLLECTSTATIC,
  GENERATED_USERS,
  header,
  type KeptFolders,
  pythonInstall,
  pythonServer,
  runAs,
  supercronic,
  UVICORN_FORWARDED_ALLOW_IPS,
} from "../docker/stacks";
import { type PinArch, TOOLS, toolDownloadUrl } from "../pins";
import {
  PYTHON_ENTRYPOINT_PATH,
  PYTHON_IMAGE_ENTRYPOINT,
  PYTHON_RUNTIME_USER,
  pythonEntrypointSh,
} from "./entrypoint";
import { type PythonSizingFields, pythonSizerEnv } from "./sizer";

/**
 * The app the server runs: detection's entrypoint (`detectPythonRuntime`'s `wsgi` for `gunicorn`
 * and for `granian` with `pythonInterface` `wsgi`, its `asgi` for the others) and, for Django, the
 * folder of `manage.py`.
 */
export interface PythonServedApp {
  /** `module:callable`, the module relative to the app's folder (`src.config.wsgi:application`). */
  target: string;
  /** The framework detection found (`django`, `fastapi`, `flask`, `starlette`, …). */
  framework: string;
  /**
   * Django's `manage.py` folder, relative to the app's folder (`src`); the server runs from it
   * with the module name the settings use (`config.wsgi`). Default `.`.
   */
  managePyFolder?: string;
}

/** The `app.build` fields the image reads. */
export interface PythonImageBuild extends PythonSizingFields {
  pythonRuntime: PythonRuntime;
  pythonInterface?: PythonInterface;
  pythonMaxRequests?: number;
}

/** What the server runs: `target` from the app's folder `folder`, over `interface`. */
export interface PythonServedTarget {
  target: string;
  folder: string;
  interface: PythonInterface;
}

/** What {@link pythonRuntimeDockerfile} renders the image of. */
export interface PythonImageOptions {
  build: PythonImageBuild;
  app: PythonServedApp;
  /** The port the server listens on. */
  port: number;
  base: BaseImage;
  /** The app's plan, which the Dockerfile's notes name. */
  planFile: string;
  /** The image's architecture when the plan has a cron job, for supercronic. */
  cron?: PinArch;
  kept?: KeptFolders;
}

/** The stage that holds the pinned tini for the build's architecture (`TARGETARCH`). */
const TINI_STAGE = "opscrew-tini";

/** The stage that holds the pinned tini for `arch`. */
const tiniStage = (arch: PinArch) => `${TINI_STAGE}-${arch}`;

/** The heredoc end marker of the entrypoint's `COPY`. */
const HEREDOC = "OPSCREW_EOF";

/**
 * The Dockerfile of the image for the plan's Python runtime (module comment), from the app's
 * facts and `options`.
 * The image it writes passes OpsCrew's Python runtime check (`checkPythonRuntimeConfig`, T8406),
 * entrypoint included.
 * @throws Error when that check finds anything in the image, which is a fault of the renderer.
 * @throws OpsCrewError `INVALID_INPUT` for a framework or interface the runtime can't serve
 * (`PYTHON_RUNTIME_MATRIX`), a `pythonInterface` the framework doesn't speak, an entrypoint that
 * isn't `module:callable`, or a Django entrypoint outside `manage.py`'s folder.
 */
export function pythonRuntimeDockerfile(facts: ProjectFacts, options: PythonImageOptions): string {
  const { build, app, port, planFile } = options;
  const runtime = build.pythonRuntime;
  const served = servedTarget(app, servedInterface(runtime, build, app.framework));
  const dir = appDirectory(facts);
  const django = app.framework === "django";
  const webCommand = pythonWebCommand(runtime, build, served, port);
  const entrypoint = pythonEntrypointSh({ runtime, webCommand });
  const sizer =
    runtime === "daphne"
      ? ["# Daphne runs one process: there are no workers to size."]
      : runtime === "hypercorn"
        ? [
            "# Hypercorn runs one worker: pgjones/hypercorn#386 loses the requests in flight on a stop",
            "# with more.",
          ]
        : [
            "# The worker sizer's budget for this server (pythonWorkers, pythonWorkerMemoryMb).",
            `ENV ${Object.entries(pythonSizerEnv(runtime, build))
              .map(([name, value]) => `${name}=${value}`)
              .join(" ")}`,
          ];
  const inFolder = served.folder === "." ? "" : `cd ${served.folder} && `;
  const dockerfile = [
    header(stackOf(app.framework), options.base),
    `# The server: ${SERVER_TITLE[runtime]} (pythonRuntime "${runtime}" in ${planFile}), as uid 10001`,
    runtime === "daphne" || runtime === "hypercorn"
      ? "# under tini."
      : "# under tini, with the workers sized from the container's CPU and memory when it starts.",
    ...(dir === "."
      ? []
      : [`# Built from the repository root; only ${dir} is copied into the image.`]),
    "",
    "# tini, PID 1, pinned by SHA-256 for each architecture; the build downloads only its own.",
    ...(["amd64", "arm64"] as const).flatMap((arch) => [
      `FROM scratch AS ${tiniStage(arch)}`,
      `ADD --checksum=sha256:${TOOLS.tini.sha256[arch]} --chmod=755 ${toolDownloadUrl("tini", arch)} /tini`,
    ]),
    `FROM ${TINI_STAGE}-\${TARGETARCH} AS ${TINI_STAGE}`,
    "",
    `FROM ${options.base.ref}`,
    `ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PORT=${port}`,
    "WORKDIR /app",
    ...supercronic(options.cron, planFile),
    `RUN useradd --create-home --uid ${GENERATED_USERS.python.uid} ${GENERATED_USERS.python.name}`,
    ...pythonInstall(facts, dir),
    "# The server, added (pinned) only when the app's dependencies lack it, at a release OpsCrew's",
    "# flags need.",
    ...SERVER_PACKAGES[runtime].map(pythonServer),
    ...minimumVersions(runtime, build).map(versionCheck),
    "# The app's files stay root's: the app's user reads them and writes only to /tmp and its volumes.",
    copy("COPY", [dir], "."),
    ...keptFolders(options.kept ?? {}),
    ...(django
      ? [
          "# Collects static files at build time when the settings set STATIC_ROOT (skipped otherwise).",
          "# The key below is a throwaway value for this step only; the real SECRET_KEY is set when the",
          "# container runs.",
          `RUN ${inFolder}export ${DJANGO_BUILD_KEY} && ${DJANGO_COLLECTSTATIC}`,
        ]
      : []),
    `COPY --from=${TINI_STAGE} /tini /usr/local/bin/tini`,
    `# OpsCrew's entrypoint: it ${runtime === "daphne" || runtime === "hypercorn" ? "checks the drain and /tmp" : "sizes the workers"}, then starts the server; with a command (a worker,`,
    "# cron, the release command) it runs that instead.",
    `COPY --chmod=755 <<'${HEREDOC}' ${PYTHON_ENTRYPOINT_PATH}`,
    ...heredocBody(entrypoint),
    HEREDOC,
    ...sizer,
    ...runAs(PYTHON_RUNTIME_USER, options.kept ?? {}, planFile),
    `EXPOSE ${port}`,
    "STOPSIGNAL SIGTERM",
    `ENTRYPOINT [${PYTHON_IMAGE_ENTRYPOINT.map((word) => JSON.stringify(word)).join(", ")}]`,
    "",
  ].join("\n");
  // The image is OpsCrew's alone, so a warning in it is as much a fault of the renderer as an error.
  const findings = checkPythonRuntimeConfig({
    framework: pythonMatrixFramework(app.framework),
    files: [{ path: "Dockerfile", content: dockerfile }],
  });
  if (findings.length > 0) {
    throw new Error(
      [
        `OpsCrew refused the ${PYTHON_RUNTIME_NAMES[runtime]} image it rendered for this app. This is a fault in OpsCrew, not in your app: please report it as a bug (opscrew bug-report). OpsCrew's Python runtime check found`,
        ...findings.map(
          (f) =>
            `- ${f.title}${f.file === undefined ? "" : ` (${f.file}${f.line === undefined ? "" : `:${f.line}`})`}: ${f.description} ${f.remediation}`,
        ),
      ].join("\n"),
    );
  }
  return dockerfile;
}

/**
 * The server's command, word by word, for {@link pythonEntrypointSh}: `target` from the folder
 * `folder` of the app's (module comment).
 */
export function pythonWebCommand(
  runtime: PythonRuntime,
  build: Pick<PythonImageBuild, "pythonMaxRequests">,
  served: PythonServedTarget,
  port: number,
): string[] {
  const max = build.pythonMaxRequests ?? 0;
  const jitter = Math.max(1, Math.floor(max / 10));
  const workers = `--workers=\${OPSCREW_PYTHON_WORKERS}`;
  const drain = `\${OPSCREW_PYTHON_DRAIN_SECONDS}`;
  const trusted = `--forwarded-allow-ips=${UVICORN_FORWARDED_ALLOW_IPS}`;
  const at = served.folder === "." ? undefined : `/app/${served.folder}`;
  // Hypercorn and Daphne add the folder they start in to Python's path, and have no flag for it.
  const inFolder = at === undefined ? [] : ["env", `--chdir=${at}`];
  if (runtime === "granian") {
    const factory = served.target.endsWith("()");
    return [
      "granian",
      "--host=0.0.0.0",
      `--port=${port}`,
      `--interface=${served.interface}`,
      workers,
      `--workers-kill-timeout=${drain}`,
      // Without it, Granian stops every worker and exits when one dies.
      "--respawn-failed-workers",
      ...(at === undefined ? [] : [`--working-dir=${at}`]),
      ...(factory ? ["--factory", served.target.slice(0, -2)] : [served.target]),
    ];
  }
  if (runtime === "hypercorn") {
    return [
      ...inFolder,
      "hypercorn",
      `--bind=0.0.0.0:${port}`,
      // One worker until a pinned release fixes pgjones/hypercorn#386: with more, Hypercorn's
      // main process terminates the busy workers on SIGTERM.
      "--workers=1",
      `--graceful-timeout=${drain}`,
      ...(max > 0 ? [`--max-requests=${max}`, `--max-requests-jitter=${jitter}`] : []),
      served.target,
    ];
  }
  if (runtime === "daphne") {
    return [...inFolder, "daphne", "--bind=0.0.0.0", `--port=${port}`, served.target];
  }
  if (runtime === "uvicorn") {
    return [
      "uvicorn",
      "--host=0.0.0.0",
      `--port=${port}`,
      workers,
      `--timeout-graceful-shutdown=${drain}`,
      "--proxy-headers",
      trusted,
      ...(max > 0 ? [`--limit-max-requests=${max}`, `--limit-max-requests-jitter=${jitter}`] : []),
      ...(at === undefined ? [] : [`--app-dir=${at}`]),
      served.target,
    ];
  }
  return [
    "gunicorn",
    `--bind=0.0.0.0:${port}`,
    workers,
    ...(runtime === "gunicorn-uvicorn" ? ["--worker-class=uvicorn_worker.UvicornWorker"] : []),
    "--worker-tmp-dir=/tmp",
    `--graceful-timeout=${drain}`,
    trusted,
    ...(max > 0 ? [`--max-requests=${max}`, `--max-requests-jitter=${jitter}`] : []),
    ...(at === undefined ? [] : [`--chdir=${at}`]),
    served.target,
  ];
}

const SERVER_TITLE: Record<PythonRuntime, string> = {
  gunicorn: "Gunicorn with its WSGI workers",
  "gunicorn-uvicorn": "Gunicorn with Uvicorn's ASGI workers (uvicorn-worker)",
  uvicorn: "Uvicorn with its own workers",
  granian: "Granian with its workers",
  hypercorn: "Hypercorn with one worker",
  daphne: "Daphne, Django Channels' server, in one process",
};

/** Each Python runtime's name in a sentence, for errors and for design's notes. */
export const PYTHON_RUNTIME_NAMES: Readonly<Record<PythonRuntime, string>> = {
  gunicorn: "Gunicorn",
  "gunicorn-uvicorn": "Gunicorn with Uvicorn's workers",
  uvicorn: "Uvicorn",
  granian: "Granian",
  hypercorn: "Hypercorn",
  daphne: "Daphne",
};

/**
 * Makes the folders a volume keeps (`kept`) and gives them, with what the repository holds there,
 * to the app's user: Docker seeds a new volume from the folder, owner included, and the app's files
 * around them stay root's.
 */
function keptFolders(kept: KeptFolders): string[] {
  const folders = [
    kept.sqlite,
    kept.files,
    ...(kept.volumes ?? []).map((volume) => volume.folder),
  ].filter((folder): folder is string => folder !== undefined);
  if (folders.length === 0) return [];
  const list = folders.join(" ");
  return [
    "# The folders a volume keeps are the app's user's, also when the repository already has them.",
    `RUN mkdir -p ${list} && chown -R ${PYTHON_RUNTIME_USER} ${list}`,
  ];
}

/** The packages each server needs, which the image adds when the app's dependencies lack them. */
const SERVER_PACKAGES: Record<PythonRuntime, Parameters<typeof pythonServer>[0][]> = {
  gunicorn: ["gunicorn"],
  "gunicorn-uvicorn": ["gunicorn", "uvicorn_worker"],
  uvicorn: ["uvicorn"],
  granian: ["granian"],
  hypercorn: ["hypercorn"],
  daphne: ["daphne"],
};

/** A package's lowest release OpsCrew's flags need, and why. */
interface MinimumVersion {
  /** The distribution's name, as `importlib.metadata` reads it. */
  name: string;
  major: number;
  minor: number;
  /** Compared only when set. */
  patch?: number;
  why: string;
}

/**
 * The releases {@link pythonWebCommand}'s flags need: network ranges in `--forwarded-allow-ips`
 * (Gunicorn 23.0, Uvicorn 0.31.0; Uvicorn's worker for Gunicorn hands Gunicorn's ranges to
 * Uvicorn's proxy headers), Uvicorn's `--limit-max-requests-jitter` (0.41.0), Granian's
 * `--workers-kill-timeout` as 2.8.5 keeps it (fixed in 2.7.6 and 2.8.5), Hypercorn's own WSGI
 * serving and its closing of idle connections on a graceful stop (0.14) and `--max-requests`
 * (0.16), and Daphne's fixes for CVE-2026-44545 and CVE-2026-44546 (4.2.2).
 */
function minimumVersions(runtime: PythonRuntime, build: PythonImageBuild): MinimumVersion[] {
  const ranges = "trusting forwarded headers from network ranges";
  const gunicorn = { name: "gunicorn", major: 23, minor: 0, why: ranges };
  const limited = (build.pythonMaxRequests ?? 0) > 0;
  if (runtime === "gunicorn") return [gunicorn];
  if (runtime === "gunicorn-uvicorn") {
    return [gunicorn, { name: "uvicorn", major: 0, minor: 31, why: ranges }];
  }
  if (runtime === "granian") {
    const why = "killing a worker only after the drain (--workers-kill-timeout)";
    return [{ name: "granian", major: 2, minor: 8, patch: 5, why }];
  }
  if (runtime === "hypercorn") {
    return limited
      ? [{ name: "hypercorn", major: 0, minor: 16, why: "pythonMaxRequests (--max-requests)" }]
      : [{ name: "hypercorn", major: 0, minor: 14, why: "closing idle connections on a stop" }];
  }
  if (runtime === "daphne") {
    const why = "the fixes for CVE-2026-44545 and CVE-2026-44546";
    return [{ name: "daphne", major: 4, minor: 2, patch: 2, why }];
  }
  return limited
    ? [{ name: "uvicorn", major: 0, minor: 41, why: `${ranges} and jitter on pythonMaxRequests` }]
    : [{ name: "uvicorn", major: 0, minor: 31, why: ranges }];
}

/** A `RUN` that fails the build, with what to do, when the installed `min.name` is older. */
function versionCheck(min: MinimumVersion): string {
  const parts = [min.major, min.minor, ...(min.patch === undefined ? [] : [min.patch])];
  const at = parts.join(".");
  const message = `'OpsCrew: ${min.name} ' + v + ' is installed, and OpsCrew needs ${at} or later for ${min.why}; require ${min.name}>=${at} in the app dependencies.'`;
  return `RUN python -c "import importlib.metadata as m, re, sys; v = m.version('${min.name}'); sys.exit(0 if tuple(int(p) for p in re.findall('[0-9]+', v)[:${parts.length}]) >= (${parts.join(", ")}) else ${message})"`;
}

/** The interface each framework detection names is served over; Django has both. */
const FRAMEWORK_INTERFACE: Readonly<Record<string, PythonInterface>> = {
  fastapi: "asgi",
  starlette: "asgi",
  litestar: "asgi",
  quart: "asgi",
  flask: "wsgi",
};

/** The column of `PYTHON_RUNTIME_MATRIX` for a framework as detection names it. */
export function pythonMatrixFramework(framework: string): PythonFramework {
  return framework === "django" || framework === "fastapi" || framework === "flask"
    ? framework
    : "python";
}

const FRAMEWORK_TITLE: Record<PythonFramework, string> = {
  django: "Django",
  fastapi: "FastAPI",
  flask: "Flask",
  python: "other Python",
};

const upper = (iface: PythonInterface) => iface.toUpperCase();

/** Values to choose from, each in quotes: `"a"`, `"a" or "b"`, `"a", "b" or "c"`. */
export function quotedOr(values: readonly string[]): string {
  return orText(values.map((value) => `"${value}"`));
}

/** The runtimes `PYTHON_RUNTIME_MATRIX` lets serve `framework` over `iface`, for a hint. */
function runtimesFor(framework: PythonFramework, iface: PythonInterface): string {
  const runtimes = PYTHON_RUNTIMES.filter((runtime) => {
    const row = PYTHON_RUNTIME_MATRIX[runtime];
    const interfaces: readonly PythonInterface[] = row.interfaces;
    const frameworks: readonly PythonFramework[] = row.frameworks;
    return interfaces.includes(iface) && frameworks.includes(framework);
  });
  return `Set pythonRuntime to ${quotedOr(runtimes)}.`;
}

/**
 * The interface the server calls the app over: `pythonInterface`, else the one the framework
 * speaks, else ASGI where the runtime serves it (Django, a plain callable), else the runtime's
 * own. Refuses an interface the framework doesn't speak, one the runtime doesn't serve, or a
 * framework the runtime doesn't serve (`PYTHON_RUNTIME_MATRIX`).
 */
function servedInterface(
  runtime: PythonRuntime,
  build: Pick<PythonImageBuild, "pythonInterface">,
  framework: string,
): PythonInterface {
  const row = PYTHON_RUNTIME_MATRIX[runtime];
  const serves: readonly PythonInterface[] = row.interfaces;
  const speaks = FRAMEWORK_INTERFACE[framework];
  const kind = pythonMatrixFramework(framework);
  const chosen =
    build.pythonInterface ??
    speaks ??
    (serves.includes("asgi") ? "asgi" : (serves[0] as PythonInterface));
  if (speaks !== undefined && chosen !== speaks) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `pythonInterface "${chosen}" can't serve this ${framework} app: this ${framework} app is ${speaks === "asgi" ? "an" : "a"} ${upper(speaks)} app, not ${upper(chosen)}; set pythonInterface to "${speaks}", or remove it.`,
      { hint: `Set app.build.pythonInterface to "${speaks}".` },
    );
  }
  if (!serves.includes(chosen)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `pythonRuntime "${runtime}" can't serve this ${framework} app over ${upper(chosen)}: ${runtime === "gunicorn" ? "Gunicorn's own workers serve only WSGI apps" : `it serves only ${serves.map(upper).join(" and ")} apps`}.`,
      { hint: runtimesFor(kind, chosen) },
    );
  }
  const frameworks: readonly PythonFramework[] = row.frameworks;
  if (!frameworks.includes(kind)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `pythonRuntime "${runtime}" can't serve this ${framework} app: ${PYTHON_RUNTIME_NAMES[runtime]} serves only ${frameworks.map((f) => FRAMEWORK_TITLE[f]).join(", ")} apps.`,
      { hint: runtimesFor(kind, chosen) },
    );
  }
  return chosen;
}

/** An importable `module:callable`, or a factory `module:callable()` (Flask's `create_app()`). */
const TARGET = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*:[A-Za-z_]\w*(?:\(\))?$/;

/** A folder of the app's, relative to it, without `.` or `..` steps. */
const FOLDER =
  /^(?!\.{1,2}(?:\/|$))[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9_.-]+)*$/;

/**
 * The target the server imports and the folder it runs from: for Django with `manage.py` in a
 * subfolder, that folder, and the target without it (`src.config.wsgi:application` from `src` is
 * `config.wsgi:application`).
 */
function servedTarget(app: PythonServedApp, iface: PythonInterface): PythonServedTarget {
  if (!TARGET.test(app.target)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The app's entrypoint "${app.target}" is not a Python module and callable (module:callable).`,
      { hint: "Run `opscrew design` again, so detection finds the app's entrypoint." },
    );
  }
  const folder = app.framework === "django" ? (app.managePyFolder ?? ".") : ".";
  if (folder === ".") return { target: app.target, folder, interface: iface };
  const prefix = `${folder.split("/").join(".")}.`;
  if (!FOLDER.test(folder) || !app.target.startsWith(prefix)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The Django entrypoint "${app.target}" is not in the folder of manage.py (${folder}), where the server runs.`,
      { hint: "Name the WSGI or ASGI application in your settings as manage.py imports it." },
    );
  }
  return { target: app.target.slice(prefix.length), folder, interface: iface };
}

/** The generated Python stack a framework's notes name. */
function stackOf(framework: string) {
  if (framework === "django") return "python-django" as const;
  return framework === "fastapi" ? ("python-fastapi" as const) : ("python-generic" as const);
}

/**
 * `content`'s lines for the heredoc, which can't hold its end marker, nor a line a reader of the
 * Dockerfile would take for a `FROM`.
 */
function heredocBody(content: string): string[] {
  const lines = content.trimEnd().split("\n");
  for (const line of lines) {
    if (line === HEREDOC || /^\s*from\s/i.test(line)) {
      throw new Error(`OpsCrew's entrypoint has a line a Dockerfile heredoc can't hold: ${line}`);
    }
  }
  return lines;
}
