// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash and GitLab CI syntax, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  githubEnvironmentFor,
  isCloudTarget,
  linuxGsmOf,
  targetArch,
  webProcessOf,
  workflowPathFor,
} from "@opscrew/plan-schema";
import { stringify } from "yaml";
import { IMAGES } from "../pins";
import type { RuntimeContext } from "../runtime";
import { shellQuote } from "../runtime/services";
import type { RenderedFile } from "../types";
import { accessCheckLines, outsideAccessCheck } from "./access-check";
import { encryptedEnvReads } from "./encrypted-env";
import { imageScanLines, SCAN_FROM_DOCKER } from "./image-scan";
import { deployJobMinutes, gitlabJobTimeouts } from "./job-limit";
import { renderKubernetesGitLabPipeline } from "./kubernetes";
import {
  dockerBuildLines,
  GUARD_FUNCTIONS,
  labelLines,
  ROLLBACK_TARGET_FILE,
  readVar,
  serverSteps,
  sshPreamble,
  unlessClosedPage,
} from "./pipeline-shell";
import {
  cpuCheck,
  DEPLOY_SECRETS,
  deploySecretName,
  environmentName,
  environmentTag,
  healthPath,
  homeDnsOnly,
  imageSubpath,
  onRunnerMachine,
  runnerLabel,
} from "./shared";
import { templateOf } from "./template";

/**
 * The GitLab environment an app's environment deploys and rolls back in, and the scope of its
 * CI/CD variables (provision), but for a preview environment's ({@link gitlabSecretsScope}):
 * `production` for the first app's prod, `<env>` for its other environments, `<key>-production` and
 * `<key>-<env>` for a further app ({@link githubEnvironmentFor}), wherever its secrets live, so no two
 * environments or apps share GitLab's deploy history or protection rules. A rollback pipeline names it in its `target` input.
 */
export function gitlabEnvironmentName(plan: DeployPlan): string {
  return githubEnvironmentFor(plan.app.key, plan.environment?.name);
}

/** The GitLab environment of a merge request's preview in `plan`'s preview environment. */
const gitlabPreviewName = (plan: DeployPlan, mergeRequest: string): string =>
  ["review", ...nameParts(plan), `mr-${mergeRequest}`].join("/");

/**
 * The environment scope of `plan`'s CI/CD variables: its environment, and for a preview environment
 * every merge request's, as the preview jobs name theirs. GitLab gives a job only the variables whose
 * scope matches its environment's name, with `*` as the wildcard
 * (https://docs.gitlab.com/ci/environments/#limit-the-environment-scope-of-a-cicd-variable). That page
 * doesn't say whether `*` also matches a `/`, so here it only ever stands for the number.
 */
export function gitlabSecretsScope(plan: DeployPlan): string {
  return plan.environment?.previews === undefined
    ? gitlabEnvironmentName(plan)
    : gitlabPreviewName(plan, "*");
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

/** The job `id` of `plan`'s environment: `id` in `.gitlab-ci.yml`, `id-<key>-<env>` else. */
export const gitlabJobId = (plan: DeployPlan, id: string): string =>
  [id, ...nameParts(plan)].join("-");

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
  cloud_runner: {
    variable: "OPSCREW_CLOUD_RUNNER",
    spec: {
      description:
        "Set by OpsCrew's dashboard beside cloud_job: the tag of your own runner for that job.",
      default: "",
      regex: "^([A-Za-z0-9._-]{1,64})?$",
    },
  },
} as const;

/** The files `.gitlab-ci.yml` includes: the other apps' and environments' pipelines. */
const DEPLOY_FILES = ".gitlab/opscrew-deploy-*.yml";
/** The dashboard's jobs, which `.gitlab-ci.yml` includes when the repository has them. */
const CLOUD_FILE = ".gitlab/opscrew-cloud.yml";

/** First in every job's rules: none of OpsCrew's jobs runs in a dashboard pipeline. */
const CLOUD_JOB_SKIP = { if: "$OPSCREW_CLOUD_JOB", when: "never" };

/** The header of `.gitlab-ci.yml`, a YAML document of its own: the pipeline's inputs. */
const ROOT_HEADER = `${stringify(
  {
    spec: {
      inputs: Object.fromEntries(
        Object.entries(PIPELINE_INPUTS).map(([id, input]) => [id, input.spec]),
      ),
    },
  },
  { lineWidth: 0 },
)}---\n`;

/** What `.gitlab-ci.yml` has for every pipeline of the repository, before the first app's prod jobs. */
const ROOT_PART = {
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
};

/**
 * `.gitlab-ci.yml` without a deploy of its own, where the user releases the first app's prod from
 * their own computer (`environment.runner: none`, feature 123): GitLab runs no other file, so it stays
 * for the other apps' and environments' files, which it includes, and for those added later. GitLab
 * refuses a configuration without a visible job, so it has one that never runs.
 */
export function renderGitLabRoot(): RenderedFile {
  const pipeline = {
    ...ROOT_PART,
    "opscrew-no-deploy": {
      stage: "build",
      rules: [{ when: "never" }],
      script: ["echo 'The first app is released with opscrew release.'"],
    },
  };
  return {
    path: workflowPathFor(undefined, undefined, "gitlab-ci"),
    kind: "workflow",
    template: templateOf("gitlab-root"),
    content: `# Generated by OpsCrew — do not put secrets in this file.\n${ROOT_HEADER}${stringify(pipeline, { lineWidth: 0, aliasDuplicateObjects: false })}`,
  };
}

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
 * (`plan.cicd.provider === "gitlab-ci"`). With `runner: server` only the jobs that act on the server
 * run on its runner; a runner machine runs them all but the previews. GitLab runs one pipeline file per project, so the first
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
  if (plan.target.provider === "kubernetes") {
    return renderKubernetesGitLabPipeline(plan, ctx);
  }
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
  const jobId = (id: string) => gitlabJobId(plan, id);
  const label = `opscrew-${environmentName(plan)}`;
  const sshPort = ctx.sshPort ?? 22;
  const selfHosted = plan.environment?.runner === "server" || plan.environment?.runner === "host";
  const onServer = plan.environment?.runner === "server";
  const tag = runnerLabel(plan);
  const previews = plan.environment?.previews;
  const { runnerHost } = plan.environment ?? {};
  if (
    linuxGsmOf(plan) === undefined &&
    runnerHost !== undefined &&
    runnerHost.arch !== targetArch(plan.target)
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The runner machine ${runnerHost.name} is ${runnerHost.arch} and the server is ${targetArch(plan.target)}, and on GitLab the runner machine builds the app's image, so the image would not run on the server.`,
      {
        hint: `Use a runner machine that is ${targetArch(plan.target)}, or set environment.runner to github (GitLab's own runners).`,
      },
    );
  }
  // Only a runner machine builds: with `runner: server` the jobs that need not act on the server run
  // on GitLab's own runners, so the app's build steps never run where the app is served from.
  const onMachine = onRunnerMachine(plan);
  // A runner machine keeps its files between jobs and runs other environments' jobs as the same
  // user, so the deploy key is in a folder of the job's own, removed when the job ends.
  const sshDirLines = onMachine
    ? [
        'OPSCREW_SSH_DIR="$(mktemp -d)"',
        'remove_ssh_dir() { rm -rf "$OPSCREW_SSH_DIR"; }',
        "trap remove_ssh_dir EXIT",
      ]
    : [];
  const server = serverSteps(plan, ctx, {
    onServer,
    registryUser: "CI_REGISTRY_USER",
    registryToken: "CI_JOB_TOKEN",
    // GitLab's File variables: a value names the file that holds it.
    files: true,
    ...(onMachine ? { sshDir: "$OPSCREW_SSH_DIR", onExit: "remove_ssh_dir" } : {}),
  });
  const guards = [...registrySetup(plan), ...guardLines(plan, !onServer)];
  const rollbackGuards = [
    ...registrySetup(plan),
    GUARD_FUNCTIONS,
    [
      'safe_word CI_REGISTRY_IMAGE "$APP_IMAGE_BASE"',
      ...(onServer
        ? []
        : [`safe_word ${deploySecretName(plan, DEPLOY_SECRETS.host)} "$DEPLOY_HOST"`]),
    ].join("\n"),
  ];
  const rollbackAfterScript = server.rollback({
    before: sshDirLines,
    guards: rollbackGuards,
    when: [
      `if [ "\${CI_JOB_STATUS:-}" = success ]; then rm -f ${ROLLBACK_TARGET_FILE}; exit 0; fi`,
    ],
    installSsh: selfHosted
      ? []
      : [
          "if ! command -v ssh > /dev/null 2>&1; then apk add --no-cache openssh-client || true; fi",
        ],
  });

  /** A push, or a pipeline started by hand or by the API, on the branch, for this environment. */
  const deployRules = [
    CLOUD_JOB_SKIP,
    { if: '$OPSCREW_MODE == "rollback"', when: "never" },
    { if: `$OPSCREW_TARGET && $OPSCREW_TARGET != "${envName}"`, when: "never" },
    { if: `$CI_COMMIT_BRANCH == "${branch}"` },
  ];
  const rollbackIf = `$OPSCREW_MODE == "rollback" && $OPSCREW_TARGET == "${envName}" && $CI_COMMIT_BRANCH == "${branch}"`;
  /** The machine of a job that builds or tags: the runner machine, or Docker in Docker on GitLab's. */
  const dockerMachine = onMachine
    ? { tags: [tag] }
    : {
        image: IMAGES.dockerCli.ref,
        services: [IMAGES.dockerDind.ref],
        variables: { DOCKER_TLS_CERTDIR: "/certs" },
      };
  /** The machine of a job that acts on the server: the environment's runner, or GitLab's over SSH. */
  const sshMachine = selfHosted ? { tags: [tag] } : { image: IMAGES.alpine.ref };
  const registryLogin =
    'printf "%s\\n" "$CI_JOB_TOKEN" | docker login "$REGISTRY_HOST" -u "$CI_REGISTRY_USER" --password-stdin';
  // With the image scan, a job that builds logs in to a folder of its own and logs out before the
  // scan: on a runner machine, other jobs' logins stay as they are.
  const scans = plan.security.imageScan;
  const buildLogin = scans
    ? [
        'DOCKER_CONFIG="$(mktemp -d)"',
        "export DOCKER_CONFIG",
        'agent_logout() { docker logout "$REGISTRY_HOST" > /dev/null 2>&1 || true; rm -rf "$DOCKER_CONFIG"; }',
        "trap agent_logout EXIT",
        registryLogin,
      ]
    : [registryLogin];
  const buildExit = scans ? "agent_logout" : undefined;
  const scan = (image: string) =>
    scans ? ["agent_logout", ...imageScanLines(image, SCAN_FROM_DOCKER)] : [];
  // On a runner of the user's own the job's `image` and `services` do nothing: its tools are the
  // machine's. GitLab picks any other runner, so the build checks its CPU first.
  const checkCpu = cpuCheck(
    plan,
    (cpu) =>
      `Give this project an ${cpu} runner${previews ? "" : `, or deploy from an ${cpu} runner machine (environment.runner host), which also builds the image`}. Then retry the job.`,
  );
  const builderCheck = onMachine
    ? [
        `docker buildx version > /dev/null 2>&1 || { echo ${shellQuote("Docker on this runner's machine has no Buildx, which builds the image. Install the docker-buildx-plugin package there, then retry the job.")} >&2; exit 1; }`,
      ]
    : [checkCpu];
  const commitTag = `\${APP_IMAGE_BASE}:${environmentTag("$CI_COMMIT_SHA", environmentName(plan))}`;

  const buildJob: Record<string, unknown> = {
    stage: "build",
    ...dockerMachine,
    rules: deployRules,
    script: [
      "set -eu",
      ...builderCheck,
      ...registrySetup(plan),
      ...buildLogin,
      ...dockerBuildLines(plan, commitTag, true, buildExit, "$CI_COMMIT_SHA"),
      `docker push "${commitTag}"`,
      `DIGEST="$(docker inspect --format='{{index .RepoDigests 0}}' "${commitTag}")"`,
      'echo "APP_IMAGE=$DIGEST" > build.env',
      ...scan('"$DIGEST"'),
    ],
    artifacts: {
      reports: { dotenv: "build.env" },
    },
  };

  // A project's own limit is an hour by default, as the release command's; LinuxGSM's install may take
  // longer. Set RUNNER_SCRIPT_TIMEOUT and RUNNER_AFTER_SCRIPT_TIMEOUT so both fit in the job limit
  // and `after_script` still runs after a script timeout.
  const jobMinutes = deployJobMinutes(plan);
  const releaseTimeout = jobMinutes === undefined ? {} : { timeout: `${jobMinutes / 60} hours` };
  const deployTimeouts = gitlabJobTimeouts(plan, jobMinutes, true);
  const rollbackTimeouts = gitlabJobTimeouts(plan, undefined, false);
  const deployJob: Record<string, unknown> = {
    stage: "deploy",
    ...sshMachine,
    needs: [{ job: jobId("build"), artifacts: true }],
    ...releaseTimeout,
    variables: deployTimeouts,
    resource_group: `opscrew-${app}`,
    environment: {
      name: envName,
      ...(plan.dns.domain ? { url: `https://${plan.dns.domain}` } : {}),
    },
    rules: deployRules,
    ...(selfHosted ? {} : { before_script: ["apk add --no-cache openssh-client"] }),
    script: server
      .toServer({
        before: sshDirLines,
        guards,
        checks: server.deployChecks("deploy.env"),
        pulled: [],
        args: '"$APP_IMAGE"',
        report: "deploy.env",
      })
      .concat(server.deployed('"$APP_IMAGE"')),
    after_script: rollbackAfterScript,
    artifacts: { reports: { dotenv: "deploy.env" } },
  };

  // A DNS-only app on a server at home is checked on the server itself (or at its address on the
  // home's network), since many routers do not lead a request from inside back in.
  const verifyOnRunner = onMachine || (onServer && homeDnsOnly(plan));
  const homeCheck =
    !selfHosted || !homeDnsOnly(plan)
      ? { before: "", resolve: "" }
      : onServer
        ? { before: "", resolve: ` --resolve ${plan.dns.domain}:443:127.0.0.1` }
        : {
            before: `EDGE="$(${readVar(deploySecretName(plan, DEPLOY_SECRETS.host), true)} | tr -d '\\r\\n')"; case "$EDGE" in *:*) EDGE="[$EDGE]" ;; esac; `,
            resolve: ` --connect-to "${plan.dns.domain}:443:$EDGE:443"`,
          };
  const verifyJob: Record<string, unknown> = {
    stage: "verify",
    ...(verifyOnRunner ? { tags: [tag] } : { image: IMAGES.curl.ref }),
    needs: [jobId("deploy")],
    rules: deployRules,
    script: [
      webProcessOf(plan) === undefined
        ? 'echo "The app has no web process: the start step checked it on the server."'
        : plan.dns.domain
          ? accessCheckLines(plan, outsideAccessCheck(plan, plan.dns.domain), [
              `${homeCheck.before}${unlessClosedPage(
                plan,
                `https://${plan.dns.domain}${healthPath(plan)}`,
                `curl -fsS${homeCheck.resolve} --retry 5 --retry-delay 3 "https://${plan.dns.domain}${healthPath(plan)}" > /dev/null`,
                homeCheck.resolve,
              )}`,
            ]).join("\n")
          : 'echo "No public domain configured; health check verified by kamal-proxy on the server."',
    ],
  };

  const rollbackJob: Record<string, unknown> = {
    stage: "deploy",
    ...sshMachine,
    variables:
      encryptedEnvReads(plan).length === 0
        ? rollbackTimeouts
        : { ...rollbackTimeouts, GIT_DEPTH: "0" },
    resource_group: `opscrew-${app}`,
    environment: {
      name: envName,
      ...(plan.dns.domain ? { url: `https://${plan.dns.domain}` } : {}),
    },
    rules: [CLOUD_JOB_SKIP, { if: rollbackIf }],
    ...(selfHosted ? {} : { before_script: ["apk add --no-cache openssh-client"] }),
    script: server
      .toServer({
        before: sshDirLines,
        guards,
        checks: server.rollbackChecks("input"),
        pulled: server.rollbackPulled("rollback.env"),
        args: '"$TARGET_IMAGE" rollback',
        report: "rollback.env",
      })
      .concat(server.deployed('"$TARGET_IMAGE"')),
    after_script: rollbackAfterScript,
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
    ...(root ? ROOT_PART : {}),
    ...(linuxGsmOf(plan) !== undefined
      ? {
          [jobId("deploy")]: {
            stage: "deploy",
            ...sshMachine,
            resource_group: deployJob.resource_group,
            environment: deployJob.environment,
            rules: deployRules,
            ...(selfHosted ? {} : { before_script: ["apk add --no-cache openssh-client"] }),
            script: server.checkLinuxGsm(sshDirLines),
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
    const previewSsh = sshPreamble(plan, sshPort, { files: true });
    const reviewEnvironment = gitlabPreviewName(plan, "$CI_MERGE_REQUEST_IID");

    pipeline[jobId("preview_up")] = {
      stage: "deploy",
      image: IMAGES.dockerCli.ref,
      services: [IMAGES.dockerDind.ref],
      ...releaseTimeout,
      variables: { DOCKER_TLS_CERTDIR: "/certs" },
      rules: [CLOUD_JOB_SKIP, { if: mrGuard }],
      environment: {
        name: reviewEnvironment,
        on_stop: jobId("preview_down"),
        auto_stop_in: `${previews.lifetimeDays} days`,
      },
      before_script: ["apk add --no-cache openssh-client"],
      script: [
        checkCpu,
        ...previewSsh,
        ...registrySetup(plan),
        ...guardLines(plan, true),
        'safe_word CI_MERGE_REQUEST_IID "$CI_MERGE_REQUEST_IID"',
        'safe_word CI_COMMIT_SHA "$CI_COMMIT_SHA"',
        ...buildLogin,
        ...dockerBuildLines(plan, "${APP_IMAGE_BASE}:mr-$CI_MERGE_REQUEST_IID", true, buildExit),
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
        ...scan('"$PREVIEW_IMAGE"'),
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

  const header = root ? ROOT_HEADER : "";
  return {
    path: plan.cicd.workflowPath,
    kind: "workflow",
    template: templateOf("gitlab-deploy"),
    content: `# Generated by OpsCrew — do not put secrets in this file.\n${header}${stringify(pipeline, { lineWidth: 0, aliasDuplicateObjects: false })}`,
  };
}
