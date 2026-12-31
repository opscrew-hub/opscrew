import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  isClientExposedEnvName,
  type JsRuntime,
  type ProjectFacts,
  type RubyRuntime,
} from "@opscrew/plan-schema";
import {
  type CompiledRuntimeLanguage,
  type DotnetBuiltApp,
  dotnetDockerfile,
  type GoBuiltApp,
  goDockerfile,
  type JavaBuiltApp,
  javaDockerfile,
  type RustBuiltApp,
  rustDockerfile,
} from "../compiled";
import { type ElixirBuiltApp, elixirDockerfile, elixirReleaseCommand } from "../elixir/dockerfile";
import type { JsBuiltApp } from "../js/app";
import { bunDockerfile } from "../js/bun";
import { denoDockerfile } from "../js/deno";
import { nodeHardening } from "../js/node";
import type { PinArch } from "../pins";
import { type PythonServedApp, pythonRuntimeDockerfile } from "../python/dockerfile";
import { NPM_TOKEN, type RubyBuiltApp, rubyDockerfile } from "../ruby/dockerfile";
import type { RenderedFile } from "../types";
import { planFilePath } from "../workflow/shared";
import { nodeImage, nodeMajor, pythonImage, pythonMinor, type ResolveImageDigest } from "./images";
import {
  appDirectory,
  type DockerStack,
  detectStack,
  djangoDockerfile,
  fastapiDockerfile,
  type KeptFolders,
  nextStandaloneDockerfile,
  nodeServerDockerfile,
  pythonGenericDockerfile,
  staticSpaDockerfile,
} from "./stacks";

export type { ResolveImageDigest } from "./images";
export { type BlankedNpmSettings, blankNpmTokens, takesNpmTokenOut } from "./npm-tokens";
export {
  type DockerStack,
  detectStack,
  type ImageBuild,
  type ImageReleaseCommand,
  imageReleaseCommand,
  isBuildValue,
  releaseCommandInImage,
} from "./stacks";

export interface DockerAssetOptions {
  /** Port the app listens on inside the container (static sites always use 8080). */
  appPort: number;
  /** Health check path, for documentation in the generated files. */
  healthPath: string;
  /**
   * The plan's `app`: `build.runtime.version` picks the runtime version, `releaseCommand` the
   * migration tool a Node.js server image keeps, and a further app's `key` the plan the
   * Dockerfile's notes name, and the variables of `env` marked `buildArg: true` the Node.js images'
   * build reads as the client-exposed ones, and the `NPM_TOKEN` marked `buildSecret: true` a Ruby
   * image's front end or a JavaScript runtime's image installs with. Absent: the version the app declares (else OpsCrew's
   * default), the detected release command, the first app's plan and no marked variable.
   */
  app?: Pick<DeployPlan["app"], "build" | "releaseCommand" | "key"> &
    Partial<Pick<DeployPlan["app"], "env">>;
  /**
   * Finds the digest of a runtime image OpsCrew has no pin for (a declared non-default version).
   * Without it, or when it finds none, that image is pinned by tag only and the Dockerfile says so.
   */
  resolveImageDigest?: ResolveImageDigest;
  /**
   * False when another builder builds the image (Buildpacks, Railpack, the user's own
   * Dockerfile): only `.dockerignore` and `.env.example` are rendered, for any stack. Default true.
   */
  dockerfile?: boolean;
  /**
   * The image's architecture when the plan has an enabled cron job (`supercronicArch(plan)`): the
   * runtime stage then gets the pinned supercronic for it, which the `cron` service runs.
   */
  supercronic?: PinArch;
  /**
   * The SQLite database's folder in the image for an app on SQLite (`sqliteFolder(plan)`): the
   * runtime stage of a server image makes it as the app's user, so the volume on it is theirs.
   */
  sqliteFolder?: string;
  /**
   * The kept folder in the image for an app with one (`filesFolder(plan)`): made as the app's user,
   * as SQLite's folder is.
   */
  filesFolder?: string;
  /**
   * Named persistent volume folders in the image (`storageVolumeFolders(plan)`): made as the app's
   * user so Docker initializes each new volume with that owner.
   */
  volumeFolders?: ReadonlyArray<{ name: string; folder: string }>;
  /**
   * The app a Python runtime's server runs (`app.build.pythonRuntime`, feature 084): detection's
   * entrypoint and, for Django, the folder of `manage.py`. Required when the plan sets one.
   */
  pythonApp?: PythonServedApp;
  /**
   * What detection found in a Ruby app's Gemfile for its runtime's image (`detectRubyRuntime`,
   * feature 085): the framework, Bootsnap, the asset pipelines and Active Storage. Required when
   * the plan sets `app.build.rubyRuntime`.
   */
  rubyApp?: RubyBuiltApp;
  /**
   * What detection found of an app on a JavaScript runtime (`detectJsRuntime`, feature 086): the
   * file Bun or Deno runs, and the files with a registry's token `.dockerignore` keeps out.
   * Required when the plan sets `app.build.jsRuntime` to `bun` or `deno`.
   */
  jsApp?: JsBuiltApp;
  /**
   * The settings files that have a package registry's token written in them, from the repository's
   * root: a Node.js app's image without `app.build.jsRuntime` gets them without the token, and a
   * Python app's `.dockerignore` keeps them out.
   */
  npmTokenFiles?: readonly string[];
  /**
   * What detection found in an Elixir app's `mix.exs` / `mix.lock` (`detectElixirRuntime`,
   * feature 087): OTP app name, Phoenix/LiveView, HTTP adapter (`bandit` vs `plug_cowboy`),
   * Ecto release module, and asset deploy alias. Required when rendering an Elixir Mix Release
   * Dockerfile (matches `pythonApp` / `rubyApp`).
   */
  elixirApp?: ElixirBuiltApp;
  /** What detection found in a Java/Kotlin app (`detectJavaRuntime`, feature 088). */
  javaApp?: JavaBuiltApp;
  /** What detection found in a .NET app (`detectDotnetRuntime`, feature 088). */
  dotnetApp?: DotnetBuiltApp;
  /** What detection found in a Go app (`detectGoRuntime`, feature 088). */
  goApp?: GoBuiltApp;
  /** What detection found in a Rust app (`detectRustRuntime`, feature 088). */
  rustApp?: RustBuiltApp;
  /** Plan memory budget in MiB (used to derive Go's `GOMEMLIMIT`, feature 088). */
  memoryMb?: number;
  /** Graceful drain duration in seconds (`deploy.drainSeconds`, feature 088). */
  drainSeconds?: number;
}

/** Port the container listens on for a stack. */
export function containerPort(stack: DockerStack, appPort: number): number {
  return stack === "static-spa" ? 8080 : appPort;
}

/** Whether the plan marks the npm registry's token as a build secret. */
function mountsNpmToken(options: DockerAssetOptions): boolean {
  return (options.app?.env ?? []).some(
    (variable) => variable.name === NPM_TOKEN && variable.buildSecret === true,
  );
}

/** Refuses a JavaScript runtime for an app its image can't be built for. */
function checkJsRuntime(runtime: JsRuntime, stack: DockerStack | undefined, facts: ProjectFacts) {
  if (stack === "static-spa" || stack?.startsWith("python-")) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `jsRuntime "${runtime}" is only for an app that runs a JavaScript server, and OpsCrew reads this one as ${stack}.`,
      { hint: "Remove jsRuntime from app.build." },
    );
  }
  if (runtime === "node" && facts.packageManager === "bun") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      'jsRuntime "node" installs packages with npm, pnpm or Yarn, and this app uses Bun.',
      { hint: 'Set app.build.jsRuntime to "bun", or remove it.' },
    );
  }
}

/** The Dockerfile of a plan that sets `app.build.jsRuntime` to `bun` or `deno` (feature 086). */
function jsRuntimeImage(
  facts: ProjectFacts,
  jsRuntime: "bun" | "deno",
  options: DockerAssetOptions,
): string {
  const release = options.app ? options.app.releaseCommand : facts.build.releaseCommand;
  const common = {
    app: options.jsApp,
    port: options.appPort,
    planFile: planFilePath({ app: { key: options.app?.key } }, "prod"),
    kept: keptFolders(options),
    npmToken: mountsNpmToken(options),
    buildArgs: markedBuildArgs(options),
    ...(release === undefined ? {} : { releaseCommand: release }),
    ...(options.supercronic === undefined ? {} : { cron: options.supercronic }),
  };
  if (jsRuntime === "bun") return bunDockerfile(facts, common);
  const denoPermissions = options.app?.build?.denoPermissions;
  return denoDockerfile(facts, {
    ...common,
    ...(denoPermissions === undefined ? {} : { denoPermissions }),
  });
}

/** The names of the plan's variables marked `buildArg: true`. */
const markedBuildArgs = (options: DockerAssetOptions): string[] =>
  (options.app?.env ?? []).filter((v) => v.buildArg === true).map((v) => v.name);

/** The Dockerfile of a plan that sets `app.build.rubyRuntime` (feature 085). */
function rubyRuntimeImage(
  facts: ProjectFacts,
  rubyRuntime: RubyRuntime,
  options: DockerAssetOptions,
): string {
  if (!facts.languages.includes("ruby")) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `rubyRuntime "${rubyRuntime}" is only for a Ruby app, and OpsCrew reads this one as ${facts.languages.join(", ") || "another language"}.`,
      { hint: "Remove rubyRuntime from app.build, or check that the app is detected as Ruby." },
    );
  }
  if (options.rubyApp === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew can't write the Dockerfile for rubyRuntime "${rubyRuntime}" without what detection found in the app's Gemfile.lock.`,
      { hint: "Run `opscrew design` again, so detection reads the app's Gemfile.lock." },
    );
  }
  return rubyDockerfile(facts, {
    build: { ...options.app?.build, rubyRuntime },
    app: options.rubyApp,
    port: options.appPort,
    planFile: planFilePath({ app: { key: options.app?.key } }, "prod"),
    ...(options.supercronic === undefined ? {} : { cron: options.supercronic }),
    kept: keptFolders(options),
    npmToken: mountsNpmToken(options),
    ...(options.resolveImageDigest === undefined
      ? {}
      : { resolveImageDigest: options.resolveImageDigest }),
  });
}

/** The Dockerfile of a plan that builds an Elixir / Phoenix Mix Release image (feature 087). */
function elixirRuntimeImage(facts: ProjectFacts, options: DockerAssetOptions): string {
  if (!facts.languages.includes("elixir")) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Elixir Mix Release images are only for an Elixir app, and OpsCrew reads this one as ${facts.languages.join(", ") || "another language"}.`,
      {
        hint: "Set app.build.runtime.language to the app's language, or check that mix.exs is detected.",
      },
    );
  }
  if (options.elixirApp === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "OpsCrew can't write the Elixir Mix Release Dockerfile without what detection found in mix.exs (OTP app name, Phoenix/Plug adapter, Ecto release module, and assets.deploy).",
      { hint: "Run `opscrew design` again so detection reads mix.exs and mix.lock." },
    );
  }
  const app = options.elixirApp;
  const rawRelease = (
    options.app !== undefined ? options.app.releaseCommand : facts.build.releaseCommand
  )?.replace(/^(?:cd \S+ && )+/, "");
  // Never advertise a `mix ...` command in the Mix Release Dockerfile comment (`mix` is not
  // shipped in the slim Debian runtime stage and `imageReleaseCommand` rejects it).
  const release =
    rawRelease !== undefined && /^\s*mix\b/.test(rawRelease)
      ? elixirReleaseCommand(app)
      : (rawRelease ?? elixirReleaseCommand(app));
  return elixirDockerfile(facts, {
    ...(options.app?.build === undefined ? {} : { build: options.app.build }),
    app,
    port: options.appPort,
    planFile: planFilePath({ app: { key: options.app?.key } }, "prod"),
    ...(release === undefined ? {} : { releaseCommand: release }),
    ...(options.supercronic === undefined ? {} : { cron: options.supercronic }),
    kept: keptFolders(options),
  });
}

/** The folders of the image a volume keeps, from `options`. */
function keptFolders(options: DockerAssetOptions): KeptFolders {
  return {
    sqlite: options.sqliteFolder,
    files: options.filesFolder,
    ...(options.volumeFolders === undefined || options.volumeFolders.length === 0
      ? {}
      : { volumes: options.volumeFolders }),
  };
}

function dockerfile(
  stack: DockerStack,
  facts: ProjectFacts,
  port: number,
  options: DockerAssetOptions,
): string {
  const build = options.app?.build;
  const resolve = options.resolveImageDigest;
  const node = () => nodeImage(nodeMajor(facts, build), resolve);
  const python = () => pythonImage(pythonMinor(facts, build), resolve);
  const release = options.app ? options.app.releaseCommand : facts.build.releaseCommand;
  const cron = options.supercronic;
  const kept = keptFolders(options);
  const args = markedBuildArgs(options);
  // The app's Dockerfile serves all its environments: its notes name the app's prod plan.
  const planFile = planFilePath({ app: { key: options.app?.key } }, "prod");
  const pythonRuntime = build?.pythonRuntime;
  if (pythonRuntime !== undefined && !stack.startsWith("python-")) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `pythonRuntime "${pythonRuntime}" is only for a Python app, and OpsCrew reads this one as ${stack}.`,
      { hint: "Remove pythonRuntime from app.build, or check that the app is detected as Python." },
    );
  }
  if (pythonRuntime !== undefined) {
    if (options.pythonApp === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `OpsCrew can't write the Dockerfile for pythonRuntime "${pythonRuntime}" without the app's entrypoint (module:callable).`,
        { hint: "Run `opscrew design` again, so detection finds the app's entrypoint." },
      );
    }
    return pythonRuntimeDockerfile(facts, {
      build: { ...build, pythonRuntime },
      app: options.pythonApp,
      port,
      base: python(),
      planFile,
      ...(cron === undefined ? {} : { cron }),
      kept,
    });
  }
  const hardening =
    build?.jsRuntime === "node"
      ? nodeHardening({ port, planFile, kept, npmToken: mountsNpmToken(options) })
      : undefined;
  // A JavaScript runtime's build context has no such file (`ignoredTokenFiles`).
  const npmTokenFiles = build?.jsRuntime === undefined ? options.npmTokenFiles : undefined;
  switch (stack) {
    case "next-standalone":
      return nextStandaloneDockerfile(
        facts,
        planFile,
        port,
        node(),
        release,
        cron,
        kept,
        args,
        hardening,
        npmTokenFiles,
      );
    case "node-server":
      return nodeServerDockerfile(
        facts,
        planFile,
        port,
        node(),
        release,
        cron,
        kept,
        args,
        hardening,
        npmTokenFiles,
      );
    case "static-spa":
      return staticSpaDockerfile(facts, planFile, node(), cron, args);
    case "python-fastapi":
      return fastapiDockerfile(facts, planFile, port, python(), cron, kept);
    case "python-django":
      return djangoDockerfile(facts, planFile, port, python(), cron, kept);
    case "python-generic":
      return pythonGenericDockerfile(facts, planFile, port, python(), cron, kept);
  }
}

/**
 * The secret files `.dockerignore` keeps out of every image, in its syntax: a pattern that starts
 * with `**` and a slash matches in any folder, and `!` keeps a file. The Buildpacks build removes
 * them from its checkout instead, because pack does not read `.dockerignore`.
 */
export const SECRET_FILE_PATTERNS = [
  ".env",
  ".env.*",
  "**/.env",
  "**/.env.*",
  "!.env.example",
  "!**/.env.example",
  "*.pem",
  "*.key",
  "**/*.pem",
  "**/*.key",
] as const;

const DOCKERIGNORE = [
  "# Generated by OpsCrew: keeps secrets, VCS data and local build output out of the image.",
  ".git",
  ".github",
  ...SECRET_FILE_PATTERNS,
  "opscrew",
  ".opscrew",
  ".opscrew-docker",
  ".terraform",
  "# Monorepo app folders have their own dependency and build folders too.",
  "node_modules",
  "**/node_modules",
  ".next",
  "**/.next",
  "dist",
  "build",
  "coverage",
  ".turbo",
  "**/.turbo",
  "__pycache__",
  "**/__pycache__",
  "*.pyc",
  ".venv",
  "**/.venv",
  "venv",
  ".pytest_cache",
  ".mypy_cache",
  "*.log",
  ".DS_Store",
  "Dockerfile",
  ".dockerignore",
];

/**
 * A PHP app's local build output, also kept out: the image's build installs `vendor/` without dev
 * packages, Vite's dev-server marker `public/hot` would point the app at a dev server, and
 * Laravel's caches in `bootstrap/cache/` are made from the build's own settings.
 */
const PHP_DOCKERIGNORE = [
  "# PHP: the image's build makes these itself.",
  "vendor",
  "**/vendor",
  "public/hot",
  "**/public/hot",
  "bootstrap/cache/*.php",
  "**/bootstrap/cache/*.php",
];

/**
 * A Ruby app's local files, also kept out of OpsCrew's own Ruby image (feature 085), in the app's
 * folder: Bundler's local settings (which may hold a private gem server's login) and gems, which
 * the build installs itself; logs, caches, pid files, and Active Storage's local files and SQLite
 * databases; assets compiled on the developer's computer, which the build compiles itself (the
 * `.keep` that holds `app/assets/builds` stays); and Kamal's files. As Rails' own `.dockerignore`.
 */
const RUBY_DOCKERIGNORE = [
  ".bundle",
  "vendor/bundle",
  "log/*",
  "tmp/*",
  "storage/*",
  "public/assets",
  "app/assets/builds/*",
  "!app/assets/builds/.keep",
  ".kamal",
];

/**
 * An Elixir app's local build output, kept out of OpsCrew's Mix Release image (feature 087):
 * Mix fetches production dependencies and compiles the release from scratch in the builder stage.
 */
const ELIXIR_DOCKERIGNORE = [
  "# Elixir: the image's build fetches deps and compiles the release itself.",
  "_build",
  "**/_build",
  "deps",
  "**/deps",
  "erl_crash.dump",
  "**/erl_crash.dump",
  "*.ez",
  "priv/static/assets",
  "**/priv/static/assets",
];

/** A file's path as a `.dockerignore` line that matches it: `?` for a character with a meaning there. */
export function ignorePattern(path: string): string {
  return path.replace(/[*?[\]\\]/g, "?");
}

/** {@link RUBY_DOCKERIGNORE} for an app in folder `dir` of the build context. */
function rubyDockerignore(dir: string): string[] {
  const at = (path: string) => (dir === "." ? path : `${dir}/${path}`);
  return [
    "# Ruby: the image's build installs the gems and compiles the assets itself.",
    ...RUBY_DOCKERIGNORE.map((path) => (path.startsWith("!") ? `!${at(path.slice(1))}` : at(path))),
  ];
}

/** The lines that keep the files with a package registry's token out of the image. */
const tokenFiles = (files: readonly string[]): string[] =>
  files.length === 0
    ? []
    : [
        "# A package registry's token is written in it: read the token from a variable instead.",
        ...files.map(ignorePattern),
      ];

/** What OpsCrew's image for a JavaScript runtime builds itself (feature 086). */
const JS_DOCKERIGNORE = [
  "# JavaScript runtimes: the image's build caches the modules and builds the app itself.",
  "**/.deno-cache",
  "**/_fresh",
];

/** Local build outputs kept out of OpsCrew's hardened compiled/JVM Dockerfiles (feature 088). */
const COMPILED_DOCKERIGNORE: Readonly<Record<CompiledRuntimeLanguage, readonly string[]>> = {
  java: [
    "# Java/Kotlin: the image's build compiles the JAR/binary itself.",
    "target",
    "**/target",
    ".gradle",
    "**/.gradle",
  ],
  dotnet: [
    "# .NET: the image's build restores and publishes the app itself.",
    "bin",
    "**/bin",
    "obj",
    "**/obj",
  ],
  go: [],
  rust: [
    "# Rust: the image's build compiles dependencies and the release binary itself.",
    "target",
    "**/target",
  ],
};

function compiledLanguageFor(options: DockerAssetOptions): CompiledRuntimeLanguage | undefined {
  // When `app.build` is explicit, its builder and runtime language are authoritative (never let
  // `javaApp`/`dotnetApp`/`goApp`/`rustApp` override an explicit Node/Python/Ruby/Elixir plan or
  // a Railpack/Buildpacks/own-dockerfile plan).
  if (options.app?.build !== undefined) {
    const build = options.app.build;
    if (build.builder !== "generated-dockerfile") return undefined;
    const lang = build.runtime.language;
    return lang === "java" || lang === "dotnet" || lang === "go" || lang === "rust"
      ? lang
      : undefined;
  }
  if (options.javaApp !== undefined) return "java";
  if (options.dotnetApp !== undefined) return "dotnet";
  if (options.goApp !== undefined) return "go";
  if (options.rustApp !== undefined) return "rust";
  return undefined;
}

function compiledRuntimeImage(
  language: CompiledRuntimeLanguage,
  facts: ProjectFacts,
  options: DockerAssetOptions,
): string {
  const planFile = planFilePath({ app: { key: options.app?.key } }, "prod");
  const common = {
    port: options.appPort,
    planFile,
    ...(options.supercronic === undefined ? {} : { cron: options.supercronic }),
    kept: keptFolders(options),
    ...(options.resolveImageDigest === undefined
      ? {}
      : { resolveImageDigest: options.resolveImageDigest }),
  };
  switch (language) {
    case "java":
      return javaDockerfile(facts, {
        ...common,
        build: options.app?.build,
        app: options.javaApp,
        ...(options.drainSeconds === undefined ? {} : { drainSeconds: options.drainSeconds }),
      });
    case "dotnet":
      return dotnetDockerfile(facts, {
        ...common,
        build: options.app?.build,
        app: options.dotnetApp,
      });
    case "go":
      return goDockerfile(facts, {
        ...common,
        build: options.app?.build,
        app: options.goApp,
        ...(options.memoryMb === undefined ? {} : { memoryMb: options.memoryMb }),
      });
    case "rust":
      return rustDockerfile(facts, {
        ...common,
        build: options.app?.build,
        app: options.rustApp,
      });
  }
}

/**
 * `.dockerignore` for an app with `facts`. The PHP, Ruby, Elixir, JavaScript-runtime (with
 * `jsRuntime`, feature 086) and compiled-runtime blocks go only into the build context of
 * OpsCrew's own Dockerfile (`dockerfile` true): Railpack, Buildpacks and the user's own Dockerfile
 * keep the file they had. So do the lines for `npmTokenFiles`, the settings files with a package
 * registry's token that the image is built without; a PHP app's front end is built with them, so
 * its Dockerfile takes the token out instead (`withoutNpmTokens`).
 */
export function dockerignore(
  facts: ProjectFacts,
  dockerfile: boolean,
  rubyRuntime?: RubyRuntime,
  elixir?: boolean,
  compiledLanguage?: CompiledRuntimeLanguage,
  npmTokenFiles: readonly string[] = [],
  jsRuntime = false,
): string {
  const php = dockerfile && facts.languages.includes("php") ? PHP_DOCKERIGNORE : [];
  const ruby = dockerfile && rubyRuntime !== undefined ? rubyDockerignore(appDirectory(facts)) : [];
  const elixirBlock = dockerfile && elixir === true ? ELIXIR_DOCKERIGNORE : [];
  const compiled =
    dockerfile && compiledLanguage !== undefined ? COMPILED_DOCKERIGNORE[compiledLanguage] : [];
  const js = dockerfile && jsRuntime ? JS_DOCKERIGNORE : [];
  const frontEnd = php.length > 0 && facts.build.buildCommand !== undefined;
  const tokens = dockerfile && !frontEnd ? tokenFiles(npmTokenFiles) : [];
  return [...DOCKERIGNORE, ...php, ...ruby, ...js, ...tokens, ...elixirBlock, ...compiled, ""].join(
    "\n",
  );
}

/**
 * Protective `.dockerignore` exclusion rules for updating an existing user-curated ignore file
 * (#374): `.git`, all non-negated exclusions from {@link SECRET_FILE_PATTERNS}, and OpsCrew /
 * Terraform state directories. Build-output and cache directories stay only in newly created
 * starter files so OpsCrew never breaks a user's Dockerfile that copies prebuilt artifacts.
 */
export const DOCKERIGNORE_PROTECTIVE_RULES: readonly string[] = [
  ".git",
  ...SECRET_FILE_PATTERNS.filter((pattern) => !pattern.startsWith("!")),
  "opscrew",
  ".opscrew",
  ".terraform",
];

/** The files with a package registry's token that `.dockerignore` keeps out of the image. */
function ignoredTokenFiles(
  facts: ProjectFacts,
  { app, rubyApp, jsApp, npmTokenFiles }: DockerAssetOptions,
): readonly string[] | undefined {
  const build = app?.build;
  if (build?.rubyRuntime !== undefined) return rubyApp?.npmTokenFiles;
  if (build?.jsRuntime !== undefined) return jsApp?.npmTokenFiles;
  // A Python image has no npm to install with.
  const python =
    build === undefined
      ? detectStack(facts)?.startsWith("python-")
      : build.runtime.language === "python";
  return python === true ? npmTokenFiles : undefined;
}

function envExample(facts: ProjectFacts): string {
  const lines = [
    "# Generated by OpsCrew: the environment variables this app reads. Names only, never values.",
    "# Copy to .env for local development; production values are stored as deploy secrets.",
  ];
  if (facts.envVars.length === 0) {
    lines.push("# No environment variables were detected.");
  }
  for (const variable of facts.envVars) {
    if (isClientExposedEnvName(variable.name) || variable.clientExposed) {
      lines.push("# Public: baked into the frontend at build time. Never put a secret here.");
    } else if (variable.secretLikely) {
      lines.push("# Secret: keep it out of git.");
    }
    lines.push(`${variable.name}=`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * `Dockerfile`, `.dockerignore` and `.env.example` for the detected stack. Callers write them when
 * the files are missing, and `adapt` appends missing protective rules or variable names (never
 * values) to existing `.dockerignore` and `.env.example` files (#374). For an app in a subfolder
 * (`facts.appDir`) the Dockerfile is `<appDir>/Dockerfile`. A `.dockerignore` applies only at the
 * root of the build context; this returns it at the repository root, the build context of
 * OpsCrew's Dockerfile, which builds an app in a subfolder from there. For Buildpacks and Railpack
 * an app in a subfolder builds from its own folder, and adapt writes the file at the path design
 * gives the change (the build context's root). With `options.dockerfile`
 * false, only `.dockerignore` and `.env.example`, which need no stack.
 * Throws `INVALID_INPUT` when the Dockerfile is wanted and OpsCrew has no template for the stack.
 */
export function renderDockerAssets(
  facts: ProjectFacts,
  options: DockerAssetOptions,
): RenderedFile[] {
  // When `app.build` is explicit, its runtime language is authoritative (never let `elixirApp` or
  // incidental `facts.languages` override an explicit Node/Python/Ruby plan). Fall back to `facts`
  // only when `app.build` is omitted.
  const isElixir =
    options.app?.build !== undefined
      ? options.app.build.runtime.language === "elixir"
      : options.elixirApp !== undefined && facts.languages.includes("elixir");
  const compiledLanguage =
    options.dockerfile === false || isElixir ? undefined : compiledLanguageFor(options);
  const jsRuntime = options.app?.build?.jsRuntime;
  const context: RenderedFile[] = [
    {
      path: ".dockerignore",
      content: dockerignore(
        facts,
        options.dockerfile !== false,
        options.app?.build?.rubyRuntime,
        isElixir,
        compiledLanguage,
        ignoredTokenFiles(facts, options),
        jsRuntime !== undefined,
      ),
      kind: "docker",
    },
    { path: ".env.example", content: envExample(facts), kind: "docker" },
  ];
  if (options.dockerfile === false) return context;
  const dir = appDirectory(facts);
  const path = dir === "." ? "Dockerfile" : `${dir}/Dockerfile`;
  // A Ruby runtime's image first: a Rack app has no stack, and a Rails app with a front end reads
  // as a Node.js one.
  const rubyRuntime = options.app?.build?.rubyRuntime;
  if (rubyRuntime !== undefined) {
    return [
      { path, content: rubyRuntimeImage(facts, rubyRuntime, options), kind: "docker" },
      ...context,
    ];
  }
  // An Elixir Mix Release image next: a plain Plug app has no JS/Python stack, and a Phoenix app
  // with `assets/package.json` would otherwise read as a Node.js one.
  if (isElixir) {
    return [{ path, content: elixirRuntimeImage(facts, options), kind: "docker" }, ...context];
  }
  if (compiledLanguage !== undefined) {
    return [
      { path, content: compiledRuntimeImage(compiledLanguage, facts, options), kind: "docker" },
      ...context,
    ];
  }
  const stack = detectStack(facts);
  if (jsRuntime !== undefined) checkJsRuntime(jsRuntime, stack, facts);
  // OpsCrew's stacks name no Elysia, Oak or Fresh app, and Deno needs no package.json.
  if (jsRuntime === "bun" || jsRuntime === "deno") {
    return [
      { path, content: jsRuntimeImage(facts, jsRuntime, options), kind: "docker" },
      ...context,
    ];
  }
  if (stack === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew has no container template for this app (languages: ${facts.languages.join(", ") || "unknown"}).`,
      { hint: "Add a Dockerfile yourself, then run `opscrew design` again." },
    );
  }
  const port = containerPort(stack, options.appPort);
  return [
    {
      path,
      content: dockerfile(stack, facts, port, options),
      kind: "docker",
    },
    ...context,
  ];
}
