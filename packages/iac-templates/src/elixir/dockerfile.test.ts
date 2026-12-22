// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell variables in the rendered Dockerfile, not JavaScript.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ELIXIR_OTP_COMPAT, ELIXIR_VERSIONS, type ProjectFacts } from "@opscrew/plan-schema";
import { checkElixirRuntimeConfig, createSecretsScanner, scanDockerfile } from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { dockerignore, imageReleaseCommand, renderDockerAssets } from "../docker";
import {
  ELIXIR_DEFAULT_OTP,
  ELIXIR_RUNTIME_BASE,
  elixirBuilderImage,
  IMAGES,
  TOOLS,
  toolDownloadUrl,
} from "../pins";
import {
  ELIXIR_RELEASE_TMP,
  ELIXIR_RUNTIME_USER,
  type ElixirBuiltApp,
  type ElixirImageBuild,
  type ElixirImageOptions,
  elixirDockerfile,
  elixirReleaseCommand,
  resolveElixirVersions,
  validateElixirAppName,
} from "./dockerfile";

function facts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return {
    name: "demo-phoenix",
    languages: ["elixir"],
    packageManager: "none",
    frameworks: [{ name: "phoenix", path: "." }],
    appKind: "fullstack",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: { elixir: "1.18" },
    envVars: [],
    services: [{ kind: "postgres", evidence: ["mix.exs: ecto_sql"] }],
    docker: {},
    monorepo: false,
    appDir: ".",
    git: {},
    port: 4000,
    ...overrides,
  };
}

const PHOENIX_BANDIT: ElixirBuiltApp = {
  appName: "demo_phoenix",
  phoenix: true,
  liveView: true,
  httpServer: "bandit",
  ectoSql: true,
  releaseModule: "DemoPhoenix.Release",
  hasAssetsDeploy: true,
  assetTools: ["esbuild", "tailwind"],
};

const PLUG_COWBOY: ElixirBuiltApp = {
  appName: "demo_plug",
  phoenix: false,
  httpServer: "plug_cowboy",
  ectoSql: false,
  hasAssetsDeploy: false,
};

function render(
  options: Partial<Omit<ElixirImageOptions, "build">> & { build?: ElixirImageBuild } = {},
  f: ProjectFacts = facts(),
): string {
  return elixirDockerfile(f, {
    app: PHOENIX_BANDIT,
    port: 4000,
    planFile: "opscrew/plan.yaml",
    ...options,
  });
}

/** The Dockerfile's stages by `AS <name>` (the final unnamed stage as `runtime`). */
function stages(dockerfile: string): Record<string, string> {
  const out: Record<string, string> = {};
  const parts = dockerfile.split(/^(?=FROM )/m).slice(1);
  for (const part of parts) {
    const name = /^FROM \S+ AS (\S+)/.exec(part)?.[1] ?? "runtime";
    out[name] = part;
  }
  return out;
}

describe("resolveElixirVersions", () => {
  it("gives app.build.elixirVersion precedence over runtime.version", () => {
    expect(
      resolveElixirVersions({
        elixirVersion: "1.19",
        runtime: { language: "elixir", version: "1.17.3" },
      }),
    ).toEqual({ elixir: "1.19", otp: ELIXIR_DEFAULT_OTP["1.19"] });

    expect(
      resolveElixirVersions({
        elixirVersion: "1.18",
        otpVersion: "28",
        runtime: { language: "elixir", version: "1.17" },
      }),
    ).toEqual({ elixir: "1.18", otp: "28" });
  });

  it("falls back to runtime.version when elixirVersion is omitted, then to RUNTIME_DEFAULTS.elixir", () => {
    expect(resolveElixirVersions({ runtime: { language: "elixir", version: "1.17.3" } })).toEqual({
      elixir: "1.17",
      otp: "27",
    });
    expect(resolveElixirVersions({ runtime: { language: "node", version: "24" } })).toEqual({
      elixir: "1.18",
      otp: "27",
    });
    expect(resolveElixirVersions(undefined)).toEqual({ elixir: "1.18", otp: "27" });
  });

  it("selects an Elixir 1.18.4+ pinned image for Elixir 1.18 + OTP 28", () => {
    const { elixir, otp } = resolveElixirVersions({ elixirVersion: "1.18", otpVersion: "28" });
    const pin = elixirBuilderImage(elixir, otp);
    expect(pin).toBeDefined();
    const match = /hexpm\/elixir:1\.18\.(\d+)-erlang-28\./.exec(pin?.ref ?? "");
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBeGreaterThanOrEqual(4);
  });

  it("rejects unsupported Elixir versions and incompatible Elixir/OTP pairs", () => {
    expect(() =>
      resolveElixirVersions({ runtime: { language: "elixir", version: "1.15.7" } }),
    ).toThrow(/1\.17, 1\.18 and 1\.19/);
    expect(() => resolveElixirVersions({ elixirVersion: "1.17", otpVersion: "28" })).toThrow(
      /not compatible with Erlang\/OTP 28/,
    );
  });
});

describe("validateElixirAppName and elixirReleaseCommand", () => {
  it("validates OTP app names and builds the Ecto release migration hook", () => {
    expect(validateElixirAppName("demo_phoenix")).toBe("demo_phoenix");
    expect(() => validateElixirAppName("DemoPhoenix")).toThrow(/Invalid Elixir OTP/);
    expect(() => validateElixirAppName("app; rm -rf /")).toThrow(/Invalid Elixir OTP/);

    expect(elixirReleaseCommand(PHOENIX_BANDIT)).toBe(
      'bin/demo_phoenix eval "DemoPhoenix.Release.migrate"',
    );
    expect(elixirReleaseCommand(PLUG_COWBOY)).toBeUndefined();
    expect(elixirReleaseCommand({ appName: "demo", ectoSql: true })).toBeUndefined();
    expect(() =>
      elixirReleaseCommand({ appName: "demo", ectoSql: true, releaseModule: "Bad;Module" }),
    ).toThrow(/Invalid Elixir release module/);
  });
});

describe("elixirDockerfile", () => {
  it("renders a hardened multi-stage Mix Release Dockerfile for Phoenix (Bandit + Ecto + assets)", () => {
    const dockerfile = render();
    const s = stages(dockerfile);

    // Syntax + pinned multi-arch tini
    expect(dockerfile).toContain(`# syntax=${IMAGES.dockerfileSyntax.ref}`);
    expect(dockerfile).toContain(
      `ADD --checksum=sha256:${TOOLS.tini.sha256.amd64} --chmod=755 ${toolDownloadUrl("tini", "amd64")} /tini`,
    );
    expect(dockerfile).toContain(
      `ADD --checksum=sha256:${TOOLS.tini.sha256.arm64} --chmod=755 ${toolDownloadUrl("tini", "arm64")} /tini`,
    );

    // Build stage: pinned hexpm/elixir, MIX_ENV=prod, deps, compile, assets.deploy, mix release + COOKIE stripped
    const expectedBuilder = elixirBuilderImage("1.18", "27")?.ref as string;
    expect(s.build).toContain(`FROM ${expectedBuilder} AS build`);
    expect(s.build).toContain("ENV MIX_ENV=prod");
    expect(s.build).toContain("COPY mix.exs mix.lock* ./");
    expect(s.build).toContain("RUN mix deps.get --only prod");
    expect(s.build).toContain("COPY config/config.exs config/prod.exs* config/");
    expect(s.build).toContain("RUN mix deps.compile");
    expect(s.build).toContain("RUN mkdir -p priv && mix compile");
    expect(s.build).toContain("RUN mix assets.deploy");
    expect(s.build).toContain(
      "RUN mix release && rm -f _build/prod/rel/demo_phoenix/releases/COOKIE",
    );
    expect(s.build).toContain("find _build/prod/rel -name COOKIE -delete");
    expect(s.build).toContain("s|^\\(export \\)\\?RELEASE_COOKIE=");
    expect(s.build).toContain(
      "Could not patch RELEASE_COOKIE in bin/demo_phoenix (custom rel/ overlay?)",
    );
    expect(s.build).toContain("sh -n _build/prod/rel/demo_phoenix/bin/demo_phoenix");
    expect(s.build).toContain("test -x _build/prod/rel/demo_phoenix/bin/demo_phoenix");

    // Runtime stage: pinned debian:bookworm-slim, minimal libs, uid 10001, hardened BEAM env, tini + release start
    expect(s.runtime).toContain(`FROM ${ELIXIR_RUNTIME_BASE.ref}`);
    expect(s.runtime).toContain("libstdc++6 openssl libncurses6 locales ca-certificates");
    expect(s.runtime).not.toContain("build-essential");
    expect(s.runtime).not.toContain("mix local.hex");
    expect(s.runtime).toContain("groupadd --gid 10001 app && useradd --uid 10001 --gid 10001");
    expect(s.runtime).toContain("COPY --from=build /app/_build/prod/rel/demo_phoenix ./");
    expect(s.runtime).toContain("COPY --from=opscrew-tini /tini /usr/local/bin/tini");
    expect(s.runtime).toContain(`RELEASE_TMP=${ELIXIR_RELEASE_TMP}`);
    expect(s.runtime).toContain("RELEASE_DISTRIBUTION=none");
    expect(s.runtime).toContain("ERL_EPMD_ADDRESS=127.0.0.1");
    expect(s.runtime).toContain("ERL_CRASH_DUMP=/dev/null");
    expect(s.runtime).toContain("PHX_SERVER=true");
    expect(s.runtime).toContain("PORT=4000");
    expect(s.runtime).toContain(`USER ${ELIXIR_RUNTIME_USER}`);
    expect(s.runtime).toContain("EXPOSE 4000");
    expect(s.runtime).toContain("STOPSIGNAL SIGTERM");
    expect(s.runtime).toContain('bin/demo_phoenix eval "DemoPhoenix.Release.migrate"');
    expect(s.runtime).toContain('ENTRYPOINT ["/usr/local/bin/tini", "--"]');
    expect(s.runtime).toContain('CMD ["/app/bin/demo_phoenix", "start"]');
  });

  it("renders a minimal hardened Mix Release Dockerfile for plain Plug (Cowboy) without config or assets", () => {
    const plugFacts = facts({
      name: "demo-plug",
      frameworks: [],
      appKind: "api",
      services: [],
    });
    const dockerfile = render({ app: PLUG_COWBOY, port: 8080 }, plugFacts);
    const s = stages(dockerfile);

    expect(dockerfile).toContain("Generated by OpsCrew (elixir-plug)");
    expect(s.build).not.toContain("COPY config/config.exs");
    expect(s.build).not.toContain("mix assets.deploy");
    expect(s.build).toContain("rm -f _build/prod/rel/demo_plug/releases/COOKIE");
    expect(s.runtime).not.toContain("PHX_SERVER=true");
    expect(s.runtime).toContain("PORT=8080");
    expect(s.runtime).toContain("RELEASE_DISTRIBUTION=none");
    expect(s.runtime).toContain("ERL_EPMD_ADDRESS=127.0.0.1");
    expect(s.runtime).toContain(`RELEASE_TMP=${ELIXIR_RELEASE_TMP}`);
    expect(s.runtime).toContain(`USER ${ELIXIR_RUNTIME_USER}`);
    expect(s.runtime).toContain('CMD ["/app/bin/demo_plug", "start"]');
  });

  it("supports every compatible (elixirVersion, otpVersion) pair and honours elixirVersion precedence", () => {
    for (const elixirVersion of ELIXIR_VERSIONS) {
      for (const otpVersion of ELIXIR_OTP_COMPAT[elixirVersion]) {
        const expected = elixirBuilderImage(elixirVersion, otpVersion)?.ref as string;
        const dockerfile = render({
          build: {
            elixirVersion,
            otpVersion,
            runtime: { language: "elixir", version: "1.17" },
          },
        });
        expect(dockerfile).toContain(`FROM ${expected} AS build`);
      }
    }
  });

  it("supports monorepo appDir, supercronic cron runner, and persistent volume folders", () => {
    const mono = facts({ monorepo: true, appDir: "apps/api" });
    const dockerfile = render(
      {
        cron: "arm64",
        kept: {
          sqlite: "/data/sqlite",
          files: "/data/uploads",
          volumes: [{ name: "exports", folder: "/data/exports" }],
        },
      },
      mono,
    );
    const s = stages(dockerfile);

    expect(dockerfile).toContain("only apps/api is copied into the image");
    expect(s.build).toContain("COPY apps/api/mix.exs apps/api/mix.lock* ./");
    expect(s.build).toContain("COPY apps/api/config/config.exs apps/api/config/prod.exs* config/");
    expect(s.build).toContain("COPY apps/api/ ./");
    expect(s.runtime).toContain(toolDownloadUrl("supercronic", "arm64"));
    expect(s.runtime).toContain(
      `RUN mkdir -p /data/exports /data/sqlite /data/uploads && chown -R ${ELIXIR_RUNTIME_USER} /data/exports /data/sqlite /data/uploads`,
    );
    expect(s.runtime).toContain("WORKDIR /data/sqlite");
    expect(s.runtime).toContain("WORKDIR /data/uploads");
    expect(s.runtime).toContain("WORKDIR /data/exports");
  });

  it("never bakes SECRET_KEY_BASE, RELEASE_COOKIE, or releases/COOKIE into the Dockerfile (SC-8703)", async () => {
    const scanSecrets = (text: string, file = "Dockerfile") =>
      createSecretsScanner().scan({
        rootDir: "/repository",
        files: [file],
        readFile: async () => text,
        offline: true,
        fetch: async () => {
          throw new Error("offline");
        },
        runner: { run: async () => ({ exitCode: 127, stdout: "", stderr: "not found" }) },
      });
    for (const app of [PHOENIX_BANDIT, PLUG_COWBOY, { ...PHOENIX_BANDIT, clustering: true }]) {
      const dockerfile = render({ app });
      expect(await scanSecrets(dockerfile, "Dockerfile")).toEqual([]);
      const dockerFindings = scanDockerfile("Dockerfile", dockerfile).filter(
        (f) => f.severity === "critical" || f.severity === "high",
      );
      expect(dockerFindings, app.appName).toEqual([]);
      expect(dockerfile).not.toMatch(/^(?:ENV|ARG)\b.*\bSECRET_KEY_BASE\b/m);
      expect(dockerfile).not.toMatch(/^(?:ENV|ARG)\b.*\bRELEASE_COOKIE\b/m);
      // Even with clustering enabled, releases/COOKIE is stripped at build time.
      expect(dockerfile).toContain("find _build/prod/rel -name COOKIE -delete");
    }
    const clustered = render({ app: { ...PHOENIX_BANDIT, clustering: true } });
    expect(stages(clustered).runtime).not.toContain("RELEASE_DISTRIBUTION=none");
    expect(stages(clustered).runtime).toContain("ERL_EPMD_ADDRESS=127.0.0.1");
  });

  it("integrates with renderDockerAssets, dockerignore, and imageReleaseCommand", () => {
    // Phoenix app that also has JS assets (languages includes both elixir and javascript)
    const phoenixWithJs = facts({
      languages: ["elixir", "javascript"],
      packageManager: "npm",
      build: { releaseCommand: 'bin/demo_phoenix eval "DemoPhoenix.Release.migrate"' },
    });
    const files = renderDockerAssets(phoenixWithJs, {
      appPort: 4000,
      healthPath: "/up",
      app: {
        build: {
          builder: "generated-dockerfile",
          chosen: "auto",
          reason: "Elixir Mix Release",
          runtime: { language: "elixir", version: "1.18" },
          probe: "bash",
          elixirVersion: "1.19",
          otpVersion: "28",
        },
        releaseCommand: 'bin/demo_phoenix eval "DemoPhoenix.Release.migrate"',
      },
      elixirApp: PHOENIX_BANDIT,
    });

    expect(files.map((f) => f.path)).toEqual(["Dockerfile", ".dockerignore", ".env.example"]);
    const df = files[0]?.content ?? "";
    expect(df).toContain(`FROM ${elixirBuilderImage("1.19", "28")?.ref} AS build`);
    expect(df).toContain('CMD ["/app/bin/demo_phoenix", "start"]');

    const ignore = files[1]?.content ?? "";
    expect(ignore).toContain("_build");
    expect(ignore).toContain("deps");
    expect(ignore).toContain("erl_crash.dump");
    // Without dockerfile: true, Elixir-specific build exclusions are not injected
    expect(dockerignore(phoenixWithJs, false)).not.toContain("erl_crash.dump");

    // Ecto release hook accepted for Elixir Mix Release; `mix ecto.migrate` rejected with guidance
    expect(
      imageReleaseCommand(phoenixWithJs, undefined, {
        builder: "generated-dockerfile",
        runtime: { language: "elixir" },
      }),
    ).toEqual({ command: 'bin/demo_phoenix eval "DemoPhoenix.Release.migrate"' });

    const mixMigrate = facts({ build: { releaseCommand: "mix ecto.migrate" } });
    const rejected = imageReleaseCommand(mixMigrate, undefined, {
      builder: "generated-dockerfile",
      runtime: { language: "elixir" },
    });
    expect(rejected.command).toBeUndefined();
    expect(rejected.notRun).toContain("Mix Release runtime image");
    expect(rejected.notRun).toContain('bin/<app> eval "<App>.Release.migrate"');

    // Monorepo appDir: generated Mix Release copies the release to `/app`, so any `cd <dir> &&`
    // prefix is stripped; user Dockerfiles keep `inAppFolder` behavior.
    const monoPrefixed = facts({
      monorepo: true,
      appDir: "apps/api",
      build: {
        releaseCommand: 'cd apps/api && bin/demo_phoenix eval "DemoPhoenix.Release.migrate"',
      },
    });
    expect(
      imageReleaseCommand(monoPrefixed, undefined, {
        builder: "generated-dockerfile",
        runtime: { language: "elixir" },
      }),
    ).toEqual({ command: 'bin/demo_phoenix eval "DemoPhoenix.Release.migrate"' });
    const monoSub = facts({
      monorepo: true,
      appDir: "apps/api",
      build: {
        releaseCommand: 'cd apps/api/sub && bin/demo_phoenix eval "DemoPhoenix.Release.migrate"',
      },
    });
    expect(
      imageReleaseCommand(monoSub, undefined, {
        builder: "generated-dockerfile",
        runtime: { language: "elixir" },
      }),
    ).toEqual({ command: 'bin/demo_phoenix eval "DemoPhoenix.Release.migrate"' });
    expect(
      imageReleaseCommand(monoSub, undefined, {
        builder: "own-dockerfile",
        runtime: { language: "elixir" },
      }),
    ).toEqual({ command: 'cd sub && bin/demo_phoenix eval "DemoPhoenix.Release.migrate"' });

    // `elixirApp` is required (matches rubyApp / pythonApp) and never silently guessed
    expect(() =>
      renderDockerAssets(facts(), {
        appPort: 4000,
        healthPath: "/up",
        app: {
          build: {
            builder: "generated-dockerfile",
            chosen: "auto",
            reason: "Elixir",
            runtime: { language: "elixir", version: "1.18" },
            probe: "bash",
          },
        },
      }),
    ).toThrow(/without what detection found in mix\.exs/);

    // When `facts.build.releaseCommand` is `mix ecto.migrate`, Dockerfile comment uses the
    // Ecto release hook instead of advertising `mix ecto.migrate`
    const withMixCmd = renderDockerAssets(mixMigrate, {
      appPort: 4000,
      healthPath: "/up",
      elixirApp: PHOENIX_BANDIT,
    });
    expect(withMixCmd[0]?.content).toContain('bin/demo_phoenix eval "DemoPhoenix.Release.migrate"');
    expect(withMixCmd[0]?.content).not.toContain("mix ecto.migrate");
  });

  it("passes checkElixirRuntimeConfig with zero findings for Phoenix and Plug renders", () => {
    expect(
      checkElixirRuntimeConfig({
        phoenix: true,
        files: [{ path: "Dockerfile", content: render() }],
      }),
    ).toEqual([]);
    expect(
      checkElixirRuntimeConfig({
        phoenix: false,
        files: [{ path: "Dockerfile", content: render({ app: PLUG_COWBOY }) }],
      }),
    ).toEqual([]);
  });

  it("ships clean Phoenix (Bandit) and Plug (Cowboy) fixtures with zero embedded secrets", async () => {
    const scanner = createSecretsScanner();
    for (const rel of [
      "./__fixtures__/phoenix-bandit/mix.exs",
      "./__fixtures__/phoenix-bandit/config/runtime.exs",
      "./__fixtures__/phoenix-bandit/lib/demo_phoenix/release.ex",
      "./__fixtures__/plug-cowboy/mix.exs",
      "./__fixtures__/plug-cowboy/lib/demo_plug/application.ex",
    ]) {
      const content = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
      const findings = await scanner.scan({
        rootDir: "/repository",
        files: [rel],
        readFile: async () => content,
        offline: true,
        fetch: async () => {
          throw new Error("offline");
        },
        runner: { run: async () => ({ exitCode: 127, stdout: "", stderr: "not found" }) },
      });
      expect(findings, rel).toEqual([]);
    }
  });
});
