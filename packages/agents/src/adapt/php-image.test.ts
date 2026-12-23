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
import { makeFacts, testPlan } from "../testing";
import { renderDockerFiles } from "./build-files";
import { phpSettingsProposals, renderPhpImage } from "./php-image";

const BEDROCK = fileURLToPath(
  new URL("../../../iac-templates/src/php/__fixtures__/wordpress-bedrock", import.meta.url),
);

let root: string | undefined;
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function repo(files: Record<string, string>, from?: string): Promise<string> {
  root = await mkdtemp(join(tmpdir(), "opscrew-adapt-php-"));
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

function phpPlan(build: Partial<AppBuild>): DeployPlan {
  const base = testPlan();
  return {
    ...base,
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

describe("renderPhpImage", () => {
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
    for (const phpRuntime of ["php-fpm", "frankenphp-octane"] as const) {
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
    const compute = (service: string, config: Record<string, unknown>) => ({
      service,
      why: "PHP",
      alternatives: [],
      monthlyCostUsd: 10,
      config,
    });
    const fargate = (config: Record<string, unknown> = {}) =>
      AwsTargetSchema.parse({
        provider: "aws",
        mode: "aws-managed",
        region: "us-east-1",
        preset: "balanced",
        compute: "ecs-fargate",
        components: { compute: compute("ecs-fargate", config) },
      });
    const containerApps = AzureTargetSchema.parse({
      provider: "azure",
      mode: "azure-managed",
      region: "westeurope",
      preset: "lean",
      compute: "container-apps",
      components: { compute: compute("container-apps", { minReplicas: 0, maxReplicas: 3 }) },
    });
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
    const onFargate = await dockerfileOn(fargate(), 60);
    expect(onFargate).toContain(phpFpmSupervisorSh(120).trimEnd());
    expect(onFargate).not.toContain(phpFpmSupervisorSh(70).trimEnd());
    expect(await dockerfileOn(containerApps, 28)).toContain(phpFpmSupervisorSh(30).trimEnd());
    // Fargate runs arm64 unless compute.architecture says x86_64, as the AWS deploy builds it.
    expect(onFargate).toContain(toolDownloadUrl("tini", "arm64"));
    expect(onFargate).toContain(TOOLS.tini.sha256.arm64);
    expect(await dockerfileOn(fargate({ architecture: "x86_64" }), 60)).toContain(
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
    const swoole = phpPlan({ phpRuntime: "swoole" } as unknown as AppBuild);
    const lines = await phpSettingsProposals(dir, facts("laravel"), swoole);
    expect(lines).toEqual([
      "Proposed, not made: config/octane.php was published before Octane v2.18.0 and has no state_file, so OpsCrew's image doesn't start. Add this line to the array it returns (or publish it again with php artisan vendor:publish --tag=octane-config --force):",
      "  + 'state_file' => env('OCTANE_STATE_FILE', storage_path('logs/octane-server-state.json')),",
      "Proposed, not made: config/octane.php sets Swoole's max_wait_time, which win over the 60-second drain OpsCrew sets, so a deploy may cut requests in flight short. Remove it from swoole.options, or set:",
      "  'max_wait_time' => 60,",
      "  'reload_async' => false,",
    ]);
    expect(
      await phpSettingsProposals(
        dir,
        facts("laravel"),
        phpPlan({ phpRuntime: "frankenphp-octane" }),
      ),
    ).toEqual([]);
  });
});
