import { join, posix } from "node:path";
import { exists } from "@opscrew/core";
import { listProjectFiles } from "@opscrew/detect";
import {
  type CompiledRuntimeLanguage,
  type DockerAssetOptions,
  detectStack,
  type ElixirBuiltApp,
  filesFolder,
  imageDigest,
  type JsBuiltApp,
  type PythonServedApp,
  type RenderedFile,
  type RubyBuiltApp,
  renderDockerAssets,
  sqliteFolder,
  storageVolumeFolders,
  supercronicArch,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  type ImageBuilder,
  type ProjectFacts,
  type RuntimeLanguage,
  requireWebProcess,
  webProcessOf,
} from "@opscrew/plan-schema";
import { type CompiledBuiltAppPayload, compiledBuiltAppFor } from "../analyze/compiled";
import { elixirBuiltApp } from "../analyze/elixir";
import type { PhaseDeps } from "../context";
import { BUILDER_NAMES } from "../design/builder";
import { appDirOf, under } from "../design/code-changes";
import { isCompiledLanguage } from "../design/compiled-runtime";
import { readJsApp } from "../design/js-runtime";
import { type PythonSources, pythonServedApp } from "../design/python-runtime";
import { npmTokenFiles, rubyBuiltApp } from "../design/ruby-runtime";
import { renderPhpImage, rendersPhpImage } from "./php-image";

/**
 * The note on the plan's Dockerfile change when another builder builds the image, or undefined
 * when OpsCrew writes its Dockerfile (`generated-dockerfile`, or a plan without a builder yet).
 */
export function noDockerfileNote(
  builder: ImageBuilder | undefined,
  dockerfile: string,
): string | undefined {
  switch (builder) {
    case "buildpacks":
    case "railpack":
      return `${BUILDER_NAMES[builder]} ${NO_DOCKERFILE_NEEDED}.`;
    case "own-dockerfile":
      return `The image is built with your own Dockerfile (${dockerfile}), so OpsCrew wrote none.`;
    default:
      return undefined;
  }
}

/** After the name of a builder that needs no Dockerfile (Buildpacks, Railpack). */
export const NO_DOCKERFILE_NEEDED =
  "builds the image from the code, so the app needs no Dockerfile";

/** After the path of the user's own Dockerfile when it has no baseline finding. */
export const BASELINE_MET =
  "meets OpsCrew's image baseline: a non-root user, base images pinned by digest, and no secret in ENV or ARG, not even a secret-named ARG without a value (secrets go in as BuildKit secret mounts)";

/**
 * Builds the exact {@link DockerAssetOptions} for a feature 088 compiled/JVM/CLR plan.
 * Shared by both `renderDockerFiles` (`adapt`) and `compiledRuntimeDockerfileOf` (`design`) so
 * pre-write verification in `design` renders the exact same artifact `adapt` writes (I1).
 */
export function compiledDockerAssetOptions(
  facts: ProjectFacts,
  plan: DeployPlan,
  compiledApps: CompiledBuiltAppPayload,
  overrides: {
    dockerfile: boolean;
    resolveImageDigest?: DockerAssetOptions["resolveImageDigest"];
  },
): DockerAssetOptions {
  const supercronic = supercronicArch(plan);
  const web =
    webProcessOf(plan) === undefined
      ? { port: facts.port ?? 8080, healthPath: "/" }
      : requireWebProcess(plan, "the Dockerfile template");
  return {
    appPort: web.port,
    healthPath: web.healthPath,
    app: plan.app,
    dockerfile: overrides.dockerfile,
    ...(compiledApps.javaApp === undefined ? {} : { javaApp: compiledApps.javaApp }),
    ...(compiledApps.dotnetApp === undefined ? {} : { dotnetApp: compiledApps.dotnetApp }),
    ...(compiledApps.goApp === undefined ? {} : { goApp: compiledApps.goApp }),
    ...(compiledApps.rustApp === undefined ? {} : { rustApp: compiledApps.rustApp }),
    memoryMb: plan.app.memoryMb,
    drainSeconds: plan.deploy.drainSeconds,
    ...(supercronic === undefined ? {} : { supercronic }),
    ...(overrides.dockerfile
      ? {
          sqliteFolder: sqliteFolder(plan),
          filesFolder: filesFolder(plan),
          volumeFolders: storageVolumeFolders(plan).map(({ name, folder }) => ({ name, folder })),
        }
      : {}),
    ...(overrides.resolveImageDigest === undefined
      ? {}
      : { resolveImageDigest: overrides.resolveImageDigest }),
  };
}

/**
 * `Dockerfile` (with `options.dockerfile`), `.dockerignore` and `.env.example` for the plan's app
 * (`renderDockerAssets`). A runtime image OpsCrew has no pin for (a declared non-default version)
 * is pinned by the digest its registry reports through `deps.fetch`; offline, or when the lookup
 * fails, it keeps its tag only, and `options.warn` says so. For a plan with a Python runtime
 * (084), the Dockerfile starts the server with the entrypoint detection finds in the repository at
 * `options.root`, the one of the plan's interface (`pythonServedApp`). Throws `INVALID_INPUT` when
 * the Dockerfile is wanted and OpsCrew has no template for the stack, or no entrypoint for the
 * plan's Python runtime. For a plan with a Ruby runtime (085), the image is built for what
 * detection finds in the app's Gemfile there (`rubyBuiltApp`), and with a JavaScript runtime (086)
 * for the entry file it finds (`readJsApp`). A Node.js image without one gets no registry's token
 * ({@link nodeImageTokenFiles}).
 */
export async function renderDockerFiles(
  deps: Pick<PhaseDeps, "fetch">,
  facts: ProjectFacts,
  plan: DeployPlan,
  {
    dockerfile,
    warn,
    root,
  }: {
    dockerfile: boolean;
    warn: (text: string) => void;
    /** The repository, which a PHP runtime's image reads (083) and a Python runtime's Dockerfile reads the app's entrypoint from (084). */
    root?: string;
  },
): Promise<RenderedFile[]> {
  if (dockerfile && root !== undefined && rendersPhpImage(plan)) {
    return renderPhpDockerFiles(deps, root, facts, plan, warn);
  }
  const compiledLang: CompiledRuntimeLanguage | undefined =
    plan.app.build?.builder === "generated-dockerfile" &&
    isCompiledLanguage(plan.app.build.runtime.language)
      ? plan.app.build.runtime.language
      : undefined;
  let options: DockerAssetOptions;
  if (compiledLang !== undefined) {
    const compiledApps: CompiledBuiltAppPayload =
      dockerfile && root !== undefined ? await compiledBuiltAppFor(compiledLang, root, facts) : {};
    options = compiledDockerAssetOptions(facts, plan, compiledApps, { dockerfile });
  } else {
    const supercronic = supercronicArch(plan);
    const web = requireWebProcess(plan, "the Dockerfile template");
    const pythonApp =
      dockerfile && root !== undefined
        ? await pythonServedApp(root, facts, plan.app.build)
        : undefined;
    const rubyApp =
      dockerfile && root !== undefined && plan.app.build?.rubyRuntime !== undefined
        ? await rubyBuiltApp(root, facts)
        : undefined;
    const jsApp =
      dockerfile && root !== undefined && plan.app.build?.jsRuntime !== undefined
        ? (await readJsApp(root, facts)).app
        : undefined;
    const tokenFiles =
      dockerfile && root !== undefined
        ? await nodeImageTokenFiles(root, facts, plan.app.build)
        : [];
    const isElixir =
      plan.app.build !== undefined
        ? plan.app.build.runtime.language === "elixir"
        : facts.languages.includes("elixir");
    const elixirApp =
      dockerfile && root !== undefined && isElixir ? await elixirBuiltApp(root, facts) : undefined;
    options = {
      appPort: web.port,
      healthPath: web.healthPath,
      app: plan.app,
      dockerfile,
      ...(pythonApp === undefined ? {} : { pythonApp }),
      ...(elixirApp === undefined ? {} : { elixirApp }),
      ...(rubyApp === undefined ? {} : { rubyApp }),
      ...(jsApp === undefined ? {} : { jsApp }),
      ...(tokenFiles.length === 0 ? {} : { npmTokenFiles: tokenFiles }),
      // The cron service runs supercronic from the app's image.
      ...(supercronic === undefined ? {} : { supercronic }),
      // The SQLite and kept folders' volumes take the owner of these folders in the image OpsCrew's
      // Dockerfile builds.
      ...(dockerfile
        ? {
            sqliteFolder: sqliteFolder(plan),
            filesFolder: filesFolder(plan),
            volumeFolders: storageVolumeFolders(plan).map(({ name, folder }) => ({ name, folder })),
          }
        : {}),
    };
  }
  // The images the templates have no pin for, found by rendering once without digests.
  const unpinned = new Set<string>();
  renderDockerAssets(facts, {
    ...options,
    resolveImageDigest: (ref) => {
      unpinned.add(ref);
      return undefined;
    },
  });
  const digests = await lookUpDigests(deps, unpinned, warn);
  return renderDockerAssets(facts, { ...options, resolveImageDigest: (ref) => digests.get(ref) });
}

/**
 * The settings files with a package registry's token in the repository at `root` that OpsCrew's
 * Node.js or Next.js image would copy: none for another stack, and none with
 * `app.build.jsRuntime`, whose `.dockerignore` keeps them out.
 */
export async function nodeImageTokenFiles(
  root: string,
  facts: ProjectFacts,
  build: DeployPlan["app"]["build"],
): Promise<string[]> {
  if (build !== undefined) {
    if (build.builder !== "generated-dockerfile" || build.runtime.language !== "node") return [];
    if (build.jsRuntime !== undefined) return [];
  }
  const stack = detectStack(facts);
  if (stack !== "node-server" && stack !== "next-standalone") return [];
  return npmTokenFiles(root, (await listProjectFiles(root)).files);
}

/**
 * The digests of the images `render` names without a pin (a Node.js image for a front end's
 * build), looked up through `deps.fetch`: offline, or when the lookup fails, an image keeps its tag
 * only, and `warn` says so.
 */
async function lookUpDigests(
  deps: Pick<PhaseDeps, "fetch">,
  unpinned: ReadonlySet<string>,
  warn: (text: string) => void,
): Promise<Map<string, string>> {
  const digests = new Map<string, string>();
  for (const ref of unpinned) {
    const at = ref.lastIndexOf(":");
    try {
      digests.set(ref, await imageDigest(deps.fetch, ref.slice(0, at), ref.slice(at + 1)));
    } catch (error) {
      const why = error instanceof Error ? ` (${error.message})` : "";
      warn(
        `OpsCrew could not look up the digest of ${ref}${why}, so the Dockerfile pins it by tag only. Its header says how to add the digest.`,
      );
    }
  }
  return digests;
}

/**
 * The Dockerfile of the plan's PHP runtime (`renderPhpImage`), its `.dockerignore` and
 * `.env.example`, with the digests of the images it has no pin for, and its check's warnings.
 */
async function renderPhpDockerFiles(
  deps: Pick<PhaseDeps, "fetch">,
  root: string,
  facts: ProjectFacts,
  plan: DeployPlan,
  warn: (text: string) => void,
): Promise<RenderedFile[]> {
  const unpinned = new Set<string>();
  await renderPhpImage(root, facts, plan, (ref) => {
    unpinned.add(ref);
    return undefined;
  });
  const digests = await lookUpDigests(deps, unpinned, warn);
  const image = await renderPhpImage(root, facts, plan, (ref) => digests.get(ref));
  if (image === undefined) return [];
  for (const warning of image.warnings) warn(warning);
  const web = requireWebProcess(plan, "the Dockerfile template");
  const context = renderDockerAssets(facts, {
    appPort: web.port,
    healthPath: web.healthPath,
    app: plan.app,
    dockerfile: false,
  }).filter((file) => !image.files.some((php) => php.path === file.path));
  return [...image.files, ...context];
}

/**
 * The Dockerfile OpsCrew writes for a build with a Python runtime (`app.build.pythonRuntime`),
 * rendered as adapt renders it but without looking a digest up, so with no network: design
 * refuses with it what the renderer refuses, and compares a Dockerfile in the repository with it.
 * `app` is the plan's app, or what design has of it before the plan is made; `pythonApp` is the
 * app the server runs (`servedPythonApp`).
 * @throws OpsCrewError `INVALID_INPUT` as the renderer does: no entrypoint, one that is no
 * importable `module:callable`, a Django entrypoint outside `manage.py`'s folder, or an interface
 * or framework the runtime can't serve.
 */
export function pythonRuntimeDockerfileOf(
  facts: ProjectFacts,
  app: NonNullable<DockerAssetOptions["app"]>,
  port: number,
  pythonApp: PythonServedApp | undefined,
): string {
  const rendered = renderDockerAssets(facts, {
    appPort: port,
    healthPath: "/",
    app,
    dockerfile: true,
    resolveImageDigest: () => undefined,
    ...(pythonApp === undefined ? {} : { pythonApp }),
  });
  const dockerfile = rendered.find((file) => posix.basename(file.path) === "Dockerfile");
  if (dockerfile === undefined) throw new Error("The renderer returned no Dockerfile.");
  return dockerfile.content;
}

/**
 * The Dockerfile OpsCrew writes for a build with a Ruby runtime (`app.build.rubyRuntime`), rendered
 * offline as {@link pythonRuntimeDockerfileOf} is, for the same uses: design refuses with it what
 * the renderer refuses, and compares a Dockerfile in the repository with it.
 * @throws OpsCrewError `INVALID_INPUT` as the renderer does: a framework the runtime doesn't serve,
 * a Ruby version OpsCrew has no image for, or a front end's package manager the build lacks.
 */
export function rubyRuntimeDockerfileOf(
  facts: ProjectFacts,
  app: NonNullable<DockerAssetOptions["app"]>,
  port: number,
  rubyApp: RubyBuiltApp,
): string {
  const rendered = renderDockerAssets(facts, {
    appPort: port,
    healthPath: "/",
    app,
    dockerfile: true,
    resolveImageDigest: () => undefined,
    rubyApp,
  });
  const dockerfile = rendered.find((file) => posix.basename(file.path) === "Dockerfile");
  if (dockerfile === undefined) throw new Error("The renderer returned no Dockerfile.");
  return dockerfile.content;
}

/**
 * The Dockerfile OpsCrew writes for a build with a JavaScript runtime (`app.build.jsRuntime`),
 * rendered offline as {@link pythonRuntimeDockerfileOf} is, for the same uses.
 * @throws OpsCrewError `INVALID_INPUT` as the renderer does: a static site, a package manager the
 * runtime's image lacks, or no entry file for Bun or Deno.
 */
export function jsRuntimeDockerfileOf(
  facts: ProjectFacts,
  app: NonNullable<DockerAssetOptions["app"]>,
  port: number,
  jsApp: JsBuiltApp,
): string {
  const rendered = renderDockerAssets(facts, {
    appPort: port,
    healthPath: "/",
    app,
    dockerfile: true,
    resolveImageDigest: () => undefined,
    jsApp,
  });
  const dockerfile = rendered.find((file) => posix.basename(file.path) === "Dockerfile");
  if (dockerfile === undefined) throw new Error("The renderer returned no Dockerfile.");
  return dockerfile.content;
}

/**
 * The Mix Release Dockerfile OpsCrew writes for an Elixir / Phoenix app (`app.build.runtime.language:
 * "elixir"`), rendered offline with `elixirApp` from `detectElixirRuntime` so `design` verifies
 * the Dockerfile renders cleanly before writing `plan.yaml`.
 */
export function elixirRuntimeDockerfileOf(
  facts: ProjectFacts,
  app: NonNullable<DockerAssetOptions["app"]>,
  port: number,
  elixirApp: ElixirBuiltApp | undefined,
): string {
  const rendered = renderDockerAssets(facts, {
    appPort: port,
    healthPath: "/",
    app,
    dockerfile: true,
    resolveImageDigest: () => undefined,
    ...(elixirApp === undefined ? {} : { elixirApp }),
  });
  const dockerfile = rendered.find((file) => posix.basename(file.path) === "Dockerfile");
  if (dockerfile === undefined) throw new Error("The renderer returned no Dockerfile.");
  return dockerfile.content;
}

/**
 * The hardened multi-stage Dockerfile OpsCrew writes for a Java/Kotlin, .NET, Go, or Rust app
 * (`app.build.builder: "generated-dockerfile"`, feature 088), rendered offline through the same
 * {@link compiledDockerAssetOptions} helper `adapt` uses so `design` verifies the exact artifact
 * before writing `plan.yaml`.
 */
export function compiledRuntimeDockerfileOf(
  facts: ProjectFacts,
  plan: DeployPlan,
  compiledApps: CompiledBuiltAppPayload,
): string {
  const rendered = renderDockerAssets(
    facts,
    compiledDockerAssetOptions(facts, plan, compiledApps, {
      dockerfile: true,
      resolveImageDigest: () => undefined,
    }),
  );
  const dockerfile = rendered.find((file) => posix.basename(file.path) === "Dockerfile");
  if (dockerfile === undefined) throw new Error("The renderer returned no Dockerfile.");
  return dockerfile.content;
}

/**
 * {@link pythonRuntimeDockerfileOf} for a plan whose image OpsCrew's Dockerfile builds with a
 * Python runtime, from the repository at `root` (or from `known`, what the caller has already
 * read of it); undefined for any other plan.
 */
export async function plannedPythonDockerfile(
  root: string,
  facts: ProjectFacts,
  plan: DeployPlan,
  known: Partial<PythonSources> = {},
): Promise<string | undefined> {
  const build = plan.app.build;
  if (build?.builder !== "generated-dockerfile" || build.pythonRuntime === undefined) {
    return undefined;
  }
  const web = requireWebProcess(plan, "the Dockerfile template");
  return pythonRuntimeDockerfileOf(
    facts,
    plan.app,
    web.port,
    await pythonServedApp(root, facts, build, known),
  );
}

/** The first of `names` in the app's folder or the repository root (nearest first). */
export async function findInApp(
  root: string,
  facts: ProjectFacts,
  names: readonly string[],
): Promise<string | undefined> {
  for (const folder of new Set([appDirOf(facts), "."])) {
    for (const name of names) {
      if (await exists(join(root, under(folder, name)))) return name;
    }
  }
  return undefined;
}

/**
 * Per language with a version file of its own: the file adapt adds and the other files that
 * already declare the version. The other languages declare it in their build file (`go.mod`,
 * `pom.xml`, the project file, `composer.json`).
 */
const VERSION_FILES: Partial<
  Record<RuntimeLanguage, { file: string; others: string[]; content?: (v: string) => string }>
> = {
  node: { file: ".nvmrc", others: [".node-version"] },
  python: { file: ".python-version", others: ["runtime.txt"] },
  ruby: { file: ".ruby-version", others: [] },
  rust: {
    file: "rust-toolchain.toml",
    others: ["rust-toolchain"],
    content: (version) => `[toolchain]\nchannel = "${version}"\n`,
  },
};

/**
 * The runtime version file (`.nvmrc`, `.python-version`, `.ruby-version`,
 * `rust-toolchain.toml`) in the app's folder with the version recorded in `app.build.runtime`,
 * when neither that folder nor the repository root has one (FR-1228 rule 5); undefined otherwise.
 */
export async function runtimeVersionFile(
  root: string,
  facts: ProjectFacts,
  plan: DeployPlan,
): Promise<RenderedFile | undefined> {
  const runtime = plan.app.build?.runtime;
  const kind = runtime === undefined ? undefined : VERSION_FILES[runtime.language];
  if (runtime?.version === undefined || kind === undefined) return undefined;
  if ((await findInApp(root, facts, [kind.file, ...kind.others])) !== undefined) return undefined;
  return {
    path: under(appDirOf(facts), kind.file),
    content: kind.content?.(runtime.version) ?? `${runtime.version}\n`,
    kind: "docker",
  };
}
