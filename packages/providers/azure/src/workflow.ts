/**
 * Keyless GitHub Actions OIDC deploy workflow renderer for Microsoft Azure (Feature 038, T3803).
 *
 * Uses `azure/login` with Federated Identity Credentials (`id-token: write`, ZERO stored client
 * secrets) and pins the job's GitHub `environment:` to match `azurerm_federated_identity_credential`'s
 * `subject = "repo:<owner>/<repo>:environment:<env>"`, with GitHub's numeric ids where it has them.
 *
 * Each deploy pushes the image to the app's own registry and gives the app its settings (issue
 * #540): its variables as references to their secrets in the Key Vault, never a value. The run is
 * green only once the new version answers. When it doesn't, the version before it goes back.
 */
import type {
  ManagedCloudProcesses,
  ManagedCloudRelease,
  ManagedCloudRenderedFile,
} from "@opscrew/contracts";
import type { AzureTarget } from "@opscrew/plan-schema";
import { APPS_VERSION, SHUT_DOWN } from "./app-stop";
import {
  AzureProviderError,
  azureAppResourceName,
  azureLogWorkspaceName,
  azureResourceGroupName,
  azureRuntimeIdentityName,
  azureServerAddressName,
  azureUniqueNames,
  CONTAINER_APPS_API_VERSION,
} from "./connector";
import { type AzureProcesses, processSteps } from "./processes";
import {
  azureReleaseJobName,
  blockEnv,
  jobReleaseSteps,
  requireAzureRelease,
  serverReleaseStep,
} from "./release";
import { serverDeployScript } from "./server";
import { azureSecretReferences, hasOwnRegistry } from "./services";

/** Commit-pinned official GitHub Actions (avoiding mutable tags; `# vX.Y.Z` for Dependabot & pin carry). */
export const AZURE_WORKFLOW_ACTIONS = {
  checkout: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
  login: "docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550 # v4.8.0",
  azureLogin: "azure/login@dd104cccd42cbd608de2c6d3d0c5822097a29b4e # v3.1.1",
} as const;

export interface RenderAzureWorkflowInput {
  readonly appName: string;
  readonly environment: string;
  readonly workflowPath: string;
  readonly target: AzureTarget;
  readonly branch: string;
  /** The app's domain, which a virtual machine's own web server answers. */
  readonly domain?: string;
  /** The GitHub variables the deploy signs in with, where they aren't the first app's prod's. */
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
  /** What the app's own server runs beside its web process. */
  readonly processes?: ManagedCloudProcesses;
  /** The app's enabled workers and scheduled jobs, which Container Apps runs beside the app. */
  readonly workers?: AzureProcesses["workers"];
  readonly jobs?: AzureProcesses["jobs"];
  /** The app's plain settings, for Container Apps. */
  readonly appEnv?: Readonly<Record<string, string>>;
  /** The web container's stop grace on `vm-compose` (`app.single`, #623). */
  readonly stopGraceSeconds?: number;
  /** The app's release command, as the HCL's `release`. */
  readonly release?: ManagedCloudRelease;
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

/** `name`, once it can only be a GitHub variable's: anything else could end the expression. */
function variableName(name: string): string {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `${JSON.stringify(name)} can't be the name of a GitHub variable.`,
    );
  }
  return name;
}

/** A shell command over several lines, one argument of `args` on each. */
const command = (start: string, args: readonly string[]) =>
  [start, ...args.map((arg) => `            ${arg}`)].join(" \\\n");

const WEBAPP_LOGS =
  "What the app wrote: npx opscrew logs, or the web app's Log stream in the Azure portal.";
const CONTAINER_APP_LOGS =
  "What the app wrote: npx opscrew logs, az containerapp logs show --resource-group $RG_NAME --name $CONTAINER_APP --revision $latest, or its Log stream in the Azure portal.";

/** Whether the web app stops, and whether it starts, for both steps that ask. */
const WEBAPP_FUNCTIONS = `          host=$(az webapp show --resource-group "$RG_NAME" --name "$WEBAPP_NAME" --query defaultHostName --output tsv)
          # Any answer of the app's own counts, also "not found" or "sign in first". Azure answers for
          # an app that is stopped or doesn't start.
          answers() {
            : >"$RUNNER_TEMP/answer"
            status=$(curl --silent --globoff --max-time 10 --output "$RUNNER_TEMP/answer" --write-out '%{http_code}' "https://$host$HEALTH_PATH" || true)
            [ "\${status:-0}" -ge 200 ] && [ "$status" -lt 500 ] && ! grep -qi "web app is stopped" "$RUNNER_TEMP/answer"
          }
          stops() {
            for _ in $(seq 24); do
              if ! answers; then return 0; fi
              sleep 5 &
              wait "$!"
            done
            return 1
          }
          starts() {
            in_a_row=0
            for _ in $(seq 45); do
              if answers; then in_a_row=$((in_a_row + 1)); else in_a_row=0; fi
              if [ "$in_a_row" -ge 2 ]; then return 0; fi
              sleep 10
            done
            return 1
          }`;

/** Whether a new version of the Container App is ready, and whether it answers, for both steps. */
const CONTAINER_APP_FUNCTIONS = `          latest="" ready="" address="" state=""
          # The app's newest version, the newest that Azure found ready, the newest one's own address,
          # and whether Azure is still at work on the app.
          look() {
            found=$(az containerapp show --resource-group "$RG_NAME" --name "$CONTAINER_APP" --output tsv \\
              --query "join('|', [properties.latestRevisionName || '', properties.latestReadyRevisionName || '', properties.latestRevisionFqdn || '', properties.provisioningState || ''])") || return 1
            IFS='|' read -r latest ready address state <<<"$found"
          }
          gets_ready() {
            for _ in $(seq 60); do
              look || true
              if [ -n "$latest" ] && [ "$latest" != "$before" ] && [ "$latest" = "$ready" ]; then return 0; fi
              sleep 10
            done
            return 1
          }
          # Twice in a row, at the address that only this version has. That also wakes one that sleeps.
          # Any answer below 500 counts, also "not found" or "sign in first", but none of Azure's own.
          answers() {
            in_a_row=0
            for _ in $(seq 12); do
              : >"$RUNNER_TEMP/answer"
              status=$(curl --silent --globoff --max-time 30 --output "$RUNNER_TEMP/answer" --write-out '%{http_code}' "https://$address$HEALTH_PATH" || true)
              if [ "\${status:-0}" -ge 200 ] && [ "$status" -lt 500 ] && ! grep -qi "container app is stopped or does not exist" "$RUNNER_TEMP/answer"; then
                in_a_row=$((in_a_row + 1))
              else
                in_a_row=0
              fi
              if [ "$in_a_row" -ge 2 ]; then return 0; fi
              sleep 10
            done
            return 1
          }`;

export function renderAzureDeployWorkflow(
  input: RenderAzureWorkflowInput,
): ManagedCloudRenderedFile {
  requireAzureRelease(input.target, input.release);
  const clientIdVar = variableName(input.clientIdVar ?? "AZURE_CLIENT_ID");
  const tenantIdVar = variableName(input.tenantIdVar ?? "AZURE_TENANT_ID");
  const subscriptionIdVar = variableName(input.subscriptionIdVar ?? "AZURE_SUBSCRIPTION_ID");
  const build = buildInputs(input);
  const processes = input.target.compute === "vm-compose" ? input.processes : undefined;
  const imageLines = processes?.imageLines ?? [];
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
  const group = `/subscriptions/\${{ vars.${subscriptionIdVar} }}/resourceGroups/${rgName}`;
  const runtimeIdentity = `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${azureRuntimeIdentityName(input.appName, input.environment)}`;
  const healthPath = input.healthPath ?? "/health";
  const vaultUrl = `https://${names.vault}.vault.azure.net`;
  const vaultEnv =
    references.length === 0
      ? ""
      : `
          VAULT_URL: ${yamlString(vaultUrl)}`;

  const signInStep = (name: string, when = "") => `      - name: ${name}${when}
        uses: ${AZURE_WORKFLOW_ACTIONS.azureLogin}
        with:
          client-id: \${{ vars.${clientIdVar} }}
          tenant-id: \${{ vars.${tenantIdVar} }}
          subscription-id: \${{ vars.${subscriptionIdVar} }}
`;
  const signIn = signInStep("Authenticate to Azure via GitHub OIDC (keyless)");
  // A sign-in can end after an hour, and the release command and the wait for an earlier one can
  // take more than that. A cancelled job has five minutes left, and there the sign-in from right
  // before the deploy is still good.
  const signInAgain = signInStep("Sign in to Azure again");
  const released = input.release !== undefined;
  const hasProcesses = (input.workers?.length ?? 0) + (input.jobs?.length ?? 0) > 0;
  const deployId = released ? "        id: deploy\n" : "";
  const signInToPutBack = released
    ? `${signInStep(
        "Sign in to Azure again",
        // With workers and jobs, a later step than the app's can fail too.
        hasProcesses
          ? "\n        if: ${{ failure() && steps.deploy.outcome != 'skipped' }}"
          : "\n        if: ${{ failure() && steps.deploy.outcome == 'failure' }}",
      )}
`
    : "";

  let deployStep: string;
  /** Before the release command too: it may change the database. */
  let checkStep = "";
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
    const env = `          RG_NAME: ${yamlString(rgName)}
          WEBAPP_NAME: ${yamlString(names.webApp)}
          HEALTH_PATH: ${literal(healthPath)}`;
    deployStep = `      - name: Deploy the image and the app's settings to Azure App Service
${deployId}        env:
${env}
          IMAGE_REF: \${{ steps.build.outputs.image }}${
            ownRegistry
              ? `
          REGISTRY: ${yamlString(registryServer)}`
              : ""
          }${vaultEnv}
        run: |
          set -euo pipefail
          # What runs now, for the step that puts it back. The settings have no secret, only where the
          # vault has it. Nothing is changed before the image is written down.
          az webapp config appsettings list --resource-group "$RG_NAME" --name "$WEBAPP_NAME" --query "[].name" --output tsv >"$RUNNER_TEMP/opscrew-names"
          az webapp config appsettings list --resource-group "$RG_NAME" --name "$WEBAPP_NAME" --output json >"$RUNNER_TEMP/opscrew-settings.json"
          image=$(az webapp config show --resource-group "$RG_NAME" --name "$WEBAPP_NAME" --query linuxFxVersion --output tsv)
          case "$image" in
            # What Azure shows until the first deploy is no version of the app.
            *"|mcr.microsoft.com/"*) image="" ;;
          esac
          printf '%s' "\${image#*|}" >"$RUNNER_TEMP/opscrew-image"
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
${WEBAPP_FUNCTIONS}
          # Azure lets the old version answer while the new one starts, and says nowhere which of them
          # did. So the old one stops first: an answer after that is the new one's.
          az webapp stop --resource-group "$RG_NAME" --name "$WEBAPP_NAME"
          if ! stops; then
            echo "::error title=The old version didn't stop::It still answered $HEALTH_PATH with $status two minutes after Azure was told to stop it, so this run can't tell the new version from it. Run this workflow again."
            exit 1
          fi
          az webapp start --resource-group "$RG_NAME" --name "$WEBAPP_NAME"
          if ! starts; then
            echo "::error title=The new version didn't start::It didn't answer $HEALTH_PATH in about ten minutes: the last answer was with $status. ${WEBAPP_LOGS}"
            exit 1
          fi

${signInToPutBack}      # Also when somebody cancels the run: the app is stopped for a part of it.
      - name: Put the version before it back
        if: \${{ failure() || cancelled() }}
        env:
${env}
        run: |
          set -euo pipefail
          # Without it, the run changed nothing.
          if [ ! -e "$RUNNER_TEMP/opscrew-image" ]; then exit 0; fi
          image=$(cat "$RUNNER_TEMP/opscrew-image")
          failed="The version before it, $image, couldn't be put back"
          doing="read its settings"
          # However this step ends before the app is started, a cancelled run included, it is started.
          undone() {
            trap - EXIT
            trap '' INT TERM
            # What Azure was being asked ends first: a stop that got there after the start would win.
            # $! is it from the moment it runs; a name of this script's would come a command later.
            if [ "$asking" = true ] && [ -n "\${!:-}" ]; then
              kill -KILL -- "-$!" 2>/dev/null || true
              wait "$!" 2>/dev/null || true
            fi
            az webapp start --resource-group "$RG_NAME" --name "$WEBAPP_NAME" || true
            echo "::error title=The app may be down::$failed: Azure refused, or the run was cancelled, when it was to $doing. The app may be down until a deploy works. Revert the commit and push, or run this workflow again if you cancelled it."
            exit 1
          }
          asking=false
          trap undone EXIT INT TERM
          # In the background, so a cancelled run doesn't wait for Azure before the app is started, and
          # in a group of its own (set -m), so all of it can be ended: az starts another program.
          ask() {
            asking=true
            set -m
            az "$@" &
            set +m
            wait "$!"
            asking=false
          }
          if [ -z "$image" ]; then
            failed="No version ran before it, and the app wasn't started" doing="start the app"
            ask webapp start --resource-group "$RG_NAME" --name "$WEBAPP_NAME"
            trap - EXIT INT TERM
            echo "::error title=No version ran before it::There is nothing to put back. The app may be down until a deploy works."
            exit 0
          fi
          # The settings that only the new version has.
          names=$(az webapp config appsettings list --resource-group "$RG_NAME" --name "$WEBAPP_NAME" --query "[].name" --output tsv)
          added=()
          while IFS= read -r name; do
            if [ -n "$name" ] && ! grep -qxF -- "$name" "$RUNNER_TEMP/opscrew-names"; then added+=("$name"); fi
          done <<<"$names"
          doing="stop the app"
          ask webapp stop --resource-group "$RG_NAME" --name "$WEBAPP_NAME"
          doing="give the app its settings back"
          if [ "\${#added[@]}" -gt 0 ]; then
            ask webapp config appsettings delete \\
              --resource-group "$RG_NAME" \\
              --name "$WEBAPP_NAME" \\
              --output none \\
              --setting-names "\${added[@]}"
          fi
          # Somebody may have put a value there by hand, so what Azure says of them isn't shown.
          ask webapp config appsettings set \\
            --resource-group "$RG_NAME" \\
            --name "$WEBAPP_NAME" \\
            --output none \\
            --settings "@$RUNNER_TEMP/opscrew-settings.json" 2>/dev/null
          doing="give the app its image back"
          ask webapp config container set \\
            --resource-group "$RG_NAME" \\
            --name "$WEBAPP_NAME" \\
            --output none \\
            --container-image-name "$image"
${WEBAPP_FUNCTIONS}
          doing="start the app"
          stops || true
          ask webapp start --resource-group "$RG_NAME" --name "$WEBAPP_NAME"
          trap - EXIT INT TERM
          if starts; then
            echo "::notice title=The version before it runs again::$image, with its settings. What the new version changed in the database stays."
          else
            echo "::error title=The app is down::The version before it, $image, doesn't answer $HEALTH_PATH either: the last answer was with $status. The app is down until a deploy works. ${WEBAPP_LOGS}"
          fi`;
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
    const server = serverDeployScript(
      input.containerPort ?? 3000,
      healthPath,
      references,
      processes,
      input.stopGraceSeconds,
    );
    const env = `          RG_NAME: ${yamlString(rgName)}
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
          }${vaultEnv}`;
    const releaseStep =
      input.release === undefined
        ? ""
        : `      # The sign-in to Azure can end after an hour, and the image's build can take most of it.
${signInAgain}
${serverReleaseStep({ release: input.release, script: server, env, given })}${signInAgain}
`;
    deployStep = `${releaseStep}      - name: Deploy the image to the app's server, which reads the app's values itself
        env:
${env}
          # Here and not in the step's own script, for which GitHub takes at most 21000 characters.
${blockEnv("SERVER_SCRIPT", server)}
        run: |
          set -euo pipefail
          deploy="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
          server_name=$(az network public-ip show --resource-group "$RG_NAME" --name "$ADDRESS_NAME" --query dnsSettings.fqdn --output tsv)
          {
${given.map(([name, value]) => `            printf "export %s='%s'\\n" ${name} "${value}"`).join("\n")}
            printf '%s' "$SERVER_SCRIPT"
          } >"$RUNNER_TEMP/opscrew-server.sh"
          # Azure runs one script on a server at a time, and opscrew logs and status are one too.
          asked_at=$SECONDS
          until said=$(az vm run-command invoke \\
            --resource-group "$RG_NAME" \\
            --name "$VM_NAME" \\
            --command-id RunShellScript \\
            --query "value[0].message" \\
            --output tsv \\
            --scripts "@$RUNNER_TEMP/opscrew-server.sh" 2>"$RUNNER_TEMP/opscrew-asked"); do
            cat "$RUNNER_TEMP/opscrew-asked" >&2
            if ! grep -qE "Conflict|in progress" "$RUNNER_TEMP/opscrew-asked" || [ $((SECONDS - asked_at)) -ge 600 ]; then
              echo "::error title=The deploy to the server failed::Azure's message above says why. Run this workflow again."
              exit 1
            fi
            echo "Another script runs on the server now, such as opscrew logs or an earlier deploy. This one waits for it, 10 minutes at most."
            sleep 15
          done
          printf '%s\\n' "$said"
          # Azure reports a script that failed as a success, so the script says so once the app runs.
          case "$said" in
            *"opscrew-ready $deploy"*) ;;
            *) echo "::error title=The deploy to the server failed::Its messages above say why, and whether the version before it runs."; exit 1 ;;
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
    const env = `          RG_NAME: ${yamlString(rgName)}
          CONTAINER_APP: ${yamlString(appResourceName)}
          HEALTH_PATH: ${literal(healthPath)}`;
    const beside = processSteps(input, {
      env,
      plain,
      references,
      identity: runtimeIdentity,
      vaultEnv,
      literal,
    });
    checkStep = beside.check;
    deployStep = `      - name: Deploy the image and the app's settings to Azure Container Apps
${deployId}        env:
${env}
          IMAGE_REF: \${{ steps.build.outputs.image }}${vaultEnv}${
            references.length === 0
              ? ""
              : `
          APP_IDENTITY: ${yamlString(runtimeIdentity)}`
          }${plainEnv}
        run: |
          set -euo pipefail
${CONTAINER_APP_FUNCTIONS}
          look
          before=$latest previous=$ready
          # What Azure shows until the first deploy is no version of the app.
          if [ -n "$previous" ]; then
            image=$(az containerapp revision show --resource-group "$RG_NAME" --name "$CONTAINER_APP" --revision "$previous" --query "properties.template.containers[0].image" --output tsv)
            case "$image" in mcr.microsoft.com/*) previous="" ;; esac
          fi
${setSecrets}          printf '%s %s' "$before" "$previous" >"$RUNNER_TEMP/opscrew-version"
          # The last variable makes a copy of its own of every run, so one started again reads the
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
          if ! gets_ready; then
            why=$(az containerapp revision show --resource-group "$RG_NAME" --name "$CONTAINER_APP" --revision "$latest" --output tsv \\
              --query "join(' ', [properties.runningState || '', properties.runningStateDetails || '', properties.provisioningError || ''])" | tr '\\n' ' ' || true)
            echo "::error title=The new version didn't start::$latest didn't get ready in ten minutes. Azure says of it: \${why:-nothing}. ${CONTAINER_APP_LOGS}"
            exit 1
          fi
          # Ready means that it listens. Whether it works, only the app says.
          if ! answers; then
            echo "::error title=The new version didn't start::$latest listens, but answered $HEALTH_PATH with $status. ${CONTAINER_APP_LOGS}"
            exit 1
          fi
${beside.deploy}${
  signInToPutBack === ""
    ? ""
    : `
${signInToPutBack.trimEnd()}
`
}${beside.back}
      - name: Put the version before it back
        if: \${{ failure() || cancelled() }}
        env:
${env}
        run: |
          set -euo pipefail
          # Without it, the run changed nothing.
          if [ ! -e "$RUNNER_TEMP/opscrew-version" ]; then exit 0; fi
          IFS=' ' read -r before previous <"$RUNNER_TEMP/opscrew-version" || true
          if [ -z "$previous" ]; then
            echo "::error title=No version ran before it::There is nothing to put back. The app may be down until a deploy works."
            exit 0
          fi
${CONTAINER_APP_FUNCTIONS}
          # Azure goes on with an update that a cancelled run asked for.
          settles() {
            for _ in $(seq 24); do
              if look && [ "$state" != InProgress ]; then return 0; fi
              sleep 5
            done
            return 1
          }
          settled=true
          if ! settles; then
            settled=false
            if [ -z "$latest" ]; then
              echo "::error title=The version before it wasn't put back::Azure didn't say which version of the app runs. Look at the app: if it doesn't work, revert the commit and push, or run this workflow again if you cancelled it."
              exit 1
            fi
            echo "::warning title=Azure is still at work::It hadn't finished the app's update after two minutes, so this run goes by how the app was then."
          fi
          if [ "$latest" = "$before" ]; then
            if [ "$settled" = true ]; then
              echo "::notice title=Nothing changed::The version before it still runs."
            else
              echo "::warning title=The version before it still runs::The new version may still replace it once Azure is done. Look at the app then: if it doesn't work, revert the commit and push, or run this workflow again if you cancelled it."
            fi
            exit 0
          fi
          # A copy with everything the earlier one had: its image, its settings and its checks.
          before=$latest status=""
          if ! az containerapp revision copy --resource-group "$RG_NAME" --name "$CONTAINER_APP" --from-revision "$previous" --output none; then
            why="Azure refused a copy of it"
          elif gets_ready && answers; then
            echo "::notice title=The version before it runs again::$previous, as $latest. What the new version changed in the database stays."
            exit 0
          elif [ -n "$status" ]; then
            why="Its copy, $latest, answered $HEALTH_PATH with $status"
          else
            why="Its copy, $latest, didn't get ready in ten minutes"
          fi
          settles || true
          # Azure moves the visitors only to a version that got ready.
          if [ "$ready" = "$previous" ]; then
            echo "::warning title=The version before it still runs::$previous still has the visitors. $why, so the app's newest version isn't the one that runs, and the next deploy sets that right. ${CONTAINER_APP_LOGS}"
          elif [ "$ready" = "$before" ]; then
            echo "::error title=The app may be down::The version before it, $previous, isn't back. $why, so the new version has the visitors until a deploy works. ${CONTAINER_APP_LOGS}"
          else
            echo "::error title=The app is down::The version before it, $previous, doesn't work either. $why. The app is down until a deploy works. ${CONTAINER_APP_LOGS}"
          fi`;
  }

  const releaseSteps =
    input.release === undefined || input.target.compute === "vm-compose"
      ? ""
      : jobReleaseSteps({
          release: input.release,
          group,
          job: azureReleaseJobName(input.appName, input.environment),
          workspace: azureLogWorkspaceName(input.appName, input.environment),
          apiVersion: CONTAINER_APPS_API_VERSION,
          settings: plain,
          references,
          identity: runtimeIdentity,
          vaultUrl: references.length === 0 ? undefined : vaultUrl,
          signIn: signInAgain,
        });
  if (releaseSteps !== "") deployStep = `${signInAgain}\n${deployStep}`;
  // A deploy would start some of an app that `opscrew stop` stopped, and its release command would
  // run for an app that is off.
  const { compute } = input.target;
  const [resource, says, ...stopped]: [string, string, ...string[]] =
    compute === "app-service"
      ? [
          `Microsoft.Web/sites/${names.webApp}?api-version=2023-12-01`,
          "properties.state",
          "Stopped",
        ]
      : compute === "vm-compose"
        ? [
            `Microsoft.Compute/virtualMachines/${appResourceName}/instanceView?api-version=2024-03-01`,
            "statuses[?starts_with(code, 'PowerState/')].code | [0]",
            "PowerState/deallocated",
            // Shut down from inside.
            SHUT_DOWN,
          ]
        : [
            `Microsoft.App/containerApps/${appResourceName}?api-version=${APPS_VERSION}`,
            "properties.runningStatus",
            "Stopped",
          ];
  const stoppedStep = `      - name: End here when the app is stopped
        env:
          RESOURCE: ${yamlString(`${rgName}/providers/${resource}`)}
          OPSCREW_ENVIRONMENT: ${yamlString(input.environment)}
        run: |
          set -euo pipefail
          state=$(az rest --method get --url "/subscriptions/{subscriptionId}/resourceGroups/$RESOURCE" --query "${says}" --output tsv)
          if ${stopped.map((state) => `[ "$state" = "${state}" ]`).join(" || ")}; then
            echo "::error title=The app is stopped::Nothing was deployed. Start the app with npx opscrew start (its environment is $OPSCREW_ENVIRONMENT), then run this workflow again."
            exit 1
          fi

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

${
  ownRegistry
    ? ""
    : `${signIn}
`
}${stoppedStep}${checkStep}${releaseSteps}${deployStep}
`;

  return {
    path: input.workflowPath,
    content,
    kind: "workflow",
  };
}
