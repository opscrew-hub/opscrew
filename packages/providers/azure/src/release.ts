// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub's syntax, not JavaScript templates.
/**
 * The app's release command on Azure (feature 104, plan.md decision 12). On Container Apps, and on
 * App Service with an environment for it, it is a Container Apps job in the infrastructure, which a
 * deploy gives the new image and the app's settings and starts before the app gets that image. On a
 * virtual machine the start of the deploy's own script (`server.ts`) and then the command run in a
 * step of their own.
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

/** Where the server's deploy script stops being the release command's too: the new image is there. */
const PULLED = `
    if not docker(*compose, "pull", "--quiet"):
        stop("The server couldn't pull the images. The app stays as it was.")
`;

/**
 * What runs the release command on the app's virtual machine: `script`, its deploy script
 * (`server.ts`), as far as the new image's pull, and then the command. The deploy runs `script`
 * itself in a later step: Azure can't cancel what runs on the server, so a run that is cancelled
 * during the command starts no new version. {@link RELEASE_PLACE} stands for core's program. It
 * prints `opscrew-released <OPSCREW_DEPLOY>` once the command finished.
 */
function serverReleaseScript(script: string, release: ManagedCloudRelease): string {
  const [before, after] = script.split(PULLED);
  const [setup, program] = before?.split("<<'OPSCREW_PROGRAM'\n") ?? [];
  if (after === undefined || setup === undefined || program === undefined) {
    throw new Error("The server's deploy script doesn't pull the new image.");
  }
  return `${setup}<<'OPSCREW_PROGRAM'
${RELEASE_PLACE}

${program}${PULLED}
    for index, (variable, _) in enumerate(SECRETS, 1):
        env[f"OPSCREW_SECRET_{index}"] = values.get(variable, "")
    log = FOLDER + "/release.log"
    names = [variable for variable, _ in SECRETS]
    status = in_compose(["docker", *compose], given["OPSCREW_IMAGE"], ${JSON.stringify(release.command).replaceAll("${{", "$\\u007b{")}, names, log, env)
    if status != 0:
        how = LATE if status is None else f"The release command (app.releaseCommand) ended with status {status}."
        stop(f"{how} {RELEASE_FAILED} All it wrote is on the server: in the Azure portal, open the server's Run command, and run \`cat {log}\` with RunShellScript.")

print("opscrew-released " + given["OPSCREW_DEPLOY"])
OPSCREW_PROGRAM`;
}

const RELEASE_PLACE = "# OpsCrew's program for the release command";

/** The step's own program for a virtual machine: Azure runs one script on it at a time. */
const ON_SERVER = `
asked = ["az", "vm", "run-command", "invoke", "--resource-group", os.environ["RG_NAME"]]
asked += ["--name", os.environ["VM_NAME"], "--command-id", "RunShellScript", "--output", "tsv"]
asked += ["--query", "value[0].message", "--scripts", "@" + os.environ["RUNNER_TEMP"] + "/opscrew-release.sh"]
BUSY = ("Conflict", "in progress")


def invoked():
    done = subprocess.run(asked, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    # What a deploy that was cancelled runs there goes on, its release command too.
    return None if done.returncode != 0 and any(word in done.stderr for word in BUSY) else done


done = until(invoked, MINUTES + 5, 20)
if done is None:
    stop("Azure still runs a script of an earlier deploy on the server. Run this workflow again once that has ended.", ran=False)
print(done.stdout + done.stderr, flush=True)
# Azure reports a script that failed as a success, so the script says so once the command finished.
if done.returncode != 0 or f"opscrew-released {os.environ['OPSCREW_DEPLOY']}" not in done.stdout:
    print("::error title=The release command did not finish::Its messages above say why. The new version was not started.")
    sys.exit(1)`;

const indented = (text: string, by: string) =>
  text
    .trimEnd()
    .split("\n")
    .map((line) => (line === "" ? "" : `${by}${line}`))
    .join("\n");

/** `text` as the variable `name` of a step's `env`, which gets it with one new line at its end. */
export const blockEnv = (name: string, text: string): string =>
  `          ${name}: |\n${indented(text, "            ")}`;

/** The step that runs the release command on the app's virtual machine, before its deploy step. */
export function serverReleaseStep(input: {
  readonly release: ManagedCloudRelease;
  /** The server's deploy script. */
  readonly script: string;
  /** The lines of the deploy step's `env`. */
  readonly env: string;
  /** Each of the script's own variables: its name, and the shell's word for its value. */
  readonly given: readonly (readonly string[])[];
}): string {
  const [before = "", after = ""] = serverReleaseScript(input.script, input.release).split(
    `${RELEASE_PLACE}\n`,
  );
  return `      # In a step of its own: a run that is cancelled now starts no new version.
      - name: Run the release command (app.releaseCommand) on the server
        env:
${input.env}
          # Here and not in the step's own script, for which GitHub takes at most 21000 characters.
${blockEnv("SERVER_SCRIPT", before)}
${blockEnv("RELEASE_PROGRAM", input.release.program)}
${blockEnv("SERVER_SCRIPT_END", after)}
        run: |
          set -euo pipefail
          export OPSCREW_DEPLOY="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
          deploy="$OPSCREW_DEPLOY"
          server_name=$(az network public-ip show --resource-group "$RG_NAME" --name "$ADDRESS_NAME" --query dnsSettings.fqdn --output tsv)
          {
${input.given.map(([name, value]) => `            printf "export %s='%s'\\n" ${name} "${value}"`).join("\n")}
            printf '%s' "$SERVER_SCRIPT" "$RELEASE_PROGRAM" "$SERVER_SCRIPT_END"
          } >"$RUNNER_TEMP/opscrew-release.sh"
          {
            printf '%s' "$RELEASE_PROGRAM"
            cat <<'OPSCREW_STEP'
${indented(ON_SERVER, "          ")}
          OPSCREW_STEP
          } | python3 -u -

`;
}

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
before = executions()
if before is None:
    stop("Azure didn't say which release commands ran before it.", ran=False)
known = [one["name"] for one in before]
name = az("post", its("/start")).get("name")
if not name:
    # It can have ended already.
    name = until(lambda: next((one["name"] for one in executions() or [] if one["name"] not in known), None), 2)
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
    if until(its_end, 5):
        stop(LATE)
    stop(f"{TOO_LONG}, and Azure didn't confirm that it was stopped. It may still run.")
if status(end) != "Succeeded":
    stop(f"The release command (app.releaseCommand) failed, or didn't finish within {MINUTES} minutes and was stopped: Azure says {status(end)} of it. {EXITS} The next step shows what it wrote.")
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
  return `      # The sign-in to Azure can end after an hour, and the image's build can take most of it.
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
