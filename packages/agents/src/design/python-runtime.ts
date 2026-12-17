/**
 * Feature 084's Python runtimes in design (T8407): which server runs a Python app and its tuning
 * (`app.build.python*`), from `opscrew design --set build.<field>=<value>`, then
 * `opscrew/declared.yaml`, then `opscrew/plan.yaml` (the user's edits of it); the refusals design
 * makes before it writes anything (a runtime the app's framework or builder can't use, an interface
 * the runtime or the app doesn't have, a setting the runtime has no use for); the settings left out
 * for the user's own Dockerfile, with the plan diff; the proposals, each with the plan diff its
 * `--set` would make; the notes on the plan (the workers' memory, Hypercorn's one worker); the
 * entrypoint the Dockerfile's renderer starts the server with; and the warning for a Dockerfile in
 * the repository that was written for other settings. Detection never switches a runtime by
 * itself: a plan without `pythonRuntime` stays as it was.
 */
import { join, posix } from "node:path";
import { listText, OpsCrewError, orText, readTextIfExists } from "@opscrew/core";
import {
  detectPythonRuntime,
  listProjectFiles,
  type PythonEntrypoint,
  type PythonRuntimeSignals,
  type PythonServer,
} from "@opscrew/detect";
import {
  PYTHON_RUNTIME_NAMES,
  type PythonServedApp,
  pythonMatrixFramework,
  pythonSizing,
  quotedOr,
} from "@opscrew/iac-templates";
import {
  type AppBuild,
  AppBuildSchema,
  type DeployPlan,
  ENABLED_PYTHON_RUNTIMES,
  type ImageBuilder,
  type ProjectFacts,
  PYTHON_BUILD_FIELD_KINDS,
  PYTHON_RUNTIME_MATRIX,
  type PythonBuildField,
  type PythonFramework,
  type PythonInterface,
  type PythonRuntime,
} from "@opscrew/plan-schema";
import { BUILDER_NAMES } from "./builder";
import { appDirOf, under } from "./code-changes";

/** The Python fields of `app.build` ({@link PYTHON_BUILD_FIELD_KINDS}), any of them set. */
export type PythonSettings = Partial<Pick<AppBuild, PythonBuildField>>;

/** Every Python field, in {@link PYTHON_BUILD_FIELD_KINDS}'s order. */
const PYTHON_FIELDS = Object.keys(PYTHON_BUILD_FIELD_KINDS) as PythonBuildField[];

/** The Python fields `build` sets. */
export function pythonSettingsOf(
  build: Partial<Record<PythonBuildField, unknown>> | undefined,
): PythonSettings {
  const settings: Record<string, unknown> = {};
  for (const field of PYTHON_FIELDS) {
    if (build?.[field] !== undefined) settings[field] = build[field];
  }
  return settings as PythonSettings;
}

/** The Python `app.build` fields `opscrew design --set build.<field>=<value>` takes. */
export const PYTHON_SET_FIELDS = [
  "pythonRuntime",
  "pythonWorkers",
] as const satisfies readonly PythonBuildField[];

const SET_FIELDS: ReadonlySet<string> = new Set(PYTHON_SET_FIELDS);

/** {@link pythonSetFlags}'s result. */
export interface PythonSetFlags {
  /** The Python settings the `build.python*` flags give, checked against the plan's schema. */
  settings: PythonSettings;
  /** The other flags, as they were. */
  rest: string[];
}

const PLAN_FILE = "opscrew/plan.yaml";

/** A value in a plan diff line. */
const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

/** Each Python field by its name in lower case. */
const FIELD_BY_LOWER_NAME = new Map(PYTHON_FIELDS.map((field) => [field.toLowerCase(), field]));

/**
 * Splits `opscrew design --set` flags into the Python settings of `build.python<…>=<value>` flags
 * ({@link PYTHON_SET_FIELDS}; `app.build.python<…>`, the field's place in the plan, is read the
 * same; a value of digits is a number) and the rest. A later flag for the same field wins.
 * @throws OpsCrewError `INVALID_INPUT` for a flag that names a Python field in another form
 * (`pythonRuntime=…`, `build.PythonRuntime=…`), which would otherwise be passed on and change
 * nothing, for a `build.python*` flag that names another field or has no value, and for a value
 * the plan's schema refuses (a runtime this release doesn't take among them).
 */
export function pythonSetFlags(flags: readonly string[] | undefined): PythonSetFlags {
  const settings: Record<string, unknown> = {};
  const rest: string[] = [];
  const takes = `${listText(PYTHON_SET_FIELDS.map((f) => `build.${f}`))}, as --set build.<setting>=<value>`;
  for (const flag of flags ?? []) {
    const at = flag.indexOf("=");
    const name = at < 0 ? flag : flag.slice(0, at);
    const written = /^(?:app\.)?build\.(python\w*)$/.exec(name)?.[1];
    const meant = FIELD_BY_LOWER_NAME.get(name.slice(name.lastIndexOf(".") + 1).toLowerCase());
    if (written === undefined && meant === undefined) {
      rest.push(flag);
      continue;
    }
    const field = written ?? "";
    if (!SET_FIELDS.has(field)) {
      const settable = meant !== undefined && SET_FIELDS.has(meant);
      throw new OpsCrewError(
        "INVALID_INPUT",
        written === undefined && settable
          ? `--set ${flag} is not how opscrew design takes a Python setting.`
          : `--set ${flag} names no Python setting opscrew design takes.`,
        {
          hint:
            written === undefined && settable
              ? `Write it as --set build.${meant}=<value>.`
              : `Use ${takes}; set the app's other Python settings in opscrew/declared.yaml (app.build).`,
        },
      );
    }
    const raw = at < 0 ? "" : flag.slice(at + 1).trim();
    if (raw === "") {
      throw new OpsCrewError("INVALID_INPUT", `--set build.${field} has no value.`, {
        hint: `Give it one, as --set build.${field}=<value>.`,
      });
    }
    const value = /^\d+$/.test(raw) ? Number(raw) : raw;
    const parsed = AppBuildSchema.shape[field as PythonBuildField].safeParse(value);
    if (!parsed.success) {
      // The runtime's schema says which ones this release takes, or that it takes none yet.
      const workers = AppBuildSchema.shape.pythonWorkers.unwrap().options[0];
      const why =
        field === "pythonRuntime"
          ? (parsed.error.issues[0]?.message ?? "is not a Python runtime")
          : `takes a whole number from ${workers.minValue} to ${workers.maxValue}, or "auto"`;
      throw new OpsCrewError("INVALID_INPUT", `--set ${flag}: build.${field} ${why}.`, {
        hint: `Change the value of --set build.${field}, then run opscrew design again.`,
      });
    }
    settings[field] = parsed.data;
  }
  return { settings: settings as PythonSettings, rest };
}

/**
 * The app's framework as the runtimes know it: the one of the entrypoint detection found, which the
 * server would run, else the first of Django, FastAPI and Flask among the app's frameworks, else
 * `python`.
 */
export function pythonFrameworkOf(
  facts: Pick<ProjectFacts, "frameworks">,
  signals: Pick<PythonRuntimeSignals, "asgi" | "wsgi">,
): PythonFramework {
  const entrypoint = signals.asgi ?? signals.wsgi;
  if (entrypoint !== undefined) return pythonMatrixFramework(entrypoint.framework);
  for (const name of ["django", "fastapi", "flask"] as const) {
    if (facts.frameworks.some((f) => f.name === name)) return name;
  }
  return "python";
}

const FRAMEWORK_TITLES: Readonly<Record<PythonFramework, string>> = {
  django: "a Django app",
  fastapi: "a FastAPI app",
  flask: "a Flask app",
  python: "a Python app on another framework",
};

/** The server Railpack starts for each framework; it has none of its own for another one. */
const RAILPACK_RUNTIME: Readonly<Partial<Record<PythonFramework, PythonRuntime>>> = {
  django: "gunicorn",
  fastapi: "uvicorn",
  flask: "gunicorn",
};

/** The enabled runtimes whose {@link PYTHON_RUNTIME_MATRIX} row has `framework` and passes `fits`. */
function runtimesFor(
  framework: PythonFramework,
  fits: (runtime: PythonRuntime) => boolean = () => true,
): PythonRuntime[] {
  return ENABLED_PYTHON_RUNTIMES.filter((runtime) => {
    const frameworks: readonly PythonFramework[] = PYTHON_RUNTIME_MATRIX[runtime].frameworks;
    return frameworks.includes(framework) && fits(runtime);
  });
}

/** Where the Python settings come from, first wins: `--set`, `opscrew/declared.yaml`, `opscrew/plan.yaml`. */
interface Source {
  settings: PythonSettings;
  /** `field` as the user set it there, in a sentence. */
  where: (field: PythonBuildField) => string;
}

/** What {@link designPythonBuild} reads. */
export interface PythonBuildInput {
  facts: ProjectFacts;
  signals: PythonRuntimeSignals;
  /** The servers the app's image installs with its dependencies ({@link installedPythonServers}). */
  installed: readonly PythonServer[];
  /** The builder `chooseBuilder` chose. */
  builder: ImageBuilder;
  /** The plan being replaced's build: its Python fields are the user's edits of plan.yaml. */
  recorded?: AppBuild;
  /** The Python fields `opscrew/declared.yaml` sets, and its path. */
  declared?: { settings: PythonSettings; file: string };
  /** The Python fields of `opscrew design --set build.*`. */
  set?: PythonSettings;
  /** `opscrew design` with the app's flag, for the proposals' commands. */
  command: string;
  /**
   * Renders the Dockerfile OpsCrew writes for these settings, and throws the renderer's own
   * `INVALID_INPUT` when it can't (an entrypoint that is no importable module, a Django entrypoint
   * outside `manage.py`'s folder), so design refuses what adapt would. Design gives it; left out,
   * only this module's own rules are checked.
   */
  render?: (settings: PythonSettings) => void;
}

/** {@link designPythonBuild}'s result. */
export interface PythonBuildDesign {
  /** The Python fields of the plan's `app.build`. */
  settings: PythonSettings;
  /** Plain lines for design's output: what changed, what was left out, and the proposal. */
  lines: string[];
  /** What the user should look at: a kept `pythonInterface` detection no longer agrees with. */
  warnings: string[];
}

const AGAIN = "then run opscrew design again";

/**
 * The Python runtime of a Python app's build ({@link PythonBuildDesign}): its settings, with
 * `pythonInterface` filled from detection for the Dockerfile OpsCrew writes, the plan diff of what
 * changed and what was left out, and the proposal detection gives. Pure: it reads no file.
 * @throws OpsCrewError `INVALID_INPUT` (nothing written) for a runtime the app's framework can't
 * use (`PYTHON_RUNTIME_MATRIX`), one the image's builder can't run (on Railpack, any but the server
 * Railpack starts for the framework), a tuning setting without a runtime, on another builder than
 * OpsCrew's Dockerfile, or that the runtime has no use for (workers with Daphne), an interface the
 * runtime doesn't serve, an app without the ASGI or WSGI application the runtime needs, and what
 * `input.render` refuses.
 */
export function designPythonBuild(input: PythonBuildInput): PythonBuildDesign {
  const { signals, builder } = input;
  const framework = pythonFrameworkOf(input.facts, signals);
  const sources: Source[] = [
    ...(input.set === undefined
      ? []
      : [{ settings: input.set, where: (f: PythonBuildField) => `--set build.${f}` }]),
    ...(input.declared === undefined
      ? []
      : [
          {
            settings: input.declared.settings,
            where: (f: PythonBuildField) => `app.build.${f} in ${input.declared?.file}`,
          },
        ]),
    {
      settings: pythonSettingsOf(input.recorded),
      where: (f: PythonBuildField) => `app.build.${f} in ${PLAN_FILE}`,
    },
  ];
  const sourceOf = (field: PythonBuildField) =>
    sources.find((s) => s.settings[field] !== undefined);
  const where = (field: PythonBuildField) => sourceOf(field)?.where(field) ?? `app.build.${field}`;
  /**
   * True when only plan.yaml gives `field`: an earlier design wrote it (`pythonInterface`) or the
   * user kept it there, and it goes with the runtime that needed it, shown in the plan diff.
   */
  const planOnly = (field: PythonBuildField) => sourceOf(field) === sources[sources.length - 1];
  const settings: PythonSettings = {};
  for (const field of PYTHON_FIELDS) {
    const value = sourceOf(field)?.settings[field];
    if (value !== undefined) Object.assign(settings, { [field]: value });
  }
  const lines: string[] = [];
  const warnings: string[] = [];
  const refuse = (message: string, hint: string): never => {
    throw new OpsCrewError("INVALID_INPUT", message, { hint });
  };
  const runtime = settings.pythonRuntime;
  const set = (field: PythonBuildField) => settings[field] !== undefined;
  const tuning = () => PYTHON_FIELDS.filter((f) => f !== "pythonRuntime" && set(f));
  /** Leaves out of the plan what only plan.yaml gives of `fields`, and refuses the others. */
  const dropOrRefuse = (
    fields: readonly PythonBuildField[],
    why: (field: PythonBuildField) => string,
    hint: string,
  ) => {
    for (const field of fields) {
      if (!planOnly(field)) refuse(`${where(field)} ${why(field)}`, hint);
      delete settings[field];
    }
  };

  if (builder === "own-dockerfile") {
    // Constitution I: OpsCrew never rewrites the user's Dockerfile, so what only its own
    // Dockerfile or entrypoint applies is left out of the plan, with the diff; those the user
    // gave now are listed with where.
    const given = tuning().filter((f) => !planOnly(f));
    if (given.length > 0) {
      lines.push(
        `Your own Dockerfile builds the image, and OpsCrew never rewrites it or its entrypoint, so these settings are left out of ${PLAN_FILE}; make the change in your Dockerfile instead:`,
        ...given.map((f) => `  - app.build.${f}: ${shown(settings[f])} (${where(f)})`),
      );
    }
    for (const field of tuning()) delete settings[field];
  }

  if (runtime === undefined) {
    const proposal = proposedRuntime(input);
    dropOrRefuse(
      tuning(),
      () => "needs app.build.pythonRuntime, the server that runs the app, and none is set.",
      proposal === undefined
        ? "Set app.build.pythonRuntime, or remove it."
        : `Set one, such as \`${input.command} --set build.pythonRuntime=${proposal.runtime}\`, or remove it.`,
    );
    if (input.recorded !== undefined) lines.push(...changeLines(input.recorded, settings));
    if (proposal !== undefined) lines.push(...proposalLines(input, proposal, framework));
    return { settings, lines, warnings };
  }

  const row = PYTHON_RUNTIME_MATRIX[runtime];
  const named = `pythonRuntime "${runtime}" (${where("pythonRuntime")})`;
  const frameworks: readonly PythonFramework[] = row.frameworks;
  if (!frameworks.includes(framework)) {
    refuse(
      `${where("pythonRuntime")} is "${runtime}", which serves only ${listText(frameworks.map((f) => FRAMEWORK_TITLES[f]))}, and this is ${FRAMEWORK_TITLES[framework]}.`,
      `Set it to ${quotedOr(runtimesFor(framework))}, or remove it, ${AGAIN}.`,
    );
  }

  if (builder === "generated-dockerfile") {
    dropOrRefuse(
      (["pythonWorkers", "pythonWorkerMemoryMb"] as const).filter((f) => set(f) && !row.workers),
      () => `is not for ${named}: Daphne runs a single process, with no workers.`,
      `Remove it, or choose a runtime with workers, ${AGAIN}.`,
    );
    dropOrRefuse(
      (["pythonMaxRequests"] as const).filter((f) => set(f) && !row.maxRequests),
      () =>
        `is not for ${named}: ${PYTHON_RUNTIME_NAMES[runtime]} has no maximum of requests per worker.`,
      `Remove it, ${AGAIN}.`,
    );
    // An interface only plan.yaml has was filled for the runtime before.
    const kept = planOnly("pythonInterface") && input.recorded?.pythonRuntime === runtime;
    if (planOnly("pythonInterface") && !kept) delete settings.pythonInterface;
    const served = servedInterface(runtime, settings, signals, where);
    if (kept) {
      // Design filled it, or the user wrote it there: it stays, and design says when the app's
      // code now asks for the other one (Channels added to a Django app served over WSGI).
      const now = servedInterfaceOrNone(runtime, signals, where);
      if (now !== undefined && now !== served) {
        warnings.push(
          `${where("pythonInterface")} is "${served}", and OpsCrew now reads this app as served over ${now.toUpperCase()}${signals.channels && now === "asgi" ? " (it uses Django Channels, whose websockets need ASGI)" : ""}. The plan keeps "${served}". To serve it over ${now.toUpperCase()}, remove the line app.build.pythonInterface from ${PLAN_FILE}, then run \`${input.command}\` again; to keep "${served}" without this warning, set app.build.pythonInterface in opscrew/declared.yaml.`,
        );
      }
    }
    settings.pythonInterface = served;
    // What the renderer refuses, design refuses, in the renderer's words: adapt would not write
    // this Dockerfile.
    try {
      input.render?.(settings);
    } catch (error) {
      if (!(error instanceof OpsCrewError)) throw error;
      refuse(
        `OpsCrew can't write its Dockerfile for ${named}. ${error.message}`,
        `Change that in the app's code, or build the image with your own Dockerfile (app.build.builder own-dockerfile), ${AGAIN}.`,
      );
    }
  } else if (builder !== "own-dockerfile") {
    const builders: readonly ImageBuilder[] = row.builders;
    const dockerfile = "Set app.build.builder to generated-dockerfile";
    const builds = `${BUILDER_NAMES[builder]} builds this app's image (app.build.builder)`;
    if (!builders.includes(builder)) {
      refuse(
        `${named} runs only in an image built ${builders.includes("railpack") ? "by Railpack or " : ""}from a Dockerfile, and ${builds}.`,
        `${dockerfile}, so OpsCrew writes the Dockerfile for it, or remove pythonRuntime, ${AGAIN}.`,
      );
    }
    // Railpack starts its own server for the framework; the plan can't name another.
    const starts = RAILPACK_RUNTIME[framework];
    if (starts !== runtime) {
      refuse(
        `${builds} and starts ${starts === undefined ? "the app its own way" : `${PYTHON_RUNTIME_NAMES[starts]} for ${FRAMEWORK_TITLES[framework]}`}, not ${named}.`,
        `${dockerfile}, so OpsCrew writes the Dockerfile for it, or ${starts === undefined ? "remove pythonRuntime" : `set pythonRuntime to "${starts}" or remove it`}, ${AGAIN}.`,
      );
    }
    dropOrRefuse(
      tuning(),
      () => `is only for an image built from the Dockerfile OpsCrew writes, and ${builds}.`,
      `${dockerfile}, or remove it, ${AGAIN}.`,
    );
  }

  if (input.recorded !== undefined) lines.push(...changeLines(input.recorded, settings));
  return { settings, lines, warnings };
}

/** The interface the Dockerfile would serve the app over with no `pythonInterface` set, if any. */
function servedInterfaceOrNone(
  runtime: PythonRuntime,
  signals: PythonRuntimeSignals,
  where: (field: PythonBuildField) => string,
): PythonInterface | undefined {
  try {
    return servedInterface(runtime, {}, signals, where);
  } catch (error) {
    if (error instanceof OpsCrewError) return undefined;
    throw error;
  }
}

/** The app's entrypoints, each with the interface it is served over. */
function entrypointsOf(signals: Pick<PythonRuntimeSignals, "asgi" | "wsgi">) {
  return (["asgi", "wsgi"] as const).flatMap((kind) => {
    const entrypoint = signals[kind];
    return entrypoint === undefined ? [] : [{ kind, entrypoint }];
  });
}

/**
 * The interface OpsCrew's Dockerfile serves the app over: the user's `pythonInterface`, else the
 * one detection found when the runtime serves it, else the first of ASGI and WSGI that the runtime
 * serves and the app has an application for.
 */
function servedInterface(
  runtime: PythonRuntime,
  settings: PythonSettings,
  signals: PythonRuntimeSignals,
  where: (field: PythonBuildField) => string,
): PythonInterface {
  const serves: readonly PythonInterface[] = PYTHON_RUNTIME_MATRIX[runtime].interfaces;
  const named = `pythonRuntime "${runtime}" (${where("pythonRuntime")})`;
  const refuse = (message: string, hint: string): never => {
    throw new OpsCrewError("INVALID_INPUT", message, { hint });
  };
  const found = entrypointsOf(signals);
  const chosen = settings.pythonInterface;
  if (chosen !== undefined) {
    const mine = `${where("pythonInterface")} is "${chosen}"`;
    if (!serves.includes(chosen)) {
      refuse(
        `${mine}, and ${named} serves only ${quotedOr(serves)}.`,
        `Set pythonInterface to ${quotedOr(serves)} or remove it, or choose another pythonRuntime, ${AGAIN}.`,
      );
    }
    if (chosen === "rsgi") {
      refuse(
        `${mine}, and OpsCrew finds only ASGI and WSGI applications in an app's code, so its Dockerfile can't start an RSGI one.`,
        `Remove pythonInterface, or serve the app's RSGI application from your own Dockerfile (app.build.builder own-dockerfile), ${AGAIN}.`,
      );
    }
    if (!found.some(({ kind }) => kind === chosen)) {
      refuse(
        `${mine}, and OpsCrew found no ${chosen.toUpperCase()} application in the app's code.`,
        `Remove pythonInterface, so OpsCrew serves the application it found, or add the app's ${chosen.toUpperCase()} application, ${AGAIN}.`,
      );
    }
    return chosen;
  }
  const order = [signals.interface, "asgi", "wsgi"] as const;
  const served = order.find(
    (kind) => kind !== undefined && serves.includes(kind) && found.some((f) => f.kind === kind),
  );
  if (served !== undefined) return served;
  const [only] = found;
  if (only === undefined) {
    return refuse(
      `OpsCrew found no ASGI or WSGI application in the app's code (a module and its callable, such as main:app), which its Dockerfile for ${named} starts the server with.`,
      `Check that \`opscrew analyze\` reads the app's own folder, or build the image with your own Dockerfile (app.build.builder own-dockerfile), ${AGAIN}.`,
    );
  }
  const fits = runtimesFor(pythonMatrixFramework(only.entrypoint.framework), (candidate) =>
    (PYTHON_RUNTIME_MATRIX[candidate].interfaces as readonly PythonInterface[]).includes(only.kind),
  );
  const other = only.kind === "asgi" ? "WSGI" : "ASGI";
  return refuse(
    `${named} serves only ${other} apps, and OpsCrew found only ${only.kind === "asgi" ? "an ASGI" : "a WSGI"} application in this app (${only.entrypoint.target} in ${only.entrypoint.file}).`,
    `Choose a runtime that serves it: ${quotedOr(fits)}; or add the app's ${other} application${only.entrypoint.framework === "django" ? ` (Django's ${other.toLowerCase()}.py)` : ""}, ${AGAIN}.`,
  );
}

/** The plan diff of the Python build between the plan being replaced and this one. */
function changeLines(recorded: AppBuild, settings: PythonSettings): string[] {
  const diff: string[] = [];
  for (const field of PYTHON_FIELDS) {
    const before = recorded[field];
    const after = settings[field];
    if (before === after) continue;
    diff.push(
      before === undefined
        ? `  + app.build.${field}: ${shown(after)}`
        : after === undefined
          ? `  - app.build.${field}: ${shown(before)}`
          : `  app.build.${field}: ${shown(before)} → ${shown(after)}`,
    );
  }
  return diff.length === 0 ? [] : [`The Python build changes in ${PLAN_FILE}:`, ...diff];
}

/** A runtime design proposes, why, and the settings its `--set` would give the plan. */
interface Proposal {
  runtime: PythonRuntime;
  /** True when the app's dependencies install the server. */
  installed: boolean;
  settings: PythonSettings;
}

/**
 * The runtime design proposes for an app whose build sets none, on the Dockerfile OpsCrew writes:
 * the first that this release takes and whose `--set` design wouldn't refuse, of Daphne for a
 * Django Channels app that installs it, then the servers the app installs (Granian, Gunicorn with
 * Uvicorn's workers, Uvicorn, Hypercorn, Gunicorn), then Uvicorn for an app served over ASGI
 * (FastAPI, Django with Channels) and Gunicorn for one served over WSGI (Django, Flask).
 */
function proposedRuntime(input: PythonBuildInput): Proposal | undefined {
  if (input.builder !== "generated-dockerfile") return undefined;
  const { signals } = input;
  const has = (server: PythonServer) => input.installed.includes(server);
  const asgi = signals.interface === "asgi";
  const installed: PythonRuntime[] = [
    ...(signals.channels && has("daphne") ? (["daphne"] as const) : []),
    ...(has("granian") ? (["granian"] as const) : []),
    ...(has("gunicorn") && has("uvicorn") && asgi ? (["gunicorn-uvicorn"] as const) : []),
    ...(has("uvicorn") ? (["uvicorn"] as const) : []),
    ...(has("hypercorn") ? (["hypercorn"] as const) : []),
    ...(has("gunicorn") ? (["gunicorn"] as const) : []),
  ];
  const other: PythonRuntime | undefined = asgi
    ? "uvicorn"
    : signals.interface === "wsgi"
      ? "gunicorn"
      : undefined;
  const candidates = [
    ...installed.map((runtime) => ({ runtime, installed: true })),
    ...(other === undefined ? [] : [{ runtime: other, installed: false }]),
  ];
  for (const candidate of candidates) {
    if (!ENABLED_PYTHON_RUNTIMES.includes(candidate.runtime)) continue;
    try {
      // What the --set would refuse is no proposal.
      const { settings } = designPythonBuild({
        facts: input.facts,
        signals,
        installed: input.installed,
        builder: input.builder,
        set: { pythonRuntime: candidate.runtime },
        command: input.command,
        ...(input.render === undefined ? {} : { render: input.render }),
      });
      return { ...candidate, settings };
    } catch (error) {
      if (!(error instanceof OpsCrewError)) throw error;
    }
  }
  return undefined;
}

/** A proposal with the command that applies it and the plan diff it would make. */
function proposalLines(
  input: PythonBuildInput,
  proposal: Proposal,
  framework: PythonFramework,
): string[] {
  const { runtime } = proposal;
  const name = PYTHON_RUNTIME_NAMES[runtime];
  const image = "in the image it writes for that server, as a non-root user under tini";
  const why = proposal.installed
    ? `The app ${runtime === "daphne" ? "uses Django Channels and " : ""}installs ${name}: OpsCrew can run it ${image}`
    : `OpsCrew can serve ${FRAMEWORK_TITLES[framework].replace(/^a /, "this ")} with ${name}, ${image}`;
  const drained = "the requests in flight finished before it stops";
  const how =
    runtime === "daphne"
      ? ", in one process. Daphne cancels the requests in flight on a plain stop or restart; a deploy lets them finish first."
      : runtime === "hypercorn"
        ? `, with one worker and ${drained}.`
        : `, with its workers sized from the container's CPUs and memory and ${drained}.`;
  const workers =
    runtime === "daphne" || runtime === "hypercorn"
      ? ""
      : " (add `--set build.pythonWorkers=<n>` for a fixed number of workers)";
  return [
    `${why}${how} To do so, run \`${input.command} --set build.pythonRuntime=${runtime}\`${workers}; ${PLAN_FILE} would change:`,
    ...PYTHON_FIELDS.filter((f) => proposal.settings[f] !== undefined).map(
      (f) => `  + app.build.${f}: ${shown(proposal.settings[f])}`,
    ),
  ];
}

/**
 * Design's notes on a Python app's plan, for the Dockerfile OpsCrew writes: a warning when the
 * workers' budget is more than the container's memory, with the figures, and for Hypercorn that
 * its image runs one worker (a warning when the plan sets `pythonWorkers` above 1 or
 * `pythonWorkerMemoryMb`, which it then doesn't apply), with Granian and Uvicorn proposed for more.
 */
export function pythonPlanNotes(
  plan: Pick<DeployPlan, "app">,
  facts: Pick<ProjectFacts, "frameworks">,
  signals: Pick<PythonRuntimeSignals, "asgi" | "wsgi">,
  command: string,
): { lines: string[]; warnings: string[] } {
  const build = plan.app.build;
  const runtime = build?.pythonRuntime;
  const lines: string[] = [];
  const warnings: string[] = [];
  if (build?.builder !== "generated-dockerfile" || runtime === undefined || runtime === "daphne") {
    return { lines, warnings };
  }
  if (runtime === "hypercorn") {
    const serving = runtimesFor(pythonFrameworkOf(facts, signals));
    const more = (["granian", "uvicorn"] as const).filter((r) => serving.includes(r));
    const choose =
      more.length === 0
        ? ""
        : ` For more workers, choose ${orText(more.map((r) => PYTHON_RUNTIME_NAMES[r]))}: ${orText(more.map((r) => `\`${command} --set build.pythonRuntime=${r}\``))}.`;
    const loses =
      "with more, the Hypercorn release OpsCrew pins loses the requests in flight when the app stops";
    const notApplied = [
      ...(typeof build.pythonWorkers === "number" && build.pythonWorkers > 1
        ? [`app.build.pythonWorkers (${build.pythonWorkers})`]
        : []),
      ...(build.pythonWorkerMemoryMb === undefined
        ? []
        : [`app.build.pythonWorkerMemoryMb (${build.pythonWorkerMemoryMb})`]),
    ];
    if (notApplied.length === 0) {
      lines.push(`Hypercorn runs one worker in OpsCrew's image: ${loses}.${choose}`);
    } else {
      warnings.push(
        `${listText(notApplied)} ${notApplied.length === 1 ? "is" : "are"} not applied: Hypercorn runs one worker in OpsCrew's image, since ${loses}.${choose}`,
      );
    }
    return { lines, warnings };
  }
  // The CPUs can't change whether it warns: sized workers fit the memory unless one alone doesn't,
  // and a fixed number is the plan's.
  const sizing = pythonSizing(runtime, build, { cpus: 1, memoryMb: plan.app.memoryMb });
  if (sizing.warning !== undefined) {
    warnings.push(
      `${sizing.warning} To change them: \`${command} --set build.pythonWorkers=<n>\`, app.build.pythonWorkerMemoryMb in opscrew/declared.yaml, or app.memoryMb in ${PLAN_FILE}.`,
    );
  }
  return { lines, warnings };
}

/** The renderer's note in the Dockerfile it writes for a Python runtime, which names the runtime. */
const DOCKERFILE_RUNTIME = /\(pythonRuntime "([\w-]+)" in /;

/** What a Dockerfile OpsCrew wrote for a Python runtime holds of the plan's Python settings. */
interface BakedPython {
  runtime?: string;
  /** The worker sizer's budget (`ENV OPSCREW_PYTHON_…`). */
  env: Record<string, string>;
  /** The server's command in the entrypoint, word by word. */
  command: string[];
}

/** The Python settings written into the Dockerfile `text`. */
function bakedPython(text: string): BakedPython {
  const env: Record<string, string> = {};
  let command: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("ENV ")) {
      for (const pair of line.matchAll(/\b(OPSCREW_PYTHON_\w+)=(\S+)/g)) {
        env[pair[1] as string] = pair[2] as string;
      }
    } else if (line.startsWith("exec ") && line !== 'exec "$@"') {
      command = line
        .slice("exec ".length)
        .split(" ")
        .map((word) => word.replace(/^(["'])(.*)\1$/, "$2"));
    }
  }
  const runtime = DOCKERFILE_RUNTIME.exec(text)?.[1];
  return { ...(runtime === undefined ? {} : { runtime }), env, command };
}

/** The value of the first of `flags` (`--name=value`) in `command`. */
const flagOf = (command: readonly string[], ...flags: string[]) =>
  command.find((word) => flags.some((flag) => word.startsWith(`${flag}=`)))?.replace(/^[^=]*=/, "");

/** The application a command starts and the folder it starts it from. */
const startedIn = (command: readonly string[]) =>
  [flagOf(command, "--chdir", "--app-dir", "--working-dir"), command.at(-1)]
    .filter((part) => part !== undefined)
    .join(" ");

/** The Dockerfile OpsCrew would write for a plan with a Python runtime, and that plan's settings. */
export interface PlannedPythonDockerfile {
  dockerfile: string;
  /** The Python fields the plan's `app.build` sets. */
  settings: PythonSettings;
}

/**
 * A warning when the Dockerfile in the repository at `path` (`existing`, its text) was not written
 * for the plan's Python settings, naming each setting that differs: it compares what that
 * Dockerfile holds (the runtime its note names, the worker sizer's budget, the server's interface,
 * maximum of requests and application) with the Dockerfile OpsCrew would write for the plan now
 * (`planned`; undefined for a plan without a Python runtime). The plan's side of a tuning setting
 * is the plan's own value: one the plan leaves out is "not set", with the runtime's own value when
 * the Dockerfile holds one. Adapt leaves a Dockerfile that exists as it is, so the warning stays,
 * on every design, until the user deletes the file for adapt to write it again. Undefined when
 * they agree.
 */
export function pythonDockerfileWarning(
  path: string,
  existing: string,
  planned: PlannedPythonDockerfile | undefined,
  command: string,
): string | undefined {
  const has = bakedPython(existing);
  const wants = planned === undefined ? undefined : bakedPython(planned.dockerfile);
  const differs: string[] = [];
  /** Notes `setting` when the two Dockerfiles differ in it; `plan` is the plan's own value. */
  const differ = (
    setting: string,
    written: string | undefined,
    wanted: string | undefined,
    plan: string = `${wanted ?? "not set"} in the plan`,
  ) => {
    if (written === wanted) return;
    differs.push(`${setting} (${written ?? "not set"} in the Dockerfile, ${plan})`);
  };
  /** The plan's side of a tuning field: its value, else that it is not set, with the default. */
  const inPlan = (field: PythonBuildField, own?: string) => {
    const value = planned?.settings[field];
    if (value !== undefined) return `${shown(value)} in the plan`;
    return `not set in the plan${own === undefined ? "" : ` (the runtime's own, ${own})`}`;
  };
  differ("app.build.pythonRuntime", has.runtime, wants?.runtime);
  if (differs.length === 0 && wants !== undefined) {
    // The same runtime: its tuning, and the application it starts.
    differ(
      "app.build.pythonWorkers",
      has.env.OPSCREW_PYTHON_FIXED_WORKERS,
      wants.env.OPSCREW_PYTHON_FIXED_WORKERS,
      inPlan("pythonWorkers"),
    );
    differ(
      "app.build.pythonWorkerMemoryMb",
      has.env.OPSCREW_PYTHON_PER_WORKER_MB,
      wants.env.OPSCREW_PYTHON_PER_WORKER_MB,
      inPlan("pythonWorkerMemoryMb", wants.env.OPSCREW_PYTHON_PER_WORKER_MB),
    );
    const maximum = ["--max-requests", "--limit-max-requests"];
    differ(
      "app.build.pythonMaxRequests",
      flagOf(has.command, ...maximum),
      flagOf(wants.command, ...maximum),
      inPlan("pythonMaxRequests"),
    );
    const before = differs.length;
    differ(
      "app.build.pythonInterface",
      flagOf(has.command, "--interface"),
      flagOf(wants.command, "--interface"),
    );
    // Only Granian names the interface; for the others it shows in the application they start.
    if (differs.length === before) {
      differ("the application the server starts", startedIn(has.command), startedIn(wants.command));
    }
  }
  if (differs.length === 0) return undefined;
  return `${path} was written for other Python settings than the plan's: ${listText(differs)}. \`opscrew adapt\` leaves a Dockerfile that exists as it is, so the image would not run as the plan says. Delete ${path}, then run \`opscrew analyze\`, \`${command}\` and \`opscrew adapt\`: adapt writes the Dockerfile for the plan.`;
}

/** The most `-r` includes, one inside the other, {@link installedPythonServers} follows. */
const MAX_INCLUDE_DEPTH = 5;

/** A `-r <file>` or `--requirement <file>` line of a requirements file. */
const INCLUDE = /^(?:-r|--requirement)(?:\s+|=|(?=\S))(\S+)/;

/** A requirement's name and extras (`uvicorn[standard]>=0.30`). */
const REQUIREMENT = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[([^\]]*)\])?/;

/** A requirements file the image copies from the app's folder (`COPY requirements*.txt ./`). */
const COPIED = /^requirements[^/]*\.txt$/;

/** The extras that install a server, and the worker package that requires Uvicorn, as detection reads them. */
const SERVER_EVIDENCE: Readonly<Record<PythonServer, readonly string[]>> = {
  daphne: ["daphne", "channels[daphne]"],
  granian: ["granian"],
  gunicorn: ["gunicorn"],
  hypercorn: ["hypercorn"],
  uvicorn: ["uvicorn", "uvicorn-worker", "fastapi[standard]", "fastapi[all]"],
};

/**
 * The requirements `pip install -r <file>` installs in the image: those of `file`, a
 * `requirements*.txt` in the app's folder `dir`, and of the files it includes with `-r` that the
 * image copies too (other `requirements*.txt` files of that folder), each read once, at most
 * {@link MAX_INCLUDE_DEPTH} includes deep. Each is its normalized name, and `name[extra]` for each
 * extra; one with an environment marker (`; python_version >= "3.9"`) counts. A `-c` constraints
 * file installs nothing, and neither does an include that can't be read (a missing file, a
 * folder).
 */
async function requirementsOf(
  root: string,
  dir: string,
  file: string,
  depth = 0,
  seen = new Set<string>(),
): Promise<Set<string>> {
  const found = new Set<string>();
  if (seen.has(file)) return found;
  seen.add(file);
  const text = await readTextIfExists(join(root, ...under(dir, file).split("/"))).catch(
    () => undefined,
  );
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    const include = INCLUDE.exec(line)?.[1];
    if (include !== undefined) {
      // pip reads an include from the folder of the file that names it: here, the app's.
      const name = posix.normalize(include.replace(/\\/g, "/"));
      if (COPIED.test(name) && depth < MAX_INCLUDE_DEPTH) {
        for (const each of await requirementsOf(root, dir, name, depth + 1, seen)) found.add(each);
      }
      continue;
    }
    const requirement = line.startsWith("-") ? null : REQUIREMENT.exec(line);
    if (requirement?.[1] === undefined) continue;
    const name = requirement[1].toLowerCase().replace(/[-_.]+/g, "-");
    found.add(name);
    for (const extra of (requirement[2] ?? "").split(",")) {
      if (extra.trim() !== "") found.add(`${name}[${extra.trim().toLowerCase()}]`);
    }
  }
  return found;
}

/**
 * The servers among detection's (`signals.servers`) that the image OpsCrew writes installs with
 * the app's dependencies. For a pip project the image runs `pip install -r requirements.txt` in
 * the app's folder, so a server listed only in another requirements file, which detection reads
 * too, is not installed: only those `requirements.txt` lists, itself or through the `-r` includes
 * the image copies, are. Poetry, uv and Pipenv install the project's own dependencies, which are detection's.
 */
export async function installedPythonServers(
  root: string,
  facts: ProjectFacts,
  signals: Pick<PythonRuntimeSignals, "servers">,
): Promise<PythonServer[]> {
  if (["poetry", "uv", "pipenv"].includes(facts.packageManager)) return [...signals.servers];
  const installed = await requirementsOf(root, appDirOf(facts), "requirements.txt");
  return signals.servers.filter((server) =>
    SERVER_EVIDENCE[server].some((requirement) => installed.has(requirement)),
  );
}

/**
 * What design has already read of the repository for the Python steps, so each of them takes it
 * instead of detecting and walking again: detection's signals and the project's file list
 * (`listProjectFiles`).
 */
export interface PythonSources {
  signals: PythonRuntimeSignals;
  files: readonly string[];
}

/** The folders that hold a `manage.py` among the project's `files`, for {@link servedPythonApp}. */
function managePyFolders(files: readonly string[]): string[] {
  return files
    .filter((file) => posix.basename(file) === "manage.py")
    .map((file) => posix.dirname(file));
}

/**
 * The app the Dockerfile for the build's Python runtime starts the server with
 * (`renderDockerAssets`' `pythonApp`), from detection's `signals`: the entrypoint of the interface
 * the server calls the app over, and for Django the folder of `manage.py` (the nearest one among
 * the project's `files` above the entrypoint). A Django project has both
 * entrypoints: the one of `pythonInterface`, which design fills, else as the renderer chooses,
 * ASGI where the runtime serves it. Undefined without a runtime or an entrypoint, which the
 * renderer refuses in plain words.
 */
export function servedPythonApp(
  facts: ProjectFacts,
  signals: Pick<PythonRuntimeSignals, "asgi" | "wsgi">,
  files: readonly string[],
  build: Pick<AppBuild, "pythonRuntime" | "pythonInterface"> | undefined,
): PythonServedApp | undefined {
  const runtime = build?.pythonRuntime;
  if (runtime === undefined) return undefined;
  const serves: readonly PythonInterface[] = PYTHON_RUNTIME_MATRIX[runtime].interfaces;
  const kind = build?.pythonInterface ?? (serves.includes("asgi") ? "asgi" : "wsgi");
  const django = (signals.asgi ?? signals.wsgi)?.framework === "django";
  // Another framework has one entrypoint, and the renderer says when the interface isn't its own.
  const entrypoint: PythonEntrypoint | undefined = django
    ? kind === "rsgi"
      ? undefined
      : signals[kind]
    : (signals.asgi ?? signals.wsgi);
  if (entrypoint === undefined) return undefined;
  const app = { target: entrypoint.target, framework: entrypoint.framework };
  if (!django) return app;
  // manage.py's folder, relative to the app's: the nearest one above the entrypoint.
  const dir = appDirOf(facts);
  const folders = managePyFolders(files)
    .filter(
      (folder) =>
        (folder === "." || entrypoint.file.startsWith(`${folder}/`)) &&
        (dir === "." || folder === dir || folder.startsWith(`${dir}/`)),
    )
    .sort((a, b) => b.length - a.length);
  const folder = folders[0] === undefined ? "." : posix.relative(dir, folders[0]) || ".";
  return folder === "." ? app : { ...app, managePyFolder: folder };
}

/**
 * {@link servedPythonApp} for the repository at `root`: from `known`, what the caller has already
 * read of it, else as detection and a walk of the repository read it now.
 */
export async function pythonServedApp(
  root: string,
  facts: ProjectFacts,
  build: Pick<AppBuild, "pythonRuntime" | "pythonInterface"> | undefined,
  known: Partial<PythonSources> = {},
): Promise<PythonServedApp | undefined> {
  if (build?.pythonRuntime === undefined) return undefined;
  const signals = known.signals ?? (await detectPythonRuntime(root, facts.appDir));
  const files = known.files ?? (await listProjectFiles(root)).files;
  return servedPythonApp(facts, signals, files, build);
}
