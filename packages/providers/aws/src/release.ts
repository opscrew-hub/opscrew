// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub's syntax, not JavaScript templates.
/**
 * The app's release command on AWS (feature 104, plan.md decision 12): one ECS task that a deploy
 * starts in the new image, with the web service's size, network and settings, before that image
 * goes to the service. The deploy waits for its exit status.
 */
import type { ManagedCloudAppServices, ManagedCloudRelease } from "@opscrew/contracts";
import type { AwsTarget } from "@opscrew/plan-schema";
import { AwsProviderError } from "./connector";

/** The task's container, and the end of its task definition's family: no worker can be called so. */
export const AWS_RELEASE_CONTAINER = "opscrew_release";
export const AWS_RELEASE_FAMILY = "_release";

/** Why `target` can't run a release command, for a compute without one-off containers. */
export function awsReleaseRefusal(
  target: Pick<AwsTarget, "compute">,
): ManagedCloudAppServices["releaseCommand"] {
  const why = {
    "lambda-web":
      "Lambda runs an image only to answer requests, so a deploy can't run one command in it and know how that ended",
    "lambda-event":
      "Lambda runs an image only to answer events, so a deploy can't run one command in it and know how that ended",
    "lightsail-containers":
      "Lightsail Containers runs an image only as the app itself, so a deploy can't run one command in it first",
  }[target.compute as string];
  if (why === undefined) return undefined;
  return {
    refused: `${why}. OpsCrew doesn't run a release command (app.releaseCommand) on ${target.compute}.`,
    hint: "Run `opscrew design --set compute.service=ecs-fargate` or `--set compute.service=ec2-compose` (one server), which run it with each deploy.",
  };
}

/** @throws AwsProviderError for a release command on a compute that can't run it. */
export function requireAwsRelease(
  target: Pick<AwsTarget, "compute">,
  release: ManagedCloudRelease | undefined,
): void {
  const refusal = release === undefined ? undefined : awsReleaseRefusal(target);
  if (refusal !== undefined) {
    throw new AwsProviderError("INVALID_INPUT", refusal.refused, { hint: refusal.hint });
  }
}

/** What the deploy role may do for the release command: start, follow and stop its own task. */
export function hclReleaseStatements(): string {
  const arn = (rest: string) =>
    `arn:\${local.partition}:ecs:\${var.aws_region}:\${local.account_id}:${rest}`;
  const onCluster = `
        Condition = {
          ArnEquals = { "ecs:cluster" = "${arn("cluster/${local.resource_name}")}" }
        }`;
  return `,
      {
        Sid       = "StartReleaseCommand"
        Effect    = "Allow"
        Action    = ["ecs:RunTask"]
        Resource  = "${arn(`task-definition/\${local.resource_name}${AWS_RELEASE_FAMILY}:*`)}"${onCluster}
      },
      {
        Sid       = "FindReleaseCommand"
        Effect    = "Allow"
        Action    = ["ecs:ListTasks"]
        Resource  = "${arn("container-instance/${local.resource_name}/*")}"${onCluster}
      },
      {
        Sid      = "FollowReleaseCommand"
        Effect   = "Allow"
        Action   = ["ecs:DescribeTasks", "ecs:StopTask"]
        Resource = "${arn("task/${local.resource_name}/*")}"
      },
      {
        Sid      = "ReadReleaseCommandLog"
        Effect   = "Allow"
        Action   = ["logs:GetLogEvents"]
        Resource = "arn:\${local.partition}:logs:\${var.aws_region}:\${local.account_id}:log-group:/opscrew/\${var.app_name}/\${var.environment}/app:log-stream:${AWS_RELEASE_CONTAINER}/*"
      }`;
}

/** The start of both steps' programs, after core's (`ManagedCloudRelease.program`). */
const ASKING = `
service, region = os.environ["SERVICE_NAME"], os.environ["AWS_REGION"]


def aws(*words, needed=True):
    """The JSON that AWS answers. What it says of an error goes to this run's log."""
    done = subprocess.run(
        ["aws", *words, "--region", region, "--output", "json", "--no-cli-pager"], stdout=subprocess.PIPE, text=True
    )
    if done.returncode == 0:
        return json.loads(done.stdout or "null")
    if needed:
        stop("AWS refused what the lines above say.", ran=False)
    return None
`;

const WAIT = `

def earlier():
    """Those of earlier deploys whose containers aren't gone: one that is stopped has up to 30 seconds."""
    known = []
    for wanted in ("RUNNING", "STOPPED"):
        which = ["--family", os.environ["TASK_FAMILY"], "--desired-status", wanted]
        found = aws("ecs", "list-tasks", "--cluster", service, *which, needed=False)
        if found is None:
            return None
        known += found["taskArns"]
    if not known:
        return []
    found = aws("ecs", "describe-tasks", "--cluster", service, "--tasks", *known[:100], needed=False)
    return None if found is None else [one["taskArn"] for one in found["tasks"] if one["lastStatus"] != "STOPPED"]


# One that a cancelled deploy left ends first: two never run at once.
until(lambda: earlier() == [], MINUTES)
for left in earlier() or []:
    aws("ecs", "stop-task", "--cluster", service, "--task", left, "--reason", "It took too long", needed=False)
if not until(lambda: earlier() == [], 5):
    stop("The release command of an earlier deploy still runs, or AWS didn't say whether it does.", ran=False)`;

/** The step's program; with `appRole`, the end of the name of the role the app has, it gets that. */
const run = (appRole: string | undefined, execRoleSuffix = "-ecs-exec") => `
image, group = os.environ["IMAGE_URI"], os.environ["LOG_GROUP"]
identity = aws("sts", "get-caller-identity")
account, partition = identity["Account"], identity["Arn"].split(":")[1]
names = os.environ["SECRET_NAMES"].split()
words, clean = release_words(image, json.loads(os.environ["RELEASE_COMMAND"]), names)
task = json.loads(os.environ["TASK_DEFINITION"])
task["executionRoleArn"] = f"arn:{partition}:iam::{account}:role/{service}${execRoleSuffix}"${
  appRole === undefined
    ? ""
    : `
# The role the app signs in to its bucket with.
task["taskRoleArn"] = f"arn:{partition}:iam::{account}:role/{service}${appRole}"`
}
container = task["containerDefinitions"][0]
container.update(image=image, entryPoint=words[:1], command=words[1:])
secret = os.environ.get("APP_SECRET_ID")
release_db_secret = os.environ.get("RELEASE_DB_SECRET_ID")
release_db_ssm_prefix = os.environ.get("RELEASE_DB_SSM_PREFIX")
release_db_names = set(os.environ.get("RELEASE_DB_SECRET_NAMES", "").split())
if secret:
    start = aws("secretsmanager", "describe-secret", "--secret-id", secret)["ARN"]
else:
    start = f"arn:{partition}:ssm:{region}:{account}:"
release_start = aws("secretsmanager", "describe-secret", "--secret-id", release_db_secret)["ARN"] if release_db_secret else None
for one in container.get("secrets", []):
    if one["name"] in release_db_names and release_start:
        one["valueFrom"] = f"{release_start}:{one['name']}::"
    elif one["name"] in release_db_names and release_db_ssm_prefix:
        one["valueFrom"] = f"arn:{partition}:ssm:{region}:{account}:parameter{release_db_ssm_prefix}/{one['name']}"
    else:
        one["valueFrom"] = start + one["valueFrom"]

made = aws("ecs", "register-task-definition", "--cli-input-json", json.dumps(task))
# Where the app itself runs, as the infrastructure has it.
found = aws("ecs", "describe-services", "--cluster", service, "--services", service)["services"]
if not found:
    stop(f"AWS has no service {service} for the app. Run opscrew provision, then this workflow again.", ran=False)
network, places = found[0].get("networkConfiguration"), found[0].get("capacityProviderStrategy")
where = ["--capacity-provider-strategy", json.dumps(places)] if places else ["--launch-type", "FARGATE"]
if network:
    where += ["--network-configuration", json.dumps(network)]
token = f"release-{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_RUN_ATTEMPT']}"
arn = made["taskDefinition"]["taskDefinitionArn"]
begun = aws("ecs", "run-task", "--cluster", service, "--task-definition", arn, "--client-token", token, *where)
if not begun["tasks"]:
    why = ", ".join(str(one.get("reason")) for one in begun["failures"])
    stop(f"AWS had no place for its container ({why}).", ran=False)
its = begun["tasks"][0]["taskArn"]
stream = f"{container['name']}/{container['name']}/{its.rsplit('/', 1)[1]}"


def its_end():
    found = aws("ecs", "describe-tasks", "--cluster", service, "--tasks", its, needed=False)
    tasks = (found or {}).get("tasks") or [{}]
    return tasks[0] if tasks[0].get("lastStatus") == "STOPPED" else None


def lines():
    known = ("logs", "get-log-events", "--log-group-name", group, "--log-stream-name", stream)
    return [event["message"] for event in (aws(*known, needed=False) or {}).get("events", [])]


end = until(its_end)
late = end is None
if late:
    aws("ecs", "stop-task", "--cluster", service, "--task", its, "--reason", "It took too long", needed=False)
    end = until(its_end, 5) or {}
ran = (end.get("containers") or [{}])[0]
status = ran.get("exitCode")
if status == 0 and not late:
    print("The release command (app.releaseCommand) finished.")
    sys.exit(0)
why = ran.get("reason") or end.get("stoppedReason")
if status is None and not late and not end.get("startedAt"):
    stop(f"AWS couldn't start its container: {why}.", ran=False)
if clean:
    show(gathered(lines, 1))
else:
    print(UNCLEAN)
where = f"All it wrote is in CloudWatch, in the log group {group} under {stream}."
how = f"The release command (app.releaseCommand) ended with status {status}."
if status is None:
    how = f"AWS stopped the release command (app.releaseCommand) before its end: {why}."
if late:
    how = LATE if end else f"{TOO_LONG}, and AWS didn't confirm that it was stopped. It may still run."
stop(f"{how} {where}")`;

const block = (program: string) =>
  program
    .split("\n")
    .map((text) => (text === "" ? "" : `          ${text}`))
    .join("\n");

/**
 * The steps that run the release command, between the image's push and its rollout. A sign-in to
 * AWS ends after an hour, and each of these waits can take more than half of it: for the command
 * of an earlier deploy, for this one, and for the rollout.
 */
export function awsReleaseSteps(input: {
  readonly release: ManagedCloudRelease;
  readonly serviceName: string;
  readonly region: string;
  readonly logGroup: string;
  /** The release task's definition, whose image, role and ARNs the step fills in. */
  readonly taskDefinition: { readonly family: string };
  readonly secretNames: readonly string[];
  /** The Secrets Manager secret of the app's values, where that is their store. */
  readonly secretName: string | undefined;
  /** Optional separate DB owner login override for `ec2-ebs-postgres` migrations (ADR 0037). */
  readonly releaseDbOwner?: {
    readonly secretNames: readonly string[];
    readonly secretName?: string;
    readonly ssmPrefix?: string;
  };
  /** The end of the name of the app's own role, when it has one. */
  readonly appRole: string | undefined;
  /** The step that signs in to AWS once more. */
  readonly signIn: string;
}): string {
  const line = (name: string, value: string) =>
    `\n          ${name}: ${JSON.stringify(value).replaceAll("${{", "${{ '${{' }}")}`;
  const place = `${line("SERVICE_NAME", input.serviceName)}${line("AWS_REGION", input.region)}`;
  const { program } = input.release;
  const owner = input.releaseDbOwner;
  const ownerEnv =
    owner === undefined || owner.secretNames.length === 0
      ? ""
      : `${line("RELEASE_DB_SECRET_NAMES", owner.secretNames.join(" "))}${owner.secretName === undefined ? "" : line("RELEASE_DB_SECRET_ID", owner.secretName)}${owner.ssmPrefix === undefined ? "" : line("RELEASE_DB_SSM_PREFIX", owner.ssmPrefix)}`;
  const execSuffix =
    owner !== undefined && owner.secretNames.length > 0 ? "-ecs-release-exec" : "-ecs-exec";
  return `      # A sign-in lasts an hour, and the image's build can take most of it, as can each step below.
${input.signIn}
      - name: Wait for the release command of an earlier deploy
        shell: python3 -u {0}
        env:${place}${line("TASK_FAMILY", input.taskDefinition.family)}
        run: |
${block(`${program}${ASKING}${WAIT}`)}

${input.signIn}
      # In the new image, with the app's own settings. The service still runs the version before it.
      - name: Run the release command (app.releaseCommand)
        shell: python3 -u {0}
        env:${place}${line("LOG_GROUP", input.logGroup)}${line("RELEASE_COMMAND", JSON.stringify(input.release.command))}${line("SECRET_NAMES", input.secretNames.join(" "))}${input.secretName === undefined ? "" : line("APP_SECRET_ID", input.secretName)}${ownerEnv}${line("TASK_DEFINITION", JSON.stringify(input.taskDefinition))}
        run: |
${block(`${program}${ASKING}${run(input.appRole, execSuffix)}`)}

${input.signIn}
`;
}
