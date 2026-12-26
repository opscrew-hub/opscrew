/**
 * Whether the app is a WordPress site, for the probe rule of the edge in front of it (T8313). The
 * rule blocks `/wp-admin` and `/wp-login.php` for every other app, which are where a WordPress
 * site's owner signs in and runs it. The plan carries no framework, so the phases that plan or
 * render the rule read it here, from the analysis.
 */
import { OpsCrewError, type ProjectPaths } from "@opscrew/core";
import { type DeployPlan, readArtifactFields } from "@opscrew/plan-schema";
import { z } from "zod";

/**
 * The one part of the analysis this reads. The rest of the file stays unchecked, so an analysis
 * that is invalid in another field does not stop a drift check, a retarget, a Cloudflare move or
 * a Portainer or serverless plan, which all ask whether the app is a WordPress site.
 */
const FrameworkNamesSchema = z.object({
  facts: z.object({ frameworks: z.array(z.object({ name: z.string() })) }),
});

/**
 * True when `opscrew analyze` found a WordPress site: the `wordpress` framework in
 * `opscrew/architecture.json`. False for any other app and without the file, and the edge's rule
 * then blocks every probe path.
 * @throws ArtifactError `ARTIFACT_INVALID` when the file is there and cannot be parsed, or its
 * frameworks are not a list of names.
 */
export async function isWordPressSite(paths: Pick<ProjectPaths, "files">): Promise<boolean> {
  const analysis = await readArtifactFields(
    "architecture",
    paths.files.architecture,
    FrameworkNamesSchema,
  );
  return analysis?.facts.frameworks.some((framework) => framework.name === "wordpress") === true;
}

/**
 * Refuses `security.probeRule: root` for a WordPress site (#629): its own probe rule leaves its
 * sign-in open, and blocks `/xmlrpc.php` below the root too, where Bedrock serves WordPress.
 * @throws OpsCrewError `INVALID_INPUT`, before anything changes.
 */
export function refuseRootProbes(plan: Pick<DeployPlan, "security">, wordpress: boolean): void {
  if (!wordpress || plan.security.probeRule !== "root") return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    "security.probeRule: root can't go with a WordPress site: the edge's probe rule has a form of its own for WordPress, which leaves its sign-in open and also guards the folder WordPress is in. Nothing was changed.",
    {
      hint: "Remove security.probeRule from opscrew/plan.yaml, and from opscrew/declared.yaml if it is there too, then run `opscrew design` again.",
    },
  );
}

/**
 * {@link isWordPressSite} for the probe rule `plan` asks for, which a WordPress site may not take
 * ({@link refuseRootProbes}).
 */
export async function siteForProbeRule(
  paths: Pick<ProjectPaths, "files">,
  plan: Pick<DeployPlan, "security">,
): Promise<boolean> {
  const wordpress = await isWordPressSite(paths);
  refuseRootProbes(plan, wordpress);
  return wordpress;
}
