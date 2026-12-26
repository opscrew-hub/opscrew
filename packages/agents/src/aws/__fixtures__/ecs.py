# In front of each step's own program in a test of the deploy's steps: the AWS CLI with ECS and
# EventBridge Scheduler, their state in the JSON file that FAKE_CLOUD names, and a clock of its own, so
# no wait takes time. `fails` has each `<name> <image>` that never runs, `flaps` each that stops again
# and again, `cancels` each whose change ends the run that asked for it, while AWS goes on with it.
# After the first change nobody is told of those in `silent`, those in `gone` aren't there, and a new
# version of those in `refuses` is an error. A provision gives those in `retimed` other times once
# somebody asked for them. The user turned those in `changed` off, and gave them a time zone and a text.
import atexit, copy, json, os, subprocess, time

with open(os.environ["FAKE_CLOUD"]) as file:
    CLOUD = json.load(file)
APP_ID, ACCOUNT = CLOUD["app"], "123456789012"
time.time = time.monotonic = lambda: CLOUD["clock"]


def fake_sleep(seconds):
    CLOUD["clock"] += seconds


def fake_keep():
    with open(os.environ["FAKE_CLOUD"], "w") as file:
        json.dump(CLOUD, file)


time.sleep = fake_sleep
atexit.register(fake_keep)


class Said(Exception):
    """An answer of the AWS CLI's that isn't what was asked for."""


def fake_refused(code, text):
    raise Said(f"\nAn error occurred ({code}) when calling an operation: {text}")


def fake_register(task):
    family = task["family"]
    revision = 2 + sum(arn.rsplit("/", 1)[1].startswith(f"{family}:") for arn in CLOUD["tasks"])
    arn = f"arn:aws:ecs:eu-central-1:{ACCOUNT}:task-definition/{family}:{revision}"
    CLOUD["tasks"][arn] = task
    return arn


def fake_first(family):
    """The infrastructure's own revision."""
    return f"arn:aws:ecs:eu-central-1:{ACCOUNT}:task-definition/{family}:1"


def fake_image(arn):
    task = CLOUD["tasks"].get(arn)
    return "busybox" if task is None else task["containerDefinitions"][0]["image"]


def fake_service(name):
    service = CLOUD["services"].setdefault(
        name, {"deployments": [{"taskDefinition": fake_first(name), "at": -1000}]}
    )
    first, others = service["deployments"][0], service["deployments"][1:]
    works, age = f"{name} {fake_image(first['taskDefinition'])}", CLOUD["clock"] - first["at"]
    up = age >= 30 and works not in CLOUD.get("fails", [])
    if works in CLOUD.get("flaps", []):
        # Long enough to be seen running twice.
        up = up and age // 15 % 3 != 1
    if up:
        # ECS stops the version before it once this one runs.
        others = service["deployments"][1:] = []
    first["up"] = up
    shown = [
        {
            "status": "ACTIVE" if at else "PRIMARY",
            "taskDefinition": one["taskDefinition"],
            "runningCount": int(one.get("up", False)),
            "rolloutState": "COMPLETED" if one.get("up") else "IN_PROGRESS",
        }
        for at, one in enumerate([first, *others])
    ]
    return {
        "serviceName": name,
        "status": "ACTIVE",
        "taskDefinition": first["taskDefinition"],
        "desiredCount": 1,
        "runningCount": sum(one["runningCount"] for one in shown),
        "deployments": shown,
        "events": [{"message": f"({name}) has started\n1 tasks." if up else f"({name}) is unable to run a task."}],
    }


def fake_change(what, name, image, change):
    if name in CLOUD.get("refuses", []):
        fake_refused("ValidationException", "No.")
    CLOUD["changes"].append(f"{what} {name} {image}")
    change()
    if f"{name} {image}" in CLOUD.get("cancels", []):
        raise SystemExit("cancelled")


def fake_schedule(name):
    if name not in CLOUD["schedules"]:
        CLOUD["schedules"][name] = {
            "Arn": f"arn:aws:scheduler:eu-central-1:{ACCOUNT}:schedule/{APP_ID}/{name}",
            "CreationDate": "2026-12-26T00:00:00+00:00",
            "FlexibleTimeWindow": {"Mode": "OFF"},
            "GroupName": APP_ID,
            "Name": name,
            "ScheduleExpression": "cron(0 0 * * ? *)",
            "ScheduleExpressionTimezone": "UTC",
            "State": "ENABLED",
            "Target": {
                "Arn": f"arn:aws:ecs:eu-central-1:{ACCOUNT}:cluster/{APP_ID}",
                "EcsParameters": {"LaunchType": "FARGATE", "TaskDefinitionArn": fake_first(f"{APP_ID}_job_{name}")},
                "RetryPolicy": {"MaximumRetryAttempts": 0},
                "RoleArn": f"arn:aws:iam::{ACCOUNT}:role/{APP_ID}-cron",
            },
        }
    return CLOUD["schedules"][name]


def fake_answer(service, action, words):
    given = dict(zip(words[::2], words[1::2]))
    CLOUD["clock"] += 1
    if (service, action) == ("sts", "get-caller-identity"):
        return {"Account": ACCOUNT, "Arn": f"arn:aws:sts::{ACCOUNT}:assumed-role/deploy/run"}
    if (service, action) == ("secretsmanager", "describe-secret"):
        return {"ARN": f"arn:aws:secretsmanager:eu-central-1:{ACCOUNT}:secret:{given['--secret-id']}-AbCdEf"}
    if (service, action) == ("ecs", "register-task-definition"):
        return {"taskDefinition": {"taskDefinitionArn": fake_register(json.loads(given["--cli-input-json"]))}}
    if (service, action) == ("ecs", "describe-services"):
        assert words[:3] == ["--cluster", APP_ID, "--services"], words
        names = words[3:]
        assert len(names) <= 10
        if CLOUD["changes"] and any(name in CLOUD.get("silent", []) for name in names):
            raise Said('\nCould not connect to the endpoint URL: "https://ecs.eu-central-1.amazonaws.com/"')
        return {"services": [fake_service(name) for name in names if name not in CLOUD.get("gone", [])]}
    if (service, action) == ("ecs", "update-service"):
        name, arn = given["--service"], given["--task-definition"]
        fake_service(name)
        deployments = CLOUD["services"][name]["deployments"]

        def roll():
            if deployments[0]["taskDefinition"] != arn:
                deployments.insert(0, {"taskDefinition": arn, "at": CLOUD["clock"]})

        fake_change("service", name, fake_image(arn), roll)
        return {}
    if (service, action) == ("scheduler", "get-schedule"):
        name = given["--name"]
        assert given["--group-name"] == APP_ID
        if name in CLOUD.get("gone", []):
            fake_refused("ResourceNotFoundException", f"Schedule {name} does not exist.")
        if name in CLOUD.get("changed", []) and not CLOUD["changes"]:
            fake_schedule(name).update(State="DISABLED", ScheduleExpressionTimezone="Asia/Tokyo", Description="Mine")
        shown = copy.deepcopy(fake_schedule(name))
        if name in CLOUD.get("retimed", []):
            CLOUD["schedules"][name]["ScheduleExpression"] = "cron(0 9 * * ? *)"
        return shown
    assert (service, action) == ("scheduler", "update-schedule"), (service, action)
    wanted = json.loads(given["--cli-input-json"])
    was = fake_schedule(wanted["Name"])
    assert not {"Arn", "CreationDate", "LastModificationDate"} & set(wanted), wanted
    arn = wanted["Target"]["EcsParameters"]["TaskDefinitionArn"]
    # All that it doesn't name goes back to a default of AWS's.
    fake_change("schedule", wanted["Name"], fake_image(arn), lambda: CLOUD["schedules"].update({wanted["Name"]: {"Arn": was["Arn"], **wanted}}))
    return {}


def fake_run(command, **options):
    assert command[0] == "aws" and command[-5:] == ["--region", "eu-central-1", "--output", "json", "--no-cli-pager"], command
    try:
        return subprocess.CompletedProcess(command, 0, json.dumps(fake_answer(command[1], command[2], command[3:-5])), "")
    except Said as said:
        return subprocess.CompletedProcess(command, 254, "", str(said))


subprocess.run = fake_run


def fake_rollout():
    """What the shell of the step before does: the app and its workers get the image, and it waits."""
    names = [APP_ID, *(f"{APP_ID}-{name}" for name in json.loads(os.environ.get("WORKER_TASK_DEFINITIONS", "{}")))]
    for name in names:
        arn = fake_register({"family": name, "containerDefinitions": [{"image": os.environ["IMAGE_URI"]}]})
        fake_answer("ecs", "update-service", ["--cluster", APP_ID, "--service", name, "--task-definition", arn])
    for _ in range(40):
        if all(fake_service(name)["runningCount"] == len(fake_service(name)["deployments"]) == 1 for name in names):
            return
        time.sleep(15)
    raise SystemExit("Waiter ServicesStable failed: Max attempts exceeded")
