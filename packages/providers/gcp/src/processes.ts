/**
 * The app's workers and scheduled jobs on Cloud Run (feature 110, T11002): each worker is a worker
 * pool, and each job a Cloud Run job that Cloud Scheduler starts at its times. The infrastructure
 * makes them, with their names, times and rights. Each deploy gives them the app's image, their
 * command and size and the app's settings; until the first one, no worker runs.
 */
import type {
  ManagedCloudJob,
  ManagedCloudRenderedFile,
  ManagedCloudWorker,
} from "@opscrew/contracts";
import { GcpProviderError } from "./connector";
import { hashedGcpId, hclString } from "./hcl";
import { gcpContainerSize } from "./sizes";

export interface GcpProcesses {
  readonly workers?: readonly ManagedCloudWorker[];
  readonly jobs?: readonly ManagedCloudJob[];
}

/** The app whose worker or job it is. */
interface Owner {
  readonly appName: string;
  readonly environment: string;
}

const rawName = ({ appName, environment }: Owner, name: string) =>
  `${appName}-${environment}-${name}`;

/** A worker pool can't have the name of a service in its region, and none is longer than 49. */
export const gcpWorkerPoolName = (app: Owner, name: string): string =>
  hashedGcpId("opscrew-worker", rawName(app, name), 49);

/** The name of a job, and of what starts it. */
export const gcpJobName = (app: Owner, name: string): string =>
  hashedGcpId("opscrew-job", rawName(app, name), 49);

function checkedLimits(what: string, memoryMb: number): { cpu: string; memory: string } {
  const size = gcpContainerSize(memoryMb);
  if (size === undefined) {
    throw new GcpProviderError(
      "INVALID_INPUT",
      `The ${what} gets ${memoryMb} MB of memory, and Cloud Run gives a container at most 32768 MB. Give it less (processes in opscrew/plan.yaml).`,
    );
  }
  return { cpu: String(size.cpu), memory: `${size.memoryMb}Mi` };
}

/**
 * On a worker pool that `stopApp` stopped, until `startApp`: a deploy gives it the new version and no
 * copy. A count of zero alone doesn't say so, since every worker has that before its first deploy.
 */
export const STOPPED_LABEL = "opscrew-stopped";

/** Google's samples: what a worker or a job has until the first deploy is no version of the app. */
export const SAMPLES = "us-docker.pkg.dev/cloudrun/container/";

/** `processes.tf`; none for an app without a worker or a job. */
export function renderProcesses(
  app: Owner,
  { workers = [], jobs = [] }: GcpProcesses,
): ManagedCloudRenderedFile[] {
  if (workers.length + jobs.length === 0) return [];
  const map = (entries: readonly (readonly [string, string])[]) =>
    entries.map(([name, value]) => `    ${hclString(name)} = ${value}`).join("\n");
  const network = (by: string) =>
    `vpc_access {
  egress = "PRIVATE_RANGES_ONLY"
  network_interfaces {
    network    = local.active_vpc_name
    subnetwork = google_compute_subnetwork.app.name
  }
}`
      .split("\n")
      .map((line) => `${by}${line}`)
      .join("\n");
  const workerBlock =
    workers.length === 0
      ? ""
      : `
# The app's workers. Nothing can connect to them. Until the first deploy none runs.
locals {
  workers = {
${map(
  workers.map(({ name, single }) => [
    name,
    `{ pool = ${hclString(gcpWorkerPoolName(app, name))}, single = ${single} }`,
  ]),
)}
  }
}

# The deploy may change them, and no other app's.
resource "google_cloud_run_v2_worker_pool_iam_member" "deploy" {
  for_each = local.workers

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_worker_pool.worker[each.key].name
  role     = "roles/run.developer"
  member   = "serviceAccount:\${google_service_account.deploy.email}"
}

resource "google_cloud_run_v2_worker_pool" "worker" {
  for_each = local.workers

  name                = each.value.pool
  location            = var.region
  deletion_protection = false

  # Whether it may never run twice: the deploy then stops the old version before it starts the new one.
  labels = {
    opscrew-single = tostring(each.value.single)
  }

  scaling {
    scaling_mode          = "MANUAL"
    manual_instance_count = 0
  }

  template {
    service_account = google_service_account.runtime.email

${network("    ")}

    containers {
      image = var.container_image
    }
  }

  # Each deploy sets these: the image, the command, the size, the app's settings and the copies.
  lifecycle {
    ignore_changes = [
      scaling,
      template[0].containers,
      template[0].labels,
      client,
      client_version,
    ]
  }
}
`;
  const jobBlock =
    jobs.length === 0
      ? ""
      : `
# The app's scheduled jobs, at their times in UTC. A run that failed isn't repeated, and one that
# still runs when the next is due is stopped then.
locals {
  jobs = {
${map(
  jobs.map(({ name, schedule, timeoutSeconds }) => [
    name,
    `{ job = ${hclString(gcpJobName(app, name))}, login = ${hclString(hashedGcpId("cron", rawName(app, name), 30))}, schedule = ${hclString(schedule)}, timeout = "${timeoutSeconds}s" }`,
  ]),
)}
  }
}

resource "google_cloud_run_v2_job" "job" {
  for_each = local.jobs

  name                = each.value.job
  location            = var.region
  deletion_protection = false

  template {
    task_count  = 1
    parallelism = 1

    template {
      service_account = google_service_account.runtime.email
      timeout         = each.value.timeout
      max_retries     = 0

${network("      ")}

      # A sample that ends at once, until the first deploy.
      containers {
        image = "${SAMPLES}job"
      }
    }
  }

  # Each deploy sets these: the image, the command, the size and the app's settings.
  lifecycle {
    ignore_changes = [
      template[0].labels,
      template[0].template[0].containers,
      client,
      client_version,
    ]
  }
}

# The deploy may change them, and no other app's.
resource "google_cloud_run_v2_job_iam_member" "deploy" {
  for_each = local.jobs

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_job.job[each.key].name
  role     = "roles/run.developer"
  member   = "serviceAccount:\${google_service_account.deploy.email}"
}

# What starts a job has a login of its own, which may start that job and nothing else.
resource "google_service_account" "schedule" {
  for_each = local.jobs

  account_id   = each.value.login
  display_name = "Starts the scheduled job \${each.key}"
}

resource "google_cloud_run_v2_job_iam_member" "schedule" {
  for_each = local.jobs

  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_job.job[each.key].name
  role     = "roles/run.invoker"
  member   = "serviceAccount:\${google_service_account.schedule[each.key].email}"
}

resource "google_cloud_scheduler_job" "job" {
  for_each = local.jobs

  name             = each.value.job
  region           = var.region
  schedule         = each.value.schedule
  time_zone        = "Etc/UTC"
  attempt_deadline = "180s"
  paused           = var.stopped

  retry_config {
    retry_count = 0
  }

  http_target {
    http_method = "POST"
    uri         = "https://run.googleapis.com/v2/projects/\${var.project_id}/locations/\${var.region}/jobs/\${google_cloud_run_v2_job.job[each.key].name}:run"

    oauth_token {
      service_account_email = google_service_account.schedule[each.key].email
    }
  }

  depends_on = [google_cloud_run_v2_job_iam_member.schedule]
}
`;
  return [
    {
      path: "processes.tf",
      content: `# What the app runs beside its web process, from the same image.
${workerBlock}${jobBlock}`,
      kind: "iac",
    },
  ];
}

/** Shared by the three steps, in front of each one's own part. */
const PROGRAM = `import http.client, json, os, subprocess, sys, time, urllib.error, urllib.request

CHANGED = os.path.join(os.environ["RUNNER_TEMP"], "opscrew-processes")
WEB = os.path.join(os.environ["RUNNER_TEMP"], "opscrew-web")
PLACE = f"projects/{os.environ['PROJECT_ID']}/locations/{os.environ['REGION']}/"
login = {"text": "", "at": 0.0}


class Refused(Exception):
    pass


class Final(Refused):
    """What another look can't change."""


def token():
    if time.time() - login["at"] > 600:
        done = subprocess.run(["gcloud", "auth", "print-access-token"], stdout=subprocess.PIPE, text=True)
        if done.returncode != 0:
            raise Refused("gcloud got no sign-in")
        login.update(text=done.stdout.strip(), at=time.time())
    return login["text"]


def ask(path, change=None, fields="", tries=3):
    """What Google Cloud has, or what it says of a change. Anything else is an error."""
    request = urllib.request.Request(
        f"https://run.googleapis.com/v2/{PLACE}{path}" + (f"?updateMask={fields}" if fields else ""),
        method="GET" if change is None else "PATCH",
        data=None if change is None else json.dumps(change).encode(),
        headers={"Authorization": f"Bearer {token()}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as answer:
            return json.load(answer)
    except urllib.error.HTTPError as error:
        try:
            said = json.load(error)["error"]["message"]
        except (KeyError, TypeError, ValueError, OSError, http.client.HTTPException):
            said = "nothing more"
        problem = f"HTTP {error.code}, {' '.join(said.split())}"
        if error.code == 403:
            raise Final(f"{problem} The deploy's login has no rights on {path}, or it is gone. Was a run of opscrew provision approved minutes ago? Then only run this workflow again some minutes later, and a single worker that this run stopped stays stopped until then. Otherwise run opscrew provision, and merge the deploy workflow that it writes") from None
        if error.code == 404:
            raise Final(f"{problem} This workflow and the app's infrastructure aren't from the same opscrew provision: merge the deploy workflow that the last one wrote, or run it again") from None
        if error.code < 500:
            raise Refused(problem) from None
    except (OSError, ValueError, http.client.HTTPException) as error:
        problem = f"no answer ({type(error).__name__})"
    if change is not None or tries < 2:
        raise Refused(problem)
    time.sleep(5)
    return ask(path, tries=tries - 1)


def error(title, text):
    print(f"::error title={title}::{text}")


def settled(part, minutes=5):
    """The part as it is once Google Cloud is done with its last change, a cancelled run's too."""
    for _ in range(minutes * 12):
        try:
            now = ask(part["path"], tries=1)
            # After a change that failed, observedGeneration stays that of the version before it.
            if not now.get("reconciling") and now.get("terminalCondition", {}).get("state") not in ("CONDITION_PENDING", "CONDITION_RECONCILING"):
                return now
            part["why"] = f"Google Cloud was still at work on it after {minutes} minutes"
        except Final:
            raise
        except Refused as refused:
            part["why"] = f"Google Cloud didn't say how it is: {refused}"
        time.sleep(5)
    return None


MISFIT = "This workflow and the app's infrastructure don't agree on whether it may run only once (single in opscrew/plan.yaml): merge the deploy workflow that the last opscrew provision wrote, or run it again."


def misfits(part, now):
    """Whether provision made a worker single, or no longer, since this workflow was written: it would run twice."""
    return part["kind"] == "worker" and (now.get("labels", {}).get("opscrew-single") == "true") != part["single"]


def held(part, now):
    """Whether OpsCrew stopped this worker, as a move does until the switch, and nobody started it since."""
    return part["kind"] == "worker" and now.get("labels", {}).get("${STOPPED_LABEL}") == "true" and not now.get("scaling", {}).get("manualInstanceCount")


def image_of(now):
    template = now["template"]
    return template.get("template", template)["containers"][0].get("image", "")


def looks_good(part, image):
    try:
        now = settled(part, 10)
    except Final as final:
        part["why"], now = str(final), None
    if now is None:
        return False
    state = now.get("terminalCondition", {})
    if state.get("state") != "CONDITION_SUCCEEDED":
        part["why"] = f"Google Cloud says of it: {' '.join((state.get('message') or state.get('state') or 'nothing').split())}"
        return False
    if image_of(now) != image or now.get("latestReadyRevision") != now.get("latestCreatedRevision"):
        part["why"] = "it has another version"
        return False
    return True


def work(parts):
    """Those of \`parts\`, each with its image, that work, looked at together, twice."""
    good = [(part, image) for part, image in parts if looks_good(part, image)]
    if good:
        time.sleep(20)
    return [part["name"] for part, image in good if looks_good(part, image)]


def give(part, now, template, copies=0):
    """Asks for a version of \`template\`. Google Cloud replaces a job as a whole: nothing of it may be left out."""
    template.pop("revision", None)
    if part["kind"] == "job":
        template.update(taskCount=1, parallelism=1)
        template["template"]["maxRetries"] = 0
        # Without its etag: a run that starts right now may change that, and nothing else of the job.
        ask(part["path"], {**{name: value for name, value in now.items() if name != "etag"}, "template": template})
    elif part["kind"] == "web":
        ask(part["path"], {"template": template}, "template")
    else:
        ask(part["path"], {"template": template, "scaling": {"scalingMode": "MANUAL", "manualInstanceCount": copies}}, "template,scaling")


def stop(part, now):
    """Ends a worker that may never run twice, and waits until it is gone."""
    if now.get("scaling", {}).get("manualInstanceCount"):
        change = {"scaling": {"scalingMode": "MANUAL", "manualInstanceCount": 0}}
        # Somebody started it by hand. With the label a run that is cut here would leave it stopped for good.
        if "${STOPPED_LABEL}" in now.get("labels", {}):
            change["labels"] = {name: value for name, value in now["labels"].items() if name != "${STOPPED_LABEL}"}
        ask(part["path"], change, ",".join(change))
        if settled(part) is None:
            raise Refused(part["why"])
    # Google Cloud ends a copy 10 seconds after it asks it to stop, and doesn't say when it is gone.
    time.sleep(30)
`;

/** Before anything of the app changes. */
const CHECK = `
try:
    for part in json.loads(os.environ["EXPECTED"]):
        what = part["what"]
        now = ask(part["path"])
        if misfits(part, now):
            error(f"The {what} doesn't fit", f"{MISFIT} The app wasn't changed.")
            sys.exit(1)
    what = "web process"
    # For the step that puts it back. A deploy that was cancelled may still be under way.
    web = {"path": f"services/{os.environ['SERVICE_NAME']}"}
    before = settled(web)
    if before is None:
        raise Refused(web["why"])
    with open(WEB, "w") as file:
        json.dump(before, file)
except Refused as refused:
    error(f"The {what} can't be deployed", f"Google Cloud says of it: {refused}. The app wasn't changed.")
    sys.exit(1)`;

const DEPLOY = `
image = os.environ["IMAGE_REF"]
with open(WEB) as file:
    app_url = os.environ.get("APP_URL") or json.load(file).get("uri", "")
settings = json.loads(os.environ["SETTINGS"]) + [
    {"name": one["name"], "valueSource": {"secretKeyRef": {"secret": one["secret"], "version": "latest"}}}
    for one in json.loads(os.environ["SECRETS"])
]


def release(part):
    """Gives the part this run's image, with everything else of the plan's."""
    now = settled(part)
    if now is None:
        raise Refused(part["why"])
    # As the first check, which was a while ago.
    if misfits(part, now):
        raise Refused(MISFIT.rstrip("."))
    print(f"The {part['what']} gets {image}.")
    with open(CHANGED, "a") as file:
        file.write(json.dumps({**part, "before": now}) + "\\n")
    if part["single"]:
        stop(part, now)
    extra = [{"name": "OPSCREW_APP_URL", "value": app_url}] if part.get("callsApp") else []
    # The last variable makes a version of its own of every run, so one started again reads the secrets again.
    mark = {"name": "OPSCREW_DEPLOY", "value": f"{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_RUN_ATTEMPT']}"}
    container = {"image": image, "args": part["args"], "resources": {"limits": part["limits"]}, "env": settings + extra + [mark]}
    template = now["template"]
    template.get("template", template)["containers"] = [container]
    part["held"] = held(part, now)
    give(part, now, template, 0 if part["held"] else part.get("count"))
    if part["held"]:
        print(f"The {part['what']} stays stopped, as OpsCrew left it.")


parts = json.loads(os.environ["PROCESSES"])
try:
    # Those that keep running until Google Cloud has their new version go first.
    for part in sorted(parts, key=lambda part: part["single"]):
        release(part)
except Refused as refused:
    error(f"The {part['what']} didn't get the new version", f"{refused}.")
    sys.exit(1)
parts = [part for part in parts if not part["held"]]
good = work([(part, image) for part in parts])
for part in parts:
    if part["name"] not in good:
        error(f"The {part['what']} didn't start", f"{part['why']}. What it wrote: npx opscrew logs, or {part['path']} in the Google Cloud console, under Cloud Run.")
sys.exit(0 if len(good) == len(parts) else 1)`;

const BACK = `
changed = []
if os.path.exists(CHANGED):
    with open(CHANGED) as file:
        changed = [json.loads(line) for line in file]
if os.path.exists(WEB):
    with open(WEB) as file:
        web = {"kind": "web", "name": "The web process", "what": "web process", "path": f"services/{os.environ['SERVICE_NAME']}", "single": False, "before": json.load(file)}
else:
    # The run changed nothing.
    sys.exit(0)


def order(part):
    # GitHub ends a cancelled run after about five minutes, wherever it is. So first comes a worker that
    # the run may have stopped, then what keeps running until Google Cloud has made the change, and then
    # each other single worker, which is away for a moment. A last one of the others may still be under way.
    last = bool(changed) and part is changed[-1]
    if part["single"]:
        return 0 if last else 2
    return 3 if last else 1


# What a template and a version of it have in common, by Google's own names.
SAME = ("annotations", "containers", "encryptionKey", "encryptionKeyRevocationAction", "encryptionKeyShutdownDuration", "executionEnvironment", "gpuZonalRedundancyDisabled", "labels", "maxInstanceRequestConcurrency", "nodeSelector", "scaling", "serviceAccount", "serviceMesh", "sessionAffinity", "timeout", "volumes", "vpcAccess")
# Of those, what a worker's template doesn't have, though a version of it may.
NOT_OF_A_WORKER = ("executionEnvironment", "maxInstanceRequestConcurrency", "scaling", "sessionAffinity", "timeout")


def worked(part):
    """The template before this run, or that of the last version that started when an earlier run left another. None: no version ever did."""
    before = part["before"]
    ready = before.get("latestReadyRevision")
    if part["kind"] == "job" or (ready and ready == before.get("latestCreatedRevision")):
        return before["template"]
    if not ready:
        return None
    version = ask(f"{part['path']}/revisions/{ready.split('/')[-1]}")
    without = NOT_OF_A_WORKER if part["kind"] == "worker" else ()
    return {name: version[name] for name in SAME if name in version and name not in without}


asked = []
for part in sorted([web, *changed], key=order):
    before, what = part["before"], part["what"]
    try:
        now = settled(part)
        if now is None:
            raise Refused(part["why"])
        if now.get("generation") == before.get("generation"):
            continue
        template = worked(part)
        image = image_of({"template": template or before["template"]})
        sample = template is None or image.startswith("${SAMPLES}")
        if sample and part["kind"] == "web":
            if looks_good(part, image_of(now)):
                error("No version ran before it", "There is nothing to put back. The web process keeps the new version, which runs.")
            else:
                error("No version ran before it", "There is nothing to put back. The app may be down until a deploy works.")
            continue
        print(f"The {what} goes back to {image}." if template else f"No version of the {what} ever started, so it stops.")
        if part["single"]:
            stop(part, now)
        # An earlier run may have left a worker stopped.
        stays = held(part, before)
        copies = 0 if sample or stays else before.get("scaling", {}).get("manualInstanceCount") or part.get("count")
        give(part, now, template or before["template"], copies)
        if stays:
            print(f"The {what} stays stopped, as OpsCrew left it.")
        elif sample:
            error(f"No version of {part['name']} ran before it", f"There is nothing to put back: the {what} does nothing until a deploy works.")
        else:
            asked.append((part, image))
    except Refused as refused:
        part["why"] = str(refused)
        asked.append((part, None))
good = work([(part, image) for part, image in asked if image])
for part, _ in asked:
    if part["name"] in good:
        print(f"::notice title={part['name']} is back::The {part['what']} has the version before it again.")
    else:
        error(f"{part['name']} may not run", f"The version before it of the {part['what']} isn't back: {part['why']}. Look at {part['path']} in the Google Cloud console, under Cloud Run, or run this workflow again. You can also revert the commit and push, but keep the deploy workflow as it is now.")`;

/** What the workflow's steps need of the deploy they belong to. */
export interface GcpProcessSteps extends Owner {
  /** The step's `env` lines with the app's service, region and project. */
  readonly env: string;
  readonly plain: readonly (readonly [name: string, value: string])[];
  /** Each of the app's secrets by its variable, with its id. */
  readonly secrets: readonly (readonly [name: string, id: string])[];
  /** The app's address, where visitors reach it at another than its service's own. */
  readonly appUrl?: string;
  /** One line of a step's `env`. */
  readonly line: (name: string, value: string) => string;
}

/**
 * The steps that check whether the workflow fits the infrastructure (first of all), that give the
 * workers and jobs a release (after the web process), and that undo a deploy that fails.
 */
export function processSteps(
  { workers = [], jobs = [] }: GcpProcesses,
  { env, plain, secrets, appUrl, line, ...app }: GcpProcessSteps,
): { check: string; deploy: string } {
  if (workers.length + jobs.length === 0) return { check: "", deploy: "" };
  const processes = [
    ...workers.map(({ name, start, command, memoryMb = 512, count, single }) => ({
      kind: "worker",
      name,
      what: `worker ${name}`,
      path: `workerPools/${gcpWorkerPoolName(app, name)}`,
      single,
      count,
      args: start ?? ["sh", "-c", command],
      limits: checkedLimits(`worker ${name}`, memoryMb),
    })),
    ...jobs.map(({ name, start, memoryMb, callsApp }) => ({
      kind: "job",
      name,
      what: `scheduled job ${name}`,
      path: `jobs/${gcpJobName(app, name)}`,
      single: false,
      args: start,
      limits: checkedLimits(`scheduled job ${name}`, memoryMb),
      callsApp,
    })),
  ];
  const expected = processes.map(({ kind, what, path, single }) => ({
    kind,
    what,
    path,
    single,
  }));
  const step = (name: string, variables: string, own: string, when = "") => `      - name: ${name}
${when}        shell: python3 -u {0}
        env:${env}${variables}
        run: |
${`${PROGRAM}${own}`
  .split("\n")
  .map((text) => (text === "" ? "" : `          ${text}`))
  .join("\n")}
`;
  const names =
    jobs.length === 0
      ? "the workers"
      : workers.length === 0
        ? "the scheduled jobs"
        : "the workers and the scheduled jobs";
  const settings = JSON.stringify(plain.map(([name, value]) => ({ name, value })));
  const ids = JSON.stringify(secrets.map(([name, secret]) => ({ name, secret })));
  return {
    check: `      # Before anything of the app changes: the infrastructure may be from a later provision.
${step(`Check that ${names} fit this workflow`, line("EXPECTED", JSON.stringify(expected)), CHECK)}
`,
    deploy: `

${step(
  `Give ${names} the image and the app's settings`,
  `
          IMAGE_REF: \${{ steps.build.outputs.image }}${appUrl === undefined ? "" : line("APP_URL", appUrl)}${line("PROCESSES", JSON.stringify(processes))}${line("SETTINGS", settings)}${line("SECRETS", ids)}`,
  DEPLOY,
)}
${step(
  "Put the app, its workers and its jobs before it back",
  "",
  BACK,
  // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub's syntax.
  "        if: ${{ failure() || cancelled() }}\n",
).trimEnd()}`,
  };
}
