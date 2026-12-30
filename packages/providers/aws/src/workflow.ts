/**
 * Keyless GitHub Actions OIDC deploy workflow for AWS targets (Feature 034, T3405, ADR 0040 D10).
 *
 * Uses `permissions: { id-token: write, contents: read }` and commit-pinned
 * `aws-actions/configure-aws-credentials` assuming the environment's least-privilege OIDC role
 * (`vars.OPSCREW_AWS_DEPLOY_ROLE_ARN`) — zero long-lived `AWS_ACCESS_KEY_ID` or
 * `AWS_SECRET_ACCESS_KEY` stored in GitHub Secrets.
 *
 * All interpolated identifiers are YAML-escaped; ECS registers a new task-definition revision
 * pinned to the newly pushed `$IMAGE_URI` before updating the service.
 */
import type {
  ManagedCloudJob,
  ManagedCloudRelease,
  ManagedCloudRenderedFile,
  ManagedCloudWorker,
} from "@opscrew/contracts";
import type { AwsTarget } from "@opscrew/plan-schema";
import {
  type AwsAppSecrets,
  awsAppSecrets,
  awsReleaseDbSecretName,
  isAwsDatabaseSecretName,
} from "./app-secrets";
import { awsComputeArchitecture } from "./architecture";
import { AwsProviderError } from "./connector";
import {
  AWS_JOB_FAMILY,
  type AwsEcsTaskSettings,
  checkedEnvironment,
  checkedWorkers,
  type EcsContainerRefs,
  ecsAppContainer,
  ecsJobTaskSettings,
  ecsTaskSettings,
  ecsWebStopTimeout,
  ecsWorkerCommand,
  ecsWorkerStopTimeout,
  ecsWorkerTaskSettings,
} from "./ecs-task";
import { awsAppBucket, ECS_APP_ROLE_SUFFIX } from "./file-access";
import { PLACEHOLDER_IMAGE } from "./hcl";
import { type AwsProcessSteps, limitContainer, processSteps } from "./processes";
import {
  AWS_RELEASE_CONTAINER,
  AWS_RELEASE_FAMILY,
  awsReleaseSteps,
  requireAwsRelease,
} from "./release";

/** Commit-pinned official GitHub Actions (avoiding mutable tags; `# vX.Y.Z` for Dependabot & pin carry). */
export const AWS_WORKFLOW_ACTIONS = {
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
  configureAwsCredentials:
    "aws-actions/configure-aws-credentials@789683517d297d8e6dae7a179e3ab5483a61a739 # v6.3.3",
  amazonEcrLogin: "aws-actions/amazon-ecr-login@4e2d8e39d7a39068ab482ed3757ebcfbe06f5e47 # v2.2.1",
  setupQemu: "docker/setup-qemu-action@99012661954931238ded8c8b007157a8430204e1 # v4.4.0",
  setupBuildx: "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069 # v4.4.1",
} as const;

const ACTIONS_CHECKOUT = AWS_WORKFLOW_ACTIONS.checkout;
const CONFIGURE_AWS_CREDENTIALS = AWS_WORKFLOW_ACTIONS.configureAwsCredentials;
const AMAZON_ECR_LOGIN = AWS_WORKFLOW_ACTIONS.amazonEcrLogin;
const SETUP_QEMU = AWS_WORKFLOW_ACTIONS.setupQemu;
const SETUP_BUILDX = AWS_WORKFLOW_ACTIONS.setupBuildx;

/** Escapes a scalar for safe inclusion inside a double-quoted YAML string. */
function yamlString(value: string): string {
  return JSON.stringify(value);
}

export interface RenderAwsWorkflowInput {
  readonly appName: string;
  readonly environment: string;
  readonly workflowPath: string;
  /** The GitHub variable with the deploy role's ARN (default: `OPSCREW_AWS_DEPLOY_ROLE_ARN`). */
  readonly roleArnVar?: string;
  readonly branch: string;
  readonly target: AwsTarget;
  readonly healthUrl?: string;
  /** The app's container port (the plan's `app.port`); default 8080, as the HCL's. */
  readonly containerPort?: number;
  /** The app's health route (the plan's `app.healthPath`); default `/health`. */
  readonly healthPath?: string;
  /** The app's secret environment variables (names only), as the HCL's `secretNames`. */
  readonly secretNames?: readonly string[];
  /** The app's enabled workers, as the HCL's `workers`. */
  readonly workers?: readonly ManagedCloudWorker[];
  /** Its enabled scheduled jobs, as the HCL's `jobs`. */
  readonly jobs?: readonly ManagedCloudJob[];
  /** The app's plain environment variables, as the HCL's `appEnv`. */
  readonly appEnv?: Readonly<Record<string, string>>;
  /** The web container's stop grace, as the HCL's `stopGraceSeconds`. */
  readonly stopGraceSeconds?: number;
  /** The app's release command, as the HCL's `release`. */
  readonly release?: ManagedCloudRelease;
  /** The Dockerfile's path from the repository's root, when it isn't `Dockerfile`. */
  readonly dockerfile?: string;
  /** Values the image's build reads and a browser gets anyway, by name. */
  readonly buildArgs?: Readonly<Record<string, string>>;
}

/**
 * The shell that reads the app's secret values into `ENV_JSON` (a JSON object of name to value)
 * with the deploy role's scoped read, and masks each value in the job's log. Nothing prints them.
 */
function readSecretsScript(secrets: AwsAppSecrets): string {
  const read =
    secrets.store === "secrets-manager"
      ? `SECRET_JSON=$(aws secretsmanager get-secret-value --secret-id "$APP_SECRET_ID" --query SecretString --output text)
          MISSING=$(jq -r --arg names "$SECRET_NAMES" '. as $all | [$names | split(" ")[] | select(. as $n | $all | has($n) | not)] | join(", ")' <<< "$SECRET_JSON")
          if [ -n "$MISSING" ]; then
            echo "::error::The app's secret $APP_SECRET_ID has no value for $MISSING, so nothing was deployed. Set them with opscrew provision, then run the deploy again."
            exit 1
          fi
          ENV_JSON=$(jq -c --arg names "$SECRET_NAMES" '($names | split(" ")) as $n | with_entries(select(.key as $k | $n | index($k)))' <<< "$SECRET_JSON")`
      : `read -ra NAMES <<< "$SECRET_NAMES"
          # GetParameters takes at most 10 names a call.
          for ((i = 0; i < \${#NAMES[@]}; i += 10)); do
            PARAMS=()
            for NAME in "\${NAMES[@]:i:10}"; do PARAMS+=("$SSM_PATH/$NAME"); done
            RESULT=$(aws ssm get-parameters --with-decryption --names "\${PARAMS[@]}" --output json)
            MISSING=$(jq -r '.InvalidParameters | join(", ")' <<< "$RESULT")
            if [ -n "$MISSING" ]; then
              echo "::error::The app's secret parameters $MISSING have no value, so nothing was deployed. Set them with opscrew provision, then run the deploy again."
              exit 1
            fi
            jq -c '.Parameters | map({key: (.Name | split("/") | last), value: .Value}) | from_entries' <<< "$RESULT" >> secrets.jsonl
          done
          ENV_JSON=$(jq -cs 'add' secrets.jsonl)`;
  return `${read}
          jq -r '.[]' <<< "$ENV_JSON" | while IFS= read -r LINE; do
            if [ -n "$LINE" ]; then echo "::add-mask::$LINE"; fi
          done`;
}

/** The step's env entries naming where the app's secrets are (never a value). */
function secretsEnv(secrets: AwsAppSecrets): string {
  const where =
    secrets.store === "secrets-manager"
      ? `APP_SECRET_ID: ${yamlString(secrets.secretName)}`
      : `SSM_PATH: ${yamlString(secrets.ssmPath)}`;
  return `
          SECRET_NAMES: ${yamlString(secrets.names.join(" "))}
          ${where}`;
}

/** `name`, once it can only be a GitHub variable's: anything else could end the expression. */
function variableName(name: string): string {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `${JSON.stringify(name)} can't be the name of a GitHub variable.`,
    );
  }
  return name;
}

/** The app's health route, for a workflow's `env:`. */
function checkedHealthPath(healthPath = "/health"): string {
  // GitHub evaluates `${{ … }}` anywhere in a workflow, `env:` values included.
  if (healthPath.includes("${{")) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `The app's health route "${healthPath}" holds "\${{", which GitHub Actions would evaluate as an expression. Fix app.healthPath in opscrew/plan.yaml and try again.`,
    );
  }
  return healthPath;
}

/**
 * The Lightsail rollout: a deployment of the image just pushed to ECR (the service pulls it with
 * its image puller role), with the app's port open and named as the public endpoint, health-checked
 * on the app's route. The job only sends it: following the rollout needs
 * `lightsail:GetContainerServiceDeployments`, which has no resource type and so can't be scoped to
 * one app, so the role doesn't get it (#87). For the same reason nothing looks before it whether the
 * app is stopped (`stoppedStep`): Lightsail's answer says so.
 */
function lightsailDeployStep(
  serviceName: string,
  port: number,
  healthPath: string,
  secrets: AwsAppSecrets,
): string {
  // A Lightsail deployment takes its environment as values: the job reads them with the deploy
  // role's scoped read, keeps them out of its log, and removes the file it hands Lightsail (#87).
  const containers =
    secrets.names.length === 0
      ? `jq -n --arg img "$IMAGE_URI" --arg port "$APP_PORT" '{app: {image: $img, ports: {($port): "HTTP"}}}' > containers.json`
      : `umask 077
          trap 'rm -f containers.json secrets.jsonl' EXIT
          ${readSecretsScript(secrets)}
          jq --arg img "$IMAGE_URI" --arg port "$APP_PORT" '{app: {image: $img, ports: {($port): "HTTP"}, environment: .}}' <<< "$ENV_JSON" > containers.json`;
  return `      - name: Deploy the image to Lightsail
        env:
          SERVICE_NAME: ${yamlString(serviceName)}
          APP_PORT: ${yamlString(String(port))}
          HEALTH_PATH: ${yamlString(healthPath)}${secrets.names.length === 0 ? "" : secretsEnv(secrets)}
        run: |
          set -euo pipefail
          ${containers}
          jq -n --arg port "$APP_PORT" --arg path "$HEALTH_PATH" '{containerName: "app", containerPort: ($port | tonumber), healthCheck: {path: $path, successCodes: "200-399"}}' > public-endpoint.json
          SENT=$(aws lightsail create-container-service-deployment \\
            --service-name "$SERVICE_NAME" \\
            --containers file://containers.json \\
            --public-endpoint file://public-endpoint.json \\
            --query 'containerService.[nextDeployment.version, isDisabled]' --output text)
          read -r VERSION DISABLED <<< "$SENT"
          if [ "$DISABLED" = True ]; then
            echo "::error title=The app is stopped::Lightsail has the new version, and doesn't run it while the app is stopped. Start the app with npx opscrew start."
            exit 1
          fi
          echo "::notice::Sent deployment $VERSION to Lightsail (health check on $HEALTH_PATH, port $APP_PORT). This job does not wait for it: follow it in the Lightsail console (Containers, $SERVICE_NAME, Deployments) or run aws lightsail get-container-service-deployments --service-name $SERVICE_NAME yourself."`;
}

/**
 * The ECS rollout: registers the release's task definition and points the service at it, and the
 * same for each worker's service with the worker's command (#87); then waits until every service
 * is stable. The task definitions are the HCL's (the same settings, from `ecsTaskSettings`),
 * rendered here: reading the HCL's back needs `ecs:DescribeTaskDefinition`, which has no resource
 * type and so would read every task definition in the account (#87). The image and the execution
 * role's ARN are filled in at run time, the account from `sts get-caller-identity` (which needs no
 * permission).
 */
function ecsDeployStep(input: RenderAwsWorkflowInput): { check: string; deploy: string } {
  const { appName, environment, target } = input;
  const serviceName = `opscrew-${appName}-${environment}`;
  const task = ecsTaskSettings(target, input.containerPort);
  const secrets = awsAppSecrets(target, appName, environment, input.secretNames);
  const refs: EcsContainerRefs<string> = {
    image: "",
    logGroup: `/opscrew/${appName}/${environment}/app`,
    region: target.region,
    // Each ARN's start (which holds the account) is put before it at run time.
    secretValueFrom: (name) =>
      secrets.store === "secrets-manager" ? `:${name}::` : `parameter${secrets.ssmPath}/${name}`,
  };
  const taskDefinitionOf = (
    family: string,
    settings: AwsEcsTaskSettings,
    container: ReturnType<typeof ecsAppContainer>,
  ) => ({
    family,
    networkMode: settings.networkMode,
    requiresCompatibilities: [settings.launchType],
    cpu: String(settings.cpu),
    memory: String(settings.memoryMb),
    runtimePlatform: { cpuArchitecture: settings.cpuArchitecture, operatingSystemFamily: "LINUX" },
    containerDefinitions: [container],
  });
  const appEnv = checkedEnvironment(target, input.appEnv, secrets.names);
  for (const [name, value] of appEnv) {
    // GitHub evaluates `${{ … }}` anywhere in a workflow, `env:` values included.
    if (value.includes("${{")) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `The value of ${name} holds "\${{", which GitHub Actions would evaluate as an expression. Change it in opscrew/plan.yaml and try again.`,
      );
    }
  }
  const stopTimeout = ecsWebStopTimeout(task, input.stopGraceSeconds);
  const taskDefinition = taskDefinitionOf(
    serviceName,
    task,
    ecsAppContainer(task, refs, secrets.names, {
      ...(stopTimeout === undefined ? {} : { stopTimeout }),
      environment: appEnv,
    }),
  );
  const workers = checkedWorkers(input.workers);
  for (const worker of workers) {
    // GitHub evaluates `${{ … }}` anywhere in a workflow, `env:` values included.
    if (worker.command.includes("${{")) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `The worker ${worker.name}'s command holds "\${{", which GitHub Actions would evaluate as an expression. Fix its command in processes.workers of opscrew/plan.yaml and try again.`,
      );
    }
  }
  const workerTaskDefinitions = Object.fromEntries(
    workers.map((worker) => {
      const settings = ecsWorkerTaskSettings(task, worker);
      return [
        worker.name,
        taskDefinitionOf(
          `${serviceName}-${worker.name}`,
          settings,
          ecsAppContainer(settings, refs, secrets.names, {
            command: ecsWorkerCommand(worker.command),
            name: worker.name,
            stopTimeout: ecsWorkerStopTimeout(task, worker),
            environment: appEnv,
          }),
        ),
      ];
    }),
  );
  // A parameter's ARN is built from the account; the secret's ends in six characters AWS picked,
  // so the job reads it (the secret's metadata, never its value).
  const hasSecrets = secrets.names.length > 0;
  const secretArnStart = !hasSecrets
    ? ""
    : secrets.store === "secrets-manager"
      ? `\n          SECRET_ARN_START=$(aws secretsmanager describe-secret --secret-id ${yamlString(secrets.secretName)} --query ARN --output text)`
      : `\n          SECRET_ARN_START="arn:$PARTITION:ssm:${target.region}:$ACCOUNT_ID:"`;
  const secretsArg = hasSecrets ? ` --arg secret "$SECRET_ARN_START"` : "";
  const secretsFilter = hasSecrets
    ? " | .containerDefinitions[0].secrets |= map(.valueFrom = $secret + .valueFrom)"
    : "";
  // The role the app signs in to its bucket with.
  const [roleArg, roleFilter] =
    awsAppBucket(target) === undefined
      ? ["", ""]
      : [
          ` \\\n            --arg task "arn:$PARTITION:iam::$ACCOUNT_ID:role/$SERVICE_NAME${ECS_APP_ROLE_SUFFIX}"`,
          ".taskRoleArn = $task | ",
        ];
  const fill = `jq --arg img "$IMAGE_URI" \\
            --arg exec "arn:$PARTITION:iam::$ACCOUNT_ID:role/$SERVICE_NAME-ecs-exec"${roleArg}${secretsArg} \\
            '.executionRoleArn = $exec | ${roleFilter}.containerDefinitions[0].image = $img${secretsFilter}' > task-definition.json`;
  // Every service is pointed at its revision before the job waits, so the rollouts run together.
  const workersRollout =
    workers.length === 0
      ? ""
      : `
          SERVICES=("$SERVICE_NAME")
          for WORKER in $(jq -r 'keys[]' <<< "$WORKER_TASK_DEFINITIONS"); do
            jq -c --arg w "$WORKER" '.[$w]' <<< "$WORKER_TASK_DEFINITIONS" | ${fill.replaceAll("\n            ", "\n              ")}
            WORKER_TD_ARN=$(aws ecs register-task-definition --cli-input-json file://task-definition.json --query 'taskDefinition.taskDefinitionArn' --output text)
            aws ecs update-service \\
              --cluster "$SERVICE_NAME" \\
              --service "$SERVICE_NAME-$WORKER" \\
              --task-definition "$WORKER_TD_ARN"
            SERVICES+=("$SERVICE_NAME-$WORKER")
          done`;
  // One wait for them all; the AWS CLI takes at most 10 services a call.
  const wait =
    workers.length === 0
      ? `aws ecs wait services-stable \\
            --cluster "$SERVICE_NAME" \\
            --services "$SERVICE_NAME"`
      : `for ((i = 0; i < \${#SERVICES[@]}; i += 10)); do
            aws ecs wait services-stable \\
              --cluster "$SERVICE_NAME" \\
              --services "\${SERVICES[@]:i:10}"
          done`;
  const jobs = input.jobs ?? [];
  const jobDefinitions = jobs.map((job) => {
    const settings = ecsJobTaskSettings(task, job);
    const definition = taskDefinitionOf(
      `${serviceName}${AWS_JOB_FAMILY}${job.name}`,
      settings,
      ecsAppContainer(settings, refs, secrets.names, {
        command: job.start,
        name: job.name,
        environment: appEnv,
      }),
    );
    const { containerDefinitions, ...rest } = definition;
    const limit = limitContainer(PLACEHOLDER_IMAGE, job.timeoutSeconds);
    return {
      name: job.name,
      taskDefinition: { ...rest, containerDefinitions: [...containerDefinitions, limit] },
    };
  });
  const processes: AwsProcessSteps = {
    serviceName,
    region: target.region,
    workers: workers.map(({ name }) => name),
    jobs: jobDefinitions,
    secretName: hasSecrets && secrets.store === "secrets-manager" ? secrets.secretName : undefined,
    appRole:
      awsAppBucket(target) === undefined ? undefined : `${serviceName}${ECS_APP_ROLE_SUFFIX}`,
    signIn: signInStep(
      input,
      "Sign in to AWS once more",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub's syntax.
      "${{ failure() || cancelled() }}",
    ),
  };
  const beside = processSteps(processes);
  const { release } = input;
  const releaseStep =
    release === undefined
      ? ""
      : `${awsReleaseSteps({
          release,
          signIn: signInStep(input, "Sign in to AWS again"),
          serviceName,
          region: target.region,
          logGroup: refs.logGroup,
          // The web task's own, but for the port: nothing connects to it.
          taskDefinition: taskDefinitionOf(
            `${serviceName}${AWS_RELEASE_FAMILY}`,
            task,
            ecsAppContainer({ ...task, port: undefined }, refs, secrets.names, {
              name: AWS_RELEASE_CONTAINER,
              environment: appEnv,
            }),
          ),
          appRole: awsAppBucket(target) === undefined ? undefined : ECS_APP_ROLE_SUFFIX,
          secretNames: secrets.names,
          secretName:
            hasSecrets && secrets.store === "secrets-manager" ? secrets.secretName : undefined,
          ...((target.components.database?.service === "ec2-ebs-postgres" ||
            target.components.database?.service === "aurora-postgres-serverless-v2") &&
          secrets.names.some(isAwsDatabaseSecretName)
            ? {
                releaseDbOwner: {
                  secretNames: secrets.names.filter(isAwsDatabaseSecretName),
                  ...(secrets.store === "secrets-manager"
                    ? { secretName: awsReleaseDbSecretName(input.appName, input.environment) }
                    : { ssmPrefix: `${secrets.ssmPath}/release` }),
                },
              }
            : {}),
        })}`;
  const deploy = `${releaseStep}      - name: Register the release's ECS task definition${workers.length === 0 ? "" : "s"} and roll ${workers.length === 0 ? "it" : "them"} out
        env:
          SERVICE_NAME: ${yamlString(serviceName)}
          TASK_DEFINITION: ${yamlString(JSON.stringify(taskDefinition))}${
            workers.length === 0
              ? ""
              : `
          WORKER_TASK_DEFINITIONS: ${yamlString(JSON.stringify(workerTaskDefinitions))}`
          }
        run: |
          set -euo pipefail
          IDENTITY=$(aws sts get-caller-identity --query '[Account,Arn]' --output text)
          read -r ACCOUNT_ID CALLER_ARN <<< "$IDENTITY"
          if [ -z "$ACCOUNT_ID" ] || [ -z "$CALLER_ARN" ]; then
            echo "::error::AWS did not return this job's account (sts get-caller-identity). Check the OIDC role's login step above."
            exit 1
          fi
          PARTITION=$(echo "$CALLER_ARN" | cut -d: -f2)${secretArnStart}
          printf '%s' "$TASK_DEFINITION" | ${fill}
          NEW_TD_ARN=$(aws ecs register-task-definition --cli-input-json file://task-definition.json --query 'taskDefinition.taskDefinitionArn' --output text)
          aws ecs update-service \\
            --cluster "$SERVICE_NAME" \\
            --service "$SERVICE_NAME" \\
            --task-definition "$NEW_TD_ARN"${workersRollout}
          ${wait}${beside.deploy}`;
  return { check: beside.check, deploy };
}

/** The step that signs in to AWS with GitHub's own identity. */
function signInStep(
  input: Pick<RenderAwsWorkflowInput, "roleArnVar" | "target">,
  name: string,
  when?: string,
) {
  const roleArnVar = variableName(input.roleArnVar ?? "OPSCREW_AWS_DEPLOY_ROLE_ARN");
  return `      - name: ${name}${when === undefined ? "" : `\n        if: ${when}`}
        uses: ${CONFIGURE_AWS_CREDENTIALS}
        with:
          role-to-assume: \${{ vars.${roleArnVar} }}
          aws-region: ${yamlString(input.target.region)}
`;
}

/** What the image's build gets beside the repository: lines of the step's `env`, and its flags. */
function buildInputs(input: {
  readonly dockerfile?: string;
  readonly buildArgs?: Readonly<Record<string, string>>;
}): { env: string; flags: string } {
  const args = Object.entries(input.buildArgs ?? {}).filter(([name]) =>
    /^[A-Za-z_]\w*$/.test(name),
  );
  const file = input.dockerfile;
  return {
    env: [...(file === undefined ? [] : [["DOCKERFILE", file] as const]), ...args]
      // `${{` in a value is the value's own text, not an expression of GitHub's.
      .map(
        ([name, value]) =>
          `\n          ${name}: ${yamlString(value).replaceAll("${{", "${{ '${{' }}")}`,
      )
      .join(""),
    flags: `${file === undefined ? "" : ' -f "$DOCKERFILE"'}${args.map(([name]) => ` --build-arg ${name}`).join("")}`,
  };
}

/**
 * The step in front of the others that ends the deploy of an app that `opscrew stop` stopped: a
 * deploy would start some of it, and its release command would run for an app that is off.
 */
function stoppedStep(input: RenderAwsWorkflowInput, serviceName: string): string {
  const { compute } = input.target;
  if (compute === "lightsail-containers") return "";
  const look =
    compute === "lambda-web"
      ? `          # Before the first image there is no function, and nothing to stop.
          if ! found="$(aws lambda get-function --function-name "$SERVICE_NAME" --query Concurrency.ReservedConcurrentExecutions --output text 2>&1)"; then
            if grep -q ResourceNotFoundException <<< "$found"; then exit 0; fi
            echo "$found" >&2
            exit 1
          fi`
      : `          found="$(aws ecs describe-services --cluster "$SERVICE_NAME" --services "$SERVICE_NAME" --query "services[0].desiredCount" --output text)"`;
  return `
      - name: End here when the app is stopped
        env:
          SERVICE_NAME: ${yamlString(serviceName)}
          OPSCREW_ENVIRONMENT: ${yamlString(input.environment)}
        run: |
          set -euo pipefail
${look}
          if [ "$found" = 0 ]; then
            echo "::error title=The app is stopped::Nothing was deployed. Start the app with npx opscrew start (its environment is $OPSCREW_ENVIRONMENT), then run this workflow again."
            exit 1
          fi
`;
}

/** Renders the keyless OIDC GitHub Actions deploy workflow for an AWS managed target. */
export function renderAwsDeployWorkflow(input: RenderAwsWorkflowInput): ManagedCloudRenderedFile {
  const { appName, environment, branch, target } = input;
  const serviceName = `opscrew-${appName}-${environment}`;
  if (target.compute === "ec2-compose") {
    throw new AwsProviderError(
      "INVALID_INPUT",
      "ec2-compose has no AWS deploy workflow: OpsCrew's server deploy workflow deploys it over SSH, as on OpsCrew's servers (#87).",
    );
  }
  requireAwsRelease(target, input.release);
  // Refused on a compute that can't take them, as the HCL refuses them.
  checkedEnvironment(target, input.appEnv, input.secretNames);
  // The image is built for the CPU the compute runs, on GitHub's standard (amd64) runner: an arm64
  // image through QEMU, since GitHub bills its arm64 runners for private repositories.
  const arm64 = awsComputeArchitecture(target) === "arm64";
  const build = buildInputs(input);
  const platform = arm64 ? "linux/arm64" : "linux/amd64";
  const qemuStep = arm64
    ? `      - name: Set up QEMU to build the arm64 image
        uses: ${SETUP_QEMU}
        with:
          platforms: arm64

`
    : "";
  const ecs = /^ecs-/.test(target.compute) ? ecsDeployStep(input) : undefined;
  const deployStep =
    ecs?.deploy ??
    (target.compute === "lightsail-containers"
      ? lightsailDeployStep(
          serviceName,
          input.containerPort ?? 8080,
          checkedHealthPath(input.healthPath),
          awsAppSecrets(target, appName, environment, input.secretNames),
        )
      : target.compute === "lambda-web"
        ? `      - name: Update Lambda Web Function revision with built image
        env:
          SERVICE_NAME: ${yamlString(serviceName)}
          HEALTH_PATH: ${yamlString(checkedHealthPath(input.healthPath))}
        run: |
          set -euo pipefail
          # The function is created by the provision after the first image is in the repository.
          if ! found="$(aws lambda get-function --function-name "$SERVICE_NAME" 2>&1)"; then
            if grep -q ResourceNotFoundException <<< "$found"; then
              echo "::notice title=Run provision again::The app's first image is pushed. Run npx opscrew provision again to create the Lambda function from it."
              exit 0
            fi
            echo "$found" >&2
            exit 1
          fi
          PREVIOUS="$(jq -r .Code.ImageUri <<< "$found")"
          URL="$(aws lambda get-function-url-config --function-name "$SERVICE_NAME" --query FunctionUrl --output text)"
          use_image() {
            aws lambda update-function-code --function-name "$SERVICE_NAME" --image-uri "$1" > /dev/null
            aws lambda wait function-updated --function-name "$SERVICE_NAME"
          }
          use_image "$IMAGE_URI"
          # Lambda takes an image whose app never starts, so ask the app itself before it stays.
          SECONDS=0
          while [ "$SECONDS" -lt 120 ]; do
            STATUS="$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "\${URL%/}$HEALTH_PATH" || true)"
            if [ "$STATUS" -ge 100 ] && [ "$STATUS" -lt 500 ]; then
              exit 0
            fi
            sleep 10
          done
          use_image "$PREVIOUS"
          echo "::error title=The new version didn't start::It answered $HEALTH_PATH with $STATUS for 2 minutes, so the version before it runs again. If the new version changed the database, that stays. The function's log group in CloudWatch has what it logged."
          exit 1`
        : "");

  const content = `# Generated by OpsCrew (feature 034): keyless GitHub Actions OIDC deploy to AWS (${target.compute}).
# Uses short-lived OIDC tokens (id-token: write) — zero long-lived AWS keys stored in GitHub Secrets.
name: ${yamlString(`OpsCrew Deploy AWS (${appName} / ${environment})`)}

on:
  push:
    branches: [${yamlString(branch)}]
  workflow_dispatch:

concurrency:
  group: ${yamlString(`opscrew-aws-${appName}-${environment}`)}
  cancel-in-progress: false

permissions:
  id-token: write
  contents: read

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: ${yamlString(environment)}
    steps:
      - name: Checkout repository
        uses: ${ACTIONS_CHECKOUT}

${signInStep(input, "Configure short-lived AWS credentials via GitHub OIDC")}${stoppedStep(input, serviceName)}${ecs?.check ?? ""}
      - name: Log in to Amazon ECR
        id: ecr
        uses: ${AMAZON_ECR_LOGIN}

${qemuStep}      - name: Set up Docker Buildx
        uses: ${SETUP_BUILDX}

      - name: Build and push immutable container image (${platform})
        env:
          ECR_REGISTRY: \${{ steps.ecr.outputs.registry }}
          ECR_REPOSITORY: ${yamlString(serviceName)}
          IMAGE_TAG: \${{ github.sha }}${build.env}
        run: |
          set -euo pipefail
          IMAGE_URI="$ECR_REGISTRY/$ECR_REPOSITORY:$IMAGE_TAG"
          # One platform and no attestation manifest: Lambda accepts only a single image manifest.
          docker buildx build --platform ${platform} --provenance=false --load${build.flags} -t "$IMAGE_URI" .
          docker push "$IMAGE_URI"
          echo "IMAGE_URI=$IMAGE_URI" >> "$GITHUB_ENV"

${deployStep}
`;

  return {
    path: input.workflowPath,
    content,
    kind: "workflow",
  };
}
