/**
 * Keyless GitHub Actions OIDC deploy workflow renderer for Microsoft Azure (Feature 038, T3803).
 *
 * Uses `azure/login` with Federated Identity Credentials (`id-token: write`, ZERO stored client
 * secrets) and pins the job's GitHub `environment:` to match `azurerm_federated_identity_credential`'s
 * `subject = "repo:<owner>/<repo>:environment:<env>"`.
 *
 * Each deploy pushes the image to the app's own registry and gives the app its settings (issue
 * #540): its variables as references to their secrets in the Key Vault, never a value. The run is
 * green only once the new version answers.
 */
import type { ManagedCloudRenderedFile } from "@opscrew/contracts";
import type { AzureTarget } from "@opscrew/plan-schema";
import {
  azureAppResourceName,
  azureResourceGroupName,
  azureRuntimeIdentityName,
  azureServerAddressName,
  azureUniqueNames,
} from "./connector";
import { serverDeployScript } from "./server";
import { azureSecretReferences, hasOwnRegistry } from "./services";

/** Commit-pinned official GitHub Actions (avoiding mutable tags; `# vX.Y.Z` for Dependabot & pin carry). */
export const AZURE_WORKFLOW_ACTIONS = {
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
  login: "docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550 # v4.8.0",
  azureLogin: "azure/login@a641126d1b8aa4d1fa005f4f92df94a3a4c4c906 # v3.1.0",
} as const;

export interface RenderAzureWorkflowInput {
  readonly appName: string;
  readonly environment: string;
  readonly workflowPath: string;
  readonly target: AzureTarget;
  readonly branch: string;
  /** The app's domain, which a virtual machine's own web server answers. */
  readonly domain?: string;
  readonly clientIdVar?: string;
  readonly tenantIdVar?: string;
  readonly subscriptionIdVar?: string;
  /** The Dockerfile's path from the repository's root, when it isn't `Dockerfile`. */
  readonly dockerfile?: string;
  /** Values the image's build reads and a browser gets anyway, by name. */
  readonly buildArgs?: Readonly<Record<string, string>>;
  /** The app's port in its container. */
  readonly containerPort?: number;
  /** The app's health route, which the new version has to answer at. */
  readonly healthPath?: string;
  /** The app's variables whose values the Key Vault has. */
  readonly secretNames?: readonly string[];
  /** The app's plain settings, for Container Apps. */
  readonly appEnv?: Readonly<Record<string, string>>;
}

/** Escapes a scalar for safe inclusion inside YAML double quotes. */
function yamlString(value: string): string {
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")}"`;
}

/** `value` for a step's `env`, where `${{` is the value's own text, not an expression of GitHub's. */
const literal = (value: string) => yamlString(value).replaceAll("${{", "${{ '${{' }}");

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
      .map(([name, value]) => `\n          ${name}: ${literal(value)}`)
      .join(""),
    flags: `${file === undefined ? "" : ' -f "$DOCKERFILE"'}${args.map(([name]) => ` --build-arg ${name}`).join("")}`,
  };
}

/** Validates a GitHub Actions variable identifier so untrusted text cannot break `${{ vars.* }}`. */
function safeVarName(name: string, fallback: string): string {
  return /^[A-Z][A-Z0-9_]*$/.test(name) ? name : fallback;
}

/** A shell command over several lines, one argument of `args` on each. */
const command = (start: string, args: readonly string[]) =>
  [start, ...args.map((arg) => `            ${arg}`)].join(" \\\n");

export function renderAzureDeployWorkflow(
  input: RenderAzureWorkflowInput,
): ManagedCloudRenderedFile {
  const clientIdVar = safeVarName(input.clientIdVar ?? "AZURE_CLIENT_ID", "AZURE_CLIENT_ID");
  const tenantIdVar = safeVarName(input.tenantIdVar ?? "AZURE_TENANT_ID", "AZURE_TENANT_ID");
  const subscriptionIdVar = safeVarName(
    input.subscriptionIdVar ?? "AZURE_SUBSCRIPTION_ID",
    "AZURE_SUBSCRIPTION_ID",
  );
  const build = buildInputs(input);
  const rgName = azureResourceGroupName(input.appName, input.environment);
  const appResourceName = azureAppResourceName(input.appName, input.environment);

  const names = azureUniqueNames(
    input.appName,
    input.environment,
    "${{ steps.names.outputs.unique }}",
  );
  const registryServer = `${names.registry}.azurecr.io`;

  const ownRegistry = hasOwnRegistry(input.target);
  const references = azureSecretReferences(input.secretNames ?? []);
  const plain = Object.entries({
    ...(input.containerPort === undefined ? {} : { PORT: String(input.containerPort) }),
    ...input.appEnv,
  }).sort(([a], [b]) => (a < b ? -1 : 1));
  const runtimeIdentity = `/subscriptions/\${{ vars.${subscriptionIdVar} }}/resourceGroups/${rgName}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${azureRuntimeIdentityName(input.appName, input.environment)}`;
  const healthPath = input.healthPath ?? "/health";
  const vaultEnv =
    references.length === 0
      ? ""
      : `
          VAULT_URL: ${yamlString(`https://${names.vault}.vault.azure.net`)}`;

  let deployStep: string;
  if (input.target.compute === "app-service") {
    const settings = [
      ...(input.containerPort === undefined
        ? []
        : [`"PORT=${input.containerPort}"`, `"WEBSITES_PORT=${input.containerPort}"`]),
      ...(ownRegistry ? ['"DOCKER_REGISTRY_SERVER_URL=https://$REGISTRY"'] : []),
      ...references.map(
        ({ variable, vaultName }) =>
          `"${variable}=@Microsoft.KeyVault(SecretUri=$VAULT_URL/secrets/${vaultName})"`,
      ),
      '"OPSCREW_DEPLOY=$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"',
    ];
    deployStep = `      - name: Deploy the image and the app's settings to Azure App Service
        env:
          RG_NAME: ${yamlString(rgName)}
          WEBAPP_NAME: ${yamlString(names.webApp)}
          HEALTH_PATH: ${literal(healthPath)}
          IMAGE_REF: \${{ steps.build.outputs.image }}${
            ownRegistry
              ? `
          REGISTRY: ${yamlString(registryServer)}`
              : ""
          }${vaultEnv}
        run: |
          set -euo pipefail
          # Azure keeps the secrets it read for a day, and reads them again when a setting changes:
          # the last one is another on every run.
${command("          az webapp config appsettings set", [
  '--resource-group "$RG_NAME"',
  '--name "$WEBAPP_NAME"',
  "--output none",
  "--settings",
  ...settings,
])}
          az webapp config container set \\
            --resource-group "$RG_NAME" \\
            --name "$WEBAPP_NAME" \\
            --output none \\
            --container-image-name "$IMAGE_REF"
          host=$(az webapp show --resource-group "$RG_NAME" --name "$WEBAPP_NAME" --query defaultHostName --output tsv)
          # Any answer of the app's own counts, also "not found" or "sign in first". Azure answers for
          # an app that is stopped or doesn't start.
          answers() {
            : >"$RUNNER_TEMP/answer"
            status=$(curl --silent --globoff --max-time 10 --output "$RUNNER_TEMP/answer" --write-out '%{http_code}' "https://$host$HEALTH_PATH" || true)
            [ "\${status:-0}" -ge 200 ] && [ "$status" -lt 500 ] && ! grep -qi "web app is stopped" "$RUNNER_TEMP/answer"
          }
          # Azure lets the old version answer while the new one starts, and says nowhere which of them
          # did. So the old one stops first: an answer after that is the new one's.
          az webapp stop --resource-group "$RG_NAME" --name "$WEBAPP_NAME"
          for _ in $(seq 24); do
            answers || break
            sleep 5
          done
          az webapp start --resource-group "$RG_NAME" --name "$WEBAPP_NAME"
          in_a_row=0
          for _ in $(seq 45); do
            if answers; then in_a_row=$((in_a_row + 1)); else in_a_row=0; fi
            if [ "$in_a_row" -ge 2 ]; then exit 0; fi
            sleep 10
          done
          echo "::error::The new version didn't answer at https://$host$HEALTH_PATH in about ten minutes (the last status was $status). The old version is stopped, so the app is down until a deploy works. What the app says: az webapp log tail --resource-group $RG_NAME --name $WEBAPP_NAME, or its Log stream in the Azure portal."
          exit 1`;
  } else if (input.target.compute === "vm-compose") {
    const given = [
      ["OPSCREW_DEPLOY", "$deploy"],
      ["OPSCREW_IMAGE", "$IMAGE_REF"],
      ["OPSCREW_SITES", input.domain === undefined ? "$server_name" : "$server_name, $DOMAIN"],
      ["OPSCREW_IDENTITY", "$APP_IDENTITY"],
      ...(references.length === 0 ? [] : [["OPSCREW_VAULT", "$VAULT_URL"]]),
      ...(ownRegistry
        ? [
            ["OPSCREW_REGISTRY", "$REGISTRY"],
            ["OPSCREW_TENANT", "$TENANT_ID"],
          ]
        : []),
    ];
    const script = serverDeployScript(input.containerPort ?? 3000, healthPath, references)
      .split("\n")
      .map((line) => (line === "" ? "" : `          ${line}`))
      .join("\n");
    deployStep = `      - name: Deploy the image to the app's server, which reads the app's values itself
        env:
          RG_NAME: ${yamlString(rgName)}
          VM_NAME: ${yamlString(appResourceName)}
          ADDRESS_NAME: ${yamlString(azureServerAddressName(input.appName, input.environment))}
          IMAGE_REF: \${{ steps.build.outputs.image }}
          APP_IDENTITY: ${yamlString(runtimeIdentity)}${
            input.domain === undefined
              ? ""
              : `
          DOMAIN: ${yamlString(input.domain)}`
          }${
            ownRegistry
              ? `
          REGISTRY: ${yamlString(registryServer)}
          TENANT_ID: \${{ vars.${tenantIdVar} }}`
              : ""
          }${vaultEnv}
        run: |
          set -euo pipefail
          deploy="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
          server_name=$(az network public-ip show --resource-group "$RG_NAME" --name "$ADDRESS_NAME" --query dnsSettings.fqdn --output tsv)
          {
${given.map(([name, value]) => `            printf "export %s='%s'\\n" ${name} "${value}"`).join("\n")}
            cat <<'OPSCREW_SERVER'
${script}
          OPSCREW_SERVER
          } >"$RUNNER_TEMP/opscrew-server.sh"
          said=$(az vm run-command invoke \\
            --resource-group "$RG_NAME" \\
            --name "$VM_NAME" \\
            --command-id RunShellScript \\
            --query "value[0].message" \\
            --output tsv \\
            --scripts "@$RUNNER_TEMP/opscrew-server.sh")
          printf '%s\\n' "$said"
          # Azure reports a script that failed as a success, so the script says so once the app runs.
          case "$said" in
            *"opscrew-ready $deploy"*) ;;
            *) echo "::error::The deploy to the server failed. Its messages above say why, and whether the old version still runs."; exit 1 ;;
          esac`;
  } else {
    // Each value in the step's environment under a name of its own, so none is read by the shell.
    const plainEnv = plain
      .map(([, value], index) => `\n          SETTING_${index + 1}: ${literal(value)}`)
      .join("");
    const setSecrets =
      references.length === 0
        ? ""
        : `${command("          az containerapp secret set", [
            '--resource-group "$RG_NAME"',
            '--name "$CONTAINER_APP"',
            "--output none",
            "--secrets",
            ...references.map(
              ({ vaultName, appName }) =>
                `"${appName}=keyvaultref:$VAULT_URL/secrets/${vaultName},identityref:$APP_IDENTITY"`,
            ),
          ])}
`;
    deployStep = `      - name: Deploy the image and the app's settings to Azure Container Apps
        env:
          RG_NAME: ${yamlString(rgName)}
          CONTAINER_APP: ${yamlString(appResourceName)}
          IMAGE_REF: \${{ steps.build.outputs.image }}${vaultEnv}${
            references.length === 0
              ? ""
              : `
          APP_IDENTITY: ${yamlString(runtimeIdentity)}`
          }${plainEnv}
        run: |
          set -euo pipefail
          # The app's newest version, and the newest that Azure found ready.
          versions() {
            az containerapp show --resource-group "$RG_NAME" --name "$CONTAINER_APP" --output tsv \\
              --query "join(' ', [properties.latestRevisionName || '', properties.latestReadyRevisionName || ''])"
          }
          found=$(versions)
          read -r before _ <<<"$found"
${setSecrets}          # The last variable makes a copy of its own of every run, so one started again reads the
          # secrets again.
${command("          az containerapp update", [
  '--resource-group "$RG_NAME"',
  '--name "$CONTAINER_APP"',
  "--output none",
  '--image "$IMAGE_REF"',
  "--replace-env-vars",
  ...plain.map(([name], index) => `"${name}=$SETTING_${index + 1}"`),
  ...references.map(({ variable, appName }) => `"${variable}=secretref:${appName}"`),
  '"OPSCREW_DEPLOY=$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"',
])}
          # Azure takes the update before the new version runs, and keeps the old one if it never does.
          for _ in $(seq 60); do
            found=$(versions || true)
            read -r latest ready <<<"$found"
            if [ -n "$latest" ] && [ "$latest" != "$before" ] && [ "$latest" = "$ready" ]; then exit 0; fi
            sleep 10
          done
          why=$(az containerapp revision show --resource-group "$RG_NAME" --name "$CONTAINER_APP" --revision "$latest" --output tsv \\
            --query "join(' ', [properties.runningState || '', properties.runningStateDetails || '', properties.provisioningError || ''])" | tr '\\n' ' ' || true)
          echo "::error::The new version, $latest, didn't get ready in ten minutes, so the old version goes on serving. Azure says of it: \${why:-nothing}. What the app says: az containerapp logs show --resource-group $RG_NAME --name $CONTAINER_APP --revision $latest, or its Log stream in the Azure portal."
          exit 1`;
  }

  const signIn = `      - name: Authenticate to Azure via GitHub OIDC (keyless)
        uses: ${AZURE_WORKFLOW_ACTIONS.azureLogin}
        with:
          client-id: \${{ vars.${clientIdVar} }}
          tenant-id: \${{ vars.${tenantIdVar} }}
          subscription-id: \${{ vars.${subscriptionIdVar} }}
`;
  const unique = `      # The part of the app's names that no two Azure customers can share, as the infrastructure has it.
      - name: Work out the app's names at Azure
        id: names
        env:
          SUBSCRIPTION_ID: \${{ vars.${subscriptionIdVar} }}
          APP: ${yamlString(`${input.appName}/${input.environment}`)}
        run: |
          set -euo pipefail
          subscription=$(printf '%s' "$SUBSCRIPTION_ID" | tr '[:upper:]' '[:lower:]')
          unique=$(printf '%s' "$subscription/$APP" | sha256sum | cut -c1-8)
          echo "unique=$unique" >> "$GITHUB_OUTPUT"
`;
  const registry = ownRegistry
    ? `${signIn}
      - name: Sign in to the app's own container registry
        env:
          REGISTRY_NAME: ${yamlString(names.registry)}
        run: az acr login --name "$REGISTRY_NAME"
`
    : `      - name: Log in to GitHub Container Registry
        uses: ${AZURE_WORKFLOW_ACTIONS.login}
        with:
          registry: ghcr.io
          username: \${{ github.actor }}
          password: \${{ secrets.GITHUB_TOKEN }}
`;
  const imageName = ownRegistry
    ? `${registryServer}/${input.appName}`
    : `ghcr.io/\${{ github.repository }}`;

  const content = `# Generated by OpsCrew (@opscrew/provider-azure, Feature 038)
# Keyless OIDC deployment: zero static Azure client secrets stored in GitHub.
name: ${yamlString(`Deploy ${input.appName} (${input.environment}) to Azure`)}

on:
  push:
    branches:
      - ${yamlString(input.branch)}
  workflow_dispatch:

permissions:
  id-token: write
  contents: read${ownRegistry ? "" : "\n  packages: write"}

concurrency:
  group: ${yamlString(`opscrew-azure-${input.appName}-${input.environment}`)}
  cancel-in-progress: false

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: ${yamlString(input.environment)}
    steps:
      - name: Checkout repository
        uses: ${AZURE_WORKFLOW_ACTIONS.checkout}

${unique}
${registry}
      - name: Build and push container image
        id: build
        env:
          IMAGE_NAME: ${imageName}${build.env}
        run: |
          IMAGE_LOWER=$(echo "$IMAGE_NAME" | tr '[:upper:]' '[:lower:]')
          IMAGE_TAG="$IMAGE_LOWER:\${{ github.sha }}"
          docker build${build.flags} -t "$IMAGE_TAG" .
          docker push "$IMAGE_TAG"
          echo "image=$IMAGE_TAG" >> "$GITHUB_OUTPUT"

${
  ownRegistry
    ? ""
    : `${signIn}
`
}${deployStep}
`;

  return {
    path: input.workflowPath,
    content,
    kind: "workflow",
  };
}
