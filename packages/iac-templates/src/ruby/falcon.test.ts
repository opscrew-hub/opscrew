// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell variables in the web command, not JavaScript.
// Feature 085's Falcon image (T8505): the web server `falcon` gives the shared Ruby image, and the
// Dockerfile `rubyDockerfile` writes with it.
import type { AppBuild, ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { renderDockerAssets } from "../docker";
import { TARGET_TIMEOUT_SECONDS } from "../workflow/kamal-proxy";
import { type RubyBuiltApp, rubyDockerfile } from "./dockerfile";
import { rubyEntrypointSh } from "./entrypoint";
import { FALCON_SERVICE_PATH, falconServiceFile, falconWebServer } from "./falcon";

const FACTS: ProjectFacts = {
  name: "shop",
  languages: ["ruby"],
  packageManager: "none",
  frameworks: [{ name: "rack", path: "." }],
  appKind: "api",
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
};
const RACK: RubyBuiltApp = {
  framework: "ruby",
  bootsnap: false,
  assetPipelines: [],
  activeStorage: false,
};
const RAILS: RubyBuiltApp = {
  framework: "rails",
  bootsnap: true,
  assetPipelines: ["propshaft"],
  activeStorage: false,
};

describe("falconWebServer", () => {
  it("hosts OpsCrew's service file with the plan's drain as Falcon's graceful stop", () => {
    const web = falconWebServer("ruby", 3000);
    expect(web.command).toEqual([
      "env",
      "ASYNC_CONTAINER_GRACEFUL_STOP=${OPSCREW_RUBY_DRAIN_SECONDS}",
      "bundle",
      "exec",
      "falcon",
      "host",
      FALCON_SERVICE_PATH,
    ]);
    expect(web.files).toEqual([
      { path: FALCON_SERVICE_PATH, content: falconServiceFile("ruby", 3000) },
    ]);
    // Falcon's guide: `falcon serve` is for development.
    expect(web.command).not.toContain("serve");
  });

  it("installs OpenSSL's headers in the build stage only, for the openssl gem", () => {
    expect(falconWebServer("ruby", 3000).buildPackages).toEqual(["libssl-dev"]);
    const image = rubyDockerfile(FACTS, {
      app: RACK,
      port: 3000,
      planFile: "opscrew/plan.yaml",
      build: { rubyRuntime: "falcon" },
    });
    const [build = "", last = ""] = [
      image.slice(image.indexOf(" AS build"), image.lastIndexOf("\nFROM ")),
      image.slice(image.lastIndexOf("\nFROM ")),
    ];
    expect(build).toContain("libyaml-dev libssl-dev &&");
    expect(last).not.toContain("libssl-dev");
  });

  it("is a command the entrypoint takes, which stops when the drain is missing", () => {
    const script = rubyEntrypointSh({
      runtime: "falcon",
      webCommand: falconWebServer("ruby", 3000).command,
    });
    expect(script).toContain("${OPSCREW_RUBY_DRAIN_SECONDS:?is not set");
    expect(script).toContain(
      `exec env "ASYNC_CONTAINER_GRACEFUL_STOP=\${OPSCREW_RUBY_DRAIN_SECONDS}" bundle exec falcon host ${FALCON_SERVICE_PATH}\n`,
    );
  });

  it("needs a Falcon that reads the service file and gems that drain a stop", () => {
    expect(falconWebServer("rails", 3000).gems?.map((gem) => [gem.name, gem.minimum])).toEqual([
      ["falcon", "0.55.2"],
      ["async-container", "0.37.0"],
      ["async-http", "0.94.2"],
    ]);
  });
});

describe("OpsCrew's Falcon service file", () => {
  it("serves the app's config.ru over HTTP/1.1 on the app's port with the sizer's workers", () => {
    const file = falconServiceFile("ruby", 8080);
    expect(file).toContain("  include Falcon::Environment::Rack\n");
    expect(file).toContain('  root "/app"\n');
    // Worked out before the service's block, where Integer(...) would define a setting.
    expect(file).toContain("workers = workers.to_i\n\nservice ");
    expect(file).toContain("  count workers\n");
    expect(file).toContain('.parse("http://0.0.0.0:8080")');
    expect(file).toContain(".with(protocol: Async::HTTP::Protocol::HTTP11, **endpoint_options)");
    expect(file.match(/ENV/g)).toHaveLength(1);
  });

  it("stops Falcon with a plain message on workers that aren't a count", () => {
    expect(falconServiceFile("ruby", 3000)).toContain(
      'abort "opscrew: WEB_CONCURRENCY must be a whole number of at least 1, not #{workers.inspect};',
    );
  });

  it("loads a Rails app before the workers fork, and leaves another Rack app to config.ru", () => {
    expect(falconServiceFile("rails", 3000)).toContain('  preload "/app/config/environment"\n');
    expect(falconServiceFile("ruby", 3000)).not.toContain("preload");
  });

  it("restarts a worker that hangs only after the time kamal-proxy waits for a request", () => {
    expect(falconServiceFile("ruby", 3000)).toContain(
      `  health_check_timeout ${TARGET_TIMEOUT_SECONDS}\n`,
    );
  });
});

describe("rubyDockerfile on Falcon", () => {
  const render = (app: RubyBuiltApp) =>
    rubyDockerfile(FACTS, {
      build: { rubyRuntime: "falcon" },
      app,
      port: 3000,
      planFile: "opscrew/plan.yaml",
    });

  it("puts the service file in the image and checks the gems, with no thread setting", () => {
    const dockerfile = render(RACK);
    expect(dockerfile).toContain(
      `\nCOPY <<'OPSCREW_EOF' ${FALCON_SERVICE_PATH}\n${falconServiceFile("ruby", 3000)}OPSCREW_EOF\n`,
    );
    for (const gem of ["falcon", "async-container", "async-http"]) {
      expect(dockerfile).toContain(`Gem.loaded_specs["${gem}"]`);
    }
    expect(dockerfile).not.toContain("RAILS_MAX_THREADS");
  });

  it("renders a Rack app and a Rails 8 app as reviewed", () => {
    expect(render(RACK)).toMatchSnapshot();
    expect(render(RAILS)).toMatchSnapshot();
  });

  it("is what renderDockerAssets writes for the plan's runtime", () => {
    const build = {
      builder: "generated-dockerfile",
      chosen: "auto",
      reason: "test",
      runtime: { language: "ruby", version: "3.4" },
      probe: "ruby",
      rubyRuntime: "falcon",
    } as AppBuild;
    const [file] = renderDockerAssets(FACTS, {
      appPort: 3000,
      healthPath: "/up",
      app: { build },
      rubyApp: RACK,
    });
    expect(file?.content).toContain(`falcon host ${FALCON_SERVICE_PATH}`);
  });
});
