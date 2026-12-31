// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell and Azure Pipelines syntax, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, isCloudTarget, linuxGsmOf, webProcessOf } from "@opscrew/plan-schema";
import { stringify } from "yaml";
import type { RuntimeContext } from "../runtime";
import { hasSupportingServices } from "../runtime/linuxgsm";
import { shellQuote } from "../runtime/services";
import { homeMode } from "../tunnel";
import type { RenderedFile } from "../types";
import { accessCheckLines, outsideAccessCheck } from "./access-check";
import { agentVariables } from "./agent";
import { FORGE_REGISTRY_TOKEN_SECRET } from "./forgejo-gitea";
import { gameAgentVariables } from "./game-agent";
import { gitlabEnvironmentName } from "./gitlab";
import { imageScanLines, SCAN_FROM_DOCKER } from "./image-scan";
import { azureCancelTimeoutMinutes, deployJobMinutes } from "./job-limit";
import {
  dockerBuildLines,
  GUARD_FUNCTIONS,
  labelLines,
  pipelineEnvFiles,
  ROLLBACK_TARGET_FILE,
  reachCheck,
  readVar,
  serverSteps,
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
} from "./shared";
import { templateOf } from "./template";

/**
 * The registry's user, beside its token ({@link FORGE_REGISTRY_TOKEN_SECRET}),
 * in the variable group of an Azure Pipelines deploy: Azure DevOps has no registry of its own, so
 * the pipeline logs in to the user's (plan D4, D19).
 */
export const REGISTRY_USER_SECRET = "OPSCREW_REGISTRY_USER";

/**
 * The repository's part of OpsCrew's Azure DevOps resource names, since a project's repositories
 * share its groups, secure files and environments: the name in lower case, each run of characters
 * other than a-z and 0-9 one `-`, no `-` at either end. The Azure DevOps client's `azureRepoSlug`
 * (`@opscrew/git-azure-devops`) is the same rule, and both tests pin the same examples.
 */
export function azureRepoSlug(repo: string): string {
  const slug = repo
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug === "") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The Azure DevOps repository name ${JSON.stringify(repo)} has no letter a-z or digit, so OpsCrew can't name its variable group, secure file and environment (opscrew-<repository>-<environment>).`,
      {
        hint: "Rename the repository in Azure DevOps (Project settings > Repositories) to include a letter or digit, point origin at its new address, then run the command again.",
      },
    );
  }
  return slug;
}

/**
 * The OpsCrew-owned variable group, and the deployment environment, of the plan's environment in
 * repository `repo`: `opscrew-<repository slug>-<environment>`, the environment named as on GitLab
 * ({@link gitlabEnvironmentName}, plan D18).
 */
export function azureVariableGroupName(plan: DeployPlan, repo: string): string {
  return `opscrew-${azureRepoSlug(repo)}-${gitlabEnvironmentName(plan)}`;
}

/** The secure file holding the environment's deploy key: `<its group's name>-ssh-key`. */
export function azureSecureFileName(plan: DeployPlan, repo: string): string {
  return `${azureVariableGroupName(plan, repo)}-ssh-key`;
}

/**
 * The app's image: `<registryHost>/<repository slug>`, `-<key>` for a further app, in lower case
 * (FR-5915): the slug of the resource names ({@link azureRepoSlug}), which an image name always
 * holds. The Azure DevOps definition's `containerImage` names it the same way.
 */
export function azureImageBase(plan: Pick<DeployPlan, "app" | "cicd">, repo: string): string {
  const key = plan.app.key === undefined ? "" : `-${plan.app.key}`;
  return `${plan.cicd.registryHost}/${azureRepoSlug(repo)}${key}`.toLowerCase();
}

/** The mode a run's `mode` parameter picks, and the stages it inserts. */
const DEPLOY_IF = "${{ if eq(parameters.mode, 'deploy') }}";
const ROLLBACK_IF = "${{ if eq(parameters.mode, 'rollback') }}";

/**
 * The `rollback_to` parameter without its `$`, taken out when the run is compiled: Azure would read
 * `$(NAME)` in it as a variable. No digest has one.
 */
const ROLLBACK_TO = "${{ replace(parameters.rollback_to, '$', '') }}";

/**
 * Variables whose value alone makes a step run a command, or sends its registry login elsewhere or
 * into the log (`GODEBUG`: Docker's tools are Go programs, which `http2debug` makes print their
 * requests).
 * One saved on the pipeline reaches every step's environment, and a step's own `env` doesn't win
 * over it (the agent adds the pipeline's variables last: `NodeHandler.cs`), so the jobs don't start
 * while one is set. An agent's own environment isn't a pipeline variable and stays as it is.
 */
const COMMAND_VARIABLES = [
  "BASH_ENV",
  "SHELLOPTS",
  "NODE_OPTIONS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "DOCKER_HOST",
  "GODEBUG",
];

/** `name` in each form the agent turns into it: it writes `.` and a space as `_`. */
function writtenForms(name: string): string[] {
  return name
    .split("_")
    .reduce<string[]>(
      (forms, part) =>
        forms.length === 0
          ? [part]
          : forms.flatMap((form) => ["_", ".", " "].map((sep) => `${form}${sep}${part}`)),
      [],
    );
}

/**
 * True for a run with none of {@link COMMAND_VARIABLES}: Azure checks it before a job starts. The
 * empty string comes first, since Azure turns the second value, null without them, into its type.
 */
const NO_COMMAND_VARIABLES = `eq('', coalesce(${COMMAND_VARIABLES.flatMap(writtenForms)
  .map((name) => `variables['${name}']`)
  .join(", ")}))`;

/** `NAME: $(NAME)` for each secret of the variable group: Azure maps secrets into a step only so. */
function secretEnv(names: string[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, `$(${name})`]));
}

/**
 * Empties each of `names` that still holds Azure's macro: Azure passes `$(NAME)` on unchanged when
 * the group has no `NAME` (a value the plan doesn't use, such as the build's).
 */
function unexpanded(names: string[]): string[] {
  return names.map((name) => `case "\${${name}:-}" in '$('*) ${name}= ;; esac`);
}

/**
 * Reads `NAME=value` lines and PEM text, and prints Azure's `task.setsecret` command for each value
 * (each line of a multi-line one, its env file quotes undone) and each line of a private key.
 * It leaves out values under 8 characters and the app's own addresses, as Grafana Alloy's masking
 * file does (`env-files.ts`), and any that is part of `keep`, a word the pipeline itself prints.
 * The agent decodes `%AZP25` to `%`; without it, a value's own `%0A` would become a line end. It
 * ends a line at a carriage return too, so each part of a value with one is masked on its own.
 */
const MASK_VALUES = String.raw`function mask(value, parts, count, at) {
  count = split(value, parts, /\r/)
  for (at = 1; at <= count; at++) {
    if (length(parts[at]) < 8 || index(keep, parts[at])) continue
    gsub(/%/, "%AZP25", parts[at])
    print "##vso[task.setsecret]" parts[at]
  }
}
{ sub(/\r$/, "") }
!/^[A-Za-z_][A-Za-z0-9_]*=/ && /-BEGIN [A-Z ]*PRIVATE KEY-/ { key = 1; next }
!/^[A-Za-z_][A-Za-z0-9_]*=/ && /-END [A-Z ]*PRIVATE KEY-/ { key = 0; next }
key { mask($0); next }
/^[A-Za-z_][A-Za-z0-9_]*=/ {
  name = $0
  sub(/=.*/, "", name)
  if (name ~ /(^|_)(ALLOWED_HOSTS|CSRF_TRUSTED_ORIGINS)$/ || name == "APP_URL" || name == "DEFAULT_URI") next
  value = substr($0, length(name) + 2)
  quote = substr(value, 1, 1)
  if (length(value) < 2 || quote != substr(value, length(value)) || (quote != "\"" && quote != "\047")) { mask(value); next }
  value = substr(value, 2, length(value) - 2)
  if (quote == "\047") { mask(value); next }
  line = ""
  for (i = 1; i <= length(value); i++) {
    c = substr(value, i, 1)
    d = substr(value, i + 1, 1)
    if (c == "\\" && d == "n") { mask(line); line = ""; i++ }
    else if ((c == "\\" && (d == "\\" || d == "\"")) || (c == "$" && d == "$")) { line = line d; i++ }
    else line = line c
  }
  mask(line)
}`;

/**
 * Has the agent mask what a step takes out of its secrets, before any other command runs: Azure
 * masks a secret's whole value, not a part of it. `texts` are shell words ({@link MASK_VALUES});
 * `printed` is what the job's later lines have to show, such as the image the dashboard reads.
 */
function maskParts(plan: DeployPlan, texts: string[], printed: string[] = []): string[] {
  if (texts.length === 0) return [];
  const keep = shellQuote(["production", environmentName(plan), ...printed].join(" "));
  return [`printf '%s\\n' ${texts.join(" ")} | awk -v keep=${keep} '${MASK_VALUES}'`];
}

/** A secret variable's value as a shell word, empty when it isn't set. */
const quotedValue = (name: string) => `"\${${name}:-}"`;

/**
 * Azure's macro syntax, `$(name)`, which Azure replaces with the variable `name`'s value in a
 * script's text before the shell runs it.
 */
const MACRO = /\$\(([A-Za-z_][A-Za-z0-9_.]*)\)/g;

/**
 * A script step that may set no variable (`settable` names the only one it may) and may use only
 * the restricted logging commands, so a build or the server's output can't upload a file
 * (`##vso[artifact.upload]`, `##vso[task.uploadfile]`) or change the agent. Its text holds
 * no macro: a command substitution without arguments (the switch script's `$(snapshot_running)`)
 * gets a space, `$( name)`, which the shell runs the same and no variable's name matches.
 */
function scriptStep(
  name: string,
  displayName: string,
  lines: string[],
  env: Record<string, string>,
  settable: "none" | string[] = "none",
  condition?: string,
): Record<string, unknown> {
  return {
    script: lines.join("\n").replace(MACRO, "$( $1)"),
    name,
    displayName,
    ...(condition !== undefined ? { condition } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    target: { commands: "restricted", settableVariables: settable },
  };
}

/**
 * Renders `plan.cicd.workflowPath` (`.azure-pipelines/opscrew-deploy[-<key>][-<env>].yml`) for an
 * Azure Pipelines deploy to a cloud server or the user's own server (spec 059 FR-5910–FR-5916).
 * The file takes only typed runtime parameters, `mode` (`deploy` or `rollback`) and `rollback_to`;
 * its variables are the OpsCrew-owned group `opscrew-<repository>-<environment>` and the read-only
 * `OPSCREW_IMAGE_BASE`, so a run queued with variables changes nothing. The mode picks the stages
 * when the run is compiled, and every job runs only from the deploy branch:
 * - `deploy`: checks that the agent has the server's CPU type, builds on it with `docker`, pushes the commit's tag to the user's registry
 *   and records the pushed image's digest (the only step that may set a variable, `APP_IMAGE`),
 *   printing it once as `OpsCrew image: <digest>` for the dashboard;
 *   then a deployment job in the environment (named as the group) deploys that digest over SSH as GitLab's pipeline
 *   does (`pipeline-shell.ts`), logged in to the registry on the server only while it deploys,
 *   labels the image `opscrew-<env>` (and the one before `-previous`) and the site is checked;
 * - `rollback`: a deployment job deploys the image `rollback_to` names again, without its release
 *   command, once it is a digest of the app's image the server doesn't run and the registry keeps.
 * Secrets reach only the steps that need them, through their `env:`; the deploy key comes from the
 * secure file `opscrew-<repository>-<environment>-ssh-key`. Every value that reaches the server's shell passes
 * `safe_word` or `image_digest` first. The jobs run on `ubuntu-latest`, or on `cicd.pool`.
 */
export function renderAzurePipeline(plan: DeployPlan, ctx: RuntimeContext): RenderedFile {
  if (!isCloudTarget(plan.target) && plan.target.provider !== "own") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Azure Pipelines currently support only cloud server and own-server targets (got "${plan.target.provider}").`,
    );
  }
  const image = azureImageBase(plan, ctx.github.repo);
  const registryHost = (plan.cicd.registryHost as string).split("/")[0] as string;
  // The group's name is the deployment environment's too.
  const group = azureVariableGroupName(plan, ctx.github.repo);
  const label = `opscrew-${environmentName(plan)}`;
  const branch = plan.cicd.branch;
  const condition = `and(succeeded(), eq(variables['Build.SourceBranch'], 'refs/heads/${branch.replaceAll("'", "''")}'), ${NO_COMMAND_VARIABLES})`;
  const secret = (name: string) => deploySecretName(plan, name);
  const user = secret(REGISTRY_USER_SECRET);
  const token = secret(FORGE_REGISTRY_TOKEN_SECRET);
  const registry = [user, token];
  // The deploy key and known hosts in the job's temp folder, removed on exit: on a self-hosted
  // pool, never the agent user's ~/.ssh, which outlives the job and other pipelines use.
  const sshDirLines = [
    'OPSCREW_SSH_DIR="$AGENT_TEMPDIRECTORY/opscrew-ssh"',
    'remove_ssh_dir() { rm -rf "$OPSCREW_SSH_DIR"; }',
    "trap remove_ssh_dir EXIT",
  ];
  const server = serverSteps(plan, ctx, {
    onServer: false,
    registryUser: user,
    registryToken: token,
    // The deploy key comes as the path of its secure file.
    files: true,
    sshDir: "$OPSCREW_SSH_DIR",
    onExit: "remove_ssh_dir",
    maskDecrypted: (word) => maskParts(plan, [word]),
  });

  const dockerConfig = 'export DOCKER_CONFIG="$AGENT_TEMPDIRECTORY/opscrew-docker"';
  const registrySetup = [
    `REGISTRY_HOST=${shellQuote(registryHost)}`,
    'APP_IMAGE_BASE="$OPSCREW_IMAGE_BASE"',
  ];
  const guards = (...more: string[]) => [
    GUARD_FUNCTIONS,
    [
      'safe_word REGISTRY_HOST "$REGISTRY_HOST"',
      `safe_word ${user} "$${user}"`,
      'safe_word OPSCREW_IMAGE_BASE "$APP_IMAGE_BASE"',
      ...more,
    ].join("\n"),
  ];
  const commitGuard = 'safe_word BUILD_SOURCEVERSION "$BUILD_SOURCEVERSION"';
  /** The agent's registry login, which ends with the step: a logout, and its DOCKER_CONFIG gone. */
  const agentLogin = [
    'agent_logout() { docker logout "$REGISTRY_HOST" > /dev/null 2>&1 || true; rm -rf "$DOCKER_CONFIG"; }',
    "trap agent_logout EXIT",
    `printf '%s\\n' "$${token}" | docker login "$REGISTRY_HOST" -u "$${user}" --password-stdin`,
  ];
  const commitTag = `\${APP_IMAGE_BASE}:${environmentTag("$BUILD_SOURCEVERSION", environmentName(plan))}`;

  // At home the pool's machine has to be in the home's network: found out before the build.
  const target = [secret(DEPLOY_SECRETS.host), secret(DEPLOY_SECRETS.knownHosts)];
  const deployHost = `DEPLOY_HOST="$( (${readVar(target[0] as string, true)}) | tr -d '\\r\\n')"`;
  const reachStep = homeMode(plan)
    ? [
        scriptStep(
          "reach",
          "Check that this agent reaches the server",
          [
            "set -eu",
            ...unexpanded(target),
            deployHost,
            GUARD_FUNCTIONS,
            `safe_word ${target[0]} "$DEPLOY_HOST"`,
            reachCheck(
              {
                known: readVar(target[1] as string, true),
                dir: '"$AGENT_TEMPDIRECTORY/opscrew-reach"',
                whose: "agent",
              },
              ctx.sshPort ?? 22,
            ),
          ],
          secretEnv(target),
        ),
      ]
    : [];
  const build = [secret(DEPLOY_SECRETS.buildEnv), secret(DEPLOY_SECRETS.buildSecrets)];
  const jobMinutes = deployJobMinutes(plan);
  const buildJob = {
    job: "build",
    displayName: "Build the image",
    condition,
    steps: [
      // A self-hosted pool's folder keeps files between runs: clean it first.
      { checkout: "self", clean: true },
      ...reachStep,
      scriptStep(
        "build",
        "Build and push the image",
        [
          "set -eu",
          cpuCheck(
            plan,
            (cpu) =>
              `Set cicd.pool in opscrew/plan.yaml to an agent pool whose agents are all ${cpu}, run \`opscrew provision\`, then run the pipeline again.`,
          ),
          ...unexpanded([...registry, ...build]),
          // OPSCREW_BUILD_ENV's values are public: the build writes them into the site.
          ...maskParts(plan, [quotedValue(secret(DEPLOY_SECRETS.buildSecrets))], [image]),
          dockerConfig,
          ...registrySetup,
          ...guards(commitGuard),
          ...agentLogin,
          // Its trap replaces agent_logout's, so it runs agent_logout too.
          ...dockerBuildLines(plan, commitTag, true, "agent_logout", "$BUILD_SOURCEVERSION"),
          `docker push "${commitTag}"`,
        ],
        secretEnv([...registry, ...build]),
      ),
      scriptStep(
        "image",
        "Record the image's digest",
        [
          "set -eu",
          ...registrySetup,
          [GUARD_FUNCTIONS, 'safe_word OPSCREW_IMAGE_BASE "$APP_IMAGE_BASE"', commitGuard].join(
            "\n",
          ),
          `PUSHED="$(docker inspect --format='{{index .RepoDigests 0}}' "${commitTag}")"`,
          // Docker Hub's digests drop `docker.io/`: the digest, in the image's own repository.
          'APP_IMAGE="${APP_IMAGE_BASE}@${PUSHED##*@}"',
          'image_digest APP_IMAGE "$APP_IMAGE" "$APP_IMAGE_BASE"',
          'echo "##vso[task.setvariable variable=APP_IMAGE;isOutput=true]$APP_IMAGE"',
          // The agent consumes ##vso lines and leaves them out of the step's log, so the dashboard
          // reads the checked digest from this plain line.
          'echo "OpsCrew image: $APP_IMAGE"',
        ],
        {},
        ["APP_IMAGE"],
      ),
      // The build step's login ended with it, so this step holds no registry token.
      ...(plan.security.imageScan
        ? [
            scriptStep(
              "scan",
              "Scan the image (report only)",
              [
                "set -eu",
                ...registrySetup,
                ...imageScanLines(
                  `"${commitTag}"`,
                  SCAN_FROM_DOCKER,
                  "##vso[task.logissue type=warning]",
                ),
              ],
              {},
            ),
          ]
        : []),
    ],
  };

  const keyVar = secret(DEPLOY_SECRETS.sshKey);
  const basicAuth =
    plan.security.basicAuth === undefined ? undefined : secret(DEPLOY_SECRETS.basicAuth);
  const dashboard = ctx.serverAgent === "on";
  const dashboardAgent = dashboard ? agentVariables(plan) : [];
  const nativeSupporting = hasSupportingServices(plan) || dashboard;
  const toServerSecrets = [
    secret(DEPLOY_SECRETS.host),
    secret(DEPLOY_SECRETS.knownHosts),
    ...registry,
    ...pipelineEnvFiles(plan).map((file) => file.variable),
    ...gameAgentVariables(plan),
    ...dashboardAgent,
    ...(server.originTls ? [secret(DEPLOY_SECRETS.originTls)] : []),
    ...(basicAuth === undefined ? [] : [basicAuth]),
  ].sort();
  const envFileValues = pipelineEnvFiles(plan).map((file) => quotedValue(file.variable));
  const beforeServer = [
    ...unexpanded(toServerSecrets),
    ...maskParts(plan, [
      ...envFileValues,
      ...(server.originTls ? [quotedValue(secret(DEPLOY_SECRETS.originTls))] : []),
      // `<user>:<hash>`: the hash alone.
      ...(basicAuth === undefined ? [] : [`"HASH=\${${basicAuth}#*:}"`]),
    ]),
    ...sshDirLines,
  ];
  const toServerEnv = {
    ...secretEnv(toServerSecrets),
    [keyVar]: "$(deployKey.secureFilePath)",
  };
  const sshGuards = [
    ...registrySetup,
    ...guards(`safe_word ${secret(DEPLOY_SECRETS.host)} "$DEPLOY_HOST"`),
  ];
  const rollbackSecrets = [secret(DEPLOY_SECRETS.host), secret(DEPLOY_SECRETS.knownHosts)].sort();
  const rollbackEnv = {
    ...secretEnv(rollbackSecrets),
    [keyVar]: "$(deployKey.secureFilePath)",
  };
  const rollbackGuards = [
    ...registrySetup,
    GUARD_FUNCTIONS,
    [
      'safe_word OPSCREW_IMAGE_BASE "$APP_IMAGE_BASE"',
      `safe_word ${secret(DEPLOY_SECRETS.host)} "$DEPLOY_HOST"`,
    ].join("\n"),
  ];
  const restoreStep = () =>
    scriptStep(
      "restore",
      "Roll back to the previous version",
      server.rollback({
        before: [...unexpanded(rollbackSecrets), ...sshDirLines],
        guards: rollbackGuards,
        exitCode: 1,
      }),
      rollbackEnv,
      "none",
      "or(failed(), canceled())",
    );
  const labels = labelLines(label);
  /** The label step after a deploy or a rollback, reading what it wrote to `report`. */
  const labelStep = (report: string, appImage: boolean) =>
    scriptStep(
      "label",
      `Label the image ${label}`,
      [
        "set -eu",
        ...unexpanded(registry),
        dockerConfig,
        `SWITCHED="$(sed -n 's/^SWITCHED=//p' ${report})"`,
        `PREVIOUS_IMAGE="$(sed -n 's/^PREVIOUS_IMAGE=//p' ${report})"`,
        ...(appImage ? [] : [`APP_IMAGE="$(sed -n 's/^APP_IMAGE=//p' ${report})"`]),
        labels.switched,
        ...registrySetup,
        ...guards(),
        labels.image,
        ...agentLogin,
        ...labels.tags,
      ],
      { ...(appImage ? { APP_IMAGE: "$(OPSCREW_BUILT_IMAGE)" } : {}), ...secretEnv(registry) },
    );
  /** A deployment job in the environment: the checkout, the deploy key, `steps`. */
  const deployment = (id: string, displayName: string, steps: unknown[], more = {}) => ({
    deployment: id,
    displayName,
    condition,
    environment: group,
    ...more,
    strategy: {
      runOnce: {
        deploy: {
          steps: [
            // Deployment jobs check nothing out by default; clean as the build's.
            { checkout: "self", clean: true },
            {
              task: "DownloadSecureFile@1",
              name: "deployKey",
              displayName: "Download the deploy key",
              inputs: { secureFile: azureSecureFileName(plan, ctx.github.repo) },
            },
            ...steps,
          ],
        },
      },
    },
  });

  const deployJob = deployment(
    "deploy",
    "Deploy to the server",
    [
      scriptStep(
        "deploy",
        "Deploy the image",
        server
          .toServer({
            before: beforeServer,
            guards: sshGuards,
            checks: server.deployChecks("deploy.env"),
            pulled: [],
            args: '"$APP_IMAGE"',
            report: "deploy.env",
          })
          .concat(`rm -f ${ROLLBACK_TARGET_FILE}`, server.deployed('"$APP_IMAGE"')),
        { APP_IMAGE: "$(OPSCREW_BUILT_IMAGE)", ...toServerEnv },
      ),
      restoreStep(),
      labelStep("deploy.env", true),
    ],
    {
      // A job's own limit is an hour by default, as the release command's; LinuxGSM's install may
      // take longer. Give the restore step enough cancel time to wait for the start lock and check.
      ...(jobMinutes === undefined ? {} : { timeoutInMinutes: jobMinutes }),
      cancelTimeoutInMinutes: azureCancelTimeoutMinutes(plan, jobMinutes),
      variables: {
        OPSCREW_BUILT_IMAGE: "$[ stageDependencies.build.build.outputs['image.APP_IMAGE'] ]",
      },
    },
  );

  const verifyTitle = webProcessOf(plan) === undefined ? "Check the app" : "Check the site";
  // A DNS-only app at home is checked at the server's address on the home's network: many routers
  // don't lead a request for the home's own public address back in.
  const homeResolve =
    homeDnsOnly(plan) && webProcessOf(plan) !== undefined
      ? ` --connect-to "${plan.dns.domain}:443:$EDGE:443"`
      : "";
  const homeEdge =
    homeResolve === ""
      ? []
      : [
          "set -eu",
          ...unexpanded([target[0] as string]),
          deployHost,
          'case "$DEPLOY_HOST" in *:*) EDGE="[$DEPLOY_HOST]" ;; *) EDGE="$DEPLOY_HOST" ;; esac',
        ];
  const verifyJob = {
    job: "verify",
    displayName: verifyTitle,
    condition,
    steps: [
      { checkout: "none" },
      scriptStep(
        "verify",
        verifyTitle,
        [
          ...homeEdge,
          ...(webProcessOf(plan) === undefined
            ? ['echo "The app has no web process: the start step checked it on the server."']
            : plan.dns.domain
              ? accessCheckLines(plan, outsideAccessCheck(plan, plan.dns.domain), [
                  unlessClosedPage(
                    plan,
                    `https://${plan.dns.domain}${healthPath(plan)}`,
                    `curl -fsS${homeResolve} --retry 5 --retry-delay 3 "https://${plan.dns.domain}${healthPath(plan)}" > /dev/null`,
                    homeResolve,
                  ),
                ])
              : [
                  'echo "No public domain configured; health check verified by kamal-proxy on the server."',
                ]),
        ],
        homeResolve === "" ? {} : secretEnv([target[0] as string]),
      ),
    ],
  };

  const rollbackJob = deployment(
    "rollback",
    "Roll back on the server",
    [
      scriptStep(
        "rollback",
        "Deploy the image rollback_to names again",
        server
          .toServer({
            before: beforeServer,
            guards: sshGuards,
            checks: server.rollbackChecks("parameter"),
            pulled: server.rollbackPulled("rollback.env"),
            args: '"$TARGET_IMAGE" rollback',
            report: "rollback.env",
          })
          .concat(`rm -f ${ROLLBACK_TARGET_FILE}`, server.deployed('"$TARGET_IMAGE"')),
        { ...toServerEnv, OPSCREW_ROLLBACK_TO: ROLLBACK_TO },
      ),
      restoreStep(),
      labelStep("rollback.env", false),
    ],
    {
      cancelTimeoutInMinutes: azureCancelTimeoutMinutes(plan, undefined),
    },
  );

  const common = {
    trigger: { branches: { include: [branch] } },
    pr: "none",
    // One run at a time. It holds only beside an Exclusive lock check on the environment, which
    // the client adds (ensurePipeline): both are needed.
    lockBehavior: "sequential",
  };
  const pool =
    plan.cicd.pool !== undefined ? { name: plan.cicd.pool } : { vmImage: "ubuntu-latest" };
  const nativeSecrets = [
    secret(DEPLOY_SECRETS.host),
    secret(DEPLOY_SECRETS.knownHosts),
    ...(nativeSupporting ? pipelineEnvFiles(plan).map((file) => file.variable) : []),
    ...gameAgentVariables(plan),
    ...dashboardAgent,
  ];
  const nativePipeline = () => ({
    ...common,
    variables: [{ group }],
    pool,
    stages: [
      {
        stage: "deploy",
        jobs: [
          deployment("deploy", "Check LinuxGSM", [
            scriptStep(
              "deploy",
              "Check LinuxGSM",
              server.checkLinuxGsm([
                ...unexpanded(nativeSecrets),
                ...maskParts(plan, nativeSupporting ? envFileValues : []),
                ...sshDirLines,
              ]),
              { ...secretEnv(nativeSecrets), [keyVar]: "$(deployKey.secureFilePath)" },
            ),
          ]),
        ],
      },
    ],
  });
  const imagePipeline = {
    ...common,
    parameters: [
      {
        name: "mode",
        displayName: "deploy (the default), or rollback: deploy the image rollback_to names again",
        type: "string",
        default: "deploy",
        values: ["deploy", "rollback"],
      },
      {
        name: "rollback_to",
        displayName: "In a rollback, the digest (sha256:…) of the app's image to deploy again",
        type: "string",
        // Not empty: the Run pane asks for a value of a string parameter whose default is empty.
        // A rollback refuses anything but a digest.
        default: "none",
      },
    ],
    variables: [{ group }, { name: "OPSCREW_IMAGE_BASE", value: image, readonly: true }],
    pool,
    stages: [
      {
        [DEPLOY_IF]: [
          { stage: "build", displayName: "Build", jobs: [buildJob] },
          { stage: "deploy", displayName: "Deploy", dependsOn: "build", jobs: [deployJob] },
          { stage: "verify", displayName: "Verify", dependsOn: "deploy", jobs: [verifyJob] },
        ],
      },
      {
        [ROLLBACK_IF]: [
          { stage: "rollback", displayName: "Roll back", dependsOn: [], jobs: [rollbackJob] },
        ],
      },
    ],
  };
  const pipeline = linuxGsmOf(plan) !== undefined ? nativePipeline() : imagePipeline;
  return {
    path: plan.cicd.workflowPath,
    kind: "workflow",
    template: templateOf("azure-pipelines-deploy"),
    content: `# Generated by OpsCrew — do not put secrets in this file.\n${stringify(pipeline, { lineWidth: 0, aliasDuplicateObjects: false })}`,
  };
}
