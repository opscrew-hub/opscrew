// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell variables in the web command, not JavaScript.
// Feature 085's Puma images (T8504): the web server `puma` and `puma-thruster` give the shared
// Ruby image, and the Dockerfile `rubyDockerfile` writes with it.
import type { AppBuild, ProjectFacts, RubyRuntime } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { dockerignore, renderDockerAssets } from "../docker";
import { IMAGES } from "../pins";
import { type RubyBuiltApp, rubyDockerfile } from "./dockerfile";
import { rubyEntrypointSh } from "./entrypoint";
import {
  PUMA_PLUGIN,
  PUMA_PLUGIN_PATH,
  PUMA_PLUGIN_ROOT,
  pumaWebServer,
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
  it("runs Puma on the app's port, its threads and OpsCrew's plugin from the command line", () => {
    const web = pumaWebServer("puma", 3000);
    expect(web.command).toEqual([
      "bundle",
      "exec",
      "puma",
      `--include=${PUMA_PLUGIN_ROOT}`,
      "--plugin=opscrew",
      "--bind=tcp://0.0.0.0:3000",
      "--threads=${RAILS_MAX_THREADS}:${RAILS_MAX_THREADS}",
    ]);
    // No --config: Puma reads the app's own config/puma.rb, which the command line overrides.
    expect(web.command.join(" ")).not.toMatch(/--config|-C\b/);
    expect(web.env).toEqual({});
    expect(web.files).toEqual([{ path: PUMA_PLUGIN_PATH, content: PUMA_PLUGIN }]);
    expect(web.gems).toEqual([
      {
        name: "puma",
        minimum: "6.5.0",
        why: "the --plugin option, which loads the workers and the drain OpsCrew sets",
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
      `--bind=tcp://127.0.0.1:${RUBY_THRUSTER_TARGET_PORT}`,
      "--threads=${RAILS_MAX_THREADS}:${RAILS_MAX_THREADS}",
    ]);
    // Thruster's own names, which win over an app's HTTP_PORT or TARGET_PORT.
    expect(web.env).toEqual({
      THRUSTER_HTTP_PORT: "3000",
      THRUSTER_TARGET_PORT: String(RUBY_THRUSTER_TARGET_PORT),
    });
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

  it("gives the entrypoint a command it takes, reading only the variables OpsCrew sets", () => {
    for (const runtime of ["puma", "puma-thruster"] as const) {
      const script = rubyEntrypointSh({
        runtime,
        webCommand: pumaWebServer(runtime, 8080).command,
      });
      expect(script).toContain(': "${RAILS_MAX_THREADS:?');
    }
  });
});

describe("OpsCrew's Puma plugin", () => {
  it("is where Puma's --plugin finds it from the folder --include adds", () => {
    expect(PUMA_PLUGIN_PATH).toBe(`${PUMA_PLUGIN_ROOT}/puma/plugin/opscrew.rb`);
  });

  it("runs one worker in single mode, and more as a cluster", () => {
    expect(PUMA_PLUGIN).toContain('workers = Integer(ENV.fetch("WEB_CONCURRENCY"), 10)');
    expect(PUMA_PLUGIN).toContain("dsl.workers(workers > 1 ? workers : 0)");
  });

  it("gives a worker and a request the drain to finish, then exits 0", () => {
    expect(PUMA_PLUGIN).toContain('drain = Integer(ENV.fetch("OPSCREW_RUBY_DRAIN_SECONDS"), 10)');
    expect(PUMA_PLUGIN).toContain("dsl.worker_shutdown_timeout(drain)");
    expect(PUMA_PLUGIN).toContain("dsl.force_shutdown_after(drain)");
    expect(PUMA_PLUGIN).toContain("dsl.raise_exception_on_sigterm(false)");
  });

  it("reads no other variable", () => {
    const read = [...PUMA_PLUGIN.matchAll(/ENV\.fetch\("([A-Z_]+)"\)/g)].map((m) => m[1]);
    expect(read).toEqual(["WEB_CONCURRENCY", "OPSCREW_RUBY_DRAIN_SECONDS"]);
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
      `\nCOPY --chmod=644 <<'OPSCREW_EOF' ${PUMA_PLUGIN_PATH}\n${PUMA_PLUGIN}OPSCREW_EOF\n`,
    );
    expect(dockerfile.indexOf(PUMA_PLUGIN_PATH)).toBeGreaterThan(
      dockerfile.indexOf("/usr/local/bin/opscrew-ruby-entrypoint\n#!/bin/sh"),
    );
  });

  it("fails the build when the app doesn't install Puma, or an older one than the plugin needs", () => {
    const dockerfile = render("puma");
    const check = dockerfile.split("\n").filter((line) => line.includes("Gem.loaded_specs"));
    expect(check).toEqual([
      `RUN bundle exec ruby -e 'spec = Gem.loaded_specs["puma"]; abort "OpsCrew: rubyRuntime \\"puma\\" runs the puma gem, which the app does not install; add gem \\"puma\\" to the Gemfile, then run bundle lock." if spec.nil?; abort "OpsCrew: puma #{spec.version} is installed, and OpsCrew needs 6.5.0 or later for the --plugin option, which loads the workers and the drain OpsCrew sets; require puma >= 6.5.0 in the Gemfile, then run bundle update puma." if spec.version < Gem::Version.new("6.5.0")'`,
    ]);
    // Right after the gems install, before anything else is built.
    const lines = dockerfile.split("\n");
    expect(lines[lines.indexOf(check[0] as string) - 1]).toMatch(/^RUN bundle install /);
  });

  it("checks Thruster too behind it, and sets its ports", () => {
    const dockerfile = render("puma-thruster");
    expect(dockerfile).toContain('Gem.loaded_specs["thruster"]');
    expect(dockerfile).toContain('Gem::Version.new("0.1.7")');
    expect(dockerfile).toMatch(
      new RegExp(` THRUSTER_HTTP_PORT=3000 THRUSTER_TARGET_PORT=${RUBY_THRUSTER_TARGET_PORT}\n`),
    );
    expect(dockerfile).toContain(
      '# The server: Puma behind Thruster (rubyRuntime "puma-thruster" in opscrew/plan.yaml)',
    );
  });

  it("serves a Rack app on Puma, and refuses Thruster for one", () => {
    expect(render("puma", RACK)).toContain("--bind=tcp://0.0.0.0:3000");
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
    expect(assets(rack, "puma", RACK)[0]?.content).toContain("--bind=tcp://0.0.0.0:3000");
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

  it("leaves .dockerignore as it was for another builder", () => {
    const ruby = dockerignore(facts(), false);
    expect(ruby).toBe(dockerignore(facts({ languages: ["javascript"] }), false));
    expect(ruby).not.toContain("vendor/bundle");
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

  it("refuses Falcon, whose image is not written yet", () => {
    expect(() => assets(facts(), "falcon")).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  });
});
