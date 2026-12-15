// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash and GitLab CI syntax, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  githubEnvironmentFor,
  isCloudTarget,
  linuxGsmOf,
  webProcessOf,
} from "@opscrew/plan-schema";
import { stringify } from "yaml";
import { IMAGES } from "../pins";
import type { RuntimeContext } from "../runtime";
import { shellQuote } from "../runtime/services";
import type { RenderedFile } from "../types";
import {
  dockerBuildLines,
  GUARD_FUNCTIONS,
  labelLines,
  serverSteps,
  sshPreamble,
} from "./pipeline-shell";
import {
  DEPLOY_SECRETS,
  deploySecretName,
  environmentName,
  environmentTag,
  healthPath,
  imageSubpath,
  runnerLabel,
} from "./shared";
import { templateOf } from "./template";

/**
 * The GitLab environment an app's environment deploys and rolls back in, and the scope of its
 * CI/CD variables (provision): `production` for the first app's prod, `<env>` for its other
 * environments, `<key>-production` and `<key>-<env>` for a further app ({@link
 * githubEnvironmentFor}), wherever its secrets live, so no two environments or apps share GitLab's
 * deploy history or protection rules. A rollback pipeline names it in its `target` input.
 */
export function gitlabEnvironmentName(plan: DeployPlan): string {
  return githubEnvironmentFor(plan.app.key, plan.environment?.name);
}

/**
 * The parts of the names of an app's environment's pipeline file and jobs: none for the first
 * app's prod, whose jobs are in `.gitlab-ci.yml`; the key and the environment's name for the files
 * it includes (`workflowPathFor`), so no two apps' or environments' jobs share a name.
 */
function nameParts(plan: DeployPlan): string[] {
  const env = plan.environment?.name;
  return [plan.app.key, env === "prod" ? undefined : env].filter((part) => part !== undefined);
}

/**
 * `.gitlab-ci.yml`'s pipeline inputs (`spec:inputs`), each set as the global variable beside it so
 * every job, the included files' too, reads it in its rules. GitLab allows only `.gitlab-ci.yml`
 * to declare a pipeline's inputs (https://docs.gitlab.com/ci/inputs/), and inputs are not pipeline
 * variables, which new GitLab.com projects refuse by default since GitLab 17.7
 * (https://docs.gitlab.com/ci/variables/#restrict-pipeline-variables).
 */
const PIPELINE_INPUTS = {
  mode: {
    variable: "OPSCREW_MODE",
    spec: {
      description: "deploy (the default), or rollback: deploy the image rollback_to names again.",
      options: ["deploy", "rollback"],
      default: "deploy",
    },
  },
  target: {
    variable: "OPSCREW_TARGET",
    spec: {
      description:
        "The GitLab environment to act on (production, staging, <app>-production, …). Empty deploys every environment that follows the branch; a rollback needs one.",
      default: "",
    },
  },
  rollback_to: {
    variable: "OPSCREW_ROLLBACK_TO",
    spec: {
      description: "In a rollback, the digest (sha256:…) of the app's image to deploy again.",
      default: "",
      regex: "^(sha256:[0-9a-f]{64})?$",
    },
  },
  cloud_job: {
    variable: "OPSCREW_CLOUD_JOB",
    spec: {
      description:
        "Set by OpsCrew's dashboard for its own jobs (.gitlab/opscrew-cloud.yml): OpsCrew's deploy jobs then skip.",
      default: "",
    },
  },
  cloud_args: {
    variable: "OPSCREW_CLOUD_ARGS",
    spec: {
      description:
        "Set by OpsCrew's dashboard beside cloud_job: that job's parameters, which only its own file reads.",
      default: "",
    },
  },
} as const;

/** The files `.gitlab-ci.yml` includes: the other apps' and environments' pipelines. */
const DEPLOY_FILES = ".gitlab/opscrew-deploy-*.yml";
/** The dashboard's jobs, which `.gitlab-ci.yml` includes when the repository has them. */
const CLOUD_FILE = ".gitlab/opscrew-cloud.yml";

/** First in every job's rules: none of OpsCrew's jobs runs in a dashboard pipeline. */
const CLOUD_JOB_SKIP = { if: "$OPSCREW_CLOUD_JOB", when: "never" };

/**
 * {@link GUARD_FUNCTIONS}, then the registry's names ({@link registrySetup}) and, over SSH, the
 * server's address, each checked with `safe_word`.
 */
function guardLines(plan: DeployPlan, ssh: boolean): string[] {
  return [
    GUARD_FUNCTIONS,
    [
      'safe_word CI_REGISTRY "$REGISTRY_HOST"',
      'safe_word CI_REGISTRY_USER "$CI_REGISTRY_USER"',
      'safe_word CI_REGISTRY_IMAGE "$APP_IMAGE_BASE"',
      ...(ssh ? [`safe_word ${deploySecretName(plan, DEPLOY_SECRETS.host)} "$DEPLOY_HOST"`] : []),
    ].join("\n"),
  ];
}

function registrySetup(plan: DeployPlan): string[] {
  const customHost = plan.cicd.registryHost?.trim();
  const subpath = imageSubpath(plan);
  if (customHost && customHost.length > 0) {
    return [
      `REGISTRY_HOST=${shellQuote(customHost)}`,
      `PROJECT_PATH_LOWER="$(printf '%s' "$CI_PROJECT_PATH" | tr '[:upper:]' '[:lower:]')"`,
      `APP_IMAGE_BASE="\${REGISTRY_HOST}/\${PROJECT_PATH_LOWER}${subpath}"`,
    ];
  }
  return ['REGISTRY_HOST="$CI_REGISTRY"', `APP_IMAGE_BASE="$CI_REGISTRY_IMAGE${subpath}"`];
}

/**
 * Renders `plan.cicd.workflowPath` for a GitLab CI VPS deployment plan
 * (`plan.cicd.provider === "gitlab-ci"`). GitLab runs one pipeline file per project, so the first
 * app's prod has `.gitlab-ci.yml`, which declares the pipeline's inputs ({@link PIPELINE_INPUTS}),
 * the stages, and includes every other app's and environment's file (`.gitlab/opscrew-deploy-*.yml`,
 * whose jobs carry its key and environment's name) and the dashboard's `.gitlab/opscrew-cloud.yml`
 * when they exist. Every job skips in a dashboard pipeline (`$OPSCREW_CLOUD_JOB`). Each file:
 * - uses digest-pinned images from `pins.ts` (zero floating tags);
 * - on a push (or a pipeline started by hand or by the API) to the environment's branch, unless its
 *   `target` names another GitLab environment ({@link gitlabEnvironmentName}): builds from
 *   `plan.app.dockerfile` and `plan.app.buildContext` with `OPSCREW_BUILD_ENV` build arguments and
 *   `OPSCREW_BUILD_SECRETS` BuildKit secret mounts, pushing the commit's tag (`<commit>`, or
 *   `<commit>-<env>`: `environmentTag`) to GitLab Container Registry (or `plan.cicd.registryHost`)
 *   via `$CI_JOB_TOKEN`; then deploys: uploads runtime files, `app.env`, service `.env` files,
 *   `release.db.env` / `worker.db.env`, `offsite.env`, and `OPSCREW_ORIGIN_TLS` (when configured),
 *   logs into the registry on the target server inside the app's `DOCKER_CONFIG`, runs OpsCrew's
 *   server-side switch script, and logs out on exit; then checks the site;
 * - in a rollback pipeline (`mode` `rollback`, `target` its GitLab environment, on its branch):
 *   deploys the app's image `rollback_to` names again, without its release command, failing
 *   before anything changes when the digest is no image digest, the server already runs it, or the
 *   registry no longer keeps it;
 * - after a deploy or a rollback, tags the image the server now runs `opscrew-<env>` and the one
 *   that ran before it `opscrew-<env>-previous`, keeping their digests, as the GitHub workflow does
 *   on GitHub Container Registry;
 * - when `plan.environment?.previews` is set, adds the preview up and down (`on_stop`) jobs gated
 *   to non-fork merge requests (`$CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID`) and
 *   invoking the server's recipe-bound `opscrew-preview` standing approval (ADR 0026).
 */
export function renderGitLabPipeline(plan: DeployPlan, ctx: RuntimeContext): RenderedFile {
  if (!isCloudTarget(plan.target) && plan.target.provider !== "own") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `GitLab CI pipelines currently support only cloud server and own-server targets (got "${plan.target.provider}").`,
    );
  }
  const app = plan.app.name;
  const branch = plan.cicd.branch;
  const envName = gitlabEnvironmentName(plan);
  const parts = nameParts(plan);
  const root = parts.length === 0;
  /** The job `id` of this app's environment: `id` in `.gitlab-ci.yml`, `id-<key>-<env>` else. */
  const jobId = (id: string) => [id, ...parts].join("-");
  const label = `opscrew-${environmentName(plan)}`;
  const sshPort = ctx.sshPort ?? 22;
  const selfHosted = plan.environment?.runner === "server" || plan.environment?.runner === "host";
  const onServer = plan.environment?.runner === "server";
  const tag = runnerLabel(plan);
  const previews = plan.environment?.previews;
  const server = serverSteps(plan, ctx, {
    onServer,
    registryUser: "CI_REGISTRY_USER",
    registryToken: "CI_JOB_TOKEN",
  });
  const guards = [...registrySetup(plan), ...guardLines(plan, !onServer)];

  /** A push, or a pipeline started by hand or by the API, on the branch, for this environment. */
  const deployRules = [
    CLOUD_JOB_SKIP,
    { if: '$OPSCREW_MODE == "rollback"', when: "never" },
    { if: `$OPSCREW_TARGET && $OPSCREW_TARGET != "${envName}"`, when: "never" },
    { if: `$CI_COMMIT_BRANCH == "${branch}"` },
  ];
  const rollbackIf = `$OPSCREW_MODE == "rollback" && $OPSCREW_TARGET == "${envName}" && $CI_COMMIT_BRANCH == "${branch}"`;
  /** A job's machine: the environment's runner, or Docker in Docker on GitLab's. */
  const dockerMachine = selfHosted
    ? { tags: [tag] }
    : {
        image: IMAGES.dockerCli.ref,
        services: [IMAGES.dockerDind.ref],
        variables: { DOCKER_TLS_CERTDIR: "/certs" },
      };
  const sshMachine = selfHosted ? { tags: [tag] } : { image: IMAGES.alpine.ref };
  const registryLogin =
    'printf "%s\\n" "$CI_JOB_TOKEN" | docker login "$REGISTRY_HOST" -u "$CI_REGISTRY_USER" --password-stdin';
  const commitTag = `\${APP_IMAGE_BASE}:${environmentTag("$CI_COMMIT_SHA", environmentName(plan))}`;

  const buildJob: Record<string, unknown> = {
    stage: "build",
    ...dockerMachine,
    rules: deployRules,
    script: [
      "set -eu",
      ...registrySetup(plan),
      registryLogin,
      ...dockerBuildLines(plan, commitTag),
      `docker push "${commitTag}"`,
      `DIGEST="$(docker inspect --format='{{index .RepoDigests 0}}' "${commitTag}")"`,
      'echo "APP_IMAGE=$DIGEST" > build.env',
    ],
    artifacts: {
      reports: { dotenv: "build.env" },
    },
  };

  const deployJob: Record<string, unknown> = {
    stage: "deploy",
    ...sshMachine,
    needs: [{ job: jobId("build"), artifacts: true }],
    resource_group: `opscrew-${app}`,
    environment: {
      name: envName,
      ...(plan.dns.domain ? { url: `https://${plan.dns.domain}` } : {}),
    },
    rules: deployRules,
    ...(selfHosted ? {} : { before_script: ["apk add --no-cache openssh-client"] }),
    script: server.toServer({
      guards,
      checks: server.deployChecks("deploy.env"),
      pulled: [],
      args: '"$APP_IMAGE"',
      report: "deploy.env",
    }),
    artifacts: { reports: { dotenv: "deploy.env" } },
  };

  const verifyJob: Record<string, unknown> = {
    stage: "verify",
    image: IMAGES.curl.ref,
    needs: [jobId("deploy")],
    rules: deployRules,
    script: [
      webProcessOf(plan) === undefined
        ? 'echo "The app has no web process: the start step checked it on the server."'
        : plan.dns.domain
          ? `curl -fsS --retry 5 --retry-delay 3 "https://${plan.dns.domain}${healthPath(plan)}" > /dev/null`
          : 'echo "No public domain configured; health check verified by kamal-proxy on the server."',
    ],
  };

  const rollbackJob: Record<string, unknown> = {
    stage: "deploy",
    ...sshMachine,
    resource_group: `opscrew-${app}`,
    environment: {
      name: envName,
      ...(plan.dns.domain ? { url: `https://${plan.dns.domain}` } : {}),
    },
    rules: [CLOUD_JOB_SKIP, { if: rollbackIf }],
    ...(selfHosted ? {} : { before_script: ["apk add --no-cache openssh-client"] }),
    script: server.toServer({
      guards,
      checks: server.rollbackChecks("input"),
      pulled: server.rollbackPulled("rollback.env"),
      args: '"$TARGET_IMAGE" rollback',
      report: "rollback.env",
    }),
    artifacts: { reports: { dotenv: "rollback.env" } },
  };

  const labels = labelLines(label);
  const labelJob: Record<string, unknown> = {
    stage: "verify",
    ...dockerMachine,
    needs: ["build", "deploy", "rollback"].map((id) => ({
      job: jobId(id),
      artifacts: true,
      optional: true,
    })),
    rules: [CLOUD_JOB_SKIP, { if: rollbackIf }, ...deployRules.slice(1)],
    script: [
      "set -eu",
      labels.switched,
      ...registrySetup(plan),
      labels.image,
      registryLogin,
      ...labels.tags,
    ],
  };

  const pipeline: Record<string, unknown> = {
    ...(root
      ? {
          include: [DEPLOY_FILES, CLOUD_FILE].map((local) => ({
            local,
            rules: [{ exists: [local] }],
          })),
          variables: Object.fromEntries(
            // expand: false, so a `$NAME` in an input never pulls another CI/CD variable in.
            Object.entries(PIPELINE_INPUTS).map(([id, input]) => [
              input.variable,
              { value: `$[[ inputs.${id} ]]`, expand: false },
            ]),
          ),
          workflow: {
            rules: [
              { if: "$CI_COMMIT_BRANCH" },
              {
                if: "$CI_MERGE_REQUEST_IID && $CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID",
              },
            ],
          },
          stages: ["build", "deploy", "verify", "cleanup"],
        }
      : {}),
    ...(linuxGsmOf(plan) !== undefined
      ? {
          [jobId("deploy")]: {
            stage: "deploy",
            ...sshMachine,
            resource_group: deployJob.resource_group,
            environment: deployJob.environment,
            rules: deployRules,
            ...(selfHosted ? {} : { before_script: ["apk add --no-cache openssh-client"] }),
            script: server.checkLinuxGsm(),
          },
        }
      : {
          [jobId("build")]: buildJob,
          [jobId("deploy")]: deployJob,
          [jobId("verify")]: verifyJob,
          [jobId("rollback")]: rollbackJob,
          [jobId("label")]: labelJob,
        }),
  };

  if (previews) {
    const mrGuard =
      "$CI_MERGE_REQUEST_IID && $CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID";
    const previewSsh = sshPreamble(plan, sshPort);
    const reviewEnvironment = ["review", ...parts, "mr-$CI_MERGE_REQUEST_IID"].join("/");

    pipeline[jobId("preview_up")] = {
      stage: "deploy",
      image: IMAGES.dockerCli.ref,
      services: [IMAGES.dockerDind.ref],
      variables: { DOCKER_TLS_CERTDIR: "/certs" },
      rules: [CLOUD_JOB_SKIP, { if: mrGuard }],
      environment: {
        name: reviewEnvironment,
        on_stop: jobId("preview_down"),
        auto_stop_in: `${previews.lifetimeDays} days`,
      },
      before_script: ["apk add --no-cache openssh-client"],
      script: [
        ...previewSsh,
        ...registrySetup(plan),
        ...guardLines(plan, true),
        'safe_word CI_MERGE_REQUEST_IID "$CI_MERGE_REQUEST_IID"',
        'safe_word CI_COMMIT_SHA "$CI_COMMIT_SHA"',
        registryLogin,
        ...dockerBuildLines(plan, "${APP_IMAGE_BASE}:mr-$CI_MERGE_REQUEST_IID"),
        'docker push "${APP_IMAGE_BASE}:mr-$CI_MERGE_REQUEST_IID"',
        'PREVIEW_IMAGE="$(docker inspect --format=\'{{index .RepoDigests 0}}\' "${APP_IMAGE_BASE}:mr-$CI_MERGE_REQUEST_IID")"',
        'image_digest PREVIEW_IMAGE "$PREVIEW_IMAGE" "$APP_IMAGE_BASE"',
        [
          "code=0",
          'OUT="$(printf \'%s\\n\' "$CI_JOB_TOKEN" | ssh $SSH_OPTS "deploy@$DEPLOY_HOST" "up $CI_MERGE_REQUEST_IID $PREVIEW_IMAGE $CI_COMMIT_SHA")" || code=$?',
          "printf '%s\\n' \"$OUT\"",
          'LAST="$(printf \'%s\\n\' "$OUT" | tail -n 1)"',
          "PREVIEW_STATE=\"$(printf '%s\\n' \"$LAST\" | sed -n 's/^opscrew-preview: \\(running\\|seed-failed\\) .*$/\\1/p')\"",
          "PREVIEW_HOST=\"$(printf '%s\\n' \"$LAST\" | sed -n 's/^opscrew-preview: \\(running\\|seed-failed\\) \\([^[:space:]]*\\)$/\\2/p')\"",
          `PREVIEW_HOST_RE="^pr-$CI_MERGE_REQUEST_IID-[a-z0-9]{10}\\.${previews.domain.replace(/\./g, "\\\\.")}$"`,
          'if [ -z "$PREVIEW_STATE" ] || ! printf \'%s\\n\' "$PREVIEW_HOST" | grep -Eq "$PREVIEW_HOST_RE"; then echo "Preview did not start: $LAST" >&2; if [ "$code" -ne 0 ]; then exit "$code"; else exit 1; fi; fi',
          'PREVIEW_URL="https://$PREVIEW_HOST"',
          'printf \'PREVIEW_URL=%s\\nPREVIEW_STATE=%s\\n\' "$PREVIEW_URL" "$PREVIEW_STATE" > preview.env',
          `printf '{"url":"%s","state":"%s","mr":%s,"commit":"%s","app":"%s"}\\n' "$PREVIEW_URL" "$PREVIEW_STATE" "$CI_MERGE_REQUEST_IID" "$CI_COMMIT_SHA" "${app}" > opscrew-preview.json`,
        ].join("\n"),
      ],
      artifacts: {
        reports: { dotenv: "preview.env" },
        paths: ["opscrew-preview.json"],
        expire_in: `${previews.lifetimeDays} days`,
      },
    };

    pipeline[jobId("preview_down")] = {
      stage: "cleanup",
      image: IMAGES.alpine.ref,
      variables: { GIT_STRATEGY: "none" },
      rules: [CLOUD_JOB_SKIP, { if: mrGuard, when: "manual" }],
      environment: {
        name: reviewEnvironment,
        action: "stop",
      },
      before_script: ["apk add --no-cache openssh-client"],
      script: [
        ...previewSsh,
        GUARD_FUNCTIONS,
        `safe_word ${deploySecretName(plan, DEPLOY_SECRETS.host)} "$DEPLOY_HOST"`,
        'safe_word CI_MERGE_REQUEST_IID "$CI_MERGE_REQUEST_IID"',
        'ssh $SSH_OPTS "deploy@$DEPLOY_HOST" "down $CI_MERGE_REQUEST_IID"',
      ],
    };
  }

  const header = root
    ? `${stringify(
        {
          spec: {
            inputs: Object.fromEntries(
              Object.entries(PIPELINE_INPUTS).map(([id, input]) => [id, input.spec]),
            ),
          },
        },
        { lineWidth: 0 },
      )}---\n`
    : "";
  return {
    path: plan.cicd.workflowPath,
    kind: "workflow",
    template: templateOf("gitlab-deploy"),
    content: `# Generated by OpsCrew — do not put secrets in this file.\n${header}${stringify(pipeline, { lineWidth: 0, aliasDuplicateObjects: false })}`,
  };
}
