/**
 * Feature 086's JavaScript runtimes in design (T8607): which program runs a JavaScript or
 * TypeScript app and what Deno lets it do (`app.build.jsRuntime`, `app.build.denoPermissions`),
 * from `opscrew design --set build.jsRuntime=<value>`, then `opscrew/declared.yaml`, then
 * `opscrew/plan.yaml` (the user's edits of it); the builder it needs; the refusals design makes
 * before it writes anything; the settings left out for the user's own Dockerfile, with the plan
 * diff; the proposal, with the plan diff its `--set` would make; and what the Dockerfile's renderer
 * builds the image of. Detection never switches a runtime by itself: a plan without `jsRuntime`
 * stays as it was. As feature 085's `ruby-runtime.ts`; the plan's own checks are in `js-checks.ts`.
 */
import { listText, OpsCrewError } from "@opscrew/core";
import {
  detectJsRuntime,
  type JsRuntimeMarker,
  type JsRuntimeSignals,
  listProjectFiles,
} from "@opscrew/detect";
import { detectStack, IMAGES, type JsBuiltApp, quotedOr } from "@opscrew/iac-templates";
import {
  type AppBuild,
  AppBuildSchema,
  ENABLED_JS_RUNTIMES,
  type ImageBuilder,
  JS_BUILD_FIELDS,
  JS_RUNTIME_MATRIX,
  type JsBuildField,
  type JsFramework,
  type JsRuntime,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { frameworkName } from "../analyze/names";
import { BUILDER_NAMES } from "./builder";
import { appDirOf, under } from "./code-changes";
import { npmTokenFiles } from "./ruby-runtime";

/** The JavaScript runtime fields of `app.build`, any of them set. */
export type JsSettings = Partial<Pick<AppBuild, JsBuildField>>;

const JS_FIELDS = Object.keys(JS_BUILD_FIELDS) as JsBuildField[];

/** The JavaScript runtime fields `build` sets. */
export function jsSettingsOf(
  build: Partial<Record<JsBuildField, unknown>> | undefined,
): JsSettings {
  const settings: Record<string, unknown> = {};
  for (const field of JS_FIELDS) {
    if (build?.[field] !== undefined) settings[field] = build[field];
  }
  return settings as JsSettings;
}

/**
 * The JavaScript `app.build` field `opscrew design --set build.<field>=<value>` takes. Deno's
 * permissions are a list, which goes into plan.yaml or declared.yaml.
 */
export const JS_SET_FIELDS = ["jsRuntime"] as const satisfies readonly JsBuildField[];

const PLAN_FILE = "opscrew/plan.yaml";

/** The build secret OpsCrew's Dockerfile for a JavaScript runtime mounts: a private npm registry's token. */
export const NPM_TOKEN = "NPM_TOKEN";

/**
 * What a Deno app is given when the plan names no permissions: the network, its environment and
 * its own folder in the image, which is root's. It can write nothing.
 */
export const DENO_DEFAULT_PERMISSIONS = ["net", "env", "read=/app"] as const;

/** Each runtime in a sentence. */
export const JS_RUNTIME_TITLES: Readonly<Record<JsRuntime, string>> = {
  node: "Node.js",
  bun: "Bun",
  deno: "Deno",
};

/** A value in a plan diff line. */
const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

/**
 * Splits `opscrew design --set` flags into the JavaScript settings of `build.jsRuntime=<value>`
 * (`app.build.jsRuntime`, the field's place in the plan, is read the same) and the rest. A later
 * flag wins.
 * @throws OpsCrewError `INVALID_INPUT` for a flag that names a JavaScript field in another form
 * (`jsRuntime=…`), which would otherwise be passed on and change nothing, for `denoPermissions`,
 * for a flag without a value, and for a runtime the plan's schema refuses (every one, while the
 * release takes none).
 */
export function jsSetFlags(flags: readonly string[] | undefined): {
  settings: JsSettings;
  rest: string[];
} {
  const settings: JsSettings = {};
  const rest: string[] = [];
  for (const flag of flags ?? []) {
    const at = flag.indexOf("=");
    const name = at < 0 ? flag : flag.slice(0, at);
    const last = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
    if (last === "denopermissions") {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `--set ${flag}: Deno's permissions are a list, which --set doesn't take.`,
        {
          hint: `Write them in ${PLAN_FILE} as app.build.denoPermissions, such as [net, env, "read=/app"], then run opscrew design again.`,
        },
      );
    }
    if (last !== "jsruntime") {
      rest.push(flag);
      continue;
    }
    if (!/^(?:app\.)?build\.jsRuntime$/.test(name)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `--set ${flag} is not how opscrew design takes a JavaScript runtime.`,
        { hint: "Write it as --set build.jsRuntime=<value>." },
      );
    }
    const raw = at < 0 ? "" : flag.slice(at + 1).trim();
    if (raw === "") {
      throw new OpsCrewError("INVALID_INPUT", "--set build.jsRuntime has no value.", {
        hint: "Give it one, as --set build.jsRuntime=<value>.",
      });
    }
    const parsed = AppBuildSchema.shape.jsRuntime.safeParse(raw);
    if (!parsed.success) {
      // The schema says which runtimes this release takes, or that it takes none yet.
      throw new OpsCrewError(
        "INVALID_INPUT",
        `--set ${flag}: build.jsRuntime ${parsed.error.issues[0]?.message ?? "is not a JavaScript runtime"}.`,
        {
          hint:
            ENABLED_JS_RUNTIMES.length === 0
              ? "Run opscrew design again without it."
              : "Change the value of --set build.jsRuntime, then run opscrew design again.",
        },
      );
    }
    if (parsed.data !== undefined) settings.jsRuntime = parsed.data;
  }
  return { settings, rest };
}

/** Frameworks with a server of their own, which detection names; they decide before the others. */
const SSR_FRAMEWORKS = [
  "next",
  "nuxt",
  "astro",
  "sveltekit",
  "remix",
  "react-router",
  "redwood",
] as const satisfies readonly JsFramework[];
/** Frameworks only `detectJsRuntime` names, as a marker of Bun or Deno. */
const MARKED_FRAMEWORKS = ["elysia", "fresh", "oak"] as const satisfies readonly JsFramework[];
const SERVER_FRAMEWORKS = [
  "nestjs",
  "express",
  "fastify",
  "hono",
  "koa",
] as const satisfies readonly JsFramework[];

/**
 * The app's framework as the runtimes know it ({@link JS_RUNTIME_MATRIX}): one that serves the
 * app itself, then Elysia, Fresh or Oak from detection's runtime markers, then a web server's, else
 * `server` for an app that runs one of its own. Undefined for a static site.
 */
export function jsFrameworkOf(
  facts: ProjectFacts,
  signals: Pick<JsRuntimeSignals, "signals">,
): JsFramework | undefined {
  if (detectStack(facts) === "static-spa") return undefined;
  const has = (name: string) => facts.frameworks.some((f) => f.name === name);
  return (
    SSR_FRAMEWORKS.find(has) ??
    MARKED_FRAMEWORKS.find((name) => signals.signals.some((s) => s.marker === name)) ??
    SERVER_FRAMEWORKS.find(has) ??
    "server"
  );
}

const FRAMEWORK_TITLES: Partial<Record<JsFramework, string>> = {
  elysia: "Elysia",
  fresh: "Fresh",
  oak: "Oak",
  redwood: "RedwoodJS",
};

/** An app of `framework`, in a sentence. */
const appOf = (framework: JsFramework) =>
  framework === "server"
    ? "an app with a server of its own"
    : `${/^[aeio]/i.test(framework) ? "an" : "a"} ${FRAMEWORK_TITLES[framework] ?? frameworkName(framework)} app`;

/** True when {@link JS_RUNTIME_MATRIX} lets `runtime` serve an app of `framework`. */
const serves = (runtime: JsRuntime, framework: JsFramework) =>
  (JS_RUNTIME_MATRIX[runtime].frameworks as readonly JsFramework[]).includes(framework);

/** Markers of code only one runtime can run. */
const OWN_CODE: Partial<Record<JsRuntimeMarker, JsRuntime>> = {
  "Bun.serve": "bun",
  "bun:sqlite": "bun",
  "bun-import": "bun",
  "bun-adapter": "bun",
  "Deno.serve": "deno",
  fresh: "deno",
  oak: "deno",
};

/** The runtimes of this release that can run an app of `framework` with detection's `signals`. */
function runtimesFor(framework: JsFramework, signals: JsRuntimeSignals): JsRuntime[] {
  const own = signals.signals.map((s) => OWN_CODE[s.marker]).find((r) => r !== undefined);
  return ENABLED_JS_RUNTIMES.filter(
    (runtime) => serves(runtime, framework) && (own === undefined || own === runtime),
  );
}

/** Where the settings come from, first wins: `--set`, `opscrew/declared.yaml`, `opscrew/plan.yaml`. */
interface Source {
  settings: JsSettings;
  /** `field` as the user set it there, in a sentence. */
  where: (field: JsBuildField) => string;
}

/** What {@link designJsBuild} reads. */
export interface JsBuildInput {
  facts: ProjectFacts;
  signals: JsRuntimeSignals;
  /** The builder `chooseBuilder` chose, and who chose it. */
  builder: ImageBuilder;
  chosen: "auto" | "user";
  /** OpsCrew's Dockerfile can build the app only with a runtime: a Bun project. */
  needsRuntime?: boolean;
  /** The runtime's lockfile is in the repository (`bun.lock`, `deno.lock`). */
  lockfile?: (runtime: "bun" | "deno") => boolean;
  /** The plan being replaced's build: its JavaScript fields are the user's edits of plan.yaml. */
  recorded?: AppBuild;
  /** The JavaScript fields `opscrew/declared.yaml` sets, and its path. */
  declared?: { settings: JsSettings; file: string };
  /** The JavaScript fields of `opscrew design --set build.*`. */
  set?: JsSettings;
  /** The app's variables marked `buildSecret`: OpsCrew's Dockerfile mounts only {@link NPM_TOKEN}. */
  buildSecrets?: readonly string[];
  /** `opscrew design` with the app's flag, for the proposal's command. */
  command: string;
  /**
   * Renders the Dockerfile OpsCrew writes for these settings, and throws the renderer's own
   * `INVALID_INPUT` when it can't (no entry file), so design refuses what adapt would. Design gives
   * it; left out, only this module's own rules are checked.
   */
  render?: (settings: JsSettings) => void;
}

/** {@link designJsBuild}'s result. */
export interface JsBuildDesign {
  /** The builder the runtime needs, and why when it isn't the one given. */
  builder: ImageBuilder;
  reason?: string;
  /** The JavaScript fields of the plan's `app.build`. */
  settings: JsSettings;
  /** Plain lines for design's output: what changed, what was left out, and the proposal. */
  lines: string[];
  warnings: string[];
}

const AGAIN = "then run opscrew design again";

/**
 * The JavaScript runtime of an app's build ({@link JsBuildDesign}): its settings, with
 * {@link DENO_DEFAULT_PERMISSIONS} for a Deno app whose plan names none, the builder they need
 * (OpsCrew's Dockerfile), the plan diff of what changed and what was left out, and the proposal
 * detection gives. Pure: it reads no file.
 * @throws OpsCrewError `INVALID_INPUT` (nothing written) for a static site, a framework the runtime
 * doesn't serve (`JS_RUNTIME_MATRIX`), code written for another runtime, a runtime on Railpack or
 * Buildpacks when the user chose that builder, Deno's permissions with another runtime, and what
 * `input.render` refuses.
 */
export function designJsBuild(input: JsBuildInput): JsBuildDesign {
  const { signals } = input;
  const planSource: Source = {
    settings: jsSettingsOf(input.recorded),
    where: (f) => `app.build.${f} in ${PLAN_FILE}`,
  };
  const { set, declared } = input;
  const sources: Source[] = [
    ...(set === undefined
      ? []
      : [{ settings: set, where: (f: JsBuildField) => `--set build.${f}` }]),
    ...(declared === undefined
      ? []
      : [
          {
            settings: declared.settings,
            where: (f: JsBuildField) => `app.build.${f} in ${declared.file}`,
          },
        ]),
    planSource,
  ];
  const sourceOf = (field: JsBuildField) => sources.find((s) => s.settings[field] !== undefined);
  const where = (field: JsBuildField) => sourceOf(field)?.where(field) ?? `app.build.${field}`;
  const settings: JsSettings = {};
  for (const field of JS_FIELDS) {
    const value = sourceOf(field)?.settings[field];
    if (value !== undefined) Object.assign(settings, { [field]: value });
  }
  const lines: string[] = [];
  const warnings: string[] = [];
  const refuse = (message: string, hint: string): never => {
    throw new OpsCrewError("INVALID_INPUT", message, { hint });
  };
  const changes = (builder: ImageBuilder) => {
    if (input.recorded !== undefined) lines.push(...changeLines(input.recorded, settings, builder));
  };

  if (input.builder === "own-dockerfile") {
    // Constitution I: OpsCrew never rewrites the user's Dockerfile, so what only its own applies
    // is left out of the plan, with the diff; those the user gave now are listed with where.
    const given = JS_FIELDS.filter((f) => settings[f] !== undefined && sourceOf(f) !== planSource);
    if (given.length > 0) {
      lines.push(
        `Your own Dockerfile builds the image, and OpsCrew never rewrites it, so these settings are left out of ${PLAN_FILE}; make the change in your Dockerfile instead:`,
        ...given.map((f) => `  - app.build.${f}: ${shown(settings[f])} (${where(f)})`),
      );
    }
    for (const field of JS_FIELDS) delete settings[field];
    changes(input.builder);
    return { builder: input.builder, settings, lines, warnings };
  }

  const runtime = settings.jsRuntime;
  if (settings.denoPermissions !== undefined && runtime !== "deno") {
    // An edit of plan.yaml that took jsRuntime out leaves these behind: they go with it.
    if (sourceOf("denoPermissions") !== planSource) {
      refuse(
        `${where("denoPermissions")} is only for jsRuntime "deno", and app.build.jsRuntime is ${runtime === undefined ? "left out" : `"${runtime}"`}.`,
        `Remove it${ENABLED_JS_RUNTIMES.includes("deno") ? ', or set app.build.jsRuntime to "deno"' : ""}, ${AGAIN}.`,
      );
    }
    delete settings.denoPermissions;
  }

  if (runtime === undefined) {
    const proposal = proposedRuntime(input);
    if (input.builder === "generated-dockerfile" && input.needsRuntime === true) {
      const example =
        proposal === undefined
          ? "app.build.jsRuntime"
          : `it, such as \`${input.command} --set build.jsRuntime=${proposal.runtime}\``;
      refuse(
        "OpsCrew's Dockerfile builds this app only on one of its JavaScript runtimes, and app.build.jsRuntime is left out.",
        `Set ${example}, or remove app.build.builder, ${AGAIN}.`,
      );
    }
    changes(input.builder);
    if (proposal !== undefined) lines.push(...proposalLines(input, proposal));
    return { builder: input.builder, settings, lines, warnings };
  }

  const title = JS_RUNTIME_TITLES[runtime];
  const named = `jsRuntime "${runtime}" (${where("jsRuntime")})`;
  const framework = jsFrameworkOf(input.facts, signals);
  if (framework === undefined) {
    return refuse(
      `${named} is only for an app that runs a server, and this is a static site, which OpsCrew serves with a web server and no JavaScript runtime: none fits it.`,
      `Remove jsRuntime, ${AGAIN}.`,
    );
  }
  const fits = runtimesFor(framework, signals);
  const instead =
    fits.length === 0
      ? `No JavaScript runtime of this release fits it: remove jsRuntime, ${AGAIN}.`
      : `Set it to ${quotedOr(fits)}, or remove it, ${AGAIN}.`;
  if (!serves(runtime, framework)) {
    refuse(`${named} doesn't serve ${appOf(framework)}.`, instead);
  }
  if (!fits.includes(runtime)) {
    const own = signals.signals.find((s) => OWN_CODE[s.marker] !== undefined);
    const by = own === undefined ? undefined : OWN_CODE[own.marker];
    refuse(
      `${named} can't run this app: its code is written for ${by === undefined ? "another runtime" : JS_RUNTIME_TITLES[by]} (${own?.marker} in ${own?.file}).`,
      instead,
    );
  }

  if (input.builder !== "generated-dockerfile" && input.chosen === "user") {
    refuse(
      `${named} runs only in an image built from the Dockerfile OpsCrew writes, and you chose ${BUILDER_NAMES[input.builder]} (app.build.builder), which starts the app its own way.`,
      `Set app.build.builder to generated-dockerfile, or remove jsRuntime, ${AGAIN}.`,
    );
  }
  const reason =
    input.chosen === "auto"
      ? `jsRuntime "${runtime}" runs in the Dockerfile OpsCrew writes for it: ${title}, as a non-root user.`
      : undefined;

  if (runtime === "deno" && settings.denoPermissions === undefined) {
    settings.denoPermissions = [...DENO_DEFAULT_PERMISSIONS];
    if (input.recorded === undefined) {
      lines.push(
        `Deno lets the app do only what ${PLAN_FILE} lists: + app.build.denoPermissions: ${shown(settings.denoPermissions)}.`,
      );
    }
    lines.push(
      `These permissions let the app use the network, read its environment and read its own folder; it can write nothing. Narrow or widen them in ${PLAN_FILE} (app.build.denoPermissions).`,
    );
  }
  // What the renderer refuses, design refuses, in the renderer's words: adapt would not write this
  // Dockerfile.
  try {
    input.render?.(settings);
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    refuse(
      `OpsCrew can't write its Dockerfile for ${named}. ${error.message}`,
      `${error.hint ?? "Change that in the app."} Or build the image with your own Dockerfile (app.build.builder own-dockerfile), ${AGAIN}.`,
    );
  }
  if (runtime !== "node") {
    if (input.lockfile?.(runtime) === false) {
      warnings.push(
        `The repository has no ${runtime}.lock: when the app has packages, the image's build stops without it, so the image never gets other versions than you tested. Run \`${runtime} install\` and commit ${runtime}.lock.`,
      );
    }
    warnings.push(...versionWarning(runtime, signals), ...flagsWarning(runtime, signals));
    if (runtime === "deno") warnings.push(...loggerWarning(signals));
  }
  changes("generated-dockerfile");
  return {
    builder: "generated-dockerfile",
    ...(reason === undefined ? {} : { reason }),
    settings,
    lines,
    warnings,
  };
}

/** The version of Bun or Deno in OpsCrew's image. */
function pinnedVersion(runtime: "bun" | "deno"): string {
  const { ref } = runtime === "bun" ? IMAGES.bunSlim : IMAGES.denoBin;
  const version = /:(?:bin-)?(\d+\.\d+\.\d+)/.exec(ref)?.[1];
  if (version === undefined) throw new Error(`No version in OpsCrew's pin of ${runtime}: ${ref}`);
  return version;
}

/** A warning when the app declares another major version than the image's. */
function versionWarning(runtime: "bun" | "deno", { version }: JsRuntimeSignals): string[] {
  const major = /\d+/.exec(version?.version ?? "")?.[0];
  const pinned = pinnedVersion(runtime);
  if (version === undefined || major === undefined || pinned.startsWith(`${major}.`)) return [];
  const title = JS_RUNTIME_TITLES[runtime];
  return [
    `The app declares ${title} ${version.version} (${version.file}), and OpsCrew's image has ${title} ${pinned}. Test the app on that version before you deploy it.`,
  ];
}

/**
 * A warning for a logger Deno stops the app with: pino reads the machine's name when it is loaded,
 * which needs `--allow-sys`, and a plan can't grant that. Fastify loads it only for its own logger.
 */
function loggerWarning({ logger }: JsRuntimeSignals): string[] {
  if (logger === undefined) return [];
  const needs =
    "reads the machine's name when it is loaded. Deno allows that only with --allow-sys, which OpsCrew never gives";
  return [
    logger === "fastify"
      ? `The app uses Fastify, whose logger (pino) ${needs}: with \`logger\` turned on, the app stops when it starts. Leave Fastify's \`logger\` option out and log with console, or run the app on Node.js or Bun.`
      : `The app logs with pino, which ${needs}, so the app stops when it starts. Log with console or another package, or run the app on Node.js or Bun.`,
  ];
}

/** Flags OpsCrew's image sets itself, or that only a development server needs. */
const SET_BY_IMAGE =
  /^--(?:allow-\w+|deny-\w+|no-prompt|cached-only|frozen(?:-lockfile)?|lock|no-lock|host|port|watch(?:-\w+)*|hot|no-clear-screen|bun|no-install|production|quiet|silent)(?:=|$)/;

/** A warning for the flags of the app's start command that OpsCrew's image doesn't start it with. */
function flagsWarning(runtime: "bun" | "deno", { start }: JsRuntimeSignals): string[] {
  const words = start?.command.split(/\s+/) ?? [];
  if (start === undefined || words[0] !== runtime) return [];
  // Only the flag's name: a value may be anything.
  const flags = words
    .filter((word) => /^--[a-z][\w-]*(?:=|$)/.test(word) && !SET_BY_IMAGE.test(word))
    .map((word) => word.replace(/=.*$/, ""));
  if (flags.length === 0) return [];
  const settings =
    runtime === "deno"
      ? "Put what the app needs in deno.json (`unstable`, `imports`) or in its environment"
      : "Put what the app needs in bunfig.toml or in its environment";
  return [
    `OpsCrew's image starts the app's entry file with its own flags, not with ${listText(flags)} of the start command in ${start.file}. ${settings}, or build the image with your own Dockerfile.`,
  ];
}

/** The plan diff of the JavaScript build between the plan being replaced and this one. */
function changeLines(recorded: AppBuild, settings: JsSettings, builder: ImageBuilder): string[] {
  const diff: string[] = [];
  for (const field of JS_FIELDS) {
    const before = recorded[field];
    const after = settings[field];
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    diff.push(
      before === undefined
        ? `  + app.build.${field}: ${shown(after)}`
        : after === undefined
          ? `  - app.build.${field}: ${shown(before)}`
          : `  app.build.${field}: ${shown(before)} → ${shown(after)}`,
    );
  }
  if (diff.length === 0) return [];
  // The builder's own change is part of it only when a JavaScript setting makes it.
  if (recorded.builder !== builder) {
    diff.unshift(`  app.build.builder: ${recorded.builder} → ${builder}`);
  }
  return [`The JavaScript build changes in ${PLAN_FILE}:`, ...diff];
}

/** A runtime design proposes, and the settings its `--set` would give the plan. */
interface Proposal {
  runtime: JsRuntime;
  settings: JsSettings;
}

/**
 * The runtime design proposes for an app whose build sets none: the one detection finds, when this
 * release takes it and its `--set` would be accepted. None for the user's own Dockerfile or a
 * builder the user chose, for a Node.js app another builder builds, and with a build secret
 * OpsCrew's Dockerfile doesn't mount, which the plan refuses.
 */
function proposedRuntime(input: JsBuildInput): Proposal | undefined {
  const { builder, chosen } = input;
  const { runtime } = input.signals;
  if (runtime === undefined || !ENABLED_JS_RUNTIMES.includes(runtime)) return undefined;
  if (chosen === "user" && builder !== "generated-dockerfile") return undefined;
  if (runtime === "node" && builder !== "generated-dockerfile") return undefined;
  if (input.buildSecrets?.some((name) => name !== NPM_TOKEN)) return undefined;
  try {
    // What the --set would refuse is no proposal.
    const { settings } = designJsBuild({
      facts: input.facts,
      signals: input.signals,
      builder,
      chosen,
      set: { jsRuntime: runtime },
      command: input.command,
      ...(input.render === undefined ? {} : { render: input.render }),
    });
    return { runtime, settings };
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    return undefined;
  }
}

/** What each runtime's image does for the app, after its name. */
const IMAGE_DOES: Readonly<Record<JsRuntime, string>> = {
  node: "in a hardened image, with its heap sized from the container's memory",
  bun: "in the image it writes for Bun, with the packages bun.lock names",
  deno: "in the image it writes for Deno, with every module cached in the image and only the permissions the plan lists",
};

/** A proposal with the command that applies it and the plan diff it would make. */
function proposalLines(input: JsBuildInput, { runtime, settings }: Proposal): string[] {
  return [
    `OpsCrew can run this app on ${JS_RUNTIME_TITLES[runtime]} ${IMAGE_DOES[runtime]}, as a non-root user under tini. To do so, run \`${input.command} --set build.jsRuntime=${runtime}\`; ${PLAN_FILE} would change:`,
    ...(input.builder === "generated-dockerfile"
      ? []
      : [`  app.build.builder: ${input.builder} → generated-dockerfile`]),
    ...JS_FIELDS.filter((f) => settings[f] !== undefined).map(
      (f) => `  + app.build.${f}: ${shown(settings[f])}`,
    ),
  ];
}

/** What design and adapt read of the repository for a JavaScript runtime. */
export interface JsAppSource {
  signals: JsRuntimeSignals;
  /** What the Dockerfile is rendered of (`renderDockerAssets`' `jsApp`). */
  app: JsBuiltApp;
  /** The runtime's lockfile is in the app's folder or at the repository's root. */
  lockfile: (runtime: "bun" | "deno") => boolean;
}

/** {@link JsAppSource} of the repository at `root`. */
export async function readJsApp(root: string, facts: ProjectFacts): Promise<JsAppSource> {
  const signals = await detectJsRuntime(root, facts.appDir);
  const { files } = await listProjectFiles(root);
  // The image copies the whole repository, not only the app's folder.
  const tokens = await npmTokenFiles(root, files);
  const locks = { bun: ["bun.lock", "bun.lockb"], deno: ["deno.lock"] };
  const folders = [appDirOf(facts), "."];
  return {
    signals,
    app: {
      ...(signals.entry === undefined ? {} : { entry: signals.entry }),
      ...(signals.serve === true ? { serve: true } : {}),
      ...(signals.tasks?.build === undefined ? {} : { buildTask: true }),
      ...(tokens.length === 0 ? {} : { npmTokenFiles: tokens }),
    },
    lockfile: (runtime) =>
      folders.some((dir) => locks[runtime].some((name) => files.includes(under(dir, name)))),
  };
}
