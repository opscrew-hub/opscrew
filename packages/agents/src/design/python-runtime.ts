/**
 * Feature 084's Python runtimes in design (T8407): which server runs a Python app and its tuning
 * (`app.build.python*`), from `opscrew design --set build.<field>=<value>`, then
 * `opscrew/declared.yaml`, then `opscrew/plan.yaml` (the user's edits of it); the refusals design
 * makes before it writes anything (a runtime the app's framework or builder can't use, an interface
 * the runtime or the app doesn't have, a setting the runtime has no use for); the settings left out
 * for the user's own Dockerfile, with the plan diff; the proposals, each with the plan diff its
 * `--set` would make; the notes on the plan (the workers' memory, Hypercorn's one worker); and the
 * entrypoint the Dockerfile's renderer starts the server with. Detection never switches a runtime
 * by itself: a plan without `pythonRuntime` stays as it was.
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
import { type PythonServedApp, pythonSizing } from "@opscrew/iac-templates";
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

/** `"a"`, `"a" or "b"`, `"a", "b" or "c"`. */
const either = (values: readonly string[]) => orText(values.map((value) => `"${value}"`));

/** A value in a plan diff line. */
const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

/**
 * Splits `opscrew design --set` flags into the Python settings of `build.python<…>=<value>` flags
 * ({@link PYTHON_SET_FIELDS}; a value of digits is a number) and the rest. A later flag for the
 * same field wins.
 * @throws OpsCrewError `INVALID_INPUT` for a `build.python*` flag that names another field, has no
 * value, or gives a value the plan's schema refuses (a runtime this release doesn't take among
 * them).
 */
export function pythonSetFlags(flags: readonly string[] | undefined): PythonSetFlags {
  const settings: Record<string, unknown> = {};
  const rest: string[] = [];
  for (const flag of flags ?? []) {
    if (!flag.startsWith("build.python")) {
      rest.push(flag);
      continue;
    }
    const at = flag.indexOf("=");
    const field = flag.slice("build.".length, at < 0 ? undefined : at);
    const raw = at < 0 ? "" : flag.slice(at + 1).trim();
    if (!SET_FIELDS.has(field)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `--set ${flag} names no Python setting opscrew design takes.`,
        {
          hint: `Use ${listText(PYTHON_SET_FIELDS.map((f) => `build.${f}`))}, as --set build.<setting>=<value>; set the app's other Python settings in opscrew/declared.yaml (app.build).`,
        },
      );
    }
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

/** A framework detection names an entrypoint with, as {@link PYTHON_RUNTIME_MATRIX} names it. */
const matrixFramework = (name: string): PythonFramework =>
  name === "django" || name === "fastapi" || name === "flask" ? name : "python";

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
  if (entrypoint !== undefined) return matrixFramework(entrypoint.framework);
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

const RUNTIME_NAMES: Readonly<Record<PythonRuntime, string>> = {
  gunicorn: "Gunicorn",
  "gunicorn-uvicorn": "Gunicorn with Uvicorn's workers",
  uvicorn: "Uvicorn",
  granian: "Granian",
  hypercorn: "Hypercorn",
  daphne: "Daphne",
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
  /** The builder `chooseBuilder` chose, and whether the user chose it. */
  builder: ImageBuilder;
  chosen: "auto" | "user";
  /** The plan being replaced's build: its Python fields are the user's edits of plan.yaml. */
  recorded?: AppBuild;
  /** The Python fields `opscrew/declared.yaml` sets, and its path. */
  declared?: { settings: PythonSettings; file: string };
  /** The Python fields of `opscrew design --set build.*`. */
  set?: PythonSettings;
  /** `opscrew design` with the app's flag, for the proposals' commands. */
  command: string;
}

/** {@link designPythonBuild}'s result. */
export interface PythonBuildDesign {
  /** The Python fields of the plan's `app.build`. */
  settings: PythonSettings;
  /** Plain lines for design's output: what changed, what was left out, and the proposal. */
  lines: string[];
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
 * runtime doesn't serve, and an app without the ASGI or WSGI application the runtime needs.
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
    return { settings, lines };
  }

  const row = PYTHON_RUNTIME_MATRIX[runtime];
  const named = `pythonRuntime "${runtime}" (${where("pythonRuntime")})`;
  const frameworks: readonly PythonFramework[] = row.frameworks;
  if (!frameworks.includes(framework)) {
    refuse(
      `${where("pythonRuntime")} is "${runtime}", which serves only ${listText(frameworks.map((f) => FRAMEWORK_TITLES[f]))}, and this is ${FRAMEWORK_TITLES[framework]}.`,
      `Set it to ${either(runtimesFor(framework))}, or remove it, ${AGAIN}.`,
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
      () => `is not for ${named}: ${RUNTIME_NAMES[runtime]} has no maximum of requests per worker.`,
      `Remove it, ${AGAIN}.`,
    );
    // An interface only plan.yaml has was filled for the runtime before.
    if (planOnly("pythonInterface") && input.recorded?.pythonRuntime !== runtime) {
      delete settings.pythonInterface;
    }
    settings.pythonInterface = servedInterface(runtime, settings, signals, where);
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
        `${builds} and starts ${starts === undefined ? "the app its own way" : `${RUNTIME_NAMES[starts]} for ${FRAMEWORK_TITLES[framework]}`}, not ${named}.`,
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
  return { settings, lines };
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
        `${mine}, and ${named} serves only ${either(serves)}.`,
        `Set pythonInterface to ${either(serves)} or remove it, or choose another pythonRuntime, ${AGAIN}.`,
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
  const fits = runtimesFor(matrixFramework(only.entrypoint.framework), (candidate) =>
    (PYTHON_RUNTIME_MATRIX[candidate].interfaces as readonly PythonInterface[]).includes(only.kind),
  );
  const other = only.kind === "asgi" ? "WSGI" : "ASGI";
  return refuse(
    `${named} serves only ${other} apps, and OpsCrew found only ${only.kind === "asgi" ? "an ASGI" : "a WSGI"} application in this app (${only.entrypoint.target} in ${only.entrypoint.file}).`,
    `Choose a runtime that serves it: ${either(fits)}; or add the app's ${other} application${only.entrypoint.framework === "django" ? ` (Django's ${other.toLowerCase()}.py)` : ""}, ${AGAIN}.`,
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
        chosen: input.chosen,
        set: { pythonRuntime: candidate.runtime },
        command: input.command,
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
  const name = RUNTIME_NAMES[runtime];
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
        : ` For more workers, choose ${orText(more.map((r) => RUNTIME_NAMES[r]))}: ${orText(more.map((r) => `\`${command} --set build.pythonRuntime=${r}\``))}.`;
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

/**
 * A warning when the Dockerfile the plan builds (`app.dockerfile`) exists and was not written for
 * the plan's Python settings: it serves another runtime than the plan's (or one the plan no longer
 * has), or the settings changed from `recorded`'s, the plan being replaced's. The Dockerfile
 * holds the server's command and its workers' budget, and adapt leaves a Dockerfile that exists as
 * it is, so the user deletes it for adapt to write it again. Undefined for the user's own
 * Dockerfile or another builder, and for a Dockerfile written for these settings.
 */
export async function pythonDockerfileWarning(
  root: string,
  plan: Pick<DeployPlan, "app">,
  recorded: AppBuild | undefined,
  command: string,
): Promise<string | undefined> {
  const build = plan.app.build;
  if (build?.builder !== "generated-dockerfile") return undefined;
  const path = plan.app.dockerfile;
  const text = await readTextIfExists(join(root, ...path.split("/")));
  if (text === undefined) return undefined;
  const written = DOCKERFILE_RUNTIME.exec(text)?.[1];
  const runtime = build.pythonRuntime;
  const changed =
    recorded !== undefined && PYTHON_FIELDS.some((field) => recorded[field] !== build[field]);
  if (written === runtime && !changed) return undefined;
  const now =
    runtime === undefined
      ? "the plan sets no pythonRuntime now"
      : `the plan's Python settings now (pythonRuntime "${runtime}")`;
  return `${path} was written for ${written === undefined ? "the app's server before" : `pythonRuntime "${written}"`}, not for ${now}, and \`opscrew adapt\` leaves a Dockerfile that exists as it is, so the image would not run as the plan says. Delete ${path}, then run \`opscrew analyze\`, \`${command}\` and \`opscrew adapt\`: adapt writes the Dockerfile for the plan.`;
}

/** The most `-r` includes, one inside the other, {@link installedPythonServers} follows. */
const MAX_INCLUDE_DEPTH = 5;

/** A `-r <file>` or `--requirement <file>` line of a requirements file. */
const INCLUDE = /^(?:-r|--requirement)(?:\s+|=|(?=\S))(\S+)/;

/** A requirement's name and extras (`uvicorn[standard]>=0.30`). */
const REQUIREMENT = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[([^\]]*)\])?/;

/** The extras that install a server, and the worker package that requires Uvicorn, as detection reads them. */
const SERVER_EVIDENCE: Readonly<Record<PythonServer, readonly string[]>> = {
  daphne: ["daphne", "channels[daphne]"],
  granian: ["granian"],
  gunicorn: ["gunicorn"],
  hypercorn: ["hypercorn"],
  uvicorn: ["uvicorn", "uvicorn-worker", "fastapi[standard]", "fastapi[all]"],
};

/**
 * The requirements `pip install -r <file>` installs: the file's own and those of the files it
 * includes with `-r`, each read once, inside the repository, at most {@link MAX_INCLUDE_DEPTH}
 * includes deep. Each is its normalized name, and `name[extra]` for each extra. A `-c` constraints
 * file installs nothing.
 */
async function requirementsOf(
  root: string,
  file: string,
  depth = 0,
  seen = new Set<string>(),
): Promise<Set<string>> {
  const found = new Set<string>();
  if (seen.has(file)) return found;
  seen.add(file);
  const text = await readTextIfExists(join(root, ...file.split("/")));
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    const include = INCLUDE.exec(line)?.[1];
    if (include !== undefined) {
      const path = posix.normalize(posix.join(posix.dirname(file), include.replace(/\\/g, "/")));
      const inside = !posix.isAbsolute(path) && path !== ".." && !path.startsWith("../");
      if (inside && depth < MAX_INCLUDE_DEPTH) {
        for (const name of await requirementsOf(root, path, depth + 1, seen)) found.add(name);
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
 * too, is not installed: only those `requirements.txt` lists, itself or through its `-r` includes,
 * are. Poetry, uv and Pipenv install the project's own dependencies, which are detection's.
 */
export async function installedPythonServers(
  root: string,
  facts: ProjectFacts,
  signals: Pick<PythonRuntimeSignals, "servers">,
): Promise<PythonServer[]> {
  if (["poetry", "uv", "pipenv"].includes(facts.packageManager)) return [...signals.servers];
  const installed = await requirementsOf(root, under(appDirOf(facts), "requirements.txt"));
  return signals.servers.filter((server) =>
    SERVER_EVIDENCE[server].some((requirement) => installed.has(requirement)),
  );
}

/**
 * The app the Dockerfile for the build's Python runtime starts the server with
 * (`renderDockerAssets`' `pythonApp`), from detection in the repository at `root`: the entrypoint
 * of the interface the server calls the app over, and for Django the folder of `manage.py`. A
 * Django project has both entrypoints: the one of `pythonInterface`, which design fills, else as
 * the renderer chooses, ASGI where the runtime serves it. Undefined without a runtime or an
 * entrypoint, which the renderer refuses in plain words.
 */
export async function pythonServedApp(
  root: string,
  facts: ProjectFacts,
  build: Pick<AppBuild, "pythonRuntime" | "pythonInterface"> | undefined,
): Promise<PythonServedApp | undefined> {
  const runtime = build?.pythonRuntime;
  if (runtime === undefined) return undefined;
  const signals = await detectPythonRuntime(root, facts.appDir);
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
  const { files } = await listProjectFiles(root);
  const folders = files
    .filter((file) => posix.basename(file) === "manage.py")
    .map((file) => posix.dirname(file))
    .filter(
      (folder) =>
        (folder === "." || entrypoint.file.startsWith(`${folder}/`)) &&
        (dir === "." || folder === dir || folder.startsWith(`${dir}/`)),
    )
    .sort((a, b) => b.length - a.length);
  const folder = folders[0] === undefined ? "." : posix.relative(dir, folders[0]) || ".";
  return folder === "." ? app : { ...app, managePyFolder: folder };
}
