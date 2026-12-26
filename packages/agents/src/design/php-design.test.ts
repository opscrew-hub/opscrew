// Feature 083 (T8309): `opscrew design` for a PHP app with a PHP runtime: --set build.php*, the
// settings kept from plan.yaml, the proposals, the notes, WordPress's cron job and database.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Architecture, type ProjectFacts, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  createTestPhaseDeps,
  euCatalog,
  makeFacts,
  makeRequirements,
  type TestPhaseDeps,
} from "../testing";
import { runDesign } from "./run";

/** A PHP repository of `files`, analyzed as `facts`. */
async function setup(facts: ProjectFacts, files: Record<string, string>): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps();
  for (const [path, text] of Object.entries(files)) {
    await writeFile(join(deps.paths.root, path), text);
  }
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-10-11T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts,
    summary: "A PHP app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
  return deps;
}

const laravel = (o: Partial<ProjectFacts> = {}) =>
  makeFacts({
    name: "shop",
    languages: ["php"],
    packageManager: "none",
    frameworks: [{ name: "laravel", path: "." }],
    appKind: "fullstack",
    port: 8080,
    runtimeVersions: { php: "^8.4" },
    ...o,
  });

const COMPOSER = JSON.stringify({
  require: { php: "~8.4.0", "laravel/framework": "^12.0", "laravel/octane": "^2.18" },
});

describe("design: PHP runtimes (083)", () => {
  it("serves a Laravel app with the runtime --set names, from OpsCrew's Dockerfile, and keeps it", async () => {
    const deps = await setup(laravel(), { "composer.json": COMPOSER });
    const first = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.phpRuntime=php-fpm", "build.phpWorkers=2"],
    });
    expect(first.plan.app.build).toMatchObject({
      builder: "generated-dockerfile",
      chosen: "auto",
      probe: "php",
      runtime: { language: "php", version: "8.4" },
      phpRuntime: "php-fpm",
      phpVersion: "8.4",
      phpWorkers: 2,
    });
    expect(first.plan.app.build?.reason).toContain('phpRuntime "php-fpm" (--set build.phpRuntime)');

    // plan.yaml keeps them: the next design without --set changes nothing.
    const again = await runDesign(deps, { catalog: euCatalog() });
    expect({ ...again.plan.app.build, reason: "" }).toEqual({
      ...first.plan.app.build,
      reason: "",
    });
    expect(again.plan.app.build?.reason).toContain("app.build.phpRuntime in opscrew/plan.yaml");

    // A change is said with its plan diff.
    const changed = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.phpWorkers=3"],
    });
    expect(changed.plan.app.build?.phpWorkers).toBe(3);
    expect(deps.reporter.text()).toContain(
      "info: The PHP build changes in opscrew/plan.yaml:\ninfo:   app.build.phpWorkers: 2 → 3",
    );
  });

  it("goes back to standard FrankenPHP on Railpack, dropping the PHP settings plan.yaml kept", async () => {
    const deps = await setup(laravel(), { "composer.json": COMPOSER });
    await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.phpRuntime=php-fpm", "build.phpWorkers=2"],
    });
    const back = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.phpRuntime=frankenphp"],
    });
    expect(back.plan.app.build?.builder).toBe("railpack");
    expect(back.plan.app.build?.phpRuntime).toBe("frankenphp");
    expect(back.plan.app.build).not.toHaveProperty("phpVersion");
    expect(back.plan.app.build).not.toHaveProperty("phpWorkers");
    expect(deps.reporter.text()).toContain(
      [
        "info: The PHP build changes in opscrew/plan.yaml:",
        "info:   app.build.builder: generated-dockerfile → railpack",
        "info:   app.build.phpRuntime: php-fpm → frankenphp",
        "info:   - app.build.phpVersion: 8.4",
        "info:   - app.build.phpWorkers: 2",
      ].join("\n"),
    );
  });

  it("proposes Octane on FrankenPHP with its plan diff, and changes nothing by itself", async () => {
    const deps = await setup(laravel(), {
      "composer.json": COMPOSER,
      ".env.example": "OCTANE_SERVER=frankenphp\n",
    });
    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.app.build?.builder).toBe("railpack");
    expect(result.plan.app.build).not.toHaveProperty("phpRuntime");
    expect(deps.reporter.text()).toContain(
      [
        "info: The app uses Laravel Octane with FrankenPHP: OpsCrew can serve it with Octane's workers, which keep the app booted between requests. To do so, run `opscrew design --set build.phpRuntime=frankenphp-octane`; opscrew/plan.yaml would change:",
        "info:   app.build.builder: railpack → generated-dockerfile",
        "info:   + app.build.phpRuntime: frankenphp-octane",
        "info:   + app.build.phpVersion: 8.4",
      ].join("\n"),
    );
  });

  it("notes the workers' worst case on the container's memory, with the figures", async () => {
    const deps = await setup(laravel(), { "composer.json": COMPOSER });
    await runDesign(deps, { catalog: euCatalog(), setFlags: ["build.phpRuntime=php-fpm"] });
    expect(deps.reporter.text()).toMatch(
      /A note on PHP's memory: \d+ PHP workers \(sized when the container starts from its CPUs/,
    );
  });

  it("refuses an extension OpsCrew can't build before plan.yaml changes", async () => {
    const deps = await setup(laravel(), {
      "composer.json": JSON.stringify({
        require: { php: "~8.4.0", "laravel/framework": "^12.0", "ext-grpc": "*" },
      }),
    });
    await expect(
      runDesign(deps, { catalog: euCatalog(), setFlags: ["build.phpRuntime=php-fpm"] }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining(
        `"grpc" (composer.json's ext-grpc) isn't pinned in OpsCrew yet`,
      ),
    });
  });

  it("plans WordPress on PHP-FPM with WP-Cron's job and refuses PostgreSQL for it", async () => {
    const facts = makeFacts({
      name: "blog",
      languages: ["php"],
      packageManager: "none",
      frameworks: [{ name: "wordpress", path: "." }],
      appKind: "fullstack",
      port: 8080,
      webRoot: ".",
      files: { dir: "wp-content/uploads" },
      services: [{ kind: "mysql", evidence: ["framework:wordpress"] }],
    });
    const deps = await setup(facts, {
      "index.php": "<?php\nrequire __DIR__ . '/wp-blog-header.php';\n",
      "wp-settings.php": "<?php\n",
      "wp-config.php": "<?php\ndefine('DB_NAME', getenv('DB_NAME'));\n",
    });
    const result = await runDesign(deps, {
      catalog: euCatalog(),
      setFlags: ["build.phpRuntime=php-fpm"],
    });
    expect(result.plan.processes.cron).toContainEqual({
      name: "wp-cron",
      schedule: "*/5 * * * *",
      command: "php wp-cron.php",
      enabled: true,
    });
    expect(result.plan.storage?.files?.dir).toBe("wp-content/uploads");
    expect(result.plan.app.env.find((v) => v.name === "WP_HOME")).toEqual({
      name: "WP_HOME",
      secret: false,
      source: "derived",
    });
    expect(result.warnings.join("\n")).toContain(
      "The site's wp-config.php doesn't read DISABLE_WP_CRON from the environment",
    );
  });

  // #629: a site of the official image, whose Dockerfile says no port.
  it("plans no port of OpsCrew's image for a WordPress site with its own Dockerfile, and says so", async () => {
    const facts = makeFacts({
      name: "blog",
      languages: ["php"],
      packageManager: "none",
      frameworks: [{ name: "wordpress", path: "." }],
      appKind: "fullstack",
      port: undefined,
      webRoot: ".",
      docker: { dockerfile: "Dockerfile" },
      services: [{ kind: "mysql", evidence: ["framework:wordpress"] }],
    });
    const files = { Dockerfile: "FROM wordpress:6.8-php8.3-apache\n", "wp-config.php": "<?php\n" };
    const own = await runDesign(await setup(facts, files), { catalog: euCatalog() });
    expect(own.plan.app.build?.builder).toBe("own-dockerfile");
    expect(own.plan.app.port).toBe(3000);
    expect(own.warnings.join("\n")).toContain("so it planned port 3000");

    const exposed = await runDesign(await setup({ ...facts, port: 80 }, files), {
      catalog: euCatalog(),
    });
    expect(exposed.plan.app.port).toBe(80);
    expect(exposed.warnings.join("\n")).not.toContain("planned port");
  });

  // T8313: the probe rule of the edge in front of a WordPress site leaves its sign-in open.
  it("says which probe paths stay blocked for a WordPress site behind Cloudflare, and nothing without an edge", async () => {
    const facts = makeFacts({
      name: "blog",
      languages: ["php"],
      packageManager: "none",
      frameworks: [{ name: "wordpress", path: "." }],
      appKind: "fullstack",
      port: 8080,
      webRoot: ".",
      files: { dir: "wp-content/uploads" },
      services: [{ kind: "mysql", evidence: ["framework:wordpress"] }],
    });
    const files = { "index.php": "<?php\n", "wp-settings.php": "<?php\n" };
    const note =
      "The edge in front of this WordPress site blocks probes for /.env, /.git, /xmlrpc.php and /phpmyadmin, and leaves /wp-admin and /wp-login.php open so you can sign in.";

    const plain = await setup(facts, files);
    await runDesign(plain, { catalog: euCatalog() });
    expect(plain.reporter.text()).not.toContain("/wp-login.php open");

    const proxied = await setup(facts, files);
    await writeArtifact(
      "requirements",
      proxied.paths.files.requirements,
      makeRequirements({ dnsProvider: "cloudflare", domain: "blog.example.com" }),
    );
    const result = await runDesign(proxied, { catalog: euCatalog() });
    expect(result.plan.security.wafCustomRules).toBe(true);
    expect(proxied.reporter.text()).toContain(note);
  });

  // T8315: Jetpack and the WordPress mobile apps call /xmlrpc.php.
  it("keeps security.wordpressXmlrpc across a re-design and says xmlrpc.php is open; warns for another app", async () => {
    const facts = makeFacts({
      name: "blog",
      languages: ["php"],
      packageManager: "none",
      frameworks: [{ name: "wordpress", path: "." }],
      appKind: "fullstack",
      port: 8080,
      webRoot: ".",
      files: { dir: "wp-content/uploads" },
      services: [{ kind: "mysql", evidence: ["framework:wordpress"] }],
    });
    const behindCloudflare = async (deps: TestPhaseDeps) =>
      writeArtifact(
        "requirements",
        deps.paths.files.requirements,
        makeRequirements({ dnsProvider: "cloudflare", domain: "blog.example.com" }),
      );
    const site = await setup(facts, { "index.php": "<?php\n", "wp-settings.php": "<?php\n" });
    await behindCloudflare(site);
    const first = await runDesign(site, { catalog: euCatalog() });
    // Off by default: the plan has no such line, and the note names the setting.
    expect(first.plan.security).not.toHaveProperty("wordpressXmlrpc");
    expect(await readFile(site.paths.files.plan, "utf8")).not.toContain("wordpressXmlrpc");
    expect(site.reporter.text()).toContain("set security.wordpressXmlrpc: true");

    await writeArtifact("plan", site.paths.files.plan, {
      ...first.plan,
      security: { ...first.plan.security, wordpressXmlrpc: true },
    });
    const again = await runDesign(site, { catalog: euCatalog() });
    expect(again.plan.security.wordpressXmlrpc).toBe(true);
    expect(await readFile(site.paths.files.plan, "utf8")).toContain("wordpressXmlrpc: true");
    expect(site.reporter.text()).toContain(
      "and /xmlrpc.php for Jetpack and the WordPress mobile apps (security.wordpressXmlrpc in opscrew/plan.yaml).",
    );
    expect(again.warnings.join("\n")).not.toContain("wordpressXmlrpc");

    // Another app with the setting: kept as written, and design says it changes nothing.
    const other = await setup(laravel(), { "composer.json": COMPOSER });
    await behindCloudflare(other);
    const plain = await runDesign(other, { catalog: euCatalog() });
    expect(plain.warnings.join("\n")).not.toContain("wordpressXmlrpc");
    await writeArtifact("plan", other.paths.files.plan, {
      ...plain.plan,
      security: { ...plain.plan.security, wordpressXmlrpc: true },
    });
    const warned = await runDesign(other, { catalog: euCatalog() });
    expect(warned.plan.security.wordpressXmlrpc).toBe(true);
    expect(warned.warnings.join("\n")).toContain(
      "security.wordpressXmlrpc is set in opscrew/plan.yaml, but this app isn't a WordPress site, so it changes nothing",
    );
  });

  // #629: the edge's probe rule checks only the start of the path.
  it("takes security.probeRule from declared.yaml, keeps it from plan.yaml, and refuses it for WordPress", async () => {
    const app = await setup(laravel(), { "composer.json": COMPOSER });
    await writeArtifact("declared", app.paths.files.declared, {
      schemaVersion: 1,
      security: { probeRule: "root" },
    });
    expect((await runDesign(app, { catalog: euCatalog() })).plan.security.probeRule).toBe("root");
    await writeArtifact("declared", app.paths.files.declared, { schemaVersion: 1 });
    expect((await runDesign(app, { catalog: euCatalog() })).plan.security.probeRule).toBe("root");

    const site = await setup(
      laravel({
        frameworks: [{ name: "wordpress", path: "." }],
        services: [{ kind: "mysql", evidence: ["framework:wordpress"] }],
      }),
      { "wp-config.php": "<?php\n" },
    );
    await writeArtifact("declared", site.paths.files.declared, {
      schemaVersion: 1,
      security: { probeRule: "root" },
    });
    await expect(runDesign(site, { catalog: euCatalog() })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("security.probeRule: root can't go with a WordPress site"),
    });
  });

  it("refuses PostgreSQL for a WordPress site analyzed before OpsCrew planned MySQL for it", async () => {
    const facts = makeFacts({
      name: "blog",
      languages: ["php"],
      packageManager: "none",
      frameworks: [{ name: "wordpress", path: "." }],
      appKind: "fullstack",
      port: 8080,
      webRoot: ".",
      services: [{ kind: "postgres", evidence: ["env:DB_CONNECTION=pgsql"] }],
    });
    const deps = await setup(facts, { "wp-settings.php": "<?php\n" });
    await expect(runDesign(deps, { catalog: euCatalog() })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("WordPress runs only on MySQL or MariaDB"),
    });
    await expect(readFile(deps.paths.files.plan, "utf8")).rejects.toThrow();
  });
});
