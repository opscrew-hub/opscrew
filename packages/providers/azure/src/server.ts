// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Compose, Caddy and shell syntax, not JavaScript templates.
/**
 * What a deploy runs on the app's own virtual machine at Azure (`vm-compose`, issue #540), as root
 * through Azure's Run Command: Docker Compose with the app and Caddy in front of it. The server
 * reads the app's values from the Key Vault and its image from the registry with its own managed
 * identity, so the workflow holds no value and no password.
 */
import {
  CLIENT_ADDRESS_HEADERS,
  type ManagedCloudProcesses,
  SITE_HEADERS,
} from "@opscrew/contracts";
import { AzureProviderError } from "./connector";
import type { AzureSecretReference } from "./services";

/** Caddy, as OpsCrew's own servers run it (`@opscrew/iac-templates`' `pins.ts`). */
const CADDY_IMAGE =
  "caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0";

const LOGGING = `    logging:
      driver: json-file
      options:
        max-size: 10m
        max-file: "3"`;

/** `value` in the Compose file on one line, where `${{` would be an expression of GitHub's. */
const flow = (value: unknown) => JSON.stringify(value).replaceAll("${{", "$\\u007b{");

/** A top-level or nested Compose block: `name`, and each of its keys on a line of its own. */
const block = (name: string, keys: Readonly<Record<string, unknown>>, own = "") =>
  `\n  ${name}:${own}${Object.entries(keys)
    .map(([key, value]) => `\n    ${key}: ${flow(value)}`)
    .join("")}`;

/**
 * The app behind Caddy, the only one with open ports, and with `processes` its workers and
 * scheduled jobs, which get the app's image and settings. Each value comes from the deploy's own
 * run.
 */
function composeFile(
  port: number,
  secrets: readonly AzureSecretReference[],
  processes: ManagedCloudProcesses | undefined,
  stopGraceSeconds: number | undefined,
): string {
  if (
    stopGraceSeconds !== undefined &&
    (!Number.isInteger(stopGraceSeconds) || stopGraceSeconds < 1)
  ) {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `The app's stop grace is ${stopGraceSeconds} seconds, and it must be a whole number above 0. Run opscrew design again, which sets it.`,
    );
  }
  const given = (name: string) => `"\${${name}?only the deploy workflow sets it}"`;
  const settings = [
    `      "PORT": "${port}"`,
    ...secrets.map(
      ({ variable }, index) =>
        `      ${JSON.stringify(variable)}: ${given(`OPSCREW_SECRET_${index + 1}`)}`,
    ),
  ];
  const workers = Object.entries(processes?.services ?? {}).map(([name, service]) =>
    block(name, service, `\n    image: ${given("OPSCREW_IMAGE")}\n    environment: *settings`),
  );
  const configs = Object.entries(processes?.configs ?? {}).map(([name, config]) =>
    block(name, config),
  );
  // The app gets the client's address in X-Forwarded-For and X-Real-IP only.
  const removed = [...CLIENT_ADDRESS_HEADERS, ...SITE_HEADERS].map(
    (name) => `          request_header -${name}`,
  );
  const stopGraceLine =
    stopGraceSeconds === undefined ? "" : `\n    stop_grace_period: ${stopGraceSeconds}s`;
  return `# Written by OpsCrew's deploy workflow, which gives the values: don't start it by hand.
name: opscrew
services:
  app:
    image: ${given("OPSCREW_IMAGE")}
    restart: unless-stopped${stopGraceLine}
    environment:${processes === undefined ? "" : " &settings"}
${settings.join("\n")}
${LOGGING}
  caddy:
    image: ${CADDY_IMAGE}
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    environment:
      OPSCREW_SITES: ${given("OPSCREW_SITES")}
      # A certificate for each name, and plain HTTP only to lead to HTTPS.
      CADDYFILE: |
        {$$OPSCREW_SITES} {
          encode zstd gzip
          reverse_proxy app:${port} {
            lb_try_duration 30s
            lb_try_interval 250ms
            header_up X-Real-IP {client_ip}
          }
${removed.join("\n")}
        }
    command:
      - sh
      - -c
      - printf '%s' "$$CADDYFILE" >/etc/caddy/Caddyfile && exec caddy run --config /etc/caddy/Caddyfile
    volumes:
      - caddy_data:/data
${LOGGING}${workers.join("")}${configs.length === 0 ? "" : `\nconfigs:${configs.join("")}`}
volumes:
  caddy_data:`;
}

/** `text` for the program in the workflow, where `${{` would be an expression of GitHub's. */
const quoted = (text: string) => JSON.stringify(text).replaceAll("${{", "$\\u007b{");

/** How many containers each of `processes` runs. */
const copiesOf = ({ services }: ManagedCloudProcesses): Record<string, number> =>
  Object.fromEntries(
    Object.entries(services).map(([name, { deploy }]) => [
      name,
      (deploy as { replicas?: number } | undefined)?.replicas ?? 1,
    ]),
  );

/** Whether every worker and cron runs on: Docker starts one that ends again, at a later time. */
const PROCESSES_STAY_UP = `

    def beside():
        """Starts what runs beside the app, without --wait: Compose refuses to wait for a container
        whose image's health check is turned off, as each of these has it."""
        return docker(*compose, "up", "--detach", "--remove-orphans")

    def starts(name):
        """Each container of the worker, or of cron, with whether it runs and since when."""
        listed = ["docker", *compose, "ps", "--all", "--quiet", name]
        found = subprocess.run(listed, env=env, text=True, stdout=subprocess.PIPE).stdout.split()
        form = "{{.State.Running}} {{.State.StartedAt}}"
        return {
            one: subprocess.run(
                ["docker", "inspect", "--format", form, one], text=True, stdout=subprocess.PIPE
            ).stdout.strip()
            for one in found
        }

    def stopped_process():
        """The first of them that didn't run on for 30 seconds, and its container if it has one."""
        before = {name: starts(name) for name in PROCESSES}
        time.sleep(30)
        for name, copies in PROCESSES.items():
            now = starts(name)
            for one, state in now.items():
                if not state.startswith("true ") or state != before[name].get(one):
                    return name, one
            if len(now) < copies:
                return name, None
        return None`;

/** The workers and cron, once the app of the new version answers. */
const START_PROCESSES = `
    # Each one's old copy gets its time to finish and is gone before the new one starts.
    up = beside()
    stopped = stopped_process()
    if stopped:
        name, container = stopped
        what = "The program that starts the scheduled jobs (cron)" if name == "cron" else f"The worker {name}"
        give_up(what + " didn't run for 30 seconds with the new version.", container or "opscrew-app-1")
    if not up:
        give_up("Docker couldn't start its workers and scheduled jobs.")`;

/**
 * For an app whose web process never runs twice (`app.single`, #623): it may upgrade its own files
 * and tables when it starts, which nothing of another version may use meanwhile.
 */
const STOP_PROCESSES = `

    def stop_processes():
        """Whatever runs beside the app and Caddy, also what the plan no longer has: each gets its
        usual time to finish. False when Docker refused."""
        form = '{{.ID}} {{.Label "com.docker.compose.service"}}'
        listed = ["docker", "ps", "--filter", "label=com.docker.compose.project=opscrew", "--format", form]
        said = subprocess.run(listed, text=True, stdout=subprocess.PIPE)
        if said.returncode != 0:
            return False
        found = [one.split() for one in said.stdout.splitlines()]
        beside_it = [one[0] for one in found if one[1:] not in (["app"], ["caddy"])]
        return not beside_it or docker("stop", *beside_it)`;

const deployProgram = (
  port: number,
  healthPath: string,
  secrets: readonly AzureSecretReference[],
  processes: ManagedCloudProcesses | undefined,
  /** The workers and cron stop before the app is replaced, and start after it. */
  stopsFirst: boolean,
) => `import json
import os
import subprocess
import sys
import tempfile
import time
from http import client
from urllib import error, parse, request

PORT = ${port}
HEALTH_PATH = ${quoted(healthPath)}
FOLDER = "/opt/opscrew"
COMPOSE = FOLDER + "/compose.yml"
# What the last version that ran was made from, without any value: \`image\`, \`port\`, \`path\`, the
# names of its \`secrets\` in their order, and its \`compose\` file.
GOOD = FOLDER + "/good.json"
GOOD_IMAGE = "opscrew-app:good"
FAILED = FOLDER + "/failed.log"
SECRETS = ${JSON.stringify(secrets.map(({ variable, vaultName }) => [variable, vaultName]))}
${
  processes === undefined
    ? ""
    : `# What runs beside the app, with how many copies of each.
PROCESSES = ${JSON.stringify(copiesOf(processes))}
`
}given = os.environ
web = request.build_opener(request.ProxyHandler({}))


def stop(text):
    sys.exit("OpsCrew: " + text)


def ask(who, url, headers, form=None, passing=(429,), hint=""):
    """The JSON at url. A role or a sign-in that Azure just made can take a minute to work."""
    data = None if form is None else parse.urlencode(form).encode()
    for wait in (2, 4, 8, 16, 30, 0):
        try:
            with web.open(request.Request(url, data, headers), timeout=30) as answer:
                return json.load(answer)
        except error.HTTPError as problem:
            said = f"answered HTTP {problem.code}"
            if problem.code < 500 and problem.code not in passing:
                break
        except (OSError, ValueError):
            said = "didn't answer"
        time.sleep(wait)
    stop(f"{who} {said}.{hint}")


def token(resource):
    """A token of this server's own identity, which only the server can ask for."""
    query = parse.urlencode(
        {
            "api-version": "2018-02-01",
            "resource": resource,
            "msi_res_id": given["OPSCREW_IDENTITY"],
        }
    )
    url = "http://169.254.169.254/metadata/identity/oauth2/token?" + query
    who = "Azure's sign-in for this server"
    return ask(who, url, {"Metadata": "true"}, None, (404, 410, 429))["access_token"]


def running_app():
    """Since when the app's container runs, and its address: a container that stops starts again."""
    form = "{{.State.StartedAt}} {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}"
    inspect = ["docker", "inspect", "--format", form, "opscrew-app-1"]
    done = subprocess.run(inspect, text=True, stdout=subprocess.PIPE)
    since, _, address = done.stdout.strip().partition(" ")
    return since, address


def app_answers(address, port, path):
    """Any answer counts, also "not found" or "sign in first", but none that says the app failed."""
    try:
        app = client.HTTPConnection(address, port, timeout=10)
        app.request("GET", path)
        return app.getresponse().status < 500
    except (OSError, client.HTTPException):
        return False


def keeps_answering(port, path):
    """Docker is content as soon as the app's process runs, so the app itself is asked: three times
    over ten seconds, all of the same start."""
    first, answered = "", 0
    for _ in range(36):
        since, address = running_app()
        if since != first:
            first, answered = since, 0
        answered = answered + 1 if address and app_answers(address, port, path) else 0
        if answered == 3:
            return True
        time.sleep(5)
    return False


def last_good():
    """What the last version that ran was made from, or None when none ever did."""
    try:
        with open(GOOD) as kept:
            return json.load(kept)
    except (OSError, ValueError):
        return None


def container_settings():
    """The variables of the container that runs now."""
    inspect = ["docker", "inspect", "--format", "{{json .Config.Env}}", "opscrew-app-1"]
    done = subprocess.run(inspect, text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        return dict(one.split("=", 1) for one in json.loads(done.stdout) or [])
    except ValueError:
        return {}


def write(path, text):
    """The whole file or nothing of it, for root only."""
    with open(path + ".new", "w") as file:
        file.write(text)
    os.replace(path + ".new", path)


with tempfile.TemporaryDirectory(dir="/run") as config:
    # In this program's memory and environment only: no value is in a file or an argument.
    env = {**given, "DOCKER_CONFIG": config}

    def docker(*args, text=None):
        done = subprocess.run(
            ["docker", *args], env=env, input=text, text=True, stdout=subprocess.DEVNULL
        )
        return done.returncode == 0

    values = {}
    if SECRETS:
        bearer = {"Authorization": "Bearer " + token("https://vault.azure.net")}
        for variable, name in SECRETS:
            values[variable] = ask(
                f"The Key Vault, asked for {variable},",
                f"{given['OPSCREW_VAULT']}/secrets/{name}?api-version=7.4",
                bearer,
                passing=(403, 429),
                hint=" The app stays as it was. Run \`opscrew provision\`, which writes the app's values, then run this workflow again.",
            )["value"]

    registry = given.get("OPSCREW_REGISTRY", "")
    if registry:
        form = {
            "grant_type": "access_token",
            "service": registry,
            "tenant": given["OPSCREW_TENANT"],
            "access_token": token("https://management.azure.com/"),
        }
        url = f"https://{registry}/oauth2/exchange"
        password = ask("The app's registry", url, {}, form, (401, 403, 429))["refresh_token"]
        user = "00000000-0000-0000-0000-000000000000"
        if not docker("login", registry, "--username", user, "--password-stdin", text=password):
            stop("Docker couldn't sign in to the app's registry. The app stays as it was.")

    compose = ("compose", "--file", COMPOSE)

    def start(names, values):
        """Starts what the Compose file says, whose variables have these names, in this order."""
        for index, name in enumerate(names, 1):
            env[f"OPSCREW_SECRET_{index}"] = values.get(name, "")
        return docker(
            ${
              processes === undefined
                ? '*compose, "up", "--detach", "--remove-orphans", "--wait", "--wait-timeout", "180"'
                : '*compose, "up", "--detach", "--wait", "--wait-timeout", "180", "app", "caddy"'
            }
        )${stopsFirst ? STOP_PROCESSES : ""}${processes === undefined ? "" : PROCESSES_STAY_UP}

    def give_up(problem${processes === undefined ? "" : ', container="opscrew-app-1"'}):
        """Starts the version before this one again, and says whether it runs."""
${
  stopsFirst
    ? `        if container is not None:
            with open(FAILED, "w") as log:
                subprocess.run(["docker", "logs", "--tail", "200", container], stdout=log, stderr=log)
`
    : `        with open(FAILED, "w") as log:
            subprocess.run(
                ["docker", "logs", "--tail", "200", ${processes === undefined ? '"opscrew-app-1"' : "container"}], stdout=log, stderr=log
            )
`
}        said = (
            "The new version didn't start. "
            + problem
            + ${stopsFirst ? '("" if container is None else ' : ""}f" What it logged is on the server: in the Azure portal, open the server's Run command, and run \`cat {FAILED}\` with RunShellScript."${stopsFirst ? ")" : ""}
        )
        if good is None:
            stop(said + "\\nNo version ran before it, so the app is down until a deploy works.")
        write(COMPOSE, good["compose"])
        env["OPSCREW_IMAGE"] = good["image"]
        # The vault's values are the newest; what only the version before it had is in its container.
        ${
          stopsFirst
            ? `stop_processes()
        runs = start(good["secrets"], {**settings, **values}) and keeps_answering(
            good["port"], good["path"]
        )
        # What runs beside it comes after it, and also when it doesn't answer.
        others = beside()
        if runs and not others:
            stop(
                said
                + "\\nThe version before it runs again, but Docker couldn't start its workers and scheduled jobs. A new deploy starts them. What the new version changed in the database stays."
            )
        if runs:`
            : `if start(good["secrets"], {**settings, **values}) and ${processes === undefined ? "" : "beside() and "}keeps_answering(
            good["port"], good["path"]
        ):`
        }
            stop(said + "\\nThe version before it runs again. What the new version changed in the database stays.")
        stop(
            said
            + "\\nThe version before it doesn't answer either, so the app is down until a deploy works."
        )

    if not docker(*compose, "pull", "--quiet"):
        stop("The server couldn't pull the images. The app stays as it was.")
    good = last_good()
    settings = {} if good is None else container_settings()
    names = [variable for variable, _ in SECRETS]
${
  stopsFirst
    ? `    if not stop_processes():
        give_up("Docker couldn't stop the workers and scheduled jobs that ran before it.", None)
`
    : ""
}    if not start(names, values):
        give_up("Docker couldn't start it.")
    if not keeps_answering(PORT, HEALTH_PATH):
        give_up(
            f"It didn't keep answering on port {PORT} at {HEALTH_PATH} for ten seconds, over three minutes: it stops by itself, listens elsewhere or answers with an error."
        )${processes === undefined ? "" : START_PROCESSES}
    # For the deploy after this one: its image under a name that no cleanup takes, then the rest.
    if docker("tag", given["OPSCREW_IMAGE"], GOOD_IMAGE):
        with open(COMPOSE) as file:
            made = {
                "image": GOOD_IMAGE,
                "port": PORT,
                "path": HEALTH_PATH,
                "secrets": names,
                "compose": file.read(),
            }
        write(GOOD, json.dumps(made))
    # Old releases' images, so the disk doesn't fill up.
    docker("image", "prune", "--all", "--force", "--filter", "until=168h")

print("opscrew-ready " + given["OPSCREW_DEPLOY"])`;

/**
 * The script for the server, which reads \`OPSCREW_IMAGE\`, \`OPSCREW_SITES\`, \`OPSCREW_IDENTITY\`,
 * \`OPSCREW_VAULT\`, \`OPSCREW_DEPLOY\` and, for the app's own registry, \`OPSCREW_REGISTRY\` and
 * \`OPSCREW_TENANT\`. It prints \`opscrew-ready <OPSCREW_DEPLOY>\` once the app runs: Azure reports a
 * script that failed as a success. The app runs once it answers on \`port\` at \`healthPath\` and
 * goes on doing so, and its workers and scheduled jobs (`processes`) start after that and must run
 * on too. When one of them doesn't, the last version that did is started again. `stopGraceSeconds`
 * comes only with an app whose web process never runs twice (`app.single`, #623): its workers and
 * scheduled jobs then stop before the app is replaced.
 */
export function serverDeployScript(
  port: number,
  healthPath: string,
  secrets: readonly AzureSecretReference[],
  processes?: ManagedCloudProcesses,
  stopGraceSeconds?: number,
): string {
  return `set -eu
# The first deploy can come while the server is still starting for the first time.
cloud-init status --wait >/dev/null 2>&1 || true
if ! docker compose version >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get -qq -o DPkg::Lock::Timeout=600 update >/dev/null
  apt-get -qq -o DPkg::Lock::Timeout=600 install -y docker.io docker-compose-v2 >/dev/null
fi
umask 077
mkdir -p /opt/opscrew
cat >/opt/opscrew/compose.yml <<'OPSCREW_COMPOSE'
${composeFile(port, secrets, processes, stopGraceSeconds)}
OPSCREW_COMPOSE
exec python3 - <<'OPSCREW_PROGRAM'
${deployProgram(port, healthPath, secrets, processes, processes !== undefined && stopGraceSeconds !== undefined)}
OPSCREW_PROGRAM`;
}
