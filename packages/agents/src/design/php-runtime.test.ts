// Feature 083 (T8309): design's PHP runtime step: --set build.php*, precedence, the builder the
// runtime needs, the refusals, the own Dockerfile's strip diff, proposals and the plan's notes.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PhpRuntimeSignals } from "@opscrew/detect";
import { PECL_EXTENSIONS } from "@opscrew/iac-templates";
import {
  type AppBuild,
  AppBuildSchema,
  type DeployPlan,
  PHP_RUNTIMES,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { makeFacts, portainerPlan, testPlan } from "../testing";
import {
  behindProbeRule,
  designPhpBuild,
  type PhpBuildInput,
  phpPlanNotes,
  phpSetFlags,
  readPhpSiteTexts,
  WP_CRON_LINE,
  wordpressProbeNote,
  wordpressXmlrpcIgnored,
} from "./php-runtime";

const signals = (o: Partial<PhpRuntimeSignals> = {}): PhpRuntimeSignals => ({
  swooleExtensions: [],
  roadrunner: { packages: [], binary: false },
  phpVersion: { minor: "8.4", from: "constraint" },
  ...o,
});

const facts = (framework?: string): ProjectFacts =>
  makeFacts({
    languages: ["php"],
    packageManager: "none",
    frameworks: framework === undefined ? [] : [{ name: framework, path: "." }],
  });

const input = (o: Partial<PhpBuildInput> = {}): PhpBuildInput => ({
  facts: facts("laravel"),
  signals: signals(),
  needs: { extensions: [] },
  builder: "railpack",
  chosen: "auto",
  command: "opscrew design",
  ...o,
});

const recorded = (o: Partial<AppBuild> = {}): AppBuild => ({
  builder: "railpack",
  chosen: "auto",
  reason: "Railpack.",
  runtime: { language: "php", version: "8.4" },
  probe: "php",
  ...o,
});

/** The refusal `run` throws, message and hint. */
function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    const { message, hint } = error as { message: string; hint?: string };
    return `${message} ${hint ?? ""}`;
  }
  throw new Error("expected a refusal");
}

describe("phpSetFlags", () => {
  it("takes the PHP build settings and leaves the other flags to the managed cloud", () => {
    expect(
      phpSetFlags([
        "build.phpRuntime=php-fpm",
        "compute.service=ecs-fargate",
        "build.phpWorkers=6",
        "build.phpRequestTimeoutSeconds=300",
        "build.phpWorkers=8",
      ]),
    ).toEqual({
      settings: { phpRuntime: "php-fpm", phpWorkers: 8, phpRequestTimeoutSeconds: 300 },
      rest: ["compute.service=ecs-fargate"],
    });
    expect(phpSetFlags(undefined)).toEqual({ settings: {}, rest: [] });
    for (const phpRuntime of ["swoole", "roadrunner"]) {
      expect(phpSetFlags([`build.phpRuntime=${phpRuntime}`]).settings).toEqual({ phpRuntime });
    }
  });

  it("refuses another build field, a flag without a value, and a value the plan refuses", () => {
    expect(refusal(() => phpSetFlags(["build.phpVersion=8.3"]))).toContain(
      "--set build.phpVersion=8.3 names no build setting opscrew design takes.",
    );
    expect(refusal(() => phpSetFlags(["build.phpWorkers"]))).toContain(
      "--set build.phpWorkers has no value.",
    );
    expect(refusal(() => phpSetFlags(["build.phpWorkers=0"]))).toBe(
      "--set build.phpWorkers=0: build.phpWorkers takes a whole number from 1 to 256. Change the value of --set build.phpWorkers, then run opscrew design again.",
    );
    expect(refusal(() => phpSetFlags(["build.phpMaxRequests=many"]))).toBe(
      "--set build.phpMaxRequests=many: build.phpMaxRequests takes a whole number from 1 to 1000000. Change the value of --set build.phpMaxRequests, then run opscrew design again.",
    );
    expect(refusal(() => phpSetFlags(["build.phpMemoryLimitMb=1.5"]))).toContain(
      "build.phpMemoryLimitMb takes a whole number from 32 to 16384.",
    );
    expect(refusal(() => phpSetFlags(["build.phpSwooleExtension=ext"]))).toContain(
      '--set build.phpSwooleExtension=ext: build.phpSwooleExtension takes "swoole" or "openswoole".',
    );
    expect(refusal(() => phpSetFlags(["build.phpRuntime=apache"]))).toContain(
      '--set build.phpRuntime=apache: build.phpRuntime takes "frankenphp", "frankenphp-octane", "php-fpm", "swoole" or "roadrunner".',
    );
  });
});

describe("designPhpBuild", () => {
  it("builds a set runtime with OpsCrew's Dockerfile on detection's PHP minor, with the plan diff", () => {
    const result = designPhpBuild(
      input({ set: { phpRuntime: "php-fpm", phpWorkers: 6 }, recorded: recorded() }),
    );
    expect(result.builder).toBe("generated-dockerfile");
    expect(result.reason).toBe(
      'phpRuntime "php-fpm" (--set build.phpRuntime) runs in the Dockerfile OpsCrew writes for it: PHP-FPM behind nginx, as a non-root user.',
    );
    expect(result.settings).toEqual({ phpRuntime: "php-fpm", phpWorkers: 6, phpVersion: "8.4" });
    expect(result.lines).toEqual([
      "The PHP build changes in opscrew/plan.yaml:",
      "  app.build.builder: railpack → generated-dockerfile",
      "  + app.build.phpRuntime: php-fpm",
      "  + app.build.phpVersion: 8.4",
      "  + app.build.phpWorkers: 6",
    ]);
  });

  it("takes --set over opscrew/declared.yaml over the user's edits of plan.yaml", () => {
    const result = designPhpBuild(
      input({
        set: { phpWorkers: 4 },
        declared: {
          settings: { phpWorkers: 6, phpMaxRequests: 200 },
          file: "opscrew/declared.yaml",
        },
        recorded: recorded({
          builder: "generated-dockerfile",
          phpRuntime: "php-fpm",
          phpVersion: "8.4",
          phpWorkers: 9,
          phpMaxRequests: 100,
          phpMemoryLimitMb: 512,
        }),
      }),
    );
    expect(result.settings).toEqual({
      phpRuntime: "php-fpm",
      phpVersion: "8.4",
      phpWorkers: 4,
      phpMaxRequests: 200,
      phpMemoryLimitMb: 512,
    });
    expect(result.lines).toEqual([
      "The PHP build changes in opscrew/plan.yaml:",
      "  app.build.phpWorkers: 9 → 4",
      "  app.build.phpMaxRequests: 100 → 200",
    ]);
  });

  it("refuses a runtime the app's framework can't use, and plain PHP on RoadRunner without .rr.yaml", () => {
    expect(
      refusal(() =>
        designPhpBuild(
          input({ facts: facts("wordpress"), set: { phpRuntime: "frankenphp-octane" } }),
        ),
      ),
    ).toBe(
      '--set build.phpRuntime is "frankenphp-octane", which serves only a Laravel app, and this is a WordPress site. Set it to "frankenphp" or "php-fpm", or remove it, then run opscrew design again.',
    );
    const roadrunner = { phpRuntime: "roadrunner" } as const;
    expect(refusal(() => designPhpBuild(input({ facts: facts(), set: roadrunner })))).toContain(
      "serves a plain PHP app only with the app's own .rr.yaml, and OpsCrew found none",
    );
    expect(
      designPhpBuild(
        input({
          facts: facts(),
          signals: signals({ roadrunner: { packages: [], binary: true, config: ".rr.yaml" } }),
          set: roadrunner,
        }),
      ).builder,
    ).toBe("generated-dockerfile");
    expect(
      refusal(() =>
        designPhpBuild(input({ facts: facts("symfony"), set: { phpRuntime: "swoole" } })),
      ),
    ).toBe(
      '--set build.phpRuntime is "swoole", which serves only a Laravel app, and this is a Symfony app. Set it to "frankenphp" or "php-fpm", or remove it, then run opscrew design again.',
    );
  });

  it("refuses Symfony's build warm-up outside Symfony and Laravel's config cache outside Laravel", () => {
    expect(
      refusal(() =>
        designPhpBuild(
          input({
            declared: {
              settings: { phpRuntime: "php-fpm", phpSymfonyBuildWarmup: true },
              file: "opscrew/declared.yaml",
            },
          }),
        ),
      ),
    ).toContain(
      "app.build.phpSymfonyBuildWarmup in opscrew/declared.yaml is only for a Symfony app, and this is a Laravel app.",
    );
    expect(
      refusal(() =>
        designPhpBuild(
          input({
            facts: facts("symfony"),
            set: { phpRuntime: "php-fpm" },
            recorded: recorded({ phpConfigCache: false }),
          }),
        ),
      ),
    ).toContain("app.build.phpConfigCache in opscrew/plan.yaml is only for a Laravel app");
  });

  it("refuses settings only OpsCrew's Dockerfile applies on standard FrankenPHP", () => {
    expect(refusal(() => designPhpBuild(input({ set: { phpWorkers: 4 } })))).toBe(
      "--set build.phpWorkers is only for a PHP runtime OpsCrew writes the Dockerfile for, and this app's runtime is standard FrankenPHP (app.build.phpRuntime left out), which Railpack builds. Choose one, such as `opscrew design --set build.phpRuntime=frankenphp-octane`, or remove it.",
    );
    expect(designPhpBuild(input({ set: { phpRuntime: "frankenphp" } })).builder).toBe("railpack");
    // Explicit standard FrankenPHP is named as such.
    expect(
      refusal(() =>
        designPhpBuild(
          input({
            set: { phpRuntime: "frankenphp" },
            declared: { settings: { phpWorkers: 4 }, file: "opscrew/declared.yaml" },
          }),
        ),
      ),
    ).toContain(
      "app.build.phpWorkers in opscrew/declared.yaml is only for a PHP runtime OpsCrew writes the Dockerfile for, and this app's runtime is standard FrankenPHP (--set build.phpRuntime), which Railpack builds.",
    );
  });

  it("drops the PHP settings only plan.yaml keeps when the runtime goes back to standard FrankenPHP", () => {
    const fpm = recorded({
      builder: "generated-dockerfile",
      phpRuntime: "php-fpm",
      phpVersion: "8.4",
      phpWorkers: 2,
    });
    for (const o of [
      { set: { phpRuntime: "frankenphp" as const }, recorded: fpm },
      // phpRuntime removed from plan.yaml by hand.
      { recorded: { ...fpm, phpRuntime: undefined } },
    ]) {
      const result = designPhpBuild(input(o));
      expect(result.builder).toBe("railpack");
      expect(result.settings).toEqual(o.set ?? {});
      expect(result.lines.slice(0, 2)).toEqual([
        "The PHP build changes in opscrew/plan.yaml:",
        "  app.build.builder: generated-dockerfile → railpack",
      ]);
      expect(result.lines).toContain("  - app.build.phpVersion: 8.4");
      expect(result.lines).toContain("  - app.build.phpWorkers: 2");
    }
    // What --set or declared.yaml gives is still refused.
    expect(
      refusal(() =>
        designPhpBuild(input({ set: { phpRuntime: "frankenphp", phpWorkers: 3 }, recorded: fpm })),
      ),
    ).toContain(
      "--set build.phpWorkers is only for a PHP runtime OpsCrew writes the Dockerfile for",
    );
  });

  it("names standard FrankenPHP when the user chose OpsCrew's Dockerfile with it", () => {
    expect(
      refusal(() =>
        designPhpBuild(
          input({
            builder: "generated-dockerfile",
            chosen: "user",
            set: { phpRuntime: "frankenphp" },
          }),
        ),
      ),
    ).toBe(
      "OpsCrew's Dockerfile for a PHP app serves one of its PHP runtimes, and app.build.phpRuntime (--set build.phpRuntime) is standard FrankenPHP, which Railpack builds. Set another, such as `opscrew design --set build.phpRuntime=frankenphp-octane`, or set app.build.builder to railpack.",
    );
  });

  it("refuses a runtime on a builder the user chose other than OpsCrew's Dockerfile", () => {
    expect(
      refusal(() =>
        designPhpBuild(input({ chosen: "user", set: { phpRuntime: "frankenphp-octane" } })),
      ),
    ).toContain(
      'You chose builder railpack (app.build.builder), but phpRuntime "frankenphp-octane" (--set build.phpRuntime) runs only in the Dockerfile OpsCrew writes for it.',
    );
    expect(
      refusal(() => designPhpBuild(input({ builder: "generated-dockerfile", chosen: "user" }))),
    ).toContain("OpsCrew's Dockerfile for a PHP app serves one of its PHP runtimes");
  });

  it("leaves out for the user's own Dockerfile what only OpsCrew's applies, with the plan diff", () => {
    const result = designPhpBuild(
      input({
        builder: "own-dockerfile",
        declared: {
          settings: { phpRuntime: "php-fpm", phpWorkers: 6, phpVersion: "8.3" },
          file: "opscrew/declared.yaml",
        },
        set: { phpRequestTimeoutSeconds: 120 },
      }),
    );
    expect(result.builder).toBe("own-dockerfile");
    expect(result.settings).toEqual({ phpRuntime: "php-fpm" });
    expect(result.lines).toEqual([
      "Your own Dockerfile builds the image, and OpsCrew never rewrites it or its entrypoint, so these settings are left out of opscrew/plan.yaml; make the change in your Dockerfile instead:",
      "  - app.build.phpVersion: 8.3 (app.build.phpVersion in opscrew/declared.yaml)",
      "  - app.build.phpWorkers: 6 (app.build.phpWorkers in opscrew/declared.yaml)",
      "  - app.build.phpRequestTimeoutSeconds: 120 (--set build.phpRequestTimeoutSeconds)",
    ]);
  });

  it("refuses an app no pinned PHP minor fits, and warns when the user's minor isn't the app's", () => {
    const refused = signals({
      phpVersion: { refused: "No pinned PHP fits ^7.4: require PHP 8.2 or later." },
    });
    expect(
      refusal(() => designPhpBuild(input({ signals: refused, set: { phpRuntime: "php-fpm" } }))),
    ).toContain("No pinned PHP fits ^7.4");
    const kept = designPhpBuild(
      input({ set: { phpRuntime: "php-fpm" }, recorded: recorded({ phpVersion: "8.3" }) }),
    );
    expect(kept.settings.phpVersion).toBe("8.3");
    expect(kept.warnings).toEqual([
      "app.build.phpVersion in opscrew/plan.yaml is PHP 8.3, and the app's composer files ask for PHP 8.4: Composer refuses packages locked for another PHP. Set it to 8.4, or update composer.lock for 8.3.",
    ]);
  });

  it("refuses the extensions OpsCrew can't build, saying how to ask for one", () => {
    const message = refusal(() =>
      designPhpBuild(
        input({
          set: { phpRuntime: "php-fpm" },
          needs: { extensions: ["grpc", "intl", "redis", "zend-opcache", "made_up"] },
        }),
      ),
    );
    expect(message).toContain("OpsCrew can't build the image the Laravel app needs on PHP 8.4:");
    expect(message).toContain(
      `- The PHP extension "grpc" (composer.json's ext-grpc) isn't pinned in OpsCrew yet, so OpsCrew's Dockerfile can't build it.`,
    );
    expect(message).toContain('- OpsCrew has no pinned version of the PHP extension "made_up"');
    expect(message).not.toMatch(/intl|redis|opcache/);
    expect(message).toContain(
      "To ask for an extension, open an issue on OpsCrew's issue tracker naming it and the PHP version; meanwhile, build the image with your own Dockerfile (app.build.builder own-dockerfile)",
    );
    for (const name of ["pcov", "xdebug", "yaml"]) {
      expect(
        refusal(() =>
          designPhpBuild(input({ set: { phpRuntime: "php-fpm" }, needs: { extensions: [name] } })),
        ),
      ).toContain(`"${name}" (composer.json's ext-${name}) isn't pinned in OpsCrew yet`);
    }
  });

  it("refuses OpenSwoole on PHP 8.2, which its pin leaves out, naming Swoole as the way on", () => {
    const swoole = { phpRuntime: "swoole", phpSwooleExtension: "openswoole" } as const;
    expect(
      refusal(() =>
        designPhpBuild(
          input({
            signals: signals({ phpVersion: { minor: "8.2", from: "constraint" } }),
            set: swoole,
            needs: { extensions: ["openswoole"] },
          }),
        ),
      ),
    ).toContain(
      'OpsCrew has no verified pin of OpenSwoole for PHP 8.2 (only 8.3, 8.4, 8.5): set app.build.phpVersion to one of those, or set app.build.phpSwooleExtension to "swoole" and remove ext-openswoole from composer.json.',
    );
  });

  it("takes the one Swoole extension the app requires, and refuses to run it on the other", () => {
    const design = (required: ("openswoole" | "swoole")[], set: PhpBuildInput["set"] = {}) =>
      designPhpBuild(
        input({
          signals: signals({ swooleExtensions: required }),
          needs: { extensions: required },
          set: { phpRuntime: "swoole", ...set },
        }),
      );
    expect(design([]).settings).toEqual({ phpRuntime: "swoole", phpVersion: "8.4" });
    expect(design(["openswoole"]).settings.phpSwooleExtension).toBe("openswoole");
    const both = (other: string, chosen: string) =>
      `The app requires the PHP extension ${other} (composer.json's ext-${other}), and app.build.phpSwooleExtension is "${chosen}": the two can't be loaded together. Set app.build.phpSwooleExtension to "${other}", or remove ext-${other} from composer.json.`;
    expect(refusal(() => design(["openswoole"], { phpSwooleExtension: "swoole" }))).toContain(
      both("openswoole", "swoole"),
    );
    expect(refusal(() => design(["swoole"], { phpSwooleExtension: "openswoole" }))).toContain(
      both("swoole", "openswoole"),
    );
    expect(refusal(() => design(["openswoole", "swoole"]))).toContain(
      "The app requires both ext-swoole and ext-openswoole, which can't be loaded together: remove one of them from composer.json.",
    );
  });

  it("leaves Swoole's own settings behind when the app moves to another runtime", () => {
    const swoole = recorded({
      builder: "generated-dockerfile",
      phpRuntime: "swoole",
      phpVersion: "8.4",
      phpSwooleExtension: "openswoole",
      phpTaskWorkers: 2,
      phpWorkers: 3,
    });
    const app = {
      signals: signals({ octane: { server: "swoole" }, swooleExtensions: ["openswoole"] }),
      needs: { extensions: ["openswoole"] },
      recorded: swoole,
    } satisfies Partial<PhpBuildInput>;
    for (const phpRuntime of PHP_RUNTIMES.filter((r) => r !== "swoole")) {
      // OpsCrew has no openswoole for the other images, so the app stops requiring it.
      const design = designPhpBuild(
        input({ ...app, needs: { extensions: [] }, set: { phpRuntime } }),
      );
      expect(design.settings, phpRuntime).not.toHaveProperty("phpSwooleExtension");
      expect(design.settings, phpRuntime).not.toHaveProperty("phpTaskWorkers");
      expect(design.lines, phpRuntime).toEqual(
        expect.arrayContaining([
          "  - app.build.phpSwooleExtension: openswoole",
          "  - app.build.phpTaskWorkers: 2",
        ]),
      );
      // What the plan's own rule takes, and the settings every other runtime has too stay.
      expect(
        AppBuildSchema.safeParse(recorded({ builder: design.builder, ...design.settings })).success,
        phpRuntime,
      ).toBe(true);
      if (phpRuntime !== "frankenphp") expect(design.settings.phpWorkers).toBe(3);
    }
    // On Swoole they stay, and one the user gives now with another runtime isn't dropped in
    // silence: the plan's rule refuses it.
    expect(designPhpBuild(input(app)).settings).toMatchObject({
      phpSwooleExtension: "openswoole",
      phpTaskWorkers: 2,
    });
    for (const given of [
      { set: { phpRuntime: "php-fpm", phpTaskWorkers: 4 } },
      {
        set: { phpRuntime: "php-fpm" },
        declared: { settings: { phpTaskWorkers: 4 }, file: "opscrew/declared.yaml" },
      },
    ] satisfies Partial<PhpBuildInput>[]) {
      const { builder, settings } = designPhpBuild(
        input({ ...app, needs: { extensions: [] }, ...given }),
      );
      expect(settings.phpTaskWorkers).toBe(4);
      expect(AppBuildSchema.safeParse(recorded({ builder, ...settings })).success).toBe(false);
    }
  });

  it("names the Swoole version OpsCrew installs when the app asks for one", () => {
    const design = (
      extension: "openswoole" | "swoole",
      required: ("openswoole" | "swoole")[],
      o: Partial<PhpBuildInput> = {},
    ) =>
      designPhpBuild(
        input({
          signals: signals({ octane: { server: "swoole" }, swooleExtensions: required }),
          needs: { extensions: required },
          set: { phpRuntime: "swoole", phpSwooleExtension: extension },
          ...o,
        }),
      );
    for (const [extension, title] of [
      ["swoole", "Swoole"],
      ["openswoole", "OpenSwoole"],
    ] as const) {
      const note = `OpsCrew installs ${title} ${PECL_EXTENSIONS[extension].version}: the version the app's Composer packages ask for (ext-${extension}) must allow it, or the image's build fails.`;
      expect(design(extension, [extension]).lines).toContain(note);
      // With the proposal too, but not on each design after that, nor to an app that asks for none.
      expect(design(extension, [extension], { set: {} }).lines.at(-1)).toBe(note);
      const after = design(extension, [extension], {
        set: {},
        recorded: recorded({
          builder: "generated-dockerfile",
          phpRuntime: "swoole",
          phpVersion: "8.4",
          phpSwooleExtension: extension,
        }),
      });
      expect(after.lines).toEqual([]);
      expect(design(extension, []).lines).toEqual([]);
    }
  });

  it("refuses Symfony's Tailwind binaries PHP-FPM's Alpine image can't run", () => {
    const symfony = (tailwind: { major?: number; binary: boolean }) =>
      input({
        facts: facts("symfony"),
        signals: signals({ assetMapper: { importmap: true, tailwind } }),
        set: { phpRuntime: "php-fpm" },
      });
    expect(refusal(() => designPhpBuild(symfony({ binary: true, major: 4 })))).toContain(
      "Drop binary and set binary_version to a v4 release, or build with your own Dockerfile",
    );
    expect(refusal(() => designPhpBuild(symfony({ binary: false, major: 3 })))).toContain(
      "Set binary_version to a v4 release, or build with your own Dockerfile on a glibc image",
    );
    expect(designPhpBuild(symfony({ binary: false, major: 4 })).builder).toBe(
      "generated-dockerfile",
    );
    expect(designPhpBuild(symfony({ binary: false })).builder).toBe("generated-dockerfile");
  });

  it("proposes a runtime from detection with the --set that applies it and its plan diff", () => {
    const octane = designPhpBuild(
      input({
        signals: signals({ octane: { server: "frankenphp", config: "config/octane.php" } }),
      }),
    );
    expect(octane.builder).toBe("railpack");
    expect(octane.settings).toEqual({});
    expect(octane.lines).toEqual([
      "The app uses Laravel Octane with FrankenPHP (config/octane.php): OpsCrew can serve it with Octane's workers, which keep the app booted between requests. To do so, run `opscrew design --set build.phpRuntime=frankenphp-octane`; opscrew/plan.yaml would change:",
      "  app.build.builder: railpack → generated-dockerfile",
      "  + app.build.phpRuntime: frankenphp-octane",
      "  + app.build.phpVersion: 8.4",
    ]);
    const wordpress = designPhpBuild(
      input({ facts: facts("wordpress"), command: "opscrew design --app blog" }),
    );
    expect(wordpress.lines[0]).toContain(
      "To do so, run `opscrew design --app blog --set build.phpRuntime=php-fpm`",
    );
    expect(designPhpBuild(input({ facts: facts() })).lines).toEqual([]);
    // WordPress's diff names its settings and cron job changes too.
    const site = designPhpBuild(
      input({
        facts: {
          ...facts("wordpress"),
          envVars: [
            {
              name: "WP_SITEURL",
              files: [".env.example"],
              clientExposed: false,
              secretLikely: false,
            },
          ],
        },
        signals: signals({ wordpress: { layout: "classic" } }),
      }),
    );
    expect(site.lines.slice(1)).toEqual([
      "  app.build.builder: railpack → generated-dockerfile",
      "  + app.build.phpRuntime: php-fpm",
      "  + app.build.phpVersion: 8.4",
      "  - app.env: WP_SITEURL (the image sets it from WP_HOME)",
      "  + processes.cron: wp-cron (*/5 * * * *: php wp-cron.php)",
    ]);
  });

  it("proposes the server an Octane app already uses, and leaves its build as it was", () => {
    for (const [server, title] of [
      ["swoole", "Swoole"],
      ["roadrunner", "RoadRunner"],
    ] as const) {
      const design = designPhpBuild(
        input({
          signals: signals({ octane: { server, config: "config/octane.php" } }),
          recorded: recorded(),
        }),
      );
      expect(design.builder).toBe("railpack");
      expect(design.settings).toEqual({});
      expect(design.warnings).toEqual([]);
      expect(design.lines).toEqual([
        `The app uses Laravel Octane with ${title} (config/octane.php): OpsCrew can serve it with Octane's workers, which keep the app booted between requests. To do so, run \`opscrew design --set build.phpRuntime=${server}\`; opscrew/plan.yaml would change:`,
        "  app.build.builder: railpack → generated-dockerfile",
        `  + app.build.phpRuntime: ${server}`,
        "  + app.build.phpVersion: 8.4",
      ]);
      // A refusal's example names it too.
      expect(
        refusal(() =>
          designPhpBuild(
            input({ signals: signals({ octane: { server } }), set: { phpWorkers: 4 } }),
          ),
        ),
      ).toContain(`Choose one, such as \`opscrew design --set build.phpRuntime=${server}\``);
    }
    // The extension the app requires is in the diff, as the --set would record it.
    const openswoole = (minor: string) =>
      designPhpBuild(
        input({
          signals: signals({
            octane: { server: "swoole" },
            swooleExtensions: ["openswoole"],
            phpVersion: { minor, from: "constraint" },
          }),
          needs: { extensions: ["openswoole"] },
        }),
      ).lines;
    expect(openswoole("8.4").slice(1, -1)).toEqual([
      "  app.build.builder: railpack → generated-dockerfile",
      "  + app.build.phpRuntime: swoole",
      "  + app.build.phpVersion: 8.4",
      "  + app.build.phpSwooleExtension: openswoole",
    ]);
    // OpenSwoole has no pin for PHP 8.2, so the --set would be refused.
    expect(openswoole("8.2")).toEqual([]);
  });

  it("proposes no runtime the --set would refuse", () => {
    // An extension OpsCrew can't build.
    expect(
      designPhpBuild(input({ facts: facts("symfony"), needs: { extensions: ["grpc"] } })).lines,
    ).toEqual([]);
    // Symfony's Tailwind binary that PHP-FPM's Alpine image can't run.
    expect(
      designPhpBuild(
        input({
          facts: facts("symfony"),
          signals: signals({
            assetMapper: { importmap: true, tailwind: { major: 3, binary: false } },
          }),
        }),
      ).lines,
    ).toEqual([]);
    // No PHP minor OpsCrew pins.
    expect(
      designPhpBuild(
        input({
          facts: facts("wordpress"),
          signals: signals({ phpVersion: { refused: "No pinned PHP fits ^7.4." } }),
        }),
      ).lines,
    ).toEqual([]);
    expect(
      designPhpBuild(input({ builder: "own-dockerfile", facts: facts("wordpress") })).lines,
    ).toEqual([]);
  });
});

/** A plan built by OpsCrew's Dockerfile with `build`'s PHP fields. */
function phpPlan(build: Partial<AppBuild>, o: Partial<DeployPlan> = {}): DeployPlan {
  const base = testPlan();
  return {
    ...base,
    ...o,
    app: {
      ...base.app,
      memoryMb: 1024,
      build: {
        builder: "generated-dockerfile",
        chosen: "auto",
        reason: "PHP.",
        runtime: { language: "php", version: "8.4" },
        probe: "php",
        phpVersion: "8.4",
        ...build,
      } as AppBuild,
    },
  };
}

// T8313: a WordPress site signs in at /wp-login.php and is run from /wp-admin.
describe("wordpressProbeNote", () => {
  it("says which probe paths stay blocked and which are open, for a WordPress site behind the rule", () => {
    const note = wordpressProbeNote(facts("wordpress"), true);
    expect(note).toContain("/.env, /.git, /xmlrpc.php and /phpmyadmin");
    expect(note).toContain("leaves /wp-admin and /wp-login.php open so you can sign in");
  });

  it("says nothing for any other app, or without the rule", () => {
    expect(wordpressProbeNote(facts("laravel"), true)).toBeUndefined();
    expect(wordpressProbeNote(facts("wordpress"), false)).toBeUndefined();
    expect(wordpressProbeNote(facts("laravel"), true, true)).toBeUndefined();
    expect(wordpressProbeNote(facts("wordpress"), false, true)).toBeUndefined();
  });

  // T8315: Jetpack and the WordPress mobile apps call /xmlrpc.php.
  it("names the setting that opens xmlrpc.php, and says when it is open", () => {
    const blocked = wordpressProbeNote(facts("wordpress"), true);
    expect(blocked).toBe(wordpressProbeNote(facts("wordpress"), true, false));
    expect(blocked).toContain(
      "Jetpack and the WordPress mobile apps call /xmlrpc.php: to open it for them, set security.wordpressXmlrpc: true in opscrew/plan.yaml, then run opscrew provision.",
    );
    expect(wordpressProbeNote(facts("wordpress"), true, true)).toBe(
      "The edge in front of this WordPress site blocks probes for /.env, /.git and /phpmyadmin, and leaves /wp-admin and /wp-login.php open so you can sign in, and /xmlrpc.php for Jetpack and the WordPress mobile apps (security.wordpressXmlrpc in opscrew/plan.yaml).",
    );
  });
});

describe("wordpressXmlrpcIgnored", () => {
  const plan = (wordpressXmlrpc?: boolean): DeployPlan => {
    const base = testPlan({ domain: "blog.example.com" });
    return wordpressXmlrpc === undefined
      ? base
      : { ...base, security: { ...base.security, wordpressXmlrpc } };
  };

  it("says the setting changes nothing for an app that isn't a WordPress site", () => {
    expect(wordpressXmlrpcIgnored(plan(true).security, facts("laravel"))).toBe(
      "security.wordpressXmlrpc is set in opscrew/plan.yaml, but this app isn't a WordPress site, so it changes nothing: an edge's probe rule in front of it still blocks /xmlrpc.php. Remove the setting.",
    );
    expect(wordpressXmlrpcIgnored(plan(true).security, facts())).toBeDefined();
  });

  it("says nothing for a WordPress site, or without the setting", () => {
    expect(wordpressXmlrpcIgnored(plan(true).security, facts("wordpress"))).toBeUndefined();
    expect(wordpressXmlrpcIgnored(plan(false).security, facts("laravel"))).toBeUndefined();
    expect(wordpressXmlrpcIgnored(plan().security, facts("laravel"))).toBeUndefined();
  });
});

// T8313 review round 1: the note only where a probe rule is in front of the site.
describe("behindProbeRule", () => {
  const cloudflare = () => testPlan({ domain: "blog.example.com" });
  const edge = (id: string, proxied: boolean): DeployPlan => {
    const plan = cloudflare();
    return { ...plan, dns: { ...plan.dns, provider: id, proxied } } as DeployPlan;
  };

  it("is true behind Cloudflare's rule and behind a proxying Bunny.net, Gcore or Fastly", () => {
    expect(behindProbeRule(cloudflare())).toBe(true);
    for (const id of ["bunny", "gcore", "fastly"]) {
      expect(behindProbeRule(edge(id, true)), id).toBe(true);
    }
    // Portainer serving the app through its Cloudflare tunnel.
    expect(behindProbeRule(portainerPlan({ web: { mode: "tunnel" } }))).toBe(true);
  });

  it("is false without a domain, and with the probe rule turned off", () => {
    expect(behindProbeRule(testPlan())).toBe(false);
    const off = cloudflare();
    expect(behindProbeRule({ ...off, security: { ...off.security, wafCustomRules: false } })).toBe(
      false,
    );
    const edgeOff = edge("bunny", true);
    expect(
      behindProbeRule({
        ...edgeOff,
        security: { ...edgeOff.security, wafCustomRules: false },
      }),
    ).toBe(false);
  });

  it("is false on the user's Portainer without the tunnel: OpsCrew puts no rule in front of it", () => {
    expect(behindProbeRule(portainerPlan({ web: { mode: "proxy", port: 8080 } }))).toBe(false);
    expect(behindProbeRule(portainerPlan({ web: { mode: "caddy" } }))).toBe(false);
  });

  it("is false for Cloudflare with DNS-only records: requests go straight to the server (round 2, A)", () => {
    const plan = cloudflare();
    expect(behindProbeRule({ ...plan, dns: { ...plan.dns, proxied: false } })).toBe(false);
  });

  it("is false for Bunny.net or Gcore that only holds the DNS (dns.proxied false)", () => {
    for (const id of ["bunny", "gcore"]) {
      expect(behindProbeRule(edge(id, false)), id).toBe(false);
    }
  });
});

describe("phpPlanNotes", () => {
  it("notes the workers' worst case against the container's memory with the figures, calmly", () => {
    const { lines, warnings } = phpPlanNotes(
      phpPlan({ phpRuntime: "php-fpm" }),
      facts("laravel"),
      {},
    );
    expect(warnings).toEqual([]);
    expect(lines).toEqual([
      "A note on PHP's memory: 8 PHP workers (sized when the container starts from its CPUs (2 when it has no CPU limit) and its 1024 MiB) with memory_limit 256M could use up to 2048 MiB if every one reached its limit at once, more than the 1024 MiB the container has. Requests rarely come near memory_limit, so this is common and usually fine. If the app runs out of memory, lower the workers (--set build.phpWorkers=<n>) or memory_limit (--set build.phpMemoryLimitMb=<MB>), or give the app more memory (app.memoryMb in opscrew/plan.yaml).",
    ]);
    expect(
      phpPlanNotes(phpPlan({ phpRuntime: "php-fpm", phpWorkers: 2 }), facts("laravel"), {}).lines,
    ).toEqual([]);
    expect(
      phpPlanNotes(phpPlan({ builder: "railpack", phpVersion: undefined }), facts("laravel"), {})
        .lines,
    ).toEqual([]);
  });

  it("warns of Swoole's wait on a recreate deploy, and of an Octane config without state_file", () => {
    const swoole = phpPlan(
      { phpRuntime: "swoole", phpWorkers: 2 },
      {
        deploy: { ...testPlan().deploy, strategy: "recreate" },
      },
    );
    const { warnings } = phpPlanNotes(swoole, facts("laravel"), {
      octaneConfig: "<?php return ['server' => env('OCTANE_SERVER', 'swoole')];",
    });
    expect(warnings[0]).toContain("Swoole waits its whole max_wait_time");
    expect(warnings[1]).toContain(
      "The app's config/octane.php was published before Octane v2.18.0 and has no state_file",
    );
    const published = phpPlanNotes(swoole, facts("laravel"), {
      octaneConfig:
        "<?php return ['state_file' => env('OCTANE_STATE_FILE', storage_path('logs/octane-server-state.json'))];",
    });
    expect(published.warnings).toHaveLength(1);
    // FrankenPHP's Octane reads no state file.
    expect(
      phpPlanNotes(phpPlan({ phpRuntime: "frankenphp-octane", phpWorkers: 2 }), facts("laravel"), {
        octaneConfig: "<?php return [];",
      }).warnings,
    ).toEqual([]);
  });

  it("warns that WP-Cron runs on page loads when the site's own settings don't read DISABLE_WP_CRON", () => {
    const plan = phpPlan({ phpRuntime: "php-fpm", phpWorkers: 2 });
    const classic = phpPlanNotes(plan, facts("wordpress"), {
      wordpressConfig: {
        path: "wp-config.php",
        text: "<?php define('DB_NAME', 'x');",
      },
    });
    expect(classic.warnings).toEqual([
      "The site's wp-config.php doesn't read DISABLE_WP_CRON from the environment, so WP-Cron also runs on page loads, besides the wp-cron job OpsCrew schedules every 5 minutes (WordPress's lock keeps the two from overlapping). To run it on the schedule only, add define('DISABLE_WP_CRON', getenv('DISABLE_WP_CRON') === 'true'); to wp-config.php; `opscrew adapt` proposes it.",
    ]);
    for (const text of [
      "<?php Config::define('DISABLE_WP_CRON', env('DISABLE_WP_CRON') ?: false);",
      "<?php define('DISABLE_WP_CRON', getenv('DISABLE_WP_CRON') === 'true');",
      "<?php define( 'DISABLE_WP_CRON', true );",
    ]) {
      expect(
        phpPlanNotes(plan, facts("wordpress"), {
          wordpressConfig: { path: "config/application.php", text },
        }).warnings,
      ).toEqual([]);
    }
    expect(WP_CRON_LINE).toBe("define('DISABLE_WP_CRON', getenv('DISABLE_WP_CRON') === 'true');");
  });
});

describe("readPhpSiteTexts", () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root !== undefined) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  it("reads Octane's config and the WordPress settings that would read DISABLE_WP_CRON", async () => {
    root = await mkdtemp(join(tmpdir(), "opscrew-php-texts-"));
    const files = {
      "site/config/octane.php": "<?php // octane\n",
      "site/web/wp-config.php": "<?php // loads application.php\n",
      "site/config/application.php": "<?php // bedrock\n",
    };
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    }
    expect(
      await readPhpSiteTexts(
        root,
        signals({
          octane: { config: "site/config/octane.php" },
          wordpress: { layout: "bedrock", wpConfig: "site/web/wp-config.php" },
        }),
      ),
    ).toEqual({
      octaneConfig: "<?php // octane\n",
      wordpressConfig: {
        path: "site/config/application.php",
        text: "<?php // bedrock\n",
      },
    });
    expect(await readPhpSiteTexts(root, signals())).toEqual({});
  });
});
