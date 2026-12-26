/**
 * Feature 083's PHP runtime signals, as analyze, design and adapt read them: detection's
 * `detectPhpRuntime`, its PHP minor picked only from those OpsCrew has pinned images for, and the
 * WordPress site it reports turned into the facts its PHP-FPM image serves it with.
 */
import { detectPhpRuntime, type PhpRuntimeSignals } from "@opscrew/detect";
import { PHP_RUNTIME_IMAGES, phpWordPressImage } from "@opscrew/iac-templates";
import type { ProjectFacts } from "@opscrew/plan-schema";

/** The PHP minors OpsCrew has pinned images for (T8303a), oldest first. */
export const PINNED_PHP_MINORS: readonly string[] = Object.keys(PHP_RUNTIME_IMAGES);

/** Detection's PHP runtime signals of the app in `appDir`, its PHP minor one OpsCrew pins. */
export function phpRuntimeSignals(root: string, appDir: string): Promise<PhpRuntimeSignals> {
  return detectPhpRuntime(root, appDir, PINNED_PHP_MINORS);
}

/** The folder each WordPress layout serves, relative to the app's. */
const WORDPRESS_WEB_ROOTS: Readonly<
  Record<NonNullable<PhpRuntimeSignals["wordpress"]>["layout"], string>
> = {
  classic: ".",
  bedrock: "web",
  composer: "public",
};

/** The port OpsCrew's PHP images serve on (and Railpack's, for a plain PHP app). */
const PHP_PORT = 8080;

/** Detection's evidence for the MySQL database OpsCrew plans for a WordPress site. */
const WORDPRESS_DATABASE_EVIDENCE = "framework:wordpress";

/**
 * The uploads folder of a WordPress site, as its PHP-FPM image has it (`phpWordPressImage`);
 * undefined for a Composer site whose folders OpsCrew can't serve (the image's render says why).
 */
function uploadsOf(site: NonNullable<PhpRuntimeSignals["wordpress"]>): string | undefined {
  try {
    return phpWordPressImage(site).uploads;
  } catch {
    return undefined;
  }
}

/**
 * `facts` for a WordPress site detection reports (`signals.wordpress`), which it may not name as a
 * framework (a classic site with its files committed, with or without a composer.json): the
 * `wordpress` framework, app kind `fullstack`, port 8080 unless detection found one or the site has
 * its own Dockerfile, which says the port it serves on or nothing does (#629), the folder its
 * layout serves as the web root, its uploads folder as the folder the app keeps (unless detection
 * found one), and a MySQL database unless detection found MySQL or MariaDB: WordPress runs on
 * nothing else, so a PostgreSQL detection found is replaced. `facts` itself for any other app.
 */
export function withWordPressFacts(
  facts: ProjectFacts,
  signals: Pick<PhpRuntimeSignals, "wordpress">,
): ProjectFacts {
  const site = signals.wordpress;
  if (site === undefined) return facts;
  const uploads = facts.files === undefined ? uploadsOf(site) : undefined;
  const mysql = facts.services.some((s) => s.kind === "mysql" || s.kind === "mariadb");
  const port = facts.port ?? (facts.docker.dockerfile === undefined ? PHP_PORT : undefined);
  return {
    ...facts,
    frameworks: facts.frameworks.some((f) => f.name === "wordpress")
      ? facts.frameworks
      : [...facts.frameworks, { name: "wordpress", path: facts.appDir }],
    appKind: "fullstack",
    ...(port === undefined ? {} : { port }),
    webRoot: WORDPRESS_WEB_ROOTS[site.layout],
    ...(uploads === undefined ? {} : { files: { dir: uploads } }),
    services: mysql
      ? facts.services
      : [
          ...facts.services.filter((s) => s.kind !== "postgres"),
          { kind: "mysql", evidence: [WORDPRESS_DATABASE_EVIDENCE] },
        ],
  };
}

/**
 * Why a WordPress site's plan has MySQL where detection found PostgreSQL ({@link withWordPressFacts}
 * replaces it), as a risk for analyze's report; undefined when nothing was replaced.
 */
export function wordPressDatabaseRisk(
  facts: Pick<ProjectFacts, "services">,
  signals: Pick<PhpRuntimeSignals, "wordpress">,
): string | undefined {
  if (signals.wordpress === undefined) return undefined;
  if (facts.services.some((s) => s.kind === "mysql" || s.kind === "mariadb")) return undefined;
  const postgres = facts.services.find((s) => s.kind === "postgres");
  if (postgres === undefined) return undefined;
  return `WordPress runs only on MySQL or MariaDB, so OpsCrew plans MySQL instead of the PostgreSQL it found (${postgres.evidence.join(", ")}).`;
}
