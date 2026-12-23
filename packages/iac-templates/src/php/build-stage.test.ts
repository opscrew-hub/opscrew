import type { PhpFramework, ProjectFacts } from "@opscrew/plan-schema";
import { checkPhpRuntimeConfig } from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { IMAGES } from "../pins";
import { type PhpBuildStagesOptions, phpBuildStages } from "./build-stage";
import { phpEntrypointEnv } from "./entrypoint";
import type { SizedPhpRuntime } from "./sizer";

function facts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return {
    name: "app",
    languages: ["php"],
    packageManager: "none",
    frameworks: [{ name: "laravel", path: "." }],
    appKind: "fullstack",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: {},
    envVars: [],
    services: [],
    docker: {},
    monorepo: false,
    appDir: ".",
    git: {},
    ...overrides,
  };
}

/** A Laravel app with Vite, as detection reports one with npm. */
const VITE: Partial<ProjectFacts> = {
  languages: ["javascript", "php"],
  packageManager: "npm",
  build: { installCommand: "npm ci", buildCommand: "npm run build" },
};

function stages(options: Partial<PhpBuildStagesOptions> = {}) {
  return phpBuildStages({
    runtime: "frankenphp-octane",
    framework: "laravel",
    base: "php",
    libc: "glibc",
    facts: facts(),
    ...options,
  });
}

/** A whole Dockerfile as a renderer assembles one: its header and base stage, then these. */
function dockerfile(options: Partial<PhpBuildStagesOptions> = {}): string {
  const { stages: lines, app } = stages(options);
  return [
    `# syntax=${IMAGES.dockerfileSyntax.ref}`,
    `FROM ${IMAGES.frankenphp84.ref} AS php`,
    ...lines,
    "FROM php",
    ...app,
    'ENTRYPOINT ["/usr/local/bin/opscrew-entrypoint"]',
    "",
  ].join("\n");
}

/** The `RUN` instruction whose command holds `needle`. */
function runWith(lines: readonly string[], needle: string): string {
  const line = lines.find((l) => l.startsWith("RUN ") && l.includes(needle));
  if (line === undefined) throw new Error(`No RUN line holds ${needle}:\n${lines.join("\n")}`);
  return line;
}

describe("phpBuildStages: Composer", () => {
  it("installs with Composer's credentials only as a BuildKit secret, without dev packages or scripts", () => {
    const { stages: lines } = stages();
    const install = runWith(lines, "composer install");
    expect(install).toMatch(
      /^RUN --mount=type=secret,id=COMPOSER_AUTH,env=COMPOSER_AUTH composer install /,
    );
    expect(install).toContain("--no-dev");
    expect(install).toContain("--no-scripts");
    expect(install).toContain("--no-interaction");
    // No instruction names COMPOSER_AUTH but the secret mount.
    const named = lines.filter((l) => !l.startsWith("#") && l.includes("COMPOSER_AUTH"));
    expect(named).toEqual([install]);
    expect(lines.some((l) => /^(ARG|ENV)\b.*COMPOSER_AUTH/.test(l))).toBe(false);
  });

  it("copies the pinned Composer and starts from the renderer's PHP stage", () => {
    const { stages: lines } = stages({ base: "php-ext" });
    expect(lines).toContain("FROM php-ext AS build");
    expect(lines).toContain(
      `COPY --from=${IMAGES.composer.ref} /usr/bin/composer /usr/local/bin/composer`,
    );
    expect(lines).toContain("WORKDIR /app");
  });

  it("gives Composer unzip on Debian, in the build stage only, before it installs", () => {
    const { stages: lines, app } = stages({ libc: "glibc" });
    const unzip = lines.indexOf(runWith(lines, "unzip"));
    expect(lines[unzip]).toBe(
      "RUN apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/*",
    );
    expect(unzip).toBeGreaterThan(lines.indexOf("FROM php AS build"));
    expect(unzip).toBeLessThan(lines.indexOf(runWith(lines, "composer install")));
    expect(app.some((l) => l.includes("unzip"))).toBe(false);
    // Alpine's busybox has its own unzip.
    expect(stages({ libc: "musl" }).stages.some((l) => l.includes("unzip"))).toBe(false);
  });

  it("installs from composer.json and its lock before the rest of the app is copied", () => {
    const { stages: lines } = stages();
    const manifests = lines.indexOf("COPY composer.json composer.lock* ./");
    const install = lines.indexOf(runWith(lines, "composer install"));
    const source = lines.indexOf("COPY . ./");
    expect(manifests).toBeGreaterThan(-1);
    expect(manifests).toBeLessThan(install);
    expect(install).toBeLessThan(source);
  });

  it("dumps the optimized autoloader after the secret step, without the secret, running the app's scripts", () => {
    const { stages: lines } = stages();
    const dump = runWith(lines, "composer dump-autoload");
    expect(lines.indexOf(dump)).toBeGreaterThan(lines.indexOf(runWith(lines, "composer install")));
    expect(dump).not.toContain("--mount");
    expect(dump).toContain("--optimize");
    expect(dump).toContain("--no-dev");
    expect(dump).not.toContain("--no-scripts");
    expect(dump).not.toContain("--classmap-authoritative");
  });

  it("takes --classmap-authoritative and the scripts' opt-out from the plan", () => {
    const dump = runWith(
      stages({ build: { phpAuthoritativeAutoload: true, phpSkipPostAutoloadScripts: true } })
        .stages,
      "composer dump-autoload",
    );
    expect(dump).toContain("--classmap-authoritative");
    expect(dump).toContain("--no-scripts");
  });

  it("runs the app's scripts under a safe build environment, which stays out of the image", () => {
    const { stages: lines, app } = stages();
    const env = lines.filter((l) => l.startsWith("ENV "));
    for (const pair of [
      "APP_ENV=production",
      "DB_CONNECTION=null",
      "CACHE_STORE=array",
      "CACHE_DRIVER=array",
      "SESSION_DRIVER=array",
    ]) {
      expect(env.join("\n")).toContain(pair);
      expect(app.join("\n")).not.toContain(pair);
    }
    // Declared before the dump, which runs the scripts.
    const firstEnv = lines.indexOf(env[0] ?? "");
    expect(firstEnv).toBeLessThan(lines.indexOf(runWith(lines, "composer dump-autoload")));
  });

  it("builds a Symfony app in Symfony's prod environment", () => {
    const env = stages({ framework: "symfony", runtime: "php-fpm" })
      .stages.filter((l) => l.startsWith("ENV "))
      .join("\n");
    expect(env).toContain("APP_ENV=prod");
    expect(env).not.toContain("APP_ENV=production");
  });

  it("keeps a committed auth.json out of the image", () => {
    const { stages: lines } = stages();
    const remove = runWith(lines, "rm -f auth.json");
    expect(lines.indexOf(remove)).toBeGreaterThan(lines.indexOf("COPY . ./"));
  });

  it("copies an app in a subfolder from its folder", () => {
    const { stages: lines } = stages({ facts: facts({ appDir: "apps/shop" }) });
    expect(lines).toContain("COPY apps/shop/composer.json apps/shop/composer.lock* ./");
    expect(lines).toContain("COPY apps/shop/ ./");
  });

  it("quotes a subfolder that needs it", () => {
    const { stages: lines } = stages({ facts: facts({ appDir: "my shop" }) });
    expect(lines).toContain('COPY ["my shop/composer.json", "my shop/composer.lock*", "./"]');
    expect(lines).toContain('COPY ["my shop/", "./"]');
  });

  it("copies an app without composer.json as it is, with no Composer step (classic WordPress, plain PHP)", () => {
    const wordpress = facts({ frameworks: [{ name: "wordpress", path: "." }] });
    for (const [framework, appFacts] of [
      ["wordpress", wordpress],
      ["php", facts({ frameworks: [] })],
    ] as const) {
      const {
        stages: lines,
        stage,
        app,
      } = stages({
        runtime: "php-fpm",
        framework,
        libc: "musl",
        facts: appFacts,
        composer: false,
      });
      expect(lines).toEqual(["FROM php AS build", "WORKDIR /app", "COPY . ./"]);
      expect(stage).toBe("build");
      expect(app).toContain("COPY --from=build /app /app");
      expect(app.at(-1)).toBe("USER 10001:10001");
    }
  });

  it("still builds the front end of an app without composer.json", () => {
    const { stages: lines, stage } = stages({
      runtime: "php-fpm",
      framework: "php",
      libc: "musl",
      facts: facts({ ...VITE, frameworks: [] }),
      composer: false,
    });
    expect(lines.some((l) => l.includes("composer"))).toBe(false);
    expect(stage).toBe("assets");
    expect(lines).toContain("FROM build AS assets");
  });

  it("refuses to skip Composer for Laravel or Symfony, which always have a composer.json", () => {
    for (const framework of ["laravel", "symfony"] as const) {
      expect(() => stages({ framework, composer: false })).toThrow(/composer\.json/);
    }
  });
});

describe("phpBuildStages: Blade views", () => {
  it("compiles Laravel's views into /tmp/laravel/views and keeps them at /app/.laravel-views-prewarm", () => {
    const { stages: lines } = stages();
    expect(lines.filter((l) => l.startsWith("ENV ")).join("\n")).toContain(
      "VIEW_COMPILED_PATH=/tmp/laravel/views",
    );
    const cache = runWith(lines, "view:cache");
    expect(cache).toContain("mkdir -p /tmp/laravel/views");
    expect(cache).toContain("php artisan view:cache --no-interaction");
    expect(cache).toContain("mv /tmp/laravel/views /app/.laravel-views-prewarm");
    expect(lines.indexOf(cache)).toBeGreaterThan(
      lines.indexOf(runWith(lines, "composer dump-autoload")),
    );
  });

  it("only makes the prewarm folder when the app's Composer scripts are skipped", () => {
    const { stages: lines } = stages({ build: { phpSkipPostAutoloadScripts: true } });
    expect(lines).toContain("RUN mkdir -p /app/.laravel-views-prewarm");
    expect(lines.join("\n")).not.toContain("view:cache");
  });

  it("writes Laravel's package and provider lists even then, since /app is read-only at start", () => {
    const { stages: lines } = stages({ build: { phpSkipPostAutoloadScripts: true } });
    const lists = runWith(lines, "RegisterProviders::class");
    expect(lines.indexOf(lists)).toBeGreaterThan(
      lines.indexOf(runWith(lines, "composer dump-autoload")),
    );
    expect(lists).toMatch(/^RUN mkdir -p bootstrap\/cache && php /);
    // Neither artisan nor a provider's boot, which the app may have opted out for.
    expect(lists).not.toMatch(/artisan|BootProviders/);
    expect(stages().stages.join("\n")).not.toContain("RegisterProviders");
  });

  it("compiles no views for another framework", () => {
    for (const framework of ["symfony", "wordpress", "php"] as const) {
      const all = Object.values(stages({ framework, runtime: "php-fpm" }))
        .flat()
        .join("\n");
      expect(all).not.toContain("view:cache");
      expect(all).not.toContain(".laravel-views-prewarm");
    }
  });
});

describe("phpBuildStages: Symfony", () => {
  const SYMFONY = { framework: "symfony", runtime: "php-fpm", libc: "musl" } as const;
  const DUMP_ENV = "RUN composer dump-env prod --empty";
  // No target: the kernel's public folder (composer.json's extra.public-dir) is honoured.
  const ASSETS = "RUN php bin/console assets:install --no-interaction";
  const WARMUP =
    "RUN php bin/console cache:warmup --env=prod --no-interaction && mv /tmp/symfony/cache /app/.symfony-cache-prewarm";

  it("compiles .env.local.php for prod with no .env values, after the autoloader", () => {
    const { stages: lines } = stages(SYMFONY);
    expect(lines.indexOf(DUMP_ENV)).toBeGreaterThan(
      lines.indexOf(runWith(lines, "composer dump-autoload")),
    );
    expect(lines.filter((l) => l.includes("dump-env"))).toEqual([DUMP_ENV]);
  });

  it("installs the bundles' public assets into public/bundles after the dump, in the safe build environment", () => {
    const { stages: lines } = stages(SYMFONY);
    const assets = lines.indexOf(ASSETS);
    expect(assets).toBeGreaterThan(lines.indexOf(DUMP_ENV));
    const env = lines.find((l) => l.startsWith("ENV ")) ?? "";
    expect(lines.indexOf(env)).toBeLessThan(assets);
    for (const pair of ["APP_ENV=prod", "DB_CONNECTION=null", "APP_CACHE_DIR=/tmp/symfony/cache"]) {
      expect(env).toContain(pair);
    }
  });

  it("skips assets:install when the app's Composer scripts are skipped, but still dumps the env", () => {
    const { stages: lines } = stages({ ...SYMFONY, build: { phpSkipPostAutoloadScripts: true } });
    expect(lines.join("\n")).not.toContain("assets:install");
    expect(lines).toContain(DUMP_ENV);
  });

  it("gives the build a placeholder DEFAULT_URI, which stays out of the image", () => {
    const { stages: lines, app } = stages(SYMFONY);
    const env = lines.find((l) => l.startsWith("ENV ")) ?? "";
    expect(env).toContain("DEFAULT_URI=http://localhost");
    expect(app.join("\n")).not.toContain("DEFAULT_URI");
    expect(stages().stages.join("\n")).not.toContain("DEFAULT_URI");
  });

  it("compiles AssetMapper's assets after assets:install when the app locks symfony/asset-mapper", () => {
    const COMPILE = "RUN php bin/console asset-map:compile --no-interaction";
    expect(stages(SYMFONY).stages.join("\n")).not.toContain("asset-map:compile");
    const plain = { importmap: false };
    const { stages: lines } = stages({ ...SYMFONY, assetMapper: plain });
    expect(lines.indexOf(COMPILE)).toBe(lines.indexOf(ASSETS) + 2);
    expect(lines.join("\n")).not.toMatch(/importmap:install|tailwind:build/);
    for (const assetMapper of [plain, { importmap: true, tailwind: { major: 4, binary: false } }]) {
      const skipped = stages({
        ...SYMFONY,
        assetMapper,
        build: { phpSkipPostAutoloadScripts: true },
      });
      expect(skipped.stages.join("\n")).not.toMatch(
        /asset-map:compile|importmap:install|tailwind:build/,
      );
      for (const framework of ["laravel", "php"] as const) {
        const other = stages({ framework, runtime: "php-fpm", assetMapper });
        expect(other.stages.join("\n")).not.toMatch(
          /asset-map:compile|importmap:install|tailwind:build/,
        );
      }
    }
  });

  /** tailwind:build, then its CLI's downloaded binaries removed: only the built CSS stays. */
  const TAILWIND =
    "RUN php bin/console tailwind:build --minify --no-interaction && rm -rf var/tailwind/*/";

  it("installs the importmap's packages and builds Tailwind before compiling, in that order", () => {
    const { stages: lines } = stages({
      ...SYMFONY,
      assetMapper: { importmap: true, tailwind: { binary: false } },
    });
    const order = [
      ASSETS,
      "RUN php bin/console importmap:install --no-interaction",
      TAILWIND,
      "RUN php bin/console asset-map:compile --no-interaction",
    ].map((line) => lines.indexOf(line));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const assetMapper of [
      { importmap: true },
      { importmap: false, tailwind: { major: 4, binary: true } },
    ]) {
      const text = stages({ ...SYMFONY, assetMapper }).stages.join("\n");
      expect(text.includes("importmap:install")).toBe(assetMapper.importmap);
      expect(text.includes("tailwind:build")).toBe(assetMapper.tailwind !== undefined);
    }
  });

  it("warms the cache in the build only with phpSymfonyBuildWarmup, keeping it at /app/.symfony-cache-prewarm", () => {
    expect(stages(SYMFONY).stages.join("\n")).not.toContain("cache:warmup");
    const { stages: lines } = stages({ ...SYMFONY, build: { phpSymfonyBuildWarmup: true } });
    expect(lines.indexOf(WARMUP)).toBeGreaterThan(lines.indexOf(ASSETS));
  });

  it("builds the front end after Symfony's steps", () => {
    const { stages: lines, stage } = stages({
      ...SYMFONY,
      facts: facts(VITE),
      build: { phpSymfonyBuildWarmup: true },
    });
    expect(lines.indexOf("FROM build AS assets")).toBeGreaterThan(lines.indexOf(WARMUP));
    expect(stage).toBe("assets");
  });

  it("takes detection's assetMapper as it is, building Tailwind whenever it reports the bundle", () => {
    // A copy of @opscrew/detect's DetectedPhpRuntime["assetMapper"] (iac-templates does not depend
    // on detect): its value passes straight in.
    type Detected = { importmap: boolean; tailwind?: { major?: number; binary: boolean } };
    const detected: Detected[] = [
      { importmap: true },
      { importmap: true, tailwind: { binary: false } },
      { importmap: false, tailwind: { major: 3, binary: true } },
    ];
    for (const assetMapper of detected) {
      const options: PhpBuildStagesOptions["assetMapper"] = assetMapper;
      const text = stages({ ...SYMFONY, assetMapper: options }).stages.join("\n");
      expect(text.includes(TAILWIND)).toBe(assetMapper.tailwind !== undefined);
    }
  });

  it("keeps the Tailwind CLI's binary out of the image, and its built CSS in", () => {
    const { stages: lines } = stages({
      ...SYMFONY,
      assetMapper: { importmap: false, tailwind: { major: 4, binary: false } },
    });
    expect(lines).toContain(TAILWIND);
    expect(lines.filter((l) => l.startsWith("RUN ") && l.includes("var/tailwind"))).toEqual([
      TAILWIND,
    ]);
  });

  it("compiles AssetMapper's assets at the end of the assets stage, after the front end's build", () => {
    const { stages: lines, stage } = stages({
      ...SYMFONY,
      facts: facts(VITE),
      assetMapper: { importmap: true, tailwind: { binary: false } },
    });
    const COMPILE = "RUN php bin/console asset-map:compile --no-interaction";
    const from = lines.indexOf("FROM build AS assets");
    const npm = lines.findIndex((l) => l.startsWith("RUN ") && l.includes("npm run build"));
    expect(lines.filter((l) => l === COMPILE)).toHaveLength(1);
    expect(lines.indexOf("RUN php bin/console importmap:install --no-interaction")).toBeLessThan(
      from,
    );
    expect(lines.indexOf(TAILWIND)).toBeLessThan(from);
    expect(npm).toBeGreaterThan(from);
    expect(lines.indexOf(COMPILE)).toBeGreaterThan(npm);
    expect(lines.at(-1)).toBe(COMPILE);
    expect(stage).toBe("assets");
  });

  it("runs no Symfony step for another framework", () => {
    for (const framework of ["laravel", "wordpress", "php"] as const) {
      const all = stages({
        framework,
        runtime: "php-fpm",
        build: { phpSymfonyBuildWarmup: true },
      }).stages.join("\n");
      for (const step of ["dump-env", "bin/console", ".symfony-cache-prewarm"]) {
        expect(all).not.toContain(step);
      }
    }
  });
});

describe("phpBuildStages: Node.js assets", () => {
  it("builds no assets stage for an app without a build script", () => {
    const { stages: lines, app, stage } = stages();
    expect(lines.some((l) => l.includes(" AS assets"))).toBe(false);
    expect(app).toContain("COPY --from=build /app /app");
    expect(stage).toBe("build");
  });

  it("builds the assets with npm in the build stage, with the glibc Node.js copied in", () => {
    const { stages: lines, app } = stages({ facts: facts(VITE) });
    const from = lines.indexOf("FROM build AS assets");
    expect(from).toBeGreaterThan(lines.indexOf("FROM php AS build"));
    const assets = lines.slice(from);
    expect(assets).not.toContain("COPY --from=build /app /app");
    expect(assets).toContain(
      `COPY --from=${IMAGES.nodeDebian.ref} /usr/local/bin/node /usr/local/bin/node`,
    );
    expect(assets).toContain(
      `COPY --from=${IMAGES.nodeDebian.ref} /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm`,
    );
    const links = runWith(assets, "ln -s");
    expect(links).toContain("ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm");
    expect(links).toContain("ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx");
    expect(links).not.toContain("apk");
    const build = runWith(assets, "run build");
    expect(build).toContain("if [ -f package-lock.json ]; then npm ci; else npm install; fi");
    expect(build).toContain("npm run build");
    expect(build).toContain("rm -rf node_modules");
    expect(app).toContain("COPY --from=assets /app /app");
    expect(app).not.toContain("COPY --from=build /app /app");
    expect(stages({ facts: facts(VITE) }).stage).toBe("assets");
  });

  it("copies the musl Node.js onto an Alpine PHP stage, with libstdc++", () => {
    const assets = stages({ libc: "musl", runtime: "php-fpm", facts: facts(VITE) }).stages;
    expect(assets).toContain(
      `COPY --from=${IMAGES.nodeAlpine.ref} /usr/local/bin/node /usr/local/bin/node`,
    );
    expect(assets.join("\n")).not.toContain(IMAGES.nodeDebian.ref);
    expect(runWith(assets, "ln -s")).toMatch(/^RUN apk add --no-cache libstdc\+\+ && ln -s /);
  });

  it("says to pin the COPY --from= lines when no digest is found", () => {
    const node22 = facts({ ...VITE, runtimeVersions: { node: "22" } });
    for (const [libc, tag] of [
      ["musl", "node:22-alpine"],
      ["glibc", "node:22-trixie-slim"],
    ] as const) {
      const lines = stages({ libc, facts: node22 }).stages;
      expect(lines).toContain(`COPY --from=${tag} /usr/local/bin/node /usr/local/bin/node`);
      const note = lines.filter((l) => l.startsWith("# ")).join("\n");
      expect(note).toContain(`# ${tag} is pinned by tag only`);
      expect(note).toContain("to the COPY --from= lines");
      expect(note).not.toContain("FROM lines");
    }
  });

  it("copies the app's Node.js major, pinned by the digest found, for either libc", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const resolve = (ref: string) => (ref.startsWith("node:22-") ? digest : undefined);
    const node22 = facts({ ...VITE, runtimeVersions: { node: "22" } });
    for (const [libc, tag] of [
      ["musl", "node:22-alpine"],
      ["glibc", "node:22-trixie-slim"],
    ] as const) {
      const lines = stages({ libc, facts: node22, resolveImageDigest: resolve }).stages;
      expect(lines).toContain(
        `COPY --from=${tag}@${digest} /usr/local/bin/node /usr/local/bin/node`,
      );
      expect(lines.some((l) => l.includes("pinned by tag only"))).toBe(false);
    }
  });

  it("installs pnpm or Yarn with npm first", () => {
    const pnpm = runWith(
      stages({ facts: facts({ ...VITE, packageManager: "pnpm" }) }).stages,
      "run build",
    );
    expect(pnpm).toContain('npm install -g --no-audit --no-fund "$spec"');
    expect(pnpm).toContain("pnpm install --frozen-lockfile");
    expect(pnpm).toContain("pnpm run build");
    const yarn = runWith(
      stages({ facts: facts({ ...VITE, packageManager: "yarn" }) }).stages,
      "run build",
    );
    expect(yarn).toContain("rm -f /usr/local/bin/yarn /usr/local/bin/yarnpkg");
    expect(yarn).toContain("yarn install --frozen-lockfile");
    expect(yarn).toContain("yarn run build");
  });

  it("refuses a Bun app, saying what to do", () => {
    expect(() => stages({ facts: facts({ ...VITE, packageManager: "bun" }) })).toThrow(
      /npm, pnpm or Yarn/,
    );
  });
});

describe("phpBuildStages: the runtime stage", () => {
  it("makes Laravel's storage folders for uid 10001 and runs as 10001:10001", () => {
    const { app } = stages();
    const dirs = runWith(app, "mkdir -p");
    for (const dir of [
      "storage/app/public",
      "storage/framework/cache/data",
      "storage/framework/sessions",
      "storage/framework/views",
      "storage/logs",
    ]) {
      expect(dirs).toContain(dir);
    }
    expect(dirs).toContain("chown -R 10001:10001 storage");
    expect(app.at(-1)).toBe("USER 10001:10001");
    expect(app.indexOf(dirs)).toBeLessThan(app.length - 1);
  });

  it("makes no folders for another framework, and still runs as 10001:10001", () => {
    const { app } = stages({ framework: "php", runtime: "php-fpm" });
    expect(app.some((l) => l.includes("mkdir"))).toBe(false);
    expect(app.at(-1)).toBe("USER 10001:10001");
  });

  it("sets the entrypoint's environment, so docker exec reads the same caches", () => {
    const cases: [SizedPhpRuntime, PhpFramework][] = [
      ["frankenphp-octane", "laravel"],
      ["php-fpm", "laravel"],
      ["php-fpm", "symfony"],
    ];
    for (const [runtime, framework] of cases) {
      const env = stages({ runtime, framework }).app.filter((l) => l.startsWith("ENV "));
      for (const [name, value] of Object.entries(phpEntrypointEnv(runtime, framework))) {
        expect(env.join("\n")).toContain(`${name}=${value}`);
      }
    }
    expect(
      stages({ runtime: "php-fpm", framework: "php" }).app.some((l) => l.startsWith("ENV ")),
    ).toBe(false);
  });

  it("sets Octane's state file only for a start that reads it", () => {
    const env = (stateFile?: boolean) =>
      stages({ runtime: "swoole", ...(stateFile === undefined ? {} : { stateFile }) })
        .app.filter((l) => l.startsWith("ENV "))
        .join("\n");
    expect(env(true)).toContain("OCTANE_STATE_FILE=/tmp/laravel/octane-server-state.json");
    expect(env()).not.toContain("OCTANE_STATE_FILE");
    expect(stages().stages.join("\n")).not.toContain("OCTANE_STATE_FILE");
  });
});

describe("phpBuildStages: the shared validator", () => {
  it("passes checkPhpRuntimeConfig with no finding about the build", () => {
    const cases: [SizedPhpRuntime, PhpFramework][] = [
      ["frankenphp-octane", "laravel"],
      ["php-fpm", "symfony"],
      ["php-fpm", "wordpress"],
      ["php-fpm", "php"],
    ];
    for (const [runtime, framework] of cases) {
      for (const vite of [false, true]) {
        const findings = checkPhpRuntimeConfig({
          runtime,
          framework,
          files: [
            {
              path: "Dockerfile",
              content: dockerfile({
                runtime,
                framework,
                libc: runtime === "php-fpm" ? "musl" : "glibc",
                facts: facts(vite ? VITE : {}),
              }),
            },
          ],
        });
        expect(findings.filter((f) => f.severity === "high")).toEqual([]);
        expect(findings.map((f) => f.ruleId)).not.toContain("php-runtime/composer-auth-build");
      }
    }
  });
});
