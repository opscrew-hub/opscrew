import { afterEach, describe, expect, it } from "vitest";
import { detectRubyRuntime } from "./index";
import { makeTree, removeTree } from "./test-helpers";

const roots: string[] = [];
async function runtimeOf(files: Record<string, string>, appDir?: string) {
  const root = await makeTree(files, "ruby-runtime");
  roots.push(root);
  return detectRubyRuntime(root, appDir);
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(removeTree));
});

const lines = (...text: string[]) => `${text.join("\n")}\n`;

/** A Rails 8 app as `rails new` writes it: Puma, Thruster, Propshaft, importmap and Bootsnap. */
const RAILS_8_GEMFILE = lines(
  'source "https://rubygems.org"',
  'gem "rails", "~> 8.0.2"',
  'gem "propshaft"',
  'gem "puma", ">= 5.0"',
  'gem "importmap-rails"',
  'gem "bootsnap", require: false',
  'gem "thruster", require: false',
  "group :development, :test do",
  '  gem "debug", platforms: %i[ mri windows ], require: "debug/prelude"',
  "end",
);
const RAILS_8_LOCK = lines(
  "GEM",
  "  remote: https://rubygems.org/",
  "  specs:",
  "    bootsnap (1.18.4)",
  "      msgpack (~> 1.2)",
  "    debug (1.10.0)",
  "    importmap-rails (2.1.0)",
  "      actionpack (>= 6.0.0)",
  "    propshaft (1.1.0)",
  "      actionpack (>= 7.0.0)",
  "    puma (6.6.0)",
  "      nio4r (~> 2.0)",
  "    rails (8.0.2)",
  "      railties (= 8.0.2)",
  "    railties (8.0.2)",
  "      thor (~> 1.0, >= 1.2.2)",
  "    thruster (0.1.13-x86_64-linux)",
  "    thruster (0.1.13-aarch64-linux)",
  "",
  "PLATFORMS",
  "  aarch64-linux",
  "  x86_64-linux",
  "",
  "DEPENDENCIES",
  "  bootsnap",
  "  rails (~> 8.0.2)",
  "",
  "RUBY VERSION",
  "   ruby 3.4.1p0",
  "",
  "BUNDLED WITH",
  "   2.6.2",
);

describe("detectRubyRuntime on a Rails 8 app", () => {
  it("finds Puma and Thruster, Rails 8, Bootsnap, Propshaft with importmap and Active Storage", async () => {
    const signals = await runtimeOf({
      Gemfile: RAILS_8_GEMFILE,
      "Gemfile.lock": RAILS_8_LOCK,
      ".ruby-version": "3.4.2\n",
      "config/storage.yml": "local:\n  service: Disk\n  root: <%= Rails.root.join('storage') %>\n",
    });
    expect(signals).toEqual({
      servers: ["puma", "thruster"],
      railsMajor: 8,
      bootsnap: true,
      ruby: { version: "3.4.2", minor: "3.4", from: ".ruby-version", file: ".ruby-version" },
      assetPipelines: ["importmap", "propshaft"],
      activeStorage: true,
    });
  });
});

describe("the gems an app installs in production", () => {
  it("follows Gemfile.lock from the Gemfile's gems: Rails 6 brings Sprockets through sprockets-rails", async () => {
    const signals = await runtimeOf({
      Gemfile: lines('gem "rails", "~> 6.1.7"', 'gem "puma", "~> 5.0"'),
      "Gemfile.lock": lines(
        "GEM",
        "  remote: https://rubygems.org/",
        "  specs:",
        "    puma (5.6.9)",
        "    rails (6.1.7)",
        "      railties (= 6.1.7)",
        "      sprockets-rails (>= 2.0.0)",
        "    railties (6.1.7)",
        "    sprockets (4.2.1)",
        "      rack (>= 2.2.4, < 4)",
        "    sprockets-rails (3.5.2)",
        "      sprockets (>= 3.0.0)",
        "",
        "DEPENDENCIES",
        "  rails (~> 6.1.7)",
      ).replaceAll("\n", "\r\n"),
    });
    expect(signals.servers).toEqual(["puma"]);
    expect(signals.railsMajor).toBe(6);
    expect(signals.assetPipelines).toEqual(["sprockets"]);
  });

  it("skips the development and test groups, and what only they bring", async () => {
    const signals = await runtimeOf({
      Gemfile: lines(
        'gem "puma"',
        'gem "falcon", group: :development',
        "group :development, :test do",
        '  gem "vite_rails"',
        '  gem "bootsnap"',
        "end",
      ),
      "Gemfile.lock": lines(
        "GEM",
        "  specs:",
        "    bootsnap (1.18.4)",
        "    falcon (0.51.1)",
        "      async-http (~> 0.75)",
        "    puma (6.6.0)",
        "    vite_rails (3.0.19)",
        "      vite_ruby (~> 3.0, >= 3.2.2)",
        "    vite_ruby (3.9.1)",
      ),
    });
    expect(signals).toEqual({
      servers: ["puma"],
      bootsnap: false,
      assetPipelines: [],
      activeStorage: false,
    });
  });

  it("reads the Gemfile alone without Gemfile.lock, naming the pipeline its Rails gems install", async () => {
    const signals = await runtimeOf({
      Gemfile: lines(
        'gem "rails", "~> 7.1.3"',
        'gem "sprockets-rails"',
        'gem "vite_rails"',
        'gem "falcon"',
      ),
    });
    expect(signals.servers).toEqual(["falcon"]);
    expect(signals.railsMajor).toBe(7);
    expect(signals.assetPipelines).toEqual(["sprockets", "vite"]);
  });

  it("finds jsbundling-rails and cssbundling-rails, which build with Node, in front of Sprockets", async () => {
    const signals = await runtimeOf({
      Gemfile: lines(
        'gem "rails", "~> 7.1.3"',
        'gem "sprockets-rails"',
        'gem "jsbundling-rails"',
        'gem "cssbundling-rails"',
      ),
      "Gemfile.lock": lines(
        "GEM",
        "  specs:",
        "    cssbundling-rails (1.4.1)",
        "      railties (>= 6.0.0)",
        "    jsbundling-rails (1.3.1)",
        "      railties (>= 6.0.0)",
        "    rails (7.1.3)",
        "      railties (= 7.1.3)",
        "    railties (7.1.3)",
        "    sprockets (4.2.1)",
        "    sprockets-rails (3.5.2)",
        "      sprockets (>= 3.0.0)",
      ),
    });
    expect(signals.assetPipelines).toEqual(["cssbundling", "jsbundling", "sprockets"]);
  });

  it("finds tailwindcss-rails and dartsass-rails, whose standalone binaries feed Propshaft", async () => {
    const signals = await runtimeOf({
      Gemfile: lines(
        'gem "rails", "~> 8.0.2"',
        'gem "propshaft"',
        'gem "tailwindcss-rails"',
        'gem "dartsass-rails"',
        "group :development do",
        '  gem "jsbundling-rails"',
        "end",
      ),
      "Gemfile.lock": lines(
        "GEM",
        "  specs:",
        "    dartsass-rails (0.5.1)",
        "      railties (>= 6.0.0)",
        "      sass-embedded (~> 1.63)",
        "    jsbundling-rails (1.3.1)",
        "    propshaft (1.1.0)",
        "    rails (8.0.2)",
        "      railties (= 8.0.2)",
        "    railties (8.0.2)",
        "    sass-embedded (1.83.4-x86_64-linux-gnu)",
        "    tailwindcss-rails (4.2.0)",
        "      railties (>= 7.0.0)",
        "      tailwindcss-ruby (~> 4.0)",
        "    tailwindcss-ruby (4.0.6-x86_64-linux-gnu)",
      ),
    });
    // jsbundling-rails only in the development group: not installed in production.
    expect(signals.assetPipelines).toEqual(["dartsass", "propshaft", "tailwindcss"]);
  });

  it("finds an asset gem another gem brings, as Gemfile.lock lists it", async () => {
    const signals = await runtimeOf({
      Gemfile: lines('gem "rails", "~> 7.2.0"', 'gem "propshaft"', 'gem "ui_kit"'),
      "Gemfile.lock": lines(
        "GEM",
        "  specs:",
        "    cssbundling-rails (1.4.1)",
        "    propshaft (1.1.0)",
        "    rails (7.2.0)",
        "    ui_kit (2.0.0)",
        "      cssbundling-rails (>= 1.0)",
      ),
    });
    expect(signals.assetPipelines).toEqual(["cssbundling", "propshaft"]);
  });

  it("leaves Rails' major out when neither Gemfile.lock nor the Gemfile names a version", async () => {
    const signals = await runtimeOf({
      Gemfile: lines('gem "rails", github: "rails/rails", branch: "main"', 'gem "puma"'),
    });
    expect(signals.railsMajor).toBeUndefined();
    expect(signals.servers).toEqual(["puma"]);
  });

  it("finds Falcon in a Rack app, without Rails, Active Storage or an asset pipeline", async () => {
    const signals = await runtimeOf({
      Gemfile: lines('gem "falcon", "~> 0.51"', 'gem "sinatra"'),
      "config.ru": "run Sinatra::Application\n",
      "config/storage.yml": "local:\n  service: Disk\n",
    });
    expect(signals).toEqual({
      servers: ["falcon"],
      bootsnap: false,
      assetPipelines: [],
      activeStorage: false,
    });
  });

  it("finds nothing in a repository without a Gemfile", async () => {
    expect(await runtimeOf({ "package.json": "{}", ".ruby-version": "3.3.6\n" })).toEqual({
      servers: [],
      bootsnap: false,
      assetPipelines: [],
      activeStorage: false,
    });
  });
});

describe("a Gemfile and Gemfile.lock in the shapes real apps have", () => {
  it("reads GIT, PATH and GEM specs, skips CHECKSUMS, and follows platforms, git and group options", async () => {
    const signals = await runtimeOf({
      Gemfile: lines(
        'source "https://rubygems.org"',
        'ruby file: ".ruby-version" # Bundler reads it',
        "",
        'git "https://github.com/rails/rails.git", branch: "main" do',
        '  gem "rails" # edge Rails',
        "end",
        "",
        'gem "puma", ">= 5.0", group: :production # the web server',
        'gem "propshaft"',
        'gem "admin_engine", path: "engines/admin_engine"',
        "",
        "platforms :ruby do",
        '  gem "thruster", require: false # HTTP/2 in front of Puma',
        "end",
        "",
        'gem "falcon", group: [:development, :test] # trying it out',
        "",
        "group :development do",
        '  gem "web-console"',
        "end",
      ),
      "Gemfile.lock": lines(
        "GIT",
        "  remote: https://github.com/rails/rails.git",
        `  revision: ${"a".repeat(40)}`,
        "  branch: main",
        "  specs:",
        "    rails (8.1.0.alpha)",
        "      railties (= 8.1.0.alpha)",
        "    railties (8.1.0.alpha)",
        "      thor (~> 1.0, >= 1.2.2)",
        "",
        "PATH",
        "  remote: engines/admin_engine",
        "  specs:",
        "    admin_engine (0.1.0)",
        "      importmap-rails (>= 2.0)",
        "",
        "GEM",
        "  remote: https://rubygems.org/",
        "  specs:",
        "    bootsnap (1.18.4)",
        "      msgpack (~> 1.2)",
        "    falcon (0.51.1)",
        "      async-http (~> 0.75)",
        "    importmap-rails (2.1.0)",
        "    propshaft (1.1.0)",
        "    puma (6.6.0)",
        "      nio4r (~> 2.0)",
        "    thor (1.3.2)",
        "    thruster (0.1.13)",
        "    thruster (0.1.13-x86_64-linux)",
        "    web-console (4.2.1)",
        "      bootsnap (>= 1.0)",
        "",
        "PLATFORMS",
        "  ruby",
        "  x86_64-linux",
        "",
        "DEPENDENCIES",
        "  admin_engine!",
        "  falcon",
        "  propshaft",
        "  puma (>= 5.0)",
        "  rails!",
        "  thruster",
        "  web-console",
        "",
        "CHECKSUMS",
        "  admin_engine (0.1.0)",
        `  bootsnap (1.18.4) sha256=${"b".repeat(64)}`,
        `  falcon (0.51.1) sha256=${"c".repeat(64)}`,
        `  puma (6.6.0) sha256=${"d".repeat(64)}`,
        "",
        "RUBY VERSION",
        "   ruby 4.0.0p0",
        "",
        "BUNDLED WITH",
        "   2.7.2",
      ),
      "config/storage.yml": "local:\n  service: Disk\n",
    });
    expect(signals).toEqual({
      // thruster from the platforms block; falcon only in the [:development, :test] array group.
      servers: ["puma", "thruster"],
      // The GIT section's rails 8.1.0.alpha.
      railsMajor: 8,
      // Only web-console, a development gem, brings bootsnap; CHECKSUMS lists it but installs nothing.
      bootsnap: false,
      ruby: { version: "4.0.0", minor: "4.0", from: "Gemfile.lock", file: "Gemfile.lock" },
      // importmap only through the PATH gem admin_engine.
      assetPipelines: ["importmap", "propshaft"],
      activeStorage: true,
    });
  });
});

describe("the Ruby version", () => {
  const versionOf = async (files: Record<string, string>, appDir?: string) =>
    (await runtimeOf({ Gemfile: 'gem "puma"\n', ...files }, appDir)).ruby;

  it("takes .ruby-version first, without its ruby- prefix", async () => {
    expect(
      await versionOf({
        ".ruby-version": "ruby-3.3.0\n",
        "Gemfile.lock": lines("RUBY VERSION", "   ruby 3.4.1p0"),
      }),
    ).toEqual({ version: "3.3.0", minor: "3.3", from: ".ruby-version", file: ".ruby-version" });
  });

  it("then Gemfile.lock's RUBY VERSION, without its patch level", async () => {
    expect(
      await versionOf({
        Gemfile: lines('ruby "3.2.2"', 'gem "puma"'),
        "Gemfile.lock": lines(
          "GEM",
          "  specs:",
          "    puma (6.6.0)",
          "",
          "RUBY VERSION",
          "   ruby 3.3.6p108",
        ),
      }),
    ).toEqual({ version: "3.3.6", minor: "3.3", from: "Gemfile.lock", file: "Gemfile.lock" });
  });

  it("then the Gemfile's ruby line", async () => {
    expect(await versionOf({ Gemfile: lines('ruby "3.2.2"', 'gem "puma"') })).toEqual({
      version: "3.2.2",
      minor: "3.2",
      from: "Gemfile",
      file: "Gemfile",
    });
  });

  it("gives no minor for a constraint or another Ruby than CRuby", async () => {
    expect(await versionOf({ Gemfile: lines('ruby "~> 3.3.0"', 'gem "puma"') })).toEqual({
      version: "~> 3.3.0",
      from: "Gemfile",
      file: "Gemfile",
    });
    expect(await versionOf({ ".ruby-version": "jruby-10.0.2.0\n" })).toEqual({
      version: "jruby-10.0.2.0",
      from: ".ruby-version",
      file: ".ruby-version",
    });
    expect(
      await versionOf({
        "Gemfile.lock": lines("RUBY VERSION", "   ruby 3.4.2p0 (jruby 10.0.2.0)"),
      }),
    ).toEqual({ version: "3.4.2 (jruby 10.0.2.0)", from: "Gemfile.lock", file: "Gemfile.lock" });
    expect(
      await versionOf({
        Gemfile: lines("ruby '3.3.0', engine: 'jruby', engine_version: '10.0.2.0'", 'gem "puma"'),
      }),
    ).toEqual({ version: "3.3.0 (jruby 10.0.2.0)", from: "Gemfile", file: "Gemfile" });
    expect(
      await versionOf({ Gemfile: lines('ruby "3.3.0", :engine => "truffleruby"', 'gem "puma"') }),
    ).toEqual({ version: "3.3.0 (truffleruby)", from: "Gemfile", file: "Gemfile" });
  });

  it("gives the minor of a Gemfile ruby line naming CRuby's own engine", async () => {
    expect(
      await versionOf({
        Gemfile: lines('ruby "3.3.0", engine: "ruby", engine_version: "3.3.0"', 'gem "puma"'),
      }),
    ).toEqual({ version: "3.3.0", minor: "3.3", from: "Gemfile", file: "Gemfile" });
  });

  it("reads the Gemfile's ruby(...) form, and never takes ruby file: for a version", async () => {
    expect(await versionOf({ Gemfile: lines('ruby("3.3.1")', 'gem "puma"') })).toEqual({
      version: "3.3.1",
      minor: "3.3",
      from: "Gemfile",
      file: "Gemfile",
    });
    expect(
      await versionOf({ Gemfile: lines('ruby file: ".ruby-version"', 'gem "puma"') }),
    ).toBeUndefined();
  });

  it("is absent when nothing names one", async () => {
    expect(await versionOf({})).toBeUndefined();
  });
});

describe("an app in a folder", () => {
  it("reads the app folder's Gemfile, Gemfile.lock and .ruby-version", async () => {
    const signals = await runtimeOf(
      {
        Gemfile: 'gem "falcon"\n',
        ".ruby-version": "3.2.6\n",
        "apps/web/Gemfile": RAILS_8_GEMFILE,
        "apps/web/Gemfile.lock": RAILS_8_LOCK,
        "apps/web/.ruby-version": "3.4.2\n",
        "apps/web/config/storage.yml": "local:\n  service: Disk\n",
      },
      "apps/web/",
    );
    expect(signals.servers).toEqual(["puma", "thruster"]);
    expect(signals.ruby).toEqual({
      version: "3.4.2",
      minor: "3.4",
      from: ".ruby-version",
      file: "apps/web/.ruby-version",
    });
    expect(signals.activeStorage).toBe(true);
  });

  it("falls back to the repository root's Gemfile, and to its .ruby-version", async () => {
    const signals = await runtimeOf(
      { Gemfile: 'gem "falcon"\n', ".ruby-version": "3.3.6\n", "apps/web/config.ru": "run App\n" },
      "apps/web",
    );
    expect(signals.servers).toEqual(["falcon"]);
    expect(signals.ruby?.file).toBe(".ruby-version");

    const nested = await runtimeOf(
      { ".ruby-version": "3.3.6\n", "apps/web/Gemfile": 'gem "puma"\n' },
      "apps/web",
    );
    expect(nested.ruby).toEqual({
      version: "3.3.6",
      minor: "3.3",
      from: ".ruby-version",
      file: ".ruby-version",
    });
  });
});
