/**
 * The log lines of an app on a Compute Engine server (feature 110): nothing there brings them to
 * Cloud Logging by itself. A timer that each deploy writes runs a small program once a minute, which
 * sends the new lines of the app's own containers and how those containers do. Docker's own `gcplogs`
 * driver isn't used: a container doesn't start when Cloud Logging can't be reached then.
 */

/** The logs' names in the project: the containers' lines, and what each of them does. */
export const SERVER_LOG = "opscrew-app";
export const SERVER_STATUS_LOG = "opscrew-status";
/** The label with the name of the server, as Google's own agents write it. */
export const SERVER_NAME_LABEL = "compute.googleapis.com/resource_name";
/** The label with the part of the app: `app`, a worker's name, or `cron`. */
export const SERVER_PART_LABEL = "opscrew-part";

const PROGRAM_PATH = "/opt/opscrew-logs/send.py";

/** What the timer runs, for the containers of the Compose services `names`. */
export const sendProgram = (
  names: readonly string[],
): string => `"""Sends the new log lines of the app's containers to Cloud Logging. Written by OpsCrew's deploy."""
import hashlib, http.client, json, os, re, subprocess, sys, urllib.error, urllib.request

NAMES = ${JSON.stringify(names)}
METADATA = "http://metadata.google.internal/computeMetadata/v1/"
LOGGING = "https://logging.googleapis.com/v2/entries:write"
# In one run at most: this many lines, and this many bytes with all that goes with them.
LINES, BYTES = 2000, 1000000
# The characters of one line.
LINE = 4000
SENT = os.path.join(os.environ["STATE_DIRECTORY"], "sent.json")
STAMP = re.compile(r"(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z) ?(.*)", re.S)

# Docker's own timestamps inside a line: one for each further part, and for each later start glued on.
INNER = re.compile(r"\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{9}Z(?= )")


def warn(text):
    print("<4>" + text, file=sys.stderr)


def get(path):
    asked = urllib.request.Request(METADATA + path, headers={"Metadata-Flavor": "Google"})
    with urllib.request.urlopen(asked, timeout=5) as answer:
        return answer.read().decode()


def docker(*command):
    done = subprocess.run(["docker", *command], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, timeout=10)
    return done.stdout.splitlines()


def containers():
    """The app's own, and of each only what a status says: never its settings."""
    form = '{"id":{{json .Id}},"part":{{json (index .Config.Labels "com.docker.compose.service")}},"running":{{json .State.Running}},"restarting":{{json .State.Restarting}},"restarts":{{json .RestartCount}},"since":{{json .State.StartedAt}}}'
    ids = docker("ps", "--all", "--quiet", "--no-trunc", "--filter", "label=com.docker.compose.project=opscrew", "--filter", "label=com.docker.compose.oneoff=False")
    found = [json.loads(line) for line in docker("inspect", "--format", form, *ids)] if ids else []
    return [one for one in found if one["part"] in NAMES]


def whole(kept, asked):
    """Without the lines whose start --tail may have cut off: Docker counts a long line's parts."""
    kept = sorted(kept, key=lambda line: line[0])
    entries = sum(line[2] for line in kept)
    reach = min(asked, entries) if sum(line[2] * 32 + line[3] for line in kept) > 2097152 else asked
    longest, out = 0, []
    for line in kept:
        cut = entries + longest >= reach
        entries -= line[2]
        longest = max(longest, line[2])
        if not cut:
            out.append(line)
    if kept and not out:
        out = [(kept[-1][0], "[OpsCrew left this line out: it is very long, and only a part of it could be read]", 1, 0)]
    return out


def lines_of(container, after, most):
    """Its lines after the time \`after\`, the newest \`most\` of them, and whether there were more."""
    asked_for = most + 3
    command = ["docker", "logs", "--timestamps", "--tail", str(asked_for), *(["--since", after] if after else []), container]
    kept = []
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace") as asked:
        for line in asked.stdout:
            found = STAMP.match(line)
            if found and found[1] > after:
                text = found[2].rstrip("\\r\\n")
                parts = 1 + sum(stamp >= found[1] for stamp in INNER.findall(text))
                kept.append((found[1], text[:LINE] + (" [cut by OpsCrew]" if len(text) > LINE else ""), parts, len(text)))
    # Both of its streams come through one pipe each, so they can be out of order.
    read = whole(kept, asked_for)
    lines = [(line[0], line[1]) for line in read[-most:]]
    return lines, len(read) > most or len(read) < len(kept)


def size(entry):
    return len(json.dumps(entry, ensure_ascii=False).encode()) + 200


def main():
    project, name = get("project/project-id"), get("instance/name")
    zone = get("instance/zone").rsplit("/", 1)[1]
    of_server = {"type": "gce_instance", "labels": {"project_id": project, "instance_id": get("instance/id"), "zone": zone}}

    def entry(log, labels, **rest):
        return {"logName": f"projects/{project}/logs/{log}", "resource": of_server, "labels": {"${SERVER_NAME_LABEL}": name, **labels}, **rest}

    try:
        with open(SENT) as file:
            before = json.load(file)
    except (OSError, ValueError):
        before = {}
    found = containers()
    status = entry("${SERVER_STATUS_LOG}", {}, jsonPayload={"containers": [{key: one[key] for key in ("part", "running", "restarting", "restarts", "since")} for one in found]})
    entries, after = [status], {}
    share = max(len(found), 1)
    for one in found:
        part = {"${SERVER_PART_LABEL}": one["part"]}
        # Of a container that is gone, nothing is kept here.
        after[one["id"]] = before.get(one["id"], "")
        try:
            lines, more = lines_of(one["id"], after[one["id"]], LINES // share)
        except OSError as problem:
            warn(f"Docker gave no lines of {one['part']}: {problem}")
            continue
        own, room = [], (BYTES - size(status)) // share - 1000
        for stamp, text in reversed(lines):
            made = hashlib.sha256(f"{one['id']} {stamp} {text}".encode()).hexdigest()[:32]
            line = entry("${SERVER_LOG}", part, timestamp=stamp, insertId=made, textPayload=text)
            room -= size(line)
            if room < 0:
                more = True
                break
            own.append(line)
        if more:
            oldest = own[-1]["timestamp"] if own else lines[-1][0]
            text = f"OpsCrew left out older lines of {one['part']}: it logs more than one run sends. All of them are on the server while Docker keeps them."
            own.append(entry("${SERVER_LOG}", part, timestamp=oldest, severity="WARNING", insertId="left-out-" + one["id"][:20], textPayload=text))
        entries += reversed(own)
        if lines:
            after[one["id"]] = lines[-1][0]
    token = json.loads(get("instance/service-accounts/default/token"))["access_token"]
    body = json.dumps({"entries": entries, "partialSuccess": True}, ensure_ascii=False).encode()
    asked = urllib.request.Request(LOGGING, body, {"Authorization": "Bearer " + token, "Content-Type": "application/json"})
    try:
        urllib.request.urlopen(asked, timeout=20).close()
    except urllib.error.HTTPError as problem:
        hint = " Run opscrew provision, which gives the server's account the right to write logs." if problem.code == 403 else ""
        warn(f"Cloud Logging answered HTTP {problem.code}.{hint}")
        # It took what it could of a wrong one; anything else goes again with the next run.
        if problem.code != 400:
            return
    with open(SENT + ".new", "w") as file:
        json.dump(after, file)
    os.replace(SENT + ".new", SENT)


try:
    main()
except (OSError, ValueError, KeyError, http.client.HTTPException, subprocess.SubprocessError) as problem:
    # Lines are missing then, and nothing else.
    warn(f"This minute's log lines weren't sent: {type(problem).__name__}")
`;

/**
 * The program's service. Reading a container's lines takes Docker's socket, which can do more than
 * that, so the rest is as little as it can be: a user of its own that owns nothing, no capability,
 * a file system it can't write, and no sight of the app's folder.
 */
const SERVICE = `[Unit]
Description=Sends the app's log lines to Cloud Logging (OpsCrew)
After=docker.service

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I ${PROGRAM_PATH}
Environment=DOCKER_CONFIG=/tmp
DynamicUser=yes
SupplementaryGroups=docker
StateDirectory=opscrew-logs
CapabilityBoundingSet=
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
InaccessiblePaths=-/opt/opscrew
TimeoutStartSec=50
MemoryMax=192M
Nice=19
CPUWeight=1
IOSchedulingClass=idle
LogLevelMax=notice
`;

const TIMER = `[Unit]
Description=Sends the app's log lines to Cloud Logging each minute (OpsCrew)

[Timer]
OnActiveSec=5s
OnUnitInactiveSec=50s
AccuracySec=5s

[Install]
WantedBy=timers.target
`;

/** The files on the server, by their path. */
export const serverLogFiles = (names: readonly string[]): Readonly<Record<string, string>> => ({
  [PROGRAM_PATH]: sendProgram(names),
  "/etc/systemd/system/opscrew-logs.service": SERVICE,
  "/etc/systemd/system/opscrew-logs.timer": TIMER,
});

/**
 * The deploy program's function that sends the lines since the timer's last run, right before it
 * replaces the containers that have them. A failure only means missing lines.
 */
export const SEND_LAST_LINES = `
def send_last_lines():
    if not os.path.exists("/etc/systemd/system/opscrew-logs.service"):
        return
    try:
        run("systemctl", "start", "opscrew-logs.service", timeout=60)
    except (OSError, subprocess.SubprocessError):
        print("The log lines of the last minute before this deploy may be missing in opscrew logs.", flush=True)


send_last_lines()`;

/** The deploy program's part that writes them. A failure only means missing lines. */
export const installServerLogs = (names: readonly string[]): string => `
LOGS = json.loads(${JSON.stringify(JSON.stringify(serverLogFiles(names)))})
try:
    for path, text in LOGS.items():
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as file:
            file.write(text)
        os.chmod(path, 0o644)
    for command in (["daemon-reload"], ["enable", "opscrew-logs.timer"], ["restart", "opscrew-logs.timer"]):
        run("systemctl", *command, timeout=60)
except (OSError, subprocess.SubprocessError) as problem:
    print(f"opscrew logs will miss this app's lines: the server couldn't start what sends them ({type(problem).__name__}).", flush=True)`;
