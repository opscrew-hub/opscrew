/**
 * The app's workers and scheduled jobs on Azure Container Apps (feature 110, T11003): each worker is
 * a Container App of its own without an address, and each job a Container Apps job that Azure starts
 * at its times. The infrastructure makes them, with their names and rights. Each deploy then gives
 * them the app's image and settings with everything else of the plan's: a command that a release
 * changes gets there with that release, and Azure takes another schedule only that way without
 * making the job anew. Until the first deploy each has a sample of Microsoft's.
 */
import type { ManagedCloudJob, ManagedCloudWorker } from "@opscrew/contracts";
import { AzureProviderError, azureJobName, azureWorkerName } from "./connector";
import type { AzureSecretReference } from "./services";
import { azureContainerSize } from "./sizes";
import { hclString } from "./text";

export interface AzureProcesses {
  readonly workers?: readonly ManagedCloudWorker[];
  readonly jobs?: readonly ManagedCloudJob[];
}

const MOST_MEMORY_MB = 8192;

function checkedSize(what: string, memoryMb: number) {
  if (memoryMb > MOST_MEMORY_MB) {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `The ${what} gets ${memoryMb} MB of memory, and Azure Container Apps gives a container at most ${MOST_MEMORY_MB} MB. Give it less (processes in opscrew/plan.yaml), or run the app on a server: \`opscrew design --set compute=vm-compose\`.`,
    );
  }
  const { cpu, memoryGb } = azureContainerSize(memoryMb);
  return { cpu, memory: `${memoryGb}Gi` };
}

/** A sample that keeps running, as a worker does, and one that ends, as a job does. */
const WORKER_SAMPLE = "mcr.microsoft.com/dotnet/samples:aspnetapp";
const JOB_SAMPLE = "mcr.microsoft.com/k8se/quickstart-jobs:latest";

/** `processes.tf`; undefined for an app without a worker or a job. */
export function renderProcessesTf(
  { workers = [], jobs = [] }: AzureProcesses,
  ownRegistry: boolean,
): string | undefined {
  if (workers.length + jobs.length === 0) return undefined;
  const map = (entries: readonly (readonly [string, string])[]) =>
    entries.map(([name, value]) => `    ${hclString(name)} = ${value}`).join("\n");
  const common = `
  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.runtime.id]
  }
${
  ownRegistry
    ? `
  registry {
    server   = azurerm_container_registry.app.login_server
    identity = azurerm_user_assigned_identity.runtime.id
  }
`
    : ""
}`;
  const dependsOn = ownRegistry
    ? "\n  depends_on = [azurerm_role_assignment.runtime_registry_pull]\n"
    : "";
  const workerBlock =
    workers.length === 0
      ? ""
      : `
# The app's workers. Nothing can connect to them.
locals {
  workers = {
${map(
  workers.map(({ name, single }) => [
    name,
    `{ app = ${hclString(azureWorkerName(name))}, mode = ${single ? '"Multiple"' : '"Single"'} }`,
  ]),
)}
  }
}

resource "azurerm_container_app" "worker" {
  for_each = local.workers

  name                         = each.value.app
  container_app_environment_id = azurerm_container_app_environment.app.id
  resource_group_name          = azurerm_resource_group.app.name
  # "Single" starts the new version before it stops the old one. A worker that may never run twice
  # has "Multiple": the deploy then stops the old version itself, and waits until it is gone.
  revision_mode          = each.value.mode
  max_inactive_revisions = 100
  workload_profile_name  = "Consumption"
${common}
  # A sample until the first deploy, which gives the worker its image, command, size and settings.
  template {
    min_replicas = 1
    max_replicas = 1

    container {
      name   = each.key
      image  = "${WORKER_SAMPLE}"
      cpu    = 0.25
      memory = "0.5Gi"
    }
  }

  lifecycle {
    ignore_changes = [secret, template]
  }
${dependsOn}}
`;
  const jobBlock =
    jobs.length === 0
      ? ""
      : `
# The app's scheduled jobs, which Azure starts at these times, in UTC. It doesn't repeat a run that
# failed, and stops one when the next is due.
locals {
  jobs = {
${map(
  jobs.map(({ name, schedule, timeoutSeconds }) => [
    name,
    `{ job = ${hclString(azureJobName(name))}, schedule = ${hclString(schedule)}, timeout = ${timeoutSeconds} }`,
  ]),
)}
  }
}

resource "azurerm_container_app_job" "job" {
  for_each = local.jobs

  name                         = each.value.job
  location                     = azurerm_resource_group.app.location
  resource_group_name          = azurerm_resource_group.app.name
  container_app_environment_id = azurerm_container_app_environment.app.id
  workload_profile_name        = "Consumption"
  replica_timeout_in_seconds   = each.value.timeout
  replica_retry_limit          = 0

  schedule_trigger_config {
    cron_expression          = each.value.schedule
    parallelism              = 1
    replica_completion_count = 1
  }
${common}
  # A sample until the first deploy, which gives the job its image, command, size and settings.
  template {
    container {
      name   = each.key
      image  = "${JOB_SAMPLE}"
      cpu    = 0.25
      memory = "0.5Gi"
    }
  }

  # The deploy also changes the times: here, another schedule would make the job anew.
  lifecycle {
    ignore_changes = [secret, template, schedule_trigger_config, replica_timeout_in_seconds]
  }
${dependsOn}}

# The deploy may change these jobs, and no other. It could already read what they get: the app has
# the same settings.
resource "azurerm_role_assignment" "deploy_job" {
  for_each = local.jobs

  scope                = azurerm_container_app_job.job[each.key].id
  role_definition_name = "Container Apps Jobs Contributor"
  principal_id         = azurerm_user_assigned_identity.deploy.principal_id
}
`;
  return `# What the app runs beside its web process, from the same image.
${workerBlock}${jobBlock}`;
}

/** What the workflow's two steps need of the deploy they belong to. */
export interface AzureProcessSteps {
  /** The step's `env` lines that name the app: its group, its Container App. */
  readonly env: string;
  readonly plain: readonly (readonly [string, string])[];
  readonly references: readonly AzureSecretReference[];
  /** The runtime identity's id. */
  readonly identity: string;
  /** The vault's address as a line of `env`; empty without a secret. */
  readonly vaultEnv: string;
  /** `value` for a step's `env`. */
  readonly literal: (value: string) => string;
}

/** Shared by the deploy and by the step that undoes it. */
const FUNCTIONS = `          api="api-version=2024-03-01"
          group="/subscriptions/{subscriptionId}/resourceGroups/$RG_NAME/providers/Microsoft.App"
          of() { jq -r "$1" <<<"$one"; }
          # A worker's newest version, and the newest that Azure found running.
          look() {
            found=$(az containerapp show --resource-group "$RG_NAME" --name "$app" --output tsv \\
              --query "join('|', [properties.latestRevisionName || '', properties.latestReadyRevisionName || ''])") || return 1
            IFS='|' read -r latest ready <<<"$found"
          }
          # Whether version $1 of the worker runs, and still does a little later. Without an answer of
          # Azure's it doesn't count as running.
          stays() {
            up=0 why="Azure didn't say whether it runs"
            for _ in $(seq 30); do
              copies="" works="" restarts=""
              found=$(az containerapp replica list --resource-group "$RG_NAME" --name "$app" --revision "$1" --output tsv \\
                --query "join('|', [to_string(length(@)), to_string(length([].properties.containers[?ready][])), to_string(sum([].properties.containers[].restartCount))])" || true)
              IFS='|' read -r copies works restarts <<<"$found" || true
              case "\${restarts%.*}" in
                "") up=0 ;;
                0)
                  why="it has no copy that runs"
                  if [ "\${copies:-0}" -gt 0 ] && [ "$copies" = "$works" ]; then up=$((up + 1)); else up=0; fi
                  if [ "$up" -ge 2 ]; then return 0; fi
                  ;;
                *)
                  why="it stopped right after it started"
                  return 1
                  ;;
              esac
              sleep 20
            done
            return 1
          }
          # Whether the worker's version after $before runs.
          runs() {
            for _ in $(seq 60); do
              look || true
              if [ -n "$latest" ] && [ "$latest" != "$before" ] && [ "$latest" = "$ready" ]; then
                stays "$latest"
                return
              fi
              sleep 10
            done
            why="it didn't start in ten minutes"
            return 1
          }
          active() {
            az containerapp revision list --resource-group "$RG_NAME" --name "$app" --query "[?properties.active].name" --output tsv
          }
          # Stops every version of a worker that may never run twice, and waits until all are gone, also
          # one that an earlier step stopped: it may still finish its work.
          stops() {
            old=$(active) || return 1
            for revision in $old; do
              az containerapp revision deactivate --resource-group "$RG_NAME" --name "$app" --revision "$revision" --output none || return 1
            done
            for _ in $(seq 70); do
              left=0
              for revision in $(printf '%s\\n' $old $previous $latest $ready | sort -u); do
                copies=$(az containerapp replica list --resource-group "$RG_NAME" --name "$app" --revision "$revision" --query "length(@)" --output tsv || true)
                [ "\${copies:-1}" = 0 ] || left=1
              done
              if [ "$left" = 0 ]; then return 0; fi
              sleep 10
            done
            return 1
          }
          # Waits until Azure is done with the last change of $app, a cancelled run's included. $1 is
          # containerApps or jobs.
          settles() {
            for _ in $(seq 60); do
              state=$(az rest --method get --uri "$group/$1/$app?$api" --query properties.provisioningState --output tsv || true)
              case "$state" in "" | InProgress | Deleting) sleep 5 ;; *) return 0 ;; esac
            done
            why="Azure was still at work on it after five minutes"
            return 1
          }
          # Whether Azure took the job's last change, which gave it the image $1.
          taken() {
            settles jobs || return 1
            why="Azure didn't take its version: \${state:-it said nothing}"
            [ "$state" = Succeeded ] || return 1
            now=$(az rest --method get --uri "$group/jobs/$app?$api" --query "properties.template.containers[0].image" --output tsv || true)
            [ "$now" = "$1" ]
          }`;

/** The steps that give the workers and jobs a release, and that undo it when one of them fails. */
export function processSteps(
  { workers = [], jobs = [] }: AzureProcesses,
  { env, plain, references, identity, vaultEnv, literal }: AzureProcessSteps,
): { deploy: string; back: string } {
  if (workers.length + jobs.length === 0) return { deploy: "", back: "" };
  const processes = [
    ...workers.map(({ name, start, command, memoryMb = 512, count, single, stopGraceSeconds }) => ({
      kind: "worker",
      name,
      app: azureWorkerName(name),
      single,
      template: {
        ...(stopGraceSeconds === undefined
          ? {}
          : { terminationGracePeriodSeconds: stopGraceSeconds }),
        scale: { minReplicas: count, maxReplicas: count },
        containers: [
          {
            name,
            args: start ?? ["sh", "-c", command],
            resources: checkedSize(`worker ${name}`, memoryMb),
          },
        ],
      },
    })),
    ...jobs.map(({ name, start, memoryMb, schedule, timeoutSeconds, callsApp }) => ({
      kind: "job",
      name,
      app: azureJobName(name),
      callsApp,
      configuration: {
        replicaTimeout: timeoutSeconds,
        scheduleTriggerConfig: {
          cronExpression: schedule,
          parallelism: 1,
          replicaCompletionCount: 1,
        },
      },
      template: {
        containers: [
          { name, args: start, resources: checkedSize(`scheduled job ${name}`, memoryMb) },
        ],
      },
    })),
  ];
  const settings = [
    ...plain.map(([name, value]) => ({ name, value })),
    ...references.map(({ variable, appName }) => ({ name: variable, secretRef: appName })),
  ];
  const secrets = references.map(({ vaultName, appName }) => ({ name: appName, vault: vaultName }));
  const what =
    jobs.length === 0
      ? "the workers"
      : workers.length === 0
        ? "the scheduled jobs"
        : "the workers and the scheduled jobs";
  const deploy = `
      - name: Give ${what} the image and the app's settings
        env:
${env}
          IMAGE_REF: \${{ steps.build.outputs.image }}${vaultEnv}
          APP_IDENTITY: ${JSON.stringify(identity)}
          PROCESSES: ${literal(JSON.stringify(processes))}
          SETTINGS: ${literal(JSON.stringify(settings))}
          SECRETS: ${literal(JSON.stringify(secrets))}
        run: |
          set -euo pipefail
${FUNCTIONS}
          export VAULT_URL="\${VAULT_URL:-}" APP_URL=""
          APP_URL="https://$(az containerapp show --resource-group "$RG_NAME" --name "$CONTAINER_APP" --query properties.configuration.ingress.fqdn --output tsv)"
          # Everything of the plan's, with this run's image and settings. A secret is only named, and
          # those that only the version before it has stay: it still runs, or goes back.
          body() {
            jq -c --argjson one "$one" '[$ENV.SECRETS | fromjson[]
              | { name, keyVaultUrl: ($ENV.VAULT_URL + "/secrets/" + .vault), identity: $ENV.APP_IDENTITY }] as $new
            | [.properties.configuration.secrets[]? | select(.keyVaultUrl) | { name, keyVaultUrl, identity }
              | select(.name | IN($new[].name) | not)] as $old
            | { properties: {
              configuration: (($one.configuration // {}) + { secrets: ($new + $old) }),
              template: ($one.template | .containers[0] += { image: $ENV.IMAGE_REF, env: (($ENV.SETTINGS | fromjson)
                + (if $one.callsApp then [{ name: "OPSCREW_APP_URL", value: $ENV.APP_URL }] else [] end)
                + [{ name: "OPSCREW_DEPLOY", value: "\\($ENV.GITHUB_RUN_ID)-\\($ENV.GITHUB_RUN_ATTEMPT)" }]) })
            } }' "$RUNNER_TEMP/opscrew-$app.json"
          }
          mapfile -t all < <(jq -c '.[]' <<<"$PROCESSES")
          for one in "\${all[@]}"; do
            name=$(of .name) app=$(of .app) kind=$(of .kind) latest="" ready="" previous="" state="" why=""
            type=containerApps what="worker $name"
            if [ "$kind" = job ]; then type=jobs what="scheduled job $name"; fi
            if ! az rest --method get --uri "$group/$type/$app?$api" --output none; then
              echo "::error title=The $what isn't there::Azure's own message is above. When it says that $app wasn't found, this workflow and the app's infrastructure aren't from the same opscrew provision: merge the deploy workflow that the last one wrote, or run it again."
              exit 1
            fi
            if ! settles "$type"; then
              echo "::error title=The $what wasn't changed::$why. Run this workflow again in a few minutes."
              exit 1
            fi
            # What it is now, also for the step that puts it back.
            az rest --method get --uri "$group/$type/$app?$api" --output json >"$RUNNER_TEMP/opscrew-$app.json"
            # A worker that provision made single since this workflow was written would run twice.
            mode=Single
            if [ "$(of .single)" = true ]; then mode=Multiple; fi
            if [ "$kind" = worker ] && [ "$(jq -r '.properties.configuration.activeRevisionsMode // "Single"' "$RUNNER_TEMP/opscrew-$app.json")" != "$mode" ]; then
              echo "::error title=The $what wasn't changed::This workflow and the app's infrastructure don't agree on whether it may run only once (single in opscrew/plan.yaml): merge the deploy workflow that the last opscrew provision wrote, or run it again."
              exit 1
            fi
            if [ "$kind" = job ]; then
              printf 'job|%s|%s|\\n' "$name" "$app" >>"$RUNNER_TEMP/opscrew-processes"
              body >"$RUNNER_TEMP/opscrew-body.json"
              az rest --method patch --uri "$group/jobs/$app?$api" --body "@$RUNNER_TEMP/opscrew-body.json" --output none
              if ! taken "$IMAGE_REF"; then
                echo "::error title=The scheduled job $name wasn't changed::$why. Look at the job $app in the Azure portal."
                exit 1
              fi
              continue
            fi
            look
            before=$latest previous=$ready
            if [ "$(of .single)" = true ]; then
              # The newest that got ready may be one that a failed run stopped. With none that runs, an
              # earlier run left it stopped.
              previous=$(active | tail -n 1)
              previous=\${previous:-$ready}
            fi
            # What Azure shows until the first deploy is no version of the app.
            if [ -n "$previous" ]; then
              image=$(az containerapp revision show --resource-group "$RG_NAME" --name "$app" --revision "$previous" --query "properties.template.containers[0].image" --output tsv)
              case "$image" in mcr.microsoft.com/*) previous="" ;; esac
            fi
            printf 'worker|%s|%s|%s|%s|%s\\n' "$name" "$app" "$previous" "$(of .single)" "$before" >>"$RUNNER_TEMP/opscrew-processes"
            if [ "$(of .single)" = true ] && ! stops; then
              echo "::error title=The worker $name didn't stop::It may never run twice, and its old version was still there after about twelve minutes, so the new one wasn't started."
              exit 1
            fi
            body >"$RUNNER_TEMP/opscrew-body.json"
            az rest --method patch --uri "$group/containerApps/$app?$api" --body "@$RUNNER_TEMP/opscrew-body.json" --output none
            if ! runs; then
              echo "::error title=The worker $name didn't start::Of its new version, $latest: $why. What it wrote: npx opscrew logs, or the Log stream of $app in the Azure portal."
              exit 1
            fi
          done
`;
  const back = `

      - name: Put the workers and jobs before it back
        if: \${{ failure() || cancelled() }}
        env:
${env}
        run: |
          set -euo pipefail
          # Without it, the run changed none of them.
          if [ ! -e "$RUNNER_TEMP/opscrew-processes" ]; then exit 0; fi
${FUNCTIONS}
          mapfile -t all <"$RUNNER_TEMP/opscrew-processes"
          for one in "\${all[@]}"; do
            IFS='|' read -r kind name app previous single first <<<"$one" || true
            latest="" ready="" state="" why="" worked=true
            if [ "$kind" = job ]; then
              # Azure says of a secret where the vault has it, never its value.
              jq -c '{ properties: { template: .properties.template, configuration: (.properties.configuration
                | { replicaTimeout, scheduleTriggerConfig, secrets: [.secrets[]? | select(.keyVaultUrl) | { name, keyVaultUrl, identity }] }) } }' \\
                "$RUNNER_TEMP/opscrew-$app.json" >"$RUNNER_TEMP/opscrew-body.json"
              image=$(jq -r '.properties.template.containers[0].image' "$RUNNER_TEMP/opscrew-$app.json")
              settles jobs && az rest --method patch --uri "$group/jobs/$app?$api" --body "@$RUNNER_TEMP/opscrew-body.json" --output none && taken "$image" || worked=false
              # What Azure shows until the first deploy is no version of the app.
              case "$worked $image" in "true mcr.microsoft.com/"*)
                echo "::error title=No version of $name ran before it::There is nothing to put back: the scheduled job does nothing until a deploy works."
                continue
                ;;
              esac
            elif [ -z "$previous" ]; then
              echo "::error title=No version of $name ran before it::There is nothing to put back: the worker may not run until a deploy works."
              continue
            elif [ "$single" = true ]; then
              if settles containerApps && look; then
                # This run got no further than asking.
                if [ "$latest" = "$first" ] && [ "$(active)" = "$previous" ]; then continue; fi
                stops && az containerapp revision activate --resource-group "$RG_NAME" --name "$app" --revision "$previous" --output none && settles containerApps && stays "$previous" || worked=false
              else
                worked=false
              fi
            elif ! settles containerApps || ! look; then
              worked=false
            else
              if [ "$latest" = "$first" ]; then continue; fi
              before=$latest
              az containerapp revision copy --resource-group "$RG_NAME" --name "$app" --from-revision "$previous" --output none && runs || worked=false
            fi
            if [ "$worked" = true ]; then
              echo "::notice title=$name is back::The $kind $name has the version before it again."
            else
              echo "::error title=$name may not run::The version before it of the $kind $name isn't back\${why:+: $why}. Look at $app in the Azure portal, or revert the commit and push."
            fi
          done`;
  return { deploy, back };
}
