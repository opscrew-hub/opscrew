/**
 * Feature 085's Ruby runtimes in design (T8507): which server runs a Ruby app and its tuning
 * (`app.build.ruby*`), from `opscrew design --set build.<field>=<value>`, then
 * `opscrew/declared.yaml`, then `opscrew/plan.yaml` (the user's edits of it); the builder it needs;
 * the refusals design makes before it writes anything; the settings left out for the user's own
 * Dockerfile, with the plan diff; the proposal, with the plan diff its `--set` would make; the note
 * on the workers' memory; what the Dockerfile's renderer builds the image of; and the warning for a
 * Dockerfile in the repository that was written for other settings. Detection never switches a
 * runtime by itself: a plan without `rubyRuntime` stays as it was. As feature 084's
 * `python-runtime.ts`, with the builder's switch of feature 083's `php-runtime.ts`.
 */
import { join, posix } from "node:path";
import { listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  detectRubyRuntime,
  isInDir,
  listProjectFiles,
  type RubyRuntimeSignals,
} from "@opscrew/detect";
import { quotedOr, type RubyBuiltApp, rubySizing } from "@opscrew/iac-templates";
import {
  type AppBuild,
  AppBuildSchema,
  type DeployPlan,
  ENABLED_RUBY_RUNTIMES,
  type ImageBuilder,
  type ProjectFacts,
  RUBY_BUILD_FIELD_KINDS,
  RUBY_RUNTIME_MATRIX,
  RUBY_VERSIONS,
  type RubyBuildField,
  type RubyFramework,
  type RubyRuntime,
} from "@opscrew/plan-schema";
import { holdsNpmToken } from "@opscrew/secops";
import { BUILDER_NAMES } from "./builder";
import { appDirOf } from "./code-changes";

/** The Ruby fields of `app.build` ({@link RUBY_BUILD_FIELD_KINDS}), any of them set. */
export type RubySettings = Partial<Pick<AppBuild, RubyBuildField>>;

/** Every Ruby field, in {@link RUBY_BUILD_FIELD_KINDS}'s order. */
const RUBY_FIELDS = Object.keys(RUBY_BUILD_FIELD_KINDS) as RubyBuildField[];

/** The Ruby fields `build` sets. */
export function rubySettingsOf(
  build: Partial<Record<RubyBuildField, unknown>> | undefined,
): RubySettings {
  const settings: Record<string, unknown> = {};
  for (const field of RUBY_FIELDS) {
    if (build?.[field] !== undefined) settings[field] = build[field];
  }
  return settings as RubySettings;
}

/** The Ruby `app.build` fields `opscrew design --set build.<field>=<value>` takes. */
export const RUBY_SET_FIELDS = [
  "rubyRuntime",
  "rubyWorkers",
  "rubyThreads",
] as const satisfies readonly RubyBuildField[];

type RubySetField = (typeof RUBY_SET_FIELDS)[number];

const isSetField = (field: string): field is RubySetField =>
  (RUBY_SET_FIELDS as readonly string[]).includes(field);

const PLAN_FILE = "opscrew/plan.yaml";

/** The build secret OpsCrew's Dockerfile for a Ruby runtime mounts: a private npm registry's token. */
const NPM_TOKEN = "NPM_TOKEN";

/** A value in a plan diff line. */
const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

/** Each Ruby field by its name in lower case. */
const FIELD_BY_LOWER_NAME = new Map(RUBY_FIELDS.map((field) => [field.toLowerCase(), field]));

/** What `--set build.<field>` takes, in a sentence, from the plan's schema. */
function setValues(field: Exclude<RubySetField, "rubyRuntime">): string {
  const number =
    field === "rubyWorkers"
      ? AppBuildSchema.shape.rubyWorkers.unwrap().options[0]
      : AppBuildSchema.shape.rubyThreads.unwrap();
  const range = `takes a whole number from ${number.minValue} to ${number.maxValue}`;
  return field === "rubyWorkers" ? `${range}, or "auto"` : range;
}

/**
 * Splits `opscrew design --set` flags into the Ruby settings of `build.ruby<…>=<value>` flags
 * ({@link RUBY_SET_FIELDS}; `app.build.ruby<…>`, the field's place in the plan, is read the same; a
 * value of digits is a number) and the rest. A later flag for the same field wins.
 * @throws OpsCrewError `INVALID_INPUT` for a flag that names a Ruby field in another form
 * (`rubyRuntime=…`), which would otherwise be passed on and change nothing, for a `build.ruby*`
 * flag that names another field or has no value, and for a value the plan's schema refuses (a
 * runtime this release doesn't take among them).
 */
export function rubySetFlags(flags: readonly string[] | undefined): {
  settings: RubySettings;
  rest: string[];
} {
  const settings: Record<string, unknown> = {};
  const rest: string[] = [];
  const takes = `${listText(RUBY_SET_FIELDS.map((f) => `build.${f}`))}, as --set build.<setting>=<value>`;
  for (const flag of flags ?? []) {
    const at = flag.indexOf("=");
    const name = at < 0 ? flag : flag.slice(0, at);
    const field = /^(?:app\.)?build\.(ruby\w*)$/.exec(name)?.[1];
    const meant = FIELD_BY_LOWER_NAME.get(name.slice(name.lastIndexOf(".") + 1).toLowerCase());
    if (field === undefined && meant === undefined) {
      rest.push(flag);
      continue;
    }
    if (field === undefined || !isSetField(field)) {
      const rewrite = field === undefined && meant !== undefined && isSetField(meant);
      throw new OpsCrewError(
        "INVALID_INPUT",
        rewrite
          ? `--set ${flag} is not how opscrew design takes a Ruby setting.`
          : `--set ${flag} names no Ruby setting opscrew design takes.`,
        {
          hint: rewrite
            ? `Write it as --set build.${meant}=<value>.`
            : `Use ${takes}; set the app's other Ruby settings in opscrew/declared.yaml (app.build).`,
        },
      );
    }
    const raw = at < 0 ? "" : flag.slice(at + 1).trim();
    if (raw === "") {
      throw new OpsCrewError("INVALID_INPUT", `--set build.${field} has no value.`, {
        hint: `Give it one, as --set build.${field}=<value>.`,
      });
    }
    const parsed = AppBuildSchema.shape[field].safeParse(/^\d+$/.test(raw) ? Number(raw) : raw);
    if (!parsed.success) {
      // The runtime's schema says which ones this release takes, or that it takes none yet.
      const why =
        field === "rubyRuntime"
          ? (parsed.error.issues[0]?.message ?? "is not a Ruby runtime")
          : setValues(field);
      throw new OpsCrewError("INVALID_INPUT", `--set ${flag}: build.${field} ${why}.`, {
        hint:
          field === "rubyRuntime" && ENABLED_RUBY_RUNTIMES.length === 0
            ? "Run opscrew design again without it."
            : `Change the value of --set build.${field}, then run opscrew design again.`,
      });
    }
    settings[field] = parsed.data;
  }
  return { settings: settings as RubySettings, rest };
}

/** The app's framework as the runtimes know it: Rails, else another Rack app. */
export function rubyFrameworkOf(
  facts: Pick<ProjectFacts, "frameworks">,
  signals: Pick<RubyRuntimeSignals, "railsMajor">,
): RubyFramework {
  return signals.railsMajor !== undefined || facts.frameworks.some((f) => f.name === "rails")
    ? "rails"
    : "ruby";
}

const FRAMEWORK_TITLES: Readonly<Record<RubyFramework, string>> = {
  rails: "a Rails app",
  ruby: "a Rack app without Rails",
};

/** Each runtime in a sentence. */
const RUNTIME_TITLES: Readonly<Record<RubyRuntime, string>> = {
  puma: "Puma",
  "puma-thruster": "Puma behind Thruster",
  falcon: "Falcon",
};

/** The gems each runtime runs, by the server's name in detection. */
const RUNTIME_GEMS: Readonly<Record<RubyRuntime, RubyRuntimeSignals["servers"]>> = {
  puma: ["puma"],
  "puma-thruster": ["puma", "thruster"],
  falcon: ["falcon"],
};

/** True when {@link RUBY_RUNTIME_MATRIX} lets `runtime` serve an app of `framework`. */
const serves = (runtime: RubyRuntime, framework: RubyFramework) =>
  (RUBY_RUNTIME_MATRIX[runtime].frameworks as readonly RubyFramework[]).includes(framework);

/** Where the Ruby settings come from, first wins: `--set`, `opscrew/declared.yaml`, `opscrew/plan.yaml`. */
interface Source {
  settings: RubySettings;
  /** `field` as the user set it there, in a sentence. */
  where: (field: RubyBuildField) => string;
}

/** What {@link designRubyBuild} reads. */
export interface RubyBuildInput {
  facts: ProjectFacts;
  signals: RubyRuntimeSignals;
  /** The builder `chooseBuilder` chose, and who chose it. */
  builder: ImageBuilder;
  chosen: "auto" | "user";
  /** The plan being replaced's build: its Ruby fields are the user's edits of plan.yaml. */
  recorded?: AppBuild;
  /** The Ruby fields `opscrew/declared.yaml` sets, and its path. */
  declared?: { settings: RubySettings; file: string };
  /** The Ruby fields of `opscrew design --set build.*`. */
  set?: RubySettings;
  /** The app's variables marked `buildSecret`: OpsCrew's Dockerfile mounts only {@link NPM_TOKEN}. */
  buildSecrets?: readonly string[];
  /** `opscrew design` with the app's flag, for the proposal's command. */
  command: string;
  /**
   * Renders the Dockerfile OpsCrew writes for these settings, and throws the renderer's own
   * `INVALID_INPUT` when it can't (a Ruby version OpsCrew has no image for), so design refuses what
   * adapt would. Design gives it; left out, only this module's own rules are checked.
   */
  render?: (settings: RubySettings) => void;
}

/** {@link designRubyBuild}'s result. */
export interface RubyBuildDesign {
  /** The builder the runtime needs, and why when it isn't the one given. */
  builder: ImageBuilder;
  reason?: string;
  /** The Ruby fields of the plan's `app.build`. */
  settings: RubySettings;
  /** Plain lines for design's output: what changed, what was left out, and the proposal. */
  lines: string[];
  warnings: string[];
}

const AGAIN = "then run opscrew design again";

/**
 * The Ruby runtime of a Ruby app's build ({@link RubyBuildDesign}): its settings, with
 * `rubyVersion` filled from the version the app declares when OpsCrew has an image for it, the
 * builder they need (OpsCrew's Dockerfile, for a runtime on an app Railpack or Buildpacks would
 * build), the plan diff of what changed and what was left out, and the proposal detection gives.
 * Pure: it reads no file.
 * @throws OpsCrewError `INVALID_INPUT` (nothing written) for a runtime the app's framework can't
 * use (`RUBY_RUNTIME_MATRIX`), one on Railpack or Buildpacks when the user chose that builder,
 * OpsCrew's Dockerfile chosen without a runtime, a tuning setting without a runtime, threads with
 * Falcon, and what `input.render` refuses.
 */
export function designRubyBuild(input: RubyBuildInput): RubyBuildDesign {
  const { signals } = input;
  const framework = rubyFrameworkOf(input.facts, signals);
  const planSource: Source = {
    settings: rubySettingsOf(input.recorded),
    where: (f) => `app.build.${f} in ${PLAN_FILE}`,
  };
  const sources: Source[] = [
    ...(input.set === undefined
      ? []
      : [{ settings: input.set, where: (f: RubyBuildField) => `--set build.${f}` }]),
    ...(input.declared === undefined
      ? []
      : [
          {
            settings: input.declared.settings,
            where: (f: RubyBuildField) => `app.build.${f} in ${input.declared?.file}`,
          },
        ]),
    planSource,
  ];
  const sourceOf = (field: RubyBuildField) => sources.find((s) => s.settings[field] !== undefined);
  const where = (field: RubyBuildField) => sourceOf(field)?.where(field) ?? `app.build.${field}`;
  /**
   * True when only plan.yaml gives `field`: an earlier design wrote it (`rubyVersion`) or the user
   * kept it there, and it goes with the runtime that needed it, shown in the plan diff.
   */
  const planOnly = (field: RubyBuildField) => sourceOf(field) === planSource;
  const settings: RubySettings = {};
  for (const field of RUBY_FIELDS) {
    const value = sourceOf(field)?.settings[field];
    if (value !== undefined) Object.assign(settings, { [field]: value });
  }
  const lines: string[] = [];
  const warnings: string[] = [];
  const refuse = (message: string, hint: string): never => {
    throw new OpsCrewError("INVALID_INPUT", message, { hint });
  };
  const runtime = settings.rubyRuntime;
  const tuning = () => RUBY_FIELDS.filter((f) => f !== "rubyRuntime" && settings[f] !== undefined);
  /** Leaves out of the plan what only plan.yaml gives of `fields`, and refuses the others. */
  const dropOrRefuse = (fields: readonly RubyBuildField[], why: string, hint: string) => {
    for (const field of fields) {
      if (!planOnly(field)) refuse(`${where(field)} ${why}`, hint);
      delete settings[field];
    }
  };
  let builder = input.builder;
  let reason: string | undefined;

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
    const example =
      proposal === undefined
        ? undefined
        : `\`${input.command} --set build.rubyRuntime=${proposal.runtime}\``;
    dropOrRefuse(
      tuning(),
      "needs app.build.rubyRuntime, the server that runs the app, and none is set.",
      ENABLED_RUBY_RUNTIMES.length === 0
        ? "Remove it: this release takes no Ruby runtime yet."
        : `Set ${example === undefined ? "app.build.rubyRuntime" : `one, such as ${example}`}, or remove it.`,
    );
    if (builder === "generated-dockerfile") {
      refuse(
        "OpsCrew's Dockerfile for a Ruby app runs one of its Ruby runtimes, and app.build.rubyRuntime is left out.",
        `Set ${example === undefined ? "it" : `it, such as ${example}`}, or remove app.build.builder, ${AGAIN}.`,
      );
    }
    if (input.recorded !== undefined) {
      lines.push(...changeLines(input.recorded, settings, builder));
    }
    if (proposal !== undefined) lines.push(...proposalLines(input, proposal));
    return { builder, settings, lines, warnings };
  }

  const named = `rubyRuntime "${runtime}" (${where("rubyRuntime")})`;
  if (!serves(runtime, framework)) {
    const fits = ENABLED_RUBY_RUNTIMES.filter((r) => serves(r, framework));
    refuse(
      `${where("rubyRuntime")} is "${runtime}", which serves only ${listText(RUBY_RUNTIME_MATRIX[runtime].frameworks.map((f) => FRAMEWORK_TITLES[f]))}, and this is ${FRAMEWORK_TITLES[framework]}.`,
      `${fits.length === 0 ? "Remove it" : `Set it to ${quotedOr(fits)}, or remove it`}, ${AGAIN}.`,
    );
  }

  if (builder === "railpack" || builder === "buildpacks") {
    if (input.chosen === "user") {
      refuse(
        `${named} runs only in an image built from a Dockerfile, and you chose ${BUILDER_NAMES[builder]} (app.build.builder), which starts a Ruby app its own way.`,
        `Set app.build.builder to generated-dockerfile, so OpsCrew writes the Dockerfile for it, or remove rubyRuntime, ${AGAIN}.`,
      );
    }
    builder = "generated-dockerfile";
  }
  if (builder === "generated-dockerfile") {
    if (input.chosen === "auto") {
      reason = `rubyRuntime "${runtime}" runs in the Dockerfile OpsCrew writes for it: ${RUNTIME_TITLES[runtime]}, as a non-root user.`;
    }
    if (!RUBY_RUNTIME_MATRIX[runtime].threads && settings.rubyThreads !== undefined) {
      dropOrRefuse(
        ["rubyThreads"],
        `is not for ${named}: Falcon runs each request on a fiber, with no thread pool.`,
        `Remove it, or choose "puma" or "puma-thruster", ${AGAIN}.`,
      );
    }
    const declared = signals.ruby;
    const minor = RUBY_VERSIONS.find((version) => version === declared?.minor);
    if (settings.rubyVersion === undefined) {
      if (minor !== undefined) settings.rubyVersion = minor;
    } else if (declared?.minor !== undefined && declared.minor !== settings.rubyVersion) {
      warnings.push(
        `${where("rubyVersion")} is ${settings.rubyVersion}, and the app declares Ruby ${declared.version} (${declared.file}): Bundler stops the build when the Gemfile asks for another Ruby. ${minor === undefined ? `Move the app to Ruby ${settings.rubyVersion}` : `Set app.build.rubyVersion to "${minor}", or move the app to Ruby ${settings.rubyVersion}`}.`,
      );
    }
    const missing = RUNTIME_GEMS[runtime].filter((gem) => !signals.servers.includes(gem));
    if (missing.length > 0) {
      warnings.push(
        `${named} runs the ${listText(missing)} gem${missing.length === 1 ? "" : "s"}, and OpsCrew found ${missing.length === 1 ? "it" : "them"} neither in the Gemfile's production gems nor in Gemfile.lock: the image's build stops without ${missing.length === 1 ? "it" : "them"}. Add ${missing.length === 1 ? "it" : "them"} to the Gemfile (\`bundle add ${missing.join(" ")}\`) and commit both files.`,
      );
    }
    // What the renderer refuses, design refuses, in the renderer's words: adapt would not write
    // this Dockerfile.
    try {
      input.render?.(settings);
    } catch (error) {
      if (!(error instanceof OpsCrewError)) throw error;
      refuse(
        `OpsCrew can't write its Dockerfile for ${named}. ${error.message}`,
        `${error.hint ?? "Change that in the app"} Or build the image with your own Dockerfile (app.build.builder own-dockerfile), ${AGAIN}.`,
      );
    }
  }

  if (input.recorded !== undefined) lines.push(...changeLines(input.recorded, settings, builder));
  return { builder, ...(reason === undefined ? {} : { reason }), settings, lines, warnings };
}

/** The plan diff of the Ruby build between the plan being replaced and this one. */
function changeLines(recorded: AppBuild, settings: RubySettings, builder: ImageBuilder): string[] {
  const diff: string[] = [];
  for (const field of RUBY_FIELDS) {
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
  if (diff.length === 0) return [];
  // The builder's own change is part of it only when a Ruby setting makes it.
  if (recorded.builder !== builder) {
    diff.unshift(`  app.build.builder: ${recorded.builder} → ${builder}`);
  }
  return [`The Ruby build changes in ${PLAN_FILE}:`, ...diff];
}

/** A runtime design proposes, and the settings its `--set` would give the plan. */
interface Proposal {
  runtime: RubyRuntime;
  settings: RubySettings;
}

/**
 * The runtime design proposes for an app whose build sets none and whose image isn't built from the
 * user's own Dockerfile or by a builder the user chose: the first that this release takes, whose
 * gems the app installs and whose `--set` design wouldn't refuse, of Falcon, Puma behind Thruster
 * (Rails) and Puma. None with a build secret OpsCrew's Dockerfile doesn't mount (a private gem
 * server's login), which the plan refuses.
 */
function proposedRuntime(input: RubyBuildInput): Proposal | undefined {
  const { builder, chosen, signals } = input;
  if (builder === "own-dockerfile") return undefined;
  if (chosen === "user" && builder !== "generated-dockerfile") return undefined;
  if (input.buildSecrets?.some((name) => name !== NPM_TOKEN)) return undefined;
  for (const runtime of ["falcon", "puma-thruster", "puma"] as const) {
    if (!ENABLED_RUBY_RUNTIMES.includes(runtime)) continue;
    if (!RUNTIME_GEMS[runtime].every((gem) => signals.servers.includes(gem))) continue;
    try {
      // What the --set would refuse is no proposal.
      const { settings } = designRubyBuild({
        facts: input.facts,
        signals,
        builder,
        chosen,
        set: { rubyRuntime: runtime },
        command: input.command,
        ...(input.render === undefined ? {} : { render: input.render }),
      });
      return { runtime, settings };
    } catch (error) {
      if (!(error instanceof OpsCrewError)) throw error;
    }
  }
  return undefined;
}

/** A proposal with the command that applies it and the plan diff it would make. */
function proposalLines(input: RubyBuildInput, { runtime, settings }: Proposal): string[] {
  const gems = runtime === "puma-thruster" ? "Puma and Thruster" : RUNTIME_TITLES[runtime];
  return [
    `The app installs ${gems}: OpsCrew can run it with ${RUNTIME_TITLES[runtime]} in the image it writes for that server, as a non-root user under tini, with its workers sized from the container's CPUs and memory and the requests in flight finished before it stops. To do so, run \`${input.command} --set build.rubyRuntime=${runtime}\` (add \`--set build.rubyWorkers=<n>\` for a fixed number of workers); ${PLAN_FILE} would change:`,
    ...(input.builder === "generated-dockerfile"
      ? []
      : [`  app.build.builder: ${input.builder} → generated-dockerfile`]),
    ...RUBY_FIELDS.filter((f) => settings[f] !== undefined).map(
      (f) => `  + app.build.${f}: ${shown(settings[f])}`,
    ),
  ];
}

/**
 * Design's warnings on a Ruby app's plan: the workers' budget is more than the container's memory
 * (for the Dockerfile OpsCrew writes), with the figures; and a Rails app whose values have no
 * `SECRET_KEY_BASE`, without which Rails refuses to start in production.
 */
export function rubyPlanWarnings(
  plan: Pick<DeployPlan, "app">,
  facts: Pick<ProjectFacts, "frameworks">,
  signals: Pick<RubyRuntimeSignals, "railsMajor">,
  command: string,
): string[] {
  const { build, memoryMb, env } = plan.app;
  const warnings: string[] = [];
  if (build?.builder === "generated-dockerfile" && build.rubyRuntime !== undefined) {
    // The CPUs can't change whether it warns: sized workers fit the memory unless one alone
    // doesn't, and a fixed number is the plan's.
    const { warning } = rubySizing(build, { cpus: 1, memoryMb });
    if (warning !== undefined) {
      warnings.push(
        `${warning} To change them: \`${command} --set build.rubyWorkers=<n>\`, or app.memoryMb in ${PLAN_FILE}.`,
      );
    }
  }
  if (
    rubyFrameworkOf(facts, signals) === "rails" &&
    !env.some((variable) => variable.name === "SECRET_KEY_BASE")
  ) {
    warnings.push(
      `This Rails app has no SECRET_KEY_BASE among its values (app.env in ${PLAN_FILE}), and Rails doesn't start in production without one, unless the app sets it from another variable. Add it to app.env with secret: true and source: generated, and OpsCrew makes a random one; or with source: user, and give yours with \`opscrew values set\`.`,
    );
  }
  return warnings;
}

/** The renderer's note in the Dockerfile it writes for a Ruby runtime, which names the runtime. */
const DOCKERFILE_RUNTIME = /\(rubyRuntime "([\w-]+)" in /;

/** The Ruby settings written into the Dockerfile `text`, by their field in the plan. */
function bakedRuby(text: string): Partial<Record<RubyBuildField, string>> {
  const env = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("ENV ")) continue;
    for (const pair of line.matchAll(/(?:^|\s)([A-Z_]+)=(\S+)/g)) {
      env.set(pair[1] as string, pair[2] as string);
    }
  }
  const baked = {
    rubyRuntime: DOCKERFILE_RUNTIME.exec(text)?.[1],
    rubyVersion: /^FROM (?:\S*\/)?ruby:(\d+\.\d+)/m.exec(text)?.[1],
    rubyYjit: String(env.has("RUBY_YJIT_ENABLE")),
    rubyJemalloc: String(env.has("LD_PRELOAD")),
    rubyWorkers: env.get("OPSCREW_RUBY_FIXED_WORKERS") ?? "auto",
    rubyThreads: env.get("RAILS_MAX_THREADS"),
  };
  return Object.fromEntries(Object.entries(baked).filter(([, value]) => value !== undefined));
}

/** True when the Dockerfile `text` gives a step the build secret {@link NPM_TOKEN}. */
const mountsNpmToken = (text: string) =>
  text.split(/\r?\n/).some((line) => /^RUN .*--mount=\S*\bid=NPM_TOKEN\b/.test(line));

/**
 * A warning when the plan marks {@link NPM_TOKEN} as a build secret and the Dockerfile OpsCrew
 * writes for it (`planned`) has no step that installs npm packages, so nothing would read it.
 */
export function rubyUnusedTokenWarning(
  app: Pick<DeployPlan["app"], "env">,
  planned: string,
): string | undefined {
  if (!app.env.some((v) => v.name === NPM_TOKEN && v.buildSecret === true)) return undefined;
  if (mountsNpmToken(planned)) return undefined;
  return `${NPM_TOKEN} is a build secret in ${PLAN_FILE}, and OpsCrew's Dockerfile for this app installs no npm packages, so nothing would use it. Remove ${NPM_TOKEN} from app.env, unless the app is about to get a front end that jsbundling-rails, cssbundling-rails or Vite Ruby builds.`;
}

/**
 * A warning when the Dockerfile in the repository at `path` (`existing`, its text) was not written
 * for the plan's Ruby settings, naming each that differs: it compares what that Dockerfile holds
 * with the one OpsCrew would write for the plan now (`planned`), the npm token's mount included. Adapt leaves a Dockerfile that
 * exists as it is, so the warning stays, on every design, until the user deletes the file for adapt
 * to write it again. Undefined when they agree.
 */
export function rubyDockerfileWarning(
  path: string,
  existing: string,
  planned: string,
  command: string,
): string | undefined {
  const has = bakedRuby(existing);
  const wants = bakedRuby(planned);
  // Another runtime's Dockerfile, or none of OpsCrew's: its other settings say nothing.
  const fields: readonly RubyBuildField[] =
    has.rubyRuntime === wants.rubyRuntime ? RUBY_FIELDS : ["rubyRuntime"];
  const differs = fields
    .filter((field) => has[field] !== wants[field])
    .map(
      (field) =>
        `app.build.${field} (${has[field] ?? "not set"} in the Dockerfile, ${wants[field] ?? "not set"} in the plan)`,
    );
  if (
    has.rubyRuntime === wants.rubyRuntime &&
    mountsNpmToken(existing) !== mountsNpmToken(planned)
  ) {
    differs.push(
      mountsNpmToken(planned)
        ? `the build secret ${NPM_TOKEN} (not given to the install step in the Dockerfile, marked in the plan)`
        : `the build secret ${NPM_TOKEN} (given to the install step in the Dockerfile, not used by the plan)`,
    );
  }
  if (differs.length === 0) return undefined;
  return `${path} was written for other Ruby settings than the plan's: ${listText(differs)}. \`opscrew adapt\` leaves a Dockerfile that exists as it is, so the image would not run as the plan says. Delete ${path}, then run \`opscrew analyze\`, \`${command}\` and \`opscrew adapt\`: adapt writes the Dockerfile for the plan.`;
}

/** npm's and Yarn's settings files. */
const NPM_SETTINGS = new Set([".npmrc", ".yarnrc.yml"]);

/** The files among `files` in the app's folder that hold a package registry's token in their text. */
export async function npmTokenFiles(
  root: string,
  facts: ProjectFacts,
  files: readonly string[],
): Promise<string[]> {
  const found: string[] = [];
  for (const file of files) {
    if (!NPM_SETTINGS.has(posix.basename(file)) || !isInDir(appDirOf(facts), file)) continue;
    const text = await readTextIfExists(join(root, ...file.split("/"))).catch(() => undefined);
    if (text !== undefined && holdsNpmToken(text)) found.push(file);
  }
  return found.sort();
}

/**
 * What the Dockerfile for a Ruby runtime is rendered of (`renderDockerAssets`' `rubyApp`), for the
 * repository at `root`: detection's signals (`known` when the caller has them) and the files its
 * `.dockerignore` keeps a registry's token out of the image with.
 */
export async function rubyBuiltApp(
  root: string,
  facts: ProjectFacts,
  known?: RubyRuntimeSignals,
): Promise<RubyBuiltApp> {
  const signals = known ?? (await detectRubyRuntime(root, facts.appDir));
  const { files } = await listProjectFiles(root);
  const tokens = await npmTokenFiles(root, facts, files);
  return {
    framework: rubyFrameworkOf(facts, signals),
    bootsnap: signals.bootsnap,
    assetPipelines: signals.assetPipelines,
    activeStorage: signals.activeStorage,
    ...(tokens.length === 0 ? {} : { npmTokenFiles: tokens }),
  };
}
