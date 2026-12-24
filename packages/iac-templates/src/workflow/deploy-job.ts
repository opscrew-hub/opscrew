/**
 * The name GitHub shows for the job that deploys the app: while the deploys are paused the
 * workflow skips it and the run still counts as a success, so OpsCrew looks at this job's own
 * result before it takes a run for a deploy.
 */
import { type DeployPlan, linuxGsmOf } from "@opscrew/plan-schema";
import { releaseBranch } from "../hosting/workflow";

/** The name of the job that publishes the site; skipped while the deploys are paused. */
export const PAGES_PUBLISH_JOB = "Publish on GitHub Pages";

/**
 * The deploy job's name in `plan`'s GitHub Actions workflow (`renderWorkflow`): on a hosting
 * account the job that publishes the release for the agent, or uploads it over SFTP.
 */
export function deployJobName(plan: DeployPlan): string {
  switch (plan.target.provider) {
    case "cloudflare-workers":
      return "Deploy to Cloudflare";
    case "github-pages":
      return PAGES_PUBLISH_JOB;
    case "portainer":
      return "Deploy to Portainer";
    case "hosting":
      return plan.target.panel === "sftp"
        ? `Upload the release over SFTP and switch ${plan.dns.domain} to it`
        : `Publish the release on ${releaseBranch(plan)}`;
    default:
      return linuxGsmOf(plan) === undefined ? "Deploy to the server" : "Check the LinuxGSM service";
  }
}
