/**
 * The WordPress fixtures of the php-fpm tests (T8306c): each site as detection reports it
 * (`detectPhpRuntime().wordpress`) with the text of its files the shared check reads, and the
 * build stages each is built with.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { phpBuildStages } from "../build-stage";
import type { PhpAppStages, PhpWordPressSite } from "../fpm";

export const CLASSIC_FIXTURE = fileURLToPath(new URL("./wordpress-classic", import.meta.url));
export const BEDROCK_FIXTURE = fileURLToPath(new URL("./wordpress-bedrock", import.meta.url));
/** WordPress installed with Composer into `public/wordpress`, its content in `public/` (WordPlate's). */
export const COMPOSER_FIXTURE = fileURLToPath(new URL("./wordpress-composer", import.meta.url));

/**
 * WordPress's release the classic fixture is served with, from wordpress.org, and the SHA-256 of
 * its tarball (wordpress.org publishes its SHA-1, `c637150b…`, which it matches). The Bedrock
 * fixture locks the same release.
 */
export const WORDPRESS_RELEASE = {
  version: "7.2",
  url: "https://downloads.wordpress.org/release/wordpress-7.2.tar.gz",
  sha256: "acacf7a3a824549863e0815ad0f6b2733af8e57483957d44144bf1ba0fa8fc40",
} as const;

/** The classic fixture as detection reports it: its `.htaccess`, and no wp-config.php. */
export function classicSite(): PhpWordPressSite {
  return {
    layout: "classic",
    htaccess: ".htaccess",
    files: { ".htaccess": readFileSync(join(CLASSIC_FIXTURE, ".htaccess"), "utf8") },
  };
}

/**
 * The classic fixture's build stage: WordPress's own files from its release tarball, checked by
 * SHA-256, as a classic repository commits them, then the fixture's files over them.
 */
export const classicStages: PhpAppStages = (base) => ({
  lines: [
    `FROM ${base} AS opscrew-app`,
    `ADD --checksum=sha256:${WORDPRESS_RELEASE.sha256} ${WORDPRESS_RELEASE.url} /tmp/wordpress.tar.gz`,
    "RUN mkdir /app && tar -xzf /tmp/wordpress.tar.gz -C /app --strip-components=1 && rm /tmp/wordpress.tar.gz",
    "WORKDIR /app",
    "COPY . .",
  ],
  stage: "opscrew-app",
});

/** The Bedrock fixture as detection reports it, with Bedrock's settings files. */
export function bedrockSite(): PhpWordPressSite {
  const read = (path: string) => readFileSync(join(BEDROCK_FIXTURE, path), "utf8");
  return {
    layout: "bedrock",
    wpConfig: "web/wp-config.php",
    files: {
      "web/wp-config.php": read("web/wp-config.php"),
      "config/application.php": read("config/application.php"),
    },
  };
}

/** Detection's facts for a fixture built with Composer: PHP, WordPress, at the repository's root. */
function composerFacts(name: string): ProjectFacts {
  return {
    name,
    languages: ["php"],
    packageManager: "none",
    frameworks: [{ name: "wordpress", path: "." }],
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
  };
}

export const BEDROCK_FACTS = composerFacts("wordpress-bedrock");
export const COMPOSER_FACTS = composerFacts("wordpress-composer");

/**
 * A fixture's build stages: the shared Composer stage (T8304a) on the php-fpm image's Alpine
 * stage; the stage `phpBuildStages` names holds the app.
 */
const builtByComposer =
  (facts: ProjectFacts): PhpAppStages =>
  (base) => {
    const { stages, stage } = phpBuildStages({
      runtime: "php-fpm",
      framework: "wordpress",
      base,
      libc: "musl",
      facts,
    });
    return { lines: stages, stage };
  };

export const bedrockStages = builtByComposer(BEDROCK_FACTS);

/**
 * The Composer fixture as detection reports it: WordPress's folder and its uploads folder from
 * its composer.json, and its own wp-config.php.
 */
export function composerSite(): PhpWordPressSite {
  return {
    layout: "composer",
    wpConfig: "public/wp-config.php",
    core: "public/wordpress",
    uploads: "public/uploads",
    files: {
      "public/wp-config.php": readFileSync(join(COMPOSER_FIXTURE, "public/wp-config.php"), "utf8"),
    },
  };
}

export const composerStages = builtByComposer(COMPOSER_FACTS);
