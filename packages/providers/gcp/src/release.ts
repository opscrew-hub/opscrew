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
const PROGRAM = `
job, region, image = (os.environ[name] for name in ("JOB_NAME", "REGION", "IMAGE_REF"))
place = ["--region", region]


def gcloud(*words, needed=True):
    """The JSON that Google Cloud answers. What it says of an error goes to this run's log."""
    done = subprocess.run(["gcloud", *words, "--format=json", "--quiet"], stdout=subprocess.PIPE, text=True)
    if done.returncode == 0:
        return json.loads(done.stdout or "null")
    if needed:
        stop("Google Cloud refused what the lines above say.", ran=False)
    return None


def idle():
    found = gcloud("run", "jobs", "executions", "list", "--job", job, *place, needed=False)
    return found is not None and all(one.get("status", {}).get("completionTime") for one in found)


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
    found = gcloud("run", "jobs", "executions", "describe", name, *place, needed=False)
    return found if found and found.get("status", {}).get("completionTime") else None


def lines():
    which = f'labels."run.googleapis.com/execution_name"="{name}" AND log_id("run.googleapis.com/stdout")'
    view = ["--bucket=_Default", "--location=global", f"--view={os.environ['LOG_VIEW']}"]
    found = gcloud("logging", "read", which, *view, "--freshness=2h", "--order=desc", "--limit=200", needed=False)
    return [one.get("textPayload") or json.dumps(one.get("jsonPayload", {})) for one in reversed(found or [])]


# Google itself stops it after {MINUTES} minutes; the rest is for its container to start.
end = until(its_end, MINUTES + 10)
late = end is None
if late:
    gcloud("run", "jobs", "executions", "cancel", name, *place, needed=False)
    end = until(its_end, 5)
done = next((one for one in (end or {}).get("status", {}).get("conditions", []) if one["type"] == "Completed"), {})
if done.get("status") == "True" and not late:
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
          IMAGE_REF: \${{ steps.build.outputs.image }}${line("RELEASE_COMMAND", JSON.stringify(input.release.command))}${line("SECRET_NAMES", input.secretNames.join(" "))}${input.variableLines}
        run: |
${program}

`;
}
