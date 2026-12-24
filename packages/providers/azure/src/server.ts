// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are Compose, Caddy and shell syntax, not JavaScript templates.
/**
 * What a deploy runs on the app's own virtual machine at Azure (`vm-compose`, issue #540), as root
 * through Azure's Run Command: Docker Compose with the app and Caddy in front of it. The server
 * reads the app's values from the Key Vault and its image from the registry with its own managed
 * identity, so the workflow holds no value and no password.
 */
import type { AzureSecretReference } from "./services";

/** Caddy, as OpsCrew's own servers run it (`@opscrew/iac-templates`' `pins.ts`). */
const CADDY_IMAGE =
  "caddy:2.11.7-alpine@sha256:eb4d35b7452d1ab6171fbdbe8d9275b2301dad6dad92115d91e19fb9b24d510f";

const LOGGING = `    logging:
      driver: json-file
      options:
        max-size: 10m
        max-file: "3"`;

/** The app behind Caddy, the only one with open ports. Each value comes from the deploy's own run. */
function composeFile(port: number, secrets: readonly AzureSecretReference[]): string {
  const given = (name: string) => `"\${${name}?only the deploy workflow sets it}"`;
  const settings = [
    `      "PORT": "${port}"`,
    ...secrets.map(
      ({ variable }, index) =>
        `      ${JSON.stringify(variable)}: ${given(`OPSCREW_SECRET_${index + 1}`)}`,
    ),
  ];
  return `# Written by OpsCrew's deploy workflow, which gives the values: don't start it by hand.
name: opscrew
services:
  app:
    image: ${given("OPSCREW_IMAGE")}
    restart: unless-stopped
    environment:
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
          }
        }
    command:
      - sh
      - -c
      - printf '%s' "$$CADDYFILE" >/etc/caddy/Caddyfile && exec caddy run --config /etc/caddy/Caddyfile
    volumes:
      - caddy_data:/data
${LOGGING}
volumes:
  caddy_data:`;
}

/** `text` for the program in the workflow, where `${{` would be an expression of GitHub's. */
const quoted = (text: string) => JSON.stringify(text).replaceAll("${{", "$\\u007b{");

const deployProgram = (
  port: number,
  healthPath: string,
  secrets: readonly AzureSecretReference[],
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
DOWN = " The old version is gone already, so the app is down until a deploy works. Its last lines: in the Azure portal, open the server's Run command, and run \`docker logs --tail 50 opscrew-app-1\` with RunShellScript."
SECRETS = ${JSON.stringify(secrets.map(({ variable, vaultName }) => [variable, vaultName]))}
given = os.environ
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


def app_answers(address):
    """Any answer counts, also "not found" or "sign in first", but none that says the app failed."""
    try:
        app = client.HTTPConnection(address, PORT, timeout=10)
        app.request("GET", HEALTH_PATH)
        return app.getresponse().status < 500
    except (OSError, client.HTTPException):
        return False


with tempfile.TemporaryDirectory(dir="/run") as config:
    # In this program's memory and environment only: no value is in a file or an argument.
    env = {**given, "DOCKER_CONFIG": config}

    def docker(*args, text=None):
        done = subprocess.run(
            ["docker", *args], env=env, input=text, text=True, stdout=subprocess.DEVNULL
        )
        return done.returncode == 0

    if SECRETS:
        bearer = {"Authorization": "Bearer " + token("https://vault.azure.net")}
        for index, (variable, name) in enumerate(SECRETS, 1):
            env[f"OPSCREW_SECRET_{index}"] = ask(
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

    compose = ("compose", "--file", "/opt/opscrew/compose.yml")
    if not docker(*compose, "pull", "--quiet"):
        stop("The server couldn't pull the images. The app stays as it was.")
    if not docker(*compose, "up", "--detach", "--remove-orphans", "--wait", "--wait-timeout", "180"):
        stop("The app didn't start." + DOWN)
    # Docker is content as soon as the app's process runs, so the app itself is asked: three times
    # over ten seconds, all of the same start.
    first, answered = "", 0
    for _ in range(36):
        since, address = running_app()
        if since != first:
            first, answered = since, 0
        answered = answered + 1 if address and app_answers(address) else 0
        if answered == 3:
            break
        time.sleep(5)
    else:
        stop(
            f"The app didn't keep answering on port {PORT} at {HEALTH_PATH} for ten seconds, over three minutes: it stops by itself, listens elsewhere or answers with an error."
            + DOWN
        )
    # Old releases' images, so the disk doesn't fill up.
    docker("image", "prune", "--all", "--force", "--filter", "until=168h")

print("opscrew-ready " + given["OPSCREW_DEPLOY"])`;

/**
 * The script for the server, which reads \`OPSCREW_IMAGE\`, \`OPSCREW_SITES\`, \`OPSCREW_IDENTITY\`,
 * \`OPSCREW_VAULT\`, \`OPSCREW_DEPLOY\` and, for the app's own registry, \`OPSCREW_REGISTRY\` and
 * \`OPSCREW_TENANT\`. It prints \`opscrew-ready <OPSCREW_DEPLOY>\` once the app runs: Azure reports a
 * script that failed as a success. The app runs once it answers on \`port\` at \`healthPath\` and
 * goes on doing so.
 */
export function serverDeployScript(
  port: number,
  healthPath: string,
  secrets: readonly AzureSecretReference[],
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
${composeFile(port, secrets)}
OPSCREW_COMPOSE
exec python3 - <<'OPSCREW_PROGRAM'
${deployProgram(port, healthPath, secrets)}
OPSCREW_PROGRAM`;
}
