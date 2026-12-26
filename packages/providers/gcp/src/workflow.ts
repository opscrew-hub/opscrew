/**
 * Keyless GitHub Actions OIDC (Workload Identity Federation) deploy workflow renderer for Google
 * Cloud (Feature 039, T3903).
 *
 * Uses `google-github-actions/auth@v2` (`id-token: write`, ZERO Service Account JSON keys),
 * pushes images to Google Artifact Registry (`<region>-docker.pkg.dev`) so Cloud Run and Compute
 * Engine can pull directly via IAM, and pins `environment: <env>` to match
 * `google_iam_workload_identity_pool_provider`'s strict CEL `attribute_condition`.
 */
import type {
  ManagedCloudJob,
  ManagedCloudProcesses,
  ManagedCloudRelease,
  ManagedCloudRenderedFile,
  ManagedCloudWorker,
} from "@opscrew/contracts";
import type { GcpTarget } from "@opscrew/plan-schema";
import { deployProgram } from "./compute-engine";
import { GcpProviderError, gcpSecretId, gcpServiceName } from "./connector";
import { gcpReleaseJobName } from "./hcl/release";
import { processSteps } from "./processes";
import { aloneOnServer, cloudRunReleaseStep, serverReleaseProgram } from "./release";

/** Commit-pinned official GitHub Actions (avoiding mutable tags; `# vX.Y.Z` for Dependabot & pin carry). */
export const GCP_WORKFLOW_ACTIONS = {
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
  auth: "google-github-actions/auth@7c6bc770dae815cd3e89ee6cdf493a5fab2cc093 # v3.0.0",
  setupGcloud:
    "google-github-actions/setup-gcloud@aa5489c8933f4cc7a4f7d45035b3b1440c9c10db # v3.0.1",
} as const;

export interface RenderGcpWorkflowInput {
  readonly appName: string;
  readonly environment: string;
  readonly workflowPath: string;
  readonly target: GcpTarget;
  readonly branch: string;
  /** The Dockerfile's path from the repository's root, when it isn't `Dockerfile`. */
  readonly dockerfile?: string;
  /** Values the image's build reads and a browser gets anyway, by name. */
  readonly buildArgs?: Readonly<Record<string, string>>;
  /** The app's health route, which a deploy to a Compute Engine server asks (default: `/health`). */
  readonly healthPath?: string;
  /** The app's variables whose values Secret Manager holds, by name. */
  readonly secretNames?: readonly string[];
  /** What a Compute Engine server runs beside the app's web process. */
  readonly processes?: ManagedCloudProcesses;
  /** Only for an app whose web process never runs twice (`app.single`, #623) on Compute Engine. */
  readonly stopGraceSeconds?: number;
  /** The app's enabled workers and scheduled jobs, on Cloud Run. */
  readonly workers?: readonly ManagedCloudWorker[];
  readonly jobs?: readonly ManagedCloudJob[];
  /** The app's domain. */
  readonly domain?: string;
  /** The app's plain settings, on Cloud Run. */
  readonly appEnv?: Readonly<Record<string, string>>;
  /** The GitHub variables the deploy signs in with, where they aren't the first app's prod's. */
  readonly wifProviderVar?: string;
  readonly deployServiceAccountVar?: string;
  readonly projectIdVar?: string;
  /** The app's release command, as the HCL's `release`. */
  readonly release?: ManagedCloudRelease;
}

/** `name`, once it can only be a GitHub variable's: anything else could end the expression. */
function variableName(name: string): string {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
    throw new GcpProviderError(
      "INVALID_INPUT",
      `${JSON.stringify(name)} can't be the name of a GitHub variable.`,
    );
  }
  return name;
}

/** The app's health route, once it can't leave the quotes of the server's command. */
function checkedHealthPath(healthPath = "/health"): string {
  if (!/^\/[\w.~!$&()*+,;=:@%/?-]*$/.test(healthPath)) {
    throw new GcpProviderError(
      "INVALID_INPUT",
      `The deploy can't ask the app's health route ${JSON.stringify(healthPath)}: it must start with a slash and hold no spaces, quotes or braces. Fix app.healthPath in opscrew/plan.yaml and try again.`,
    );
  }
  return healthPath;
}

function yamlString(value: string): string {
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")}"`;
}

/** One line of a step's `env`; `${{` in a value is the value's own text, not an expression. */
function envLine(name: string, value: string): string {
  return `\n          ${name}: ${yamlString(value).replaceAll("${{", "${{ '${{' }}")}`;
}

/** `entries` as one flag's value for gcloud, split at a text that no value has. */
function gcloudList(entries: readonly string[]): string {
  let separator = "@@";
  while (entries.some((entry) => `${entry}${separator}`.indexOf(separator) < entry.length)) {
    separator = `[${separator}]`;
  }
  return `^${separator}^${entries.join(separator)}`;
}

/** Each of the app's variables with its secret's id, by name. */
function secretIds(input: RenderGcpWorkflowInput): [name: string, id: string][] {
  return [...new Set(input.secretNames ?? [])].sort().map((name) => {
    if (!/^[A-Za-z_]\w*$/.test(name)) {
      throw new GcpProviderError(
        "INVALID_INPUT",
        `The environment variable name "${name}" can't name a variable: use letters, digits and underscores, not starting with a digit. Fix app.env in opscrew/plan.yaml and try again.`,
      );
    }
    return [name, gcpSecretId(input.appName, input.environment, name)];
  });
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
      .map(([name, value]) => envLine(name, value))
      .join(""),
    flags: `${file === undefined ? "" : ' -f "$DOCKERFILE"'}${args.map(([name]) => ` --build-arg ${name}`).join("")}`,
  };
}

export function renderGcpDeployWorkflow(input: RenderGcpWorkflowInput): ManagedCloudRenderedFile {
  const serviceName = gcpServiceName(input.appName, input.environment);
  const wifProviderVar = variableName(input.wifProviderVar ?? "GCP_WIF_PROVIDER");
  const serviceAccountVar = variableName(
    input.deployServiceAccountVar ?? "GCP_DEPLOY_SERVICE_ACCOUNT",
  );
  const projectIdVar = variableName(input.projectIdVar ?? "GCP_PROJECT_ID");
  const build = buildInputs(input);
  const processes = input.target.compute === "compute-engine" ? input.processes : undefined;
  const imageLines = processes?.imageLines ?? [];
  const secrets = secretIds(input);
  const settings = Object.entries(input.appEnv ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  // All of the app's settings each time, so one the plan no longer has goes.
  const variables = [
    settings.length === 0 ? "--clear-env-vars" : '--set-env-vars "$APP_SETTINGS"',
    secrets.length === 0 ? "--clear-secrets" : '--set-secrets "$APP_SECRETS"',
  ];
  const variableLines = [
    settings.length === 0
      ? ""
      : envLine("APP_SETTINGS", gcloudList(settings.map(([name, value]) => `${name}=${value}`))),
    // Names only: Cloud Run reads the values itself, with the app's own identity.
    secrets.length === 0
      ? ""
      : envLine("APP_SECRETS", secrets.map(([name, id]) => `${name}=${id}:latest`).join(",")),
  ].join("");
  const { release } = input;
  const program = deployProgram(processes, input.stopGraceSeconds !== undefined);
  // It needs no second sign-in: what google-github-actions/auth writes names GitHub's own address for
  // tokens, and gcloud asks there for a new one whenever Google's has ended.
  const releaseStep =
    release === undefined
      ? ""
      : cloudRunReleaseStep({
          release,
          job: gcpReleaseJobName(input.appName, input.environment),
          region: input.target.region,
          projectIdVar,
          secretNames: secrets.map(([name]) => name),
          variableLines,
        });
  const beside = processSteps(input, {
    appName: input.appName,
    environment: input.environment,
    env: `${envLine("SERVICE_NAME", serviceName)}${envLine("REGION", input.target.region)}
          PROJECT_ID: \${{ vars.${projectIdVar} }}`,
    plain: settings,
    secrets,
    // Behind the load balancer, the service's own address answers nobody.
    ...(input.target.components.edge?.service === "global-alb-cloud-cdn" && input.domain?.trim()
      ? { appUrl: `https://${input.domain.trim()}` }
      : {}),
    line: envLine,
  });
  /** A step that runs a program on the server. */
  const serverStep = (name: string, runs: string, flag = "") => `      - name: ${name}
        env:
          INSTANCE_NAME: ${yamlString(serviceName)}
          REGION: ${yamlString(input.target.region)}
          PROJECT_ID: \${{ vars.${projectIdVar} }}
          IMAGE_REF: \${{ steps.build.outputs.image }}
          HEALTH_PATH: ${yamlString(checkedHealthPath(input.healthPath))}
          # Names only: the server reads the values itself, with its own identity.
          APP_SECRETS: '${JSON.stringify(Object.fromEntries(secrets))}'
          PROGRAM: |
${runs
  .trimEnd()
  .split("\n")
  .map((line) => (line === "" ? "" : `            ${line}`))
  .join("\n")}
        run: |
          printf '%s\\n' "$PROGRAM" | gcloud compute ssh "$INSTANCE_NAME" --project "$PROJECT_ID" --zone "\${REGION}-a" --tunnel-through-iap${flag} --quiet --command "sudo python3 - '$IMAGE_REF' '$PROJECT_ID' '$APP_SECRETS' '$HEALTH_PATH'"`;
  // A deploy would start some of an app that `opscrew stop` stopped, and its release command would
  // run for an app that is off.
  const onServer = input.target.compute === "compute-engine";
  const stoppedStep = `      - name: End here when the app is stopped
        env:
          SERVICE_NAME: ${yamlString(serviceName)}
          REGION: ${yamlString(input.target.region)}
          PROJECT_ID: \${{ vars.${projectIdVar} }}
          OPSCREW_ENVIRONMENT: ${yamlString(input.environment)}
        run: |
          set -euo pipefail
${
  onServer
    ? `          state="$(gcloud compute instances describe "$SERVICE_NAME" --project "$PROJECT_ID" --zone "\${REGION}-a" --format "value(status)")"
          case "$state" in STOPPING | STOPPED | TERMINATED) off=true ;; *) off=false ;; esac`
    : `          token="$(gcloud auth print-access-token)"
          found="$(curl -fsS --retry 3 -H "Authorization: Bearer $token" "https://run.googleapis.com/v2/projects/$PROJECT_ID/locations/$REGION/services/$SERVICE_NAME")" || {
            echo "::error title=The app can't be deployed::Google Cloud doesn't show the Cloud Run service $SERVICE_NAME, as the line above says. When that is a 403, the deploy's login has no rights on it, or it is gone. Was a run of opscrew provision approved minutes ago? Then only run this workflow again some minutes later. Otherwise run opscrew provision, and merge the deploy workflow that it writes. Nothing was deployed."
            exit 1
          }
          off="$(python3 -c 'import json, sys; own = json.load(sys.stdin).get("scaling", {}); print("true" if own.get("scalingMode") == "MANUAL" and not own.get("manualInstanceCount") else "false")' <<< "$found")"`
}
          if [ "$off" = true ]; then
            echo "::error title=The app is stopped::Nothing was deployed. Start the app with npx opscrew start (its environment is $OPSCREW_ENVIRONMENT), then run this workflow again."
            exit 1
          fi

`;
  const deployStep = onServer
    ? [
        ...(release === undefined
          ? []
          : [
              serverStep(
                "Run the release command (app.releaseCommand) on the server",
                serverReleaseProgram(program, release),
                // Google's tunnel ends after an hour in which nothing is sent, and what runs there
                // can be silent for longer.
                ' --ssh-flag="-o ServerAliveInterval=30"',
              ),
            ]),
        serverStep(
          "Deploy container revision to Compute Engine via IAP SSH",
          release === undefined ? program : aloneOnServer(program),
        ),
      ].join("\n\n")
    : `${beside.check}${releaseStep}      - name: Deploy container revision to Google Cloud Run
        env:
          SERVICE_NAME: ${yamlString(serviceName)}
          REGION: ${yamlString(input.target.region)}
          IMAGE_REF: \${{ steps.build.outputs.image }}${variableLines}
        run: |
          set -o pipefail
          gcloud run deploy "$SERVICE_NAME" \\
            --region "$REGION" \\
            --image "$IMAGE_REF" \\
${variables.map((flag) => `            ${flag} \\\n`).join("")}            --quiet 2>&1 | tee "$RUNNER_TEMP/opscrew-deploy" || {
            if grep -qE "PERMISSION_DENIED|does not have permission" "$RUNNER_TEMP/opscrew-deploy"; then
              echo "::error title=The deploy has no rights::The deploy's login may not do what Google Cloud names above, on the Cloud Run service $SERVICE_NAME or the login that the app runs as. Was a run of opscrew provision approved minutes ago? Then only run this workflow again some minutes later. Otherwise run opscrew provision, and merge the deploy workflow that it writes."
            fi
            exit 1
          }${beside.deploy}`;

  const content = `# Generated by OpsCrew (@opscrew/provider-gcp, Feature 039)
# Keyless Workload Identity Federation: zero static Service Account JSON keys stored in GitHub.
name: ${yamlString(`Deploy ${input.appName} (${input.environment}) to Google Cloud`)}

on:
  push:
    branches:
      - ${yamlString(input.branch)}
  workflow_dispatch:

permissions:
  id-token: write
  contents: read

concurrency:
  group: ${yamlString(`opscrew-gcp-${input.appName}-${input.environment}`)}
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: ${yamlString(input.environment)}
    steps:
      - name: Checkout repository
        uses: ${GCP_WORKFLOW_ACTIONS.checkout}

      - name: Authenticate to Google Cloud via Workload Identity Federation (keyless)
        uses: ${GCP_WORKFLOW_ACTIONS.auth}
        with:
          workload_identity_provider: \${{ vars.${wifProviderVar} }}
          service_account: \${{ vars.${serviceAccountVar} }}

      - name: Set up Cloud SDK
        uses: ${GCP_WORKFLOW_ACTIONS.setupGcloud}

      - name: Configure Docker for Google Artifact Registry
        env:
          REGION: ${yamlString(input.target.region)}
        run: |
          gcloud auth configure-docker "\${REGION}-docker.pkg.dev" --quiet

      - name: Build and push container image to Artifact Registry
        id: build
        env:
          REGION: ${yamlString(input.target.region)}
          PROJECT_ID: \${{ vars.${projectIdVar} }}
          REPO_NAME: ${yamlString(serviceName)}
          SERVICE_NAME: ${yamlString(serviceName)}${build.env}
        run: |
          IMAGE_TAG="\${REGION}-docker.pkg.dev/\${PROJECT_ID}/\${REPO_NAME}/\${SERVICE_NAME}:\${{ github.sha }}"
          docker build${build.flags} -t "$IMAGE_TAG" .${
            imageLines.length === 0
              ? ""
              : `
          # What starts the app's scheduled jobs goes on top of its image.
          docker build -t "$IMAGE_TAG" - <<EOF
          FROM $IMAGE_TAG
${imageLines.map((line) => `          ${line}`).join("\n")}
          EOF`
          }
          docker push "$IMAGE_TAG"
          echo "image=$IMAGE_TAG" >> "$GITHUB_OUTPUT"

${stoppedStep}${deployStep}
`;

  return {
    path: input.workflowPath,
    content,
    kind: "workflow",
  };
}
