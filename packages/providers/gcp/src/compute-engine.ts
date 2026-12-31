/**
 * The app on a Compute Engine server (issue #540): its Compose and Caddy files, which the server's
 * metadata holds so that a change of them never replaces the server, and the program each deploy
 * runs there. It reads the app's values from Secret Manager with the server's own identity, as Cloud
 * Run does, so no value goes through GitHub or the infrastructure's plan.
 */

import {
  CLIENT_ADDRESS_HEADERS,
  type ManagedCloudProcesses,
  SITE_HEADERS,
  UNDERSCORED_ADDRESS_HEADERS,
  UNDERSCORED_SITE_HEADERS,
} from "@opscrew/contracts";
import { GcpProviderError } from "./connector";
import { installServerLogs, SEND_LAST_LINES } from "./server-logs";

/** The server's metadata keys. */
const COMPOSE_KEY = "opscrew-compose";
const CADDY_KEY = "opscrew-caddyfile";

/**
 * Caddy in front of the app. It gets the domain's certificate itself; without a domain, the app is
 * on plain HTTP. The app gets the client's address in X-Forwarded-For and X-Real-IP only. The
 * image's tag moves, and a server's older Caddy passes on headers written with `_`.
 */
export function serverCaddyfile(input: {
  readonly port: number;
  readonly domain?: string;
}): string {
  return `${input.domain?.trim() || ":80"} {
  reverse_proxy app:${input.port} {
    header_up X-Real-IP {client_ip}
  }
${[
  ...CLIENT_ADDRESS_HEADERS,
  ...UNDERSCORED_ADDRESS_HEADERS,
  ...SITE_HEADERS,
  ...UNDERSCORED_SITE_HEADERS,
]
  .map((name) => `  request_header -${name}`)
  .join("\n")}
}
`;
}

/** What the server's metadata holds for its deploys. */
export function serverMetadata(input: {
  readonly port: number;
  readonly domain?: string;
  readonly stopGraceSeconds?: number;
}): Readonly<Record<string, string>> {
  if (
    input.stopGraceSeconds !== undefined &&
    (!Number.isInteger(input.stopGraceSeconds) || input.stopGraceSeconds < 1)
  ) {
    throw new GcpProviderError(
      "INVALID_INPUT",
      `The app's stop grace is ${input.stopGraceSeconds} seconds, and it must be a whole number above 0. Run opscrew design again, which sets it.`,
    );
  }
  const stopGraceLine =
    input.stopGraceSeconds === undefined
      ? ""
      : `\n    stop_grace_period: ${input.stopGraceSeconds}s`;
  return {
    [CADDY_KEY]: serverCaddyfile(input),
    [COMPOSE_KEY]: `services:
  caddy:
    image: caddy:2-alpine
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - /opt/opscrew/Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on:
      - app
  app:
    restart: unless-stopped${stopGraceLine}
    environment:
      PORT: "${input.port}"
    expose:
      - "${input.port}"
volumes:
  caddy_data:
  caddy_config:
`,
  };
}

/** `processes` as JSON in the program, where `${{` would be an expression of GitHub's. */
const processesLiteral = ({ services, configs }: ManagedCloudProcesses): string =>
  `json.loads(r"""${JSON.stringify({ services, configs }, null, 1).replaceAll("${{", "$\\u007b{")}""")`;

/** Whether every worker and cron runs on: Docker starts one that ends again, at a later time. */
const PROCESSES_STAY_UP = `

def starts(name):
    ids = (answer(*compose("next.json", "ps", "-aq", name)) or "").split()
    return {one: answer("docker", "inspect", "-f", "{{.State.Running}} {{.State.StartedAt}}", one) for one in ids}


def stopped_process():
    before = {name: starts(name) for name in PROCESSES["services"]}
    time.sleep(30)
    for name, service in PROCESSES["services"].items():
        now = starts(name)
        for one, state in now.items():
            if not (state or "").startswith("true ") or state != before[name].get(one):
                return name, one
        if len(now) < service.get("deploy", {}).get("replicas", 1):
            return name, None
    return None`;

/** Keeps what `container` logged, and starts the version before this one again. */
const FAILS = `

def fails(problem, container):
    if container:
        with open(os.open(HOME + "/failed.log", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as file:
            subprocess.run(["docker", "logs", "--tail", "200", container], stdin=subprocess.DEVNULL, stdout=file, stderr=file)
    again = "No version ran before it."
    if os.path.exists(HOME + "/app.json"):
        run(*compose("app.json", "up", "-d", "--remove-orphans"))
        again = "The version before it runs again. If the new version changed the database, that stays."
    logged = f" What it logged is on the server, in {HOME}/failed.log." if container else ""
    sys.exit(f"{problem} {again}{logged}")`;

/** The app first, as on OpsCrew's own servers; its workers and cron only once it answers. */
const START_WITH_PROCESSES = `run(*compose("next.json", "up", "-d", "app", "caddy"))
if caddy:
    run(*compose("next.json", "restart", "caddy"))
container = answer(*compose("next.json", "ps", "-aq", "app")) or ""
if not stays_up(container, port):
    fails(f"The new version didn't answer {route} on port {port} three times in a row within 4 minutes, without an error or a restart.", container)
send_last_lines()
# Each one's old copy gets its time to finish and is gone before the new one starts.
up = subprocess.run(compose("next.json", "up", "-d", "--remove-orphans"), stdin=subprocess.DEVNULL)
stopped = stopped_process()
if stopped:
    name, container = stopped
    what = "The program that starts the scheduled jobs (cron)" if name == "cron" else f"The worker {name}"
    fails(f"{what} didn't run for 30 seconds with the new version.", container)
if up.returncode != 0:
    fails("Docker couldn't start the workers and scheduled jobs of the new version.", None)`;

/**
 * For an app whose web process never runs twice (`app.single`, #623): it may upgrade its own files
 * and tables when it starts, which nothing of another version may use meanwhile. `goes` runs a
 * command without the step's own output: a run that is cancelled closes that, and what writes to it
 * then ends, with the workers still stopped.
 */
const STOP_PROCESSES = `

def goes(*command):
    done = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        print(done.stdout, end="", flush=True)
    except OSError:
        pass
    return done.returncode == 0


def stop_processes():
    # Also what the plan no longer has. Each gets its usual time to finish. False: Docker refused.
    form = '{{.ID}} {{.Label "com.docker.compose.service"}}'
    said = answer("docker", "ps", "--filter", "label=com.docker.compose.project=opscrew", "--format", form)
    if said is None:
        return False
    found = [one.split() for one in said.splitlines()]
    beside = [one[0] for one in found if one[1:] not in (["app"], ["caddy"])]
    return not beside or goes("docker", "stop", *beside)`;

/**
 * {@link FAILS} for the same app: its workers and cron come back after the app of that version, and
 * it says which of the two didn't.
 */
const FAILS_WEB_FIRST = FAILS.replace(
  `        run(*compose("app.json", "up", "-d", "--remove-orphans"))
        again = "The version before it runs again. If the new version changed the database, that stays."
`,
  `        stop_processes()
        web = goes(*compose("app.json", "up", "-d", "app", "caddy"))
        before = answer(*compose("app.json", "ps", "-aq", "app"))
        web = bool(before) and stays_up(before, port) and web
        beside = goes(*compose("app.json", "up", "-d", "--remove-orphans"))
        if web and beside:
            again = "The version before it runs again."
        elif web:
            again = "The version before it runs again, but Docker couldn't start its workers and scheduled jobs. A new deploy starts them."
        else:
            again = "The version before it didn't start again or doesn't answer, so the app is down until a deploy works."
            if not beside:
                again += " Docker couldn't start its workers and scheduled jobs either."
        again += " If the new version changed the database, that stays."
`,
);

/** {@link START_WITH_PROCESSES} for the same app: they stop before the new version's app starts. */
const START_WEB_FIRST = START_WITH_PROCESSES.replace(
  `run(*compose("next.json", "up", "-d", "app", "caddy"))
if caddy:
    run(*compose("next.json", "restart", "caddy"))
`,
  `if not stop_processes():
    fails("Docker couldn't stop the workers and scheduled jobs that ran before, so the new version wasn't started.", None)
if not goes(*compose("next.json", "up", "-d", "app", "caddy")) or caddy and not goes(*compose("next.json", "restart", "caddy")):
    fails("Docker couldn't start the new version.", None)
`,
)
  .replace(
    `up = subprocess.run(compose("next.json", "up", "-d", "--remove-orphans"), stdin=subprocess.DEVNULL)
`,
    `up = goes(*compose("next.json", "up", "-d", "--remove-orphans"))
`,
  )
  .replace("if up.returncode != 0:", "if not up:")
  .replace(
    `send_last_lines()
`,
    `try:
    send_last_lines()
except OSError:
    pass  # Its message went to an output that is closed: the workers still have to start.
`,
  );

const START = `run(*compose("next.json", "up", "-d", "--remove-orphans"))
if caddy:
    run(*compose("next.json", "restart", "caddy"))
container = answer(*compose("next.json", "ps", "-aq", "app")) or ""
if not stays_up(container, port):
    with open(os.open(HOME + "/failed.log", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as file:
        subprocess.run(["docker", "logs", "--tail", "200", container], stdin=subprocess.DEVNULL, stdout=file, stderr=file)
    again = "No version ran before it."
    if os.path.exists(HOME + "/app.json"):
        run(*compose("app.json", "up", "-d", "--remove-orphans"))
        again = "The version before it runs again. If the new version changed the database, that stays."
    sys.exit(f"The new version didn't answer {route} on port {port} three times in a row within 4 minutes, without an error or a restart. {again} What it logged is on the server, in {HOME}/failed.log.")`;

/** What Docker keeps of the app's lines, as on OpsCrew's own servers: they never fill the disk. */
const LOGGING = `"logging": {"driver": "json-file", "options": {"max-size": "10m", "max-file": "3"}}`;

const APP_ONLY = `json.dumps({"services": {"app": {"image": image, "environment": environment, ${LOGGING}}}})`;

/** The app's version with its workers and cron, which get the app's image and settings. */
const WITH_PROCESSES = `json.dumps({
    "services": {
        "app": {"image": image, "environment": environment, ${LOGGING}},
        **{
            name: {**service, "image": image, "environment": {"PORT": str(port), **environment}}
            for name, service in PROCESSES["services"].items()
        },
    },
    "configs": PROCESSES["configs"],
})`;

/**
 * What a deploy runs on the server as root: `python3 - <image> <project> <secrets>
 * <health route>`, where `<secrets>` is a JSON object of each variable and its secret's id. Nothing
 * it prints holds a value. With `processes` it also runs the app's workers and scheduled jobs, which
 * with `single` (`app.single`, #623) stop before the app is replaced and start after it.
 */
export const deployProgram = (
  processes?: ManagedCloudProcesses,
  single = false,
): string => `import base64, http.client, json, os, re, subprocess, sys, time, urllib.error, urllib.request

HOME = "/opt/opscrew"
METADATA = "http://metadata.google.internal/computeMetadata/v1/instance/"
image, project, secrets, route = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), sys.argv[4]${
  processes === undefined
    ? ""
    : `
# What runs beside the app, from its image: its workers, and cron with its scheduled jobs.
PROCESSES = ${processesLiteral(processes)}`
}


def get(url, headers):
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30) as answer:
        return answer.read().decode()


def metadata(path):
    return get(METADATA + path, {"Metadata-Flavor": "Google"})


def write(name, text):
    # In place, as a container has the file itself mounted.
    path = os.path.join(HOME, name)
    before = open(path).read() if os.path.exists(path) else None
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as file:
        file.write(text)
    os.chmod(path, 0o600)
    return before != text


def run(*command, **options):
    subprocess.run(command, check=True, stdin=None if "input" in options else subprocess.DEVNULL, **options)


def answer(*command):
    try:
        done = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, text=True)
    except FileNotFoundError:
        return None
    return done.stdout.strip() if done.returncode in (0, 3) else None


def compose(file, *command):
    return ["docker", "compose", "-f", HOME + "/compose.yml", "-f", HOME + "/" + file, *command]


def answers(address, port):
    # Any answer that isn't an error of the app's own; a redirect counts as it is.
    try:
        app = http.client.HTTPConnection(address, port, timeout=5)
        app.request("GET", route)
        return app.getresponse().status < 500
    except (OSError, http.client.HTTPException):
        return False


def stays_up(container, port):
    # Three good answers in a row of one start: an app that stops after its first doesn't count.
    form = "{{.RestartCount}} {{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}"
    good, start, end = 0, None, time.monotonic() + 240
    while time.monotonic() < end:
        now, *addresses = (answer("docker", "inspect", "-f", form, container) or "0").split()
        good = good if now == start else 0
        start = now
        good = good + 1 if addresses and answers(addresses[0], port) else 0
        if good == 3:
            return True
        time.sleep(5)
    return False${processes === undefined ? "" : `${PROCESSES_STAY_UP}${single ? `${STOP_PROCESSES}${FAILS_WEB_FIRST}` : FAILS}`}


# The server's first start installs Docker and starts a sample app; it must be over.
for attempt in range(120):
    starting = answer("systemctl", "is-active", "google-startup-scripts.service") == "activating"
    if not starting and answer("docker", "compose", "version") and answer("docker", "info"):
        break
    time.sleep(5)
else:
    sys.exit("Docker isn't running on the server after 10 minutes. Look at its serial port output in the Google Cloud console.")

token = json.loads(metadata("service-accounts/default/token"))["access_token"]
environment = {}
for name, secret in secrets.items():
    url = f"https://secretmanager.googleapis.com/v1/projects/{project}/secrets/{secret}/versions/latest:access"
    try:
        data = json.loads(get(url, {"Authorization": f"Bearer {token}"}))["payload"]["data"]
    except urllib.error.HTTPError as error:
        sys.exit(f"The server could not read {name} from Secret Manager (HTTP {error.code}). Run opscrew provision, then this workflow again.")
    # Compose reads a dollar sign as the start of a variable.
    environment[name] = base64.b64decode(data).decode().replace("$", "$$")

# At each start of the server this service would run the sample app again. Docker starts the app.
run("systemctl", "disable", "google-startup-scripts.service")
os.makedirs(HOME, exist_ok=True)
known = os.path.exists(HOME + "/app.json") or os.path.exists(HOME + "/next.json")
if not known and os.path.exists(HOME + "/compose.yml"):
    # The first deploy after OpsCrew 0.2.17, whose files don't say which version runs here.
    running = answer("docker", "compose", "-f", HOME + "/compose.yml", "ps", "-aq", "app")
    earlier = answer("docker", "inspect", "-f", "{{.Config.Image}}", running) if running else None
    if earlier and not earlier.endswith("/cloudrun/container/hello"):
        write("app.json", json.dumps({"services": {"app": {"image": earlier}}}))
services = metadata("attributes/${COMPOSE_KEY}")
port = int(re.search(r'PORT: "(\\d+)"', services).group(1))
write("compose.yml", services)
caddy = write("Caddyfile", metadata("attributes/${CADDY_KEY}"))
write("next.json", ${processes === undefined ? APP_ONLY : WITH_PROCESSES})
run("docker", "login", "-u", "oauth2accesstoken", "--password-stdin", "https://" + image.split("/")[0], input=token.encode())
run(*compose("next.json", "pull", "app"))
${SEND_LAST_LINES}
${installServerLogs(["app", ...Object.keys(processes?.services ?? {})])}
${processes === undefined ? START : single ? START_WEB_FIRST : START_WITH_PROCESSES}
os.replace(HOME + "/next.json", HOME + "/app.json")
run("docker", "image", "prune", "-af")
`;
