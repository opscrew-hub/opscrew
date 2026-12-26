/**
 * Feature 083's PHP runtimes in design (T8309): which runtime serves a PHP app and its tuning
 * (`app.build.php*`), from `opscrew design --set build.<field>=<value>`, then
 * `opscrew/declared.yaml`, then `opscrew/plan.yaml` (the user's edits of it); the builder they need
 * (the Dockerfile OpsCrew writes for every runtime but standard FrankenPHP, which Railpack builds);
 * the refusals design makes before it writes anything (a runtime the app's framework can't use, an
 * extension OpsCrew has no pin for, Symfony's Tailwind binaries on Alpine); the settings left out
 * for the user's own Dockerfile, with the plan diff; and the proposals, each with the plan diff
 * its `--set` would make. Detection never switches a runtime by itself: a plan without
 * `phpRuntime` stays as Railpack builds it.
 */
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { listText, OpsCrewError } from "@opscrew/core";
import type { PhpNeeds, PhpRuntimeSignals } from "@opscrew/detect";
import {
  PECL_EXTENSIONS,
  PHP_SIZER_FALLBACK,
  type PhpMinor,
  phpExtensionProblem,
  phpSizing,
  phpSwooleRecreateWarning,
  phpWordPressImage,
  splitDatabase,
  thirdPartyEdgeId,
} from "@opscrew/iac-templates";
import {
  type AppBuild,
  AppBuildSchema,
  type DeployPlan,
  ENABLED_PHP_RUNTIMES,
  type ImageBuilder,
  PHP_BUILD_FIELD_KINDS,
  PHP_RUNTIME_MATRIX,
  type PhpBuildField,
  type PhpFramework,
  type PhpRuntime,
  type ProjectFacts,
  phpBuildIssues,
} from "@opscrew/plan-schema";
import { sharedDesired } from "../provision/shared-cloudflare";

/** The PHP fields of `app.build` ({@link PHP_BUILD_FIELD_KINDS}), any of them set. */
export type PhpSettings = Partial<Pick<AppBuild, PhpBuildField>>;

/** Every PHP field, in {@link PHP_BUILD_FIELD_KINDS}'s order. */
const PHP_FIELDS = Object.keys(PHP_BUILD_FIELD_KINDS) as PhpBuildField[];

/** The PHP fields `build` sets. */
export function phpSettingsOf(build: Partial<Record<PhpBuildField, unknown>> | undefined) {
  const settings: Record<string, unknown> = {};
  for (const field of PHP_FIELDS) {
    if (build?.[field] !== undefined) settings[field] = build[field];
  }
  return settings as PhpSettings;
}

/** The `app.build` fields `opscrew design --set build.<field>=<value>` takes. */
export const PHP_SET_FIELDS = [
  "phpRuntime",
  "phpSwooleExtension",
  "phpWorkers",
  "phpTaskWorkers",
  "phpMaxRequests",
  "phpMemoryLimitMb",
  "phpRequestTimeoutSeconds",
] as const satisfies readonly PhpBuildField[];

const SET_FIELDS: ReadonlySet<string> = new Set(PHP_SET_FIELDS);

/** {@link phpSetFlags}'s result. */
export interface PhpSetFlags {
  /** The PHP settings the `build.*` flags give, checked against the plan's schema. */
  settings: PhpSettings;
  /** The other flags, as they were, for a managed cloud's own `--set`. */
  rest: string[];
}

/**
 * Splits `opscrew design --set` flags into the PHP settings of `build.<field>=<value>` flags
 * ({@link PHP_SET_FIELDS}; a value of digits is a number) and the rest. A later flag for the same
 * field wins.
 * @throws OpsCrewError `INVALID_INPUT` for a `build.*` flag that names another field, has no value,
 * or gives a value the plan's schema refuses.
 */
export function phpSetFlags(flags: readonly string[] | undefined): PhpSetFlags {
  const settings: Record<string, unknown> = {};
  const rest: string[] = [];
  const takes = listText(PHP_SET_FIELDS.map((field) => `build.${field}`));
  for (const flag of flags ?? []) {
    if (!flag.startsWith("build.")) {
      rest.push(flag);
      continue;
    }
    const at = flag.indexOf("=");
    const field = flag.slice("build.".length, at < 0 ? undefined : at);
    const raw = at < 0 ? "" : flag.slice(at + 1).trim();
    if (!SET_FIELDS.has(field)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `--set ${flag} names no build setting opscrew design takes.`,
        {
          hint: `Use ${takes}, as --set build.<setting>=<value>; set the app's other build settings in opscrew/declared.yaml (app.build).`,
        },
      );
    }
    if (raw === "") {
      throw new OpsCrewError("INVALID_INPUT", `--set build.${field} has no value.`, {
        hint: `Give it one, as --set build.${field}=<value>.`,
      });
    }
    const value = /^\d+$/.test(raw) ? Number(raw) : raw;
    const parsed = AppBuildSchema.shape[field as PhpBuildField].safeParse(value);
    if (!parsed.success) {
      const why = `takes ${SET_VALUES[field as (typeof PHP_SET_FIELDS)[number]]}`;
      throw new OpsCrewError("INVALID_INPUT", `--set ${flag}: build.${field} ${why}.`, {
        hint: `Change the value of --set build.${field}, then run opscrew design again.`,
      });
    }
    settings[field] = parsed.data;
  }
  return { settings: settings as PhpSettings, rest };
}

/** The app's PHP framework as the runtimes know it: Laravel, Symfony, WordPress, else `php`. */
export function phpFrameworkOf(facts: Pick<ProjectFacts, "frameworks">): PhpFramework {
  for (const name of ["laravel", "symfony", "wordpress"] as const) {
    if (facts.frameworks.some((f) => f.name === name)) return name;
  }
  return "php";
}

const FRAMEWORK_TITLES: Readonly<Record<PhpFramework, string>> = {
  laravel: "a Laravel app",
  symfony: "a Symfony app",
  wordpress: "a WordPress site",
  php: "a plain PHP app",
};

const RUNTIME_TITLES: Readonly<Record<PhpRuntime, string>> = {
  frankenphp: "FrankenPHP",
  "frankenphp-octane": "Laravel Octane on FrankenPHP",
  "php-fpm": "PHP-FPM behind nginx",
  swoole: "Laravel Octane on Swoole",
  roadrunner: "RoadRunner",
};

/** Where the PHP settings come from, first wins: `--set`, `opscrew/declared.yaml`, `opscrew/plan.yaml`. */
interface Source {
  settings: PhpSettings;
  /** `field` as the user set it there, in a sentence. */
  where: (field: PhpBuildField) => string;
}

/** What {@link designPhpBuild} reads. */
export interface PhpBuildInput {
  facts: ProjectFacts;
  signals: PhpRuntimeSignals;
  /** The extensions the app's Composer packages require in production. */
  needs: Pick<PhpNeeds, "extensions">;
  /** The builder `chooseBuilder` chose, and whether the user chose it. */
  builder: ImageBuilder;
  chosen: "auto" | "user";
  /** The plan being replaced's build: its PHP fields are the user's edits of plan.yaml. */
  recorded?: AppBuild;
  /** The PHP fields `opscrew/declared.yaml` sets, and its path. */
  declared?: { settings: PhpSettings; file: string };
  /** The PHP fields of `opscrew design --set build.*`. */
  set?: PhpSettings;
  /** `opscrew design` with the app's flag, for the proposals' commands. */
  command: string;
}

/** {@link designPhpBuild}'s result. */
export interface PhpBuildDesign {
  builder: ImageBuilder;
  /** Why, when the PHP runtime chose the builder. */
  reason?: string;
  /** The PHP fields of the plan's `app.build`. */
  settings: PhpSettings;
  /** Plain lines for design's output: what changed, what was left out, and the proposals. */
  lines: string[];
  warnings: string[];
}

const PLAN_FILE = "opscrew/plan.yaml";

/** `"a"` or `"a" or "b"`. */
const either = (values: readonly string[]) =>
  values.length <= 1
    ? `"${values[0] ?? ""}"`
    : `${values
        .slice(0, -1)
        .map((v) => `"${v}"`)
        .join(", ")} or "${values[values.length - 1]}"`;

/** A value in a plan diff line. */
const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

type NumberSetField = Exclude<(typeof PHP_SET_FIELDS)[number], "phpRuntime" | "phpSwooleExtension">;

/** A whole-number field's bounds in the plan's schema, in a sentence. */
const range = (field: NumberSetField) => {
  const number = AppBuildSchema.shape[field].unwrap();
  return `a whole number from ${number.minValue} to ${number.maxValue}`;
};

/** What each `--set build.*` field takes, in a sentence, from the plan's schema. */
const SET_VALUES: Readonly<Record<(typeof PHP_SET_FIELDS)[number], string>> = {
  phpRuntime: either(ENABLED_PHP_RUNTIMES),
  phpSwooleExtension: either(AppBuildSchema.shape.phpSwooleExtension.unwrap().options),
  phpWorkers: range("phpWorkers"),
  phpTaskWorkers: range("phpTaskWorkers"),
  phpMaxRequests: range("phpMaxRequests"),
  phpMemoryLimitMb: range("phpMemoryLimitMb"),
  phpRequestTimeoutSeconds: range("phpRequestTimeoutSeconds"),
};

/**
 * The PHP runtime of a PHP app's build ({@link PhpBuildDesign}): its settings, the builder they
 * need, the plan diff of what changed and what was left out, and the proposals detection gives.
 * Pure but for nothing: it reads no file.
 * @throws OpsCrewError `INVALID_INPUT` (nothing written) for a runtime the app's framework can't
 * use (plain PHP on RoadRunner without its `.rr.yaml`), `phpSymfonyBuildWarmup` outside Symfony or
 * `phpConfigCache` outside Laravel, settings only OpsCrew's Dockerfile applies with standard
 * FrankenPHP or another builder the user chose, OpsCrew's Dockerfile chosen without a runtime, no
 * PHP minor OpsCrew pins, an extension OpsCrew can't build for it, and for Symfony on PHP-FPM
 * (Alpine) a Tailwind binary that needs glibc.
 */
export function designPhpBuild(input: PhpBuildInput): PhpBuildDesign {
  const { facts, signals } = input;
  const framework = phpFrameworkOf(facts);
  const sources: Source[] = [
    ...(input.set === undefined
      ? []
      : [{ settings: input.set, where: (f: PhpBuildField) => `--set build.${f}` }]),
    ...(input.declared === undefined
      ? []
      : [
          {
            settings: input.declared.settings,
            where: (f: PhpBuildField) => `app.build.${f} in ${input.declared?.file}`,
          },
        ]),
    {
      settings: phpSettingsOf(input.recorded),
      where: (f: PhpBuildField) => `app.build.${f} in ${PLAN_FILE}`,
    },
  ];
  const sourceOf = (field: PhpBuildField) => sources.find((s) => s.settings[field] !== undefined);
  const where = (field: PhpBuildField) => sourceOf(field)?.where(field) ?? `app.build.${field}`;
  /**
   * True when only plan.yaml gives `field`: an earlier design wrote it (`phpVersion`) or the user
   * kept it there, and it goes with the runtime that needed it, shown in the plan diff.
   */
  const planOnly = (field: PhpBuildField) => sourceOf(field) === sources[sources.length - 1];
  const settings: PhpSettings = {};
  for (const field of PHP_FIELDS) {
    const value = sources.find((s) => s.settings[field] !== undefined)?.settings[field];
    if (value !== undefined) Object.assign(settings, { [field]: value });
  }
  const lines: string[] = [];
  const warnings: string[] = [];
  const runtime = settings.phpRuntime;
  const refuse = (message: string, hint: string): never => {
    throw new OpsCrewError("INVALID_INPUT", message, { hint });
  };

  if (runtime !== undefined) requireFramework(runtime, framework, signals, where);
  if (settings.phpSymfonyBuildWarmup !== undefined && framework !== "symfony") {
    refuse(
      `${where("phpSymfonyBuildWarmup")} is only for a Symfony app, and this is ${FRAMEWORK_TITLES[framework]}.`,
      "Remove it, then run opscrew design again.",
    );
  }
  if (settings.phpConfigCache !== undefined && framework !== "laravel") {
    refuse(
      `${where("phpConfigCache")} is only for a Laravel app, and this is ${FRAMEWORK_TITLES[framework]}.`,
      "Remove it, then run opscrew design again.",
    );
  }

  const sized = runtime !== undefined && runtime !== "frankenphp";
  let tuning = PHP_FIELDS.filter((f) => f !== "phpRuntime" && settings[f] !== undefined);
  /** Leaves `fields` out of the plan; the plan diff shows those plan.yaml had. */
  const drop = (fields: readonly PhpBuildField[]) => {
    for (const f of fields) delete settings[f];
    tuning = tuning.filter((f) => !fields.includes(f));
  };
  let builder = input.builder;
  let reason: string | undefined;
  if (builder === "own-dockerfile") {
    // Constitution I: OpsCrew never rewrites the user's Dockerfile, so what only its own
    // Dockerfile or entrypoint applies is left out of the plan, with the diff; those the user
    // gave now are listed with where.
    const stripped = tuning.filter((f) => PHP_BUILD_FIELD_KINDS[f] !== "runtime");
    const given = stripped.filter((f) => !planOnly(f));
    if (given.length > 0) {
      lines.push(
        `Your own Dockerfile builds the image, and OpsCrew never rewrites it or its entrypoint, so these settings are left out of ${PLAN_FILE}; make the change in your Dockerfile instead:`,
        ...given.map((f) => `  - app.build.${f}: ${shown(settings[f])} (${where(f)})`),
      );
    }
    drop(stripped);
  } else {
    // Standard FrankenPHP (Railpack): what plan.yaml kept for another runtime goes with it.
    if (!sized) drop(tuning.filter(planOnly));
    if (sized || tuning.length > 0) {
      if (!sized) {
        const names = listText(tuning.map(where));
        refuse(
          `${names} ${tuning.length === 1 ? "is" : "are"} only for a PHP runtime OpsCrew writes the Dockerfile for, and this app's runtime is standard FrankenPHP (${runtime === undefined ? "app.build.phpRuntime left out" : where("phpRuntime")}), which Railpack builds.`,
          `Choose one, such as \`${input.command} --set build.phpRuntime=${proposedRuntime(framework, signals)}\`, or remove ${tuning.length === 1 ? "it" : "them"}.`,
        );
      }
      if (input.chosen === "user" && builder !== "generated-dockerfile") {
        refuse(
          `You chose builder ${builder} (app.build.builder), but phpRuntime "${runtime}" (${where("phpRuntime")}) runs only in the Dockerfile OpsCrew writes for it.`,
          `Set app.build.builder to generated-dockerfile, or remove phpRuntime, then run opscrew design again.`,
        );
      }
      builder = "generated-dockerfile";
      // What plan.yaml kept that this runtime can't have, as the plan's own rule says (Swoole's
      // extension and task workers after a move to another runtime), goes with the old runtime.
      const refused = phpBuildIssues({ ...settings, builder }, runtime).map(({ path }) => path);
      drop(refused.filter(planOnly));
      reason = `phpRuntime "${runtime}" (${where("phpRuntime")}) runs in the Dockerfile OpsCrew writes for it: ${RUNTIME_TITLES[runtime as PhpRuntime]}, as a non-root user.`;
    } else if (builder === "generated-dockerfile") {
      refuse(
        `OpsCrew's Dockerfile for a PHP app serves one of its PHP runtimes, and app.build.phpRuntime ${runtime === undefined ? "is left out" : `(${where("phpRuntime")}) is standard FrankenPHP, which Railpack builds`}.`,
        `Set ${runtime === undefined ? "one" : "another"}, such as \`${input.command} --set build.phpRuntime=${proposedRuntime(framework, signals)}\`, or set app.build.builder to railpack.`,
      );
    }
  }

  if (builder === "generated-dockerfile") {
    const minor = phpMinorOf(settings, signals, where, warnings);
    settings.phpVersion = minor;
    if (runtime === "swoole" && settings.phpSwooleExtension === undefined) {
      const only = requiredSwooleExtension(signals);
      if (only !== undefined) settings.phpSwooleExtension = only;
    }
    requireExtensions(minor, runtime as PhpRuntime, settings, input.needs, framework);
    if (runtime === "php-fpm" && framework === "symfony") requireAlpineTailwind(signals);
  }

  if (input.recorded !== undefined) lines.push(...changeLines(input.recorded, settings, builder));
  const extension = settings.phpSwooleExtension ?? "swoole";
  if (
    runtime === "swoole" &&
    builder === "generated-dockerfile" &&
    (input.recorded?.phpRuntime !== "swoole" ||
      (input.recorded.phpSwooleExtension ?? "swoole") !== extension)
  ) {
    const note = swooleVersionNote(extension, input.needs);
    if (note !== undefined) lines.push(note);
  }
  if (runtime === undefined && builder !== "own-dockerfile") {
    lines.push(...proposals(framework, signals, input));
  }
  return { builder, ...(reason === undefined ? {} : { reason }), settings, lines, warnings };
}

/** The runtime each of Laravel Octane's servers is, and the server's name in a sentence. */
const OCTANE_RUNTIMES = {
  frankenphp: { runtime: "frankenphp-octane", title: "FrankenPHP" },
  swoole: { runtime: "swoole", title: "Swoole" },
  roadrunner: { runtime: "roadrunner", title: "RoadRunner" },
} as const satisfies Record<string, { runtime: PhpRuntime; title: string }>;

/**
 * The runtime design proposes for `framework` on OpsCrew's Dockerfile: for Laravel the server its
 * Octane already uses, else Octane on FrankenPHP.
 */
function proposedRuntime(framework: PhpFramework, signals: PhpRuntimeSignals): PhpRuntime {
  if (framework !== "laravel") return "php-fpm";
  const server = signals.octane?.server;
  return server === undefined ? "frankenphp-octane" : OCTANE_RUNTIMES[server].runtime;
}

/**
 * The line that names the Swoole release OpsCrew's image installs, for an app whose Composer
 * packages require it: Composer refuses to install them on a release their constraint leaves out.
 * Undefined for an app that requires neither extension.
 */
function swooleVersionNote(
  extension: "openswoole" | "swoole",
  needs: Pick<PhpNeeds, "extensions">,
): string | undefined {
  if (!needs.extensions.includes(extension)) return undefined;
  const title = extension === "openswoole" ? "OpenSwoole" : "Swoole";
  return `OpsCrew installs ${title} ${PECL_EXTENSIONS[extension].version}: the version the app's Composer packages ask for (ext-${extension}) must allow it, or the image's build fails.`;
}

/** The one Swoole extension the app's Composer packages require; undefined for none or both. */
function requiredSwooleExtension(signals: PhpRuntimeSignals) {
  const [only, ...more] = signals.swooleExtensions;
  return more.length === 0 ? only : undefined;
}

/** Refuses `runtime` for a framework its {@link PHP_RUNTIME_MATRIX} row leaves out. */
function requireFramework(
  runtime: PhpRuntime,
  framework: PhpFramework,
  signals: PhpRuntimeSignals,
  where: (field: PhpBuildField) => string,
): void {
  const frameworks: readonly PhpFramework[] = PHP_RUNTIME_MATRIX[runtime].frameworks;
  if (!frameworks.includes(framework)) {
    const fits = ENABLED_PHP_RUNTIMES.filter((r) =>
      (PHP_RUNTIME_MATRIX[r].frameworks as readonly PhpFramework[]).includes(framework),
    );
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${where("phpRuntime")} is "${runtime}", which serves only ${listText(frameworks.map((f) => FRAMEWORK_TITLES[f]))}, and this is ${FRAMEWORK_TITLES[framework]}.`,
      { hint: `Set it to ${either(fits)}, or remove it, then run opscrew design again.` },
    );
  }
  if (runtime === "roadrunner" && framework === "php" && signals.roadrunner.config === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${where("phpRuntime")} is "roadrunner", which serves a plain PHP app only with the app's own .rr.yaml, and OpsCrew found none.`,
      { hint: "Commit the app's .rr.yaml, or choose another phpRuntime." },
    );
  }
}

/**
 * The PHP minor of OpsCrew's Dockerfile: the one the user set, else detection's from the app's
 * composer files among those OpsCrew pins. Warns when the user's differs from what the app's
 * composer.lock or composer.json asks for.
 */
function phpMinorOf(
  settings: PhpSettings,
  signals: PhpRuntimeSignals,
  where: (field: PhpBuildField) => string,
  warnings: string[],
): PhpMinor {
  const detected = signals.phpVersion;
  if (settings.phpVersion !== undefined) {
    if (
      "minor" in detected &&
      detected.from !== "latest" &&
      detected.minor !== settings.phpVersion
    ) {
      warnings.push(
        `${where("phpVersion")} is PHP ${settings.phpVersion}, and the app's composer files ask for PHP ${detected.minor}: Composer refuses packages locked for another PHP. Set it to ${detected.minor}, or update composer.lock for ${settings.phpVersion}.`,
      );
    }
    return settings.phpVersion;
  }
  if ("refused" in detected) {
    throw new OpsCrewError("INVALID_INPUT", detected.refused, {
      hint: "Then run opscrew design again.",
    });
  }
  return detected.minor as PhpMinor;
}

/** The PECL extensions OpsCrew hasn't pinned yet that apps ask for most (T8303a's review). */
const NOT_PINNED_YET: ReadonlySet<string> = new Set(["grpc", "pcov", "xdebug", "yaml"]);

/** Composer's names that `install-php-extensions` knows by another (builder.ts has the same). */
const INSTALLER_NAMES: Readonly<Record<string, string>> = { "zend-opcache": "opcache" };

/**
 * Refuses, with how to go on, the app's extensions OpsCrew can't build into PHP `minor`'s image
 * (`phpExtensionProblem`), the Swoole runtime's own extension when its pin leaves `minor` out, and
 * there an app that requires the other Swoole extension, or both.
 */
function requireExtensions(
  minor: PhpMinor,
  runtime: PhpRuntime,
  settings: PhpSettings,
  needs: Pick<PhpNeeds, "extensions">,
  framework: PhpFramework,
): void {
  const problems: string[] = [];
  const names = [
    ...new Set(
      needs.extensions
        .map((name) => INSTALLER_NAMES[name] ?? name)
        // The Swoole runtime's image builds its own extension, with its curl hooks.
        .filter((name) => !(runtime === "swoole" && (name === "swoole" || name === "openswoole"))),
    ),
  ].sort();
  for (const name of names) {
    const problem = phpExtensionProblem(minor, name);
    if (problem === undefined) continue;
    problems.push(
      NOT_PINNED_YET.has(name)
        ? `The PHP extension "${name}" (composer.json's ext-${name}) isn't pinned in OpsCrew yet, so OpsCrew's Dockerfile can't build it.`
        : problem,
    );
  }
  if (runtime === "swoole") {
    const extension = settings.phpSwooleExtension ?? "swoole";
    const other = extension === "swoole" ? "openswoole" : "swoole";
    if (needs.extensions.includes(other)) {
      problems.push(
        needs.extensions.includes(extension)
          ? "The app requires both ext-swoole and ext-openswoole, which can't be loaded together: remove one of them from composer.json."
          : `The app requires the PHP extension ${other} (composer.json's ext-${other}), and app.build.phpSwooleExtension is "${extension}": the two can't be loaded together. Set app.build.phpSwooleExtension to "${other}", or remove ext-${other} from composer.json.`,
      );
    }
    const php: readonly string[] = PECL_EXTENSIONS[extension].php;
    if (!php.includes(minor)) {
      problems.push(
        `OpsCrew has no verified pin of ${extension === "openswoole" ? "OpenSwoole" : "Swoole"} for PHP ${minor} (only ${php.join(", ")}): set app.build.phpVersion to one of those${extension === "openswoole" ? `, or set app.build.phpSwooleExtension to "swoole"${needs.extensions.includes(extension) ? " and remove ext-openswoole from composer.json" : ""}` : ""}.`,
      );
    }
  }
  if (problems.length === 0) return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew can't build the image ${FRAMEWORK_TITLES[framework].replace(/^an? /, "the ")} needs on PHP ${minor}:\n${problems.map((p) => `- ${p}`).join("\n")}`,
    {
      hint: "To ask for an extension, open an issue on OpsCrew's issue tracker naming it and the PHP version; meanwhile, build the image with your own Dockerfile (app.build.builder own-dockerfile), or remove the extension from composer.json.",
    },
  );
}

/**
 * Refuses Symfony's Tailwind bundle on PHP-FPM's Alpine image when it would run a glibc-only
 * binary: Tailwind below v4 without its own binary (SymfonyCasts' bundle downloads v3's, glibc
 * only), or the app's own binary, which `tailwind:build` runs before the npm install.
 */
function requireAlpineTailwind(signals: PhpRuntimeSignals): void {
  const tailwind = signals.assetMapper?.tailwind;
  if (tailwind === undefined) return;
  if (tailwind.binary) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "config/packages/symfonycasts_tailwind.yaml sets binary, the app's own Tailwind executable, which the PHP-FPM image (Alpine, musl) can't run: the build runs tailwind:build before it installs npm packages.",
      {
        hint: "Drop binary and set binary_version to a v4 release, or build with your own Dockerfile (app.build.builder own-dockerfile).",
      },
    );
  }
  if (tailwind.major !== undefined && tailwind.major < 4) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `config/packages/symfonycasts_tailwind.yaml asks for Tailwind ${tailwind.major}, whose binary SymfonyCasts' bundle downloads for glibc only, and the PHP-FPM image is Alpine (musl).`,
      {
        hint: "Set binary_version to a v4 release, or build with your own Dockerfile on a glibc image (app.build.builder own-dockerfile).",
      },
    );
  }
}

/** The plan diff of the PHP build between the plan being replaced and this one. */
function changeLines(recorded: AppBuild, settings: PhpSettings, builder: ImageBuilder): string[] {
  const diff: string[] = [];
  if (recorded.builder !== builder)
    diff.push(`  app.build.builder: ${recorded.builder} → ${builder}`);
  for (const field of PHP_FIELDS) {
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
  return diff.length === 0 ? [] : [`The PHP build changes in ${PLAN_FILE}:`, ...diff];
}

/**
 * Detection's proposals for an app whose build sets no PHP runtime, each with the command that
 * applies it and the plan diff it would make: for a Laravel app that uses Octane, the server it
 * uses (with the Swoole extension it requires); PHP-FPM for WordPress and Symfony, whose settings
 * OpsCrew's image reads from the environment.
 */
function proposals(
  framework: PhpFramework,
  signals: PhpRuntimeSignals,
  input: PhpBuildInput,
): string[] {
  const server = signals.octane?.server;
  let runtime: PhpRuntime | undefined;
  let why: string | undefined;
  if (framework === "laravel" && server !== undefined) {
    runtime = OCTANE_RUNTIMES[server].runtime;
    why = `The app uses Laravel Octane with ${OCTANE_RUNTIMES[server].title}${signals.octane?.config === undefined ? "" : ` (${signals.octane.config})`}: OpsCrew can serve it with Octane's workers, which keep the app booted between requests.`;
  } else if (framework === "wordpress") {
    runtime = "php-fpm";
    why =
      "OpsCrew can serve this WordPress site with PHP-FPM behind nginx, in an image that reads its settings, keys and database login from the environment, runs WP-Cron on a schedule and never runs PHP from its uploads.";
  } else if (framework === "symfony") {
    runtime = "php-fpm";
    why =
      "OpsCrew can serve this Symfony app with PHP-FPM behind nginx, in an image that compiles its settings for production (.env.local.php) and warms its cache before it starts.";
  }
  if (runtime === undefined || why === undefined) return [];
  // What the --set would refuse is no proposal: no PHP minor OpsCrew pins, an extension it can't
  // build, Symfony's Tailwind binary on PHP-FPM's Alpine image.
  if (!("minor" in signals.phpVersion)) return [];
  const minor = signals.phpVersion.minor as PhpMinor;
  const extension = runtime === "swoole" ? requiredSwooleExtension(signals) : undefined;
  const swoole: PhpSettings = extension === undefined ? {} : { phpSwooleExtension: extension };
  try {
    requireExtensions(minor, runtime, swoole, input.needs, framework);
    if (runtime === "php-fpm" && framework === "symfony") requireAlpineTailwind(signals);
  } catch (error) {
    if (error instanceof OpsCrewError) return [];
    throw error;
  }
  const note = extension === undefined ? undefined : swooleVersionNote(extension, input.needs);
  const cron =
    framework === "wordpress" && runtime === "php-fpm"
      ? wordpressCronJob(
          { builder: "generated-dockerfile", php: { phpRuntime: runtime } },
          input.facts,
          signals,
        )
      : undefined;
  // OpsCrew's PHP-FPM image sets WP_SITEURL from WP_HOME (plan.ts drops it).
  const siteUrl =
    framework === "wordpress" && input.facts.envVars.some((v) => v.name === "WP_SITEURL");
  return [
    `${why} To do so, run \`${input.command} --set build.phpRuntime=${runtime}\`; ${PLAN_FILE} would change:`,
    ...(input.builder === "generated-dockerfile"
      ? []
      : [`  app.build.builder: ${input.builder} → generated-dockerfile`]),
    `  + app.build.phpRuntime: ${runtime}`,
    `  + app.build.phpVersion: ${minor}`,
    ...(extension === undefined ? [] : [`  + app.build.phpSwooleExtension: ${extension}`]),
    ...(siteUrl ? ["  - app.env: WP_SITEURL (the image sets it from WP_HOME)"] : []),
    ...(cron === undefined
      ? []
      : [`  + processes.cron: ${cron.name} (${cron.schedule}: ${cron.command})`]),
    ...(note === undefined ? [] : [note]),
  ];
}

/** The texts of the app's files {@link phpPlanNotes} reads. */
export interface PhpSiteTexts {
  /** The app's `config/octane.php`. */
  octaneConfig?: string;
  /**
   * The WordPress settings that would read `DISABLE_WP_CRON`: the site's own `wp-config.php`,
   * Bedrock's `config/application.php`.
   */
  wordpressConfig?: { path: string; text: string };
}

/**
 * The line that keeps WP-Cron off page loads in a WordPress site's settings, where OpsCrew's
 * wp-cron job runs it: it reads `DISABLE_WP_CRON`, which the PHP-FPM image sets for every layout,
 * so the site runs WP-Cron on page loads again on an image that doesn't (Railpack's).
 */
export const WP_CRON_LINE = "define('DISABLE_WP_CRON', getenv('DISABLE_WP_CRON') === 'true');";

/** Reads the files {@link phpPlanNotes} checks, those the app has. */
export async function readPhpSiteTexts(
  root: string,
  signals: PhpRuntimeSignals,
): Promise<PhpSiteTexts> {
  const read = (path: string) => readFile(join(root, path), "utf8").catch(() => undefined);
  const texts: PhpSiteTexts = {};
  if (signals.octane?.config !== undefined) {
    const text = await read(signals.octane.config);
    if (text !== undefined) texts.octaneConfig = text;
  }
  const site = signals.wordpress;
  if (site?.wpConfig !== undefined) {
    // Bedrock's web/wp-config.php only loads config/application.php, beside web/.
    const path =
      site.layout === "bedrock"
        ? posix.join(posix.dirname(posix.dirname(site.wpConfig)), "config/application.php")
        : site.wpConfig;
    const text = await read(path);
    if (text !== undefined) texts.wordpressConfig = { path, text };
  }
  return texts;
}

/** True when a WordPress settings file reads `DISABLE_WP_CRON` from the environment, or sets it true. */
export function readsWpCron(text: string): boolean {
  return READS_WP_CRON.test(text);
}

/** A WordPress setting that reads `DISABLE_WP_CRON` from the environment, or sets it true. */
const READS_WP_CRON =
  /(?:getenv|env|Env::get)\s*\(\s*['"]DISABLE_WP_CRON['"]|\$_(?:ENV|SERVER)\s*\[\s*['"]DISABLE_WP_CRON['"]|define\s*\(\s*['"]DISABLE_WP_CRON['"]\s*,\s*true\b/;

/** Octane's published `config/octane.php` since v2.18.0 reads its state file's path. */
const OCTANE_STATE_FILE = /['"]state_file['"]\s*=>/;

/**
 * Design's notes on a PHP app's plan: the workers' worst case against the container's memory with
 * the figures, Swoole's wait on a recreate deploy, Octane's state file for Swoole, and WP-Cron on
 * page loads for a WordPress site whose own settings don't read `DISABLE_WP_CRON`.
 */
export function phpPlanNotes(
  plan: DeployPlan,
  facts: Pick<ProjectFacts, "frameworks">,
  texts: PhpSiteTexts,
): { lines: string[]; warnings: string[] } {
  const build = plan.app.build;
  const runtime = build?.phpRuntime;
  const lines: string[] = [];
  const warnings: string[] = [];
  if (
    build?.builder !== "generated-dockerfile" ||
    runtime === undefined ||
    runtime === "frankenphp"
  ) {
    return { lines, warnings };
  }
  const framework = phpFrameworkOf(facts);
  const memoryMb = plan.app.memoryMb;
  const sizing = phpSizing(runtime, build, { cpus: PHP_SIZER_FALLBACK.cpus, memoryMb });
  if (sizing.warning !== undefined) {
    const tasks = build.phpTaskWorkers ?? 0;
    const worst = (sizing.workers + tasks) * sizing.memoryLimitMb;
    const sized =
      build.phpWorkers === undefined
        ? `sized when the container starts from its CPUs (${PHP_SIZER_FALLBACK.cpus} when it has no CPU limit) and its ${memoryMb} MiB`
        : "app.build.phpWorkers";
    lines.push(
      `A note on PHP's memory: ${sizing.workers} PHP workers (${sized})${tasks > 0 ? ` and ${tasks} task workers` : ""} with memory_limit ${sizing.memoryLimitMb}M could use up to ${worst} MiB if every one reached its limit at once, more than the ${memoryMb} MiB the container has. Requests rarely come near memory_limit, so this is common and usually fine. If the app runs out of memory, lower the workers (--set build.phpWorkers=<n>) or memory_limit (--set build.phpMemoryLimitMb=<MB>), or give the app more memory (app.memoryMb in ${PLAN_FILE}).`,
    );
  }
  const swoole = phpSwooleRecreateWarning(plan);
  if (swoole !== undefined) warnings.push(swoole);
  if (
    runtime === "swoole" &&
    framework === "laravel" &&
    texts.octaneConfig !== undefined &&
    !OCTANE_STATE_FILE.test(texts.octaneConfig)
  ) {
    warnings.push(
      "The app's config/octane.php was published before Octane v2.18.0 and has no state_file, so OpsCrew's image doesn't start: it keeps Octane's state file in /tmp. `opscrew adapt` proposes the line to add ('state_file' => env('OCTANE_STATE_FILE', storage_path('logs/octane-server-state.json'))); add it, or publish the file again with php artisan vendor:publish --tag=octane-config --force.",
    );
  }
  const config = texts.wordpressConfig;
  if (
    runtime === "php-fpm" &&
    framework === "wordpress" &&
    config !== undefined &&
    !readsWpCron(config.text)
  ) {
    warnings.push(
      `The site's ${config.path} doesn't read DISABLE_WP_CRON from the environment, so WP-Cron also runs on page loads, besides the wp-cron job OpsCrew schedules every 5 minutes (WordPress's lock keeps the two from overlapping). To run it on the schedule only, add ${WP_CRON_LINE} to ${config.path}; \`opscrew adapt\` proposes it.`,
    );
  }
  return { lines, warnings };
}

/**
 * True when one of OpsCrew's probe rules is in front of the plan's app: Cloudflare's shared rule
 * lists its hostnames ({@link sharedDesired}: not on the user's Portainer unless the app is served
 * through its tunnel) and Cloudflare serves them (proxied, or through a tunnel; DNS-only records
 * send requests straight to the server, past the rule), or Bunny.net, Gcore or Fastly proxies it
 * (`dns.proxied`; an edge that only holds the DNS has no rule). False with
 * `security.wafCustomRules` off, and without a domain.
 */
export function behindProbeRule(plan: DeployPlan): boolean {
  const domain = plan.dns.domain;
  if (domain === undefined || !plan.security.wafCustomRules) return false;
  if (thirdPartyEdgeId(plan) !== undefined && plan.dns.proxied) return true;
  if (plan.dns.provider !== "cloudflare") return false;
  const { target } = plan;
  const tunnel =
    (target.provider === "own" && target.access === "tunnel") ||
    (target.provider === "portainer" && target.web?.mode === "tunnel");
  if (!((plan.dns.proxied && plan.dns.edge === undefined) || tunnel)) return false;
  const { hostnames } = sharedDesired(plan, domain);
  return (["opscrew-block-probes", "opscrew-block-probes-root"] as const).some(
    (ref) => (hostnames[ref] ?? []).length > 0,
  );
}

/**
 * Design's note for a WordPress site behind an edge's probe rule (T8313): the paths the rule still
 * blocks, and the two it leaves open there, which it blocks for every other app. `/xmlrpc.php` is
 * among the blocked ones, with the setting that opens it, unless the plan has it
 * (`xmlrpc`, `security.wordpressXmlrpc`, T8315). Undefined for any other app, and without the rule
 * in front of it (`behindProbeRule` false).
 */
export function wordpressProbeNote(
  facts: Pick<ProjectFacts, "frameworks">,
  behindProbeRule: boolean,
  xmlrpc = false,
): string | undefined {
  if (!behindProbeRule || !facts.frameworks.some((f) => f.name === "wordpress")) return undefined;
  return xmlrpc
    ? `The edge in front of this WordPress site blocks probes for /.env, /.git and /phpmyadmin, and leaves /wp-admin and /wp-login.php open so you can sign in, and /xmlrpc.php for Jetpack and the WordPress mobile apps (security.wordpressXmlrpc in ${PLAN_FILE}).`
    : `The edge in front of this WordPress site blocks probes for /.env, /.git, /xmlrpc.php and /phpmyadmin, and leaves /wp-admin and /wp-login.php open so you can sign in. Jetpack and the WordPress mobile apps call /xmlrpc.php: to open it for them, set security.wordpressXmlrpc: true in ${PLAN_FILE}, then run opscrew provision.`;
}

/**
 * Design's warning for `security.wordpressXmlrpc` on an app that isn't a WordPress site (T8315):
 * only a WordPress site's probe rule has the variant that leaves `/xmlrpc.php` open, so the
 * setting changes nothing there. Undefined for a WordPress site, and without the setting.
 */
export function wordpressXmlrpcIgnored(
  security: Pick<DeployPlan["security"], "wordpressXmlrpc">,
  facts: Pick<ProjectFacts, "frameworks">,
): string | undefined {
  if (security.wordpressXmlrpc !== true) return undefined;
  if (facts.frameworks.some((f) => f.name === "wordpress")) return undefined;
  return `security.wordpressXmlrpc is set in ${PLAN_FILE}, but this app isn't a WordPress site, so it changes nothing: an edge's probe rule in front of it still blocks /xmlrpc.php. Remove the setting.`;
}

type CronJob = DeployPlan["processes"]["cron"][number];

/**
 * WP-Cron's job for a WordPress site served by PHP-FPM, whose image keeps WP-Cron off page loads
 * (`phpWordPressImage`'s job, every 5 minutes); undefined for any other build, or a Composer site
 * whose folders OpsCrew can't serve (its image's render says why).
 */
export function wordpressCronJob(
  build: { builder: ImageBuilder; php?: PhpSettings } | undefined,
  facts: Pick<ProjectFacts, "frameworks">,
  signals: Pick<PhpRuntimeSignals, "wordpress"> | undefined,
): CronJob | undefined {
  const site = signals?.wordpress;
  if (
    site === undefined ||
    build?.builder !== "generated-dockerfile" ||
    build.php?.phpRuntime !== "php-fpm" ||
    phpFrameworkOf(facts) !== "wordpress"
  ) {
    return undefined;
  }
  try {
    return { ...phpWordPressImage(site).cron, enabled: true };
  } catch {
    return undefined;
  }
}

/**
 * Refuses a WordPress site's plan whose SQL database (the one its `DB_*` settings come from) is
 * PostgreSQL: WordPress runs only on MySQL or MariaDB. Analyze plans MySQL for it; this catches
 * facts analyzed before it did.
 * @throws OpsCrewError `INVALID_INPUT` (nothing written).
 */
export function requireWordPressDatabase(
  plan: Pick<DeployPlan, "services">,
  facts: Pick<ProjectFacts, "frameworks">,
): void {
  if (phpFrameworkOf(facts) !== "wordpress") return;
  const database = splitDatabase(plan);
  if (database?.kind !== "postgres") return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `WordPress runs only on MySQL or MariaDB, and the plan's SQL database, the service ${database.name}, is PostgreSQL. Nothing was written.`,
    {
      hint: "Run opscrew analyze again, which plans MySQL for a WordPress site, then opscrew design.",
    },
  );
}
