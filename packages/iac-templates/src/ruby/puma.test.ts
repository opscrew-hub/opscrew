// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell variables in the web command, not JavaScript.
// Feature 085's Puma images (T8504): the web server `puma` and `puma-thruster` give the shared
// Ruby image, and the Dockerfile `rubyDockerfile` writes with it.
import type { AppBuild, DeployPlan, ProjectFacts, RubyRuntime } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { dockerignore, renderDockerAssets } from "../docker";
import { IMAGES } from "../pins";
import { TARGET_TIMEOUT_SECONDS } from "../workflow/kamal-proxy";
import { type RubyBuiltApp, rubyDockerfile } from "./dockerfile";
import { RUBY_STOP_BUFFER_SECONDS, rubyEntrypointSh } from "./entrypoint";
import {
  PUMA_PLUGIN_PATH,
  PUMA_PLUGIN_ROOT,
  PUMA_WORKER_STOP_EXTRA_SECONDS,
  pumaPlugin,
  pumaWebServer,
  RUBY_THRUSTER_CACHE_BYTES,
  RUBY_THRUSTER_TARGET_PORT,
} from "./puma";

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

const RAILS_8: RubyBuiltApp = {
  framework: "rails",
  bootsnap: true,
  assetPipelines: ["importmap", "propshaft"],
  activeStorage: false,
};
const RACK: RubyBuiltApp = {
  framework: "ruby",
  bootsnap: false,
  assetPipelines: [],
  activeStorage: false,
};

describe("pumaWebServer", () => {
  it("runs Puma with only OpsCrew's plugin on the command line, which binds the app's port", () => {
    const web = pumaWebServer("puma", 3000);
    // Puma 6.5 to 8.1 drop the first option the command line sets (--bind, as it was) when they
    // give a plugin its settings, so the plugin sets them all.
    expect(web.command).toEqual([
      "bundle",
      "exec",
      "puma",
      `--include=${PUMA_PLUGIN_ROOT}`,
      "--plugin=opscrew",
    ]);
    // No --config: Puma reads the app's own config/puma.rb, which the plugin overrides.
    expect(web.command.join(" ")).not.toMatch(/--config|-C\b/);
    expect(web.env).toEqual({});
    expect(web.files).toEqual([{ path: PUMA_PLUGIN_PATH, content: pumaPlugin("0.0.0.0", 3000) }]);
    expect(web.gems).toEqual([
      {
        name: "puma",
        minimum: "6.5.0",
        why: "the --plugin option, which loads the address, threads, workers and drain OpsCrew sets",
      },
    ]);
  });

  it("runs Thruster on the app's port and Puma behind it on loopback only", () => {
    const web = pumaWebServer("puma-thruster", 3000);
    expect(web.command).toEqual([
      "bundle",
      "exec",
      "thrust",
      "puma",
      `--include=${PUMA_PLUGIN_ROOT}`,
      "--plugin=opscrew",
    ]);
    expect(web.files).toEqual([
      { path: PUMA_PLUGIN_PATH, content: pumaPlugin("127.0.0.1", RUBY_THRUSTER_TARGET_PORT) },
    ]);
    // Thruster's own names, which win over an app's HTTP_PORT or TARGET_PORT. It reads and
    // writes a request for as long as kamal-proxy waits for one, not its own 30 seconds, and keeps
    // a 16 MiB cache, not its 64 MiB.
    expect(web.env).toEqual({
      THRUSTER_HTTP_PORT: "3000",
      THRUSTER_TARGET_PORT: String(RUBY_THRUSTER_TARGET_PORT),
      THRUSTER_HTTP_READ_TIMEOUT: String(TARGET_TIMEOUT_SECONDS),
      THRUSTER_HTTP_WRITE_TIMEOUT: String(TARGET_TIMEOUT_SECONDS),
      THRUSTER_CACHE_SIZE: "16777216",
    });
    expect(TARGET_TIMEOUT_SECONDS).toBe(300);
    expect(RUBY_THRUSTER_CACHE_BYTES).toBe(16 * 1024 * 1024);
    expect(web.gems?.map((gem) => gem.name)).toEqual(["puma", "thruster"]);
  });

  it("refuses Thruster on the port Puma takes behind it", () => {
    expect(() => pumaWebServer("puma-thruster", RUBY_THRUSTER_TARGET_PORT)).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message: `Puma listens on port ${RUBY_THRUSTER_TARGET_PORT} behind Thruster, so the app can't take that port with rubyRuntime "puma-thruster".`,
      }),
    );
  });

  it("gives the entrypoint a command it takes, with no variable: the plugin reads them", () => {
    for (const runtime of ["puma", "puma-thruster"] as const) {
      const script = rubyEntrypointSh({
        runtime,
        webCommand: pumaWebServer(runtime, 8080).command,
      });
      expect(script).toContain(" --plugin=opscrew\n");
      expect(script).not.toContain(":?is not set");
    }
  });
});

describe("OpsCrew's Puma plugin", () => {
  it("is where Puma's --plugin finds it from the folder --include adds", () => {
    expect(PUMA_PLUGIN_PATH).toBe(`${PUMA_PLUGIN_ROOT}/puma/plugin/opscrew.rb`);
  });

  const plugin = pumaPlugin("0.0.0.0", 3000);

  it("binds only the address OpsCrew gives, in place of config/puma.rb's", () => {
    expect(plugin).toContain('    dsl.clear_binds!\n    dsl.bind("tcp://0.0.0.0:3000")\n');
    expect(pumaPlugin("127.0.0.1", 3001)).toContain('dsl.bind("tcp://127.0.0.1:3001")');
    expect(plugin.match(/dsl\.bind\(/g)).toHaveLength(1);
  });

  it("runs the image's threads, as both the least and the most", () => {
    expect(plugin).toContain(
      '    threads = opscrew_count("RAILS_MAX_THREADS")\n    dsl.threads(threads, threads)\n',
    );
  });

  it("runs one worker in single mode, and more as a cluster", () => {
    expect(plugin).toContain('workers = opscrew_count("WEB_CONCURRENCY")');
    expect(plugin).toContain("dsl.workers(workers > 1 ? workers : 0)");
  });

  it("gives a request the drain to finish and a worker 5 seconds more, then exits 0", () => {
    expect(plugin).toContain('drain = opscrew_count("OPSCREW_RUBY_DRAIN_SECONDS")');
    expect(plugin).toContain("dsl.force_shutdown_after(drain)");
    expect(plugin).toContain("dsl.worker_shutdown_timeout(drain + 5)");
    expect(plugin).toContain("dsl.raise_exception_on_sigterm(false)");
    // The master stops its workers before Docker's stop grace ends.
    expect(PUMA_WORKER_STOP_EXTRA_SECONDS).toBe(5);
    expect(PUMA_WORKER_STOP_EXTRA_SECONDS).toBeLessThan(RUBY_STOP_BUFFER_SECONDS);
  });

  it("stops Puma with a plain message on a count that isn't a whole number of at least 1", () => {
    expect(plugin).toContain('    value = ENV.fetch(name, "")\n');
    expect(plugin).toContain("    unless value.match?(/\\A[1-9][0-9]{0,8}\\z/)\n");
    expect(plugin).toContain(
      '      abort "opscrew: #{name} must be a whole number of at least 1, not #{value.inspect}; OpsCrew\'s image and entrypoint set it, so remove the value the container is given."\n',
    );
  });

  it("reads no other variable", () => {
    const read = [...plugin.matchAll(/(?:ENV\.fetch\(|opscrew_count\()"([A-Z_]+)"/g)].map(
      (m) => m[1],
    );
    expect(read).toEqual(["RAILS_MAX_THREADS", "WEB_CONCURRENCY", "OPSCREW_RUBY_DRAIN_SECONDS"]);
    expect(plugin.match(/ENV/g)).toHaveLength(1);
  });
});

describe("rubyDockerfile on Puma", () => {
  const render = (
    runtime: "puma" | "puma-thruster",
    app: RubyBuiltApp = RAILS_8,
    f: ProjectFacts = facts(),
  ) =>
    rubyDockerfile(f, {
      build: { rubyRuntime: runtime },
      app,
      port: 3000,
      planFile: "opscrew/plan.yaml",
    });

  it("puts the plugin in the image, root's and readable, after the entrypoint", () => {
    const dockerfile = render("puma");
    expect(dockerfile).toContain(
      `\nCOPY <<'OPSCREW_EOF' ${PUMA_PLUGIN_PATH}\n${pumaPlugin("0.0.0.0", 3000)}OPSCREW_EOF\n`,
    );
    expect(dockerfile.indexOf(PUMA_PLUGIN_PATH)).toBeGreaterThan(
      dockerfile.indexOf("/usr/local/bin/opscrew-ruby-entrypoint\n#!/bin/sh"),
    );
  });

  it("fails the build when the app doesn't install Puma, or an older one than the plugin needs", () => {
    const dockerfile = render("puma");
    const check = dockerfile.split("\n").filter((line) => line.includes("Gem.loaded_specs"));
    expect(check).toEqual([
      `RUN bundle exec ruby -e 'spec = Gem.loaded_specs["puma"]; abort "OpsCrew: rubyRuntime \\"puma\\" runs the puma gem, which the app does not install; add gem \\"puma\\" to the Gemfile, then run bundle lock." if spec.nil?; abort "OpsCrew: puma #{spec.version} is installed, and OpsCrew needs 6.5.0 or later for the --plugin option, which loads the address, threads, workers and drain OpsCrew sets; require puma >= 6.5.0 in the Gemfile, then run bundle update puma." if spec.version < Gem::Version.new("6.5.0")'`,
    ]);
    // Right after the gems install, before anything else is built.
    const lines = dockerfile.split("\n");
    expect(lines[lines.indexOf(check[0] as string) - 1]).toMatch(/^RUN bundle install /);
  });

  it("checks Thruster too behind it, and sets its ports, timeouts and cache", () => {
    const dockerfile = render("puma-thruster");
    expect(dockerfile).toContain('Gem.loaded_specs["thruster"]');
    expect(dockerfile).toContain('Gem::Version.new("0.1.7")');
    expect(dockerfile).toMatch(
      new RegExp(
        ` THRUSTER_HTTP_PORT=3000 THRUSTER_TARGET_PORT=${RUBY_THRUSTER_TARGET_PORT} THRUSTER_HTTP_READ_TIMEOUT=300 THRUSTER_HTTP_WRITE_TIMEOUT=300 THRUSTER_CACHE_SIZE=16777216\n`,
      ),
    );
    expect(dockerfile).toContain(
      '# The server: Puma behind Thruster (rubyRuntime "puma-thruster" in opscrew/plan.yaml)',
    );
  });

  it("serves a Rack app on Puma, and refuses Thruster for one", () => {
    expect(render("puma", RACK)).toContain('dsl.bind("tcp://0.0.0.0:3000")');
    expect(() => render("puma-thruster", RACK)).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  });

  it("renders a Rails 8 app on Puma and behind Thruster as reviewed", () => {
    expect(render("puma")).toMatchSnapshot();
    expect(render("puma-thruster")).toMatchSnapshot();
  });
});

describe("renderDockerAssets with a Ruby runtime", () => {
  const build = (rubyRuntime?: RubyRuntime): AppBuild =>
    ({
      builder: "generated-dockerfile",
      chosen: "auto",
      reason: "test",
      runtime: { language: "ruby", version: "3.4" },
      probe: "ruby",
      ...(rubyRuntime === undefined ? {} : { rubyRuntime }),
    }) as AppBuild;
  const assets = (
    f: ProjectFacts,
    // null: none in the plan, or none from detection.
    rubyRuntime: RubyRuntime | null = "puma",
    rubyApp: RubyBuiltApp | null = RAILS_8,
  ) =>
    renderDockerAssets(f, {
      appPort: 3000,
      healthPath: "/up",
      app: { build: build(rubyRuntime ?? undefined) },
      ...(rubyApp === null ? {} : { rubyApp }),
      sqliteFolder: "/app/storage",
    });

  it("writes the runtime's image when the plan sets rubyRuntime", () => {
    const [file] = assets(facts());
    expect(file?.path).toBe("Dockerfile");
    expect(file?.content).toBe(
      rubyDockerfile(facts(), {
        build: { ...build("puma"), rubyRuntime: "puma" },
        app: RAILS_8,
        port: 3000,
        planFile: "opscrew/plan.yaml",
        kept: { sqlite: "/app/storage", files: undefined },
      }),
    );
    expect(file?.content).toContain("chown -R 10001:10001 tmp /app/storage");
  });

  it("writes it for a Rack app, which has no other template, and a Rails app with a front end", () => {
    const rack = facts({ frameworks: [{ name: "sinatra", path: "." }] });
    expect(() => assets(rack, null)).toThrow(/no container template/);
    expect(assets(rack, "puma", RACK)[0]?.content).toContain('dsl.bind("tcp://0.0.0.0:3000")');
    // Detection reads a Rails app with a package.json as a Node.js stack too.
    const front = facts({ languages: ["javascript", "ruby"], packageManager: "npm" });
    const image = assets(front)[0]?.content;
    expect(image).toContain(`FROM ${IMAGES.ruby34Slim.ref} AS base`);
    expect(image).toContain("--plugin=opscrew");
  });

  it("writes an app in a subfolder's image there, built from the repository root", () => {
    const files = assets(facts({ appDir: "apps/shop" }));
    expect(files.map((file) => file.path)).toEqual([
      "apps/shop/Dockerfile",
      ".dockerignore",
      ".env.example",
    ]);
    const ignore = files[1]?.content.split("\n") ?? [];
    expect(ignore).toContain("apps/shop/vendor/bundle");
    expect(ignore).toContain("!apps/shop/app/assets/builds/.keep");
  });

  it("keeps the app's local gems, logs, caches, uploads and compiled assets out of the build", () => {
    const [, ignore] = assets(facts());
    const lines = ignore?.content.split("\n") ?? [];
    const at = lines.indexOf(
      "# Ruby: the image's build installs the gems and compiles the assets itself.",
    );
    expect(lines.slice(at + 1, -1)).toEqual([
      ".bundle",
      "vendor/bundle",
      "log/*",
      "tmp/*",
      "storage/*",
      "public/assets",
      "app/assets/builds/*",
      "!app/assets/builds/.keep",
      ".kamal",
    ]);
  });

  it("mounts NPM_TOKEN for the front end when the plan marks it as a build secret", () => {
    const front = facts({ languages: ["javascript", "ruby"], packageManager: "npm" });
    const image = (env: DeployPlan["app"]["env"]) =>
      renderDockerAssets(front, {
        appPort: 3000,
        healthPath: "/up",
        app: { build: build("puma"), env },
        rubyApp: { ...RAILS_8, assetPipelines: ["vite"] },
      })[0]?.content;
    const token = { name: "NPM_TOKEN", secret: true, source: "user" } as const;
    expect(image([{ ...token, buildSecret: true }])).toContain(
      "RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN if [ -f package-lock.json ]",
    );
    // A value only the running app reads is not the build's.
    expect(image([token])).toBe(image([]));
  });

  it("keeps the settings files with a registry's token out of the image, and no other", () => {
    const lines = dockerignore(facts(), true, "puma", undefined, undefined, [
      "web/.npmrc",
      "a[b]/.yarnrc.yml",
    ]).split("\n");
    expect(lines).toEqual(expect.arrayContaining(["web/.npmrc", "a?b?/.yarnrc.yml"]));
    expect(dockerignore(facts(), true, "puma")).not.toMatch(/npmrc|yarnrc/);
  });

  it("leaves .dockerignore as it was for another builder", () => {
    const ruby = dockerignore(facts(), false, "puma");
    expect(ruby).toBe(dockerignore(facts({ languages: ["javascript"] }), false));
    expect(ruby).not.toContain("vendor/bundle");
  });

  it("adds the Ruby block only with a Ruby runtime, not for another app with a Gemfile", () => {
    // Detection reads a Gemfile beside a Laravel or Django app as Ruby too: their storage/ and
    // log/ folders stay in the build.
    const laravel = facts({
      languages: ["php", "ruby"],
      frameworks: [{ name: "laravel", path: "." }],
    });
    const django = facts({
      languages: ["python", "ruby"],
      frameworks: [{ name: "django", path: "." }],
    });
    for (const app of [laravel, django]) {
      const ignore = dockerignore(app, true);
      const without = { ...app, languages: app.languages.filter((name) => name !== "ruby") };
      expect(ignore).toBe(dockerignore(without, true));
      expect(ignore.split("\n")).not.toContain("storage/*");
      expect(ignore.split("\n")).not.toContain("log/*");
    }
    // Nor a Ruby app without a Ruby runtime (SC-8501).
    expect(dockerignore(facts(), true)).toBe(dockerignore(facts({ languages: [] }), true));
    expect(dockerignore(facts(), true, "puma")).toContain(
      "\n# Ruby: the image's build installs the gems and compiles the assets itself.\n",
    );
  });

  it("needs what detection found in the app's Gemfile.lock", () => {
    expect(() => assets(facts(), "puma", null)).toThrow(
      /rubyRuntime "puma" without what detection found in the app's Gemfile.lock/,
    );
  });

  it("refuses rubyRuntime on an app that isn't Ruby", () => {
    expect(() => assets(facts({ languages: ["python"] }))).toThrow(
      /rubyRuntime "puma" is only for a Ruby app, and OpsCrew reads this one as python/,
    );
  });
});
