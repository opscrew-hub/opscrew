// Feature 083 (T8309): adapt writes the Dockerfile of the plan's PHP runtime and proposes, without
// making them, the changes the app's own PHP settings files need.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeSecret } from "@opscrew/core/testing";
import {
  IMAGES,
  PHP_RUNTIME_IMAGES,
  phpFpmSupervisorSh,
  TOOLS,
  toolDownloadUrl,
} from "@opscrew/iac-templates";
import {
  type AppBuild,
  AwsTargetSchema,
  AzureTargetSchema,
  type DeployPlan,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { makeFacts, ScriptedRunner, testPlan } from "../testing";
import { renderDockerFiles } from "./build-files";
import { phpSettingsProposals, renderPhpImage } from "./php-image";

const BEDROCK = fileURLToPath(
  new URL("../../../iac-templates/src/php/__fixtures__/wordpress-bedrock", import.meta.url),
);

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function repo(files: Record<string, string>, from?: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opscrew-adapt-php-"));
  roots.push(root);
  if (from !== undefined) await cp(from, root, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return root;
}

const facts = (framework: string | undefined, o: Partial<ProjectFacts> = {}): ProjectFacts =>
  makeFacts({
    name: "app",
    languages: ["php"],
    packageManager: "none",
    frameworks: framework === undefined ? [] : [{ name: framework, path: "." }],
    appKind: "fullstack",
    port: 8080,
    ...o,
  });

function phpPlan(build: Partial<AppBuild>, o: Partial<DeployPlan> = {}): DeployPlan {
  const base = testPlan();
  return {
    ...base,
    ...o,
    app: {
      ...base.app,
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

const LARAVEL_COMPOSER = JSON.stringify({
  require: { php: "~8.4.0", "laravel/framework": "^12.0", "ext-intl": "*" },
});

/** A Laravel app with Octane, its composer.lock's packages by name, and `files`. */
const octaneApp = (locked: Record<string, string>, files: Record<string, string> = {}) =>
  repo({
    "composer.json": JSON.stringify({
      require: { php: "~8.4.0", "laravel/framework": "^12.0", "laravel/octane": "^2.18" },
    }),
    "composer.lock": JSON.stringify({
      packages: Object.entries(locked).map(([name, version]) => ({ name, version })),
    }),
    "public/index.php": "<?php\n",
    ...files,
  });

/** An app on ECS Fargate or Container Apps, whose stop grace is the platform's. */
const managedTarget = (provider: "aws" | "azure", config: Record<string, unknown> = {}) => {
  const compute = (service: string) => ({
    service,
    why: "PHP",
    alternatives: [],
    monthlyCostUsd: 10,
    config: provider === "aws" ? config : { minReplicas: 0, maxReplicas: 3 },
  });
  return provider === "aws"
    ? AwsTargetSchema.parse({
        provider: "aws",
        mode: "aws-managed",
        region: "us-east-1",
        preset: "balanced",
        compute: "ecs-fargate",
        components: { compute: compute("ecs-fargate") },
      })
    : AzureTargetSchema.parse({
        provider: "azure",
        mode: "azure-managed",
        region: "westeurope",
        preset: "lean",
        compute: "container-apps",
        components: { compute: compute("container-apps") },
      });
};

describe("renderPhpImage", () => {
  it.each(["php-fpm", "frankenphp-octane", "swoole", "roadrunner"] as const)(
    "puts supercronic into the %s image of an app with cron jobs, and only of one (#575)",
    async (phpRuntime) => {
      const dir = await repo({
        "composer.json": LARAVEL_COMPOSER,
        "public/index.php": "<?php\n",
      });
      const job = { name: "cleanup", schedule: "@daily", command: "php artisan prune" };
      const image = async (enabled: boolean) => {
        const plan = phpPlan(
          { phpRuntime },
          { processes: { workers: [], cron: [{ ...job, enabled }] } },
        );
        const built = await renderPhpImage(dir, facts("laravel", { webRoot: "public" }), plan);
        return built?.files.find(({ path }) => path === "Dockerfile")?.content ?? "";
      };
      expect(await image(false)).not.toContain("supercronic");
      const last = (await image(true)).split(/^FROM /m).at(-1) ?? "";
      expect(last).toContain("runs the cron jobs in opscrew/plan.yaml");
      expect(last).toContain(
        `ADD --checksum=sha256:${TOOLS.supercronic.sha256.amd64} --chmod=755 ${toolDownloadUrl("supercronic", "amd64")} /usr/local/bin/supercronic`,
      );
    },
  );

  it("keeps a package registry's token out of the image, with a front end and without", async () => {
    const token = fakeSecret("generic-password", "npm");
    const files = {
      "composer.json": LARAVEL_COMPOSER,
      "public/index.php": "<?php\n",
      ".npmrc": `//npm.example.com/:_authToken=${token}\n`,
    };
    const dir = await repo(files);
    const under = (path: string) => ({
      ...facts("laravel", { webRoot: "public", packageManager: "npm" }),
      ...(path === "." ? {} : { appDir: path }),
    });
    const withFrontEnd = (path: string) => ({
      ...under(path),
      build: { buildCommand: "npm run build" },
    });
    for (const phpRuntime of ["php-fpm", "frankenphp-octane", "swoole", "roadrunner"] as const) {
      const plan = phpPlan({ phpRuntime });
      const image = async (f: ProjectFacts, root = dir) => {
        const built = await renderPhpImage(root, f, plan);
        return built?.files.map((file) => file.content) ?? [];
      };
      const [dockerfile = "", ignore = ""] = await image(under("."));
      expect(dockerfile).not.toContain(".npmrc");
      expect(ignore.split("\n")).toContain(".npmrc");
      const [built = "", context = ""] = await image(withFrontEnd("."));
      const step = built.indexOf("RUN node - '/app/.npmrc' <<'EOF'");
      expect(step).toBeGreaterThan(built.indexOf("npm run build"));
      expect(built.indexOf("COPY --from=assets /app /app")).toBeGreaterThan(step);
      expect(context.split("\n")).not.toContain(".npmrc");
      expect(built + context).not.toContain(token);
      // An app without such a file has the same bytes as before.
      await rm(join(dir, ".npmrc"));
      const [plain = "", without = ""] = await image(withFrontEnd("."));
      expect(plain).not.toContain("registry's token");
      expect(plain).toBe(
        built.slice(0, built.lastIndexOf("# A package registry's token", step)) +
          built.slice(built.indexOf("\nEOF\n", step) + "\nEOF\n".length),
      );
      expect(without).toBe(context);
      await writeFile(join(dir, ".npmrc"), files[".npmrc"]);
    }
  });

  it("renders PHP-FPM for a Laravel app: its stages, extensions, trusted networks and stop grace", async () => {
    const dir = await repo({ "composer.json": LARAVEL_COMPOSER, "public/index.php": "<?php\n" });
    const plan = phpPlan({ phpRuntime: "php-fpm", phpRequestTimeoutSeconds: 90 });
    const image = await renderPhpImage(dir, facts("laravel", { webRoot: "public" }), plan);
    if (image === undefined) throw new Error("no image");
    expect(image.files.map((f) => f.path)).toEqual(["Dockerfile", ".dockerignore"]);
    const dockerfile = image.files[0]?.content ?? "";
    expect(dockerfile).toContain(`FROM ${PHP_RUNTIME_IMAGES["8.4"].fpmAlpine.ref} AS opscrew-php`);
    expect(dockerfile).toContain("install-php-extensions intl");
    expect(dockerfile).toContain("composer install");
    for (const cidr of ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"]) {
      expect(dockerfile).toContain(`set_real_ip_from ${cidr}; # Caddy`);
      expect(dockerfile).toContain(`set_real_ip_from ${cidr}; # kamal-proxy`);
    }
    expect(dockerfile).not.toContain("set_real_ip_from 127.");
    // The drain covers the 90-second request timeout, and the stop grace 10 seconds more.
    expect(dockerfile).toContain(phpFpmSupervisorSh(100).trimEnd());
    expect(dockerfile).not.toContain(phpFpmSupervisorSh(40).trimEnd());
    // Laravel's storage folders are its user's.
    expect(dockerfile).toContain("chown");
    expect(image.files[1]?.content).toContain("vendor");
  });

  it("times PHP-FPM's supervisor to a managed compute's stop grace and builds for its CPU (T8311)", async () => {
    const dir = await repo({ "composer.json": LARAVEL_COMPOSER, "public/index.php": "<?php\n" });
    const dockerfileOn = async (target: DeployPlan["target"], timeout: number) => {
      const plan = {
        ...phpPlan({ phpRuntime: "php-fpm", phpRequestTimeoutSeconds: timeout }),
        target,
      };
      const image = await renderPhpImage(dir, facts("laravel", { webRoot: "public" }), plan);
      return image?.files[0]?.content ?? "";
    };
    // ECS Fargate kills the container 120 seconds after SIGTERM (the web task's stopTimeout), not
    // the 70 a server would give a 60-second timeout; Container Apps 30.
    const onFargate = await dockerfileOn(managedTarget("aws"), 60);
    expect(onFargate).toContain(phpFpmSupervisorSh(120).trimEnd());
    expect(onFargate).not.toContain(phpFpmSupervisorSh(70).trimEnd());
    expect(await dockerfileOn(managedTarget("azure"), 28)).toContain(
      phpFpmSupervisorSh(30).trimEnd(),
    );
    // Fargate runs arm64 unless compute.architecture says x86_64, as the AWS deploy builds it.
    expect(onFargate).toContain(toolDownloadUrl("tini", "arm64"));
    expect(onFargate).toContain(TOOLS.tini.sha256.arm64);
    expect(await dockerfileOn(managedTarget("aws", { architecture: "x86_64" }), 60)).toContain(
      toolDownloadUrl("tini", "amd64"),
    );
  });

  it("builds a Symfony app with its own stages and detection's AssetMapper", async () => {
    const dir = await repo({
      "composer.json": JSON.stringify({
        require: {
          php: "~8.4.0",
          "symfony/framework-bundle": "^7.3",
          "symfony/asset-mapper": "^7.3",
        },
      }),
      "importmap.php": "<?php\nreturn [];\n",
      "public/index.php": "<?php\n",
    });
    const image = await renderPhpImage(
      dir,
      facts("symfony", { webRoot: "public" }),
      phpPlan({ phpRuntime: "php-fpm" }),
    );
    const dockerfile = image?.files[0]?.content ?? "";
    expect(dockerfile).toContain("RUN composer dump-env prod --empty");
    expect(dockerfile).toContain("RUN php bin/console importmap:install --no-interaction");
    expect(dockerfile).toContain("asset-map:compile");
  });

  it("copies a classic WordPress site without composer.json as it is, with OpsCrew's wp-config.php", async () => {
    const dir = await repo({ "index.php": "<?php\n", "wp-settings.php": "<?php\n" });
    const image = await renderPhpImage(
      dir,
      facts("wordpress", { webRoot: "." }),
      phpPlan({ phpRuntime: "php-fpm" }),
    );
    const dockerfile = image?.files[0]?.content ?? "";
    expect(dockerfile).not.toContain("composer install");
    expect(dockerfile).toContain("/app/wp-config.php");
    expect(dockerfile).toContain("mkdir -p /app/wp-content/uploads");
    expect(dockerfile).not.toContain("WP_SITEURL=");
  });

  it("passes Bedrock's settings files and gives its WordPress WP_SITEURL under WP_HOME", async () => {
    const dir = await repo({}, BEDROCK);
    const image = await renderPhpImage(
      dir,
      facts("wordpress", { webRoot: "web" }),
      phpPlan({ phpRuntime: "php-fpm" }),
    );
    const dockerfile = image?.files[0]?.content ?? "";
    expect(dockerfile).toContain("export WP_SITEURL=");
    expect(dockerfile).toContain('/wp"');
    expect(dockerfile).toContain("ENV DISABLE_WP_CRON=true");
  });

  it("renders Octane on FrankenPHP with its own .dockerignore", async () => {
    const dir = await repo({
      "composer.json": JSON.stringify({
        require: { php: "~8.4.0", "laravel/framework": "^12.0", "laravel/octane": "^2.18" },
      }),
    });
    const image = await renderPhpImage(
      dir,
      facts("laravel"),
      phpPlan({ phpRuntime: "frankenphp-octane" }),
    );
    expect(image?.files[0]?.content).toContain(PHP_RUNTIME_IMAGES["8.4"].frankenphp.ref);
    expect(image?.files[1]?.path).toBe(".dockerignore");
  });

  it("renders Octane on Swoole or OpenSwoole with the plan's drain", async () => {
    const dir = await octaneApp({ "laravel/octane": "v2.28.0" });
    const deploy = { ...testPlan().deploy, drainSeconds: 45 };
    const dockerfileOf = async (build: Partial<AppBuild>, o: Partial<DeployPlan> = {}) => {
      const plan = phpPlan({ phpRuntime: "swoole", ...build }, { deploy, ...o });
      const image = await renderPhpImage(dir, facts("laravel"), plan);
      expect(image?.files.map((f) => f.path)).toEqual(["Dockerfile", ".dockerignore"]);
      return image?.files[0]?.content ?? "";
    };
    const swoole = await dockerfileOf({ phpTaskWorkers: 2, phpMaxRequests: 100 });
    expect(swoole).toContain(`FROM ${PHP_RUNTIME_IMAGES["8.4"].cliAlpine.ref} AS opscrew-php`);
    expect(swoole).toContain("docker-php-ext-enable swoole");
    expect(swoole).toContain("$maxRequests = 100;");
    // The longer of the drain and the request timeout, 60 seconds when left out.
    expect(swoole).toContain("'max_wait_time' => 60,");
    expect(await dockerfileOf({ phpRequestTimeoutSeconds: 20 })).toContain(
      "'max_wait_time' => 45,",
    );
    expect(await dockerfileOf({ phpSwooleExtension: "openswoole" })).toContain(
      "docker-php-ext-enable openswoole",
    );
    // A managed cloud gives its own time to stop, which the request timeout fits in.
    const onAzure = await dockerfileOf(
      { phpRequestTimeoutSeconds: 28 },
      { target: managedTarget("azure") },
    );
    expect(onAzure).toContain("'max_wait_time' => 28,");
    expect(await dockerfileOf({}, { target: managedTarget("aws") })).toContain(
      toolDownloadUrl("tini", "arm64"),
    );
  });

  it("renders Octane on RoadRunner over the app's own .rr.yaml, and warns of packages for another rr", async () => {
    const dir = await octaneApp(
      { "laravel/octane": "v2.28.0", "spiral/roadrunner-http": "v2.1.0" },
      { ".rr.yaml": 'version: "3"\nmetrics:\n  address: 127.0.0.1:2112\n' },
    );
    const plan = phpPlan(
      { phpRuntime: "roadrunner" },
      { deploy: { ...testPlan().deploy, drainSeconds: 90 } },
    );
    const image = await renderPhpImage(dir, facts("laravel"), plan);
    const dockerfile = image?.files[0]?.content ?? "";
    expect(dockerfile).toContain(`FROM ${PHP_RUNTIME_IMAGES["8.4"].cliDebian.ref} AS opscrew-php`);
    expect(dockerfile).toContain("address: 127.0.0.1:2112");
    expect(dockerfile).toContain("command: php /app/vendor/bin/roadrunner-worker");
    expect(dockerfile).toContain("destroy_timeout: 90s");
    expect(image?.warnings).toEqual([
      expect.stringContaining("spiral/roadrunner-http 2.1.0 is for RoadRunner 2.x (composer.lock)"),
    ]);
    const current = await octaneApp({ "spiral/roadrunner-http": "v4.2.3" });
    expect((await renderPhpImage(current, facts("laravel"), plan))?.warnings).toEqual([]);
  });

  it("renders a plain PHP app on RoadRunner with its own worker, from the app's folder", async () => {
    const dir = await repo({
      "api/composer.json": JSON.stringify({ require: { php: "~8.4.0" } }),
      "api/composer.lock": JSON.stringify({
        packages: [{ name: "roadrunner/worker", version: "v3.8.2" }],
      }),
      "api/.rr.yaml": 'version: "3"\nserver:\n  command: "php worker.php"\n',
      "api/worker.php": "<?php\n",
    });
    const image = await renderPhpImage(
      dir,
      facts(undefined, { appDir: "api" }),
      phpPlan({ phpRuntime: "roadrunner" }),
    );
    expect(image?.files.map((f) => f.path)).toEqual(["api/Dockerfile", ".dockerignore"]);
    expect(image?.files[0]?.content).toContain('command: "php worker.php"');
    expect(image?.files[0]?.content).not.toMatch(/artisan|laravel/);
    expect(image?.warnings).toEqual([]);
  });

  it("refuses an rr binary the repository has, not one only on this computer", async () => {
    // A checkout, so that git can be asked.
    const dir = await octaneApp(
      { "spiral/roadrunner-http": "v4.2.3" },
      { rr: "\u007fELF", ".git/HEAD": "ref: refs/heads/main\n" },
    );
    const plan = phpPlan({ phpRuntime: "roadrunner" });
    const render = (untracked: string) =>
      renderPhpImage(
        dir,
        facts("laravel"),
        plan,
        undefined,
        new ScriptedRunner(() => ({ exitCode: 0, stdout: untracked, stderr: "" })),
      );
    await expect(render("")).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("The repository's own rr binary would run"),
    });
    expect((await render("rr\0"))?.files).toHaveLength(2);
    // Without git to ask, it counts as the repository's.
    await expect(renderPhpImage(dir, facts("laravel"), plan)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("renders nothing for an Octane app that leaves phpRuntime out, whatever its server", async () => {
    for (const server of ["swoole", "roadrunner"]) {
      const dir = await octaneApp(
        { "laravel/octane": "v2.28.0" },
        { ".env.example": `OCTANE_SERVER=${server}\n` },
      );
      const plan = phpPlan({ builder: "railpack", phpVersion: undefined });
      expect(await renderPhpImage(dir, facts("laravel"), plan)).toBeUndefined();
      expect(await phpSettingsProposals(dir, facts("laravel"), plan)).toEqual([]);
    }
  });

  it("renders nothing for Railpack, and refuses an extension OpsCrew can't build", async () => {
    const dir = await repo({
      "composer.json": JSON.stringify({ require: { php: "~8.4.0", "ext-grpc": "*" } }),
    });
    const railpack = phpPlan({ builder: "railpack", phpVersion: undefined });
    expect(await renderPhpImage(dir, facts(undefined), railpack)).toBeUndefined();
    await expect(
      renderPhpImage(
        dir,
        facts(undefined, { webRoot: "public" }),
        phpPlan({ phpRuntime: "php-fpm" }),
      ),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining('PHP extension "grpc"'),
    });
  });

  it("is what adapt writes for OpsCrew's Dockerfile, with .env.example beside it", async () => {
    const dir = await repo({ "composer.json": LARAVEL_COMPOSER });
    const warnings: string[] = [];
    const files = await renderDockerFiles(
      { fetch: async () => new Response("", { status: 404 }) },
      facts("laravel", { webRoot: "public" }),
      phpPlan({ phpRuntime: "php-fpm" }),
      { dockerfile: true, warn: (text) => warnings.push(text), root: dir },
    );
    expect(files.map((f) => f.path)).toEqual(["Dockerfile", ".dockerignore", ".env.example"]);
    expect(files[0]?.content).toContain(IMAGES.phpExtensionInstaller.ref);
  });
});

describe("phpSettingsProposals", () => {
  it("proposes keeping WP-Cron off page loads in a classic site's own wp-config.php, changing nothing", async () => {
    const wpConfig =
      "<?php\ndefine('DB_NAME', getenv('DB_NAME'));\nrequire_once ABSPATH . 'wp-settings.php';\n";
    const dir = await repo({ "wp-settings.php": "<?php\n", "wp-config.php": wpConfig });
    const lines = await phpSettingsProposals(
      dir,
      facts("wordpress", { webRoot: "." }),
      phpPlan({ phpRuntime: "php-fpm" }),
    );
    expect(lines).toEqual([
      "Proposed, not made: wp-config.php doesn't read DISABLE_WP_CRON from the environment, so WP-Cron also runs on page loads, besides OpsCrew's wp-cron job. Add this line before it loads wp-settings.php:",
      "  + define('DISABLE_WP_CRON', getenv('DISABLE_WP_CRON') === 'true');",
    ]);
    expect(
      await phpSettingsProposals(
        dir,
        facts("wordpress", { webRoot: "." }),
        phpPlan({ builder: "railpack", phpVersion: undefined }),
      ),
    ).toEqual([]);
  });

  it("proposes Octane's state_file line, and Swoole options that would cut the drain, for Swoole only", async () => {
    const dir = await repo({
      "composer.json": JSON.stringify({ require: { "laravel/octane": "^2.0" } }),
      "config/octane.php":
        "<?php\nreturn ['server' => 'swoole', 'swoole' => ['options' => ['max_wait_time' => 3]]];\n",
    });
    const swoole = phpPlan({ phpRuntime: "swoole" });
    const lines = await phpSettingsProposals(dir, facts("laravel"), swoole);
    expect(lines).toEqual([
      "Proposed, not made: config/octane.php was published before Octane v2.18.0 and has no state_file, so OpsCrew's image doesn't start. Add this line to the array it returns (or publish it again with php artisan vendor:publish --tag=octane-config --force):",
      "  + 'state_file' => env('OCTANE_STATE_FILE', storage_path('logs/octane-server-state.json')),",
      "Proposed, not made: config/octane.php sets Swoole's max_wait_time, which wins over the 60-second drain OpsCrew sets, so a deploy may cut requests in flight short. Remove it from swoole.options, or set:",
      "  'max_wait_time' => 60,",
      "  'reload_async' => false,",
    ]);
    // On a managed cloud it names the drain the image gets there.
    const onAzure = phpPlan(
      { phpRuntime: "swoole", phpRequestTimeoutSeconds: 28 },
      { target: managedTarget("azure") },
    );
    expect(await phpSettingsProposals(dir, facts("laravel"), onAzure)).toContain(
      "  'max_wait_time' => 28,",
    );
    expect(
      await phpSettingsProposals(
        dir,
        facts("laravel"),
        phpPlan({ phpRuntime: "frankenphp-octane" }),
      ),
    ).toEqual([]);
  });
});
