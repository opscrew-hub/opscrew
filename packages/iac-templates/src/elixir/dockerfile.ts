/**
 * Feature 087's hardened Elixir / Phoenix Mix Release Dockerfile renderer (T8704).
 *
 * Multi-stage build:
 * - `opscrew-tini`: pinned static `tini` per `TARGETARCH` (`amd64`/`arm64`), verified by SHA-256,
 *   so PID 1 reaps zombies and forwards `SIGTERM` cleanly to `beam.smp` (`init:stop/0` drain).
 * - `build`: pinned `hexpm/elixir` Debian Bookworm slim image matching `(elixirVersion, otpVersion)`
 *   (`ELIXIR_RUNTIME_IMAGES`), compiles deps and release with `MIX_ENV=prod`, runs
 *   `mix assets.deploy` when declared, and deletes `releases/COOKIE` in the build stage so zero
 *   generated cookie bytes ever enter any runtime image layer (Constitution IV).
 * - runtime stage: pinned `debian:bookworm-slim` (`ELIXIR_RUNTIME_BASE`) with only minimal C/TLS
 *   runtime libs (`libstdc++6`, `openssl`, `libncurses6`, `locales`, `ca-certificates`), zero
 *   compilers or Mix/Elixir build tools, non-root `uid 10001` (`10001:10001`), read-only rootfs
 *   compatible (`RELEASE_TMP=/tmp/elixir`, `ERL_CRASH_DUMP=/dev/null`), `RELEASE_DISTRIBUTION=none`
 *   and `ERL_EPMD_ADDRESS=127.0.0.1` by default, and `PHX_SERVER=true` for Phoenix apps.
 */
import { listText, OpsCrewError, orText } from "@opscrew/core";
import { ELIXIR_OTP_COMPAT, ELIXIR_VERSIONS, type ProjectFacts } from "@opscrew/plan-schema";
import {
  appDirectory,
  copy,
  envLine,
  type KeptFolders,
  runAs,
  supercronic,
} from "../docker/stacks";
import {
  ELIXIR_DEFAULT_OTP,
  ELIXIR_RUNTIME_BASE,
  type ElixirMinor,
  elixirBuilderImage,
  IMAGES,
  type OtpMajor,
  type PinArch,
  RUNTIME_DEFAULTS,
  TOOLS,
  toolDownloadUrl,
} from "../pins";

/** HTTP server adapter for Phoenix or Plug applications (feature 087). */
export type ElixirHttpServer = "bandit" | "plug_cowboy";

/** Asset build tools declared in a Phoenix/Elixir app (feature 087). */
export type ElixirAssetTool = "esbuild" | "tailwind";

/** The user (`uid:gid`) OpsCrew's Elixir Mix Release images run as. */
export const ELIXIR_RUNTIME_USER = "10001:10001";

/**
 * The app's `/tmp` mount on an Elixir Mix Release image: in memory, open only to
 * {@link ELIXIR_RUNTIME_USER}, off the read-only rootfs. `RELEASE_TMP` lives underneath it.
 */
export const ELIXIR_TMPFS = "/tmp:mode=0700,uid=10001,gid=10001";

/** Where Mix Release writes runtime temp files (`sys.config`, `vm.args`, pipes) on read-only rootfs. */
export const ELIXIR_RELEASE_TMP = "/tmp/elixir";

/**
 * Extra seconds Docker's `stop_grace_period` adds beyond `deploy.drainSeconds`, giving the BEAM
 * supervision tree (`init:stop/0`) time to finish draining in-flight HTTP requests and tear down
 * Ecto/OTP workers cleanly before `SIGKILL`.
 */
export const ELIXIR_STOP_BUFFER_SECONDS = 10;

/** Default HTTP port for Phoenix / Plug applications. */
export const ELIXIR_DEFAULT_PORT = 4000;

/**
 * How long Docker waits after `SIGTERM` before `SIGKILL` (`stop_grace_period`) for an Elixir app:
 * `drainSeconds + ELIXIR_STOP_BUFFER_SECONDS`.
 */
export function elixirStopGraceSeconds(drainSeconds: number): number {
  return drainSeconds + ELIXIR_STOP_BUFFER_SECONDS;
}

/**
 * What decides how the Mix Release image builds and runs the app: matches `ElixirRuntimeSignals`
 * from `@opscrew/detect` (redeclared here because `@opscrew/iac-templates` does not depend on
 * `@opscrew/detect`).
 */
export interface ElixirBuiltApp {
  /** OTP application name (`app: :<name>` in `mix.exs`); the release binary is `bin/<appName>`. */
  appName: string;
  /** True when `phoenix` is a production dependency (sets `PHX_SERVER=true`). */
  phoenix: boolean;
  /** True when `phoenix_live_view` is a production dependency. */
  liveView?: boolean;
  /** Production HTTP server adapter: `bandit` or `plug_cowboy`. */
  httpServer?: ElixirHttpServer;
  /** True when `ecto_sql` is a production dependency. */
  ectoSql?: boolean;
  /** Release migration module (e.g. `DemoApp.Release`) when `release.ex` defines `migrate`. */
  releaseModule?: string;
  /** True when `mix.exs` defines an `"assets.deploy"` alias. */
  hasAssetsDeploy?: boolean;
  /** Asset build tools declared in `mix.exs` / `mix.lock`. */
  assetTools?: readonly ElixirAssetTool[];
  /**
   * True when `config/config.exs` exists for early compile-time config layer caching.
   * Defaults to `phoenix` (Phoenix apps always have `config/config.exs`; minimal Plug apps may not).
   */
  hasConfig?: boolean;
  /**
   * Opt-in Erlang distribution clustering. Defaults to `false` (`RELEASE_DISTRIBUTION=none`).
   * Even when enabled, `releases/COOKIE` is still deleted at build time so no baked cookie ever
   * enters image layers; `RELEASE_COOKIE` must be provided at runtime via OpsCrew's secret store.
   */
  clustering?: boolean;
}

/** The `app.build` fields the Elixir Mix Release image reads. */
export interface ElixirImageBuild {
  elixirVersion?: ElixirMinor;
  otpVersion?: OtpMajor;
  /** The plan's runtime (`app.build.runtime`): fallback Elixir version when `elixirVersion` is omitted. */
  runtime?: { language: string; version?: string | undefined };
}

/** Options for rendering a hardened Elixir Mix Release Dockerfile. */
export interface ElixirImageOptions {
  build?: ElixirImageBuild;
  app: ElixirBuiltApp;
  /** HTTP port the app listens on inside the container. */
  port: number;
  /** Plan path referenced in Dockerfile comments (e.g. `opscrew/plan.yaml`). */
  planFile: string;
  /** Explicit release command override (otherwise derived from `app.ectoSql` + `app.releaseModule`). */
  releaseCommand?: string;
  /** Target CPU architecture when the plan has enabled cron jobs (installs pinned supercronic). */
  cron?: PinArch;
  /** Persistent folders mounted as volumes (created and owned by uid 10001). */
  kept?: KeptFolders;
}

/** Valid OTP application / Mix release binary name. */
const OTP_APP_NAME = /^[a-z][a-z0-9_]*$/;

/** Valid Elixir module name (e.g. `DemoApp.Release`). */
const ELIXIR_MODULE_NAME = /^[A-Z][A-Za-z0-9_]*(?:\.[A-Z][A-Za-z0-9_]*)*$/;

/** Stage holding the pinned `tini` binary for `TARGETARCH`. */
const TINI_STAGE = "opscrew-tini";

/**
 * Validates and returns the OTP app name.
 * @throws OpsCrewError `INVALID_INPUT` if the name is not a valid OTP atom (`[a-z][a-z0-9_]*`).
 */
export function validateElixirAppName(appName: string): string {
  if (!OTP_APP_NAME.test(appName)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid Elixir OTP application name "${appName}": expected lowercase letters, digits and underscores starting with a letter.`,
      {
        hint: "Check `app: :<name>` in mix.exs and re-run `opscrew analyze`.",
      },
    );
  }
  return appName;
}

/**
 * Builds the OpsCrew Ecto release migration hook (`bin/<app> eval "<App>.Release.migrate"`) when
 * `ectoSql` is true and `releaseModule` is known; otherwise returns `undefined`.
 */
export function elixirReleaseCommand(
  app: Pick<ElixirBuiltApp, "appName" | "ectoSql" | "releaseModule">,
): string | undefined {
  if (!app.ectoSql || app.releaseModule === undefined) return undefined;
  const appName = validateElixirAppName(app.appName);
  if (!ELIXIR_MODULE_NAME.test(app.releaseModule)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid Elixir release module name "${app.releaseModule}".`,
      {
        hint: "Use a standard Elixir module name such as MyApp.Release.",
      },
    );
  }
  return `bin/${appName} eval "${app.releaseModule}.migrate"`;
}

/**
 * Resolves the `(elixir, otp)` pair for the Mix Release builder image.
 *
 * Precedence for Elixir minor:
 * 1. `build.elixirVersion` (explicit override always wins over `runtime.version`)
 * 2. `build.runtime.version` when `build.runtime.language === "elixir"`
 * 3. `RUNTIME_DEFAULTS.elixir` (`"1.18"`)
 *
 * Precedence for Erlang/OTP major:
 * 1. `build.otpVersion`
 * 2. `ELIXIR_DEFAULT_OTP[elixir]`
 *
 * @throws OpsCrewError `INVALID_INPUT` for unsupported Elixir versions or incompatible Elixir/OTP pairs.
 */
export function resolveElixirVersions(build?: ElixirImageBuild): {
  elixir: ElixirMinor;
  otp: OtpMajor;
} {
  const planned =
    build?.runtime?.language === "elixir"
      ? /^(\d+\.\d+)/.exec(build.runtime.version ?? "")?.[1]
      : undefined;
  const elixir = build?.elixirVersion ?? planned ?? RUNTIME_DEFAULTS.elixir;
  if (!(ELIXIR_VERSIONS as readonly string[]).includes(elixir)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew builds Elixir Mix Release images for Elixir ${listText(ELIXIR_VERSIONS)}, and this app requests Elixir ${elixir}.`,
      {
        hint: `Set app.build.elixirVersion to ${orText(ELIXIR_VERSIONS.map((v) => `"${v}"`))}, or build the image with your own Dockerfile.`,
      },
    );
  }
  const elixirMinor = elixir as ElixirMinor;
  const otp = build?.otpVersion ?? ELIXIR_DEFAULT_OTP[elixirMinor];
  const compatible = ELIXIR_OTP_COMPAT[elixirMinor];
  if (!compatible.includes(otp)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Elixir ${elixirMinor} is not compatible with Erlang/OTP ${otp} (supported OTP versions: ${listText(compatible)}).`,
      {
        hint: `Set app.build.otpVersion to ${orText(compatible.map((v) => `"${v}"`))}, or upgrade app.build.elixirVersion.`,
      },
    );
  }
  return { elixir: elixirMinor, otp };
}

/**
 * Derives a fallback {@link ElixirBuiltApp} from {@link ProjectFacts} when callers do not pass
 * explicit `detectElixirRuntime` signals.
 */
export function elixirAppFromFacts(facts: ProjectFacts): ElixirBuiltApp {
  const releaseCmd = facts.build.releaseCommand;
  const cmdApp = releaseCmd ? /\bbin\/([a-z][a-z0-9_]*)\s+eval\b/.exec(releaseCmd)?.[1] : undefined;
  const cmdModule = releaseCmd
    ? /\beval\s+["']([A-Z][A-Za-z0-9_.]*)\.migrate["']/.exec(releaseCmd)?.[1]
    : undefined;
  const sanitizedName = facts.name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+/, "");
  const fallbackName = /^[a-z]/.test(sanitizedName)
    ? sanitizedName
    : `app_${sanitizedName || "release"}`;
  const appName = cmdApp ?? fallbackName;
  const phoenix = facts.frameworks.some((f) => f.name === "phoenix");
  const ectoSql =
    cmdModule !== undefined ||
    facts.services.some(
      (s) =>
        s.kind === "postgres" || s.kind === "mysql" || s.kind === "mariadb" || s.kind === "sqlite",
    );
  return {
    appName,
    phoenix,
    ectoSql,
    ...(cmdModule !== undefined ? { releaseModule: cmdModule } : {}),
  };
}

/**
 * Renders the hardened multi-stage Mix Release Dockerfile for an Elixir / Phoenix application.
 */
export function elixirDockerfile(facts: ProjectFacts, options: ElixirImageOptions): string {
  const { build, app, port, planFile } = options;
  const appName = validateElixirAppName(app.appName);
  const { elixir, otp } = resolveElixirVersions(build);
  const builderPin = elixirBuilderImage(elixir, otp);
  if (builderPin === undefined) {
    throw new OpsCrewError(
      "INTERNAL",
      `Missing pinned hexpm/elixir image for Elixir ${elixir} / OTP ${otp}.`,
    );
  }

  const dir = appDirectory(facts);
  const from = (path: string) => (dir === "." ? path : `${dir}/${path}`);
  const hasConfig = app.hasConfig ?? app.phoenix;
  const hasAssetsDeploy = app.hasAssetsDeploy === true;
  const clustering = app.clustering === true;
  const kept = options.kept ?? {};
  const keptDirs = keptFolders(kept);
  const releaseCmd = options.releaseCommand ?? elixirReleaseCommand(app);
  const kind = app.phoenix ? "elixir-phoenix" : "elixir-plug";
  const serverNote =
    app.httpServer === "bandit"
      ? "Bandit"
      : app.httpServer === "plug_cowboy"
        ? "Plug.Cowboy"
        : app.phoenix
          ? "Phoenix"
          : "Plug";

  const runtimeEnv: Record<string, string> = {
    MIX_ENV: "prod",
    PORT: String(port),
    ...(app.phoenix ? { PHX_SERVER: "true" } : {}),
    RELEASE_TMP: ELIXIR_RELEASE_TMP,
    ...(clustering ? {} : { RELEASE_DISTRIBUTION: "none" }),
    ERL_EPMD_ADDRESS: "127.0.0.1",
    ERL_CRASH_DUMP: "/dev/null",
  };

  const releaseNoteLines =
    releaseCmd !== undefined
      ? [
          `# The OpsCrew deploy runs Ecto migrations (app.releaseCommand in ${planFile}) before switching traffic:`,
          `#   ${releaseCmd}`,
        ]
      : app.ectoSql
        ? [
            `# Run Ecto migrations via a release module (for example \`bin/${appName} eval "${pascalCase(appName)}.Release.migrate"\`).`,
          ]
        : [];

  return [
    `# syntax=${IMAGES.dockerfileSyntax.ref}`,
    `# Generated by OpsCrew (${kind}). You own this file: edit it freely; OpsCrew only creates it`,
    "# when it is missing.",
    `# Multi-stage Mix Release (${serverNote}): Elixir ${elixir} / Erlang/OTP ${otp} builder -> slim Debian`,
    `# Bookworm runtime as uid 10001 under tini, read-only rootfs with RELEASE_TMP=${ELIXIR_RELEASE_TMP},`,
    clustering
      ? "# Erlang distribution opt-in (releases/COOKIE deleted; supply RELEASE_COOKIE at runtime)."
      : "# RELEASE_DISTRIBUTION=none, loopback EPMD, and releases/COOKIE deleted at build time.",
    ...(dir === "."
      ? []
      : [`# Built from the repository root; only ${dir} is copied into the image.`]),
    "",
    "# tini, PID 1, pinned by SHA-256 for each architecture; forwards SIGTERM to BEAM for graceful drain.",
    ...(["amd64", "arm64"] as const).flatMap((arch) => [
      `FROM scratch AS ${TINI_STAGE}-${arch}`,
      `ADD --checksum=sha256:${TOOLS.tini.sha256[arch]} --chmod=755 ${toolDownloadUrl("tini", arch)} /tini`,
    ]),
    `FROM ${TINI_STAGE}-\${TARGETARCH} AS ${TINI_STAGE}`,
    "",
    `# Build stage: Elixir ${elixir} / Erlang/OTP ${otp} on Debian Bookworm slim (compilers stay here).`,
    `FROM ${builderPin.ref} AS build`,
    "RUN apt-get update -y && apt-get install -y --no-install-recommends build-essential git ca-certificates && rm -rf /var/lib/apt/lists/*",
    "WORKDIR /app",
    "RUN mix local.hex --force && mix local.rebar --force",
    "ENV MIX_ENV=prod",
    copy("COPY", [from("mix.exs"), from("mix.lock*")], "./"),
    "RUN mix deps.get --only prod",
    ...(hasConfig
      ? [
          "RUN mkdir -p config",
          copy("COPY", [from("config/config.exs"), from("config/prod.exs*")], "config/"),
        ]
      : []),
    "RUN mix deps.compile",
    copy("COPY", [dir === "." ? "." : `${dir}/`], "./"),
    ...(hasAssetsDeploy
      ? ["RUN mkdir -p priv && mix compile", "RUN mix assets.deploy"]
      : ["RUN mix compile"]),
    "# Assemble the self-contained Mix Release, strip generated releases/COOKIE so no secret enters",
    "# any runtime image layer (Constitution IV), and patch bin/<app> so RELEASE_DISTRIBUTION=none",
    "# boots without reading releases/COOKIE while opt-in clustering requires runtime RELEASE_COOKIE.",
    `RUN mix release && rm -f _build/prod/rel/${appName}/releases/COOKIE && find _build/prod/rel -name COOKIE -delete && sed -i 's|^\\(export \\)\\?RELEASE_COOKIE="\${RELEASE_COOKIE:-"$(cat "$RELEASE_ROOT/releases/COOKIE")"}"$|if [ "\${RELEASE_DISTRIBUTION:-none}" != "none" ] \\&\\& [ -z "\${RELEASE_COOKIE:-}" ]; then echo "ERROR: RELEASE_COOKIE must be set at runtime when RELEASE_DISTRIBUTION is enabled." >\\&2; exit 1; fi|' _build/prod/rel/${appName}/bin/${appName} && sed -i 's|--cookie "$RELEASE_COOKIE"|\${RELEASE_COOKIE:+--cookie} \${RELEASE_COOKIE:+"$RELEASE_COOKIE"}|g' _build/prod/rel/${appName}/bin/${appName} && if grep -q 'releases/COOKIE' _build/prod/rel/${appName}/bin/${appName}; then echo "Could not patch RELEASE_COOKIE in bin/${appName} (custom rel/ overlay?)" >&2; exit 1; fi && sh -n _build/prod/rel/${appName}/bin/${appName} && test -x _build/prod/rel/${appName}/bin/${appName}`,
    "",
    "# Runtime stage: slim Debian Bookworm with only minimal C/TLS/locale libs, no Mix or compilers.",
    `FROM ${ELIXIR_RUNTIME_BASE.ref}`,
    "RUN apt-get update -y && apt-get install -y --no-install-recommends libstdc++6 openssl libncurses6 locales ca-certificates && sed -i '/en_US.UTF-8/s/^# //g' /etc/locale.gen && locale-gen && rm -rf /var/lib/apt/lists/*",
    "ENV LANG=en_US.UTF-8 LANGUAGE=en_US:en LC_ALL=en_US.UTF-8",
    ...supercronic(options.cron, planFile),
    "WORKDIR /app",
    "RUN groupadd --gid 10001 app && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin app",
    "# Release files stay root-owned and immutable; BEAM writes runtime state only to RELEASE_TMP (/tmp/elixir).",
    `COPY --from=build /app/_build/prod/rel/${appName} ./`,
    `COPY --from=${TINI_STAGE} /tini /usr/local/bin/tini`,
    ...(keptDirs.length === 0
      ? []
      : [
          `RUN mkdir -p ${keptDirs.join(" ")} && chown -R ${ELIXIR_RUNTIME_USER} ${keptDirs.join(" ")}`,
        ]),
    envLine(runtimeEnv),
    ...runAs(ELIXIR_RUNTIME_USER, kept, planFile),
    `EXPOSE ${port}`,
    "STOPSIGNAL SIGTERM",
    ...releaseNoteLines,
    'ENTRYPOINT ["/usr/local/bin/tini", "--"]',
    `CMD ["/app/bin/${appName}", "start"]`,
    "",
  ].join("\n");
}

/** Converts an OTP `snake_case` app name into `PascalCase` for human-readable comments. */
function pascalCase(name: string): string {
  return name
    .split("_")
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join("");
}

/** Persistent volume folders, sorted. */
function keptFolders(kept: KeptFolders): string[] {
  return [kept.sqlite, kept.files, ...(kept.volumes ?? []).map((volume) => volume.folder)]
    .filter((folder): folder is string => folder !== undefined)
    .sort();
}
