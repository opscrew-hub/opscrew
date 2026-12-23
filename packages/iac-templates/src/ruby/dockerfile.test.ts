// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell variables in the rendered Dockerfile, not JavaScript.

import { randomBytes } from "node:crypto";
import {
  type ProjectFacts,
  RUBY_RUNTIME_MATRIX,
  RUBY_RUNTIMES,
  RUBY_VERSIONS,
} from "@opscrew/plan-schema";
import { checkRubyRuntimeConfig, createSecretsScanner, scanDockerfile } from "@opscrew/secops";
import { describe, expect, it, vi } from "vitest";
import { nodeDebianImage } from "../docker/images";
import { jsInstall } from "../docker/stacks";
import { IMAGES, RUBY_RUNTIME_IMAGES, TOOLS, toolDownloadUrl } from "../pins";
import {
  type RubyBuiltApp,
  type RubyImageBuild,
  type RubyImageOptions,
  rubyDockerfile,
  rubyMinor,
  rubyRuntimeDockerfile,
} from "./dockerfile";
import { RUBY_ENTRYPOINT_PATH, rubyEntrypointSh } from "./entrypoint";

vi.mock("@opscrew/secops", async (importOriginal) => {
  const secops = await importOriginal<typeof import("@opscrew/secops")>();
  return { ...secops, checkRubyRuntimeConfig: vi.fn(secops.checkRubyRuntimeConfig) };
});

function facts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return {
    name: "shop",
    languages: ["ruby"],
    packageManager: "none",
    frameworks: [{ name: "rails", path: "." }],
    appKind: "fullstack",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: { ruby: "3.4.1" },
    envVars: [],
    services: [],
    docker: {},
    monorepo: false,
    appDir: ".",
    git: {},
    port: 3000,
    ...overrides,
  };
}

/** A Rails 8 app as `rails new` makes it: Propshaft with importmap, and Bootsnap. */
const RAILS_8: RubyBuiltApp = {
  framework: "rails",
  bootsnap: true,
  assetPipelines: ["importmap", "propshaft"],
  activeStorage: false,
};
/** A Rails API app: no asset pipeline, no Bootsnap. */
const RAILS_API: RubyBuiltApp = {
  framework: "rails",
  bootsnap: false,
  assetPipelines: [],
  activeStorage: false,
};
/** A Sinatra or other Rack app. */
const RACK: RubyBuiltApp = {
  framework: "ruby",
  bootsnap: false,
  assetPipelines: [],
  activeStorage: false,
};

/** A web command like the Puma renderer's (T8504). */
const PUMA_WEB = {
  title: "Puma with its workers",
  command: [
    "bundle",
    "exec",
    "puma",
    "--bind=tcp://0.0.0.0:3000",
    "--workers=${WEB_CONCURRENCY}",
    "--threads=${RAILS_MAX_THREADS}:${RAILS_MAX_THREADS}",
  ],
};

/** The fixed, non-secret key the asset step gives Rails before 7.1, which ignores the dummy one. */
const PLACEHOLDER_KEY = "opscrew-assets-precompile-placeholder";

/** The asset step, with Rails' throwaway keys inline on its RUN line only. */
const ASSETS = `RUN SECRET_KEY_BASE_DUMMY=1 SECRET_KEY_BASE=${PLACEHOLDER_KEY} bundle exec rails assets:precompile && rm -rf tmp/cache tmp/local_secret.txt`;

function render(
  options: Partial<Omit<RubyImageOptions, "build">> & { build?: Partial<RubyImageBuild> } = {},
  f: ProjectFacts = facts(),
): string {
  return rubyRuntimeDockerfile(f, {
    app: RAILS_8,
    web: PUMA_WEB,
    port: 3000,
    planFile: "opscrew/plan.yaml",
    ...options,
    build: { rubyRuntime: "puma", ...options.build },
  });
}

/** The Dockerfile's stages, by the name after `AS` (the last, unnamed one as `runtime`). */
function stages(dockerfile: string): Record<string, string> {
  const out: Record<string, string> = {};
  const parts = dockerfile.split(/^(?=FROM )/m).slice(1);
  for (const part of parts) {
    const name = /^FROM \S+ AS (\S+)/.exec(part)?.[1] ?? "runtime";
    out[name] = part;
  }
  return out;
}

/** The instructions of `text` (a stage), without comments and the entrypoint's heredoc. */
function instructions(text: string | undefined): string[] {
  if (text === undefined) throw new Error("The Dockerfile has no such stage.");
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line.startsWith("COPY --chmod=755 <<'OPSCREW_EOF'")) {
      out.push(line);
      while (lines[i] !== "OPSCREW_EOF") i++;
      continue;
    }
    if (line !== "" && !line.startsWith("#")) out.push(line);
  }
  return out;
}

describe("rubyRuntimeDockerfile: the stages", () => {
  it("builds on the pinned Ruby image of the plan's version, with the build's settings shared", () => {
    const { base } = stages(render({ build: { rubyVersion: "3.3" } }));
    expect(instructions(base)).toEqual([
      `FROM ${RUBY_RUNTIME_IMAGES["3.3"].ref} AS base`,
      "WORKDIR /app",
      "ENV RAILS_ENV=production RACK_ENV=production BUNDLE_DEPLOYMENT=1 BUNDLE_PATH=/usr/local/bundle BUNDLE_WITHOUT=development:test BOOTSNAP_CACHE_DIR=/app/.bootsnap",
    ]);
  });

  it("starts with the pinned Dockerfile frontend and tini's pinned stages for each architecture", () => {
    const dockerfile = render();
    expect(dockerfile.split("\n")[0]).toBe(`# syntax=${IMAGES.dockerfileSyntax.ref}`);
    for (const arch of ["amd64", "arm64"] as const) {
      expect(dockerfile).toContain(
        `FROM scratch AS opscrew-tini-${arch}\nADD --checksum=sha256:${TOOLS.tini.sha256[arch]} --chmod=755 ${toolDownloadUrl("tini", arch)} /tini\n`,
      );
    }
    expect(dockerfile).toContain("FROM opscrew-tini-${TARGETARCH} AS opscrew-tini\n");
  });

  it("installs the gems without development and test, with compilers in the build stage only", () => {
    const { build } = stages(render());
    expect(instructions(build)).toEqual([
      "FROM base AS build",
      "RUN apt-get update && apt-get install -y --no-install-recommends build-essential git pkg-config libyaml-dev && rm -rf /var/lib/apt/lists/*",
      "COPY Gemfile Gemfile.lock* .ruby-version* .tool-versions* ./",
      'RUN bundle install && rm -rf ~/.bundle "${BUNDLE_PATH}"/ruby/*/cache "${BUNDLE_PATH}"/ruby/*/bundler/gems/*/.git',
      "RUN bundle exec bootsnap precompile -j 1 --gemfile",
      "COPY . ./",
      "RUN bundle exec bootsnap precompile -j 1 app/ lib/",
      ASSETS,
    ]);
  });

  it("runs the app from an image with no compiler, the gems and the app copied from the build", () => {
    const { runtime } = stages(render());
    const steps = instructions(runtime);
    expect(steps).toEqual([
      "FROM base",
      'RUN apt-get update && apt-get install -y --no-install-recommends libjemalloc2 && ln -s "/usr/lib/$(uname -m)-linux-gnu/libjemalloc.so.2" /usr/local/lib/libjemalloc.so.2 && test -e /usr/local/lib/libjemalloc.so.2 && rm -rf /var/lib/apt/lists/*',
      "RUN useradd --create-home --uid 10001 app",
      "COPY --from=build /usr/local/bundle /usr/local/bundle",
      "COPY --from=build /app /app",
      "RUN rm -rf tmp/pids && mkdir -p tmp/cache tmp/sockets && ln -s /tmp tmp/pids && chown -R 10001:10001 tmp",
      "COPY --from=opscrew-tini /tini /usr/local/bin/tini",
      `COPY --chmod=755 <<'OPSCREW_EOF' ${RUBY_ENTRYPOINT_PATH}`,
      "ENV PORT=3000 BUNDLE_USER_HOME=/tmp/.bundle LD_PRELOAD=/usr/local/lib/libjemalloc.so.2 RUBY_YJIT_ENABLE=1 RAILS_LOG_TO_STDOUT=1 RAILS_SERVE_STATIC_FILES=1 BOOTSNAP_READONLY=1 RAILS_MAX_THREADS=3",
      "USER 10001:10001",
      "EXPOSE 3000",
      "STOPSIGNAL SIGTERM",
      `ENTRYPOINT ["/usr/local/bin/tini", "--", "${RUBY_ENTRYPOINT_PATH}"]`,
    ]);
    const installs = steps.join("\n");
    for (const compiler of ["build-essential", "gcc", "make", "pkg-config", "git"]) {
      expect(installs, compiler).not.toMatch(new RegExp(`\\b${compiler}\\b`));
    }
    expect(installs).not.toMatch(/-dev\b/);
  });

  it("puts the shared entrypoint, with the runtime's web command, in the image", () => {
    const dockerfile = render();
    const script = rubyEntrypointSh({ runtime: "puma", webCommand: PUMA_WEB.command });
    expect(dockerfile).toContain(
      `COPY --chmod=755 <<'OPSCREW_EOF' ${RUBY_ENTRYPOINT_PATH}\n${script}OPSCREW_EOF\n`,
    );
  });

  it("renders a Rails 8 app on Puma as reviewed", () => {
    expect(render()).toMatchSnapshot();
  });

  it("renders the same Dockerfile on every run", () => {
    expect(render()).toBe(render());
  });
});

describe("rubyRuntimeDockerfile: the Ruby version", () => {
  it.each(RUBY_VERSIONS)("builds Ruby %s from its pinned image", (minor) => {
    expect(render({ build: { rubyVersion: minor } })).toContain(
      `\nFROM ${RUBY_RUNTIME_IMAGES[minor].ref} AS base\n`,
    );
  });

  it("takes rubyVersion first, then the plan's Ruby runtime version, then OpsCrew's default", () => {
    const ruby = (version: string) => ({ language: "ruby" as const, version });
    expect(rubyMinor({ rubyVersion: "4.0", runtime: ruby("3.3.6") })).toBe("4.0");
    expect(rubyMinor({ runtime: ruby("3.3.6") })).toBe("3.3");
    expect(rubyMinor({ runtime: ruby("4.0") })).toBe("4.0");
    expect(rubyMinor({})).toBe("3.4");
  });

  it("refuses a Ruby version OpsCrew has no pinned image for, and says which it has", () => {
    expect(() => rubyMinor({ runtime: { language: "ruby", version: "3.2.6" } })).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message:
          "OpsCrew builds Ruby images for Ruby 3.3, 3.4 and 4.0, and this app runs Ruby 3.2.",
        hint: 'Move the app to one of those (its .ruby-version and the Gemfile\'s ruby line), then set app.build.rubyVersion to it, such as "3.4".',
      }),
    );
  });
});

describe("rubyRuntimeDockerfile: YJIT and jemalloc", () => {
  it("turns YJIT off with rubyYjit false", () => {
    const dockerfile = render({ build: { rubyYjit: false } });
    expect(dockerfile).not.toContain("RUBY_YJIT_ENABLE");
    expect(dockerfile).toContain("LD_PRELOAD=/usr/local/lib/libjemalloc.so.2");
  });

  it("leaves jemalloc out with rubyJemalloc false, and installs nothing for it", () => {
    const { runtime } = stages(render({ build: { rubyJemalloc: false } }));
    expect(runtime).not.toContain("jemalloc");
    expect(runtime).not.toContain("LD_PRELOAD");
    expect(runtime).not.toContain("apt-get");
    expect(runtime).toContain("RUBY_YJIT_ENABLE=1");
  });

  it("preloads jemalloc from one path on amd64 and arm64, and fails the build when it isn't there", () => {
    const { runtime } = stages(render());
    // Debian's multiarch folders, x86_64-linux-gnu and aarch64-linux-gnu, as uname -m names them.
    expect(runtime).toContain(
      'ln -s "/usr/lib/$(uname -m)-linux-gnu/libjemalloc.so.2" /usr/local/lib/libjemalloc.so.2 && test -e /usr/local/lib/libjemalloc.so.2',
    );
  });
});

describe("rubyRuntimeDockerfile: secrets", () => {
  it("compiles the assets with Rails' throwaway keys on that RUN line only, and never names a real secret", () => {
    const dockerfile = render();
    const named = instructions(dockerfile).filter((line) => line.includes("SECRET_KEY_BASE"));
    expect(named).toEqual([ASSETS]);
    expect(dockerfile).not.toContain("RAILS_MASTER_KEY");
    expect(dockerfile).not.toContain("master.key");
    expect(dockerfile).not.toMatch(/^ARG /m);
    expect(dockerfile).not.toMatch(/--mount=type=secret/);
  });

  it("keeps the placeholder key out of the image's stage and of every ENV and ARG", () => {
    for (const app of [RAILS_8, { ...RAILS_8, assetPipelines: ["sprockets"] }]) {
      const dockerfile = render({ app });
      const { build, runtime } = stages(dockerfile);
      expect(instructions(build)).toContain(ASSETS);
      expect(runtime).not.toContain("SECRET_KEY_BASE");
      expect(runtime).not.toContain(PLACEHOLDER_KEY);
      const declared = instructions(dockerfile).filter((line) => /^(ENV|ARG) /.test(line));
      expect(declared.filter((line) => line.includes("SECRET_KEY_BASE"))).toEqual([]);
      expect(declared.filter((line) => line.includes(PLACEHOLDER_KEY))).toEqual([]);
    }
  });

  it("gives the asset step a placeholder key that OpsCrew's secret checks don't take for a real one", async () => {
    const scan = (text: string) =>
      createSecretsScanner().scan({
        rootDir: "/repository",
        files: ["Dockerfile"],
        readFile: async () => text,
        offline: true,
        fetch: async () => {
          throw new Error("The scan is offline.");
        },
        runner: { run: async () => ({ exitCode: 127, stdout: "", stderr: "not found" }) },
      });
    const dockerfile = render();
    expect(await scan(dockerfile)).toEqual([]);
    const dockerfileSecrets = scanDockerfile("Dockerfile", dockerfile).filter((f) =>
      f.ruleId.includes("secret"),
    );
    expect(dockerfileSecrets).toEqual([]);
    // The same line with a random key in its place is a finding: the check reads that line.
    const random = dockerfile.replace(PLACEHOLDER_KEY, randomBytes(32).toString("hex"));
    expect((await scan(random)).map((f) => f.ruleId)).toEqual(["secrets/generic-high-entropy"]);
  });
});

describe("rubyRuntimeDockerfile: the app's build", () => {
  it("compiles no assets for a Rails app without an asset pipeline, or a Rack app", () => {
    for (const app of [RAILS_API, RACK]) {
      expect(render({ app })).not.toContain("assets:precompile");
    }
  });

  it("precompiles Bootsnap only for a Rails app that installs it, reading it read-only", () => {
    const without = render({ app: { ...RAILS_8, bootsnap: false } });
    expect(without).not.toContain("bootsnap");
    expect(without).not.toContain("BOOTSNAP");
    const rack = render({ app: { ...RACK, bootsnap: true } });
    expect(rack).not.toContain("BOOTSNAP");
  });

  it("sets Rails' production settings only for a Rails app, and its threads only for Puma", () => {
    const rack = stages(render({ app: RACK })).runtime as string;
    expect(rack).not.toContain("RAILS_LOG_TO_STDOUT");
    expect(rack).not.toContain("RAILS_SERVE_STATIC_FILES");
    expect(rack).not.toContain("tmp/pids");
    // The variable the Puma renderer's web command reads, whatever the framework.
    expect(rack).toContain("RAILS_MAX_THREADS=3");
    const falcon = render({
      build: { rubyRuntime: "falcon" },
      web: {
        title: "Falcon",
        command: ["bundle", "exec", "falcon", "serve", "--count=${WEB_CONCURRENCY}"],
      },
    });
    expect(falcon).not.toContain("RAILS_MAX_THREADS");
    expect(render({ build: { rubyThreads: 5 } })).toContain(" RAILS_MAX_THREADS=5\n");
  });

  it("sets rubyWorkers' count for the sizer, and nothing for auto", () => {
    expect(render({ build: { rubyWorkers: 4 } })).toContain(" OPSCREW_RUBY_FIXED_WORKERS=4\n");
    expect(render({ build: { rubyWorkers: "auto" } })).not.toMatch(/^ENV .*OPSCREW_RUBY_FIXED/m);
  });

  it("adds the database's headers to the build and its library to the image", () => {
    const pg = stages(render({}, facts({ services: [{ kind: "postgres", evidence: ["pg"] }] })));
    expect(pg.build).toContain("pkg-config libyaml-dev libpq-dev && rm");
    expect(pg.runtime).toContain("install -y --no-install-recommends libjemalloc2 libpq5 && ln");
    const mysql = stages(
      render({}, facts({ services: [{ kind: "mysql", evidence: ["mysql2"] }] })),
    );
    expect(mysql.build).toContain("libyaml-dev default-libmysqlclient-dev && rm");
    expect(mysql.runtime).toContain("libjemalloc2 libmariadb3 && ln");
    const noMalloc = stages(
      render(
        { build: { rubyJemalloc: false } },
        facts({ services: [{ kind: "postgres", evidence: ["pg"] }] }),
      ),
    );
    expect(instructions(noMalloc.runtime as string)[1]).toBe(
      "RUN apt-get update && apt-get install -y --no-install-recommends libpq5 && rm -rf /var/lib/apt/lists/*",
    );
  });

  it("adds libvips to the image for a Rails app with Active Storage only", () => {
    const vips = stages(render({ app: { ...RAILS_8, activeStorage: true } }));
    expect(vips.runtime).toContain(
      "install -y --no-install-recommends libjemalloc2 libvips42t64 && ln",
    );
    expect(vips.build).not.toContain("libvips");
    expect(render()).not.toContain("libvips");
    // Detection reports Active Storage only for Rails; a Rack app gets no libvips either way.
    expect(render({ app: { ...RACK, activeStorage: true } })).not.toContain("libvips");
    const noMalloc = stages(
      render({ app: { ...RAILS_8, activeStorage: true }, build: { rubyJemalloc: false } }),
    );
    expect(instructions(noMalloc.runtime)[1]).toBe(
      "RUN apt-get update && apt-get install -y --no-install-recommends libvips42t64 && rm -rf /var/lib/apt/lists/*",
    );
  });

  it("keeps Bundler's home in /tmp, which the app's user can write on a read-only root", () => {
    for (const app of [RAILS_8, RACK]) {
      const env = instructions(stages(render({ app })).runtime).find((line) =>
        line.startsWith("ENV "),
      );
      expect(env).toContain(" BUNDLE_USER_HOME=/tmp/.bundle ");
    }
    // Only in the image: the build's bundle install runs as root with its own home.
    expect(stages(render()).base).not.toContain("BUNDLE_USER_HOME");
  });

  it("points Rails' tmp/pids at /tmp, so the pid file is written on a read-only root", () => {
    const steps = instructions(stages(render()).runtime);
    const step = steps.find((line) => line.includes("tmp/pids")) as string;
    // The repository's own tmp/pids goes first, so the link replaces it.
    expect(step.indexOf("rm -rf tmp/pids")).toBeLessThan(step.indexOf("ln -s /tmp tmp/pids"));
    expect(step).toMatch(/chown -R 10001:10001 tmp$/);
    expect(render({ app: RACK })).not.toContain("ln -s /tmp");
  });

  it("adds the web server's settings, files and gem checks", () => {
    const web = {
      ...PUMA_WEB,
      env: { SERVER_SETTING: "1" },
      files: [{ path: "/usr/local/lib/opscrew-ruby/server.rb", content: "puts 1\n" }],
      gems: [{ name: "puma", minimum: "6.5.0", why: "a flag" }],
    };
    const dockerfile = render({ web });
    expect(dockerfile).toMatch(/^ENV PORT=3000 .* SERVER_SETTING=1$/m);
    expect(dockerfile).toContain(
      "\nCOPY <<'OPSCREW_EOF' /usr/local/lib/opscrew-ruby/server.rb\nputs 1\nOPSCREW_EOF\n",
    );
    const build = instructions(stages(dockerfile).build);
    const check = build.findIndex((line) => line.includes('Gem.loaded_specs["puma"]'));
    expect(build[check - 1]).toMatch(/^RUN bundle install /);
    expect(build[check]).toContain('Gem::Version.new("6.5.0")');
  });

  it("refuses a web server's file or gem the Dockerfile can't hold as it is", () => {
    const files = [{ path: "/x.rb", content: "a\nOPSCREW_EOF\nb\n" }];
    expect(() => render({ web: { ...PUMA_WEB, files } })).toThrow(/heredoc can't hold/);
    const path = [{ path: "/usr/local/lib/x y.rb", content: "a\n" }];
    expect(() => render({ web: { ...PUMA_WEB, files: path } })).toThrow(/can't have the path/);
    const quoted = [{ name: "puma", minimum: "6.5.0", why: "the app's 'flag'" }];
    expect(() => render({ web: { ...PUMA_WEB, gems: quoted } })).toThrow(/reason can't hold/);
    const name = [{ name: "puma'; rm -rf /", minimum: "6.5.0", why: "a flag" }];
    expect(() => render({ web: { ...PUMA_WEB, gems: name } })).toThrow(/name or release/);
  });

  it("copies the files a Gemfile reads its Ruby version from with it, before the gems install", () => {
    // `ruby file: ".ruby-version"` (or ".tool-versions") in the Gemfile reads that file when
    // Bundler parses it, here before the app's files are copied. Each is optional, like the lock.
    for (const app of [RAILS_8, RACK]) {
      const steps = instructions(stages(render({ app })).build);
      const at = steps.indexOf("COPY Gemfile Gemfile.lock* .ruby-version* .tool-versions* ./");
      expect(at).toBeGreaterThan(0);
      expect(steps[at + 1]).toMatch(/^RUN bundle install /);
    }
  });

  it("builds an app in a subfolder from the repository root, copying only its folder", () => {
    const dockerfile = render({}, facts({ appDir: "apps/shop" }));
    expect(dockerfile).toContain(
      "\nCOPY apps/shop/Gemfile apps/shop/Gemfile.lock* apps/shop/.ruby-version* apps/shop/.tool-versions* ./\n",
    );
    expect(dockerfile).toContain("\nCOPY apps/shop/ ./\n");
    expect(dockerfile).toContain("# Built from the repository root; only apps/shop is copied");
  });

  it("makes the folders a volume keeps the app's user's, also when the repository has them", () => {
    const { runtime } = stages(render({ kept: { files: "/app/storage", sqlite: "/app/db/data" } }));
    expect(runtime).toContain(
      "\nRUN rm -rf tmp/pids && mkdir -p tmp/cache tmp/sockets /app/db/data /app/storage && ln -s /tmp tmp/pids && chown -R 10001:10001 tmp /app/db/data /app/storage\n",
    );
    expect(runtime).toContain("\nUSER 10001:10001\n");
    expect(runtime).toContain("\nWORKDIR /app/storage\n");
    expect(instructions(runtime as string).at(-4)).toBe("WORKDIR /app");
  });

  it("adds the pinned supercronic for the plan's cron jobs", () => {
    const { runtime } = stages(render({ cron: "arm64" }));
    expect(runtime).toContain(
      `ADD --checksum=sha256:${TOOLS.supercronic.sha256.arm64} --chmod=755 ${toolDownloadUrl("supercronic", "arm64")} /usr/local/bin/supercronic`,
    );
  });

  describe("a private npm registry's token (T8508)", () => {
    const app: RubyBuiltApp = { ...RAILS_8, assetPipelines: ["jsbundling", "propshaft"] };

    it("mounts it for the front end's install step only, whatever the package manager", () => {
      for (const packageManager of ["npm", "pnpm", "yarn"] as const) {
        const f = facts({ packageManager });
        const text = render({ app, npmToken: true }, f);
        const named = text.split("\n").filter((l) => !l.startsWith("#") && l.includes("NPM_TOKEN"));
        expect(named).toEqual([
          `RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN ${jsInstall(f)}`,
          // The assets' step installs nothing again, and gets a word in the token's place: Yarn
          // refuses to run with a settings file that reads a variable that isn't set.
          `${ASSETS.replace(
            " bundle exec",
            " NPM_TOKEN=unused SKIP_YARN_INSTALL=1 VITE_RUBY_SKIP_ASSETS_PRECOMPILE_INSTALL=true bundle exec",
          )} node_modules`,
        ]);
        expect(stages(text).runtime).not.toContain("NPM_TOKEN");
        expect(text).not.toMatch(/^(?:ARG|ENV)\b.*NPM_TOKEN/m);
      }
    });

    it("changes nothing but those two steps, and nothing without a front end to install", () => {
      const f = facts({ packageManager: "npm" });
      const lines = (npmToken: boolean) => render({ app, npmToken }, f).split("\n");
      const without = new Set(lines(false));
      expect(render({ app, npmToken: false }, f)).toBe(render({ app }, f));
      expect(lines(true).filter((l) => !without.has(l) && !l.startsWith("#"))).toHaveLength(2);
      expect(render({ npmToken: true })).toBe(render());
    });
  });

  it("refuses a runtime the matrix doesn't run the framework on", () => {
    for (const runtime of RUBY_RUNTIMES) {
      const frameworks: readonly string[] = RUBY_RUNTIME_MATRIX[runtime].frameworks;
      if (frameworks.includes("ruby")) continue;
      expect(() => render({ app: RACK, build: { rubyRuntime: runtime } })).toThrow(
        expect.objectContaining({
          code: "INVALID_INPUT",
          message: `rubyRuntime "${runtime}" can't serve this app: it serves only Rails apps.`,
          hint: 'Set rubyRuntime to "puma" or "falcon".',
        }),
      );
    }
  });
});

describe("rubyRuntimeDockerfile: Node for jsbundling-rails, cssbundling-rails and Vite Ruby", () => {
  const YARN = facts({ languages: ["javascript", "ruby"], packageManager: "yarn" });
  const node = nodeDebianImage("24");

  it.each([
    ["jsbundling-rails", ["jsbundling", "propshaft"]],
    ["cssbundling-rails", ["cssbundling", "propshaft"]],
    // vite_rails alone: assets:precompile runs Vite's build, with no Sprockets or Propshaft.
    ["Vite Ruby", ["vite"]],
  ])(
    "copies the pinned Node.js into the build stage and installs the packages before the assets (%s)",
    (_name, assetPipelines) => {
      const app = { ...RAILS_8, assetPipelines };
      const { build, runtime } = stages(render({ app }, YARN));
      const steps = instructions(build as string);
      const at = (needle: string) => steps.findIndex((line) => line.includes(needle));
      expect(steps.slice(at("/usr/local/bin/node"), at("/usr/local/bin/node") + 3)).toEqual([
        `COPY --from=${node.ref} /usr/local/bin/node /usr/local/bin/node`,
        `COPY --from=${node.ref} /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm`,
        "RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx",
      ]);
      expect(steps).toContain(`RUN ${jsInstall(YARN)}`);
      expect(at(jsInstall(YARN))).toBeGreaterThan(at("COPY . ./"));
      expect(at(jsInstall(YARN))).toBeLessThan(at("assets:precompile"));
      expect(steps.at(-1)).toBe(`${ASSETS} node_modules`);
      expect(runtime).not.toContain("node");
    },
  );

  it("adds no Node to a Rack app on Vite Ruby, whose assets the image doesn't build", () => {
    // Only a Rails app's assets:precompile runs Vite's build; Node would only ship node_modules.
    const app: RubyBuiltApp = { ...RACK, assetPipelines: ["vite"] };
    const dockerfile = render({ app }, YARN);
    expect(dockerfile).not.toMatch(/node/i);
    expect(dockerfile).not.toMatch(/\b(npm|yarn|pnpm)\b/);
    expect(dockerfile).not.toContain("package.json");
  });

  it("adds no Node for Propshaft, importmap, tailwindcss-rails or dartsass-rails", () => {
    const app = {
      ...RAILS_8,
      assetPipelines: ["dartsass", "importmap", "propshaft", "tailwindcss"],
    };
    expect(render({ app }, YARN)).not.toMatch(/node/i);
  });

  it.each([["jsbundling", "propshaft"], ["vite"]])(
    "refuses a front end built with Bun, which the image has no Node for (%s)",
    (...assetPipelines) => {
      const app = { ...RAILS_8, assetPipelines };
      const bun = facts({ languages: ["javascript", "ruby"], packageManager: "bun" });
      expect(() => render({ app }, bun)).toThrow(
        expect.objectContaining({
          code: "INVALID_INPUT",
          message:
            "OpsCrew's Ruby images build jsbundling-rails, cssbundling-rails and Vite Ruby front ends with npm, pnpm or Yarn, and this app uses bun.",
          hint: "Build the front end with npm, pnpm or Yarn (set packageManager in package.json), or build the image with your own Dockerfile.",
        }),
      );
    },
  );

  it("names a Node.js image it found no digest for in the header", () => {
    const app = { ...RAILS_8, assetPipelines: ["jsbundling", "propshaft"] };
    const node22 = facts({ ...YARN, runtimeVersions: { ruby: "3.4.1", node: "22" } });
    const dockerfile = render({ app }, node22);
    expect(dockerfile).toContain("COPY --from=node:22-trixie-slim /usr/local/bin/node");
    expect(dockerfile).toContain("# node:22-trixie-slim is pinned by tag only");
    const resolved = render({ app, resolveImageDigest: () => `sha256:${"a".repeat(64)}` }, node22);
    expect(resolved).toContain(`COPY --from=node:22-trixie-slim@sha256:${"a".repeat(64)} `);
  });
});

describe("OpsCrew's own check of the image it renders", () => {
  it.each(RUBY_RUNTIMES)("checks the %s image it wrote, and finds nothing", (rubyRuntime) => {
    const frameworks: readonly string[] = RUBY_RUNTIME_MATRIX[rubyRuntime].frameworks;
    for (const app of [RAILS_8, RAILS_API, RACK].filter((a) => frameworks.includes(a.framework))) {
      vi.mocked(checkRubyRuntimeConfig).mockClear();
      const dockerfile = rubyDockerfile(facts(), {
        app,
        port: 3000,
        planFile: "opscrew/plan.yaml",
        build: { rubyRuntime },
      });
      expect(vi.mocked(checkRubyRuntimeConfig).mock.calls).toEqual([
        [{ framework: app.framework, files: [{ path: "Dockerfile", content: dockerfile }] }],
      ]);
      expect(vi.mocked(checkRubyRuntimeConfig).mock.results[0]?.value).toEqual([]);
    }
  });

  it("would see a key, a development setting or a compiler in it", () => {
    const image = render();
    const last = image.lastIndexOf("\nEXPOSE ");
    const withLine = (line: string) => `${image.slice(0, last)}\n${line}${image.slice(last)}`;
    const rules = (content: string) =>
      checkRubyRuntimeConfig({
        framework: "rails",
        files: [{ path: "Dockerfile", content }],
      }).map((f) => f.ruleId);
    expect(rules(withLine("COPY config/master.key config/"))).toEqual(["ruby-runtime/baked-key"]);
    expect(rules(withLine("ENV RAILS_ENV=development"))).toEqual(["ruby-runtime/rails-env"]);
    expect(rules(withLine("RUN apt-get install -y build-essential"))).toEqual([
      "ruby-runtime/compilers",
    ]);
  });

  it("refuses the image when the check finds anything in it, a warning included", () => {
    vi.mocked(checkRubyRuntimeConfig).mockReturnValueOnce([
      {
        id: "medium",
        ruleId: "ruby-runtime/compilers",
        title: "A finding",
        severity: "medium",
        category: "config",
        file: "Dockerfile",
        line: 3,
        description: "What is wrong.",
        remediation: "What to do.",
        source: "opscrew-ruby-runtime",
      },
    ]);
    expect(() => render()).toThrow(
      /OpsCrew refused the puma image it rendered[\s\S]*This is a fault in OpsCrew, not in your app: please report it as a bug \(opscrew bug-report\)\.[\s\S]*A finding \(Dockerfile:3\): What is wrong\. What to do\./,
    );
  });
});
