/**
 * Whether the app is a WordPress site, for the probe rule of the edge in front of it (T8313). The
 * rule blocks `/wp-admin` and `/wp-login.php` for every other app, which are where a WordPress
 * site's owner signs in and runs it. The plan carries no framework, so the phases that plan or
 * render the rule read it here, from the analysis.
 */
import type { ProjectPaths } from "@opscrew/core";
import { readOptionalArtifact } from "@opscrew/plan-schema";

/**
 * True when `opscrew analyze` found a WordPress site: the `wordpress` framework in
 * `opscrew/architecture.json`. False for any other app and without the file, and the edge's rule
 * then blocks every probe path.
 * @throws ArtifactError `ARTIFACT_INVALID` when the file is there and cannot be read.
 */
export async function isWordPressSite(paths: Pick<ProjectPaths, "files">): Promise<boolean> {
  const architecture = await readOptionalArtifact("architecture", paths.files.architecture);
  return (
    architecture?.facts.frameworks.some((framework) => framework.name === "wordpress") === true
  );
}
