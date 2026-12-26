/**
 * The deploy of the app's workers and scheduled jobs on ECS (feature 110, T11004). A worker is a
 * service beside the web process's. A job is a schedule that starts one exact revision of the job's
 * task definition: each deploy registers a revision and, once everything else runs, moves the
 * schedule to it. A deploy that fails or is cancelled puts all of them back.
 */

/** The start of both names of the container that ends a job's run at its time limit. */
const LIMIT_CONTAINER = "opscrew_limit";

/**
 * ECS has no time limit for a task, but it stops one as soon as an essential container of it ends:
 * this one ends after `seconds`. It ends at once when the job is done before.
 */
export const limitContainer = (image: string, seconds: number) => ({
  name: LIMIT_CONTAINER,
  image,
  essential: true,
  command: ["sh", "-c", `trap 'exit 0' TERM; sleep ${seconds} & wait`],
});

export interface AwsProcessSteps {
  /** The app's cluster, which has the name of its web service and of its schedules' group. */
  readonly serviceName: string;
  readonly region: string;
  readonly workers: readonly string[];
  /** Each job with its task definition, whose image, role and ARNs the step fills in. */
  readonly jobs: readonly {
    readonly name: string;
    readonly taskDefinition: { readonly containerDefinitions: readonly object[] };
  }[];
  /** The Secrets Manager secret of the app's values, where that is their store. */
  readonly secretName: string | undefined;
  /** The role with which the app signs in to its bucket, where it has one. */
  readonly appRole: string | undefined;
  /** The step that signs in to AWS once more after a failure. */
  readonly signIn: string;
}

/** Shared by the three steps, in front of each one's own part. */
const PROGRAM = `import json, os, subprocess, sys, time

BEFORE = os.path.join(os.environ["RUNNER_TEMP"], "opscrew-before")
APP, REGION = os.environ["SERVICE_NAME"], os.environ["AWS_REGION"]
WEB = {"kind": "web", "name": "The web process", "what": "web process", "id": APP}
parts = [WEB, *json.loads(os.environ["PROCESSES"])]
services = [part for part in parts if part["kind"] != "job"]
jobs = [part for part in parts if part["kind"] == "job"]


class Refused(Exception):
    pass


def aws(*words, tries=1):
    """What AWS has, or what it says of a change. Anything else is an error."""
    done = subprocess.run(
        ["aws", *words, "--region", REGION, "--output", "json", "--no-cli-pager"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if done.returncode == 0:
        return json.loads(done.stdout or "{}")
    said = " ".join(done.stderr.split()).rstrip(".") or "no answer"
    if "An error occurred (" in said or tries < 2:
        raise Refused(said)
    time.sleep(5)
    return aws(*words, tries=tries - 1)


def error(title, text):
    print(f"::error title={title}::{text}")


def running():
    """Each of the app's services as it is, by its name."""
    found = {}
    for at in range(0, len(services), 10):
        names = [part["id"] for part in services[at : at + 10]]
        said = aws("ecs", "describe-services", "--cluster", APP, "--services", *names, tries=3)
        found.update({one["serviceName"]: one for one in said["services"] if one.get("status") == "ACTIVE"})
    return found


def schedule(part):
    return aws("scheduler", "get-schedule", "--group-name", APP, "--name", part["id"], tries=3)


def revision_of(timer):
    return timer["Target"]["EcsParameters"]["TaskDefinitionArn"]


# What a change of a schedule may hold. Without any of it, AWS puts its own default there.
KEPT = ("ActionAfterCompletion", "Description", "EndDate", "FlexibleTimeWindow", "GroupName", "KmsKeyArn", "Name")
KEPT += ("ScheduleExpression", "ScheduleExpressionTimezone", "StartDate", "State", "Target")


def move(part, revision):
    """Points the schedule at the revision. Its times, its rights and whether it is on stay as they are."""
    timer = {name: value for name, value in schedule(part).items() if name in KEPT}
    timer["Target"]["EcsParameters"]["TaskDefinitionArn"] = revision
    aws("scheduler", "update-schedule", "--cli-input-json", json.dumps(timer))
    if revision_of(schedule(part)) != revision:
        raise Refused("AWS still has another version of it")


def says(service):
    """Why it doesn't run, as ECS wrote it last."""
    events = service.get("events") or [{}]
    return " ".join(str(events[0].get("message") or "nothing yet").split()).rstrip(".")


def runs(service, revision):
    alone = [one for one in service.get("deployments", []) if one.get("rolloutState") != "FAILED"]
    counts = service.get("runningCount") == service.get("desiredCount")
    return service["taskDefinition"] == revision and len(service.get("deployments", [])) == len(alone) == 1 and counts


def work(wanted, minutes):
    """Those of \`wanted\`, each with its revision, that run it at three looks in a row."""
    good, looks = [], 0
    for _ in range(minutes * 4):
        try:
            now, why = running(), "AWS doesn't have it"
        except Refused as refused:
            now, why = {}, f"AWS didn't say how it is: {refused}"
        good = []
        for part, revision in wanted:
            service = now.get(part["id"])
            if service is not None and runs(service, revision):
                good.append(part["id"])
                part.pop("why", None)
            else:
                part["why"] = why if service is None else f"ECS says of it: {says(service)}"
        # One that ends soon after its start runs for a moment.
        looks = looks + 1 if len(good) == len(wanted) else 0
        if looks > 2:
            break
        time.sleep(15)
    return good if looks > 2 or len(good) < len(wanted) else []
`;

/** Before anything of the app changes. */
const CHECK = `
def version(service):
    """What it runs. A deploy that never ended left another beside it, and that one works."""
    others = [one for one in service.get("deployments", []) if one.get("status") == "ACTIVE" and one.get("runningCount")]
    first = next((one for one in service.get("deployments", []) if one.get("status") == "PRIMARY"), {})
    return others[0]["taskDefinition"] if others and first.get("rolloutState") != "COMPLETED" else service["taskDefinition"]


what, before = "app", {}
try:
    now = running()
    for part in parts:
        what = part["what"]
        if part["kind"] == "job":
            before[part["id"] + " job"] = revision_of(schedule(part))
        elif part["id"] in now:
            before[part["id"]] = version(now[part["id"]])
        else:
            raise Refused("there is no such service")
except Refused as refused:
    error(f"The {what} can't be deployed", f"AWS says of it: {refused}. When it wasn't found, or this role may not read it, this workflow and the app's infrastructure aren't from the same opscrew provision: merge the deploy workflow that the last one wrote, or run it again. The app wasn't changed.")
    sys.exit(1)
# For the step that puts them back.
with open(BEFORE, "w") as file:
    json.dump(before, file)`;

/** A job's container signs in as the app does. */
const ROLE_LINE = `        task["taskRoleArn"] = f"arn:{partition}:iam::{account}:role/{os.environ['APP_ROLE']}"
`;

/** `signsIn`: the app has a role of its own, for its bucket. */
const deployProgram = (signsIn: boolean) => `
try:
    now = running()
except Refused as refused:
    error("The new version can't be checked", f"AWS didn't say how it is: {refused}.")
    sys.exit(1)
part = WEB
try:
    wanted = [(part, now[part["id"]]["taskDefinition"]) for part in services if part["id"] in now]
    good = work(wanted, 5)
    bad = [part for part in services if part["id"] not in good]
    for part in bad:
        error(f"The {part['what']} doesn't run", f"{part.get('why', 'It stopped again soon after its start')}. What it wrote: npx opscrew logs, or the log group in CloudWatch.")
    if bad:
        sys.exit(1)
    identity = aws("sts", "get-caller-identity", tries=3) if jobs else {}
    made = {}
    if jobs:
        account, partition = identity["Account"], identity["Arn"].split(":")[1]
        secret = os.environ.get("APP_SECRET_ID")
        start = f"arn:{partition}:ssm:{REGION}:{account}:"
        if secret:
            start = aws("secretsmanager", "describe-secret", "--secret-id", secret, tries=3)["ARN"]
    # All of them have their new version before the first schedule gets it.
    for part in jobs:
        task = json.loads(os.environ["JOB_TASK_DEFINITIONS"])[part["name"]]
        task["executionRoleArn"] = f"arn:{partition}:iam::{account}:role/{APP}-ecs-exec"
${signsIn ? ROLE_LINE : ""}        container = task["containerDefinitions"][0]
        container.update(json.loads(os.environ["JOB_SETTINGS"]), image=os.environ["IMAGE_URI"])
        for one in container.get("secrets", []):
            one["valueFrom"] = start + one["valueFrom"]
        said = aws("ecs", "register-task-definition", "--cli-input-json", json.dumps(task))
        made[part["id"]] = said["taskDefinition"]["taskDefinitionArn"]
    for part in jobs:
        print(f"The {part['what']} gets {os.environ['IMAGE_URI']}.")
        move(part, made[part["id"]])
except Refused as refused:
    error(f"The {part['what']} didn't get the new version", f"AWS says of it: {refused}.")
    sys.exit(1)`;

const BACK = `
if not os.path.exists(BEFORE):
    # The run changed nothing.
    sys.exit(0)
with open(BEFORE) as file:
    before = json.load(file)
back, lost = [], []


def first(revision):
    """The infrastructure's own, from before the first deploy."""
    return revision.endswith(":1")


def returned(part, revision):
    if first(revision):
        error(f"No version of the {part['what']} ran before it", f"There is nothing to put back: the {part['what']} does nothing until a deploy works.")
    else:
        print(f"::notice title={part['name']} is back::The {part['what']} has the version before it again.")


now = None
try:
    now = running()
except Refused as refused:
    print(f"AWS didn't say how the app is, so all of it goes back: {refused}.")
# None of these waits for another: GitHub ends a cancelled run after about five minutes.
for part in services:
    revision, service = before[part["id"]], (now or {}).get(part["id"])
    try:
        if now is not None and service is None:
            raise Refused("AWS doesn't have it")
        if service and service["taskDefinition"] == revision:
            continue
        if service and not runs(service, service["taskDefinition"]):
            error(f"The {part['what']} didn't get the new version", f"ECS says of it: {says(service)}")
        print(f"The {part['what']} goes back to {revision}.")
        aws("ecs", "update-service", "--cluster", APP, "--service", part["id"], "--task-definition", revision)
        back.append((part, revision))
    except Refused as refused:
        part["why"] = str(refused)
        lost.append(part)
for part in jobs:
    revision = before[part["id"] + " job"]
    try:
        if revision_of(schedule(part)) != revision:
            print(f"The {part['what']} goes back to {revision}.")
            move(part, revision)
            returned(part, revision)
    except Refused as refused:
        part["why"] = str(refused)
        lost.append(part)
good = work(back, 10) if back else []
for part, revision in back:
    if part["id"] in good:
        returned(part, revision)
    else:
        lost.append(part)
for part in lost:
    where = f"schedule {part['id']} in the group {APP}, under Amazon EventBridge" if part["kind"] == "job" else f"service {part['id']} in the cluster {APP}, under Amazon ECS"
    error(f"{part['name']} may not run", f"The version before it of the {part['what']} isn't back: {part.get('why', 'it stopped again soon after its start')}. Look at the {where} in the AWS console, or run this workflow again. You can also revert the commit and push, but keep the deploy workflow as it is now.")`;

/**
 * The steps that check whether the workflow fits the infrastructure (first of all), that move the
 * jobs' schedules to the release (after the services), and that undo a deploy that fails.
 */
export function processSteps(input: AwsProcessSteps): { check: string; deploy: string } {
  const { serviceName, region, workers, jobs, secretName, appRole, signIn } = input;
  if (workers.length + jobs.length === 0) return { check: "", deploy: "" };
  const line = (name: string, value: string) =>
    `\n          ${name}: ${JSON.stringify(value).replaceAll("${{", "${{ '${{' }}")}`;
  const processes = [
    ...workers.map((name) => ({
      kind: "worker",
      name,
      what: `worker ${name}`,
      id: `${serviceName}-${name}`,
    })),
    ...jobs.map(({ name }) => ({ kind: "job", name, what: `scheduled job ${name}`, id: name })),
  ];
  const env = `${line("SERVICE_NAME", serviceName)}${line("AWS_REGION", region)}${line("PROCESSES", JSON.stringify(processes))}`;
  const step = (name: string, variables: string, own: string, when = "") => `      - name: ${name}
${when}        shell: python3 -u {0}
        env:${env}${variables}
        run: |
${`${PROGRAM}${own}`
  .split("\n")
  .map((text) => (text === "" ? "" : `          ${text}`))
  .join("\n")}`;
  const names =
    jobs.length === 0
      ? "the workers"
      : workers.length === 0
        ? "the scheduled jobs"
        : "the workers and the scheduled jobs";
  // Every job has all of the app's settings, which a variable of the step holds only once: Linux
  // takes 128 KB for one.
  let settings = {};
  const definitions = Object.fromEntries(
    jobs.map(({ name, taskDefinition }) => {
      const [first = {}, ...others] = taskDefinition.containerDefinitions;
      const { secrets, environment, ...own } = first as Record<string, unknown>;
      settings = { secrets, environment };
      return [name, { ...taskDefinition, containerDefinitions: [own, ...others] }];
    }),
  );
  return {
    check: `
      # Before anything of the app changes: the infrastructure may be from a later provision.
${step(`Check that ${names} fit this workflow`, "", CHECK)}
`,
    deploy: `

${step(
  jobs.length === 0
    ? "Check that the workers keep running"
    : "Give the scheduled jobs the image and the app's settings",
  jobs.length === 0
    ? ""
    : `${line("JOB_TASK_DEFINITIONS", JSON.stringify(definitions))}${line("JOB_SETTINGS", JSON.stringify(settings))}${secretName === undefined ? "" : line("APP_SECRET_ID", secretName)}${appRole === undefined ? "" : line("APP_ROLE", appRole)}`,
  deployProgram(appRole !== undefined),
)}

${signIn}
${step(
  "Put the app, its workers and its jobs before it back",
  "",
  BACK,
  // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub's syntax.
  "        if: ${{ failure() || cancelled() }}\n",
)}`,
  };
}
