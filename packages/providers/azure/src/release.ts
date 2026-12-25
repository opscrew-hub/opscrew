// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub's syntax, not JavaScript templates.
/**
 * The app's release command on Azure (feature 104, plan.md decision 12). On Container Apps, and on
 * App Service with an environment for it, it is a Container Apps job in the infrastructure, which a
 * deploy gives the new image and the app's settings and starts before the app gets that image. On a
 * virtual machine the deploy's own program runs it (`server.ts`).
 */
import type { ManagedCloudAppServices, ManagedCloudRelease } from "@opscrew/contracts";
import type { AzureTarget } from "@opscrew/plan-schema";
import { AzureProviderError, azureAppResourceName } from "./connector";
import type { AzureSecretReference } from "./services";
import { DATA_SUBNET } from "./sizes";

/** The name of the app's release job. */
export const azureReleaseJobName = (appName: string, environment: string): string =>
  azureAppResourceName(appName, `${environment}-release`);

/** Whether the target has a Container Apps environment besides the app, which the user asked for. */
export const hasOwnJobs = (target: Pick<AzureTarget, "compute" | "components">): boolean =>
  target.compute !== "container-apps" &&
  target.components.network?.config[DATA_SUBNET.setting] !== undefined;

/** Why `target` can't run a release command: App Service has nothing that runs one container once. */
export function azureReleaseRefusal(
  target: Pick<AzureTarget, "compute" | "components">,
): ManagedCloudAppServices["releaseCommand"] {
  if (target.compute !== "app-service" || hasOwnJobs(target)) return undefined;
  return {
    refused:
      "App Service runs an image only as the app itself, so a deploy can't run one command in it first. OpsCrew doesn't run a release command (app.releaseCommand) there without a Container Apps environment for it.",
    hint: `Run \`opscrew design --set network.${DATA_SUBNET.setting}=${DATA_SUBNET.range}\` (in a network of your own, with a free range of it, a /27 or larger), which adds the environment: Azure charges about 22 USD a month for one. Or choose \`--set compute=container-apps\` or \`--set compute=vm-compose\`, which run it without.`,
  };
}

/** @throws AzureProviderError for a release command on a compute that can't run it. */
export function requireAzureRelease(
  target: Pick<AzureTarget, "compute" | "components">,
  release: ManagedCloudRelease | undefined,
): void {
  const refusal = release === undefined ? undefined : azureReleaseRefusal(target);
  if (refusal !== undefined) {
    throw new AzureProviderError("INVALID_INPUT", refusal.refused, { hint: refusal.hint });
  }
}

/** Runs the app's release command once the server has the new image, and before anything changes. */
export const serverReleaseBlock = (release: ManagedCloudRelease): string => `
    for index, (variable, _) in enumerate(SECRETS, 1):
        env[f"OPSCREW_SECRET_{index}"] = values.get(variable, "")
    log = FOLDER + "/release.log"
    names = [variable for variable, _ in SECRETS]
    status = in_compose(["docker", *compose], given["OPSCREW_IMAGE"], ${JSON.stringify(release.command).replaceAll("${{", "$\\u007b{")}, names, log, env)
    if status != 0:
        how = LATE if status is None else f"The release command (app.releaseCommand) ended with status {status}."
        stop(f"{how} {RELEASE_FAILED} All it wrote is on the server: in the Azure portal, open the server's Run command, and run \`cat {log}\` with RunShellScript.")`;

/** The start of both steps' programs, after core's (`ManagedCloudRelease.program`). */
const ASKING = `
job, api = os.environ["JOB_ID"], os.environ["API_VERSION"]
azure = "https://management.azure.com"


def az(method, url, body=None, needed=True, *more):
    """The JSON that Azure answers. What it says of an error goes to this run's log."""
    words = ["az", "rest", "--method", method, "--url", url, "--output", "json", *more]
    if body is not None:
        file = os.path.join(os.environ["RUNNER_TEMP"], "opscrew-release.json")
        with open(file, "w") as asked:
            json.dump(body, asked)
        words += ["--headers", "Content-Type=application/json", "--body", "@" + file]
    done = subprocess.run(words, stdout=subprocess.PIPE, stderr=None if needed else subprocess.DEVNULL, text=True)
    if done.returncode == 0:
        return json.loads(done.stdout.strip() or "{}")
    if needed:
        stop("Azure refused what the lines above say.", ran=False)
    return None
`;

const RUN = `

def its(path=""):
    return f"{azure}{job}{path}?api-version={api}"


def executions():
    found = az("get", its("/executions"), needed=False)
    return None if found is None else found.get("value", [])


def status(one):
    return str(one.get("properties", {}).get("status"))


def over(one):
    return status(one) in ("Succeeded", "Failed", "Stopped", "Degraded")


def idle():
    found = executions()
    return found is not None and all(over(one) for one in found)


# One that a cancelled deploy left ends first: two never run at once. Azure stops it in time.
if not until(idle, MINUTES + 5):
    stop("The release command of an earlier deploy still runs, or Azure didn't say whether it does.", ran=False)

secrets = json.loads(os.environ["APP_SECRETS"])
settings = json.loads(os.environ["APP_SETTINGS"])
names = [one["variable"] for one in secrets]
words, clean = release_words(os.environ["IMAGE_REF"], json.loads(os.environ["RELEASE_COMMAND"]), names)
now = az("get", its())["properties"]
container = now["template"]["containers"][0]
# The settings, and only where the Key Vault has the secrets: the job reads them as the app does.
container.update(image=os.environ["IMAGE_REF"], command=words[:1], args=words[1:])
container["env"] = [
    *({"name": name, "value": value} for name, value in settings.items()),
    *({"name": one["variable"], "secretRef": one["app"]} for one in secrets),
    {"name": "OPSCREW_DEPLOY", "value": os.environ["GITHUB_RUN_ID"] + "-" + os.environ["GITHUB_RUN_ATTEMPT"]},
]
vault, identity = os.environ.get("VAULT_URL"), os.environ["APP_IDENTITY"]
kept = [
    {"name": one["app"], "keyVaultUrl": f"{vault}/secrets/{one['vault']}", "identity": identity} for one in secrets
]
template = {**now["template"], "containers": [container]}
changed = {"configuration": {**now["configuration"], "secrets": kept}, "template": template}
az("patch", its(), {"properties": changed})


def settled():
    found = az("get", its(), needed=False)
    state = (found or {}).get("properties", {}).get("provisioningState")
    return state if state in ("Succeeded", "Failed", "Canceled") else None


if until(settled, 10) != "Succeeded":
    stop("Azure didn't take the new image and the app's settings for it.", ran=False)
name = az("post", its("/start")).get("name")
if not name:
    begun = lambda: next((one["name"] for one in executions() or [] if not over(one)), None)
    name = until(begun, 2)
if not name:
    stop("Azure took it and doesn't show it. Run this workflow again.", ran=False)
with open(os.environ["GITHUB_OUTPUT"], "a") as output:
    output.write(f"execution={name}\\nclean={'yes' if clean else 'no'}\\n")


def its_end():
    return next((one for one in executions() or [] if one["name"] == name and over(one)), None)


# Azure itself stops it after {MINUTES} minutes; the rest is for its container to start.
end = until(its_end, MINUTES + 10)
if end is None:
    az("post", its(f"/executions/{name}/stop"), needed=False)
    stop(LATE)
if status(end) != "Succeeded":
    stop(f"The release command (app.releaseCommand) failed, or took longer than {MINUTES} minutes: Azure says {status(end)} of it. The next step shows what it wrote.")
print("The release command (app.releaseCommand) finished.")`;

const SHOW = `
name, workspace = os.environ["EXECUTION"], os.environ["WORKSPACE_ID"]
logs = "https://api.loganalytics.io"


def lines():
    which = f'ContainerAppConsoleLogs_CL | where ContainerGroupName_s startswith "{name}" | order by _timestamp_d asc | project Log_s'
    query = f"{logs}/v1/workspaces/{customer}/query"
    found = az("post", query, {"query": which}, False, "--resource", logs)
    return [str(row[0]) for table in (found or {}).get("tables", [])[:1] for row in table["rows"]]


print(f"All it wrote is in the Azure portal: the job {job.rsplit('/', 1)[1]}, Execution history, {name}.")
if os.environ["CLEAN"] == "yes":
    print("Azure's logs come a few minutes late, so this can take a moment.", flush=True)
    customer = az("get", f"{azure}{workspace}?api-version=2023-09-01")["properties"]["customerId"]
    show(gathered(lines, 6))
else:
    print(UNCLEAN)`;

const block = (program: string) =>
  program
    .split("\n")
    .map((text) => (text === "" ? "" : `          ${text}`))
    .join("\n");

/** The steps that run the release command in its job, between the image's push and its deploy. */
export function jobReleaseSteps(input: {
  readonly release: ManagedCloudRelease;
  /** `/subscriptions/…/resourceGroups/…`, as a workflow's `env` has it. */
  readonly group: string;
  readonly job: string;
  readonly workspace: string;
  readonly apiVersion: string;
  readonly settings: readonly (readonly [name: string, value: string])[];
  readonly references: readonly AzureSecretReference[];
  /** The identity's id and, for an app with secrets, the Key Vault's address. */
  readonly identity: string;
  readonly vaultUrl: string | undefined;
  /** The step that signs in to Azure. */
  readonly signIn: string;
}): string {
  const raw = (name: string, value: string) => `\n          ${name}: ${JSON.stringify(value)}`;
  const line = (name: string, value: string) => raw(name, value).replaceAll("${{", "${{ '${{' }}");
  const secrets = input.references.map(({ variable, vaultName, appName }) => ({
    variable,
    vault: vaultName,
    app: appName,
  }));
  const job = `${raw("JOB_ID", `${input.group}/providers/Microsoft.App/jobs/${input.job}`)}${raw("API_VERSION", input.apiVersion)}`;
  return `      # The sign-in to Azure is good for an hour, and the image's build can take most of it.
${input.signIn}
      # In the new image, with the app's own settings. The version before it still runs.
      - name: Run the release command (app.releaseCommand)
        id: release
        shell: python3 -u {0}
        env:${job}
          IMAGE_REF: \${{ steps.build.outputs.image }}${line("RELEASE_COMMAND", JSON.stringify(input.release.command))}${line("APP_SETTINGS", JSON.stringify(Object.fromEntries(input.settings)))}${line("APP_SECRETS", JSON.stringify(secrets))}${raw("APP_IDENTITY", input.identity)}${input.vaultUrl === undefined ? "" : raw("VAULT_URL", input.vaultUrl)}
        run: |
${block(`${input.release.program}${ASKING}${RUN}`)}

      # Another service of Azure's has the logs, and a sign-in reaches a new one only when it is new.
      - name: Sign in to read what the release command wrote
        if: \${{ failure() && steps.release.outcome == 'failure' && steps.release.outputs.execution != '' }}
${input.signIn.split("\n").slice(1).join("\n")}
      - name: Show what the release command wrote
        if: \${{ failure() && steps.release.outcome == 'failure' && steps.release.outputs.execution != '' }}
        shell: python3 -u {0}
        env:${job}
          EXECUTION: \${{ steps.release.outputs.execution }}
          CLEAN: \${{ steps.release.outputs.clean }}${raw("WORKSPACE_ID", `${input.group}/providers/Microsoft.OperationalInsights/workspaces/${input.workspace}`)}
        run: |
${block(`${input.release.program}${ASKING}${SHOW}`)}

`;
}
