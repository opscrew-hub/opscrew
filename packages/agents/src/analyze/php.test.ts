// Feature 083 (T8309): analyze gives a WordPress site detection reports only through
// `detectPhpRuntime().wordpress` the framework, app kind, port and web root its PHP-FPM image
// serves it with.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PHP_RUNTIME_IMAGES } from "@opscrew/iac-templates";
import { afterEach, describe, expect, it } from "vitest";
import { createTestPhaseDeps, makeFacts } from "../testing";
import { frameworkName } from "./names";
import { PINNED_PHP_MINORS, withWordPressFacts, wordPressDatabaseRisk } from "./php";
import { runAnalyze } from "./run";

let root: string | undefined;
afterEach(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
  root = undefined;
});

/** A repository with `files`, analyzed without a model. */
async function analyzed(files: Record<string, string>) {
  root = await mkdtemp(join(tmpdir(), "opscrew-analyze-php-"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const deps = await createTestPhaseDeps({ root });
  return (await runAnalyze(deps, { ai: false })).architecture;
}

const CLASSIC = {
  "index.php": "<?php\ndefine('WP_USE_THEMES', true);\nrequire __DIR__ . '/wp-blog-header.php';\n",
  "wp-settings.php": "<?php\n",
  "wp-config-sample.php": "<?php\ndefine( 'DB_NAME', 'database_name_here' );\n",
  "wp-content/themes/site/style.css": "/* Theme Name: Site */\n",
};

describe("analyze: WordPress sites", () => {
  it("names Symfony and WordPress in plain English", () => {
    expect(frameworkName("symfony")).toBe("Symfony");
    expect(frameworkName("wordpress")).toBe("WordPress");
  });

  it("gives a classic site without composer.json its framework, app kind, port and web root", async () => {
    const { facts, summary } = await analyzed(CLASSIC);
    expect(facts.frameworks).toEqual([{ name: "wordpress", path: "." }]);
    expect(facts.appKind).toBe("fullstack");
    expect(facts.port).toBe(8080);
    expect(facts.webRoot).toBe(".");
    expect(summary).toContain("WordPress");
  });

  it("gives a classic site with a composer.json at its root the same", async () => {
    const { facts } = await analyzed({
      ...CLASSIC,
      "composer.json": JSON.stringify({ require: { php: ">=8.2" } }),
    });
    expect(facts.frameworks.map((f) => f.name)).toEqual(["wordpress"]);
    expect(facts.appKind).toBe("fullstack");
    expect(facts.port).toBe(8080);
    expect(facts.webRoot).toBe(".");
  });

  it("serves Bedrock from web/ on port 8080", async () => {
    const { facts } = await analyzed({
      "composer.json": JSON.stringify({ require: { php: ">=8.2", "roots/wordpress": "^6.8" } }),
      "web/wp-config.php": "<?php\nrequire_once dirname(__DIR__) . '/config/application.php';\n",
      "web/index.php": "<?php\n",
      "config/application.php": "<?php\n",
    });
    expect(facts.frameworks.map((f) => f.name)).toEqual(["wordpress"]);
    expect(facts.appKind).toBe("fullstack");
    expect(facts.port).toBe(8080);
    expect(facts.webRoot).toBe("web");
  });

  it("serves WordPress installed with Composer from public/", async () => {
    const { facts } = await analyzed({
      "composer.json": JSON.stringify({
        require: { php: "^8.4", "roots/wordpress": "^6.8" },
        extra: { "wordpress-install-dir": "public/wordpress" },
      }),
      "public/wp-config.php": "<?php\n",
      "public/index.php": "<?php\n",
    });
    expect(facts.webRoot).toBe("public");
    expect(facts.port).toBe(8080);
    expect(facts.appKind).toBe("fullstack");
  });

  it("keeps each layout's uploads folder and plans a MySQL database for it", async () => {
    const classic = (await analyzed(CLASSIC)).facts;
    expect(classic.files).toEqual({ dir: "wp-content/uploads" });
    expect(classic.services).toEqual([{ kind: "mysql", evidence: ["framework:wordpress"] }]);
    await rm(root as string, { recursive: true, force: true });
    const composer = (
      await analyzed({
        "composer.json": JSON.stringify({
          require: { php: "^8.4", "roots/wordpress": "^6.8" },
          extra: { "wordpress-install-dir": "public/wordpress" },
        }),
        "public/wp-config.php": "<?php\n",
      })
    ).facts;
    expect(composer.files).toEqual({ dir: "public/wordpress/wp-content/uploads" });
  });

  it("keeps the MySQL or MariaDB detection found, and replaces PostgreSQL, which WordPress can't use", () => {
    const site = { wordpress: { layout: "bedrock" as const } };
    const base = makeFacts({ languages: ["php"] });
    const maria = withWordPressFacts(
      { ...base, services: [{ kind: "mariadb", evidence: ["env:DB_CONNECTION=mariadb"] }] },
      site,
    );
    expect(maria.services.map((s) => s.kind)).toEqual(["mariadb"]);
    expect(maria.files).toEqual({ dir: "web/app/uploads" });
    const postgres = withWordPressFacts(
      {
        ...base,
        services: [
          { kind: "postgres", evidence: ["env:DB_CONNECTION=pgsql"], variable: "DATABASE_URL" },
          { kind: "redis", evidence: ["dependency:predis/predis"] },
        ],
      },
      site,
    );
    expect(postgres.services).toEqual([
      { kind: "redis", evidence: ["dependency:predis/predis"] },
      { kind: "mysql", evidence: ["framework:wordpress"] },
    ]);
    // Said in plain English (T8309 review L4).
    expect(
      wordPressDatabaseRisk(
        { ...base, services: [{ kind: "postgres", evidence: ["env:DB_CONNECTION=pgsql"] }] },
        site,
      ),
    ).toBe(
      "WordPress runs only on MySQL or MariaDB, so OpsCrew plans MySQL instead of the PostgreSQL it found (env:DB_CONNECTION=pgsql).",
    );
    expect(wordPressDatabaseRisk({ ...base, services: [] }, site)).toBeUndefined();
    expect(
      wordPressDatabaseRisk(
        {
          ...base,
          services: [
            { kind: "postgres", evidence: ["env:DB_CONNECTION=pgsql"] },
            { kind: "mariadb", evidence: ["env:DB_CONNECTION=mariadb"] },
          ],
        },
        site,
      ),
    ).toBeUndefined();
    expect(
      wordPressDatabaseRisk(
        { ...base, services: [{ kind: "postgres", evidence: ["env:DB_CONNECTION=pgsql"] }] },
        {},
      ),
    ).toBeUndefined();
    // A folder the app already keeps stays.
    expect(withWordPressFacts({ ...base, files: { dir: "data" } }, site).files).toEqual({
      dir: "data",
    });
  });

  it("says in analyze's risks why a WordPress site gets MySQL instead of PostgreSQL", async () => {
    const { facts, risks } = await analyzed({
      ...CLASSIC,
      ".env.example": "DATABASE_URL=postgres://app@localhost:5432/app\n",
    });
    expect(facts.services.map((s) => s.kind)).toContain("mysql");
    expect(facts.services.map((s) => s.kind)).not.toContain("postgres");
    expect(risks.join("\n")).toContain(
      "WordPress runs only on MySQL or MariaDB, so OpsCrew plans MySQL instead of the PostgreSQL it found",
    );
  });

  it("leaves a PHP app that is no WordPress site as detection found it", async () => {
    const { facts } = await analyzed({
      "composer.json": JSON.stringify({ require: { php: "^8.3" } }),
      "public/index.php": "<?php echo 'hi';\n",
    });
    expect(facts.frameworks).toEqual([]);
  });

  it("picks PHP minors only from those OpsCrew has pinned images for", () => {
    expect(PINNED_PHP_MINORS).toEqual(Object.keys(PHP_RUNTIME_IMAGES));
  });
});
