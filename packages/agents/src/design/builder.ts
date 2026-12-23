import type { PhpNeeds } from "@opscrew/detect";
import { BUILDPACKS_OFFERS, type DockerStack, detectStack } from "@opscrew/iac-templates";
import {
  type AppBuild,
  type DeployPlan,
  ENABLED_JS_RUNTIMES,
  ENABLED_RUBY_RUNTIMES,
  type ImageBuilder,
  isClientExposedEnvName,
  type ProjectFacts,
  type RuntimeLanguage,
} from "@opscrew/plan-schema";
import { frameworkName } from "../analyze/names";
import { type CompiledSettings, isCompiledLanguage } from "./compiled-runtime";
import type { ElixirSettings } from "./elixir-runtime";
import type { JsSettings } from "./js-runtime";
import type { PhpSettings } from "./php-runtime";
import type { PythonSettings } from "./python-runtime";
import type { RubySettings } from "./ruby-runtime";
import { offered, RUNTIME_NAMES, resolveRuntime } from "./runtime-version";

/** A CPU architecture an image is built for. */
export type BuildArch = "amd64" | "arm64";

/** Who builds the image and why (contracts/builders.md "chooseBuilder"). */
export interface BuilderChoice {
  builder: ImageBuilder;
  chosen: "auto" | "user";
  /** One plain sentence naming the deciding fact. */
  reason: string;
  /** What the builder is given; `other` has no version (Railpack picks it). */
  runtime: AppBuild["runtime"];
  /**
   * The builder OpsCrew would choose for the app's code, leaving the repository's own Dockerfile
   * aside: a failed deploy names it as the one to switch to.
   */
  automatic: ImageBuilder;
  /** How the Compose health check probes the app, for a tool the image has. */
  probe: NonNullable<AppBuild["probe"]>;
  /** True when plan.yaml gives the user's own Dockerfile's build the workflow's GitHub token. */
  githubToken?: true;
  /**
   * Plain-English warnings: about the runtime version (end of life, a new release line, a
   * declaration OpsCrew cannot follow) and about the user's Buildpacks for a language OpsCrew
   * cannot check.
   */
  warnings: string[];
  /**
   * For a PHP app built by Railpack: the extensions its Composer packages require
   * ({@link railpackPhpExtensions}), which design reads from the repository and a move keeps.
   */
  phpExtensions?: string[];
  /**
   * For a Python app: its Python runtime and tuning (`app.build.python*`), as design's Python step
   * (`designPythonBuild`) resolved them; a move keeps the plan's.
   */
  python?: PythonSettings;
  /**
   * For a PHP app: its PHP runtime and tuning (`app.build.php*`), as design's PHP step
   * (`designPhpBuild`) resolved them; a move keeps the plan's.
   */
  php?: PhpSettings;
  /**
   * For an Elixir app: its pinned Mix Release Elixir/OTP versions (`app.build.elixirVersion`,
   * `app.build.otpVersion`), as design's Elixir step (`designElixirBuild`) resolved them.
   */
  elixir?: ElixirSettings;
  /**
   * For a Java/Kotlin, Go, Rust, or .NET app: its compiled-runtime build options
   * (`jvmMaxRamPercentage`, `javaNativeImage`, `goCgoEnabled`, `dotnetNativeAot`), as design's
   * compiled-runtime step (`designCompiledBuild`) resolved them (feature 088).
   */
  compiled?: CompiledSettings;
  /**
   * For a Ruby app: its Ruby runtime and tuning (`app.build.ruby*`), as design's Ruby step
   * (`designRubyBuild`) resolved them; a move keeps the plan's.
   */
  ruby?: RubySettings;
  /**
   * For a JavaScript or TypeScript app: its runtime and Deno's permissions (`app.build.jsRuntime`,
   * `app.build.denoPermissions`), as design's JavaScript step (`designJsBuild`) resolved them; a
   * move keeps the plan's.
   */
  js?: JsSettings;
}

/**
 * Composer's names that `install-php-extensions`, which Railpack runs, knows by another. The
 * deploy workflow's `PHP_EXTENSIONS_SCRIPT` (iac-templates' `workflow/build.ts`) has a copy:
 * change them together.
 */
const INSTALLER_NAMES: Readonly<Record<string, string>> = { "zend-opcache": "opcache" };

/**
 * Each extension Railpack installs for a PHP app's Composer packages (`detectPhpNeeds`), by the
 * name `install-php-extensions` knows, sorted, with Composer's name: the release's and the
 * development packages', since Railpack's `composer install` installs both. A name a shell line
 * can't carry is left out (the plan's schema refuses it).
 */
function installedExtensions(needs: PhpNeeds): [installed: string, composer: string][] {
  const found = new Map<string, string>();
  for (const name of [...needs.extensions, ...needs.devExtensions]) {
    const installed = INSTALLER_NAMES[name] ?? name;
    if (/^[a-z][a-z0-9_]*$/.test(installed) && !found.has(installed)) found.set(installed, name);
  }
  // Code-point order, as the workflow's script sorts; the names are unique.
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1));
}

/** The extensions Railpack installs for a PHP app's Composer packages ({@link installedExtensions}). */
export function railpackPhpExtensions(needs: PhpNeeds): string[] {
  return installedExtensions(needs).map(([installed]) => installed);
}

/**
 * Design's line about the extensions Railpack adds for a PHP app's Composer packages, each with
 * the first package that requires it (and how many more do); undefined when there are none.
 */
export function phpExtensionsLine(needs: PhpNeeds): string | undefined {
  const development = new Set(needs.devExtensions);
  const parts = installedExtensions(needs).map(([installed, composer]) => {
    const [first, ...more] = needs.requiredBy[composer] ?? [];
    const by = [
      ...(first === undefined
        ? []
        : [more.length > 0 ? `${first} and ${more.length} more` : first]),
      ...(development.has(composer) ? ["a development package"] : []),
    ];
    return by.length === 0 ? installed : `${installed} (${by.join(", ")})`;
  });
  if (parts.length === 0) return undefined;
  return `PHP extensions for the app's Composer packages, which Railpack adds to the image: ${parts.join(", ")}. Each build reads composer.lock again, so a package added later gets its extensions too.`;
}

/**
 * The plan's `app.build` for `choice`, as design records it and a move keeps it: the choice (with
 * the GitHub token plan.yaml gives the user's own Dockerfile), the working directory of the user's
 * own image, for a PHP app built by Railpack the folder a plain one serves, from detection, and
 * the extensions its Composer packages require, and for a Python app its Python runtime and tuning.
 */
export function appBuildOf(choice: BuilderChoice, facts: ProjectFacts): AppBuild {
  const { builder, chosen, reason, runtime, probe, automatic, githubToken, phpExtensions } = choice;
  const railpackPhp = builder === "railpack" && runtime.language === "php";
  // OpsCrew's Dockerfile builds the PHP minor its PHP step chose, and the Elixir minor its Elixir step chose.
  const phpVersion = builder === "generated-dockerfile" ? choice.php?.phpVersion : undefined;
  // Its Ruby minor too, when the app declares another one or none.
  const rubyVersion = builder === "generated-dockerfile" ? choice.ruby?.rubyVersion : undefined;
  const elixirVersion =
    builder === "generated-dockerfile" ? choice.elixir?.elixirVersion : undefined;
  return {
    builder,
    chosen,
    reason,
    runtime:
      runtime.language === "php" && phpVersion !== undefined
        ? { language: "php", version: phpVersion }
        : runtime.language === "elixir" && elixirVersion !== undefined
          ? { language: "elixir", version: elixirVersion }
          : runtime.language === "ruby" &&
              rubyVersion !== undefined &&
              !`${runtime.version}.`.startsWith(`${rubyVersion}.`)
            ? { language: "ruby", version: rubyVersion }
            : runtime,
    probe,
    automatic,
    ...(githubToken === undefined ? {} : { githubToken }),
    // Where the app runs in the user's own image, as detection read it.
    ...(builder === "own-dockerfile" && facts.build.workdir !== undefined
      ? { workdir: facts.build.workdir }
      : {}),
    // The folder a plain PHP app serves, so Railpack serves nothing else of it.
    ...(railpackPhp && facts.webRoot !== undefined ? { webRoot: facts.webRoot } : {}),
    // What Railpack installs beside its own extensions, so Composer can install the packages.
    ...(railpackPhp && phpExtensions !== undefined && phpExtensions.length > 0
      ? { phpExtensions }
      : {}),
    // The Python runtime and its tuning, which the plan's hash covers.
    ...(runtime.language === "python" ? choice.python : {}),
    // The PHP runtime and its tuning, which the plan's hash covers.
    ...(runtime.language === "php" ? choice.php : {}),
    // The Elixir/OTP versions, which the plan's hash covers.
    ...(runtime.language === "elixir" ? choice.elixir : {}),
    // Feature 088: Java/Go/Rust/.NET compiled-runtime build options, which the plan's hash covers.
    ...(isCompiledLanguage(runtime.language) ? choice.compiled : {}),
    // The Ruby runtime and its tuning, which the plan's hash covers.
    ...(runtime.language === "ruby" ? choice.ruby : {}),
    // The JavaScript runtime and Deno's permissions, which only OpsCrew's own Dockerfile applies.
    ...(runtime.language === "node" && builder === "generated-dockerfile" ? choice.js : {}),
  };
}

/** The languages OpsCrew builds with Buildpacks (FR-1201): the ones it has no Dockerfile for. */
type BuildpacksLanguage = keyof typeof BUILDPACKS_OFFERS;

const isBuildpacksLanguage = (language: RuntimeLanguage): language is BuildpacksLanguage =>
  Object.hasOwn(BUILDPACKS_OFFERS, language);

/** Builder names in a sentence. */
export const BUILDER_NAMES: Readonly<Record<ImageBuilder, string>> = {
  "generated-dockerfile": "OpsCrew's generated Dockerfile",
  "own-dockerfile": "your own Dockerfile",
  buildpacks: "Buildpacks",
  railpack: "Railpack",
};

/** Languages detected from their own manifests, in the order one is picked when several are. */
const SERVER_LANGUAGES = ["ruby", "php", "elixir", "go", "java", "rust"] as const;

const hasFramework = (facts: ProjectFacts, name: string) =>
  facts.frameworks.some((f) => f.name === name);

/**
 * The language the app runs on. Rails, Laravel, and Phoenix decide first, then FastAPI and
 * Django, then a Ruby, PHP, Elixir, Go, Java, .NET or Rust project (its JavaScript is the
 * frontend's), then the Node or Python stack OpsCrew has a Dockerfile for, else `other`.
 */
export function runtimeLanguageOf(facts: ProjectFacts): RuntimeLanguage {
  if (hasFramework(facts, "rails")) return "ruby";
  if (hasFramework(facts, "laravel")) return "php";
  if (hasFramework(facts, "phoenix")) return "elixir";
  if (hasFramework(facts, "fastapi") || hasFramework(facts, "django")) return "python";
  const server = SERVER_LANGUAGES.find((language) => facts.languages.includes(language));
  if (server !== undefined) return server;
  if (facts.runtimeVersions.dotnet !== undefined) return "dotnet";
  const stack = detectStack(facts);
  if (stack === undefined) return "other";
  return stack.startsWith("python-") ? "python" : "node";
}

/** The stack in a sentence: `Next.js with pnpm`, `FastAPI`, `a static site built with Vite`. */
function stackText(facts: ProjectFacts, stack: DockerStack): string {
  const named = (names: readonly string[]) => {
    const found = facts.frameworks.find((f) => names.includes(f.name));
    return found === undefined ? undefined : frameworkName(found.name);
  };
  const manager = ["npm", "pnpm", "yarn", "bun"].includes(facts.packageManager)
    ? ` with ${facts.packageManager}`
    : "";
  switch (stack) {
    case "static-spa": {
      const tool = named(["vite", "angular", "create-react-app", "astro"]);
      return `a static site${tool === undefined ? "" : ` built with ${tool}`}`;
    }
    case "next-standalone":
      return `Next.js${manager}`;
    case "node-server":
      return `${named(["express", "fastify", "nestjs", "hono", "koa", "redwood"]) ?? "a Node.js server"}${manager}`;
    case "python-fastapi":
      return "FastAPI";
    case "python-django":
      return "Django";
    case "python-generic":
      return named(["flask"]) ?? "a Python app";
  }
}

/** How the health check probes an image from `builder` (see `AppBuild.probe`). */
export function probeFor(
  builder: ImageBuilder,
  language: RuntimeLanguage,
  stack: DockerStack | undefined,
): BuilderChoice["probe"] {
  switch (builder) {
    case "own-dockerfile":
      return "none";
    case "generated-dockerfile":
      // OpsCrew's PHP images have PHP's CLI, its Ruby images Ruby (feature 085), its Elixir Mix
      // Release images run on Debian Bookworm slim with bash (feature 087), and its hardened
      // Java/Go/Rust/.NET images use zero-shell distroless or chiseled runtimes (feature 088).
      if (language === "php") return "php";
      if (language === "ruby") return "ruby";
      if (language === "elixir") return "bash";
      if (isCompiledLanguage(language)) return "none";
      return stack === "static-spa" ? "wget" : language === "python" ? "python" : "node";
    case "buildpacks":
      return language === "ruby" ? "ruby" : "bash";
    case "railpack":
      return language === "ruby" ? "ruby" : language === "php" ? "php" : "bash";
  }
}

type Decision = Pick<BuilderChoice, "builder" | "reason">;

/**
 * A Node project run with Bun: without a JavaScript runtime (086), OpsCrew's Dockerfile would
 * install it with npm and run it on Node.js, which breaks apps that use Bun's runtime, and
 * Buildpacks has no Bun.
 */
export const isBun = (facts: ProjectFacts, language: RuntimeLanguage) =>
  language === "node" && facts.packageManager === "bun";

/** Why a Bun project goes to Railpack. */
const BUN_REASON =
  "a Bun project: Railpack builds and runs it with Bun; OpsCrew's Dockerfile does only once you choose a JavaScript runtime, and Buildpacks has no Bun";

/**
 * The first secret value the build needs: a variable baked into the frontend at build time
 * (client-exposed) that is secret. Buildpacks cannot mount it as a BuildKit secret.
 */
function secretBuildValue(facts: ProjectFacts): string | undefined {
  return facts.envVars.find(
    (v) => (isClientExposedEnvName(v.name) || v.clientExposed) && v.secretLikely,
  )?.name;
}

/** Rules 3–5 of the contract: the builder OpsCrew picks itself for the app's code. */
function automaticChoice(
  facts: ProjectFacts,
  language: RuntimeLanguage,
  version: string | undefined,
  stack: DockerStack | undefined,
): Decision {
  if (isBun(facts, language)) {
    return { builder: "railpack", reason: `A${BUN_REASON.slice(1)}.` };
  }
  if (language === "elixir") {
    const what = hasFramework(facts, "phoenix") ? "Phoenix" : "Elixir";
    return {
      builder: "generated-dockerfile",
      reason: `OpsCrew builds a hardened multi-stage Mix Release image for ${what} that runs as a non-root user on a read-only filesystem.`,
    };
  }
  if ((language === "node" || language === "python") && stack !== undefined) {
    return {
      builder: "generated-dockerfile",
      reason: `OpsCrew has a Dockerfile for ${stackText(facts, stack)}, which builds a small image that runs as a non-root user.`,
    };
  }
  const name = `${RUNTIME_NAMES[language]}${version === undefined ? "" : ` ${version}`}`;
  if (isBuildpacksLanguage(language) && version !== undefined) {
    if (!offered(version, BUILDPACKS_OFFERS[language])) {
      return {
        builder: "railpack",
        reason: `The pinned Buildpacks builder does not offer ${name}, so Railpack builds the image, running the app as a non-root user.`,
      };
    }
    const secret = secretBuildValue(facts);
    if (secret !== undefined) {
      return {
        builder: "railpack",
        reason: `Buildpacks has no secret mounts for the secret build value ${secret}, so Railpack builds the image, running the app as a non-root user.`,
      };
    }
    return {
      builder: "buildpacks",
      // Railpack's Go image is a little smaller (research R7), so Go's reason makes no size claim.
      reason:
        language === "go"
          ? `Buildpacks builds ${name} as a non-root image, without the extra layer Railpack needs for that.`
          : `Buildpacks builds ${name} as a non-root image, smaller than Railpack's.`,
    };
  }
  return {
    builder: "railpack",
    reason: `OpsCrew has no Dockerfile for ${RUNTIME_NAMES[language]} and does not build it with Buildpacks, so Railpack builds the image, running the app as a non-root user.`,
  };
}

/** What checking the user's builder found: why it cannot build the app, or warnings. */
type UserCheck = { problem: string } | { warnings: string[] };

/**
 * The user's Buildpacks for this app (FR-1202): refused without a secret mount for a secret build
 * value, for a version the pinned builder does not offer, and where the builder has no support
 * (pnpm, Bun, PHP, Rust, other languages); allowed with a warning for Node with npm or Yarn and
 * Python, whose offered versions OpsCrew cannot check.
 */
function buildpacksCheck(
  facts: ProjectFacts,
  language: RuntimeLanguage,
  version: string | undefined,
): UserCheck {
  const secret = secretBuildValue(facts);
  if (secret !== undefined) {
    return {
      problem: `Buildpacks has no secret mounts, so the secret build value ${secret} would be baked into the image`,
    };
  }
  const runtime = `${RUNTIME_NAMES[language]}${version === undefined ? "" : ` ${version}`}`;
  if (isBuildpacksLanguage(language)) {
    return version !== undefined && offered(version, BUILDPACKS_OFFERS[language])
      ? { warnings: [] }
      : { problem: `the pinned Buildpacks builder does not offer ${runtime}` };
  }
  if (language === "node" && (facts.packageManager === "pnpm" || facts.packageManager === "bun")) {
    return { problem: `the pinned Buildpacks builder has no ${facts.packageManager} support` };
  }
  // The pinned Noble builder has no PHP buildpack.
  if (language !== "node" && language !== "python") {
    return { problem: `the pinned Buildpacks builder has no ${RUNTIME_NAMES[language]} support` };
  }
  return {
    warnings: [
      `OpsCrew could not check that the pinned Buildpacks builder offers ${runtime}; the build fails if it does not.`,
    ],
  };
}

/** Whether the user's builder can build this app, and what to warn about when it can. */
function userChoiceCheck(
  facts: ProjectFacts,
  builder: ImageBuilder,
  language: RuntimeLanguage,
  version: string | undefined,
  stack: DockerStack | undefined,
): UserCheck {
  const name = BUILDER_NAMES[builder];
  // PHP (083), Elixir (087), and compiled/JVM/CLR runtimes (088) each have hardened generated Dockerfiles.
  if (
    builder === "generated-dockerfile" &&
    (language === "php" || language === "elixir" || isCompiledLanguage(language))
  ) {
    return { warnings: [] };
  }
  // Ruby's (085) needs a runtime, which design's Ruby step checks, once a release takes one.
  if (
    builder === "generated-dockerfile" &&
    language === "ruby" &&
    ENABLED_RUBY_RUNTIMES.length > 0
  ) {
    return { warnings: [] };
  }
  // Bun's (086) needs a runtime, which design's JavaScript step checks, once a release takes it.
  if (
    builder === "generated-dockerfile" &&
    isBun(facts, language) &&
    ENABLED_JS_RUNTIMES.includes("bun")
  ) {
    return { warnings: [] };
  }
  if (builder === "generated-dockerfile" && !(language === "node" || language === "python")) {
    return {
      problem: `${name} exists only for Node.js, Python, PHP, Elixir, Java, Go, Rust and .NET apps, and this app runs on ${RUNTIME_NAMES[language]}`,
    };
  }
  if (builder === "generated-dockerfile" && isBun(facts, language)) {
    return { problem: `this is ${BUN_REASON}` };
  }
  if (builder === "generated-dockerfile" && stack === undefined) {
    return { problem: `${name} has no template for this app` };
  }
  if (builder === "buildpacks") return buildpacksCheck(facts, language, version);
  return { warnings: [] };
}

/**
 * Chooses who builds the app's image (contracts/builders.md "chooseBuilder"), in this order: the
 * user's builder (`plan.app.build.chosen: user`) when it can build the app, else `{ refused }`
 * (for Buildpacks see {@link buildpacksCheck}); the repository's own Dockerfile (unless it is the
 * one OpsCrew generated, recorded as `generated-dockerfile`); Railpack for a Bun project; OpsCrew's
 * Dockerfile for the Node and Python stacks it has one for; Buildpacks for Go, Java, .NET and Ruby
 * versions its pinned builder offers, unless the build needs a secret value (Buildpacks has no
 * secret mounts); Railpack for everything else. `automatic` is that order without the
 * repository's own Dockerfile, so a failed deploy can name a builder to switch to. The runtime
 * version follows FR-1228 ({@link resolveRuntime}). The user's own Dockerfile keeps the plan's
 * `githubToken`; any other builder drops it. Every builder builds for amd64 and arm64 (research
 * R7, R8), so the architecture, part of the contract for `retarget`, decides nothing today. Pure
 * and deterministic: the same inputs give the same result and the same reason.
 */
export function chooseBuilder(
  facts: ProjectFacts,
  plan: Pick<DeployPlan, "app"> | undefined,
  _arch: BuildArch,
  declared?: { builder: ImageBuilder; file: string },
): BuilderChoice | { refused: string } {
  const recorded = plan?.app.build;
  const language = runtimeLanguageOf(facts);
  const offers = isBuildpacksLanguage(language) ? BUILDPACKS_OFFERS[language] : [];
  const { runtime, warnings } = resolveRuntime(language, facts, recorded?.runtime, offers);
  const stack = language === "node" || language === "python" ? detectStack(facts) : undefined;
  const auto = automaticChoice(facts, language, runtime.version, stack);
  const dockerfile = facts.docker.dockerfile;
  const decision: Decision =
    dockerfile !== undefined && recorded?.builder !== "generated-dockerfile"
      ? {
          builder: "own-dockerfile",
          reason: `The repository has its own Dockerfile (${dockerfile}), so OpsCrew builds the image with it.`,
        }
      : auto;
  const common = (builder: AppBuild["builder"]) => ({
    runtime: builtRuntime(builder, facts, runtime),
    automatic: auto.builder,
    warnings,
    // Set by hand for the user's own Dockerfile; another builder gets no token.
    ...(builder === "own-dockerfile" && recorded?.githubToken === true
      ? { githubToken: true as const }
      : {}),
  });
  if (declared !== undefined) {
    const check = userChoiceCheck(facts, declared.builder, language, runtime.version, stack);
    if ("problem" in check) {
      return {
        refused: `${declared.file} sets app.build.builder to ${declared.builder}, but ${check.problem}. Set it to ${decision.builder}, or remove app.build.builder from ${declared.file} to let OpsCrew choose; plan.yaml was not changed.`,
      };
    }
    return {
      ...common(declared.builder),
      warnings: [...warnings, ...check.warnings],
      builder: declared.builder,
      chosen: "user",
      reason: `You chose ${BUILDER_NAMES[declared.builder]} in ${declared.file} (app.build.builder).`,
      probe: probeFor(declared.builder, language, stack),
    };
  }
  if (recorded?.chosen === "user") {
    const check = userChoiceCheck(facts, recorded.builder, language, runtime.version, stack);
    if ("problem" in check) {
      return {
        refused: `opscrew/plan.yaml sets app.build.builder to ${recorded.builder}, but ${check.problem}. Set it to ${decision.builder}, or set app.build.chosen to auto to let OpsCrew choose; plan.yaml was not changed.`,
      };
    }
    return {
      ...common(recorded.builder),
      warnings: [...warnings, ...check.warnings],
      builder: recorded.builder,
      chosen: "user",
      reason: `You chose ${BUILDER_NAMES[recorded.builder]} in opscrew/plan.yaml (app.build.builder).`,
      probe: probeFor(recorded.builder, language, stack),
    };
  }
  return {
    ...common(decision.builder),
    builder: decision.builder,
    chosen: "auto",
    reason: decision.reason,
    probe: probeFor(decision.builder, language, stack),
  };
}

/**
 * The runtime as the builder builds it. Railpack (v0.42.0) builds PHP from `require.php` with its
 * leading `^` cut off, at the newest patch of that line: `^8.3` is PHP 8.3, never 8.4, so the plan
 * records 8.3 (found live). Every other builder and form is as resolved.
 */
function builtRuntime(
  builder: AppBuild["builder"],
  facts: ProjectFacts,
  runtime: AppBuild["runtime"],
): AppBuild["runtime"] {
  if (builder !== "railpack" || runtime.language !== "php") return runtime;
  const line = /^\^\s*(\d+)\.(\d+)/.exec(facts.runtimeVersions.php?.trim() ?? "");
  return line === null ? runtime : { language: "php", version: `${line[1]}.${line[2]}` };
}
