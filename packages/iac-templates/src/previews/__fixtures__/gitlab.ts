// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { fakeSecret } from "@opscrew/core/testing";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { parse } from "yaml";
import { testContext } from "../../__fixtures__/plans";
import { renderPreviewWorkflow } from "../../workflow/preview";
import { type PreviewPlanOptions, previewPlan } from "./plans";
import { commit, PreviewServer } from "./server";

/*
 * A merge request's preview on GitLab, end to end but for GitLab and SSH: the jobs of the pipeline
 * OpsCrew renders run under sh, and what they send over SSH goes to the preview server's own command
 * with the recipe OpsCrew installs there (#800).
 */

/** The preview environment's plan of a project on GitLab. */
export function gitlabPlan(o: PreviewPlanOptions & { registryHost?: string } = {}): DeployPlan {
  const { registryHost, ...options } = o;
  return DeployPlanSchema.parse({
    ...previewPlan({ processes: false, ...options }),
    cicd: {
      provider: "gitlab-ci",
      registry: "gitlab-registry",
      branch: "main",
      ...(registryHost === undefined ? {} : { registryHost }),
    },
  });
}

/** A project's place: what GitLab sets in its jobs, and its plan. */
export interface Project {
  /** GitLab's `CI_PROJECT_PATH`. */
  path: string;
  /** GitLab's `CI_REGISTRY`. */
  registry: string;
  /** The instance origin is on. */
  host: string;
  plan: DeployPlan;
}

/** The token GitLab gives a job, and its registry takes while the job runs. */
export const JOB_TOKEN = fakeSecret("generic-password", "gitlab-job");
/** The digest of the image a job without a real Docker pushes. */
export const DIGEST = "d".repeat(64);

/** The project's preview server, with the recipe named as provision names it. */
export function serverOf(
  { plan, path, host }: Project,
  o: { real?: boolean } = {},
): PreviewServer {
  return new PreviewServer(plan, {
    ...o,
    repository: path,
    imageName: gitPlatformByCicdProvider("gitlab-ci").containerImage(
      { host, fullPath: path },
      plan.app.key,
      plan.cicd.registryHost,
    ),
  });
}

/** The job's own programs: Docker that builds nothing, and SSH that ends at the preview server. */
const JOB_DOCKER = `#!/bin/sh
echo "docker $*" >> "$JOB_LOG"
case "$1" in
  login) cat > /dev/null ;;
  inspect) for last; do :; done; echo "\${last%:mr-*}@sha256:${DIGEST}" ;;
esac
`;
const JOB_SSH = `#!/bin/sh
for last; do :; done
echo "ssh $last" >> "$JOB_LOG"
SSH_ORIGINAL_COMMAND="$last"
export SSH_ORIGINAL_COMMAND
exec sh "$WORK/run.sh"
`;

/**
 * Runs the job `id` of the project's rendered preview pipeline for merge request 42, in the folder
 * `job` of the server's: with the fake Docker above or, `real`, this machine's, `env` beside what
 * GitLab sets.
 */
export function runJob(
  s: PreviewServer,
  project: Project,
  id: "preview_up" | "preview_down",
  o: { real?: boolean; env?: Record<string, string> } = {},
) {
  const { plan, path, registry } = project;
  const jobs = parse(renderPreviewWorkflow(plan, testContext()).content) as Record<
    string,
    { script: string[] }
  >;
  const name = [id, ...(plan.app.key === undefined ? [] : [plan.app.key]), "preview"].join("-");
  const script = jobs[name]?.script;
  if (script === undefined) throw new Error(`no ${name} in ${Object.keys(jobs).join(", ")}`);
  const job = `${s.work}/job`;
  if (o.real !== true) s.write(`${job}/bin/docker`, JOB_DOCKER, 0o755);
  s.write(`${job}/bin/ssh`, JOB_SSH, 0o755);
  s.write(`${job}/home/.keep`, "");
  s.write(
    `${job}/run.sh`,
    ['PATH="$(cd "$JOB/bin" && pwd):$PATH"', "export PATH", ...script].join("\n"),
  );
  const prefix = plan.app.key === undefined ? "" : `${plan.app.key.toUpperCase()}_`;
  const run = spawnSync("sh", [`${job}/run.sh`], {
    cwd: job,
    env: {
      ...process.env,
      JOB: job,
      JOB_LOG: `${job}/log`,
      HOME: `${job}/home`,
      WORK: s.work,
      RECIPE_SCRIPT: `${s.recipe}/bin/opscrew-preview`,
      [`OPSCREW_${prefix}PREVIEW_HOST`]: "203.0.113.20",
      [`OPSCREW_${prefix}PREVIEW_SSH_PRIVATE_KEY`]: "placeholder",
      [`OPSCREW_${prefix}PREVIEW_SSH_KNOWN_HOSTS`]: "placeholder",
      CI_REGISTRY: registry,
      CI_REGISTRY_IMAGE: `${registry}/${path}`.toLowerCase(),
      CI_REGISTRY_USER: "gitlab-ci-token",
      CI_JOB_TOKEN: JOB_TOKEN,
      CI_PROJECT_PATH: path,
      CI_MERGE_REQUEST_IID: "42",
      CI_COMMIT_SHA: commit("c"),
      ...o.env,
    },
    encoding: "utf8",
  });
  return { ...run, job, log: s.read(`${job}/log`) ?? "" };
}
