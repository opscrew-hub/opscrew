import { afterEach, describe, expect, it } from "vitest";
import { detectPhpRuntime, PHP_MINORS, phpMinorFor } from "./index";
import { makeTree, removeTree } from "./test-helpers";

const roots: string[] = [];
async function runtimeOf(files: Record<string, string>, appDir?: string) {
  const root = await makeTree(files, "php-runtime");
  roots.push(root);
  return detectPhpRuntime(root, appDir);
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(removeTree));
});

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const lock = (
  packages: unknown[],
  extra: { platform?: Record<string, string>; "platform-overrides"?: Record<string, string> } = {},
) => json({ packages, "packages-dev": [], platform: {}, ...extra });

const OCTANE_CONFIG =
  "<?php\nreturn [\n    // 'server' => 'swoole',\n    'server' => env('OCTANE_SERVER', 'roadrunner'),\n];\n";

describe("the PHP runtime signals of an app", () => {
  it("reads Laravel's major version from composer.lock, else from composer.json", async () => {
    const locked = await runtimeOf({
      "composer.json": json({ require: { php: "^8.2", "laravel/framework": "^11.0" } }),
      "composer.lock": lock([{ name: "laravel/framework", version: "v11.31.0" }]),
    });
    expect(locked.laravelMajor).toBe(11);

    const unlocked = await runtimeOf({
      "composer.json": json({ require: { php: "^8.1", "laravel/framework": "^10.10" } }),
    });
    expect(unlocked.laravelMajor).toBe(10);

    const plain = await runtimeOf({ "composer.json": json({ require: { php: "^8.2" } }) });
    expect(plain.laravelMajor).toBeUndefined();
    expect(plain.octane).toBeUndefined();
    expect(plain.wordpress).toBeUndefined();
    expect(plain.roadrunner).toEqual({ packages: [], binary: false });
    expect(plain.swooleExtensions).toEqual([]);
  });

  it("reads Octane's server from .env.example before config/octane.php's default", async () => {
    const composer = json({ require: { "laravel/framework": "^12.0", "laravel/octane": "^2.6" } });
    const fromEnv = await runtimeOf({
      "composer.json": composer,
      "config/octane.php": OCTANE_CONFIG,
      ".env.example": "APP_NAME=Laravel\n# OCTANE_SERVER=swoole\nOCTANE_SERVER=frankenphp\n",
    });
    expect(fromEnv.octane).toEqual({ server: "frankenphp", config: "config/octane.php" });

    const fromConfig = await runtimeOf({
      "composer.json": composer,
      "config/octane.php": OCTANE_CONFIG,
    });
    expect(fromConfig.octane).toEqual({ server: "roadrunner", config: "config/octane.php" });

    const commented = await runtimeOf({
      "composer.json": composer,
      ".env.example": "OCTANE_SERVER=swoole # or frankenphp\n",
    });
    expect(commented.octane).toEqual({ server: "swoole" });

    const emptyInEnv = await runtimeOf({
      "composer.json": composer,
      "config/octane.php": OCTANE_CONFIG,
      ".env.example": "OCTANE_SERVER=\nAPP_NAME=swoole\n",
    });
    expect(emptyInEnv.octane).toEqual({ server: "roadrunner", config: "config/octane.php" });

    const bare = await runtimeOf({ "composer.json": composer });
    expect(bare.octane).toEqual({});
  });

  it("finds Octane only in composer.lock too, and ignores an unknown server name", async () => {
    const signals = await runtimeOf({
      "composer.json": json({ require: { "laravel/framework": "^12.0" } }),
      "composer.lock": lock([
        { name: "laravel/framework", version: "v12.3.0" },
        { name: "laravel/octane", version: "v2.6.1" },
      ]),
      ".env.example": "OCTANE_SERVER=nginx\n",
    });
    expect(signals.octane).toEqual({});
  });

  it("lists ext-swoole and ext-openswoole required by composer.json or a locked package", async () => {
    const signals = await runtimeOf({
      "composer.json": json({ require: { "ext-openswoole": "*", "laravel/octane": "^2" } }),
      "composer.lock": lock([
        { name: "laravel/octane", version: "v2.6.1" },
        { name: "acme/coroutines", version: "1.0.0", require: { "ext-swoole": ">=5" } },
      ]),
    });
    expect(signals.swooleExtensions).toEqual(["openswoole", "swoole"]);
  });

  it("finds locked spiral/roadrunner-* packages, .rr.yaml and a committed rr binary", async () => {
    const signals = await runtimeOf({
      "composer.json": json({ require: { "spiral/roadrunner-http": "^3.5" } }),
      "composer.lock": lock([
        { name: "spiral/roadrunner-worker", version: "v3.6.0" },
        { name: "spiral/roadrunner-http", version: "v3.5.1" },
        { name: "spiral/goridge", version: "v4.2.0" },
      ]),
      ".rr.yaml": 'version: "3"\n',
      rr: "binary",
    });
    expect(signals.roadrunner).toEqual({
      packages: ["spiral/roadrunner-http", "spiral/roadrunner-worker"],
      config: ".rr.yaml",
      binary: true,
    });
  });

  it("counts rr as the RoadRunner binary only when it is a file", async () => {
    const signals = await runtimeOf({
      "composer.json": json({ require: { php: "^8.2" } }),
      "rr/README.md": "a folder named rr\n",
    });
    expect(signals.roadrunner.binary).toBe(false);
  });

  it("reads an app in a folder, with its files there", async () => {
    const signals = await runtimeOf(
      {
        "apps/api/composer.json": json({ require: { php: "^8.3", "laravel/framework": "^11" } }),
        "apps/api/.rr.yaml": 'version: "3"\n',
        rr: "the repository's, not the app's",
      },
      "apps/api",
    );
    expect(signals.laravelMajor).toBe(11);
    expect(signals.roadrunner).toEqual({
      packages: [],
      config: "apps/api/.rr.yaml",
      binary: false,
    });
    expect(signals.phpVersion).toEqual({ minor: "8.5", from: "constraint" });
  });

  it("finds Symfony's AssetMapper only in composer.lock's production packages", async () => {
    const composer = json({ require: { "symfony/framework-bundle": "7.4.*" } });
    const locked = await runtimeOf({
      "composer.json": composer,
      "composer.lock": lock([{ name: "Symfony/Asset-Mapper", version: "v7.4.0" }]),
    });
    expect(locked.assetMapper).toEqual({ importmap: false });
    const none = await runtimeOf({
      "composer.json": composer,
      "composer.lock": json({
        packages: [{ name: "symfony/asset", version: "v7.4.0" }],
        "packages-dev": [{ name: "symfony/asset-mapper", version: "v7.4.0" }],
      }),
      "importmap.php": "<?php\nreturn [];\n",
    });
    expect(none.assetMapper).toBeUndefined();
    // Without composer.lock, composer.json's require (never require-dev) tells.
    const unlocked = await runtimeOf({
      "composer.json": json({
        require: { "symfony/asset-mapper": "7.4.*" },
        "require-dev": { "symfonycasts/tailwind-bundle": "^0.10" },
      }),
    });
    expect(unlocked.assetMapper).toEqual({ importmap: false });
    const devOnly = await runtimeOf({
      "composer.json": json({ "require-dev": { "symfony/asset-mapper": "7.4.*" } }),
    });
    expect(devOnly.assetMapper).toBeUndefined();
    // A lock that leaves it out wins over composer.json.
    const stale = await runtimeOf({
      "composer.json": json({ require: { "symfony/asset-mapper": "7.4.*" } }),
      "composer.lock": lock([]),
    });
    expect(stale.assetMapper).toBeUndefined();
  });

  it("finds AssetMapper's importmap.php and the Tailwind bundle locked for production", async () => {
    const composer = json({ require: { "symfony/framework-bundle": "7.4.*" } });
    const both = await runtimeOf({
      "composer.json": composer,
      "composer.lock": lock([
        { name: "symfony/asset-mapper", version: "v7.4.0" },
        { name: "symfonycasts/tailwind-bundle", version: "v0.10.0" },
      ]),
      "importmap.php": "<?php\nreturn [];\n",
    });
    expect(both.assetMapper).toEqual({ importmap: true, tailwind: { binary: false } });
    const devTailwind = await runtimeOf({
      "composer.json": composer,
      "composer.lock": json({
        packages: [{ name: "symfony/asset-mapper", version: "v7.4.0" }],
        "packages-dev": [{ name: "symfonycasts/tailwind-bundle", version: "v0.10.0" }],
      }),
    });
    expect(devTailwind.assetMapper).toEqual({ importmap: false });
    const inFolder = await runtimeOf(
      {
        "apps/shop/composer.json": composer,
        "apps/shop/composer.lock": lock([{ name: "symfony/asset-mapper", version: "v7.4.0" }]),
        "apps/shop/importmap.php": "<?php\nreturn [];\n",
      },
      "apps/shop",
    );
    expect(inFolder.assetMapper).toEqual({ importmap: true });
    const unlockedTailwind = await runtimeOf({
      "composer.json": json({
        require: { "symfony/asset-mapper": "7.4.*", "symfonycasts/tailwind-bundle": "^0.10" },
      }),
    });
    expect(unlockedTailwind.assetMapper).toEqual({ importmap: false, tailwind: { binary: false } });
  });

  it("reads the Tailwind bundle's binary_version major and whether it names its own binary", async () => {
    const files = (config: string) => ({
      "composer.json": json({ require: { "symfony/framework-bundle": "7.4.*" } }),
      "composer.lock": lock([
        { name: "symfony/asset-mapper", version: "v7.4.0" },
        { name: "symfonycasts/tailwind-bundle", version: "v0.10.0" },
      ]),
      "config/packages/symfonycasts_tailwind.yaml": config,
    });
    const v3 = await runtimeOf(files("symfonycasts_tailwind:\n    binary_version: 'v3.4.17'\n"));
    expect(v3.assetMapper?.tailwind).toEqual({ major: 3, binary: false });
    const own = await runtimeOf(
      files(
        "symfonycasts_tailwind:\n    binary_version: v4.1.0\n    binary: node_modules/.bin/tailwindcss\n",
      ),
    );
    expect(own.assetMapper?.tailwind).toEqual({ major: 4, binary: true });
    for (const config of [
      "symfonycasts_tailwind:\n    input_css: assets/styles/app.css\n",
      "symfonycasts_tailwind:\n    binary_version: latest\n",
      "symfonycasts_tailwind: [unclosed\n",
    ]) {
      const unknown = await runtimeOf(files(config));
      expect(unknown.assetMapper?.tailwind, config).toEqual({ binary: false });
    }
  });

  it("tells classic WordPress from Bedrock, with wp-config.php and .htaccess", async () => {
    const classic = await runtimeOf({
      "wp-settings.php": "<?php\n",
      "wp-config.php": "<?php\n",
      ".htaccess": "RewriteEngine On\n",
      "index.php": "<?php\n",
    });
    expect(classic.wordpress).toEqual({
      layout: "classic",
      wpConfig: "wp-config.php",
      htaccess: ".htaccess",
    });

    const sampleOnly = await runtimeOf({ "wp-config-sample.php": "<?php\n", "wp-load.php": "" });
    expect(sampleOnly.wordpress).toEqual({ layout: "classic" });

    const bedrock = await runtimeOf({
      "composer.json": json({ require: { php: ">=8.2", "roots/wordpress": "^6.8" } }),
      "config/application.php": "<?php\n",
      "web/wp-config.php": "<?php\n",
      "web/.htaccess": "RewriteEngine On\n",
    });
    expect(bedrock.wordpress).toEqual({
      layout: "bedrock",
      wpConfig: "web/wp-config.php",
      htaccess: "web/.htaccess",
    });
  });

  it("finds WordPress installed with Composer under public/, with its WordPress and uploads folders", async () => {
    // WordPlate's: its content folder is public/ itself, where its plugins and themes go.
    const wordplate = await runtimeOf({
      "composer.json": json({
        require: { php: "^8.4", "roots/wordpress": "^7.2" },
        extra: {
          "installer-paths": {
            "public/mu-plugins/{$name}": ["type:wordpress-muplugin"],
            "public/plugins/{$name}": ["type:wordpress-plugin"],
            "public/themes/{$name}": ["type:wordpress-theme"],
          },
          "wordpress-install-dir": "public/wordpress",
        },
      }),
      "public/wp-config.php": "<?php\n",
      "public/index.php": "<?php\n",
    });
    expect(wordplate.wordpress).toEqual({
      layout: "composer",
      wpConfig: "public/wp-config.php",
      core: "public/wordpress",
      uploads: "public/uploads",
    });

    // public/wp beside public/wp-content, the folder an install-dir map names, and an .htaccess.
    const wpContent = await runtimeOf(
      {
        "apps/blog/composer.json": json({
          require: { "johnpbloch/wordpress": "^6.8" },
          extra: {
            "installer-paths": { "public/wp-content/plugins/{$name}/": ["type:wordpress-plugin"] },
            "wordpress-install-dir": { "johnpbloch/wordpress-core": "./public/wp/" },
          },
        }),
        "apps/blog/public/wp-config.php": "<?php\n",
        "apps/blog/public/.htaccess": "RewriteEngine On\n",
      },
      "apps/blog",
    );
    expect(wpContent.wordpress).toEqual({
      layout: "composer",
      wpConfig: "apps/blog/public/wp-config.php",
      htaccess: "apps/blog/public/.htaccess",
      core: "public/wp",
      uploads: "public/wp-content/uploads",
    });

    // No installer-paths: WordPress's own wp-content keeps the uploads.
    const ownContent = await runtimeOf({
      "composer.json": json({ extra: { "wordpress-install-dir": "public/wp" } }),
      "public/wp-config.php": "<?php\n",
    });
    expect(ownContent.wordpress).toEqual({
      layout: "composer",
      wpConfig: "public/wp-config.php",
      core: "public/wp",
      uploads: "public/wp/wp-content/uploads",
    });

    // A content folder outside public/ couldn't be served: WordPress's own is taken instead.
    const outside = await runtimeOf({
      "composer.json": json({
        extra: {
          "installer-paths": { "wp-content/plugins/{$name}/": ["type:wordpress-plugin"] },
          "wordpress-install-dir": "public/wp",
        },
      }),
      "public/wp-config.php": "<?php\n",
    });
    expect(outside.wordpress?.uploads).toBe("public/wp/wp-content/uploads");
  });

  it("finds no Composer-installed WordPress without public/wp-config.php or an install folder under public/", async () => {
    const extra = { "wordpress-install-dir": "public/wp" };
    const noConfig = await runtimeOf({
      "composer.json": json({ require: { "roots/wordpress": "^7.2" }, extra }),
      "public/index.php": "<?php\n",
    });
    expect(noConfig.wordpress).toBeUndefined();

    for (const dir of ["wordpress", "../public/wp", "public", "public/../wp", "public/w p"]) {
      const signals = await runtimeOf({
        "composer.json": json({ extra: { "wordpress-install-dir": dir } }),
        "public/wp-config.php": "<?php\n",
      });
      expect([dir, signals.wordpress]).toEqual([dir, undefined]);
    }
    // A setting that names no folder, and a map whose folders aren't text.
    for (const setting of [42, true, null, ["public/wp"], { "roots/wordpress-no-content": 7 }]) {
      const signals = await runtimeOf({
        "composer.json": json({ extra: { "wordpress-install-dir": setting } }),
        "public/wp-config.php": "<?php\n",
      });
      expect([setting, signals.wordpress]).toEqual([setting, undefined]);
    }
    // A composer.json that isn't JSON: no layout, and no error.
    const malformed = await runtimeOf({
      "composer.json": '{ "extra": { "wordpress-install-dir": "public/wp" ',
      "public/wp-config.php": "<?php\n",
    });
    expect(malformed.wordpress).toBeUndefined();
    // Without the setting, Composer installs WordPress into wordpress/, outside public/.
    const unset = await runtimeOf({
      "composer.json": json({ require: { "roots/wordpress": "^7.2" } }),
      "public/wp-config.php": "<?php\n",
    });
    expect(unset.wordpress).toBeUndefined();
  });
});

describe("the PHP minor version an app builds with", () => {
  it("offers the minors OpsCrew builds, oldest first", () => {
    expect(PHP_MINORS).toEqual(["8.2", "8.3", "8.4", "8.5"]);
  });

  it("takes the PHP composer.lock was resolved for (config.platform.php)", () => {
    expect(phpMinorFor({ require: "^8.2", platformOverride: "8.3.12" })).toEqual({
      minor: "8.3",
      from: "platform-override",
    });
    expect(phpMinorFor({ require: "^8.0", platformOverride: "8.1.0" })).toEqual({
      refused: expect.stringContaining("8.1"),
    });
  });

  it.each([
    ["^8.2", "8.5"],
    [">=8.1", "8.5"],
    ["^7.4|^8.0", "8.5"],
    ["^7.4 || ~8.2.0", "8.2"],
    [">=8.2 <8.4", "8.3"],
    [">=8.2,<8.4", "8.3"],
    ["8.3.*", "8.3"],
    ["~8.3.1", "8.3"],
    ["~8.2", "8.5"],
    ["<=8.4", "8.4"],
    [">8.3", "8.5"],
    [">=8.2.5 <8.3", "8.2"],
    ["8.2 - 8.3", "8.3"],
    ["8.4.1", "8.4"],
    ["8.*", "8.5"],
    ["*", "8.5"],
    ["^8.2@stable", "8.5"],
    [">=8.2,!=8.5.*", "8.4"],
    [">=8.2 !=8.*", undefined],
    [">=8.2,!=8.5.0", "8.5"],
    ["^8.4.0-RC1", "8.5"],
    [">=8.2 <8.4.0-dev", "8.3"],
    [">=8.2 <8.5.0-beta2", "8.4"],
  ])("takes the highest minor %s allows: %s", (require, minor) => {
    expect(phpMinorFor({ require })).toEqual(
      minor === undefined
        ? { refused: expect.stringContaining(require) }
        : { minor, from: "constraint" },
    );
  });

  it("meets both composer.json's constraint and composer.lock's platform", () => {
    expect(phpMinorFor({ require: "^8.2", lockPlatform: "<8.4" })).toEqual({
      minor: "8.3",
      from: "constraint",
    });
  });

  it("takes the newest minor when nothing constrains it", () => {
    expect(phpMinorFor({})).toEqual({ minor: "8.5", from: "latest" });
  });

  it("picks among the minors it is given (the pinned ones)", () => {
    expect(phpMinorFor({ require: "^8.2" }, ["8.2", "8.3"])).toEqual({
      minor: "8.3",
      from: "constraint",
    });
  });

  it("refuses a constraint no minor meets, or one it can't read, saying what to do", () => {
    const tooOld = phpMinorFor({ require: "^7.4" });
    expect(tooOld).toEqual({ refused: expect.stringContaining("^7.4") });
    expect("refused" in tooOld && tooOld.refused).toMatch(/8\.2, 8\.3, 8\.4 or 8\.5/);
    expect(phpMinorFor({ require: "dev-main" })).toEqual({
      refused: expect.stringContaining("dev-main"),
    });
    expect(phpMinorFor({ require: "^9.0" })).toEqual({
      refused: expect.stringContaining("^9.0"),
    });
  });

  it("derives the minor from the app's composer files", async () => {
    const signals = await runtimeOf({
      "composer.json": json({ require: { php: "^8.2" }, config: { platform: { php: "8.4.3" } } }),
      "composer.lock": lock([], {
        platform: { php: "^8.2" },
        "platform-overrides": { php: "8.4.3" },
      }),
    });
    expect(signals.phpVersion).toEqual({ minor: "8.4", from: "platform-override" });

    const lockOnly = await runtimeOf({
      "composer.json": json({ require: {} }),
      "composer.lock": lock([], { platform: { php: ">=8.2 <8.4" } }),
    });
    expect(lockOnly.phpVersion).toEqual({ minor: "8.3", from: "constraint" });
  });
});
