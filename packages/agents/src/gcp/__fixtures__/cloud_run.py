# In front of each step's own program in a test of the deploy's steps: Cloud Run's API, with its state
# in the JSON file that FAKE_CLOUD names, and a clock of its own, so no wait takes time. `fails` has
# each `<name> <image>` that never starts, `cancels` each whose change ends the run that asked for it,
# while Google Cloud goes on with it. Nothing is said of those in `silent` once they changed, those in
# `gone` aren't there, and a new version of those in `refuses` is an error. A provision makes
# those in `turns` single once somebody asked for them. `twice` gets the name of a
# worker that may run only once and would have run beside its other version.
import atexit, copy, io, json, os, subprocess, time, urllib.error, urllib.request

with open(os.environ["FAKE_CLOUD"]) as file:
    CLOUD = json.load(file)
SAMPLE = "us-docker.pkg.dev/cloudrun/container/hello"
time.time = time.monotonic = lambda: CLOUD["clock"]


def fake_sleep(seconds):
    CLOUD["clock"] += seconds


def fake_keep():
    with open(os.environ["FAKE_CLOUD"], "w") as file:
        json.dump(CLOUD, file)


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
        CLOUD["there"][path] = {
            "generation": "1",
            "observedGeneration": "1",
            "uri": "https://shop.example.run.app",
            "labels": {"opscrew-single": CLOUD["singles"].get(path, "false")},
            "template": {"template": template, "taskCount": 1} if kind == "jobs" else template,
            "terminalCondition": {"state": "CONDITION_SUCCEEDED"},
            **({} if kind == "jobs" else {"latestReadyRevision": "r1", "latestCreatedRevision": "r1"}),
            **({"scaling": {}} if kind == "workerPools" else {}),
            # Until when Google Cloud works on it, and each copy's image with when it is gone.
            "_until": 0,
            "_copies": [],
        }
    return CLOUD["there"][path]


def fake_image(template):
    return template.get("template", template)["containers"][0]["image"]


def fake_finish(path, now):
    """Google Cloud is done with the last change of it."""
    if now["generation"] == now["observedGeneration"] or CLOUD["clock"] < now["_until"]:
        return
    name, image = path.split("/")[1], fake_image(now["template"])
    now["observedGeneration"] = now["generation"]
    works = f"{name} {image}" not in CLOUD.get("fails", [])
    now["terminalCondition"] = {"state": "CONDITION_SUCCEEDED"} if works else {"state": "CONDITION_FAILED", "message": "The container\nended."}
    if works and "latestCreatedRevision" in now:
        now["latestReadyRevision"] = now["latestCreatedRevision"]


def fake_change(path, now, body):
    name = path.split("/")[1]
    now["generation"] = str(int(now["generation"]) + 1)
    if "template" in body:
        now["template"] = copy.deepcopy(body["template"])
        if "latestCreatedRevision" in now:
            now["latestCreatedRevision"] = f"r{now['generation']}"
    if "scaling" in body:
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


def fake_refuse(url, code, message):
    said = io.BytesIO(json.dumps({"error": {"message": message}}).encode())
    raise urllib.error.HTTPError(url, code, "", {}, said)


def fake_open(request, timeout):
    address, _, query = request.full_url.partition("?")
    start = "https://run.googleapis.com/v2/projects/acme-1/locations/europe-west1/"
    assert address.startswith(start), address
    assert request.get_header("Authorization") == "Bearer synthetic"
    path = address[len(start) :]
    name = path.split("/")[1]
    CLOUD["clock"] += 1
    if any(name == one for one in CLOUD.get("gone", [])):
        fake_refuse(address, 404, f"Resource {name} was not found.")
    now = fake_part(path)
    fake_finish(path, now)
    if request.get_method() == "GET":
        if name in CLOUD.get("silent", []) and f"release {name}" in CLOUD["changes"]:
            fake_refuse(address, 503, "Try again.")
        shown = {key: value for key, value in now.items() if not key.startswith("_")}
        if name in CLOUD.get("turns", []):
            now["labels"] = {"opscrew-single": "true"}
        shown["reconciling"] = now["generation"] != now["observedGeneration"]
        return Answer(json.dumps(shown).encode())
    body = json.loads(request.data)
    assert query == "updateMask=" + ",".join(body), (query, list(body))
    if "template" in body and name in CLOUD.get("refuses", []):
        fake_refuse(address, 409, "Conflict.")
    CLOUD["changes"].append(f"{'stop' if list(body) == ['scaling'] else 'release'} {name}")
    fake_change(path, now, body)
    if "template" in body and f"{name} {fake_image(body['template'])}" in CLOUD.get("cancels", []):
        now["_until"] = CLOUD["clock"] + 120
        raise SystemExit("cancelled")
    return Answer(b"{}")


urllib.request.urlopen = fake_open
