// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub's syntax, not JavaScript templates.
/**
 * The app's release command on Google Cloud (feature 104, plan.md decision 12). On Cloud Run it is a
 * job in the infrastructure, which a deploy gives the new image and the app's settings and starts
 * before the service gets that image. On a Compute Engine server the start of the deploy's own
 * program and then the command run in a step of their own.
 */
import type { ManagedCloudRelease } from "@opscrew/contracts";

/** `text` for a program in the workflow, where `${{` would be an expression of GitHub's. */
const quoted = (value: unknown) => JSON.stringify(value).replaceAll("${{", "$\\u007b{");

/**
 * The start of both programs that a deploy with a release command runs on a Compute Engine server.
 * What a cancelled run left goes on over there, and two at once would run the command twice, or give
 * one deploy's files to the other. A step that hangs holds the lock too, so the wait has an end. A
 * run that was itself cancelled while it waited has no connection to print to, and ends at that line.
 */
const ALONE = `import fcntl, sys, time

held = open("/run/opscrew-release.lock", "w")
for attempt in range(211):
    try:
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        break
    except OSError:
        if attempt == 0:
            print("Another deploy is still at work on the server. This one goes on once that has ended.", flush=True)
        time.sleep(10)
else:
    sys.exit("Another deploy was still at work on the server after 35 minutes, so the new version was not started. Run this workflow again once that has ended. If it doesn't end, restart the server in the Google Cloud console: the app starts again with it.")
if attempt > 0:
    print("The other deploy has ended.", flush=True)

`;

/** `program`, the deploy program of a Compute Engine server, for an app with a release command. */
export function aloneOnServer(program: string): string {
  return `${ALONE}${program}`;
}

/**
 * What runs the release command on a Compute Engine server: `program`, its deploy program, as far as
 * the new image's pull, and then the command. The deploy runs `program` itself in a later step, so
 * a run that is cancelled during the command, which goes on over there, starts no new version.
 */
export function serverReleaseProgram(program: string, release: ManagedCloudRelease): string {
  const pulled = `run(*compose("next.json", "pull", "app"))\n`;
  // The deploy program restarts Caddy when this file changes, so only that program writes it.
  const [start = "", rest] = program.split(pulled);
  const [before, after] = start.split(/^caddy = .*\n/m);
  if (rest === undefined || after === undefined) {
    throw new Error("The server's deploy program doesn't pull the new image.");
  }
  // The new version's file is the deploy step's: what runs there, or ran, is told by it.
  const own = `${before}${after}${pulled}`.replaceAll('"next.json"', '"release.json"');
  return aloneOnServer(`${release.program}
${own}status = in_compose(compose("release.json"), image, ${quoted(release.command)}, list(secrets), HOME + "/release.log")
os.remove(HOME + "/release.json")
if status != 0:
    how = LATE if status is None else f"The release command (app.releaseCommand) ended with status {status}."
    sys.exit(f"{how} {RELEASE_FAILED} All it wrote is on the server, in {HOME}/release.log.")`);
}

/** The step's own program on Cloud Run, after core's (`ManagedCloudRelease.program`). */
const PROGRAM = `import http.client, urllib.error, urllib.parse, urllib.request

job, project, region, image = (os.environ[name] for name in ("JOB_NAME", "PROJECT_ID", "REGION", "IMAGE_REF"))
place = ["--region", region]
name = None


def refused():
    """The deploy's login has its rights on this job alone, so nothing else will help."""
    goes_on = "It was started and may still run. " if name else ""
    stop(f"{goes_on}The deploy's login has no rights on the Cloud Run job {job}, or it is gone. Was a run of opscrew provision approved minutes ago? Then only run this workflow again some minutes later. Otherwise run opscrew provision, and merge the deploy workflow that it writes.", ran=name is not None)


def gcloud(*words, needed=True):
    """The JSON that Google Cloud answers. What it says of an error goes to this run's log."""
    done = subprocess.run(["gcloud", *words, "--format=json", "--quiet"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    print(done.stderr or "", end="", file=sys.stderr, flush=True)
    if done.returncode == 0:
        return json.loads(done.stdout or "null")
    if needed and any(sign in (done.stderr or "") for sign in ("PERMISSION_DENIED", "does not have permission")):
        refused()
    if needed:
        stop("Google Cloud refused what the lines above say.", ran=False)
    return None


def executions(path, change=False):
    """The same of the job's runs, from the job itself: gcloud asks the whole project for them. None: no answer."""
    sign_in = subprocess.run(["gcloud", "auth", "print-access-token"], stdout=subprocess.PIPE, text=True)
    if sign_in.returncode != 0:
        return None
    request = urllib.request.Request(
        f"https://run.googleapis.com/v2/projects/{project}/locations/{region}/jobs/{job}/executions{path}",
        data=b"{}" if change else None,
        headers={"Authorization": f"Bearer {sign_in.stdout.strip()}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as answer:
            return json.load(answer)
    except urllib.error.HTTPError as error:
        print(f"Google Cloud answered HTTP {error.code} about the runs of {job}.", flush=True)
        # Google Cloud may not know a run yet that it just started.
        if error.code == 403 or (error.code == 404 and name is None):
            refused()
    except (OSError, ValueError, http.client.HTTPException) as error:
        print(f"Google Cloud didn't answer about the runs of {job} ({type(error).__name__}).", flush=True)
    return None


def idle():
    page = ""
    while True:
        found = executions(f"?pageSize=100{page}")
        if found is None or not all(one.get("completionTime") for one in found.get("executions", [])):
            return False
        if not found.get("nextPageToken"):
            return True
        page = f"&pageToken={urllib.parse.quote(found['nextPageToken'], safe='')}"


# One that a cancelled deploy left ends first: two never run at once. Google stops it in time.
if not until(idle, MINUTES + 5):
    stop("The release command of an earlier deploy still runs, or Google Cloud didn't say whether it does.", ran=False)

words, clean = release_words(image, json.loads(os.environ["RELEASE_COMMAND"]), os.environ["SECRET_NAMES"].split())
mark = ":opscrew:"
while any(mark in word for word in words):
    mark += ":"
settings, secrets = os.environ.get("APP_SETTINGS"), os.environ.get("APP_SECRETS")
gcloud(
    *("run", "jobs", "update", job, *place, f"--image={image}"),
    f"--command=^{mark}^{words[0]}",
    f"--args=^{mark}^{mark.join(words[1:])}",
    f"--set-env-vars={settings}" if settings else "--clear-env-vars",
    f"--set-secrets={secrets}" if secrets else "--clear-secrets",
)
name = gcloud("run", "jobs", "execute", job, *place, "--async")["metadata"]["name"]


def its_end():
    found = executions(f"/{name}")
    return found if found and found.get("completionTime") else None


def lines():
    which = f'labels."run.googleapis.com/execution_name"="{name}" AND log_id("run.googleapis.com/stdout")'
    view = ["--bucket=_Default", "--location=global", f"--view={os.environ['LOG_VIEW']}"]
    found = gcloud("logging", "read", which, *view, "--freshness=2h", "--order=desc", "--limit=200", needed=False)
    return [one.get("textPayload") or json.dumps(one.get("jsonPayload", {})) for one in reversed(found or [])]


# Google itself stops it after {MINUTES} minutes; the rest is for its container to start.
end = until(its_end, MINUTES + 10)
late = end is None
if late:
    executions(f"/{name}:cancel", change=True)
    end = until(its_end, 5)
done = next((one for one in (end or {}).get("conditions", []) if one.get("type") == "Completed"), {})
if done.get("state") == "CONDITION_SUCCEEDED" and not late:
    print("The release command (app.releaseCommand) finished.")
    sys.exit(0)
if clean:
    show(gathered(lines, 3))
else:
    print(UNCLEAN)
how = f"The release command (app.releaseCommand) failed, or didn't finish within {MINUTES} minutes and was stopped. Google Cloud says of it: {done.get('message')} {EXITS}"
if late:
    how = LATE if end else f"{TOO_LONG}, and Google Cloud didn't confirm that it was stopped. It may still run."
stop(f"{how} All it wrote is in the Google Cloud console: Cloud Run, Jobs, {job}, {name}.")`;

/** The step that runs the release command on Cloud Run, between the image's push and its deploy. */
export function cloudRunReleaseStep(input: {
  readonly release: ManagedCloudRelease;
  readonly job: string;
  readonly region: string;
  /** The GitHub variable with the project's id. */
  readonly projectIdVar: string;
  readonly secretNames: readonly string[];
  /** The lines of the deploy step's `env` with the app's settings and the names of its secrets. */
  readonly variableLines: string;
}): string {
  const line = (name: string, value: string) =>
    `\n          ${name}: ${JSON.stringify(value).replaceAll("${{", "${{ '${{' }}")}`;
  const program = `${input.release.program}${PROGRAM}`
    .split("\n")
    .map((text) => (text === "" ? "" : `          ${text}`))
    .join("\n");
  return `      # In the new image, with the app's own settings. The service still runs the version before it.
      - name: Run the release command (app.releaseCommand)
        shell: python3 -u {0}
        env:${line("JOB_NAME", input.job)}${line("LOG_VIEW", input.job)}${line("REGION", input.region)}
          PROJECT_ID: \${{ vars.${input.projectIdVar} }}
          IMAGE_REF: \${{ steps.build.outputs.image }}${line("RELEASE_COMMAND", JSON.stringify(input.release.command))}${line("SECRET_NAMES", input.secretNames.join(" "))}${input.variableLines}
        run: |
${program}

`;
}
