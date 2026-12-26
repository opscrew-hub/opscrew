# In front of each step's own program in a test of the deploy's steps: Cloud Run's API, with its state
# in the JSON file that FAKE_CLOUD names, and a clock of its own, so no wait takes time. `fails` has
# each `<name> <image>` that never starts, `cancels` each whose change ends the run that asked for it,
# while Google Cloud goes on with it. Nothing is said of those in `silent` once they changed, those in
# `gone` aren't there, and a new version of those in `refuses` is an error. The answer about those in
# `breaks` ends halfway once they changed. A provision makes those in `turns` single once somebody
# asked for them, and a run of the jobs in `starts` begins then, which gives them another etag. The
# deploy's login may only change what `rights` has, and not those in `denied`, nor those in `loses` once the run changed something. `twice` gets the name of a
# worker that may run only once and would have run beside its other version. OpsCrew stopped those in `held`, and somebody started those in `woken` by hand since.
import atexit, copy, http.client, io, json, os, subprocess, time, urllib.error, urllib.request

with open(os.environ["FAKE_CLOUD"]) as file:
    CLOUD = json.load(file)
SAMPLE = "us-docker.pkg.dev/cloudrun/container/hello"
time.time = time.monotonic = lambda: CLOUD["clock"]


def fake_sleep(seconds):
    CLOUD["clock"] += seconds


def fake_keep():
    with open(os.environ["FAKE_CLOUD"], "w") as file:
        json.dump(CLOUD, file)


# A version of a worker can have these, by the type it shares with a service's; a worker's template can't.
FAKE_SERVICES_ONLY = {
    "executionEnvironment": "EXECUTION_ENVIRONMENT_GEN2",
    "maxInstanceRequestConcurrency": 80,
    "scaling": {"maxInstanceCount": 1},
    "sessionAffinity": False,
    "timeout": "300s",
}
time.sleep = fake_sleep
atexit.register(fake_keep)


def fake_run(command, **options):
    assert command == ["gcloud", "auth", "print-access-token"], command
    return subprocess.CompletedProcess(command, 0, "synthetic\n", "")


subprocess.run = fake_run


def fake_part(path):
    """What the infrastructure made: a sample, and of a worker no copy."""
    kind = path.split("/")[0]
    if path not in CLOUD["there"]:
        template = {"containers": [{"image": SAMPLE}], "serviceAccount": "runtime"}
        if kind == "jobs":
            template = {"template": {**template, "maxRetries": 0, "timeout": "300s"}, "taskCount": 1, "parallelism": 1}
        CLOUD["there"][path] = {
            "generation": "1",
            "observedGeneration": "1",
            "uri": "https://shop.example.run.app",
            "labels": {"opscrew-single": CLOUD["singles"].get(path, "false"), **({"opscrew-stopped": "true"} if path in CLOUD.get("held", []) else {})},
            "template": template,
            "terminalCondition": {"state": "CONDITION_SUCCEEDED"},
            **({} if kind == "jobs" else {"latestReadyRevision": "r1", "latestCreatedRevision": "r1"}),
            **({"scaling": {"manualInstanceCount": 1} if path in CLOUD.get("woken", []) else {}} if kind == "workerPools" else {}),
            # The last change that Google Cloud is done with, until when it works on the next, each
            # version by its name, and each copy's image with when it is gone.
            "_done": "1",
            "_until": 0,
            "_revisions": {"r1": copy.deepcopy(template)},
            "_copies": [],
        }
    return CLOUD["there"][path]


def fake_image(template):
    return template.get("template", template)["containers"][0]["image"]


def fake_finish(path, now):
    """Google Cloud is done with the last change of it."""
    if now["generation"] == now["_done"] or CLOUD["clock"] < now["_until"]:
        return
    name, image = path.split("/")[1], fake_image(now["template"])
    now["_done"] = now["generation"]
    works = f"{name} {image}" not in CLOUD.get("fails", [])
    now["terminalCondition"] = {"state": "CONDITION_SUCCEEDED"} if works else {"state": "CONDITION_FAILED", "message": "The container\nended."}
    # After a change that failed, both stay those of the last version that worked.
    if works:
        now["observedGeneration"] = now["generation"]
    if works and "latestCreatedRevision" in now:
        now["latestReadyRevision"] = now["latestCreatedRevision"]


def fake_change(path, now, body):
    name = path.split("/")[1]
    now["generation"] = str(int(now["generation"]) + 1)
    if "template" in body:
        now["template"] = copy.deepcopy(body["template"])
        if "latestCreatedRevision" in now:
            now["latestCreatedRevision"] = f"r{now['generation']}"
            now["_revisions"][now["latestCreatedRevision"]] = copy.deepcopy(body["template"])
    if path.startswith("jobs/"):
        # A job is replaced as a whole, and what is left out gets Google's own value.
        now["labels"] = body.get("labels", {})
        now["template"].setdefault("taskCount", 1)
        now["template"]["template"].setdefault("maxRetries", 3)
    elif "labels" in body:
        now["labels"] = body["labels"]
    if "scaling" in body:
        assert body["scaling"]["scalingMode"] == "MANUAL", body
        now["scaling"] = body["scaling"]
    now["_until"] = CLOUD["clock"] + 30
    if path.startswith("workerPools/"):
        count, at = now["scaling"].get("manualInstanceCount", 0), CLOUD["clock"]
        left = [one for one in now["_copies"] if one["gone"] is None or one["gone"] > at]
        if count and left and now["labels"]["opscrew-single"] == "true":
            CLOUD["twice"].append(name)
        for one in left:
            one["gone"] = one["gone"] or at + 40
        now["_copies"] = left + [{"image": fake_image(now["template"]), "gone": None}] * (count > 0)


class Answer(io.BytesIO):
    pass


class Broken(Answer):
    def read(self, *_):
        raise http.client.IncompleteRead(b"{")


def fake_refuse(url, code, message):
    said = io.BytesIO(json.dumps({"error": {"message": message}}).encode())
    raise urllib.error.HTTPError(url, code, "", {}, said)


def fake_open(request, timeout):
    address, _, query = request.full_url.partition("?")
    start = "https://run.googleapis.com/v2/projects/acme-1/locations/europe-west1/"
    assert address.startswith(start), address
    assert request.get_header("Authorization") == "Bearer synthetic"
    path, _, revision = address[len(start) :].partition("/revisions/")
    name = path.split("/")[1]
    CLOUD["clock"] += 1
    if any(name == one for one in CLOUD.get("gone", [])):
        fake_refuse(address, 404, f"Resource {name} was not found.")
    lost = name in CLOUD.get("loses", []) and bool(CLOUD["changes"])
    # Google Cloud doesn't tell one from the other.
    if path not in CLOUD["rights"] or name in CLOUD.get("denied", []) or lost:
        fake_refuse(address, 403, f"Permission denied on resource '{path}' (or resource may not exist).")
    now = fake_part(path)
    fake_finish(path, now)
    if revision:
        assert request.get_method() == "GET"
        return Answer(json.dumps({"name": f"{path}/revisions/{revision}", "etag": "v", **(FAKE_SERVICES_ONLY if path.startswith("workerPools/") else {}), **now["_revisions"][revision]}).encode())
    if request.get_method() == "GET":
        if name in CLOUD.get("breaks", []) and f"release {name}" in CLOUD["changes"]:
            return Broken()
        if name in CLOUD.get("silent", []) and f"release {name}" in CLOUD["changes"]:
            fake_refuse(address, 503, "Try again.")
        shown = {key: value for key, value in now.items() if not key.startswith("_")}
        if name in CLOUD.get("turns", []):
            now["labels"] = {"opscrew-single": "true"}
        shown["reconciling"] = now["generation"] != now["_done"]
        if shown["reconciling"]:
            shown["terminalCondition"] = {"state": "CONDITION_RECONCILING"}
        shown["etag"] = now["generation"]
        if name in CLOUD.get("starts", []):
            shown["etag"] = "before the run"
        return Answer(json.dumps(shown).encode())
    body = json.loads(request.data)
    if path.startswith("jobs/"):
        if query:
            fake_refuse(address, 400, 'Invalid JSON payload received. Unknown name "updateMask": Cannot bind query parameter.')
        if body.get("etag", now["generation"]) != now["generation"]:
            fake_refuse(address, 409, "The job was changed meanwhile.")
    else:
        assert query == "updateMask=" + ",".join(body), (query, list(body))
    unknown = [key for key in FAKE_SERVICES_ONLY if key in body.get("template", {})]
    if path.startswith("workerPools/") and unknown:
        fake_refuse(address, 400, f'Invalid JSON payload received. Unknown name "{unknown[0]}" at \'worker_pool.template\': Cannot find field.')
    if "template" in body and name in CLOUD.get("refuses", []):
        fake_refuse(address, 409, "Conflict.")
    CLOUD["changes"].append(f"{'release' if 'template' in body else 'stop'} {name}")
    fake_change(path, now, body)
    if "template" in body and f"{name} {fake_image(body['template'])}" in CLOUD.get("cancels", []):
        now["_until"] = CLOUD["clock"] + 120
        raise SystemExit("cancelled")
    return Answer(b"{}")


urllib.request.urlopen = fake_open
