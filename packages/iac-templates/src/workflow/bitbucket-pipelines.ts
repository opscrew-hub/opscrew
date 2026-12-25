// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell and Bitbucket Pipelines syntax, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, isCloudTarget, linuxGsmOf, webProcessOf } from "@opscrew/plan-schema";
import { stringify } from "yaml";
import { IMAGES } from "../pins";
import type { RuntimeContext } from "../runtime";
import { shellQuote } from "../runtime/services";
import type { RenderedFile } from "../types";
import { REGISTRY_USER_SECRET } from "./azure-pipelines";
import { FORGE_REGISTRY_TOKEN_SECRET } from "./forgejo-gitea";
import { gitlabEnvironmentName } from "./gitlab";
import { dockerBuildLines, GUARD_FUNCTIONS, labelLines, serverSteps } from "./pipeline-shell";
import { cpuCheck, deploySecretName, environmentName, environmentTag, healthPath } from "./shared";
import { templateOf } from "./template";

/** Bitbucket Packages native container registry hostname (Standard/Premium monthly plans). */
const BITBUCKET_PACKAGES_HOST = "crg.apkg.io";

/**
 * OpsCrew-owned Bitbucket Cloud deployment environment name: `opscrew-<env>` (e.g.
 * `opscrew-production`), so OpsCrew never adopts or modifies a user-created environment.
 */
export function bitbucketEnvironmentName(plan: DeployPlan): string {
  return `opscrew-${gitlabEnvironmentName(plan)}`;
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

  const dockerConfig = 'export DOCKER_CONFIG="${BITBUCKET_CLONE_DIR}/.opscrew-docker"';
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
  const agentLogin = [
    'agent_logout() { docker logout "$REGISTRY_HOST" > /dev/null 2>&1 || true; rm -rf "$DOCKER_CONFIG"; }',
    "trap agent_logout EXIT",
    `printf '%s\\n' "$${registryTokenVar}" | docker login "$REGISTRY_HOST" -u "$${registryUserVar}" --password-stdin`,
  ];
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
    sshDir: "$OPSCREW_SSH_DIR",
    onExit: "remove_ssh_dir",
    pinnedTarget: ctx.pinnedTarget ?? "unpinned",
  });
  const labels = labelLines(label);
  const healthCheckLines =
    webProcessOf(plan) === undefined
      ? ['echo "The app has no web process: the start step checked it on the server."']
      : (() => {
          const healthTarget = plan.dns.domain
            ? `https://${plan.dns.domain}${healthPath(plan)}`
            : `http://\${DEPLOY_HOST}${healthPath(plan)}`;
          return [
            server.unlessClosed(
              'i=0; while [ "$i" -lt 10 ]; do if wget -qO /dev/null --timeout=10 "' +
                healthTarget +
                '"; then break; fi; i=$((i + 1)); [ "$i" -lt 10 ] || { echo "Health check failed for ' +
                healthTarget +
                '" >&2; exit 1; }; sleep 5; done',
            ),
          ];
        })();

  // No `caches: [docker]` (Bitbucket's cache is shared across all branches and could be poisoned).
  const buildStep: Record<string, unknown> = {
    name: `Build and push (${environmentName(plan)})`,
    services: ["docker"],
    script: [
      "set -eu",
      cpuCheck(
        plan,
        () =>
          "Bitbucket's own runners build it, so deploy to a server with this runner's CPU type, or from a repository on another Git host.",
      ),
      dockerConfig,
      ...registrySetup,
      ...guards('safe_word BITBUCKET_COMMIT "$BITBUCKET_COMMIT"'),
      ...agentLogin,
      ...dockerBuildLines(plan, commitTag, "agent_logout", "$BITBUCKET_COMMIT"),
      `docker push "${commitTag}"`,
      `PUSHED="$(docker inspect --format='{{index .RepoDigests 0}}' "${commitTag}")"`,
      'APP_IMAGE="${APP_IMAGE_BASE}@${PUSHED##*@}"',
      'image_digest APP_IMAGE "$APP_IMAGE" "$APP_IMAGE_BASE"',
      "printf 'APP_IMAGE=%s\\n' \"$APP_IMAGE\" > .opscrew-image.env",
      'echo "OpsCrew image: $APP_IMAGE"',
    ],
    artifacts: [".opscrew-image.env"],
  };

  const sshGuards = [...registrySetup, ...guards('safe_word DEPLOY_HOST "$DEPLOY_HOST"')];

  const deployStep: Record<string, unknown> = {
    name: `Deploy (${envName})`,
    services: ["docker"],
    script: [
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
      labels.image,
      dockerConfig,
      ...agentLogin,
      ...labels.tags,
      ...healthCheckLines,
      server.deployed('"$APP_IMAGE"'),
    ],
  };

  const rollbackStep: Record<string, unknown> = {
    name: `Rollback (${envName})`,
    deployment: envName,
    services: ["docker"],
    script: [
      ...server.toServer({
        before: sshDirLines,
        guards: sshGuards,
        checks: server.rollbackChecks("variable"),
        pulled: server.rollbackPulled("rollback.env"),
        args: '"$TARGET_IMAGE" rollback',
        report: "rollback.env",
      }),
      "SWITCHED=\"$(sed -n 's/^SWITCHED=//p' rollback.env)\"",
      "PREVIOUS_IMAGE=\"$(sed -n 's/^PREVIOUS_IMAGE=//p' rollback.env)\"",
      "APP_IMAGE=\"$(sed -n 's/^APP_IMAGE=//p' rollback.env)\"",
      labels.switched,
      labels.image,
      dockerConfig,
      ...agentLogin,
      ...labels.tags,
      server.deployed('"$TARGET_IMAGE"'),
    ],
  };

  const nativePipeline = () => ({
    image: IMAGES.alpine.ref,
    pipelines: {
      branches: {
        [branch]: [
          {
            step: {
              name: "Check LinuxGSM",
              deployment: envName,
              script: ["apk add --no-cache openssh-client", ...server.checkLinuxGsm(sshDirLines)],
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
    content: `${header}${stringify(doc, { lineWidth: 0 })}`,
    template: templateOf("bitbucket-deploy"),
  };
}
