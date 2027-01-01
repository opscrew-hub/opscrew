/**
 * How OpsCrew's login becomes root on a server. On a server the user owns it is root, or it uses
 * passwordless `sudo -n`. On the servers OpsCrew creates the deploy user has no sudo, but it is in
 * the docker group, which is already root-equivalent: the `docker` privilege (ADR 0022) runs a
 * root script in a one-shot privileged container that enters the host's namespaces with busybox's
 * `nsenter` and runs the host's own `sh` on its standard input (research R5a, R5b). The image is
 * the caller's (the Caddy image OpsCrew already pins), so this package adds no image pin.
 */
import type { CommandResult, RemoteExec, RemoteRunOptions } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { HostFacts } from "./facts";
import { linesOf } from "./parse";
import { asLogin, asRoot, buildScript, pipedScript } from "./shell";

/** How the login becomes root: it is root, uses passwordless `sudo -n`, or runs Docker. */
export type HostPrivilege = "root" | "sudo" | "docker";

/** An image pinned by its digest, as `IMAGES.caddy.ref` is (also the drills' removal's, as deploy). */
export const PINNED_IMAGE_RE = /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;

/** The command that runs the host's `sh` as root on its standard input, in a container of `image`. */
export function dockerRootCommand(image: string): string {
  return `docker run --rm -i --privileged --pid=host --net=host --ipc=host --uts=host ${image} nsenter -t 1 -m -u -i -n -p -- sh -s`;
}

/**
 * The image the `docker` privilege runs, checked: refused plainly when the caller passed none or
 * one that is not pinned by its digest.
 */
export function requireRootImage(image: string | undefined): string {
  if (image === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "This login becomes root on the server only through Docker, and OpsCrew was given no image to run for it, so it changes nothing.",
      { hint: "This is a problem in OpsCrew; please report it." },
    );
  }
  if (!PINNED_IMAGE_RE.test(image)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "The image OpsCrew runs to become root through Docker must be pinned by its digest (name@sha256:...).",
      { hint: "This is a problem in OpsCrew; please report it." },
    );
  }
  return image;
}

/**
 * The limit of a call that may be the first one in the root image, which Docker then pulls: a server
 * whose edge isn't the image's Caddy doesn't have it yet, and a slow pull must not look like a lost
 * connection.
 */
export const ROOT_IMAGE_TIMEOUT_MS = 180_000;

/** A command for the server and what goes on its standard input. */
export interface RemoteCall {
  command: string;
  input?: string;
}

/**
 * The call that runs `script` as root with `input` (its secrets) on its standard input. `root` and
 * `sudo`: `sh -c <script>`, through `sudo -n`, with `input` as it is. `docker`: the container
 * reads the script from its standard input, and `input` is piped into the script there
 * ({@link pipedScript}); the script's stdin is empty without it, as under sudo. `image` is the
 * `docker` privilege's (see {@link requireRootImage}).
 */
export function rootCall(
  privilege: HostPrivilege,
  script: string,
  input: string | undefined,
  image: string | undefined,
): RemoteCall {
  if (privilege === "docker") {
    return {
      command: dockerRootCommand(requireRootImage(image)),
      input: pipedScript(script, input ?? ""),
    };
  }
  const command = asRoot(privilege, script);
  return input === undefined ? { command } : { command, input };
}

/** `RemoteExec.run`'s options for `call`: `timeoutMs`, and its standard input when it has one. */
export function callOptions(call: RemoteCall, timeoutMs: number): RemoteRunOptions {
  return call.input === undefined ? { timeoutMs } : { timeoutMs, input: call.input };
}

/**
 * Runs the read-only `script` as root the way `privilege` says (`rootImage`: the `docker`
 * privilege's image), for at most a minute. Throws COMMAND_FAILED saying `unreachable` when the
 * server cannot be reached; the caller judges the result (see {@link readFailure}). `input` goes on
 * the script's standard input.
 */
export async function readAsRoot(
  remote: RemoteExec,
  privilege: HostPrivilege,
  rootImage: string | undefined,
  script: string,
  unreachable: string,
  input?: string,
): Promise<CommandResult> {
  const call = rootCall(privilege, script, input, rootImage);
  try {
    return await remote.run(call.command, callOptions(call, 60_000));
  } catch (error) {
    throw new OpsCrewError("COMMAND_FAILED", unreachable, {
      hint: "Check that the server is reachable over SSH, then try again.",
      cause: error,
    });
  }
}

/** A failed root read's error: its script's own `opscrew: ` lines, else `fallback`. */
export function readFailure(result: CommandResult, fallback: string, hint: string): OpsCrewError {
  const own = linesOf(result.stderr)
    .filter((line) => line.startsWith("opscrew: "))
    .map((line) => line.slice("opscrew: ".length));
  return new OpsCrewError("COMMAND_FAILED", own.length > 0 ? own.join(" ") : fallback, { hint });
}

/**
 * Answers how this login becomes root on the server, in one line: `root`, `sudo`, `docker` (the
 * login is in the docker group and Docker is running — ADR 0022), `sudo-password` (sudo exists
 * and asks for a password — a distinct failure message so the user knows why it stopped), or
 * none. A stopped Docker is never started by the probe.
 */
export function privilegeProbeScript(): string {
  return buildScript(
    "privilege",
    {},
    `if [ "$(id -u)" = 0 ]; then echo root; exit 0; fi
if command -v sudo >/dev/null 2>&1; then
  # stdout alone decides: sudo may warn on stderr ("unable to resolve host") and still work.
  out=$(sudo -n sh -c 'id -u' 2>/dev/null < /dev/null) || out=''
  if [ "$(printf '%s\\n' "$out" | tail -n 1)" = 0 ]; then echo sudo; exit 0; fi
fi
if systemctl is-active --quiet docker 2>/dev/null && docker info >/dev/null 2>&1; then echo docker; exit 0; fi
if command -v sudo >/dev/null 2>&1; then
  # stderr only tells a password prompt from a refusal. sudo says "a password is required";
  # sudo-rs (Ubuntu 25.10+) says "interactive authentication is required".
  err=$(sudo -n true 2>&1 >/dev/null < /dev/null) || true
  case "$err" in
    *password*|*authentication*) echo sudo-password; exit 0 ;;
  esac
fi
echo none`,
    { tolerant: true },
  );
}

/** Runs the privilege probe; `root`, `sudo`, `docker`, `sudo-password` or `none`. */
export async function probePrivilege(remote: RemoteExec): Promise<HostFacts["privilege"]> {
  let result: CommandResult;
  try {
    result = await remote.run(asLogin(privilegeProbeScript()), { timeoutMs: 60_000 });
  } catch (error) {
    throw new OpsCrewError("COMMAND_FAILED", "OpsCrew could not run its checks on the server.", {
      hint: "Check that the server is reachable over SSH with your key, then try again.",
      cause: error,
    });
  }
  const answer = linesOf(result.stdout).pop();
  return answer === "root" || answer === "sudo" || answer === "docker" || answer === "sudo-password"
    ? answer
    : "none";
}

/**
 * Probes root privilege on `remote`, refusing logins that cannot become root, and executes
 * `script` as root (`root`, `sudo -n`, or the pinned Docker `nsenter` helper) with optional stdin.
 */
export async function runAsRoot(
  remote: RemoteExec,
  script: string,
  options: {
    input?: string;
    rootImage?: string;
    timeoutMs: number;
    privilegeError?: string;
  },
): Promise<CommandResult> {
  const privilege = await probePrivilege(remote);
  if (privilege === "sudo-password" || privilege === "none") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      options.privilegeError ??
        "OpsCrew cannot become root on this server, so it cannot run this data-encryption step there.",
      { hint: "Give the login passwordless sudo, then run the command again." },
    );
  }
  const call = rootCall(privilege, script, options.input, options.rootImage);
  return remote.run(call.command, callOptions(call, options.timeoutMs));
}
