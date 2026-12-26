// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash and GitHub Actions syntax, not JavaScript templates.
import type { DeployPlan } from "@opscrew/plan-schema";
import { ownSwarmImageTag } from "../swarm/own";
import type { RenderContext, RenderedFile } from "../types";
import { buildReads } from "./build";
import { jobsBeforeDeploy, retentionJob, serverDeployCondition, signJob } from "./jobs";
import { pushPaths } from "./paths";
import {
  CHECK_IMAGE,
  environmentName,
  GHCR_LOGIN,
  imageJobs,
  imageOutput,
  job,
  provisionCommand,
  run,
  workflowStart,
} from "./shared";
import { templateOf } from "./template";

/**
 * The job in place of a deploy: it tags the image {@link ownSwarmImageTag}, which `opscrew
 * provision` reads, and says that the version is not live. Skipped while the environment is paused,
 * as a deploy is.
 */
function handOverJob(plan: DeployPlan): string[] {
  const tag = ownSwarmImageTag(environmentName(plan));
  const command = `\\\`${provisionCommand(plan)}\\\``;
  return job({
    id: "deploy",
    name: "Hand the image to opscrew provision",
    needs: imageJobs(plan),
    if: serverDeployCondition(plan),
    permissions: ["packages: write"],
    steps: [
      ...GHCR_LOGIN,
      `- name: Tag the image ${tag}`,
      "  env:",
      `    IMAGE: ${imageOutput(plan, "image")}`,
      ...run([
        "set -euo pipefail",
        ...CHECK_IMAGE,
        "# Tag-only: the image keeps its digest, so its provenance and signature stay valid.",
        `docker buildx imagetools create --tag "\${IMAGE%@*}:${tag}" "$IMAGE"`,
        `text="This version is built, but it is not live yet: GitHub has no login to your Docker Swarm. Run ${command} on the computer you deploy from; it shows the plan with this image and deploys it once you approve it."`,
        'echo "::notice::$text"',
        'echo "$text Image: \\`$IMAGE\\`." >> "$GITHUB_STEP_SUMMARY"',
      ]),
    ],
  });
}

/**
 * The workflow of an app on the user's own Docker Swarm (ADR 0045): the same triggers and jobs
 * before the deploy as a server's ({@link jobsBeforeDeploy}), then no deploy. GitHub gets no login
 * to the Swarm: the last job hands the image to `opscrew provision` ({@link handOverJob}), which
 * deploys it in a plan approved by its hash. GitHub doesn't know which version runs, so no job
 * deletes a built version (`cicd.imageRetention` is left out) and none tags a deploy.
 */
export function renderOwnSwarmWorkflow(
  plan: DeployPlan,
  ctx: Pick<RenderContext, "builderBranch" | "otherAppDirs" | "buildIgnore" | "railpackConfig">,
): RenderedFile {
  const reads = buildReads(plan, ctx);
  const lines = [
    ...workflowStart(
      plan,
      [
        "# Builds the app image and pushes it to GitHub Container Registry. It does not deploy it: GitHub",
        `# has no login to your Docker Swarm. A new version goes live with \`${provisionCommand(plan)}\`,`,
        "# which shows the plan with the new image and deploys it once you approve it.",
      ],
      pushPaths(plan, reads, ctx),
    ),
    ...jobsBeforeDeploy(plan, ctx, reads),
    "",
    ...handOverJob(plan),
    ...(plan.supplyChain.sign ? ["", ...signJob()] : []),
    "",
    ...retentionJob(plan, false),
    "",
  ];
  return {
    path: plan.cicd.workflowPath,
    content: lines.join("\n"),
    kind: "workflow",
    template: templateOf("gha-own-swarm"),
  };
}
