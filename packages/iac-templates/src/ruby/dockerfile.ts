/**
 * Feature 085's shared Ruby image (T8503): the multi-stage Dockerfile every Ruby runtime's image
 * is, given the runtime's web server ({@link RubyWebServer}; Puma and Puma behind Thruster are
 * T8504's, Falcon T8505's).
 *
 * - `base`: the pinned `ruby:<minor>-slim-trixie` ({@link RUBY_RUNTIME_IMAGES}) with the settings
 *   the build and the app share: production, and Bundler installing from `Gemfile.lock` without
 *   the development and test groups.
 * - `build`: compilers and the headers of the app's native gems (and of its database's client
 *   library), only here; the gems; for a Rails app with Bootsnap its cache, compiled into
 *   `/app/.bootsnap`, which the app reads read-only (`BOOTSNAP_READONLY`: the app's files are
 *   root's); for a Rails app on jsbundling-rails, cssbundling-rails or Vite Ruby the pinned
 *   Node.js and the front end's packages, whose private registry's token reaches that one install
 *   step only, as the BuildKit secret `NPM_TOKEN` (the plan's variable of that name marked
 *   `buildSecret: true`), never as an `ARG` or an `ENV`; and for a Rails app with an asset pipeline the assets,
 *   compiled with throwaway keys set inline on that RUN line only (Rails 7.1+'s
 *   `SECRET_KEY_BASE_DUMMY`, and {@link ASSETS_PLACEHOLDER_KEY} as `SECRET_KEY_BASE` for older
 *   Rails, which ignores the dummy), never in an `ENV` or `ARG`, so neither reaches the image: no
 *   real secret (`SECRET_KEY_BASE`, `RAILS_MASTER_KEY`, `config/master.key`) reaches the build,
 *   and `.dockerignore` keeps `*.key` out of it.
 * - the image: `base` with jemalloc (`libjemalloc2`, preloaded from one path on amd64 and arm64),
 *   the database's client library and, for a Rails app with Active Storage, libvips (its image
 *   variants), no compiler; the gems and the app from `build`, the app's files root's; Rails'
 *   `tmp/` and the folders a volume keeps the app user's, with `tmp/pids` pointing at `/tmp`, so a
 *   pid file is written also where the image's files are read-only; Bundler's home in `/tmp`
 *   (`BUNDLE_USER_HOME`), not the app user's home, which may be read-only too; the pinned tini as
 *   PID 1 and the shared entrypoint ({@link rubyEntrypointSh}), which sizes `WEB_CONCURRENCY` and
 *   starts the web server, or runs a worker's command as it is; the web server's own files and
 *   settings ({@link RubyWebServer}); YJIT on; uid 10001.
 *
 * {@link rubyDockerfile} renders it for the plan's runtime, with the runtime's web server.
 */
import { listText, OpsCrewError, orText } from "@opscrew/core";
import {
  type ProjectFacts,
  RUBY_RUNTIME_MATRIX,
  RUBY_VERSIONS,
  type RubyFramework,
  type RubyRuntime,
} from "@opscrew/plan-schema";
import { checkRubyRuntimeConfig } from "@opscrew/secops";
import { nodeDebianImage, nodeMajor, type ResolveImageDigest, tagOnlyNote } from "../docker/images";
import {
  appDirectory,
  copy,
  envLine,
  jsInstall,
  type KeptFolders,
  runAs,
  supercronic,
} from "../docker/stacks";
import {
  IMAGES,
  type PinArch,
  RUBY_RUNTIME_IMAGES,
  RUNTIME_DEFAULTS,
  type RubyMinor,
  TOOLS,
  toolDownloadUrl,
} from "../pins";
import {
  RUBY_ENTRYPOINT_PATH,
  RUBY_IMAGE_ENTRYPOINT,
  RUBY_RUNTIME_USER,
  rubyEntrypointSh,
} from "./entrypoint";
import { falconWebServer } from "./falcon";
import { pumaWebServer } from "./puma";
import { type RubySizingFields, rubySizerEnv } from "./sizer";

/**
 * What decides how the image builds the app: detection's `detectRubyRuntime` signals, passed as
 * they are (the same shape, copied since iac-templates does not depend on detect).
 */
export interface RubyBuiltApp {
  /** `rails`, or `ruby` for another Rack app. */
  framework: RubyFramework;
  /** Whether the app installs Bootsnap in production. */
  bootsnap: boolean;
  /**
   * The asset pipelines and the gems that feed them the app installs in production
   * (`detectRubyRuntime().assetPipelines`): `propshaft`, `sprockets`, `importmap`, `vite`,
   * `jsbundling`, `cssbundling`, `tailwindcss`, `dartsass`.
   */
  assetPipelines: readonly string[];
  /**
   * Whether the Rails app uses Active Storage (`config/storage.yml`): the image then has libvips,
   * which its image variants need.
   */
  activeStorage: boolean;
  /**
   * The app's npm and Yarn settings files (`.npmrc`, `.yarnrc.yml`) with a registry token written in
   * them (secops' `holdsNpmToken`), from the repository root: `.dockerignore` keeps them out of
   * `/app`. The others stay, since the front end's install reads them.
   */
  npmTokenFiles?: readonly string[];
}

/** A gem the web server's command runs, which the build checks the app's bundle has. */
export interface RubyGemRequirement {
  name: string;
  /** The oldest release that works, as `x.y.z`. */
  minimum: string;
  /** What the oldest release brings, for the build's message: plain words, no quotes. */
  why: string;
}

/** The web server a runtime's renderer gives the image. */
export interface RubyWebServer {
  /** For the Dockerfile's notes, such as "Puma with its workers". */
  title: string;
  /** Its command, word by word, as {@link rubyEntrypointSh} takes it. */
  command: readonly string[];
  /** Settings it reads, set in the image's environment after OpsCrew's others. */
  env?: Readonly<Record<string, string>>;
  /** Files it loads, written into the image root's and readable by all, after the entrypoint. */
  files?: ReadonlyArray<{ path: string; content: string }>;
  /** Debian packages its gems build against, in the build stage only. */
  buildPackages?: readonly string[];
  /** The gems it runs: the build stops, saying what to change, when the bundle lacks one. */
  gems?: readonly RubyGemRequirement[];
}

/** The `app.build` fields the image reads. */
export interface RubyImageBuild extends RubySizingFields {
  rubyRuntime: RubyRuntime;
  rubyVersion?: RubyMinor;
  rubyThreads?: number;
  rubyYjit?: boolean;
  rubyJemalloc?: boolean;
  /** The plan's runtime (`app.build.runtime`): its Ruby version when `rubyVersion` is left out. */
  runtime?: { language: string; version?: string | undefined };
}

/** What {@link rubyRuntimeDockerfile} renders the image of. */
export interface RubyImageOptions {
  build: RubyImageBuild;
  app: RubyBuiltApp;
  web: RubyWebServer;
  /** The port the server listens on. */
  port: number;
  /** The app's plan, which the Dockerfile's notes name. */
  planFile: string;
  /** The image's architecture when the plan has a cron job, for supercronic. */
  cron?: PinArch;
  kept?: KeptFolders;
  /**
   * The plan's {@link NPM_TOKEN} is a build secret: the front end's install step mounts it, so an
   * `.npmrc` or `.yarnrc.yml` that reads it reaches a private registry. A Dockerfile without that
   * step ignores it.
   */
  npmToken?: boolean;
  /** Finds the digest of a Node.js image OpsCrew has no pin for, as for the other Dockerfiles. */
  resolveImageDigest?: ResolveImageDigest;
}

/** Puma's threads per worker (`RAILS_MAX_THREADS`) when `rubyThreads` is left out: Rails' own default since 7.2. */
export const RUBY_DEFAULT_THREADS = 3;

/** Where a Rails app's Bootsnap cache is compiled at build time and read when it runs. */
const BOOTSNAP_CACHE = "/app/.bootsnap";

/**
 * Bundler's home in the image (`BUNDLE_USER_HOME`), in `/tmp`: Bundler warns on every
 * `bundle exec` when the user's home can't be written, as it can't where the image's files are
 * read-only.
 */
export const RUBY_BUNDLE_USER_HOME = "/tmp/.bundle";

/**
 * Debian trixie's libvips, which Active Storage's image variants load (ruby-vips opens
 * `libvips.so.42`); trixie names it after its 64-bit time ABI.
 */
export const RUBY_LIBVIPS_PACKAGE = "libvips42t64";

/** Where the image preloads jemalloc from, on every architecture. */
const JEMALLOC = "/usr/local/lib/libjemalloc.so.2";

/** The stage that holds the pinned tini for the build's architecture (`TARGETARCH`). */
const TINI_STAGE = "opscrew-tini";

/** The heredoc end marker of the entrypoint's `COPY`. */
const HEREDOC = "OPSCREW_EOF";

/** The asset gems whose build runs Node.js and a package manager: the bundling gems, Vite Ruby. */
const NODE_PIPELINES = ["jsbundling", "cssbundling", "vite"];

/**
 * The `SECRET_KEY_BASE` of the asset step, for Rails before 7.1, which ignores
 * `SECRET_KEY_BASE_DUMMY` and won't boot without a key: fixed, public and plainly not a secret
 * (OpsCrew's secret scan takes it for the placeholder it is), set on that RUN line only.
 */
const ASSETS_PLACEHOLDER_KEY = "opscrew-assets-precompile-placeholder";

/** The npm registry's token for private packages, the one build secret the image's build mounts. */
export const NPM_TOKEN = "NPM_TOKEN";

/**
 * What the asset step gets when only the install step has the token. jsbundling-rails,
 * cssbundling-rails and Vite Ruby install the packages again before they build, which would ask the
 * registry without it; and Yarn stops at a settings file reading a variable that isn't set, so the
 * variable holds a plain word there.
 */
const NO_SECOND_INSTALL = `${NPM_TOKEN}=unused SKIP_YARN_INSTALL=1 VITE_RUBY_SKIP_ASSETS_PRECOMPILE_INSTALL=true `;

/**
 * The Ruby minor the image is built with: `rubyVersion`, else the plan's Ruby runtime version (the
 * one the app declares), else OpsCrew's default.
 * @throws OpsCrewError `INVALID_INPUT` for a minor OpsCrew has no pinned image for.
 */
export function rubyMinor(build: Pick<RubyImageBuild, "rubyVersion" | "runtime">): RubyMinor {
  const planned =
    build.runtime?.language === "ruby"
      ? /^(\d+\.\d+)/.exec(build.runtime.version ?? "")?.[1]
      : undefined;
  const minor = build.rubyVersion ?? planned ?? RUNTIME_DEFAULTS.ruby;
  if (!(RUBY_VERSIONS as readonly string[]).includes(minor)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew builds Ruby images for Ruby ${listText(RUBY_VERSIONS)}, and this app runs Ruby ${minor}.`,
      {
        hint: `Move the app to one of those (its .ruby-version and the Gemfile's ruby line), then set app.build.rubyVersion to it, such as "${RUNTIME_DEFAULTS.ruby}".`,
      },
    );
  }
  return minor as RubyMinor;
}

/**
 * The Dockerfile of the image for the plan's Ruby runtime (module comment), from the app's facts
 * (its folder, its database services, its package manager and Node.js version) and `options`.
 * @throws OpsCrewError `INVALID_INPUT` for a framework the runtime doesn't serve
 * (`RUBY_RUNTIME_MATRIX`), a Ruby version OpsCrew has no image for ({@link rubyMinor}), or a
 * jsbundling-rails or cssbundling-rails front end built with another package manager than npm,
 * pnpm or Yarn. A plain `Error` when OpsCrew's own check (`checkRubyRuntimeConfig`) finds anything
 * in the image it wrote.
 */
export function rubyRuntimeDockerfile(facts: ProjectFacts, options: RubyImageOptions): string {
  const { build, app, web, port, planFile } = options;
  const runtime = build.rubyRuntime;
  checkFramework(runtime, app.framework);
  const minor = rubyMinor(build);
  const dir = appDirectory(facts);
  const rails = app.framework === "rails";
  const bootsnap = rails && app.bootsnap;
  const assets = rails && app.assetPipelines.length > 0;
  // Node only for an asset step that runs it: a Rack app's front end isn't built here.
  const node =
    assets && app.assetPipelines.some((p) => NODE_PIPELINES.includes(p))
      ? nodeDebianImage(nodeMajor(facts, undefined), options.resolveImageDigest)
      : undefined;
  if (node !== undefined) checkPackageManager(facts);
  const npmToken = node !== undefined && options.npmToken === true;
  const jemalloc = build.rubyJemalloc !== false;
  const db = databasePackages(facts);
  const from = (path: string) => (dir === "." ? path : `${dir}/${path}`);
  const kept = options.kept ?? {};
  const runtimePackages = [
    ...(jemalloc ? ["libjemalloc2"] : []),
    ...db.runtime,
    ...(rails && app.activeStorage ? [RUBY_LIBVIPS_PACKAGE] : []),
  ];
  const env: Record<string, string> = {
    PORT: String(port),
    BUNDLE_USER_HOME: RUBY_BUNDLE_USER_HOME,
    ...(jemalloc ? { LD_PRELOAD: JEMALLOC } : {}),
    ...(build.rubyYjit === false ? {} : { RUBY_YJIT_ENABLE: "1" }),
    ...(rails ? { RAILS_LOG_TO_STDOUT: "1", RAILS_SERVE_STATIC_FILES: "1" } : {}),
    ...(bootsnap ? { BOOTSNAP_READONLY: "1" } : {}),
    ...(RUBY_RUNTIME_MATRIX[runtime].threads
      ? { RAILS_MAX_THREADS: String(build.rubyThreads ?? RUBY_DEFAULT_THREADS) }
      : {}),
    ...rubySizerEnv(build),
    ...web.env,
  };
  const entrypoint = rubyEntrypointSh({ runtime, webCommand: web.command });
  const dockerfile = [
    `# syntax=${IMAGES.dockerfileSyntax.ref}`,
    `# Generated by OpsCrew (ruby-${rails ? "rails" : "rack"}). You own this file: edit it freely; OpsCrew only creates it`,
    "# when it is missing.",
    ...(node === undefined ? [] : tagOnlyNote(node, "COPY --from= lines")),
    `# The server: ${web.title} (rubyRuntime "${runtime}" in ${planFile}), as uid 10001 under`,
    "# tini, with the workers sized from the container's CPU and memory when it starts.",
    ...(dir === "."
      ? []
      : [`# Built from the repository root; only ${dir} is copied into the image.`]),
    "",
    "# tini, PID 1, pinned by SHA-256 for each architecture; the build downloads only its own.",
    ...(["amd64", "arm64"] as const).flatMap((arch) => [
      `FROM scratch AS ${TINI_STAGE}-${arch}`,
      `ADD --checksum=sha256:${TOOLS.tini.sha256[arch]} --chmod=755 ${toolDownloadUrl("tini", arch)} /tini`,
    ]),
    `FROM ${TINI_STAGE}-\${TARGETARCH} AS ${TINI_STAGE}`,
    "",
    `# Ruby ${minor} on Debian, with the settings the build and the app share: the gems install from`,
    "# Gemfile.lock, without the development and test groups.",
    `FROM ${RUBY_RUNTIME_IMAGES[minor].ref} AS base`,
    "WORKDIR /app",
    envLine({
      RAILS_ENV: "production",
      RACK_ENV: "production",
      BUNDLE_DEPLOYMENT: "1",
      BUNDLE_PATH: "/usr/local/bundle",
      BUNDLE_WITHOUT: "development:test",
      ...(bootsnap ? { BOOTSNAP_CACHE_DIR: BOOTSNAP_CACHE } : {}),
    }),
    "",
    "# The build: compilers and the headers the app's native gems build against stay in this stage.",
    "FROM base AS build",
    aptInstall([
      "build-essential",
      "git",
      "pkg-config",
      "libyaml-dev",
      ...db.build,
      ...(web.buildPackages ?? []),
    ]),
    "# The Gemfile, its lock and the files its `ruby file:` line may read the version from.",
    copy(
      "COPY",
      [from("Gemfile"), from("Gemfile.lock*"), from(".ruby-version*"), from(".tool-versions*")],
      "./",
    ),
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, not a JavaScript template.
    'RUN bundle install && rm -rf ~/.bundle "${BUNDLE_PATH}"/ruby/*/cache "${BUNDLE_PATH}"/ruby/*/bundler/gems/*/.git',
    ...(web.gems ?? []).map((gem) => gemCheck(runtime, gem)),
    ...(bootsnap
      ? [
          "# Bootsnap's cache of the gems and the app, which the app reads read-only (one job: QEMU's",
          "# arm64 builds hang on more, rails/bootsnap#495).",
          "RUN bundle exec bootsnap precompile -j 1 --gemfile",
        ]
      : []),
    ...(node === undefined
      ? []
      : [
          "# Node.js and npm for jsbundling-rails, cssbundling-rails and Vite Ruby, in this stage only.",
          `COPY --from=${node.ref} /usr/local/bin/node /usr/local/bin/node`,
          `COPY --from=${node.ref} /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm`,
          "RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx",
        ]),
    copy("COPY", [dir === "." ? "." : `${dir}/`], "./"),
    ...(bootsnap ? ["RUN bundle exec bootsnap precompile -j 1 app/ lib/"] : []),
    ...(node === undefined
      ? []
      : [
          "# The front end's packages, which the asset build bundles.",
          ...(npmToken
            ? [
                `# The private registry's token reaches this step only, as the BuildKit secret ${NPM_TOKEN}:`,
                "# never an ARG or an ENV.",
                `RUN --mount=type=secret,id=${NPM_TOKEN},env=${NPM_TOKEN} ${jsInstall(facts)}`,
              ]
            : [`RUN ${jsInstall(facts)}`]),
        ]),
    ...(assets
      ? [
          "# The assets, compiled with throwaway keys set on this line only: SECRET_KEY_BASE_DUMMY for",
          "# Rails 7.1 and later (the key file it may write goes after), and a fixed placeholder",
          "# SECRET_KEY_BASE for older Rails. The app's secrets are set only when the container runs.",
          `RUN SECRET_KEY_BASE_DUMMY=1 SECRET_KEY_BASE=${ASSETS_PLACEHOLDER_KEY} ${npmToken ? NO_SECOND_INSTALL : ""}bundle exec rails assets:precompile && rm -rf tmp/cache tmp/local_secret.txt${node === undefined ? "" : " node_modules"}`,
        ]
      : []),
    "",
    `# The image: Ruby and the app's gems and files, no compiler${jemalloc ? ", jemalloc as Ruby's allocator" : ""}.`,
    "FROM base",
    ...supercronic(options.cron, planFile),
    ...(runtimePackages.length === 0
      ? []
      : [
          aptInstall(
            runtimePackages,
            jemalloc
              ? [
                  `ln -s "/usr/lib/$(uname -m)-linux-gnu/libjemalloc.so.2" ${JEMALLOC}`,
                  `test -e ${JEMALLOC}`,
                ]
              : [],
          ),
        ]),
    `RUN useradd --create-home --uid 10001 app`,
    "# The gems and the app's files stay root's: the app's user reads them and writes only to /tmp,",
    `# ${rails ? "Rails' tmp/ and " : ""}its volumes.`,
    "COPY --from=build /usr/local/bundle /usr/local/bundle",
    "COPY --from=build /app /app",
    ...writableFolders(rails, keptFolders(kept)),
    `COPY --from=${TINI_STAGE} /tini /usr/local/bin/tini`,
    "# OpsCrew's entrypoint: it sizes the workers (WEB_CONCURRENCY), then starts the server; with a",
    "# command (a worker, cron, the release command) it runs that instead.",
    `COPY --chmod=755 <<'${HEREDOC}' ${RUBY_ENTRYPOINT_PATH}`,
    ...heredocBody(entrypoint),
    HEREDOC,
    // COPY's own modes (0644, folders 0755): --chmod would give the folders it makes the file's
    // mode, without the x bit the app's user needs to reach the file.
    ...(web.files ?? []).flatMap((file) => [
      `COPY <<'${HEREDOC}' ${plainFilePath(file.path)}`,
      ...heredocBody(file.content),
      HEREDOC,
    ]),
    envLine(env),
    ...runAs(RUBY_RUNTIME_USER, kept, planFile),
    `EXPOSE ${port}`,
    "STOPSIGNAL SIGTERM",
    `ENTRYPOINT [${RUBY_IMAGE_ENTRYPOINT.map((word) => JSON.stringify(word)).join(", ")}]`,
    "",
  ].join("\n");
  // The image is OpsCrew's alone, so a warning in it is as much a fault of the renderer as an error.
  const findings = checkRubyRuntimeConfig({
    framework: app.framework,
    files: [{ path: "Dockerfile", content: dockerfile }],
  });
  if (findings.length > 0) {
    throw new Error(
      [
        `OpsCrew refused the ${runtime} image it rendered for this app. This is a fault in OpsCrew, not in your app: please report it as a bug (opscrew bug-report). OpsCrew's Ruby runtime check found`,
        ...findings.map(
          (f) =>
            `- ${f.title}${f.file === undefined ? "" : ` (${f.file}${f.line === undefined ? "" : `:${f.line}`})`}: ${f.description} ${f.remediation}`,
        ),
      ].join("\n"),
    );
  }
  return dockerfile;
}

/** What {@link rubyDockerfile} renders: the image's options without the web server it picks. */
export type RubyDockerfileOptions = Omit<RubyImageOptions, "web">;

/**
 * The Dockerfile of the image for the plan's Ruby runtime (`options.build.rubyRuntime`), with that
 * runtime's web server: Puma, Puma behind Thruster ({@link pumaWebServer}) or Falcon
 * ({@link falconWebServer}).
 * @throws OpsCrewError `INVALID_INPUT` as {@link rubyRuntimeDockerfile} and {@link pumaWebServer} do.
 */
export function rubyDockerfile(facts: ProjectFacts, options: RubyDockerfileOptions): string {
  const runtime = options.build.rubyRuntime;
  const web =
    runtime === "falcon"
      ? falconWebServer(options.app.framework, options.port)
      : pumaWebServer(runtime, options.port);
  return rubyRuntimeDockerfile(facts, { ...options, web });
}

/** An absolute path a `COPY` line holds as it is. */
function plainFilePath(path: string): string {
  if (!/^\/[A-Za-z0-9_./-]+$/.test(path) || path.includes("..")) {
    throw new Error(`A file OpsCrew writes into the image can't have the path: ${path}`);
  }
  return path;
}

/** A gem's name or release that goes in the build's check as it is. */
const PLAIN_GEM = /^[A-Za-z0-9_.-]+$/;

/** Words the build's message can hold inside the check's shell and Ruby quotes. */
const PLAIN_WORDS = /^[A-Za-z0-9 _.,:;+=/*-]+$/;

/**
 * The build stage's check that the app's bundle has `gem` at `gem.minimum` or later, run right
 * after the gems install: it stops the build with what to change in the Gemfile, before anything
 * else is built.
 */
function gemCheck(runtime: RubyRuntime, gem: RubyGemRequirement): string {
  for (const word of [gem.name, gem.minimum]) {
    if (!PLAIN_GEM.test(word)) throw new Error(`A gem's name or release can't hold: ${word}`);
  }
  if (!PLAIN_WORDS.test(gem.why)) throw new Error(`A gem's reason can't hold: ${gem.why}`);
  const { name, minimum, why } = gem;
  const missing = `OpsCrew: rubyRuntime \\"${runtime}\\" runs the ${name} gem, which the app does not install; add gem \\"${name}\\" to the Gemfile, then run bundle lock.`;
  const old = `OpsCrew: ${name} #{spec.version} is installed, and OpsCrew needs ${minimum} or later for ${why}; require ${name} >= ${minimum} in the Gemfile, then run bundle update ${name}.`;
  return `RUN bundle exec ruby -e 'spec = Gem.loaded_specs["${name}"]; abort "${missing}" if spec.nil?; abort "${old}" if spec.version < Gem::Version.new("${minimum}")'`;
}

/** Refuses a framework `runtime`'s {@link RUBY_RUNTIME_MATRIX} row leaves out. */
function checkFramework(runtime: RubyRuntime, framework: RubyFramework): void {
  const frameworks: readonly RubyFramework[] = RUBY_RUNTIME_MATRIX[runtime].frameworks;
  if (frameworks.includes(framework)) return;
  const others = (Object.keys(RUBY_RUNTIME_MATRIX) as RubyRuntime[]).filter((other) => {
    const served: readonly RubyFramework[] = RUBY_RUNTIME_MATRIX[other].frameworks;
    return served.includes(framework);
  });
  throw new OpsCrewError(
    "INVALID_INPUT",
    `rubyRuntime "${runtime}" can't serve this app: it serves only ${orText(frameworks.map((f) => (f === "rails" ? "Rails" : "Rack")))} apps.`,
    { hint: `Set rubyRuntime to ${orText(others.map((other) => `"${other}"`))}.` },
  );
}

/** Refuses a front end the build has no package manager for: it has Node.js and npm only. */
function checkPackageManager(facts: ProjectFacts): void {
  const pm = facts.packageManager;
  if (pm === "npm" || pm === "pnpm" || pm === "yarn") return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew's Ruby images build jsbundling-rails, cssbundling-rails and Vite Ruby front ends with npm, pnpm or Yarn, and this app uses ${pm}.`,
    {
      hint: "Build the front end with npm, pnpm or Yarn (set packageManager in package.json), or build the image with your own Dockerfile.",
    },
  );
}

/**
 * The Debian packages of the app's database client for its gems: the headers `pg` and `mysql2`
 * build against, in the build stage, and the library they load, in the image.
 */
function databasePackages(facts: ProjectFacts): { build: string[]; runtime: string[] } {
  const kinds = new Set(facts.services.map((service) => service.kind));
  const mysql = kinds.has("mysql") || kinds.has("mariadb");
  return {
    build: [
      ...(kinds.has("postgres") ? ["libpq-dev"] : []),
      ...(mysql ? ["default-libmysqlclient-dev"] : []),
    ],
    runtime: [...(kinds.has("postgres") ? ["libpq5"] : []), ...(mysql ? ["libmariadb3"] : [])],
  };
}

/**
 * The image's step that makes the folders the app's user writes: Rails' `tmp/` (with `tmp/pids`
 * pointing at `/tmp`, so the server's pid file is written also where the image's files are
 * read-only) and the folders volumes keep. None for a Rack app without volumes.
 */
function writableFolders(rails: boolean, kept: readonly string[]): string[] {
  if (!rails && kept.length === 0) return [];
  const made = [...(rails ? ["tmp/cache", "tmp/sockets"] : []), ...kept].join(" ");
  const owned = [...(rails ? ["tmp"] : []), ...kept].join(" ");
  const steps = rails
    ? ["rm -rf tmp/pids", `mkdir -p ${made}`, "ln -s /tmp tmp/pids"]
    : [`mkdir -p ${made}`];
  return [
    ...(rails
      ? ["# tmp/pids is /tmp: the server's pid file is written also on a read-only root."]
      : []),
    `RUN ${[...steps, `chown -R ${RUBY_RUNTIME_USER} ${owned}`].join(" && ")}`,
  ];
}

/** The folders a volume keeps (SQLite's, the kept folder, the named volumes), sorted. */
function keptFolders(kept: KeptFolders): string[] {
  return [kept.sqlite, kept.files, ...(kept.volumes ?? []).map((volume) => volume.folder)]
    .filter((folder): folder is string => folder !== undefined)
    .sort();
}

/** One `RUN` installing `packages` with apt, then `after`, leaving no package lists behind. */
function aptInstall(packages: readonly string[], after: readonly string[] = []): string {
  return [
    `RUN apt-get update && apt-get install -y --no-install-recommends ${packages.join(" ")}`,
    ...after,
    "rm -rf /var/lib/apt/lists/*",
  ].join(" && ");
}

/**
 * `content`'s lines for a heredoc (the entrypoint, a web server's file), which can't hold its end
 * marker, nor a line a reader of the Dockerfile would take for a `FROM`.
 */
function heredocBody(content: string): string[] {
  const lines = content.trimEnd().split("\n");
  for (const line of lines) {
    if (line === HEREDOC || /^\s*from\s/i.test(line)) {
      throw new Error(
        `A file OpsCrew writes into the image has a line a Dockerfile heredoc can't hold: ${line}`,
      );
    }
  }
  return lines;
}
