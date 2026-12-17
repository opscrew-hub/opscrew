// Feature 084 (T8407): the Python runtime in design. Every runtime is let through the release gate
// here, so the rules are checked as they run once a runtime is enabled; python-runtime-gate.test.ts
// checks today's empty gate.
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PythonRuntimeSignals } from "@opscrew/detect";
import type { AppBuild, DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { makeFacts } from "../testing";
import {
  designPythonBuild,
  installedPythonServers,
  type PythonBuildInput,
  pythonPlanNotes,
  pythonServedApp,
  pythonSetFlags,
} from "./python-runtime";

vi.mock("../../../plan-schema/src/python-runtime-gate", () => ({
  ENABLED_PYTHON_RUNTIMES: [
    "gunicorn",
    "gunicorn-uvicorn",
    "uvicorn",
    "granian",
    "hypercorn",
    "daphne",
  ],
}));

const python = (o: Partial<ProjectFacts> = {}) =>
  makeFacts({ name: "api", languages: ["python"], packageManager: "pip", port: 8000, ...o });
const FASTAPI = python({ frameworks: [{ name: "fastapi", path: "." }] });
const DJANGO = python({ frameworks: [{ name: "django", path: "." }] });
const FLASK = python({ frameworks: [{ name: "flask", path: "." }] });

const FASTAPI_SIGNALS: PythonRuntimeSignals = {
  servers: [],
  gunicornUvicorn: false,
  channels: false,
  asgi: { target: "main:app", file: "main.py", framework: "fastapi" },
  interface: "asgi",
};
const FLASK_SIGNALS: PythonRuntimeSignals = {
  servers: [],
  gunicornUvicorn: false,
  channels: false,
  wsgi: { target: "app:app", file: "app.py", framework: "flask" },
  interface: "wsgi",
};
/** Django without Channels: both entrypoints, served over WSGI. */
const DJANGO_SIGNALS: PythonRuntimeSignals = {
  servers: [],
  gunicornUvicorn: false,
  channels: false,
  asgi: { target: "config.asgi:application", file: "config/asgi.py", framework: "django" },
  wsgi: { target: "config.wsgi:application", file: "config/wsgi.py", framework: "django" },
  interface: "wsgi",
};
const CHANNELS_SIGNALS: PythonRuntimeSignals = {
  ...DJANGO_SIGNALS,
  channels: true,
  interface: "asgi",
};

const COMMAND = "opscrew design";

function input(o: Partial<PythonBuildInput> = {}): PythonBuildInput {
  return {
    facts: FASTAPI,
    signals: FASTAPI_SIGNALS,
    installed: [],
    builder: "generated-dockerfile",
    chosen: "auto",
    command: COMMAND,
    ...o,
  };
}

/** A recorded build, as plan.yaml holds it. */
function recorded(o: Partial<AppBuild> = {}): AppBuild {
  return {
    builder: "generated-dockerfile",
    chosen: "auto",
    reason: "The reason.",
    runtime: { language: "python", version: "3.14" },
    probe: "python",
    ...o,
  };
}

const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    const hint = (error as { hint?: string }).hint;
    return `${(error as Error).message}${hint === undefined ? "" : ` | ${hint}`}`;
  }
  throw new Error("Expected a refusal.");
};

describe("pythonSetFlags", () => {
  it("reads build.pythonRuntime and build.pythonWorkers, and leaves the other flags", () => {
    expect(
      pythonSetFlags([
        "build.pythonRuntime=granian",
        "build.pythonWorkers=4",
        "compute.service=ecs",
      ]),
    ).toEqual({
      settings: { pythonRuntime: "granian", pythonWorkers: 4 },
      rest: ["compute.service=ecs"],
    });
    expect(pythonSetFlags(["build.pythonWorkers=auto"]).settings).toEqual({
      pythonWorkers: "auto",
    });
    expect(pythonSetFlags(undefined)).toEqual({ settings: {}, rest: [] });
  });

  it("lets a later flag for the same setting win", () => {
    expect(
      pythonSetFlags(["build.pythonWorkers=2", "build.pythonWorkers=3"]).settings.pythonWorkers,
    ).toBe(3);
  });

  it("refuses a Python setting --set doesn't take, a flag without a value, and a bad value", () => {
    expect(refusal(() => pythonSetFlags(["build.pythonMaxRequests=100"]))).toBe(
      "--set build.pythonMaxRequests=100 names no Python setting opscrew design takes. | Use build.pythonRuntime and build.pythonWorkers, as --set build.<setting>=<value>; set the app's other Python settings in opscrew/declared.yaml (app.build).",
    );
    expect(refusal(() => pythonSetFlags(["build.pythonWorkers"]))).toBe(
      "--set build.pythonWorkers has no value. | Give it one, as --set build.pythonWorkers=<value>.",
    );
    expect(refusal(() => pythonSetFlags(["build.pythonWorkers=0"]))).toBe(
      '--set build.pythonWorkers=0: build.pythonWorkers takes a whole number from 1 to 64, or "auto". | Change the value of --set build.pythonWorkers, then run opscrew design again.',
    );
    expect(refusal(() => pythonSetFlags(["build.pythonRuntime=waitress"]))).toContain(
      '--set build.pythonRuntime=waitress: build.pythonRuntime must be one of "gunicorn", "gunicorn-uvicorn", "uvicorn", "granian", "hypercorn", "daphne".',
    );
  });
});

describe("designPythonBuild: the runtime and its settings", () => {
  it("takes --set over declared.yaml over plan.yaml, and says where each came from", () => {
    const design = designPythonBuild(
      input({
        set: { pythonWorkers: 4 },
        declared: {
          settings: { pythonRuntime: "granian", pythonWorkers: 2, pythonWorkerMemoryMb: 128 },
          file: "opscrew/declared.yaml",
        },
        recorded: recorded({ pythonRuntime: "uvicorn", pythonInterface: "asgi" }),
      }),
    );
    expect(design.settings).toEqual({
      pythonRuntime: "granian",
      pythonInterface: "asgi",
      pythonWorkers: 4,
      pythonWorkerMemoryMb: 128,
    });
    expect(design.lines).toEqual([
      "The Python build changes in opscrew/plan.yaml:",
      "  app.build.pythonRuntime: uvicorn → granian",
      "  + app.build.pythonWorkers: 4",
      "  + app.build.pythonWorkerMemoryMb: 128",
    ]);
  });

  it("fills pythonInterface from detection, else the interface the runtime serves", () => {
    const of = (o: Partial<PythonBuildInput>) => designPythonBuild(input(o)).settings;
    expect(of({ set: { pythonRuntime: "uvicorn" } })).toEqual({
      pythonRuntime: "uvicorn",
      pythonInterface: "asgi",
    });
    // Django without Channels is served over WSGI where the runtime serves it.
    const django = { facts: DJANGO, signals: DJANGO_SIGNALS };
    expect(of({ ...django, set: { pythonRuntime: "granian" } }).pythonInterface).toBe("wsgi");
    expect(of({ ...django, set: { pythonRuntime: "gunicorn" } }).pythonInterface).toBe("wsgi");
    // An ASGI-only runtime serves its asgi.py.
    expect(of({ ...django, set: { pythonRuntime: "uvicorn" } }).pythonInterface).toBe("asgi");
    expect(
      of({ facts: DJANGO, signals: CHANNELS_SIGNALS, set: { pythonRuntime: "granian" } })
        .pythonInterface,
    ).toBe("asgi");
    expect(
      of({ facts: FLASK, signals: FLASK_SIGNALS, set: { pythonRuntime: "hypercorn" } })
        .pythonInterface,
    ).toBe("wsgi");
  });

  it("keeps the user's pythonInterface, and fills it again when the runtime changes", () => {
    const django = { facts: DJANGO, signals: DJANGO_SIGNALS };
    expect(
      designPythonBuild(
        input({
          ...django,
          declared: {
            settings: { pythonRuntime: "granian", pythonInterface: "asgi" },
            file: "opscrew/declared.yaml",
          },
        }),
      ).settings.pythonInterface,
    ).toBe("asgi");
    // plan.yaml's wsgi was filled for Gunicorn; Uvicorn serves ASGI.
    const changed = designPythonBuild(
      input({
        ...django,
        set: { pythonRuntime: "uvicorn" },
        recorded: recorded({ pythonRuntime: "gunicorn", pythonInterface: "wsgi" }),
      }),
    );
    expect(changed.settings).toEqual({ pythonRuntime: "uvicorn", pythonInterface: "asgi" });
    expect(changed.lines).toEqual([
      "The Python build changes in opscrew/plan.yaml:",
      "  app.build.pythonRuntime: gunicorn → uvicorn",
      "  app.build.pythonInterface: wsgi → asgi",
    ]);
  });

  it("refuses a runtime the app's framework can't use (PYTHON_RUNTIME_MATRIX)", () => {
    expect(
      refusal(() =>
        designPythonBuild(
          input({ facts: FLASK, signals: FLASK_SIGNALS, set: { pythonRuntime: "uvicorn" } }),
        ),
      ),
    ).toBe(
      '--set build.pythonRuntime is "uvicorn", which serves only a Django app, a FastAPI app and a Python app on another framework, and this is a Flask app. | Set it to "gunicorn", "granian" or "hypercorn", or remove it, then run opscrew design again.',
    );
    expect(
      refusal(() =>
        designPythonBuild(
          input({
            declared: { settings: { pythonRuntime: "daphne" }, file: "opscrew/declared.yaml" },
          }),
        ),
      ),
    ).toContain(
      'app.build.pythonRuntime in opscrew/declared.yaml is "daphne", which serves only a Django app, and this is a FastAPI app.',
    );
  });

  it("refuses an interface the runtime or the app doesn't have", () => {
    const django = { facts: DJANGO, signals: DJANGO_SIGNALS };
    const declared = (settings: PythonBuildInput["set"]) => ({
      declared: { settings: settings ?? {}, file: "opscrew/declared.yaml" },
    });
    expect(
      refusal(() =>
        designPythonBuild(
          input({ ...django, ...declared({ pythonRuntime: "gunicorn", pythonInterface: "asgi" }) }),
        ),
      ),
    ).toBe(
      'app.build.pythonInterface in opscrew/declared.yaml is "asgi", and pythonRuntime "gunicorn" (app.build.pythonRuntime in opscrew/declared.yaml) serves only "wsgi". | Set pythonInterface to "wsgi" or remove it, or choose another pythonRuntime, then run opscrew design again.',
    );
    // Detection finds ASGI and WSGI applications only.
    expect(
      refusal(() =>
        designPythonBuild(
          input({ ...declared({ pythonRuntime: "granian", pythonInterface: "rsgi" }) }),
        ),
      ),
    ).toContain(
      "app.build.pythonInterface in opscrew/declared.yaml is \"rsgi\", and OpsCrew finds only ASGI and WSGI applications in an app's code, so its Dockerfile can't start an RSGI one.",
    );
    // A Django project without asgi.py on an ASGI-only server.
    const { asgi: _asgi, ...wsgiOnly } = DJANGO_SIGNALS;
    expect(
      refusal(() =>
        designPythonBuild(
          input({ facts: DJANGO, signals: wsgiOnly, set: { pythonRuntime: "uvicorn" } }),
        ),
      ),
    ).toBe(
      'pythonRuntime "uvicorn" (--set build.pythonRuntime) serves only ASGI apps, and OpsCrew found only a WSGI application in this app (config.wsgi:application in config/wsgi.py). | Choose a runtime that serves it: "gunicorn", "granian" or "hypercorn"; or add the app\'s ASGI application (Django\'s asgi.py), then run opscrew design again.',
    );
    expect(
      refusal(() =>
        designPythonBuild(
          input({
            facts: python(),
            signals: { servers: [], gunicornUvicorn: false, channels: false },
            set: { pythonRuntime: "granian" },
          }),
        ),
      ),
    ).toContain(
      'OpsCrew found no ASGI or WSGI application in the app\'s code (a module and its callable, such as main:app), which its Dockerfile for pythonRuntime "granian" (--set build.pythonRuntime) starts the server with.',
    );
  });

  it("refuses workers for Daphne and maximum requests for Granian, and drops plan.yaml's", () => {
    const channels = { facts: DJANGO, signals: CHANNELS_SIGNALS };
    expect(
      refusal(() =>
        designPythonBuild(
          input({ ...channels, set: { pythonRuntime: "daphne", pythonWorkers: 2 } }),
        ),
      ),
    ).toBe(
      '--set build.pythonWorkers is not for pythonRuntime "daphne" (--set build.pythonRuntime): Daphne runs a single process, with no workers. | Remove it, or choose a runtime with workers, then run opscrew design again.',
    );
    expect(
      refusal(() =>
        designPythonBuild(
          input({
            declared: {
              settings: { pythonRuntime: "granian", pythonMaxRequests: 500 },
              file: "opscrew/declared.yaml",
            },
          }),
        ),
      ),
    ).toContain(
      'app.build.pythonMaxRequests in opscrew/declared.yaml is not for pythonRuntime "granian" (app.build.pythonRuntime in opscrew/declared.yaml): Granian has no maximum of requests per worker.',
    );
    // plan.yaml kept them for the runtime before.
    const switched = designPythonBuild(
      input({
        ...channels,
        set: { pythonRuntime: "daphne" },
        recorded: recorded({
          pythonRuntime: "uvicorn",
          pythonInterface: "asgi",
          pythonWorkers: 4,
          pythonMaxRequests: 500,
        }),
      }),
    );
    expect(switched.settings).toEqual({ pythonRuntime: "daphne", pythonInterface: "asgi" });
    expect(switched.lines).toEqual([
      "The Python build changes in opscrew/plan.yaml:",
      "  app.build.pythonRuntime: uvicorn → daphne",
      "  - app.build.pythonWorkers: 4",
      "  - app.build.pythonMaxRequests: 500",
    ]);
  });

  it("refuses a tuning setting without a runtime, and drops one plan.yaml kept", () => {
    expect(refusal(() => designPythonBuild(input({ set: { pythonWorkers: 4 } })))).toBe(
      "--set build.pythonWorkers needs app.build.pythonRuntime, the server that runs the app, and none is set. | Set one, such as `opscrew design --set build.pythonRuntime=uvicorn`, or remove it.",
    );
    const dropped = designPythonBuild(input({ recorded: recorded({ pythonWorkers: 4 }) }));
    expect(dropped.settings).toEqual({});
    expect(dropped.lines.slice(0, 2)).toEqual([
      "The Python build changes in opscrew/plan.yaml:",
      "  - app.build.pythonWorkers: 4",
    ]);
  });
});

describe("designPythonBuild: the builder", () => {
  it("takes on Railpack only the server Railpack starts for the framework", () => {
    const railpack = { builder: "railpack", chosen: "user" } as const;
    expect(
      designPythonBuild(input({ ...railpack, set: { pythonRuntime: "uvicorn" } })).settings,
    ).toEqual({ pythonRuntime: "uvicorn" });
    expect(
      designPythonBuild(
        input({
          ...railpack,
          facts: DJANGO,
          signals: DJANGO_SIGNALS,
          set: { pythonRuntime: "gunicorn" },
        }),
      ).settings,
    ).toEqual({ pythonRuntime: "gunicorn" });
    expect(
      refusal(() => designPythonBuild(input({ ...railpack, set: { pythonRuntime: "granian" } }))),
    ).toBe(
      'pythonRuntime "granian" (--set build.pythonRuntime) runs only in an image built from a Dockerfile, and Railpack builds this app\'s image (app.build.builder). | Set app.build.builder to generated-dockerfile, so OpsCrew writes the Dockerfile for it, or remove pythonRuntime, then run opscrew design again.',
    );
    // Railpack starts Uvicorn for FastAPI, never Gunicorn's Uvicorn workers.
    expect(
      refusal(() =>
        designPythonBuild(
          input({
            ...railpack,
            facts: DJANGO,
            signals: DJANGO_SIGNALS,
            set: { pythonRuntime: "uvicorn" },
          }),
        ),
      ),
    ).toBe(
      'Railpack builds this app\'s image (app.build.builder) and starts Gunicorn for a Django app, not pythonRuntime "uvicorn" (--set build.pythonRuntime). | Set app.build.builder to generated-dockerfile, so OpsCrew writes the Dockerfile for it, or set pythonRuntime to "gunicorn" or remove it, then run opscrew design again.',
    );
    expect(
      refusal(() =>
        designPythonBuild(
          input({ ...railpack, set: { pythonRuntime: "uvicorn", pythonWorkers: 2 } }),
        ),
      ),
    ).toBe(
      "--set build.pythonWorkers is only for an image built from the Dockerfile OpsCrew writes, and Railpack builds this app's image (app.build.builder). | Set app.build.builder to generated-dockerfile, or remove it, then run opscrew design again.",
    );
  });

  it("refuses every runtime on Buildpacks", () => {
    expect(
      refusal(() =>
        designPythonBuild(
          input({ builder: "buildpacks", chosen: "user", set: { pythonRuntime: "uvicorn" } }),
        ),
      ),
    ).toContain(
      'pythonRuntime "uvicorn" (--set build.pythonRuntime) runs only in an image built by Railpack or from a Dockerfile, and Buildpacks builds this app\'s image (app.build.builder).',
    );
  });

  it("leaves the build-time and runtime settings out for the user's own Dockerfile, with the diff", () => {
    const design = designPythonBuild(
      input({
        builder: "own-dockerfile",
        set: { pythonRuntime: "granian", pythonWorkers: 4 },
        declared: {
          settings: { pythonInterface: "asgi", pythonWorkerMemoryMb: 128 },
          file: "opscrew/declared.yaml",
        },
        recorded: recorded({ pythonRuntime: "uvicorn", pythonMaxRequests: 500 }),
      }),
    );
    // pythonRuntime stays: it sets the runtime's environment and the checks.
    expect(design.settings).toEqual({ pythonRuntime: "granian" });
    expect(design.lines).toEqual([
      "Your own Dockerfile builds the image, and OpsCrew never rewrites it or its entrypoint, so these settings are left out of opscrew/plan.yaml; make the change in your Dockerfile instead:",
      "  - app.build.pythonInterface: asgi (app.build.pythonInterface in opscrew/declared.yaml)",
      "  - app.build.pythonWorkers: 4 (--set build.pythonWorkers)",
      "  - app.build.pythonWorkerMemoryMb: 128 (app.build.pythonWorkerMemoryMb in opscrew/declared.yaml)",
      "The Python build changes in opscrew/plan.yaml:",
      "  app.build.pythonRuntime: uvicorn → granian",
      "  - app.build.pythonMaxRequests: 500",
    ]);
  });
});

describe("designPythonBuild: proposals", () => {
  const proposed = (o: Partial<PythonBuildInput>) => designPythonBuild(input(o));

  it("proposes the server the app installs, with the plan diff, and changes nothing", () => {
    const design = proposed({ installed: ["granian"] });
    expect(design.settings).toEqual({});
    expect(design.lines).toEqual([
      "The app installs Granian: OpsCrew can run it in the image it writes for that server, as a non-root user under tini, with its workers sized from the container's CPUs and memory and the requests in flight finished before it stops. To do so, run `opscrew design --set build.pythonRuntime=granian` (add `--set build.pythonWorkers=<n>` for a fixed number of workers); opscrew/plan.yaml would change:",
      "  + app.build.pythonRuntime: granian",
      "  + app.build.pythonInterface: asgi",
    ]);
  });

  it("proposes Uvicorn for an ASGI app and Gunicorn for a WSGI one when the app installs none", () => {
    expect(proposed({}).lines[0]).toContain(
      "OpsCrew can serve this FastAPI app with Uvicorn, in the image it writes for that server, as a non-root user under tini, with its workers sized",
    );
    expect(proposed({}).lines.slice(1)).toEqual([
      "  + app.build.pythonRuntime: uvicorn",
      "  + app.build.pythonInterface: asgi",
    ]);
    expect(proposed({ facts: DJANGO, signals: DJANGO_SIGNALS }).lines.slice(1)).toEqual([
      "  + app.build.pythonRuntime: gunicorn",
      "  + app.build.pythonInterface: wsgi",
    ]);
    expect(proposed({ facts: FLASK, signals: FLASK_SIGNALS }).lines.slice(1)).toEqual([
      "  + app.build.pythonRuntime: gunicorn",
      "  + app.build.pythonInterface: wsgi",
    ]);
  });

  it("proposes Daphne only for a Channels app that installs it", () => {
    const channels = proposed({
      facts: DJANGO,
      signals: CHANNELS_SIGNALS,
      installed: ["daphne"],
    });
    expect(channels.lines).toEqual([
      "The app uses Django Channels and installs Daphne: OpsCrew can run it in the image it writes for that server, as a non-root user under tini, in one process. Daphne cancels the requests in flight on a plain stop or restart; a deploy lets them finish first. To do so, run `opscrew design --set build.pythonRuntime=daphne`; opscrew/plan.yaml would change:",
      "  + app.build.pythonRuntime: daphne",
      "  + app.build.pythonInterface: asgi",
    ]);
    // Daphne installed without Channels is no reason to serve Django with it.
    expect(
      proposed({ facts: DJANGO, signals: DJANGO_SIGNALS, installed: ["daphne"] }).lines,
    ).toContain("  + app.build.pythonRuntime: gunicorn");
    // Channels without Daphne: an ASGI server that drains.
    expect(proposed({ facts: DJANGO, signals: CHANNELS_SIGNALS }).lines).toContain(
      "  + app.build.pythonRuntime: uvicorn",
    );
  });

  it("says Hypercorn runs one worker when it proposes it", () => {
    expect(proposed({ installed: ["hypercorn"] }).lines[0]).toBe(
      "The app installs Hypercorn: OpsCrew can run it in the image it writes for that server, as a non-root user under tini, with one worker and the requests in flight finished before it stops. To do so, run `opscrew design --set build.pythonRuntime=hypercorn`; opscrew/plan.yaml would change:",
    );
  });

  it("proposes Gunicorn with Uvicorn's workers for an ASGI app that installs both", () => {
    expect(proposed({ installed: ["gunicorn", "uvicorn"] }).lines).toContain(
      "  + app.build.pythonRuntime: gunicorn-uvicorn",
    );
  });

  it("proposes nothing a --set would refuse, nor on another builder", () => {
    // Uvicorn can't serve a Django project without asgi.py: the next that fits is proposed.
    const { asgi: _asgi, ...wsgiOnly } = DJANGO_SIGNALS;
    expect(proposed({ facts: DJANGO, signals: wsgiOnly, installed: ["uvicorn"] }).lines).toContain(
      "  + app.build.pythonRuntime: gunicorn",
    );
    expect(
      proposed({
        facts: python(),
        signals: { servers: [], gunicornUvicorn: false, channels: false },
      }).lines,
    ).toEqual([]);
    expect(proposed({ builder: "own-dockerfile", installed: ["granian"] }).lines).toEqual([]);
    expect(proposed({ builder: "railpack", chosen: "user", installed: ["granian"] }).lines).toEqual(
      [],
    );
  });
});

describe("pythonPlanNotes", () => {
  const plan = (build: Partial<AppBuild>, memoryMb = 512) =>
    ({ app: { memoryMb, build: recorded(build) } }) as DeployPlan;

  it("warns when the workers' budget is more than the container's memory", () => {
    const notes = pythonPlanNotes(
      plan({ pythonRuntime: "gunicorn", pythonWorkers: 8 }),
      FLASK,
      FLASK_SIGNALS,
      COMMAND,
    );
    expect(notes.lines).toEqual([]);
    expect(notes.warnings).toEqual([
      "8 Python workers at 64 MiB each, plus 96 MiB for the server, need 608 MiB, more than the 512 MiB the container has; lower pythonWorkers or pythonWorkerMemoryMb, or give the app more memory. To change them: `opscrew design --set build.pythonWorkers=<n>`, app.build.pythonWorkerMemoryMb in opscrew/declared.yaml, or app.memoryMb in opscrew/plan.yaml.",
    ]);
    // A container too small for one worker, whatever its CPUs.
    expect(
      pythonPlanNotes(plan({ pythonRuntime: "uvicorn" }, 128), FASTAPI, FASTAPI_SIGNALS, COMMAND)
        .warnings[0],
    ).toContain("1 Python worker at 80 MiB each, plus 96 MiB for the server, need 176 MiB");
    // Sized workers fit by construction.
    expect(
      pythonPlanNotes(plan({ pythonRuntime: "uvicorn" }), FASTAPI, FASTAPI_SIGNALS, COMMAND),
    ).toEqual({ lines: [], warnings: [] });
  });

  it("notes Hypercorn's one worker, and proposes Granian or Uvicorn for more", () => {
    expect(
      pythonPlanNotes(plan({ pythonRuntime: "hypercorn" }), FASTAPI, FASTAPI_SIGNALS, COMMAND),
    ).toEqual({
      lines: [
        "Hypercorn runs one worker in OpsCrew's image: with more, the Hypercorn release OpsCrew pins loses the requests in flight when the app stops. For more workers, choose Granian or Uvicorn: `opscrew design --set build.pythonRuntime=granian` or `opscrew design --set build.pythonRuntime=uvicorn`.",
      ],
      warnings: [],
    });
    // Uvicorn doesn't serve a Flask app.
    expect(
      pythonPlanNotes(plan({ pythonRuntime: "hypercorn" }), FLASK, FLASK_SIGNALS, COMMAND).lines[0],
    ).toContain(
      "For more workers, choose Granian: `opscrew design --set build.pythonRuntime=granian`.",
    );
  });

  it("reports Hypercorn's worker settings the image doesn't apply", () => {
    const notes = pythonPlanNotes(
      plan({ pythonRuntime: "hypercorn", pythonWorkers: 4, pythonWorkerMemoryMb: 128 }),
      FASTAPI,
      FASTAPI_SIGNALS,
      COMMAND,
    );
    expect(notes.lines).toEqual([]);
    expect(notes.warnings).toEqual([
      "app.build.pythonWorkers (4) and app.build.pythonWorkerMemoryMb (128) are not applied: Hypercorn runs one worker in OpsCrew's image, since with more, the Hypercorn release OpsCrew pins loses the requests in flight when the app stops. For more workers, choose Granian or Uvicorn: `opscrew design --set build.pythonRuntime=granian` or `opscrew design --set build.pythonRuntime=uvicorn`.",
    ]);
    // One worker is what the image runs.
    expect(
      pythonPlanNotes(
        plan({ pythonRuntime: "hypercorn", pythonWorkers: 1 }),
        FASTAPI,
        FASTAPI_SIGNALS,
        COMMAND,
      ).warnings,
    ).toEqual([]);
  });

  it("says nothing for the user's own Dockerfile or a plan without a runtime", () => {
    expect(
      pythonPlanNotes(
        plan({ builder: "own-dockerfile", pythonRuntime: "hypercorn" }),
        FASTAPI,
        FASTAPI_SIGNALS,
        COMMAND,
      ),
    ).toEqual({ lines: [], warnings: [] });
    expect(pythonPlanNotes(plan({}), FASTAPI, FASTAPI_SIGNALS, COMMAND)).toEqual({
      lines: [],
      warnings: [],
    });
  });
});

async function repo(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-python-runtime-"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

describe("installedPythonServers", () => {
  const detected = (servers: PythonRuntimeSignals["servers"]): PythonRuntimeSignals => ({
    ...FASTAPI_SIGNALS,
    servers,
  });

  it("leaves out a server only another requirements file lists", async () => {
    const root = await repo({
      "requirements.txt": "fastapi==0.115.0\nuvicorn[standard]==0.34.0  # the server\n",
      "requirements-prod.txt": "granian==2.8.5\n",
    });
    // Detection reads every requirements file; the image installs requirements.txt.
    expect(await installedPythonServers(root, FASTAPI, detected(["granian", "uvicorn"]))).toEqual([
      "uvicorn",
    ]);
  });

  it("follows -r includes inside the repository, and never a -c constraints file", async () => {
    const root = await repo({
      "requirements.txt": "-r requirements/base.txt\n--requirement=requirements/web.txt\n",
      "requirements/base.txt": "fastapi[standard]>=0.115\n-c constraints.txt\n",
      "requirements/web.txt": "Granian>=2.8.5\n-r base.txt\n",
      "requirements/constraints.txt": "hypercorn==0.18.0\n",
    });
    expect(
      await installedPythonServers(root, FASTAPI, detected(["granian", "hypercorn", "uvicorn"])),
    ).toEqual(["granian", "uvicorn"]);
  });

  it("stops at an include cycle, a file outside the repository and five levels of includes", async () => {
    const chain: Record<string, string> = { "requirements.txt": "-r r1.txt\n" };
    for (let level = 1; level <= 6; level++) {
      chain[`r${level}.txt`] = level === 6 ? "granian\n" : `-r r${level + 1}.txt\n`;
    }
    expect(await installedPythonServers(await repo(chain), FASTAPI, detected(["granian"]))).toEqual(
      [],
    );
    const root = await repo({
      "app/requirements.txt": "-r ../../outside.txt\n-r loop.txt\n",
      "app/loop.txt": "-r requirements.txt\ndaphne\nchannels[daphne]\n",
    });
    expect(
      await installedPythonServers(
        root,
        python({ appDir: "app" }),
        detected(["daphne", "granian"]),
      ),
    ).toEqual(["daphne"]);
  });

  it("counts uvicorn-worker and fastapi[standard] as Uvicorn, as detection does", async () => {
    const worker = await repo({ "requirements.txt": "gunicorn\nuvicorn_worker\n" });
    expect(
      await installedPythonServers(worker, FASTAPI, detected(["gunicorn", "uvicorn"])),
    ).toEqual(["gunicorn", "uvicorn"]);
  });

  it("takes detection's servers for Poetry, uv and Pipenv, whose image installs the project", async () => {
    const root = await repo({ "pyproject.toml": "[project]\nname = 'api'\n" });
    expect(
      await installedPythonServers(root, python({ packageManager: "uv" }), detected(["granian"])),
    ).toEqual(["granian"]);
  });
});

describe("pythonServedApp", () => {
  const DJANGO_FILES = {
    "requirements.txt": "django==5.2\n",
    "manage.py": "import django\n",
    "config/__init__.py": "",
    "config/settings.py": "INSTALLED_APPS = []\nWSGI_APPLICATION = 'config.wsgi.application'\n",
    "config/asgi.py": "application = None\n",
    "config/wsgi.py": "application = None\n",
  };

  it("gives the entrypoint of the interface the server calls the app over", async () => {
    const root = await repo(DJANGO_FILES);
    const app = (build: Partial<AppBuild>) => pythonServedApp(root, DJANGO, recorded(build));
    expect(await app({ pythonRuntime: "granian", pythonInterface: "wsgi" })).toEqual({
      target: "config.wsgi:application",
      framework: "django",
    });
    expect(await app({ pythonRuntime: "uvicorn", pythonInterface: "asgi" })).toEqual({
      target: "config.asgi:application",
      framework: "django",
    });
    // Without pythonInterface the image serves Django over ASGI where the server can.
    expect(await app({ pythonRuntime: "granian" })).toEqual({
      target: "config.asgi:application",
      framework: "django",
    });
    expect(await app({ pythonRuntime: "gunicorn" })).toEqual({
      target: "config.wsgi:application",
      framework: "django",
    });
  });

  it("names the folder of manage.py for a Django project in a subfolder", async () => {
    const root = await repo(
      Object.fromEntries(
        Object.entries(DJANGO_FILES).map(([path, text]) => [
          path === "requirements.txt" ? path : `src/${path}`,
          text,
        ]),
      ),
    );
    expect(await pythonServedApp(root, DJANGO, recorded({ pythonRuntime: "gunicorn" }))).toEqual({
      target: "src.config.wsgi:application",
      framework: "django",
      managePyFolder: "src",
    });
  });

  it("gives a FastAPI app's one entrypoint, and nothing without a runtime or an entrypoint", async () => {
    const root = await repo({
      "requirements.txt": "fastapi\n",
      "main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
    });
    expect(await pythonServedApp(root, FASTAPI, recorded({ pythonRuntime: "granian" }))).toEqual({
      target: "main:app",
      framework: "fastapi",
    });
    expect(await pythonServedApp(root, FASTAPI, recorded())).toBeUndefined();
    const empty = await repo({ "requirements.txt": "requests\n" });
    expect(
      await pythonServedApp(empty, python(), recorded({ pythonRuntime: "granian" })),
    ).toBeUndefined();
  });
});
