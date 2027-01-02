// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell and Bitbucket Pipelines syntax, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, isCloudTarget, linuxGsmOf, webProcessOf } from "@opscrew/plan-schema";
import { Scalar, stringify } from "yaml";
import { DASHBOARD_ENVIRONMENT } from "../markers/dashboard-block";
import { IMAGES } from "../pins";
import type { RuntimeContext } from "../runtime";
import { shellQuote } from "../runtime/services";
import type { RenderedFile } from "../types";
import { accessCheckLines, outsideAccessCheck, wgetAnswer } from "./access-check";
import { REGISTRY_USER_SECRET } from "./azure-pipelines";
import { gitlabEnvironmentName } from "./gitlab";
import { imageScanLines, scanFromArchive } from "./image-scan";
import { DEPLOY_JOB_MINUTES, deployJobMinutes } from "./job-limit";
import {
  dockerBuildLines,
  GUARD_FUNCTIONS,
  labelLines,
  ROLLBACK_TARGET_FILE,
  reachCheck,
  serverSteps,
  sshPreamble,
} from "./pipeline-shell";
import {
  buildArch,
  cpuCheck,
  deploySecretName,
  environmentName,
  environmentTag,
  FORGE_REGISTRY_TOKEN_SECRET,
  healthPath,
  homeDnsOnly,
} from "./shared";
import { templateOf } from "./template";

/** Bitbucket Packages native container registry hostname (Standard/Premium monthly plans). */
const BITBUCKET_PACKAGES_HOST = "crg.apkg.io";

/**
 * The most memory the image scan takes. Bitbucket's Docker service has 1024 MB for its daemon and
 * every container together, and a step whose service goes over it fails. It mounts nothing outside
 * the build's folder either, Docker's socket included, so the scan reads a saved image.
 */
const SCAN_MEMORY_MB = 768;

/**
 * Stops a step on the user's own runner once the repository isn't private: anyone could then
 * propose a change whose steps run there.
 */
const PRIVATE_ONLY = `case "\${BITBUCKET_REPO_IS_PRIVATE:-}" in [Tt]rue | TRUE | 1) ;; *) echo ${shellQuote("This repository is not private, and OpsCrew runs a pipeline on your own runner only for a private one, so nothing changed. Make it private in Repository settings, or remove cicd.runnerLabels from opscrew/plan.yaml and run `opscrew provision`.")} >&2; exit 1 ;; esac`;

/**
 * The settings of the tools a run may not bring: every name starting with one of these prefixes and
 * `_`, and these names. A Bitbucket step clears them ({@link TOOL_SETTINGS}), and a job of the
 * dashboard's refuses a run that has one.
 */
export const BITBUCKET_CLEARED_PREFIXES = [
  "DOCKER",
  "BUILDX",
  "BUILDKIT",
  "EXPERIMENTAL_BUILDKIT",
  "OTEL",
  "LD",
  "GIT",
] as const;
export const BITBUCKET_CLEARED_NAMES = [
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GODEBUG",
  "TMPDIR",
  "BASH_ENV",
  "XDG_CONFIG_HOME",
] as const;

/**
 * Before anything else in a step: whoever starts a run can give it variables, which win over the
 * stored ones, so the settings that could lead a tool elsewhere are cleared, whatever their source,
 * and the step names them. `GIT_*` too: `docker build` runs git in the clone, and Bitbucket sets no
 * such name (https://support.atlassian.com/bitbucket-cloud/docs/variables-and-secrets/). And
 * `GODEBUG`: Docker's tools are Go programs, and with `http2debug` Go prints each request's headers,
 * the registry's login among them. Not cleared:
 * - the proxy's (`HTTPS_PROXY` and its like). A runner doesn't pass its own on to a step, so an owner
 *   behind one stores them as variables
 *   (https://support.atlassian.com/bitbucket-cloud/docs/configure-a-runner-to-use-a-proxy/), and
 *   nothing tells those from a run's. The registry's login goes through one only inside TLS, checked
 *   against the image's own certificates: `SSL_CERT_FILE` and `SSL_CERT_DIR` are cleared.
 * - what the Docker image itself sets, and `DOCKER_BUILDKIT`, which the build sets again.
 * A stopped step ends through its exit trap too, which removes its logins and keys. The stored
 * values are read as plain text (`readVar` without `files`), so none can name a runner's file.
 *
 * The hosted dashboard's jobs refuse such settings instead (`TOOL_SETTINGS` in
 * `packages/agents/src/provision/bitbucket-run.ts`), built from the same two lists.
 */
const TOOL_SETTINGS = [
  "trap 'exit 143' HUP INT TERM",
  // Those of the step's own image, whose user is root: no program or settings file of the clone's.
  "export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root",
  "unset IFS",
  "_dropped=",
  `for _name in $(env | sed -nE 's/^((${BITBUCKET_CLEARED_PREFIXES.join("|")})_[A-Za-z0-9_]*|${BITBUCKET_CLEARED_NAMES.join("|")})=.*/\\1/p'); do`,
  '  case "$_name" in DOCKER_HOST | DOCKER_VERSION | DOCKER_BUILDX_VERSION | DOCKER_COMPOSE_VERSION | DOCKER_TLS_CERTDIR | DOCKER_BUILDKIT) continue ;; esac',
  // A line of a stored value can look like a setting.
  '  eval "_set=\\${$_name+set}"',
  '  if [ "$_set" = set ]; then unset "$_name"; _dropped="$_dropped $_name"; fi',
  "done",
  `if [ -n "$_dropped" ]; then echo "OpsCrew doesn't use these settings of this pipeline, because whoever starts a run can change them:$_dropped. The step goes on with the defaults. Behind a company proxy, see OpsCrew's Bitbucket guide." >&2; fi`,
].join("\n");

/**
 * Stops a step whose `DOCKER_HOST` isn't its own Docker service: Docker gets the registry's login and
 * the build's secrets. Bitbucket sets the variable itself, so it can't just be cleared.
 */
const OWN_DOCKER = [
  `other_docker() { echo ${shellQuote("DOCKER_HOST points this step at a Docker that isn't its own, so nothing changed. Start the pipeline without DOCKER_HOST, and remove it from the repository's, the workspace's and the deployment environment's variables.")} >&2; exit 1; }`,
  '_docker="${DOCKER_HOST:-}"',
  'case "$_docker" in',
  '  "" | unix:///var/run/docker.sock | unix:///run/docker.sock) ;;',
  '  tcp://localhost:*) _docker="${_docker#tcp://localhost:}" ;;',
  '  tcp://127.0.0.1:*) _docker="${_docker#tcp://127.0.0.1:}" ;;',
  "  *) other_docker ;;",
  "esac",
  // What is left of an address on this machine is its port.
  'case "${DOCKER_HOST:-}" in tcp:*) case "$_docker" in "" | *[!0123456789]*) other_docker ;; esac ;; esac',
].join("\n");

/**
 * OpsCrew-owned Bitbucket Cloud deployment environment name: `opscrew-<env>` (e.g.
 * `opscrew-production`), so OpsCrew never adopts or modifies a user-created environment. The
 * hosted dashboard's jobs have one of their own ({@link DASHBOARD_ENVIRONMENT}), which no app's
 * environment may share: its deploys could then read the jobs' secrets.
 */
export function bitbucketEnvironmentName(plan: DeployPlan): string {
  const name = `opscrew-${gitlabEnvironmentName(plan)}`;
  if (name !== DASHBOARD_ENVIRONMENT) return name;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `The environment ${environmentName(plan)} would be ${name} on Bitbucket, which the OpsCrew dashboard uses for its own jobs.`,
    { hint: "Give the environment another name." },
  );
}

/** The name of the step that deploys `plan`'s app (a game's: that checks it). */
export function bitbucketDeployStep(plan: DeployPlan): string {
  return linuxGsmOf(plan) === undefined
    ? `Deploy (${bitbucketEnvironmentName(plan)})`
    : "Check LinuxGSM";
}

/**
 * Every label a runner of the user's needs to get `plan`'s steps: Bitbucket's own for a Linux Docker
 * runner of the server's CPU type, then the user's (`cicd.runnerLabels`). Without `linux`
 * Bitbucket could pick a runner of another system.
 */
export function runnerLabelsOf(plan: DeployPlan, labels: readonly string[]): string[] {
  return ["self.hosted", buildArch(plan) === "arm64" ? "linux.arm64" : "linux", ...labels];
}

/**
 * Computes the lower-case container image name for Bitbucket Pipelines (same rule as
 * `bitbucketContainerImage` in `@opscrew/git-bitbucket`; both tests pin the same examples):
 * - Bitbucket Packages (`crg.apkg.io`): `crg.apkg.io/<workspace>/<repo>`
 * - External registries (`ghcr.io/<owner>`, `docker.io/<user>`, `<name>.azurecr.io`):
 *   `<registryHost>/<repo>` (never duplicating `<workspace>`).
 */
export function bitbucketImageBase(
  plan: Pick<DeployPlan, "app" | "cicd">,
  ctx: Pick<RuntimeContext, "github">,
): string {
  const suffix = plan.app.key === undefined ? "" : `/${plan.app.key}`;
  if (plan.cicd.registry === "bitbucket-packages") {
    const host = (plan.cicd.registryHost?.trim() || BITBUCKET_PACKAGES_HOST)
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/, "");
    return `${host}/${ctx.github.owner}/${ctx.github.repo}${suffix}`.toLowerCase();
  }
  const host = (plan.cicd.registryHost as string).replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  return `${host}/${ctx.github.repo}${suffix}`.toLowerCase();
}

function bitbucketRegistryHost(plan: DeployPlan): string {
  if (plan.cicd.registry === "bitbucket-packages") {
    return (plan.cicd.registryHost?.trim() || BITBUCKET_PACKAGES_HOST)
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/, "")
      .split("/")[0] as string;
  }
  return (plan.cicd.registryHost as string)
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .split("/")[0] as string;
}

/**
 * Renders `plan.cicd.workflowPath` (`bitbucket-pipelines.yml`) for a Bitbucket Cloud Pipelines
 * deploy to a cloud server or the user's own server (Feature 062).
 *
 * Security protections (spec 062):
 * - Uses digest-pinned `IMAGES.dockerCli.ref` (never an unpinned tag) and `wget` (present in the
 *   Alpine Docker CLI image; `curl` is not installed there).
 * - Places both Build and Deploy inside one `stage:` with `deployment: opscrew-<env>` so the build
 *   step can read secured deployment variables (`OPSCREW_REGISTRY_USER`, `OPSCREW_REGISTRY_TOKEN`,
 *   `OPSCREW_BUILD_ENV`, `OPSCREW_BUILD_SECRETS`) and Bitbucket serializes concurrent deploys.
 * - Never enables `caches: [docker]` (Bitbucket's repository cache is shared across branches and
 *   could be poisoned from a feature branch).
 * - Pins the non-secret target `host` and `known_hosts` directly in the rendered file (never
 *   reading `$OPSCREW_HOST` or `$OPSCREW_KNOWN_HOSTS`) so a run-time pipeline variable can never
 *   redirect a deploy or exfiltrate `app.env` and registry credentials.
 * - Clears the tools' own settings first and stops on a `DOCKER_HOST` elsewhere
 *   ({@link TOOL_SETTINGS}, {@link OWN_DOCKER}), and keeps the registry's login outside the clone,
 *   which is the image's build context.
 * - With `cicd.runnerLabels`, every step names the user's own Linux Docker runner by literal labels
 *   (`runs-on`), stops unless the repository is private, and the build first checks that the runner
 *   reaches the server ({@link reachCheck}).
 * - Exposes `custom.rollback` accepting `OPSCREW_ROLLBACK_TO` validated through `image_digest`.
 */
export function renderBitbucketPipeline(plan: DeployPlan, ctx: RuntimeContext): RenderedFile {
  if (!isCloudTarget(plan.target) && plan.target.provider !== "own") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Bitbucket Pipelines currently support only cloud server and own-server targets (got "${plan.target.provider}").`,
    );
  }
  const image = bitbucketImageBase(plan, ctx);
  const registryHost = bitbucketRegistryHost(plan);
  const nativePackages = plan.cicd.registry === "bitbucket-packages";
  const secret = (name: string) => deploySecretName(plan, name);
  const registryUserVar = nativePackages
    ? "BITBUCKET_PACKAGES_USERNAME"
    : secret(REGISTRY_USER_SECRET);
  const registryTokenVar = nativePackages
    ? "BITBUCKET_PACKAGES_TOKEN"
    : secret(FORGE_REGISTRY_TOKEN_SECRET);

  const envName = bitbucketEnvironmentName(plan);
  const label = `opscrew-${environmentName(plan)}`;
  const branch = plan.cicd.branch;

  // The user's own runner. Literal labels: whoever starts a run can change a variable. A list per
  // step: YAML would share one. Quoted: some YAML readers take a label such as `on` for a boolean.
  const runnerLabels = plan.cicd.runnerLabels;
  const onOwnRunner = () =>
    runnerLabels === undefined
      ? {}
      : {
          "runs-on": runnerLabelsOf(plan, runnerLabels).map((each) => {
            const quoted = new Scalar(each);
            quoted.type = Scalar.QUOTE_DOUBLE;
            return quoted;
          }),
        };
  const privateOnly = runnerLabels === undefined ? [] : [PRIVATE_ONLY];
  const { pinnedTarget } = ctx;
  const reachesServer =
    runnerLabels === undefined
      ? []
      : pinnedTarget === undefined
        ? sshPreamble(plan, 22, { files: false, pinnedTarget: "unpinned" }).slice(1)
        : [
            `DEPLOY_HOST=${shellQuote(pinnedTarget.host.trim())}`,
            reachCheck(
              {
                known: `printf '%s\\n' ${shellQuote(pinnedTarget.knownHosts.trim())}`,
                dir: '"$(mktemp -d "${TMPDIR:-/tmp}/opscrew-reach.XXXXXX")"',
                whose: "runner",
              },
              ctx.sshPort ?? 22,
            ),
          ];

  // Never in the clone: it is the build's context, so `COPY . .` would take the login along.
  const dockerConfig =
    'OPSCREW_LOGIN_DIR="$(mktemp -d /tmp/opscrew-docker.XXXXXX)"\nexport DOCKER_CONFIG="$OPSCREW_LOGIN_DIR"';
  const start = [TOOL_SETTINGS, OWN_DOCKER];
  const registrySetup = [
    `REGISTRY_HOST=${shellQuote(registryHost)}`,
    `APP_IMAGE_BASE=${shellQuote(image)}`,
  ];
  const guards = (...more: string[]) => [
    GUARD_FUNCTIONS,
    'safe_word REGISTRY_HOST "$REGISTRY_HOST"',
    `safe_word ${registryUserVar} "$${registryUserVar}"`,
    'safe_word OPSCREW_IMAGE_BASE "$APP_IMAGE_BASE"',
    ...more,
  ];
  const agentLogin = (onExit = "") => [
    `agent_logout() { docker logout "$REGISTRY_HOST" > /dev/null 2>&1 || true; rm -rf "$DOCKER_CONFIG";${onExit} }`,
    "trap agent_logout EXIT",
    `printf '%s\\n' "$${registryTokenVar}" | docker login "$REGISTRY_HOST" -u "$${registryUserVar}" --password-stdin`,
  ];
  // The login's trap replaces the server's, so it also logs the server out and removes the SSH folder.
  const serverDone = " cleanup_logout;";
  const commitTag = `\${APP_IMAGE_BASE}:${environmentTag("$BITBUCKET_COMMIT", environmentName(plan))}`;

  const sshDirLines = [
    'OPSCREW_SSH_DIR="$(mktemp -d "${TMPDIR:-/tmp}/opscrew-ssh.XXXXXX")"',
    'remove_ssh_dir() { rm -rf "$OPSCREW_SSH_DIR"; }',
    "trap remove_ssh_dir EXIT",
  ];
  const server = serverSteps(plan, ctx, {
    onServer: false,
    registryUser: registryUserVar,
    registryToken: registryTokenVar,
    // No File variables on Bitbucket: a value is the text itself.
    files: false,
    sshDir: "$OPSCREW_SSH_DIR",
    onExit: "remove_ssh_dir",
    pinnedTarget: ctx.pinnedTarget ?? "unpinned",
  });
  const labels = labelLines(label);
  // A DNS-only app at home, checked from inside: many routers don't lead a request for the home's
  // own public address back in, so the step's container finds the domain at the server's address.
  const homeCheck = homeDnsOnly(plan)
    ? [
        [
          'case "$DEPLOY_HOST" in',
          '  *:*) EDGE="$DEPLOY_HOST" ;;',
          `  *[!0-9.]*) EDGE="$(getent hosts "$DEPLOY_HOST" | awk '{ print $1; exit }')" ;;`,
          '  *) EDGE="$DEPLOY_HOST" ;;',
          "esac",
          `if [ -n "$EDGE" ]; then echo "$EDGE ${plan.dns.domain}" >> /etc/hosts; fi`,
        ].join("\n"),
      ]
    : [];
  const healthCheckLines =
    webProcessOf(plan) === undefined
      ? ['echo "The app has no web process: the start step checked it on the server."']
      : (() => {
          const healthTarget = plan.dns.domain
            ? `https://${plan.dns.domain}${healthPath(plan)}`
            : `http://\${DEPLOY_HOST}${healthPath(plan)}`;
          const check = server.unlessClosed(
            'i=0; while [ "$i" -lt 10 ]; do if wget -qO /dev/null --timeout=10 "' +
              healthTarget +
              '"; then break; fi; i=$((i + 1)); [ "$i" -lt 10 ] || { echo "Health check failed for ' +
              healthTarget +
              '" >&2; exit 1; }; sleep 5; done',
          );
          return [
            ...homeCheck,
            plan.dns.domain === undefined
              ? check
              : accessCheckLines(plan, outsideAccessCheck(plan, plan.dns.domain, wgetAnswer), [
                  check,
                ]).join("\n"),
          ];
        })();

  // No `caches: [docker]` (Bitbucket's cache is shared across all branches and could be poisoned).
  const buildStep: Record<string, unknown> = {
    name: `Build and push (${environmentName(plan)})`,
    ...onOwnRunner(),
    services: ["docker"],
    script: [
      "set -eu",
      ...start,
      ...privateOnly,
      cpuCheck(plan, (cpu) =>
        runnerLabels === undefined
          ? "Bitbucket's own runners build it, so deploy to a server with this runner's CPU type, or from a repository on another Git host."
          : `Set cicd.runnerLabels in opscrew/plan.yaml to a runner whose machine is ${cpu}, run \`opscrew provision\`, then run the pipeline again.`,
      ),
      ...reachesServer,
      dockerConfig,
      ...registrySetup,
      ...guards('safe_word BITBUCKET_COMMIT "$BITBUCKET_COMMIT"'),
      ...agentLogin(),
      ...dockerBuildLines(plan, commitTag, false, "agent_logout", "$BITBUCKET_COMMIT"),
      `docker push "${commitTag}"`,
      `PUSHED="$(docker inspect --format='{{index .RepoDigests 0}}' "${commitTag}")"`,
      'APP_IMAGE="${APP_IMAGE_BASE}@${PUSHED##*@}"',
      'image_digest APP_IMAGE "$APP_IMAGE" "$APP_IMAGE_BASE"',
      "printf 'APP_IMAGE=%s\\n' \"$APP_IMAGE\" > .opscrew-image.env",
      'echo "OpsCrew image: $APP_IMAGE"',
      ...(plan.security.imageScan
        ? [
            "agent_logout",
            'SCAN_DIR="$BITBUCKET_CLONE_DIR/.opscrew-scan"',
            ...imageScanLines(`"${commitTag}"`, scanFromArchive(SCAN_MEMORY_MB)),
            'rm -rf "$SCAN_DIR" || true',
          ]
        : []),
    ],
    artifacts: [".opscrew-image.env"],
  };

  const sshGuards = [...registrySetup, ...guards('safe_word DEPLOY_HOST "$DEPLOY_HOST"')];
  const rollbackGuards = [
    ...registrySetup,
    GUARD_FUNCTIONS,
    'safe_word OPSCREW_IMAGE_BASE "$APP_IMAGE_BASE"',
    'safe_word DEPLOY_HOST "$DEPLOY_HOST"',
  ];
  const rollbackAfterScript = server.rollback({
    before: sshDirLines,
    guards: rollbackGuards,
    when: [
      ...privateOnly,
      // A successful deploy's after-script ends here and says nothing.
      `if [ "\${BITBUCKET_EXIT_CODE:-1}" -eq 0 ]; then rm -f ${ROLLBACK_TARGET_FILE}; exit 0; fi`,
      // A script of its own, with the run's variables again.
      ...start,
    ],
  });

  const jobMinutes = deployJobMinutes(plan) ?? DEPLOY_JOB_MINUTES;
  const deployStep: Record<string, unknown> = {
    name: bitbucketDeployStep(plan),
    // Bitbucket ends a step after 120 minutes unless it says otherwise.
    ...(jobMinutes > DEPLOY_JOB_MINUTES ? { "max-time": jobMinutes } : {}),
    ...onOwnRunner(),
    services: ["docker"],
    script: [
      ...start,
      ...privateOnly,
      ...server.toServer({
        before: [". ./.opscrew-image.env", ...sshDirLines],
        guards: sshGuards,
        checks: server.deployChecks("deploy.env"),
        pulled: [],
        args: '"$APP_IMAGE"',
        report: "deploy.env",
      }),
      "SWITCHED=\"$(sed -n 's/^SWITCHED=//p' deploy.env)\"",
      "PREVIOUS_IMAGE=\"$(sed -n 's/^PREVIOUS_IMAGE=//p' deploy.env)\"",
      labels.switched,
      ...healthCheckLines,
      `rm -f ${ROLLBACK_TARGET_FILE}`,
      labels.image,
      dockerConfig,
      ...agentLogin(serverDone),
      ...labels.tags,
      server.deployed('"$APP_IMAGE"'),
    ],
    "after-script": [...rollbackAfterScript],
  };

  const rollbackStep: Record<string, unknown> = {
    name: `Rollback (${envName})`,
    deployment: envName,
    ...onOwnRunner(),
    services: ["docker"],
    script: [
      ...start,
      ...privateOnly,
      ...server.toServer({
        before: sshDirLines,
        guards: sshGuards,
        checks: server.rollbackChecks("variable"),
        pulled: server.rollbackPulled("rollback.env"),
        args: '"$TARGET_IMAGE" rollback',
        report: "rollback.env",
      }),
      `rm -f ${ROLLBACK_TARGET_FILE}`,
      "SWITCHED=\"$(sed -n 's/^SWITCHED=//p' rollback.env)\"",
      "PREVIOUS_IMAGE=\"$(sed -n 's/^PREVIOUS_IMAGE=//p' rollback.env)\"",
      "APP_IMAGE=\"$(sed -n 's/^APP_IMAGE=//p' rollback.env)\"",
      labels.switched,
      labels.image,
      dockerConfig,
      ...agentLogin(serverDone),
      ...labels.tags,
      server.deployed('"$TARGET_IMAGE"'),
    ],
    "after-script": [...rollbackAfterScript],
  };

  const nativePipeline = () => ({
    image: IMAGES.alpine.ref,
    pipelines: {
      branches: {
        [branch]: [
          {
            step: {
              name: bitbucketDeployStep(plan),
              deployment: envName,
              ...onOwnRunner(),
              script: [
                TOOL_SETTINGS,
                ...privateOnly,
                "apk add --no-cache openssh-client",
                ...server.checkLinuxGsm(sshDirLines),
              ],
            },
          },
        ],
      },
    },
  });
  const imagePipeline = {
    image: IMAGES.dockerCli.ref,
    pipelines: {
      branches: {
        [branch]: [
          {
            stage: {
              name: `Build and deploy (${envName})`,
              deployment: envName,
              steps: [{ step: buildStep }, { step: deployStep }],
            },
          },
        ],
      },
      custom: {
        rollback: [
          {
            variables: [{ name: "OPSCREW_ROLLBACK_TO" }],
          },
          { step: rollbackStep },
        ],
      },
    },
  };

  const doc = linuxGsmOf(plan) !== undefined ? nativePipeline() : imagePipeline;
  const header = [
    `# Generated by OpsCrew for ${plan.app.name} (${environmentName(plan)}) on Bitbucket Cloud Pipelines.`,
    `# Secrets live in Bitbucket deployment environment "${envName}" (secured variables).`,
    "# Server host and known_hosts are pinned in this file so runtime variables cannot redirect deploys.",
    "",
  ].join("\n");

  return {
    path: plan.cicd.workflowPath,
    kind: "workflow",
    content: `${header}${stringify(doc, { lineWidth: 0, aliasDuplicateObjects: false })}`,
    template: templateOf("bitbucket-deploy"),
  };
}
